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
import { BOARD_GAIN, makePennantTexture } from './signage';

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

    this.glowTex = makeRadialGlowTexture();
    this.track(this.pennant, this.glowTex);
    this.track(this.stone, this.ice, this.snow, this.timber, this.rope, this.metal, this.cloth);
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
    const badgeSize = panelH * 0.66;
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

  /**
   * A wind drift / ice ridge across the gully. Long, low and hoppable: it exists
   * to interrupt a walk-through with a jump, so its top is a genuine landing
   * surface rather than a wall.
   */
  makeDriftRidge(w: number, d: number, rise: number, seed: number): THREE.Group {
    const g = new THREE.Group();
    const bodyH = rise + 2.6;
    const body = new THREE.Mesh(this.geo(crustBox(w, bodyH, d, seed, 0.3, 10)), this.snow);
    body.position.y = -0.06;
    body.castShadow = body.receiveShadow = true;
    g.add(body);
    // Exposed ice teeth along the crest, so it reads as wind-packed sastrugi.
    const rand = mulberry32(seed + 3);
    const tooth = this.geo(new THREE.BoxGeometry(0.5, 0.34, d * 0.6));
    for (let i = 0; i < 9; i++) {
      const t = new THREE.Mesh(tooth, this.ice);
      t.position.set((i / 8 - 0.5) * (w - 1.2) + (rand() - 0.5) * 0.6, -0.2, (rand() - 0.5) * 0.2);
      t.rotation.y = (rand() - 0.5) * 0.5;
      t.scale.y = 0.6 + rand() * 0.9;
      t.castShadow = true;
      g.add(t);
    }
    return g;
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
