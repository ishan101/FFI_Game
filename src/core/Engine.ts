import * as THREE from 'three';
import { createEventBus } from './EventBus';
import { Input } from './Input';
import { PerfGovernor, applyTier, createQuality, detectTier } from './Quality';
import type { GameContext, QualityTier, ServiceRegistry, Services, System } from './types';

const FIXED_DT = 1 / 60;
/** Never run more than this many physics steps in one frame, or a long stall
 *  (tab restore, breakpoint) turns into an unrecoverable simulation spiral. */
const MAX_SUBSTEPS = 5;

export interface EngineOptions {
  canvas: HTMLCanvasElement;
  /** Force a tier; otherwise auto-detected. */
  tier?: QualityTier;
  /** Deterministic mode for the screenshot harness. */
  capture?: boolean;
  debug?: boolean;
}

export class Engine {
  readonly ctx: GameContext;
  readonly input: Input;
  private systems: System[] = [];
  private accumulator = 0;
  private running = false;
  private rafId = 0;
  private lastTime = 0;
  private governor = new PerfGovernor();
  private resizeObserver?: ResizeObserver;
  private pendingResize = true;
  /** Systems whose init() has resolved. Only these receive resize/quality calls,
   *  so a system can size its GPU resources in init() without a null guard. */
  private initialised = new Set<System>();

  constructor(opts: EngineOptions) {
    const renderer = new THREE.WebGLRenderer({
      canvas: opts.canvas,
      antialias: false, // handled by the post stack (TAA/FXAA)
      alpha: false,
      powerPreference: 'high-performance',
      stencil: false,
      depth: true,
      // Required so the harness can read pixels after a frame completes.
      preserveDrawingBuffer: opts.capture === true,
    });

    renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Post stack does its own tonemapping; the base pass stays linear HDR.
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.shadowMap.enabled = true;
    // PCF, not VSM. In this version of three, PCF is a hardware-compare
    // sampler2DShadow with a 5-tap Vogel disk (20 filtered taps) whose width is
    // driven by shadow.radius — it holds a crisp contact shadow under a 1.4 m
    // character. VSM stores a depth *distribution* and its Chebyshev bound
    // light-bleeds badly on snow (bright, low-contrast, flat), which erases
    // exactly the small-object shadows this scene depends on.
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.shadowMap.autoUpdate = true;
    renderer.info.autoReset = false;

    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    const quality = createQuality(opts.tier ?? detectTier(), maxAniso);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(58, 1, 0.15, 6000);
    camera.position.set(0, 6, 12);

    const services = createRegistry();
    const prefersReduced =
      typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

    this.ctx = {
      renderer,
      scene,
      camera,
      quality,
      input: (this.input = new Input(opts.canvas)).state,
      events: createEventBus(),
      time: { elapsed: 0, dt: 0, rawDt: 0, frame: 0, scale: 1 },
      services,
      size: { width: 1, height: 1 },
      flags: {
        capture: opts.capture === true,
        debug: opts.debug === true,
        reducedMotion: prefersReduced,
      },
    };

    this.observeSize(opts.canvas);
    if (this.ctx.flags.capture) this.installCaptureHooks();
  }

  /* --------------------------------------------------------------- */

  add(...systems: System[]): this {
    this.systems.push(...systems);
    this.systems.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    return this;
  }

  async init(onProgress?: (p: number, label: string) => void): Promise<void> {
    // Establish the camera aspect and viewport before any system builds GPU
    // resources sized from ctx.size. Systems are not resized yet — see applySize.
    this.applySize();

    for (let i = 0; i < this.systems.length; i++) {
      const s = this.systems[i];
      onProgress?.(i / this.systems.length, s.name);
      await s.init?.(this.ctx);
      this.initialised.add(s);
      // Yield so the loading UI can paint between heavy generators.
      if (!this.ctx.flags.capture) await new Promise((r) => setTimeout(r, 0));
    }

    // Now that everything exists, give every system its real size once.
    this.applySize();
    onProgress?.(1, 'ready');
    this.ctx.events.emit('game:ready', undefined);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastTime = performance.now();
    if (!this.ctx.flags.capture) this.loop();
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.rafId);
  }

  setQuality(tier: QualityTier): void {
    const maxAniso = this.ctx.renderer.capabilities.getMaxAnisotropy();
    applyTier(this.ctx.quality, tier, maxAniso);
    this.pendingResize = true;
    for (const s of this.systems) {
      if (this.initialised.has(s)) s.applyQuality?.(this.ctx.quality, this.ctx);
    }
    this.ctx.events.emit('quality:changed', { tier });
  }

  /* --------------------------------------------------------------- */

  private loop = (): void => {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(this.loop);
    const now = performance.now();
    // Clamp so an alt-tab does not teleport the player through the level.
    const rawDt = Math.min(0.1, (now - this.lastTime) / 1000);
    this.lastTime = now;
    this.step(rawDt);

    if (this.governor.update(performance.now() - now, rawDt)) this.applySize();
  };

  /** One full frame: fixed-step simulation, then variable-rate visuals, then draw. */
  step(rawDt: number): void {
    const { time } = this.ctx;
    if (this.pendingResize) this.applySize();

    time.rawDt = rawDt;
    time.dt = rawDt * time.scale;
    time.elapsed += time.dt;
    time.frame++;

    this.input.beginFrame();

    this.accumulator += time.dt;
    let steps = 0;
    while (this.accumulator >= FIXED_DT && steps < MAX_SUBSTEPS) {
      for (const s of this.systems) s.fixedUpdate?.(FIXED_DT, this.ctx);
      this.accumulator -= FIXED_DT;
      steps++;
    }
    // Drop the backlog rather than accumulating unpayable debt.
    if (steps === MAX_SUBSTEPS) this.accumulator = 0;

    for (const s of this.systems) s.update?.(time.dt, this.ctx);

    this.input.endFrame();

    const post = this.ctx.services.get('postfx');
    this.ctx.renderer.info.reset();
    if (post) post.render(time.dt);
    else this.ctx.renderer.render(this.ctx.scene, this.ctx.camera);
  }

  /* --------------------------------------------------------------- */

  private observeSize(canvas: HTMLCanvasElement): void {
    const parent = canvas.parentElement ?? document.body;
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.pendingResize = true;
      });
      this.resizeObserver.observe(parent);
    }
    window.addEventListener('orientationchange', () => {
      this.pendingResize = true;
    });
  }

  private applySize(): void {
    this.pendingResize = false;
    const { renderer, camera, quality, size } = this.ctx;
    const canvas = renderer.domElement;
    const parent = canvas.parentElement;
    const width = Math.max(1, Math.floor(parent?.clientWidth || window.innerWidth));
    const height = Math.max(1, Math.floor(parent?.clientHeight || window.innerHeight));

    size.width = width;
    size.height = height;

    const dpr = Math.min(window.devicePixelRatio || 1, quality.dpr) * this.governor.scale;
    renderer.setPixelRatio(dpr);
    renderer.setSize(width, height, false);

    camera.aspect = width / height;
    // Widen the vertical FOV on portrait phones so the framing is not claustrophobic.
    // PORTRAIT DOES NOT GET A WIDER LENS. It used to take 68 degrees vertically on
    // the theory that a tall frame should show more — but `fov` is the VERTICAL
    // angle, so widening it shrinks everything in the frame while buying almost no
    // horizontal view (at aspect 0.45, 68 vertical is still only 34 horizontal). A
    // play-tester's verdict was simply "on mobile the character looks very small".
    // 60 keeps a generous vertical sweep for a mountain that is mostly up and down,
    // and CameraRigSystem pulls the boom in on narrow aspects to do the rest.
    camera.fov = camera.aspect < 1 ? 60 : 58;
    camera.updateProjectionMatrix();

    for (const s of this.systems) {
      if (this.initialised.has(s)) s.resize?.(width, height, this.ctx);
    }
  }

  /* --------------------------------------------------------------- */

  /**
   * Deterministic driver for the visual-regression harness. Advancing by a fixed
   * dt makes screenshots reproducible, which is the whole point: a critic loop
   * comparing frames is useless if the frames wobble between runs.
   */
  private installCaptureHooks(): void {
    const api = {
      ready: false,
      advance: (dt = FIXED_DT, steps = 1) => {
        for (let i = 0; i < steps; i++) this.step(dt);
      },
      /** Settle temporal effects (TAA history, cloth, springs) before a shot. */
      settle: (frames = 24, dt = FIXED_DT) => {
        for (let i = 0; i < frames; i++) this.step(dt);
      },
      setQuality: (tier: QualityTier) => this.setQuality(tier),
      ctx: this.ctx,
      services: this.ctx.services,
      /** Reach a concrete system by name, for shots that need internals. */
      system: (name: string) => this.systems.find((s) => s.name === name),
      /**
       * The Input instance, so a playtest can drive `setVirtualStick` directly.
       * Synthesised KeyboardEvents work too, but they go through the whole DOM
       * listener path; driving the stick is the same route the touch controls
       * use and removes that plumbing as a variable when a test disagrees with
       * what a human sees.
       */
      input: this.input,
      /** Shot snippets are authored against the three.js API. */
      THREE,
      /**
       * The adaptive-resolution governor, exposed so a harness can drive it with
       * synthetic frame times. Every scale change reallocates the post stack's
       * render targets and is visible on screen, so "does it ever hunt between two
       * scales" is a question worth being able to answer with a test rather than
       * with an argument — a play-tester reported a phone that started flickering
       * after a few seconds and never stopped.
       */
      governor: this.governor,
      stats: () => ({
        calls: this.ctx.renderer.info.render.calls,
        triangles: this.ctx.renderer.info.render.triangles,
        textures: this.ctx.renderer.info.memory.textures,
        geometries: this.ctx.renderer.info.memory.geometries,
        programs: this.ctx.renderer.info.programs?.length ?? 0,
      }),
    };
    (window as unknown as { __game: typeof api }).__game = api;
    this.ctx.events.once('game:ready', () => {
      api.ready = true;
    });
  }

  dispose(): void {
    this.stop();
    for (const s of this.systems) s.dispose?.();
    this.systems.length = 0;
    this.input.dispose();
    this.resizeObserver?.disconnect();
    this.ctx.renderer.dispose();
  }
}

function createRegistry(): ServiceRegistry {
  const map = new Map<keyof Services, Services[keyof Services]>();
  return {
    set(k, v) {
      map.set(k, v);
    },
    get(k) {
      return map.get(k) as Services[typeof k] | undefined;
    },
    need(k) {
      const v = map.get(k);
      if (!v) throw new Error(`[services] required service "${String(k)}" is not registered`);
      return v as Services[typeof k];
    },
  };
}
