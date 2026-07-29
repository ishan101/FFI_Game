/**
 * PLATFORM KIT
 * ============
 * Every piece of gameplay geometry in the run — answer plinths, stepping stones,
 * ice blocks, timber decks, wind pillars, drift ridges, checkpoint cairns and
 * the flagpole — is built here from shared materials and a handful of
 * procedural geometry helpers.
 *
 * Rules the kit exists to enforce:
 *
 *  - A platform's *visual* top surface is exactly y=0 in its own group space,
 *    and the group is placed at the collider's top. If those two ever disagree
 *    the boy floats or sinks, which is the single most damaging bug this
 *    subsystem can ship. Crust displacement therefore only ever pushes vertices
 *    DOWN from y=0.
 *  - Silhouettes are box-shaped or inscribed in their box, because the physics
 *    colliders are axis-aligned boxes. A rounded rock with a boxy collider looks
 *    like the player is standing on air at the corners.
 *  - Everything is snow-capped and reads as mountain furniture (ice-crusted
 *    stone, expedition timber, wind-carved snow), never as a grey game block.
 *  - Materials are shared; only the pieces that animate per platform (the rim
 *    light and the boards) get their own instances.
 */

import * as THREE from 'three';
import { mulberry32 } from '../core/noise';
import type { QualitySettings } from '../core/types';
import {
  makeIceTextures,
  makeRockTextures,
  makeWoodTexture,
} from '../materials/proceduralTextures';
import type { PlatformKind } from './layout';
import { BOARD_GAIN, makePennantTexture, makeRoutePaintTexture } from './signage';

/** One block of a traversal band wall, in world x/y with z local to the band. */
export interface WallBlock {
  x0: number;
  x1: number;
  /** World y of the crest — must equal the collider's top exactly. */
  top: number;
  /** World y of the deepest point the body needs to reach. */
  bottom: number;
  /** Ground level on the approach side, when the caller knows it. Drift banking
   *  needs the real snow line: `bottom` runs several metres underground, so
   *  anything measured from it ends up buried. */
  groundFront?: number;
  groundMin?: number;
}

/* ------------------------------------------------------------------ */
/* Geometry helpers                                                    */
/* ------------------------------------------------------------------ */

/**
 * A box whose top face is at y=0 and whose top vertices are pushed *down* by
 * seeded noise: wind-scoured snow and rounded ice crust, without ever poking
 * above the surface the collider promises.
 */
export function crustBox(
  w: number,
  h: number,
  d: number,
  seed: number,
  amount = 0.22,
  segs = 4,
): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d, segs, 1, segs);
  g.translate(0, -h / 2, 0);
  const pos = g.attributes.position as THREE.BufferAttribute;
  const rand = mulberry32(seed);
  // Vertex positions repeat between faces, so drive the offset from a hash of
  // the position rather than from draw order: shared vertices then agree and
  // the mesh stays watertight.
  const jitter = new Map<string, number>();
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    if (y < -1e-4) continue;
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const key = `${x.toFixed(3)},${z.toFixed(3)}`;
    let dy = jitter.get(key);
    if (dy === undefined) {
      const edge = Math.abs(x) > w / 2 - 1e-3 || Math.abs(z) > d / 2 - 1e-3;
      dy = -(rand() * amount) * (edge ? 1 : 0.45);
      jitter.set(key, dy);
    }
    pos.setY(i, y + dy);
  }
  pos.needsUpdate = true;
  g.computeVertexNormals();
  return g;
}

/**
 * Many axis-aligned boxes as ONE geometry.
 *
 * A traversal band is ~30 collider blocks wide (the crest has to track the snow
 * under it or the wall gets buried on the gully walls and leaves a walkable ramp
 * over the top — see layout.ts). Thirty meshes per band times twenty-one bands is
 * 630 draw calls, which is not shippable on the mobile tier, so the blocks are
 * welded into a single buffer here. UVs are in metres so the rock/ice texture
 * tiles at world scale across the whole wall instead of stretching per block.
 */
function boxSoup(
  boxes: ReadonlyArray<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }>,
  uvScale = 2,
): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const uv: number[] = [];

  const quad = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    dx: number, dy: number, dz: number,
    nx: number, ny: number, nz: number,
    uw: number, uh: number,
  ): void => {
    pos.push(ax, ay, az, bx, by, bz, cx, cy, cz, ax, ay, az, cx, cy, cz, dx, dy, dz);
    for (let i = 0; i < 6; i++) nor.push(nx, ny, nz);
    const u = uw / uvScale;
    const v = uh / uvScale;
    uv.push(0, 0, u, 0, u, v, 0, 0, u, v, 0, v);
  };

  for (const b of boxes) {
    const w = b.x1 - b.x0;
    const h = b.y1 - b.y0;
    const d = b.z1 - b.z0;
    if (!(w > 1e-5) || !(h > 1e-5) || !(d > 1e-5)) continue;
    if (!Number.isFinite(w + h + d + b.x0 + b.y0 + b.z0)) continue;
    // +Z (the approach face) and -Z
    quad(b.x0, b.y0, b.z1, b.x1, b.y0, b.z1, b.x1, b.y1, b.z1, b.x0, b.y1, b.z1, 0, 0, 1, w, h);
    quad(b.x1, b.y0, b.z0, b.x0, b.y0, b.z0, b.x0, b.y1, b.z0, b.x1, b.y1, b.z0, 0, 0, -1, w, h);
    // +Y (the crest) and -Y
    quad(b.x0, b.y1, b.z1, b.x1, b.y1, b.z1, b.x1, b.y1, b.z0, b.x0, b.y1, b.z0, 0, 1, 0, w, d);
    quad(b.x0, b.y0, b.z0, b.x1, b.y0, b.z0, b.x1, b.y0, b.z1, b.x0, b.y0, b.z1, 0, -1, 0, w, d);
    // +X and -X
    quad(b.x1, b.y0, b.z1, b.x1, b.y0, b.z0, b.x1, b.y1, b.z0, b.x1, b.y1, b.z1, 1, 0, 0, d, h);
    quad(b.x0, b.y0, b.z0, b.x0, b.y0, b.z1, b.x0, b.y1, b.z1, b.x0, b.y1, b.z0, -1, 0, 0, d, h);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  // Explicit, because an empty soup would otherwise produce a NaN bounding
  // sphere and three.js complains once per frame for the rest of the run.
  g.computeBoundingSphere();
  if (!g.boundingSphere || !Number.isFinite(g.boundingSphere.radius)) {
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1);
  }
  return g;
}

/** Width of the vertical jamb stripe on each side of an opening. */
const JAMB_W = 0.42;
/** Beyond this |x| a band's crest is scenery rather than gameplay, and gets
 *  broken rock/ice standing on it. Inside it the crest stays clean, which is what
 *  makes the crossing line read at a glance. */
const FLANK_ROUGH_X = 6.5;
/** Beyond this |x| a STEP band's crest is high enough above the ground (see the
 *  saddle profile in layout.ts) that the player cannot reach it at all, so
 *  decoration standing on it can never be decoration he lands inside. Deliberately
 *  well past the point where the arithmetic says it is safe. */
const STEP_CROWN_X = 15;
/** Past this |x| a band is drawn as broken rock rather than as wall. Well outside
 *  every authored crossing (the widest lane is at 8.4 m and the answer plinths reach
 *  8.7 m), so nothing the player has to read is ever rubble. */
const RUBBLE_X = 22;
/** How far a portal tower stands proud of the crest it flanks. The whole point
 *  is that the marker is TALLER than the wall — every previous cue (2.3 m wands,
 *  a mat lying on the plug, a signpost off to the side) was shorter than it and
 *  therefore invisible from the approach. */
const PORTAL_OVERSHOOT = 1.9;
/**
 * Metres of wall per texture tile on a band body. Was 2.4, which put four courses
 * of rock strata on a 4.4 m wall and read as breeze block; 4.2 gives strata at
 * roughly the scale the terrain cliffs use, so the wall reads as cut mountain.
 */
const WALL_UV_TILE = 4.2;

/**
 * Vertical jamb stripes hugging both sides of every opening: the doorframe. A
 * horizontal course alone reads as "danger, wall"; a pair of verticals framing a
 * gap reads as "through here", and it survives being seen edge-on from 40 m
 * where a horizontal band is one pixel tall.
 */
function jambFaces(
  blocks: ReadonlyArray<WallBlock>,
  openings: ReadonlyArray<{ x0: number; x1: number }>,
  t: number,
  capH: number,
  maxH: number,
): Array<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }> {
  const out: Array<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }> = [];
  for (const o of openings) {
    for (const [x0, x1] of [
      [o.x0 - JAMB_W, o.x0],
      [o.x1, o.x1 + JAMB_W],
    ]) {
      // Height comes from whichever block actually stands there, so the stripe
      // never floats off a wall whose crest is tracking the ground.
      const mid = (x0 + x1) / 2;
      const b = blocks.find((k) => mid >= k.x0 && mid <= k.x1);
      if (!b) continue;
      const top = b.top - capH;
      const h = Math.min(maxH, Math.max(0.4, b.top - b.bottom - capH));
      out.push({ x0, x1, y0: top - h, y1: top, z0: t, z1: t + 0.06 });
    }
  }
  return out;
}

/**
 * Rescale a geometry's 0..1 UVs to metres/`tile`, so a tiling texture keeps a
 * constant world-space size instead of stretching to fit whatever box it is on.
 * Sized off the two dominant faces (the ±Z ones a wall is read from); the side
 * faces end up slightly anisotropic, which nothing can see on a 3 m-thick wall.
 */
function uvToMetres(g: THREE.BufferGeometry, w: number, h: number, tile: number): THREE.BufferGeometry {
  const uv = g.attributes.uv as THREE.BufferAttribute | undefined;
  if (!uv) return g;
  const su = w / tile;
  const sv = h / tile;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * su, uv.getY(i) * sv);
  uv.needsUpdate = true;
  return g;
}

/**
 * FLANK RUBBLE — what stands in for a wall out where nobody crosses.
 *
 * A band has to seal the whole gully, and the gully is 68 m of walkable corridor
 * with steep walls beyond it. Modelling that seal as a uniform wall produces, out on
 * the flanks, a flat crest marching up rising ground: captures of the approach show
 * both hillsides terraced into giant staircases, and it is the most artificial thing
 * in the frame. Finer blocks help a little and cannot fix it — a 4.4 m box on a 1:2
 * slope is a step whatever its width.
 *
 * So past `RUBBLE_X` the wall is not drawn as a wall at all. The colliders are
 * untouched (the seal is exactly as unbypassable as it was), and in their place goes
 * a field of broken rock: overlapping blocks of varied width, height and depth,
 * snow-capped, tall enough that the shape still reads as impassable. A ridge of
 * shattered rock is what actually flanks a Himalayan gully, and it hides the fact
 * that there is a straight line of collision behind it.
 */
function flankRubble(
  blocks: ReadonlyArray<WallBlock>,
  t: number,
  seed: number,
  minX: number,
): { rock: Array<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }>;
     cap: Array<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }> } {
  const rock: Array<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }> = [];
  const cap: typeof rock = [];
  const rand = mulberry32(seed);
  for (const b of blocks) {
    const mid = (b.x0 + b.x1) / 2;
    if (Math.abs(mid) < minX) continue;
    const w = b.x1 - b.x0;
    if (!Number.isFinite(b.top) || !Number.isFinite(b.bottom)) continue;
    // Two or three lumps per block, deliberately overlapping their neighbours so
    // there is no daylight along the line and no repeating rhythm.
    const n = 2 + Math.round(rand());
    for (let i = 0; i < n; i++) {
      const cx = b.x0 + w * ((i + 0.15 + rand() * 0.7) / n);
      const cw = w * (0.55 + rand() * 0.7);
      // Height varies a lot, but never below the crest minus a little: the shape has
      // to keep saying "not a way through".
      const drop = rand() * 0.9;
      const top = b.top - drop;
      const halfD = t * (0.7 + rand() * 0.6);
      const dz = (rand() - 0.5) * t * 0.7;
      rock.push({
        x0: cx - cw / 2,
        x1: cx + cw / 2,
        y0: b.bottom,
        y1: top,
        z0: dz - halfD,
        z1: dz + halfD,
      });
      // Snow settles on the flatter tops only, which is what makes rock read as
      // rock rather than as grey boxes.
      if (rand() > 0.35) {
        cap.push({
          x0: cx - cw / 2 - 0.05,
          x1: cx + cw / 2 + 0.05,
          y0: top,
          y1: top + 0.1 + rand() * 0.14,
          z0: dz - halfD - 0.05,
          z1: dz + halfD + 0.05,
        });
      }
    }
  }
  return { rock, cap };
}

/**
 * Jagged crown blocks standing on the crest of a band, out on the flanks only.
 *
 * A band has to be a continuous wall across the whole 68 m gully or the player
 * walks round it — that is settled. What is NOT settled is that it has to LOOK
 * like a fence, and a capture of the segment-2 approach showed exactly that: two
 * ruler-flat crests running to the horizon on both sides. Broken rock and ice
 * standing proud of the crest turns the same collider into a natural ridge, and
 * because it is only added past `minX` the crossing zone stays clean and obvious
 * by contrast. Nothing here is landable: it sits above a crest that is either
 * already unjumpable (gate bands) or out on the flanks where nobody crosses.
 */
function crownBoxes(
  blocks: ReadonlyArray<WallBlock>,
  t: number,
  seed: number,
  minX: number,
  maxRise: number,
): Array<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }> {
  const out: Array<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }> = [];
  const rand = mulberry32(seed);
  for (const b of blocks) {
    const w = b.x1 - b.x0;
    if (w < 0.8) continue;
    const mid = (b.x0 + b.x1) / 2;
    if (Math.abs(mid) < minX) continue;
    // Taller the further out: the gully walls close in, and the ridge should
    // read as rising into them rather than stopping dead.
    const reach = Math.min(1, (Math.abs(mid) - minX) / 26);
    const n = Math.max(1, Math.round(w / 2.6));
    for (let i = 0; i < n; i++) {
      const cx = b.x0 + ((i + 0.5) * w) / n + (rand() - 0.5) * 0.4;
      const cw = Math.min(w * 0.8, 0.6 + rand() * 0.9);
      const h = (0.35 + rand() * maxRise) * (0.5 + reach);
      const dz = (rand() - 0.5) * t * 0.5;
      const halfD = t * (0.55 + rand() * 0.35);
      out.push({
        x0: Math.max(b.x0 - 0.1, cx - cw / 2),
        x1: Math.min(b.x1 + 0.1, cx + cw / 2),
        // Overlap the crest so there is never a seam of daylight under a crown.
        y0: b.top - 0.35,
        y1: b.top + h,
        z0: dz - halfD,
        z1: dz + halfD,
      });
    }
  }
  return out;
}

/** Tapered square prism, top face at y=0. Inscribed in a w x d box. */
export function taperedPrism(
  w: number,
  d: number,
  h: number,
  bottomScale = 0.82,
): THREE.BufferGeometry {
  // A 4-segment cylinder is a square prism once rotated 45 degrees; radius is
  // the half-diagonal, so radius = halfWidth * sqrt(2) makes the square's flat
  // sides land exactly on the collider faces.
  const r = (Math.max(w, d) / 2) * Math.SQRT2;
  const g = new THREE.CylinderGeometry(r, r * bottomScale, h, 4, 1);
  g.rotateY(Math.PI / 4);
  g.scale(w / Math.max(w, d), 1, d / Math.max(w, d));
  g.translate(0, -h / 2, 0);
  return g;
}

/* ------------------------------------------------------------------ */
/* The kit                                                             */
/* ------------------------------------------------------------------ */

export interface PlinthParts {
  group: THREE.Group;
  /** Emissive lip around the top edge — the "you can land here" affordance. */
  rim: THREE.Mesh;
  rimMaterial: THREE.MeshStandardMaterial;
  /** Additive halo just above the top, sells the target at a distance. */
  glow: THREE.Mesh;
  glowMaterial: THREE.MeshBasicMaterial;
}

export class PlatformKit {
  private disposables: Array<{ dispose(): void }> = [];

  readonly stone: THREE.MeshStandardMaterial;
  readonly ice: THREE.MeshStandardMaterial;
  readonly snow: THREE.MeshStandardMaterial;
  readonly timber: THREE.MeshStandardMaterial;
  readonly rope: THREE.MeshStandardMaterial;
  readonly metal: THREE.MeshStandardMaterial;
  readonly cloth: THREE.MeshStandardMaterial;
  /** Hand-daubed saffron route paint: the marking on a crossing point. Replaced
   *  a black-and-saffron chevron course that read as motorway hoarding — see
   *  makeRoutePaintTexture. */
  readonly routeMark: THREE.MeshStandardMaterial;
  /** Self-illuminated brass: portal lanterns, so a crossing point reads even
   *  when the wall it pierces is in shadow. */
  readonly lantern: THREE.MeshStandardMaterial;

  private pennant: THREE.Texture;
  private glowTex: THREE.Texture;
  /**
   * DETERMINISTIC DRAW ORDER FOR THE DECALS — the fix for "after a few seconds it
   * starts flickering and the flickering is not stopping" on mobile.
   *
   * Every additive card in this kit used `renderOrder = 2`. Within one renderOrder
   * three.js sorts transparent objects back-to-front by distance, so two
   * overlapping decals swap places as the camera moves — and while they were all
   * ADDITIVE that was invisible, because addition is commutative and the composite
   * is identical either way round. Last round I switched the light columns and the
   * breadcrumb ribbons to normal blending (additive cannot show up against sunlit
   * snow, which is a real problem it solved). Normal alpha blending is NOT
   * commutative: the same harmless sort flip now changes the pixels, and near a
   * gate there are four or five of these things overlapping, so a camera that
   * micro-moves makes the screen crawl.
   *
   * Each decal instance now gets its own renderOrder from a counter, banded by
   * class. Two decals can never tie, so nothing can ever swap, whatever the camera
   * does.
   */
  private decalOrder = { mat: 200, ribbon: 400, shaft: 600, halo: 800, badge: 1000, stamp: 1200 };

  /**
   * DEPTH POLICY FOR GROUND AND SURFACE DECALS.
   *
   * Every overlay in this kit lies a few centimetres above the surface it marks: the
   * landing mats 4 cm over a crest, the breadcrumb ribbons 4.5 cm over the snow, the
   * plinth halo 3.5 cm over the plinth. On a desktop depth buffer that is plenty. On
   * a phone it is not: the depth range here is 0.15 m to 6 km, and at 100 m out the
   * quantisation on a 16-bit depth buffer is coarser than the gap — so the decal and
   * the ground it sits on land in the same depth bucket and which one wins changes
   * with the camera. That is a shimmer across large areas of the screen that starts
   * as soon as a decal is in view and never stops, which is what a play-tester is
   * seeing from the first hurdle onwards.
   *
   * `polygonOffset` biases the decal's depth in hardware rather than relying on the
   * geometric gap, which is the standard fix and costs nothing. The gaps are also
   * roughly doubled, and the ribbons are sampled finely enough that they follow the
   * snow instead of cutting through it between samples.
   */
  private decalDepth<T extends THREE.Material>(m: T): T {
    m.polygonOffset = true;
    m.polygonOffsetFactor = -4;
    m.polygonOffsetUnits = -8;
    return m;
  }

  /** Next unique draw order for a transparent overlay. See `decalOrder`. */
  nextDecalOrder(kind: 'mat' | 'ribbon' | 'shaft' | 'halo' | 'badge' | 'stamp'): number {
    return this.decalOrder[kind]++;
  }

  private shaftTex?: THREE.Texture;
  private ribbonTex?: THREE.Texture;
  private readonly lowTier: boolean;

  constructor(quality: QualitySettings) {
    const aniso = quality.anisotropy;
    this.lowTier = quality.tier === 'mobile';
    const texSize = this.lowTier ? 128 : 256;

    const rock = makeRockTextures(texSize, aniso);
    const wood = makeWoodTexture(texSize, aniso);
    this.track(rock.albedo, rock.normal, wood);

    const rockAlbedo = rock.albedo.clone();
    rockAlbedo.repeat.set(1.6, 1.6);
    const rockNormal = rock.normal.clone();
    rockNormal.repeat.set(1.6, 1.6);
    this.track(rockAlbedo, rockNormal);

    // Brightened: the shared rock albedo is authored dark for cliff faces, and
    // gameplay furniture has to separate from the terrain behind it.
    this.stone = new THREE.MeshStandardMaterial({
      map: rockAlbedo,
      normalMap: rockNormal,
      normalScale: new THREE.Vector2(0.8, 0.8),
      color: 0xc8d2de,
      roughness: 0.88,
      metalness: 0.02,
    });

    // ICE IS TEXTURED, and it has to be. This used to be a bare colour, and a
    // 4.4 m gate wall of flat pale blue gave the eye nothing to measure itself
    // against: a play-tester photographed one and read it as a colossal wall
    // beside a tiny boy. Shear planes and bubble clouds at world scale are the
    // scale cue. `flatShading` is dropped with the maps arriving — faceted
    // shading on top of a normal map fights it and flattens the grain out again.
    const iceTex = makeIceTextures(texSize, aniso);
    this.track(iceTex.albedo, iceTex.normal);
    this.ice = new THREE.MeshStandardMaterial({
      map: iceTex.albedo,
      normalMap: iceTex.normal,
      normalScale: new THREE.Vector2(0.7, 0.7),
      color: 0xbfdcea,
      roughness: 0.22,
      metalness: 0.04,
      emissive: 0x0a1b26,
      emissiveIntensity: 0.45,
    });

    this.snow = new THREE.MeshStandardMaterial({
      color: 0xf4f8ff,
      roughness: 0.86,
      metalness: 0,
    });

    const woodMap = wood.clone();
    woodMap.repeat.set(2, 1);
    this.track(woodMap);
    this.timber = new THREE.MeshStandardMaterial({
      map: woodMap,
      color: 0xbda98c,
      roughness: 0.82,
      metalness: 0,
    });

    this.rope = new THREE.MeshStandardMaterial({ color: 0xcfc3a6, roughness: 0.92 });
    this.metal = new THREE.MeshStandardMaterial({
      color: 0xb9c0c8,
      roughness: 0.34,
      metalness: 0.9,
    });

    this.pennant = makePennantTexture(aniso);
    this.cloth = new THREE.MeshStandardMaterial({
      map: this.pennant,
      side: THREE.DoubleSide,
      roughness: 0.8,
      transparent: true,
      alphaTest: 0.4,
    });

    const chevronTex = makeRoutePaintTexture(aniso);
    this.routeMark = new THREE.MeshStandardMaterial({
      map: chevronTex,
      roughness: 0.6,
      metalness: 0,
      // A touch of self-illumination so the direction cue survives a shadowed
      // face and a white sky, without reading as a glowing decal.
      // Just enough self-illumination to survive a shadowed face and a white sky.
      // Any more and the bloom pass turns a painted flash into a glowing panel.
      emissive: 0x1c0d00,
      emissiveIntensity: 0.4,
    });

    this.lantern = new THREE.MeshStandardMaterial({
      color: 0x2a1c0c,
      emissive: 0xffc061,
      emissiveIntensity: 2.6,
      roughness: 0.4,
      metalness: 0.3,
    });

    this.glowTex = makeRadialGlowTexture();
    this.track(this.pennant, this.glowTex, chevronTex);
    this.track(this.stone, this.ice, this.snow, this.timber, this.rope, this.metal, this.cloth,
      this.routeMark, this.lantern);
  }

  private track(...items: Array<{ dispose(): void }>): void {
    this.disposables.push(...items);
  }

  /** Registers a geometry so the kit owns its lifetime. */
  private geo<T extends THREE.BufferGeometry>(g: T): T {
    this.disposables.push(g);
    return g;
  }

  /* ---------------------------------------------------------------- */
  /* Answer plinth                                                     */
  /* ---------------------------------------------------------------- */

  /**
   * Ice-crusted stone plinth: a stepped block of mountain rock with a drifted
   * snow cap, a glowing lip around the landing surface and a few frozen boulders
   * shouldering its base so it looks quarried out of the slope rather than
   * dropped on it.
   */
  makePlinth(w: number, d: number, rise: number, seed: number): PlinthParts {
    const group = new THREE.Group();
    const rand = mulberry32(seed);
    // Bodies run well below the surface: on sloped ground the uphill side of the
    // footprint can be most of a metre higher than the centre we sampled.
    const bodyH = rise + 2.4;

    const capH = 0.2;
    const body = new THREE.Mesh(this.geo(crustBox(w, bodyH - capH, d, seed + 1, 0.16, 3)), this.stone);
    body.position.y = -capH;
    body.castShadow = body.receiveShadow = true;
    group.add(body);

    // Stepped skirt: a wider course of stone at the bottom of the visible part.
    // Widened along the route only — a plinth is a plug in the checkpoint
    // rampart, so anything that grows sideways just buries itself in the ice
    // pillar next door.
    const skirt = new THREE.Mesh(
      this.geo(new THREE.BoxGeometry(w + 0.08, 0.34, d + 0.44)),
      this.stone,
    );
    skirt.position.y = -rise + 0.1;
    skirt.castShadow = skirt.receiveShadow = true;
    group.add(skirt);

    // Snow cap, top face exactly on the collider surface.
    const cap = new THREE.Mesh(this.geo(crustBox(w + 0.1, capH, d + 0.1, seed + 2, 0.1, 4)), this.snow);
    cap.castShadow = cap.receiveShadow = true;
    group.add(cap);

    // Ice crust clinging to the windward face.
    const crust = new THREE.Mesh(
      this.geo(crustBox(w * 0.42, 0.5, 0.28, seed + 3, 0.18, 2)),
      this.ice,
    );
    crust.position.set(w * 0.12, -rise * 0.42, d / 2 + 0.02);
    crust.castShadow = false;
    crust.receiveShadow = true;
    group.add(crust);

    // Frozen boulders at the base.
    const boulder = this.geo(new THREE.IcosahedronGeometry(0.42, 0));
    for (let i = 0; i < 3; i++) {
      const b = new THREE.Mesh(boulder, this.stone);
      const a = rand() * Math.PI * 2;
      b.position.set(
        Math.cos(a) * (w / 2 + 0.12),
        -rise - 0.05 + rand() * 0.12,
        Math.sin(a) * (d / 2 + 0.12),
      );
      b.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      b.scale.setScalar(0.7 + rand() * 0.7);
      b.castShadow = b.receiveShadow = true;
      group.add(b);
    }

    // Rim: a thin emissive lip peeking out from under the snow cap.
    const rimMaterial = new THREE.MeshStandardMaterial({
      color: 0x15100a,
      emissive: 0xff9933,
      emissiveIntensity: 1.5,
      roughness: 0.55,
      metalness: 0.1,
    });
    const rim = new THREE.Mesh(
      this.geo(new THREE.BoxGeometry(w + 0.06, 0.13, d + 0.3)),
      rimMaterial,
    );
    rim.position.y = -0.13;
    rim.receiveShadow = true;
    group.add(rim);

    // Halo: a flat additive card lying on the landing surface.
    const glowMaterial = this.decalDepth(new THREE.MeshBasicMaterial({
      map: this.glowTex,
      color: 0xffb457,
      transparent: true,
      opacity: 0.5,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    // Narrow across the lane, long along it: rotated -90 about X the plane's
    // width maps to world x and its height to world z, so this spills the halo
    // out of the rampart's opening towards the approach instead of burying half
    // of it inside the ice pillars either side.
    const glow = new THREE.Mesh(this.geo(new THREE.PlaneGeometry(w * 1.02, d * 2.4)), glowMaterial);
    glow.rotation.x = -Math.PI / 2;
    glow.position.y = 0.085;
    glow.renderOrder = this.decalOrder.mat++;
    group.add(glow);

    return { group, rim, rimMaterial, glow, glowMaterial };
  }

  /** The signboard above a plinth: panel + letter medallion on two posts. */
  makeAnswerBoard(
    panelW: number,
    panelH: number,
    answerTex: THREE.Texture,
    letterTex: THREE.Texture,
  ): { group: THREE.Group; panel: THREE.MeshBasicMaterial; badge: THREE.MeshBasicMaterial } {
    const group = new THREE.Group();

    const panelMat = new THREE.MeshBasicMaterial({
      map: answerTex,
      transparent: true,
      // Unlit and gained up: the board must read the same in shadow, backlit or
      // against a white sky, and the post stack tonemaps everything with ACES.
      color: new THREE.Color(BOARD_GAIN, BOARD_GAIN, BOARD_GAIN),
      side: THREE.FrontSide,
      depthWrite: true,
    });
    const panel = new THREE.Mesh(this.geo(new THREE.PlaneGeometry(panelW, panelH)), panelMat);
    group.add(panel);

    // Backing slab so the sign has thickness and is opaque from behind.
    const back = new THREE.Mesh(
      this.geo(new THREE.BoxGeometry(panelW * 1.02, panelH * 1.05, 0.1)),
      this.timber,
    );
    back.position.z = -0.07;
    back.castShadow = back.receiveShadow = true;
    group.add(back);

    const badgeMat = new THREE.MeshBasicMaterial({
      map: letterTex,
      transparent: true,
      color: new THREE.Color(BOARD_GAIN, BOARD_GAIN, BOARD_GAIN),
      depthWrite: false,
      side: THREE.FrontSide,
    });
    const badgeSize = panelH * 0.5;
    const badge = new THREE.Mesh(this.geo(new THREE.PlaneGeometry(badgeSize, badgeSize)), badgeMat);
    badge.position.set(-panelW / 2 + badgeSize * 0.62, 0.02, 0.03);
    badge.renderOrder = this.decalOrder.badge++;
    group.add(badge);

    return { group, panel: panelMat, badge: badgeMat };
  }

  /** Two posts carrying a board, rising from the plinth top. */
  makeBoardPosts(spacing: number, height: number): THREE.Group {
    const g = new THREE.Group();
    const post = this.geo(new THREE.BoxGeometry(0.13, height, 0.13));
    for (const s of [-1, 1]) {
      const m = new THREE.Mesh(post, this.timber);
      m.position.set((s * spacing) / 2, height / 2, 0);
      m.castShadow = m.receiveShadow = true;
      g.add(m);
    }
    return g;
  }

  /* ---------------------------------------------------------------- */
  /* Traversal platforms                                               */
  /* ---------------------------------------------------------------- */

  /** Glacier-polished boulder with a snow cap. Top face at y=0. */
  makeSteppingStone(w: number, d: number, rise: number, seed: number): THREE.Group {
    const g = new THREE.Group();
    const bodyH = rise + 2.2;
    const body = new THREE.Mesh(this.geo(crustBox(w, bodyH, d, seed, 0.26, 3)), this.stone);
    body.position.y = -0.12;
    body.castShadow = body.receiveShadow = true;
    g.add(body);
    const cap = new THREE.Mesh(this.geo(crustBox(w * 0.96, 0.16, d * 0.96, seed + 7, 0.09, 4)), this.snow);
    cap.castShadow = cap.receiveShadow = true;
    g.add(cap);
    return g;
  }

  /** Blue ice block: a fractured slab with a dusting of snow on top. */
  makeIceBlock(w: number, d: number, rise: number, seed: number): THREE.Group {
    const g = new THREE.Group();
    const bodyH = rise + 2.0;
    const body = new THREE.Mesh(this.geo(crustBox(w, bodyH, d, seed, 0.3, 2)), this.ice);
    body.position.y = -0.1;
    body.castShadow = body.receiveShadow = true;
    g.add(body);
    const cap = new THREE.Mesh(
      this.geo(crustBox(w * 0.9, 0.14, d * 0.9, seed + 3, 0.1, 3)),
      this.snow,
    );
    cap.castShadow = cap.receiveShadow = true;
    g.add(cap);
    // A shard leaning against the uphill side.
    const shard = new THREE.Mesh(this.geo(taperedPrism(w * 0.3, d * 0.3, rise * 1.4, 0.5)), this.ice);
    shard.position.set(-w * 0.3, -0.16, -d * 0.34);
    shard.rotation.z = 0.22;
    shard.castShadow = true;
    g.add(shard);
    return g;
  }

  /** Expedition decking: planks on cross beams, posts down into the snow. */
  makeTimberDeck(w: number, d: number, rise: number, seed: number, rails = false): THREE.Group {
    const g = new THREE.Group();
    const rand = mulberry32(seed);
    const planks = Math.max(3, Math.round(d / 0.55));
    const plankD = (d / planks) * 0.86;
    const plankGeo = this.geo(new THREE.BoxGeometry(w, 0.11, plankD));
    for (let i = 0; i < planks; i++) {
      const p = new THREE.Mesh(plankGeo, this.timber);
      p.position.set((rand() - 0.5) * 0.05, -0.055, -d / 2 + ((i + 0.5) * d) / planks);
      p.rotation.z = (rand() - 0.5) * 0.012;
      p.castShadow = p.receiveShadow = true;
      g.add(p);
    }
    const beamGeo = this.geo(new THREE.BoxGeometry(w * 0.94, 0.14, 0.16));
    for (const s of [-1, 1]) {
      const b = new THREE.Mesh(beamGeo, this.timber);
      b.position.set(0, -0.18, (s * d) / 2 - s * 0.35);
      b.castShadow = b.receiveShadow = true;
      g.add(b);
    }
    const postH = rise + 1.6;
    const postGeo = this.geo(new THREE.BoxGeometry(0.17, postH, 0.17));
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const p = new THREE.Mesh(postGeo, this.timber);
        p.position.set((sx * (w - 0.36)) / 2, -0.25 - postH / 2, (sz * (d - 0.36)) / 2);
        p.castShadow = p.receiveShadow = true;
        g.add(p);
      }
    }
    if (rails) {
      const railH = 0.95;
      const stanchion = this.geo(new THREE.BoxGeometry(0.09, railH, 0.09));
      const ropeGeo = this.geo(new THREE.CylinderGeometry(0.028, 0.028, d - 0.2, 6));
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const s = new THREE.Mesh(stanchion, this.timber);
          s.position.set((sx * (w - 0.3)) / 2, railH / 2, (sz * (d - 0.4)) / 2);
          s.castShadow = true;
          g.add(s);
        }
        for (let k = 0; k < 2; k++) {
          const r = new THREE.Mesh(ropeGeo, this.rope);
          r.rotation.x = Math.PI / 2;
          r.position.set((sx * (w - 0.3)) / 2, railH - k * 0.34, 0);
          g.add(r);
        }
      }
      // Snow settled along the windward rail.
      const drift = new THREE.Mesh(
        this.geo(crustBox(w * 0.9, 0.1, 0.22, seed + 11, 0.06, 3)),
        this.snow,
      );
      drift.position.set(0, 0.05, -d / 2 + 0.18);
      g.add(drift);
    }
    return g;
  }

  /** Wind-carved snow pillar: undercut at the base, corniced on top. */
  makeSnowPillar(w: number, d: number, rise: number, seed: number): THREE.Group {
    const g = new THREE.Group();
    const rand = mulberry32(seed);
    const bodyH = rise + 2.0;
    const body = new THREE.Mesh(this.geo(taperedPrism(w, d, bodyH, 0.72)), this.snow);
    body.position.y = -0.1;
    body.rotation.y = (rand() - 0.5) * 0.5;
    body.castShadow = body.receiveShadow = true;
    g.add(body);
    // Cornice lip: slightly wider than the body, still inside the collider box.
    const cap = new THREE.Mesh(this.geo(crustBox(w, 0.14, d, seed + 5, 0.08, 4)), this.snow);
    cap.castShadow = cap.receiveShadow = true;
    g.add(cap);
    // Blue ice showing through where the wind has scoured the flank.
    const scour = new THREE.Mesh(
      this.geo(new THREE.BoxGeometry(w * 0.34, rise * 0.6, 0.1)),
      this.ice,
    );
    scour.position.set(w * 0.1, -rise * 0.5, d / 2 - 0.06);
    g.add(scour);
    return g;
  }

  /* ---------------------------------------------------------------- */
  /* Traversal band walls                                              */
  /* ---------------------------------------------------------------- */

  private bodyMaterial(kind: PlatformKind): THREE.MeshStandardMaterial {
    switch (kind) {
      case 'stone':
        return this.stone;
      case 'ice':
        return this.ice;
      case 'timber':
        return this.timber;
      default:
        return this.snow;
    }
  }

  /**
   * A STEP band: a low wall right across the gully whose crest is the landing
   * surface. Built from the exact collider blocks, so the visible crest and the
   * surface the capsule stands on are the same number by construction.
   *
   * DIRECTIONAL READ — this is the fix for "hurdles are still facing reverse".
   * The play-tester saw featureless grey slabs with no front and no back, set
   * diagonally off to one side, and could not tell which way the route went or
   * which face to jump from. Every band now carries, on its APPROACH (+Z) face
   * only:
   *   - a saffron chevron course pointing UP and along the route,
   *   - a snow cornice that overhangs the approach and not the far side,
   *   - a landing mat glowing on the crest at the route centre.
   * The far (-Z) face is bare. If the player is looking at bare ice with no
   * chevrons, they are facing back down the mountain.
   */
  makeBandWall(
    blocks: ReadonlyArray<WallBlock>,
    depth: number,
    kind: PlatformKind,
    seed: number,
  ): THREE.Group {
    const g = new THREE.Group();
    if (blocks.length === 0) return g;
    const rand = mulberry32(seed);
    const t = depth / 2;
    const capH = 0.22;

    const bodies: Array<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }> = [];
    const caps: typeof bodies = [];
    for (const b of blocks) {
      if (!Number.isFinite(b.top) || !Number.isFinite(b.bottom) || b.top <= b.bottom) continue;
      // Far out on the flanks the wall is not drawn as a wall at all — see
      // `flankRubble`. The colliders are unchanged; only the mesh differs.
      if (Math.abs((b.x0 + b.x1) / 2) >= RUBBLE_X) continue;
      bodies.push({ x0: b.x0, x1: b.x1, y0: b.bottom, y1: b.top - capH, z0: -t, z1: t });
      // Cornice: overhangs the APPROACH side only, so the silhouette says which
      // way is forward even from a distance. Top face exactly on the crest.
      const over = 0.16 + rand() * 0.12;
      caps.push({
        x0: b.x0 - 0.04,
        x1: b.x1 + 0.04,
        y0: b.top - capH,
        y1: b.top,
        z0: -t - 0.04,
        z1: t + over,
      });
    }

    const body = new THREE.Mesh(this.geo(boxSoup(bodies, WALL_UV_TILE)), this.bodyMaterial(kind));
    body.castShadow = body.receiveShadow = true;
    g.add(body);

    const cap = new THREE.Mesh(this.geo(boxSoup(caps, 1.6)), this.snow);
    cap.castShadow = cap.receiveShadow = true;
    g.add(cap);

    this.addFlankRubble(g, blocks, t, seed + 1517);


    /* NO FACE RELIEF EITHER. I tried it — scoured ribs of ice on the approach
     * face, 5 cm proud, to break up the repetitive white terraces — and the capture
     * was unambiguous: at 1.4 m spacing on a 1.2 m wall they read as blue picket
     * planks nailed across every band, which is worse than the flat wall was. The
     * repetition on these bands is a LEVEL problem (a row of full-width walls) and
     * it cannot be papered over with surface detail. Anything that lands on a step
     * band's face has to survive being seen from two metres, three times in a row.
     */

    // NO PAINT ON A STEP BAND. There were chevrons here, then a saffron flash
    // where the chevrons had been, and a capture shows why neither belongs: a
    // horizontal painted strip across a low white wall reads as a rusted steel
    // plate bolted to it, three times over, right where the player is looking.
    // A step band does not need to be found — its crest runs the whole corridor
    // and can be crossed anywhere. What it needs to say is WHICH WAY IS FORWARD,
    // and the snow cornice overhanging the approach face, the glowing landing mat
    // on the crest and the pair of flagged wands in front of it all say that
    // without painting anything. Route paint is now used only on the jambs of a
    // gate opening, where it frames a door.

    /* BROKEN ROCK ON THE FAR FLANKS ONLY.
     *
     * The rule learned the hard way stands: nothing may stand proud of a crest the
     * player can land on. But past `STEP_CROWN_X` a step band's crest is no longer
     * landable — the saddle profile in layout.ts has multiplied the authored rise by
     * enough that the crest there is metres above the ground and above the jump apex
     * — so rubble up there can never be landed inside. That is where the flank
     * silhouette needs breaking up, and nowhere else.
     */
    const crown = crownBoxes(blocks, t, seed + 733, STEP_CROWN_X, 1.1);
    if (crown.length > 0) {
      const rocks = new THREE.Mesh(this.geo(boxSoup(crown, 2.4)), this.stone);
      rocks.castShadow = rocks.receiveShadow = true;
      g.add(rocks);
    }

    // NO CROWN BLOCKS ON A STEP BAND'S CROSSING ZONE. They were added here to break up the
    // ruler-flat crest, and a play-tester's screenshots show what that actually
    // did: a step band's crest IS the landing surface, at every x, so decoration
    // standing proud of it is decoration the player lands INSIDE. He photographed
    // himself buried to the knees in blue ice blocks and reported "the character
    // just gets inside them". Anything above a landable crest is a bug. The
    // silhouette on a step band comes from the snow cornice and the drift instead,
    // both of which stay below the crest by construction.

    return g;
  }

  /**
   * The GATE band wall: same construction, but tall and crowned with séracs so it
   * reads as "not a ledge". See makeIceWallSection for why the spikes deliberately
   * poke above the collider.
   */
  makeGateWall(
    blocks: ReadonlyArray<WallBlock>,
    depth: number,
    kind: PlatformKind,
    seed: number,
    openings: ReadonlyArray<{ x0: number; x1: number }> = [],
  ): THREE.Group {
    const g = new THREE.Group();
    if (blocks.length === 0) return g;
    const rand = mulberry32(seed);
    const t = depth / 2;
    const capH = 0.3;

    const bodies: Array<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }> = [];
    const caps: typeof bodies = [];
    for (const b of blocks) {
      if (!Number.isFinite(b.top) || !Number.isFinite(b.bottom) || b.top <= b.bottom) continue;
      if (Math.abs((b.x0 + b.x1) / 2) >= RUBBLE_X) continue;
      bodies.push({ x0: b.x0, x1: b.x1, y0: b.bottom, y1: b.top - capH, z0: -t, z1: t });
      caps.push({
        x0: b.x0 - 0.07,
        x1: b.x1 + 0.07,
        y0: b.top - capH,
        y1: b.top,
        z0: -t - 0.1,
        z1: t + 0.14,
      });
    }
    const body = new THREE.Mesh(this.geo(boxSoup(bodies, WALL_UV_TILE)), this.bodyMaterial(kind));
    body.castShadow = body.receiveShadow = true;
    g.add(body);
    const cap = new THREE.Mesh(this.geo(boxSoup(caps, 1.6)), this.snow);
    cap.castShadow = cap.receiveShadow = true;
    g.add(cap);

    // Marking on the approach face. A gate wall gets JAMBS ONLY — two vertical
    // flashes of route paint framing each opening, i.e. a doorframe. It used to
    // get a horizontal warning course as well, and between the two the wall read
    // as a barricade with stripes rather than a wall with a way through it. The
    // horizontal cue's job (be visible from the approach) is done far better by
    // the portal towers and the light column, which stand ABOVE the crest.
    // A wall with no openings at all keeps a single course, low down, as pure
    // "this is not a ledge" signage.
    const marks = jambFaces(blocks, openings, t, capH, 4.0);
    g.add(new THREE.Mesh(this.geo(boxSoup(marks, 1.1)), this.routeMark));

    // Broken ice standing on the crest, everywhere except right beside the
    // openings — the contrast is what makes an opening findable.
    const crown = crownBoxes(blocks, t, seed + 613, FLANK_ROUGH_X, 1.15);
    if (crown.length > 0) {
      const rocks = new THREE.Mesh(this.geo(boxSoup(crown, 2.2)), this.bodyMaterial(kind));
      rocks.castShadow = rocks.receiveShadow = true;
      g.add(rocks);
    }

    if (!this.lowTier) {
      // A 4-sided CONE is a party hat: smooth, symmetric, and identical to every
      // other one on the wall. A mobile capture has two of them standing over a
      // gate reading exactly like blue traffic cones. A tapered square PRISM is
      // what a sérac is — a fractured block, wider at the base than the top but
      // still flat-faced — and leaning them at different angles breaks the
      // repetition that made them read as props.
      const cone = this.geo(taperedPrism(0.62, 0.52, 1.25, 0.42));
      for (const b of blocks) {
        const w = b.x1 - b.x0;
        if (Math.abs((b.x0 + b.x1) / 2) < FLANK_ROUGH_X * 0.5) continue;
        const n = Math.max(1, Math.min(4, Math.round(w / 2.4)));
        for (let i = 0; i < n; i++) {
          const m = new THREE.Mesh(cone, this.ice);
          m.position.set(
            b.x0 + ((i + 0.5) * w) / n + (rand() - 0.5) * 0.4,
            // taperedPrism's top face is at its own y = 0, so the block hangs below
            // the position: lift it by roughly its height to stand it on the crest.
            b.top + 1.05 + rand() * 0.4,
            (rand() - 0.5) * depth * 0.4,
          );
          m.rotation.y = rand() * 1.6;
          m.rotation.z = (rand() - 0.5) * 0.34;
          m.scale.set(0.8 + rand() * 0.4, 0.7 + rand() * 0.8, 0.8 + rand() * 0.4);
          m.castShadow = true;
          g.add(m);
        }
      }
    }

    return g;
  }

  /* ---------------------------------------------------------------- */
  /* Finding the way through                                           */
  /* ---------------------------------------------------------------- */

  /**
   * THE GATE PORTAL — the fix for "the obstacle can't be jumped on".
   *
   * A gate band is a 68 m wall with one to three 2.6-3.6 m openings in it. That
   * is a sound shape (it is the only shape a play-test has ever proved
   * unavoidable) but it has a hard failure mode: a player who walks up to the
   * wall anywhere other than a lane sees a blank face taller than he can jump and
   * concludes the game is broken. Everything the level had to say otherwise —
   * 2.3 m route wands, a landing mat lying flat on a plug top, a signpost 11 m off
   * to the side — is SHORTER than the wall and invisible against it.
   *
   * So each opening gets a portal that is TALLER than the wall it pierces:
   *   - two buttress towers standing 1.9 m proud of the crest, framing the gap,
   *   - a lantern on each tower, self-illuminated so it survives a shadowed face,
   *   - prayer-flag streamers strung between them, which flutter in the wind and
   *     are the one thing on a snow mountain that catches the eye at any distance,
   *   - a soft column of light rising out of the opening, visible over the wall
   *     from anywhere in the corridor.
   *
   * Local space: origin on the snow at the centre of the opening, +Z towards the
   * approaching player. `crest` is the wall's crest height above that origin.
   */
  makeGatePortal(openW: number, crest: number, depth: number, seed: number): THREE.Group {
    const g = new THREE.Group();
    const rand = mulberry32(seed);
    const towerH = crest + PORTAL_OVERSHOOT;
    const towerW = 0.82;
    const hx = openW / 2 + towerW / 2 + 0.12;

    for (const s of [-1, 1]) {
      // Rock buttress, tapered so it reads as masonry rather than as a post.
      const tower = new THREE.Mesh(
        this.geo(taperedPrism(towerW, Math.min(depth + 0.5, 1.5), towerH, 0.72)),
        this.stone,
      );
      tower.position.set(s * hx, towerH, 0);
      tower.castShadow = tower.receiveShadow = true;
      g.add(tower);

      // Snow cap on the tower head.
      const cap = new THREE.Mesh(
        this.geo(crustBox(towerW + 0.14, 0.22, Math.min(depth + 0.6, 1.6), seed + 3, 0.08, 3)),
        this.snow,
      );
      cap.position.set(s * hx, towerH + 0.22, 0);
      cap.castShadow = true;
      g.add(cap);

      // Lantern: emissive, so the portal still reads when the wall is in shadow.
      const lantern = new THREE.Mesh(this.geo(new THREE.OctahedronGeometry(0.2, 0)), this.lantern);
      lantern.position.set(s * hx, towerH + 0.52, 0.06);
      g.add(lantern);

      const halo = new THREE.Mesh(this.geo(new THREE.PlaneGeometry(1.5, 1.5)), this.haloMaterial());
      halo.position.copy(lantern.position);
      halo.position.z += 0.12;
      halo.renderOrder = this.decalOrder.halo++;
      g.add(halo);
    }

    // Streamers between the towers. ONE card with the pennant texture tiled
    // across it, not one mesh per flag: at seven flags a portal and ten portals in
    // the run that was 70 draw calls of bunting, which is most of a mobile frame's
    // budget spent on decoration.
    const span = hx * 2;
    const bunting = new THREE.Mesh(
      this.geo(new THREE.PlaneGeometry(span, 0.26)),
      this.buntingMaterial(Math.max(3, Math.round(span / 0.62))),
    );
    bunting.position.set(0, towerH + 0.3, 0.08);
    g.add(bunting);
    // A token of sag, so the line is not a ruler: the card is tipped slightly.
    bunting.rotation.z = (rand() - 0.5) * 0.04;

    // The light column. Additive and depth-tested but not depth-writing, so it
    // never occludes the geometry the player is trying to read.
    const shaft = new THREE.Mesh(
      this.geo(new THREE.CylinderGeometry(openW * 0.34, openW * 0.46, towerH + 5.5, 10, 1, true)),
      this.shaftMaterial(),
    );
    shaft.position.y = (towerH + 5.5) / 2;
    shaft.renderOrder = this.decalOrder.shaft++;
    g.add(shaft);

    return g;
  }

  /**
   * Just the light column from a portal, on its own: the checkpoint ramparts want
   * the "cross here" beacon but not the buttress towers, because each of their
   * four openings already carries an answer board standing above the crest and a
   * pair of towers per lane would wall the quiz in.
   */
  makeGateShaft(openW: number, height: number): THREE.Mesh {
    const shaft = new THREE.Mesh(
      this.geo(new THREE.CylinderGeometry(openW * 0.34, openW * 0.46, height, 10, 1, true)),
      this.shaftMaterial(),
    );
    shaft.position.y = height / 2;
    shaft.renderOrder = this.decalOrder.shaft++;
    return shaft;
  }

  /**
   * A warm ribbon lying on the snow, threading from the corridor centre to a
   * crossing point. Breadcrumbs: the player follows it laterally to the lane
   * instead of walking into the wall and giving up.
   *
   * `pts` are world-space, already sitting on the terrain; the ribbon is welded
   * into one geometry and one draw call.
   */
  makeRouteRibbon(pts: ReadonlyArray<THREE.Vector3>, width = 0.9): THREE.Mesh | null {
    if (pts.length < 2) return null;
    const pos: number[] = [];
    const uv: number[] = [];
    const nor: number[] = [];
    let run = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len < 1e-4) continue;
      // Perpendicular in the ground plane.
      const px = (-dz / len) * (width / 2);
      const pz = (dx / len) * (width / 2);
      const v0 = run / width;
      const v1 = (run + len) / width;
      run += len;
      const y = 0.1;
      pos.push(
        a.x - px, a.y + y, a.z - pz, a.x + px, a.y + y, a.z + pz, b.x + px, b.y + y, b.z + pz,
        a.x - px, a.y + y, a.z - pz, b.x + px, b.y + y, b.z + pz, b.x - px, b.y + y, b.z - pz,
      );
      uv.push(0, v0, 1, v0, 1, v1, 0, v0, 1, v1, 0, v1);
      for (let k = 0; k < 6; k++) nor.push(0, 1, 0);
    }
    if (pos.length === 0) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    geo.computeBoundingSphere();
    this.geo(geo);
    const mesh = new THREE.Mesh(geo, this.ribbonMaterial());
    mesh.renderOrder = this.decalOrder.ribbon++;
    return mesh;
  }

  /**
   * A lantern head: emissive body plus an additive halo card. Shared by the gate
   * portals and the route wands so "warm light means the route goes here" is one
   * language learned once, whatever the obstacle.
   */
  makeLantern(scale = 1): THREE.Group {
    const g = new THREE.Group();
    const body = new THREE.Mesh(
      this.geo(new THREE.OctahedronGeometry(0.12 * scale, 0)),
      this.lantern,
    );
    g.add(body);
    const halo = new THREE.Mesh(
      this.geo(new THREE.PlaneGeometry(0.8 * scale, 0.8 * scale)),
      this.haloMaterial(),
    );
    halo.position.z = 0.1;
    halo.renderOrder = this.decalOrder.halo++;
    g.add(halo);
    return g;
  }

  /** Pennant cloth with the flag tiled `n` times across, for a bunting card. */
  private buntingMaterial(n: number): THREE.MeshStandardMaterial {
    const tex = this.pennant.clone();
    tex.wrapS = THREE.RepeatWrapping;
    tex.repeat.set(n, 1);
    tex.needsUpdate = true;
    const m = new THREE.MeshStandardMaterial({
      map: tex,
      side: THREE.DoubleSide,
      roughness: 0.8,
      transparent: true,
      alphaTest: 0.4,
    });
    this.track(tex, m);
    return m;
  }

  private haloMaterial(): THREE.MeshBasicMaterial {
    const m = this.decalDepth(new THREE.MeshBasicMaterial({
      map: this.glowTex,
      color: 0xffc978,
      transparent: true,
      // 0.62 with a 1 m card put a blinding diamond in the foreground whenever the
      // player stood next to a route wand. The lantern has to read from 40 m, not
      // dominate from 2 m.
      opacity: 0.4,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    this.track(m);
    return m;
  }

  private shaftMaterial(): THREE.MeshBasicMaterial {
    if (!this.shaftTex) {
      this.shaftTex = makeShaftTexture();
      this.track(this.shaftTex);
    }
    // NOT ADDITIVE. Additive blending adds light to what is already there, and
    // what is already there is 90%-albedo sunlit snow — so the column was
    // mathematically incapable of showing up against the one background it has to
    // show up against. A play-tester stood at a gate and reported it as "just a
    // big wall" with no cue in sight. Normal blending TINTS instead of adding, so
    // the column reads as a saffron shaft on snow and still glows against sky.
    const m = this.decalDepth(new THREE.MeshBasicMaterial({
      map: this.shaftTex,
      color: 0xffa53d,
      transparent: true,
      opacity: 0.5,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    this.track(m);
    return m;
  }

  private ribbonMaterial(): THREE.MeshBasicMaterial {
    if (!this.ribbonTex) {
      this.ribbonTex = makeRibbonTexture();
      this.track(this.ribbonTex);
    }
    // Same reasoning as the light column: a breadcrumb that only adds light is
    // invisible on snow.
    const m = this.decalDepth(new THREE.MeshBasicMaterial({
      map: this.ribbonTex,
      color: 0xff9c33,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    this.track(m);
    return m;
  }

  /**
   * THE TROUGH FILLER — the fix for "the character is still entering the
   * obstacles", and the last of three separate causes of that one complaint.
   *
   * A staircase of step bands is authored as walls 3.2-3.8 m apart, each 2.4 m
   * thick. That leaves a 1.0-1.4 m slot of open snow between consecutive walls,
   * with a 1.2-1.45 m face on BOTH sides of it. A player who fluffs a hop drops
   * into that slot and is stood in a pit up to his chest, with a wall in front of
   * him and a wall behind him — and a play-tester photographed exactly that and
   * read it, correctly, as the obstacle having swallowed him. (It is escapable: a
   * 1.45 m lip against a 2.44 m apex. Escapable is not the same as acceptable.)
   *
   * Filling the slot flush with the DOWNHILL wall's crest turns the row of fences
   * into what it was always meant to be: a flight of terraces. Each crest is still
   * a jump above the one before it, because the ground under the next wall is a
   * ramp's worth higher — the geometry of the climb is unchanged, and every audit
   * still measures its step-ups from the terrain, so they stay conservative.
   */
  makeCrestFill(
    blocks: ReadonlyArray<WallBlock>,
    z0: number,
    z1: number,
    kind: PlatformKind,
    seed: number,
  ): THREE.Group {
    const g = new THREE.Group();
    if (blocks.length === 0 || z1 - z0 <= 1e-3) return g;
    const capH = 0.16;
    const bodies: Array<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }> = [];
    const caps: typeof bodies = [];
    for (const b of blocks) {
      if (!Number.isFinite(b.top) || !Number.isFinite(b.bottom) || b.top <= b.bottom) continue;
      bodies.push({ x0: b.x0, x1: b.x1, y0: b.bottom, y1: b.top - capH, z0, z1 });
      caps.push({ x0: b.x0, x1: b.x1, y0: b.top - capH, y1: b.top, z0, z1 });
    }
    const body = new THREE.Mesh(this.geo(boxSoup(bodies, WALL_UV_TILE)), this.bodyMaterial(kind));
    body.castShadow = body.receiveShadow = true;
    g.add(body);
    const cap = new THREE.Mesh(this.geo(boxSoup(caps, 1.8)), this.snow);
    cap.castShadow = cap.receiveShadow = true;
    g.add(cap);
    void seed;
    return g;
  }

  /**
   * Draw the far flanks of a band as broken rock instead of as wall. The colliders
   * are untouched by this — it changes only what the player sees. See `flankRubble`
   * for why a uniform wall cannot be made to look right out there.
   */
  private addFlankRubble(
    g: THREE.Group,
    blocks: ReadonlyArray<WallBlock>,
    t: number,
    seed: number,
  ): void {
    const { rock, cap } = flankRubble(blocks, t, seed, RUBBLE_X);
    if (rock.length === 0) return;
    const mesh = new THREE.Mesh(this.geo(boxSoup(rock, 3.2)), this.stone);
    mesh.castShadow = mesh.receiveShadow = true;
    g.add(mesh);
    if (cap.length > 0) {
      const snow = new THREE.Mesh(this.geo(boxSoup(cap, 2)), this.snow);
      snow.castShadow = snow.receiveShadow = true;
      g.add(snow);
    }
  }

  /** Additive landing mat lying on a crest: the same "you can land here" cue the
   *  answer plinths use, so the affordance is learned once. */
  makeLandingMat(w: number, d: number): THREE.Mesh {
    const mat = this.decalDepth(new THREE.MeshBasicMaterial({
      map: this.glowTex,
      color: 0xffc070,
      transparent: true,
      opacity: 0.42,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    this.track(mat);
    const mesh = new THREE.Mesh(this.geo(new THREE.PlaneGeometry(w, d)), mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.renderOrder = this.decalOrder.mat++;
    return mesh;
  }

  /**
   * A route sign on a post, facing the approaching player: an arrow and a word.
   * The level had nothing at all telling the player which way to go, which is the
   * other half of "the hurdles face the wrong way" — there was no front.
   */
  makeWaySign(tex: THREE.Texture, w = 1.5, h = 0.75, postH = 1.9): THREE.Group {
    const g = new THREE.Group();
    const post = new THREE.Mesh(this.geo(new THREE.BoxGeometry(0.1, postH, 0.1)), this.timber);
    post.position.y = postH / 2;
    post.castShadow = true;
    g.add(post);
    const mat = new THREE.MeshBasicMaterial({
      map: tex,
      transparent: true,
      color: new THREE.Color(BOARD_GAIN, BOARD_GAIN, BOARD_GAIN),
      side: THREE.FrontSide,
    });
    this.track(mat);
    const panel = new THREE.Mesh(this.geo(new THREE.PlaneGeometry(w, h)), mat);
    panel.position.set(0, postH + h * 0.4, 0.06);
    g.add(panel);
    const back = new THREE.Mesh(
      this.geo(new THREE.BoxGeometry(w * 1.02, h * 1.06, 0.07)),
      this.timber,
    );
    back.position.set(0, postH + h * 0.4, 0);
    back.castShadow = true;
    g.add(back);
    return g;
  }

  /* NOTE — there used to be a `makeGantry()` here: a 9.6 x 5.4 m billboard on
   * trestle legs, straddling the route at every cairn and 3 m in front of the
   * cold-boot spawn. The play-tester's screenshots were of a signboard, not of a
   * mountain, and the chase camera's boom ended up inside it. It is gone; the
   * modest off-line signpost that replaced it is `makeWaySign()` above, and the
   * question and answers live on the HUD. Do not bring it back. */

  /* ---------------------------------------------------------------- */
  /* Checkpoint barrier                                                */
  /* ---------------------------------------------------------------- */

  /**
   * One block of the checkpoint rampart. Unlike every other piece in this kit
   * this is deliberately NOT a landing surface, and it has to say so at a
   * glance, because a player who reads it as a ledge will try to jump it and
   * conclude the game is broken when they cannot.
   *
   * So it breaks the kit's own rule on purpose: the sérac spikes poke *above*
   * y = 0 (the collider's top face). Nothing can ever stand up there — the crest
   * is 4.8 m over the ground and the jump apex is 2.44 m — so there is no
   * float/sink hazard, and a jagged crest reads as "wall" where a flat one reads
   * as "step". The foot course of dark rock grounds it in the mountain and the
   * snow cornice ties it to the terrain.
   */
  makeIceWallSection(
    w: number,
    h: number,
    d: number,
    seed: number,
    spikes = 3,
  ): THREE.Group {
    const g = new THREE.Group();
    const rand = mulberry32(seed);
    const segs = Math.max(2, Math.min(10, Math.round(w / 1.4)));
    const capH = 0.3;

    // UVs come out of BoxGeometry as 0..1 per face, which would stretch one tile
    // of ice over a 7 x 12 m block and hand back exactly the flat, scale-free
    // surface the texture exists to remove. Remap to metres.
    const bodyGeo = uvToMetres(
      crustBox(w, Math.max(0.8, h - capH), d, seed + 1, 0.34, segs),
      w,
      Math.max(0.8, h - capH),
      2.6,
    );
    const body = new THREE.Mesh(this.geo(bodyGeo), this.ice);
    body.position.y = -capH;
    body.castShadow = body.receiveShadow = true;
    g.add(body);

    // Wind-loaded cornice along the crest. Top face exactly at y = 0.
    const cap = new THREE.Mesh(
      this.geo(crustBox(w + 0.14, capH, d + 0.22, seed + 2, 0.14, segs)),
      this.snow,
    );
    cap.castShadow = cap.receiveShadow = true;
    g.add(cap);

    // Rock course at the foot: the rampart is founded on the mountain, not
    // resting on the snow like a prop.
    if (!this.lowTier) {
      const foot = new THREE.Mesh(
        this.geo(new THREE.BoxGeometry(w + 0.18, 0.8, d + 0.4)),
        this.stone,
      );
      foot.position.y = -h + 0.4;
      foot.receiveShadow = true;
      g.add(foot);
    }

    // Séracs. One shared cone per block. Four gates' worth of rampart is a lot
    // of small static meshes, so the mobile tier thins the crest out — the
    // silhouette still reads as broken ice from the cornice displacement alone.
    if (this.lowTier) spikes = Math.min(spikes, 2);
    if (spikes > 0) {
      // Tapered prisms, not cones — see the note in makeGateWall.
      const cone = this.geo(taperedPrism(0.58, 0.5, 1.2, 0.4));
      for (let i = 0; i < spikes; i++) {
        const t = spikes === 1 ? 0.5 : i / (spikes - 1);
        const m = new THREE.Mesh(cone, this.ice);
        m.position.set(
          (t - 0.5) * Math.max(0, w - 0.8),
          // Same lift as the gate wall's séracs: the prism's top face is y = 0.
          1.0 + rand() * 0.4,
          (rand() - 0.5) * d * 0.42,
        );
        m.rotation.y = rand() * 1.6;
        m.rotation.z = (rand() - 0.5) * 0.36;
        m.scale.set(0.78 + rand() * 0.5, 0.7 + rand() * 0.9, 0.78 + rand() * 0.5);
        m.castShadow = true;
        g.add(m);
      }
    }

    return g;
  }

  /* ---------------------------------------------------------------- */
  /* Route furniture                                                   */
  /* ---------------------------------------------------------------- */

  /**
   * Checkpoint cairn: a stacked stone marker with a tricolour pennant, a
   * lantern that lights when the checkpoint is reached, and a numbered plate.
   */
  makeCairn(plateTex: THREE.Texture): {
    group: THREE.Group;
    lanternMaterial: THREE.MeshStandardMaterial;
    pennant: THREE.Mesh;
  } {
    const group = new THREE.Group();
    const rand = mulberry32(9001);

    // Stacked stones, biggest at the bottom.
    let y = 0;
    for (let i = 0; i < 5; i++) {
      const s = 1.15 - i * 0.16;
      const h = 0.34 - i * 0.03;
      const stone = new THREE.Mesh(this.geo(crustBox(s, h, s * 0.86, 400 + i, 0.08, 2)), this.stone);
      stone.position.set((rand() - 0.5) * 0.1, y + h, (rand() - 0.5) * 0.1);
      stone.rotation.y = rand() * 0.7;
      stone.castShadow = stone.receiveShadow = true;
      group.add(stone);
      y += h;
    }

    const mast = new THREE.Mesh(
      this.geo(new THREE.CylinderGeometry(0.055, 0.075, 3.6, 7)),
      this.timber,
    );
    mast.position.y = y + 1.8;
    mast.castShadow = true;
    group.add(mast);

    const pennant = new THREE.Mesh(this.geo(new THREE.PlaneGeometry(1.0, 0.62)), this.cloth);
    pennant.position.set(0.52, y + 3.1, 0);
    group.add(pennant);

    const plate = new THREE.Mesh(
      this.geo(new THREE.PlaneGeometry(1.5, 0.94)),
      new THREE.MeshBasicMaterial({
        map: plateTex,
        transparent: true,
        color: new THREE.Color(BOARD_GAIN, BOARD_GAIN, BOARD_GAIN),
      }),
    );
    plate.position.set(0, y + 1.55, 0.12);
    group.add(plate);

    const lanternMaterial = new THREE.MeshStandardMaterial({
      color: 0x2a1c0e,
      emissive: 0xffb257,
      emissiveIntensity: 0.15,
      roughness: 0.5,
      metalness: 0.4,
    });
    const lantern = new THREE.Mesh(
      this.geo(new THREE.BoxGeometry(0.26, 0.34, 0.26)),
      lanternMaterial,
    );
    lantern.position.set(-0.3, y + 0.9, 0.16);
    lantern.castShadow = true;
    group.add(lantern);

    return { group, lanternMaterial, pennant };
  }

  /**
   * The flagpole. A guyed alpine mast on a stone plinth with a halyard cleat,
   * foot pegs the boy visibly climbs, and prayer-flag lines running off to the
   * snow — the summit needs to look like somewhere people go.
   */
  makeFlagpole(height: number): { group: THREE.Group; beacon: THREE.Mesh; pegs: THREE.Group } {
    const group = new THREE.Group();

    const base = new THREE.Mesh(
      this.geo(new THREE.CylinderGeometry(1.05, 1.35, 0.55, 16)),
      this.stone,
    );
    base.position.y = 0.27;
    base.castShadow = base.receiveShadow = true;
    group.add(base);

    const snowRing = new THREE.Mesh(
      this.geo(new THREE.CylinderGeometry(1.5, 1.85, 0.2, 18)),
      this.snow,
    );
    snowRing.position.y = 0.09;
    snowRing.receiveShadow = true;
    group.add(snowRing);

    const mast = new THREE.Mesh(
      this.geo(new THREE.CylinderGeometry(0.1, 0.14, height, this.lowTier ? 10 : 18)),
      this.metal,
    );
    mast.position.y = height / 2 + 0.5;
    mast.castShadow = true;
    group.add(mast);

    const finial = new THREE.Mesh(
      this.geo(new THREE.SphereGeometry(0.2, 14, 10)),
      new THREE.MeshStandardMaterial({
        color: 0xffd070,
        roughness: 0.18,
        metalness: 1,
        emissive: 0x2a1d05,
      }),
    );
    finial.position.y = height + 0.62;
    finial.castShadow = true;
    group.add(finial);

    // Foot pegs: the climb needs visible hand/footholds or it reads as magic.
    const pegs = new THREE.Group();
    const pegGeo = this.geo(new THREE.CylinderGeometry(0.035, 0.035, 0.44, 6));
    for (let i = 0; i < 12; i++) {
      const peg = new THREE.Mesh(pegGeo, this.metal);
      peg.rotation.z = Math.PI / 2;
      peg.position.set(0, 1.1 + i * 0.62, 0.1);
      peg.rotation.y = i % 2 === 0 ? 0.2 : -0.2;
      peg.castShadow = true;
      pegs.add(peg);
    }
    group.add(pegs);

    // Guy lines to three snow anchors.
    const guyGeo = this.geo(new THREE.CylinderGeometry(0.02, 0.02, 1, 5));
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * Math.PI * 2 + 0.6;
      const anchor = new THREE.Vector3(Math.cos(a) * 3.1, 0.1, Math.sin(a) * 3.1);
      const attach = new THREE.Vector3(0, height * 0.72, 0);
      const guy = new THREE.Mesh(guyGeo, this.rope);
      const dir = anchor.clone().sub(attach);
      guy.scale.set(1, dir.length(), 1);
      guy.position.copy(attach).addScaledVector(dir, 0.5);
      guy.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
      group.add(guy);

      const peg = new THREE.Mesh(this.geo(new THREE.BoxGeometry(0.14, 0.5, 0.14)), this.timber);
      peg.position.copy(anchor);
      peg.castShadow = true;
      group.add(peg);
    }

    // Prayer-flag line, one strand, sagging away downhill.
    const line = new THREE.Group();
    for (let i = 0; i < 9; i++) {
      const t = i / 8;
      const flag = new THREE.Mesh(this.geo(new THREE.PlaneGeometry(0.42, 0.3)), this.cloth);
      const sag = Math.sin(t * Math.PI) * 1.1;
      flag.position.set(-0.2 - t * 7.4, height * 0.62 - sag - t * 2.2, 0.6 + t * 2.2);
      flag.rotation.y = 0.5 + t * 0.4;
      line.add(flag);
    }
    group.add(line);

    // Reveal beacon: an additive column that fires once when the pole appears.
    const beacon = new THREE.Mesh(
      this.geo(new THREE.CylinderGeometry(1.5, 2.4, height * 4.5, 18, 1, true)),
      new THREE.MeshBasicMaterial({
        color: 0xffd08a,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    beacon.position.y = height * 2;
    beacon.visible = false;
    group.add(beacon);

    return { group, beacon, pegs };
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }
}

/** Soft radial falloff card, used for platform halos and landing markers. */
function makeRadialGlowTexture(size = 128): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  if (!g) throw new Error('[platformKit] 2d canvas context unavailable');
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(255,255,255,0.85)');
  grad.addColorStop(0.42, 'rgba(255,255,255,0.28)');
  grad.addColorStop(0.72, 'rgba(255,255,255,0.06)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/**
 * Vertical falloff for a portal's light column: bright at the snow, gone by the
 * top, and feathered at both edges across u so the cylinder has no visible seam
 * or hard silhouette.
 */
function makeShaftTexture(size = 64): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  if (!g) throw new Error('[platformKit] 2d canvas context unavailable');
  for (let y = 0; y < size; y++) {
    // v = 0 is the bottom of the cylinder once flipY is applied.
    const v = 1 - y / (size - 1);
    const fade = Math.pow(1 - v, 2.1);
    for (let x = 0; x < size; x++) {
      const u = x / (size - 1);
      // Edge feather: sin gives a soft limb on both sides of the tube.
      const edge = Math.pow(Math.sin(u * Math.PI), 0.55);
      const a = fade * edge * 0.9;
      g.fillStyle = `rgba(255,236,208,${a.toFixed(3)})`;
      g.fillRect(x, y, 1, 1);
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** Dashed breadcrumb ribbon: bright dashes along v, feathered across u. */
function makeRibbonTexture(size = 64): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  if (!g) throw new Error('[platformKit] 2d canvas context unavailable');
  for (let y = 0; y < size; y++) {
    const v = y / (size - 1);
    // Two dashes per texture tile, i.e. two per `width` metres of ribbon.
    const dash = Math.pow(Math.max(0, Math.sin(v * Math.PI * 2)), 1.4);
    for (let x = 0; x < size; x++) {
      const u = x / (size - 1);
      const edge = Math.pow(Math.sin(u * Math.PI), 0.7);
      const a = dash * edge * 0.95;
      g.fillStyle = `rgba(255,214,158,${a.toFixed(3)})`;
      g.fillRect(x, y, 1, 1);
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
