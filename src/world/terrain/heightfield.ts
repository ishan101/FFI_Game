/**
 * THE HEIGHT FIELD
 * ================
 * The single source of truth for the shape of the mountain. Deliberately free of
 * any three.js import so it can be unit-tested / profiled in plain node, and so
 * it is obvious that nothing here touches GPU state.
 *
 * `terrainHeight()` is the contract behind `TerrainService.height()`: the player
 * capsule, every prop placement and every collider derive from it, and the
 * rendered mesh is this exact function sampled at its vertices. There is
 * deliberately NO vertex-shader displacement anywhere in the terrain pipeline —
 * that is the classic way this subsystem desynchronises from physics and makes
 * the player float or sink. All the sub-metre "detail" you see is shading
 * (normal perturbation), not geometry.
 *
 * Layout of the level, all of which the props system and gameplay rely on:
 *
 *     +z ......... start, lowest ground
 *      0 ......... spawn
 *    -70 ......... checkpoint 0 marker      \
 *    -96 ......... answer platforms          |  repeats every 150 units
 *   -220 ......... checkpoint 1 marker      /
 *   -520 ......... checkpoint 3 marker
 *   -546 ......... final answer platforms
 *   -556 ......... flagpole (FinaleSystem)
 *   -566 ......... summit cap centre
 */

import { Simplex, fbm2, ridged2, saturate, smoothstep, lerp } from '../../core/noise';

/* ------------------------------------------------------------------ */
/* Level layout constants                                             */
/* ------------------------------------------------------------------ */

/** Playable extent. Mirrors TerrainService.bounds. */
export const TERRAIN_BOUNDS = { minX: -400, maxX: 400, minZ: -700, maxZ: 200 } as const;

/** Must match DirectorSystem: FIRST_CHECKPOINT_Z = -70, CHECKPOINT_SPACING = 150. */
export const CHECKPOINT_Z = [-70, -220, -370, -520] as const;
/** DirectorSystem.ANSWER_OFFSET_Z — platforms sit this much further along -Z. */
export const ANSWER_OFFSET_Z = -26;

/** Centre of the summit plateau. FinaleSystem plants the flagpole at z = -556. */
export const SUMMIT_Z = -566;
/** Radius of the dead-flat summit cap. Must comfortably contain the flagpole,
 *  the final answer platforms (z = -546) and the victory camera orbit. */
export const SUMMIT_CAP_RADIUS = 30;

/**
 * Traversal corridor. Inside `CORRIDOR_FLAT` the surface is the walkable route
 * floor only — no massif relief at all — which is what guarantees the slope
 * limit the gameplay needs. Between FLAT and WILD the walls rise; past WILD the
 * terrain is fully dramatic.
 */
export const CORRIDOR_FLAT = 34;
export const CORRIDOR_WILD = 96;

/* ------------------------------------------------------------------ */
/* Noise                                                              */
/* ------------------------------------------------------------------ */

/** One fixed seed for the whole world. Never Math.random at generation time:
 *  the screenshot harness compares frames across reloads. */
export const TERRAIN_SEED = 20470815;
const N = new Simplex(TERRAIN_SEED);

/** Shared by the props system so scatter patterns match the terrain. */
export const terrainNoise = N;

/* ------------------------------------------------------------------ */
/* 1. Route profile — the climb                                       */
/* ------------------------------------------------------------------ */

/**
 * The route is authored as a slope schedule rather than a height curve, because
 * the thing we must control is the *gradient* (gameplay: "walkable, under ~20°")
 * not the absolute height. Each entry says "from this distance along the route,
 * the grade becomes s". Integrating a piecewise-constant grade with rounded
 * corners gives a C1 curve whose slope never exceeds the largest entry.
 *
 * u = -z, i.e. distance travelled along the route.
 * Flat benches sit on every checkpoint (so the quiz platforms are level) and the
 * ramps between them are the actual climbing.
 */
const ROUTE_SLOPES: ReadonlyArray<readonly [u: number, slope: number]> = [
  [-4000, 0.07], // approach behind the spawn falls away downhill
  [6, 0.16],
  [32, 0.03], //  bench 0 — checkpoint 0 (u=70) + platforms (u=96)
  [108, 0.32], // ramp 0
  [182, 0.03], // bench 1 — checkpoint 1 (u=220) + platforms (u=246)
  [258, 0.34], // ramp 1
  [332, 0.03], // bench 2 — checkpoint 2 (u=370) + platforms (u=396)
  [408, 0.36], // ramp 2 — the summit push, the steepest stretch
  [482, 0.03], // bench 3 — checkpoint 3 (u=520), platforms (u=546), pole (u=556)
  [578, -0.02], // over the top
  [700, -0.16], // the far side drops away, so the summit reads as a summit
  [1300, 0.0],
];
/** Corner rounding half-width, in route units. Large enough to kill the kinks,
 *  small enough that a bench stays flat where the platforms are. */
const ROUTE_CORNER = 10;
/** Height of the route at the spawn point. */
const ROUTE_BASE_Y = 16;

/** C1 smooth version of max(t, 0): the integral of a smoothed step. */
function softMaxZero(t: number, w: number): number {
  if (t <= -w) return 0;
  if (t >= w) return t;
  const s = t + w;
  return (s * s) / (4 * w);
}

function routeProfile(u: number): number {
  let y = 0;
  let prev = 0;
  for (let i = 0; i < ROUTE_SLOPES.length; i++) {
    const k = ROUTE_SLOPES[i];
    y += (k[1] - prev) * softMaxZero(u - k[0], ROUTE_CORNER);
    prev = k[1];
  }
  return y;
}

/** Anchor so that routeY(0) === ROUTE_BASE_Y regardless of the schedule above. */
const ROUTE_ZERO = routeProfile(0);

/** Height of the walkable route centreline at a given z. Monotonic to the summit. */
export function routeY(z: number): number {
  return ROUTE_BASE_Y + routeProfile(-z) - ROUTE_ZERO;
}

/** Flat plateau height at the summit cap. */
export const SUMMIT_Y = routeY(SUMMIT_Z) + 1.1;

/** Bench zones in route units — where the corridor must stay level. */
const BENCH_U: ReadonlyArray<readonly [number, number]> = [
  [30, 110],
  [180, 260],
  [330, 410],
  [480, 610],
];

/** 1 on a checkpoint bench, 0 mid-ramp. Used to pin the corridor straight and
 *  level exactly where gameplay geometry is placed. */
export function benchMask(u: number): number {
  let m = 0;
  for (let i = 0; i < BENCH_U.length; i++) {
    const a = BENCH_U[i][0];
    const b = BENCH_U[i][1];
    const v = smoothstep(a - 18, a + 8, u) * (1 - smoothstep(b - 8, b + 18, u));
    if (v > m) m = v;
  }
  return m;
}

/**
 * Lateral meander of the corridor centreline. A dead-straight trench for 800
 * units reads as a level-design artefact, so the gully wanders — but the
 * amplitude is pinched to zero on the benches so checkpoint markers, answer
 * platforms and the flagpole always sit at x ≈ 0 on level ground.
 *
 * Amplitude is capped at 4 units, which keeps the fully-flat band at
 * |x| < CORRIDOR_FLAT - 4 = 30 as the gameplay contract requires.
 */
export function routeCenterX(z: number): number {
  const m = N.noise2D(z * 0.0034, 17.3) * 3.1 + N.noise2D(z * 0.0092, 3.1) * 0.9;
  return m * (1 - benchMask(-z));
}

/* ------------------------------------------------------------------ */
/* 2. Corridor floor                                                  */
/* ------------------------------------------------------------------ */

function corridorFloor(x: number, z: number, d: number, bench: number): number {
  // Concave cross-section — a snow gully. Banking starts 9 units out so the
  // middle of the path (and the four answer platforms, which span |x| < 9) is
  // genuinely level.
  //
  // Both cross-slope and undulation are damped on the ramps: their gradients ADD
  // to the route grade, and on a 0.36 ramp there is no slope budget left. On the
  // benches the grade is ~0.03, so the full amount fits and the bench gets its
  // drifted, non-planar look. Numbers verified by the slope audit.
  const bowl = smoothstep(9, CORRIDOR_FLAT, d) * (1.5 + 2.1 * bench);
  const undul =
    fbm2(N, x * 0.019 + 40, z * 0.019 - 12, { octaves: 3 }) * (0.2 + 0.34 * bench);
  return routeY(z) + bowl + undul;
}

/* ------------------------------------------------------------------ */
/* 3. The massif                                                      */
/* ------------------------------------------------------------------ */

/**
 * Relief above the route floor. Always >= 0 — the corridor is the lowest thing
 * in its neighbourhood, so the player is always in a gully or on a ledge and
 * never on top of a dome.
 */
function relief(x: number, z: number): number {
  // Domain warp. Ridged multifractal on an unwarped domain betrays the simplex
  // lattice as 60°-aligned crest chains; warping the domain by a low-frequency
  // fbm bends those chains into believable, non-repeating ridge systems.
  const wq = 115;
  const wx = x + wq * fbm2(N, x * 0.00105 + 5.2, z * 0.00105 + 1.3, { octaves: 3 });
  const wz = z + wq * fbm2(N, x * 0.00105 + 1.7, z * 0.00105 + 9.2, { octaves: 3 });

  // Primary massif: ~800-unit wavelength crests. The pow() sharpens the peaks
  // and pushes the valleys down, which is what separates "mountain" from "dune".
  const massif = Math.pow(saturate(ridged2(N, wx * 0.00108, wz * 0.00108, {
    octaves: 5,
    lacunarity: 2.07,
    gain: 0.53,
  }) * 1.55), 1.25);

  // Secondary spurs and buttresses hanging off the main crests (~190 units).
  const spurs = Math.pow(saturate(ridged2(N, wx * 0.0052 + 11, wz * 0.0052 - 4, {
    octaves: 4,
    lacunarity: 2.11,
  }) * 1.5), 1.5);

  // 50-unit lumps: reads as buried boulder fields and drift banks on the faces.
  const bumps = fbm2(N, x * 0.0165 - 7, z * 0.0165 + 21, { octaves: 3 });

  // The +6 floor keeps the massif above the corridor floor even where the
  // ridged noise happens to be near zero.
  return massif * 196 + spurs * 40 + bumps * 3.6 + 6;
}

/** How much of `relief` is applied. */
function reliefAmp(d: number, z: number): number {
  // Walls climb quickly out of the corridor, then keep growing outward.
  const near = 0.3 + 0.7 * smoothstep(CORRIDOR_FLAT, 260, d);
  // Beyond the playable bounds the peaks get taller still: that is the horizon
  // silhouette, and it must never be empty.
  const far = 1 + smoothstep(560, 2400, d) * 1.35;
  // The whole range gains altitude towards -Z so the journey reads as a climb
  // into higher mountains, not a walk across a plain.
  const alt = 0.78 + 0.55 * smoothstep(150, -720, z);
  return near * far * alt;
}

/**
 * The immediate gully wall. The massif alone leaves a soft shoulder next to the
 * corridor (its amplitude has to ramp in slowly or it would spill onto the
 * path), which reads as a dune. This term is the cut bank: a steep, noisy rise
 * starting exactly at the corridor edge, so the player is always walking inside
 * something rather than across an open field.
 */
function gullyWall(x: number, z: number, d: number): number {
  const h = 24 + 24 * fbm2(N, x * 0.0055 + 71, z * 0.0055 - 33, { octaves: 2 });
  return smoothstep(CORRIDOR_FLAT, CORRIDOR_FLAT + 72, d) * h;
}

/**
 * Exposure. On roughly half the route the ground *falls away* from one side of
 * the corridor instead of rising: a cliff edge with 100 units of air below it.
 * Nothing communicates altitude like a visible void, and it is the cheapest way
 * to get the Cliffhanger read.
 *
 * A single noise row decides *which* side drops, so both sides can never fall
 * away at once — the route is never left on a knife edge.
 *
 * Returns the drop depth at (z, d) for the given side.
 */
const CHASM_DEPTH = 96;
function chasm(z: number, d: number, signedX: number): number {
  const pick = N.noise2D(z * 0.0026, 31.4);
  const band = saturate((signedX >= 0 ? pick - 0.22 : -pick - 0.22) * 2.7);
  if (band <= 0) return 0;
  // Starts well outside the walkable band, so stepping off is a decision.
  return band * smoothstep(52, 190, d) * CHASM_DEPTH;
}

/* ------------------------------------------------------------------ */
/* 4. The height function                                             */
/* ------------------------------------------------------------------ */

export function terrainHeight(x: number, z: number): number {
  const dx = x - routeCenterX(z);
  const d = dx < 0 ? -dx : dx;
  const u = -z;
  const bench = benchMask(u);

  let h = corridorFloor(x, z, d, bench);

  // Outside the flat corridor, blend in the massif (or the void).
  const wall = smoothstep(CORRIDOR_FLAT, CORRIDOR_WILD, d);
  if (d > CORRIDOR_FLAT) {
    const ch = chasm(z, d, dx);
    // Where the ground falls away it must not also be pushed up.
    const open = 1 - saturate(ch * (1 / CHASM_DEPTH));
    const up = (wall * relief(x, z) * reliefAmp(d, z) + gullyWall(x, z, d)) * open;
    h += up - ch;
  }

  // Summit: a flat cap for the flagpole, with the ground falling away around it
  // so the last 60 units read as standing on top of the world.
  const sdz = (z - SUMMIT_Z) * 0.9;
  const ds = Math.sqrt(x * x + sdz * sdz);
  // The gate keeps this whole block local to the top of the mountain. Without it
  // the radial term reaches back down the route (ds is large at x=±200 long
  // before the summit) and punches holes in the flanks half a level away.
  const summitGate = smoothstep(-470, -556, z);
  if (summitGate > 0) {
    const cap = 1 - smoothstep(SUMMIT_CAP_RADIUS, SUMMIT_CAP_RADIUS + 34, ds);
    if (cap > 0) h = lerp(h, SUMMIT_Y, cap * summitGate);
    // Only carve outside the corridor, or genuinely past the top — otherwise
    // this would eat into the final approach the player has to walk.
    const past = smoothstep(-600, -650, z);
    const carve = Math.max(wall, past) * summitGate;
    // Ring-shaped: a moat/col around the peak that fades back out by 600 units,
    // otherwise everything past the summit sinks by 130 and the horizon behind
    // the mountain disappears.
    const shape =
      smoothstep(SUMMIT_CAP_RADIUS + 8, 240, ds) * (1 - smoothstep(300, 620, ds));
    h -= shape * 130 * carve;
  }

  return h;
}

/* ------------------------------------------------------------------ */
/* 5. Derived queries                                                 */
/* ------------------------------------------------------------------ */

/** Central-difference normal. `e` matches the finest terrain mesh cell so the
 *  normal the physics sees agrees with the silhouette the eye sees. */
export function terrainNormal(x: number, z: number, out: [number, number, number], e = 0.8): void {
  const hL = terrainHeight(x - e, z);
  const hR = terrainHeight(x + e, z);
  const hD = terrainHeight(x, z - e);
  const hU = terrainHeight(x, z + e);
  const nx = hL - hR;
  const ny = 2 * e;
  const nz = hD - hU;
  const inv = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
  out[0] = nx * inv;
  out[1] = ny * inv;
  out[2] = nz * inv;
}

/** Steepness in radians, for prop rejection and debug. */
export function terrainSlopeAngle(x: number, z: number): number {
  terrainNormal(x, z, _n);
  return Math.acos(Math.min(1, Math.max(-1, _n[1])));
}
const _n: [number, number, number] = [0, 0, 0];

/** Distance from the walkable centreline. Props use this to keep the route clear. */
export function corridorDistance(x: number, z: number): number {
  return Math.abs(x - routeCenterX(z));
}

/* ---- surface classification -------------------------------------- */
/*
 * These thresholds are mirrored in the snow shader (as uniforms) so that what
 * you hear under your boots matches what you see: rock on the steep faces, ice
 * on wind-scoured ridges, deep drifted snow in the lee.
 */
/** n.y below this is exposed rock. cos(58°) — wind-blasted Himalayan faces hold
 *  plastered snow up to roughly 55-60°, above that it sloughs off. */
export const SURFACE_ROCK_SLOPE = 0.53;
export const SURFACE_ICE_SLOPE = 0.84; // wind-scoured band starts here
export const SNOW_STICK_SCALE = 0.021; // noise frequency of the snow-patch mask

/** Snow patch mask: 1 where snow clings even on steep ground (crevices, ledges). */
export function snowPatchMask(x: number, z: number): number {
  return saturate(N.noise2D(x * SNOW_STICK_SCALE, z * SNOW_STICK_SCALE) * 0.5 + 0.5);
}

/** Wind exposure 0..1 — high on crests facing the prevailing wind (+x, +z). */
export function windExposure(nx: number, nz: number): number {
  return saturate((nx * 0.92 + nz * 0.39) * 0.5 + 0.5);
}

export type TerrainSurface = 'snow' | 'deepsnow' | 'rock' | 'ice';

export function terrainSurface(x: number, z: number): TerrainSurface {
  terrainNormal(x, z, _n);
  const ny = _n[1];
  const patch = snowPatchMask(x, z);
  // Steep + not enough snow adhesion -> bare rock.
  if (ny < SURFACE_ROCK_SLOPE - 0.06 + patch * 0.14) return 'rock';
  // Moderately steep, wind-facing crests get scoured to ice.
  if (ny < SURFACE_ICE_SLOPE && windExposure(_n[0], _n[2]) > 0.78) return 'ice';
  // Flat ground in the lee, and the gully floor, collect deep drift.
  const drift = N.noise2D(x * 0.035 + 3, z * 0.035 - 8);
  const inCorridor = corridorDistance(x, z) < CORRIDOR_FLAT;
  if (ny > (inCorridor ? 0.955 : 0.985) && drift > (inCorridor ? -0.15 : 0.12)) return 'deepsnow';
  return 'snow';
}
