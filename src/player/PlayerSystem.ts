import * as THREE from 'three';
import { damp, saturate } from '../core/noise';
import type {
  BoxCollider,
  GameContext,
  PlayerService,
  PlayerState,
  SurfaceKind,
  System,
} from '../core/types';

const WALK_SPEED = 3.4;
const RUN_SPEED = 7.2;
const GRAVITY = -26;
const JUMP_VELOCITY = 10.2;
const RADIUS = 0.32;
const HEIGHT = 1.42;
/** Grace period after leaving ground where a jump still registers. */
const COYOTE_TIME = 0.12;
/** Jump requested slightly before landing is remembered this long. */
const JUMP_BUFFER = 0.14;
const TERMINAL_VELOCITY = -55;
/** Velocity smoothing rates (lambda, 1/s). Target speeds are NOT affected. */
const GROUND_ACCEL = 11.5;
const AIR_ACCEL = 3.5;
/** Barely-there air drag: enough to settle a drift, not enough to shorten a jump. */
const AIR_DRAG = 0.15;
/** How long the `land` recovery state is held once he is standing still. */
const LAND_RECOVER = 0.12;

/**
 * Kinematic capsule character controller.
 *
 * Deliberately not a rigid-body engine: platform-precision jumping needs
 * predictable, tunable, frame-stable motion. A solver-based body introduces
 * jitter on the small answer platforms and makes "did he land on it" ambiguous.
 */
export class PlayerSystem implements System, PlayerService {
  readonly name = 'player';
  /** Must initialise before the character (50) and flag (55), which attach to it. */
  readonly order = 45;

  readonly object = new THREE.Object3D();
  readonly position = new THREE.Vector3(0, 0, 0);
  readonly velocity = new THREE.Vector3();

  state: PlayerState = 'idle';
  grounded = false;
  gait = 0;
  yaw = 0;

  /** Public so the camera rig can keep its boom out of gameplay geometry.
   *  Mutated only through addCollider/removeCollider. */
  readonly colliders: BoxCollider[] = [];
  private controlEnabled = true;
  private coyote = 0;
  private jumpBuffer = 0;
  private airTime = 0;
  private lastGroundY = 0;
  private groundSurface: SurfaceKind = 'snow';
  private stepDistance = 0;
  private nextFoot: 'l' | 'r' = 'l';
  /** Peak downward speed of the current fall, for landing impact strength. */
  private fallSpeed = 0;
  private standingOn: BoxCollider | null = null;
  /** Countdown on the `land` recovery state so it can never stick. */
  private landTimer = 0;

  init(ctx: GameContext): void {
    const terrain = ctx.services.need('terrain');
    this.position.set(0, terrain.height(0, 0), 0);
    this.object.position.copy(this.position);
    ctx.scene.add(this.object);
    ctx.services.set('player', this);
  }

  addCollider(c: BoxCollider): void {
    this.colliders.push(c);
  }

  removeCollider(c: BoxCollider): void {
    const i = this.colliders.indexOf(c);
    if (i >= 0) this.colliders.splice(i, 1);
  }

  teleport(p: THREE.Vector3, yaw?: number): void {
    this.position.copy(p);
    this.velocity.set(0, 0, 0);
    this.object.position.copy(p);
    if (yaw !== undefined) this.yaw = yaw;
    this.grounded = true;
    this.airTime = 0;
    this.fallSpeed = 0;
    this.state = 'idle';
    this.gait = 0;
    this.landTimer = 0;
    this.jumpBuffer = 0;
    this.coyote = 0;
    this.stepDistance = 0;
    // Rebase the fall-death reference, or a teleport that moves him a long way
    // downhill (restart from the summit) reads as a 55 m plunge on frame one.
    this.lastGroundY = p.y;
  }

  setControlEnabled(enabled: boolean): void {
    this.controlEnabled = enabled;
    if (!enabled) {
      // Kill the motion AND the queued intent. `controlEnabled` gates the wish
      // vector, which is the single place keyboard and virtual-stick input both
      // arrive, so the on-screen stick is disarmed by the same switch; clearing
      // the buffers stops a held jump from firing the moment control returns.
      this.velocity.x = 0;
      this.velocity.z = 0;
      this.jumpBuffer = 0;
      this.coyote = 0;
    }
  }

  setState(s: PlayerState): void {
    this.state = s;
  }

  kill(reason: 'wrong-answer' | 'fall'): void {
    if (this.state === 'dead') return;
    this.state = 'dead';
    this.setControlEnabled(false);
    this.velocity.set(0, 0, 0);
    this.ctx?.events.emit('player:died', { reason });
  }

  private ctx?: GameContext;

  fixedUpdate(dt: number, ctx: GameContext): void {
    this.ctx = ctx;
    const { input, camera } = ctx;
    const terrain = ctx.services.need('terrain');

    if (this.state === 'dead' || this.state === 'climb' || this.state === 'hoist' ||
        this.state === 'cinematic') {
      this.object.position.copy(this.position);
      return;
    }

    /* ---- horizontal intent, expressed in camera space ---- */
    let wishX = 0;
    let wishZ = 0;
    if (this.controlEnabled && (input.moveX !== 0 || input.moveY !== 0)) {
      // Project the camera basis onto the ground plane so pushing "up" always
      // means "away from the camera" regardless of pitch.
      _fwd.set(0, 0, -1).applyQuaternion(camera.quaternion);
      _fwd.y = 0;
      if (_fwd.lengthSq() < 1e-5) _fwd.set(0, 0, -1);
      _fwd.normalize();
      // RIGHT-HAND DERIVATION — DO NOT "SIMPLIFY" THIS.
      // right = cross(forward, up) with up = +Y:
      //   cross(f, (0,1,0)) = (f.y*0 - f.z*1, f.z*0 - f.x*0, f.x*1 - f.y*0)
      //                     = (-f.z, 0, f.x)
      // Sanity check: camera looking down -Z gives f = (0,0,-1), so
      // right = (1,0,0) — world +X, which is screen right. Pressing D
      // (moveX = +1) therefore moves the boy screen-right, as it must.
      // The previous code was (f.z, 0, -f.x), the exact negation, which is
      // why left/right were swapped.
      _right.set(-_fwd.z, 0, _fwd.x);

      wishX = _right.x * input.moveX + _fwd.x * input.moveY;
      wishZ = _right.z * input.moveX + _fwd.z * input.moveY;
      const l = Math.hypot(wishX, wishZ);
      if (l > 1) {
        wishX /= l;
        wishZ /= l;
      }
    }

    const intent = Math.hypot(wishX, wishZ);
    const targetSpeed = intent * (input.sprint ? RUN_SPEED : WALK_SPEED);

    // Air control is intentionally reduced but not zero: total air control feels
    // floaty, zero air control makes precision platforming feel punishing.
    //
    // The target speed is identical on the ground and in the air, so the
    // achievable jump arc (and therefore every authored gap) is unchanged. What
    // differs is how fast we converge on it — and, critically, that releasing
    // the stick mid-air no longer damps the horizontal velocity towards ZERO.
    // It used to: `targetSpeed` collapses to 0 with no input, and at lambda 3.5
    // over a ~0.9 s hop that erased ~95% of the run-up, so any momentary key
    // release dropped the boy vertically into the gap. Momentum is now carried
    // through the arc with only a whisper of drag, which is what the level's
    // "reach = speed * airtime" budget already assumes.
    if (this.grounded) {
      this.velocity.x = damp(this.velocity.x, wishX * targetSpeed, GROUND_ACCEL, dt);
      this.velocity.z = damp(this.velocity.z, wishZ * targetSpeed, GROUND_ACCEL, dt);
    } else if (intent > 0.05) {
      this.velocity.x = damp(this.velocity.x, wishX * targetSpeed, AIR_ACCEL, dt);
      this.velocity.z = damp(this.velocity.z, wishZ * targetSpeed, AIR_ACCEL, dt);
    } else {
      this.velocity.x = damp(this.velocity.x, 0, AIR_DRAG, dt);
      this.velocity.z = damp(this.velocity.z, 0, AIR_DRAG, dt);
    }

    if (intent > 0.05) {
      // CharacterSystem reads facing as forward = (sin(yaw), 0, cos(yaw)), i.e.
      // yaw 0 faces +Z, and three.js `rotation.y = yaw` maps +Z to exactly that
      // vector. atan2(wishX, wishZ) is therefore the yaw whose forward IS the
      // wish direction: sin(yaw) = wishX, cos(yaw) = wishZ. He faces where he
      // runs, and the spawn yaw of PI faces (0,0,-1) — down the route.
      const targetYaw = Math.atan2(wishX, wishZ);
      this.yaw = dampAngle(this.yaw, targetYaw, 12, dt);
    }

    /* ---- jump with coyote time + input buffering ---- */
    this.coyote = this.grounded ? COYOTE_TIME : Math.max(0, this.coyote - dt);
    this.landTimer = Math.max(0, this.landTimer - dt);
    // The buffer only ever fills from a real press, and only while the player
    // actually has control — otherwise a jump mashed during the finale or the
    // death slow-mo fires the instant control comes back.
    if (input.jumpPressed && this.controlEnabled) this.jumpBuffer = JUMP_BUFFER;
    else this.jumpBuffer = Math.max(0, this.jumpBuffer - dt);

    if (this.controlEnabled && this.jumpBuffer > 0 && this.coyote > 0) {
      this.velocity.y = JUMP_VELOCITY;
      this.grounded = false;
      this.coyote = 0;
      this.jumpBuffer = 0;
      this.landTimer = 0;
      this.state = 'jump';
      ctx.events.emit('player:jump', undefined);
    }

    /* ---- gravity, with a lower rise gravity for a snappier arc ---- */
    const g = this.velocity.y > 0 ? GRAVITY * 0.82 : GRAVITY * 1.15;
    this.velocity.y = Math.max(TERMINAL_VELOCITY, this.velocity.y + g * dt);

    /* ---- integrate ---- */
    const prevY = this.position.y;
    this.position.x += this.velocity.x * dt;
    this.position.z += this.velocity.z * dt;
    this.position.y += this.velocity.y * dt;

    const b = terrain.bounds;
    this.position.x = THREE.MathUtils.clamp(this.position.x, b.minX, b.maxX);
    this.position.z = THREE.MathUtils.clamp(this.position.z, b.minZ, b.maxZ);

    /* ---- resolve against colliders, then terrain ---- */
    const wasGrounded = this.grounded;
    this.grounded = false;
    this.standingOn = null;

    let supportY = terrain.height(this.position.x, this.position.z);
    let supportSurface: SurfaceKind = terrain.surface(this.position.x, this.position.z);
    let supportCollider: BoxCollider | null = null;

    for (const c of this.colliders) {
      if (!c.enabled) continue;
      // Horizontal overlap test against the capsule's circular cross-section.
      const cx = THREE.MathUtils.clamp(this.position.x, c.min.x, c.max.x);
      const cz = THREE.MathUtils.clamp(this.position.z, c.min.z, c.max.z);
      const dx = this.position.x - cx;
      const dz = this.position.z - cz;
      if (dx * dx + dz * dz > RADIUS * RADIUS) continue;

      // Landing on top: only when descending and the feet crossed the surface
      // this frame. This prevents snapping up through a platform from below.
      if (this.velocity.y <= 0 && prevY >= c.max.y - 0.06 && this.position.y <= c.max.y) {
        if (c.max.y > supportY) {
          supportY = c.max.y;
          supportSurface = c.surface;
          supportCollider = c;
        }
      } else if (this.position.y + HEIGHT > c.min.y && this.position.y < c.max.y) {
        // Side blocking: push out along the shallowest axis.
        const penX = dx >= 0 ? c.max.x + RADIUS - this.position.x : c.min.x - RADIUS - this.position.x;
        const penZ = dz >= 0 ? c.max.z + RADIUS - this.position.z : c.min.z - RADIUS - this.position.z;
        if (Math.abs(penX) < Math.abs(penZ)) {
          this.position.x += penX;
          this.velocity.x = 0;
        } else {
          this.position.z += penZ;
          this.velocity.z = 0;
        }
      }
    }

    if (this.position.y <= supportY) {
      // Push out of the surface either way, but only *stand* on it when he is
      // not still rising. Take-off up a steep ramp used to re-ground the capsule
      // on the very step it left, which swallowed the jump and stamped the
      // 'jump' state back to 'walk'.
      this.position.y = supportY;
      if (this.velocity.y <= 0.5) {
        if (this.velocity.y < 0) this.velocity.y = 0;
        this.grounded = true;
        this.groundSurface = supportSurface;
        this.standingOn = supportCollider;
      }
    }

    /* ---- landing / airborne bookkeeping ---- */
    if (!this.grounded) {
      this.airTime += dt;
      this.fallSpeed = Math.min(this.fallSpeed, this.velocity.y);
      if (this.velocity.y < -0.5 && this.state !== 'fall') this.state = 'fall';
    } else if (!wasGrounded) {
      const impact = saturate(-this.fallSpeed / 22);
      ctx.events.emit('player:land', { surface: this.groundSurface, impact });
      terrain.deform?.(this.position.x, this.position.z, 0.9 + impact * 1.4, 0.1 + impact * 0.28);
      ctx.services.get('weather')?.burst(this.position, impact);
      this.airTime = 0;
      this.fallSpeed = 0;
      this.state = 'land';
      // `land` is a strictly time-boxed recovery blip. It is cleared by the
      // timer below no matter what, and it is overwritten immediately by
      // walk/run if he is still moving, so it cannot become a sticky state.
      this.landTimer = LAND_RECOVER;
      if (this.standingOn?.onLand) this.standingOn.onLand(this);
    }

    if (this.grounded) {
      this.lastGroundY = this.position.y;
      const speed = Math.hypot(this.velocity.x, this.velocity.z);
      this.gait = saturate(speed / RUN_SPEED);
      if (speed > 0.3) {
        this.state = speed > WALK_SPEED + 0.6 ? 'run' : 'walk';
        // Footstep cadence scales with stride length, not time, so audio stays
        // locked to the animation at every speed.
        this.stepDistance += speed * dt;
        const stride = speed > WALK_SPEED ? 1.85 : 1.25;
        if (this.stepDistance >= stride) {
          this.stepDistance = 0;
          ctx.events.emit('player:footstep', { surface: this.groundSurface, foot: this.nextFoot });
          terrain.deform?.(this.position.x, this.position.z, 0.42, 0.09);
          this.nextFoot = this.nextFoot === 'l' ? 'r' : 'l';
        }
      } else if (this.state === 'land') {
        // Standing still after a landing: hold the recovery for a beat, then
        // fall through to idle. Bounded by construction.
        if (this.landTimer <= 0) {
          this.state = 'idle';
          this.gait = 0;
        } else {
          this.gait = 0;
        }
      } else if (this.state === 'walk' || this.state === 'run') {
        this.state = 'idle';
        this.gait = 0;
      }
    }

    /* ---- fell off the mountain ---- */
    if (this.position.y < this.lastGroundY - 55) this.kill('fall');

    this.object.position.copy(this.position);
    this.object.rotation.y = this.yaw;
  }

  get currentSurface(): SurfaceKind {
    return this.groundSurface;
  }
}

function dampAngle(a: number, b: number, lambda: number, dt: number): number {
  // Take the short way around the circle.
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * (1 - Math.exp(-lambda * dt));
}

const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
