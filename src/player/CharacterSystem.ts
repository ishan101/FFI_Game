import * as THREE from 'three';
import { clamp, damp, saturate } from '../core/noise';
import type {
  CharacterService,
  GameContext,
  PlayerState,
  QualitySettings,
  System,
} from '../core/types';
import { BreathVapour } from './character/breath';
import { ANKLE_HEIGHT, FootPlanner, type Foot } from './character/feet';
import { solveLimbIK } from './character/ik';
import { buildCharacterMeshes, type CharacterMeshes } from './character/mesh';
import { CH, Poser, applyPose } from './character/pose';
import { METRICS, buildRig, type Rig } from './character/rig';
import { ScarfTail } from './character/scarf';

/**
 * THE BOY
 * =======
 * A skinned, skeletally driven child carrying the Tiranga. Everything is
 * procedural: geometry, textures, and animation.
 *
 * Frame order (matters):
 *   1. pose channels for the current state, cross-faded from the previous state
 *   2. world-space foot targets from the foot planner (terrain aware)
 *   3. pelvis height correction derived from those foot targets
 *   4. channels -> bones
 *   5. one world-matrix update
 *   6. head stabilisation (counter-rotate the head to keep it level)
 *   7. two-bone leg IK + ankle-to-slope alignment
 *   8. cloth (scarf) and breath vapour, which need final world transforms
 *
 * Steps 2/3/7 together are what make the feet stay welded to the snow: the
 * planner locks a stance foot in world space, the pelvis is placed relative to
 * the *feet* rather than the other way round, and the IK then bends the legs to
 * whatever that costs.
 */
export class CharacterSystem implements System, CharacterService {
  readonly name = 'character';
  readonly order = 50;

  readonly root = new THREE.Group();
  readonly flagHand = new THREE.Object3D();

  private ctx?: GameContext;
  private rig!: Rig;
  private built?: CharacterMeshes;
  private readonly poser = new Poser();
  private readonly planner = new FootPlanner();
  private breath?: BreathVapour;
  private scarf?: ScarfTail;
  private readonly mouth = new THREE.Object3D();

  private climbPhase = 0;
  private hoistPhase = 0;
  private stateTime = 0;
  private clock = 0;
  private lastState: PlayerState = 'idle';
  private impactPeak = 0;
  private impactAge = 10;
  private hasFlag = true;
  private lowTier = false;
  private pelvisCorr = 0;
  private supportY = 0;
  private windStrength = 0.5;
  private accelF = 0;
  private accelS = 0;
  private readonly prevVel = new THREE.Vector3();

  /* scratch */
  private readonly vTarget = new THREE.Vector3();
  private readonly vPole = new THREE.Vector3();
  private readonly vNormal = new THREE.Vector3();
  private readonly vUp = new THREE.Vector3(0, 1, 0);
  private readonly vFwd = new THREE.Vector3();
  private readonly vLeft = new THREE.Vector3();
  private readonly vWind = new THREE.Vector3(1, 0, 0);
  private readonly vTmp = new THREE.Vector3();
  private readonly qHead = new THREE.Quaternion();
  private readonly qNeck = new THREE.Quaternion();
  private readonly qLevel = new THREE.Quaternion();
  private readonly qTarget = new THREE.Quaternion();
  private readonly qFoot = new THREE.Quaternion();
  private readonly qSlope = new THREE.Quaternion();
  private readonly qPitch = new THREE.Quaternion();
  private readonly qIdentity = new THREE.Quaternion();
  private readonly eLevel = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly eStaff = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly qStaff = new THREE.Quaternion();
  private readonly qHand = new THREE.Quaternion();
  private readonly xAxis = new THREE.Vector3(1, 0, 0);

  init(ctx: GameContext): void {
    this.ctx = ctx;
    this.lowTier = ctx.quality.tier === 'mobile';

    this.rig = buildRig();
    this.root.add(this.rig.root);
    this.built = buildCharacterMeshes(this.rig, ctx.quality, this.flagHand, this.mouth);
    for (const m of this.built.meshes) this.root.add(m);

    const player = ctx.services.need('player');
    player.object.add(this.root);
    this.supportY = player.position.y;

    // Cloth and particles live in world space, so they are parented to the scene
    // rather than to the boy.
    this.scarf = new ScarfTail(this.scarfMaterial(), this.lowTier);
    ctx.scene.add(this.scarf.object);

    if (!this.lowTier) {
      this.breath = new BreathVapour(40);
      ctx.scene.add(this.breath.object);
    }

    ctx.events.on('player:land', ({ impact }) => {
      // Even a soft landing should register a little knee flex.
      this.impactPeak = Math.max(0.18, saturate(impact));
      this.impactAge = 0;
    });
    ctx.events.on('flag:hoisting', () => {
      this.hasFlag = false;
    });

    ctx.services.set('character', this);
  }

  private scarfMaterial(): THREE.Material {
    const built = this.built;
    const knit = built?.textures.knit;
    return new THREE.MeshStandardMaterial({
      // A shade below the wrap around his neck: pure cream blows out against
      // sunlit snow and the tail stops reading as cloth.
      color: 0xd9cfbc,
      normalMap: knit?.normalMap ?? null,
      roughnessMap: knit?.roughnessMap ?? null,
      roughness: 1,
      metalness: 0,
      side: THREE.DoubleSide,
      normalScale: new THREE.Vector2(1.1, 1.1),
    });
  }

  applyQuality(q: QualitySettings, ctx: GameContext): void {
    const low = q.tier === 'mobile';
    if (low === this.lowTier) return;
    this.lowTier = low;
    if (low && this.breath) {
      ctx.scene.remove(this.breath.object);
      this.breath.dispose();
      this.breath = undefined;
    } else if (!low && !this.breath) {
      this.breath = new BreathVapour(40);
      ctx.scene.add(this.breath.object);
    }
  }

  /* ---------------------------------------------------------------- */

  setClimbPhase(p: number): void {
    this.climbPhase = p;
  }

  setHoistPhase(p: number): void {
    this.hoistPhase = p;
  }

  update(dt: number, ctx: GameContext): void {
    const player = ctx.services.get('player');
    if (!player) return;
    this.setPose(player.state, player.gait, dt);
  }

  /**
   * Drives the whole character for one frame. Public because the contract says
   * so — FinaleSystem and any cinematic can call it directly.
   */
  setPose(state: PlayerState, gait: number, dt: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.built) return;
    const player = ctx.services.need('player');
    const terrain = ctx.services.need('terrain');

    const step = Math.min(0.05, Math.max(1e-4, dt));
    this.clock += step;
    if (state !== this.lastState) {
      this.stateTime = 0;
      this.lastState = state;
    } else {
      this.stateTime += step;
    }
    this.impactAge += step;

    /* ---- inputs ---- */
    const speed = Math.hypot(player.velocity.x, player.velocity.z);
    // Character-space acceleration, for the lean layers.
    this.vFwd.set(Math.sin(player.yaw), 0, Math.cos(player.yaw));
    this.vLeft.set(Math.cos(player.yaw), 0, -Math.sin(player.yaw));
    this.vTmp.copy(player.velocity).sub(this.prevVel).divideScalar(step);
    this.accelF = damp(this.accelF, this.vTmp.dot(this.vFwd), 8, step);
    this.accelS = damp(this.accelS, this.vTmp.dot(this.vLeft), 8, step);
    this.prevVel.copy(player.velocity);

    const terrainY = terrain.height(player.position.x, player.position.z);
    if (player.grounded) this.supportY = player.position.y;
    else if (this.supportY > player.position.y) this.supportY = terrainY;
    const clearance = Math.max(0, player.position.y - Math.max(terrainY, this.supportY));

    // Landing absorption decays as a simple exponential; ~0.35 s to settle.
    const impact = this.impactPeak * Math.exp(-this.impactAge * 6.5);
    const carry = this.hasFlag ? (state === 'climb' ? 0.25 : 1) : 0;

    const ch = this.poser.update(
      {
        state,
        gait,
        cycle: this.planner.cycle,
        speed,
        vy: player.velocity.y,
        grounded: player.grounded,
        clearance,
        climbPhase: this.climbPhase,
        hoistPhase: this.hoistPhase,
        accelF: this.accelF,
        accelS: this.accelS,
        impact,
        carry,
        stateTime: this.stateTime,
        clock: this.clock,
      },
      step,
    );

    /* ---- feet ---- */
    const ground = (x: number, z: number, out: THREE.Vector3): number => {
      const h = terrain.height(x, z);
      // Standing on a platform: its top surface is the support, and it is flat.
      if (this.supportY > h + 0.05) {
        out.set(0, 1, 0);
        return this.supportY;
      }
      terrain.normal(x, z, out);
      return h;
    };

    this.planner.update({
      dt: step,
      position: player.position,
      yaw: player.yaw,
      velocity: player.velocity,
      speed,
      gait,
      grounded: player.grounded,
      strideScale: ch[CH.stride],
      liftScale: ch[CH.lift],
      ground,
    });

    /* ---- pelvis follows the feet, not the other way round ---- */
    const ik = saturate(ch[CH.ikWeight]);
    // The hips are placed relative to the FEET, not the other way round. This is
    // the whole trick: the planner tells us the highest hip position from which
    // both feet are still reachable, so the IK never clamps and the legs vault,
    // dip and crouch as a by-product of where his boots actually are.
    const wantCorr = clamp(
      this.planner.hipTargetY - (player.position.y + METRICS.standHeight),
      -0.26,
      0.1,
    );
    this.pelvisCorr = damp(this.pelvisCorr, wantCorr * ik, 30, step);
    ch[CH.pelvisY] += this.pelvisCorr;

    applyPose(ch, this.rig);
    // One world-matrix pass: pulls in the player transform (already updated by
    // PlayerSystem.fixedUpdate) and pushes it down through every bone.
    this.root.updateWorldMatrix(true, true);

    this.stabiliseHead(ch, player.yaw, step);
    this.solveLegs(ch, ik, player.yaw);
    this.orientStaff(player.yaw, gait, state);

    /* ---- secondary motion ---- */
    const weather = ctx.services.get('weather');
    if (weather) {
      this.vWind.copy(weather.windDirection);
      this.windStrength = weather.windStrength;
    }
    this.rig.byName.chest.updateMatrixWorld(true);
    this.scarf?.update(
      step,
      this.rig.byName.chest,
      this.vWind,
      this.windStrength,
      player.position,
      player.yaw,
    );

    if (this.breath) {
      const fov = (ctx.camera.fov * Math.PI) / 180;
      this.breath.setProjectionScale(
        (ctx.size.height * ctx.renderer.getPixelRatio()) / (2 * Math.tan(fov / 2)),
      );
      this.rig.byName.head.updateMatrixWorld(true);
      this.mouth.getWorldPosition(this.vTmp);
      // Exhale direction: where he is actually looking, not where he is going.
      this.vTarget.set(0, 0, 1).transformDirection(this.rig.byName.head.matrixWorld);
      const exertion = saturate(gait * 0.9 + (state === 'climb' || state === 'hoist' ? 0.6 : 0));
      this.breath.update(
        step,
        this.vTmp,
        this.vTarget,
        this.vWind,
        exertion,
        state !== 'dead',
      );
    }
  }

  /**
   * HEAD STABILISATION
   * The pelvis bobs, the ribcage counter-rotates, and if the head simply rode
   * along the whole animation would read as a bouncing doll. Real locomotion
   * keeps the head close to level and pointing where you are going; the neck
   * absorbs the difference. Here we compute the head's current world rotation,
   * slerp it towards a level "gaze" rotation, then convert back into neck-local
   * space — and clamp the result so the neck never snaps past its limit.
   */
  private stabiliseHead(ch: Float32Array, yaw: number, dt: number): void {
    const w = saturate(ch[CH.headLevel]);
    if (w <= 0.001) return;
    const head = this.rig.byName.head;
    const neck = this.rig.byName.neck;

    head.getWorldQuaternion(this.qHead);
    // Level target: world yaw plus a small look-ahead pitch, no roll.
    this.eLevel.set(ch[CH.headRX] * 0.35 - 0.02, yaw + ch[CH.headRY] * 0.5, 0);
    this.qLevel.setFromEuler(this.eLevel);
    this.qTarget.copy(this.qHead).slerp(this.qLevel, w);

    neck.getWorldQuaternion(this.qNeck);
    this.qNeck.invert();
    this.qTarget.premultiply(this.qNeck);

    // Neck limit: 55 degrees of total deflection from the neck's own axis.
    const angle = this.qTarget.angleTo(this.qIdentity);
    const limit = 0.96;
    if (angle > limit) this.qTarget.slerp(this.qIdentity, 1 - limit / angle);

    // Smooth in time as well as in space, so a sudden slope change does not
    // whip the head.
    head.quaternion.slerp(this.qTarget, 1 - Math.exp(-22 * dt));
  }

  /**
   * STAFF ORIENTATION
   * The flag hand is parented to the hand bone, but its *rotation* is solved in
   * world space every frame rather than being a fixed local offset. A fixed
   * offset inherits the whole arm chain: with the elbow flexed ~55 degrees to
   * carry the flag, a "local up" staff ends up pointing horizontally forward.
   * Real animators keyframe a carried prop in world space for exactly this
   * reason. The fist can hold a pole at any angle, so this costs nothing in
   * plausibility and buys a silhouette that always reads.
   */
  private orientStaff(yaw: number, gait: number, state: PlayerState): void {
    if (!this.flagHand.parent) return;
    // Lean the pole further back the faster he runs, and stand it up when he is
    // climbing so it does not foul the pole.
    const back = state === 'climb' ? -0.12 : -0.28 - 0.16 * saturate(gait);
    const out = state === 'climb' ? 0.12 : 0.26;
    this.eStaff.set(back, yaw, out);
    this.qStaff.setFromEuler(this.eStaff);
    (this.flagHand.parent as THREE.Object3D).getWorldQuaternion(this.qHand);
    this.flagHand.quaternion.copy(this.qHand.invert()).multiply(this.qStaff);
  }

  private solveLegs(ch: Float32Array, ik: number, yaw: number): void {
    if (ik <= 0.001) {
      // Fully FK (climbing, mid-air): the toe channel still applies.
      this.rig.byName.toeL.rotation.x = ch[CH.lLtoe];
      this.rig.byName.toeR.rotation.x = ch[CH.lRtoe];
      return;
    }
    this.solveLeg(this.planner.left, ik, yaw, ch, 1);
    this.solveLeg(this.planner.right, ik, yaw, ch, -1);
  }

  private solveLeg(
    foot: Foot,
    ik: number,
    yaw: number,
    ch: Float32Array,
    side: 1 | -1,
  ): void {
    const b = this.rig.byName;
    const thigh = side === 1 ? b.thighL : b.thighR;
    const shin = side === 1 ? b.shinL : b.shinR;
    const ankle = side === 1 ? b.footL : b.footR;
    const toe = side === 1 ? b.toeL : b.toeR;

    // Ankle target: the contact point lifted along a blend of the slope normal
    // and world up. Pure world up sinks the heel into a steep slope; pure normal
    // over-rotates on a bumpy surface.
    this.vNormal.copy(foot.normal).normalize();
    this.vTmp.copy(this.vUp).lerp(this.vNormal, 0.55).normalize();
    this.vTarget.copy(foot.contact).addScaledVector(this.vTmp, ANKLE_HEIGHT);

    // Knee points forward, splayed slightly outboard: a knee that points dead
    // ahead makes the legs look like a doll's.
    this.vPole
      .copy(this.vFwd)
      .addScaledVector(this.vLeft, side * 0.22)
      .normalize();

    const res = solveLimbIK(thigh, shin, ankle, this.vTarget, this.vPole, ik, 2.35);

    /* ---- ankle orientation ---- */
    const plant = saturate(foot.plantWeight);
    this.qFoot.setFromAxisAngle(this.vUp, yaw + side * ch[CH.footSplay]);
    // Roll the sole onto the slope only as much as the foot is actually planted.
    this.vTmp.copy(this.vUp).lerp(this.vNormal, plant).normalize();
    this.qSlope.setFromUnitVectors(this.vUp, this.vTmp);
    this.qFoot.premultiply(this.qSlope);
    this.qPitch.setFromAxisAngle(this.xAxis, foot.pitch + ch[side === 1 ? CH.lLankle : CH.lRankle]);
    this.qFoot.multiply(this.qPitch);

    this.qTarget.copy(res.midWorldQuat).invert().multiply(this.qFoot);
    ankle.quaternion.slerp(this.qTarget, ik);

    const toeCh = ch[side === 1 ? CH.lLtoe : CH.lRtoe];
    toe.rotation.x = toeCh + (foot.toe - toeCh) * ik;
  }

  /* ---------------------------------------------------------------- */

  /** World position of the flag hand, for the finale camera. */
  handWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    return this.flagHand.getWorldPosition(out);
  }

  /** Roughly eye height, used by the camera rig if it wants a look-at target. */
  get headHeight(): number {
    return 1.31;
  }

  dispose(): void {
    this.built?.dispose();
    this.scarf?.dispose();
    this.breath?.dispose();
    this.root.clear();
  }
}
