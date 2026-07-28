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
import { makeRockTextures, makeWoodTexture } from '../materials/proceduralTextures';
import type { PlatformKind } from './layout';
import { BOARD_GAIN, makeChevronTexture, makePennantTexture } from './signage';

/** One block of a traversal band wall, in world x/y with z local to the band. */
export interface WallBlock {
  x0: number;
  x1: number;
  /** World y of the crest — must equal the collider's top exactly. */
  top: number;
  /** World y of the deepest point the body needs to reach. */
  bottom: number;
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

/** How far either side of the route line an obstacle carries its chevrons. */
const CHEVRON_HALF_X = 8.5;

/**
 * The chevron plates on the approach face of a band, clipped to the middle of the
 * corridor. `drop` lowers the course below the crest (the tall gate walls carry
 * theirs at head height, not 4.4 m up where nobody can read them).
 */
function markedFaces(
  blocks: ReadonlyArray<WallBlock>,
  t: number,
  drop: number,
  height: number,
): Array<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }> {
  const out: Array<{ x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }> = [];
  for (const b of blocks) {
    const x0 = Math.max(b.x0 + 0.02, -CHEVRON_HALF_X);
    const x1 = Math.min(b.x1 - 0.02, CHEVRON_HALF_X);
    if (x1 - x0 <= 0.05) continue;
    const h = Math.min(height, Math.max(0.3, b.top - b.bottom - drop));
    out.push({ x0, x1, y0: b.top - drop - h, y1: b.top - drop, z0: t, z1: t + 0.05 });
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
  /** Saffron chevron course painted on the approach face of every obstacle. */
  readonly chevron: THREE.MeshStandardMaterial;

  private pennant: THREE.Texture;
  private glowTex: THREE.Texture;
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

    this.ice = new THREE.MeshStandardMaterial({
      color: 0x9dc6de,
      roughness: 0.17,
      metalness: 0.04,
      emissive: 0x0a1b26,
      emissiveIntensity: 0.5,
      flatShading: true,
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

    const chevronTex = makeChevronTexture(aniso);
    this.chevron = new THREE.MeshStandardMaterial({
      map: chevronTex,
      roughness: 0.6,
      metalness: 0,
      // A touch of self-illumination so the direction cue survives a shadowed
      // face and a white sky, without reading as a glowing decal.
      emissive: 0x2a1400,
      emissiveIntensity: 0.7,
    });

    this.glowTex = makeRadialGlowTexture();
    this.track(this.pennant, this.glowTex, chevronTex);
    this.track(this.stone, this.ice, this.snow, this.timber, this.rope, this.metal, this.cloth,
      this.chevron);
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
    const glowMaterial = new THREE.MeshBasicMaterial({
      map: this.glowTex,
      color: 0xffb457,
      transparent: true,
      opacity: 0.5,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    // Narrow across the lane, long along it: rotated -90 about X the plane's
    // width maps to world x and its height to world z, so this spills the halo
    // out of the rampart's opening towards the approach instead of burying half
    // of it inside the ice pillars either side.
    const glow = new THREE.Mesh(this.geo(new THREE.PlaneGeometry(w * 1.02, d * 2.4)), glowMaterial);
    glow.rotation.x = -Math.PI / 2;
    glow.position.y = 0.035;
    glow.renderOrder = 2;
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
    badge.renderOrder = 3;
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

    const body = new THREE.Mesh(this.geo(boxSoup(bodies, 2.4)), this.bodyMaterial(kind));
    body.castShadow = body.receiveShadow = true;
    g.add(body);

    const cap = new THREE.Mesh(this.geo(boxSoup(caps, 1.6)), this.snow);
    cap.castShadow = cap.receiveShadow = true;
    g.add(cap);

    // Chevron course on the approach face, hugging the crest — but ONLY across
    // the middle of the corridor. Painting all 80 m of wall turned the whole
    // mountainside into orange zigzags at distance and said nothing about where
    // to cross; a marked strip on the route line says "cross HERE".
    const chevrons = new THREE.Mesh(
      this.geo(boxSoup(markedFaces(blocks, t, capH, 1.15), 1.6)),
      this.chevron,
    );
    chevrons.receiveShadow = true;
    g.add(chevrons);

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
    const body = new THREE.Mesh(this.geo(boxSoup(bodies, 2.4)), this.bodyMaterial(kind));
    body.castShadow = body.receiveShadow = true;
    g.add(body);
    const cap = new THREE.Mesh(this.geo(boxSoup(caps, 1.6)), this.snow);
    cap.castShadow = cap.receiveShadow = true;
    g.add(cap);

    // Warning course on the approach face: chevrons here too, but low down at the
    // height the player can actually reach, and only either side of the openings.
    g.add(new THREE.Mesh(
      this.geo(boxSoup(markedFaces(blocks, t, capH + 1.6, 1.0), 1.6)),
      this.chevron,
    ));

    if (!this.lowTier) {
      const cone = this.geo(new THREE.ConeGeometry(0.42, 1.4, 4));
      for (const b of blocks) {
        const w = b.x1 - b.x0;
        const n = Math.max(1, Math.min(4, Math.round(w / 2.4)));
        for (let i = 0; i < n; i++) {
          const m = new THREE.Mesh(cone, this.ice);
          m.position.set(
            b.x0 + ((i + 0.5) * w) / n + (rand() - 0.5) * 0.4,
            b.top + 0.34 + rand() * 0.3,
            (rand() - 0.5) * depth * 0.4,
          );
          m.rotation.y = rand() * 1.6;
          m.scale.set(0.8 + rand() * 0.4, 0.7 + rand() * 0.8, 0.8 + rand() * 0.4);
          m.castShadow = true;
          g.add(m);
        }
      }
    }

    return g;
  }

  /** Additive landing mat lying on a crest: the same "you can land here" cue the
   *  answer plinths use, so the affordance is learned once. */
  makeLandingMat(w: number, d: number): THREE.Mesh {
    const mat = new THREE.MeshBasicMaterial({
      map: this.glowTex,
      color: 0xffc070,
      transparent: true,
      opacity: 0.42,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.track(mat);
    const mesh = new THREE.Mesh(this.geo(new THREE.PlaneGeometry(w, d)), mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.renderOrder = 2;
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

  /**
   * The checkpoint approach gantry: a trestle straddling the route carrying the
   * question and all four lettered answers at full size, positioned so the player
   * walks under it while still on flat snow. No collider — see layout.ts.
   */
  makeGantry(w: number, h: number, clear: number, tex: THREE.Texture): {
    group: THREE.Group;
    panel: THREE.MeshBasicMaterial;
  } {
    const g = new THREE.Group();
    const legH = clear + h;
    const legX = (w + 2.2) / 2;
    const leg = this.geo(new THREE.BoxGeometry(0.3, legH, 0.3));
    for (const s of [-1, 1]) {
      const m = new THREE.Mesh(leg, this.timber);
      m.position.set(s * legX, legH / 2, 0);
      m.castShadow = m.receiveShadow = true;
      g.add(m);
      // Diagonal brace, so it reads as built rather than floating.
      const brace = new THREE.Mesh(this.geo(new THREE.BoxGeometry(0.16, 2.6, 0.16)), this.timber);
      brace.position.set(s * legX - s * 0.75, 1.5, 0);
      brace.rotation.z = s * 0.5;
      brace.castShadow = true;
      g.add(brace);
    }
    const beam = new THREE.Mesh(
      this.geo(new THREE.BoxGeometry(w + 2.9, 0.34, 0.34)),
      this.timber,
    );
    beam.position.y = legH + 0.1;
    beam.castShadow = true;
    g.add(beam);

    const panelMat = new THREE.MeshBasicMaterial({
      map: tex,
      transparent: true,
      color: new THREE.Color(BOARD_GAIN, BOARD_GAIN, BOARD_GAIN),
      side: THREE.FrontSide,
    });
    this.track(panelMat);
    const panel = new THREE.Mesh(this.geo(new THREE.PlaneGeometry(w, h)), panelMat);
    panel.position.set(0, clear + h / 2, 0.14);
    g.add(panel);
    const back = new THREE.Mesh(
      this.geo(new THREE.BoxGeometry(w * 1.01, h * 1.02, 0.12)),
      this.timber,
    );
    back.position.set(0, clear + h / 2, 0.04);
    back.castShadow = back.receiveShadow = true;
    g.add(back);

    return { group: g, panel: panelMat };
  }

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

    const body = new THREE.Mesh(
      this.geo(crustBox(w, Math.max(0.8, h - capH), d, seed + 1, 0.34, segs)),
      this.ice,
    );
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
      const cone = this.geo(new THREE.ConeGeometry(0.4, 1.3, 4));
      for (let i = 0; i < spikes; i++) {
        const t = spikes === 1 ? 0.5 : i / (spikes - 1);
        const m = new THREE.Mesh(cone, this.ice);
        m.position.set(
          (t - 0.5) * Math.max(0, w - 0.8),
          0.34 + rand() * 0.34,
          (rand() - 0.5) * d * 0.42,
        );
        m.rotation.y = rand() * 1.6;
        m.rotation.z = (rand() - 0.5) * 0.2;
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
