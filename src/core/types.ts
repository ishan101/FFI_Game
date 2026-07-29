/**
 * CONTRACTS
 * =========
 * This file is the single coordination artifact for the whole codebase.
 * Every subsystem implements one of the Service interfaces below and registers
 * itself into the ServiceRegistry under its declared key. Nothing imports a
 * concrete subsystem except `main.ts`; everything else talks through these
 * interfaces. This keeps subsystems independently editable.
 *
 * DO NOT change an interface without updating every implementor.
 */

import type * as THREE from 'three';

/* ------------------------------------------------------------------ */
/* Quality                                                             */
/* ------------------------------------------------------------------ */

export type QualityTier = 'mobile' | 'high' | 'ultra';

export interface QualitySettings {
  tier: QualityTier;
  /** Device pixel ratio cap. */
  dpr: number;
  /** Shadow atlas resolution per cascade. */
  shadowMapSize: number;
  shadowCascades: number;
  shadowSoftness: number;
  /** Terrain heightfield resolution (verts per side of the active tile). */
  terrainSegments: number;
  /** Number of terrain LOD rings. */
  terrainLodRings: number;
  ssao: boolean;
  ssaoSamples: number;
  bloom: boolean;
  dof: boolean;
  motionBlur: boolean;
  godRays: boolean;
  volumetricSteps: number;
  /** Temporal anti-aliasing; falls back to FXAA when false. */
  taa: boolean;
  /** Hardware MSAA samples on the main render target. */
  msaa: number;
  snowParticles: number;
  /** Verlet solver iterations for the flag cloth. */
  clothIterations: number;
  clothResolution: number;
  anisotropy: number;
  /** Screen-space contact refinement on snow (parallax occlusion). */
  parallaxSnow: boolean;
  /** Render reflections on ice surfaces. */
  iceReflections: boolean;
}

/* ------------------------------------------------------------------ */
/* Events                                                             */
/* ------------------------------------------------------------------ */

export type SurfaceKind = 'snow' | 'deepsnow' | 'rock' | 'ice' | 'wood' | 'metal';

export interface GameEvents {
  'game:started': void;
  'game:ready': void;
  /** Player reached a checkpoint (0-indexed). */
  'checkpoint:reached': { index: number };
  /** A quiz has been armed and the HUD should show the question. */
  'quiz:show': { checkpoint: number; question: string; answers: string[] };
  'quiz:hide': void;
  'quiz:answered': { checkpoint: number; answerIndex: number; correct: boolean };
  'player:jump': void;
  'player:land': { surface: SurfaceKind; impact: number };
  'player:footstep': { surface: SurfaceKind; foot: 'l' | 'r' };
  'player:died': { reason: 'wrong-answer' | 'fall' };
  'player:respawned': { checkpoint: number };
  'climb:started': void;
  'flag:hoisting': void;
  'flag:hoisted': void;
  'game:completed': void;
  'quality:changed': { tier: QualityTier };
}

export interface EventBus {
  on<K extends keyof GameEvents>(k: K, fn: (p: GameEvents[K]) => void): () => void;
  once<K extends keyof GameEvents>(k: K, fn: (p: GameEvents[K]) => void): () => void;
  off<K extends keyof GameEvents>(k: K, fn: (p: GameEvents[K]) => void): void;
  emit<K extends keyof GameEvents>(k: K, p: GameEvents[K]): void;
}

/* ------------------------------------------------------------------ */
/* Input                                                              */
/* ------------------------------------------------------------------ */

export interface InputState {
  /** Normalised movement intent in camera space, length <= 1. */
  moveX: number;
  moveY: number;
  /** Camera orbit delta consumed each frame. */
  lookX: number;
  lookY: number;
  jump: boolean;
  jumpPressed: boolean;
  sprint: boolean;
  interact: boolean;
  interactPressed: boolean;
  anyPressed: boolean;
  isTouch: boolean;
}

/* ------------------------------------------------------------------ */
/* Core context                                                       */
/* ------------------------------------------------------------------ */

export interface TimeState {
  /** Seconds since start (scaled). */
  elapsed: number;
  /** Last frame delta in seconds, clamped. */
  dt: number;
  /** Unscaled delta. */
  rawDt: number;
  frame: number;
  /** Global time multiplier, used for death slow-mo etc. */
  scale: number;
}

export interface ServiceRegistry {
  set<K extends keyof Services>(k: K, v: Services[K]): void;
  get<K extends keyof Services>(k: K): Services[K] | undefined;
  /** Throws when the service is absent. Use in update loops after init. */
  need<K extends keyof Services>(k: K): Services[K];
}

export interface GameContext {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  quality: QualitySettings;
  input: InputState;
  events: EventBus;
  time: TimeState;
  services: ServiceRegistry;
  /** Viewport in CSS pixels. */
  size: { width: number; height: number };
  flags: {
    /** Deterministic capture mode: no rAF, fixed dt, effects settle instantly. */
    capture: boolean;
    debug: boolean;
    /** Reduced motion / no camera shake. */
    reducedMotion: boolean;
  };
}

/**
 * A System is a unit of simulation or rendering owned by the Engine.
 * Systems update in registration order; `order` breaks ties for late-stage
 * work such as post-processing.
 */
export interface System {
  readonly name: string;
  /** Lower runs earlier. Default 0. Post-processing uses 1000. */
  readonly order?: number;
  init?(ctx: GameContext): void | Promise<void>;
  /** Fixed-timestep simulation, called 0..n times per frame at 1/60s. */
  fixedUpdate?(dt: number, ctx: GameContext): void;
  /** Variable-rate update for visuals, called once per frame. */
  update?(dt: number, ctx: GameContext): void;
  resize?(width: number, height: number, ctx: GameContext): void;
  /** Rebuild GPU resources after a quality tier change. */
  applyQuality?(q: QualitySettings, ctx: GameContext): void;
  dispose?(): void;
}

/* ------------------------------------------------------------------ */
/* Service interfaces                                                 */
/* ------------------------------------------------------------------ */

export interface TerrainService {
  /** World-space surface height at (x,z). Must be cheap; called per-frame. */
  height(x: number, z: number): number;
  /** Writes the surface normal at (x,z) into `out`. */
  normal(x: number, z: number, out: THREE.Vector3): THREE.Vector3;
  /** Material under the feet, drives footstep audio and particles. */
  surface(x: number, z: number): SurfaceKind;
  /** Deform snow at a point (footprint / landing crater). */
  deform?(x: number, z: number, radius: number, depth: number): void;
  /** Extent of the playable heightfield, used to clamp the camera. */
  readonly bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
}

export interface SkyService {
  /** Unit vector pointing *towards* the sun. */
  readonly sunDirection: THREE.Vector3;
  readonly sunColor: THREE.Color;
  /** 0..1 through the authored day arc. */
  setTimeOfDay(t: number): void;
  /** Used by god-rays to place the screen-space light source. */
  sunScreenPosition(camera: THREE.PerspectiveCamera, out: THREE.Vector2): boolean;
}

export interface PostFXService {
  /** Renders scene -> screen. Engine delegates all drawing here. */
  render(dt: number): void;
  /** Focus distance for depth of field, in world units. */
  setFocus(distance: number, immediate?: boolean): void;
  /** Additive screen flash 0..1, used for death and hoist moments. */
  flash(amount: number, color?: THREE.ColorRepresentation): void;
  /** Radial blur / vignette punch for impacts. */
  impulse(amount: number): void;
  setExposure(v: number): void;
}

export interface AudioService {
  /** Must be called from a user gesture on mobile. */
  unlock(): Promise<void>;
  readonly unlocked: boolean;
  play(id: SoundId, opts?: { volume?: number; rate?: number; position?: THREE.Vector3 }): void;
  /** Continuous wind/ambience intensity 0..1. */
  setWind(intensity: number): void;
  music(track: 'explore' | 'tension' | 'victory' | 'none', fade?: number): void;
  setMasterVolume(v: number): void;
  setMuted(m: boolean): void;
  readonly muted: boolean;
  /** Attach the 3D listener to the camera each frame. */
  updateListener(camera: THREE.Camera): void;
}

export type SoundId =
  | 'step-snow' | 'step-deepsnow' | 'step-rock' | 'step-ice' | 'step-wood' | 'step-metal'
  | 'jump' | 'land-soft' | 'land-hard'
  | 'answer-correct' | 'answer-wrong'
  | 'checkpoint' | 'death' | 'respawn'
  | 'climb' | 'rope' | 'flag-raise' | 'wind-gust' | 'ui-click' | 'ui-hover' | 'victory';

export type PlayerState =
  | 'idle' | 'walk' | 'run' | 'jump' | 'fall' | 'land'
  | 'climb' | 'hoist' | 'dead' | 'celebrate' | 'cinematic';

export interface PlayerService {
  readonly object: THREE.Object3D;
  readonly position: THREE.Vector3;
  readonly velocity: THREE.Vector3;
  readonly state: PlayerState;
  readonly grounded: boolean;
  /** Horizontal speed normalised against run speed, drives animation blend. */
  readonly gait: number;
  /** Facing angle in radians. */
  readonly yaw: number;
  teleport(p: THREE.Vector3, yaw?: number): void;
  setControlEnabled(enabled: boolean): void;
  setState(s: PlayerState): void;
  kill(reason: 'wrong-answer' | 'fall'): void;
  /** Registered colliders the capsule resolves against. */
  /**
   * Read-only view of the registered colliders. The camera rig needs this: its
   * boom used to sample only the terrain height, so it would happily push the
   * lens inside a solid gameplay object (a play-test ended up *inside* a
   * checkpoint sign, filling the screen with blown-up letters).
   */
  readonly colliders: readonly BoxCollider[];
  addCollider(c: BoxCollider): void;
  removeCollider(c: BoxCollider): void;
}

/** Axis-aligned box collider in world space. */
export interface BoxCollider {
  min: THREE.Vector3;
  max: THREE.Vector3;
  surface: SurfaceKind;
  /** Optional tag so gameplay can react to a landing. */
  tag?: string;
  /** When set, standing on this collider triggers the callback once. */
  onLand?: (player: PlayerService) => void;
  enabled: boolean;
}

export interface CharacterService {
  readonly root: THREE.Object3D;
  /** Bone the flag staff is parented to. */
  readonly flagHand: THREE.Object3D;
  /** Drive the animation state machine. */
  setPose(state: PlayerState, gait: number, dt: number): void;
  /** 0..1 climb cycle phase for the flagpole sequence. */
  setClimbPhase(p: number): void;
  /** Raise/lower the arm that hoists the flag, 0..1. */
  setHoistPhase(p: number): void;
}

export interface FlagService {
  readonly object: THREE.Object3D;
  /** Detach from the hand and attach to a pole, animating up to the top. */
  attachToPole(pole: THREE.Object3D, topLocalY: number): void;
  /** 0..1 along the pole. */
  setHoistProgress(p: number): void;
  setWind(dir: THREE.Vector3, strength: number): void;
  /** Pin the staff to a transform each frame (the hand). */
  followHand(hand: THREE.Object3D): void;
}

export interface QuizQuestion {
  question: string;
  answers: string[];
  correctIndex: number;
  /** Shown after answering, for education. */
  explanation: string;
}

export interface GameDirectorService {
  readonly checkpointIndex: number;
  readonly totalCheckpoints: number;
  readonly deaths: number;
  readonly completed: boolean;
  readonly currentQuestion: QuizQuestion | null;
  respawn(): void;
  restart(): void;
  /** Spawn transform for a checkpoint. */
  spawnPoint(index: number): { position: THREE.Vector3; yaw: number };
  /**
   * Where the player has to get to next: the nearest crossing point ahead of
   * them, or the flagpole once the quiz is done. The HUD turns this into an
   * on-screen marker, which is the only cue that works when the player is stood
   * somewhere the world cues cannot reach — 20 m along a wall from its nearest
   * opening, for instance, which is how "checkpoint 4 is just a big wall"
   * happens.
   */
  objective(from: THREE.Vector3): { position: THREE.Vector3; label: string } | null;
}

export interface HUDService {
  showQuestion(q: QuizQuestion, checkpoint: number, total: number): void;
  hideQuestion(): void;
  setProgress(checkpoint: number, total: number): void;
  toast(text: string, ms?: number): void;
  /** Full-screen state screens. */
  screen(s: 'none' | 'title' | 'loading' | 'dead' | 'victory', data?: Record<string, unknown>): void;
  setLoadingProgress(p: number, label?: string): void;
  banner(text: string, sub?: string, ms?: number): void;
}

export interface WeatherService {
  setIntensity(v: number): void;
  readonly windDirection: THREE.Vector3;
  readonly windStrength: number;
  /** Kick a burst of snow at a world point (footfall, landing). */
  burst(at: THREE.Vector3, amount: number): void;
}

export interface CameraRigService {
  /** Follow target with spring damping. */
  setTarget(o: THREE.Object3D | null): void;
  /** Cinematic framing used for the title and the finale. */
  playShot(name: 'title' | 'checkpoint' | 'death' | 'hoist' | 'victory', duration?: number): void;
  shake(amount: number, duration?: number): void;
  /** Hard-set a named debug/capture pose. */
  setPose(pos: THREE.Vector3, lookAt: THREE.Vector3): void;
  /** Snap the rig back behind the character from any state. The touch HUD's
   *  "FIND ME" button, and the only guaranteed recovery a phone player has if the
   *  camera ends up somewhere they cannot swipe their way out of. */
  recentre(): void;
  readonly cinematic: boolean;
}

export interface Services {
  terrain: TerrainService;
  sky: SkyService;
  postfx: PostFXService;
  audio: AudioService;
  player: PlayerService;
  character: CharacterService;
  flag: FlagService;
  director: GameDirectorService;
  hud: HUDService;
  weather: WeatherService;
  cameraRig: CameraRigService;
}
