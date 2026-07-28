/**
 * BLOOM PYRAMID
 * =============
 * Progressive down/upsample pyramid (Jimenez, "Next Generation Post Processing
 * in Call of Duty: Advanced Warfare"), not a single gaussian.
 *
 * Two things matter in a snow scene and both are solved here:
 *
 *  1. THRESHOLD IS EXPOSURE-RELATIVE. Snow is bright *everywhere*, so a fixed
 *     linear threshold blooms the entire frame into white mush. The bright pass
 *     multiplies by the current auto-exposure first, so the threshold means
 *     "above display white" — only the sun disc, the aureole, specular glints
 *     off ice and rim-lit edges qualify.
 *  2. A single blur cannot both keep a tight core and reach across the frame.
 *     The pyramid gives a wide, smooth, energy-preserving falloff for a few
 *     texture fetches per level.
 *
 * The bright pass also uses a Karis average so a single very hot pixel (the sun
 * disc) cannot flicker the whole mip chain.
 */

import * as THREE from 'three';
import { ScreenPass, createRT } from './fullscreen';
import { GBUFFER_GLSL } from './glsl';

const BRIGHT_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tSrc;
  uniform sampler2D tExposure;
  uniform vec2 uTexel;
  uniform float uThreshold;
  uniform float uKnee;
  ${GBUFFER_GLSL}

  void main() {
    float exposure = texture2D(tExposure, vec2(0.5)).r;
    vec3 s0 = texture2D(tSrc, vUv + vec2(-1.0, -1.0) * uTexel).rgb;
    vec3 s1 = texture2D(tSrc, vUv + vec2( 1.0, -1.0) * uTexel).rgb;
    vec3 s2 = texture2D(tSrc, vUv + vec2(-1.0,  1.0) * uTexel).rgb;
    vec3 s3 = texture2D(tSrc, vUv + vec2( 1.0,  1.0) * uTexel).rgb;
    // Karis average: weight by 1/(1+luma) so one blown pixel cannot dominate.
    float w0 = 1.0 / (1.0 + pfxLuma(s0));
    float w1 = 1.0 / (1.0 + pfxLuma(s1));
    float w2 = 1.0 / (1.0 + pfxLuma(s2));
    float w3 = 1.0 / (1.0 + pfxLuma(s3));
    vec3 c = (s0 * w0 + s1 * w1 + s2 * w2 + s3 * w3) / max(w0 + w1 + w2 + w3, 1e-5);

    c *= max(exposure, 1e-3);

    // Soft-knee threshold, so highlights ease into the bloom instead of popping.
    float br = max(c.r, max(c.g, c.b));
    float soft = clamp(br - uThreshold + uKnee, 0.0, 2.0 * uKnee);
    soft = soft * soft / (4.0 * uKnee + 1e-4);
    float contrib = max(soft, br - uThreshold) / max(br, 1e-4);
    // The sun disc is ~260 in linear radiance. Clamping keeps a half-float
    // pyramid well inside precision and stops one pixel from whiting out the
    // frame, while still leaving the sun the brightest thing in the bloom.
    gl_FragColor = vec4(min(c * contrib, vec3(40.0)), 1.0);
  }
`;

const DOWN_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tSrc;
  uniform vec2 uTexel;
  void main() {
    // 13-tap "dual filter" downsample: no aliasing, no box-filter blockiness.
    vec3 a = texture2D(tSrc, vUv + uTexel * vec2(-2.0,  2.0)).rgb;
    vec3 b = texture2D(tSrc, vUv + uTexel * vec2( 0.0,  2.0)).rgb;
    vec3 c = texture2D(tSrc, vUv + uTexel * vec2( 2.0,  2.0)).rgb;
    vec3 d = texture2D(tSrc, vUv + uTexel * vec2(-2.0,  0.0)).rgb;
    vec3 e = texture2D(tSrc, vUv).rgb;
    vec3 f = texture2D(tSrc, vUv + uTexel * vec2( 2.0,  0.0)).rgb;
    vec3 g = texture2D(tSrc, vUv + uTexel * vec2(-2.0, -2.0)).rgb;
    vec3 h = texture2D(tSrc, vUv + uTexel * vec2( 0.0, -2.0)).rgb;
    vec3 i = texture2D(tSrc, vUv + uTexel * vec2( 2.0, -2.0)).rgb;
    vec3 j = texture2D(tSrc, vUv + uTexel * vec2(-1.0,  1.0)).rgb;
    vec3 k = texture2D(tSrc, vUv + uTexel * vec2( 1.0,  1.0)).rgb;
    vec3 l = texture2D(tSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
    vec3 m = texture2D(tSrc, vUv + uTexel * vec2( 1.0, -1.0)).rgb;
    vec3 col = e * 0.125;
    col += (a + c + g + i) * 0.03125;
    col += (b + d + f + h) * 0.0625;
    col += (j + k + l + m) * 0.125;
    gl_FragColor = vec4(col, 1.0);
  }
`;

const UP_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tSrc;   // smaller level
  uniform sampler2D tAdd;   // same-size level from the down chain
  uniform vec2 uTexel;      // texel size of the *source* (smaller) level
  uniform float uRadius;
  void main() {
    vec2 o = uTexel * uRadius;
    // 3x3 tent filter: the reconstruction filter that pairs with the 13-tap
    // downsample, giving a smooth wide falloff with no ringing.
    vec3 c = texture2D(tSrc, vUv + vec2(-o.x,  o.y)).rgb * 1.0;
    c += texture2D(tSrc, vUv + vec2( 0.0,  o.y)).rgb * 2.0;
    c += texture2D(tSrc, vUv + vec2( o.x,  o.y)).rgb * 1.0;
    c += texture2D(tSrc, vUv + vec2(-o.x,  0.0)).rgb * 2.0;
    c += texture2D(tSrc, vUv).rgb * 4.0;
    c += texture2D(tSrc, vUv + vec2( o.x,  0.0)).rgb * 2.0;
    c += texture2D(tSrc, vUv + vec2(-o.x, -o.y)).rgb * 1.0;
    c += texture2D(tSrc, vUv + vec2( 0.0, -o.y)).rgb * 2.0;
    c += texture2D(tSrc, vUv + vec2( o.x, -o.y)).rgb * 1.0;
    c /= 16.0;
    gl_FragColor = vec4(c + texture2D(tAdd, vUv).rgb, 1.0);
  }
`;

export class BloomPyramid {
  private downs: THREE.WebGLRenderTarget[] = [];
  private ups: THREE.WebGLRenderTarget[] = [];
  private readonly bright: ScreenPass;
  private readonly down: ScreenPass;
  private readonly up: ScreenPass;
  private levels = 0;

  constructor(private readonly maxLevels = 6) {
    this.bright = new ScreenPass({
      name: 'bloom-bright',
      uniforms: {
        tSrc: { value: null },
        tExposure: { value: null },
        uTexel: { value: new THREE.Vector2() },
        uThreshold: { value: 1.05 },
        uKnee: { value: 0.45 },
      },
      fragmentShader: BRIGHT_FRAG,
    });
    this.down = new ScreenPass({
      name: 'bloom-down',
      uniforms: { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } },
      fragmentShader: DOWN_FRAG,
    });
    this.up = new ScreenPass({
      name: 'bloom-up',
      uniforms: {
        tSrc: { value: null },
        tAdd: { value: null },
        uTexel: { value: new THREE.Vector2() },
        uRadius: { value: 1.0 },
      },
      fragmentShader: UP_FRAG,
    });
  }

  setThreshold(threshold: number, knee: number): void {
    this.bright.uniforms.uThreshold.value = threshold;
    this.bright.uniforms.uKnee.value = knee;
  }

  setSize(width: number, height: number): void {
    this.disposeTargets();
    let w = Math.max(1, Math.floor(width / 2));
    let h = Math.max(1, Math.floor(height / 2));
    this.levels = 0;
    for (let i = 0; i < this.maxLevels; i++) {
      this.downs.push(createRT(w, h, { half: true }));
      this.levels++;
      if (w <= 16 || h <= 16) break;
      w = Math.max(1, Math.floor(w / 2));
      h = Math.max(1, Math.floor(h / 2));
    }
    // One upsample target per level except the smallest, matching sizes so
    // ups[i] can accumulate ups[i+1] + downs[i].
    for (let i = 0; i < this.levels - 1; i++) {
      this.ups.push(createRT(this.downs[i].width, this.downs[i].height, { half: true }));
    }
  }

  /** Returns the texture to add in the final grade (half resolution). */
  render(renderer: THREE.WebGLRenderer, source: THREE.Texture, exposure: THREE.Texture): THREE.Texture | null {
    if (this.levels === 0) return null;
    const d0 = this.downs[0];
    this.bright.uniforms.tSrc.value = source;
    this.bright.uniforms.tExposure.value = exposure;
    (this.bright.uniforms.uTexel.value as THREE.Vector2).set(1 / d0.width, 1 / d0.height);
    this.bright.render(renderer, d0);

    for (let i = 1; i < this.levels; i++) {
      const src = this.downs[i - 1];
      this.down.uniforms.tSrc.value = src.texture;
      (this.down.uniforms.uTexel.value as THREE.Vector2).set(1 / src.width, 1 / src.height);
      this.down.render(renderer, this.downs[i]);
    }

    let current = this.downs[this.levels - 1];
    for (let i = this.levels - 2; i >= 0; i--) {
      const dst = this.ups[i];
      this.up.uniforms.tSrc.value = current.texture;
      this.up.uniforms.tAdd.value = this.downs[i].texture;
      (this.up.uniforms.uTexel.value as THREE.Vector2).set(1 / current.width, 1 / current.height);
      this.up.render(renderer, dst);
      current = dst;
    }
    return current.texture;
  }

  private disposeTargets(): void {
    for (const rt of this.downs) rt.dispose();
    for (const rt of this.ups) rt.dispose();
    this.downs.length = 0;
    this.ups.length = 0;
  }

  dispose(): void {
    this.disposeTargets();
    this.bright.dispose();
    this.down.dispose();
    this.up.dispose();
  }
}
