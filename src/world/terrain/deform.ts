/**
 * SNOW DEFORMATION
 * ================
 * Footprints and landing craters, accumulated on the GPU.
 *
 * The buffer is a *scrolling* window that follows the player: a 48 m square at
 * 512² gives ~9 cm per texel, which is fine enough for a boot print to have a
 * readable rim. A world-sized buffer at that resolution would be 100+ MB, and a
 * world-sized buffer at an affordable resolution makes every print a 2-texel
 * blob. Prints left behind the window are lost, but the window holds ~24 m of
 * trail — longer than a print survives anyway.
 *
 * One pass per frame does three jobs at once: scroll (sample the previous buffer
 * at a texel-aligned offset, so it is a lossless copy), clear the newly revealed
 * border, and fade. The fade is a *subtract*, not a multiply: on an 8-bit target
 * a 0.2% multiplicative decay rounds to zero change and prints would never
 * disappear.
 *
 * Channels: R = compression depth, G = displaced rim. The snow shader reads both
 * and derives the normal from the gradient of R.
 *
 * Deliberately NOT fed back into terrainHeight(): the player's feet would then
 * sink into a hole that the physics believes is there, and every prop placed
 * near a footprint would drift. Depths are capped low enough (< 0.1 m of visual
 * displacement) that the mismatch is invisible.
 */

import * as THREE from 'three';

const FULLSCREEN_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

const SCROLL_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tPrev;
uniform vec2 uShift;
uniform float uFade;
varying vec2 vUv;
void main() {
  vec2 uv = vUv + uShift;
  // Outside the previous window there is no history: that ground is untouched.
  if ( uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0 ) {
    gl_FragColor = vec4( 0.0 );
    return;
  }
  gl_FragColor = max( texture2D( tPrev, uv ) - vec4( uFade ), vec4( 0.0 ) );
}
`;

const SPLAT_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}
`;

const SPLAT_FRAG = /* glsl */ `
precision highp float;
uniform float uDepth;
uniform float uRim;
uniform float uJitter;
varying vec2 vUv;

void main() {
  vec2 d = vUv - 0.5;
  float r = length( d ) * 2.0;
  // Break the perfect circle: real prints have ragged edges where the pack
  // fractures. Cheap angular wobble, seeded per splat.
  float a = atan( d.y, d.x );
  r *= 1.0 + 0.11 * sin( a * 5.0 + uJitter ) + 0.06 * sin( a * 11.0 - uJitter * 2.3 );

  // Compressed floor: flat-bottomed, steep walls — snow shears rather than dishes.
  float pit = 1.0 - smoothstep( 0.42, 0.92, r );
  // The displaced snow has to go somewhere: it piles into a rim just outside.
  float rim = smoothstep( 0.62, 0.90, r ) * ( 1.0 - smoothstep( 0.90, 1.18, r ) );

  gl_FragColor = vec4( pit * uDepth, rim * uRim, 0.0, 1.0 );
}
`;

interface PendingSplat {
  x: number;
  z: number;
  radius: number;
  depth: number;
}

export class SnowDeformation {
  /** World size of the window, in units. */
  readonly worldSize: number;
  /** xy = world min corner (x, z); zw = 1 / worldSize. Fed to the snow shader. */
  readonly rect = new THREE.Vector4();

  private res: number;
  private rtA: THREE.WebGLRenderTarget;
  private rtB: THREE.WebGLRenderTarget;
  private scrollScene = new THREE.Scene();
  private splatScene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private scrollMat: THREE.ShaderMaterial;
  private splatGeo = new THREE.PlaneGeometry(1, 1);
  private pool: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>[] = [];
  private pending: PendingSplat[] = [];
  private centre = new THREE.Vector2(0, 0);
  private prevCentre = new THREE.Vector2(0, 0);
  private fadeDebt = 0;
  private initialised = false;
  /** Seconds for a full-depth print to vanish completely. */
  private lifetime = 26;
  private splatSeed = 0;

  constructor(res: number, worldSize: number, private readonly maxSplats = 40) {
    this.res = res;
    this.worldSize = worldSize;

    const opts: THREE.RenderTargetOptions = {
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    };
    this.rtA = new THREE.WebGLRenderTarget(res, res, opts);
    this.rtB = new THREE.WebGLRenderTarget(res, res, opts);
    this.rtA.texture.colorSpace = THREE.NoColorSpace;
    this.rtB.texture.colorSpace = THREE.NoColorSpace;

    this.scrollMat = new THREE.ShaderMaterial({
      uniforms: {
        tPrev: { value: this.rtA.texture },
        uShift: { value: new THREE.Vector2() },
        uFade: { value: 0 },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: SCROLL_FRAG,
      depthTest: false,
      depthWrite: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.scrollMat);
    quad.frustumCulled = false;
    this.scrollScene.add(quad);

    for (let i = 0; i < maxSplats; i++) {
      const m = new THREE.Mesh(
        this.splatGeo,
        new THREE.ShaderMaterial({
          uniforms: { uDepth: { value: 0 }, uRim: { value: 0 }, uJitter: { value: 0 } },
          vertexShader: SPLAT_VERT,
          fragmentShader: SPLAT_FRAG,
          depthTest: false,
          depthWrite: false,
          transparent: true,
          blending: THREE.CustomBlending,
          blendEquation: THREE.AddEquation,
          blendSrc: THREE.OneFactor,
          blendDst: THREE.OneFactor,
        }),
      );
      m.frustumCulled = false;
      m.visible = false;
      this.pool.push(m);
      this.splatScene.add(m);
    }
    this.updateRect();
  }

  get texture(): THREE.Texture {
    return this.rtA.texture;
  }

  /** Queue a dent. Called from player physics, so it must not touch the GPU. */
  add(x: number, z: number, radius: number, depth: number): void {
    if (this.pending.length >= this.maxSplats) return;
    // Reject anything outside the window — it would smear onto the border texels.
    const half = this.worldSize * 0.5;
    if (Math.abs(x - this.centre.x) > half || Math.abs(z - this.centre.y) > half) return;
    this.pending.push({ x, z, radius, depth });
  }

  private updateRect(): void {
    const half = this.worldSize * 0.5;
    this.rect.set(
      this.centre.x - half,
      this.centre.y - half,
      1 / this.worldSize,
      1 / this.worldSize,
    );
  }

  /**
   * Runs one accumulation step. Must be called with the renderer idle (i.e. from
   * a System.update, before the post stack draws).
   */
  update(renderer: THREE.WebGLRenderer, dt: number, focusX: number, focusZ: number): void {
    const texel = this.worldSize / this.res;
    // Texel-aligned snapping keeps the scroll a lossless copy instead of a
    // bilinear resample that would smear the prints every frame.
    const cx = Math.round(focusX / texel) * texel;
    const cz = Math.round(focusZ / texel) * texel;

    this.prevCentre.copy(this.centre);
    this.centre.set(cx, cz);
    this.updateRect();

    // Accumulate the fade until it is worth at least ~1.5/255, otherwise the
    // 8-bit rounding swallows it and nothing ever disappears.
    this.fadeDebt += dt / this.lifetime;
    let fade = 0;
    if (this.fadeDebt * 255 >= 1.4) {
      fade = this.fadeDebt;
      this.fadeDebt = 0;
    }

    const moved = !this.prevCentre.equals(this.centre);
    const first = !this.initialised;
    if (first) {
      // Clear both buffers once so we never sample uninitialised memory.
      const prevTarget = renderer.getRenderTarget();
      const prevClear = renderer.getClearColor(_tmpColor).clone();
      const prevAlpha = renderer.getClearAlpha();
      renderer.setClearColor(0x000000, 1);
      renderer.setRenderTarget(this.rtA);
      renderer.clear(true, false, false);
      renderer.setRenderTarget(this.rtB);
      renderer.clear(true, false, false);
      renderer.setRenderTarget(prevTarget);
      renderer.setClearColor(prevClear, prevAlpha);
      this.initialised = true;
    }

    if (!moved && fade === 0 && this.pending.length === 0) return;

    // Shift is expressed in the *new* window's uv space: to read the same world
    // point we offset by how far the window moved.
    this.scrollMat.uniforms.tPrev.value = this.rtA.texture;
    (this.scrollMat.uniforms.uShift.value as THREE.Vector2).set(
      (this.centre.x - this.prevCentre.x) / this.worldSize,
      (this.centre.y - this.prevCentre.y) / this.worldSize,
    );
    this.scrollMat.uniforms.uFade.value = fade;

    // Position the queued splats in the new window's NDC space.
    const half = this.worldSize * 0.5;
    for (let i = 0; i < this.pool.length; i++) {
      const m = this.pool[i];
      const s = this.pending[i];
      if (!s) {
        m.visible = false;
        continue;
      }
      m.visible = true;
      const u = (s.x - (this.centre.x - half)) / this.worldSize;
      const v = (s.z - (this.centre.y - half)) / this.worldSize;
      m.position.set(u * 2 - 1, v * 2 - 1, 0);
      // The quad has to cover the rim too, hence the 2.4x rather than 2x.
      const q = (s.radius * 2.4) / this.worldSize * 2;
      m.scale.set(q, q, 1);
      m.material.uniforms.uDepth.value = Math.min(1, s.depth * 3.4);
      m.material.uniforms.uRim.value = Math.min(1, s.depth * 2.2);
      this.splatSeed = (this.splatSeed + 1) % 64;
      m.material.uniforms.uJitter.value = this.splatSeed * 1.37;
      m.updateMatrixWorld();
    }
    this.pending.length = 0;

    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(this.rtB);
    renderer.render(this.scrollScene, this.camera);
    renderer.render(this.splatScene, this.camera);
    renderer.setRenderTarget(prevTarget);
    renderer.autoClear = prevAutoClear;

    // Swap: rtA is always "the current state".
    const t = this.rtA;
    this.rtA = this.rtB;
    this.rtB = t;
  }

  dispose(): void {
    this.rtA.dispose();
    this.rtB.dispose();
    this.scrollMat.dispose();
    this.splatGeo.dispose();
    for (const m of this.pool) m.material.dispose();
    (this.scrollScene.children[0] as THREE.Mesh).geometry.dispose();
  }
}

const _tmpColor = new THREE.Color();
