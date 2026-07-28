import * as THREE from 'three';
import { damp, saturate } from '../core/noise';
import type { CameraRigService, GameContext, System } from '../core/types';

/**
 * Third-person spring rig with terrain-aware collision.
 * Runs late (order 900) so it sees the final player transform for this frame —
 * following a stale position is the classic source of camera judder.
 */
export class CameraRigSystem implements System, CameraRigService {
  readonly name = 'cameraRig';
  readonly order = 900;

  private target: THREE.Object3D | null = null;
  private orbitYaw = 0;
  private orbitPitch = 0.16;
  private distance = 5.4;
  private currentDistance = 5.4;
  private smoothTarget = new THREE.Vector3();
  private shakeAmount = 0;
  private shakeTime = 0;
  private shot: string | null = null;
  private shotTime = 0;
  private shotDuration = 0;
  private initialised = false;

  cinematic = false;

  init(ctx: GameContext): void {
    const player = ctx.services.get('player');
    if (player) this.setTarget(player.object);
    ctx.services.set('cameraRig', this);

    ctx.events.on('player:died', () => this.playShot('death', 1.6));
    ctx.events.on('player:land', ({ impact }) => {
      if (impact > 0.35) this.shake(impact * 0.5, 0.25);
    });
  }

  setTarget(o: THREE.Object3D | null): void {
    this.target = o;
    this.initialised = false;
  }

  playShot(name: 'title' | 'checkpoint' | 'death' | 'hoist' | 'victory', duration = 3): void {
    this.shot = name;
    this.shotTime = 0;
    this.shotDuration = duration;
    this.cinematic = true;
  }

  shake(amount: number, duration = 0.3): void {
    this.shakeAmount = Math.max(this.shakeAmount, amount);
    this.shakeTime = Math.max(this.shakeTime, duration);
  }

  setPose(pos: THREE.Vector3, lookAt: THREE.Vector3): void {
    this.pendingPose = { pos: pos.clone(), lookAt: lookAt.clone() };
  }

  private pendingPose: { pos: THREE.Vector3; lookAt: THREE.Vector3 } | null = null;

  update(dt: number, ctx: GameContext): void {
    const { camera, input, flags } = ctx;

    // Explicit pose wins: used by the screenshot harness.
    if (this.pendingPose) {
      camera.position.copy(this.pendingPose.pos);
      camera.lookAt(this.pendingPose.lookAt);
      camera.updateMatrixWorld();
      return;
    }
    if (!this.target) return;

    this.orbitYaw -= input.lookX;
    this.orbitPitch = THREE.MathUtils.clamp(this.orbitPitch + input.lookY, -0.55, 1.05);

    const player = ctx.services.get('player');

    // Aim point sits at chest height and leads the motion slightly so the player
    // sees where they are going rather than where they were.
    _desired.copy(this.target.position);
    _desired.y += 1.15;
    if (player) _desired.addScaledVector(player.velocity, 0.09);

    if (!this.initialised) {
      this.smoothTarget.copy(_desired);
      this.initialised = true;
    }
    // Vertical follow is looser than horizontal: it hides stair-stepping over
    // terrain while keeping horizontal tracking tight.
    this.smoothTarget.x = damp(this.smoothTarget.x, _desired.x, 14, dt);
    this.smoothTarget.z = damp(this.smoothTarget.z, _desired.z, 14, dt);
    this.smoothTarget.y = damp(this.smoothTarget.y, _desired.y, player?.grounded ? 8 : 4.5, dt);

    if (this.shot) {
      this.shotTime += dt;
      if (this.shotTime >= this.shotDuration) {
        this.shot = null;
        this.cinematic = false;
      }
    }

    // Pull in when sprinting for a sense of speed, push out in the air.
    const speedZoom = player ? player.gait * 0.55 : 0;
    const airZoom = player && !player.grounded ? 0.8 : 0;
    this.distance = 5.4 + speedZoom + airZoom;
    this.currentDistance = damp(this.currentDistance, this.distance, 6, dt);

    const cp = Math.cos(this.orbitPitch);
    _offset.set(
      Math.sin(this.orbitYaw) * cp,
      Math.sin(this.orbitPitch) + 0.22,
      Math.cos(this.orbitYaw) * cp,
    ).multiplyScalar(this.currentDistance);

    _pos.copy(this.smoothTarget).add(_offset);

    // Keep the camera above the snow: sample the terrain along the boom.
    const terrain = ctx.services.get('terrain');
    if (terrain) {
      const minY = terrain.height(_pos.x, _pos.z) + 0.85;
      if (_pos.y < minY) _pos.y = minY;
    }

    camera.position.copy(_pos);
    camera.lookAt(this.smoothTarget);

    if (this.shakeTime > 0 && !flags.reducedMotion) {
      this.shakeTime -= dt;
      const k = saturate(this.shakeTime / 0.3) * this.shakeAmount;
      const t = ctx.time.elapsed * 47;
      camera.position.x += Math.sin(t) * k * 0.16;
      camera.position.y += Math.sin(t * 1.7 + 1.3) * k * 0.16;
      camera.rotateZ(Math.sin(t * 0.9) * k * 0.02);
      if (this.shakeTime <= 0) this.shakeAmount = 0;
    }

    camera.updateMatrixWorld();

    // Autofocus depth of field on the character.
    ctx.services.get('postfx')?.setFocus(camera.position.distanceTo(this.smoothTarget));
  }
}

const _desired = new THREE.Vector3();
const _offset = new THREE.Vector3();
const _pos = new THREE.Vector3();
