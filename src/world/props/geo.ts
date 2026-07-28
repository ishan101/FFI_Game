/**
 * GEOMETRY KITCHEN
 * ================
 * Small, dependency-free helpers every prop builder uses: welding, merging,
 * displacement, convex fracturing and snow-drape extraction.
 *
 * Everything here is pure geometry manipulation on THREE.BufferGeometry with
 * `position` (+ optional `uv`) attributes; normals are always recomputed at the
 * end of a chain, so builders never have to think about them.
 *
 * Why hand-rolled instead of BufferGeometryUtils: we only ever need
 * position/normal/uv and an index, the prop shapes are built once at load, and
 * keeping it local means the props subsystem has no import surface outside
 * `three` itself.
 */

import * as THREE from 'three';

/* ------------------------------------------------------------------ */
/* Attribute plumbing                                                 */
/* ------------------------------------------------------------------ */

function positions(geo: THREE.BufferGeometry): Float32Array {
  const a = geo.getAttribute('position');
  return a.array as Float32Array;
}

/** Ensures the geometry is indexed (non-indexed input gets a trivial index). */
export function indexed(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  if (geo.getIndex()) return geo;
  const n = geo.getAttribute('position').count;
  const idx = n > 65535 ? new Uint32Array(n) : new Uint16Array(n);
  for (let i = 0; i < n; i++) idx[i] = i;
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  return geo;
}

/**
 * Welds coincident vertices so smooth normals can be computed.
 *
 * three's polyhedron/cylinder primitives are non-indexed (or split along the UV
 * seam), which means computeVertexNormals() gives per-face normals and every
 * displaced rock reads as a faceted golf ball. Welding on a quantised position
 * grid fixes that and shrinks the vertex count 4-6x at the same time.
 *
 * UVs are dropped: props are shaded triplanar by world position, so the only
 * geometries that need UVs are the ones we author by hand (cards, flags), and
 * those are never welded.
 */
export function weld(geo: THREE.BufferGeometry, epsilon = 1e-4): THREE.BufferGeometry {
  const src = indexed(geo);
  const pos = positions(src);
  const srcIdx = src.getIndex()!;
  const inv = 1 / epsilon;
  const map = new Map<string, number>();
  const out: number[] = [];
  const remap = new Int32Array(pos.length / 3);

  for (let i = 0; i < pos.length / 3; i++) {
    const x = pos[i * 3];
    const y = pos[i * 3 + 1];
    const z = pos[i * 3 + 2];
    const key = `${Math.round(x * inv)},${Math.round(y * inv)},${Math.round(z * inv)}`;
    let vi = map.get(key);
    if (vi === undefined) {
      vi = out.length / 3;
      map.set(key, vi);
      out.push(x, y, z);
    }
    remap[i] = vi;
  }

  const idx: number[] = [];
  for (let i = 0; i < srcIdx.count; i += 3) {
    const a = remap[srcIdx.getX(i)];
    const b = remap[srcIdx.getX(i + 1)];
    const c = remap[srcIdx.getX(i + 2)];
    // Welding can collapse a sliver triangle to a line; drop those.
    if (a === b || b === c || a === c) continue;
    idx.push(a, b, c);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  src.dispose();
  return g;
}

export interface MergePart {
  geo: THREE.BufferGeometry;
  matrix?: THREE.Matrix4;
  /** Remaps this part's UVs into a sub-rect of the atlas: [uMin, vMin, uW, vH]. */
  uvRect?: [number, number, number, number];
}

/**
 * Merges parts into one geometry (position / normal / uv / index). Parts without
 * UVs get zeros so the attribute layout stays uniform — required, because a
 * merged geometry with a partially-missing attribute silently renders garbage.
 */
export function mergeGeos(parts: MergePart[]): THREE.BufferGeometry {
  const pos: number[] = [];
  const nrm: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const nm = new THREE.Matrix3();
  const v = new THREE.Vector3();

  for (const part of parts) {
    const g = indexed(part.geo);
    const p = g.getAttribute('position');
    let n = g.getAttribute('normal');
    if (!n) {
      g.computeVertexNormals();
      n = g.getAttribute('normal');
    }
    const t = g.getAttribute('uv');
    const base = pos.length / 3;
    const m = part.matrix;
    if (m) nm.getNormalMatrix(m);

    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i);
      if (m) v.applyMatrix4(m);
      pos.push(v.x, v.y, v.z);
      v.fromBufferAttribute(n, i);
      if (m) v.applyMatrix3(nm).normalize();
      nrm.push(v.x, v.y, v.z);
      let u = t ? t.getX(i) : 0;
      let w = t ? t.getY(i) : 0;
      if (part.uvRect) {
        u = part.uvRect[0] + u * part.uvRect[2];
        w = part.uvRect[1] + w * part.uvRect[3];
      }
      uv.push(u, w);
    }

    const gi = g.getIndex()!;
    for (let i = 0; i < gi.count; i++) idx.push(base + gi.getX(i));
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  out.setIndex(idx);
  out.computeBoundingSphere();
  out.computeBoundingBox();
  return out;
}

/* ------------------------------------------------------------------ */
/* Shaping                                                            */
/* ------------------------------------------------------------------ */

/**
 * Reverses triangle winding and recomputes normals.
 *
 * Needed whenever a parametric surface is authored with its (u,v) orientation
 * "inside out", and whenever a shape is mirrored by a negative scale: both leave
 * the geometry back-facing, which on a single-sided material means invisible or
 * black. Always verify winding on hand-authored surfaces — it is the single most
 * common silent geometry bug.
 */
export function flipWinding(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  const idx = indexed(geo).getIndex()!;
  for (let i = 0; i < idx.count; i += 3) {
    const b = idx.getX(i + 1);
    idx.setX(i + 1, idx.getX(i + 2));
    idx.setX(i + 2, b);
  }
  idx.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

/** Uniformly rescales so the geometry's height becomes `height`, keeping y = 0
 *  (the ground contact / attachment level) fixed. */
export function normalizeHeight(geo: THREE.BufferGeometry, height = 1): THREE.BufferGeometry {
  geo.computeBoundingBox();
  const bb = geo.boundingBox!;
  const h = bb.max.y;
  if (h <= 1e-6) return geo;
  const k = height / h;
  geo.scale(1, k, 1);
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

export type Displacer = (p: THREE.Vector3, i: number) => void;

/** In-place per-vertex displacement; recomputes normals and bounds. */
export function displace(geo: THREE.BufferGeometry, fn: Displacer): THREE.BufferGeometry {
  const attr = geo.getAttribute('position');
  const v = new THREE.Vector3();
  for (let i = 0; i < attr.count; i++) {
    v.fromBufferAttribute(attr, i);
    fn(v, i);
    attr.setXYZ(i, v.x, v.y, v.z);
  }
  attr.needsUpdate = true;
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

export interface ClipPlane {
  /** Unit normal, pointing out of the solid. */
  n: THREE.Vector3;
  /** Plane offset along n. */
  d: number;
}

/**
 * Fractures a closed convex-ish blob by projecting every vertex that sticks out
 * past a plane back onto it.
 *
 * This is the whole trick behind the rock silhouettes: real alpine rock is not a
 * lumpy sphere, it is a block bounded by joint planes and bedding planes with
 * sharp arêtes where they meet. A cluster of vertices all landing exactly on one
 * plane produces a genuinely flat face and a hard crease at the intersection,
 * which a noise-displaced sphere can never give you.
 */
export function clipPlanes(geo: THREE.BufferGeometry, planes: ClipPlane[]): THREE.BufferGeometry {
  const attr = geo.getAttribute('position');
  const v = new THREE.Vector3();
  for (let i = 0; i < attr.count; i++) {
    v.fromBufferAttribute(attr, i);
    for (const pl of planes) {
      const over = v.dot(pl.n) - pl.d;
      if (over > 0) v.addScaledVector(pl.n, -over);
    }
    attr.setXYZ(i, v.x, v.y, v.z);
  }
  attr.needsUpdate = true;
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

/**
 * Extracts the upward-facing shell of a geometry and pushes it out along its
 * normals: a geometric snow load.
 *
 * The material's slope blend already paints snow on upward faces, but paint
 * alone leaves the silhouette bare rock. Real snow accumulation rounds the
 * outline, buries small edges, and casts its own shadow on the rock below —
 * which needs actual geometry, thin at the boundary (so the shell disappears
 * into the rock instead of ending in a visible cliff) and thickest where the
 * surface points at the sky.
 */
export function snowShell(
  geo: THREE.BufferGeometry,
  opts: { minNy?: number; thickness?: number; sag?: number } = {},
): THREE.BufferGeometry | null {
  const minNy = opts.minNy ?? 0.34;
  const thickness = opts.thickness ?? 0.06;
  const sag = opts.sag ?? 0.35;
  const src = indexed(geo);
  const pos = src.getAttribute('position');
  const nrm = src.getAttribute('normal');
  const index = src.getIndex()!;

  const keep = new Int32Array(pos.count).fill(-1);
  const tri: number[] = [];
  for (let i = 0; i < index.count; i += 3) {
    const a = index.getX(i);
    const b = index.getX(i + 1);
    const c = index.getX(i + 2);
    // Face-average normal, so a triangle straddling the threshold is included
    // or dropped as a whole and the shell boundary stays a clean loop.
    const ny = (nrm.getY(a) + nrm.getY(b) + nrm.getY(c)) / 3;
    if (ny < minNy) continue;
    tri.push(a, b, c);
    keep[a] = keep[b] = keep[c] = 0;
  }
  if (tri.length === 0) return null;

  const outPos: number[] = [];
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  let next = 0;
  for (let i = 0; i < pos.count; i++) {
    if (keep[i] !== 0) continue;
    keep[i] = next++;
    v.fromBufferAttribute(pos, i);
    n.fromBufferAttribute(nrm, i).normalize();
    // Taper: zero thickness at the shell edge, full thickness on sky-facing
    // ground. Without the taper the drape ends in a floating rim.
    const t = Math.min(1, Math.max(0, (n.y - minNy) / 0.45));
    const grow = thickness * t * t * (3 - 2 * t);
    v.addScaledVector(n, grow);
    // Snow settles: pull the offset towards vertical and let it slump a little,
    // so slabs read as loaded with snow rather than shrink-wrapped.
    v.y += grow * sag;
    outPos.push(v.x, v.y, v.z);
  }

  const outIdx: number[] = [];
  for (let i = 0; i < tri.length; i++) outIdx.push(keep[tri[i]]);

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
  g.setIndex(outIdx);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

/* ------------------------------------------------------------------ */
/* Primitives                                                         */
/* ------------------------------------------------------------------ */

/** Welded, smooth-shaded unit sphere — the starting block for every rock. */
export function blob(detail: number): THREE.BufferGeometry {
  return weld(new THREE.IcosahedronGeometry(1, detail), 1e-3);
}

/**
 * A parametric surface sampled on a (u,v) grid. Used for cornices, drifts and
 * flags, where the shape is best expressed as a formula rather than as a
 * displaced primitive.
 */
export function parametric(
  nu: number,
  nv: number,
  fn: (u: number, v: number, out: THREE.Vector3) => void,
): THREE.BufferGeometry {
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const p = new THREE.Vector3();
  for (let j = 0; j <= nv; j++) {
    for (let i = 0; i <= nu; i++) {
      const u = i / nu;
      const v = j / nv;
      fn(u, v, p);
      pos.push(p.x, p.y, p.z);
      uv.push(u, v);
    }
  }
  const row = nu + 1;
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const a = j * row + i;
      idx.push(a, a + row, a + 1, a + 1, a + row, a + row + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

/** Vertical quad standing on the XZ origin, facing +Z, with UVs. */
export function card(width: number, height: number): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(width, height, 1, 1);
  g.translate(0, height * 0.5, 0);
  return g;
}
