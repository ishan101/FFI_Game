import type { AudioEngine, Vec3Like } from './AudioEngine';
import type { Ambience } from './ambience';
import { cloth, breath } from './body';
import { clamp, expRamp, perc, perc2, rand } from './dsp';
import {
  RAGA,
  bansuri,
  bell,
  degreeHz,
  pad,
  pluck,
  reed,
  shimmer,
  tabla,
  tanpura,
  thud,
  whoosh,
} from './instruments';

/**
 * GAMEPLAY CUES
 * =============
 * Every cue is a small composed gesture rather than a beep, and they all draw on
 * the same Indian palette as the score (tabla, bansuri, tanpura, temple bell) so
 * feedback feels like part of the music.
 *
 * Two design rules come from the audience:
 *  · "correct" must actually *resolve* — an ascent that lands on the octave with
 *    a tabla `dha` under it, which is the most satisfying gesture in the palette.
 *  · "wrong" must never shame. No descending whine, no buzzer, no dissonance:
 *    a soft low stroke, two gentle falling flute notes, and then a warm open
 *    fifth that says "try again", not "you failed".
 */

/** Cue tonic. A3 — sits above the wind bed without fighting the music's Sa. */
const SA = 220;

interface Delayed {
  at: number;
  fn: () => void;
}

export class Cues {
  private timeline: Delayed[] = [];
  private clock = 0;

  constructor(
    private readonly e: AudioEngine,
    private readonly amb: Ambience,
  ) {}

  /** Wall-clock scheduler for loose, non-musical follow-ups (grips, snaps). */
  private after(seconds: number, fn: () => void): void {
    this.timeline.push({ at: this.clock + seconds, fn });
  }

  update(dt: number): void {
    this.clock += dt;
    if (this.timeline.length === 0) return;
    let w = 0;
    for (let i = 0; i < this.timeline.length; i++) {
      const d = this.timeline[i]!;
      if (d.at <= this.clock) {
        try {
          d.fn();
        } catch {
          /* a cue must never break the frame */
        }
      } else {
        this.timeline[w++] = d;
      }
    }
    this.timeline.length = w;
  }

  clear(): void {
    this.timeline.length = 0;
  }

  /* ---------------------------------------------------------------- */
  /* Progression cues                                                 */
  /* ---------------------------------------------------------------- */

  /** Checkpoint: a warm, hopeful arrival. Tanpura + bell + a rising 3-note call. */
  checkpoint(): void {
    const e = this.e;
    const t = e.now + 0.02;
    const s = RAGA.bhairavi;
    tanpura(e, t, SA / 2, e.sfxBus, 0.11, 'sfx');
    bell(e, t + 0.02, SA * 2, e.sfxBus, 0.1, 'sfx');
    bansuri(e, t + 0.06, degreeHz(SA, s, 0), 0.26, e.sfxBus, {
      gain: 0.16,
      group: 'sfx',
      send: 0.4,
    });
    bansuri(e, t + 0.34, degreeHz(SA, s, 2), 0.26, e.sfxBus, {
      gain: 0.17,
      group: 'sfx',
      send: 0.4,
    });
    bansuri(e, t + 0.62, degreeHz(SA, s, 4), 0.6, e.sfxBus, {
      gain: 0.19,
      group: 'sfx',
      send: 0.45,
      bendFrom: -0.8,
    });
    if (!e.mobile) tanpura(e, t + 0.6, degreeHz(SA, s, 4), e.sfxBus, 0.08, 'sfx');
  }

  /**
   * Correct answer: tabla `dha` on the downbeat, a quickening flute ascent
   * Pa–Dha–Ni–Sa', and a held octave with a shimmer and an open triad under it.
   */
  correct(): void {
    const e = this.e;
    const t = e.now + 0.02;
    const s = RAGA.bilawal;

    tabla(e, t, 'dha', e.sfxBus, 0.22, 'sfx');
    pluck(e, t, degreeHz(SA, s, 4), e.sfxBus, 0.13, 'sfx');

    const run: Array<[number, number, number, number]> = [
      // [degree, start, dur, gain] — durations shorten as the line accelerates.
      [4, 0.06, 0.17, 0.15],
      [5, 0.21, 0.15, 0.16],
      [6, 0.34, 0.14, 0.17],
    ];
    for (const [deg, at, dur, gain] of run) {
      bansuri(e, t + at, degreeHz(SA, s, deg), dur, e.sfxBus, {
        gain,
        group: 'sfx',
        send: 0.35,
        vibrato: false,
      });
    }
    tabla(e, t + 0.34, 'na', e.sfxBus, 0.13, 'sfx');

    // The resolve.
    bansuri(e, t + 0.47, degreeHz(SA, s, 7), 0.8, e.sfxBus, {
      gain: 0.22,
      group: 'sfx',
      send: 0.45,
      bendFrom: -0.7,
    });
    tabla(e, t + 0.47, 'dha', e.sfxBus, 0.2, 'sfx');

    if (!e.mobile) {
      pad(
        e,
        t + 0.47,
        [degreeHz(SA, s, 0), degreeHz(SA, s, 2), degreeHz(SA, s, 4), degreeHz(SA, s, 7)],
        0.75,
        e.sfxBus,
        0.07,
        'sfx',
      );
      shimmer(e, t + 0.45, e.sfxBus, 0.06, 1.1, 'sfx');
      bell(e, t + 0.5, SA * 4, e.sfxBus, 0.05, 'sfx');
    }
  }

  /**
   * Wrong answer: kind, not cruel. A soft bass stroke, two mellow falling notes,
   * then a sustained open fifth — encouragement, not a verdict.
   */
  wrong(): void {
    const e = this.e;
    const t = e.now + 0.02;
    const s = RAGA.bilawal;

    tabla(e, t, 'ge', e.sfxBus, 0.1, 'sfx');
    bansuri(e, t + 0.03, degreeHz(SA, s, 2), 0.3, e.sfxBus, {
      gain: 0.14,
      group: 'sfx',
      send: 0.4,
      breath: 0.05,
    });
    bansuri(e, t + 0.32, degreeHz(SA, s, 1), 0.4, e.sfxBus, {
      gain: 0.13,
      group: 'sfx',
      send: 0.45,
      bendFrom: 0.4,
    });
    // Warm, consonant cushion: Sa + Pa. Open, unfinished, friendly.
    pad(e, t + 0.3, [SA / 2, degreeHz(SA, s, 4) / 2, SA], 0.7, e.sfxBus, 0.075, 'sfx');
  }

  /** Death: a soft collapse. Muffled, melancholic, never gruesome. */
  death(): void {
    const e = this.e;
    const t = e.now + 0.02;
    thud(e, t, e.sfxBus, 96, 44, 0.3, 0.5, 'sfx');
    whoosh(e, t, e.sfxBus, {
      f0: 1200,
      f1: 170,
      q: 0.9,
      gain: 0.85,
      attack: 0.06,
      dur: 0.9,
      send: 0.4,
      group: 'sfx',
    });
    bansuri(e, t + 0.1, SA / 2, 0.7, e.sfxBus, {
      gain: 0.12,
      group: 'sfx',
      send: 0.6,
      bendFrom: 0.9,
      breath: 0.09,
    });
    if (!e.mobile) pad(e, t + 0.15, [SA / 4, SA / 2], 0.9, e.sfxBus, 0.07, 'sfx');
  }

  /** Respawn: a small bloom of light. Rising scoop, soft bell, gentle pad. */
  respawn(): void {
    const e = this.e;
    const t = e.now + 0.02;
    const s = RAGA.bilawal;
    pad(e, t, [SA, degreeHz(SA, s, 4)], 0.45, e.sfxBus, 0.08, 'sfx');
    bell(e, t + 0.05, degreeHz(SA, s, 4) * 2, e.sfxBus, 0.08, 'sfx');
    bansuri(e, t + 0.08, degreeHz(SA, s, 7), 0.34, e.sfxBus, {
      gain: 0.15,
      group: 'sfx',
      send: 0.4,
      bendFrom: -1.6,
    });
  }

  /* ---------------------------------------------------------------- */
  /* Climb / rope / flag                                              */
  /* ---------------------------------------------------------------- */

  /** One hand grip on the flagpole: skin on cold metal, plus a faint ring. */
  grip(pos?: Vec3Like, effort = 0.3): void {
    const e = this.e;
    if (!e.budget('sfx')) return;
    const t = e.now + 0.01;
    const nodes: AudioNode[] = [];
    let head: AudioNode = e.sfxBus;
    const panner = e.panner(pos);
    if (panner) {
      panner.connect(e.sfxBus);
      nodes.push(panner);
      head = panner;
    }
    const out = e.gain(1);
    out.connect(head);
    nodes.push(out);
    nodes.push(e.send(out, 0.3));

    // Grip scrape.
    const src = e.noise('white');
    src.playbackRate.value = rand(0.8, 1.2);
    const bp = e.filter('bandpass', rand(700, 1500), 2.4);
    const g = e.gain(0);
    let end = perc2(g.gain, t, 0.42, 0.006, 0.03, 0.4, rand(0.07, 0.14));
    src.connect(bp).connect(g).connect(out);
    nodes.push(src, bp, g);
    e.noiseStart(src, t, end);

    // Pole ring: the pipe answering the hand.
    if (!e.mobile) {
      const f = rand(1750, 2650);
      const osc = e.osc('sine', f);
      const og = e.gain(0);
      const s = perc(og.gain, t, 0.035, 0.002, rand(0.14, 0.3));
      osc.connect(og).connect(out);
      nodes.push(osc, og);
      e.fire(osc, t, s);
      end = Math.max(end, s);
    }
    e.retire(nodes, end, 'sfx');

    cloth(e, e.sfxBus, 0.2, pos);
    if (effort > 0.5) {
      breath(e, e.sfxBus, { phase: 'out', dur: 0.22, gain: 0.36, effort, pos });
    }
  }

  /** The whole climb: grips at a hand-over-hand cadence for `duration`. */
  climbSequence(duration = 4.2, pos?: Vec3Like): void {
    this.grip(pos, 0.4);
    let at = 0.42;
    let n = 0;
    while (at < duration) {
      const delay = at;
      const effort = n % 3 === 2 ? rand(0.55, 0.8) : 0.2;
      this.after(delay, () => this.grip(pos, effort));
      at += rand(0.38, 0.58);
      n++;
    }
  }

  /** Halyard: pulley clacks, a rope zip and a rising creak. */
  rope(pos?: Vec3Like): void {
    const e = this.e;
    const t = e.now + 0.01;
    whoosh(e, t, e.sfxBus, {
      f0: rand(1500, 1900),
      f1: rand(650, 850),
      q: 2.2,
      gain: 0.6,
      attack: 0.05,
      dur: 0.45,
      send: 0.3,
      group: 'sfx',
    });

    if (e.budget('sfx')) {
      const nodes: AudioNode[] = [];
      let head: AudioNode = e.sfxBus;
      const panner = e.panner(pos);
      if (panner) {
        panner.connect(e.sfxBus);
        nodes.push(panner);
        head = panner;
      }
      const out = e.gain(1);
      out.connect(head);
      nodes.push(out);
      nodes.push(e.send(out, 0.35));

      let end = t;
      const clacks = e.mobile ? 2 : 3 + ((Math.random() * 2) | 0);
      for (let i = 0; i < clacks; i++) {
        const at = t + 0.04 + i * rand(0.09, 0.19);
        const src = e.noise('white');
        src.playbackRate.value = rand(0.9, 1.2);
        const bp = e.filter('bandpass', rand(1100, 2100), 3);
        const g = e.gain(0);
        const s = perc(g.gain, at, 0.32 * rand(0.7, 1.1), 0.002, rand(0.035, 0.07));
        src.connect(bp).connect(g).connect(out);
        nodes.push(src, bp, g);
        e.noiseStart(src, at, s);
        end = Math.max(end, s);
      }

      // Rope creak under tension.
      if (!e.mobile) {
        const f = rand(190, 280);
        const osc = e.osc('sawtooth', f);
        const bp = e.filter('bandpass', f * 3, 8);
        const g = e.gain(0);
        osc.frequency.setValueAtTime(f, t + 0.05);
        osc.frequency.linearRampToValueAtTime(f * rand(1.1, 1.3), t + 0.55);
        const s = perc2(g.gain, t + 0.05, 0.16, 0.06, 0.12, 0.5, 0.35);
        osc.connect(bp).connect(g).connect(out);
        nodes.push(osc, bp, g);
        e.fire(osc, t + 0.05, s);
        end = Math.max(end, s);
      }
      e.retire(nodes, end, 'sfx');
    }
  }

  /** The hoist itself: halyard work plus fabric taking the wind. */
  flagRaise(pos?: Vec3Like): void {
    this.rope(pos);
    this.amb.flap(0.7);
    this.after(0.28, () => this.amb.flap(0.85));
    this.after(0.55, () => this.rope(pos));
    this.after(0.72, () => this.amb.flap(1));
    this.after(1.15, () => this.amb.flap(0.75));
    this.after(1.6, () => this.rope(pos));
    this.after(1.85, () => this.amb.flap(0.9));
    // Pole ring: the mast singing as the flag settles.
    const e = this.e;
    if (!e.mobile) bell(e, e.now + 0.3, 523, e.sfxBus, 0.05, 'sfx');
  }

  /**
   * Victory stinger for the moment the flag reaches the top: an accelerating
   * tabla figure, a full open pad, and a bansuri doubled by a reed climbing to
   * the octave. Original material — deliberately *not* the national anthem.
   */
  victory(): void {
    const e = this.e;
    const t = e.now + 0.03;
    const s = RAGA.bilawal;

    const roll: Array<[number, 'ge' | 'na' | 'dha']> = [
      [0, 'ge'],
      [0.17, 'na'],
      [0.31, 'ge'],
      [0.42, 'na'],
      [0.5, 'dha'],
      [0.72, 'dha'],
    ];
    for (const [at, stroke] of roll) {
      tabla(e, t + at, stroke, e.sfxBus, at < 0.5 ? 0.16 : 0.26, 'sfx');
    }

    tanpura(e, t, SA / 2, e.sfxBus, 0.12, 'sfx');
    pad(
      e,
      t + 0.5,
      [SA / 2, degreeHz(SA, s, 2) / 2, degreeHz(SA, s, 4) / 2, SA],
      1.7,
      e.sfxBus,
      0.09,
      'sfx',
    );

    const line: Array<[number, number, number]> = [
      // [degree, start, dur]
      [0, 0.5, 0.3],
      [2, 0.82, 0.28],
      [4, 1.12, 0.34],
      [7, 1.5, 1.5],
    ];
    for (const [deg, at, dur] of line) {
      const f = degreeHz(SA, s, deg);
      bansuri(e, t + at, f, dur, e.sfxBus, {
        gain: 0.2,
        group: 'sfx',
        send: 0.45,
        bendFrom: -0.6,
      });
      if (!e.mobile) reed(e, t + at, f / 2, dur, e.sfxBus, 0.06, 'sfx');
    }
    if (!e.mobile) {
      shimmer(e, t + 1.45, e.sfxBus, 0.07, 1.6, 'sfx');
      bell(e, t + 1.5, SA * 2, e.sfxBus, 0.07, 'sfx');
    }
  }

  /* ---------------------------------------------------------------- */
  /* Interface                                                        */
  /* ---------------------------------------------------------------- */

  /** Soft wooden tick — a tabla `ta` in miniature, so the UI matches the world. */
  click(volume = 1): void {
    const e = this.e;
    if (!e.budget('sfx')) return;
    const t = e.now + 0.005;
    const nodes: AudioNode[] = [];
    const out = e.gain(1);
    out.connect(e.uiBus);
    nodes.push(out);

    const src = e.noise('white');
    const bp = e.filter('bandpass', rand(1600, 2100), 2.2);
    const g = e.gain(0);
    let end = perc(g.gain, t, 0.5 * volume, 0.001, 0.035);
    src.connect(bp).connect(g).connect(out);
    nodes.push(src, bp, g);
    e.noiseStart(src, t, end);

    const osc = e.osc('sine', 700);
    const og = e.gain(0);
    expRamp(osc.frequency, 520, t + 0.07);
    const s = perc(og.gain, t, 0.1 * volume, 0.002, 0.075);
    osc.connect(og).connect(out);
    nodes.push(osc, og);
    e.fire(osc, t, s);
    end = Math.max(end, s);

    e.retire(nodes, end, 'sfx');
  }

  hover(volume = 1): void {
    const e = this.e;
    if (!e.budget('sfx')) return;
    const t = e.now + 0.005;
    const nodes: AudioNode[] = [];
    const osc = e.osc('sine', 1180);
    const g = e.gain(0);
    const stop = perc(g.gain, t, 0.05 * volume, 0.003, 0.06);
    osc.connect(g).connect(e.uiBus);
    nodes.push(osc, g);
    e.fire(osc, t, stop);
    e.retire(nodes, stop, 'sfx');
  }

  /** `wind-gust` as a one-shot: hand it to the ambience engine. */
  gust(strength = 1): void {
    this.amb.gust(clamp(strength, 0.2, 2));
  }
}
