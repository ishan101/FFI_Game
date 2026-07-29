/**
 * ANSWER PLATFORM
 * ===============
 * One of the four obstacles at a checkpoint: the plinth you jump onto, the board
 * you read the candidate answer from, and the feedback that plays when you
 * commit to it.
 *
 * The read has to work in this order, from ~20 m out to the instant of landing:
 *   1. the board (large, unlit, opaque, tricolour-framed) — what the answer is
 *   2. the letter medallion — which answer this is, matching the HUD list
 *   3. the rim light and halo on the top face — where the landing surface is
 *   4. the verdict stamp and the platform's own reaction — what just happened
 *
 * Commit is deliberately not instantaneous. The player has to be standing on the
 * plinth for COMMIT_TIME before the answer is locked in, which (a) stops a
 * clipped corner or a skimmed edge from killing them, (b) gives a readable
 * "locking in" beat, and (c) is identical for right and wrong answers, so the
 * timing itself never leaks which platform is correct.
 */

import * as THREE from 'three';
import { damp, mulberry32, saturate, smoothstep } from '../core/noise';
import type { BoxCollider, PlayerService } from '../core/types';
import {
  BOARD_H,
  BOARD_LIFT,
  BOARD_POST_Z_OFFSET,
  BOARD_TILT,
  BOARD_W,
  BOARD_Z,
  PAD_D,
  PAD_W,
} from './layout';
import type { PlatformKit, PlinthParts } from './platformKit';
import { BOARD_GAIN } from './signage';

/**
 * Seconds of contact before the answer is committed.
 *
 * Was 0.38, and that was a hole in the game: a play-tester landed on a WRONG plinth
 * at checkpoint 1 and carried straight on up the mountain. Because a plinth PLUGS
 * its opening in the rampart, standing on one already puts you level with the gate
 * plane — so if the verdict has not been reached by the time you leave the far side,
 * there is nothing left to stop you. And a player crossing this level is mashing
 * the jump button, so he is airborne most of the time and almost never grounded for
 * a third of a second in one go.
 *
 * 0.22 s is still a readable "locking in" beat, still identical for right and wrong
 * answers (so the timing never leaks which platform is correct), and it is now
 * backed by a hard rule in DirectorSystem: crossing the far face of the gate
 * commits whatever you last touched. The timer is the nicety; that rule is the
 * guarantee.
 */
export const COMMIT_TIME = 0.22;

const RIM_IDLE = new THREE.Color(0xff9933);
const RIM_COMMIT = new THREE.Color(0xffe9b0);
const RIM_CORRECT = new THREE.Color(0x2fd06a);
const RIM_WRONG = new THREE.Color(0xff2f24);

export type PadState = 'idle' | 'committing' | 'correct' | 'wrong';

export interface AnswerPlatformOptions {
  slot: number;
  /** World position of the centre of the landing surface. */
  origin: THREE.Vector3;
  /** Height of the top face above the ground under it (for the plinth body). */
  rise: number;
  /** Candidate answer currently shown here; swappable via setAnswerTexture. */
  answerTexture: THREE.Texture;
  letterTexture: THREE.Texture;
  verdictTextures: { correct: THREE.Texture; wrong: THREE.Texture };
  /** Physical board scale; see GateResources.boardSize. */
  boardSize?: number;
  seed: number;
}

export class AnswerPlatform {
  readonly slot: number;
  /** Plinth + board. Tilts and sinks when this platform crumbles. */
  readonly root = new THREE.Group();
  /** Untransformed sibling group for debris and celebration rings. */
  readonly fx = new THREE.Group();
  readonly collider: BoxCollider;

  private readonly parts: PlinthParts;
  private readonly panel: THREE.MeshBasicMaterial;
  private readonly stamp: THREE.Mesh;
  private readonly stampMaterial: THREE.MeshBasicMaterial;
  private readonly verdict: { correct: THREE.Texture; wrong: THREE.Texture };
  private readonly rings: THREE.Mesh[] = [];
  private readonly ringMaterials: THREE.MeshBasicMaterial[] = [];
  private readonly debris: THREE.Mesh[] = [];
  private readonly debrisVel: THREE.Vector3[] = [];
  private readonly debrisSpin: THREE.Vector3[] = [];
  private readonly rimColor = new THREE.Color();

  private state: PadState = 'idle';
  private stateT = 0;
  /** 0..1 progress of the landing commit. */
  private commit = 0;

  constructor(kit: PlatformKit, o: AnswerPlatformOptions) {
    this.slot = o.slot;
    this.verdict = o.verdictTextures;
    this.root.position.copy(o.origin);
    this.fx.position.copy(o.origin);

    this.parts = kit.makePlinth(PAD_W, PAD_D, o.rise, o.seed);
    this.root.add(this.parts.group);

    // BOARD PLACEMENT — see the BOARD_* notes in layout.ts.
    //
    // The board used to hang off the plinth's FAR (-Z) edge, 0.18 m clear of the
    // stone. A PlaneGeometry faces +Z and the root carries no rotation, so it did
    // face the approaching player — but it faced them from behind the obstacle,
    // its two posts stood on thin air outside the footprint, and by the time the
    // player was level with the cluster every board was tucked behind its own
    // plinth. It is now on the APPROACH (+Z) edge, inside the footprint, lifted
    // clear of the player's head and tilted down towards his eyeline.
    const k = o.boardSize ?? 1;
    const boardW = BOARD_W * k;
    const boardH = BOARD_H * k;
    const board = kit.makeAnswerBoard(boardW, boardH, o.answerTexture, o.letterTexture);
    this.panel = board.panel;
    board.group.position.set(0, BOARD_LIFT + boardH / 2, BOARD_Z);
    board.group.rotation.x = BOARD_TILT;
    this.root.add(board.group);
    // Posts land on the plinth top (|x| = 1.04 against a half-width of 1.5) and
    // stay standing after the rampart has sunk away.
    this.root.add(
      this.positioned(
        kit.makeBoardPosts(boardW * 0.52, BOARD_LIFT + boardH * 0.86),
        BOARD_Z + BOARD_POST_Z_OFFSET,
      ),
    );

    // Verdict stamp, hidden until answered, sat in front of the board's centre.
    this.stampMaterial = new THREE.MeshBasicMaterial({
      map: o.verdictTextures.correct,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      color: new THREE.Color(BOARD_GAIN, BOARD_GAIN, BOARD_GAIN),
    });
    this.stamp = new THREE.Mesh(new THREE.PlaneGeometry(1.05, 1.05), this.stampMaterial);
    this.stamp.position.set(boardW * 0.3, BOARD_LIFT + boardH / 2 + 0.02, BOARD_Z + 0.14);
    this.stamp.rotation.x = BOARD_TILT;
    // Unique, so two verdict stamps in view can never swap draw order and pop.
    // See PlatformKit.decalOrder for why that matters now the overlays are
    // normal-blended rather than additive.
    this.stamp.renderOrder = kit.nextDecalOrder('stamp');
    this.stamp.visible = false;
    this.root.add(this.stamp);

    /* ---- celebration rings ---- */
    for (let i = 0; i < 3; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: i === 1 ? 0xffffff : i === 0 ? 0xff9933 : 0x2fd06a,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.8, 1.05, 28), mat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.1;
      ring.visible = false;
      this.rings.push(ring);
      this.ringMaterials.push(mat);
      this.fx.add(ring);
    }

    /* ---- crumble debris ---- */
    const rand = mulberry32(o.seed + 77);
    const chunk = new THREE.BoxGeometry(1, 1, 1);
    for (let i = 0; i < 10; i++) {
      const m = new THREE.Mesh(chunk, kit.stone);
      const s = 0.22 + rand() * 0.34;
      m.scale.set(s, s * (0.6 + rand() * 0.6), s);
      m.castShadow = true;
      m.visible = false;
      this.debris.push(m);
      this.debrisVel.push(new THREE.Vector3());
      this.debrisSpin.push(
        new THREE.Vector3(rand() * 6 - 3, rand() * 6 - 3, rand() * 6 - 3),
      );
      this.fx.add(m);
    }

    // The plinth is a PLUG in the barrier, not just a landing pad: it has to be
    // solid from the side across the whole opening, and the bench floor undulates
    // by up to ~0.55 m, so the body runs well below the sampled ground rather
    // than only as deep as its own rise. If this box is ever shallower than the
    // snow beside it the player can walk through the opening without jumping,
    // which is the entire bug this gate exists to close.
    const skirt = Math.max(2.6, o.rise + 1.4);
    this.collider = {
      min: new THREE.Vector3(o.origin.x - PAD_W / 2, o.origin.y - skirt, o.origin.z - PAD_D / 2),
      max: new THREE.Vector3(o.origin.x + PAD_W / 2, o.origin.y, o.origin.z + PAD_D / 2),
      surface: 'rock',
      enabled: true,
    };
  }

  private positioned(g: THREE.Group, z: number): THREE.Group {
    g.position.z = z;
    return g;
  }

  /** Swap which candidate answer this platform shows (used by the reshuffle). */
  setAnswerTexture(tex: THREE.Texture): void {
    this.panel.map = tex;
    this.panel.needsUpdate = true;
  }

  /** True while the player is standing on the landing surface. */
  isStandingOn(player: PlayerService): boolean {
    const p = player.position;
    const c = this.collider;
    return (
      player.grounded &&
      p.y > c.max.y - 0.22 &&
      p.y < c.max.y + 0.6 &&
      p.x > c.min.x - 0.34 &&
      p.x < c.max.x + 0.34 &&
      p.z > c.min.z - 0.34 &&
      p.z < c.max.z + 0.34
    );
  }

  /** Advances the commit timer. Returns true on the frame it completes. */
  tickCommit(dt: number): boolean {
    if (this.state !== 'idle' && this.state !== 'committing') return false;
    this.state = 'committing';
    const before = this.commit;
    this.commit = saturate(this.commit + dt / COMMIT_TIME);
    return before < 1 && this.commit >= 1;
  }

  /** Player left before committing: quietly go back to idle. */
  releaseCommit(): void {
    if (this.state === 'committing') this.state = 'idle';
  }

  get committing(): boolean {
    return this.state === 'committing';
  }

  get answered(): boolean {
    return this.state === 'correct' || this.state === 'wrong';
  }

  setVerdict(correct: boolean): void {
    this.state = correct ? 'correct' : 'wrong';
    this.stateT = 0;
    this.stampMaterial.map = correct ? this.verdict.correct : this.verdict.wrong;
    this.stampMaterial.needsUpdate = true;
    this.stamp.visible = true;

    if (correct) {
      for (let i = 0; i < this.rings.length; i++) {
        this.rings[i].visible = true;
        this.rings[i].scale.setScalar(0.5);
        this.ringMaterials[i].opacity = 0.9;
      }
    } else {
      // Collider off immediately: a crumbling plinth must not still be standable.
      this.collider.enabled = false;
      const rand = mulberry32(this.slot * 131 + 17);
      for (let i = 0; i < this.debris.length; i++) {
        const m = this.debris[i];
        m.visible = true;
        m.position.set((rand() - 0.5) * PAD_W, -0.1 - rand() * 0.5, (rand() - 0.5) * PAD_D);
        m.rotation.set(rand() * 3, rand() * 3, rand() * 3);
        this.debrisVel[i].set((rand() - 0.5) * 3.4, 1.6 + rand() * 3.4, (rand() - 0.5) * 3.4);
      }
    }
  }

  /** Dim, unlit look for the three platforms that were not chosen. */
  setDimmed(): void {
    if (this.state === 'wrong' || this.state === 'correct') return;
    this.state = 'idle';
    this.commit = 0;
    this.parts.rimMaterial.emissiveIntensity = 0.16;
    this.parts.glowMaterial.opacity = 0.05;
    this.panel.color.setScalar(0.85);
  }

  /** Back to a freshly armed platform: used on respawn and on restart. */
  reset(): void {
    this.state = 'idle';
    this.stateT = 0;
    this.commit = 0;
    this.collider.enabled = true;
    this.root.rotation.set(0, 0, 0);
    this.root.position.y = this.collider.max.y;
    this.stamp.visible = false;
    this.stampMaterial.opacity = 0;
    this.panel.color.setScalar(BOARD_GAIN);
    this.parts.rimMaterial.color.setHex(0x15100a);
    for (const r of this.rings) r.visible = false;
    for (const m of this.debris) m.visible = false;
  }

  update(dt: number, elapsed: number): void {
    this.stateT += dt;
    const rim = this.parts.rimMaterial;
    const glow = this.parts.glowMaterial;

    switch (this.state) {
      case 'idle': {
        // Slow amber breath: present enough to read as a target, quiet enough
        // not to compete with the board.
        const pulse = 0.5 + 0.5 * Math.sin(elapsed * 1.5 + this.slot * 1.3);
        this.rimColor.copy(RIM_IDLE);
        rim.emissiveIntensity = damp(rim.emissiveIntensity, 1.05 + pulse * 0.5, 6, dt);
        glow.opacity = damp(glow.opacity, 0.24 + pulse * 0.16, 6, dt);
        glow.color.setHex(0xffb457);
        break;
      }
      case 'committing': {
        // Ramps hard towards white as the answer locks in.
        this.rimColor.copy(RIM_IDLE).lerp(RIM_COMMIT, smoothstep(0, 1, this.commit));
        rim.emissiveIntensity = 1.6 + this.commit * 3.2;
        glow.opacity = 0.4 + this.commit * 0.5;
        glow.color.setHex(0xfff0cc);
        break;
      }
      case 'correct': {
        this.rimColor.copy(RIM_CORRECT);
        rim.emissiveIntensity = damp(rim.emissiveIntensity, 2.6, 3, dt);
        glow.color.setHex(0x63ffa1);
        glow.opacity = damp(glow.opacity, 0.55, 3, dt);
        this.stampMaterial.opacity = smoothstep(0, 0.18, this.stateT);
        // Three rings rise and fade, staggered.
        for (let i = 0; i < this.rings.length; i++) {
          const t = saturate((this.stateT - i * 0.22) / 1.5);
          if (t <= 0) continue;
          const s = 0.5 + t * 4.2;
          this.rings[i].scale.setScalar(s);
          this.rings[i].position.y = 0.1 + t * 2.6;
          this.ringMaterials[i].opacity = (1 - t) * 0.8;
          if (t >= 1) this.rings[i].visible = false;
        }
        break;
      }
      case 'wrong': {
        this.rimColor.copy(RIM_WRONG);
        rim.emissiveIntensity = 3.4 * Math.max(0, 1 - this.stateT * 0.7);
        glow.color.setHex(0xff4a3a);
        glow.opacity = Math.max(0, 0.6 - this.stateT * 0.8);
        this.stampMaterial.opacity = smoothstep(0, 0.14, this.stateT);
        // Crumble: a shudder, then the plinth tips and settles into the snow.
        const shudder = Math.max(0, 1 - this.stateT * 4);
        const fall = smoothstep(0.12, 1.1, this.stateT);
        this.root.rotation.z = Math.sin(this.stateT * 46) * 0.02 * shudder + fall * 0.16;
        this.root.rotation.x = fall * 0.07;
        this.root.position.y = this.collider.max.y - fall * 0.95;
        for (let i = 0; i < this.debris.length; i++) {
          const m = this.debris[i];
          if (!m.visible) continue;
          const v = this.debrisVel[i];
          v.y -= 22 * dt;
          m.position.addScaledVector(v, dt);
          const spin = this.debrisSpin[i];
          m.rotation.x += spin.x * dt;
          m.rotation.y += spin.y * dt;
          m.rotation.z += spin.z * dt;
          if (m.position.y < -2.2) m.visible = false;
        }
        break;
      }
    }

    rim.emissive.copy(this.rimColor);
  }

  dispose(): void {
    this.stamp.geometry.dispose();
    this.stampMaterial.dispose();
    for (const m of this.ringMaterials) m.dispose();
    for (const r of this.rings) r.geometry.dispose();
    if (this.debris[0]) this.debris[0].geometry.dispose();
    this.panel.dispose();
    this.parts.rimMaterial.dispose();
    this.parts.glowMaterial.dispose();
  }
}
