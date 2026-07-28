/**
 * TERRAIN SUN-SHADOW FIELD
 * ========================
 * A two-channel texture over the playable area:
 *
 *   R = "shadow offset": how far *above the terrain surface* a point at (x,z) has
 *       to be to see the sun. Negative means the ground itself is lit.
 *   G = terrain height, used both to reconstruct the absolute shadow height for
 *       airborne samples and to concentrate blowing-snow haze near the ground.
 *
 * Storing the offset rather than the absolute height matters: a surface pixel's
 * y comes from the full-resolution depth buffer while the field is a 192^2
 * bilinear approximation, and comparing the two directly makes the sign flip
 * back and forth across every cell — which stamps a visible lattice of the
 * field's own grid across the terrain. Comparing a relative offset against zero
 * has no such term.
 *
 * Why this instead of more shadow cascades:
 *
 *   - The sun and the heightfield are both static, so the whole field is
 *     computed once on the CPU. A distant-terrain shadow becomes one texture
 *     fetch instead of a 4096^2 shadow map render every frame — which matters,
 *     because the screenshot harness runs on a software rasteriser.
 *   - The same fetch gives the volumetric pass proper occlusion, so god rays are
 *     genuinely shaped by the ridge line rather than being a radial blur.
 *   - It is exact for a heightfield under a directional light: the max over the
 *     ray of (H(p + t*s.xz) - t*s.y) is precisely the grazing height.
 *
 * Cost: res^2 * steps evaluations of TerrainService.height at load time.
 */

import * as THREE from 'three';
import type { TerrainService } from '../core/types';

export class TerrainShadowField {
  readonly texture: THREE.DataTexture;
  /** vec4(minX, minZ, 1/sizeX, 1/sizeZ) for uv lookup in the shaders. */
  readonly region = new THREE.Vector4();
  private readonly res: number;
  private readonly heights: Float32Array;
  private readonly shadow: Float32Array;
  private readonly data: Uint16Array;
  private minX = 0;
  private minZ = 0;
  private sizeX = 1;
  private sizeZ = 1;
  private maxHeight = 0;

  constructor(res = 192) {
    this.res = res;
    this.heights = new Float32Array(res * res);
    this.shadow = new Float32Array(res * res);
    this.data = new Uint16Array(res * res * 2);
    this.texture = new THREE.DataTexture(this.data, res, res, THREE.RGFormat, THREE.HalfFloatType);
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.wrapS = THREE.ClampToEdgeWrapping;
    this.texture.wrapT = THREE.ClampToEdgeWrapping;
    this.texture.generateMipmaps = false;
    this.texture.needsUpdate = true;
  }

  /** Samples the heightfield. Cheap enough to redo if the terrain ever changes. */
  sampleTerrain(terrain: TerrainService): void {
    const b = terrain.bounds;
    // Pad well past the playable area: shadows and haze must still be defined
    // where the camera looks out past the edge of the heightfield.
    const pad = 260;
    this.minX = b.minX - pad;
    this.minZ = b.minZ - pad;
    this.sizeX = b.maxX - b.minX + pad * 2;
    this.sizeZ = b.maxZ - b.minZ + pad * 2;
    this.region.set(this.minX, this.minZ, 1 / this.sizeX, 1 / this.sizeZ);

    const { res, heights } = this;
    let max = -1e9;
    for (let j = 0; j < res; j++) {
      const z = this.minZ + ((j + 0.5) / res) * this.sizeZ;
      for (let i = 0; i < res; i++) {
        const x = this.minX + ((i + 0.5) / res) * this.sizeX;
        const h = terrain.height(x, z);
        heights[j * res + i] = h;
        if (h > max) max = h;
      }
    }
    this.maxHeight = max;
  }

  private heightAt(i: number, j: number): number {
    const { res, heights } = this;
    const ci = i < 0 ? 0 : i >= res ? res - 1 : i;
    const cj = j < 0 ? 0 : j >= res ? res - 1 : j;
    return heights[cj * res + ci];
  }

  /** Bilinear sample in grid space. */
  private heightBilinear(gx: number, gz: number): number {
    const i = Math.floor(gx);
    const j = Math.floor(gz);
    const fx = gx - i;
    const fz = gz - j;
    const h00 = this.heightAt(i, j);
    const h10 = this.heightAt(i + 1, j);
    const h01 = this.heightAt(i, j + 1);
    const h11 = this.heightAt(i + 1, j + 1);
    return (h00 * (1 - fx) + h10 * fx) * (1 - fz) + (h01 * (1 - fx) + h11 * fx) * fz;
  }

  /**
   * Recomputes the shadow-height channel for a sun direction. ~40 ms at res 192.
   * Only called at init and whenever the time of day actually moves.
   */
  update(sunDir: THREE.Vector3): void {
    const { res, heights, shadow } = this;
    const cellX = this.sizeX / res;
    const cellZ = this.sizeZ / res;
    const cell = Math.min(cellX, cellZ);

    const sxz = Math.hypot(sunDir.x, sunDir.z);
    // Sun straight overhead: nothing is shadowed by the heightfield.
    if (sxz < 1e-4) {
      shadow.fill(-1e3);
    } else {
      const dirX = sunDir.x / sxz;
      const dirZ = sunDir.z / sxz;
      // Rise of the sun ray per unit of horizontal travel.
      const slope = sunDir.y / sxz;
      // March until the ray has climbed above the tallest possible occluder.
      const stepLen = cell * 1.15;
      for (let j = 0; j < res; j++) {
        for (let i = 0; i < res; i++) {
          const idx = j * res + i;
          const h0 = heights[idx];
          let best = -1e4;
          // Horizontal distance after which even the summit cannot occlude us.
          const reach = (this.maxHeight - h0) / Math.max(slope, 1e-3);
          const steps = Math.min(220, Math.ceil(reach / stepLen));
          for (let s = 1; s <= steps; s++) {
            const t = s * stepLen;
            const gx = i + (dirX * t) / cellX;
            const gz = j + (dirZ * t) / cellZ;
            // Grazing height: the y at this cell that the occluder's summit
            // would just block. Maximum over the ray wins.
            const h = this.heightBilinear(gx, gz) - t * slope;
            if (h > best) best = h;
          }
          // Store relative to this cell's own surface (see the class comment).
          shadow[idx] = best - h0;
        }
      }
      this.blurShadow();
    }
    this.writeTexture();
  }

  /**
   * A 3x3 blur of the *threshold*, not of a binary shadow value. This gives a
   * penumbra that widens naturally on shallow slopes, which is where a hard
   * heightfield shadow looks most synthetic.
   */
  private blurShadow(): void {
    const { res, shadow } = this;
    const tmp = shadow.slice();
    for (let j = 0; j < res; j++) {
      for (let i = 0; i < res; i++) {
        let sum = 0;
        let w = 0;
        for (let dj = -1; dj <= 1; dj++) {
          const jj = Math.min(res - 1, Math.max(0, j + dj));
          for (let di = -1; di <= 1; di++) {
            const ii = Math.min(res - 1, Math.max(0, i + di));
            const weight = di === 0 && dj === 0 ? 4 : 1;
            sum += tmp[jj * res + ii] * weight;
            w += weight;
          }
        }
        shadow[j * res + i] = sum / w;
      }
    }
  }

  private writeTexture(): void {
    const { res, data, heights, shadow } = this;
    for (let k = 0; k < res * res; k++) {
      data[k * 2] = THREE.DataUtils.toHalfFloat(THREE.MathUtils.clamp(shadow[k], -2000, 2000));
      data[k * 2 + 1] = THREE.DataUtils.toHalfFloat(THREE.MathUtils.clamp(heights[k], -8000, 8000));
    }
    this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.texture.dispose();
  }
}

/**
 * GLSL side. `uTerrainField` is the texture above, `uTerrainRegion` the vec4.
 * Kept in this file so the layout and its reader cannot drift apart.
 */
export const TERRAIN_FIELD_GLSL = /* glsl */ `
  /** Returns (shadowOffsetAboveSurface, terrainHeight). */
  vec2 pfxTerrainField(sampler2D tex, vec4 region, vec2 xz) {
    vec2 uv = (xz - region.xy) * region.zw;
    return texture2D(tex, clamp(uv, vec2(0.001), vec2(0.999))).rg;
  }

  /** Sun visibility for an airborne sample (volumetrics). 0 = in shadow. */
  float pfxSunVisibility(sampler2D tex, vec4 region, vec3 p, float softness) {
    vec2 f = pfxTerrainField(tex, region, p.xz);
    return smoothstep(-softness, softness, p.y - (f.g + f.r));
  }

  /** Sun visibility for a point *on* the surface. Grid-artefact free: it never
   *  compares the field's interpolated height against the real depth buffer. */
  float pfxSurfaceSunVisibility(sampler2D tex, vec4 region, vec2 xz, float softness) {
    return smoothstep(softness, -softness, pfxTerrainField(tex, region, xz).r);
  }
`;
