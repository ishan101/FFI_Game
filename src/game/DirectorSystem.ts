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
 *  - Land on a wrong one and you die, respawning just PAST the previous
 *    checkpoint's gate — see `retryPoint()`.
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
 * A wrong answer costs one traversal segment, as the brief asks: the player is put
 * back on the far side of the previous checkpoint's already-opened gate and has to
 * climb the segment again. It never costs a question they have already answered
 * correctly. Falling off the mountain is not a knowledge failure, so it returns
 * you to the approach of the checkpoint you are working on instead.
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
  MAX_AUTHORED_STEP_UP,
  MAX_JUMP_RISE,
  PAD_D,
  PAD_RISE,
  PLAYER_RADIUS,
  POLE_HEIGHT,
  POLE_X,
  POLE_Z,
  SAFETY_FRACTION,
  SPAWN_LEAD_Z,
  allBands,
  auditBandSeal,
  auditCourse,
  auditDifficulty,
  auditGateSeal,
  auditOnRoute,
  auditRetryPoints,
  auditRouteOrder,
  auditStagingClearance,
  answerZ,
  gateLanes,
  laneX,
  retryZ,
} from './layout';
import { PlatformKit } from './platformKit';
import { CHEERS, CORRECTION_TITLE, QUIZ } from './quiz';
import {
  BOARD_TEX_ASPECT,
  makeAnswerBoardTexture,
  makeLetterTexture,
  makeVerdictTexture,
  makeWaySignTexture,
} from './signage';
import { TraversalCourse } from './traversal';

/** How far past the gate's far face the far-face rule fires. Small: the point is
 *  to catch him as he leaves, not a metre later when he is already gone. */
const COMMIT_MARGIN_Z = 0.15;

/** Slack in metres past a crossing before the objective marker moves on to the
 *  next one. Wide enough that standing on the far lip of a landing does not make
 *  the marker flicker between two crossings. */
const OBJECTIVE_PASSED = 2.5;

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
  /** Every authored crossing point, route-ordered. See `buildCrossings`. */
  private crossings: Array<{ x: number; z: number; y: number; label: string }> = [];
  /** Reused by `objective()`; see the note there about per-frame garbage. */
  private readonly objectiveOut = { position: new THREE.Vector3(), label: '' };
  private finale: FinaleHooks | null = null;

  /** Answer-board textures, shared by answer text across the whole run. */
  private boards = new Map<string, THREE.Texture>();
  /** Route-plate textures for the small signposts at the cairns. */
  private plates = new Map<string, THREE.Texture>();
  private letters: THREE.Texture[] = [];
  private verdict!: { correct: THREE.Texture; wrong: THREE.Texture };
  private boardScale = 1;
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
      wayPlate: (label) => this.plateTexture(label),
      height: (x, z) => terrain.height(x, z),
      anisotropy: ctx.quality.anisotropy,
      // See GateResources.boardSize: on a phone the camera is close enough to the
      // gate that a full-size board is wider than the screen.
      boardSize: ctx.quality.tier === 'mobile' ? 0.66 : 1,
    };
    for (let i = 0; i < CHECKPOINT_COUNT; i++) {
      const gate = new CheckpointGate(i, QUIZ[i], res);
      for (const c of gate.colliders) player.addCollider(c);
      this.group.add(gate.group);
      this.gates.push(gate);
    }

    this.buildCrossings((x, z) => terrain.height(x, z));

    const spawn = this.spawnPoint(0);
    player.teleport(spawn.position, spawn.yaw);

    ctx.events.on('player:died', ({ reason }) => this.onDied(reason));

    if (ctx.flags.debug) this.logAudit();

    ctx.services.set('director', this);
  }

  /* ---------------------------------------------------------------- */
  /* Where to go next                                                 */
  /* ---------------------------------------------------------------- */

  /**
   * Every place on the route where the player is meant to cross something, in
   * route order. Built once from the same authored data the geometry is built
   * from, so a marker can never point at a crossing that is not there.
   *
   * This list exists because of a specific, repeated play-test failure: the
   * player walks up to a band or a rampart somewhere other than an opening, sees
   * a wall taller than he can jump with no cue in sight, and concludes the game
   * is broken. Portal towers, light columns and breadcrumb ribbons all help — and
   * all of them are only visible if you happen to be looking at the right 3 m of
   * a 68 m wall. A screen-space marker is the only cue that reaches a player who
   * is looking the wrong way.
   */
  private buildCrossings(height: (x: number, z: number) => number): void {
    const out: Array<{ x: number; z: number; y: number; label: string }> = [];

    for (let cp = 0; cp < CHECKPOINT_COUNT; cp++) {
      const z = answerZ(cp);
      for (let slot = 0; slot < 4; slot++) {
        const x = laneX(slot);
        out.push({ x, z, y: height(x, z) + PAD_RISE + 1.2, label: 'ANSWER' });
      }
    }

    for (const seg of this.course.segments) {
      for (const band of seg.bands) {
        if (band.style === 'step') {
          out.push({ x: 0, z: band.z, y: height(0, band.z) + band.rise + 1.2, label: 'JUMP UP' });
          continue;
        }
        for (const lane of gateLanes(band)) {
          const front = lane.steps[0];
          out.push({
            x: front.x,
            z: front.z,
            y: front.top + 1.4,
            label: lane.launch ? 'LEAP' : 'CROSS',
          });
        }
      }
    }

    // Route order: the player travels towards -Z, so descending z is "onward".
    out.sort((a, b) => b.z - a.z);
    this.crossings = out;
  }

  objective(from: THREE.Vector3): { position: THREE.Vector3; label: string } | null {
    // Allocation-free: the HUD calls this from the frame loop, and a Vector3 plus an
    // object literal per frame is exactly the kind of garbage that turns into a
    // periodic hitch on a phone.
    if (this.completed) {
      this.objectiveOut.position.set(
        POLE_X,
        this.ctx.services.need('terrain').height(POLE_X, POLE_Z) + POLE_HEIGHT * 0.6,
        POLE_Z,
      );
      this.objectiveOut.label = 'HOIST THE FLAG';
      return this.objectiveOut;
    }
    // The nearest crossing that is still ahead. `OBJECTIVE_PASSED` is the slack
    // that stops the marker flickering back to a crossing the player is standing
    // on the far edge of.
    let bestZ = -Infinity;
    for (const c of this.crossings) {
      if (c.z > from.z - OBJECTIVE_PASSED) continue;
      bestZ = c.z;
      break;
    }
    if (bestZ === -Infinity) return null;
    // Of the lanes at that crossing, the one the player is closest to: the marker
    // should send him to the nearest way through, not to lane A every time.
    let best: { x: number; z: number; y: number; label: string } | null = null;
    for (const c of this.crossings) {
      if (Math.abs(c.z - bestZ) > 2.5) continue;
      if (!best || Math.abs(c.x - from.x) < Math.abs(best.x - from.x)) best = c;
    }
    if (!best) return null;
    this.objectiveOut.position.set(best.x, best.y, best.z);
    this.objectiveOut.label = best.label;
    return this.objectiveOut;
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

  /** One route plate per distinct wording, shared by all four checkpoints. */
  private plateTexture(label: string): THREE.Texture {
    let tex = this.plates.get(label);
    if (!tex) {
      tex = makeWaySignTexture(label, this.ctx.quality.anisotropy);
      this.plates.set(label, tex);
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

    // 6. The difficulty curve. Three segments that play identically was the
    //    play-tester's third complaint; these are the numbers that say they no
    //    longer do, and that the escalation goes the right way.
    const diff = auditDifficulty();
    for (const d of diff) {
      console.info(
        `[director] seg${d.segment} "${d.name}": ${d.obstacles} obstacles / ${d.bands} bands, ` +
          `worst jump ${(d.maxLoad * 100) | 0}% of walk reach, landings ` +
          `${d.minLandingW === Infinity ? '-' : d.minLandingW.toFixed(1)}x${d.minLandingD.toFixed(1)}m, ` +
          `longest gap ${d.maxGap.toFixed(2)}m, ${d.maxChain} jump(s) without rest, ` +
          `lateral shift ${d.maxLateralShift.toFixed(1)}m, rise spread ${d.riseVariance.toFixed(2)}m`,
      );
      if (d.maxLoad >= SAFETY_FRACTION) {
        console.error(
          `[director] seg${d.segment} has a jump at ${(d.maxLoad * 100) | 0}% of the walking ` +
            `player's reach, past the ${SAFETY_FRACTION * 100}% limit`,
        );
      }
    }
    // Five independent knobs, every one of which must move the hard way from one
    // segment to the next: more jumps, narrower landings, longer committed gaps,
    // more jumps chained with no rest, and a higher fraction of the walking
    // player's reach.
    for (let i = 1; i < diff.length; i++) {
      const a = diff[i - 1];
      const b = diff[i];
      const fails: string[] = [];
      if (b.bands <= a.bands) fails.push('jumps');
      if (b.minLandingD >= a.minLandingD) fails.push('landing depth');
      if (b.minLandingW > a.minLandingW) fails.push('landing width');
      if (b.maxChain <= a.maxChain) fails.push('jumps without rest');
      if (b.maxGap <= a.maxGap) fails.push('longest gap');
      if (b.maxLoad <= a.maxLoad) fails.push('hardest jump');
      if (fails.length) {
        console.error(
          `[director] difficulty does not escalate from seg${a.segment} to seg${b.segment}: ` +
            fails.join(', '),
        );
      }
    }
    // Nothing may ask for a step-up the walking player cannot make with margin.
    for (const r of rows) {
      if (r.riseLoad > 1) {
        console.error(
          `[director] step-up over budget: ${r.label} rise=${r.rise.toFixed(2)}m ` +
            `(limit ${MAX_AUTHORED_STEP_UP.toFixed(2)}m)`,
        );
      }
    }

    // 7. Where a wrong answer puts you. The play-tester was sent back past a gate
    //    he had already solved and made to re-answer it.
    for (const r of auditRetryPoints()) {
      if (!r.pastGate || !r.clearOfCourse || r.clearOfGate <= PLAYER_RADIUS + 0.5) {
        console.error(
          `[director] failing cp${r.failed} respawns at z=${r.z.toFixed(1)}, which is not ` +
            `clear ground past the previous gate (clearance ${r.clearOfGate.toFixed(2)}m)`,
        );
      }
      console.info(
        `[director] failing cp${r.failed} -> z=${r.z.toFixed(1)} ` +
          `(${r.failed === 0 ? 'level start' : `${r.clearOfGate.toFixed(1)}m past cp${r.failed - 1}'s gate, ` +
            `${Math.max(0, r.segmentAhead).toFixed(0)}m of route to re-run`})`,
      );
    }
  }

  /* ---------------------------------------------------------------- */
  /* GameDirectorService                                              */
  /* ---------------------------------------------------------------- */

  /**
   * The STAGING point for a checkpoint: a little before its cairn, facing up the
   * route. The cold-boot spawn, the restart spawn, and where a fall puts you.
   * The capture harness derives the flagpole position from `spawnPoint(3)`, so the
   * meaning of this method is deliberately unchanged.
   */
  spawnPoint(index: number): { position: THREE.Vector3; yaw: number } {
    const terrain = this.ctx.services.need('terrain');
    const i = THREE.MathUtils.clamp(index, 0, CHECKPOINT_COUNT - 1);
    // A little before the cairn, facing down the route (-Z).
    const z = CHECKPOINT_Z[i] + SPAWN_LEAD_Z;
    return { position: new THREE.Vector3(0, terrain.height(0, z), z), yaw: Math.PI };
  }

  /**
   * Where a WRONG ANSWER at checkpoint `failed` puts the player: on the far
   * (uphill) side of checkpoint `failed - 1`'s gate — past its plinths, past its
   * rampart, on open route floor, facing up the mountain — so the traversal
   * segment is still to be run but the question that was already answered
   * correctly is not asked again. Failing the first checkpoint goes back to the
   * level start, because there is no previous gate.
   *
   * This is the fix for the play-tester's second report: the old code respawned at
   * `spawnPoint(failed - 1)`, which is 12 m in FRONT of the previous cairn, i.e.
   * on the near side of a gate he had already solved.
   */
  retryPoint(failed: number): { position: THREE.Vector3; yaw: number } {
    const terrain = this.ctx.services.need('terrain');
    if (failed <= 0) return this.spawnPoint(0);
    const z = retryZ(Math.min(failed, CHECKPOINT_COUNT) - 1);
    // x = 0 is the route centre, between lanes B and C. The gate geometry is all
    // confined to answerZ +/- PAD_D/2 and RETRY_CLEAR_Z puts this clear of it, so
    // there is no collider here to spawn inside.
    return { position: new THREE.Vector3(0, terrain.height(0, z), z), yaw: Math.PI };
  }

  respawn(): void {
    // A wrong answer costs the traversal segment you just walked; a fall does not
    // cost anything but the walk back to the gate you are working on.
    const spawn =
      this.deathReason === 'wrong-answer'
        ? this.retryPoint(this.checkpointIndex)
        : this.spawnPoint(this.checkpointIndex);
    this.respawnAt(spawn);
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
    this.respawnAt(this.spawnPoint(0), { rearm: false, afterDeath: false });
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

  private respawnAt(
    spawn: { position: THREE.Vector3; yaw: number },
    opts: { rearm?: boolean; afterDeath?: boolean } = {},
  ): void {
    const rearm = opts.rearm ?? true;
    const afterDeath = opts.afterDeath ?? true;
    const { events, services, time } = this.ctx;
    const player = services.need('player');

    time.scale = 1;
    this.timeRecover = 0;
    this.respawnTimer = -1;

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
        `Checkpoint ${gate.index + 1} ahead \u2014 read the question, then jump onto the right answer`,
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
      return;
    }

    /*
     * THE FAR-FACE RULE. An answer plinth plugs its opening in the rampart, so a
     * player standing on one is already level with the gate plane: everything that
     * stops him is now behind him. If he leaves through the far side before the
     * commit timer has run — which is exactly what happens when he lands and
     * immediately jumps again, and every player crossing this level is mashing jump
     * — then nothing was ever judged and he simply carries on up the mountain. A
     * play-tester did that at checkpoint 1 with a WRONG answer and reported it.
     *
     * So passing the far face commits whatever he last touched. It cannot fire
     * without contact (`lastTouched` starts at -1 and only poll() sets it), and it
     * cannot fire for a player who has not reached the gate, because the rampart
     * is 4.8 m tall and there is no other way to that side of this plane.
     */
    if (gate.lastTouched >= 0) {
      const farFace = answerZ(this.checkpointIndex) - PAD_D / 2;
      if (player.position.z < farFace - COMMIT_MARGIN_Z) {
        this.resolve(gate, gate.lastTouched);
      }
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
    for (const t of this.plates.values()) t.dispose();
    this.plates.clear();
    for (const t of this.letters) t.dispose();
    this.verdict?.correct.dispose();
    this.verdict?.wrong.dispose();
    this.kit?.dispose();
    this.group.clear();
    this.group.removeFromParent();
  }
}
