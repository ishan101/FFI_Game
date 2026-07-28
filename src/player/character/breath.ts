import * as THREE from 'three';
import { mulberry32, saturate } from '../../core/noise';

/**
 * BREATH VAPOUR
 * =============
 * A puff of condensation every exhale. At altitude in sub-zero air this is one
 * of the strongest "this is a real, warm, living body" cues available, and it
 * costs one draw call.
 *
 * Points with a hand-written shader rather than PointsMaterial, because each
 * puff needs its own size and alpha curve. The sprite is generated in the
 * fragment shader from gl_PointCoord, so there is no texture to upload and no
 * colour-space conversion to get wrong (the base pass is linear HDR).
 *
 * Determinism: all jitter comes from a seeded mulberry32 advanced only when a
 * puff spawns, and spawning is driven by accumulated simulation time. Same dt
 * sequence in, same pixels out.
 */

const VERT = /* glsl */ `
  attribute float aSize;
  attribute float aAlpha;
  uniform float uScale;
  varying float vAlpha;
  void main() {
    vAlpha = aAlpha;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    // uScale is (viewportHeightInDevicePixels / (2 * tan(fov/2))), so a puff of
    // radius aSize metres covers the right number of pixels at any distance,
    // resolution or field of view.
    gl_PointSize = aSize * uScale / max(0.05, -mv.z);
  }
`;

const FRAG = /* glsl */ `
  uniform vec3 uColor;
  varying float vAlpha;
  void main() {
    vec2 d = gl_PointCoord - 0.5;
    float r = length(d);
    // Soft, slightly hollow core: vapour is denser at its edge than a gaussian.
    float a = smoothstep(0.5, 0.12, r) * (0.75 + 0.25 * smoothstep(0.0, 0.35, r));
    if (a <= 0.001) discard;
    gl_FragColor = vec4(uColor, a * vAlpha);
  }
`;

export class BreathVapour {
  readonly object: THREE.Points;
  private readonly count: number;
  private readonly pos: Float32Array;
  private readonly vel: Float32Array;
  private readonly size: Float32Array;
  private readonly alpha: Float32Array;
  private readonly life: Float32Array;
  private readonly maxLife: Float32Array;
  private readonly rand = mulberry32(0x5eed);
  private cursor = 0;
  private timer = 0.35;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly tmp = new THREE.Vector3();

  constructor(count = 40) {
    this.count = count;
    this.pos = new Float32Array(count * 3);
    this.vel = new Float32Array(count * 3);
    this.size = new Float32Array(count);
    this.alpha = new Float32Array(count);
    this.life = new Float32Array(count);
    this.maxLife = new Float32Array(count);

    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    this.geo.setAttribute('aSize', new THREE.BufferAttribute(this.size, 1));
    this.geo.setAttribute('aAlpha', new THREE.BufferAttribute(this.alpha, 1));
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(0xdfe8f0) },
        uScale: { value: 900 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });
    this.object = new THREE.Points(this.geo, this.mat);
    this.object.frustumCulled = false;
    this.object.renderOrder = 3;
    this.object.name = 'breath';
  }

  /**
   * @param exertion 0 at rest, 1 sprinting: raises the rate and the volume.
   */
  /** Pixels per metre at one metre: viewportHeight * dpr / (2 tan(fov/2)). */
  setProjectionScale(v: number): void {
    this.mat.uniforms.uScale.value = v;
  }

  update(
    dt: number,
    mouthWorld: THREE.Vector3,
    faceDir: THREE.Vector3,
    wind: THREE.Vector3,
    exertion: number,
    enabled: boolean,
  ): void {
    if (enabled) {
      this.timer -= dt;
      if (this.timer <= 0) {
        const puffs = 4 + Math.round(exertion * 4);
        for (let k = 0; k < puffs; k++) this.spawn(mouthWorld, faceDir, exertion);
        // Breathing rate: ~0.28 Hz at rest, ~1.1 Hz sprinting.
        this.timer = 3.4 - exertion * 2.5;
      }
    }

    for (let i = 0; i < this.count; i++) {
      if (this.life[i] <= 0) {
        this.alpha[i] = 0;
        continue;
      }
      this.life[i] -= dt;
      const t = 1 - saturate(this.life[i] / this.maxLife[i]);
      const o = i * 3;
      // Vapour slows fast, then drifts with the wind and rises as it warms.
      const dragged = Math.exp(-2.6 * dt);
      this.vel[o] = this.vel[o] * dragged + wind.x * 0.35 * dt;
      this.vel[o + 1] = this.vel[o + 1] * dragged + 0.32 * dt;
      this.vel[o + 2] = this.vel[o + 2] * dragged + wind.z * 0.35 * dt;
      this.pos[o] += this.vel[o] * dt;
      this.pos[o + 1] += this.vel[o + 1] * dt;
      this.pos[o + 2] += this.vel[o + 2] * dt;
      // Expand and fade; the fade is front-loaded so puffs vanish before they
      // become obvious flat discs.
      this.size[i] = this.size[i] + (0.055 + 0.05 * t) * dt;
      this.alpha[i] = (1 - t) * (1 - t) * 0.72 * Math.min(1, t * 8);
    }

    (this.geo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (this.geo.getAttribute('aSize') as THREE.BufferAttribute).needsUpdate = true;
    (this.geo.getAttribute('aAlpha') as THREE.BufferAttribute).needsUpdate = true;
  }

  private spawn(origin: THREE.Vector3, dir: THREE.Vector3, exertion: number): void {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.count;
    const o = i * 3;
    const r = this.rand;
    const spread = 0.16;
    this.tmp.copy(dir).multiplyScalar(0.9 + exertion * 1.1);
    this.tmp.x += (r() - 0.5) * spread;
    this.tmp.y += (r() - 0.5) * spread + 0.12;
    this.tmp.z += (r() - 0.5) * spread;
    this.pos[o] = origin.x + (r() - 0.5) * 0.012;
    this.pos[o + 1] = origin.y + (r() - 0.5) * 0.012;
    this.pos[o + 2] = origin.z + (r() - 0.5) * 0.012;
    this.vel[o] = this.tmp.x;
    this.vel[o + 1] = this.tmp.y;
    this.vel[o + 2] = this.tmp.z;
    this.size[i] = 0.02 + r() * 0.012;
    this.maxLife[i] = 0.85 + r() * 0.55;
    this.life[i] = this.maxLife[i];
    this.alpha[i] = 0;
  }

  dispose(): void {
    this.geo.dispose();
    this.mat.dispose();
  }
}
