import type { AudioEngine } from './AudioEngine';
import { clamp, expRamp, perc, perc2, rand, swell } from './dsp';

/**
 * AMBIENCE — the high-altitude wind bed.
 * ======================================
 * This is the layer the whole world sits on, so it gets the most care.
 *
 * It is built as one continuous bed plus two event generators:
 *
 *   BED (always running, zero allocations after start)
 *     · rumble   — brown noise under ~200 Hz: the pressure of moving air.
 *     · body     — pink noise through a bandpass whose centre wanders between
 *                  ~230 and ~800 Hz on two incommensurate LFOs. The wander is
 *                  what stops it reading as "hiss".
 *     · whistle  — a high, narrow resonance (Q 7–13) sweeping 1.1–3.6 kHz. This
 *                  is the ridge-line whistle; it is the single most convincing
 *                  cue for "exposed, high, and cold".
 *     · width    — the two whistle bands are panned in opposition and drift, so
 *                  air appears to move *around* the listener.
 *
 *   GUSTS — a swell every few seconds, panning across the stereo field, with its
 *     own whistle harmonic. Frequency and rate follow wind intensity.
 *
 *   GROANS — rare, very low, heavily reverberated ice/rock stress. Sparse on
 *     purpose: one every 20–50 s reads as "the mountain is alive", any more
 *     reads as a sound effect.
 */
export class Ambience {
  private readonly e: AudioEngine;
  private started = false;

  private bedGain!: GainNode;
  private rumbleGain!: GainNode;
  private bodyGain!: GainNode;
  private whistleGain!: GainNode;
  private bodyFilter!: BiquadFilterNode;
  private whistleFilter!: BiquadFilterNode;
  private whistle2Filter: BiquadFilterNode | null = null;

  /** Smoothed 0..1 wind intensity. */
  private intensity = 0.45;
  /** Last intensity actually pushed into the graph. */
  private applied = -1;
  private gustIn = 4;
  private groanIn = 26;
  private flapIn = 0;
  private flagLevel = 0;

  constructor(e: AudioEngine) {
    this.e = e;
  }

  /* ---------------------------------------------------------------- */

  start(): void {
    if (this.started) return;
    this.started = true;
    const e = this.e;

    this.bedGain = e.gain(0);
    this.bedGain.connect(e.ambBus);
    // A little reverb on the bed glues it to the cliffs without smearing it.
    const bedSend = e.gain(0.12);
    this.bedGain.connect(bedSend);
    bedSend.connect(e.verbIn);
    e.keep(this.bedGain, bedSend);

    /* --- rumble ------------------------------------------------- */
    // Branch gains compensate for how little of a noise source survives a
    // narrow filter: a Q=9 bandpass passes ~1/6 octave, so the whistle needs an
    // order of magnitude more gain than the near-unfiltered rumble to sit at a
    // comparable level. These numbers come from the noise RMS per band, not taste.
    const brown = e.noise('brown', true);
    const rlp = e.filter('lowpass', 190, 0.8);
    this.rumbleGain = e.gain(0.35);
    brown.connect(rlp).connect(this.rumbleGain).connect(this.bedGain);
    e.keep(brown, rlp, this.rumbleGain);
    brown.start();

    /* --- body --------------------------------------------------- */
    const pink = e.noise('pink', true);
    this.bodyFilter = e.filter('bandpass', 430, 1.05);
    this.bodyGain = e.gain(2.4);
    pink.connect(this.bodyFilter).connect(this.bodyGain).connect(this.bedGain);
    e.keep(pink, this.bodyFilter, this.bodyGain);
    pink.start(0, e.offset(e.pink, 0.5));

    // Two slow, mutually prime LFOs: the centre never repeats a pattern the ear
    // can latch onto.
    this.modulate(this.bodyFilter.frequency, [
      [0.043, 170],
      [0.109, 74],
    ]);

    /* --- whistle ------------------------------------------------- */
    const pink2 = e.noise('pink', true);
    this.whistleFilter = e.filter('bandpass', 2100, e.mobile ? 6 : 9);
    this.whistleGain = e.gain(1.6);
    const wpan = e.pan(-0.35);
    pink2
      .connect(this.whistleFilter)
      .connect(this.whistleGain)
      .connect(wpan)
      .connect(this.bedGain);
    e.keep(pink2, this.whistleFilter, this.whistleGain, wpan);
    pink2.start(0, e.offset(e.pink, 0.5));
    this.modulate(this.whistleFilter.frequency, [
      [0.071, 900],
      [0.017, 420],
    ]);

    /* --- second whistle for width (desktop only) ----------------- */
    if (!e.mobile) {
      const pink3 = e.noise('pink', true);
      this.whistle2Filter = e.filter('bandpass', 2900, 13);
      const g = e.gain(1.0);
      const pan = e.pan(0.45);
      pink3.connect(this.whistle2Filter).connect(g).connect(pan).connect(this.bedGain);
      e.keep(pink3, this.whistle2Filter, g, pan);
      pink3.start(0, e.offset(e.pink, 0.5));
      this.modulate(this.whistle2Filter.frequency, [
        [0.031, 1100],
        [0.13, 260],
      ]);
      // Slow drift of the stereo image.
      if ('pan' in pan) {
        const lfo = e.osc('sine', 0.023);
        const depth = e.gain(0.4);
        lfo.connect(depth).connect((pan as StereoPannerNode).pan);
        e.keep(lfo, depth);
        lfo.start();
      }
    }

    this.applied = 0.4;
    this.applyIntensity(0.4);
  }

  /** Attach a set of [rateHz, depth] sine LFOs to an AudioParam. */
  private modulate(param: AudioParam, lfos: Array<[number, number]>): void {
    const e = this.e;
    for (const [rate, depth] of lfos) {
      const osc = e.osc('sine', rate);
      const g = e.gain(depth);
      osc.connect(g).connect(param);
      e.keep(osc, g);
      // Random phase offset so the layers do not start aligned.
      osc.start(e.ctx.currentTime + Math.random() * 0.05);
    }
  }

  /* ---------------------------------------------------------------- */

  /**
   * 0..1 target intensity, smoothed on the audio thread.
   * Called every frame, so it only re-issues automation when the value has
   * actually moved: seven `setTargetAtTime` calls per frame is pure waste, and
   * the audio-thread smoothing (tau 0.7 s) is what makes the change gradual.
   */
  setWind(v: number): void {
    const i = clamp(v, 0, 1);
    if (Math.abs(i - this.applied) < 0.02) {
      this.intensity = i;
      return;
    }
    this.intensity = i;
    this.applied = i;
    if (this.started) this.applyIntensity(i);
  }

  private applyIntensity(i: number): void {
    const e = this.e;
    const t = e.ctx.currentTime;
    const tau = 0.7;
    // Overall bed level. Deliberately generous: this is the floor of the mix and
    // the bus (0.55) plus the limiter keep it in check.
    this.bedGain.gain.setTargetAtTime(0.4 + i * 0.7, t, tau);
    // Loudness alone is not intensity: as the wind rises, energy moves upward,
    // the whistle sharpens and the rumble thickens.
    this.rumbleGain.gain.setTargetAtTime(0.28 + i * 0.35, t, tau);
    this.bodyGain.gain.setTargetAtTime(2.4 - i * 0.5, t, tau);
    this.whistleGain.gain.setTargetAtTime(0.6 + i * 3.0, t, tau);
    this.bodyFilter.frequency.setTargetAtTime(300 + i * 340, t, tau);
    this.whistleFilter.frequency.setTargetAtTime(1500 + i * 1500, t, tau);
    this.whistleFilter.Q.setTargetAtTime((this.e.mobile ? 5 : 7) + i * 6, t, tau);
    if (this.whistle2Filter) {
      this.whistle2Filter.frequency.setTargetAtTime(2300 + i * 1700, t, tau);
    }
  }

  /* ---------------------------------------------------------------- */

  update(dt: number): void {
    if (!this.started) return;
    const i = this.intensity;

    this.gustIn -= dt * (0.55 + i * 1.15);
    if (this.gustIn <= 0) {
      this.gustIn = rand(3.4, 9.5);
      this.gust();
    }

    this.groanIn -= dt;
    if (this.groanIn <= 0) {
      this.groanIn = rand(20, 52) * (this.e.mobile ? 1.6 : 1);
      this.groan();
    }

    if (this.flagLevel > 0) {
      this.flapIn -= dt;
      if (this.flapIn <= 0) {
        this.flapIn = rand(0.22, 0.85) / (0.45 + i);
        this.flap(this.flagLevel * (0.55 + i * 0.7));
      }
    }
  }

  /**
   * A gust: a broad swell that pans across the field, with a whistle harmonic
   * riding on top and a bandpass sweep so the air seems to accelerate.
   */
  gust(strength = 1): void {
    const e = this.e;
    if (!e.budget('amb', 2)) return;
    const t = e.now + 0.02;
    const i = this.intensity;
    const nodes: AudioNode[] = [];

    const rise = rand(0.9, 2.1);
    const fall = rand(1.6, 3.6);
    const hold = rand(0.15, 0.7);
    // A gust has to read over the bed, so it peaks around 3x the bed's mid band.
    const peak = (1.2 + i * 2.2) * strength;

    const out = e.gain(0);
    const pan = e.pan(rand(-0.8, 0.8));
    out.connect(pan).connect(e.ambBus);
    nodes.push(out, pan);
    nodes.push(e.send(out, 0.22));

    const stop = swell(out.gain, t, peak, rise, hold, fall);

    // Air sweeps past: the pan crosses the head over the life of the gust.
    if ('pan' in pan) {
      const p = (pan as StereoPannerNode).pan;
      const from = p.value;
      p.setValueAtTime(from, t);
      p.linearRampToValueAtTime(-from * rand(0.6, 1), stop);
    }

    const src = e.noise('pink', true);
    src.playbackRate.value = rand(0.88, 1.12);
    const bp = e.filter('bandpass', 320, 1.3);
    bp.frequency.setValueAtTime(rand(240, 380), t);
    expRamp(bp.frequency, rand(700, 1150), t + rise + hold);
    expRamp(bp.frequency, rand(260, 420), stop);
    src.connect(bp).connect(out);
    nodes.push(src, bp);
    e.noiseStart(src, t, stop);

    // Whistle harmonic: the reason a gust sounds cold rather than muffled.
    if (!e.mobile) {
      const wsrc = e.noise('pink', true);
      const wbp = e.filter('bandpass', 2400, 11);
      const wg = e.gain(0);
      wbp.frequency.setValueAtTime(rand(1700, 2300), t);
      expRamp(wbp.frequency, rand(2900, 4200), t + rise * 1.1);
      expRamp(wbp.frequency, rand(1500, 2100), stop);
      const ws = swell(wg.gain, t, peak * rand(0.5, 0.9), rise * 1.15, hold * 0.5, fall * 0.9);
      wsrc.connect(wbp).connect(wg).connect(out);
      nodes.push(wsrc, wbp, wg);
      e.noiseStart(wsrc, t, Math.max(ws, stop));
    }

    e.retire(nodes, stop + 0.1, 'amb');
  }

  /** Distant ice / rock stress: very low, slow, drenched in reverb. */
  private groan(): void {
    const e = this.e;
    if (!e.budget('amb', 2)) return;
    const t = e.now + 0.05;
    const nodes: AudioNode[] = [];

    const out = e.gain(0);
    const pan = e.pan(rand(-0.7, 0.7));
    out.connect(pan).connect(e.ambBus);
    nodes.push(out, pan);
    nodes.push(e.send(out, 0.7));

    const dur = rand(1.6, 3.4);
    const level = rand(0.04, 0.09);
    const stop = swell(out.gain, t, level, dur * 0.45, dur * 0.2, dur * 0.9);

    const f = rand(34, 68);
    const ratios = e.mobile ? [1, 1.5] : [1, 1.5, 2.34];
    for (let k = 0; k < ratios.length; k++) {
      const osc = e.osc(k === 0 ? 'sine' : 'triangle', f * ratios[k]!);
      const g = e.gain(k === 0 ? 1 : 0.3 / k);
      // Slow pitch drift: rock under load does not hold a steady tone.
      osc.frequency.setValueAtTime(f * ratios[k]!, t);
      osc.frequency.linearRampToValueAtTime(f * ratios[k]! * rand(0.9, 1.12), stop);
      osc.connect(g).connect(out);
      nodes.push(osc, g);
      e.fire(osc, t, stop);
    }

    // Stress crackle: a sparse, dark grit layer over the swell.
    const n = e.noise('brown', true);
    const lp = e.filter('lowpass', rand(240, 620), 1.4);
    const ng = e.gain(0);
    perc2(ng.gain, t + dur * 0.25, level * 1.4, dur * 0.3, dur * 0.3, 0.4, dur * 0.5);
    n.connect(lp).connect(ng).connect(out);
    nodes.push(n, lp, ng);
    e.noiseStart(n, t, stop);

    e.retire(nodes, stop + 0.1, 'amb');
  }

  /* ---------------------------------------------------------------- */

  /** Enable/disable the continuous flag-fabric layer (after the hoist). */
  setFlag(level: number): void {
    this.flagLevel = clamp(level, 0, 1);
    if (this.flagLevel > 0 && this.flapIn <= 0) this.flapIn = 0.2;
  }

  /** One snap of fabric. Also used by the flag-raise cue. */
  flap(level = 0.5, dest?: AudioNode): void {
    const e = this.e;
    if (!e.budget('amb')) return;
    const t = e.now + 0.01;
    const nodes: AudioNode[] = [];
    const out = e.gain(1);
    const pan = e.pan(rand(-0.4, 0.4));
    out.connect(pan).connect(dest ?? e.ambBus);
    nodes.push(out, pan);
    nodes.push(e.send(out, 0.3));

    // A snap is a fast noise transient through a mid resonance, plus a low
    // "whump" from the mass of the cloth.
    const src = e.noise('white');
    src.playbackRate.value = rand(0.8, 1.3);
    const bp = e.filter('bandpass', rand(900, 2600), rand(0.9, 1.8));
    const g = e.gain(0);
    const s = perc2(g.gain, t, 0.1 + level * 0.3, 0.0035, 0.03, 0.35, rand(0.06, 0.18));
    src.connect(bp).connect(g).connect(out);
    nodes.push(src, bp, g);
    e.noiseStart(src, t, s);

    let end = s;
    if (Math.random() < 0.55) {
      const f = rand(105, 190);
      const osc = e.osc('sine', f);
      const og = e.gain(0);
      expRamp(osc.frequency, f * 0.7, t + 0.12);
      const s2 = perc(og.gain, t, (0.05 + level * 0.1) * 0.8, 0.006, rand(0.08, 0.16));
      osc.connect(og).connect(out);
      nodes.push(osc, og);
      e.fire(osc, t, s2);
      end = Math.max(end, s2);
    }
    e.retire(nodes, end, 'amb');
  }
}
