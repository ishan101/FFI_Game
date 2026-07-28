/**
 * Minimal full-screen pass plumbing.
 *
 * This deliberately does not use EffectComposer. The stack needs a directed
 * graph (half-res AO and volumetrics feeding a full-res composite, a persistent
 * TAA history, a bloom pyramid, a 1x1 exposure feedback loop), and
 * EffectComposer only models a linear chain over two ping-pong buffers.
 */

import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

const FS_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    // FullScreenQuad draws a 2x2 plane at the origin, so clip space is the
    // vertex position; skipping the matrix multiply also skips any chance of a
    // stale projection matrix affecting a post pass.
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

export interface ScreenPassOptions {
  name: string;
  uniforms: Record<string, THREE.IUniform>;
  fragmentShader: string;
  defines?: Record<string, string | number>;
}

export class ScreenPass {
  readonly material: THREE.ShaderMaterial;
  private readonly quad: FullScreenQuad;

  constructor(opts: ScreenPassOptions) {
    this.material = new THREE.ShaderMaterial({
      name: opts.name,
      uniforms: opts.uniforms,
      defines: opts.defines ?? {},
      vertexShader: FS_VERT,
      fragmentShader: opts.fragmentShader,
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.material);
  }

  get uniforms(): Record<string, THREE.IUniform> {
    return this.material.uniforms;
  }

  render(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget | null): void {
    renderer.setRenderTarget(target);
    this.quad.render(renderer);
  }

  dispose(): void {
    this.quad.dispose();
    this.material.dispose();
  }
}

export interface RTOptions {
  /** Half-float for anything holding scene radiance. */
  half?: boolean;
  /** Attach a depth texture (only the scene target needs one). */
  depth?: THREE.DepthTexture | null;
  depthBuffer?: boolean;
  filter?: THREE.MagnificationTextureFilter;
  /** Single channel targets for AO / exposure. */
  format?: THREE.PixelFormat;
  samples?: number;
}

export function createRT(width: number, height: number, o: RTOptions = {}): THREE.WebGLRenderTarget {
  const rt = new THREE.WebGLRenderTarget(Math.max(1, Math.floor(width)), Math.max(1, Math.floor(height)), {
    type: o.half === false ? THREE.UnsignedByteType : THREE.HalfFloatType,
    format: o.format ?? THREE.RGBAFormat,
    minFilter: o.filter ?? THREE.LinearFilter,
    magFilter: o.filter ?? THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: o.depthBuffer ?? false,
    stencilBuffer: false,
    generateMipmaps: false,
    samples: o.samples ?? 0,
  });
  // Everything upstream of the final grade is linear radiance; tagging the
  // targets keeps three from inserting any conversion of its own.
  rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
  if (o.depth) {
    rt.depthBuffer = true;
    rt.depthTexture = o.depth;
  }
  return rt;
}

export function createDepthTexture(width: number, height: number): THREE.DepthTexture {
  const d = new THREE.DepthTexture(Math.max(1, Math.floor(width)), Math.max(1, Math.floor(height)));
  d.type = THREE.UnsignedIntType;
  d.format = THREE.DepthFormat;
  d.minFilter = THREE.NearestFilter;
  d.magFilter = THREE.NearestFilter;
  d.generateMipmaps = false;
  return d;
}
