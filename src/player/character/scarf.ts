import * as THREE from 'three';
import { Simplex } from '../../core/noise';
import { ClothMesh } from '../flag/ClothMesh';
import { VerletCloth } from '../flag/VerletCloth';

/**
 * The muffler tail: a small simulated strip hanging off the scarf wrapped round
 * his neck. Same solver as the flag, in world space, so it inherits his motion —
 * it trails when he runs and settles when he stops, which is the cheapest
 * possible way to make a static garment look alive.
 *
 * It also collides against a coarse torso ellipse so it cannot pass through his
 * chest. That is the only self/body collision in the character; it is worth it
 * because a scarf clipping through a jacket is immediately obvious.
 */

/** Chest-bone local. Sits *on* the wrapped scarf at the back left of the neck —
 *  a knot floating a few centimetres off the wool is instantly readable as a
 *  detached sheet, so this is fitted to the wrap radius in mesh.ts. */
const KNOT_LOCAL = new THREE.Vector3(0.05, 0.048, -0.082);

export class ScarfTail {
  readonly object: THREE.Mesh;
  private readonly cloth: VerletCloth;
  private readonly view: ClothMesh;
  private readonly noise = new Simplex(9182);
  private readonly axis = new THREE.Vector3();
  private readonly knot = new THREE.Vector3();
  private simTime = 0;
  private seeded = false;

  constructor(material: THREE.Material, lowTier: boolean) {
    // Enough columns to actually curl: a 2-wide strip can only ever be a flat
    // sheet, which is what made the tail read as a plastic bag rather than wool.
    const cols = lowTier ? 1 : 3;
    // 0.10 x 0.23 rather than 0.07 x 0.20. At the old aspect the tail rendered as
    // a narrow grey sliver beside his back, and a sliver at gameplay distance
    // reads as a stray polygon rather than as the end of a muffler; it needs
    // enough width that its shape is legible and enough length to drape.
    const rows = lowTier ? 5 : 7;
    this.cloth = new VerletCloth({
      cols,
      rows,
      spacingX: 0.1 / cols,
      spacingY: 0.033,
      iterations: lowTier ? 3 : 5,
      stretch: 0.94,
      shear: 0.6,
      bend: 0.3,
      // Knitted wool is heavy and lifeless compared to flag bunting.
      gravity: -10.5,
      damping: 0.955,
      maxStretch: 1.04,
    });
    // Pinned along its top row, so distances are measured down the strip.
    this.cloth.configureLRA('row0');
    this.view = new ClothMesh(this.cloth, material, 'scarf-tail');
    this.object = this.view.mesh;
  }

  /** Places the strip hanging straight down from the anchor. */
  private seed(anchor: THREE.Object3D): void {
    const { cols, rows } = this.cloth;
    this.pinRow(anchor);
    for (let j = 1; j <= rows; j++) {
      for (let i = 0; i <= cols; i++) {
        const top = this.cloth.index(i, 0);
        const v = this.cloth.index(i, j);
        this.cloth.place(
          v,
          this.cloth.pos[top * 3],
          this.cloth.pos[top * 3 + 1] - j * this.cloth.spacingY,
          this.cloth.pos[top * 3 + 2] - j * this.cloth.spacingY * 0.25,
        );
      }
    }
    this.seeded = true;
  }

  private pinRow(anchor: THREE.Object3D): void {
    const { cols } = this.cloth;
    this.knot.copy(KNOT_LOCAL);
    anchor.localToWorld(this.knot);
    // Pin span along the anchor's local X so the top edge stays flat on his chest.
    this.axis.set(1, 0, 0).transformDirection(anchor.matrixWorld);
    const width = this.cloth.spacingX * cols;
    for (let i = 0; i <= cols; i++) {
      const t = i / cols - 0.5;
      this.cloth.pin(
        this.cloth.index(i, 0),
        this.knot.x + this.axis.x * t * width,
        this.knot.y + this.axis.y * t * width,
        this.knot.z + this.axis.z * t * width,
      );
    }
  }

  /**
   * @param bodyPos  character root world position (for the torso collider)
   * @param yaw      character facing
   */
  update(
    dt: number,
    anchor: THREE.Object3D,
    wind: THREE.Vector3,
    windStrength: number,
    bodyPos: THREE.Vector3,
    yaw: number,
  ): void {
    if (!this.seeded) this.seed(anchor);
    this.simTime += dt;
    this.pinRow(anchor);

    const cloth = this.cloth;
    cloth.clearForces();
    const gust = 1 + 0.45 * this.noise.noise2D(this.simTime * 0.9, 4.1);
    // Wool is heavy. At (1.9 + 5.4w) the tail stood almost straight out from his
    // back as a flat plate, which reads as a detached sheet of card rather than a
    // muffler; it needs to trail and sag so the eye connects it to the wrap.
    // Weaker still. Any steady wind lifted the tail clear of his back, and a
    // strip with daylight between it and the body is read as detached geometry
    // no matter how well it is shaded. It should lift and trail, not fly.
    const mag = (0.62 + 1.5 * windStrength) * gust;
    for (let v = 0; v < cloth.count; v++) {
      if (cloth.pinned[v]) continue;
      const o = v * 3;
      const flutter = this.noise.noise3D(
        cloth.pos[o] * 2.4,
        cloth.pos[o + 1] * 2.4,
        this.simTime * 2.2,
      );
      cloth.addForce(
        v,
        wind.x * mag + flutter * 2.4,
        wind.y * mag * 0.4 + flutter * 1.6,
        wind.z * mag + flutter * 2.4,
      );
    }
    cloth.step(dt);
    this.collideTorso(bodyPos, yaw);
    this.view.sync();
  }

  /** Pushes vertices out of a coarse ellipse around the chest and hips. */
  private collideTorso(bodyPos: THREE.Vector3, yaw: number): void {
    const cloth = this.cloth;
    const cy = Math.cos(-yaw);
    const sy = Math.sin(-yaw);
    const RX = 0.19;
    const RZ = 0.155;
    for (let v = 0; v < cloth.count; v++) {
      if (cloth.pinned[v]) continue;
      const o = v * 3;
      const dx = cloth.pos[o] - bodyPos.x;
      const dz = cloth.pos[o + 2] - bodyPos.z;
      const y = cloth.pos[o + 1] - bodyPos.y;
      if (y < 0.45 || y > 1.03) continue;
      // Rotate into character space (inverse yaw).
      const lx = dx * cy + dz * sy;
      const lz = -dx * sy + dz * cy;
      const d = Math.hypot(lx / RX, lz / RZ);
      if (d >= 1 || d < 1e-5) continue;
      const push = (1 - d) / d;
      const nx = lx * push;
      const nz = lz * push;
      // Back to world space.
      cloth.pos[o] += nx * cy - nz * sy;
      cloth.pos[o + 2] += nx * sy + nz * cy;
    }
  }

  dispose(): void {
    this.view.dispose();
  }
}
