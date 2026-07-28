import * as THREE from 'three';
import type {
  GameContext,
  QualitySettings,
  SurfaceKind,
  System,
  TerrainService,
} from '../core/types';
import { createSnowEnv, createSnowMaterial, type SnowEnv, type SnowMaterial } from '../materials/SnowMaterial';
import { SnowDeformation } from './terrain/deform';
import {
  CORRIDOR_FLAT,
  SUMMIT_Y,
  SUMMIT_Z,
  TERRAIN_BOUNDS,
  corridorDistance,
  terrainHeight,
  terrainNormal,
  terrainSurface,
} from './terrain/heightfield';
import { buildTerrainLevel, terrainLevelSpecs } from './terrain/mesh';

/**
 * TERRAIN
 * =======
 * Owns the shape of the mountain, the snow material and the deformation buffer.
 *
 * The one invariant that matters: `height(x, z)` is the same function that
 * generated every vertex of the rendered mesh, and there is no vertex-shader
 * displacement anywhere in the pipeline. If you add displacement to the snow
 * shader you must add it here too, or the player will float and sink.
 *
 * Tuning knobs are gathered in `tuning` and applied through `applyTuning()`, so
 * the look can be pushed around from the console:
 *
 *   __game.system('terrain').tuning.sparkle = 2.5
 *   __game.system('terrain').applyTuning()
 */
export class TerrainSystem implements System, TerrainService {
  readonly name = 'terrain';
  readonly order = 20;

  readonly bounds = { ...TERRAIN_BOUNDS };

  /** Live look controls. See applyTuning(). */
  readonly tuning = {
    /** Strength of the ice-crystal glitter. 0 disables. */
    sparkle: 1.0,
    /** Subsurface / sky-fill strength. Drives how blue shadowed snow reads. */
    sss: 0.34,
    /** Overall snow normal-detail strength. */
    normalStrength: 1.0,
    snowRoughness: 0.78,
    /** `1 - n.y` at which rock starts showing through the snow. */
    rockThreshold: 0.47,
    /** How readily snow lodges on the exposed rock's ledges and crevices. */
    rockSnow: 0.62,
    /** Wind-scoured ice amount. */
    ice: 1.0,
    /** Distances (m) at which fine and mid detail have fully faded. The mid band
     *  has to be gone WELL before the far valley wall (200-400 m) or it aliases
     *  into the speckle that wall was showing; 100 m finishes it at under half
     *  that, and the 46 m macro band carries the surface to the horizon. */
    fadeFine: 22,
    fadeMid: 100,
    /** Visual depth multiplier for footprints. */
    deform: 1.0,
  };

  private group = new THREE.Group();
  private env?: SnowEnv;
  private material?: SnowMaterial;
  private meshes: THREE.Mesh[] = [];
  private deformation?: SnowDeformation;
  private ring0 = { minX: 0, maxX: 0, minZ: 0, maxZ: 0 };
  private stats = { vertices: 0, triangles: 0, chunks: 0, buildMs: 0 };

  /* ---------------------------------------------------------------- */

  init(ctx: GameContext): void {

    this.group.name = 'terrain';
    ctx.scene.add(this.group);

    this.env = createSnowEnv(ctx.quality);
    this.build(ctx.quality);

    // 48 m window at 512² (256² on mobile) ≈ 9 cm per texel, which is what a boot
    // print needs to have a readable rim.
    this.deformation = new SnowDeformation(ctx.quality.tier === 'mobile' ? 256 : 512, 48);

    ctx.services.set('terrain', this);
  }

  private build(q: QualitySettings): void {
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    this.disposeMeshes();

    this.material = createSnowMaterial(this.env!, q, {
      sparkle: this.tuning.sparkle,
      sss: this.tuning.sss,
      normalStrength: this.tuning.normalStrength,
      roughness: this.tuning.snowRoughness,
      rockThreshold: this.tuning.rockThreshold,
      rockSnow: this.tuning.rockSnow,
      ice: this.tuning.ice,
      fade: [this.tuning.fadeFine, this.tuning.fadeMid],
    });

    const specs = terrainLevelSpecs(q);
    this.ring0 = { ...specs[0].rect };
    let verts = 0;
    let tris = 0;

    for (const spec of specs) {
      const geos = buildTerrainLevel(spec);
      for (const g of geos) {
        const mesh = new THREE.Mesh(g, this.material);
        mesh.name = `terrain-lod${spec.lod}`;
        mesh.receiveShadow = true;
        // Only the two innermost rings cast: the sun's shadow frustum is ~180
        // units wide, so anything further out contributes nothing but draw cost.
        mesh.castShadow = spec.castShadow;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        this.group.add(mesh);
        this.meshes.push(mesh);
        verts += g.attributes.position.count;
        tris += (g.getIndex()?.count ?? 0) / 3;
      }
    }

    this.stats = {
      vertices: verts,
      triangles: Math.round(tris),
      chunks: this.meshes.length,
      buildMs: typeof performance !== 'undefined' ? performance.now() - t0 : 0,
    };
  }

  /** Push `tuning` into the live shader uniforms. */
  applyTuning(): void {
    const u = this.material?.snowUniforms;
    if (!u) return;
    (u.uSnowLook.value as THREE.Vector4).set(
      this.tuning.sparkle,
      this.tuning.sss,
      this.tuning.normalStrength,
      this.tuning.snowRoughness,
    );
    (u.uRockLook.value as THREE.Vector4).x = this.tuning.rockThreshold;
    (u.uRockSnow as { value: number }).value = this.tuning.rockSnow;
    (u.uIceLook.value as THREE.Vector4).x = this.tuning.ice;
    (u.uDetailFade.value as THREE.Vector2).set(this.tuning.fadeFine, this.tuning.fadeMid);
  }

  /* ---- TerrainService -------------------------------------------- */

  height(x: number, z: number): number {
    return terrainHeight(x, z);
  }

  normal(x: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    terrainNormal(x, z, _n);
    return out.set(_n[0], _n[1], _n[2]);
  }

  surface(x: number, z: number): SurfaceKind {
    return terrainSurface(x, z);
  }

  deform(x: number, z: number, radius: number, depth: number): void {
    this.deformation?.add(x, z, radius, depth * this.tuning.deform);
  }

  /* ---- frame ----------------------------------------------------- */

  update(dt: number, ctx: GameContext): void {
    const u = this.env?.uniforms;
    if (!u) return;

    // Keep the shading in sync with whatever the atmosphere agent is doing.
    const sky = ctx.services.get('sky');
    if (sky) {
      u.uSunDir.value.copy(sky.sunDirection).normalize();
      u.uSunColor.value.copy(sky.sunColor);
    }
    const weather = ctx.services.get('weather');
    if (weather) {
      const w = weather.windDirection;
      const l = Math.hypot(w.x, w.z) || 1;
      // Sastrugi, scour and ice all key off this one vector, which is why the
      // whole mountain reads as having been shaped by the same weather.
      u.uWind.value.set(w.x / l, w.z / l);
    }
    u.uTime.value = ctx.time.elapsed;

    // Deformation follows the player (or the camera before the player exists).
    const player = ctx.services.get('player');
    const fx = player ? player.position.x : ctx.camera.position.x;
    const fz = player ? player.position.z : ctx.camera.position.z;
    if (this.deformation) {
      this.deformation.update(ctx.renderer, dt, fx, fz);
      u.uDeformTex.value = this.deformation.texture;
      u.uDeformRect.value.copy(this.deformation.rect);
      u.uDeformAmount.value = this.tuning.deform > 0 ? 1 : 0;
    }

    // Safety net for the static-ring design: if the camera ever leaves ring 0
    // (it cannot in normal play — the player is clamped to bounds) rebuild the
    // rings around it rather than render a hole.
    const c = ctx.camera.position;
    const r = this.ring0;
    const margin = 8;
    if (
      c.x < r.minX + margin ||
      c.x > r.maxX - margin ||
      c.z < r.minZ + margin ||
      c.z > r.maxZ - margin
    ) {
      if (ctx.flags.debug) console.warn('[terrain] camera left ring 0; rebuilding');
      this.build(ctx.quality);
    }
  }

  applyQuality(q: QualitySettings, ctx: GameContext): void {
    // The textures are baked per tier (mobile halves them), so rebuild the whole
    // environment rather than just the meshes.
    this.env?.dispose();
    this.env = createSnowEnv(q);
    this.build(q);
    this.deformation?.dispose();
    this.deformation = new SnowDeformation(q.tier === 'mobile' ? 256 : 512, 48);
    void ctx;
  }

  /* ---- misc ------------------------------------------------------ */

  /** Diagnostics for the capture harness. */
  get info(): {
    vertices: number;
    triangles: number;
    chunks: number;
    buildMs: number;
    summit: { x: number; y: number; z: number };
  } {
    return {
      ...this.stats,
      summit: { x: 0, y: SUMMIT_Y, z: SUMMIT_Z },
    };
  }

  /** True inside the walkable corridor. Exposed for other systems' placement. */
  inCorridor(x: number, z: number): boolean {
    return corridorDistance(x, z) < CORRIDOR_FLAT;
  }

  private disposeMeshes(): void {
    for (const m of this.meshes) {
      m.geometry.dispose();
      this.group.remove(m);
    }
    this.meshes.length = 0;
    this.material?.dispose();
    this.material = undefined;
  }

  dispose(): void {
    this.disposeMeshes();
    this.deformation?.dispose();
    this.env?.dispose();
    this.group.removeFromParent();
  }
}

const _n: [number, number, number] = [0, 0, 0];
