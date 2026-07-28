import { impulseResponse, noiseBuffer, softClipCurve } from './dsp';

/**
 * The audio graph and its housekeeping.
 *
 * Everything downstream of a generator is one of four buses; every bus lands in
 * a bus compressor and then a soft clipper, so no amount of layering can drive
 * the output into hard digital clipping. Generators never touch the destination.
 *
 *   generators ─┬─► sfxBus   ─┐
 *               ├─► uiBus    ─┤
 *               ├─► ambBus   ─┼─► sum ─► compressor ─► softclip ─► master ─► out
 *               ├─► musicBus ─┤
 *               └─► verbIn ─► [hp ─► lp ─► convolver] ─► verbReturn ─┘
 *
 * Voice bookkeeping is done on the AudioContext clock rather than on `onended`:
 * every generator declares when its nodes are provably silent, `gc()` runs once
 * a frame and disconnects them. That gives an exact live-voice count for the
 * budget check and cannot leak if a source is garbage-collected oddly or the
 * context is suspended mid-tail.
 */

export type VoiceGroup = 'sfx' | 'music' | 'amb';

/** Nominal bus trims. Exported so ducking can restore them exactly. */
export const AMB_BUS = 0.55;
export const MUSIC_BUS = 0.5;

interface Retired {
  nodes: AudioNode[];
  at: number;
  group: VoiceGroup;
}

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export class AudioEngine {
  readonly ctx: AudioContext;
  readonly mobile: boolean;

  /** One-shot world sounds (footsteps, impacts, cues). */
  readonly sfxBus: GainNode;
  /** Non-diegetic interface blips: quieter, never spatialised. */
  readonly uiBus: GainNode;
  /** Wind bed, groans, flag flap. */
  readonly ambBus: GainNode;
  /** Procedural score. */
  readonly musicBus: GainNode;
  /** Reverb send input. Generators tap into this with their own send gain. */
  readonly verbIn: GainNode;

  readonly white: AudioBuffer;
  readonly pink: AudioBuffer;
  readonly brown: AudioBuffer;

  private readonly master: GainNode;
  private readonly sum: GainNode;
  private readonly comp: DynamicsCompressorNode;
  private readonly persistent: AudioNode[] = [];
  private readonly sources: AudioScheduledSourceNode[] = [];

  private retired: Retired[] = [];
  private live: Record<VoiceGroup, number> = { sfx: 0, music: 0, amb: 0 };
  private readonly caps: Record<VoiceGroup, number>;

  constructor(ctx: AudioContext, mobile: boolean) {
    this.ctx = ctx;
    this.mobile = mobile;
    this.caps = mobile
      ? { sfx: 10, music: 9, amb: 12 }
      : { sfx: 20, music: 16, amb: 18 };

    /* --- output chain ------------------------------------------- */
    this.master = ctx.createGain();
    this.master.gain.value = 0.75;
    this.master.connect(ctx.destination);

    const clip = ctx.createWaveShaper();
    clip.curve = softClipCurve(2048, 0.72);
    clip.oversample = mobile ? 'none' : '2x';
    clip.connect(this.master);

    // Bus compressor doing limiter duty: fast enough to catch a landing stacked
    // on top of a music downbeat, slow enough not to pump on the wind bed.
    this.comp = ctx.createDynamicsCompressor();
    this.comp.threshold.value = -9;
    this.comp.knee.value = 6;
    this.comp.ratio.value = 9;
    this.comp.attack.value = 0.004;
    this.comp.release.value = 0.2;
    this.comp.connect(clip);

    this.sum = ctx.createGain();
    this.sum.gain.value = 1.1; // makeup: buses are conservatively staged below
    this.sum.connect(this.comp);

    /* --- buses --------------------------------------------------- */
    // Bus trims are the only place static level decisions are made; individual
    // voices are authored at "natural" amplitudes so they can be reasoned about.
    // Nominal peaks with everything sounding at once land around -12 dBFS, which
    // leaves the compressor doing gentle glue rather than constant limiting.
    this.sfxBus = ctx.createGain();
    this.sfxBus.gain.value = 0.9;
    this.uiBus = ctx.createGain();
    this.uiBus.gain.value = 0.9;
    this.ambBus = ctx.createGain();
    this.ambBus.gain.value = AMB_BUS;
    this.musicBus = ctx.createGain();
    this.musicBus.gain.value = MUSIC_BUS;
    for (const b of [this.sfxBus, this.uiBus, this.ambBus, this.musicBus]) b.connect(this.sum);

    /* --- reverb ------------------------------------------------- */
    this.verbIn = ctx.createGain();
    this.verbIn.gain.value = 1;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 190;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = mobile ? 3200 : 4600;
    const verb = ctx.createConvolver();
    verb.normalize = true;
    // The convolver is the most expensive node in the graph, so the mobile tail
    // is kept short: still a mountain, just a smaller one.
    verb.buffer = impulseResponse(ctx, mobile ? 1 : 2.7, mobile ? 3.6 : 2.1, 0.42);
    const ret = ctx.createGain();
    ret.gain.value = 0.55;
    this.verbIn.connect(hp).connect(lp).connect(verb).connect(ret).connect(this.sum);

    /* --- shared noise ------------------------------------------- */
    // Generated once, inside the unlock gesture. Lengths are the smallest that
    // still avoid an audible loop period on the wind bed (the pink buffer is the
    // expensive one, so it is kept as short as the ear allows). Stereo pink gives
    // the bed its width for free: two decorrelated channels from one buffer.
    this.white = noiseBuffer(ctx, 1.5, 1, 'white');
    this.pink = noiseBuffer(ctx, mobile ? 3 : 5, 2, 'pink');
    this.brown = noiseBuffer(ctx, mobile ? 2.5 : 4, 1, 'brown');

    this.persistent.push(
      this.master,
      clip,
      this.comp,
      this.sum,
      this.sfxBus,
      this.uiBus,
      this.ambBus,
      this.musicBus,
      this.verbIn,
      hp,
      lp,
      verb,
      ret,
    );
  }

  get now(): number {
    return this.ctx.currentTime;
  }

  /* ---------------------------------------------------------------- */
  /* Node factories                                                   */
  /* ---------------------------------------------------------------- */

  gain(v = 0): GainNode {
    const g = this.ctx.createGain();
    g.gain.value = v;
    return g;
  }

  filter(type: BiquadFilterType, freq: number, q = 1): BiquadFilterNode {
    const f = this.ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = Math.max(20, Math.min(freq, this.ctx.sampleRate * 0.48));
    f.Q.value = q;
    return f;
  }

  osc(type: OscillatorType, freq: number): OscillatorNode {
    const o = this.ctx.createOscillator();
    o.type = type;
    o.frequency.value = freq;
    return o;
  }

  /** Buffer source over one of the shared noise buffers, at a random offset. */
  noise(color: 'white' | 'pink' | 'brown' = 'white', loop = false): AudioBufferSourceNode {
    const s = this.ctx.createBufferSource();
    s.buffer = color === 'pink' ? this.pink : color === 'brown' ? this.brown : this.white;
    s.loop = loop;
    return s;
  }

  buffer(b: AudioBuffer): AudioBufferSourceNode {
    const s = this.ctx.createBufferSource();
    s.buffer = b;
    return s;
  }

  /** Random start offset inside a looping noise buffer (bed layers). */
  offset(b: AudioBuffer, need: number): number {
    const room = Math.max(0, b.duration - need - 0.01);
    return Math.random() * room;
  }

  /**
   * Start a one-shot noise voice safely.
   *
   * Reading a shared noise buffer from a random offset is what keeps repeated
   * bursts from sounding identical, but it is also an easy way to run off the end
   * of the buffer and truncate a voice mid-envelope. This picks an offset that
   * provably covers the whole voice — accounting for playbackRate — and falls
   * back to looping when the voice is longer than the buffer.
   */
  noiseStart(src: AudioBufferSourceNode, start: number, stop: number): void {
    const b = src.buffer;
    if (!b) {
      this.fire(src, start, stop);
      return;
    }
    const rate = src.playbackRate.value > 0 ? src.playbackRate.value : 1;
    const need = Math.max(0, stop - start) * rate + 0.02;
    if (need >= b.duration * 0.95) {
      src.loop = true;
      src.start(start, Math.random() * b.duration * 0.5);
    } else {
      src.start(start, Math.random() * (b.duration - need));
    }
    try {
      src.stop(stop);
    } catch {
      /* already stopped */
    }
  }

  /**
   * A spatialised node to plug a voice into. Falls back to a plain gain when no
   * position is given so callers can stay position-agnostic.
   */
  panner(pos: Vec3Like | undefined): PannerNode | null {
    if (!pos) return null;
    const p = this.ctx.createPanner();
    p.panningModel = this.mobile ? 'equalpower' : 'HRTF';
    p.distanceModel = 'inverse';
    // The camera sits ~8–12 m behind the player in third person, so refDistance
    // is set to that range: the player's own sounds stay near unity gain while
    // anything genuinely distant still falls away.
    p.refDistance = 8;
    p.maxDistance = 320;
    p.rolloffFactor = 0.85;
    if (p.positionX) {
      p.positionX.value = pos.x;
      p.positionY.value = pos.y;
      p.positionZ.value = pos.z;
    } else {
      // Safari <15 and friends.
      (p as unknown as { setPosition(x: number, y: number, z: number): void }).setPosition(
        pos.x,
        pos.y,
        pos.z,
      );
    }
    return p;
  }

  /** Cheap constant stereo placement for non-positional variation (foot L/R). */
  pan(v: number): StereoPannerNode | GainNode {
    if (typeof this.ctx.createStereoPanner === 'function') {
      const p = this.ctx.createStereoPanner();
      p.pan.value = Math.max(-1, Math.min(1, v));
      return p;
    }
    return this.gain(1);
  }

  /** Reverb send tap. Returns the send gain so it can be retired with the voice. */
  send(from: AudioNode, amount: number): GainNode {
    const g = this.gain(amount);
    from.connect(g);
    g.connect(this.verbIn);
    return g;
  }

  /* ---------------------------------------------------------------- */
  /* Voice budget & cleanup                                           */
  /* ---------------------------------------------------------------- */

  /** True when `group` has room for another voice. */
  budget(group: VoiceGroup, need = 1): boolean {
    return this.live[group] + need <= this.caps[group];
  }

  voices(group: VoiceGroup): number {
    return this.live[group];
  }

  /**
   * Hand a finished voice to the collector. `at` is the time the voice is
   * silent; nodes are disconnected shortly after that on the next frame.
   */
  retire(nodes: AudioNode[], at: number, group: VoiceGroup = 'sfx'): void {
    this.live[group]++;
    this.retired.push({ nodes, at: at + 0.03, group });
  }

  /** Start and auto-stop a scheduled source that belongs to a retiring voice. */
  fire(src: AudioScheduledSourceNode, start: number, stop: number, offset?: number): void {
    if (offset !== undefined && 'buffer' in src) {
      (src as AudioBufferSourceNode).start(start, offset);
    } else {
      src.start(start);
    }
    try {
      src.stop(stop);
    } catch {
      /* already stopped */
    }
  }

  /** Called once a frame. Disconnects everything whose tail has elapsed. */
  gc(): void {
    if (this.retired.length === 0) return;
    const t = this.ctx.currentTime;
    let w = 0;
    for (let i = 0; i < this.retired.length; i++) {
      const r = this.retired[i]!;
      if (r.at <= t) {
        for (const n of r.nodes) {
          try {
            n.disconnect();
          } catch {
            /* ignore */
          }
        }
        this.live[r.group] = Math.max(0, this.live[r.group] - 1);
      } else {
        this.retired[w++] = r;
      }
    }
    this.retired.length = w;
  }

  /** Register a long-lived node/source so `dispose` can tear it down. */
  keep(...nodes: AudioNode[]): void {
    for (const n of nodes) {
      this.persistent.push(n);
      if ('start' in n && typeof (n as AudioScheduledSourceNode).start === 'function') {
        this.sources.push(n as AudioScheduledSourceNode);
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Output & listener                                                */
  /* ---------------------------------------------------------------- */

  /**
   * Master level with a short fade.
   *
   * Linear on purpose: after `setMuted(true)` the gain is sitting at exactly 0,
   * and an exponential ramp cannot start from zero — it would hold silence and
   * then jump, i.e. a click on every unmute. A 50 ms linear fade is inaudible.
   */
  setOutput(v: number, ramp = 0.05): void {
    const t = this.ctx.currentTime;
    const g = this.master.gain;
    g.cancelScheduledValues(t);
    g.setValueAtTime(Math.max(0, g.value), t);
    g.linearRampToValueAtTime(Math.max(0, v), t + Math.max(0.005, ramp));
  }

  setListener(
    px: number,
    py: number,
    pz: number,
    fx: number,
    fy: number,
    fz: number,
    ux: number,
    uy: number,
    uz: number,
  ): void {
    const l = this.ctx.listener;
    const t = this.ctx.currentTime + 0.04;
    if (l.positionX) {
      l.positionX.linearRampToValueAtTime(px, t);
      l.positionY.linearRampToValueAtTime(py, t);
      l.positionZ.linearRampToValueAtTime(pz, t);
      l.forwardX.linearRampToValueAtTime(fx, t);
      l.forwardY.linearRampToValueAtTime(fy, t);
      l.forwardZ.linearRampToValueAtTime(fz, t);
      l.upX.linearRampToValueAtTime(ux, t);
      l.upY.linearRampToValueAtTime(uy, t);
      l.upZ.linearRampToValueAtTime(uz, t);
    } else {
      const legacy = l as unknown as {
        setPosition(x: number, y: number, z: number): void;
        setOrientation(x: number, y: number, z: number, ux: number, uy: number, uz: number): void;
      };
      legacy.setPosition(px, py, pz);
      legacy.setOrientation(fx, fy, fz, ux, uy, uz);
    }
  }

  dispose(): void {
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* ignore */
      }
    }
    this.gcAll();
    for (const n of this.persistent) {
      try {
        n.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.persistent.length = 0;
    this.sources.length = 0;
  }

  private gcAll(): void {
    for (const r of this.retired) {
      for (const n of r.nodes) {
        try {
          n.disconnect();
        } catch {
          /* ignore */
        }
      }
    }
    this.retired.length = 0;
    this.live = { sfx: 0, music: 0, amb: 0 };
  }
}
