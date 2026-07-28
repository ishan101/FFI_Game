/**
 * ROCK OUTCROPS
 * =============
 * The single biggest contributor to "this is a real mountain" after the terrain
 * itself, and the thing the placeholder got most wrong: a squashed icosahedron
 * has no strata, no fracture planes and no flat faces, so it reads as a painted
 * blob no matter how good the material is.
 *
 * Every shape here is built the way the rock itself was:
 *   1. a blocky mass                        (welded icosphere + non-uniform squash)
 *   2. sedimentary bedding                  (warped sawtooth banding along y)
 *   3. jointing / fracture                  (convex clip planes -> flat faces, sharp arêtes)
 *   4. weathering                           (ridged noise, damped on wind-facing sides)
 *   5. snow load                            (geometric drape shell on upward faces)
 *
 * The material (SnowMaterial with a low snow line) then paints snow into every
 * upward-facing patch and crevice by world normal, so the geometry and the
 * shading agree.
 */

import * as THREE from 'three';
import { Simplex, fbm2, mulberry32, ridged2, saturate, smoothstep } from '../../core/noise';
import type { QualityTier, TerrainService } from '../../core/types';
import { blob, clipPlanes, displace, mergeGeos, snowShell, weld } from './geo';
import type { ClipPlane } from './geo';
import {
  buildBatch,
  distanceFalloff,
  embedDepth,
  requiredClearance,
  scatter,
  siteAllowed,
  siteQuaternion,
} from './placement';
import type { Placement, Site } from './placement';
import { CORRIDOR_FLAT, corridorDistance } from '../terrain/heightfield';

/** Prevailing wind in world XZ — matches WeatherSystem's base direction, so the
 *  polished faces of the rocks face the same way the sastrugi on the ground does. */
export const WIND = new THREE.Vector2(0.78, 0.28).normalize();
/** Yaw that turns a shape's local +X into the wind. */
const WIND_YAW = -Math.atan2(WIND.y, WIND.x);

const N = new Simplex(51237);

/* ------------------------------------------------------------------ */
/* Shape construction                                                 */
/* ------------------------------------------------------------------ */

interface ShapeSpec {
  detail: number;
  /** Non-uniform scale applied before fracturing. */
  squash: [number, number, number];
  /** Number of bedding planes over the height of the shape. */
  bands: number;
  bandDepth: number;
  /** Fracture planes. */
  joints: number;
  /** How much of the shape a joint cuts away (0 = none, 1 = through the centre). */
  jointBite: [number, number];
  rough: number;
  seed: number;
}

/**
 * One rock mass. Returns a geometry whose origin is at the base centre, with a
 * horizontal radius of about 1, so placement code can reason in "radius" units.
 */
function rockMass(spec: ShapeSpec): THREE.BufferGeometry {
  const rand = mulberry32(spec.seed);
  const g = blob(spec.detail);
  const dir = new THREE.Vector3();

  displace(g, (p) => {
    dir.copy(p); // unit sphere on input
    // Bedding: a warped sawtooth along y. Sawtooth rather than sine because real
    // strata weather into asymmetric steps — a hard layer stands proud and the
    // soft layer under it undercuts.
    const warp = fbm2(N, dir.x * 1.4 + spec.seed * 0.01, dir.z * 1.4, { octaves: 2 }) * 0.55;
    const band = (dir.y * 0.5 + 0.5) * spec.bands + warp;
    const saw = band - Math.floor(band);
    const bedding = (saw * 0.85 - 0.42) * spec.bandDepth;

    // Weathering. Wind-blasted faces are polished smooth, lee faces keep their
    // rugosity, which is why real outcrops look lit from one side even in flat
    // light. Local +X is turned into the wind by the instance yaw.
    const polish = 1 - 0.62 * saturate(dir.x * 0.9 + 0.1);
    const rug =
      (ridged2(N, dir.x * 3.1 + 11, dir.z * 3.1 - 4, { octaves: 3 }) - 0.45) * spec.rough * polish;
    // Vertical weathering flutes on the steeper flanks.
    const flute =
      Math.sin(Math.atan2(dir.z, dir.x) * 9 + warp * 3) * 0.02 * (1 - Math.abs(dir.y)) * polish;

    const r = 1 + bedding + rug + flute;
    p.set(dir.x * r * spec.squash[0], dir.y * r * spec.squash[1], dir.z * r * spec.squash[2]);
  });

  // Fracture. Offsets are measured against the shape's own extent along each
  // plane normal, so a joint always bites a controlled amount out of the block
  // however the squash stretched it.
  const pos = g.getAttribute('position');
  const planes: ClipPlane[] = [];
  const v = new THREE.Vector3();
  for (let i = 0; i < spec.joints; i++) {
    const a = (i / spec.joints) * Math.PI * 2 + rand() * 1.1;
    // Mostly steep joints (real jointing is near-vertical), one shallow top cut
    // to give the wind-polished flat that snow then settles on.
    const tilt = i === 0 ? 0.75 + rand() * 0.5 : (rand() - 0.5) * 0.55;
    const n = new THREE.Vector3(Math.cos(a), tilt, Math.sin(a)).normalize();
    let maxDot = -Infinity;
    for (let k = 0; k < pos.count; k++) {
      v.fromBufferAttribute(pos, k);
      maxDot = Math.max(maxDot, v.dot(n));
    }
    const bite = spec.jointBite[0] + rand() * (spec.jointBite[1] - spec.jointBite[0]);
    planes.push({ n, d: maxDot * (1 - bite) });
  }
  clipPlanes(g, planes);

  // Re-centre horizontally and stand the base on y = 0. Placement then only has
  // to sink it by the embed depth.
  g.computeBoundingBox();
  const bb = g.boundingBox!;
  g.translate(-(bb.min.x + bb.max.x) * 0.5, -bb.min.y, -(bb.min.z + bb.max.z) * 0.5);
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

export interface RockShape {
  name: string;
  body: THREE.BufferGeometry;
  /** Geometric snow load on the upward faces. Null when nothing qualified. */
  drape: THREE.BufferGeometry | null;
  /** Horizontal radius at unit scale. */
  radius: number;
  height: number;
  /** Slope limit (radians) this shape can plausibly sit on. */
  maxSlope: number;
  /** How much the shape lies down into the hillside. */
  lean: number;
}

function finish(name: string, geo: THREE.BufferGeometry, maxSlope: number, lean: number, drapeOpts?: {
  minNy?: number;
  thickness?: number;
}): RockShape {
  geo.computeBoundingBox();
  const bb = geo.boundingBox!;
  const radius = Math.max(bb.max.x - bb.min.x, bb.max.z - bb.min.z) * 0.5;
  return {
    name,
    body: geo,
    drape: snowShell(geo, { minNy: drapeOpts?.minNy ?? 0.36, thickness: drapeOpts?.thickness ?? 0.075 }),
    radius,
    height: bb.max.y - bb.min.y,
    maxSlope,
    lean,
  };
}

/** The shape library. Deliberately different silhouettes, not four noise seeds
 *  of the same lump — repetition reads as repetition of *outline* first. */
export function buildRockShapes(tier: QualityTier): RockShape[] {
  const hi = tier === 'mobile' ? 0 : 1;

  // 1. Blocky glacial boulder: the workhorse, roughly as wide as it is deep.
  //    Bedding depth and joint bite are both up from the first pass: at
  //    bandDepth 0.055 / bite 0.1-0.26 the silhouette resolved to a smooth egg
  //    once the material was bright enough to actually see, and an egg does not
  //    read as stone however good the surface is.
  const boulder = rockMass({
    detail: 2 + hi,
    squash: [1, 0.74, 0.92],
    bands: 3.4,
    bandDepth: 0.095,
    joints: 6,
    jointBite: [0.17, 0.36],
    rough: 0.2,
    seed: 7714,
  });

  // 2. Bedded outcrop: two slabs, the upper one set back, so the silhouette has
  //    a step in it. This is the shape that reads unmistakably as sedimentary.
  const slabA = rockMass({
    detail: 2,
    squash: [1.25, 0.38, 1.0],
    bands: 5.5,
    bandDepth: 0.09,
    joints: 4,
    jointBite: [0.16, 0.34],
    rough: 0.07,
    seed: 3391,
  });
  const slabB = rockMass({
    detail: 2,
    squash: [0.82, 0.3, 0.66],
    bands: 4.5,
    bandDepth: 0.1,
    joints: 4,
    jointBite: [0.2, 0.38],
    rough: 0.07,
    seed: 9902,
  });
  slabA.computeBoundingBox();
  const stack = weld(
    mergeGeos([
      { geo: slabA },
      {
        geo: slabB,
        matrix: new THREE.Matrix4().makeTranslation(-0.22, slabA.boundingBox!.max.y - 0.03, 0.14),
      },
    ]),
    2e-3,
  );

  // 3. Fractured fin: a tall wind-carved blade. Provides vertical interest and
  //    catches rim light on its polished face.
  const fin = rockMass({
    detail: 2 + hi,
    squash: [0.58, 1.65, 0.9],
    bands: 6.5,
    bandDepth: 0.07,
    joints: 5,
    jointBite: [0.2, 0.42],
    rough: 0.12,
    seed: 6127,
  });

  // 4. Bedrock shelf: barely proud of the snow, used close to the route where a
  //    big rock would crowd the corridor but bare bedrock adds contrast.
  const shelf = rockMass({
    detail: 2,
    squash: [1.5, 0.26, 1.2],
    bands: 4,
    bandDepth: 0.05,
    joints: 3,
    jointBite: [0.24, 0.44],
    rough: 0.055,
    seed: 1188,
  });

  return [
    finish('rock-boulder', boulder, 0.62, 0.72),
    finish('rock-bedded', stack, 0.42, 0.8, { minNy: 0.45, thickness: 0.1 }),
    finish('rock-fin', fin, 0.85, 0.5, { minNy: 0.5, thickness: 0.055 }),
    finish('rock-shelf', shelf, 0.95, 0.95, { minNy: 0.3, thickness: 0.06 }),
  ];
}

/* ------------------------------------------------------------------ */
/* Fields                                                             */
/* ------------------------------------------------------------------ */

export interface RockPlacement extends Placement {
  shape: number;
  /** World-space horizontal radius, used by the drift/debris builders. */
  radius: number;
}

interface Budget {
  framing: number;
  walls: number;
  far: number;
}

const BUDGETS: Record<QualityTier, Budget> = {
  mobile: { framing: 26, walls: 60, far: 34 },
  high: { framing: 52, walls: 150, far: 96 },
  ultra: { framing: 66, walls: 220, far: 140 },
};

/**
 * Rocks that frame the route.
 *
 * These are hand-scheduled rather than scattered: a pair of masses just outside
 * the walkable band every ~45 units turns the corridor into a channel the eye
 * follows down the mountain, which is the whole reason to have props next to a
 * path. Checkpoint gates are skipped entirely (requiredClearance widens there)
 * so nothing crowds the answer platforms.
 */
function framingRocks(
  terrain: TerrainService,
  shapes: RockShape[],
  limit: number,
): RockPlacement[] {
  const rand = mulberry32(881133);
  const out: RockPlacement[] = [];
  const n = new THREE.Vector3();
  let side = 1;

  for (let z = 30; z > -620 && out.length < limit; z -= 21 + rand() * 17) {
    side = -side;
    // Occasionally double up on both sides for a proper gateway.
    const sides = rand() < 0.34 ? [side, -side] : [side];
    for (const s of sides) {
      const cluster = 1 + (rand() < 0.62 ? 1 : 0) + (rand() < 0.3 ? 1 : 0);
      for (let c = 0; c < cluster && out.length < limit; c++) {
        // Inside CORRIDOR_FLAT the ground is the level route floor, so props here
        // sit flat and frame without standing on an impossible slope. Keep clear
        // of the walkable centre band by requiredClearance(); in the checkpoint
        // gates that pushes the whole cluster out past the flat band, which is
        // exactly what we want — the gate stays open.
        const req = requiredClearance(z);
        const outer = Math.max(req + 8, CORRIDOR_FLAT - 1);
        const d = req + 5 + rand() * (outer - req - 5);
        const zz = z - c * (3 + rand() * 7);
        const x = s * d + (rand() - 0.5) * 3;
        if (!siteAllowed(x, zz, 5)) continue;
        const y = terrain.height(x, zz);
        terrain.normal(x, zz, n);
        const slope = Math.acos(Math.min(1, n.y));
        if (slope > 0.6) continue;

        const shapeIdx = c === 0
          ? rand() < 0.34
            ? 2 // a fin as the lead rock: strong vertical accent
            : rand() < 0.6
              ? 0
              : 1
          : rand() < 0.5
            ? 0
            : 3;
        const shape = shapes[shapeIdx];
        // Fins are 3.3 units tall at unit scale, so they get a tighter range: a
        // 13 m monolith beside the path would block the view down the route,
        // which is the one thing the framing rocks exist to open up.
        const scale =
          c === 0 ? (shapeIdx === 2 ? 1.0 + rand() * 1.4 : 1.5 + rand() * 2.4) : 0.6 + rand() * 1.2;
        const site: Site = { x, z: zz, y, n: n.clone(), slope, d: corridorDistance(x, zz), r: rand() };
        out.push(makePlacement(shape, shapeIdx, site, scale, rand));
      }
    }
  }
  return out;
}

function makePlacement(
  shape: RockShape,
  shapeIdx: number,
  site: Site,
  scale: number,
  rand: () => number,
): RockPlacement {
  const yaw = WIND_YAW + (rand() - 0.5) * 1.1;
  const q = siteQuaternion(site, yaw, shape.lean, new THREE.Quaternion());
  // Slight non-uniform scale per instance: the cheapest way to stop 200 copies
  // of four shapes from reading as 200 copies of four shapes.
  const sx = scale * (0.86 + rand() * 0.3);
  const sy = scale * (0.8 + rand() * 0.42);
  const sz = scale * (0.86 + rand() * 0.3);
  const radius = shape.radius * Math.max(sx, sz);
  // Embed the rock, but never swallow it: the depth needed to hide the gap under
  // a wide footprint on steep ground can exceed the whole height of a flat shape
  // like the bedrock shelf, and a fully buried prop is a pure waste of an
  // instance. Cap at 45% of the prop's own height.
  const sink = Math.min(embedDepth(radius, site.slope, 0.24), shape.height * sy * 0.45);
  return {
    shape: shapeIdx,
    radius,
    position: new THREE.Vector3(site.x, site.y - sink, site.z),
    quaternion: q,
    scale: new THREE.Vector3(sx, sy, sz),
  };
}

/** Outcrops on the gully walls and the far flanks. */
function wallRocks(
  terrain: TerrainService,
  shapes: RockShape[],
  seed: number,
  rect: { minX: number; maxX: number; minZ: number; maxZ: number },
  spacing: number,
  limit: number,
  scaleRange: [number, number],
  dRange: [number, number],
): RockPlacement[] {
  const rand = mulberry32(seed ^ 0x5f3a);
  const sites = scatter(terrain, {
    seed,
    rect,
    spacing,
    radius: 4,
    // 62° — above that even fractured rock does not sit, it falls.
    maxSlope: 1.08,
    limit: limit * 2,
    density: (s) => {
      if (s.d < dRange[0] || s.d > dRange[1]) return 0;
      // Patchiness: outcrops come in belts where a harder band reaches daylight.
      const belt = saturate(fbm2(N, s.x * 0.008 + 31, s.z * 0.008 - 7, { octaves: 3 }) * 1.9 + 0.45);
      // Steeper ground exposes more rock; flat ground is buried under snow.
      const exposure = 0.25 + smoothstep(0.15, 0.8, s.slope) * 0.9;
      return belt * exposure * distanceFalloff(s.d, dRange[1] * 0.55, dRange[1]);
    },
  });

  const out: RockPlacement[] = [];
  for (const site of sites) {
    if (out.length >= limit) break;
    // Fins and shelves tolerate steep ground; boulders and bedded stacks need a
    // shoulder to sit on.
    const steep = site.slope > 0.62;
    const shapeIdx = steep ? (site.r < 0.6 ? 2 : 3) : site.r < 0.42 ? 0 : site.r < 0.72 ? 1 : 2;
    const shape = shapes[shapeIdx];
    if (site.slope > shape.maxSlope) continue;
    const scale = scaleRange[0] + rand() * (scaleRange[1] - scaleRange[0]);
    out.push(makePlacement(shape, shapeIdx, site, scale, rand));
  }
  return out;
}

export interface RockField {
  placements: RockPlacement[];
  meshes: THREE.InstancedMesh[];
  counts: { framing: number; walls: number; far: number };
}

export function buildRocks(
  terrain: TerrainService,
  tier: QualityTier,
  shapes: RockShape[],
  rockMat: THREE.Material,
  snowMat: THREE.Material,
): RockField {
  const budget = BUDGETS[tier];
  const framing = framingRocks(terrain, shapes, budget.framing);
  const walls = wallRocks(
    terrain,
    shapes,
    424242,
    { minX: -170, maxX: 170, minZ: -660, maxZ: 160 },
    tier === 'mobile' ? 20 : 12,
    budget.walls,
    [1.1, 4.4],
    [CORRIDOR_FLAT + 1, 150],
  );
  // The far field is big and sparse: a few large masses reading as buttresses on
  // the flanks, mostly seen in silhouette against the sky.
  const far = wallRocks(
    terrain,
    shapes,
    777001,
    { minX: -380, maxX: 380, minZ: -690, maxZ: 190 },
    tier === 'mobile' ? 40 : 24,
    budget.far,
    [3.5, 11],
    [150, 380],
  );

  const placements = [...framing, ...walls, ...far];
  const meshes: THREE.InstancedMesh[] = [];
  // Two bands rather than three: the same number of draw calls as banding only
  // the bodies, but now the drapes get real bounding spheres too, which matters
  // more (a level-wide bounding sphere is submitted to every shadow cascade).
  const bands = tier === 'mobile' ? 1 : 2;

  for (let s = 0; s < shapes.length; s++) {
    const mine = placements.filter((p) => p.shape === s);
    if (mine.length === 0) continue;
    meshes.push(
      ...buildBatch(shapes[s].body, rockMat, mine, {
        name: shapes[s].name,
        bands,
        castShadow: true,
        receiveShadow: true,
      }),
    );
    const drape = shapes[s].drape;
    // Mobile skips the drape on the two cheapest shapes: they are the smallest on
    // screen and the material's painted snow line carries them.
    if (drape && !(tier === 'mobile' && s >= 2)) {
      meshes.push(
        ...buildBatch(drape, snowMat, mine, {
          name: `${shapes[s].name}-snow`,
          bands,
          castShadow: true,
          receiveShadow: true,
        }),
      );
    }
  }

  return {
    placements,
    meshes,
    counts: { framing: framing.length, walls: walls.length, far: far.length },
  };
}
