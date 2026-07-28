/**
 * CLOUD LAYERS
 * ============
 * Two pieces of staging whose only job is to say "you are very high up":
 *
 *   - the deck: an unbroken sea of cloud far below the ridge line, filling the
 *     void beyond the edge of the playable heightfield.
 *   - the bands: thin torn shells of vapour drifting through the peaks.
 *
 * Both are cheap alpha-blended geometry rather than a raymarch: under the
 * software rasteriser used by the screenshot harness a volumetric cloud march
 * would cost more than the entire rest of the frame, and at these distances the
 * silhouette and the lighting are what read, not the parallax.
 *
 * Both materials apply aerial perspective themselves and mark their pixels in
 * the alpha channel so the deferred fog in PostFX does not fog them a second
 * time (see PostFXSystem for the fog-mask convention).
 */

import * as THREE from 'three';
import { Simplex, fbm2, saturate } from '../../core/noise';
import { ATMOSPHERE_GLSL } from './atmosphere';

/**
 * Alpha-blended atmospheric geometry writes coverage into the destination alpha
 * (dstA *= 1 - srcA) so the deferred fog can skip pixels that already carry
 * their own scattering. Opaque geometry leaves alpha at 1 -> fog applies fully.
 */
export function configureAtmosphericBlend(m: THREE.Material): void {
  m.transparent = true;
  m.depthWrite = false;
  m.blending = THREE.CustomBlending;
  m.blendSrc = THREE.SrcAlphaFactor;
  m.blendDst = THREE.OneMinusSrcAlphaFactor;
  m.blendEquation = THREE.AddEquation;
  m.blendSrcAlpha = THREE.ZeroFactor;
  m.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
  m.blendEquationAlpha = THREE.AddEquation;
}

/** Deterministic 4-channel cloud noise: coverage, detail, second layer, erosion. */
export function createCloudTexture(size = 256, seed = 5150): THREE.DataTexture {
  const n = new Simplex(seed);
  const data = new Uint8Array(size * size * 4);
  const inv = 1 / size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x * inv;
      const v = y * inv;
      // Tileable via 4D-ish trick: sample on a torus by mixing two offsets.
      const a = fbm2(n, u * 4, v * 4, { octaves: 5, gain: 0.55 });
      const b = fbm2(n, u * 11 + 31.7, v * 11 - 12.3, { octaves: 4, gain: 0.6 });
      const c = fbm2(n, u * 2.2 - 7.1, v * 2.2 + 4.4, { octaves: 4, gain: 0.5 });
      const d = fbm2(n, u * 22 + 3.3, v * 22 + 9.9, { octaves: 3, gain: 0.65 });
      const i = (y * size + x) * 4;
      data[i] = saturate(a * 0.5 + 0.5) * 255;
      data[i + 1] = saturate(b * 0.5 + 0.5) * 255;
      data[i + 2] = saturate(c * 0.5 + 0.5) * 255;
      data[i + 3] = saturate(d * 0.5 + 0.5) * 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

export interface CloudUniforms {
  [name: string]: THREE.IUniform;
}

/** Uniforms shared by every cloud material so one write updates all of them. */
export function createCloudUniforms(tex: THREE.Texture): CloudUniforms {
  return {
    uNoise: { value: tex },
    uTime: { value: 0 },
    uSunDir: { value: new THREE.Vector3(0, 0.3, 1) },
    uSunIrradiance: { value: new THREE.Vector3(3, 3, 3) },
    uAmbient: { value: new THREE.Vector3(0.3, 0.35, 0.45) },
    uTurbidity: { value: 2 },
    uMieG: { value: 0.76 },
    uFogDensity: { value: 1 },
    uWind: { value: new THREE.Vector2(1, 0.2) },
    uCoverage: { value: 0.5 },
  };
}

const CLOUD_COMMON = /* glsl */ `
  varying vec3 vWorldPos;
  uniform sampler2D uNoise;
  uniform float uTime;
  uniform vec3  uSunDir;
  uniform vec3  uSunIrradiance;
  uniform vec3  uAmbient;
  uniform float uTurbidity;
  uniform float uMieG;
  uniform float uFogDensity;
  uniform vec2  uWind;
  uniform float uCoverage;

  ${ATMOSPHERE_GLSL}

  /** Cloud body colour: multiple-scattering slab, brighter towards the sun. */
  vec3 cloudShade(float mu, float thickness) {
    // A cloud is an optically thick, very high albedo medium: its radiance is
    // essentially (irradiance / pi) boosted by internal multiple scattering,
    // with a strong forward lobe that produces the silver lining.
    vec3 lit = (uSunIrradiance * max(uSunDir.y, 0.0) * 0.75 + uAmbient) / AM_PI;
    float forward = pow(clamp(mu, 0.0, 1.0), 9.0);
    vec3 base = lit * (1.35 + 0.9 * forward);
    // Thicker parts self-shadow towards blue-grey.
    return mix(base * vec3(0.72, 0.78, 0.92), base, exp(-thickness * 1.6));
  }

  /** Applies the same aerial perspective the terrain gets, so clouds sit in the same air. */
  vec3 cloudFog(vec3 col, vec3 camPos, vec3 worldPos) {
    vec3 d = worldPos - camPos;
    float dist = length(d);
    vec3 dir = d / max(dist, 1e-4);
    vec3 ins, tr;
    amAerial(camPos.y, dir.y, dist, dir, uSunDir, uTurbidity, uMieG, uFogDensity, ins, tr);
    return col * tr + ins;
  }
`;

const CLOUD_VERT = /* glsl */ `
  varying vec3 vWorldPos;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

/**
 * The cloud sea. A single huge disc well below the ridge line; it also hides the
 * edge of the finite heightfield, which would otherwise read as a cliff into
 * nothing.
 */
export function createCloudDeck(uniforms: CloudUniforms): THREE.Mesh {
  const geo = new THREE.RingGeometry(120, 7000, 96, 24);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: CLOUD_VERT,
    fragmentShader: /* glsl */ `
      precision highp float;
      ${CLOUD_COMMON}
      void main() {
        vec3 camPos = cameraPosition;
        vec2 p = vWorldPos.xz;
        vec2 drift = uWind * uTime * 1.6;
        // Two decorrelated octave sets at very different scales: without the
        // large scale the deck tiles visibly, without the small it looks like felt.
        float c1 = texture2D(uNoise, (p + drift) * 0.00035).r;
        float c2 = texture2D(uNoise, (p * 0.0013 - drift * 0.4)).b;
        float det = texture2D(uNoise, (p + drift * 2.0) * 0.0042).g;
        float cov = c1 * 0.55 + c2 * 0.45;
        cov = cov + (det - 0.5) * 0.22;

        float dist = length(vWorldPos.xz - camPos.xz);
        // The deck consolidates into an unbroken floor towards the horizon:
        // partly true (path length through the layer grows at grazing angles),
        // mostly because holes near the horizon destroy the illusion of a sea.
        float consolidate = smoothstep(900.0, 4200.0, dist);
        float a = smoothstep(uCoverage - 0.12, uCoverage + 0.20, cov);
        a = mix(a, 1.0, consolidate * 0.66);
        // Fade the innermost ring so the player never sees the disc's hole.
        a *= smoothstep(140.0, 620.0, dist);
        if (a < 0.004) discard;

        vec3 d = normalize(vWorldPos - camPos);
        float mu = dot(d, uSunDir);
        vec3 col = cloudShade(mu, 0.55 + 0.45 * cov);
        col = cloudFog(col, camPos, vWorldPos);
        gl_FragColor = vec4(col, a);
      }
    `,
  });
  configureAtmosphericBlend(mat);
  mat.side = THREE.DoubleSide;
  mat.toneMapped = false;
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -500; // behind the snow particles, in front of the dome
  mesh.name = 'cloud-deck';
  return mesh;
}

/**
 * Torn vapour drifting through the peaks. Cylindrical shells seen from inside;
 * three of them at different radii give parallax as the camera moves.
 */
export function createCloudBands(uniforms: CloudUniforms): THREE.Group {
  const group = new THREE.Group();
  group.name = 'cloud-bands';
  const shells: Array<{ r: number; y: number; h: number; density: number; scale: number }> = [
    { r: 900, y: 120, h: 150, density: 0.34, scale: 0.0016 },
    { r: 1700, y: 190, h: 260, density: 0.46, scale: 0.0009 },
    { r: 2900, y: 250, h: 420, density: 0.58, scale: 0.0005 },
  ];
  for (const s of shells) {
    const geo = new THREE.CylinderGeometry(s.r, s.r, s.h, 64, 1, true);
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        ...uniforms,
        uDensity: { value: s.density },
        uScale: { value: s.scale },
        uCenterY: { value: s.y },
        uHalfH: { value: s.h * 0.5 },
      },
      vertexShader: CLOUD_VERT,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform float uDensity;
        uniform float uScale;
        uniform float uCenterY;
        uniform float uHalfH;
        ${CLOUD_COMMON}
        void main() {
          vec3 camPos = cameraPosition;
          // Cylindrical parameterisation: angle around the shell, height along it.
          vec2 uv = vec2(atan(vWorldPos.z, vWorldPos.x) * 0.1591, vWorldPos.y * uScale * 40.0);
          vec2 drift = vec2(uTime * 0.004, uTime * -0.0004) * length(uWind);
          float c = texture2D(uNoise, uv * vec2(2.0, 1.0) + drift).r;
          float d = texture2D(uNoise, uv * vec2(7.0, 3.0) - drift * 2.3).g;
          float cov = c * 0.7 + d * 0.3;
          float a = smoothstep(0.52, 0.80, cov) * uDensity;
          // Feather the open ends of the cylinder, otherwise the silhouette of
          // the geometry itself reads as a hard-edged tube across the sky.
          float hFade = 1.0 - smoothstep(0.5, 1.0, abs(vWorldPos.y - uCenterY) / uHalfH);
          a *= hFade;
          if (a < 0.004) discard;

          vec3 dir = normalize(vWorldPos - camPos);
          float mu = dot(dir, uSunDir);
          vec3 col = cloudShade(mu, 0.35);
          col = cloudFog(col, camPos, vWorldPos);
          gl_FragColor = vec4(col, a);
        }
      `,
      side: THREE.DoubleSide,
    });
    configureAtmosphericBlend(mat);
    mat.toneMapped = false;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.y = s.y;
    mesh.frustumCulled = false;
    mesh.renderOrder = -400;
    group.add(mesh);
  }
  return group;
}
