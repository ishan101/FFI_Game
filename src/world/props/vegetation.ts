/**
 * VEGETATION
 * ==========
 * Snow-laden Himalayan pine / deodar low on the route, thinning to nothing as
 * the player climbs, then bare wind-killed trunks above the treeline. Nothing
 * says "altitude" as economically as trees that stop.
 *
 * Construction notes:
 *  - a tree is three geometries sharing one instance transform: woody parts,
 *    alpha-tested foliage cards, and a geometric snow load. The snow is separate
 *    geometry (not just a painted texture) because it has to catch the sun and
 *    cast a shadow onto the boughs below it.
 *  - boughs droop. A conifer under a metre of Himalayan snow is bent, and the
 *    droop increases towards the bottom of the tree where the load has been
 *    accumulating all winter. Straight horizontal branches read as summer.
 *  - two LODs, swapped by distance at runtime: the full card tree near the
 *    player, crossed billboards beyond. Vegetation is where LOD pays best,
 *    because the far instances are the numerous ones.
 */

import * as THREE from 'three';
import { Simplex, fbm2, mulberry32, saturate, smoothstep } from '../../core/noise';
import type { QualityTier, TerrainService } from '../../core/types';
import { mergeGeos } from './geo';
import type { MergePart } from './geo';
import { buildBatch, distanceFalloff, scatter, siteQuaternion } from './placement';
import type { Placement } from './placement';
import { CORRIDOR_FLAT } from '../terrain/heightfield';

const N = new Simplex(88123);

/* ------------------------------------------------------------------ */
/* Geometry                                                           */
/* ------------------------------------------------------------------ */

/** Unit card extending along +X from the origin, facing +Z. */
function unitCard(): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(1, 1, 1, 1);
  g.translate(0.5, 0, 0);
  return g;
}

export interface PineGeometry {
  wood: THREE.BufferGeometry;
  foliage: THREE.BufferGeometry;
  snow: THREE.BufferGeometry;
  billboard: THREE.BufferGeometry;
}

/**
 * One pine, built at unit height with its base at y = 0, so an instance's
 * uniform scale is literally the tree's height in metres.
 */
export function buildPine(seed: number, whorls: number, perWhorl: number): PineGeometry {
  const rand = mulberry32(seed);
  const cardGeo = unitCard();

  const woodParts: MergePart[] = [];
  const foliageParts: MergePart[] = [];
  const snowParts: MergePart[] = [];

  // Trunk. Slight lean and bend baked in: no tree on a Himalayan slope is a
  // perfect cylinder, and the bend catches the light asymmetrically.
  const trunk = new THREE.CylinderGeometry(0.013, 0.034, 1, 6, 3);
  trunk.translate(0, 0.5, 0);
  const tp = trunk.getAttribute('position');
  const lean = (rand() - 0.5) * 0.06;
  for (let i = 0; i < tp.count; i++) {
    const y = tp.getY(i);
    tp.setX(i, tp.getX(i) + lean * y * y + Math.sin(y * 4.1) * 0.006);
  }
  trunk.computeVertexNormals();
  woodParts.push({ geo: trunk });

  const yBase = 0.17;
  const yTop = 0.965;
  for (let w = 0; w < whorls; w++) {
    const t = whorls === 1 ? 0 : w / (whorls - 1); // 0 = lowest whorl
    const y = yBase + (yTop - yBase) * t;
    // Length tapers to the crown; the lowest whorl is the widest part of the tree.
    const len = 0.315 * (1 - 0.74 * t) * (0.88 + rand() * 0.24);
    // Snow load: the lower boughs carry a season of it, so they hang furthest.
    const droop = 0.28 + 0.5 * (1 - t) + rand() * 0.12;
    const branches = Math.max(3, Math.round(perWhorl * (1 - 0.3 * t)));

    for (let k = 0; k < branches; k++) {
      const yaw = (k / branches) * Math.PI * 2 + w * 0.83 + rand() * 0.25;
      const l = len * (0.82 + rand() * 0.36);
      const m = new THREE.Matrix4()
        .makeTranslation(0, y, 0)
        .multiply(new THREE.Matrix4().makeRotationY(yaw))
        .multiply(new THREE.Matrix4().makeRotationZ(-droop))
        .multiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2));
      const foliage = m
        .clone()
        .multiply(new THREE.Matrix4().makeScale(l, l * 0.66, 1));
      foliageParts.push({ geo: cardGeo, matrix: foliage });

      // Snow lying on the bough: a smaller card floated just above the foliage
      // along the bough's own normal, so it reads as load, not as a white leaf.
      if (t > 0.06 || rand() < 0.7) {
        const snow = m
          .clone()
          .multiply(new THREE.Matrix4().makeTranslation(0, 0, 0.006 + l * 0.05))
          .multiply(new THREE.Matrix4().makeScale(l * 0.86, l * 0.44, 1));
        snowParts.push({ geo: cardGeo, matrix: snow });
      }
    }
  }

  // Crown: a dark spike of needles with a snow cap over it.
  const crown = new THREE.ConeGeometry(0.045, 0.14, 6, 1);
  crown.translate(0, yTop + 0.05, 0);
  foliageParts.push({ geo: crown });
  const crownSnow = new THREE.ConeGeometry(0.036, 0.1, 6, 1);
  crownSnow.translate(0, yTop + 0.095, 0);
  snowParts.push({ geo: crownSnow });

  // Crossed-card billboard for the distance LOD. Three cards at 60°: two is
  // enough for a lone tree but reads as a flat sheet in a grove.
  const billParts: MergePart[] = [];
  for (let i = 0; i < 3; i++) {
    const q = new THREE.PlaneGeometry(0.66, 1, 1, 1);
    q.translate(0, 0.5, 0);
    billParts.push({ geo: q, matrix: new THREE.Matrix4().makeRotationY((i * Math.PI) / 3) });
  }

  return {
    wood: mergeGeos(woodParts),
    foliage: mergeGeos(foliageParts),
    snow: mergeGeos(snowParts),
    billboard: mergeGeos(billParts),
  };
}

/** Wind-killed trunk: snapped top, a few bare stubs, silver-grey. */
export function buildDeadTrunk(seed: number): THREE.BufferGeometry {
  const rand = mulberry32(seed);
  const parts: MergePart[] = [];
  const trunk = new THREE.CylinderGeometry(0.02, 0.055, 1, 6, 3);
  trunk.translate(0, 0.5, 0);
  const tp = trunk.getAttribute('position');
  for (let i = 0; i < tp.count; i++) {
    const y = tp.getY(i);
    // Twisted, wind-flagged trunk.
    tp.setX(i, tp.getX(i) + Math.sin(y * 3.3 + 1.2) * 0.02 * y);
    tp.setZ(i, tp.getZ(i) + Math.cos(y * 2.7) * 0.014 * y);
  }
  trunk.computeVertexNormals();
  parts.push({ geo: trunk });

  // Snapped crown: a short jagged cone, off-axis.
  const snap = new THREE.ConeGeometry(0.021, 0.12, 4, 1);
  parts.push({
    geo: snap,
    matrix: new THREE.Matrix4()
      .makeTranslation(0.012, 1.03, 0.008)
      .multiply(new THREE.Matrix4().makeRotationZ(0.22)),
  });

  const stubs = 3 + Math.floor(rand() * 3);
  for (let i = 0; i < stubs; i++) {
    const y = 0.42 + rand() * 0.5;
    const len = 0.1 + rand() * 0.16;
    const g = new THREE.CylinderGeometry(0.008, 0.016, len, 5, 1);
    g.translate(0, len * 0.5, 0);
    parts.push({
      geo: g,
      matrix: new THREE.Matrix4()
        .makeTranslation(0, y, 0)
        .multiply(new THREE.Matrix4().makeRotationY(rand() * Math.PI * 2))
        .multiply(new THREE.Matrix4().makeRotationZ(-1.05 - rand() * 0.4)),
    });
  }
  return mergeGeos(parts);
}

/* ------------------------------------------------------------------ */
/* Runtime LOD                                                        */
/* ------------------------------------------------------------------ */

/**
 * Distance LOD for an instanced forest.
 *
 * three's LOD object cannot help here — it switches whole objects, not instances
 * — so the transforms live on the CPU and are re-packed into the near and far
 * InstancedMeshes a few times a second. Repacking ~400 matrices costs tens of
 * microseconds; drawing 400 detailed trees costs milliseconds.
 */
export class TreeLod {
  private t = 0;
  private matrices: THREE.Matrix4[];
  private lastCamZ = Infinity;

  constructor(
    private readonly placements: Placement[],
    private readonly near: THREE.InstancedMesh[],
    private readonly far: THREE.InstancedMesh[],
    private readonly nearRadius: number,
    private readonly nearCap: number,
  ) {
    const m = new THREE.Matrix4();
    this.matrices = placements.map((p) => m.clone().compose(p.position, p.quaternion, p.scale));
  }

  /** Call once after construction so frame 0 is already correct (capture mode). */
  repack(camera: THREE.Camera): void {
    const cam = camera.position;
    const r2 = this.nearRadius * this.nearRadius;
    let nearCount = 0;
    const farCount = new Array(this.far.length).fill(0);

    for (let i = 0; i < this.placements.length; i++) {
      const p = this.placements[i].position;
      const dx = p.x - cam.x;
      const dz = p.z - cam.z;
      const dy = p.y - cam.y;
      const d2 = dx * dx + dy * dy + dz * dz;
      const m = this.matrices[i];
      if (this.near.length > 0 && d2 < r2 && nearCount < this.nearCap) {
        for (const mesh of this.near) mesh.setMatrixAt(nearCount, m);
        nearCount++;
      } else if (this.far.length > 0) {
        // Far instances keep their static z-band assignment so the band bounding
        // spheres computed at build time stay valid.
        const b = this.bandOf(i);
        this.far[b].setMatrixAt(farCount[b], m);
        farCount[b]++;
      }
    }

    for (const mesh of this.near) {
      mesh.count = nearCount;
      mesh.instanceMatrix.needsUpdate = true;
    }
    for (let b = 0; b < this.far.length; b++) {
      this.far[b].count = farCount[b];
      this.far[b].instanceMatrix.needsUpdate = true;
    }
  }

  private bands: Int8Array | null = null;
  private bandOf(i: number): number {
    if (!this.bands) {
      this.bands = new Int8Array(this.placements.length);
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of this.placements) {
        minZ = Math.min(minZ, p.position.z);
        maxZ = Math.max(maxZ, p.position.z);
      }
      const span = Math.max(1e-3, maxZ - minZ);
      for (let k = 0; k < this.placements.length; k++) {
        this.bands[k] = Math.min(
          this.far.length - 1,
          Math.floor(((this.placements[k].position.z - minZ) / span) * this.far.length),
        );
      }
    }
    return this.bands[i];
  }

  update(dt: number, camera: THREE.Camera): void {
    this.t += dt;
    // 4 Hz, and only when the camera has actually moved: the LOD boundary is far
    // enough away that a quarter second of latency is invisible.
    if (this.t < 0.25) return;
    this.t = 0;
    if (Math.abs(camera.position.z - this.lastCamZ) < 1.5) return;
    this.lastCamZ = camera.position.z;
    this.repack(camera);
  }
}

/* ------------------------------------------------------------------ */
/* Fields                                                             */
/* ------------------------------------------------------------------ */

export interface VegetationMaterials {
  wood: THREE.Material;
  foliage: THREE.Material;
  snow: THREE.Material;
  billboard: THREE.Material;
  deadWood: THREE.Material;
}

export interface VegetationResult {
  objects: THREE.Object3D[];
  lod: TreeLod | null;
  counts: { pines: number; dead: number };
  geometries: THREE.BufferGeometry[];
}

const TREE_BUDGET: Record<QualityTier, { pines: number; dead: number; near: number }> = {
  // Mobile draws billboards only: nearCap 0 removes the detailed LOD entirely.
  mobile: { pines: 100, dead: 18, near: 0 },
  // The near cap has to be bigger than a grove, or walking into a stand of trees
  // shows billboards at arm's length. 64 detailed trees is ~12k triangles.
  high: { pines: 320, dead: 60, near: 64 },
  ultra: { pines: 470, dead: 90, near: 96 },
};

/**
 * Treeline model. The route climbs from y≈8 at the start to y≈106 at the summit,
 * so the whole altitude range is ~100 units; the treeline is therefore placed at
 * y≈34-62 (roughly the first third of the route) and dead trunks straggle on to
 * y≈88. Densities are keyed to terrain height, not to z, so trees also climb
 * higher in the sheltered side gullies — which is what real treelines do.
 */
export function buildVegetation(
  terrain: TerrainService,
  tier: QualityTier,
  mats: VegetationMaterials,
): VegetationResult {
  const budget = TREE_BUDGET[tier];
  const rand = mulberry32(20250815);
  const objects: THREE.Object3D[] = [];
  const geometries: THREE.BufferGeometry[] = [];

  /* ---- pines --------------------------------------------------- */
  const sites = scatter(terrain, {
    seed: 606061,
    rect: { minX: -190, maxX: 190, minZ: -430, maxZ: 195 },
    spacing: tier === 'mobile' ? 11 : 6.5,
    // A 13 m deodar has a ~4.5 m canopy radius; clear that, not just the trunk,
    // or the boughs overhang the walkable band.
    radius: 5,
    // 34°: above that the soil is too thin and the snow sloughs, so trees stop.
    maxSlope: 0.6,
    limit: budget.pines,
    density: (s) => {
      // Altitude: full forest at the bottom of the route, gone above y≈66. The
      // route only climbs ~100 units in total, so the treeline has to be tight —
      // it lands around z = -260, which is between checkpoints 1 and 2.
      const alt = 1 - smoothstep(36, 66, s.y);
      if (alt <= 0) return 0;
      // Groves. Trees grow in stands with open snowfields between them; uniform
      // scatter is the single most artificial-looking thing in a forest.
      const grove = saturate(fbm2(N, s.x * 0.011 + 4, s.z * 0.011 - 9, { octaves: 3 }) * 2.1 + 0.35);
      // Denser where the eye is: the flanks of the route, thinning far out.
      const near = distanceFalloff(s.d, 70, 190);
      // Leave a gap right at the corridor rim so the route reads as a cleared
      // path, then let the stand thicken behind it.
      const rim = smoothstep(CORRIDOR_FLAT - 12, CORRIDOR_FLAT + 12, s.d);
      return alt * grove * (0.35 + 0.65 * near) * (0.25 + 0.75 * rim);
    },
  });

  const placements: Placement[] = sites.map((s) => {
    // 5.5-13 m trees, smaller with altitude — the classic krummholz gradient.
    const shrink = 1 - smoothstep(30, 66, s.y) * 0.45;
    const h = (5.5 + s.r * 7.5) * shrink;
    const q = siteQuaternion(s, rand() * Math.PI * 2, 0.12, new THREE.Quaternion());
    return {
      // Sink slightly: the base flare and the lowest boughs are always buried.
      position: new THREE.Vector3(s.x, s.y - h * 0.02 - 0.1, s.z),
      quaternion: q,
      scale: new THREE.Vector3(h * (0.9 + rand() * 0.2), h, h * (0.9 + rand() * 0.2)),
    };
  });

  let lod: TreeLod | null = null;
  if (placements.length > 0) {
    const pine = buildPine(4711, tier === 'mobile' ? 4 : 6, tier === 'ultra' ? 6 : 5);
    geometries.push(pine.wood, pine.foliage, pine.snow, pine.billboard);

    const nearMeshes: THREE.InstancedMesh[] = [];
    if (budget.near > 0) {
      const cap = Math.min(budget.near, placements.length);
      for (const [geo, mat, name, snowy] of [
        [pine.wood, mats.wood, 'pine-wood', false],
        [pine.foliage, mats.foliage, 'pine-foliage', false],
        [pine.snow, mats.snow, 'pine-snow', true],
      ] as Array<[THREE.BufferGeometry, THREE.Material, string, boolean]>) {
        const mesh = new THREE.InstancedMesh(geo, mat, cap);
        mesh.name = name;
        // Rewritten by TreeLod a few times a second.
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.castShadow = true;
        mesh.receiveShadow = !snowy;
        // The near set is small and always around the player; culling it costs
        // more than it saves, and its contents change every repack.
        mesh.frustumCulled = false;
        mesh.count = 0;
        nearMeshes.push(mesh);
      }
    }

    const farBands = tier === 'mobile' ? 2 : 3;
    const farMeshes = buildBatch(pine.billboard, mats.billboard, placements, {
      name: 'pine-far',
      bands: farBands,
      castShadow: tier !== 'mobile',
      receiveShadow: false,
      dynamic: true,
    });
    // Every far band must be able to hold every instance of its band; buildBatch
    // already sized them from the static band assignment, and TreeLod only ever
    // removes instances from a band (the near set steals them).
    objects.push(...nearMeshes, ...farMeshes);
    lod = new TreeLod(placements, nearMeshes, farMeshes, 105, budget.near);
  }

  /* ---- dead trunks --------------------------------------------- */
  const deadSites = scatter(terrain, {
    seed: 313377,
    rect: { minX: -200, maxX: 200, minZ: -580, maxZ: 80 },
    spacing: tier === 'mobile' ? 22 : 13,
    radius: 1.5,
    maxSlope: 0.8,
    limit: budget.dead,
    density: (s) => {
      // The band just above the living treeline, where the last trees died
      // standing. A few survive higher in sheltered pockets.
      const band = smoothstep(42, 62, s.y) * (1 - smoothstep(84, 104, s.y));
      const patch = saturate(fbm2(N, s.x * 0.02 - 3, s.z * 0.02 + 6, { octaves: 2 }) * 1.7 + 0.2);
      return band * patch * distanceFalloff(s.d, 60, 200);
    },
  });

  if (deadSites.length > 0) {
    const geo = buildDeadTrunk(9081);
    geometries.push(geo);
    const deadPlacements: Placement[] = deadSites.map((s) => {
      const h = 3.4 + s.r * 4.2;
      // Wind-flagged: dead trunks lean, and the lean is what makes them read as
      // dead rather than as a stripped pole someone planted.
      const q = siteQuaternion(s, rand() * Math.PI * 2, 0.3, new THREE.Quaternion());
      return {
        position: new THREE.Vector3(s.x, s.y - 0.25, s.z),
        quaternion: q,
        scale: new THREE.Vector3(h * 0.92, h, h * 0.92),
      };
    });
    objects.push(
      ...buildBatch(geo, mats.deadWood, deadPlacements, {
        name: 'dead-trunk',
        bands: tier === 'mobile' ? 1 : 2,
        castShadow: true,
        receiveShadow: true,
      }),
    );
  }

  return {
    objects,
    lod,
    counts: { pines: placements.length, dead: deadSites.length },
    geometries,
  };
}
