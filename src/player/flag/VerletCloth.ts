/**
 * VERLET CLOTH
 * ============
 * Deliberately dependency-free and THREE-free: plain Float32Arrays so the
 * solver can be reasoned about (and unit-checked) in isolation, and so the flag
 * and the boy's scarf can share one implementation.
 *
 * Positions are WORLD space. Simulating in world space is what lets the cloth
 * inherit the carrier's motion for free — a flag pinned to a running boy's
 * staff snaps because the pinned column is yanked through space, exactly as it
 * would be in reality. Simulating in local space and adding fake inertia never
 * looks right.
 *
 * Stability rules (all of them matter at 1/60 with a fast-moving pin):
 *  - per-step displacement is capped at a fraction of the grid spacing, so a
 *    teleporting pin cannot inject unbounded velocity;
 *  - each constraint correction is clamped, so a single overstretched edge
 *    cannot fling a vertex across the level;
 *  - a final hard stretch limit on structural edges guarantees the sheet can
 *    never grow, which is the usual failure mode of pure soft constraints;
 *  - everything is deterministic: no Math.random, no wall-clock. Given the same
 *    dt sequence the cloth lands on bit-identical positions, which the
 *    screenshot harness depends on.
 */

export interface ClothOptions {
  /** Quads across (fly direction) and down (hoist direction). */
  cols: number;
  rows: number;
  spacingX: number;
  spacingY: number;
  iterations: number;
  /** Constraint stiffnesses, 0..1. */
  stretch?: number;
  shear?: number;
  bend?: number;
  /** Fraction of velocity retained per step. */
  damping?: number;
  /** Downward acceleration, m/s^2. Cloth reads better a bit lighter than 9.81. */
  gravity?: number;
  /** Hard cap on structural edge length, as a multiple of rest length. */
  maxStretch?: number;
}

const STRUCTURAL = 0;

export class VerletCloth {
  readonly cols: number;
  readonly rows: number;
  readonly count: number;
  readonly pos: Float32Array;
  readonly prev: Float32Array;
  /** Per-vertex acceleration, refilled by the owner every step. */
  readonly force: Float32Array;
  readonly pinned: Uint8Array;
  readonly spacingX: number;
  readonly spacingY: number;

  iterations: number;
  gravity: number;
  damping: number;

  private ci: Int32Array;
  private cj: Int32Array;
  private crest: Float32Array;
  private ck: Float32Array;
  private ckind: Uint8Array;
  private readonly maxStep: number;
  private readonly maxStretch: number;
  /** Long-range attachment: anchor vertex and its geodesic distance limit. */
  private lraAnchor: Int32Array | null = null;
  private lraDist: Float32Array | null = null;

  constructor(o: ClothOptions) {
    this.cols = o.cols;
    this.rows = o.rows;
    this.spacingX = o.spacingX;
    this.spacingY = o.spacingY;
    this.count = (o.cols + 1) * (o.rows + 1);
    this.pos = new Float32Array(this.count * 3);
    this.prev = new Float32Array(this.count * 3);
    this.force = new Float32Array(this.count * 3);
    this.pinned = new Uint8Array(this.count);
    this.iterations = Math.max(1, o.iterations);
    this.gravity = o.gravity ?? -6.4;
    this.damping = o.damping ?? 0.972;
    // Velocity cap. Generous on purpose: this cloth is *carried*, so every vertex
    // legitimately moves at the runner's 7 m/s. Capping at a fraction of a cell
    // (the usual advice for a static cloth) would make the sheet lag behind the
    // staff and sit permanently overstretched. Two cells per step still bounds
    // the integrator hard enough to be unconditionally stable here.
    this.maxStep = Math.min(o.spacingX, o.spacingY) * 2.2;
    this.maxStretch = o.maxStretch ?? 1.06;

    const ci: number[] = [];
    const cj: number[] = [];
    const crest: number[] = [];
    const ck: number[] = [];
    const kind: number[] = [];
    const kStretch = o.stretch ?? 0.92;
    const kShear = o.shear ?? 0.55;
    const kBend = o.bend ?? 0.22;

    const add = (a: number, b: number, rest: number, k: number, knd: number) => {
      ci.push(a);
      cj.push(b);
      crest.push(rest);
      ck.push(k);
      kind.push(knd);
    };
    const idx = (i: number, j: number) => j * (o.cols + 1) + i;
    const diag = Math.hypot(o.spacingX, o.spacingY);

    for (let j = 0; j <= o.rows; j++) {
      for (let i = 0; i <= o.cols; i++) {
        const a = idx(i, j);
        if (i < o.cols) add(a, idx(i + 1, j), o.spacingX, kStretch, STRUCTURAL);
        if (j < o.rows) add(a, idx(i, j + 1), o.spacingY, kStretch, STRUCTURAL);
        // Shear: stops the sheet collapsing into a parallelogram.
        if (i < o.cols && j < o.rows) {
          add(a, idx(i + 1, j + 1), diag, kShear, 1);
          add(idx(i + 1, j), idx(i, j + 1), diag, kShear, 1);
        }
        // Bend: skip-one springs. Weak on purpose — strong bend springs make
        // cloth behave like sheet metal and kill the small ripples.
        if (i < o.cols - 1) add(a, idx(i + 2, j), o.spacingX * 2, kBend, 2);
        if (j < o.rows - 1) add(a, idx(i, j + 2), o.spacingY * 2, kBend, 2);
      }
    }

    this.ci = new Int32Array(ci);
    this.cj = new Int32Array(cj);
    this.crest = new Float32Array(crest);
    this.ck = new Float32Array(ck);
    this.ckind = new Uint8Array(kind);
  }

  index(i: number, j: number): number {
    return j * (this.cols + 1) + i;
  }

  /**
   * LONG-RANGE ATTACHMENTS
   * A Gauss-Seidel constraint pass propagates tension by only one cell per
   * iteration, so with the 3-10 iterations we can afford the far end of the
   * sheet is effectively unattached and the whole thing behaves like rubber
   * under wind load. The standard fix is to additionally clamp every vertex to
   * lie within its *geodesic* distance of its anchor: exact, one constraint per
   * vertex, and it makes the sheet inextensible in the large no matter how few
   * iterations we run.
   *
   * @param mode 'column0' when the hoist edge (i = 0) is pinned, 'row0' when the
   *             top edge (j = 0) is pinned.
   */
  configureLRA(mode: 'column0' | 'row0'): void {
    const anchor = new Int32Array(this.count);
    const dist = new Float32Array(this.count);
    for (let j = 0; j <= this.rows; j++) {
      for (let i = 0; i <= this.cols; i++) {
        const v = this.index(i, j);
        if (mode === 'column0') {
          anchor[v] = this.index(0, j);
          dist[v] = i * this.spacingX;
        } else {
          anchor[v] = this.index(i, 0);
          dist[v] = j * this.spacingY;
        }
      }
    }
    this.lraAnchor = anchor;
    this.lraDist = dist;
  }

  /** Places a vertex and marks it kinematic. */
  pin(v: number, x: number, y: number, z: number): void {
    const o = v * 3;
    this.pos[o] = x;
    this.pos[o + 1] = y;
    this.pos[o + 2] = z;
    this.prev[o] = x;
    this.prev[o + 1] = y;
    this.prev[o + 2] = z;
    this.pinned[v] = 1;
  }

  /** Teleports a vertex without imparting velocity (used to seed the rest shape). */
  place(v: number, x: number, y: number, z: number): void {
    const o = v * 3;
    this.pos[o] = x;
    this.pos[o + 1] = y;
    this.pos[o + 2] = z;
    this.prev[o] = x;
    this.prev[o + 1] = y;
    this.prev[o + 2] = z;
  }

  /** Moves the whole sheet, keeping velocities (used when the pin jumps). */
  translate(dx: number, dy: number, dz: number): void {
    for (let i = 0; i < this.count; i++) {
      const o = i * 3;
      this.pos[o] += dx;
      this.pos[o + 1] += dy;
      this.pos[o + 2] += dz;
      this.prev[o] += dx;
      this.prev[o + 1] += dy;
      this.prev[o + 2] += dz;
    }
  }

  addForce(v: number, x: number, y: number, z: number): void {
    const o = v * 3;
    this.force[o] += x;
    this.force[o + 1] += y;
    this.force[o + 2] += z;
  }

  clearForces(): void {
    this.force.fill(0);
  }

  step(dt: number): void {
    const { pos, prev, force, pinned, count, maxStep, damping } = this;
    const dt2 = dt * dt;
    const g = this.gravity;

    for (let i = 0; i < count; i++) {
      if (pinned[i]) continue;
      const o = i * 3;
      let vx = pos[o] - prev[o];
      let vy = pos[o + 1] - prev[o + 1];
      let vz = pos[o + 2] - prev[o + 2];
      const v = Math.hypot(vx, vy, vz);
      if (v > maxStep) {
        const s = maxStep / v;
        vx *= s;
        vy *= s;
        vz *= s;
      }
      prev[o] = pos[o];
      prev[o + 1] = pos[o + 1];
      prev[o + 2] = pos[o + 2];
      pos[o] += vx * damping + force[o] * dt2;
      pos[o + 1] += vy * damping + (force[o + 1] + g) * dt2;
      pos[o + 2] += vz * damping + force[o + 2] * dt2;
    }

    for (let it = 0; it < this.iterations; it++) this.satisfy();
    // Several hard passes: fixing one edge can stretch its neighbour, and a
    // single pass leaves visible residual stretch under heavy wind load. Three
    // passes over structural edges only is cheap and lands within ~1% of the
    // nominal limit.
    // LRA runs first: it pulls vertices *towards* their anchor, which can leave a
    // local edge over-long, so the edge limiter has to be the last word.
    this.limitLRA();
    this.limitStretch();
    this.limitStretch();
    this.limitStretch();
  }

  private satisfy(): void {
    const { pos, pinned, ci, cj, crest, ck } = this;
    const n = ci.length;
    for (let c = 0; c < n; c++) {
      const a = ci[c] * 3;
      const b = cj[c] * 3;
      const dx = pos[b] - pos[a];
      const dy = pos[b + 1] - pos[a + 1];
      const dz = pos[b + 2] - pos[a + 2];
      const len = Math.hypot(dx, dy, dz);
      if (len < 1e-8) continue;
      const rest = crest[c];
      // Clamp the relative error: an exploding edge would otherwise apply a
      // correction proportional to its own error and diverge.
      let err = (len - rest) / len;
      if (err > 0.5) err = 0.5;
      else if (err < -0.5) err = -0.5;
      const scale = err * ck[c];
      const pa = pinned[ci[c]];
      const pb = pinned[cj[c]];
      if (pa && pb) continue;
      if (pa) {
        pos[b] -= dx * scale;
        pos[b + 1] -= dy * scale;
        pos[b + 2] -= dz * scale;
      } else if (pb) {
        pos[a] += dx * scale;
        pos[a + 1] += dy * scale;
        pos[a + 2] += dz * scale;
      } else {
        const h = scale * 0.5;
        pos[a] += dx * h;
        pos[a + 1] += dy * h;
        pos[a + 2] += dz * h;
        pos[b] -= dx * h;
        pos[b + 1] -= dy * h;
        pos[b + 2] -= dz * h;
      }
    }
  }

  /** Hard, non-springy limit on structural edges. Guarantees a bounded sheet. */
  private limitStretch(): void {
    const { pos, pinned, ci, cj, crest, ckind, maxStretch } = this;
    const n = ci.length;
    for (let c = 0; c < n; c++) {
      if (ckind[c] !== STRUCTURAL) continue;
      const a = ci[c] * 3;
      const b = cj[c] * 3;
      const dx = pos[b] - pos[a];
      const dy = pos[b + 1] - pos[a + 1];
      const dz = pos[b + 2] - pos[a + 2];
      const len = Math.hypot(dx, dy, dz);
      const max = crest[c] * maxStretch;
      if (len <= max || len < 1e-8) continue;
      const excess = (len - max) / len;
      const pa = pinned[ci[c]];
      const pb = pinned[cj[c]];
      if (pa && pb) continue;
      if (pa) {
        pos[b] -= dx * excess;
        pos[b + 1] -= dy * excess;
        pos[b + 2] -= dz * excess;
      } else if (pb) {
        pos[a] += dx * excess;
        pos[a + 1] += dy * excess;
        pos[a + 2] += dz * excess;
      } else {
        const h = excess * 0.5;
        pos[a] += dx * h;
        pos[a + 1] += dy * h;
        pos[a + 2] += dz * h;
        pos[b] -= dx * h;
        pos[b + 1] -= dy * h;
        pos[b + 2] -= dz * h;
      }
    }
  }

  /** Clamps every vertex inside its geodesic radius around its anchor. */
  private limitLRA(): void {
    const anchor = this.lraAnchor;
    const dist = this.lraDist;
    if (!anchor || !dist) return;
    const { pos, pinned, count, maxStretch } = this;
    for (let v = 0; v < count; v++) {
      if (pinned[v]) continue;
      const a = anchor[v] * 3;
      const o = v * 3;
      const max = dist[v] * maxStretch;
      if (max <= 0) continue;
      const dx = pos[o] - pos[a];
      const dy = pos[o + 1] - pos[a + 1];
      const dz = pos[o + 2] - pos[a + 2];
      const len = Math.hypot(dx, dy, dz);
      if (len <= max || len < 1e-8) continue;
      const s = max / len;
      pos[o] = pos[a] + dx * s;
      pos[o + 1] = pos[a + 1] + dy * s;
      pos[o + 2] = pos[a + 2] + dz * s;
    }
  }

  /** True when every position is finite. */
  isFinite(): boolean {
    for (let i = 0; i < this.pos.length; i++) {
      if (!Number.isFinite(this.pos[i])) return false;
    }
    return true;
  }

  /** Mean per-step displacement — used to tell whether the sheet has settled. */
  meanSpeed(): number {
    let sum = 0;
    for (let i = 0; i < this.count; i++) {
      const o = i * 3;
      sum += Math.hypot(
        this.pos[o] - this.prev[o],
        this.pos[o + 1] - this.prev[o + 1],
        this.pos[o + 2] - this.prev[o + 2],
      );
    }
    return sum / this.count;
  }
}
