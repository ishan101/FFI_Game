/**
 * PLACEMENT
 * =========
 * Every ugly prop field in every game comes from the same three mistakes:
 * things floating above or sunk into the ground, things standing on slopes they
 * could never stand on, and things in the player's way. This module is the one
 * place those decisions are made, so the individual prop builders only have to
 * say what kind of ground they want.
 *
 * Rules enforced here:
 *   - y always comes from TerrainService.height(), never from an author
 *   - a prop is *embedded* (sunk by a fraction of its own size), never tangent
 *   - slope is rejected per prop type using TerrainService.normal()
 *   - the traversal corridor, the four checkpoint gates and the summit cap are
 *     keep-out volumes, widened where the player needs to read the answer
 *     platforms
 *   - density falls off away from the route and with altitude
 *
 * Sampling is a jittered grid driven by mulberry32, so the same seed always
 * produces the same world (the screenshot harness diffs frames across reloads).
 */

import * as THREE from 'three';
import { mulberry32, saturate, smoothstep } from '../../core/noise';
import {
  ANSWER_OFFSET_Z,
  CHECKPOINT_Z,
  SUMMIT_Z,
  corridorDistance,
} from '../terrain/heightfield';
import type { TerrainService } from '../../core/types';

/* ------------------------------------------------------------------ */
/* Keep-out                                                           */
/* ------------------------------------------------------------------ */

/** Nothing at all inside this distance of the walkable centreline. */
export const CORRIDOR_KEEP = 15;
/** Around a checkpoint gate the sightline to the answer platforms must be open. */
export const CHECKPOINT_KEEP = 31;
/** Radius around the summit cap centre reserved for the flagpole and finale. */
export const SUMMIT_KEEP = 36;

/**
 * Minimum distance from the route centreline a prop may stand at, as a function
 * of z. Widens through each checkpoint gate: the player arrives from +z, has to
 * read four answer boards at z = cp - 26, and must be able to see all of them
 * from a distance. The window therefore starts ~26 units *before* the marker and
 * ends ~34 units past the platforms.
 */
export function requiredClearance(z: number): number {
  let req = CORRIDOR_KEEP;
  for (const cz of CHECKPOINT_Z) {
    const a = cz + 26; // approach side (larger z)
    const b = cz + ANSWER_OFFSET_Z - 34; // past the platforms
    const mask = smoothstep(a + 16, a - 6, z) * smoothstep(b - 16, b + 6, z);
    if (mask > 0) req = Math.max(req, CORRIDOR_KEEP + (CHECKPOINT_KEEP - CORRIDOR_KEEP) * mask);
  }
  return req;
}

/** Squashed radial distance to the summit cap centre, matching the heightfield. */
export function summitDistance(x: number, z: number): number {
  const dz = (z - SUMMIT_Z) * 0.9;
  return Math.sqrt(x * x + dz * dz);
}

/** True when a prop of the given footprint radius is allowed at (x, z). */
export function siteAllowed(x: number, z: number, radius: number): boolean {
  if (corridorDistance(x, z) - radius < requiredClearance(z)) return false;
  if (summitDistance(x, z) - radius < SUMMIT_KEEP) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* Sites                                                              */
/* ------------------------------------------------------------------ */

export interface Site {
  x: number;
  z: number;
  /** Terrain height at (x, z). */
  y: number;
  /** Terrain normal. */
  n: THREE.Vector3;
  /** Slope angle in radians. */
  slope: number;
  /** Distance from the route centreline. */
  d: number;
  /** 0..1 random value attached to this site, stable for the seed. */
  r: number;
}

export interface ScatterOptions {
  seed: number;
  /** Region to cover. */
  rect: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** Grid pitch in world units; one candidate per cell. */
  spacing: number;
  /** Candidates per cell (>1 gives clustering without shrinking the pitch). */
  perCell?: number;
  /** Extra clearance beyond the corridor rule, i.e. the prop's own radius. */
  radius: number;
  /** Maximum slope in radians. */
  maxSlope: number;
  /** Minimum slope in radians — useful for props that need a face, not a floor. */
  minSlope?: number;
  /** Hard altitude window. */
  minY?: number;
  maxY?: number;
  /** 0..1 probability multiplier evaluated per candidate. */
  density?: (site: Site) => number;
  /** Stop after this many accepted sites. */
  limit: number;
}

/**
 * Jittered-grid scatter with rejection. Returns accepted sites in a stable
 * order. `density` is where each prop type expresses its own falloff (distance
 * from the route, altitude, noise-driven clumping) so that this function stays
 * generic.
 */
export function scatter(terrain: TerrainService, o: ScatterOptions): Site[] {
  const rand = mulberry32(o.seed);
  const out: Site[] = [];
  const cols = Math.max(1, Math.ceil((o.rect.maxX - o.rect.minX) / o.spacing));
  const rows = Math.max(1, Math.ceil((o.rect.maxZ - o.rect.minZ) / o.spacing));
  const perCell = o.perCell ?? 1;
  const n = new THREE.Vector3();

  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      for (let k = 0; k < perCell; k++) {
        if (out.length >= o.limit) return out;
        const x = o.rect.minX + (i + rand()) * o.spacing;
        const z = o.rect.minZ + (j + rand()) * o.spacing;
        const r = rand();
        if (x < o.rect.minX || x > o.rect.maxX || z < o.rect.minZ || z > o.rect.maxZ) continue;
        if (!siteAllowed(x, z, o.radius)) continue;

        const y = terrain.height(x, z);
        if (o.minY !== undefined && y < o.minY) continue;
        if (o.maxY !== undefined && y > o.maxY) continue;

        terrain.normal(x, z, n);
        const slope = Math.acos(Math.min(1, Math.max(-1, n.y)));
        if (slope > o.maxSlope) continue;
        if (o.minSlope !== undefined && slope < o.minSlope) continue;

        const site: Site = {
          x,
          z,
          y,
          n: n.clone(),
          slope,
          d: corridorDistance(x, z),
          r,
        };
        if (o.density) {
          const p = o.density(site);
          if (p <= 0 || rand() > p) continue;
        }
        out.push(site);
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Orientation                                                        */
/* ------------------------------------------------------------------ */

const UP = new THREE.Vector3(0, 1, 0);
const _tilt = new THREE.Vector3();
const _qTilt = new THREE.Quaternion();
const _qYaw = new THREE.Quaternion();

/**
 * Orientation for a prop standing on sloped ground.
 *
 * `lean` = 0 keeps the prop world-upright (right for trees and poles: they grow
 * towards the light, not perpendicular to the hillside), `lean` = 1 lays it flat
 * against the slope (right for rocks and drifts, which are part of the hillside).
 */
export function siteQuaternion(site: Site, yaw: number, lean: number, out: THREE.Quaternion): THREE.Quaternion {
  _tilt.copy(UP).lerp(site.n, lean).normalize();
  _qTilt.setFromUnitVectors(UP, _tilt);
  _qYaw.setFromAxisAngle(UP, yaw);
  return out.copy(_qTilt).multiply(_qYaw);
}

/**
 * How deep to bury a prop so it reads as part of the mountain.
 *
 * A prop whose base exactly touches the height field looks tangent to it — you
 * see daylight under one edge the moment the ground curves, and the shadow
 * detaches. Sinking by a fraction of the footprint (more on steeper ground,
 * where the height field falls away faster across the footprint) is what makes
 * rocks read as *embedded* and snow features as *drifted against* something.
 */
export function embedDepth(radius: number, slope: number, factor = 0.22): number {
  return radius * factor * (1 + Math.tan(Math.min(slope, 1.1)) * 1.4);
}

/* ------------------------------------------------------------------ */
/* Instanced batching                                                 */
/* ------------------------------------------------------------------ */

export interface Placement {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  scale: THREE.Vector3;
}

export interface BatchOptions {
  name: string;
  /** Split the instances into this many z-bands so frustum culling can work. */
  bands?: number;
  castShadow?: boolean;
  receiveShadow?: boolean;
  renderOrder?: number;
  /** Set when the matrices are rewritten at runtime (LOD repacking). */
  dynamic?: boolean;
}

/**
 * Turns a list of placements into one InstancedMesh per z-band.
 *
 * Banding matters: a single InstancedMesh spanning the whole 900-unit level has
 * a bounding sphere the size of the level, so it is submitted to every shadow
 * cascade and every camera pass no matter where the player is. Splitting along z
 * (the axis the player travels) lets the frustum reject most of the world's
 * props for the cost of a couple of extra draw calls.
 */
export function buildBatch(
  geo: THREE.BufferGeometry,
  material: THREE.Material,
  placements: Placement[],
  o: BatchOptions,
): THREE.InstancedMesh[] {
  if (placements.length === 0) return [];
  const bands = Math.max(1, o.bands ?? 1);
  const buckets: Placement[][] = Array.from({ length: bands }, () => []);
  if (bands === 1) {
    buckets[0] = placements;
  } else {
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const p of placements) {
      minZ = Math.min(minZ, p.position.z);
      maxZ = Math.max(maxZ, p.position.z);
    }
    const span = Math.max(1e-3, maxZ - minZ);
    for (const p of placements) {
      const b = Math.min(bands - 1, Math.floor(((p.position.z - minZ) / span) * bands));
      buckets[b].push(p);
    }
  }

  const m = new THREE.Matrix4();
  const meshes: THREE.InstancedMesh[] = [];
  for (let b = 0; b < bands; b++) {
    const list = buckets[b];
    if (list.length === 0) continue;
    const mesh = new THREE.InstancedMesh(geo, material, list.length);
    mesh.name = bands > 1 ? `${o.name}-${b}` : o.name;
    if (o.dynamic) mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < list.length; i++) {
      mesh.setMatrixAt(i, m.compose(list[i].position, list[i].quaternion, list[i].scale));
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.castShadow = o.castShadow ?? true;
    mesh.receiveShadow = o.receiveShadow ?? true;
    if (o.renderOrder !== undefined) mesh.renderOrder = o.renderOrder;
    // Correct bounds or the mesh pops in and out of view: three culls instanced
    // meshes against this sphere, and the default is the *geometry's* sphere at
    // the mesh origin, which is nowhere near the instances.
    mesh.computeBoundingSphere();
    mesh.frustumCulled = true;
    meshes.push(mesh);
  }
  return meshes;
}

/* ------------------------------------------------------------------ */
/* Shared falloffs                                                    */
/* ------------------------------------------------------------------ */

/** Props thin out away from the route: the player never sees the far field up
 *  close, and density there costs shadow-map draws for nothing. */
export function distanceFalloff(d: number, full: number, gone: number): number {
  return 1 - smoothstep(full, gone, d);
}

/** Clumping mask: props in nature are patchy, never uniform. */
export function clump(noise: (x: number, y: number) => number, x: number, z: number, freq: number, bias = 0): number {
  return saturate(noise(x * freq, z * freq) * 0.5 + 0.5 + bias);
}

export { smoothstep, saturate };
