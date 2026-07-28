/**
 * HUMAN TRACES
 * ============
 * A Himalayan route is not wilderness — it is used. Route-marker stakes lashed
 * with faded saffron rag, cairns built by people who came before, a line of
 * lungta prayer flags on a col, and the debris every expedition leaves behind.
 *
 * These props do three jobs: they scale the mountain (a 2 m stake next to a 200 m
 * wall), they tell the player where the route goes, and they imply that the boy
 * is following in someone's footsteps.
 *
 * Deliberate restraint: the prayer flags are 40 cm panels on a thin rope, placed
 * off to the side of the corridor. The only flag that gets to dominate a frame is
 * the one the boy is carrying.
 */

import * as THREE from 'three';
import { mulberry32, saturate } from '../../core/noise';
import type { QualityTier, TerrainService } from '../../core/types';
import { blob, clipPlanes, displace, mergeGeos, parametric, snowShell } from './geo';
import type { MergePart } from './geo';
import { buildBatch, embedDepth, requiredClearance, siteAllowed, siteQuaternion } from './placement';
import type { Placement, Site } from './placement';
import { WIND } from './rocks';
import { corridorDistance } from '../terrain/heightfield';

const UP = new THREE.Vector3(0, 1, 0);
const WIND_YAW = -Math.atan2(WIND.y, WIND.x);

/* ------------------------------------------------------------------ */
/* Site search                                                        */
/* ------------------------------------------------------------------ */

/**
 * Finds a legal site near an authored point by walking outwards from the route.
 * Hand-placed props want to be *near* a story beat (a checkpoint, the last bench
 * before the summit) but must still obey the keep-out rules and the slope limit,
 * and the height field is noisy enough that a hard-coded coordinate is a coin
 * flip. Returns null when nothing within reach works.
 */
function findSite(
  terrain: TerrainService,
  x0: number,
  z: number,
  radius: number,
  maxSlope: number,
): Site | null {
  const n = new THREE.Vector3();
  const side = Math.sign(x0) || 1;
  for (let step = 0; step < 26; step++) {
    for (const dz of [0, 6, -6, 14, -14]) {
      const x = x0 + side * step * 2.5;
      const zz = z + dz;
      if (!siteAllowed(x, zz, radius)) continue;
      const y = terrain.height(x, zz);
      terrain.normal(x, zz, n);
      const slope = Math.acos(Math.min(1, n.y));
      if (slope > maxSlope) continue;
      return { x, z: zz, y, n: n.clone(), slope, d: corridorDistance(x, zz), r: 0.5 };
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Route marker stakes                                                */
/* ------------------------------------------------------------------ */

/** Weathered stake, unit height, base at y = 0. */
function buildStake(seed: number): THREE.BufferGeometry {
  const rand = mulberry32(seed);
  const parts: MergePart[] = [];
  const pole = new THREE.CylinderGeometry(0.028, 0.038, 1, 6, 2);
  pole.translate(0, 0.5, 0);
  const p = pole.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    // Split, warped timber — a perfectly straight dowel reads as new.
    const y = p.getY(i);
    p.setX(i, p.getX(i) + Math.sin(y * 5.2 + 1.1) * 0.012);
    p.setZ(i, p.getZ(i) + Math.cos(y * 3.7) * 0.009);
  }
  pole.computeVertexNormals();
  parts.push({ geo: pole });

  // A short cross-piece lashed near the top: the marker's visible bar.
  const arm = new THREE.CylinderGeometry(0.016, 0.018, 0.3, 5, 1);
  parts.push({
    geo: arm,
    matrix: new THREE.Matrix4()
      .makeTranslation(0.02, 0.86, 0)
      .multiply(new THREE.Matrix4().makeRotationY(rand() * Math.PI))
      .multiply(new THREE.Matrix4().makeRotationZ(Math.PI / 2 + 0.12)),
  });
  return mergeGeos(parts);
}

/** Pennant lashed to a stake: a curved card frozen mid-flap, unit sized. */
function buildRag(seed: number): THREE.BufferGeometry {
  const n = mulberry32(seed)();
  return parametric(6, 3, (u, v, out) => {
    // Streams downwind along +x, with a standing wave along its length.
    const flap = Math.sin(u * 3.4 + n * 6.283) * 0.11 * u;
    out.set(u * 0.62, (v - 0.5) * 0.3 - flap * 0.35, flap);
  });
}

/* ------------------------------------------------------------------ */
/* Cairn                                                              */
/* ------------------------------------------------------------------ */

/** Stacked flat stones, unit height, base at y = 0. */
function buildCairn(seed: number, stones: number): THREE.BufferGeometry {
  const rand = mulberry32(seed);
  const parts: MergePart[] = [];
  let y = 0;
  for (let i = 0; i < stones; i++) {
    const t = i / (stones - 1);
    const g = blob(1);
    // Flat, slabby stones: the only shape a cairn can be built from.
    const flat = 0.1 + rand() * 0.07;
    displace(g, (p) => {
      p.set(p.x, p.y * flat, p.z * (0.8 + rand() * 0.3));
    });
    clipPlanes(g, [
      { n: new THREE.Vector3(0, 1, 0), d: flat * 0.72 },
      { n: new THREE.Vector3(0, -1, 0), d: flat * 0.72 },
      {
        n: new THREE.Vector3(Math.cos(rand() * 6.28), 0, Math.sin(rand() * 6.28)),
        d: 0.62 + rand() * 0.2,
      },
    ]);
    const w = (0.46 - 0.3 * t) * (0.85 + rand() * 0.3);
    parts.push({
      geo: g,
      matrix: new THREE.Matrix4()
        .makeTranslation((rand() - 0.5) * 0.07, y + flat * w, (rand() - 0.5) * 0.07)
        .multiply(new THREE.Matrix4().makeRotationY(rand() * Math.PI * 2))
        .multiply(new THREE.Matrix4().makeRotationZ((rand() - 0.5) * 0.16))
        .multiply(new THREE.Matrix4().makeScale(w, w, w)),
    });
    y += flat * w * 1.75;
  }
  const g = mergeGeos(parts);
  g.computeBoundingBox();
  const bb = g.boundingBox!;
  // Normalise to unit height so an instance scale is the cairn's height.
  const h = bb.max.y - bb.min.y;
  g.scale(1 / h, 1 / h, 1 / h);
  g.translate(0, -bb.min.y / h, 0);
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

/* ------------------------------------------------------------------ */
/* Prayer flags                                                       */
/* ------------------------------------------------------------------ */

interface FlagLine {
  /** World anchors. */
  a: THREE.Vector2;
  b: THREE.Vector2;
  flags: number;
  poleHeight: number;
}

/**
 * A lungta line: two poles, a sagging rope, and small five-colour panels.
 *
 * Built directly in world space and merged, because there are only a handful of
 * lines and the catenary depends on the terrain under each anchor — instancing
 * would need a per-instance rope shape anyway.
 */
function buildFlagLine(
  terrain: TerrainService,
  line: FlagLine,
  seed: number,
): { wood: MergePart[]; cloth: MergePart[] } {
  const rand = mulberry32(seed);
  const wood: MergePart[] = [];
  const cloth: MergePart[] = [];

  const ya = terrain.height(line.a.x, line.a.y);
  const yb = terrain.height(line.b.x, line.b.y);
  const topA = new THREE.Vector3(line.a.x, ya + line.poleHeight, line.a.y);
  const topB = new THREE.Vector3(line.b.x, yb + line.poleHeight, line.b.y);

  for (const [top, groundY] of [
    [topA, ya],
    [topB, yb],
  ] as Array<[THREE.Vector3, number]>) {
    const h = top.y - groundY + 0.45; // buried 45 cm
    const pole = new THREE.CylinderGeometry(0.045, 0.06, h, 6, 1);
    pole.translate(0, h * 0.5, 0);
    wood.push({
      geo: pole,
      matrix: new THREE.Matrix4()
        .makeTranslation(top.x, groundY - 0.45, top.z)
        .multiply(new THREE.Matrix4().makeRotationZ((rand() - 0.5) * 0.12)),
    });
  }

  // Rope: a sagging catenary approximated by a parabola, built from short
  // cylinders. 10 segments is plenty for a 4 cm rope.
  const segs = 10;
  const sag = topA.distanceTo(topB) * 0.11;
  const pt = (t: number): THREE.Vector3 =>
    new THREE.Vector3().lerpVectors(topA, topB, t).setY(
      topA.y + (topB.y - topA.y) * t - sag * 4 * t * (1 - t),
    );
  for (let i = 0; i < segs; i++) {
    const p0 = pt(i / segs);
    const p1 = pt((i + 1) / segs);
    const len = p0.distanceTo(p1);
    const rope = new THREE.CylinderGeometry(0.016, 0.016, len, 4, 1);
    const mid = p0.clone().lerp(p1, 0.5);
    const q = new THREE.Quaternion().setFromUnitVectors(UP, p1.clone().sub(p0).normalize());
    wood.push({ geo: rope, matrix: new THREE.Matrix4().compose(mid, q, new THREE.Vector3(1, 1, 1)) });
  }

  // Flags. Each one is a small curved card taking one panel of the five-colour
  // strip texture, streaming downwind and frozen mid-flutter.
  for (let i = 0; i < line.flags; i++) {
    const t = (i + 0.5) / line.flags;
    const anchor = pt(t);
    const w = 0.34 + rand() * 0.08;
    const h = 0.26 + rand() * 0.06;
    const phase = rand() * 6.283;
    const card = parametric(5, 3, (u, v, out) => {
      // u runs downwind from the rope, v down the panel.
      const wave = Math.sin(u * 4.2 + phase) * 0.09 * u;
      out.set(u * w, -v * h + wave * 0.3, wave);
    });
    const yaw = WIND_YAW + (rand() - 0.5) * 0.4;
    cloth.push({
      geo: card,
      matrix: new THREE.Matrix4()
        .makeTranslation(anchor.x, anchor.y - 0.01, anchor.z)
        .multiply(new THREE.Matrix4().makeRotationY(yaw)),
      // One of the five traditional panels, in order: blue, white, red, green,
      // yellow — repeated along the line the way a real lungta strip is.
      uvRect: [(i % 5) / 5, 0, 1 / 5, 1],
    });
  }

  return { wood, cloth };
}

/* ------------------------------------------------------------------ */
/* Expedition debris                                                  */
/* ------------------------------------------------------------------ */

interface DebrisParts {
  metal: MergePart[];
  wood: MergePart[];
  fabric: MergePart[];
}

/** Half-buried leftovers, placed in world space around an anchor site. */
function buildDebris(site: Site, kind: number, seed: number, parts: DebrisParts): void {
  const rand = mulberry32(seed);
  const yaw = rand() * Math.PI * 2;
  const base = new THREE.Matrix4()
    .makeTranslation(site.x, site.y, site.z)
    .multiply(new THREE.Matrix4().makeRotationY(yaw));

  const put = (list: MergePart[], geo: THREE.BufferGeometry, local: THREE.Matrix4): void => {
    list.push({ geo, matrix: base.clone().multiply(local) });
  };

  if (kind === 0) {
    // Aluminium ladder section, sunk at an angle into a drift — the classic
    // Khumbu icefall leftover.
    const tilt = -0.34 - rand() * 0.2;
    const frame = new THREE.Matrix4()
      .makeTranslation(0, -0.15, 0)
      .multiply(new THREE.Matrix4().makeRotationZ(tilt))
      .multiply(new THREE.Matrix4().makeRotationX(0.1));
    for (const side of [-0.24, 0.24]) {
      const rail = new THREE.CylinderGeometry(0.035, 0.035, 2.6, 6, 1);
      put(
        parts.metal,
        rail,
        frame.clone().multiply(
          new THREE.Matrix4()
            .makeTranslation(0, 0, side)
            .multiply(new THREE.Matrix4().makeRotationZ(Math.PI / 2)),
        ),
      );
    }
    for (let i = 0; i < 6; i++) {
      const rung = new THREE.CylinderGeometry(0.022, 0.022, 0.48, 5, 1);
      put(
        parts.metal,
        rung,
        frame.clone().multiply(
          new THREE.Matrix4().makeTranslation(-1.05 + i * 0.42, 0, 0).multiply(
            new THREE.Matrix4().makeRotationX(Math.PI / 2),
          ),
        ),
      );
    }
  } else if (kind === 1) {
    // Two spent oxygen cylinders, one on its side, one stuck upright in the snow.
    for (let i = 0; i < 2; i++) {
      const bottle = mergeGeos([
        { geo: new THREE.CylinderGeometry(0.09, 0.09, 0.62, 10, 1) },
        {
          geo: new THREE.SphereGeometry(0.09, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2),
          matrix: new THREE.Matrix4().makeTranslation(0, 0.31, 0),
        },
        {
          geo: new THREE.CylinderGeometry(0.026, 0.03, 0.1, 6, 1),
          matrix: new THREE.Matrix4().makeTranslation(0, 0.44, 0),
        },
      ]);
      const lying = i === 0;
      put(
        parts.metal,
        bottle,
        new THREE.Matrix4()
          .makeTranslation(i * 0.5 - 0.2, lying ? -0.05 : -0.16, i * 0.22)
          .multiply(new THREE.Matrix4().makeRotationZ(lying ? Math.PI / 2 - 0.12 : 0.14))
          .multiply(new THREE.Matrix4().makeRotationY(rand() * 3)),
      );
    }
  } else if (kind === 2) {
    // Broken supply crate, lid sprung, half filled with snow.
    const box = new THREE.BoxGeometry(0.8, 0.44, 0.56);
    put(parts.wood, box, new THREE.Matrix4().makeTranslation(0, -0.1, 0));
    const lid = new THREE.BoxGeometry(0.78, 0.05, 0.54);
    put(
      parts.wood,
      lid,
      new THREE.Matrix4()
        .makeTranslation(-0.1, 0.16, 0.24)
        .multiply(new THREE.Matrix4().makeRotationX(-0.9)),
    );
  } else {
    // Shredded tent: a torn fabric sheet snagged on two bent poles, streaming
    // downwind. Reads as a story rather than as litter.
    const sheet = parametric(6, 4, (u, v, out) => {
      const flap = Math.sin(u * 3.1 + v * 2.2) * 0.16 * u;
      out.set(u * 1.5 - 0.3, 0.05 + flap * 0.5 + (1 - v) * 0.22 * (1 - u), (v - 0.5) * 0.9 + flap);
    });
    put(parts.fabric, sheet, new THREE.Matrix4().makeRotationY(WIND_YAW - yaw));
    for (let i = 0; i < 2; i++) {
      const pole = new THREE.CylinderGeometry(0.018, 0.02, 1.1, 5, 1);
      put(
        parts.metal,
        pole,
        new THREE.Matrix4()
          .makeTranslation(-0.2 + i * 0.3, 0.1, -0.3 + i * 0.6)
          .multiply(new THREE.Matrix4().makeRotationZ(-1.1 + i * 0.3)),
      );
    }
  }
}

/* ------------------------------------------------------------------ */
/* Field                                                              */
/* ------------------------------------------------------------------ */

export interface CultureMaterials {
  wood: THREE.Material;
  rag: THREE.Material;
  rock: THREE.Material;
  snow: THREE.Material;
  prayerFlag: THREE.Material;
  metal: THREE.Material;
  fabric: THREE.Material;
}

export interface CultureResult {
  objects: THREE.Object3D[];
  counts: { stakes: number; cairns: number; flagLines: number; debris: number };
  geometries: THREE.BufferGeometry[];
}

export function buildCulture(
  terrain: TerrainService,
  tier: QualityTier,
  mats: CultureMaterials,
): CultureResult {
  const rand = mulberry32(9080706);
  const objects: THREE.Object3D[] = [];
  const geometries: THREE.BufferGeometry[] = [];

  /* ---- stakes along the route ---------------------------------- */
  const stakePlacements: Placement[] = [];
  const n = new THREE.Vector3();
  let side = 1;
  // ~26 m apart: close enough that the next marker is always visible from the
  // last one (which is the point of a marked route) without becoming a fence.
  const pitch = tier === 'mobile' ? 46 : 20;
  for (let z = 20; z > -600; z -= pitch + rand() * 14) {
    side = -side;
    // Stakes sit just outside the walkable band, which is what a real route
    // marker does: close enough to follow in a whiteout, not in the way.
    const req = requiredClearance(z);
    const x = side * (req + 1.5 + rand() * 3);
    if (!siteAllowed(x, z, 1)) continue;
    const y = terrain.height(x, z);
    terrain.normal(x, z, n);
    const slope = Math.acos(Math.min(1, n.y));
    if (slope > 0.6) continue;
    const site: Site = { x, z, y, n: n.clone(), slope, d: corridorDistance(x, z), r: rand() };
    const h = 1.7 + rand() * 0.7;
    // Frost heave and wind lean: a stake that has stood a winter is never plumb.
    const q = siteQuaternion(site, rand() * Math.PI * 2, 0.25, new THREE.Quaternion());
    q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), (rand() - 0.5) * 0.28));
    stakePlacements.push({
      position: new THREE.Vector3(x, y - 0.14, z),
      quaternion: q,
      scale: new THREE.Vector3(h, h, h),
    });
  }

  if (stakePlacements.length > 0) {
    const stake = buildStake(4242);
    const rag = buildRag(771);
    geometries.push(stake, rag);
    objects.push(
      ...buildBatch(stake, mats.wood, stakePlacements, {
        name: 'marker-stake',
        bands: tier === 'mobile' ? 1 : 3,
        castShadow: true,
        receiveShadow: true,
      }),
    );
    // The rag hangs from the top of the stake: same transform, offset up the pole.
    const ragPlacements: Placement[] = stakePlacements.map((p) => {
      const up = new THREE.Vector3(0, 0.82, 0).applyQuaternion(p.quaternion).multiplyScalar(p.scale.y);
      return {
        position: p.position.clone().add(up),
        quaternion: new THREE.Quaternion().setFromAxisAngle(UP, WIND_YAW),
        scale: new THREE.Vector3(1, 1, 1).multiplyScalar(0.5 + p.scale.y * 0.22),
      };
    });
    objects.push(
      ...buildBatch(rag, mats.rag, ragPlacements, {
        name: 'marker-rag',
        bands: 1,
        castShadow: true,
        receiveShadow: false,
      }),
    );
  }

  /* ---- cairns -------------------------------------------------- */
  // One near the start (the route begins where someone marked it), one on the
  // bench before the third checkpoint, one on the final approach.
  const cairnAnchors: Array<[number, number, number]> = [
    [20, -6, 1.15],
    [-30, -168, 1.5],
    [30, -455, 1.35],
  ];
  const cairnPlacements: Placement[] = [];
  for (const [x0, z, h] of cairnAnchors) {
    const site = findSite(terrain, x0, z, 1.6, 0.45);
    if (!site) continue;
    cairnPlacements.push({
      position: new THREE.Vector3(site.x, site.y - embedDepth(h * 0.4, site.slope, 0.3), site.z),
      quaternion: siteQuaternion(site, rand() * Math.PI * 2, 0.5, new THREE.Quaternion()),
      scale: new THREE.Vector3(h, h, h),
    });
  }
  if (cairnPlacements.length > 0) {
    const cairn = buildCairn(5511, tier === 'mobile' ? 6 : 9);
    const cairnSnow = snowShell(cairn, { minNy: 0.42, thickness: 0.035 });
    geometries.push(cairn);
    objects.push(
      ...buildBatch(cairn, mats.rock, cairnPlacements, {
        name: 'cairn',
        bands: 1,
        castShadow: true,
        receiveShadow: true,
      }),
    );
    if (cairnSnow) {
      geometries.push(cairnSnow);
      objects.push(
        ...buildBatch(cairnSnow, mats.snow, cairnPlacements, {
          name: 'cairn-snow',
          bands: 1,
          castShadow: true,
          receiveShadow: true,
        }),
      );
    }
  }

  /* ---- prayer flag lines --------------------------------------- */
  // Anchored off to one side, spanning a side gully so the line reads against
  // the sky. Never across the route: the corridor stays visually clean.
  const lineDefs: FlagLine[] = [
    { a: new THREE.Vector2(19, -40), b: new THREE.Vector2(34, -58), flags: 11, poleHeight: 2.5 },
    { a: new THREE.Vector2(-22, -300), b: new THREE.Vector2(-40, -286), flags: 10, poleHeight: 2.3 },
    { a: new THREE.Vector2(40, -488), b: new THREE.Vector2(56, -504), flags: 12, poleHeight: 2.6 },
  ];
  const lines = tier === 'mobile' ? lineDefs.slice(0, 1) : lineDefs;
  const flagWood: MergePart[] = [];
  const flagCloth: MergePart[] = [];
  let flagLines = 0;
  for (let i = 0; i < lines.length; i++) {
    const def = lines[i];
    // Nudge both anchors out if either falls inside a keep-out volume.
    let shift = 0;
    while (
      shift < 30 &&
      (!siteAllowed(def.a.x + Math.sign(def.a.x) * shift, def.a.y, 2) ||
        !siteAllowed(def.b.x + Math.sign(def.b.x) * shift, def.b.y, 2))
    ) {
      shift += 3;
    }
    if (shift >= 30) continue;
    def.a.x += Math.sign(def.a.x) * shift;
    def.b.x += Math.sign(def.b.x) * shift;
    const built = buildFlagLine(terrain, def, 3300 + i * 17);
    flagWood.push(...built.wood);
    flagCloth.push(...built.cloth);
    flagLines++;
  }
  if (flagWood.length > 0) {
    const wood = mergeGeos(flagWood);
    const cloth = mergeGeos(flagCloth);
    geometries.push(wood, cloth);
    const woodMesh = new THREE.Mesh(wood, mats.wood);
    woodMesh.name = 'prayer-poles';
    woodMesh.castShadow = true;
    woodMesh.receiveShadow = true;
    const clothMesh = new THREE.Mesh(cloth, mats.prayerFlag);
    clothMesh.name = 'prayer-flags';
    clothMesh.castShadow = true;
    clothMesh.receiveShadow = false;
    objects.push(woodMesh, clothMesh);
  }

  /* ---- debris -------------------------------------------------- */
  const parts: DebrisParts = { metal: [], wood: [], fabric: [] };
  let debris = 0;
  const debrisAnchors: Array<[number, number, number]> = [
    // kind, x seed, z — spread along the route so each bench has one story beat.
    [0, 24, -112],
    [1, -26, -232],
    [2, 22, -258],
    [1, -28, -392],
    [3, 26, -410],
    [0, -30, -472],
    [2, 34, -520],
  ];
  const maxDebris = tier === 'mobile' ? 3 : debrisAnchors.length;
  for (let i = 0; i < debrisAnchors.length && debris < maxDebris; i++) {
    const [kind, x0, z] = debrisAnchors[i];
    const site = findSite(terrain, x0, z, 2.2, 0.42);
    if (!site) continue;
    // Sink into the snow: expedition leftovers are always half buried.
    site.y -= 0.18 + saturate(site.r) * 0.12;
    buildDebris(site, kind, 1700 + i * 31, parts);
    debris++;
  }
  const debrisSets: Array<[MergePart[], THREE.Material, string, boolean]> = [
    [parts.metal, mats.metal, 'debris-metal', true],
    [parts.wood, mats.wood, 'debris-wood', true],
    [parts.fabric, mats.fabric, 'debris-fabric', false],
  ];
  for (const [list, mat, name, receive] of debrisSets) {
    if (list.length === 0) continue;
    const geo = mergeGeos(list);
    geometries.push(geo);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = receive;
    objects.push(mesh);
  }

  return {
    objects,
    counts: { stakes: stakePlacements.length, cairns: cairnPlacements.length, flagLines, debris },
    geometries,
  };
}
