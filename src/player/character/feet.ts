import * as THREE from 'three';
import { damp, lerp, saturate, smoothstep } from '../../core/noise';
import { BIND, METRICS } from './rig';

/**
 * FOOT PLANNER
 * ============
 * Produces world-space ankle targets for the leg IK. The single job of this
 * class is that feet never slide, never float and never sink.
 *
 * How the no-slide guarantee works:
 *  - the gait cycle is advanced by DISTANCE TRAVELLED, not by time, so one full
 *    cycle always covers exactly two stride lengths on the ground;
 *  - while a foot is in stance it is *locked* to the world position where it
 *    landed. It is not re-derived from the body each frame, so it physically
 *    cannot drift. In the character's local space that reads as the foot
 *    sweeping backwards under him, which is what real walking looks like;
 *  - a swinging foot aims at where the body *will be* when the swing ends
 *    (position + velocity * remaining swing time). Aiming at the current
 *    position makes the target recede every frame and the foot lands short,
 *    which then shows up as a skate.
 *
 * Ground contact:
 *  - the plant height is sampled at the plant point and then tracked with a
 *    damped follow, so snow deformation under the boot does not pop the foot;
 *  - the surface normal is kept per foot so the ankle can match the slope;
 *  - the pelvis is lowered by a fraction of the height difference between the
 *    two feet, which is how a real body copes with uneven ground.
 */

/** Height of the ankle joint above the sole. Matches the boot geometry. */
export const ANKLE_HEIGHT = METRICS.footY;

/** thigh + shin, from the bind table. */
export const LEG_REACH =
  Math.hypot(
    BIND.shinL[0] - BIND.thighL[0],
    BIND.shinL[1] - BIND.thighL[1],
    BIND.shinL[2] - BIND.thighL[2],
  ) +
  Math.hypot(
    BIND.footL[0] - BIND.shinL[0],
    BIND.footL[1] - BIND.shinL[1],
    BIND.footL[2] - BIND.shinL[2],
  );

export type GroundFn = (x: number, z: number, outNormal: THREE.Vector3) => number;

export interface FootInput {
  dt: number;
  position: THREE.Vector3;
  yaw: number;
  velocity: THREE.Vector3;
  speed: number;
  gait: number;
  grounded: boolean;
  /** 0 disables cycle advance (airborne, cinematic holds). */
  strideScale: number;
  liftScale: number;
  ground: GroundFn;
}

export interface Foot {
  side: 1 | -1;
  /** Ground contact point the foot is currently locked to. */
  lock: THREE.Vector3;
  /** Live contact point (equals lock during stance, interpolates in swing). */
  contact: THREE.Vector3;
  normal: THREE.Vector3;
  liftFrom: THREE.Vector3;
  planted: boolean;
  /** Ankle pitch from the gait cycle: heel strike / toe off. */
  pitch: number;
  toe: number;
  /** 1 while the sole is flat on the ground, for slope alignment. */
  plantWeight: number;
  /**
   * How much of the body weight this foot carries, 0..1. Distinct from
   * plantWeight: a heel strike has the sole tilted (low plantWeight) but is
   * already taking load (support 1). Only this drives the hip solve.
   */
  support: number;
  shuffle: number;
  shuffleFrom: THREE.Vector3;
}

const MOVE_EPS = 0.32;

function makeFoot(side: 1 | -1): Foot {
  return {
    side,
    lock: new THREE.Vector3(),
    contact: new THREE.Vector3(),
    normal: new THREE.Vector3(0, 1, 0),
    liftFrom: new THREE.Vector3(),
    planted: true,
    pitch: 0,
    toe: 0,
    plantWeight: 1,
    support: 1,
    shuffle: -1,
    shuffleFrom: new THREE.Vector3(),
  };
}

export class FootPlanner {
  /** 0..1 gait cycle. Left foot strikes at 0, right foot at 0.5. */
  cycle = 0;
  readonly left = makeFoot(1);
  readonly right = makeFoot(-1);
  /**
   * World-space height the hip joints want to be at, given where the feet are.
   * Solved from leg geometry rather than authored: for each foot we compute the
   * tallest hip that can still *reach* that foot, and take the lower of the two.
   * That single line produces the vault over the stance leg, the dip at
   * touchdown, the crouch on uneven ground and the sink into a long stride — and
   * guarantees the IK is never asked for a target it cannot hit, which is what
   * would otherwise show up as a floating foot.
   */
  hipTargetY = 0;
  /** Lowest sole height this frame, world space. */
  lowestY = 0;

  /** Usable leg length: thigh + shin, kept just short of the singularity. */
  private readonly reach: number;
  private wasGrounded = true;
  private initialised = false;
  private shuffleCooldown = 0;
  private readonly fwd = new THREE.Vector3();
  private readonly left3 = new THREE.Vector3();
  private readonly tmp = new THREE.Vector3();
  private readonly tmpN = new THREE.Vector3();
  private readonly hipPos = new THREE.Vector3();

  constructor(legReach = LEG_REACH) {
    this.reach = legReach * 0.995;
  }

  /** Forward direction of the character in world space (yaw about +Y). */
  private basis(yaw: number): void {
    this.fwd.set(Math.sin(yaw), 0, Math.cos(yaw));
    this.left3.set(Math.cos(yaw), 0, -Math.sin(yaw));
  }

  private restPoint(f: Foot, i: FootInput, out: THREE.Vector3): THREE.Vector3 {
    out.copy(i.position)
      .addScaledVector(this.left3, f.side * METRICS.footHalfWidth)
      .addScaledVector(this.fwd, 0.005);
    out.y = i.ground(out.x, out.z, this.tmpN);
    return out;
  }

  reset(i: FootInput): void {
    this.basis(i.yaw);
    for (const f of [this.left, this.right]) {
      this.restPoint(f, i, f.lock);
      f.contact.copy(f.lock);
      f.normal.copy(this.tmpN);
      f.planted = true;
      f.pitch = 0;
      f.toe = 0;
      f.plantWeight = 1;
      f.support = 1;
      f.shuffle = -1;
    }
    this.cycle = 0;
    this.initialised = true;
  }

  update(i: FootInput): void {
    if (!this.initialised) this.reset(i);
    this.basis(i.yaw);

    const gait = saturate(i.gait);
    // Stride (metres of ground per step) is what sets the cadence. These numbers
    // come from the body: a 0.64 m leg cannot take a 1.5 m step at a walk, and a
    // 7 m/s sprint on short legs needs a long stride or the legs windmill.
    const strideLen = lerp(0.42, 1.45, Math.pow(gait, 0.9));
    // How far ahead of the hip the foot plants. Bounded by leg length, not taste.
    const ahead = lerp(0.2, 0.28, gait);
    // Duty factor is DERIVED, not authored: while a foot is locked the body
    // travels duty * 2 * stride, and the foot can only sweep 2 * ahead beneath
    // him. Anything larger would drag the locked foot out of reach — which is
    // precisely the mistake that produces skating feet.
    const duty = Math.min(0.62, Math.max(0.17, ahead / strideLen));
    const moving = i.grounded && i.speed > MOVE_EPS && i.strideScale > 0.01;

    if (moving) {
      // Distance-based phase: one cycle == two strides, always.
      this.cycle = (this.cycle + (i.speed * i.dt) / (2 * strideLen)) % 1;
    }

    const justLanded = i.grounded && !this.wasGrounded;
    this.wasGrounded = i.grounded;
    if (justLanded) {
      // Re-plant both feet under the body at the instant of contact, and start
      // the cycle from scratch so the next step is a full one.
      this.basis(i.yaw);
      for (const f of [this.left, this.right]) {
        this.restPoint(f, i, f.lock);
        f.normal.copy(this.tmpN);
        f.planted = true;
        f.shuffle = -1;
      }
      this.cycle = 0.02;
    }

    this.shuffleCooldown = Math.max(0, this.shuffleCooldown - i.dt);
    this.step(this.left, 0, i, duty, strideLen, ahead, gait, moving);
    this.step(this.right, 0.5, i, duty, strideLen, ahead, gait, moving);

    this.lowestY = Math.min(this.left.contact.y, this.right.contact.y);

    // Blend each foot's geometric limit in by how much load it is carrying, then
    // take the lower. A foot in mid-flight is trailing or reaching far from the
    // hips and must not be allowed to crouch him; a foot arriving at touchdown
    // pulls the hips down progressively, which is exactly the sink you see in
    // slow-motion running footage.
    const natural = i.position.y + METRICS.standHeight;
    const eL = natural + (this.hipCandidate(this.left, i) - natural) * saturate(this.left.support);
    const eR = natural + (this.hipCandidate(this.right, i) - natural) * saturate(this.right.support);
    this.hipTargetY = Math.min(eL, eR);
  }

  /** Pulls a foot's contact point inside the leg's reachable sphere. */
  private clampReach(f: Foot, i: FootInput): void {
    // Uses last frame's hip height: it is a smooth quantity, and using it here
    // avoids a circular dependency with the hip solve.
    const hipY = this.hipTargetY > 0 ? this.hipTargetY : i.position.y + METRICS.standHeight;
    this.hipPos.set(
      i.position.x + this.left3.x * f.side * METRICS.hipHalfWidth,
      hipY,
      i.position.z + this.left3.z * f.side * METRICS.hipHalfWidth,
    );
    this.tmp.copy(f.contact);
    this.tmp.y += ANKLE_HEIGHT;
    this.tmp.sub(this.hipPos);
    const d = this.tmp.length();
    const max = this.reach * 0.995;
    if (d <= max || d < 1e-6) return;
    this.tmp.multiplyScalar(max / d).add(this.hipPos);
    f.contact.set(this.tmp.x, this.tmp.y - ANKLE_HEIGHT, this.tmp.z);
  }

  /** Tallest hip height from which this foot is still reachable. */
  private hipCandidate(f: Foot, i: FootInput): number {
    this.hipPos
      .copy(i.position)
      .addScaledVector(this.left3, f.side * METRICS.hipHalfWidth);
    const hx = Math.hypot(f.contact.x - this.hipPos.x, f.contact.z - this.hipPos.z);
    const vertical = Math.sqrt(Math.max(0.09, this.reach * this.reach - hx * hx));
    return f.contact.y + ANKLE_HEIGHT + vertical;
  }

  private step(
    f: Foot,
    offset: number,
    i: FootInput,
    duty: number,
    strideLen: number,
    ahead: number,
    gait: number,
    moving: boolean,
  ): void {
    if (!moving) {
      this.idleFoot(f, i);
      return;
    }
    f.shuffle = -1;

    const phase = (this.cycle + offset) % 1;
    const cycleTime = (2 * strideLen) / Math.max(0.001, i.speed);

    if (phase < duty) {
      /* ---- stance: locked to the ground ---- */
      const ph = phase / duty;
      if (!f.planted) {
        // Touchdown. Lock where the swing actually finished rather than at some
        // recomputed ideal: the swing target already converges on the predicted
        // plant point, so this is both continuous (no pop) and exact (no slide).
        f.lock.copy(f.contact);
        f.lock.y = i.ground(f.lock.x, f.lock.z, this.tmpN);
        f.normal.copy(this.tmpN);
        f.planted = true;
      }
      // Track the ground under the locked point: footprints deform the snow, and
      // a hard re-sample would pop, so follow it with a damped spring.
      const gy = i.ground(f.lock.x, f.lock.z, this.tmpN);
      f.lock.y = damp(f.lock.y, gy, 12, i.dt);
      f.normal.lerp(this.tmpN, 1 - Math.exp(-14 * i.dt)).normalize();
      f.contact.copy(f.lock);

      const heel = 1 - smoothstep(0, 0.22, ph);
      const push = smoothstep(0.7, 1, ph);
      // Heel strike leaves the toe up, then the foot rolls flat, then the ankle
      // extends hard into the push-off.
      f.pitch = -0.24 * heel + (0.34 + 0.32 * gait) * push;
      f.toe = -0.45 * push;
      f.plantWeight = 1 - Math.max(heel * 0.7, push * 0.85);
      f.support = 1;
    } else {
      /* ---- swing ---- */
      const sp = (phase - duty) / (1 - duty);
      if (f.planted) {
        f.planted = false;
        f.liftFrom.copy(f.lock);
      }
      const swingTime = (1 - duty) * cycleTime;
      const remaining = (1 - sp) * swingTime;

      // Predicted landing spot: where the body will BE when the swing ends, plus
      // the fixed lead `ahead`. Aiming at where the body is *now* makes the
      // target recede every frame, the foot lands short, and the error shows up
      // as a skate on the next stance.
      this.tmp
        .copy(i.position)
        .addScaledVector(i.velocity, remaining)
        .addScaledVector(this.left3, f.side * METRICS.footHalfWidth)
        .addScaledVector(this.fwd, ahead);
      const gy = i.ground(this.tmp.x, this.tmp.z, this.tmpN);
      this.tmp.y = gy;

      const k = smoothstep(0, 1, sp);
      f.contact.lerpVectors(f.liftFrom, this.tmp, k);
      // Swing arc, peaking slightly before the middle like a real leg.
      const liftH = lerp(0.045, 0.17, gait) * i.liftScale;
      f.contact.y += liftH * Math.sin(Math.PI * Math.pow(sp, 0.82));
      f.normal.lerp(this.tmpN, 1 - Math.exp(-8 * i.dt)).normalize();

      // A swinging foot may be asked for a pose the leg cannot reach (a trailing
      // foot just after push-off, a long reach before touchdown). Clamp the
      // trajectory into the reachable sphere here rather than letting the IK
      // solver clamp it: the solver's clamp silently moves the foot off its
      // target, and "the foot is not where the planner thinks it is" is how
      // sliding and floating creep back in.
      this.clampReach(f, i);
      f.pitch = lerp(0.42, -0.2, smoothstep(0, 0.4, sp)) + 0.1 * smoothstep(0.75, 1, sp);
      f.toe = -0.4 * (1 - smoothstep(0, 0.25, sp));
      f.plantWeight = smoothstep(0.85, 1, sp);
      // Load transfers to the leading foot only as it arrives, which is what
      // makes the hips sink into a stride instead of snapping down on contact.
      f.support = smoothstep(0.72, 1, sp);
    }
  }

  /**
   * Standing still. Feet stay exactly where they are — that is the whole point —
   * but if the body has turned or drifted far enough that the stance is broken,
   * one foot takes a short corrective step. Without this the legs slowly do the
   * splits when the player pivots in place.
   */
  private idleFoot(f: Foot, i: FootInput): void {
    const other = f === this.left ? this.right : this.left;
    this.restPoint(f, i, this.tmp);
    const err = Math.hypot(this.tmp.x - f.lock.x, this.tmp.z - f.lock.z);

    if (f.shuffle < 0) {
      if (err > 0.2 && other.shuffle < 0 && this.shuffleCooldown <= 0) {
        f.shuffle = 0;
        f.shuffleFrom.copy(f.lock);
        this.shuffleCooldown = 0.18;
      }
    }

    if (f.shuffle >= 0) {
      f.shuffle += i.dt / 0.26;
      const sp = saturate(f.shuffle);
      f.contact.lerpVectors(f.shuffleFrom, this.tmp, smoothstep(0, 1, sp));
      f.contact.y += 0.05 * Math.sin(Math.PI * sp);
      f.pitch = -0.12 * Math.sin(Math.PI * sp);
      f.toe = 0;
      f.plantWeight = 1 - Math.sin(Math.PI * sp) * 0.8;
      f.support = 1 - Math.sin(Math.PI * sp) * 0.9;
      f.normal.copy(this.tmpN);
      if (sp >= 1) {
        f.lock.copy(this.tmp);
        f.shuffle = -1;
        f.planted = true;
      }
      return;
    }

    const gy = i.ground(f.lock.x, f.lock.z, this.tmpN);
    f.lock.y = damp(f.lock.y, gy, 10, i.dt);
    f.normal.lerp(this.tmpN, 1 - Math.exp(-10 * i.dt)).normalize();
    f.contact.copy(f.lock);
    f.pitch = damp(f.pitch, 0, 8, i.dt);
    f.toe = damp(f.toe, 0, 8, i.dt);
    f.plantWeight = damp(f.plantWeight, 1, 8, i.dt);
    f.support = damp(f.support, 1, 8, i.dt);
    f.planted = true;
  }
}
