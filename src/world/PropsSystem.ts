import * as THREE from 'three';
import type { GameContext, QualitySettings, System } from '../core/types';
import { createSnowEnv, createSnowMaterial } from '../materials/SnowMaterial';
import type { SnowEnv } from '../materials/SnowMaterial';
import {
  makePineFoliageTexture,
  makePrayerFlagTexture,
  makeWoodTexture,
} from '../materials/proceduralTextures';
import { makeMarkerRagTexture, makeTreeBillboardTexture } from './props/propTextures';
import { buildRockShapes, buildRocks } from './props/rocks';
import type { RockShape } from './props/rocks';
import { buildVegetation } from './props/vegetation';
import type { TreeLod } from './props/vegetation';
import { buildIce } from './props/ice';
import { buildCulture } from './props/culture';
import { buildDistantPeaks } from './props/distant';

/**
 * ENVIRONMENT PROPS
 * =================
 * Set dressing for a high-Himalaya route: stratified rock outcrops, snow-laden
 * pines below the treeline, seracs and wind-carved cornices above it, wind-packed
 * drifts, the human traces of a used route, and sharp silhouette peaks on the
 * horizon.
 *
 * Design rules this system holds itself to:
 *
 *  - EVERY placement is derived from TerrainService. `height()` sets y, `normal()`
 *    vetoes slopes, and every prop is sunk into the surface rather than balanced
 *    on it. Nothing here hard-codes a y coordinate.
 *
 *  - THE ROUTE IS SACRED. `props/placement.ts` owns one keep-out function; it
 *    clears the walkable band, widens through each checkpoint gate so the four
 *    answer boards are always readable from up the route, and reserves the summit
 *    cap for the finale. Props are then deliberately arranged *along* the edge of
 *    that keep-out volume, because a corridor with shoulders reads as a route and
 *    a corridor without them reads as a corridor.
 *
 *  - ONE MATERIAL FAMILY. Rocks, snow features and the distant peaks all use
 *    SnowMaterial (retuned per surface), so props share the terrain's snow line,
 *    its blue skylit shadows, its sastrugi and its sparkle. Props with their own
 *    ad-hoc grey standard material are exactly why the placeholder read as
 *    painted-on blobs.
 *
 *  - INSTANCED AND BANDED. Everything numerous is an InstancedMesh, split into
 *    z-bands with correct bounding spheres so frustum culling and the shadow
 *    cascades can reject most of the level.
 *
 *  - DETERMINISTIC. Seeded generators only (mulberry32 / Simplex from
 *    core/noise); the screenshot harness needs byte-identical worlds.
 */
export class PropsSystem implements System {
  readonly name = 'props';
  readonly order = 30;

  private group = new THREE.Group();
  private env?: SnowEnv;
  private materials: THREE.Material[] = [];
  private textures: THREE.Texture[] = [];
  private geometries: THREE.BufferGeometry[] = [];
  private shapes: RockShape[] = [];
  private lod: TreeLod | null = null;
  private dummyDeform?: THREE.DataTexture;
  private stats = {
    rocks: 0,
    rockDrapes: 0,
    pines: 0,
    deadTrunks: 0,
    seracs: 0,
    cornices: 0,
    drifts: 0,
    crevasses: 0,
    stakes: 0,
    cairns: 0,
    flagLines: 0,
    debris: 0,
    distantPeaks: 0,
    drawCalls: 0,
    triangles: 0,
    buildMs: 0,
  };

  /* ---------------------------------------------------------------- */

  init(ctx: GameContext): void {
    this.group.name = 'props';
    ctx.scene.add(this.group);
    this.build(ctx);
  }

  private build(ctx: GameContext): void {
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    const terrain = ctx.services.need('terrain');
    const q = ctx.quality;
    const tier = q.tier;

    /* ---- shared shading environment ---------------------------- */
    // Props get their own SnowEnv rather than borrowing the terrain's: the
    // TerrainSystem keeps its instance private, and the textures are small
    // (256² x 5) CPU bakes. The uniforms are re-synced from sky/weather every
    // frame below, so props and terrain stay in the same light.
    this.env = createSnowEnv(q);
    // The deformation sampler is never read by props (uDeformAmount stays 0) but
    // it must still be bound to something or WebGL warns about a null sampler.
    this.dummyDeform = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    this.dummyDeform.needsUpdate = true;
    this.env.uniforms.uDeformTex.value = this.dummyDeform;

    /* ---- materials --------------------------------------------- */
    // Rock: low snow line, so snow only survives on faces that point at the sky
    // and in the crevices between fracture planes.
    const rockMat = createSnowMaterial(this.env, q, {
      parallax: false,
      rockThreshold: 0.13,
      rockWidth: 0.2,
      // ≈ 5.5 m per rock tile (the terrain uses 13 m). The rocks here run 3-20 m
      // across, and at the previous 3.3 m tile the texture's eight bedding bands
      // landed at ~40 cm — two screen pixels on a mid-distance boulder, i.e.
      // stripe noise rather than strata. 5.5 m puts a band at ~70 cm.
      rockTile: 0.18,
      // 1.35 was over-driving the relief; with the crack field no longer
      // dominating the normal map the bedding reads at unit strength.
      rockNormalStrength: 1.0,
      // Props are the rocks the player walks past, so they carry the most snow:
      // every bedding ledge and every crevice of a boulder in a snowfield is
      // packed with it. The geometric drape does the big caps; this does the
      // filigree in between, and without it the boulders read as clean bare
      // stone dropped onto a white world.
      rockSnow: 0.72,
      ice: 0,
      sss: 0.3,
      roughness: 0.82,
      // Tightened with the terrain (see SnowMaterial DEFAULTS.fade): the mid band
      // has to be finished long before the far valley wall or it aliases.
      fade: [20, 95],
      scales: [1.1, 5.0, 26.0, 1.7],
    });
    // Pure snow: used for the geometric drapes, drifts, cornices and snow caps.
    const snowMat = createSnowMaterial(this.env, q, {
      parallax: false,
      rockThreshold: 1.6, // unreachable => never any rock
      ice: 0.45,
      sss: 0.4,
      roughness: 0.8,
      fade: [22, 100],
      scales: [1.0, 4.5, 24.0, 1.55],
    });
    // Glacier ice: smoother, bluer, strongly wind-scoured.
    const iceMat = createSnowMaterial(this.env, q, {
      parallax: false,
      rockThreshold: 1.6,
      ice: 1.7,
      iceRoughness: 0.13,
      iceReflection: 0.85,
      iceFlatten: 0.85,
      albedo: 0xdcebf6,
      sss: 0.52,
      roughness: 0.44,
      fade: [24, 105],
      scales: [0.8, 3.4, 18.0, 1.35],
    });
    // Distant peaks: the detail scales are blown up by ~30x because these are
    // 300 m objects seen from 3 km, and the sparkle is off (it would alias).
    const farMat = createSnowMaterial(this.env, q, {
      parallax: false,
      sparkleEnabled: false,
      rockThreshold: 0.52,
      rockWidth: 0.3,
      rockTile: 0.008,
      // Horizon peaks are snow-plastered: bare rock only on the true walls.
      rockSnow: 0.8,
      ice: 0,
      sss: 0.28,
      roughness: 0.85,
      fade: [900, 9000],
      scales: [30, 140, 700, 60],
    });

    const woodTex = makeWoodTexture(tier === 'mobile' ? 128 : 256, q.anisotropy);
    // Half resolution: the dead trunks are thin poles seen at 60-250 m, so the
    // second bake costs a fraction of a millisecond and no visible fidelity.
    const deadWoodTex = makeWoodTexture(tier === 'mobile' ? 64 : 128, q.anisotropy, 1);
    const foliageTex = makePineFoliageTexture(tier === 'mobile' ? 128 : 256);
    const billboardTex = makeTreeBillboardTexture(tier === 'mobile' ? 128 : 256);
    const flagTex = makePrayerFlagTexture(tier === 'mobile' ? 256 : 512, tier === 'mobile' ? 64 : 128);
    const ragTex = makeMarkerRagTexture();
    this.textures.push(woodTex, deadWoodTex, foliageTex, billboardTex, flagTex, ragTex);

    const woodMat = new THREE.MeshStandardMaterial({
      map: woodTex,
      roughness: 0.88,
      metalness: 0,
    });
    const deadWoodMat = new THREE.MeshStandardMaterial({
      // Sun-bleached, frost-shattered standing deadwood is silver-grey, not brown —
      // and it needs its own bake, not a colour multiply on the brown one. The
      // weathered palette is ~7% linear; multiplying it by 0xc9cfd2 (58% linear)
      // took it to ~4%, and a 4% reflector rendered as a 2 px pole against snow is
      // a black dash. These trunks straggle above the treeline right where the eye
      // reads "distant trees", so they were a large part of the "dark specks and
      // broken vertical dashes" defect. The bleached bake measures 21% linear.
      map: deadWoodTex,
      roughness: 0.92,
      metalness: 0,
    });
    const foliageMat = new THREE.MeshStandardMaterial({
      map: foliageTex,
      // NO alphaMap. three's <alphamap_fragment> multiplies alpha by the alphaMap's
      // GREEN channel, and <map_fragment> has already multiplied in the map's own
      // alpha — so binding the colour texture as its own alpha map multiplied the
      // painted coverage by the sRGB green of the pixel. A needle stroke painted at
      // alpha 0.95 with green 84/255 arrived at 0.95 x 0.33 = 0.31, i.e. sitting on
      // the alpha test at mip 0 and failing it at every mip below that, so the
      // needles were being discarded and only the snow blobs survived. The green
      // channel is not a coverage signal; the alpha channel is.
      alphaTest: 0.3,
      side: THREE.DoubleSide,
      // Alpha-tested cards must punch the same hole in the shadow map or the tree
      // casts a solid rectangle.
      shadowSide: THREE.DoubleSide,
      roughness: 0.85,
      metalness: 0,
    });
    const billboardMat = new THREE.MeshStandardMaterial({
      map: billboardTex,
      // FAR LOD ALPHA. A far card covers 2-4 screen pixels, so it is sampled from
      // mip 5-6 where the ragged conifer silhouette has averaged down to ~0.2-0.35
      // coverage almost everywhere. At alphaTest 0.5 that failed the test across
      // the whole canopy and only the solid trunk column survived — the tree
      // dissolved into a dark vertical dash.
      // As with the foliage above, there is deliberately NO alphaMap here: it
      // sampled the green channel and multiplied the coverage a second time, which
      // roughly squared the mip erosion this threshold exists to survive. With
      // honest alpha plus the skirt that bakeAlphaCard() grows, 0.2 keeps the whole
      // canopy at range while still cutting the card's empty corners.
      alphaTest: 0.2,
      side: THREE.DoubleSide,
      shadowSide: THREE.DoubleSide,
      roughness: 0.85,
      metalness: 0,
    });
    // FAR LOD NORMALS. The crossed cards are vertical, so their geometric normals
    // are horizontal: N·L against a sun 30° up is near zero for most of the set,
    // and DoubleSide flips the normal on the back face so half of every card is
    // lit from behind. Shading the far cards as if their surface faced the sky —
    // the standard distant-vegetation cheat — makes a tree a stable, sunlit,
    // snow-white blob from every direction instead of a flickering dark sliver.
    // Done as a shader injection rather than by rewriting the geometry normals
    // precisely because it has to survive the double-sided flip.
    billboardMat.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
         vec3 farVegUp = normalize( ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );
         normal = normalize( mix( normal, farVegUp, 0.82 ) );`,
      );
    };
    const prayerMat = new THREE.MeshStandardMaterial({
      map: flagTex,
      side: THREE.DoubleSide,
      shadowSide: THREE.DoubleSide,
      roughness: 0.78,
      metalness: 0,
    });
    const ragMat = new THREE.MeshStandardMaterial({
      map: ragTex,
      side: THREE.DoubleSide,
      shadowSide: THREE.DoubleSide,
      roughness: 0.8,
      metalness: 0,
    });
    const metalMat = new THREE.MeshStandardMaterial({
      color: 0x8e959b,
      roughness: 0.52,
      metalness: 0.62,
    });
    const fabricMat = new THREE.MeshStandardMaterial({
      // Faded expedition orange: the one warm accent in the palette, and small
      // enough not to pull the eye off the Tiranga.
      color: 0xa8552c,
      roughness: 0.85,
      metalness: 0,
      side: THREE.DoubleSide,
      shadowSide: THREE.DoubleSide,
    });
    const darkIceMat = new THREE.MeshStandardMaterial({
      // Crevasse throat: deep glacier blue. Dark rather than deep — see ice.ts.
      color: 0x0d2c42,
      roughness: 0.32,
      metalness: 0,
      side: THREE.DoubleSide,
    });

    this.materials.push(
      rockMat, snowMat, iceMat, farMat,
      woodMat, deadWoodMat, foliageMat, billboardMat,
      prayerMat, ragMat, metalMat, fabricMat, darkIceMat,
    );

    /* ---- content ----------------------------------------------- */
    this.shapes = buildRockShapes(tier);
    for (const s of this.shapes) {
      this.geometries.push(s.body);
      if (s.drape) this.geometries.push(s.drape);
    }
    const rocks = buildRocks(terrain, tier, this.shapes, rockMat, snowMat);
    for (const m of rocks.meshes) this.group.add(m);
    this.stats.rocks = rocks.placements.length;
    this.stats.rockDrapes = rocks.meshes
      .filter((m) => m.name.includes('-snow'))
      .reduce((sum, m) => sum + m.count, 0);

    const veg = buildVegetation(terrain, tier, {
      wood: woodMat,
      foliage: foliageMat,
      snow: snowMat,
      billboard: billboardMat,
      deadWood: deadWoodMat,
    });
    for (const o of veg.objects) this.group.add(o);
    this.geometries.push(...veg.geometries);
    this.lod = veg.lod;
    this.stats.pines = veg.counts.pines;
    this.stats.deadTrunks = veg.counts.dead;

    const ice = buildIce(terrain, tier, { snow: snowMat, ice: iceMat, darkIce: darkIceMat }, rocks.placements);
    for (const o of ice.objects) this.group.add(o);
    this.geometries.push(...ice.geometries);
    this.stats.seracs = ice.counts.seracs;
    this.stats.cornices = ice.counts.cornices;
    this.stats.drifts = ice.counts.drifts;
    this.stats.crevasses = ice.counts.crevasses;

    const culture = buildCulture(terrain, tier, {
      wood: woodMat,
      rag: ragMat,
      rock: rockMat,
      snow: snowMat,
      prayerFlag: prayerMat,
      metal: metalMat,
      fabric: fabricMat,
    });
    for (const o of culture.objects) this.group.add(o);
    this.geometries.push(...culture.geometries);
    this.stats.stakes = culture.counts.stakes;
    this.stats.cairns = culture.counts.cairns;
    this.stats.flagLines = culture.counts.flagLines;
    this.stats.debris = culture.counts.debris;

    const distant = buildDistantPeaks(terrain, tier, farMat);
    for (const o of distant.objects) this.group.add(o);
    this.geometries.push(...distant.geometries);
    this.stats.distantPeaks = distant.count;

    // Frame 0 must already be correct: the capture harness settles for well under
    // a second and would otherwise photograph an empty near-tree LOD set. Done
    // before the accounting below so the stats include the near set.
    this.lod?.repack(ctx.camera);

    /* ---- accounting -------------------------------------------- */
    let draws = 0;
    let tris = 0;
    this.group.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      draws++;
      const idx = mesh.geometry.getIndex();
      const per = idx ? idx.count / 3 : mesh.geometry.getAttribute('position').count / 3;
      const instances = (mesh as THREE.InstancedMesh).isInstancedMesh
        ? (mesh as THREE.InstancedMesh).count
        : 1;
      tris += per * instances;
    });
    this.stats.drawCalls = draws;
    this.stats.triangles = Math.round(tris);
    this.stats.buildMs = typeof performance !== 'undefined' ? performance.now() - t0 : 0;

    if (ctx.flags.debug) console.info('[props]', this.stats);
  }

  /* ---------------------------------------------------------------- */

  update(dt: number, ctx: GameContext): void {
    const u = this.env?.uniforms;
    if (u) {
      // Same sync the terrain does, so props share its sun, sky fill and wind.
      const sky = ctx.services.get('sky');
      if (sky) {
        u.uSunDir.value.copy(sky.sunDirection).normalize();
        u.uSunColor.value.copy(sky.sunColor);
      }
      const weather = ctx.services.get('weather');
      if (weather) {
        const w = weather.windDirection;
        const l = Math.hypot(w.x, w.z) || 1;
        u.uWind.value.set(w.x / l, w.z / l);
      }
      u.uTime.value = ctx.time.elapsed;
    }
    this.lod?.update(dt, ctx.camera);
  }

  applyQuality(_q: QualitySettings, ctx: GameContext): void {
    this.teardown();
    this.build(ctx);
  }

  /** Diagnostics for the capture harness / debug overlay. */
  get info(): Readonly<typeof this.stats> {
    return this.stats;
  }

  private teardown(): void {
    for (let i = this.group.children.length - 1; i >= 0; i--) {
      this.group.children[i].removeFromParent();
    }
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    for (const t of this.textures) t.dispose();
    this.geometries.length = 0;
    this.materials.length = 0;
    this.textures.length = 0;
    this.shapes.length = 0;
    this.lod = null;
    this.dummyDeform?.dispose();
    this.dummyDeform = undefined;
    this.env?.dispose();
    this.env = undefined;
  }

  dispose(): void {
    this.teardown();
    this.group.removeFromParent();
  }
}
