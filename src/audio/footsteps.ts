import type { SurfaceKind } from '../core/types';
import type { AudioEngine, Vec3Like } from './AudioEngine';
import { expRamp, granularBuffer, perc, perc2, rand } from './dsp';
import type { GrainOpts } from './dsp';

/**
 * FOOTSTEPS
 * =========
 * A footstep is not one sound, it is a material being displaced. Each surface
 * gets a bank of pre-baked *granular* impact buffers (see `granularBuffer`) —
 * clouds of tiny resonant grains, which is literally what snow compacting under
 * a boot is — plus an optional pitched body layer (the dull compression thump)
 * and, for ice and metal, a resonant afterthought.
 *
 * Per step we randomise buffer choice (never twice in a row), playback rate,
 * filter cutoff, gain and stereo placement by foot. That combination is what
 * kills the machine-gun effect: no two steps share a spectrum.
 *
 * Run-time cost per step: 1 buffer source + 1–2 biquads + 2 gains (+1 panner),
 * i.e. cheap enough to fire twice a second forever on a phone.
 */

interface SurfaceSpec {
  grain: GrainOpts;
  /** Number of baked variants (halved on mobile). */
  variants: number;
  gain: number;
  /** Playback-rate window: the main source of per-step pitch variation. */
  rate: [number, number];
  /** Primary shaping filter. */
  lo: number;
  loQ: number;
  /** Optional high-pass to keep the low end for the body layer. */
  hi?: number;
  band?: [number, number];
  /** Pitched compression thump: [freq, gain, decay]. */
  body?: [number, number, number];
  /**
   * Amplitude decay as a fraction of the (rate-adjusted) buffer length. Always
   * < 1 so the envelope reaches silence before the buffer runs out — a source
   * that ends while still audible is the classic source of footstep clicks.
   */
  tail: number;
  /** Envelope attack: bigger = more muffled onset. */
  attack: number;
  send: number;
  /** Brittle creak probability (ice). */
  creak?: number;
  /** Inharmonic ring partials (metal). */
  ring?: number[];
}

const SPECS: Record<SurfaceKind, SurfaceSpec> = {
  /* The signature sound of the game: granular crunch, muffled short tail. */
  snow: {
    grain: { dur: 0.17, grains: 64, tau: 0.0013, fMin: 800, fMax: 3400, noisiness: 0.72, skew: 1.7 },
    variants: 4,
    gain: 0.5,
    rate: [0.9, 1.14],
    lo: 2900,
    loQ: 0.8,
    hi: 190,
    body: [178, 0.1, 0.06],
    tail: 0.9,
    attack: 0.0018,
    send: 0.1,
  },
  /* Softer, longer, darker: the foot sinks instead of packing. */
  deepsnow: {
    grain: { dur: 0.33, grains: 42, tau: 0.004, fMin: 240, fMax: 1300, noisiness: 0.82, skew: 2.1 },
    variants: 3,
    gain: 0.56,
    rate: [0.8, 1.0],
    lo: 1150,
    loQ: 0.6,
    hi: 90,
    body: [116, 0.17, 0.13],
    tail: 0.85,
    attack: 0.007,
    send: 0.16,
  },
  rock: {
    grain: { dur: 0.11, grains: 72, tau: 0.0009, fMin: 1400, fMax: 5600, noisiness: 0.55, skew: 1.3 },
    variants: 3,
    gain: 0.44,
    rate: [0.92, 1.13],
    lo: 6500,
    loQ: 0.7,
    hi: 480,
    band: [2600, 1.0],
    body: [244, 0.075, 0.05],
    tail: 0.94,
    attack: 0.0012,
    send: 0.2,
  },
  /* Brittle and bright, with an occasional creak as the sheet takes load. */
  ice: {
    grain: { dur: 0.12, grains: 46, tau: 0.0007, fMin: 2800, fMax: 9000, noisiness: 0.34, skew: 1.2 },
    variants: 3,
    gain: 0.38,
    rate: [0.95, 1.2],
    lo: 11000,
    loQ: 0.5,
    hi: 1700,
    band: [5400, 2.1],
    tail: 0.95,
    attack: 0.001,
    send: 0.26,
    creak: 0.34,
  },
  wood: {
    grain: { dur: 0.14, grains: 26, tau: 0.0032, fMin: 420, fMax: 2400, noisiness: 0.5, skew: 1.4 },
    variants: 3,
    gain: 0.44,
    rate: [0.9, 1.12],
    lo: 4200,
    loQ: 0.6,
    hi: 140,
    band: [1150, 2.0],
    body: [208, 0.19, 0.1],
    tail: 0.92,
    attack: 0.0014,
    send: 0.14,
  },
  metal: {
    grain: { dur: 0.2, grains: 22, tau: 0.006, fMin: 1800, fMax: 6500, noisiness: 0.3, skew: 1.2 },
    variants: 3,
    gain: 0.34,
    rate: [0.93, 1.1],
    lo: 9000,
    loQ: 0.5,
    hi: 300,
    band: [3200, 1.5],
    tail: 0.95,
    attack: 0.0012,
    send: 0.28,
    ring: [1247, 1973, 2841],
  },
};

const KINDS: SurfaceKind[] = ['snow', 'deepsnow', 'rock', 'ice', 'wood', 'metal'];

export class Footsteps {
  private banks = new Map<SurfaceKind, AudioBuffer[]>();
  private last = new Map<SurfaceKind, number>();

  constructor(private readonly e: AudioEngine) {
    for (const k of KINDS) {
      const spec = SPECS[k];
      const n = Math.max(2, e.mobile ? spec.variants - 1 : spec.variants);
      const bank: AudioBuffer[] = [];
      for (let i = 0; i < n; i++) {
        // Jitter the recipe per variant so the bank itself is varied, not just
        // the playback rate.
        bank.push(
          granularBuffer(e.ctx, {
            ...spec.grain,
            grains: Math.round(spec.grain.grains * rand(0.85, 1.15)),
            tau: spec.grain.tau * rand(0.85, 1.2),
            fMin: spec.grain.fMin * rand(0.9, 1.1),
            fMax: spec.grain.fMax * rand(0.92, 1.08),
          }),
        );
      }
      this.banks.set(k, bank);
    }
  }

  /** Bank access so landings can reuse the same material character. */
  variant(kind: SurfaceKind): AudioBuffer {
    const bank = this.banks.get(kind) ?? this.banks.get('snow')!;
    let i = (Math.random() * bank.length) | 0;
    const prev = this.last.get(kind);
    if (bank.length > 1 && i === prev) i = (i + 1) % bank.length;
    this.last.set(kind, i);
    return bank[i]!;
  }

  spec(kind: SurfaceKind): SurfaceSpec {
    return SPECS[kind] ?? SPECS.snow;
  }

  /**
   * Fire one footstep.
   * @param foot drives a small stereo offset so alternating steps move slightly.
   */
  step(
    kind: SurfaceKind,
    foot: 'l' | 'r',
    volume = 1,
    pos?: Vec3Like,
    rateBias = 1,
    delay = 0,
  ): void {
    const e = this.e;
    if (!e.budget('sfx')) return;
    const spec = this.spec(kind);
    const t = e.now + 0.005 + Math.max(0, delay);
    const nodes: AudioNode[] = [];

    /* --- destination: spatial or stereo-offset ------------------- */
    const panner = e.panner(pos);
    let head: AudioNode;
    if (panner) {
      panner.connect(e.sfxBus);
      nodes.push(panner);
      head = panner;
    } else {
      const p = e.pan(foot === 'l' ? -0.13 : 0.13);
      p.connect(e.sfxBus);
      nodes.push(p);
      head = p;
    }

    const out = e.gain(0);
    out.connect(head);
    nodes.push(out);
    if (spec.send > 0) nodes.push(e.send(out, spec.send * 0.7));

    /* --- granular crunch ---------------------------------------- */
    const buf = this.variant(kind);
    const src = e.buffer(buf);
    const rate = rand(spec.rate[0], spec.rate[1]) * rateBias;
    src.playbackRate.value = rate;

    const lp = e.filter('lowpass', spec.lo * rand(0.88, 1.14), spec.loQ);
    let chain: AudioNode = src;
    chain = chain.connect(lp);
    nodes.push(src, lp);

    if (spec.band && !e.mobile) {
      const bp = e.filter('bandpass', spec.band[0] * rand(0.85, 1.18), spec.band[1]);
      chain = chain.connect(bp);
      nodes.push(bp);
    }
    if (spec.hi !== undefined && !e.mobile) {
      const hp = e.filter('highpass', spec.hi * rand(0.9, 1.1), 0.7);
      chain = chain.connect(hp);
      nodes.push(hp);
    }
    chain.connect(out);

    const span = buf.duration / rate;
    const level = spec.gain * volume * rand(0.82, 1.12);
    const stop = perc(out.gain, t, level, spec.attack, span * Math.min(spec.tail, 0.95));

    // Never ask for more buffer than exists; the envelope is already at -80 dB.
    e.fire(src, t, Math.min(stop + 0.02, t + span));

    /* --- pitched body: the dull thump of a boot compressing ------ */
    let end = stop;
    if (spec.body) {
      const [bf, bg, bd] = spec.body;
      const f = bf * rand(0.92, 1.09);
      const osc = e.osc('sine', f);
      const g = e.gain(0);
      osc.frequency.setValueAtTime(f, t);
      expRamp(osc.frequency, f * 0.72, t + bd);
      const s = perc2(g.gain, t, bg * volume, 0.003, bd * 0.4, 0.4, bd);
      osc.connect(g).connect(out);
      nodes.push(osc, g);
      e.fire(osc, t, s);
      end = Math.max(end, s);
    }

    /* --- ice creak ----------------------------------------------- */
    if (spec.creak && Math.random() < spec.creak && !e.mobile) {
      const f = rand(300, 520);
      const osc = e.osc('sawtooth', f);
      const bp = e.filter('bandpass', f * 2.6, 7);
      const g = e.gain(0);
      osc.frequency.setValueAtTime(f, t + 0.01);
      // A creak is pitch drifting upward under load, not a clean tone.
      osc.frequency.linearRampToValueAtTime(f * rand(1.06, 1.22), t + 0.22);
      const s = perc2(g.gain, t + 0.01, 0.13 * volume, 0.03, 0.06, 0.5, 0.2);
      osc.connect(bp).connect(g).connect(out);
      nodes.push(osc, bp, g);
      e.fire(osc, t + 0.01, s);
      end = Math.max(end, s);
    }

    /* --- metal ring ---------------------------------------------- */
    if (spec.ring && !e.mobile) {
      for (let i = 0; i < spec.ring.length; i++) {
        const osc = e.osc('sine', spec.ring[i]! * rand(0.98, 1.02));
        const g = e.gain(0);
        const s = perc(g.gain, t, 0.05 * volume * (1 - i * 0.28), 0.002, 0.3 - i * 0.07);
        osc.connect(g).connect(out);
        nodes.push(osc, g);
        e.fire(osc, t, s);
        end = Math.max(end, s);
      }
    }

    e.retire(nodes, end, 'sfx');
  }
}
