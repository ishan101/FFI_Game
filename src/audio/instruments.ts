import type { AudioEngine, VoiceGroup } from './AudioEngine';
import { expRamp, perc, perc2, rand, semis, swell } from './dsp';

/**
 * The instrument palette. Everything the score and the gameplay cues sing with
 * lives here, so the flourish that rewards a correct answer is made of the same
 * bansuri and tabla voices as the music underneath it — that shared timbre is
 * what makes cues feel composed rather than bolted on.
 *
 * Every voice: builds its own nodes, schedules its own envelope, hands the whole
 * lot to `engine.retire()` at the exact time it is silent, and returns that time.
 */

/* ------------------------------------------------------------------ */
/* Scales                                                             */
/* ------------------------------------------------------------------ */

/** Semitone offsets from Sa. Original material, not a transcription. */
export const RAGA = {
  /** Bhairavi-flavoured: flat 2nd/3rd/6th/7th. Serene, a little austere. */
  bhairavi: [0, 1, 3, 5, 7, 8, 10],
  /** Yaman-flavoured: raised 4th. Bright, expansive. */
  yaman: [0, 2, 4, 6, 7, 9, 11],
  /** Bilawal-flavoured: the plain major. Used for the flag hoist. */
  bilawal: [0, 2, 4, 5, 7, 9, 11],
} as const;

export type ScaleName = keyof typeof RAGA;

/** Pitch of a scale degree, wrapping into octaves for degrees outside 0..6. */
export function degreeHz(sa: number, scale: readonly number[], degree: number): number {
  const n = scale.length;
  const oct = Math.floor(degree / n);
  let idx = degree - oct * n;
  if (idx < 0) idx += n;
  return sa * semis(scale[idx]! + oct * 12);
}

/* ------------------------------------------------------------------ */
/* Bansuri (bamboo flute)                                             */
/* ------------------------------------------------------------------ */

export interface BansuriOpts {
  gain?: number;
  send?: number;
  group?: VoiceGroup;
  /** Upward scoop into the note, in semitones (meend). */
  bendFrom?: number;
  /** Breath noise amount, 0..1. */
  breath?: number;
  vibrato?: boolean;
}

/**
 * Bamboo flute: a dominant fundamental with a soft octave and a whisper of a
 * twelfth, an audible breath band, a slow scoop into pitch and gentle vibrato
 * that fades in. The scoop and the breath are what stop it reading as "sine wave".
 */
export function bansuri(
  e: AudioEngine,
  t: number,
  freq: number,
  dur: number,
  dest: AudioNode,
  o: BansuriOpts = {},
): number {
  const gain = o.gain ?? 0.2;
  const nodes: AudioNode[] = [];
  const group: VoiceGroup = o.group ?? 'music';

  const out = e.gain(0);
  const lp = e.filter('lowpass', Math.min(7000, freq * 6.5), 0.9);
  lp.connect(out);
  out.connect(dest);
  nodes.push(out, lp);
  if ((o.send ?? 0.3) > 0) nodes.push(e.send(out, o.send ?? 0.3));

  const atk = Math.min(0.1, Math.max(0.03, dur * 0.3));
  const rel = Math.min(0.7, dur * 0.55 + 0.14);
  const stop = swell(out.gain, t, gain, atk, Math.max(0.01, dur - atk), rel);

  // Vibrato shared by all partials: one oscillator, one depth gain.
  let vibDepth: GainNode | null = null;
  if (o.vibrato !== false && !e.mobile) {
    const vib = e.osc('sine', rand(4.7, 5.7));
    vibDepth = e.gain(0);
    // Fade the vibrato in — a player does not vibrate the first instant.
    vibDepth.gain.setValueAtTime(0, t);
    vibDepth.gain.linearRampToValueAtTime(freq * 0.007, t + Math.min(0.45, dur * 0.8 + 0.1));
    vib.connect(vibDepth);
    nodes.push(vib, vibDepth);
    e.fire(vib, t, stop);
  }

  const partials: Array<[number, number, OscillatorType]> = e.mobile
    ? [
        [1, 1, 'sine'],
        [2, 0.11, 'sine'],
      ]
    : [
        [1, 1, 'sine'],
        [2, 0.15, 'sine'],
        [3, 0.045, 'triangle'],
      ];

  const bend = o.bendFrom ?? -0.35;
  for (const [ratio, amp, wave] of partials) {
    const osc = e.osc(wave, freq * ratio);
    const target = freq * ratio;
    osc.frequency.setValueAtTime(target * semis(bend), t);
    expRamp(osc.frequency, target, t + Math.min(0.09, dur * 0.4));
    if (vibDepth) vibDepth.connect(osc.frequency);
    if (amp >= 1) {
      osc.connect(lp);
      nodes.push(osc);
    } else {
      const g = e.gain(amp);
      osc.connect(g).connect(lp);
      nodes.push(osc, g);
    }
    e.fire(osc, t, stop);
  }

  // Breath band around the second harmonic: air noise, not hiss.
  const breath = o.breath ?? (e.mobile ? 0 : 0.075);
  if (breath > 0) {
    const span = stop - t;
    const n = e.noise('white', span > 1.2);
    const bp = e.filter('bandpass', Math.min(9000, freq * 2.4), 1.1);
    const bg = e.gain(breath);
    n.connect(bp).connect(bg).connect(lp);
    nodes.push(n, bp, bg);
    e.noiseStart(n, t, stop);
  }

  e.retire(nodes, stop, group);
  return stop;
}

/* ------------------------------------------------------------------ */
/* Plucked strings                                                    */
/* ------------------------------------------------------------------ */

/**
 * Tanpura note: a slow plucked drone string. The signature is the "jivari"
 * buzz — a bright inharmonic shimmer riding the first moments of the decay —
 * plus a very long, dark tail.
 */
export function tanpura(
  e: AudioEngine,
  t: number,
  freq: number,
  dest: AudioNode,
  gain = 0.12,
  group: VoiceGroup = 'music',
): number {
  const nodes: AudioNode[] = [];
  const out = e.gain(0);
  const lp = e.filter('lowpass', 3200, 0.7);
  lp.connect(out);
  out.connect(dest);
  nodes.push(out, lp);
  nodes.push(e.send(out, 0.3));

  const stop = perc2(out.gain, t, gain, 0.008, 0.22, 0.5, 2.4);

  lp.frequency.setValueAtTime(3400, t);
  expRamp(lp.frequency, 620, t + 0.9);

  const a = e.osc(e.mobile ? 'triangle' : 'sawtooth', freq);
  a.connect(lp);
  nodes.push(a);
  e.fire(a, t, stop);

  if (!e.mobile) {
    const b = e.osc('sine', freq * 2.004);
    const bg = e.gain(0.3);
    b.connect(bg).connect(lp);
    nodes.push(b, bg);
    e.fire(b, t, stop);

    // Jivari buzz.
    const n = e.noise('white');
    const bp = e.filter('bandpass', 2600, 3.5);
    const ng = e.gain(0);
    perc(ng.gain, t, 0.35, 0.004, 0.22);
    n.connect(bp).connect(ng).connect(out);
    nodes.push(n, bp, ng);
    e.noiseStart(n, t, t + 0.4);
  }

  e.retire(nodes, stop, group);
  return stop;
}

/** Santoor/sarod-flavoured pluck: brighter and shorter than the tanpura. */
export function pluck(
  e: AudioEngine,
  t: number,
  freq: number,
  dest: AudioNode,
  gain = 0.16,
  group: VoiceGroup = 'music',
): number {
  const nodes: AudioNode[] = [];
  const out = e.gain(0);
  const lp = e.filter('lowpass', 5200, 1.1);
  lp.connect(out);
  out.connect(dest);
  nodes.push(out, lp);
  nodes.push(e.send(out, 0.32));

  const stop = perc2(out.gain, t, gain, 0.003, 0.11, 0.38, 0.95);
  lp.frequency.setValueAtTime(5600, t);
  expRamp(lp.frequency, 900, t + 0.35);

  const a = e.osc('triangle', freq);
  a.connect(lp);
  nodes.push(a);
  e.fire(a, t, stop);

  if (!e.mobile) {
    const b = e.osc('sawtooth', freq * 2.01);
    const bg = e.gain(0.18);
    b.connect(bg).connect(lp);
    nodes.push(b, bg);
    e.fire(b, t, stop);
  }

  e.retire(nodes, stop, group);
  return stop;
}

/* ------------------------------------------------------------------ */
/* Bells / pads                                                       */
/* ------------------------------------------------------------------ */

/** Warm temple-bell-ish tone: slightly stretched partials, long soft tail. */
export function bell(
  e: AudioEngine,
  t: number,
  freq: number,
  dest: AudioNode,
  gain = 0.14,
  group: VoiceGroup = 'sfx',
): number {
  const nodes: AudioNode[] = [];
  const out = e.gain(1);
  out.connect(dest);
  nodes.push(out);
  nodes.push(e.send(out, 0.4));

  const spec: Array<[number, number, number]> = e.mobile
    ? [
        [1, 1, 1.5],
        [2.02, 0.4, 0.9],
      ]
    : [
        [1, 1, 1.7],
        [2.02, 0.45, 1.1],
        [3.01, 0.24, 0.7],
        [4.17, 0.12, 0.42],
      ];

  let stop = t;
  for (const [ratio, amp, decay] of spec) {
    const osc = e.osc('sine', freq * ratio);
    const g = e.gain(0);
    const s = perc(g.gain, t, gain * amp, 0.005, decay);
    stop = Math.max(stop, s);
    osc.connect(g).connect(out);
    nodes.push(osc, g);
    e.fire(osc, t, s);
  }
  e.retire(nodes, stop, group);
  return stop;
}

/** Sustained harmonic cushion. `freqs` should be a small chord (2–4 notes). */
export function pad(
  e: AudioEngine,
  t: number,
  freqs: readonly number[],
  dur: number,
  dest: AudioNode,
  gain = 0.1,
  group: VoiceGroup = 'music',
): number {
  const nodes: AudioNode[] = [];
  const out = e.gain(0);
  const lp = e.filter('lowpass', 2400, 0.8);
  lp.connect(out);
  out.connect(dest);
  nodes.push(out, lp);
  nodes.push(e.send(out, 0.35));

  const stop = swell(out.gain, t, gain, Math.min(1.2, dur * 0.4), dur, dur * 0.5 + 0.3);
  const per = 1 / Math.max(1, freqs.length);
  for (const f of freqs) {
    const osc = e.osc('triangle', f);
    const g = e.gain(per);
    osc.connect(g).connect(lp);
    nodes.push(osc, g);
    e.fire(osc, t, stop);
    if (!e.mobile) {
      const d = e.osc('sine', f * 1.004);
      const dg = e.gain(per * 0.6);
      d.connect(dg).connect(lp);
      nodes.push(d, dg);
      e.fire(d, t, stop);
    }
  }
  e.retire(nodes, stop, group);
  return stop;
}

/** Bright airy sparkle used to lift resolutions. */
export function shimmer(
  e: AudioEngine,
  t: number,
  dest: AudioNode,
  gain = 0.09,
  dur = 0.9,
  group: VoiceGroup = 'sfx',
): number {
  const nodes: AudioNode[] = [];
  const n = e.noise('white');
  const hp = e.filter('highpass', 4200, 0.7);
  const bp = e.filter('bandpass', 7200, 0.9);
  const g = e.gain(0);
  n.connect(hp).connect(bp).connect(g).connect(dest);
  nodes.push(n, hp, bp, g);
  nodes.push(e.send(g, 0.35));
  const stop = swell(g.gain, t, gain, dur * 0.35, 0.02, dur * 0.8);
  e.noiseStart(n, t, stop);
  e.retire(nodes, stop, group);
  return stop;
}

/* ------------------------------------------------------------------ */
/* Tabla                                                              */
/* ------------------------------------------------------------------ */

export type TablaStroke = 'ge' | 'na' | 'tin' | 'dha' | 'ta';

/** Low bayan membrane with the characteristic pitch bend. */
function membrane(
  e: AudioEngine,
  t: number,
  dest: AudioNode,
  gain: number,
  f0: number,
  f1: number,
  decay: number,
  nodes: AudioNode[],
): number {
  const osc = e.osc('sine', f0);
  const g = e.gain(0);
  osc.frequency.setValueAtTime(f0, t);
  expRamp(osc.frequency, f1, t + decay * 0.7);
  const stop = perc2(g.gain, t, gain, 0.002, 0.05, 0.42, decay);
  osc.connect(g).connect(dest);
  nodes.push(osc, g);
  e.fire(osc, t, stop);

  // Palm slap: a very short dark noise transient welded to the attack.
  const n = e.noise('white');
  const lp = e.filter('lowpass', 460, 0.9);
  const ng = e.gain(0);
  perc(ng.gain, t, gain * 0.5, 0.001, 0.045);
  n.connect(lp).connect(ng).connect(dest);
  nodes.push(n, lp, ng);
  e.noiseStart(n, t, t + 0.09);
  return stop;
}

/** Bright dayan rim tone: two near-harmonic partials plus a finger click. */
function rim(
  e: AudioEngine,
  t: number,
  dest: AudioNode,
  gain: number,
  f: number,
  decay: number,
  nodes: AudioNode[],
): number {
  let stop = t;
  const ratios = e.mobile ? [1] : [1, 1.5];
  for (let i = 0; i < ratios.length; i++) {
    const osc = e.osc('sine', f * ratios[i]!);
    const g = e.gain(0);
    const s = perc(g.gain, t, gain * (i === 0 ? 1 : 0.4), 0.0015, decay * (i === 0 ? 1 : 0.7));
    stop = Math.max(stop, s);
    osc.connect(g).connect(dest);
    nodes.push(osc, g);
    e.fire(osc, t, s);
  }
  const n = e.noise('white');
  const bp = e.filter('bandpass', 2900, 1.4);
  const ng = e.gain(0);
  perc(ng.gain, t, gain * 0.55, 0.001, 0.03);
  n.connect(bp).connect(ng).connect(dest);
  nodes.push(n, bp, ng);
  e.noiseStart(n, t, t + 0.07);
  return stop;
}

/**
 * Tabla stroke. `dha` is the full two-drum hit, `ge` the bass alone, `na`/`tin`
 * the ringing rim strokes, `ta` a tight closed slap.
 */
export function tabla(
  e: AudioEngine,
  t: number,
  stroke: TablaStroke,
  dest: AudioNode,
  gain = 0.24,
  group: VoiceGroup = 'music',
): number {
  const nodes: AudioNode[] = [];
  const out = e.gain(1);
  out.connect(dest);
  nodes.push(out);
  nodes.push(e.send(out, 0.16));

  // Tiny per-hit detune keeps a repeated pattern from sounding sampled.
  const k = rand(0.97, 1.03);
  let stop = t;
  if (stroke === 'ge' || stroke === 'dha') {
    stop = Math.max(stop, membrane(e, t, out, gain, 108 * k, 64 * k, 0.46, nodes));
  }
  if (stroke === 'na' || stroke === 'dha') {
    stop = Math.max(stop, rim(e, t, out, gain * 0.7, 660 * k, 0.2, nodes));
  }
  if (stroke === 'tin') {
    stop = Math.max(stop, rim(e, t, out, gain * 0.6, 505 * k, 0.34, nodes));
  }
  if (stroke === 'ta') {
    stop = Math.max(stop, rim(e, t, out, gain * 0.75, 880 * k, 0.075, nodes));
  }
  e.retire(nodes, stop, group);
  return stop;
}


/* ------------------------------------------------------------------ */
/* Reed (shehnai-flavoured)                                           */
/* ------------------------------------------------------------------ */

/**
 * Bright double-reed voice. Used to double the bansuri an octave down in the
 * victory music: a flute alone is pretty, a flute plus a reed is ceremonial,
 * and ceremony is exactly what a flag hoist wants.
 */
export function reed(
  e: AudioEngine,
  t: number,
  freq: number,
  dur: number,
  dest: AudioNode,
  gain = 0.1,
  group: VoiceGroup = 'music',
): number {
  const nodes: AudioNode[] = [];
  const out = e.gain(0);
  const bp = e.filter('bandpass', freq * 2.6, 2.6);
  const lp = e.filter('lowpass', 4200, 0.8);
  bp.connect(lp).connect(out);
  out.connect(dest);
  nodes.push(out, bp, lp);
  nodes.push(e.send(out, 0.3));

  const atk = Math.min(0.13, dur * 0.3);
  const stop = swell(out.gain, t, gain, atk, Math.max(0.01, dur - atk), dur * 0.4 + 0.16);

  const osc = e.osc('sawtooth', freq);
  osc.frequency.setValueAtTime(freq * semis(-0.5), t);
  expRamp(osc.frequency, freq, t + 0.08);
  osc.connect(bp);
  nodes.push(osc);
  e.fire(osc, t, stop);

  if (!e.mobile) {
    const vib = e.osc('sine', rand(5.2, 6.2));
    const depth = e.gain(0);
    depth.gain.setValueAtTime(0, t);
    depth.gain.linearRampToValueAtTime(freq * 0.009, t + Math.min(0.5, dur));
    vib.connect(depth).connect(osc.frequency);
    nodes.push(vib, depth);
    e.fire(vib, t, stop);
  }

  e.retire(nodes, stop, group);
  return stop;
}

/* ------------------------------------------------------------------ */
/* Generic low-level bodies used by cues                              */
/* ------------------------------------------------------------------ */

/** Dark pitched thud (deaths, landings on the cue bus). */
export function thud(
  e: AudioEngine,
  t: number,
  dest: AudioNode,
  f0: number,
  f1: number,
  gain: number,
  decay: number,
  group: VoiceGroup = 'sfx',
): number {
  const nodes: AudioNode[] = [];
  const out = e.gain(0);
  const lp = e.filter('lowpass', Math.max(120, f0 * 3), 1);
  lp.connect(out);
  out.connect(dest);
  nodes.push(out, lp);
  nodes.push(e.send(out, 0.2));
  const osc = e.osc('sine', f0);
  osc.frequency.setValueAtTime(f0, t);
  expRamp(osc.frequency, f1, t + decay * 0.8);
  const stop = perc2(out.gain, t, gain, 0.004, decay * 0.25, 0.4, decay);
  osc.connect(lp);
  nodes.push(osc);
  e.fire(osc, t, stop);
  e.retire(nodes, stop, group);
  return stop;
}

/**
 * Filtered noise gesture: the workhorse for whooshes, zips and scrapes.
 * The filter sweeps from `f0` to `f1`, which is what turns noise into motion.
 */
export function whoosh(
  e: AudioEngine,
  t: number,
  dest: AudioNode,
  o: {
    f0: number;
    f1: number;
    q?: number;
    /** Peak envelope gain. Pink noise through a bandpass keeps only a few
     *  percent of its power, so useful values here are ~0.4–1.0, not ~0.1. */
    gain?: number;
    attack?: number;
    dur: number;
    type?: BiquadFilterType;
    send?: number;
    pan?: number;
    group?: VoiceGroup;
  },
): number {
  const nodes: AudioNode[] = [];
  const out = e.gain(0);
  if (o.pan !== undefined) {
    const p = e.pan(o.pan);
    out.connect(p).connect(dest);
    nodes.push(p);
  } else {
    out.connect(dest);
  }
  nodes.push(out);
  if ((o.send ?? 0.2) > 0) nodes.push(e.send(out, o.send ?? 0.2));

  const atk = o.attack ?? o.dur * 0.25;
  const stop = swell(out.gain, t, o.gain ?? 0.7, atk, o.dur * 0.1, o.dur * 0.8);
  const span = stop - t;

  const src = e.noise('pink', span > 3);
  const f = e.filter(o.type ?? 'bandpass', o.f0, o.q ?? 1.2);
  f.frequency.setValueAtTime(o.f0, t);
  expRamp(f.frequency, o.f1, stop);
  src.connect(f).connect(out);
  nodes.push(src, f);
  e.noiseStart(src, t, stop);

  e.retire(nodes, stop, o.group ?? 'sfx');
  return stop;
}
