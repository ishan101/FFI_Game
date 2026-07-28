/**
 * THE SUMMIT
 * ==========
 * The payoff. Checkpoint four falls, the flagpole rises out of the summit snow,
 * the boy climbs it and hoists the Tiranga.
 *
 * PHASES
 *   hidden    nothing on the summit but snow
 *   rising    the pole is driven up out of the drift (1.6 s), beacon + snow burst
 *   revealed  waiting for the player to walk into the base ring
 *   climbing  control surrendered, the boy hauls himself up the foot pegs
 *   hoisting  the flag leaves his hand and goes up the halyard
 *   done      celebrating, victory card up
 *
 * WHY THE POLE RISES INSTEAD OF SCALING IN
 * A group scaled from 0.001 reads as a bug, and it cannot be used at all once
 * the flag is parented to the pole (the cloth would be scaled with it). Driving
 * the whole rig up from below the surface is occluded by the terrain mesh for
 * free, so it reads as the mountain giving the pole up. The pole's transform is
 * back to identity by the time anything is attached to it.
 *
 * THE CLIMB IS COMMITTED
 * Once it starts, control is taken away and the sequence runs to the victory
 * screen. A cancellable climb means the player can end up halfway up a pole with
 * no way down, and there is nothing left to do on this mountain anyway.
 */

import * as THREE from 'three';
import { saturate, smoothstep } from '../core/noise';
import type { GameContext, GameDirectorService, System } from '../core/types';
import type { DirectorInternals, FinaleHooks } from './gameplayLink';
import { POLE_HEIGHT, POLE_TOP_LOCAL_Y, POLE_X, POLE_Z } from './layout';

const RISE_DURATION = 1.6;
const CLIMB_DURATION = 4.2;
const HOIST_DURATION = 3.4;
/** How far below the summit surface the pole starts. */
const RISE_DEPTH = POLE_HEIGHT + 1.4;
/** Feet height at the top of the climb, above the pole base. */
const CLIMB_TOP = POLE_HEIGHT - 2.2;
/** Walk inside this of the base to commit to the climb. */
const CLIMB_TRIGGER = 2.4;

type Phase = 'hidden' | 'rising' | 'revealed' | 'climbing' | 'hoisting' | 'done';

export class FinaleSystem implements System, FinaleHooks {
  readonly name = 'finale';
  readonly order = 85;

  private ctx!: GameContext;
  private pole = new THREE.Group();
  private beacon!: THREE.Mesh;
  private beaconMaterial!: THREE.MeshBasicMaterial;
  private ring!: THREE.Mesh;
  private ringMaterial!: THREE.MeshBasicMaterial;
  private readonly base = new THREE.Vector3();

  private phase: Phase = 'hidden';
  /** Seconds inside the current phase. */
  private t = 0;
  private riseT = 0;
  private hinted = false;

  init(ctx: GameContext): void {
    this.ctx = ctx;
    const terrain = ctx.services.need('terrain');
    const director = ctx.services.need('director') as GameDirectorService & Partial<DirectorInternals>;
    director.attachFinale?.(this);

    // Sample the real heightfield: the pole must stand on the flat summit cap,
    // not hover over it or sink into it. The cap is dead level for 30 units, so
    // one sample is the ground under the whole 1.85 m base.
    this.base.set(POLE_X, terrain.height(POLE_X, POLE_Z), POLE_Z);
    if (ctx.flags.debug) {
      let spread = 0;
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        const h = terrain.height(POLE_X + Math.cos(a) * 2, POLE_Z + Math.sin(a) * 2);
        spread = Math.max(spread, Math.abs(h - this.base.y));
      }
      console.info(`[finale] pole base y=${this.base.y.toFixed(3)}, ground spread over r=2 is ${spread.toFixed(3)}m`);
    }

    const kit = director.platformKit;
    if (!kit) throw new Error('[finale] the director must build the platform kit first');
    const built = kit.makeFlagpole(POLE_HEIGHT);
    this.pole.add(built.group);
    this.beacon = built.beacon;
    this.beaconMaterial = built.beacon.material as THREE.MeshBasicMaterial;

    // Landing ring: tells the player where to stand to start the climb.
    this.ringMaterial = new THREE.MeshBasicMaterial({
      color: 0xffd08a,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.ring = new THREE.Mesh(new THREE.RingGeometry(CLIMB_TRIGGER - 0.35, CLIMB_TRIGGER, 40), this.ringMaterial);
    this.ring.rotation.x = -Math.PI / 2;
    this.ring.position.y = 0.06;
    this.ring.renderOrder = 2;
    this.pole.add(this.ring);

    this.pole.position.copy(this.base);
    this.pole.visible = false;
    ctx.scene.add(this.pole);

    // The capture harness fires this event by hand to stage the summit shots, so
    // the reveal must be reachable from the event as well as from the director.
    ctx.events.on('game:completed', () => this.reveal());
  }

  /* ---------------------------------------------------------------- */
  /* FinaleHooks                                                      */
  /* ---------------------------------------------------------------- */

  reveal(): void {
    if (this.phase !== 'hidden') return;
    this.phase = 'rising';
    this.t = 0;
    this.riseT = 0;
    this.hinted = false;
    this.pole.visible = true;
    this.pole.position.set(this.base.x, this.base.y - RISE_DEPTH, this.base.z);
    this.beacon.visible = true;
    this.beaconMaterial.opacity = 0.85;

    const { services } = this.ctx;
    services.get('hud')?.banner('The summit!', 'Climb the flagpole and hoist the Tiranga', 5200);
    services.get('postfx')?.flash(0.3, 0xffe3b0);
    services.get('cameraRig')?.shake(0.45, 0.8);
    services.get('weather')?.burst(this.base, 1);
    services.get('audio')?.play('rope');
  }

  reset(): void {
    this.phase = 'hidden';
    this.t = 0;
    this.riseT = 0;
    this.hinted = false;
    this.pole.visible = false;
    this.pole.position.set(this.base.x, this.base.y - RISE_DEPTH, this.base.z);
    this.beacon.visible = false;
    this.beaconMaterial.opacity = 0;
    this.ringMaterial.opacity = 0;

    const { services } = this.ctx;
    const character = services.get('character');
    character?.setClimbPhase(0);
    character?.setHoistPhase(0);
    // Hand the flag back to the boy, or the second run starts with an empty
    // fist and a flag still flying on a hidden pole.
    if (character) services.get('flag')?.followHand(character.flagHand);
    const player = services.get('player');
    player?.setControlEnabled(true);
    player?.setState('idle');
  }

  /* ---------------------------------------------------------------- */

  update(dt: number, ctx: GameContext): void {
    if (this.phase === 'hidden') return;

    const player = ctx.services.need('player');
    const character = ctx.services.get('character');
    const flag = ctx.services.get('flag');

    /* ---- the reveal ---- */
    if (this.riseT < 1) {
      this.riseT = saturate(this.riseT + dt / RISE_DURATION);
      // Fast out of the snow, settling at the top: a driven post, not a lift.
      const e = 1 - Math.pow(1 - this.riseT, 3);
      this.pole.position.y = this.base.y - RISE_DEPTH * (1 - e);
      this.beaconMaterial.opacity = 0.85 * (1 - this.riseT) ** 2;
      if (this.riseT >= 1) {
        this.pole.position.copy(this.base);
        this.beacon.visible = false;
        if (this.phase === 'rising') this.phase = 'revealed';
        ctx.services.get('weather')?.burst(this.base, 0.8);
        ctx.services.get('cameraRig')?.shake(0.3, 0.35);
      }
    }

    switch (this.phase) {
      case 'rising':
        return;

      case 'revealed': {
        // Breathing ring at the base, plus a nudge if they hang back.
        this.t += dt;
        this.ringMaterial.opacity = 0.24 + 0.16 * Math.sin(this.t * 2.2);
        if (!this.hinted && this.t > 9) {
          this.hinted = true;
          ctx.services.get('hud')?.toast('Walk to the flagpole', 3200);
        }
        const dx = player.position.x - this.base.x;
        const dz = player.position.z - this.base.z;
        if (player.grounded && dx * dx + dz * dz < CLIMB_TRIGGER * CLIMB_TRIGGER) {
          this.startClimb(ctx);
        }
        return;
      }

      case 'climbing': {
        this.t += dt;
        const p = saturate(this.t / CLIMB_DURATION);
        // Ease out at the top so the last reach reads as effort.
        player.position.y = this.base.y + smoothstep(0, 1, p) * CLIMB_TOP;
        player.object.position.copy(player.position);
        // climbPhase is a 0..1 cycle: ~1.6 hand-over-hand pulls a second.
        character?.setClimbPhase(this.t * 1.6);
        this.ringMaterial.opacity = Math.max(0, this.ringMaterial.opacity - dt * 0.6);
        if (p >= 1) {
          this.phase = 'hoisting';
          this.t = 0;
          player.setState('hoist');
          ctx.events.emit('flag:hoisting', undefined);
          flag?.attachToPole(this.pole, POLE_TOP_LOCAL_Y);
          ctx.services.get('audio')?.play('flag-raise');
        }
        return;
      }

      case 'hoisting': {
        this.t += dt;
        const p = saturate(this.t / HOIST_DURATION);
        character?.setHoistPhase(smoothstep(0, 0.55, p));
        flag?.setHoistProgress(smoothstep(0.1, 1, p));
        if (p >= 1) this.finish(ctx);
        return;
      }

      case 'done':
        return;
    }
  }

  private startClimb(ctx: GameContext): void {
    const player = ctx.services.need('player');
    this.phase = 'climbing';
    this.t = 0;
    player.setControlEnabled(false);
    // Stand him on the +Z face of the mast, facing into it (yaw PI looks at -Z).
    // teleport() resets the state to idle, so claim 'climb' after it, not before.
    player.teleport(new THREE.Vector3(this.base.x, this.base.y, this.base.z + 0.45), Math.PI);
    player.setState('climb');
    ctx.services.get('cameraRig')?.playShot('hoist', CLIMB_DURATION + HOIST_DURATION + 1.5);
    ctx.services.get('audio')?.play('climb');
    ctx.services.get('hud')?.banner('Up you go!', '', 2400);
    ctx.events.emit('climb:started', undefined);
  }

  private finish(ctx: GameContext): void {
    this.phase = 'done';
    const player = ctx.services.need('player');
    player.setState('celebrate');
    ctx.events.emit('flag:hoisted', undefined);
    ctx.services.get('postfx')?.flash(0.42, 0xffe9b0);
    ctx.services.get('hud')?.screen('victory', {
      deaths: ctx.services.get('director')?.deaths ?? 0,
    });
    ctx.services.get('audio')?.play('victory');
    ctx.services.get('cameraRig')?.playShot('victory', 12);
  }

  /** Used by the capture harness to attach the flag directly. */
  get poleObject(): THREE.Object3D {
    return this.pole;
  }

  dispose(): void {
    this.ring.geometry.dispose();
    this.ringMaterial.dispose();
    this.pole.clear();
    this.pole.removeFromParent();
  }
}
