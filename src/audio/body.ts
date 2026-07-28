import type { SurfaceKind } from '../core/types';
import type { AudioEngine, Vec3Like } from './AudioEngine';
import { clamp, expRamp, perc, perc2, rand, swell } from './dsp';
import type { Footsteps } from './footsteps';

/**
 * BODY / MOVEMENT
 * ===============
 * The player's own noises: effort breaths, breathing that tightens with
 * exertion and altitude, jacket rustle, and landings whose weight is a function
 * of impact. These are the sounds that make the character feel physically
 * present rather than a camera sliding over a mesh.
 *
 * The voice is a child's: higher fundamental (280–420 Hz), formants placed
 * high (a small vocal tract), and the noise component always dominates the
 * tone component so it reads as breath, never as singing.
 */

export interface BreathOpts {
  /** 'in' rises in pitch, 'out' falls. */
  phase: 'in' | 'out';
  dur?: number;
  gain?: number;
  /** 0..1 — adds voiced tone and pushes the noise band up (strain). */
  effort?: number;
  /** Child vocal fundamental for the voiced component. */
  pitch?: number;
  pos?: Vec3Like;
}

/** One breath. Filtered-noise sweep with optional voiced core and formants. */
export function breath(e: AudioEngine, dest: AudioNode, o: BreathOpts): number {
  if (!e.budget('sfx')) return e.now;
  const t = e.now + 0.005;
  const nodes: AudioNode[] = [];
  const effort = clamp(o.effort ?? 0, 0, 1);
  const dur = o.dur ?? (o.phase === 'in' ? 0.42 : 0.36);
  // Noise through a Q~1 band keeps only a few percent of its power, hence the
  // apparently large gain: a breath at 0.4 here lands near -32 dBFS RMS.
  const gain = (o.gain ?? 0.4) * (0.7 + effort * 0.7);

  let head: AudioNode = dest;
  const panner = e.panner(o.pos);
  if (panner) {
    panner.connect(dest);
    nodes.push(panner);
    head = panner;
  }

  const out = e.gain(0);
  out.connect(head);
  nodes.push(out);
  nodes.push(e.send(out, 0.16));

  const atk = o.phase === 'in' ? dur * 0.55 : dur * 0.16;
  const stop = swell(out.gain, t, gain, atk, dur * 0.12, dur * 0.7);

  const span = stop - t;
  const src = e.noise('white', span > 1.2);
  const bp = e.filter('bandpass', 700, 0.85 + effort * 0.5);
  const f0 = o.phase === 'in' ? 480 + effort * 260 : 1250 + effort * 700;
  const f1 = o.phase === 'in' ? 1350 + effort * 900 : 460 + effort * 180;
  bp.frequency.setValueAtTime(f0, t);
  expRamp(bp.frequency, f1, t + dur * 0.9);
  src.playbackRate.value = rand(0.94, 1.08);
  src.connect(bp).connect(out);
  nodes.push(src, bp);
  e.noiseStart(src, t, stop);

  // Upper formant: a small child-sized resonance, only worth it off-mobile.
  if (!e.mobile) {
    const fm = e.filter('bandpass', rand(1750, 2150), 2.4);
    const fg = e.gain(0.5);
    src.connect(fm).connect(fg).connect(out);
    nodes.push(fm, fg);
  }

  // Voiced core appears only when the effort is real (a grunt, not a sigh).
  if (effort > 0.35) {
    const p = o.pitch ?? rand(320, 400);
    const osc = e.osc('triangle', p);
    const lp = e.filter('lowpass', 1500, 1);
    const g = e.gain(0);
    osc.frequency.setValueAtTime(p, t);
    expRamp(osc.frequency, p * (o.phase === 'in' ? 1.1 : 0.82), t + dur * 0.8);
    const s = perc2(g.gain, t, gain * 0.42 * effort, 0.02, dur * 0.35, 0.45, dur * 0.5);
    osc.connect(lp).connect(g).connect(out);
    nodes.push(osc, lp, g);
    e.fire(osc, t, s);
  }

  e.retire(nodes, stop, 'sfx');
  return stop;
}

/** Jacket / gear rustle. Two or three short bursts, never a single hiss. */
export function cloth(e: AudioEngine, dest: AudioNode, gain = 0.28, pos?: Vec3Like): void {
  if (!e.budget('sfx')) return;
  const t = e.now + 0.005;
  const nodes: AudioNode[] = [];

  let head: AudioNode = dest;
  const panner = e.panner(pos);
  if (panner) {
    panner.connect(dest);
    nodes.push(panner);
    head = panner;
  }

  const bursts = e.mobile ? 2 : 2 + ((Math.random() * 2) | 0);
  let end = t;
  for (let i = 0; i < bursts; i++) {
    const at = t + i * rand(0.035, 0.085);
    const src = e.noise('white');
    src.playbackRate.value = rand(0.85, 1.25);
    const bp = e.filter('bandpass', rand(1700, 3600), rand(0.6, 1.5));
    const g = e.gain(0);
    const s = perc(g.gain, at, gain * rand(0.5, 1) * (1 - i * 0.22), 0.007, rand(0.05, 0.13));
    src.connect(bp).connect(g).connect(head);
    nodes.push(src, bp, g);
    e.noiseStart(src, at, s);
    end = Math.max(end, s);
  }
  e.retire(nodes, end, 'sfx');
}

/** Jump: a child's effort breath plus gear rustle and a small push-off scuff. */
export function jump(e: AudioEngine, steps: Footsteps, surface: SurfaceKind, pos?: Vec3Like): void {
  breath(e, e.sfxBus, {
    phase: 'out',
    dur: 0.2,
    gain: 0.55,
    effort: rand(0.62, 0.9),
    pitch: rand(330, 410),
    pos,
  });
  cloth(e, e.sfxBus, 0.3, pos);
  // Push-off: the same material as the ground, quieter and pitched up.
  steps.step(surface, Math.random() < 0.5 ? 'l' : 'r', 0.5, pos, 1.14);
}

/**
 * Landing. `impact` 0..1 from the player controller.
 * Soft landings are compression (material only, no body); hard landings add a
 * sub thud, a bright crunch, a knee-flex rustle and an involuntary grunt.
 */
export function land(
  e: AudioEngine,
  steps: Footsteps,
  surface: SurfaceKind,
  impact: number,
  pos?: Vec3Like,
): void {
  const i = clamp(impact, 0, 1);
  const soft = surface === 'snow' || surface === 'deepsnow';
  const t = e.now + 0.005;

  // Material displacement, weightier and slower than a walking step.
  steps.step(surface, 'l', 0.75 + i * 0.7, pos, 0.82 - i * 0.06);
  if (i > 0.45 && !e.mobile) {
    // Second layer, 25 ms later and brighter: the crust breaking after the
    // initial compression. Two staggered layers is what sells real weight.
    const kind: SurfaceKind = soft ? 'snow' : surface;
    steps.step(kind, 'r', 0.4 + i * 0.4, pos, 1.05, 0.025);
  }

  /* --- sub thud (the body arriving) ---------------------------- */
  if (e.budget('sfx')) {
    const nodes: AudioNode[] = [];
    let head: AudioNode = e.sfxBus;
    const panner = e.panner(pos);
    if (panner) {
      panner.connect(e.sfxBus);
      nodes.push(panner);
      head = panner;
    }
    const out = e.gain(0);
    const lp = e.filter('lowpass', soft ? 170 : 260, 1.1);
    lp.connect(out);
    out.connect(head);
    nodes.push(out, lp);
    nodes.push(e.send(out, 0.12));

    const f = (soft ? 74 : 88) * rand(0.94, 1.07);
    const osc = e.osc('sine', f);
    osc.frequency.setValueAtTime(f, t);
    expRamp(osc.frequency, f * 0.62, t + 0.16 + i * 0.12);
    const level = (soft ? 0.2 : 0.3) * (0.35 + i * 0.9);
    const stop = perc2(out.gain, t, level, 0.004, 0.055, 0.4, 0.18 + i * 0.2);
    osc.connect(lp);
    nodes.push(osc);
    e.fire(osc, t, stop);
    e.retire(nodes, stop, 'sfx');
  }

  cloth(e, e.sfxBus, 0.2 + i * 0.35, pos);

  /* --- effort on a heavy landing ------------------------------- */
  if (i > 0.55) {
    breath(e, e.sfxBus, {
      phase: 'out',
      dur: 0.26,
      gain: 0.4 + i * 0.35,
      effort: 0.5 + i * 0.45,
      pitch: rand(290, 350),
      pos,
    });
  }

  /* --- gear rattle on hard non-snow landings ------------------- */
  if (i > 0.6 && !soft && !e.mobile && e.budget('sfx')) {
    const nodes: AudioNode[] = [];
    const out = e.gain(1);
    out.connect(e.sfxBus);
    nodes.push(out);
    let end = t;
    const clicks = 2 + ((Math.random() * 2) | 0);
    for (let k = 0; k < clicks; k++) {
      const at = t + 0.02 + k * rand(0.03, 0.07);
      const osc = e.osc('sine', rand(1600, 3400));
      const g = e.gain(0);
      const s = perc(g.gain, at, 0.03 * i, 0.001, rand(0.03, 0.08));
      osc.connect(g).connect(out);
      nodes.push(osc, g);
      e.fire(osc, at, s);
      end = Math.max(end, s);
    }
    e.retire(nodes, end, 'sfx');
  }
}

/**
 * Breathing loop driver. Called every frame; decides when the next breath is
 * due from exertion (gait) and altitude (thin air = faster, shallower, more
 * audible). Returns the updated countdown.
 */
export class Breathing {
  private next = 2.5;
  private phase: 'in' | 'out' = 'in';

  /**
   * @param exertion 0..1 movement effort
   * @param altitude 0..1 normalised height above the start
   */
  update(e: AudioEngine, dt: number, exertion: number, altitude: number, pos?: Vec3Like): void {
    this.next -= dt;
    if (this.next > 0) return;
    const ex = clamp(exertion, 0, 1);
    const alt = clamp(altitude, 0, 1);
    // Idle at sea level: a breath every ~4.4 s. Sprinting high up: every ~0.9 s.
    const period = 4.4 - ex * 2.6 - alt * 1.1;
    const jitter = rand(0.85, 1.15);
    this.next = Math.max(0.55, period * 0.5 * jitter);
    const strain = clamp(ex * 0.7 + alt * 0.55, 0, 1);
    breath(e, e.sfxBus, {
      phase: this.phase,
      dur: this.phase === 'in' ? 0.5 - ex * 0.18 : 0.42 - ex * 0.14,
      gain: 0.2 + strain * 0.3,
      effort: strain * 0.55,
      pos,
    });
    this.phase = this.phase === 'in' ? 'out' : 'in';
  }

  /** Force the next breath to land soon (used after a death/respawn beat). */
  reset(delay = 1.2): void {
    this.next = delay;
    this.phase = 'in';
  }
}
