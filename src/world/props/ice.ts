/**
 * ICE & SNOW FEATURES
 * ===================
 * The features in this file are what separate "a white hill" from "high
 * altitude": seracs, wind-carved cornices overhanging the ridges, crevasse lips,
 * and wind-packed drifts piled against every obstacle.
 *
 * All of them are wind-aware. One prevailing direction (shared with the terrain
 * shader's sastrugi and with WeatherSystem) decides which side of a rock the
 * drift piles on, which way a cornice overhangs, and which face of a serac is
 * polished — and that single consistency is what makes the mountain feel like it
 * has weather rather than decoration.
 */

import * as THREE from 'three';
import { Simplex, fbm2, mulberry32, saturate, smoothstep } from '../../core/noise';
import type { QualityTier, TerrainService } from '../../core/types';
import { clipPlanes, displace, flipWinding, mergeGeos, normalizeHeight, parametric, weld } from './geo';
import type { ClipPlane, MergePart } from './geo';
import { buildBatch, distanceFalloff, scatter, siteAllowed, siteQuaternion, summitDistance } from './placement';
import type { Placement } from './placement';
import { WIND } from './rocks';
import type { RockPlacement } from './rocks';
import { CORRIDOR_FLAT, corridorDistance } from '../terrain/heightfield';

const N = new Simplex(33771);
const UP = new THREE.Vector3(0, 1, 0);

/* ------------------------------------------------------------------ */
/* Seracs                                                             */
/* ------------------------------------------------------------------ */

/**
 * A serac tower: a cluster of fractured glacial ice blocks, leaning on each
 * other the way a broken icefall does. Unit height 1, base at y = 0.
 */
export function buildSerac(seed: number, blocks: number): THREE.BufferGeometry {
  const rand = mulberry32(seed);
  const parts: MergePart[] = [];

  for (let i = 0; i < blocks; i++) {
    const g = weld(new THREE.BoxGeometry(1, 1, 1, 2, 2, 2), 1e-3);
    // Shear the block with two random planes: ice fractures along conchoidal
    // planes, so the faces are large, flat and mutually oblique.
    const planes: ClipPlane[] = [];
    for (let k = 0; k < 2; k++) {
      const a = rand() * Math.PI * 2;
      const n = new THREE.Vector3(Math.cos(a), (rand() - 0.5) * 0.8, Math.sin(a)).normalize();
      planes.push({ n, d: 0.24 + rand() * 0.2 });
    }
    clipPlanes(g, planes);
    // Slight surface relief: melt runnels and rime, not noise for its own sake.
    displace(g, (p) => {
      const s = 0.022;
      p.x += N.noise3D(p.x * 3.1, p.y * 2.2, p.z * 3.1) * s;
      p.y += N.noise3D(p.x * 2.4 + 9, p.y * 4.5, p.z * 2.4) * s * 0.6;
      p.z += N.noise3D(p.x * 3.3 - 4, p.y * 2.6, p.z * 3.3) * s;
    });

    const h = 0.42 + rand() * 0.62;
    const w = 0.3 + rand() * 0.34;
    const lean = (rand() - 0.5) * 0.5;
    const yaw = rand() * Math.PI * 2;
    // Blocks step outward and upward: an icefall tower, not a neat stack.
    const px = (rand() - 0.5) * 0.5;
    const pz = (rand() - 0.5) * 0.5;
    const py = i === 0 ? h * 0.5 - 0.06 : 0.1 + rand() * 0.55;
    parts.push({
      geo: g,
      matrix: new THREE.Matrix4()
        .makeTranslation(px, py, pz)
        .multiply(new THREE.Matrix4().makeRotationY(yaw))
        .multiply(new THREE.Matrix4().makeRotationZ(lean))
        .multiply(new THREE.Matrix4().makeScale(w, h, w * (0.7 + rand() * 0.5))),
    });
  }

  const merged = mergeGeos(parts);
  merged.computeBoundingBox();
  const bb = merged.boundingBox!;
  merged.translate(0, -bb.min.y, 0);
  merged.computeBoundingSphere();
  return merged;
}

/* ------------------------------------------------------------------ */
/* Cornices                                                           */
/* ------------------------------------------------------------------ */

/**
 * Wind-carved cornice: a closed shell whose top surface rises from the ridge,
 * arcs over the lee edge and curls down into a lip, with a scoured concave
 * underside.
 *
 * Local frame: +x is the lee (overhang) direction, +z runs along the ridge, the
 * ridge line sits at x = -0.5. Unit box, scaled per instance.
 *
 * The ends taper to nothing so the shell melts into the ridge instead of showing
 * an open cross-section.
 */
export function buildCornice(seed: number, nu = 16, nv = 14): THREE.BufferGeometry {
  const n = new Simplex(seed);
  const g = parametric(nu, nv, (u, v, out) => {
    // Ridge line meander and height variation along the crest.
    const wob = n.noise2D(u * 3.1, 0.5) * 0.5;
    const heightVar = 0.78 + n.noise2D(u * 2.2 + 7, 3.3) * 0.28;
    // End taper: the cornice grows out of the ridge at both ends.
    const taper = Math.pow(Math.sin(Math.PI * u), 0.4);

    // v < 0.5 walks the top surface out to the lip; v > 0.5 returns along the
    // scoured underside, closing the shell.
    const top = v < 0.5;
    const s = top ? v * 2 : (1 - v) * 2;
    const ang = s * Math.PI * 0.93;
    let x = 0.62 * (1 - Math.cos(ang)) - 0.5;
    let y = 0.46 * Math.sin(ang) * heightVar;
    if (!top) {
      // Underside: wind-scoured concave, and it stops short of the tip so the
      // lip has thickness.
      const scoop = Math.sin(s * Math.PI);
      y -= 0.1 + scoop * 0.19 * heightVar;
      x -= scoop * 0.05;
    }
    // Everything sinks towards the attachment point so the shell can be buried
    // in the ridge without a visible seam.
    y *= taper;
    x = x * (0.55 + 0.45 * taper) - 0.5 * (1 - taper) * 0.2;
    out.set(x, y, (u - 0.5) * (1 + wob * 0.06));
  });
  // The (u,v) walk above traces the shell clockwise seen from outside, so the
  // whole thing comes out back-facing. Flip once here rather than reordering the
  // parameterisation, which would make the profile maths unreadable.
  flipWinding(g);
  // The taper flattens the profile to ~0.43 of its nominal height; normalise so
  // an instance's y scale is literally the cornice's height above the ridge.
  normalizeHeight(g, 1);
  return g;
}

/**
 * Finds ridge crests with the ground falling away beyond them: exactly where
 * wind-loaded snow builds a cornice.
 *
 * Scans outward from the corridor on both sides at intervals along z and keeps
 * the *outermost* rising point whose far side drops more than `minDrop` — i.e.
 * the main skyline ridge rather than a minor step on the wall below it. Cheap (a
 * few thousand height samples, once at load) and it keys off the same height
 * function the mesh was built from, so a cornice always sits on a crest that is
 * actually there.
 */
function findCrests(
  terrain: TerrainService,
  step: number,
  minDrop: number,
): Array<{ x: number; z: number; y: number; dirX: number; dirZ: number }> {
  const out: Array<{ x: number; z: number; y: number; dirX: number; dirZ: number }> = [];
  const n = new THREE.Vector3();
  for (let z = 140; z > -660; z -= step) {
    for (const side of [-1, 1]) {
      let best: { x: number; z: number; y: number; dirX: number; dirZ: number } | null = null;
      let prev = -Infinity;
      for (let d = 44; d < 210; d += 5) {
        const x = side * d;
        const h = terrain.height(x, z);
        const beyond = terrain.height(side * (d + 14), z);
        if (h > prev && h - beyond > minDrop) {
          terrain.normal(x, z, n);
          const l = Math.hypot(n.x, n.z);
          if (l > 1e-3) {
            // Overhang points downhill. The surface normal's horizontal
            // projection already points that way: for h increasing along +x the
            // central-difference normal is (h(x-e) - h(x+e), .., ..) which is
            // negative, i.e. down the slope. (Negating it — the intuitive thing —
            // aims the cornice into the hillside and buries it.)
            best = { x, z, y: h, dirX: n.x / l, dirZ: n.z / l };
          }
        }
        prev = h;
      }
      if (best) out.push(best);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Drifts                                                             */
/* ------------------------------------------------------------------ */

/**
 * Wind-packed drift: a long tail of snow in the lee of an obstacle, with a sharp
 * scour lip on the windward end. Local +x is downwind. Unit length ~1 along x,
 * base at y = 0.
 */
export function buildDrift(seed: number): THREE.BufferGeometry {
  const n = new Simplex(seed);
  const g = parametric(18, 8, (u, v, out) => {
    // u runs downwind 0..1; v crosses the drift from one ground line to the other.
    // Height builds fast in the lee of the obstacle and feathers out downwind;
    // width is greatest just behind it. Both reach zero at u = 0 and u = 1, so the
    // sheet meets the ground all the way round and never shows an edge.
    const h = Math.pow(Math.sin(Math.PI * Math.pow(u, 0.6)), 1.2);
    const w = 0.5 * Math.pow(Math.sin(Math.PI * Math.pow(u, 0.45)), 0.8) + 0.015;
    const t = v * 2 - 1;
    const dome = Math.pow(Math.max(0, 1 - t * t), 0.6);
    out.set(u - 0.12 + n.noise2D(u * 2.1, v * 0.7) * 0.02, h * 0.34 * dome, t * w);
  });
  // Ripple the surface a little so the silhouette is not a perfect teardrop; the
  // sastrugi in the material does the fine work.
  displace(g, (p) => {
    p.y += N.noise2D(p.x * 4.2, p.z * 5.5) * 0.018;
    p.z += N.noise2D(p.x * 3.1 + 5, p.z * 2.2) * 0.02;
  });
  // Unit height, so a placement's y scale is the drift's depth in metres.
  normalizeHeight(g, 1);
  return g;
}

/* ------------------------------------------------------------------ */
/* Crevasse                                                           */
/* ------------------------------------------------------------------ */

export interface CrevasseGeometry {
  lips: THREE.BufferGeometry;
  throat: THREE.BufferGeometry;
}

/**
 * Crevasse lips. Two raised, overhanging snow lips with a dark slot between
 * them; unit length 1 along z, unit width across x.
 *
 * The slot interior is deliberately shallow (it stops just above the terrain
 * surface) and dark rather than deep: a real hole would have to be cut out of the
 * height field, and anything modelled *below* the terrain surface is hidden by
 * the very ground it is supposed to be a hole in. A dark blue throat with the
 * lips casting into it reads as bottomless from any angle the player can reach.
 */
export function buildCrevasse(seed: number): CrevasseGeometry {
  const n = new Simplex(seed);
  const gap = 0.075;

  const lip = (side: number): THREE.BufferGeometry =>
    parametric(16, 6, (u, v, out) => {
      const wob = n.noise2D(u * 3.4, side * 1.7) * 0.5 + 0.5;
      const taper = Math.pow(Math.sin(Math.PI * u), 0.5);
      // v: 0 at the outer ground line, 1 at the inner (overhanging) edge.
      const x = side * (gap + (0.5 - gap) * (1 - v));
      // Rises towards the slot, then the very edge curls out over it.
      const rise = Math.pow(v, 1.5) * 0.16 + Math.pow(saturate((v - 0.75) / 0.25), 2) * 0.05;
      const curl = v > 0.88 ? -0.06 * (v - 0.88) / 0.12 : 0;
      out.set(x + side * curl * -0.4, (rise + curl) * taper * (0.7 + wob * 0.6), (u - 0.5));
    });

  // The two lips are mirror images, so one of them is wound backwards.
  const lips = mergeGeos([{ geo: flipWinding(lip(-1)) }, { geo: lip(1) }]);

  // Inner walls + floor as one open U, sitting entirely above the terrain.
  const throat = parametric(16, 6, (u, v, out) => {
    const taper = Math.pow(Math.sin(Math.PI * u), 0.5);
    const side = v < 0.5 ? -1 : 1;
    const s = v < 0.5 ? v * 2 : (1 - v) * 2; // 1 at the top, 0 at the floor
    const x = side * gap * (0.35 + 0.65 * s);
    const y = 0.02 + s * 0.2 * taper;
    out.set(x, y, u - 0.5);
  });

  return { lips, throat };
}

/* ------------------------------------------------------------------ */
/* Fields                                                             */
/* ------------------------------------------------------------------ */

export interface IceMaterials {
  snow: THREE.Material;
  ice: THREE.Material;
  darkIce: THREE.Material;
}

export interface IceResult {
  objects: THREE.Object3D[];
  counts: { seracs: number; cornices: number; drifts: number; crevasses: number };
  geometries: THREE.BufferGeometry[];
}

const BUDGET: Record<QualityTier, { seracs: number; cornices: number; drifts: number; crevasses: number }> = {
  mobile: { seracs: 10, cornices: 8, drifts: 46, crevasses: 0 },
  high: { seracs: 26, cornices: 20, drifts: 140, crevasses: 7 },
  ultra: { seracs: 38, cornices: 30, drifts: 200, crevasses: 11 },
};

export function buildIce(
  terrain: TerrainService,
  tier: QualityTier,
  mats: IceMaterials,
  rocks: RockPlacement[],
): IceResult {
  const budget = BUDGET[tier];
  const rand = mulberry32(6060842);
  const objects: THREE.Object3D[] = [];
  const geometries: THREE.BufferGeometry[] = [];
  const q = new THREE.Quaternion();

  /* ---- seracs -------------------------------------------------- */
  const seracSites = scatter(terrain, {
    seed: 91771,
    rect: { minX: -260, maxX: 260, minZ: -640, maxZ: -40 },
    spacing: tier === 'mobile' ? 30 : 21,
    radius: 6,
    maxSlope: 0.85,
    minSlope: 0.12,
    minY: 45,
    limit: budget.seracs,
    density: (s) => {
      if (s.d < 44) return 0;
      // Icefalls live in basins and on benches high on the mountain, in belts.
      const belt = saturate(fbm2(N, s.x * 0.006 - 12, s.z * 0.006 + 3, { octaves: 2 }) * 2.2 + 0.3);
      const alt = smoothstep(45, 95, s.y);
      return belt * alt * distanceFalloff(s.d, 120, 300);
    },
  });
  if (seracSites.length > 0) {
    const geo = buildSerac(1234, tier === 'mobile' ? 3 : 5);
    geometries.push(geo);
    const placements: Placement[] = seracSites.map((s) => {
      const h = 3.5 + s.r * 7;
      return {
        position: new THREE.Vector3(s.x, s.y - h * 0.09, s.z),
        // Seracs stand up out of the glacier surface: barely any lean, or they
        // read as boulders.
        quaternion: siteQuaternion(s, rand() * Math.PI * 2, 0.2, new THREE.Quaternion()),
        scale: new THREE.Vector3(h * (0.7 + rand() * 0.5), h, h * (0.7 + rand() * 0.5)),
      };
    });
    objects.push(
      ...buildBatch(geo, mats.ice, placements, {
        name: 'serac',
        bands: tier === 'mobile' ? 1 : 2,
        castShadow: true,
        receiveShadow: true,
      }),
    );
  }

  /* ---- cornices ------------------------------------------------ */
  const crests = findCrests(terrain, tier === 'mobile' ? 42 : 14, 7);
  const cornicePlacements: Placement[] = [];
  for (const c of crests) {
    if (cornicePlacements.length >= budget.cornices) break;
    if (summitDistance(c.x, c.z) < 40) continue;
    // Adjacent scan lines find the same ridge, so enforce a spacing along it:
    // two overlapping cornice shells read as a modelling error.
    let tooClose = false;
    for (const p of cornicePlacements) {
      if ((p.position.x - c.x) ** 2 + (p.position.z - c.z) ** 2 < 26 * 26) { tooClose = true; break; }
    }
    if (tooClose) continue;
    // Thin them out and stagger the two sides so the route is not lined with a
    // symmetric hedge of cornices.
    if (rand() > 0.8) continue;
    const across = 5 + rand() * 6;
    // Height is now literal (the geometry is unit height): 2-4.5 m of cornice
    // standing above the ridge, with another third of that buried behind it.
    const height = 2 + rand() * 2.5;
    // Overhang direction: along the fall line. If that points back at the route
    // the cornice hangs over the gully wall above the player, which is a great
    // read — but only from far enough out that nothing reaches the corridor.
    const inward = (c.dirX < 0) === (c.x > 0);
    if (inward && corridorDistance(c.x, c.z) < 62) continue;
    const yaw = Math.atan2(c.dirZ, c.dirX);

    // Validate the footprint before committing. A crest found by scanning one
    // axis can still be a random point on a diagonal hillside, and a cornice
    // planted there ends up buried inside the slope. Three tests:
    //   1. the ground under the lip really falls away (that is the overhang)
    //   2. the ridge behind does not tower over the cornice
    //   3. the crest continues along the cornice's length, i.e. it is a ridge
    //      line and not a bump
    const front = terrain.height(c.x + c.dirX * across * 0.8, c.z + c.dirZ * across * 0.8);
    const back = terrain.height(c.x - c.dirX * across * 0.5, c.z - c.dirZ * across * 0.5);
    // 1. The ground under the lip must genuinely fall away — that void is the
    //    entire point of a cornice.
    if (front > c.y - height * 0.35) continue;
    // 2. Reject faces so steep that the ridge behind would tower over the shell:
    //    that is a plastered slope, not a corniced crest.
    if (back > c.y + height * 2.5) continue;

    // 3. Fit the length to the crest line. The ridge axis is perpendicular to the
    //    fall line, but that estimate drifts as the crest curves, so measure how
    //    fast the ground climbs along it and shorten the shell until its (tapered)
    //    ends stay within a cornice-height of the surface. This is what stops one
    //    end from floating in mid-air on a diagonal ridge.
    const ax = -c.dirZ;
    const az = c.dirX;
    const probe = 6;
    const gA = Math.abs(terrain.height(c.x + ax * probe, c.z + az * probe) - c.y) / probe;
    const gB = Math.abs(terrain.height(c.x - ax * probe, c.z - az * probe) - c.y) / probe;
    const grade = Math.max(gA, gB);
    const len = Math.min(13 + rand() * 15, grade > 1e-3 ? (1.8 * height) / grade : 40);
    if (len < 9) continue;

    q.setFromAxisAngle(UP, -yaw);
    cornicePlacements.push({
      // Sunk by a third of its height: the back of the shell has to be buried in
      // the ridge or you see the open cross-section.
      position: new THREE.Vector3(c.x, c.y - height * 0.3, c.z),
      quaternion: q.clone(),
      scale: new THREE.Vector3(across, height, len),
    });
  }
  if (cornicePlacements.length > 0) {
    const geo = buildCornice(4242, tier === 'mobile' ? 10 : 18, tier === 'mobile' ? 8 : 14);
    geometries.push(geo);
    objects.push(
      ...buildBatch(geo, mats.snow, cornicePlacements, {
        name: 'cornice',
        bands: tier === 'mobile' ? 1 : 2,
        castShadow: true,
        receiveShadow: true,
      }),
    );
  }

  /* ---- drifts -------------------------------------------------- */
  const driftPlacements: Placement[] = [];
  const windYaw = -Math.atan2(WIND.y, WIND.x);

  // 1. In the lee of every rock big enough to build one. This is the detail that
  //    ties the rocks to the ground: a rock with a drift behind it is embedded in
  //    the mountain, a rock without one is sitting on top of a photograph.
  for (const r of rocks) {
    if (driftPlacements.length >= budget.drifts * 0.62) break;
    if (r.radius < 1.5) continue;
    const len = r.radius * (2.2 + rand() * 1.8);
    const x = r.position.x + WIND.x * r.radius * 0.75;
    const z = r.position.z + WIND.y * r.radius * 0.75;
    // Test the whole tail, not just the root: a drift is long, and its downwind
    // end is what would poke into the corridor.
    if (!siteAllowed(x, z, len * 0.55) || !siteAllowed(x + WIND.x * len, z + WIND.y * len, 2)) continue;
    const y = terrain.height(x, z);
    // Drifts are draped on the ground: full lean, and sunk enough that the
    // feathered tail disappears into the surface instead of ending in a rim.
    const site = { x, z, y, n: new THREE.Vector3(), slope: 0, d: corridorDistance(x, z), r: rand() };
    terrain.normal(x, z, site.n);
    site.slope = Math.acos(Math.min(1, site.n.y));
    if (site.slope > 0.6) continue;
    driftPlacements.push({
      position: new THREE.Vector3(x, y - 0.12 - r.radius * 0.04, z),
      quaternion: siteQuaternion(site, windYaw, 0.9, new THREE.Quaternion()),
      // Drift depth scales with the size of the obstacle that made it.
      scale: new THREE.Vector3(len, r.radius * (0.42 + rand() * 0.3), r.radius * (1.5 + rand() * 1.1)),
    });
  }

  // 2. Free-standing drifts on the open snowfields, including inside the outer
  //    part of the corridor where they break up the flat route floor.
  const driftSites = scatter(terrain, {
    seed: 5150,
    rect: { minX: -220, maxX: 220, minZ: -650, maxZ: 170 },
    spacing: tier === 'mobile' ? 30 : 17,
    // A free drift is up to 10 units long and can be oriented any way the wind
    // takes it, so it needs the full half-length as clearance.
    radius: 8,
    maxSlope: 0.5,
    limit: Math.max(0, budget.drifts - driftPlacements.length),
    density: (s) => {
      const patch = saturate(fbm2(N, s.x * 0.024 + 17, s.z * 0.024 - 21, { octaves: 3 }) * 2.0 + 0.15);
      // Slightly favour the corridor rim: drifts there frame the route and give
      // the eye something to read the ground plane against.
      const rim = 1 + 0.5 * (1 - smoothstep(CORRIDOR_FLAT - 8, CORRIDOR_FLAT + 40, s.d));
      return patch * rim * distanceFalloff(s.d, 90, 230);
    },
  });
  for (const s of driftSites) {
    const len = 3 + s.r * 7;
    driftPlacements.push({
      position: new THREE.Vector3(s.x, s.y - 0.14, s.z),
      quaternion: siteQuaternion(s, windYaw + (rand() - 0.5) * 0.5, 0.9, new THREE.Quaternion()),
      scale: new THREE.Vector3(len, 0.45 + s.r * 1.1, 2 + s.r * 4),
    });
  }

  if (driftPlacements.length > 0) {
    const geo = buildDrift(778);
    geometries.push(geo);
    objects.push(
      ...buildBatch(geo, mats.snow, driftPlacements, {
        name: 'drift',
        bands: tier === 'mobile' ? 1 : 3,
        // Drifts are low and lie on the ground: their shadow contribution is
        // nearly nil and they would only fight the terrain's own shadow.
        castShadow: false,
        receiveShadow: true,
      }),
    );
  }

  /* ---- crevasses ----------------------------------------------- */
  let crevasseCount = 0;
  if (budget.crevasses > 0) {
    const sites = scatter(terrain, {
      seed: 40404,
      rect: { minX: -240, maxX: 240, minZ: -620, maxZ: -20 },
      spacing: 26,
      radius: 12,
      // Crevasses need a glacier surface: gentle ground, high up, well off route.
      // 24° is the practical limit here — the flanks of this mountain are steep,
      // and anything tighter finds no sites at all.
      maxSlope: 0.42,
      minY: 34,
      limit: budget.crevasses,
      density: (s) => (s.d < 58 ? 0 : saturate(fbm2(N, s.x * 0.009 + 61, s.z * 0.009, { octaves: 2 }) * 2 + 0.1)),
    });
    if (sites.length > 0) {
      const { lips, throat } = buildCrevasse(20261);
      geometries.push(lips, throat);
      const placements: Placement[] = sites.map((s) => {
        const len = 16 + s.r * 26;
        const width = 2.4 + s.r * 3.4;
        // Transverse to the fall line, like a real crevasse field.
        const fall = Math.atan2(-s.n.z, -s.n.x);
        return {
          position: new THREE.Vector3(s.x, s.y - 0.05, s.z),
          quaternion: siteQuaternion(s, -fall + Math.PI / 2, 0.85, new THREE.Quaternion()),
          scale: new THREE.Vector3(width, 1.6 + s.r * 1.8, len),
        };
      });
      objects.push(
        ...buildBatch(lips, mats.snow, placements, {
          name: 'crevasse-lip',
          bands: 1,
          castShadow: true,
          receiveShadow: true,
        }),
        ...buildBatch(throat, mats.darkIce, placements, {
          name: 'crevasse-throat',
          bands: 1,
          castShadow: false,
          receiveShadow: false,
        }),
      );
      crevasseCount = placements.length;
    }
  }

  return {
    objects,
    counts: {
      seracs: seracSites.length,
      cornices: cornicePlacements.length,
      drifts: driftPlacements.length,
      crevasses: crevasseCount,
    },
    geometries,
  };
}
