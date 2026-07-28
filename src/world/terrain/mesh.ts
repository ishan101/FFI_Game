/**
 * TERRAIN GEOMETRY / LOD
 * ======================
 * Concentric rectangular rings of decreasing resolution, built once at load.
 *
 * Why static rings rather than a camera-following clipmap: the playable world is
 * a bounded 800 x 1000 corridor, and every ring is sized so the camera can never
 * leave it. A clipmap would re-sample and re-upload ~50k vertices every couple of
 * metres of movement — a 5-10 ms hitch roughly twice a second, for geometry that
 * is *identical* to what is already resident. Building the rings once trades a
 * few MB of VRAM for a permanently flat frame time. `TerrainSystem` still checks
 * every frame that the camera is inside ring 0 and rebuilds if it somehow is not,
 * so the invariant is enforced rather than assumed.
 *
 * Rings are elongated along z, because the level is: a square ring 0 large enough
 * to cover an 830-unit corridor would waste three quarters of its vertices on
 * cliff faces nobody can reach.
 *
 * Cracks between rings are closed with vertical skirts on every ring boundary
 * (outer edge and hole edge). A skirt is strictly cheaper and more robust than
 * stitching index buffers between two different vertex densities.
 */

import * as THREE from 'three';
import type { QualitySettings } from '../../core/types';
import { terrainHeight } from './heightfield';

export interface Rect {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface TerrainLevelSpec {
  rect: Rect;
  cellX: number;
  cellZ: number;
  /** Region left empty for the finer ring inside this one. */
  hole: Rect | null;
  /** Depth of the crack-hiding skirt. */
  skirt: number;
  /** Split into chunks of about this length along z, for frustum culling. */
  chunkZ: number;
  /** Rings this close to the player are worth casting shadows from. */
  castShadow: boolean;
  lod: number;
}

/** Centre of the ring system: the middle of the route, not the world origin. */
const CENTRE_Z = -288;
/** Half-length of ring 0 along z: covers z = +128 .. -704. */
const HALF_Z0 = 416;
const RING_EXTENT_SCALE = 3.2;
const RING_CELL_SCALE = 4;
/** Nothing past this matters: exponential fog has removed it entirely. */
const MAX_EXTENT = 6000;

export function terrainLevelSpecs(q: QualitySettings): TerrainLevelSpec[] {
  // Mobile halves the sampling density everywhere; the shader detail carries the
  // look, the geometry only has to carry the silhouette.
  const fine = q.tier === 'mobile' ? 2 : 1;
  // Ring 0 half-width scales with the quality's segment budget: higher tiers get
  // a *wider* band of full detail rather than a pointlessly denser one (the
  // height field has no features below ~3 units, so sub-unit cells buy nothing).
  //
  // Tried and rejected: pushing this floor out past CORRIDOR_WILD (96) so the
  // ring-0/ring-1 seam would land on the coarse flanks rather than in the middle
  // of the dramatic wall band. It cost +186k triangles on the high tier (625k ->
  // 811k for the whole frame, a 30% increase) and, because the wall is steeper at
  // x = 104 than at x = 64, the ring-1 undershoot there exceeded the skirt depth
  // and opened a see-through crack — a strictly worse artefact than the one it
  // was fixing. The seam is instead handled by the skirt depth and skirt normals
  // below, which are free.
  const halfX0 = Math.max(48, Math.round(q.terrainSegments * 0.25));
  // Always at least 4 rings: with 3 the horizon ends at ~1000 units, which is
  // still inside the fog's visible range and shows as a hard edge against the sky.
  const rings = Math.max(4, Math.min(5, q.terrainLodRings));

  const specs: TerrainLevelSpec[] = [];
  let prev: Rect | null = null;
  for (let i = 0; i < rings; i++) {
    const s = Math.pow(RING_EXTENT_SCALE, i);
    const c = Math.pow(RING_CELL_SCALE, i);
    const hx = Math.min(MAX_EXTENT, halfX0 * s);
    const hz = Math.min(MAX_EXTENT, HALF_Z0 * s);
    const cellX = fine * c;
    const cellZ = fine * 2 * c;
    const rect: Rect = {
      minX: -hx,
      maxX: hx,
      minZ: CENTRE_Z - hz,
      maxZ: CENTRE_Z + hz,
    };
    specs.push({
      rect,
      cellX,
      cellZ,
      hole: prev,
      // Deep enough to hide the worst inter-ring deviation, which scales with the
      // cell size of the COARSER ring across the boundary — that is RING_CELL_SCALE
      // times this ring's cell, not this ring's cell. 2 + 1.5x undershot badly on
      // the steep valley walls, where a 4x coarser sample can miss a rib by more
      // than 10 units and the curtain then fails to reach the neighbouring
      // surface at all: the seam becomes a see-through crack with sky behind it.
      // Extra depth is free — the curtain has the same two triangles either way.
      skirt: 4 + cellZ * 5,
      chunkZ: i === 0 ? 110 : Math.max(200, hz * 0.5),
      castShadow: i <= 1,
      lod: i,
    });
    prev = rect;
    if (hx >= MAX_EXTENT && hz >= MAX_EXTENT) break;
  }
  return specs;
}

/* ------------------------------------------------------------------ */

interface Builder {
  pos: number[];
  nrm: number[];
  idx: number[];
  /** Vertex index for grid slot, or -1 when the slot is inside the hole. */
  map: Int32Array;
}

function inside(r: Rect, x: number, z: number): boolean {
  return x >= r.minX && x <= r.maxX && z >= r.minZ && z <= r.maxZ;
}

/**
 * Builds the geometries for one ring, chunked along z.
 * Heights come straight from terrainHeight(), so the rendered surface IS the
 * collision surface. Normals are central differences on the sampled grid rather
 * than analytic ones: this guarantees the shading matches the tessellation the
 * ring actually has, which is what stops coarse rings from looking like faceted
 * flat shading with a detailed normal map painted over the top.
 */
export function buildTerrainLevel(spec: TerrainLevelSpec): THREE.BufferGeometry[] {
  const { rect, cellX, cellZ, hole } = spec;
  const nx = Math.max(2, Math.round((rect.maxX - rect.minX) / cellX) + 1);
  const nzTotal = Math.max(2, Math.round((rect.maxZ - rect.minZ) / cellZ) + 1);

  // Rows per chunk, chosen so chunk boundaries fall on grid rows (chunks share
  // their boundary row, so no crack appears between them).
  const rowsPerChunk = Math.max(2, Math.round(spec.chunkZ / cellZ));

  const geometries: THREE.BufferGeometry[] = [];

  // Height cache for one chunk plus a one-row/column border, so central
  // differences are available at the chunk edges.
  for (let startRow = 0; startRow < nzTotal - 1; startRow += rowsPerChunk) {
    const endRow = Math.min(nzTotal - 1, startRow + rowsPerChunk);
    const rows = endRow - startRow + 1;

    // Extended sample grid: (nx + 2) x (rows + 2).
    const ex = nx + 2;
    const ez = rows + 2;
    const h = new Float32Array(ex * ez);
    for (let j = 0; j < ez; j++) {
      const z = rect.minZ + (startRow + j - 1) * cellZ;
      for (let i = 0; i < ex; i++) {
        const x = rect.minX + (i - 1) * cellX;
        h[j * ex + i] = terrainHeight(x, z);
      }
    }
    const hAt = (i: number, j: number): number => h[(j + 1) * ex + (i + 1)];

    const b: Builder = { pos: [], nrm: [], idx: [], map: new Int32Array(nx * rows).fill(-1) };

    for (let j = 0; j < rows; j++) {
      const z = rect.minZ + (startRow + j) * cellZ;
      for (let i = 0; i < nx; i++) {
        const x = rect.minX + i * cellX;
        if (hole && inside(hole, x, z)) continue;
        const y = hAt(i, j);
        b.map[j * nx + i] = b.pos.length / 3;
        b.pos.push(x, y, z);
        const dx = (hAt(i - 1, j) - hAt(i + 1, j)) / (2 * cellX);
        const dz = (hAt(i, j - 1) - hAt(i, j + 1)) / (2 * cellZ);
        const inv = 1 / Math.sqrt(dx * dx + 1 + dz * dz);
        b.nrm.push(dx * inv, inv, dz * inv);
      }
    }

    for (let j = 0; j < rows - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        const a = b.map[j * nx + i];
        const c = b.map[j * nx + i + 1];
        const d = b.map[(j + 1) * nx + i];
        const e = b.map[(j + 1) * nx + i + 1];
        if (a < 0 || c < 0 || d < 0 || e < 0) continue;
        // Alternate the diagonal so the tessellation does not read as a
        // one-directional herringbone in grazing light.
        if (((i + j) & 1) === 0) b.idx.push(a, d, c, c, d, e);
        else b.idx.push(a, d, e, a, e, c);
      }
    }

    addSkirts(b, spec, nx, rows, startRow, nzTotal - 1);

    if (b.idx.length === 0) continue;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(b.nrm, 3));
    g.setIndex(b.idx);
    g.computeBoundingSphere();
    g.computeBoundingBox();
    geometries.push(g);
  }

  return geometries;
}

/**
 * Vertical curtains hanging from every open boundary of the ring — its outer
 * edge and the edge of the hole where the finer ring sits inside it.
 *
 * An edge is a boundary when exactly one of the two quads sharing it exists.
 * That single rule covers the outer rectangle and the hole rectangle without
 * having to reason about their coordinates. Chunk seams are excluded: adjacent
 * chunks share their boundary row exactly, so there is nothing to hide there.
 *
 * Both windings are emitted, because the correct one differs between the outer
 * edge and the hole edge and a hidden curtain costs a handful of triangles.
 */
function addSkirts(
  b: Builder,
  spec: TerrainLevelSpec,
  nx: number,
  rows: number,
  startRow: number,
  lastRow: number,
): void {
  const skirt = spec.skirt;
  const vAt = (i: number, j: number): number => b.map[j * nx + i];
  const quadExists = (i: number, j: number): boolean => {
    if (i < 0 || j < 0 || i >= nx - 1 || j >= rows - 1) return false;
    return (
      vAt(i, j) >= 0 && vAt(i + 1, j) >= 0 && vAt(i, j + 1) >= 0 && vAt(i + 1, j + 1) >= 0
    );
  };
  // A chunk seam is a z boundary that is not the ring's real edge.
  const seamMinZ = startRow !== 0;
  const seamMaxZ = startRow + rows - 1 !== lastRow;

  /**
   * `ox`/`oz` point horizontally towards the open side of the edge — the side
   * where the neighbouring quad is missing, i.e. the direction the curtain is
   * actually seen from.
   *
   * The normal matters far more than it looks. It used to be a hard-coded
   * (0, 0.4, 0), which normalises to straight up and therefore told the snow
   * shader that this dead-vertical curtain was dead-flat ground. All of the
   * shader's snow detail is projected top-down from world XZ, and that projection
   * is degenerate on a vertical face: it smeared into hard corrugated vertical
   * stripes, which is what the exposed ring-0 seam was rendering as in both
   * shipped shots — a band of what looked like ribbed sheet metal a few dozen
   * metres from the camera.
   *
   * The true normal for a vertical curtain is horizontal, and a horizontal normal
   * drives the shader's projection-validity fade to zero, so the curtain resolves
   * to clean untextured snow and reads as a wind-slab face. Tilted 0.35 up so it
   * still catches some sun and sky rather than going flat blue.
   *
   * (Inheriting the parent surface vertex's normal was tried first and does not
   * work: on a ridge crest the parent normal is near-vertical, so the curtain
   * takes the full degenerate projection again and the stripes come straight back.)
   */
  const curtain = (a: number, c: number, ox: number, oz: number): void => {
    if (a < 0 || c < 0) return;
    const base = b.pos.length / 3;
    const inv = 1 / Math.hypot(ox, 0.35, oz);
    for (const v of [a, c]) {
      b.pos.push(b.pos[v * 3], b.pos[v * 3 + 1] - skirt, b.pos[v * 3 + 2]);
      b.nrm.push(ox * inv, 0.35 * inv, oz * inv);
    }
    b.idx.push(a, base, c, c, base, base + 1);
    b.idx.push(c, base, a, base + 1, base, c);
  };

  // Horizontal edges (constant j): shared by quad(i, j-1) and quad(i, j).
  for (let j = 0; j < rows; j++) {
    if ((j === 0 && seamMinZ) || (j === rows - 1 && seamMaxZ)) continue;
    for (let i = 0; i < nx - 1; i++) {
      const lo = quadExists(i, j - 1);
      const hi = quadExists(i, j);
      // Open towards +z when the quad on the +z side is the missing one.
      if (lo !== hi) curtain(vAt(i, j), vAt(i + 1, j), 0, lo ? 1 : -1);
    }
  }
  // Vertical edges (constant i): shared by quad(i-1, j) and quad(i, j).
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < rows - 1; j++) {
      const lo = quadExists(i - 1, j);
      const hi = quadExists(i, j);
      if (lo !== hi) curtain(vAt(i, j), vAt(i, j + 1), lo ? 1 : -1, 0);
    }
  }
}
