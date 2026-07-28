import * as THREE from 'three';
import { Simplex, damp, saturate, smoothstep } from '../core/noise';
import type { FlagService, GameContext, QualitySettings, System } from '../core/types';
import { ClothMesh } from './flag/ClothMesh';
import { VerletCloth } from './flag/VerletCloth';
import { makeClothMaps, makeFlagTexture } from './flag/flagTexture';

/**
 * THE TIRANGA
 * ===========
 * A real verlet cloth, simulated in world space, pinned along its hoist edge —
 * to the staff in his hand for the whole climb, then to the flagpole for the
 * finale, where it is hauled up on a halyard.
 *
 * Why world space: the pinned edge is dragged through the world by a running
 * boy, and that drag *is* the animation. Everything else — the snap of a gust,
 * the settle when the wind drops, the way the fly end lags behind the hoist —
 * falls out of the solver for free.
 *
 * Determinism: the solver runs on a fixed 1/60 substep accumulator and all
 * turbulence comes from seeded simplex noise sampled at accumulated sim time,
 * never from Math.random or the wall clock. Replaying the same dt sequence
 * reproduces the same cloth to the bit, which the screenshot harness needs.
 * The sheet is also seeded into a plausible wind-blown shape and pre-settled at
 * startup, so it is never caught mid-convergence in an early frame.
 */

/** Flag dimensions, metres. 3:2 as the Flag Code requires. */
const FLY = 0.66;
const HOIST = 0.44;
const STAFF_LENGTH = 1.12;
/** Height up the staff where the flag's top corner is lashed. */
const STAFF_TOP_OFFSET = 0.86;

export class FlagSystem implements System, FlagService {
  readonly name = 'flag';
  readonly order = 55;

  /** Staff + hardware. Parented to the hand, or to the pole in the finale. */
  readonly object = new THREE.Group();

  private cloth!: VerletCloth;
  private view!: ClothMesh;
  private material!: THREE.MeshPhysicalMaterial | THREE.MeshStandardMaterial;
  private colourMap!: THREE.Texture;
  private clothMaps!: { normalMap: THREE.Texture; roughnessMap: THREE.Texture };

  private staff!: THREE.Mesh;
  private hardware = new THREE.Group();
  private halyardUp!: THREE.Mesh;
  private halyardDown!: THREE.Mesh;

  private readonly noise = new Simplex(4127);
  private simTime = 0;
  private accumulator = 0;
  private seeded = false;

  private readonly wind = new THREE.Vector3(1, 0, 0.2).normalize();
  private windStrength = 0.55;
  private windOverride = false;
  private windOverrideAge = 10;
  private gustPhase = 0;

  private pole?: THREE.Object3D;
  private poleTopY = 0;
  private hoistProgress = 0;
  private displayHoist = 0;

  /** Unit vectors of the current pinned edge, world space. */
  private readonly pinTop = new THREE.Vector3();
  private readonly pinDir = new THREE.Vector3(0, -1, 0);
  private readonly flyDir = new THREE.Vector3(1, 0, 0);
  private readonly poleFly = new THREE.Vector3(1, 0, 0);

  /* scratch */
  private readonly v = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  private readonly nrm = new THREE.Vector3();
  private readonly sun = new THREE.Vector3(0, 1, 0);
  private readonly bodyPos = new THREE.Vector3();
  private readonly qTmp = new THREE.Quaternion();
  private bodyYaw = 0;

  init(ctx: GameContext): void {
    const q = ctx.quality;

    /* ---- staff and hardware ---- */
    const wood = new THREE.MeshStandardMaterial({ color: 0x6b4a2f, roughness: 0.62, metalness: 0 });
    this.staff = new THREE.Mesh(
      new THREE.CylinderGeometry(0.014, 0.018, STAFF_LENGTH, q.tier === 'mobile' ? 6 : 10),
      wood,
    );
    // Grip at the origin: the staff runs from -0.26 below the fist to +0.86 above.
    this.staff.position.y = STAFF_LENGTH / 2 - 0.26;
    this.staff.castShadow = true;
    const finial = new THREE.Mesh(
      new THREE.SphereGeometry(0.022, 10, 8),
      new THREE.MeshStandardMaterial({ color: 0xd8b268, roughness: 0.35, metalness: 0.9 }),
    );
    finial.position.y = STAFF_TOP_OFFSET + 0.03;
    finial.castShadow = true;
    this.object.add(this.staff, finial, this.hardware);

    const metal = new THREE.MeshStandardMaterial({ color: 0xb9c0c8, roughness: 0.3, metalness: 0.95 });
    const ring = new THREE.TorusGeometry(0.02, 0.005, 6, 12);
    for (let i = 0; i < 2; i++) {
      const clip = new THREE.Mesh(ring, metal);
      clip.rotation.y = Math.PI / 2;
      clip.visible = false;
      this.hardware.add(clip);
    }
    const rope = new THREE.CylinderGeometry(0.005, 0.005, 1, 5);
    const ropeMat = new THREE.MeshStandardMaterial({ color: 0xdad2c2, roughness: 0.85 });
    this.halyardUp = new THREE.Mesh(rope, ropeMat);
    this.halyardDown = new THREE.Mesh(rope, ropeMat);
    this.halyardUp.visible = false;
    this.halyardDown.visible = false;
    this.hardware.add(this.halyardUp, this.halyardDown);

    /* ---- cloth ---- */
    const cols = Math.max(6, Math.round(q.clothResolution));
    const rows = Math.max(4, Math.round((cols * 2) / 3));
    this.cloth = new VerletCloth({
      cols,
      rows,
      spacingX: FLY / cols,
      spacingY: HOIST / rows,
      iterations: q.clothIterations,
      stretch: 0.9,
      shear: 0.5,
      bend: 0.2,
      // Bunting is light: a full 9.81 makes it hang like a curtain and it never
      // lifts convincingly at these wind strengths.
      gravity: -5.6,
      damping: 0.975,
      maxStretch: 1.05,
    });
    // The hoist edge is the pinned column, so that is the LRA anchor.
    this.cloth.configureLRA('column0');

    this.colourMap = makeFlagTexture(q.tier === 'mobile' ? 768 : 1536, q.anisotropy);
    this.clothMaps = makeClothMaps(q.tier === 'mobile' ? 128 : 256, q.anisotropy);
    this.clothMaps.normalMap.repeat.set(6, 4);
    this.clothMaps.roughnessMap.repeat.set(6, 4);
    this.material = this.makeMaterial(q);
    this.view = new ClothMesh(this.cloth, this.material, 'tiranga');
    ctx.scene.add(this.view.mesh);

    const character = ctx.services.get('character');
    if (character) character.flagHand.add(this.object);
    else ctx.scene.add(this.object);

    ctx.services.set('flag', this);
  }

  private makeMaterial(q: QualitySettings): THREE.MeshPhysicalMaterial | THREE.MeshStandardMaterial {
    const common: THREE.MeshStandardMaterialParameters = {
      map: this.colourMap,
      normalMap: this.clothMaps.normalMap,
      roughnessMap: this.clothMaps.roughnessMap,
      roughness: 1,
      metalness: 0,
      // Both faces of a flag are seen constantly. A real flag shows the design
      // mirrored on the reverse, which is exactly what a single texture on a
      // double-sided material produces; three flips the normal for back faces so
      // the lighting stays correct.
      side: THREE.DoubleSide,
      normalScale: new THREE.Vector2(0.55, 0.55),
      // Sun-through-cloth: modulated per frame in updateBacklight().
      emissive: new THREE.Color(0xffffff),
      emissiveMap: this.colourMap,
      emissiveIntensity: 0,
    };
    if (q.tier === 'mobile') return new THREE.MeshStandardMaterial(common);
    const m = new THREE.MeshPhysicalMaterial(common);
    m.sheen = 0.55;
    m.sheenRoughness = 0.6;
    m.sheenColor = new THREE.Color(0xffffff);
    return m;
  }

  applyQuality(q: QualitySettings, _ctx: GameContext): void {
    this.cloth.iterations = q.clothIterations;
  }

  /* ---------------------------------------------------------------- */
  /* FlagService                                                      */
  /* ---------------------------------------------------------------- */

  attachToPole(pole: THREE.Object3D, topLocalY: number): void {
    this.pole = pole;
    this.poleTopY = topLocalY;
    pole.add(this.object);
    this.object.position.set(0, 0, 0);
    this.object.rotation.set(0, 0, 0);
    this.staff.visible = false;
    this.hoistProgress = 0;
    this.displayHoist = 0;
    // Lock the fly direction at attach time from the prevailing wind, otherwise
    // the flag would swing around the pole every time a gust rotates. Stored in
    // pole space, because that is what the pin offset is expressed in.
    this.poleFly.copy(this.wind);
    this.poleFly.y = 0;
    if (this.poleFly.lengthSq() < 1e-4) this.poleFly.set(1, 0, 0);
    this.poleFly.normalize();
    pole.updateWorldMatrix(true, false);
    pole.getWorldQuaternion(this.qTmp).invert();
    this.poleFly.applyQuaternion(this.qTmp);
    this.poleFly.y = 0;
    if (this.poleFly.lengthSq() < 1e-4) this.poleFly.set(1, 0, 0);
    this.poleFly.normalize();
    for (const child of this.hardware.children) child.visible = true;
  }

  setHoistProgress(p: number): void {
    this.hoistProgress = saturate(p);
  }

  setWind(dir: THREE.Vector3, strength: number): void {
    if (dir.lengthSq() > 1e-6) this.wind.copy(dir).normalize();
    this.windStrength = strength;
    this.windOverride = true;
    this.windOverrideAge = 0;
  }

  followHand(hand: THREE.Object3D): void {
    if (this.object.parent === hand) return;
    this.pole = undefined;
    hand.add(this.object);
    this.object.position.set(0, 0, 0);
    this.object.rotation.set(0, 0, 0);
    this.staff.visible = true;
    for (const child of this.hardware.children) child.visible = false;
  }

  /* ---------------------------------------------------------------- */

  update(dt: number, ctx: GameContext): void {
    /* ---- wind source ---- */
    this.windOverrideAge += dt;
    if (this.windOverrideAge > 0.5) this.windOverride = false;
    if (!this.windOverride) {
      const weather = ctx.services.get('weather');
      if (weather) {
        this.wind.copy(weather.windDirection);
        if (this.wind.lengthSq() < 1e-6) this.wind.set(1, 0, 0);
        this.wind.normalize();
        this.windStrength = weather.windStrength;
      }
    }

    /* ---- hoist animation ---- */
    if (this.pole) {
      // Hauled, not teleported: a halyard has slack and the flag rises in a
      // slightly eased ramp with a little overshoot damping at the top.
      this.displayHoist = damp(this.displayHoist, this.hoistProgress, 3.2, dt);
    }

    const player = ctx.services.get('player');
    if (player) {
      this.bodyPos.copy(player.position);
      this.bodyYaw = player.yaw;
    }

    this.updatePinEdge();
    if (!this.seeded) this.seedShape();

    /* ---- fixed-step solve ---- */
    // Fixed substeps keep the cloth identical at any frame rate and make the
    // capture harness reproducible. Capped so a hitch cannot spiral.
    this.accumulator = Math.min(this.accumulator + dt, 0.1);
    let steps = 0;
    while (this.accumulator >= FIXED && steps < 3) {
      this.simulate(FIXED);
      this.accumulator -= FIXED;
      steps++;
    }
    if (steps > 0) this.view.sync();

    this.updateHardware();
    this.updateBacklight(ctx);
  }

  /** Recomputes the world-space pinned (hoist) edge from whatever we hang on. */
  private updatePinEdge(): void {
    if (this.pole) {
      const radius = 0.14;
      const y = 0.9 + this.displayHoist * Math.max(0, this.poleTopY - 0.9);
      this.v.set(this.poleFly.x * radius, y + HOIST, this.poleFly.z * radius);
      this.pole.localToWorld(this.v);
      this.pinTop.copy(this.v);
      this.pinDir.set(0, -1, 0);
      this.flyDir.copy(this.poleFly).transformDirection(this.pole.matrixWorld).normalize();
      return;
    }
    // In hand: the hoist edge runs down the staff from STAFF_TOP_OFFSET.
    this.object.updateWorldMatrix(true, false);
    this.v.set(0, STAFF_TOP_OFFSET, 0).applyMatrix4(this.object.matrixWorld);
    this.v2.set(0, STAFF_TOP_OFFSET - HOIST, 0).applyMatrix4(this.object.matrixWorld);
    this.pinTop.copy(this.v);
    this.pinDir.copy(this.v2).sub(this.v).normalize();
    // Fly direction starts perpendicular to the staff, biased downwind; the
    // solver takes over from there.
    this.flyDir.copy(this.wind).addScaledVector(this.pinDir, -this.wind.dot(this.pinDir));
    if (this.flyDir.lengthSq() < 1e-5) this.flyDir.set(1, 0, 0);
    this.flyDir.normalize();
  }

  /** Lays the sheet out in a plausible flying shape and pre-settles it. */
  private seedShape(): void {
    const { cols, rows } = this.cloth;
    for (let j = 0; j <= rows; j++) {
      const t = j / rows;
      for (let i = 0; i <= cols; i++) {
        const s = i / cols;
        // A shallow catenary droop plus a lifting curl towards the fly end.
        const droop = -0.1 * s * s;
        const curl = Math.sin(s * Math.PI * 1.2) * 0.05;
        this.v
          .copy(this.pinTop)
          .addScaledVector(this.pinDir, t * HOIST)
          .addScaledVector(this.flyDir, s * FLY)
          .addScaledVector(UP, droop + curl * (t - 0.5) * 0.8);
        this.cloth.place(this.cloth.index(i, j), this.v.x, this.v.y, this.v.z);
      }
    }
    this.pinEdge();
    // Pre-settle: ~1.3 s of simulation before the first visible frame so the
    // opening shot never shows a converging sheet.
    for (let k = 0; k < 80; k++) this.simulate(FIXED);
    this.view.sync();
    this.seeded = true;
  }

  private pinEdge(): void {
    const { rows } = this.cloth;
    for (let j = 0; j <= rows; j++) {
      this.v
        .copy(this.pinTop)
        .addScaledVector(this.pinDir, (j / rows) * HOIST);
      this.cloth.pin(this.cloth.index(0, j), this.v.x, this.v.y, this.v.z);
    }
  }

  private simulate(dt: number): void {
    this.simTime += dt;
    this.pinEdge();

    const cloth = this.cloth;
    const cols = cloth.cols;
    const rows = cloth.rows;
    cloth.clearForces();

    // Gusting: a slow envelope times a faster ripple, both from seeded noise, so
    // the flag snaps and then eases instead of buzzing at a fixed frequency.
    this.gustPhase = this.simTime * 0.37;
    const envelope =
      0.62 +
      0.38 * this.noise.noise2D(this.gustPhase, 1.7) +
      0.18 * this.noise.noise2D(this.simTime * 1.9, 5.3);
    // Tuned against the equilibrium angle: a flag aligns itself with the wind,
    // which kills most of the pressure term, so the *minimum* force (the 0.45
    // floor below) is what sets how proudly it flies. At windStrength 0.55 this
    // lands ~20 degrees below horizontal, which is what a stiff summit breeze
    // looks like; at 0.2 it droops to ~30 degrees.
    const base = (14 + 34 * this.windStrength) * Math.max(0.12, envelope);

    for (let j = 0; j <= rows; j++) {
      for (let i = 0; i <= cols; i++) {
        const v = cloth.index(i, j);
        if (cloth.pinned[v]) continue;
        const o = v * 3;
        // Local sheet normal from neighbours: wind pushes hardest on the parts
        // of the cloth that face it, which is what produces travelling ripples
        // rather than a uniformly billowing bag.
        this.sheetNormal(i, j, cols, rows);
        const facing = Math.abs(this.nrm.dot(this.wind));
        // Fly-end amplification: the free edge whips, the hoist edge cannot.
        const reach = 0.35 + 0.65 * (i / cols);
        const turb = this.noise.noise3D(
          cloth.pos[o] * 1.6 + this.simTime * 0.6,
          cloth.pos[o + 1] * 1.6,
          this.simTime * 2.4,
        );
        const drag = base * reach * (0.45 + 0.75 * facing);
        const flutter = base * 0.5 * reach * turb;
        cloth.addForce(
          v,
          this.wind.x * drag + this.nrm.x * flutter,
          // Constant lift on the fly end: flapping cloth generates its own, and
          // without it the free corner sags in a way real bunting never does.
          this.wind.y * drag * 0.5 + this.nrm.y * flutter + 2.2 * reach,
          this.wind.z * drag + this.nrm.z * flutter,
        );
      }
    }

    cloth.step(dt);
    if (!this.pole) this.collideBody();

    if (!cloth.isFinite()) {
      // Defensive: if anything ever diverges, rebuild the rest shape rather than
      // rendering NaN geometry (which would blank the whole draw call).
      this.seeded = false;
      this.seedShape();
    }
  }

  /**
   * Keeps the cloth out of the boy. Only an ellipse around his torso and head,
   * but that is the one collision that matters: with the staff over his right
   * shoulder, a wind swinging round behind him would otherwise drag the flag
   * straight through his cap.
   */
  private collideBody(): void {
    const cloth = this.cloth;
    const px = this.bodyPos.x;
    const pz = this.bodyPos.z;
    const py = this.bodyPos.y;
    const cy = Math.cos(-this.bodyYaw);
    const sy = Math.sin(-this.bodyYaw);
    const RX = 0.23;
    const RZ = 0.2;
    for (let v = 0; v < cloth.count; v++) {
      if (cloth.pinned[v]) continue;
      const o = v * 3;
      const y = cloth.pos[o + 1] - py;
      if (y < 0.35 || y > 1.5) continue;
      const dx = cloth.pos[o] - px;
      const dz = cloth.pos[o + 2] - pz;
      const lx = dx * cy + dz * sy;
      const lz = -dx * sy + dz * cy;
      const d = Math.hypot(lx / RX, lz / RZ);
      if (d >= 1 || d < 1e-5) continue;
      const push = (1 - d) / d;
      const nx = lx * push;
      const nz = lz * push;
      cloth.pos[o] += nx * cy - nz * sy;
      cloth.pos[o + 2] += nx * sy + nz * cy;
    }
  }

  /** Approximate normal at grid vertex (i,j) from its neighbours. */
  private sheetNormal(i: number, j: number, cols: number, rows: number): void {
    const c = this.cloth;
    const i0 = Math.max(0, i - 1);
    const i1 = Math.min(cols, i + 1);
    const j0 = Math.max(0, j - 1);
    const j1 = Math.min(rows, j + 1);
    const a = c.index(i0, j) * 3;
    const b = c.index(i1, j) * 3;
    const d = c.index(i, j0) * 3;
    const e = c.index(i, j1) * 3;
    this.v.set(c.pos[b] - c.pos[a], c.pos[b + 1] - c.pos[a + 1], c.pos[b + 2] - c.pos[a + 2]);
    this.v2.set(c.pos[e] - c.pos[d], c.pos[e + 1] - c.pos[d + 1], c.pos[e + 2] - c.pos[d + 2]);
    this.nrm.crossVectors(this.v2, this.v);
    const l = this.nrm.length();
    if (l < 1e-6) this.nrm.set(0, 0, 1);
    else this.nrm.divideScalar(l);
  }

  /** Halyard + clips, only visible once the flag is on the pole. */
  private updateHardware(): void {
    if (!this.pole) return;
    const clipA = this.hardware.children[0] as THREE.Mesh;
    const clipB = this.hardware.children[1] as THREE.Mesh;
    const radius = 0.13;
    const topY = 0.9 + this.displayHoist * Math.max(0, this.poleTopY - 0.9) + HOIST;
    const botY = topY - HOIST;
    const fx = this.poleFly.x * radius;
    const fz = this.poleFly.z * radius;
    clipA.position.set(fx, topY, fz);
    clipB.position.set(fx, botY, fz);

    // Two rope runs: pulley at the top of the pole down to the top clip, and the
    // hauling part continuing from the bottom clip to the cleat at the base.
    const span = Math.max(0.001, this.poleTopY + 0.35 - topY);
    this.halyardUp.scale.set(1, span, 1);
    this.halyardUp.position.set(fx, topY + span / 2, fz);
    this.halyardDown.scale.set(1, Math.max(0.001, botY), 1);
    this.halyardDown.position.set(fx * 0.85, botY / 2, fz * 0.85);
  }

  /**
   * Sun through cloth. Real bunting glows when backlit; we approximate it by
   * raising a colour-mapped emissive term when the sun is behind the sheet.
   * Cheaper than transmission, and it does not need an extra render pass (which
   * would fight the post stack).
   */
  private updateBacklight(ctx: GameContext): void {
    const sky = ctx.services.get('sky');
    if (!sky) return;
    this.sun.copy(sky.sunDirection);
    // Average sheet normal from the middle of the flag.
    this.sheetNormal(
      Math.floor(this.cloth.cols / 2),
      Math.floor(this.cloth.rows / 2),
      this.cloth.cols,
      this.cloth.rows,
    );
    this.v.copy(ctx.camera.position).sub(this.pinTop);
    const towardsCamera = this.v.lengthSq() > 1e-6 ? this.v.normalize() : this.v.set(0, 0, 1);
    // Backlit when the sun and the camera are on opposite sides of the sheet.
    const sunSide = this.nrm.dot(this.sun);
    const camSide = this.nrm.dot(towardsCamera);
    const backlit = sunSide * camSide < 0 ? Math.min(Math.abs(sunSide), Math.abs(camSide)) : 0;
    const target = smoothstep(0, 0.7, backlit) * 0.42;
    this.material.emissiveIntensity = damp(this.material.emissiveIntensity, target, 6, 1 / 60);
  }

  get hoistProgressValue(): number {
    return this.hoistProgress;
  }

  dispose(): void {
    this.view.dispose();
    this.material.dispose();
    this.colourMap.dispose();
    this.clothMaps.normalMap.dispose();
    this.clothMaps.roughnessMap.dispose();
    this.staff.geometry.dispose();
  }
}

const FIXED = 1 / 60;
const UP = new THREE.Vector3(0, 1, 0);
