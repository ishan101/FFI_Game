/**
 * DISTANT SILHOUETTE PEAKS
 * ========================
 * The height field already extends to 6 km and does put ridges on the horizon,
 * but the outer LOD rings sample it at 256-1024 unit cells, so what survives out
 * there is a soft lump, not a mountain. These peaks add the crisp, sharp-edged
 * summits that make the far distance read as the Himalaya.
 *
 * They live beyond r = 2.6 km, are never taller than the aerial perspective can
 * absorb, cast no shadows (far outside every cascade) and cost two draw calls.
 * Everything about them is a silhouette: at that range the material is only
 * providing a tone.
 */

import * as THREE from 'three';
import { Simplex, mulberry32, saturate } from '../../core/noise';
import type { QualityTier, TerrainService } from '../../core/types';
import { parametric } from './geo';
import { buildBatch } from './placement';
import type { Placement } from './placement';

/**
 * A ridged pyramid: radial ribs (arêtes) running down from the apex, a couple of
 * shoulders, and a flared skirt below y = 0 so the base can be buried in the
 * coarse terrain without showing a seam.
 */
export function buildPeak(seed: number, ribs: number, nu = 26, nv = 10): THREE.BufferGeometry {
  const n = new Simplex(seed);
  return parametric(nu, nv, (u, v, out) => {
    const ang = u * Math.PI * 2;
    // y runs from a buried skirt up to the apex.
    const y = -0.22 + 1.22 * Math.pow(v, 0.95);
    // Arêtes: hard radial ribs, plus a low-frequency wobble so the peak is not
    // rotationally symmetric (the giveaway of a cone).
    const rib = 0.72 + 0.28 * Math.abs(Math.cos(ang * ribs * 0.5 + n.noise2D(u * 2, 1.7)));
    const lump = 0.82 + 0.34 * (n.noise2D(Math.cos(ang) * 1.4, Math.sin(ang) * 1.4) * 0.5 + 0.5);
    // Shoulder: one flank steps out part way down, which is what gives a real
    // peak its asymmetric profile.
    const shoulder = 1 + 0.3 * saturate(n.noise2D(u * 3.1 + 5, 0.4)) * Math.pow(1 - v, 2.2);
    const r = Math.pow(Math.max(0, 1 - Math.max(0, y)), 1.15) * rib * lump * shoulder;
    out.set(Math.cos(ang) * r, y, Math.sin(ang) * r);
  });
}

export interface DistantResult {
  objects: THREE.Object3D[];
  count: number;
  geometries: THREE.BufferGeometry[];
}

const COUNT: Record<QualityTier, number> = { mobile: 9, high: 16, ultra: 22 };

export function buildDistantPeaks(
  terrain: TerrainService,
  tier: QualityTier,
  material: THREE.Material,
): DistantResult {
  const rand = mulberry32(770077);
  const shapes = [buildPeak(1101, 5), buildPeak(2202, 7)];
  const perShape: Placement[][] = [[], []];
  const target = COUNT[tier];
  // Centred on the middle of the route, matching the terrain ring system, so the
  // ring of peaks is concentric with the world the player actually walks.
  const cz = -288;

  for (let i = 0; i < target * 3 && perShape[0].length + perShape[1].length < target; i++) {
    // Bias towards -Z (ahead of the player, behind the summit) but keep the whole
    // horizon populated: the camera looks back down the route on the finale orbit.
    const spread = rand();
    const ang = (spread * spread * 0.65 + rand() * 0.35) * Math.PI * 2;
    const r = 2600 + rand() * 2600;
    const x = Math.cos(ang) * r;
    const z = cz + Math.sin(ang) * r;

    // Tall enough to clear the terrain's own far ridges (which reach ~770 units
    // out here) rather than hiding behind them.
    const height = 340 + rand() * 420;
    const radius = height * (0.5 + rand() * 0.35);
    // Sample the coarse terrain under the footprint and sit on its lowest point,
    // then bury the skirt: a peak whose base floats is worse than no peak.
    let base = terrain.height(x, z);
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2;
      base = Math.min(base, terrain.height(x + Math.cos(a) * radius * 0.5, z + Math.sin(a) * radius * 0.5));
    }

    const shape = i % 2;
    perShape[shape].push({
      position: new THREE.Vector3(x, base - height * 0.06, z),
      quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rand() * Math.PI * 2),
      scale: new THREE.Vector3(radius * (0.85 + rand() * 0.3), height, radius * (0.85 + rand() * 0.3)),
    });
  }

  const objects: THREE.Object3D[] = [];
  let count = 0;
  for (let s = 0; s < shapes.length; s++) {
    if (perShape[s].length === 0) continue;
    objects.push(
      ...buildBatch(shapes[s], material, perShape[s], {
        name: `distant-peak-${s}`,
        bands: 1,
        // Nothing this far out is inside a shadow cascade, and it receives no
        // shadow either — paying for either would be pure waste.
        castShadow: false,
        receiveShadow: false,
      }),
    );
    count += perShape[s].length;
  }

  return { objects, count, geometries: shapes };
}
