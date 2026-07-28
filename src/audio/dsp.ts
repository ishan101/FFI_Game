/**
 * Low-level WebAudio DSP helpers shared by every sound generator.
 *
 * Two rules govern everything in here:
 *  1. `exponentialRampToValueAtTime` throws / silently dies on a zero target and
 *     cannot start from zero, so every exponential move goes through `expRamp`
 *     and every attack is a *linear* ramp out of zero.
 *  2. Envelopes always return the time at which the voice may be stopped, so
 *     callers never have to guess a tail length (which is how you get clicks).
 */

/** Smallest gain we ever ramp to. -80 dB: inaudible, but non-zero. */
export const EPS = 1e-4;

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function saturate(v: number): number {
  return clamp(v, 0, 1);
}

export function rand(lo: number, hi: number): number {
  return lo + Math.random() * (hi - lo);
}

export function pick<T>(a: readonly T[]): T {
  return a[(Math.random() * a.length) | 0]!;
}

/** Musical ratio for `n` equal-tempered semitones. */
export function semis(n: number): number {
  return Math.pow(2, n / 12);
}

/* ------------------------------------------------------------------ */
/* Parameter automation                                                */
/* ------------------------------------------------------------------ */

/** Exponential ramp with the zero-target hazard removed. */
export function expRamp(p: AudioParam, value: number, at: number): void {
  p.exponentialRampToValueAtTime(Math.max(EPS, value), at);
}

/**
 * Percussive envelope: linear attack out of true silence, exponential decay,
 * then a hard zero so the node is provably silent before it is stopped.
 * @returns safe stop time for the source feeding this gain.
 */
export function perc(p: AudioParam, t0: number, peak: number, a: number, d: number): number {
  const top = Math.max(EPS, peak);
  const atk = Math.max(0.0008, a);
  p.setValueAtTime(0, t0);
  p.linearRampToValueAtTime(top, t0 + atk);
  p.exponentialRampToValueAtTime(EPS, t0 + atk + d);
  p.setValueAtTime(0, t0 + atk + d + 0.002);
  return t0 + atk + d + 0.02;
}

/**
 * Swell envelope with a sustain plateau: attack, hold, exponential release.
 * @returns safe stop time.
 */
export function swell(
  p: AudioParam,
  t0: number,
  peak: number,
  a: number,
  hold: number,
  r: number,
): number {
  const top = Math.max(EPS, peak);
  const atk = Math.max(0.004, a);
  p.setValueAtTime(0, t0);
  p.linearRampToValueAtTime(top, t0 + atk);
  p.setValueAtTime(top, t0 + atk + Math.max(0, hold));
  p.exponentialRampToValueAtTime(EPS, t0 + atk + Math.max(0, hold) + r);
  p.setValueAtTime(0, t0 + atk + hold + r + 0.002);
  return t0 + atk + hold + r + 0.02;
}

/** Two-stage decay (fast transient collapse into a slow tail). Returns stop time. */
export function perc2(
  p: AudioParam,
  t0: number,
  peak: number,
  a: number,
  d1: number,
  mid: number,
  d2: number,
): number {
  const top = Math.max(EPS, peak);
  const atk = Math.max(0.0008, a);
  p.setValueAtTime(0, t0);
  p.linearRampToValueAtTime(top, t0 + atk);
  p.exponentialRampToValueAtTime(Math.max(EPS, top * mid), t0 + atk + d1);
  p.exponentialRampToValueAtTime(EPS, t0 + atk + d1 + d2);
  p.setValueAtTime(0, t0 + atk + d1 + d2 + 0.002);
  return t0 + atk + d1 + d2 + 0.02;
}

/* ------------------------------------------------------------------ */
/* Buffers                                                             */
/* ------------------------------------------------------------------ */

export type NoiseColor = 'white' | 'pink' | 'brown';

/**
 * Noise buffer. Pink uses the Paul Kellett approximation (-3 dB/oct) which is
 * what makes the wind bed sound like air rather than like a broken TV; brown is
 * used for the sub-rumble layer.
 */
export function noiseBuffer(
  ctx: BaseAudioContext,
  seconds: number,
  channels = 1,
  color: NoiseColor = 'white',
): AudioBuffer {
  const len = Math.max(64, Math.floor(ctx.sampleRate * seconds));
  const buf = ctx.createBuffer(channels, len, ctx.sampleRate);
  for (let c = 0; c < channels; c++) {
    const d = buf.getChannelData(c);
    if (color === 'white') {
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    } else if (color === 'pink') {
      let b0 = 0,
        b1 = 0,
        b2 = 0,
        b3 = 0,
        b4 = 0,
        b5 = 0,
        b6 = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + w * 0.0555179;
        b1 = 0.99332 * b1 + w * 0.0750759;
        b2 = 0.969 * b2 + w * 0.153852;
        b3 = 0.8665 * b3 + w * 0.3104856;
        b4 = 0.55 * b4 + w * 0.5329522;
        b5 = -0.7616 * b5 - w * 0.016898;
        d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
        b6 = w * 0.115926;
      }
    } else {
      let last = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        last = (last + 0.02 * w) / 1.02;
        d[i] = last * 3.5;
      }
    }
    // Cross-fade the loop seam so a looping source never ticks.
    const fade = Math.min(1024, (len / 8) | 0);
    for (let i = 0; i < fade; i++) {
      const k = i / fade;
      d[i] = d[i]! * k + d[len - fade + i]! * (1 - k);
    }
  }
  return buf;
}

export interface GrainOpts {
  /** Total buffer length in seconds. */
  dur: number;
  /** Number of grains packed into the burst. */
  grains: number;
  /** Grain ring-down time in seconds (small = crisp, large = woody). */
  tau: number;
  /** Grain resonance range in Hz. */
  fMin: number;
  fMax: number;
  /** 0 = pure resonant pings, 1 = pure noise grains. */
  noisiness?: number;
  /** How strongly grain density collapses towards the end (crunch shape). */
  skew?: number;
}

/**
 * Granular impact buffer: a cloud of short resonant noise grains.
 *
 * This is the heart of the footstep design. A single filtered noise burst
 * sounds like a hiss; a *cloud of grains* sounds like discrete particles
 * compacting under a boot, which is exactly what walking on snow is. Baking it
 * into a buffer means one BufferSource + two filters per step at run time
 * instead of dozens of nodes.
 */
export function granularBuffer(ctx: BaseAudioContext, o: GrainOpts): AudioBuffer {
  const sr = ctx.sampleRate;
  const len = Math.max(128, Math.floor(sr * o.dur));
  const buf = ctx.createBuffer(1, len, sr);
  const d = buf.getChannelData(0);
  const noisiness = o.noisiness ?? 0.6;
  const skew = o.skew ?? 1.6;
  const grainLen = Math.max(8, Math.floor(o.tau * 6 * sr));

  for (let g = 0; g < o.grains; g++) {
    // Bias grain onsets towards the attack: density thins out as the foot settles.
    const u = Math.pow(Math.random(), skew);
    const start = Math.floor(u * (len - 4));
    const amp = rand(0.25, 1) * (1 - u * 0.75);
    const f = rand(o.fMin, o.fMax);
    const ph = Math.random() * Math.PI * 2;
    const w = (Math.PI * 2 * f) / sr;
    const decay = Math.exp(-1 / (o.tau * sr));
    // Resonant grain via the two-term sine recurrence instead of Math.sin per
    // sample: these buffers are built during the unlock gesture, so the cost is
    // paid while the player is watching a button, and it should stay small.
    const coef = 2 * Math.cos(w);
    let s1 = Math.sin(ph);
    let s2 = Math.sin(ph - w);
    let env = 1;
    const end = Math.min(len, start + grainLen);
    for (let i = start; i < end; i++) {
      const tone = s1;
      const next = coef * s1 - s2;
      s2 = s1;
      s1 = next;
      const noise = Math.random() * 2 - 1;
      d[i] += amp * env * (tone * (1 - noisiness) + noise * noisiness);
      env *= decay;
    }
  }

  // Normalise, then fade the last 12% so the buffer end can never click.
  let peak = 1e-6;
  for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(d[i]!));
  const norm = 0.92 / peak;
  const tail = Math.max(16, Math.floor(len * 0.12));
  const tailStart = len - tail;
  for (let i = 0; i < len; i++) {
    let v = d[i]! * norm;
    if (i >= tailStart) v *= 1 - (i - tailStart) / tail;
    d[i] = v;
  }
  return buf;
}

/**
 * Synthetic impulse response for the mountain reverb: noise with an exponential
 * decay, a couple of sparse early reflections, and progressive high-frequency
 * damping (thin cold air eats treble, and it also stops the tail from hissing).
 */
export function impulseResponse(
  ctx: BaseAudioContext,
  seconds: number,
  decay: number,
  damping: number,
): AudioBuffer {
  const sr = ctx.sampleRate;
  const len = Math.max(256, Math.floor(sr * seconds));
  const buf = ctx.createBuffer(2, len, sr);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    let lp = 0;
    const preDelay = Math.floor(sr * (c === 0 ? 0.017 : 0.023));
    const tail = len - preDelay;
    // Incremental exponential decay: no pow/exp per sample.
    const step = Math.exp(-decay / sr);
    let ex = 1;
    for (let i = 0; i < len; i++) {
      if (i < preDelay) {
        d[i] = 0;
        continue;
      }
      const n = i - preDelay;
      const rem = 1 - n / tail;
      const env = rem * rem * ex;
      ex *= step;
      // One-pole lowpass that closes further as the tail ages.
      const cut = clamp(damping * rem + 0.04, 0.03, 1);
      lp += cut * ((Math.random() * 2 - 1) - lp);
      d[i] = lp * env;
    }
    // Sparse early reflections give the tail a sense of scale (cliff faces).
    const refl = c === 0 ? [0.031, 0.058, 0.097, 0.151] : [0.037, 0.067, 0.111, 0.169];
    for (const r of refl) {
      const i = Math.floor(sr * r);
      if (i < len) d[i] = (d[i] ?? 0) + (Math.random() * 2 - 1) * 0.35 * Math.exp(-r * decay);
    }
  }
  return buf;
}

/**
 * Soft-clipper curve for the final safety stage.
 *
 * Deliberately *not* a plain `tanh(x*d)/tanh(d)`: that has a slope above 1 near
 * zero, so it would quietly boost and distort the wind bed. This one is exactly
 * linear below `knee` and only bends above it, so normal material passes
 * untouched and only genuine peaks are rounded off.
 */
export function softClipCurve(steps = 2048, knee = 0.7): Float32Array<ArrayBuffer> {
  const c = new Float32Array(steps);
  const span = 1 - knee;
  for (let i = 0; i < steps; i++) {
    const x = (i / (steps - 1)) * 2 - 1;
    const a = Math.abs(x);
    const y = a <= knee ? a : knee + span * Math.tanh((a - knee) / span);
    c[i] = x < 0 ? -y : y;
  }
  return c;
}
