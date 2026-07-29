/**
 * CHECKPOINT GATE
 * ===============
 * One checkpoint: the cairn that marks it, the four approach stones you run onto,
 * and the four answer plinths you leap to. This is the whole obstacle set for one
 * question, so arming, shuffling, resolving and resetting all live in one place
 * and DirectorSystem stays a state machine rather than a construction site.
 *
 * Two gameplay rules are enforced here rather than in the director:
 *
 *  - RESHUFFLE ON EVERY ATTEMPT. The slot the correct answer sits in is derived
 *    from (checkpoint, attempt) through a seeded PRNG, so a run is reproducible
 *    for the screenshot harness but a retry never repeats the previous layout —
 *    and the correct answer is guaranteed to *move*, so "it was C last time"
 *    is never a strategy.
 *  - INDEPENDENT REACHABILITY. While the player is standing on one plinth the
 *    other three stop being landable (see `poll`). Since the gate barrier was
 *    added there is also a 1.8 m solid ice pillar between neighbouring lanes
 *    whose crest is 3.55 m above a plinth top — a metre more than the jump apex —
 *    so the hop is geometrically impossible as well as disallowed. Both are kept:
 *    the geometry is the guarantee, the collider gating is the safety net for
 *    clipped corners.
 *
 * AND ONE RULE THAT USED NOT TO BE ENFORCED AT ALL
 *
 *  - THE ANSWER IS COMPULSORY. `CheckpointBarrier` seals the whole 68 m walkable
 *    corridor (and everything either side of it, out to the playable bounds) with
 *    four openings, and each opening is plugged by an answer plinth. Landing on a
 *    plinth is the only way past. A play-tester previously walked round the
 *    entire quiz without jumping once.
 */

import * as THREE from 'three';
import { mulberry32 } from '../core/noise';
import type { BoxCollider, PlayerService, QuizQuestion } from '../core/types';
import { AnswerPlatform } from './answerPlatform';
import { CheckpointBarrier } from './barrier';
import {
  CAIRN_X,
  CHECKPOINT_Z,
  LAUNCH_D,
  LAUNCH_RISE,
  LAUNCH_W,
  PAD_RISE,
  PAD_W,
  WAYPOST_LEAD_Z,
  WAYPOST_X,
  answerZ,
  laneX,
  launchZ,
} from './layout';
import type { PlatformKit } from './platformKit';
import { SHUFFLE_SEED } from './quiz';
import { makeCheckpointPlateTexture } from './signage';

/** Height of a lane's light column above the snow. Taller than the rampart crest
 *  (4.8 m) plus the answer board above it, so it reads from the whole approach. */
const GATE_SHAFT_H = 11;
/** How far back up the route a lane's breadcrumb ribbon starts. */
const GATE_RIBBON_LEAD = 17;

export interface GateResources {
  kit: PlatformKit;
  /** Shared A/B/C/D medallions, indexed by slot. */
  letters: THREE.Texture[];
  verdict: { correct: THREE.Texture; wrong: THREE.Texture };
  /** Cached answer-board texture for a given answer string. */
  board(answer: string): THREE.Texture;
  /** Small route plate for the off-line signpost at the cairn. Shared by every
   *  checkpoint that uses the same wording, so it is a cache, not a factory. */
  wayPlate(label: string): THREE.Texture;
  height(x: number, z: number): number;
  anisotropy: number;
  /**
   * Physical scale of the answer boards.
   *
   * The boards are 4.4 x 2.06 m, sized so the type resolves from 26 m out on a
   * desktop frame. On a phone in portrait the camera now sits much closer to the
   * gate (the pull-back had to be capped, because on that aspect it shrank the
   * character to 13% of the frame in exchange for a lane cluster that could not fit
   * anyway) — and at that distance a 4.4 m board is wider than the viewport. A
   * capture shows two of them filling the top half of the screen with cropped words
   * on them, which is worse than useless: the HUD already carries the question and
   * all four answers in full. Scaled down on the mobile tier, the boards go back to
   * doing the one job the world needs from them — showing which lane is which
   * letter.
   */
  boardSize: number;
}

export class CheckpointGate {
  readonly index: number;
  readonly question: QuizQuestion;
  /** Static geometry: cairn and approach stones. */
  readonly group = new THREE.Group();
  readonly platforms: AnswerPlatform[] = [];
  /** The rampart that makes answering compulsory. */
  readonly barrier: CheckpointBarrier;
  /** Colliders owned by this gate: the barrier blocks, the four approach stones
   *  and the four plinths. Registered wholesale by the director. */
  readonly colliders: BoxCollider[] = [];
  /** Cairn position — the trigger point and the respawn anchor. */
  readonly markerPosition = new THREE.Vector3();

  /** Display slot -> authored answer index. */
  order: number[] = [0, 1, 2, 3];
  armed = false;
  cleared = false;
  /** Last plinth the player stood on while this gate was armed, or -1. */
  lastTouched = -1;

  private readonly res: GateResources;
  private attempt = 0;
  private readonly lantern: THREE.MeshStandardMaterial;
  private readonly pennant: THREE.Object3D;
  private readonly plate: THREE.Texture;
  private lanternTarget = 0.12;
  /** Slot the correct answer occupied on the previous attempt, or -1. */
  private lastCorrectSlot = -1;

  constructor(index: number, question: QuizQuestion, res: GateResources) {
    this.index = index;
    this.question = question;
    this.res = res;

    const az = answerZ(index);
    const lz = launchZ(index);
    const markerZ = CHECKPOINT_Z[index];
    this.markerPosition.set(0, res.height(0, markerZ), markerZ);

    /* ---- the cairn ---- */
    // Unrotated: the plate and pennant already face +Z, which is where the
    // player is walking in from.
    this.plate = makeCheckpointPlateTexture(index, CHECKPOINT_Z.length, res.anisotropy);
    const cairn = res.kit.makeCairn(this.plate);
    // Mesh steps off the walking line; the trigger stays on it. See CAIRN_X.
    cairn.group.position.set(CAIRN_X, res.height(CAIRN_X, markerZ), markerZ);
    this.lantern = cairn.lanternMaterial.clone();
    applyMaterial(cairn.group, cairn.lanternMaterial, this.lantern);
    this.pennant = cairn.pennant;
    this.group.add(cairn.group);

    /* ---- the answer slots ---- */
    this.shuffle();

    /* ---- the route signpost ----
     * All that is left of the old approach gantry (see layout.ts, THE ROUTE
     * SIGNPOST): a 1.5 x 0.75 m plate on a 1.9 m post, 11.5 m off the walking
     * line, carrying a word and an arrow and nothing else. It has no collider, it
     * is nowhere near the corridor centre where the camera boom sits, and it
     * cannot occlude the four answer boards 26 m further on. The words that used
     * to be up there — the question and all four answers — are on the HUD, which
     * is where words belong. */
    const sz = markerZ + WAYPOST_LEAD_Z;
    const post = res.kit.makeWaySign(res.wayPlate('CHECKPOINT'));
    post.position.set(WAYPOST_X, res.height(WAYPOST_X, sz), sz);
    // Turned a few degrees towards the route so it reads from the walking line.
    post.rotation.y = -0.26;
    this.group.add(post);

    /* ---- the rampart. Built first so it is behind everything in the group. ---- */
    this.barrier = new CheckpointBarrier(res.kit, index, 6100 + index * 211);
    this.group.add(this.barrier.group);
    for (const c of this.barrier.colliders) this.colliders.push(c);

    /* ---- approach stones: one per lane, straight in front of its plinth ---- */
    for (let slot = 0; slot < 4; slot++) {
      const x = laneX(slot);
      const top = res.height(x, lz) + LAUNCH_RISE;
      const stone = res.kit.makeSteppingStone(LAUNCH_W, LAUNCH_D, LAUNCH_RISE, 8100 + index * 31 + slot);
      stone.position.set(x, top, lz);
      this.group.add(stone);
      this.colliders.push({
        min: new THREE.Vector3(x - LAUNCH_W / 2, top - 2.4, lz - LAUNCH_D / 2),
        max: new THREE.Vector3(x + LAUNCH_W / 2, top, lz + LAUNCH_D / 2),
        surface: 'rock',
        tag: `cp${index}-launch${slot}`,
        enabled: true,
      });
    }

    /* ---- finding the gate ----
     * "Checkpoint 4 is just a big wall." It is: a 4.8 m rampart across the whole
     * 68 m corridor with four 3 m openings in it, and a player who walks up to it
     * anywhere except a lane sees nothing but ice. The answer boards DO stand
     * above the crest, but only over the lanes — 8.7 m either side of the centre
     * at most, which is a quarter of the corridor.
     *
     * So each lane gets the same two cues the traversal gates got, and for the
     * same reason: a column of light rising out of the opening, visible over the
     * wall from anywhere, and a breadcrumb ribbon on the snow leading from the
     * corridor centre into the lane. Both are additive cards with no colliders and
     * no shadow casting, so they cannot occlude a board or block a jump. */
    for (let slot = 0; slot < 4; slot++) {
      const x = laneX(slot);
      const ground = res.height(x, az);
      const shaft = res.kit.makeGateShaft(PAD_W, GATE_SHAFT_H);
      shaft.position.set(x, ground, az);
      this.group.add(shaft);

      const pts: THREE.Vector3[] = [];
      const at = (rx: number, rz: number): THREE.Vector3 =>
        new THREE.Vector3(rx, res.height(rx, rz), rz);
      const nearZ = lz + LAUNCH_D / 2 + 1.2;
      pts.push(at(0, nearZ + GATE_RIBBON_LEAD));
      // ~1.2 m sampling; see the note in traversal.ts about chords cutting through
      // drifted snow between samples.
      const steps = Math.max(6, Math.round(GATE_RIBBON_LEAD / 1.2));
      for (let i = 1; i <= steps; i++) {
        const u = i / steps;
        const e = u * u * (3 - 2 * u);
        pts.push(at(x * e, nearZ + GATE_RIBBON_LEAD * (1 - u)));
      }
      pts.push(at(x, nearZ));
      const ribbon = res.kit.makeRouteRibbon(pts, 1.0);
      if (ribbon) this.group.add(ribbon);
    }

    /* ---- the four answer plinths (order already fixed above) ---- */
    for (let slot = 0; slot < 4; slot++) {
      const x = laneX(slot);
      const top = res.height(x, az) + PAD_RISE;
      const platform = new AnswerPlatform(res.kit, {
        slot,
        origin: new THREE.Vector3(x, top, az),
        rise: PAD_RISE,
        answerTexture: res.board(question.answers[this.order[slot]]),
        letterTexture: res.letters[slot],
        verdictTextures: res.verdict,
        boardSize: res.boardSize,
        seed: 3300 + index * 97 + slot * 13,
      });
      this.platforms.push(platform);
      this.colliders.push(platform.collider);
      this.group.add(platform.root, platform.fx);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Answer slots                                                     */
  /* ---------------------------------------------------------------- */

  /**
   * Seeded Fisher-Yates over the four slots. Deterministic in
   * (checkpoint, attempt), and rejected until the correct answer lands in a
   * different slot than last time.
   */
  private shuffle(): void {
    for (let tries = 0; tries < 8; tries++) {
      const rand = mulberry32(SHUFFLE_SEED + this.index * 7919 + this.attempt * 104729 + tries * 71);
      const order = [0, 1, 2, 3];
      for (let k = 3; k > 0; k--) {
        const j = Math.floor(rand() * (k + 1));
        const t = order[k];
        order[k] = order[j];
        order[j] = t;
      }
      const slot = order.indexOf(this.question.correctIndex);
      if (slot !== this.lastCorrectSlot || tries === 7) {
        this.order = order;
        this.lastCorrectSlot = slot;
        return;
      }
    }
  }

  /** Answers in display order — exactly what goes on the boards and the HUD. */
  displayAnswers(): string[] {
    return this.order.map((i) => this.question.answers[i]);
  }

  /* ---------------------------------------------------------------- */
  /* Lifecycle                                                        */
  /* ---------------------------------------------------------------- */

  /** Re-shuffle and repaint the boards. Called when a failed gate is re-armed. */
  rearm(): void {
    this.attempt++;
    this.repaint();
  }

  /** Full reset for a fresh run: identical to a cold boot, so run 2 == run 1. */
  reset(): void {
    this.attempt = 0;
    this.lastCorrectSlot = -1;
    this.repaint();
  }

  private repaint(): void {
    this.shuffle();
    this.armed = false;
    this.cleared = false;
    this.lastTouched = -1;
    this.lanternTarget = 0.12;
    // The gate closes again. Only ever called on a checkpoint that has NOT been
    // cleared (a re-arm after death) or on a full restart, so a solved gate is
    // never re-sealed behind the player.
    this.barrier.close();
    for (let slot = 0; slot < 4; slot++) {
      this.platforms[slot].reset();
      this.platforms[slot].setAnswerTexture(
        this.res.board(this.question.answers[this.order[slot]]),
      );
    }
  }

  /** Apply the verdict: the chosen plinth reacts, the other three dim. */
  resolve(slot: number, correct: boolean): void {
    this.armed = false;
    for (let i = 0; i < 4; i++) {
      if (i === slot) this.platforms[i].setVerdict(correct);
      else this.platforms[i].setDimmed();
    }
    if (correct) {
      this.cleared = true;
      this.lanternTarget = 2.6;
      // The way opens. Colliders drop on this frame, so the player standing on
      // the plinth is never fenced in while the mesh is still animating.
      this.barrier.open();
    }
  }

  /**
   * Which plinth the player is standing on, or -1. While one is occupied the
   * others stop being landable so a plinth-to-plinth hop cannot answer for you.
   */
  poll(player: PlayerService): number {
    let standing = -1;
    for (let i = 0; i < 4; i++) {
      if (this.platforms[i].isStandingOn(player)) {
        standing = i;
        break;
      }
    }
    // Remember the last plinth he was actually on. If he leaves through the far
    // side of the gate before the commit timer has run, THAT is the answer he
    // gave — see the far-face rule in DirectorSystem. Without this, hopping onto a
    // plinth and immediately jumping onward answered nothing at all and walked
    // straight past the quiz.
    if (standing >= 0) this.lastTouched = standing;
    for (let i = 0; i < 4; i++) {
      const p = this.platforms[i];
      if (p.answered) continue;
      p.collider.enabled = standing < 0 || i === standing;
    }
    return standing;
  }

  update(dt: number, elapsed: number): void {
    this.barrier.update(dt);
    for (const p of this.platforms) p.update(dt, elapsed);
    // Lantern warms up when the gate is solved; a cleared checkpoint should read
    // as solved from the far side of the bench.
    const e = this.lantern.emissiveIntensity;
    this.lantern.emissiveIntensity = e + (this.lanternTarget - e) * Math.min(1, dt * 3);
    // Pennant flutter. Cheap, seeded by position, and it draws the eye to the
    // marker from a long way off.
    this.pennant.rotation.y = Math.sin(elapsed * 2.1 + this.index) * 0.22;
    this.pennant.rotation.z = Math.sin(elapsed * 3.3 + this.index * 2) * 0.06;
  }

  dispose(): void {
    for (const p of this.platforms) p.dispose();
    this.barrier.dispose();
    this.plate.dispose();
    this.lantern.dispose();
    this.group.clear();
    this.group.removeFromParent();
  }
}

/** Swap a cloned material in for the shared one on whichever mesh used it. */
function applyMaterial(
  root: THREE.Object3D,
  from: THREE.Material,
  to: THREE.Material,
): void {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (mesh.material === from) mesh.material = to;
  });
}
