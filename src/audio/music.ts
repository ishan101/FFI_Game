import type { AudioEngine } from './AudioEngine';
import { EPS, clamp, rand } from './dsp';
import {
  RAGA,
  bansuri,
  degreeHz,
  pad,
  pluck,
  reed,
  tabla,
  tanpura,
  type ScaleName,
  type TablaStroke,
} from './instruments';

/**
 * MUSIC
 * =====
 * A procedural score, not a loop. Each track is a small ensemble driven by a
 * look-ahead sequencer on the audio clock (a beat grid, scheduled ~0.75 s in
 * advance) so timing is sample-accurate and immune to frame hitches.
 *
 * Indian classical colour throughout:
 *   · a continuous tanpura/sruti drone on Sa and Pa under everything,
 *   · bansuri as the melodic voice,
 *   · tabla for rhythm when the game gets tense,
 *   · raga-derived scales rather than functional harmony.
 *
 * EXPLORE  — Bhairavi-flavoured. Very slow, mostly silence, long breathy phrases
 *            that wander and resolve to Sa or Pa. Meant to be barely noticed.
 * TENSION  — same tonic so the switch does not feel like a cut, but a 16-beat
 *            tabla cycle appears, the melody shortens and leans on the flat 2nd.
 * VICTORY  — Bilawal (major), composed rather than generated: a four-cycle
 *            progression (I–IV–V–I) with a rising bansuri line doubled by a reed.
 *            Original music written in a complementary style; it is deliberately
 *            NOT the national anthem.
 *
 * Melodic movement uses stepwise voice-leading with leap recovery: a jump of a
 * third or more forces the next move in the opposite direction, which is what
 * keeps generated lines singable instead of random.
 */

export type MusicTrack = 'explore' | 'tension' | 'victory' | 'none';
type LiveTrack = Exclude<MusicTrack, 'none'>;

/** Music tonic: D3. Low enough to leave the wind bed's mids clear. */
const SA = 146.83;
const LOOKAHEAD = 0.75;

interface TrackConfig {
  scale: ScaleName;
  /**
   * Register offset in scale degrees applied to every melody note. A real
   * bansuri lives above ~230 Hz; without this the generated line sits down in
   * the drone's octave and turns to mud.
   */
  register: number;
  /** Grid resolution in seconds. */
  beat: number;
  /** Steps per rhythmic cycle. */
  cycle: number;
  level: number;
  /** Drone pitches as scale degrees (may be negative for lower octaves). */
  drone: number[];
}

const CONFIG: Record<LiveTrack, TrackConfig> = {
  explore: { scale: 'bhairavi', register: 7, beat: 0.82, cycle: 8, level: 0.8, drone: [-7, 0, 4] },
  tension: { scale: 'bhairavi', register: 7, beat: 0.23, cycle: 16, level: 0.85, drone: [-7, 0] },
  victory: { scale: 'bilawal', register: 7, beat: 0.5, cycle: 8, level: 1, drone: [-7, 0] },
};

/** Tabla cycles. Empty string = rest. */
const TABLA_TENSION: TablaStroke[] = ['dha', 'na', 'tin', 'na', 'dha', 'na', 'ta', 'tin'];
const TENSION_HITS: Array<[number, number]> = [
  // [step, stroke index into TABLA_TENSION]
  [0, 0],
  [2, 1],
  [4, 2],
  [6, 3],
  [8, 0],
  [10, 1],
  [11, 6],
  [12, 2],
  [14, 1],
];
const VICTORY_HITS: Array<[number, TablaStroke]> = [
  [0, 'dha'],
  [2, 'na'],
  [3, 'ge'],
  [4, 'dha'],
  [6, 'na'],
  [7, 'ta'],
];

/** Composed victory line: [degree, startStep, lengthSteps] per 8-step cycle. */
const VICTORY_LINE: Array<Array<[number, number, number]>> = [
  [
    [4, 0, 2],
    [5, 2, 1],
    [6, 3, 1],
    [7, 4, 4],
  ],
  [
    [7, 0, 1],
    [9, 1, 1],
    [7, 2, 1],
    [6, 3, 1],
    [4, 4, 4],
  ],
  [
    [2, 0, 2],
    [4, 2, 2],
    [5, 4, 2],
    [7, 6, 2],
  ],
  [
    [11, 0, 4],
    [9, 4, 2],
    [7, 6, 2],
  ],
];
/** Chord per victory cycle (scale degrees): I – IV – V – I. */
const VICTORY_CHORDS: number[][] = [
  [0, 2, 4],
  [3, 5, 7],
  [4, 6, 8],
  [0, 2, 4, 7],
];

interface Run {
  track: LiveTrack;
  cfg: TrackConfig;
  out: GainNode;
  nodes: AudioNode[];
  sources: AudioScheduledSourceNode[];
  active: boolean;
  dieAt: number;
  /** Next grid time on the audio clock. */
  next: number;
  step: number;
  /** Beats the melody voice is still occupied for. */
  hold: number;
  deg: number;
  dir: number;
  phrase: number;
  rest: number;
}

export class Music {
  private runs: Run[] = [];
  private current: MusicTrack = 'none';

  constructor(private readonly e: AudioEngine) {}

  get track(): MusicTrack {
    return this.current;
  }

  /** Switch tracks with a smooth crossfade (seconds). */
  set(track: MusicTrack, fade = 1.5): void {
    if (track === this.current) return;
    const f = Math.max(0.08, fade);
    this.current = track;
    for (const r of this.runs) if (r.active) this.fadeOut(r, f);
    if (track !== 'none') this.runs.push(this.build(track, f));
  }

  /* ---------------------------------------------------------------- */

  private build(track: LiveTrack, fade: number): Run {
    const e = this.e;
    const cfg = CONFIG[track];
    const now = e.ctx.currentTime;

    const out = e.gain(EPS);
    out.connect(e.musicBus);
    out.gain.setValueAtTime(EPS, now);
    out.gain.exponentialRampToValueAtTime(Math.max(EPS, cfg.level), now + fade);

    const run: Run = {
      track,
      cfg,
      out,
      nodes: [out],
      sources: [],
      active: true,
      dieAt: Infinity,
      next: now + 0.2,
      step: 0,
      hold: 0,
      deg: 0,
      dir: 1,
      phrase: 0,
      rest: 1,
    };

    /* --- sruti drone: the bed every raga sits on ----------------- */
    const scale = RAGA[cfg.scale];
    const droneGain = e.gain(track === 'victory' ? 0.1 : 0.13);
    droneGain.connect(out);
    run.nodes.push(droneGain);
    for (const deg of cfg.drone) {
      const f = degreeHz(SA, scale, deg);
      const osc = e.osc(e.mobile ? 'triangle' : 'sawtooth', f);
      const lp = e.filter('lowpass', Math.max(300, f * 3.5), 0.7);
      const g = e.gain(deg === 0 ? 0.5 : 0.3);
      osc.connect(lp).connect(g).connect(droneGain);
      osc.start(now);
      run.nodes.push(osc, lp, g);
      run.sources.push(osc);
      if (!e.mobile) {
        // Slow amplitude breathing so the drone is never static.
        const lfo = e.osc('sine', rand(0.05, 0.11));
        const depth = e.gain(0.12);
        lfo.connect(depth).connect(g.gain);
        lfo.start(now + Math.random() * 0.1);
        run.nodes.push(lfo, depth);
        run.sources.push(lfo);
      }
    }
    return run;
  }

  private fadeOut(run: Run, fade: number): void {
    const t = this.e.ctx.currentTime;
    run.active = false;
    const g = run.out.gain;
    g.cancelScheduledValues(t);
    g.setValueAtTime(Math.max(EPS, g.value), t);
    g.exponentialRampToValueAtTime(EPS, t + fade);
    g.setValueAtTime(0, t + fade + 0.01);
    run.dieAt = t + fade + 0.06;
  }

  private teardown(run: Run): void {
    for (const s of run.sources) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    for (const n of run.nodes) {
      try {
        n.disconnect();
      } catch {
        /* ignore */
      }
    }
    run.nodes.length = 0;
    run.sources.length = 0;
  }

  /* ---------------------------------------------------------------- */

  update(): void {
    const now = this.e.ctx.currentTime;
    let w = 0;
    for (let i = 0; i < this.runs.length; i++) {
      const run = this.runs[i]!;
      if (!run.active && run.dieAt <= now) {
        this.teardown(run);
        continue;
      }
      if (run.active) this.schedule(run, now);
      this.runs[w++] = run;
    }
    this.runs.length = w;
  }

  private schedule(run: Run, now: number): void {
    // Recover from a suspended context without dumping a backlog of notes.
    if (run.next < now - 0.25) run.next = now + 0.05;
    let guard = 0;
    while (run.next < now + LOOKAHEAD && guard++ < 64) {
      this.emit(run, run.next);
      run.step++;
      run.next += run.cfg.beat;
    }
  }

  private emit(run: Run, t: number): void {
    switch (run.track) {
      case 'explore':
        this.emitExplore(run, t);
        break;
      case 'tension':
        this.emitTension(run, t);
        break;
      case 'victory':
        this.emitVictory(run, t);
        break;
    }
  }

  /* ---------------------------------------------------------------- */
  /* EXPLORE                                                          */
  /* ---------------------------------------------------------------- */

  private emitExplore(run: Run, t: number): void {
    const e = this.e;
    const scale = RAGA[run.cfg.scale];
    const beat = run.cfg.beat;
    const pos = run.step % run.cfg.cycle;

    // Tanpura cycle: Pa on 0, Sa on 3, Sa' on 6. Sparse and quiet.
    if (pos === 0) tanpura(e, t, degreeHz(SA, scale, 4) / 2, run.out, 0.1);
    else if (pos === 3) tanpura(e, t, SA / 2, run.out, 0.085);
    else if (pos === 6 && Math.random() < 0.6) tanpura(e, t, SA, run.out, 0.06);

    if (run.hold > 0) {
      run.hold--;
      return;
    }
    if (run.rest > 0) {
      run.rest--;
      return;
    }
    if (!e.budget('music', 2)) return;

    if (run.phrase <= 0) {
      // New phrase: 3–6 notes, starting from wherever the last one left off.
      run.phrase = 3 + ((Math.random() * 4) | 0);
      run.dir = Math.random() < 0.55 ? 1 : -1;
      // Occasionally move to the upper or lower tetrachord for the whole phrase.
      // Raga melody circles the tonic, but it does change register — without this
      // the line never leaves a fifth-wide band and starts to feel stuck.
      if (Math.random() < 0.3) {
        run.deg = Math.random() < 0.6 ? 4 : -3;
        run.dir = run.deg > 0 ? -1 : 1;
      }
    }

    const last = run.phrase === 1;
    const deg = last ? this.resolve(run.deg) : this.nextDegree(run, -3, 6);
    if (last) run.deg = deg;
    const beats = last ? 3 + ((Math.random() * 2) | 0) : Math.random() < 0.65 ? 1 : 2;
    const dur = beat * beats * 0.94;

    bansuri(e, t, degreeHz(SA, scale, deg + run.cfg.register), dur, run.out, {
      gain: 0.19 * (last ? 1.05 : 1) * rand(0.9, 1.08),
      send: 0.5,
      bendFrom: Math.random() < 0.4 ? -1.4 : -0.4,
      vibrato: beats >= 2,
    });
    // A soft pluck marks the start of a phrase, like a santoor punctuating.
    if (run.phrase >= 3 && Math.random() < 0.45) {
      pluck(e, t, degreeHz(SA, scale, deg), run.out, 0.07);
    }

    run.hold = beats - 1;
    run.phrase--;
    if (run.phrase <= 0) run.rest = 2 + ((Math.random() * 4) | 0);
  }

  /* ---------------------------------------------------------------- */
  /* TENSION                                                          */
  /* ---------------------------------------------------------------- */

  private emitTension(run: Run, t: number): void {
    const e = this.e;
    const scale = RAGA[run.cfg.scale];
    const beat = run.cfg.beat;
    const pos = run.step % run.cfg.cycle;

    for (const [step, idx] of TENSION_HITS) {
      if (step === pos) {
        const accent = step === 0 ? 0.2 : step % 4 === 0 ? 0.15 : 0.1;
        tabla(e, t, TABLA_TENSION[idx]!, run.out, accent * rand(0.9, 1.1));
      }
    }
    // Cycle downbeat gets a low pluck: the pulse you feel rather than hear.
    if (pos === 0) pluck(e, t, degreeHz(SA, scale, -7), run.out, 0.09);

    if (run.hold > 0) {
      run.hold--;
      return;
    }
    if (run.rest > 0) {
      run.rest--;
      return;
    }
    if (!e.budget('music', 2)) return;

    if (run.phrase <= 0) {
      run.phrase = 4 + ((Math.random() * 4) | 0);
      run.dir = Math.random() < 0.5 ? 1 : -1;
    }

    const last = run.phrase === 1;
    // Tension leans on the flat second (degree 1) — the anxious note in Bhairavi.
    let deg: number;
    if (last) {
      deg = this.resolve(run.deg);
      run.deg = deg;
    } else if (Math.random() < 0.22) {
      deg = run.deg > 3 ? 6 : 1;
      run.deg = deg;
    } else {
      deg = this.nextDegree(run, -2, 7);
    }
    const beats = last ? 6 : 2 + ((Math.random() * 3) | 0);
    const dur = beat * beats * 0.9;

    bansuri(e, t, degreeHz(SA, scale, deg + run.cfg.register), dur, run.out, {
      gain: 0.17 * rand(0.9, 1.1),
      send: 0.4,
      bendFrom: -0.5,
      vibrato: beats >= 4,
    });

    run.hold = beats - 1;
    run.phrase--;
    if (run.phrase <= 0) run.rest = 2 + ((Math.random() * 5) | 0);
  }

  /* ---------------------------------------------------------------- */
  /* VICTORY                                                          */
  /* ---------------------------------------------------------------- */

  private emitVictory(run: Run, t: number): void {
    const e = this.e;
    const scale = RAGA[run.cfg.scale];
    const beat = run.cfg.beat;
    const cycleLen = run.cfg.cycle;
    const pos = run.step % cycleLen;
    const cycle = Math.floor(run.step / cycleLen) % VICTORY_LINE.length;

    for (const [step, stroke] of VICTORY_HITS) {
      if (step === pos) {
        tabla(e, t, stroke, run.out, (step === 0 ? 0.24 : 0.16) * rand(0.94, 1.06));
      }
    }

    // Chord per cycle, held across the whole cycle: I – IV – V – I.
    if (pos === 0) {
      const chord = VICTORY_CHORDS[cycle]!.map((d) => degreeHz(SA, scale, d));
      pad(e, t, chord, beat * cycleLen * 0.85, run.out, 0.085);
      tanpura(e, t, SA / 2, run.out, 0.1);
    }

    // Composed melody, lifted into the flute register so it sings over the pad.
    for (const [deg, step, len] of VICTORY_LINE[cycle]!) {
      if (step !== pos) continue;
      if (!e.budget('music', 2)) break;
      const f = degreeHz(SA, scale, deg + run.cfg.register);
      const dur = beat * len * 0.95;
      bansuri(e, t, f, dur, run.out, {
        gain: 0.2,
        send: 0.45,
        bendFrom: -0.5,
        vibrato: len >= 2,
      });
      if (!e.mobile) reed(e, t, f / 2, dur, run.out, 0.055);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Melodic movement                                                 */
  /* ---------------------------------------------------------------- */

  /** Stepwise motion with leap recovery, clamped to a singable range. */
  private nextDegree(run: Run, lo: number, hi: number): number {
    const r = Math.random();
    const iv = r < 0.62 ? 1 : r < 0.87 ? 2 : 3;
    let d = run.deg + iv * run.dir;
    if (d > hi || d < lo) {
      run.dir *= -1;
      d = run.deg + iv * run.dir;
    }
    d = clamp(d, lo, hi) | 0;
    if (iv >= 3) run.dir *= -1;
    else if (Math.random() < 0.22) run.dir *= -1;
    run.deg = d;
    return d;
  }

  /** Nearest resting tone (Sa or Pa in any octave) for a phrase ending. */
  private resolve(deg: number): number {
    const stable = [-7, -3, 0, 4, 7, 11];
    let best = 0;
    let bestD = Infinity;
    for (const s of stable) {
      const d = Math.abs(s - deg);
      if (d < bestD) {
        bestD = d;
        best = s;
      }
    }
    return best;
  }

  stop(): void {
    for (const r of this.runs) this.teardown(r);
    this.runs.length = 0;
    this.current = 'none';
  }
}
