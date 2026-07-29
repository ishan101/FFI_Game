import * as THREE from 'three';
import { clamp, damp, saturate } from '../core/noise';
import { CHECKPOINT_COUNT, PAD_RISE, PAD_W, answerZ, laneX } from '../game/layout';
import type { BoxCollider, CameraRigService, GameContext, PlayerService, System } from '../core/types';

/**
 * Third-person spring rig with terrain-aware collision.
 * Runs late (order 900) so it sees the final player transform for this frame —
 * following a stale position is the classic source of camera judder.
 *
 * CHECKPOINT FRAMING (the "I can't see the platforms" fix)
 * -------------------------------------------------------
 * The HUD owns the top 30% of the viewport while a question is up, so the four
 * answer plinths have to be framed inside the lower 60%. The naive instinct —
 * raise the boom and pitch down — makes it *worse*: while the camera keeps
 * looking at the boy, lifting the camera by dy swings the look direction down by
 * ~dy/d (d = boom length) but only swings the platforms down by ~dy/D (D = the
 * much larger camera-to-platform distance). The net effect pushes anything
 * distant UP the screen, straight under the banner. That is exactly the bug.
 *
 * So the framing works on the *aim point* instead. Each frame, while a quiz is
 * armed, we:
 *   1. pull the boom back (enough to fit the 20.4 m lane span across the frame,
 *      clamped) and add a small pitch bias, purely for a wider, higher read;
 *   2. solve for the view elevation `phi` that puts the highest point of the
 *      platform group at a chosen NDC y, then clamp `phi` so the boy himself
 *      cannot slide off the bottom edge;
 *   3. express the result as a world-space *offset* added to the normal
 *      look-at, weighted by an eased 0..1 blend.
 * Because it is an offset and not a pose, mouse/touch look keeps working: yaw is
 * untouched (the player can orbit the whole scene) and pitch still drives the
 * boom elevation. Nothing is locked and nothing snaps.
 */
export class CameraRigSystem implements System, CameraRigService {
  readonly name = 'cameraRig';
  readonly order = 900;

  private target: THREE.Object3D | null = null;
  /** Kept so `recentre()` can read his velocity outside of `update`. */
  private playerRef: PlayerService | null = null;
  /** Extra pitch currently being applied to escape an obstruction, damped. */
  private escapeLift = 0;
  /** Extra height currently being applied to keep his feet in sight, damped. */
  private feetLift = 0;
  /** Gameplay colliders near the boy this frame. See `collectNearby`. */
  private readonly nearby: BoxCollider[] = [];
  private orbitYaw = 0;
  private orbitPitch = BASE_PITCH;
  private distance = BASE_DISTANCE;
  private currentDistance = BASE_DISTANCE;
  /** Boom length after terrain occlusion, in world units. */
  private boom = BASE_DISTANCE;
  private boomReady = false;
  private smoothTarget = new THREE.Vector3();
  private shakeAmount = 0;
  private shakeTime = 0;
  private shot: string | null = null;
  private shotTime = 0;
  private shotDuration = 0;
  private initialised = false;

  /* ---- checkpoint framing state ---- */
  /** 0..1, eased. 1 = fully framed on the answer platforms. */
  private frameWeight = 0;
  private frameArmed = false;
  /** Remaining time of an explicit playShot('checkpoint'). */
  private frameHold = 0;
  private frameCp = 0;
  /** True until the player takes the camera over with their own look input. */
  private frameAutoYaw = false;
  /** How much of the checkpoint framing has been withdrawn to keep the boy on
   *  screen, 0..1, damped and persistent. See the guarantee in `update`. */
  private frameGiveUp = 0;
  /** Seconds since the player last touched the look control. */
  private idleLook = 0;
  private framePullback = 0;
  /** World-space look-at offset produced by the framing solver. */
  private readonly frameAim = new THREE.Vector3();

  cinematic = false;

  init(ctx: GameContext): void {
    const player = ctx.services.get('player');
    this.playerRef = player ?? null;
    if (player) this.setTarget(player.object);
    ctx.services.set('cameraRig', this);

    ctx.events.on('player:died', () => this.playShot('death', 1.6));
    ctx.events.on('player:land', ({ impact }) => {
      if (impact > 0.35) this.shake(impact * 0.5, 0.25);
    });

    // Enter/leave the checkpoint framing with the question itself.
    ctx.events.on('quiz:show', ({ checkpoint }) => {
      this.frameCp = checkpoint;
      this.frameArmed = true;
      this.frameAutoYaw = true;
    });
    ctx.events.on('quiz:hide', () => {
      this.frameArmed = false;
      this.frameHold = 0;
    });
  }

  setTarget(o: THREE.Object3D | null): void {
    this.target = o;
    this.initialised = false;
    this.boomReady = false;
  }

  playShot(name: 'title' | 'checkpoint' | 'death' | 'hoist' | 'victory', duration = 3): void {
    if (name === 'checkpoint') {
      // Checkpoint framing is a bias, not a cinematic: the player keeps control
      // of both the boy and the camera, so `cinematic` (which means "hands off"
      // to everyone else) deliberately stays false.
      this.frameHold = Math.max(this.frameHold, duration);
      this.frameAutoYaw = true;
      return;
    }
    this.shot = name;
    this.shotTime = 0;
    this.shotDuration = duration;
    this.cinematic = true;
  }

  /**
   * Snap the rig back behind the boy: default pitch, yaw down his direction of
   * travel (or his facing when he is still), boom re-solved from scratch and the
   * follow point cut rather than eased. This is the "FIND ME" button on the touch
   * HUD and it must work from ANY state, including one where the boy is somehow
   * off screen — so it deliberately does not consult the current pose at all.
   */
  recentre(): void {
    this.orbitPitch = BASE_PITCH;
    if (this.target) {
      const p = this.playerRef?.velocity;
      const yaw = p && Math.hypot(p.x, p.z) > 1.2
        ? Math.atan2(-p.x, -p.z)
        : this.target.rotation.y + Math.PI;
      this.orbitYaw = yaw;
      _desired.copy(this.target.position);
      _desired.y += 1.15;
      this.smoothTarget.copy(_desired);
    }
    this.frameAim.set(0, 0, 0);
    this.framePullback = 0;
    this.escapeLift = 0;
    this.feetLift = 0;
    this.frameAutoYaw = false;
    this.boomReady = false;
    this.idleLook = 0;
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

    /* ---- player look. Always applied; the framing never overrides it. ---- */
    this.orbitYaw -= input.lookX;
    this.orbitPitch = THREE.MathUtils.clamp(this.orbitPitch + input.lookY, -0.55, 1.05);
    // The moment the player steers, the auto-recentre stands down for good (for
    // this question), so the camera can never be felt to push back.
    if (Math.abs(input.lookX) > 1e-5) this.frameAutoYaw = false;
    const looking = Math.abs(input.lookX) > 1e-5 || Math.abs(input.lookY) > 1e-5;
    this.idleLook = looking ? 0 : this.idleLook + dt;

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
    // TELEPORTS SNAP. A respawn moves the boy up to 150 m in one frame, and an
    // exponential follow then spends a second or more crossing the mountain with
    // the lens pointed at empty snow — during which the character is, from the
    // player's side of the glass, gone. Anything past a few metres in one frame is
    // not motion, it is a cut.
    if (this.smoothTarget.distanceToSquared(_desired) > TELEPORT_SNAP * TELEPORT_SNAP) {
      this.smoothTarget.copy(_desired);
      this.boomReady = false;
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

    /* ---- checkpoint framing blend ---- */
    if (this.frameHold > 0) this.frameHold = Math.max(0, this.frameHold - dt);
    /* Framing exists to show the four answer plinths that are AHEAD of the player.
     * Once he is past them it is aiming the lens backwards over his shoulder, which
     * is both useless and the exact condition that started the pose fight above: a
     * play-tester's photo shows the quiz banner live with the objective marker
     * already reading "JUMP UP", i.e. him standing 25 m beyond the pads. */
    const padPlane = answerZ(clamp(Math.round(this.frameCp), 0, CHECKPOINT_COUNT - 1));
    const pastPads = this.smoothTarget.z < padPlane - FRAME_PAST_PADS;
    const framing = (this.frameArmed || this.frameHold > 0) && !pastPads;
    this.frameWeight = damp(this.frameWeight, framing ? 1 : 0, framing ? 2.6 : 3.4, dt);
    if (this.frameWeight < 1e-3) this.frameWeight = 0;
    // Smoothstep on top of the exponential blend: no velocity step at either end.
    const w = this.frameWeight * this.frameWeight * (3 - 2 * this.frameWeight);

    const padZ = answerZ(clamp(Math.round(this.frameCp), 0, CHECKPOINT_COUNT - 1));
    if (w > 0) this.updatePullback(ctx, padZ, dt);
    else this.framePullback = damp(this.framePullback, 0, 3, dt);

    // Ease the orbit round behind the boy so the plinths are actually in front
    // of the lens — until the player takes over (see frameAutoYaw above).
    if (w > 0.01 && this.frameAutoYaw) {
      // Aim down the ROUTE, not at the cluster centre from wherever he happens to
      // be standing. Using the true distance to the pads (`smoothTarget.z - padZ`)
      // divides by a shrinking number, so a 2.4 m lateral offset becomes
      // atan2(-2.4, 2) = 50 degrees of yaw by the time he reaches the gate. That
      // swings the camera hard sideways AND — because movement is camera-relative
      // — rotates "forward" off the route, walking the player into the ice pillar
      // beside his lane instead of onto the plinth. A playtest proved the gate was
      // unreachable because of exactly this.
      //
      // A fixed reference distance keeps the correction gentle and, crucially,
      // stable as he closes in: a full half-lane offset now yaws ~7 degrees.
      const wantYaw = Math.atan2(
        clamp(this.smoothTarget.x, -FRAME_YAW_MAX_X, FRAME_YAW_MAX_X),
        FRAME_YAW_REF_DIST,
      );
      this.orbitYaw = dampAngle(this.orbitYaw, wantYaw, 2.2 * w, dt);
    }

    /* THERE IS NO AUTOMATIC YAW RECENTRE, and there must not be.
     * One was written here — ease the yaw round behind the boy after 1.4 s of no
     * look input — and the playtest caught it immediately: 'the plank' (a 1.4 m
     * timber span) became uncrossable, because MOVEMENT IS CAMERA-RELATIVE. Any
     * yaw the rig applies on its own rotates what the player's stick means, and on
     * a narrow crossing that walks him off the side. The checkpoint auto-yaw a few
     * lines above cost us a whole gate for exactly this reason and had to be capped
     * to ~7 degrees. The recovery a lost player needs is `recentre()`, which is
     * bound to an explicit button and therefore never fires mid-jump.
     */

    // Pull in when sprinting for a sense of speed, push out in the air.
    const speedZoom = player ? player.gait * 0.55 : 0;
    const airZoom = player && !player.grounded ? 0.8 : 0;
    /*
     * NARROW SCREENS GET A SHORTER BOOM. A phone in portrait is aspect 0.45 against
     * the 1.6 this rig was tuned on, and because `fov` is vertical the boy subtends
     * the same fraction of the frame on both — on a screen a fifth of the size, held
     * at arm's length. Measured on a 412x915 viewport he was 17% of the frame
     * standing and 13% walking, which is what "the character looks very small"
     * means. Scaling the boom by aspect brings him to ~27%, and it is a scale on the
     * WHOLE distance so the sprint and air adjustments stay proportional.
     */
    const aspectZoom = clamp(
      NARROW_ZOOM_BASE + (1 - NARROW_ZOOM_BASE) * (ctx.camera.aspect / REF_ASPECT),
      NARROW_ZOOM_MIN,
      1,
    );
    this.distance = (BASE_DISTANCE + speedZoom + airZoom) * aspectZoom
      + w * this.framePullback;
    this.currentDistance = damp(this.currentDistance, this.distance, 6, dt);

    // Boom elevation. While framed the TOP of the pitch range is compressed
    // (never reverted — input still moves the lens, just less). This is
    // geometric, not taste: with the camera near bird's-eye the boy sits ~70 deg
    // below the axis while the distant plinths sit near the horizon, and no aim
    // point can fit that 70 deg spread into the lower 60% of the frame. Squashing
    // the last of the range keeps the spread solvable, and it eases away with the
    // framing itself so the player gets their full orbit back at the far side.
    const raw = this.orbitPitch;
    const squashed = raw > FRAME_PITCH_SOFT
      ? FRAME_PITCH_SOFT + (raw - FRAME_PITCH_SOFT) * FRAME_PITCH_SQUASH
      : raw;
    const pitch = clamp(raw + w * (squashed + FRAME_PITCH_BIAS - raw), -0.55, 1.15);

    /* ---- boom collision: never clip terrain, never sit inside the boy ---- */
    // Refreshed here, i.e. BEFORE the boom walk and the feet check that both read
    // it, so neither is working from last frame's neighbourhood.
    this.collectNearby(ctx);

    /*
     * PITCH ESCAPE — the fix for "checkpoint 4 is just a big wall", for the three
     * screenshots of the boy apparently sunk into an obstacle, and (I believe) for
     * "on mobile the character is just lost after checkpoint 1". One bug behind all
     * of them:
     *
     * The boom walks outwards and stops at the last sample with clearance. If
     * EVERY sample is blocked it returns 0, and the caller then clamped that up to
     * MIN_BOOM so the lens would not sit inside the boy — which placed it 2.15 m
     * behind him instead, i.e. INSIDE the wall. That is exactly the situation one
     * step past a checkpoint rampart (4.8 m tall, spanning the whole corridor,
     * immediately behind him): the screen fills with the inside of an ice wall and
     * the character is nowhere. A harness run measured the whole body hidden at
     * five separate places on the route, the four ramparts among them.
     *
     * A blocked boom is not a distance problem, it is a DIRECTION problem. So try
     * the authored pitch first and then progressively higher ones: raising the lens
     * over a wall behind the boy clears it while leaving the yaw — and therefore
     * the meaning of the player's stick — completely untouched. That last point is
     * why this escapes upwards and never sideways.
     */
    /*
     * THE ESCAPE IS CONTINUOUS, NOT A CHOICE PER FRAME.
     *
     * A play-tester on a phone: "after a few seconds it starts flickering and the
     * flickering is not stopping." The first version of this searched a ladder of
     * pitches every frame and jumped straight to whichever rung won — a hard
     * discontinuity in the camera pose, re-decided from scratch 30-60 times a
     * second, with no memory and no hysteresis. Any test whose verdict sits near a
     * boundary (a wall a few centimetres behind the lens, a boy whose walk cycle
     * moves his hips) then alternates between two rungs, and alternating poses ARE
     * a flicker. Making the rungs finer, which is what I did last round, made it
     * more likely rather than less: more rungs, more boundaries to sit on.
     *
     * So the ladder only ever computes a TARGET lift now, and the lift itself is a
     * damped, persistent value. It rises quickly (a buried lens must be escaped
     * promptly) and falls slowly, which is the hysteresis: a boundary that flips
     * every frame moves the target, not the camera, and the camera keeps easing
     * towards whatever the target has averaged out to. Nothing in the pose can step
     * any more.
     */
    let need = 0;
    let bestClear = -1;
    let seenLift = -1;
    // Nothing solid anywhere near him: there is nothing to escape, so skip the
    // whole ladder. This is the common case on open snow, and it keeps the cost of
    // carrying two occlusion tests down to nothing where they cannot fire.
    const ladder = this.nearby.length > 0 ? PITCH_ESCAPES.length : 1;
    for (let i = 0; i < ladder; i++) {
      const lift = PITCH_ESCAPES[i];
      const clear2 = this.probePose(ctx, pitch, lift);
      const visible = !this.feetHidden(ctx, _probe);
      if (clear2 > bestClear) bestClear = clear2;
      if (visible && seenLift < 0) seenLift = lift;
      if (clear2 >= ESCAPE_MIN_BOOM && visible) {
        need = lift;
        break;
      }
      // Nothing was ideal; the smallest lift that can at least see him will do.
      need = seenLift >= 0 ? seenLift : lift;
    }
    this.escapeLift = damp(
      this.escapeLift,
      need,
      need > this.escapeLift ? ESCAPE_RISE : ESCAPE_FALL,
      dt,
    );
    if (this.escapeLift < 0.01) this.escapeLift = 0;
    // The pose that is actually used, built once from the damped lift.
    const clear = this.probePose(ctx, pitch, this.escapeLift);
    _dir.copy(_dirBest);
    void bestClear;
    const wanted = Math.max(CLOSE_BOOM, this.currentDistance);
    if (!this.boomReady) {
      this.boom = clear;
      this.boomReady = true;
    }
    // Snap inwards quickly (a clipped frame is worse than a fast dolly), ease
    // back out slowly so leaving cover does not read as a lurch.
    this.boom = clear < this.boom
      ? damp(this.boom, clear, 22, dt)
      : damp(this.boom, clear, 4.5, dt);
    // The floor is normally MIN_BOOM, but if the only clear pose is closer than
    // that then closer is where the lens goes: `clear` already accounts for the
    // boy's own body, and a buried lens is the worse failure. This is the line
    // that used to shove the camera 2.15 m back into a rampart.
    this.boom = clamp(this.boom, Math.min(MIN_BOOM, clear), wanted);

    _pos.copy(this.smoothTarget).addScaledVector(_dir, this.boom);

    // Belt and braces on top of the boom walk: keep the lens above the snow.
    const terrain = ctx.services.get('terrain');
    if (terrain) {
      const minY = terrain.height(_pos.x, _pos.z) + 0.85;
      if (_pos.y < minY) _pos.y = minY;
    }

    /* ---- FEET VISIBILITY ----
     * A play-tester sent three screenshots of the boy apparently sunk into an
     * obstacle up to his hips. Nothing was inside him in any of them: he was stood
     * on the snow behind a crest, and the crest — half a metre proud of the ground
     * he was on — was between him and the lens, cutting his legs off. From the
     * player's side of the glass that is indistinguishable from the character
     * having fallen into the wall, and it is why he reported the same bug three
     * rounds running while every collider-based audit said the level was clean.
     *
     * The chase boom already refuses to sit INSIDE geometry. It now also refuses to
     * sit where geometry hides his feet: lift until the line from the lens to his
     * ankles is clear, or until the allowance runs out.
     */
    // Damped, for the same reason the pitch escape is: this used to add up to
    // 2.1 m of height in hard 0.42 m steps, recomputed from scratch every frame, so
    // a verdict flipping near a boundary threw the lens two metres up and straight
    // back down — a flicker all by itself.
    const needFeet = this.feetHidden(ctx, _pos)
      ? Math.min(FEET_LIFT_MAX, this.feetLift + FEET_LIFT_STEP)
      : 0;
    this.feetLift = damp(
      this.feetLift,
      needFeet,
      needFeet > this.feetLift ? ESCAPE_RISE : ESCAPE_FALL,
      dt,
    );
    if (this.feetLift < 0.01) this.feetLift = 0;
    _pos.y += this.feetLift;

    camera.position.copy(_pos);

    /* ---- where to look ---- */
    _look.copy(this.smoothTarget);
    // `frameGiveUp` is how much the framing has been withdrawn because it could
    // not keep the boy on screen. It PERSISTS, which is the whole point — see the
    // note on the guarantee below.
    let wEff = w * (1 - this.frameGiveUp);
    if (w > 0) {
      this.solveFrameAim(ctx, _pos, padZ);
      // The solved aim is a target, not a pose: damping it means that even if the
      // solver and the guarantee disagree, the view drifts between them instead of
      // snapping. An 83-degree snap every other frame is what a play-tester
      // photographed — two scenes banded into one frame by his phone's rolling
      // shutter.
      this.frameAim.x = damp(this.frameAim.x, _aimSolved.x, FRAME_AIM_RATE, dt);
      this.frameAim.y = damp(this.frameAim.y, _aimSolved.y, FRAME_AIM_RATE, dt);
      this.frameAim.z = damp(this.frameAim.z, _aimSolved.z, FRAME_AIM_RATE, dt);
      _look.addScaledVector(this.frameAim, wEff);
    } else {
      this.frameAim.set(0, 0, 0);
    }
    camera.lookAt(_look);
    // MUST be flushed before the guarantee below projects anything. `project()`
    // reads `matrixWorldInverse`, and without this it is still LAST frame's — so on
    // a frame where the pose moved (a fall, a landing, an escape lift) the check
    // asks "was he on screen a frame ago", answers yes, and skips the correction it
    // exists to make. Measured: 3 frames per 1800 with the boy 35 degrees off-axis
    // and below the bottom edge.
    camera.updateMatrixWorld();

    /* ---- THE GUARANTEE: the boy is never off screen ----
     * A play-tester on a phone: "the character is just lost after checkpoint 1. I
     * have not been able to figure out how to get the character back." A portrait
     * viewport is aspect 0.45 against the 1.6 this rig was tuned and tested in,
     * and the checkpoint framing solver aims the lens at a point ABOVE the boy to
     * push the answer platforms out from under the question banner. Its clamp
     * keeps him on screen in the geometry it solves for — but a clamp derived from
     * one frame's camera position, applied to a lens that is itself still easing
     * towards its target, is a promise about the limit and not about every frame
     * on the way to it.
     *
     * So the promise is enforced instead of reasoned about: project him, and if he
     * is outside the safe box, give up framing (that is only ever a nice-to-have)
     * until he is back inside it. `lookAt(smoothTarget)` with no offset puts him
     * dead centre by construction, so this terminates.
     */
    // The point that matters is where the boy ACTUALLY is, not the damped point
    // the rig is following: during a teleport or a fast fall those differ by
    // metres, and it is the real one the player is looking for.
    _chest.copy(this.target.position);
    _chest.y += 1.0;
    let giveUpTarget = 0;
    for (let i = 0; i < SAFE_ITERATIONS; i++) {
      _probe.copy(_chest).project(camera);
      if (Math.abs(_probe.x) < SAFE_NDC_X && _probe.y > SAFE_NDC_LOW && _probe.y < SAFE_NDC_HIGH) {
        break;
      }
      /*
       * THE FIGHT THAT CAUSED THE FLICKER, AND WHY IT IS OVER.
       *
       * This loop withdraws the checkpoint framing when it would push the boy off
       * screen. It used to do that by scaling `this.frameAim` down — and
       * `solveFrameAim` rebuilds `frameAim` from scratch at the top of the next
       * frame, so the correction was thrown away every single frame. Framing shoved
       * the aim back at the answer plinths, the guarantee dragged it onto the boy,
       * neither remembered the other, and the view alternated between two poses for
       * as long as the state lasted. Measured: 170 reversals in 600 frames, worst
       * swing 83 degrees. A play-tester photographed the result and his phone's
       * rolling shutter banded two of those poses into one image.
       *
       * The withdrawal is now a PERSISTENT value (`frameGiveUp`) that rises fast and
       * decays slowly. This frame still gets its immediate correction — the boy must
       * be on screen now, not in half a second — but the decision is remembered, so
       * the framing cannot come straight back and start the cycle again.
       */
      giveUpTarget = 1;
      wEff *= 0.4;
      const last = i === SAFE_ITERATIONS - 1;
      _look.copy(this.smoothTarget).addScaledVector(this.frameAim, wEff)
        .lerp(_chest, last ? 1 : 0.5);
      camera.lookAt(_look);
      camera.updateMatrixWorld();
    }
    this.frameGiveUp = damp(
      this.frameGiveUp,
      giveUpTarget,
      giveUpTarget > this.frameGiveUp ? GIVE_UP_RISE : GIVE_UP_FALL,
      dt,
    );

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

    // Autofocus depth of field on the character, not on the framing aim point.
    ctx.services.get('postfx')?.setFocus(camera.position.distanceTo(this.smoothTarget));
  }

  /**
   * How much extra boom the answer platforms need to fit across the frame.
   * All geometry is read from `layout` at call time so the level designer can
   * move the lanes without the camera going stale.
   */
  private updatePullback(ctx: GameContext, padZ: number, dt: number): void {
    const { camera } = ctx;
    const halfSpan = Math.abs(laneX(3) - laneX(0)) * 0.5 + PAD_W * 0.5 + FRAME_MARGIN;
    // Horizontal half-FOV, with a margin so the outer plinths are not on the edge.
    const tanH = Math.tan(THREE.MathUtils.degToRad(camera.fov) * 0.5) * camera.aspect * 0.92;
    const need = halfSpan / Math.max(0.2, tanH);
    const have = Math.hypot(this.smoothTarget.x, this.smoothTarget.z - padZ);
    /*
     * THE PULL-BACK IS SCALED FOR NARROW SCREENS, and on a phone that is not a
     * compromise — it is refusing to pay for something unobtainable. `tanH` carries
     * the aspect, so on a portrait frame `need` comes out enormous, the pull-back
     * pins to its maximum, and the 20.4 m lane span STILL does not fit. Measured
     * cost: the boy drops from 27% of the frame to 12% while a question is up, in
     * exchange for a cluster that is off the edges regardless. The HUD already
     * carries the question and all four lettered answers, which is where a phone
     * player reads them, so the world only has to show him which lane he is in.
     */
    /*
     * On a portrait phone the ceiling is an absolute one, not a scaling of the
     * desktop figure. Scaling it (even quadratically) still allowed ~5 m of
     * pull-back, which took the character from 24% of the frame down to 13% the
     * moment a question appeared — a bigger shrink than the whole aspect fix had
     * just undone, in exchange for a lane cluster that cannot fit either way.
     */
    const maxPull = clamp(FRAME_MAX_PULLBACK * (camera.aspect / REF_ASPECT), 2, FRAME_MAX_PULLBACK);
    const want = clamp(need - have, Math.min(FRAME_MIN_PULLBACK, maxPull * 0.8), maxPull);
    this.framePullback = damp(this.framePullback, want, 3, dt);
  }

  /**
   * Solve the look-at offset that drops the answer platforms into the lower part
   * of the frame, and store it in `frameAim` (relative to `smoothTarget`).
   *
   * Screen height maps to the angle between the view axis and the direction to a
   * point: ndcY = tan(elev - phi) / tan(fovY/2). Invert that for the topmost
   * plinth to get the phi we want, then clamp phi so the boy stays on screen.
   */
  private solveFrameAim(ctx: GameContext, camPos: THREE.Vector3, padZ: number): void {
    const terrain = ctx.services.get('terrain');
    const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(ctx.camera.fov) * 0.5);

    // The aim NEVER moves laterally. It used to slide half-way to the lane
    // group's centre line, which framed the cluster nicely and broke the game:
    // movement is camera-relative, so rotating the look direction sideways
    // rotates "forward" with it. A playtest measured the ground-projected camera
    // forward at z = -0.92 (a ~23 degree lateral component) while the player held
    // forward — he drifted out of his 3 m lane into the 4.8 m ice pillar beside
    // it, which side-blocks at every height, and the gate became unreachable.
    // Framing is a VERTICAL problem (get the plinths out from under the banner);
    // solving it horizontally is what cost us the level.
    const ax = this.smoothTarget.x;
    const az = this.smoothTarget.z + (padZ - this.smoothTarget.z) * 0.25;
    const dHoriz = Math.max(0.75, Math.hypot(ax - camPos.x, az - camPos.z));

    // The plinth that sits highest on screen, i.e. the greatest elevation angle.
    let elevMax = -Math.PI;
    for (let i = 0; i < 4; i++) {
      const x = laneX(i);
      // + headroom for the answer board standing on the plinth.
      const y = (terrain ? terrain.height(x, padZ) : 0) + PAD_RISE + FRAME_PAD_HEADROOM;
      const h = Math.max(0.5, Math.hypot(x - camPos.x, padZ - camPos.z));
      const e = Math.atan2(y - camPos.y, h);
      if (e > elevMax) elevMax = e;
    }

    const tHoriz = Math.max(
      0.5,
      Math.hypot(this.smoothTarget.x - camPos.x, this.smoothTarget.z - camPos.z),
    );
    const elevPlayer = Math.atan2(this.smoothTarget.y - camPos.y, tHoriz);

    // Aim high enough to push the group under the banner...
    let phi = elevMax - Math.atan(FRAME_NDC_TOP * tanHalfFov);
    // ...but never so high that the boy falls off the bottom edge...
    phi = Math.min(phi, elevPlayer + Math.atan(-FRAME_NDC_BOTTOM * tanHalfFov));
    // ...and never lower than simply looking at him, which would only shove the
    // platforms further up the screen.
    phi = Math.max(phi, elevPlayer);

    const ay = camPos.y + Math.tan(phi) * dHoriz;
    _aimSolved.set(
      ax - this.smoothTarget.x,
      clamp(ay - this.smoothTarget.y, 0, FRAME_MAX_LIFT),
      az - this.smoothTarget.z,
    );
  }

  /**
   * The gameplay colliders close enough to the boy to matter this frame.
   *
   * There are a few thousand registered colliders (a band wall is ~30 blocks and
   * there are 21 bands, plus four ramparts), and the boom test walks six samples
   * against all of them every frame. Filtering once to a handful of neighbours
   * makes the existing test cheaper AND makes the second test below affordable,
   * which is the only reason a phone can carry both. The buried seal blocks are
   * dropped by their absurd height.
   */
  private collectNearby(ctx: GameContext): void {
    const solids = ctx.services.get('player')?.colliders;
    this.nearby.length = 0;
    if (!solids) return;
    const px = this.smoothTarget.x;
    const pz = this.smoothTarget.z;
    for (let i = 0; i < solids.length; i++) {
      const b = solids[i];
      if (!b.enabled) continue;
      if (b.max.y - b.min.y > 30) continue;
      if (b.max.x < px - NEAR_RADIUS || b.min.x > px + NEAR_RADIUS) continue;
      if (b.max.z < pz - NEAR_RADIUS || b.min.z > pz + NEAR_RADIUS) continue;
      this.nearby.push(b);
    }
  }

  /**
   * Build the pose for `pitch + lift`, leaving the direction in `_dirBest` and the
   * resulting lens position in `_probe`, and return the clear boom length. Used
   * both to probe the ladder and to build the pose that is finally applied, so the
   * thing measured and the thing used cannot drift apart.
   */
  private probePose(ctx: GameContext, pitch: number, lift: number): number {
    const p2 = clamp(pitch + lift, -0.55, PITCH_ESCAPE_MAX);
    const cp2 = Math.cos(p2);
    _offset.set(
      Math.sin(this.orbitYaw) * cp2,
      Math.sin(p2) + 0.22,
      Math.cos(this.orbitYaw) * cp2,
    ).multiplyScalar(this.currentDistance);
    const want = Math.max(CLOSE_BOOM, _offset.length());
    _dirBest.copy(_offset).divideScalar(want);
    _dir.copy(_dirBest);
    const clear = this.clearBoomLength(ctx, want);
    _probe.copy(this.smoothTarget).addScaledVector(_dirBest, clear);
    const groundY = terrainOf(ctx)?.height(_probe.x, _probe.z);
    if (groundY !== undefined && _probe.y < groundY + 0.85) _probe.y = groundY + 0.85;
    return clear;
  }

  /** Is the line from the lens to his ankles broken by ground or by geometry? */
  private feetHidden(ctx: GameContext, camPos: THREE.Vector3): boolean {
    if (!this.target) return false;
    const terrain = ctx.services.get('terrain');
    const fx = this.target.position.x;
    const fy = this.target.position.y + FEET_SIGHT_Y;
    const fz = this.target.position.z;
    // k = 0 IS THE LENS ITSELF, and it has to be tested. Without it this check
    // walked from t=0.125 outwards and so was blind to exactly the case it was
    // written for: a wall 1.0 m behind the boy with the lens 1.07 m behind him,
    // i.e. 7 cm inside the wall and clear along every sampled point after that.
    // A harness dump caught it — the blocking sample sat at t=0.06.
    for (let k = 0; k <= FEET_SAMPLES; k++) {
      const t = k / (FEET_SAMPLES + 1);
      const x = camPos.x + (fx - camPos.x) * t;
      const y = camPos.y + (fy - camPos.y) * t;
      const z = camPos.z + (fz - camPos.z) * t;
      if (terrain && y < terrain.height(x, z) - 0.05) return true;
      // Samples inside his own footprint are him, not an occluder — except the
      // lens itself, which must never be inside anything at all.
      if (k > 0 && Math.abs(x - fx) < 0.45 && Math.abs(z - fz) < 0.45) continue;
      for (let i = 0; i < this.nearby.length; i++) {
        const b = this.nearby[i];
        if (x > b.min.x && x < b.max.x && y > b.min.y && y < b.max.y
          && z > b.min.z && z < b.max.z) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Walk out along the boom and return the length that still has clearance over
   * the terrain. Cheap heightfield samples rather than a raycast: the ground is
   * an analytic function here, and this runs every frame.
   */
  private clearBoomLength(ctx: GameContext, wanted: number): number {
    const terrain = ctx.services.get('terrain');
    if (!terrain) return wanted;
    // Solid gameplay geometry matters as much as the ground. Sampling only the
    // heightfield is why a play-test ended up with the lens INSIDE a checkpoint
    // sign, filling the screen with blown-up letters: the sign is a collider, not
    // terrain, so the boom walked straight through it.
    // `this.nearby` is refreshed every frame before this runs; using it here means
    // the boom walk tests a handful of boxes instead of a few thousand.
    const solids = this.nearby;

    let ok = wanted;
    for (let i = 1; i <= BOOM_SAMPLES; i++) {
      const t = (i / BOOM_SAMPLES) * wanted;
      const x = this.smoothTarget.x + _dir.x * t;
      const y = this.smoothTarget.y + _dir.y * t;
      const z = this.smoothTarget.z + _dir.z * t;

      let blocked = y < terrain.height(x, z) + BOOM_CLEARANCE;

      if (!blocked) {
        // Inflate each box by the clearance so the lens stops short of a face
        // rather than grazing it (a near-plane sliver of wall is as bad as being
        // inside it).
        const c = BOOM_CLEARANCE;
        for (let k = 0; k < solids.length; k++) {
          const b = solids[k];
          if (!b.enabled) continue;
          if (
            x > b.min.x - c && x < b.max.x + c &&
            y > b.min.y - c && y < b.max.y + c &&
            z > b.min.z - c && z < b.max.z + c
          ) {
            blocked = true;
            break;
          }
        }
      }

      if (blocked) {
        // Stop at the last sample that was clear.
        ok = ((i - 1) / BOOM_SAMPLES) * wanted;
        break;
      }
    }
    return Math.max(CLOSE_BOOM, ok);
  }
}

/** Terrain service, or undefined during boot before it has registered. */
function terrainOf(ctx: GameContext) {
  return ctx.services.get('terrain');
}

/** Shortest-way-round angular smoothing, shared with the character's facing. */
function dampAngle(a: number, b: number, lambda: number, dt: number): number {
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * (1 - Math.exp(-lambda * dt));
}

const BASE_DISTANCE = 5.4;
/** The aspect this rig's distances were authored against (1600x900). */
const REF_ASPECT = 1.6;
/** Boom scale at aspect 0, and the floor. The floor is what portrait phones get;
 *  any closer and the character starts occluding the route ahead of him. */
const NARROW_ZOOM_BASE = 0.55;
/**
 * 0.72 put him at 27% of the frame height, and a play-tester's verdict on that was
 * "too close to the screen" — which is fair: at that distance the boy starts
 * competing with the route ahead of him for the middle of the frame. 0.84 lands
 * around 23%, comfortably bigger than the 17% he was before any of this and back to
 * reading as a third-person chase rather than an over-the-shoulder shot.
 */
const NARROW_ZOOM_MIN = 0.84;
const BASE_PITCH = 0.16;
/** The boom can never shorten past this, so the lens stays outside the boy. */
const MIN_BOOM = 2.15;
const BOOM_SAMPLES = 6;
const BOOM_CLEARANCE = 0.7;

/**
 * HUD CONTRACT: the question banner owns the top 30% of the viewport, so the
 * answer platforms must be framed inside the lower 60%. `FRAME_NDC_TOP` is the
 * NDC y we aim the top of the group at — 0.14 is 43% down the screen, which
 * leaves 13% of clear air between the banner and the highest answer board.
 */
const FRAME_NDC_TOP = 0.14;
/** Hard floor for the boy: he may sit low in frame, but never off it. */
const FRAME_NDC_BOTTOM = -0.68;
/**
 * Extra boom elevation while framed, for a slightly more top-down read of the
 * gaps. Deliberately small: raising the camera *widens* the angle between the boy
 * and the plinths, and that spread is the budget the lower 60% has to fit into.
 * 0.05 rad buys ~0.4 m of extra lift with ~3% of frame height left in hand.
 */
const FRAME_PITCH_BIAS = 0.05;
/** Pitch above which the player's orbit is compressed while framed. */
const FRAME_PITCH_SOFT = 0.2;
const FRAME_PITCH_SQUASH = 0.1;
const FRAME_MIN_PULLBACK = 2.4;
const FRAME_MAX_PULLBACK = 7.5;
/** Clamp on the aim lift, so a degenerate solve cannot fling the view skywards. */
const FRAME_MAX_LIFT = 14;
/** Slack either side of the outer plinths when sizing the pull-back. */
const FRAME_MARGIN = 1.2;
/** Reference distance for the checkpoint auto-yaw. Fixed, so the correction does
 *  not blow up as the player closes on the gate. */
const FRAME_YAW_REF_DIST = 20;
/** Lateral offset beyond which the auto-yaw stops growing. */
const FRAME_YAW_MAX_X = 8;
/** Allowance for the answer board standing on top of each plinth. */
const FRAME_PAD_HEADROOM = 1.8;
/** Metres past the answer plinths at which checkpoint framing switches off. */
const FRAME_PAST_PADS = 3;

const _desired = new THREE.Vector3();
const _offset = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _pos = new THREE.Vector3();
const _look = new THREE.Vector3();
const _probe = new THREE.Vector3();
const _dirBest = new THREE.Vector3();

/** Pitch offsets tried when the boom is blocked, in radians. First entry is zero:
 *  the authored pitch is always preferred, and the lens only climbs if it has to. */
/* Finer than it was. The ladder used to jump 0.28 rad (16 deg) at a time, so the
 * first rung that cleared a wall usually overshot and the last-resort rung read as
 * a bird's-eye view — which I flagged as ugly at the end of the last round. Small
 * rungs low down mean the lens climbs the minimum it needs to, and the coarse rungs
 * only come into play when nothing gentle works. */
const PITCH_ESCAPES = [0, 0.1, 0.2, 0.32, 0.46, 0.62, 0.82, 1.05, 1.3];
/** Hard ceiling while escaping. Past this the view is effectively top-down, which
 *  is ugly but always legible — and it is the last resort, not the first. */
const PITCH_ESCAPE_MAX = 1.4;
/** Absolute floor on the boom when geometry leaves no room: an over-the-shoulder
 *  view. Still outside the character's own capsule, so the lens is never inside
 *  him, and near enough to a wall behind him to stay out of it. */
const CLOSE_BOOM = 1.15;
/** Boom length that counts as "the lens has room". Comfortably past MIN_BOOM so an
 *  accepted pose is never grazing the surface it just escaped. */
const ESCAPE_MIN_BOOM = 2.6;
const _chest = new THREE.Vector3();
const _aimSolved = new THREE.Vector3();

/** How far from the boy a collider has to be before it cannot possibly occlude
 *  him or the boom. */
const NEAR_RADIUS = 12;
/** Height up his legs the camera must have a clear line to: just above the ankle,
 *  so a crest lip cutting him off at the shin still counts as hidden. */
const FEET_SIGHT_Y = 0.22;
const FEET_SAMPLES = 7;
/** Lift allowance for clearing an occluder. Bounded so a player pinned in a genuine
 *  hole gets a raised view rather than a bird's eye. */
const FEET_LIFT_MAX = 2.1;
const FEET_LIFT_STEP = 0.42;
/** How fast the escape lifts, and how slowly it lets go. The asymmetry IS the
 *  hysteresis that stops a boundary verdict flipping into a flicker: a target that
 *  alternates every frame averages out into a camera that barely moves. */
const ESCAPE_RISE = 7;
const ESCAPE_FALL = 1.3;

/** One-frame movement past which the follow cuts instead of chasing. */
const TELEPORT_SNAP = 6;

/** The box the character must stay inside, in NDC. Narrower than the frame on
 *  purpose: half a boy on the edge of the screen is still a lost boy. */
/** How fast the framing aim follows its solved target. Low enough that solver and
 *  guarantee can never trade an instant snap between two poses. */
const FRAME_AIM_RATE = 5;
/** The withdrawal rises fast (the boy must be visible NOW) and lets go slowly (so
 *  the framing cannot immediately re-provoke it). The asymmetry is the hysteresis. */
const GIVE_UP_RISE = 9;
const GIVE_UP_FALL = 0.45;

const SAFE_ITERATIONS = 5;
const SAFE_NDC_X = 0.86;
const SAFE_NDC_LOW = -0.86;
/** The question banner owns the top of the frame, so the ceiling is well below 1.
 *  In portrait that banner is a fifth of the screen. */
const SAFE_NDC_HIGH = 0.45;

