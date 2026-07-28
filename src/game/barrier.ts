/**
 * THE CHECKPOINT BARRIER
 * ======================
 * A rampart of glacier ice thrown right across the gully at a checkpoint, with
 * exactly four openings in it — and each opening plugged by an answer plinth.
 * This is the piece of geometry that makes the quiz compulsory.
 *
 * Before it existed the four plinths were four islands in a 68 m wide corridor
 * and a play-tester walked straight past all of them without jumping once. The
 * shape of the fix is described at length in layout.ts (see "THE GATE"); this
 * module is only the construction and the animation.
 *
 * TWO THINGS THAT MATTER HERE
 * ---------------------------
 *  - THE SEAL IS REAL. Every box in `barrierBoxes()` becomes a registered
 *    `BoxCollider`. The blocks are computed as an exact tiling of
 *    [-400, +400] minus the four openings, so adjacent boxes share their x
 *    boundary and there is no sliver for the capsule to slip through. Out past
 *    |x| = BARRIER_VISIBLE_X the blocks carry no mesh — they are buried inside
 *    the massif, and they are 1040 m tall so that a player who scrambles up the
 *    gully wall (PlayerSystem has no slope limit, so they can) still cannot get
 *    over the top or under the bottom.
 *  - IT OPENS, AND IT NEVER TRAPS. The instant the answer is right the colliders
 *    are disabled and the wall sinks into the snow over SINK_TIME. Nothing about
 *    the wall can block the way forward, the respawn point or a walk back down.
 *    Colliders go off on frame one of the animation, not at the end of it, so
 *    there is no window in which the player is standing on a plinth with a wall
 *    still in front of them.
 *
 * Nothing here can kill. A fluffed jump hits the stone face of a plinth and the
 * player lands on the snow at its foot, which is walkable route floor — no gap,
 * no pit, no soft-lock. Walk back and try again.
 */

import * as THREE from 'three';
import { saturate } from '../core/noise';
import type { BoxCollider } from '../core/types';
import {
  BARRIER_THICKNESS,
  type BarrierBox,
  answerZ,
  barrierBoxes,
} from './layout';
import type { PlatformKit } from './platformKit';

/** Seconds the rampart takes to give way once the answer is right. */
const SINK_TIME = 1.35;
/** Extra sink beyond a block's own height, so no crest is left peeping out. */
const SINK_MARGIN = 1.4;

interface Section {
  mesh: THREE.Object3D;
  baseY: number;
  drop: number;
  /** 0..1 stagger so the wall folds rather than dropping as one slab. */
  lag: number;
}

export class CheckpointBarrier {
  readonly group = new THREE.Group();
  /** Registered with PlayerService by the director, alongside the gate's own. */
  readonly colliders: BoxCollider[] = [];
  /** The authored boxes, kept for the debug audit. */
  readonly boxes: BarrierBox[];
  /** Centre of the wall, for the snow burst when it collapses. */
  readonly centre = new THREE.Vector3();

  private readonly sections: Section[] = [];
  private sinking = false;
  private t = 0;

  constructor(kit: PlatformKit, cp: number, seed: number) {
    const z = answerZ(cp);
    this.group.name = `gate${cp}-barrier`;
    this.boxes = barrierBoxes(cp);
    // Anchor the collapse effect on the middle of the wall, not on whichever box
    // happens to be first (which is the buried block 400 m up the flank).
    const mid = this.boxes.find((b) => b.visible && b.x0 <= 0 && b.x1 >= 0)
      ?? this.boxes.find((b) => b.visible);
    this.centre.set(0, mid ? mid.groundMax + 1 : 0, z);

    const t = BARRIER_THICKNESS / 2;
    let s = seed;
    for (const b of this.boxes) {
      s += 17;
      this.colliders.push({
        min: new THREE.Vector3(b.x0, b.bottom, z - t),
        max: new THREE.Vector3(b.x1, b.top, z + t),
        // Landing on this is impossible by construction, but the surface kind is
        // what the footstep/impact audio would key off, so keep it honest.
        surface: 'ice',
        tag: `cp${cp}-barrier`,
        enabled: true,
      });

      if (!b.visible) continue;
      const w = b.x1 - b.x0;
      // Body reaches from the crest down past the LOWEST ground under the
      // footprint, so a block spanning rising ground is never undercut.
      const h = b.top - b.groundMin + 1.2;
      const spikes = w < 2.4 ? 2 : Math.min(6, Math.max(2, Math.round(w / 2.0)));
      const mesh = kit.makeIceWallSection(w, h, BARRIER_THICKNESS, s, spikes);
      mesh.position.set((b.x0 + b.x1) / 2, b.top, z);
      this.group.add(mesh);
      this.sections.push({
        mesh,
        baseY: b.top,
        drop: h + SINK_MARGIN,
        // Middle of the wall goes first; the flanks follow.
        lag: Math.min(0.55, (Math.abs(b.x0 + b.x1) / 2 / 40) * 0.55),
      });
    }
  }

  /** True once the wall has given way (or is in the act of doing so). */
  get opened(): boolean {
    return this.sinking;
  }

  /**
   * The answer was right: the way through opens. Colliders are dropped on this
   * frame so the player can walk off the plinth immediately; the mesh catches up
   * over SINK_TIME.
   */
  open(): void {
    if (this.sinking) return;
    this.sinking = true;
    this.t = 0;
    for (const c of this.colliders) c.enabled = false;
  }

  /** Back to a closed gate: used when a failed checkpoint is re-armed and on
   *  restart, so run two lays out exactly like run one. */
  close(): void {
    this.sinking = false;
    this.t = 0;
    for (const c of this.colliders) c.enabled = true;
    for (const s of this.sections) s.mesh.position.y = s.baseY;
    this.group.visible = true;
  }

  update(dt: number): void {
    if (!this.sinking || this.t >= 1) return;
    this.t = saturate(this.t + dt / SINK_TIME);
    for (const s of this.sections) {
      const p = saturate((this.t - s.lag) / Math.max(1e-3, 1 - s.lag));
      // Accelerating collapse: slow to let go, fast once it does.
      s.mesh.position.y = s.baseY - s.drop * p * p;
    }
    if (this.t >= 1) this.group.visible = false;
  }

  dispose(): void {
    this.sections.length = 0;
    this.colliders.length = 0;
    this.group.clear();
    this.group.removeFromParent();
  }
}
