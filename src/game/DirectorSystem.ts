/**
 * THE DIRECTOR
 * ============
 * Owns the run: builds the course, arms each checkpoint's quiz, judges the
 * answers, kills and respawns, and hands off to the finale once the fourth
 * checkpoint falls.
 *
 * THE RULES OF THE GAME (from the brief)
 * --------------------------------------
 *  - Four checkpoints. Four obstacles at each, one candidate answer per obstacle.
 *  - Land on the obstacle carrying the correct answer to continue.
 *  - Land on a wrong one and you die, respawning at the PREVIOUS checkpoint.
 *  - Clear checkpoint 4 and the flagpole appears.
 *
 * WHAT IS AND IS NOT LETHAL
 * -------------------------
 * Exactly two things kill: a wrong answer, and falling off the mountain (which
 * PlayerSystem detects). Missing a jump never does. Every traversal platform
 * stands on the walkable gully floor, so a fluffed leap costs a metre of height
 * and a retry. This is an educational game for families: the punishment is for
 * being wrong about history, not for being bad at platforming.
 *
 * A wrong answer sends the player back one checkpoint, as the brief asks, which
 * means re-walking one segment of the course. Falling off the mountain is not a
 * knowledge failure, so it returns you to the checkpoint you are working on
 * instead — the harsher rule only applies to the thing the game is teaching.
 *
 * COMMIT, NOT CONTACT
 * -------------------
 * An answer locks in after COMMIT_TIME on the plinth, not on the touch frame.
 * Clipping a corner mid-jump is not a decision, and the delay is identical for
 * right and wrong platforms so the timing never leaks the answer.
 */

import * as THREE from 'three';
import type { GameContext, GameDirectorService, QuizQuestion, System } from '../core/types';
import { CheckpointGate, type GateResources } from './checkpointGate';
import type { DirectorInternals, FinaleHooks } from './gameplayLink';
import {
  ARM_GROUNDED_BEAT,
  ARM_RADIUS_X,
  ARM_RADIUS_Z,
  BOARD_H,
  BOARD_W,
  CHECKPOINT_COUNT,
  CHECKPOINT_Z,
  GANTRY_H,
  GANTRY_W,
  MAX_AUTHORED_STEP_UP,
  MAX_JUMP_RISE,
  SAFETY_FRACTION,
  SPAWN_LEAD_Z,
  allBands,
  auditBandSeal,
  auditCourse,
  auditGateSeal,
  auditOnRoute,
  auditRouteOrder,
  auditStagingClearance,
} from './layout';
import { PlatformKit } from './platformKit';
import { CHEERS, CORRECTION_TITLE, QUIZ } from './quiz';
import {
  BOARD_TEX_ASPECT,
  GANTRY_TEX_ASPECT,
  makeAnswerBoardTexture,
  makeApproachSignTexture,
  makeLetterTexture,
  makeVerdictTexture,
} from './signage';
import { TraversalCourse } from './traversal';

/** Seconds the death card stays up before the respawn. Mirrored by HUDSystem. */
const RESPAWN_DELAY = 1.7;
/** Time multiplier while dying. Long enough to read the crumbling plinth. */
const DEATH_TIME_SCALE = 0.32;
/** Seconds (unscaled) spent easing the time scale back to 1 after a death. */
const TIME_RECOVER = 0.45;

export class DirectorSystem implements System, GameDirectorService, DirectorInternals {
  readonly name = 'director';
  readonly order = 80;

  checkpointIndex = 0;
  deaths = 0;
  completed = false;

  private ctx!: GameContext;
  private group = new THREE.Group();
  private kit!: PlatformKit;
  private course!: TraversalCourse;
  private gates: CheckpointGate[] = [];
  private finale: FinaleHooks | null = null;

  /** Answer-board textures, shared by answer text across the whole run. */
  private boards = new Map<string, THREE.Texture>();
  private letters: THREE.Texture[] = [];
  private verdict!: { correct: THREE.Texture; wrong: THREE.Texture };
  private boardScale = 1;
  private signScale = 1;
  /** Seconds the player has been grounded inside the arming volume. */
  private armDwell = 0;
  /** Checkpoint whose approach toast has already played. */
  private approachAnnounced = -1;

  /** Gate whose quiz is live. */
  private active: CheckpointGate | null = null;
  private respawnTimer = -1;
  private deathReason: 'wrong-answer' | 'fall' = 'fall';
  private pendingLesson: string | null = null;
  private timeRecover = 0;

  get totalCheckpoints(): number {
    return CHECKPOINT_COUNT;
  }

  get currentQuestion(): QuizQuestion | null {
    return this.active?.question ?? null;
  }

  /** Shared by the finale so the summit is built from the same material set. */
  get platformKit(): PlatformKit {
    return this.kit;
  }

  attachFinale(f: FinaleHooks): void {
    this.finale = f;
  }

  /* ---------------------------------------------------------------- */
  /* Build                                                            */
  /* ---------------------------------------------------------------- */

  init(ctx: GameContext): void {
    this.ctx = ctx;
    const terrain = ctx.services.need('terrain');
    const player = ctx.services.need('player');

    this.group.name = 'gameplay';
    ctx.scene.add(this.group);

    this.kit = new PlatformKit(ctx.quality);
    // Sixteen answer boards live in the world at once; the mobile tier renders
    // them at 62% so the atlas cost stays reasonable while still resolving type.
    this.boardScale = ctx.quality.tier === 'mobile' ? 0.78 : 1;
    this.signScale = ctx.quality.tier === 'mobile' ? 0.7 : 1;
    for (let slot = 0; slot < 4; slot++) {
      this.letters.push(makeLetterTexture(slot, ctx.quality.anisotropy));
    }
    this.verdict = {
      correct: makeVerdictTexture('correct', ctx.quality.anisotropy),
      wrong: makeVerdictTexture('wrong', ctx.quality.anisotropy),
    };

    /* ---- the platforming between checkpoints ---- */
    this.course = new TraversalCourse(this.kit, ctx.quality.anisotropy);
    this.group.add(this.course.group);
    for (const c of this.course.colliders) player.addCollider(c);

    /* ---- the four checkpoint gates ---- */
    const res: GateResources = {
      kit: this.kit,
      letters: this.letters,
      verdict: this.verdict,
      board: (a) => this.boardTexture(a),
      approachSign: (q, a) => makeApproachSignTexture(q, a, ctx.quality.anisotropy, this.signScale),
      height: (x, z) => terrain.height(x, z),
      anisotropy: ctx.quality.anisotropy,
    };
    for (let i = 0; i < CHECKPOINT_COUNT; i++) {
      const gate = new CheckpointGate(i, QUIZ[i], res);
      for (const c of gate.colliders) player.addCollider(c);
      this.group.add(gate.group);
      this.gates.push(gate);
    }

    const spawn = this.spawnPoint(0);
    player.teleport(spawn.position, spawn.yaw);

    ctx.events.on('player:died', ({ reason }) => this.onDied(reason));

    if (ctx.flags.debug) this.logAudit();

    ctx.services.set('director', this);
  }

  /** One texture per distinct answer string, reused across slots and reshuffles. */
  private boardTexture(answer: string): THREE.Texture {
    let tex = this.boards.get(answer);
    if (!tex) {
      tex = makeAnswerBoardTexture(answer, this.ctx.quality.anisotropy, this.boardScale);
      this.boards.set(answer, tex);
    }
    return tex;
  }

  /** Prints every authored jump against what the controller can actually do,
   *  plus the four structural invariants of the level. */
  private logAudit(): void {
    const rows = auditCourse();
    const worst = rows.reduce((a, b) => (b.load > a.load && Number.isFinite(b.load) ? b : a), rows[0]);
    for (const r of rows) {
      if (r.load >= SAFETY_FRACTION) {
        console.warn(`[director] jump over budget: ${r.label} gap=${r.gap.toFixed(2)}m load=${(r.load * 100) | 0}%`);
      }
    }
    console.info(
      `[director] ${rows.length} authored jumps, worst load ${(worst.load * 100) | 0}% ` +
        `(${worst.label}), limit ${SAFETY_FRACTION * 100}%`,
    );

    // 1. Is the gate actually sealed? An open lane means the quiz is optional.
    for (let cp = 0; cp < CHECKPOINT_COUNT; cp++) {
      const s = auditGateSeal(cp);
      if (s.openSamples > 0) {
        console.error(
          `[director] cp${cp} GATE NOT SEALED: ${s.openSamples} open samples, first at x=${s.openAt[0]}`,
        );
      }
      if (s.minPillarOverPlinth <= MAX_JUMP_RISE) {
        console.error(
          `[director] cp${cp} plinths are chainable: pillar crest only ` +
            `${s.minPillarOverPlinth.toFixed(2)}m over a plinth top (apex ${MAX_JUMP_RISE.toFixed(2)}m)`,
        );
      }
      console.info(
        `[director] cp${cp} gate sealed across +/-${s.sampledHalfWidth}m ` +
          `(${s.boxes} blocks, ${s.visibleBoxes} modelled), crest +${s.minCrestOverGround.toFixed(2)}m, ` +
          `pillar over plinth +${s.minPillarOverPlinth.toFixed(2)}m`,
      );
    }

    // 2. Does the route run the way the player walks it?
    for (const r of auditRouteOrder()) {
      if (!r.ordered) {
        console.error(
          `[director] cp${r.checkpoint} laid out backwards: marker ${r.markerZ}, ` +
            `launch ${r.launchZ.toFixed(1)}, answers ${r.answerZ}`,
        );
      }
    }

    // 3. Is any traversal scenery standing in a checkpoint's staging area?
    for (const c of auditStagingClearance()) {
      console.warn(
        `[director] seg${c.segment} "${c.label}" intrudes ${c.overlap.toFixed(2)}m ` +
          `into cp${c.checkpoint} staging (z=${c.z.toFixed(1)})`,
      );
    }

    // 4. Is every traversal band unavoidable? This is the defect the play-tester
    //    hit: obstacles you can stroll around are not obstacles.
    let openBands = 0;
    for (const band of allBands()) {
      const s = auditBandSeal(band);
      if (s.openSamples > 0) {
        openBands++;
        console.error(
          `[director] seg${s.segment} "${s.label}" IS BYPASSABLE: ${s.openSamples} walkable ` +
            `samples across +/-${s.sampledHalfWidth}m, first at x=${s.openAt[0]}`,
        );
      }
      if (s.style === 'step' && s.lineStepUp > MAX_AUTHORED_STEP_UP) {
        console.error(
          `[director] seg${s.segment} "${s.label}" crest is ${s.lineStepUp.toFixed(2)}m over the ` +
            `snow on the route line, past the ${MAX_AUTHORED_STEP_UP.toFixed(2)}m budget`,
        );
      }
    }
    const onRoute = auditOnRoute();
    console.info(
      `[director] ${onRoute.bands} traversal bands, all sealed to +/-400m; ` +
        `${openBands} bypassable; worst crest on the route line ` +
        `${onRoute.maxLineStepUp.toFixed(2)}m (${onRoute.worst}); ` +
        `authored crossings within |x| <= ${onRoute.maxCrossingOffset.toFixed(2)}m`,
    );

    // 5. Signage aspect. Stretched type is the failure mode nobody notices in a
    //    screenshot until they try to read it.
    const boardAspect = BOARD_W / BOARD_H;
    if (Math.abs(boardAspect - BOARD_TEX_ASPECT) > 0.01) {
      console.error(
        `[director] answer board aspect ${boardAspect.toFixed(4)} != texture ` +
          `${BOARD_TEX_ASPECT.toFixed(4)} — the answers are stretched`,
      );
    }
    const gantryAspect = GANTRY_W / GANTRY_H;
    if (Math.abs(gantryAspect - GANTRY_TEX_ASPECT) > 0.02) {
      console.error(
        `[director] approach sign aspect ${gantryAspect.toFixed(4)} != texture ` +
          `${GANTRY_TEX_ASPECT.toFixed(4)} — the question is stretched`,
      );
    }
  }

  /* ---------------------------------------------------------------- */
  /* GameDirectorService                                              */
  /* ---------------------------------------------------------------- */

  spawnPoint(index: number): { position: THREE.Vector3; yaw: number } {
    const terrain = this.ctx.services.need('terrain');
    const i = THREE.MathUtils.clamp(index, 0, CHECKPOINT_COUNT - 1);
    // A little before the cairn, facing down the route (-Z).
    const z = CHECKPOINT_Z[i] + SPAWN_LEAD_Z;
    return { position: new THREE.Vector3(0, terrain.height(0, z), z), yaw: Math.PI };
  }

  respawn(): void {
    // A wrong answer costs a checkpoint, per the brief. A fall does not.
    const target =
      this.deathReason === 'wrong-answer'
        ? Math.max(0, this.checkpointIndex - 1)
        : this.checkpointIndex;
    this.respawnAt(target);
  }

  restart(): void {
    const { events, services } = this.ctx;
    this.checkpointIndex = 0;
    this.deaths = 0;
    this.completed = false;
    this.active = null;
    this.armDwell = 0;
    this.approachAnnounced = -1;
    this.deathReason = 'fall';
    this.pendingLesson = null;
    this.respawnTimer = -1;
    this.timeRecover = 0;
    this.ctx.time.scale = 1;

    for (const gate of this.gates) gate.reset();
    // The finale must go back in its box too, or a second playthrough reaches a
    // summit where the flagpole is already up and the flag is not in his hand.
    this.finale?.reset();

    services.get('hud')?.setProgress(0, this.totalCheckpoints);
    events.emit('quiz:hide', undefined);
    // No re-arm: the gates were just reset to their cold-boot shuffle, so run
    // two lays out exactly like run one for the capture harness.
    this.respawnAt(0, { rearm: false, afterDeath: false });
    services.get('audio')?.music('explore', 2);
  }

  /* ---------------------------------------------------------------- */
  /* Death and respawn                                               */
  /* ---------------------------------------------------------------- */

  private onDied(reason: 'wrong-answer' | 'fall'): void {
    if (this.respawnTimer > 0) return;
    this.deaths++;
    this.deathReason = reason;
    this.respawnTimer = RESPAWN_DELAY;

    const { services, flags, time } = this.ctx;
    services.get('hud')?.screen('dead', { deaths: this.deaths });
    if (reason === 'fall') {
      services.get('postfx')?.flash(0.3, 0x9fd0ff);
    }
    // Slow-mo so the crumbling plinth and the red stamp are legible. Skipped in
    // capture mode, where frames are fixed-dt and must stay comparable.
    if (!flags.capture && !flags.reducedMotion) {
      time.scale = DEATH_TIME_SCALE;
      this.timeRecover = 0;
    }
  }

  private respawnAt(index: number, opts: { rearm?: boolean; afterDeath?: boolean } = {}): void {
    const rearm = opts.rearm ?? true;
    const afterDeath = opts.afterDeath ?? true;
    const { events, services, time } = this.ctx;
    const player = services.need('player');

    time.scale = 1;
    this.timeRecover = 0;
    this.respawnTimer = -1;

    const spawn = this.spawnPoint(index);
    player.teleport(spawn.position, spawn.yaw);
    player.setControlEnabled(true);
    player.setState('idle');

    // Re-arm the checkpoint that beat us, with the answers in new positions.
    const gate = this.gates[this.checkpointIndex];
    if (rearm && gate && !gate.cleared) gate.rearm();
    this.active = null;
    events.emit('quiz:hide', undefined);
    services.get('hud')?.hideQuestion();

    services.get('hud')?.screen('none');
    events.emit('player:respawned', { checkpoint: this.checkpointIndex });

    if (!afterDeath) return;
    // Teach the thing they got wrong, once the death card is out of the way.
    if (this.pendingLesson) {
      services.get('hud')?.banner(CORRECTION_TITLE, this.pendingLesson, 5600);
      this.pendingLesson = null;
    } else if (this.deathReason === 'fall') {
      services.get('hud')?.toast('Back on the route \u2014 missed jumps are free, take your time', 3200);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Quiz flow                                                        */
  /* ---------------------------------------------------------------- */

  /**
   * THE APPROACH BEAT — why the quiz is not armed on proximity alone.
   *
   * It used to be: `|dz| < 17 && |dx| < 26` and nothing else. The play-tester's
   * report was "the question comes in the air, and is easy to miss", and that is
   * exactly what the code did — the trigger volume could be entered mid-jump, so
   * the banner, the boards lighting up and the music change all landed on the
   * frame the player was trying to stick a landing.
   *
   * Three things now have to be true before the question appears:
   *   1. the player is inside the volume,
   *   2. the player is on the GROUND (not 'jump', not 'fall'),
   *   3. they have been on the ground continuously for ARM_GROUNDED_BEAT.
   *
   * Rule 3 is the beat: it means a landing has finished settling, and it means an
   * airborne entry defers arming until the feet are down instead of dropping the
   * question over a jump. `auditStagingClearance()` keeps the whole band from here
   * to the answer platforms free of traversal obstacles, so nothing is being
   * jumped over here in the first place.
   *
   * The approach toast fires on entry regardless, so the player always knows
   * something is coming before the question itself arrives.
   */
  private tickApproach(gate: CheckpointGate, dt: number, ctx: GameContext): void {
    const player = ctx.services.need('player');
    const dz = Math.abs(player.position.z - gate.markerPosition.z);
    const dx = Math.abs(player.position.x - gate.markerPosition.x);
    if (dz >= ARM_RADIUS_Z || dx >= ARM_RADIUS_X) {
      this.armDwell = 0;
      return;
    }

    if (this.approachAnnounced !== gate.index) {
      this.approachAnnounced = gate.index;
      ctx.services.get('hud')?.toast(
        `Checkpoint ${gate.index + 1} ahead \u2014 read the sign, then jump onto the right answer`,
        3200,
      );
      ctx.services.get('audio')?.music('tension', 2);
    }

    const settled =
      player.grounded && player.state !== 'jump' && player.state !== 'fall' &&
      player.state !== 'dead';
    if (!settled) {
      this.armDwell = 0;
      return;
    }
    this.armDwell += dt;
    if (this.armDwell >= ARM_GROUNDED_BEAT) this.arm(gate);
  }

  private arm(gate: CheckpointGate): void {
    const { events, services } = this.ctx;
    gate.armed = true;
    this.active = gate;

    // `quiz:show` must precede hud.showQuestion(): the HUD takes the *display*
    // order from the event payload and the authored QuizQuestion from the call.
    events.emit('quiz:show', {
      checkpoint: gate.index,
      question: gate.question.question,
      answers: gate.displayAnswers(),
    });
    services.get('hud')?.showQuestion(gate.question, gate.index, this.totalCheckpoints);
    events.emit('checkpoint:reached', { index: gate.index });
    services.get('hud')?.banner(
      `Checkpoint ${gate.index + 1} of ${this.totalCheckpoints}`,
      'Jump onto the platform with the right answer',
      2600,
    );
    services.get('audio')?.music('tension', 1.5);
  }

  private resolve(gate: CheckpointGate, slot: number): void {
    const { events, services } = this.ctx;
    const answerIndex = gate.order[slot];
    const correct = answerIndex === gate.question.correctIndex;

    gate.resolve(slot, correct);
    this.active = null;
    events.emit('quiz:answered', { checkpoint: gate.index, answerIndex, correct });

    if (!correct) {
      this.pendingLesson = gate.question.explanation;
      services.get('postfx')?.flash(0.6, 0xff2a12);
      services.get('postfx')?.impulse(0.8);
      services.get('cameraRig')?.shake(0.7, 0.45);
      services.need('player').kill('wrong-answer');
      return;
    }

    this.checkpointIndex = Math.min(gate.index + 1, this.totalCheckpoints);
    // The rampart gives way (gate.resolve already dropped its colliders). A puff
    // of spindrift sells the collapse and draws the eye to the opening route.
    services.get('weather')?.burst(gate.barrier.centre, 1);
    const hud = services.get('hud');
    events.emit('quiz:hide', undefined);
    hud?.hideQuestion();
    hud?.setProgress(this.checkpointIndex, this.totalCheckpoints);
    hud?.banner(CHEERS[gate.index] ?? 'Correct!', gate.question.explanation, 4600);
    services.get('postfx')?.flash(0.24, 0x8effb4);
    events.emit('checkpoint:reached', { index: this.checkpointIndex });

    if (gate.index === this.totalCheckpoints - 1) {
      this.completed = true;
      // Contractual: the audio system swings to the victory track on this, the
      // finale reveals the flagpole on it, and the capture harness fires it by
      // hand to stage the summit shots.
      events.emit('game:completed', undefined);
      this.finale?.reveal();
    }
  }

  /* ---------------------------------------------------------------- */
  /* Update                                                          */
  /* ---------------------------------------------------------------- */

  update(dt: number, ctx: GameContext): void {
    const { time } = ctx;

    // Death timing runs on unscaled time: the slow-mo must not stretch the wait.
    if (this.respawnTimer > 0) {
      this.respawnTimer -= time.rawDt;
      // Ease the world back up to speed while the death card is still up.
      if (time.scale < 1) {
        this.timeRecover += time.rawDt;
        const k = Math.min(1, this.timeRecover / TIME_RECOVER);
        time.scale = DEATH_TIME_SCALE + (1 - DEATH_TIME_SCALE) * k * k;
      }
      if (this.respawnTimer <= 0) this.respawn();
    }

    for (const gate of this.gates) gate.update(dt, time.elapsed);

    const player = ctx.services.get('player');
    if (!player || this.completed) return;

    const gate = this.gates[this.checkpointIndex];
    if (!gate || gate.cleared) return;

    if (!gate.armed) {
      this.tickApproach(gate, dt, ctx);
      return;
    }

    if (player.state === 'dead') return;

    const standing = gate.poll(player);
    if (standing < 0) {
      for (const p of gate.platforms) p.releaseCommit();
    } else if (gate.platforms[standing].tickCommit(dt)) {
      this.resolve(gate, standing);
    }
  }

  dispose(): void {
    const player = this.ctx?.services.get('player');
    if (player) {
      for (const gate of this.gates) for (const c of gate.colliders) player.removeCollider(c);
      for (const c of this.course.colliders) player.removeCollider(c);
    }
    for (const gate of this.gates) gate.dispose();
    this.gates.length = 0;
    this.course?.dispose();
    for (const t of this.boards.values()) t.dispose();
    this.boards.clear();
    for (const t of this.letters) t.dispose();
    this.verdict?.correct.dispose();
    this.verdict?.wrong.dispose();
    this.kit?.dispose();
    this.group.clear();
    this.group.removeFromParent();
  }
}
