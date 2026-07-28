import * as THREE from 'three';
import { saturate, smoothstep } from '../../core/noise';
import type { PlayerState } from '../../core/types';
import type { Rig } from './rig';

/**
 * PROCEDURAL POSE MACHINE
 * =======================
 * Every state writes a flat array of *semantic* channels (swing, abduct, elbow
 * bend, pelvis offset...) rather than bone quaternions. Two reasons:
 *
 *  1. Cross-fading is a lerp over one array, so transitions between any two
 *     states are automatic and cannot pop. On a state change we snapshot the
 *     current channels and fade from that snapshot to the live target, which is
 *     the same thing an animation system does when it blends out an old clip.
 *  2. Mirroring lives in exactly one place (`applyPose`), so a left/right sign
 *     error can only ever be written once.
 *
 * Sign conventions (character faces +Z, +X is his LEFT):
 *   swing  > 0 : limb forward        abduct > 0 : limb away from the body
 *   elbow  > 0 : elbow flexed        knee   > 0 : knee flexed (heel back)
 *   spineRX> 0 : lean forward        pelvisRZ > 0: right hip drops
 */

export const CH = {
  pelvisX: 0, pelvisY: 1, pelvisZ: 2, pelvisRX: 3, pelvisRY: 4, pelvisRZ: 5,
  spineRX: 6, spineRY: 7, spineRZ: 8,
  chestRX: 9, chestRY: 10, chestRZ: 11,
  neckRX: 12, neckRY: 13, neckRZ: 14,
  headRX: 15, headRY: 16, headRZ: 17,
  clavLFwd: 18, clavLUp: 19, clavRFwd: 20, clavRUp: 21,
  aLswing: 22, aLabduct: 23, aLtwist: 24, aLelbow: 25, aLwristX: 26, aLwristZ: 27,
  aRswing: 28, aRabduct: 29, aRtwist: 30, aRelbow: 31, aRwristX: 32, aRwristZ: 33,
  lLswing: 34, lLabduct: 35, lLtwist: 36, lLknee: 37, lLankle: 38, lLtoe: 39,
  lRswing: 40, lRabduct: 41, lRtwist: 42, lRknee: 43, lRankle: 44, lRtoe: 45,
  ikWeight: 46, stride: 47, lift: 48, headLevel: 49, footSplay: 50,
} as const;

export const CH_COUNT = 51;

export interface PoseInput {
  state: PlayerState;
  gait: number;
  /** Gait cycle 0..1, advanced by distance travelled (not by time). */
  cycle: number;
  speed: number;
  vy: number;
  grounded: boolean;
  /** Metres between the soles and the ground while airborne. */
  clearance: number;
  climbPhase: number;
  hoistPhase: number;
  /** Character-space acceleration, for the lean-into-acceleration layer. */
  accelF: number;
  accelS: number;
  /** Landing absorption, 1 at touchdown and decaying. */
  impact: number;
  /** 0..1 strength of the flag-carrying constraint on the right arm. */
  carry: number;
  /** Seconds spent in the current state. */
  stateTime: number;
  /** Continuous clock for breathing / shiver / idle noise. */
  clock: number;
}

/** How fast each state fades in. Snappy for impacts, languid for idle. */
const BLEND_TIME: Partial<Record<PlayerState, number>> = {
  idle: 0.34,
  walk: 0.2,
  run: 0.18,
  jump: 0.09,
  fall: 0.16,
  land: 0.08,
  climb: 0.4,
  hoist: 0.45,
  dead: 0.22,
  celebrate: 0.35,
  cinematic: 0.6,
};

export class Poser {
  readonly channels = new Float32Array(CH_COUNT);
  private target = new Float32Array(CH_COUNT);
  private from = new Float32Array(CH_COUNT);
  private blendT = 1;
  private blendDur = 0.3;
  private lastState: PlayerState | null = null;

  /** Recomputes `channels` for this frame. */
  update(input: PoseInput, dt: number): Float32Array {
    if (input.state !== this.lastState) {
      this.from.set(this.channels);
      this.blendT = 0;
      this.blendDur = BLEND_TIME[input.state] ?? 0.25;
      this.lastState = input.state;
    }

    base(this.target, input);
    switch (input.state) {
      case 'walk':
      case 'run':
        locomotion(this.target, input);
        break;
      case 'jump':
        airborne(this.target, input, true);
        break;
      case 'fall':
        airborne(this.target, input, false);
        break;
      case 'climb':
        climb(this.target, input);
        break;
      case 'hoist':
        hoist(this.target, input);
        break;
      case 'dead':
        dead(this.target, input);
        break;
      case 'celebrate':
        celebrate(this.target, input);
        break;
      case 'cinematic':
        cinematic(this.target, input);
        break;
      case 'land':
      case 'idle':
      default:
        idle(this.target, input);
        break;
    }
    // Layers that must survive every state: the load in his hand, the shiver at
    // altitude, and the knee-absorption after a landing.
    carryLayer(this.target, input);
    impactLayer(this.target, input);

    this.blendT = Math.min(1, this.blendT + dt / Math.max(1e-4, this.blendDur));
    const k = smoothstep(0, 1, this.blendT);
    for (let i = 0; i < CH_COUNT; i++) {
      this.channels[i] = this.from[i] + (this.target[i] - this.from[i]) * k;
    }
    return this.channels;
  }
}

/* ------------------------------------------------------------------ */
/* generators                                                          */
/* ------------------------------------------------------------------ */

function base(o: Float32Array, i: PoseInput): void {
  o.fill(0);
  // A relaxed standing pose: pelvis a touch below bind so the knees keep a
  // little bend (a locked-straight leg is both ugly and singular for the IK).
  o[CH.pelvisY] = -0.012;
  o[CH.spineRX] = 0.035;
  o[CH.chestRX] = 0.02;
  o[CH.neckRX] = -0.03;
  o[CH.headRX] = -0.02;
  // 0.16 rad of standing abduction, up from 0.10. The rig holds the arm chain
  // close in to the ribcage (which is what stopped the free arm being swallowed
  // by the jacket), and the cost of that is that a dead-vertical arm has almost
  // no gap to its own flank. A real relaxed arm is not vertical; this is the
  // ~9 degrees that keeps a sliver of background between sleeve and body at
  // gameplay distance, which is what makes the second arm readable.
  o[CH.aLabduct] = 0.185;
  o[CH.aRabduct] = 0.185;
  o[CH.aLelbow] = 0.3;
  o[CH.aRelbow] = 0.3;
  o[CH.lLknee] = 0.05;
  o[CH.lRknee] = 0.05;
  o[CH.ikWeight] = 1;
  o[CH.stride] = 1;
  o[CH.lift] = 1;
  o[CH.headLevel] = 0.55;
  o[CH.footSplay] = 0.06;
  void i;
}

function breath(o: Float32Array, clock: number, rate: number, depth: number): void {
  // Chest lifts, shoulders roll back, belly follows a beat later: the phase
  // offset is what makes it read as breathing rather than as a pulsing scale.
  const b = Math.sin(clock * rate * Math.PI * 2);
  o[CH.chestRX] -= 0.022 * depth * b;
  o[CH.spineRX] += 0.008 * depth * b;
  o[CH.clavLUp] += 0.02 * depth * b;
  o[CH.clavRUp] += 0.02 * depth * b;
  o[CH.neckRX] += 0.01 * depth * Math.sin(clock * rate * Math.PI * 2 - 0.6);
}

function shiver(o: Float32Array, clock: number, amount: number): void {
  if (amount <= 0) return;
  // Two incommensurate frequencies so it never looks like a clean oscillation.
  const a = Math.sin(clock * 58.1) * 0.5 + Math.sin(clock * 37.3) * 0.5;
  const b = Math.sin(clock * 44.7 + 1.1);
  o[CH.clavLUp] += 0.014 * amount * a;
  o[CH.clavRUp] += 0.014 * amount * b;
  o[CH.spineRX] += 0.005 * amount * a;
  o[CH.aLelbow] += 0.02 * amount * a;
  o[CH.aRelbow] += 0.012 * amount * b;
  o[CH.headRZ] += 0.006 * amount * b;
}

function idle(o: Float32Array, i: PoseInput): void {
  breath(o, i.clock, 0.28, 1);
  shiver(o, i.clock, 0.55);

  // Slow weight shift from one leg to the other, with the torso counteracting
  // so the head stays over the feet.
  const s = Math.sin(i.clock * 0.34 * Math.PI * 2);
  const s2 = Math.sin(i.clock * 0.19 * Math.PI * 2 + 1.7);
  o[CH.pelvisX] += 0.016 * s;
  o[CH.pelvisRZ] += 0.03 * s;
  o[CH.spineRZ] -= 0.02 * s;
  o[CH.headRZ] -= 0.012 * s;
  o[CH.headRY] += 0.09 * s2;
  o[CH.neckRY] += 0.05 * s2;
  o[CH.pelvisY] -= 0.006 * (0.5 + 0.5 * s);

  // Hand drawn in towards the body for warmth — but the arm stays off the flank,
  // otherwise the idle pose is the one pose where he loses an arm again.
  o[CH.aLelbow] += 0.35;
  o[CH.aLabduct] += 0.03;
  o[CH.footSplay] = 0.11;
}

function locomotion(o: Float32Array, i: PoseInput): void {
  const g = saturate(i.gait);
  const p = i.cycle;
  const tau = Math.PI * 2;
  // Phase offsets are the bits that sell weight: the pelvis dips *after* the
  // foot strikes (0.08 of a cycle), and the sway lags the dip.
  // dip = -1 just after each foot strike (p = 0 and p = 0.5), +1 at mid-stance.
  const dip = -Math.cos((p - 0.08) * tau * 2);
  const sway = Math.sin((p - 0.06) * tau);
  const swing = Math.sin(p * tau);

  // Small on purpose: the real vertical bob comes out of the hip solve in the
  // foot planner (the pelvis rides the stance leg). This only adds texture.
  const bobAmp = 0.006 + 0.012 * g;
  o[CH.pelvisY] += -bobAmp * 0.5 * (1 - dip);
  o[CH.pelvisX] += (0.022 - 0.008 * g) * sway;
  // Counter-rotation: the pelvis follows the swinging leg, the ribcage opposes
  // it, and the head cancels most of the ribcage so the gaze stays forward.
  const twist = (0.06 + 0.1 * g) * swing;
  o[CH.pelvisRY] += twist;
  o[CH.chestRY] -= twist * 1.5;
  o[CH.headRY] += twist * 0.9;
  o[CH.pelvisRZ] += (0.03 + 0.05 * g) * swing;
  o[CH.spineRZ] -= (0.015 + 0.02 * g) * swing;

  // Lean: a baseline forward lean with speed, plus a live lean into
  // acceleration so starting and stopping have weight.
  o[CH.spineRX] += 0.03 + 0.2 * g + saturate(i.accelF * 0.06) * 0.12;
  o[CH.chestRX] += 0.02 + 0.07 * g;
  o[CH.spineRZ] += THREE.MathUtils.clamp(-i.accelS * 0.012, -0.09, 0.09);
  o[CH.neckRX] -= 0.03 + 0.1 * g;

  breath(o, i.clock, 0.5 + g * 0.9, 0.7 + g * 0.8);

  // Arms swing against the legs. The left arm leads the right leg, so it is in
  // phase with `swing`; amplitude and elbow flexion both rise with speed.
  const armAmp = 0.3 + 0.95 * g;
  o[CH.aLswing] += armAmp * swing;
  o[CH.aLelbow] += 0.3 + 0.75 * g + 0.3 * Math.max(0, swing) * g;
  o[CH.aLabduct] += 0.04 + 0.06 * g;
  o[CH.aLtwist] -= 0.15 * g;
  // The carried arm is constrained by carryLayer; all it keeps is a small
  // sympathetic bounce so it does not look welded to the torso.
  o[CH.aRswing] += armAmp * 0.16 * -swing;
  o[CH.clavRUp] += 0.03 * g;

  o[CH.stride] = 1;
  o[CH.lift] = 1;
  o[CH.headLevel] = 0.78;
  o[CH.footSplay] = 0.05;
  shiver(o, i.clock, 0.12 * (1 - g));
}

function airborne(o: Float32Array, i: PoseInput, rising: boolean): void {
  const up = saturate(i.vy / 8);
  const down = saturate(-i.vy / 12);
  // Anticipation is impossible on an instant jump impulse, so the takeoff sells
  // itself with a full extension that tucks as the arc flattens.
  const extend = rising ? up : 0;
  const tuck = rising ? 1 - up : 0;

  o[CH.pelvisY] += 0.02 * extend;
  o[CH.spineRX] += -0.1 * extend + 0.12 * down;
  o[CH.chestRX] += -0.06 * extend;

  o[CH.aLswing] += 1.5 * extend + 1.0 * tuck + 0.5 * down;
  o[CH.aLabduct] += 0.25 + 0.35 * down;
  o[CH.aLelbow] += 0.5 + 0.6 * tuck;
  o[CH.aRabduct] += 0.12 * down;

  // Legs: extended on takeoff, tucked at the apex, reaching down to land.
  o[CH.lLswing] += -0.35 * extend + 0.95 * tuck + 0.1 * down;
  o[CH.lLknee] += 0.1 * extend + 1.15 * tuck + 0.35 * down;
  o[CH.lLankle] += 0.35 * extend - 0.15 * down;
  o[CH.lRswing] += -0.15 * extend + 0.45 * tuck - 0.18 * down;
  o[CH.lRknee] += 0.08 * extend + 0.7 * tuck + 0.5 * down;
  o[CH.lRankle] += 0.3 * extend - 0.1 * down;
  o[CH.lLabduct] += 0.06;
  o[CH.lRabduct] += 0.1;

  o[CH.headRX] += 0.1 * down;
  o[CH.headLevel] = 0.5;

  // Hand back to IK as the ground comes up, so the feet are already planted at
  // the instant of contact instead of snapping down afterwards.
  o[CH.ikWeight] = smoothstep(0.75, 0.12, i.clearance);
  o[CH.stride] = 0;
  o[CH.lift] = 0;
}

function climb(o: Float32Array, i: PoseInput): void {
  // FinaleSystem feeds a monotonically increasing counter; only the fraction
  // matters for the reach cycle.
  const c = i.climbPhase - Math.floor(i.climbPhase);
  const s = Math.sin(c * Math.PI * 2);
  const s2 = Math.sin(c * Math.PI * 2 + Math.PI);

  o[CH.pelvisZ] += 0.045;
  o[CH.pelvisRX] += 0.14;
  o[CH.pelvisY] += -0.02 + 0.012 * Math.sin(c * Math.PI * 4);
  o[CH.spineRX] += 0.1;
  o[CH.chestRX] += 0.05;
  o[CH.neckRX] -= 0.3;
  o[CH.headRX] -= 0.22;

  o[CH.aLswing] += 2.15 + 0.42 * s;
  o[CH.aRswing] += 2.15 + 0.42 * s2;
  o[CH.aLabduct] += 0.16;
  o[CH.aRabduct] += 0.16;
  o[CH.aLelbow] += 0.75 - 0.4 * s;
  o[CH.aRelbow] += 0.75 - 0.4 * s2;
  o[CH.aLtwist] -= 0.3;
  o[CH.aRtwist] += 0.3;

  o[CH.lLswing] += 0.85 + 0.35 * s2;
  o[CH.lRswing] += 0.85 + 0.35 * s;
  o[CH.lLknee] += 1.25 - 0.3 * s2;
  o[CH.lRknee] += 1.25 - 0.3 * s;
  o[CH.lLabduct] += 0.34;
  o[CH.lRabduct] += 0.34;
  o[CH.lLankle] += 0.25;
  o[CH.lRankle] += 0.25;

  o[CH.ikWeight] = 0;
  o[CH.headLevel] = 0.2;
  breath(o, i.clock, 1.1, 1.5);
}

function hoist(o: Float32Array, i: PoseInput): void {
  climb(o, i);
  const h = saturate(i.hoistPhase);
  // Hand over hand on the halyard. The two arms are in antiphase so one is
  // always pulling while the other reaches.
  const pull = 0.5 + 0.5 * Math.sin(i.stateTime * 3.4);
  o[CH.aLswing] = 1.9 + h * 0.9 - pull * 0.85;
  o[CH.aRswing] = 1.9 + h * 0.9 - (1 - pull) * 0.85;
  o[CH.aLelbow] = 0.5 + pull * 0.9;
  o[CH.aRelbow] = 0.5 + (1 - pull) * 0.9;
  o[CH.aLabduct] = 0.1;
  o[CH.aRabduct] = 0.1;
  o[CH.spineRX] = 0.02;
  o[CH.chestRX] = -0.05;
  o[CH.neckRX] = -0.34;
  o[CH.headRX] = -0.3 - 0.12 * h;
  o[CH.headLevel] = 0;
}

function dead(o: Float32Array, i: PoseInput): void {
  const t = i.stateTime;
  const buckle = smoothstep(0, 0.45, t);
  const fold = smoothstep(0.15, 0.9, t);
  o[CH.pelvisY] += -0.34 * buckle;
  o[CH.pelvisZ] += -0.05 * buckle;
  o[CH.pelvisRX] += 0.25 * fold;
  o[CH.pelvisRZ] += 0.12 * fold;
  o[CH.spineRX] += 0.85 * fold;
  o[CH.chestRX] += 0.45 * fold;
  o[CH.neckRX] += 0.4 * fold;
  o[CH.headRX] += 0.5 * fold;
  o[CH.headRZ] += 0.12 * fold;

  o[CH.aLswing] += -0.3 * fold;
  o[CH.aRswing] += -0.2 * fold;
  o[CH.aLabduct] += 0.3 * fold;
  o[CH.aRabduct] += 0.22 * fold;
  o[CH.aLelbow] += 0.7 * fold;
  o[CH.aRelbow] += 0.5 * fold;

  o[CH.lLswing] += 0.55 * buckle;
  o[CH.lRswing] += 0.35 * buckle;
  o[CH.lLknee] += 1.5 * buckle;
  o[CH.lRknee] += 1.15 * buckle;
  o[CH.lLabduct] += 0.2 * buckle;
  o[CH.lRabduct] += 0.14 * buckle;
  // Feet stay where they were; the body folds over them.
  o[CH.ikWeight] = 0.7;
  o[CH.headLevel] = 0;
  o[CH.stride] = 0;
}

function celebrate(o: Float32Array, i: PoseInput): void {
  const t = i.stateTime;
  const bounce = Math.abs(Math.sin(t * 2.6));
  o[CH.pelvisY] += 0.02 * bounce - 0.01;
  o[CH.spineRX] -= 0.1;
  o[CH.chestRX] -= 0.1;
  o[CH.neckRX] -= 0.22;
  o[CH.headRX] -= 0.26;
  o[CH.headRY] += 0.12 * Math.sin(t * 1.3);

  o[CH.aLswing] += 2.5 + 0.12 * Math.sin(t * 5.1);
  o[CH.aRswing] += 2.45 + 0.12 * Math.sin(t * 5.1 + 1.2);
  o[CH.aLabduct] += 0.5;
  o[CH.aRabduct] += 0.5;
  o[CH.aLelbow] += 0.12;
  o[CH.aRelbow] += 0.15;
  o[CH.clavLUp] += 0.16;
  o[CH.clavRUp] += 0.16;

  o[CH.footSplay] = 0.16;
  o[CH.headLevel] = 0.25;
  breath(o, i.clock, 0.85, 1.6);
}

function cinematic(o: Float32Array, i: PoseInput): void {
  breath(o, i.clock, 0.26, 1.1);
  shiver(o, i.clock, 0.25);
  // A held hero pose: weight on the left leg, chest open, chin up, flag arm
  // pushed out so the cloth reads clear of the silhouette.
  o[CH.pelvisX] += 0.02;
  o[CH.pelvisRZ] += 0.03;
  o[CH.spineRX] -= 0.02;
  o[CH.chestRX] -= 0.06;
  o[CH.neckRX] -= 0.1;
  o[CH.headRX] -= 0.12;
  o[CH.headRY] += 0.06;
  o[CH.aLabduct] += 0.05;
  o[CH.aLelbow] += 0.2;
  o[CH.footSplay] = 0.13;
  o[CH.headLevel] = 0.4;
}

/* ------------------------------------------------------------------ */
/* layers                                                             */
/* ------------------------------------------------------------------ */

/** Right arm gripping the staff, and the postural cost of carrying it. */
function carryLayer(o: Float32Array, i: PoseInput): void {
  const c = saturate(i.carry);
  if (c <= 0) return;
  const to = (ch: number, v: number) => {
    o[ch] += (v - o[ch]) * c;
  };
  // Grip chosen from the rig geometry, not by eye: this puts the fist at
  // (0.285 outboard, 0.90 high, 0.28 forward) in character space — chest height,
  // clear of the thigh, with the staff leaning back over the shoulder.
  to(CH.aRswing, 0.34);
  to(CH.aRabduct, 0.26);
  to(CH.aRtwist, -0.18);
  to(CH.aRelbow, 0.95);
  to(CH.aRwristX, -0.12);
  to(CH.aRwristZ, 0.1);
  // He leans away from the load (towards +X, his left) and lifts that shoulder.
  o[CH.spineRZ] -= 0.045 * c;
  o[CH.chestRZ] -= 0.02 * c;
  o[CH.pelvisRZ] -= 0.018 * c;
  o[CH.headRZ] += 0.03 * c;
  o[CH.clavRUp] += 0.09 * c;
  o[CH.clavRFwd] += 0.05 * c;
}

/** Landing absorption. Lowering the pelvis is enough: the IK converts it into
 *  knee flexion automatically, which is exactly how a real landing works. */
function impactLayer(o: Float32Array, i: PoseInput): void {
  const k = saturate(i.impact);
  if (k <= 0) return;
  o[CH.pelvisY] -= 0.15 * k;
  o[CH.pelvisRX] += 0.1 * k;
  o[CH.spineRX] += 0.3 * k;
  o[CH.chestRX] += 0.12 * k;
  o[CH.neckRX] -= 0.16 * k;
  o[CH.aLswing] += 0.35 * k;
  o[CH.aLabduct] += 0.3 * k;
  o[CH.aLelbow] += 0.45 * k;
  o[CH.lLabduct] += 0.06 * k;
  o[CH.lRabduct] += 0.06 * k;
}

/* ------------------------------------------------------------------ */
/* apply                                                              */
/* ------------------------------------------------------------------ */

/**
 * Writes channels onto bones. This is the only place that knows about bone
 * axes, so every mirroring sign lives here exactly once.
 */
export function applyPose(ch: Float32Array, rig: Rig): void {
  const b = rig.byName;
  const bind = rig.bind;

  b.hips.position.set(
    bind.hips.x + ch[CH.pelvisX],
    bind.hips.y + ch[CH.pelvisY],
    bind.hips.z + ch[CH.pelvisZ],
  );
  b.hips.rotation.set(ch[CH.pelvisRX], ch[CH.pelvisRY], ch[CH.pelvisRZ]);
  b.spine.rotation.set(ch[CH.spineRX], ch[CH.spineRY], ch[CH.spineRZ]);
  b.chest.rotation.set(ch[CH.chestRX], ch[CH.chestRY], ch[CH.chestRZ]);
  b.neck.rotation.set(ch[CH.neckRX], ch[CH.neckRY], ch[CH.neckRZ]);
  b.head.rotation.set(ch[CH.headRX], ch[CH.headRY], ch[CH.headRZ]);

  // Clavicles: +Z rotation lifts the bone that points along +X, so the sign
  // flips on the right. Protraction is the opposite convention again.
  b.shoulderL.rotation.set(0, -ch[CH.clavLFwd], ch[CH.clavLUp]);
  b.shoulderR.rotation.set(0, ch[CH.clavRFwd], -ch[CH.clavRUp]);

  // Arms hang along -Y, so a positive X rotation swings them *backwards*.
  b.armL.rotation.set(-ch[CH.aLswing], ch[CH.aLtwist], ch[CH.aLabduct]);
  b.forearmL.rotation.set(-ch[CH.aLelbow], 0, 0);
  b.handL.rotation.set(ch[CH.aLwristX], 0, ch[CH.aLwristZ]);
  b.armR.rotation.set(-ch[CH.aRswing], -ch[CH.aRtwist], -ch[CH.aRabduct]);
  b.forearmR.rotation.set(-ch[CH.aRelbow], 0, 0);
  b.handR.rotation.set(ch[CH.aRwristX], 0, -ch[CH.aRwristZ]);

  const splay = ch[CH.footSplay];
  b.thighL.rotation.set(-ch[CH.lLswing], ch[CH.lLtwist] + splay, ch[CH.lLabduct]);
  b.shinL.rotation.set(ch[CH.lLknee], 0, 0);
  b.footL.rotation.set(ch[CH.lLankle], 0, 0);
  b.toeL.rotation.set(ch[CH.lLtoe], 0, 0);
  b.thighR.rotation.set(-ch[CH.lRswing], -ch[CH.lRtwist] - splay, -ch[CH.lRabduct]);
  b.shinR.rotation.set(ch[CH.lRknee], 0, 0);
  b.footR.rotation.set(ch[CH.lRankle], 0, 0);
  b.toeR.rotation.set(ch[CH.lRtoe], 0, 0);
}
