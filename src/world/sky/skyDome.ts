/**
 * SKY DOME
 * ========
 * Evaluates the shared scattering model per pixel on an inverted box. A dome
 * rather than a cube-map background because:
 *
 *   - a 256px cubemap cannot hold a 0.5-degree sun disc, and stretching one
 *     produces the blocky "cotton wool sun" that instantly reads as amateur;
 *   - the gradient stays smooth at any resolution, no cubemap seams;
 *   - the exact same function feeds the aerial perspective in post, so the
 *     distant ridges dissolve into precisely the sky behind them.
 *
 * A second instance of this mesh (same material) is rendered into a PMREM by
 * SkySystem to produce scene.environment.
 */

import * as THREE from 'three';
import { ATMOSPHERE_GLSL } from './atmosphere';

export interface SkyUniforms {
  [name: string]: THREE.IUniform;
}

export function createSkyUniforms(): SkyUniforms {
  return {
    uSunDir: { value: new THREE.Vector3(0, 0.32, 1).normalize() },
    /** SUN_IRRADIANCE * transmittance at the observer. */
    uSunIrradiance: { value: new THREE.Vector3(3.5, 3.2, 2.6) },
    /** Sky + bounce irradiance, used for the snow ground term below the horizon. */
    uAmbient: { value: new THREE.Vector3(0.4, 0.45, 0.55) },
    uTurbidity: { value: 2.0 },
    uMieG: { value: 0.76 },
    /** 0 disables the disc (used if something ever needs a clean env map). */
    uSunDiscOn: { value: 1 },
  };
}

export function createSkyDome(uniforms: SkyUniforms, radius = 5000): THREE.Mesh {
  const geo = new THREE.BoxGeometry(1, 1, 1);
  const mat = new THREE.ShaderMaterial({
    uniforms,
    side: THREE.BackSide,
    // The dome is a background: never occlude, never write depth. Sky pixels
    // therefore keep the cleared depth of 1.0, which is how the post stack
    // recognises "this is sky, do not fog it or AO it".
    depthWrite: false,
    depthTest: false,
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      varying vec3 vWorldPos;
      uniform vec3  uSunDir;
      uniform vec3  uSunIrradiance;
      uniform vec3  uAmbient;
      uniform float uTurbidity;
      uniform float uMieG;
      uniform float uSunDiscOn;

      ${ATMOSPHERE_GLSL}

      void main() {
        vec3 dir = normalize(vWorldPos - cameraPosition);
        // Clamp the observer altitude: the model is only calibrated for the
        // playable band, and a camera flung high by a cinematic must not thin
        // the air out into space.
        float altM = amAltitude(clamp(cameraPosition.y, -80.0, 420.0));

        vec3 upDir = vec3(dir.x, max(dir.y, 0.0), dir.z);
        upDir = normalize(upDir + vec3(0.0, 1e-5, 0.0));
        vec3 col = amSkyRadiance(upDir, uSunDir, altM, uTurbidity, uMieG);

        if (dir.y < 0.0) {
          // Below the horizon: a sunlit snowfield seen through a lot of air.
          // Almost always hidden by terrain in gameplay, but it is what the
          // environment map samples for the ground bounce, and it is what fills
          // the gap past the edge of the heightfield.
          // 0.72 because the lower hemisphere is not all perfectly sunlit snow:
          // there is rock, shadowed snow and the valley in there too. Left too
          // high, the environment map floods the character's underside and eats
          // every shadow.
          vec3 ground = AM_SNOW_ALBEDO * (uSunIrradiance * max(uSunDir.y, 0.0) + uAmbient) * (0.72 / AM_PI);
          float below = smoothstep(0.0, 1.0, clamp(-dir.y * 7.0, 0.0, 1.0));
          col = mix(col, ground, below * 0.88);
        }

        if (uSunDiscOn > 0.5) {
          float mu = clamp(dot(dir, uSunDir), -1.0, 1.0);
          float ang = acos(mu);
          vec3 tSun = amSunTransmittance(uSunDir, altM, uTurbidity);
          // Disc: hard edge softened by roughly one pixel of angular width.
          float aa = 0.00075;
          float disc = 1.0 - smoothstep(AM_SUN_RADIUS - aa, AM_SUN_RADIUS + aa, ang);
          float r = clamp(ang / AM_SUN_RADIUS, 0.0, 1.0);
          // Photospheric limb darkening, I(r)/I(0) = 1 - u(1 - sqrt(1-r^2)).
          float limb = 1.0 - 0.52 * (1.0 - sqrt(max(1.0 - r * r, 0.0)));
          col += disc * AM_SUN_DISC * limb * tSun;
          // Aureole: forward-scattered light in the first few degrees. This is
          // the "bright limb" you actually see, and it is what the bloom
          // pyramid turns into a believable lens response.
          float aur = exp(-ang / 0.010) * 1.0 + exp(-ang / 0.045) * 0.30 + exp(-ang / 0.30) * 0.055;
          col += tSun * AM_SUN_IRR * aur * 3.2 * step(0.0, uSunDir.y);
        }

        // Alpha 1 => the deferred fog treats this as un-fogged geometry; the
        // sky already contains all of its own scattering, and the depth test in
        // the composite skips it anyway.
        gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
      }
    `,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.scale.setScalar(radius);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1000;
  mesh.name = 'sky-dome';
  return mesh;
}
