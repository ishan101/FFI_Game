import * as THREE from 'three';
import type { BoneName } from './rig';

/**
 * Skinned geometry builder.
 *
 * Skin weights are *authored*, not auto-computed. Every cross-section of every
 * limb tube declares which bones it belongs to and how much, e.g. a section
 * just above the knee is 70% thigh / 30% shin. Distance-based auto-weighting is
 * quicker to write but bleeds influence between neighbouring body parts (the
 * hip weighting the wrist, the chest weighting the upper arm) and that bleed is
 * exactly what makes procedural characters deform like rubber. Explicit
 * per-section weights are the reason the joints fold like cloth over a limb
 * instead of shearing.
 *
 * Vertex colours carry the garment panelling (saffron yoke, navy body, white
 * piping) so the whole outfit is one draw call per *material family* rather
 * than one per colour.
 */

export type Weights = readonly (readonly [BoneName, number])[];

export interface Section {
  /** Ring centre. */
  x?: number;
  y?: number;
  z?: number;
  /** Radius across X. */
  rx: number;
  /** Radius across the second ring axis (Z for vertical tubes, Y for forward tubes). */
  rz?: number;
  /** Explicit texture v; defaults to the normalised section index. */
  v?: number;
  /** Superellipse exponent: 1 = ellipse, >1 = progressively boxier. */
  boxy?: number;
  w: Weights;
  color?: number;
}

export interface TubeOptions {
  segments: number;
  /** 'y' stacks rings up the Y axis, 'z' stacks them along +Z (feet, muzzles). */
  axis?: 'y' | 'z';
  capStart?: boolean;
  capEnd?: boolean;
  /** Multiplies the ring radius as a function of u (0..1). Used for asymmetric
   *  shells like the hair band that must vanish over the face. */
  profile?: (u: number) => number;
  /**
   * Radius multiplier evaluated per *vertex* rather than per ring. This is what
   * turns a lathe into anatomy: a brow ridge, an eye socket, a cheek, a chest,
   * a shoulder blade, a raised zip placket are all local radius modulations of
   * an otherwise smooth tube. `t` is the normalised section index.
   */
  displace?: (u: number, t: number, s: Section) => number;
  /**
   * Per-vertex colour override (hex). Returning undefined falls back to the
   * section colour. Garment panels that follow *garment shapes* — a chevron
   * yoke, a vertical panel seam, a placket — need colour to vary around the
   * ring, not just along it; a per-ring colour can only ever produce the
   * horizontal stripes that make a character read as a toy.
   */
  tint?: (u: number, t: number, s: Section) => number | undefined;
  /**
   * Per-vertex multiplier on the final colour. Used for baked occlusion
   * (under the arm, inside the collar, beneath the hem) which is most of what
   * makes a low-poly form read as volume rather than as a painted cylinder.
   */
  shade?: (u: number, t: number, s: Section) => number;
  /** Horizontal texture repeat. */
  uScale?: number;
  vScale?: number;
}

const _c = new THREE.Color();

export class SkinnedGeometryBuilder {
  private pos: number[] = [];
  private uv: number[] = [];
  private col: number[] = [];
  private idx: number[] = [];
  private si: number[] = [];
  private sw: number[] = [];
  /** Vertex pairs that are geometrically identical (tube seams). Their normals
   *  are averaged after computeVertexNormals or a shading seam shows up. */
  private seams: [number, number][] = [];
  /**
   * Vertex ranges whose normals are supplied by the source geometry rather than
   * derived from the triangles. Every blob (nose, ear, hair tuft, mitten,
   * eyeball) is a sphere, and a sphere's true normal is known exactly — using it
   * gives a perfectly smooth blob with no wrap seam, where re-deriving it from
   * an appended triangle soup gives a faceted lump. This is applied *after*
   * computeVertexNormals, which would otherwise overwrite it.
   */
  private authoredNormals: { start: number; data: number[] }[] = [];

  constructor(private readonly boneIndex: Record<BoneName, number>) {}

  get vertexCount(): number {
    return this.pos.length / 3;
  }

  private vertex(
    x: number,
    y: number,
    z: number,
    u: number,
    v: number,
    w: Weights,
    color: number,
    shade = 1,
  ): void {
    this.pos.push(x, y, z);
    this.uv.push(u, v);
    _c.setHex(color, THREE.SRGBColorSpace);
    // Occlusion is a linear-space multiply; setHex has already decoded sRGB.
    if (shade !== 1) _c.multiplyScalar(shade);
    this.col.push(_c.r, _c.g, _c.b);

    let total = 0;
    for (let k = 0; k < 4; k++) {
      const entry = w[k];
      if (entry) {
        const bi = this.boneIndex[entry[0]];
        if (bi === undefined) throw new Error(`[character] unknown bone "${entry[0]}"`);
        this.si.push(bi);
        this.sw.push(entry[1]);
        total += entry[1];
      } else {
        this.si.push(0);
        this.sw.push(0);
      }
    }
    // Renormalise so partial authoring (e.g. [0.7, 0.2]) can never shrink the mesh.
    if (total > 1e-5 && Math.abs(total - 1) > 1e-4) {
      const n = this.sw.length;
      for (let k = n - 4; k < n; k++) this.sw[k] /= total;
    }
  }

  /** Lathe-style tube through a list of cross-sections. */
  addTube(sections: Section[], opts: TubeOptions): void {
    const seg = Math.max(3, opts.segments);
    const axis = opts.axis ?? 'y';
    const uScale = opts.uScale ?? 1;
    const vScale = opts.vScale ?? 1;
    const start = this.vertexCount;
    const stride = seg + 1;

    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      const cx = s.x ?? 0;
      const cy = s.y ?? 0;
      const cz = s.z ?? 0;
      const rz = s.rz ?? s.rx;
      const v = (s.v ?? i / (sections.length - 1)) * vScale;
      const boxy = s.boxy ?? 1;
      const color = s.color ?? 0xffffff;

      const t = sections.length > 1 ? i / (sections.length - 1) : 0;
      for (let j = 0; j <= seg; j++) {
        const u = j / seg;
        const a = u * Math.PI * 2;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        // Superellipse: sign(c)*|c|^(1/boxy). boxy = 1 is a plain ellipse.
        const px = boxy === 1 ? ca : Math.sign(ca) * Math.pow(Math.abs(ca), 1 / boxy);
        const py = boxy === 1 ? sa : Math.sign(sa) * Math.pow(Math.abs(sa), 1 / boxy);
        let k = opts.profile ? opts.profile(u) : 1;
        if (opts.displace) k *= opts.displace(u, t, s);
        const col = (opts.tint ? opts.tint(u, t, s) : undefined) ?? color;
        const sh = opts.shade ? opts.shade(u, t, s) : 1;
        if (axis === 'y') {
          this.vertex(cx + px * s.rx * k, cy, cz + py * rz * k, u * uScale, v, s.w, col, sh);
        } else {
          // Note the flipped second axis: it keeps the triangle winding (and
          // therefore the outward normals) identical to the vertical case.
          this.vertex(cx + px * s.rx * k, cy - py * rz * k, cz, u * uScale, v, s.w, col, sh);
        }
      }
      this.seams.push([start + i * stride, start + i * stride + seg]);
    }

    for (let i = 0; i < sections.length - 1; i++) {
      for (let j = 0; j < seg; j++) {
        const a = start + i * stride + j;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        this.idx.push(a, c, b, b, c, d);
      }
    }

    if (opts.capStart) this.cap(sections[0], start, seg, false, vScale, opts);
    if (opts.capEnd) {
      const last = sections[sections.length - 1];
      this.cap(last, start + (sections.length - 1) * stride, seg, true, vScale, opts);
    }
  }

  private cap(
    s: Section,
    ringStart: number,
    seg: number,
    end: boolean,
    vScale: number,
    opts: TubeOptions,
  ): void {
    const centre = this.vertexCount;
    const v = (s.v ?? (end ? 1 : 0)) * vScale;
    const t = end ? 1 : 0;
    const col = (opts.tint ? opts.tint(0.25, t, s) : undefined) ?? s.color ?? 0xffffff;
    const sh = opts.shade ? opts.shade(0.25, t, s) : 1;
    this.vertex(s.x ?? 0, s.y ?? 0, s.z ?? 0, 0.5, v, s.w, col, sh);
    for (let j = 0; j < seg; j++) {
      const a = ringStart + j;
      const b = a + 1;
      if (end) this.idx.push(centre, b, a);
      else this.idx.push(centre, a, b);
    }
  }

  /**
   * Appends an arbitrary geometry (spheres for the pom-pom, nose, ears...) with
   * a single weight set. `uv` pins every vertex to one texel so a small blob can
   * borrow a flat region of a hand-painted atlas instead of smearing it.
   *
   * The source index is PRESERVED. Expanding every blob to a triangle soup cost
   * 6x the vertices and — worse — made computeVertexNormals produce per-face
   * normals, so every sphere on him rendered faceted. `smooth` additionally
   * carries the source normals through the (non-uniform) placement matrix.
   */
  addGeometry(
    geo: THREE.BufferGeometry,
    matrix: THREE.Matrix4,
    w: Weights,
    color: number,
    uv?: readonly [number, number],
    /** Constant occlusion, or a function of the *placed* vertex position. */
    shade?: number | ((x: number, y: number, z: number) => number),
    /** Use the source geometry's own normals (round blobs). Off for boxes. */
    smooth = false,
  ): void {
    const p = geo.getAttribute('position') as THREE.BufferAttribute;
    const suv = geo.getAttribute('uv') as THREE.BufferAttribute | undefined;
    const sn = geo.getAttribute('normal') as THREE.BufferAttribute | undefined;
    const base = this.vertexCount;
    const t = new THREE.Vector3();
    const n = new THREE.Vector3();
    // Normals transform by the inverse transpose; the blobs are scaled
    // non-uniformly, so using the plain matrix would skew every normal.
    const nm = new THREE.Matrix3().getNormalMatrix(matrix);
    const normals: number[] | null = smooth && sn ? [] : null;
    for (let i = 0; i < p.count; i++) {
      t.fromBufferAttribute(p, i).applyMatrix4(matrix);
      const u = uv ? uv[0] : suv ? suv.getX(i) : 0.5;
      const v = uv ? uv[1] : suv ? suv.getY(i) : 0.5;
      const sh = shade === undefined ? 1 : typeof shade === 'number' ? shade : shade(t.x, t.y, t.z);
      this.vertex(t.x, t.y, t.z, u, v, w, color, sh);
      if (normals && sn) {
        n.fromBufferAttribute(sn, i).applyMatrix3(nm);
        const l = n.length();
        if (l > 1e-8) n.divideScalar(l);
        else n.set(0, 1, 0);
        normals.push(n.x, n.y, n.z);
      }
    }
    const src = geo.index;
    if (src) {
      for (let i = 0; i < src.count; i++) this.idx.push(base + src.getX(i));
    } else {
      for (let i = 0; i < p.count; i++) this.idx.push(base + i);
    }
    if (normals) this.authoredNormals.push({ start: base, data: normals });
  }

  build(name = 'character'): THREE.BufferGeometry {
    this.sanitise(name);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(this.si, 4));
    g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(this.sw, 4));
    g.setIndex(this.idx);
    g.computeVertexNormals();
    this.weldSeamNormals(g);
    this.applyAuthoredNormals(g);
    g.computeBoundingSphere();
    return g;
  }

  /**
   * Last line of defence against a NaN vertex. A single non-finite position
   * poisons computeBoundingSphere (radius NaN), and three then culls or fails to
   * draw the whole mesh — a previous revision of this character shipped exactly
   * that. Any displace/tint callback that divides by zero or takes a root of a
   * negative gets caught here, loudly, instead of silently deleting the boy.
   */
  private sanitise(name: string): void {
    let bad = 0;
    for (let i = 0; i < this.pos.length; i++) {
      if (!Number.isFinite(this.pos[i])) {
        this.pos[i] = 0;
        bad++;
      }
    }
    for (let i = 0; i < this.uv.length; i++) if (!Number.isFinite(this.uv[i])) this.uv[i] = 0;
    for (let i = 0; i < this.col.length; i++) {
      if (!Number.isFinite(this.col[i])) this.col[i] = 0;
    }
    for (let i = 0; i < this.sw.length; i++) if (!Number.isFinite(this.sw[i])) this.sw[i] = 0;
    if (bad > 0) {
      console.error(`[character] ${bad} non-finite vertex components in "${name}" — clamped to 0`);
    }
  }

  private applyAuthoredNormals(g: THREE.BufferGeometry): void {
    if (this.authoredNormals.length === 0) return;
    const n = g.getAttribute('normal') as THREE.BufferAttribute;
    for (const run of this.authoredNormals) {
      const count = run.data.length / 3;
      for (let i = 0; i < count; i++) {
        n.setXYZ(run.start + i, run.data[i * 3], run.data[i * 3 + 1], run.data[i * 3 + 2]);
      }
    }
    n.needsUpdate = true;
  }

  /** Averages normals across duplicated seam vertices to hide the wrap line. */
  private weldSeamNormals(g: THREE.BufferGeometry): void {
    const n = g.getAttribute('normal') as THREE.BufferAttribute;
    for (const [a, b] of this.seams) {
      const nx = (n.getX(a) + n.getX(b)) * 0.5;
      const ny = (n.getY(a) + n.getY(b)) * 0.5;
      const nz = (n.getZ(a) + n.getZ(b)) * 0.5;
      const l = Math.hypot(nx, ny, nz) || 1;
      n.setXYZ(a, nx / l, ny / l, nz / l);
      n.setXYZ(b, nx / l, ny / l, nz / l);
    }
    n.needsUpdate = true;
  }
}
