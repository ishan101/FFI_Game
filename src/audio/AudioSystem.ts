import * as THREE from 'three';
import type {
  AudioService,
  GameContext,
  QualitySettings,
  SoundId,
  SurfaceKind,
  System,
} from '../core/types';
import { AMB_BUS, AudioEngine, MUSIC_BUS } from './AudioEngine';
import { Ambience } from './ambience';
import { Breathing, jump as playJump, land as playLand } from './body';
import { Cues } from './cues';
import { Footsteps } from './footsteps';
import { Music, type MusicTrack } from './music';
import { clamp, saturate } from './dsp';

/**
 * AUDIO SYSTEM
 * ============
 * Owns the WebAudio graph and translates game events into sound. Everything is
 * synthesised at run time — there is not a single audio asset in the bundle.
 *
 * Layout of the subsystem (all files under src/audio):
 *   dsp.ts          envelope/buffer primitives, click- and NaN-safe automation
 *   AudioEngine.ts  graph, buses, bus compressor + soft clipper, voice budget
 *   footsteps.ts    per-material granular footstep banks
 *   body.ts         breath, effort, cloth, landings
 *   ambience.ts     the high-altitude wind bed, gusts, ice groans, flag fabric
 *   instruments.ts  bansuri / tanpura / tabla / bell / pad / reed voices
 *   cues.ts         gameplay feedback, built from the same instruments
 *   music.ts        look-ahead procedural sequencer, raga-derived
 *
 * Failure policy: if WebAudio is missing or throws, every method degrades to a
 * no-op. The game must always start.
 */
export class AudioSystem implements System, AudioService {
  readonly name = 'audio';
  readonly order = 95;

  unlocked = false;
  muted = false;

  private ctxRef: GameContext | null = null;
  private actx: AudioContext | null = null;
  private engine: AudioEngine | null = null;
  private steps: Footsteps | null = null;
  private amb: Ambience | null = null;
  private cues: Cues | null = null;
  private musicEngine: Music | null = null;
  private breathing = new Breathing();

  private volume = 0.75;
  private unlocking: Promise<void> | null = null;
  private failed = false;
  private started = false;
  private ducked = false;
  private flagUp = false;
  private foot: 'l' | 'r' = 'l';
  /** Requested track before the context existed, replayed on unlock. */
  private pendingMusic: { track: MusicTrack; fade: number } | null = null;
  private gates = new Map<string, number>();
  private silent: AudioBufferSourceNode | null = null;
  private resumeHooked = false;

  private readonly fwd = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly listenerPos = new THREE.Vector3();
  private baseY = 0;

  /* ---------------------------------------------------------------- */
  /* Lifecycle                                                        */
  /* ---------------------------------------------------------------- */

  init(ctx: GameContext): void {
    this.ctxRef = ctx;
    ctx.services.set('audio', this);
    const ev = ctx.events;

    /* Movement ------------------------------------------------------ */
    ev.on('player:footstep', ({ surface, foot }) => {
      if (!this.steps) return;
      this.foot = foot;
      this.steps.step(surface, foot, 0.95, this.sourcePos(0.05));
    });

    ev.on('player:jump', () => {
      if (!this.engine || !this.steps) return;
      if (!this.gate('jump', 0.08)) return;
      playJump(this.engine, this.steps, this.surfaceUnderPlayer(), this.sourcePos(0.4));
    });

    ev.on('player:land', ({ surface, impact }) => {
      if (!this.engine || !this.steps) return;
      if (!this.gate('land', 0.06)) return;
      playLand(this.engine, this.steps, surface, impact, this.sourcePos(0.1));
      this.breathing.reset(impact > 0.5 ? 0.35 : 0.9);
    });

    /* Progression --------------------------------------------------- */
    ev.on('checkpoint:reached', () => {
      if (this.gate('checkpoint', 0.4)) this.cues?.checkpoint();
    });

    ev.on('quiz:show', () => {
      // Pull the world down so the question reads clearly, and mark the moment
      // with a single soft tick — the checkpoint cue has just played, so anything
      // more here would step on it.
      this.duck(true);
      if (this.gate('quiz-show', 0.4)) this.cues?.click(0.55);
    });
    ev.on('quiz:hide', () => this.duck(false));

    ev.on('quiz:answered', ({ correct }) => {
      this.duck(false);
      if (!this.gate(correct ? 'correct' : 'wrong', 0.4)) return;
      if (correct) this.cues?.correct();
      else this.cues?.wrong();
    });

    ev.on('player:died', () => {
      this.duck(false);
      if (this.gate('death', 0.4)) this.cues?.death();
      this.breathing.reset(2.5);
    });

    ev.on('player:respawned', () => {
      if (this.gate('respawn', 0.4)) this.cues?.respawn();
      this.breathing.reset(1.4);
      this.musicEngine?.set('explore', 2.5);
    });

    /* Finale -------------------------------------------------------- */
    ev.on('climb:started', () => {
      if (this.gate('climb', 0.6)) this.cues?.climbSequence(4.2, this.sourcePos(1));
    });
    ev.on('flag:hoisting', () => {
      if (this.gate('flag-raise', 0.6)) this.cues?.flagRaise(this.sourcePos(2));
    });
    ev.on('flag:hoisted', () => {
      this.flagUp = true;
      this.amb?.setFlag(1);
      if (this.gate('victory', 1)) this.cues?.victory();
    });
    ev.on('game:completed', () => {
      this.musicEngine?.set('victory', 2);
    });

    ev.on('game:started', () => {
      this.started = true;
      this.breathing.reset(2);
      this.amb?.start();
    });
  }

  /**
   * Create and unlock the context. MUST be called from inside a user gesture on
   * mobile; `main.ts` does that from the Start button handler.
   *
   * Everything is wrapped: a browser without WebAudio, or one that refuses to
   * construct a context, leaves the game fully playable in silence.
   */
  async unlock(): Promise<void> {
    if (this.unlocked || this.failed) return;
    if (this.unlocking) return this.unlocking;
    this.unlocking = this.doUnlock();
    try {
      await this.unlocking;
    } finally {
      this.unlocking = null;
    }
  }

  private async doUnlock(): Promise<void> {
    try {
      const w = window as unknown as {
        AudioContext?: typeof AudioContext;
        webkitAudioContext?: typeof AudioContext;
      };
      const Ctor = w.AudioContext ?? w.webkitAudioContext;
      if (!Ctor) {
        this.failed = true;
        return;
      }

      const actx = new Ctor({ latencyHint: 'interactive' });
      this.actx = actx;

      // iOS will not start a context until *something* has been played from a
      // gesture; a single silent frame is the canonical trick.
      const silent = actx.createBufferSource();
      silent.buffer = actx.createBuffer(1, 1, actx.sampleRate);
      silent.connect(actx.destination);
      silent.start(0);
      this.silent = silent;

      // A rejected resume is not fatal: some browsers refuse until a "better"
      // gesture arrives. Build the graph anyway — it is perfectly happy while
      // suspended — and let the resume hooks below start it when they can.
      if (actx.state === 'suspended') {
        try {
          await actx.resume();
        } catch {
          /* retried on the next pointerdown / visibilitychange */
        }
      }

      const mobile = this.ctxRef?.quality.tier === 'mobile';
      const engine = new AudioEngine(actx, mobile);
      this.engine = engine;
      engine.setOutput(this.muted ? 0 : this.volume, 0.01);

      this.steps = new Footsteps(engine);
      this.amb = new Ambience(engine);
      this.cues = new Cues(engine, this.amb);
      this.musicEngine = new Music(engine);
      this.amb.start();
      if (this.flagUp) this.amb.setFlag(1);

      this.hookResume();
      this.unlocked = true;

      if (this.pendingMusic) {
        this.musicEngine.set(this.pendingMusic.track, this.pendingMusic.fade);
        this.pendingMusic = null;
      }
    } catch (err) {
      console.warn('[audio] unavailable, continuing silently', err);
      this.failed = true;
      this.engine = null;
      this.steps = null;
      this.amb = null;
      this.cues = null;
      this.musicEngine = null;
    }
  }

  /**
   * Mobile browsers suspend the context on tab switch, incoming calls, silent
   * switch toggles and sometimes for no visible reason. Re-resume on any signal
   * that the player is back.
   */
  private hookResume(): void {
    if (this.resumeHooked) return;
    this.resumeHooked = true;
    const resume = (): void => {
      const a = this.actx;
      if (!a) return;
      if (a.state === 'suspended') void a.resume().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) resume();
    });
    for (const type of ['pointerdown', 'touchend', 'keydown'] as const) {
      window.addEventListener(type, resume, { passive: true });
    }
    this.actx?.addEventListener?.('statechange', resume);
  }

  /* ---------------------------------------------------------------- */
  /* AudioService                                                     */
  /* ---------------------------------------------------------------- */

  /**
   * Fire a sound.
   *
   * `position` spatialises the diegetic sounds (footsteps, impacts, climbing,
   * rope, flag). Musical cues — checkpoint, answers, victory — are intentionally
   * non-positional: they speak to the player, not from the world.
   * `rate` biases footstep playback speed; other cues are composed and ignore it.
   */
  play(id: SoundId, opts?: { volume?: number; rate?: number; position?: THREE.Vector3 }): void {
    const e = this.engine;
    if (!e || this.muted) return;
    const vol = opts?.volume ?? 1;
    const pos = opts?.position;
    const rate = opts?.rate ?? 1;
    const steps = this.steps;
    const cues = this.cues;
    if (!steps || !cues) return;

    switch (id) {
      case 'step-snow':
      case 'step-deepsnow':
      case 'step-rock':
      case 'step-ice':
      case 'step-wood':
      case 'step-metal': {
        const surface = id.slice(5) as SurfaceKind;
        this.foot = this.foot === 'l' ? 'r' : 'l';
        steps.step(surface, this.foot, vol, pos ?? this.sourcePos(0.05), rate);
        return;
      }
      case 'jump':
        if (!this.gate('jump', 0.08)) return;
        playJump(e, steps, this.surfaceUnderPlayer(), pos ?? this.sourcePos(0.4));
        return;
      case 'land-soft':
        if (!this.gate('land', 0.06)) return;
        playLand(e, steps, this.surfaceUnderPlayer(), 0.25 * vol, pos ?? this.sourcePos(0.1));
        return;
      case 'land-hard':
        if (!this.gate('land', 0.06)) return;
        playLand(e, steps, this.surfaceUnderPlayer(), clamp(0.85 * vol, 0, 1), pos ?? this.sourcePos(0.1));
        return;
      case 'checkpoint':
        if (this.gate('checkpoint', 0.4)) cues.checkpoint();
        return;
      case 'answer-correct':
        if (this.gate('correct', 0.4)) cues.correct();
        return;
      case 'answer-wrong':
        if (this.gate('wrong', 0.4)) cues.wrong();
        return;
      case 'death':
        if (this.gate('death', 0.4)) cues.death();
        return;
      case 'respawn':
        if (this.gate('respawn', 0.4)) cues.respawn();
        return;
      case 'climb':
        if (this.gate('climb', 0.6)) cues.climbSequence(4.2, pos ?? this.sourcePos(1));
        return;
      case 'rope':
        cues.rope(pos ?? this.sourcePos(1.5));
        return;
      case 'flag-raise':
        if (this.gate('flag-raise', 0.6)) cues.flagRaise(pos ?? this.sourcePos(2));
        return;
      case 'wind-gust':
        cues.gust(vol);
        return;
      case 'ui-click':
        cues.click(vol);
        return;
      case 'ui-hover':
        cues.hover(vol);
        return;
      case 'victory':
        if (this.gate('victory', 1)) cues.victory();
        return;
    }
  }

  setWind(intensity: number): void {
    this.amb?.setWind(saturate(intensity));
  }

  music(track: MusicTrack, fade = 1.5): void {
    if (!this.musicEngine) {
      // Remember the request: main.ts asks for 'explore' in the same gesture
      // that unlocks the context, and the finale may ask before a first unlock.
      this.pendingMusic = { track, fade };
      return;
    }
    this.musicEngine.set(track, fade);
  }

  setMasterVolume(v: number): void {
    this.volume = clamp(v, 0, 1);
    if (!this.muted) this.engine?.setOutput(this.volume);
  }

  setMuted(m: boolean): void {
    this.muted = m;
    this.engine?.setOutput(m ? 0 : this.volume, 0.08);
  }

  /** Attach the listener to the camera, with correct forward/up orientation. */
  updateListener(camera: THREE.Camera): void {
    const e = this.engine;
    if (!e) return;
    camera.updateWorldMatrix(true, false);
    const m = camera.matrixWorld.elements;
    this.listenerPos.setFromMatrixPosition(camera.matrixWorld);
    // Three's cameras look down -Z; column 1 is up.
    this.fwd.set(-m[8]!, -m[9]!, -m[10]!).normalize();
    this.up.set(m[4]!, m[5]!, m[6]!).normalize();
    e.setListener(
      this.listenerPos.x,
      this.listenerPos.y,
      this.listenerPos.z,
      this.fwd.x,
      this.fwd.y,
      this.fwd.z,
      this.up.x,
      this.up.y,
      this.up.z,
    );
  }

  /* ---------------------------------------------------------------- */
  /* Frame                                                            */
  /* ---------------------------------------------------------------- */

  update(dt: number, ctx: GameContext): void {
    const e = this.engine;
    if (!e) return;

    e.gc();
    this.updateListener(ctx.camera);

    const weather = ctx.services.get('weather');
    if (weather) {
      // WeatherSystem's strength runs ~0.32..1.36; map that onto a full 0..1
      // ambience curve so calm really is calm and a gale really is a gale.
      this.setWind(saturate((weather.windStrength - 0.3) / 0.85));
    }

    this.amb?.update(dt);
    this.cues?.update(dt);
    this.musicEngine?.update();

    if (this.flagUp && weather) {
      this.amb?.setFlag(saturate(0.45 + weather.windStrength * 0.55));
    }

    /* --- breathing ------------------------------------------------ */
    const player = ctx.services.get('player');
    if (this.started && player) {
      if (this.baseY === 0) this.baseY = player.position.y;
      const st = player.state;
      const breathing = st !== 'dead' && st !== 'cinematic';
      if (breathing) {
        const climbing = st === 'climb' || st === 'hoist';
        const exertion = climbing ? 0.85 : player.grounded ? player.gait : 0.55;
        const altitude = saturate((player.position.y - this.baseY) / 110);
        this.breathing.update(e, dt, exertion, altitude, this.sourcePos(1.35));
      }
    }
  }

  applyQuality(q: QualitySettings, _ctx: GameContext): void {
    // The graph is sized for the tier that was live at unlock time; rebuilding it
    // mid-session would click. Only the cheap knobs move.
    if (!this.engine) return;
    if (this.ducked) return; // a quiz duck owns the ambience trim right now
    const wide = q.tier !== 'mobile';
    this.engine.ambBus.gain.setTargetAtTime(wide ? AMB_BUS : AMB_BUS * 0.85, this.engine.now, 0.5);
  }

  dispose(): void {
    try {
      this.silent?.disconnect();
    } catch {
      /* ignore */
    }
    this.silent = null;
    this.musicEngine?.stop();
    this.cues?.clear();
    this.engine?.dispose();
    this.engine = null;
    this.steps = null;
    this.amb = null;
    this.cues = null;
    this.musicEngine = null;
    this.unlocked = false;
    const a = this.actx;
    this.actx = null;
    if (a && a.state !== 'closed') void a.close().catch(() => undefined);
  }

  /* ---------------------------------------------------------------- */
  /* Helpers                                                          */
  /* ---------------------------------------------------------------- */

  /**
   * Rate-limit for a cue key. The Director and Finale systems call `play()`
   * directly *and* emit the matching event, so both paths converge here and the
   * gate collapses them into one sound.
   */
  private gate(key: string, seconds: number): boolean {
    const now = this.engine ? this.engine.now : 0;
    const last = this.gates.get(key);
    if (last !== undefined && now - last < seconds) return false;
    this.gates.set(key, now);
    return true;
  }

  /**
   * World position for player-attached sounds, `up` metres above the feet.
   * Returns a fresh vector: some consumers (the climb grip sequence) read the
   * position seconds later, so a shared scratch vector would be a live wire.
   */
  private sourcePos(up: number): THREE.Vector3 | undefined {
    const player = this.ctxRef?.services.get('player');
    if (!player) return undefined;
    return new THREE.Vector3(player.position.x, player.position.y + up, player.position.z);
  }

  private surfaceUnderPlayer(): SurfaceKind {
    const s = this.ctxRef?.services.get('terrain');
    const p = this.ctxRef?.services.get('player');
    if (!s || !p) return 'snow';
    try {
      return s.surface(p.position.x, p.position.z);
    } catch {
      return 'snow';
    }
  }

  /** Lower ambience and music while a question is on screen. */
  private duck(on: boolean): void {
    const e = this.engine;
    if (!e || this.ducked === on) return;
    this.ducked = on;
    const t = e.now;
    e.ambBus.gain.setTargetAtTime(on ? AMB_BUS * 0.44 : AMB_BUS, t, 0.35);
    e.musicBus.gain.setTargetAtTime(on ? MUSIC_BUS * 0.55 : MUSIC_BUS, t, 0.35);
  }
}
