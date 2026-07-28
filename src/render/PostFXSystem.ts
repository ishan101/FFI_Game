/**
 * POST-PROCESSING
 * ===============
 * A hand-rolled semi-deferred HDR pipeline. The Engine delegates *all* drawing
 * here, so this file is the last thing standing between the game and a black
 * screen — every stage is optional, every stage is guarded, and if anything at
 * all goes wrong `render()` falls back to drawing the scene straight to the
 * canvas.
 *
 * Frame graph (ultra):
 *
 *   scene  -> sceneRT (RGBA16F + depth texture)
 *             alpha doubles as a fog mask: opaque geometry leaves 1, the sky
 *             dome writes 1, snow and clouds multiply it down because they have
 *             already applied their own scattering (see clouds.ts).
 *   depth  -> AO (half res, HBAO-style) -> bilateral blur
 *   depth  -> volumetrics (half res, terrain-occluded god rays)
 *   composite (full res): AO + distant terrain shadow + aerial perspective + shafts
 *   TAA (Catmull-Rom history, variance clamp) or FXAA at the end on mobile
 *   DOF -> motion blur
 *   auto exposure (64x64 -> 1x1 -> 1x1 feedback, entirely on the GPU)
 *   bloom pyramid
 *   final: ACES -> grade -> vignette -> chromatic aberration -> grain -> dither
 *
 * WHY DEFERRED FOG AND A DEFERRED DISTANT SHADOW:
 * other agents own the terrain, character and prop materials, so anything that
 * needs to touch every surface has to happen in screen space. Doing aerial
 * perspective here also lets it use the *same* scattering function as the sky
 * dome, which is what makes far ridges dissolve into the sky instead of into a
 * grey wall.
 */

import * as THREE from 'three';
import { FXAAShader } from 'three/examples/jsm/shaders/FXAAShader.js';
import { damp, saturate } from '../core/noise';
import type { GameContext, PostFXService, QualitySettings, SkyService, System } from '../core/types';
import { ATMOSPHERE_GLSL, SUN_IRRADIANCE } from '../world/sky/atmosphere';
import type { AtmosphereProvider, AtmosphereState } from '../world/sky/atmosphere';
import { BloomPyramid } from './BloomPyramid';
import { ScreenPass, createDepthTexture, createRT } from './fullscreen';
import { ACES_GLSL, CATMULL_GLSL, GBUFFER_GLSL } from './glsl';
import { TERRAIN_FIELD_GLSL, TerrainShadowField } from './TerrainShadowField';

/** 8-frame Halton(2,3) sequence, centred on 0. Long enough to resolve edges,
 *  short enough that TAA is fully converged well inside the harness's 40 frames. */
const HALTON: Array<[number, number]> = (
  [
    [0.5, 0.333333],
    [0.25, 0.666667],
    [0.75, 0.111111],
    [0.125, 0.444444],
    [0.625, 0.777778],
    [0.375, 0.222222],
    [0.875, 0.555556],
    [0.0625, 0.888889],
  ] as Array<[number, number]>
).map(([x, y]): [number, number] => [x - 0.5, y - 0.5]);

export class PostFXSystem implements System, PostFXService {
  readonly name = 'postfx';
  readonly order = 1000;

  private ctx!: GameContext;
  private renderer!: THREE.WebGLRenderer;
  private failed = false;
  private built = false;

  /* targets ------------------------------------------------------- */
  private depthTex?: THREE.DepthTexture;
  private sceneRT?: THREE.WebGLRenderTarget;
  private pingA?: THREE.WebGLRenderTarget;
  private pingB?: THREE.WebGLRenderTarget;
  private histA?: THREE.WebGLRenderTarget;
  private histB?: THREE.WebGLRenderTarget;
  private aoRT?: THREE.WebGLRenderTarget;
  private aoBlurRT?: THREE.WebGLRenderTarget;
  private volRT?: THREE.WebGLRenderTarget;
  private lumRT?: THREE.WebGLRenderTarget;
  private lum1RT?: THREE.WebGLRenderTarget;
  private expoA?: THREE.WebGLRenderTarget;
  private expoB?: THREE.WebGLRenderTarget;
  private ldrRT?: THREE.WebGLRenderTarget;

  /* passes -------------------------------------------------------- */
  private aoPass?: ScreenPass;
  private aoBlurPass?: ScreenPass;
  private volPass?: ScreenPass;
  private compositePass?: ScreenPass;
  private taaPass?: ScreenPass;
  private dofPass?: ScreenPass;
  private mbPass?: ScreenPass;
  private lumPass?: ScreenPass;
  private lumReducePass?: ScreenPass;
  private adaptPass?: ScreenPass;
  private finalPass?: ScreenPass;
  private fxaaPass?: ScreenPass;
  private bloom?: BloomPyramid;
  private field?: TerrainShadowField;

  /* state --------------------------------------------------------- */
  private width = 1;
  private height = 1;
  private focus = 8;
  private targetFocus = 8;
  private flashAmount = 0;
  private flashColor = new THREE.Color(1, 1, 1);
  private impulseAmount = 0;
  /** Author-controlled exposure; auto-exposure modulates around this. */
  private exposure = 1.3;
  private frameIndex = 0;
  private taaReset = 3;
  private historyFlip = false;
  private exposureFlip = false;
  private lastSunDir = new THREE.Vector3();

  private readonly projJittered = new THREE.Matrix4();
  private readonly invProj = new THREE.Matrix4();
  private readonly viewProj = new THREE.Matrix4();
  private readonly prevViewProj = new THREE.Matrix4();
  private readonly savedProj = new THREE.Matrix4();
  private readonly sunScreen = new THREE.Vector2(0.5, 0.5);
  private readonly sunIrradiance = new THREE.Vector3(SUN_IRRADIANCE, SUN_IRRADIANCE, SUN_IRRADIANCE);
  private readonly ambientIrradiance = new THREE.Vector3(0.4, 0.45, 0.6);

  /* --------------------------------------------------------------- */

  init(ctx: GameContext): void {
    this.ctx = ctx;
    this.renderer = ctx.renderer;
    // The scene target's alpha channel carries the fog mask, so the clear must
    // be opaque: an alpha-0 clear would make un-drawn pixels skip the fog.
    this.renderer.setClearColor(0x000000, 1);
    ctx.services.set('postfx', this);

    try {
      this.field = new TerrainShadowField(ctx.quality.tier === 'mobile' ? 128 : 192);
      const terrain = ctx.services.get('terrain');
      if (terrain) {
        this.field.sampleTerrain(terrain);
        const sky = ctx.services.get('sky');
        this.lastSunDir.copy(sky ? sky.sunDirection : new THREE.Vector3(0.4, 0.3, 0.8).normalize());
        this.field.update(this.lastSunDir);
      } else {
        // An unsampled field is all zeros, which reads as "half shadowed
        // everywhere". Dropping it degrades to no distant shadows and no shaft
        // occlusion, which is far less wrong.
        console.warn('[postfx] no terrain service; distant shadows and shafts disabled');
        this.field.dispose();
        this.field = undefined;
      }
    } catch (err) {
      console.warn('[postfx] terrain shadow field unavailable', err);
      this.field = undefined;
    }

    this.build();
    this.resize(ctx.size.width, ctx.size.height, ctx);
  }

  /* --------------------------------------------------------------- */
  /* Construction                                                    */
  /* --------------------------------------------------------------- */

  private build(): void {
    const q = this.ctx.quality;
    try {
      const aoDirs = 4;
      // +2 over the naive samples/dirs split. The horizon estimator takes the
      // *maximum* elevation along each direction, so it needs enough steps to
      // actually find the occluder: at 3 steps a boot standing on snow was missed
      // entirely and the AO buffer came back flat 1.0 across the whole frame.
      const aoSteps = THREE.MathUtils.clamp(Math.round(q.ssaoSamples / aoDirs) + 2, 4, 10);

      if (q.ssao) {
        this.aoPass = new ScreenPass({
          name: 'pfx-ao',
          defines: { AO_DIRS: aoDirs, AO_STEPS: aoSteps },
          uniforms: {
            tDepth: { value: null },
            uInvProj: { value: new THREE.Matrix4() },
            uTexel: { value: new THREE.Vector2() },
            uRadius: { value: 1.2 },
            // A horizon-max estimator over 4 directions produces a small raw
            // occlusion value for a contact edge (only one or two directions see
            // the occluder), so the gain has to be well above 1 for the contact
            // pool under the character and around the rocks to read at all.
            uStrength: { value: 3.0 },
            uProjScale: { value: 500 },
            uFrame: { value: 0 },
            uCameraFar: { value: 6000 },
            uMaxDistance: { value: 55 },
          },
          fragmentShader: AO_FRAG,
        });
        this.aoBlurPass = new ScreenPass({
          name: 'pfx-ao-blur',
          uniforms: { tAO: { value: null }, uTexel: { value: new THREE.Vector2() } },
          fragmentShader: AO_BLUR_FRAG,
        });
      }

      if (q.godRays) {
        this.volPass = new ScreenPass({
          name: 'pfx-volumetrics',
          defines: { VOL_STEPS: Math.max(6, Math.round(q.volumetricSteps)) },
          uniforms: {
            tDepth: { value: null },
            tField: { value: this.field?.texture ?? null },
            tCloud: { value: null },
            uRegion: { value: new THREE.Vector4(0, 0, 1, 1) },
            uInvProj: { value: new THREE.Matrix4() },
            uCamWorld: { value: new THREE.Matrix4() },
            uCamPos: { value: new THREE.Vector3() },
            uSunDir: { value: new THREE.Vector3(0, 0.3, 1) },
            uTurbidity: { value: 2 },
            uMieG: { value: 0.76 },
            uFrame: { value: 0 },
            uTime: { value: 0 },
            uMaxDist: { value: 900 },
            uStrength: { value: 2.4 },
            uHazeHeight: { value: 55 },
            uHazeAmount: { value: 0.55 },
            uCloudY: { value: 900 },
            uCloudAmount: { value: 0.45 },
            uHasField: { value: this.field ? 1 : 0 },
          },
          fragmentShader: VOLUMETRIC_FRAG,
        });
      }

      this.compositePass = new ScreenPass({
        name: 'pfx-composite',
        uniforms: {
          tScene: { value: null },
          tDepth: { value: null },
          tAO: { value: null },
          tVol: { value: null },
          tField: { value: this.field?.texture ?? null },
          uRegion: { value: new THREE.Vector4(0, 0, 1, 1) },
          uInvProj: { value: new THREE.Matrix4() },
          uCamWorld: { value: new THREE.Matrix4() },
          uCamPos: { value: new THREE.Vector3() },
          uSunDir: { value: new THREE.Vector3(0, 0.3, 1) },
          uSunIrradiance: { value: new THREE.Vector3() },
          uAmbientIrr: { value: new THREE.Vector3() },
          uTexel: { value: new THREE.Vector2() },
          uTurbidity: { value: 2 },
          uMieG: { value: 0.76 },
          uFogDensity: { value: 1 },
          // AO is only ever allowed to remove the *ambient* share of a pixel's
          // light (see the composite). Now that the flat ambient floor is much
          // lower, that share is smaller, so the strength has to come up or the
          // contact darkening under the boy and around the rocks disappears
          // along with it.
          uAOStrength: { value: 1.7 },
          uShadowFade: { value: 140 },
          uShadowCenter: { value: new THREE.Vector3() },
          uShadowRatio: { value: new THREE.Vector3(0.3, 0.4, 0.55) },
          uHasAO: { value: 0 },
          uHasVol: { value: 0 },
          uHasField: { value: this.field ? 1 : 0 },
        },
        fragmentShader: COMPOSITE_FRAG,
      });

      if (q.taa) {
        this.taaPass = new ScreenPass({
          name: 'pfx-taa',
          uniforms: {
            tCurrent: { value: null },
            tHistory: { value: null },
            tDepth: { value: null },
            uInvProj: { value: new THREE.Matrix4() },
            uCamWorld: { value: new THREE.Matrix4() },
            uPrevVP: { value: new THREE.Matrix4() },
            uTexel: { value: new THREE.Vector2() },
            uResolution: { value: new THREE.Vector2() },
            uFeedback: { value: 0.91 },
            uReset: { value: 1 },
          },
          fragmentShader: TAA_FRAG,
        });
      } else {
        this.fxaaPass = new ScreenPass({
          name: 'pfx-fxaa',
          uniforms: {
            tDiffuse: { value: null },
            resolution: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
          },
          fragmentShader: FXAAShader.fragmentShader,
        });
      }

      if (q.dof) {
        this.dofPass = new ScreenPass({
          name: 'pfx-dof',
          uniforms: {
            tColor: { value: null },
            tDepth: { value: null },
            uTexel: { value: new THREE.Vector2() },
            uNear: { value: 0.15 },
            uFar: { value: 6000 },
            uFocus: { value: 8 },
            uScale: { value: 12 },
            uMaxCoc: { value: 3 },
            uFrame: { value: 0 },
          },
          defines: { TAPS: q.tier === 'ultra' ? 12 : 8 },
          fragmentShader: DOF_FRAG,
        });
      }

      if (q.motionBlur) {
        this.mbPass = new ScreenPass({
          name: 'pfx-motionblur',
          uniforms: {
            tColor: { value: null },
            tDepth: { value: null },
            uInvProj: { value: new THREE.Matrix4() },
            uCamWorld: { value: new THREE.Matrix4() },
            uPrevVP: { value: new THREE.Matrix4() },
            uResolution: { value: new THREE.Vector2() },
            uMaxPixels: { value: 14 },
            uShutter: { value: 0.55 },
            uFrame: { value: 0 },
          },
          fragmentShader: MOTION_BLUR_FRAG,
        });
      }

      this.lumPass = new ScreenPass({
        name: 'pfx-luminance',
        uniforms: { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } },
        fragmentShader: LUM_FRAG,
      });
      this.lumReducePass = new ScreenPass({
        name: 'pfx-luminance-reduce',
        uniforms: { tSrc: { value: null } },
        fragmentShader: LUM_REDUCE_FRAG,
      });
      this.adaptPass = new ScreenPass({
        name: 'pfx-adapt',
        uniforms: {
          tLum: { value: null },
          tPrev: { value: null },
          uKey: { value: 0.42 },
          uMin: { value: 0.98 },
          uMax: { value: 1.7 },
          uRate: { value: 1.4 },
          uDt: { value: 1 / 60 },
          uInstant: { value: 1 },
        },
        fragmentShader: ADAPT_FRAG,
      });

      if (q.bloom) {
        this.bloom = new BloomPyramid(this.ctx.quality.tier === 'mobile' ? 5 : 6);
        // Threshold applies to exposure-multiplied colour, so it means "this
        // many stops past display white". Sunlit snow lands around 1.0-1.2 after
        // auto-exposure, so 1.5 deliberately excludes it: only the sun disc, its
        // aureole, ice speculars and rim-lit edges bloom. This single number is
        // the difference between a photographic frame and a white smear.
        this.bloom.setThreshold(1.5, 0.5);
      }

      this.finalPass = new ScreenPass({
        name: 'pfx-final',
        uniforms: {
          tColor: { value: null },
          tBloom: { value: null },
          tExposure: { value: null },
          uTexel: { value: new THREE.Vector2() },
          uBloom: { value: 0.75 },
          uHasBloom: { value: 0 },
          uFlash: { value: 0 },
          uFlashColor: { value: new THREE.Color(1, 1, 1) },
          uImpulse: { value: 0 },
          uVignette: { value: 0.32 },
          uGrain: { value: 0.022 },
          uCA: { value: 0.0022 },
          // ACES compresses the sky's blue ratio; a little saturation and a
          // cooler shadow tint put the alpine zenith back where a photograph of
          // one sits.
          uSaturation: { value: 1.13 },
          /** 0..1 blend towards a smoothstep S-curve. */
          uContrast: { value: 0.3 },
          uShadowTint: { value: new THREE.Vector3(0.885, 0.955, 1.155) },
          uHighlightTint: { value: new THREE.Vector3(1.055, 1.01, 0.955) },
          uSunScreen: { value: new THREE.Vector2(0.5, 0.5) },
          uSunVisible: { value: 0 },
          uSunTint: { value: new THREE.Vector3(1, 0.85, 0.6) },
          uFrame: { value: 0 },
        },
        fragmentShader: FINAL_FRAG,
      });

      this.built = true;
      this.failed = false;
    } catch (err) {
      console.error('[postfx] build failed, falling back to direct rendering', err);
      this.failed = true;
    }
  }

  private destroy(): void {
    for (const rt of [
      this.sceneRT, this.pingA, this.pingB, this.histA, this.histB, this.aoRT,
      this.aoBlurRT, this.volRT, this.lumRT, this.lum1RT, this.expoA, this.expoB, this.ldrRT,
    ]) {
      rt?.dispose();
    }
    this.sceneRT = this.pingA = this.pingB = this.histA = this.histB = undefined;
    this.aoRT = this.aoBlurRT = this.volRT = this.lumRT = this.lum1RT = undefined;
    this.expoA = this.expoB = this.ldrRT = undefined;
    this.depthTex?.dispose();
    this.depthTex = undefined;
  }

  private disposePasses(): void {
    for (const p of [
      this.aoPass, this.aoBlurPass, this.volPass, this.compositePass, this.taaPass,
      this.dofPass, this.mbPass, this.lumPass, this.lumReducePass,
      this.adaptPass, this.finalPass, this.fxaaPass,
    ]) {
      p?.dispose();
    }
    this.aoPass = this.aoBlurPass = this.volPass = this.compositePass = undefined;
    this.taaPass = this.dofPass = this.mbPass = undefined;
    this.lumPass = this.lumReducePass = this.adaptPass = this.finalPass = this.fxaaPass = undefined;
    this.bloom?.dispose();
    this.bloom = undefined;
    this.built = false;
  }

  /* --------------------------------------------------------------- */

  resize(width: number, height: number, ctx: GameContext): void {
    if (this.failed) return;
    try {
      // Everything is allocated in *device* pixels: the engine's governor scales
      // the pixel ratio to hit frame budget, and the post targets have to follow
      // or the whole stack silently renders at the wrong resolution.
      const dpr = ctx.renderer.getPixelRatio();
      const w = Math.max(2, Math.floor(width * dpr));
      const h = Math.max(2, Math.floor(height * dpr));
      if (w === this.width && h === this.height && this.sceneRT) return;
      this.width = w;
      this.height = h;

      this.destroy();

      this.depthTex = createDepthTexture(w, h);
      this.sceneRT = createRT(w, h, { half: true, depth: this.depthTex, samples: ctx.quality.msaa });
      this.pingA = createRT(w, h, { half: true });
      this.pingB = createRT(w, h, { half: true });

      if (this.taaPass) {
        this.histA = createRT(w, h, { half: true });
        this.histB = createRT(w, h, { half: true });
        this.taaReset = 2;
      }
      if (this.fxaaPass) {
        this.ldrRT = createRT(w, h, { half: false });
        (this.fxaaPass.uniforms.resolution.value as THREE.Vector2).set(1 / w, 1 / h);
      }

      const half = (v: number) => Math.max(1, Math.floor(v / 2));
      if (this.aoPass) {
        this.aoRT = createRT(half(w), half(h), { half: true });
        this.aoBlurRT = createRT(half(w), half(h), { half: true });
      }
      if (this.volPass) {
        // Quarter resolution. Light shafts are a very low-frequency signal and
        // this is the most expensive pass in the stack (steps x fetches per
        // pixel); a bilinear upsample of a quarter-res buffer is indistinguishable
        // and roughly four times cheaper.
        this.volRT = createRT(Math.max(1, Math.floor(w / 4)), Math.max(1, Math.floor(h / 4)), { half: true });
      }

      this.lumRT = createRT(64, 64, { half: true });
      this.lum1RT = createRT(1, 1, { half: true, filter: THREE.NearestFilter });
      this.expoA = createRT(1, 1, { half: true, filter: THREE.NearestFilter });
      this.expoB = createRT(1, 1, { half: true, filter: THREE.NearestFilter });

      this.bloom?.setSize(w, h);

      // Resolution-dependent tuning: keep the *apparent* strength of screen
      // space effects constant so a phone and a 4K monitor agree.
      const scale = h / 720;
      if (this.dofPass) {
        this.dofPass.uniforms.uScale.value = 12 * scale;
        this.dofPass.uniforms.uMaxCoc.value = 3.2 * scale;
      }
      if (this.mbPass) this.mbPass.uniforms.uMaxPixels.value = 14 * scale;
      if (this.finalPass) {
        (this.finalPass.uniforms.uTexel.value as THREE.Vector2).set(1 / w, 1 / h);
      }
    } catch (err) {
      console.error('[postfx] resize failed', err);
      this.failed = true;
    }
  }

  applyQuality(_q: QualitySettings, ctx: GameContext): void {
    if (this.failed) return;
    this.disposePasses();
    this.build();
    // Force a rebuild of every target: the tier changes which of them exist.
    this.width = this.height = 1;
    this.resize(ctx.size.width, ctx.size.height, ctx);
  }

  /* --------------------------------------------------------------- */
  /* Service API                                                     */
  /* --------------------------------------------------------------- */

  setFocus(distance: number, immediate = false): void {
    this.targetFocus = Math.max(0.4, distance);
    if (immediate) this.focus = this.targetFocus;
  }

  flash(amount: number, color: THREE.ColorRepresentation = 0xffffff): void {
    this.flashAmount = Math.max(this.flashAmount, saturate(amount));
    this.flashColor.set(color);
  }

  impulse(amount: number): void {
    this.impulseAmount = Math.max(this.impulseAmount, saturate(amount));
  }

  setExposure(v: number): void {
    this.exposure = THREE.MathUtils.clamp(v, 0.05, 12);
  }

  /* --------------------------------------------------------------- */
  /* Frame                                                           */
  /* --------------------------------------------------------------- */

  render(dt: number): void {
    const { renderer, scene, camera } = this.ctx;

    this.focus = damp(this.focus, this.targetFocus, 6, dt);
    this.flashAmount = Math.max(0, this.flashAmount - dt * 2.6);
    this.impulseAmount = Math.max(0, this.impulseAmount - dt * 3.2);

    if (this.failed || !this.built || !this.sceneRT || !this.compositePass || !this.finalPass) {
      this.fallback();
      return;
    }

    try {
      this.renderGraph(dt);
    } catch (err) {
      console.error('[postfx] render failed, falling back to direct rendering', err);
      this.failed = true;
      // Restore anything the aborted frame may have left dangling.
      camera.projectionMatrix.copy(this.savedProj);
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
      renderer.setRenderTarget(null);
      renderer.render(scene, camera);
    }
  }

  /** Last-resort path: never leave the canvas black, other agents verify against it. */
  private fallback(): void {
    const { renderer, scene, camera } = this.ctx;
    renderer.setRenderTarget(null);
    renderer.render(scene, camera);
  }

  private renderGraph(dt: number): void {
    const { renderer, scene, camera, quality, flags, time } = this.ctx;
    const sceneRT = this.sceneRT!;
    const composite = this.compositePass!;
    const finalPass = this.finalPass!;
    this.frameIndex++;

    this.syncAtmosphere();

    /* --- 1. jittered scene pass ---------------------------------- */
    this.savedProj.copy(camera.projectionMatrix);
    if (this.taaPass) {
      const [jx, jy] = HALTON[this.frameIndex % HALTON.length];
      // Sub-pixel shear of the projection. Modifying elements 8/9 offsets the
      // whole frustum without changing its shape, which is what keeps the depth
      // buffer usable for reprojection.
      camera.projectionMatrix.elements[8] += (jx * 2) / this.width;
      camera.projectionMatrix.elements[9] += (jy * 2) / this.height;
    }
    this.projJittered.copy(camera.projectionMatrix);
    this.invProj.copy(this.projJittered).invert();
    camera.updateMatrixWorld();
    this.viewProj.multiplyMatrices(this.projJittered, camera.matrixWorldInverse);

    renderer.setRenderTarget(sceneRT);
    renderer.clear();
    renderer.render(scene, camera);

    // Restore immediately: gameplay code (raycasts, projections) must never see
    // the jitter, and neither should the next frame's culling.
    camera.projectionMatrix.copy(this.savedProj);
    camera.projectionMatrixInverse.copy(this.savedProj).invert();

    const depth = this.depthTex!;
    const texel = new THREE.Vector2(1 / this.width, 1 / this.height);

    /* --- 2. ambient occlusion ------------------------------------ */
    let aoTex: THREE.Texture | null = null;
    if (this.aoPass && this.aoRT && this.aoBlurRT && this.aoBlurPass) {
      const u = this.aoPass.uniforms;
      u.tDepth.value = depth;
      (u.uInvProj.value as THREE.Matrix4).copy(this.invProj);
      (u.uTexel.value as THREE.Vector2).copy(texel);
      // Pixels per world unit at unit distance; drives the screen-space radius.
      u.uProjScale.value = (0.5 * this.height) / Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
      u.uFrame.value = this.taaPass ? this.frameIndex % 8 : 0;
      u.uCameraFar.value = camera.far;
      this.aoPass.render(renderer, this.aoRT);

      const b = this.aoBlurPass.uniforms;
      b.tAO.value = this.aoRT.texture;
      (b.uTexel.value as THREE.Vector2).set(1 / this.aoRT.width, 1 / this.aoRT.height);
      this.aoBlurPass.render(renderer, this.aoBlurRT);
      aoTex = this.aoBlurRT.texture;
    }

    /* --- 3. volumetrics ----------------------------------------- */
    let volTex: THREE.Texture | null = null;
    if (this.volPass && this.volRT) {
      const u = this.volPass.uniforms;
      u.tDepth.value = depth;
      (u.uInvProj.value as THREE.Matrix4).copy(this.invProj);
      (u.uCamWorld.value as THREE.Matrix4).copy(camera.matrixWorld);
      (u.uCamPos.value as THREE.Vector3).copy(camera.position);
      u.uFrame.value = this.frameIndex % 8;
      u.uTime.value = time.elapsed;
      this.volPass.render(renderer, this.volRT);
      volTex = this.volRT.texture;
    }

    /* --- 4. composite ------------------------------------------- */
    {
      const u = composite.uniforms;
      u.tScene.value = sceneRT.texture;
      u.tDepth.value = depth;
      u.tAO.value = aoTex;
      u.tVol.value = volTex;
      u.uHasAO.value = aoTex ? 1 : 0;
      u.uHasVol.value = volTex ? 1 : 0;
      (u.uInvProj.value as THREE.Matrix4).copy(this.invProj);
      (u.uCamWorld.value as THREE.Matrix4).copy(camera.matrixWorld);
      (u.uCamPos.value as THREE.Vector3).copy(camera.position);
      (u.uTexel.value as THREE.Vector2).copy(texel);
      composite.render(renderer, this.pingA!);
    }

    let current: THREE.WebGLRenderTarget = this.pingA!;

    /* --- 5. temporal AA ----------------------------------------- */
    if (this.taaPass && this.histA && this.histB) {
      const history = this.historyFlip ? this.histB : this.histA;
      const dest = this.historyFlip ? this.histA : this.histB;
      const u = this.taaPass.uniforms;
      u.tCurrent.value = current.texture;
      u.tHistory.value = history.texture;
      u.tDepth.value = depth;
      (u.uInvProj.value as THREE.Matrix4).copy(this.invProj);
      (u.uCamWorld.value as THREE.Matrix4).copy(camera.matrixWorld);
      (u.uPrevVP.value as THREE.Matrix4).copy(this.prevViewProj);
      (u.uTexel.value as THREE.Vector2).copy(texel);
      (u.uResolution.value as THREE.Vector2).set(this.width, this.height);
      u.uReset.value = this.taaReset > 0 ? 1 : 0;
      this.taaPass.render(renderer, dest);
      this.historyFlip = !this.historyFlip;
      if (this.taaReset > 0) this.taaReset--;
      current = dest;
    }

    /* --- 6. depth of field -------------------------------------- */
    if (this.dofPass) {
      const dst = current === this.pingA ? this.pingB! : this.pingA!;
      const u = this.dofPass.uniforms;
      u.tColor.value = current.texture;
      u.tDepth.value = depth;
      (u.uTexel.value as THREE.Vector2).copy(texel);
      u.uNear.value = camera.near;
      u.uFar.value = camera.far;
      u.uFocus.value = this.focus;
      u.uFrame.value = this.frameIndex % 16;
      this.dofPass.render(renderer, dst);
      current = dst;
    }

    /* --- 7. motion blur ---------------------------------------- */
    if (this.mbPass) {
      const dst = current === this.pingA ? this.pingB! : this.pingA!;
      const u = this.mbPass.uniforms;
      u.tColor.value = current.texture;
      u.tDepth.value = depth;
      (u.uInvProj.value as THREE.Matrix4).copy(this.invProj);
      (u.uCamWorld.value as THREE.Matrix4).copy(camera.matrixWorld);
      (u.uPrevVP.value as THREE.Matrix4).copy(this.prevViewProj);
      (u.uResolution.value as THREE.Vector2).set(this.width, this.height);
      u.uFrame.value = this.frameIndex % 8;
      this.mbPass.render(renderer, dst);
      current = dst;
    }

    /* --- 8. auto exposure -------------------------------------- */
    const exposureTex = this.updateExposure(current, dt, flags.capture);

    /* --- 9. bloom ---------------------------------------------- */
    let bloomTex: THREE.Texture | null = null;
    if (this.bloom && quality.bloom && exposureTex) {
      bloomTex = this.bloom.render(renderer, current.texture, exposureTex);
    }

    /* --- 10. final grade --------------------------------------- */
    {
      const u = finalPass.uniforms;
      u.tColor.value = current.texture;
      u.tBloom.value = bloomTex;
      u.uHasBloom.value = bloomTex ? 1 : 0;
      u.tExposure.value = exposureTex;
      u.uFlash.value = this.flashAmount;
      (u.uFlashColor.value as THREE.Color).copy(this.flashColor);
      u.uImpulse.value = this.impulseAmount;
      u.uFrame.value = flags.capture ? time.frame % 64 : this.frameIndex % 64;
      const sky = this.ctx.services.get('sky');
      let visible = false;
      if (sky) visible = sky.sunScreenPosition(camera, this.sunScreen);
      // SkyService reports the sun in DOM convention (y down); shader uv is y up.
      (u.uSunScreen.value as THREE.Vector2).set(this.sunScreen.x, 1 - this.sunScreen.y);
      u.uSunVisible.value = visible ? 1 : 0;
      finalPass.render(renderer, this.fxaaPass ? this.ldrRT! : null);
    }

    if (this.fxaaPass && this.ldrRT) {
      this.fxaaPass.uniforms.tDiffuse.value = this.ldrRT.texture;
      this.fxaaPass.render(renderer, null);
    }

    this.prevViewProj.copy(this.viewProj);
    renderer.setRenderTarget(null);
  }

  /**
   * Eye adaptation. Snow is the pathological case for a fixed exposure: point
   * the camera at a sunlit slope and it clips, tilt up to the sky and it goes
   * black. The metering is centre-weighted and deliberately down-weights the
   * top of the frame, and the result is clamped to a narrow band around the
   * authored exposure so it can shape the frame but never redecorate it.
   */
  private updateExposure(source: THREE.WebGLRenderTarget, dt: number, capture: boolean): THREE.Texture | null {
    const { renderer } = this.ctx;
    if (!this.lumPass || !this.lumReducePass || !this.adaptPass || !this.lumRT || !this.lum1RT) return null;
    if (!this.expoA || !this.expoB) return null;

    const lu = this.lumPass.uniforms;
    lu.tSrc.value = source.texture;
    (lu.uTexel.value as THREE.Vector2).set(1 / this.width, 1 / this.height);
    this.lumPass.render(renderer, this.lumRT);

    this.lumReducePass.uniforms.tSrc.value = this.lumRT.texture;
    this.lumReducePass.render(renderer, this.lum1RT);

    // Its own flip flag: the TAA history flag does not exist on tiers without
    // TAA, and a stuck ping-pong would make the exposure jump every frame.
    const prev = this.exposureFlip ? this.expoA : this.expoB;
    const next = this.exposureFlip ? this.expoB : this.expoA;
    this.exposureFlip = !this.exposureFlip;
    const au = this.adaptPass.uniforms;
    au.tLum.value = this.lum1RT.texture;
    au.tPrev.value = prev.texture;
    au.uDt.value = Math.min(dt, 1 / 15);
    // Capture mode settles for ~40 fixed frames; adapt fast enough to be fully
    // converged well before the screenshot is taken, and instantly for the
    // first few frames so nothing is ever metered off an empty history.
    au.uRate.value = capture ? 14 : 1.5;
    au.uInstant.value = this.frameIndex <= 2 ? 1 : 0;
    // Key value of 0.42 rather than the textbook 0.18: this is the same +1.5 EV
    // a photographer dials in for a snow scene, and without it every frame
    // meters to mid-grey slush. The clamp band is deliberately narrow so
    // adaptation can shape the frame but never redecorate the authored look.
    au.uKey.value = 0.42;
    au.uMin.value = 0.76 * this.exposure;
    au.uMax.value = 1.3 * this.exposure;
    this.adaptPass.render(renderer, next);
    return next.texture;
  }

  /** Pulls the live atmosphere from SkySystem into every pass that needs it. */
  private syncAtmosphere(): void {
    const sky = this.ctx.services.get('sky') as (SkyService & Partial<AtmosphereProvider>) | undefined;
    if (!sky) return;
    const atmos: AtmosphereState | undefined = sky.atmosphere;
    const sunDir = sky.sunDirection;

    if (atmos) {
      this.sunIrradiance.copy(atmos.sunTransmittance).multiplyScalar(SUN_IRRADIANCE);
      this.ambientIrradiance.copy(atmos.ambientIrradiance);
    }

    // The terrain shadow field is baked for one sun direction; rebake if the
    // time of day actually moved (a rare, deliberate event).
    if (this.field && sunDir.distanceToSquared(this.lastSunDir) > 1e-6) {
      this.lastSunDir.copy(sunDir);
      try {
        this.field.update(sunDir);
      } catch (err) {
        console.warn('[postfx] shadow field update failed', err);
      }
    }

    const weather = this.ctx.services.get('weather');
    const hazeAmount = weather
      ? 0.28 + 0.85 * THREE.MathUtils.clamp((weather as unknown as { visualIntensity?: number }).visualIntensity ?? 0.6, 0, 1.4)
      : 0.6;

    const apply = (u: Record<string, THREE.IUniform> | undefined): void => {
      if (!u) return;
      if (u.uSunDir) (u.uSunDir.value as THREE.Vector3).copy(sunDir);
      if (u.uSunIrradiance) (u.uSunIrradiance.value as THREE.Vector3).copy(this.sunIrradiance);
      if (u.uAmbientIrr) (u.uAmbientIrr.value as THREE.Vector3).copy(this.ambientIrradiance);
      if (u.uTurbidity && atmos) u.uTurbidity.value = atmos.turbidity;
      if (u.uMieG && atmos) u.uMieG.value = atmos.mieG;
      if (u.uFogDensity && atmos) u.uFogDensity.value = atmos.fogDensity;
      if (u.uRegion && this.field) (u.uRegion.value as THREE.Vector4).copy(this.field.region);
      if (u.tField && this.field) u.tField.value = this.field.texture;
    };
    apply(this.compositePass?.uniforms);
    apply(this.volPass?.uniforms);
    if (this.volPass) {
      this.volPass.uniforms.uHazeAmount.value = hazeAmount;
      this.volPass.uniforms.uStrength.value = this.ctx.quality.tier === 'mobile' ? 1.7 : 2.4;
      if (!this.volPass.uniforms.tCloud.value) {
        const cloud = (sky as unknown as { cloudTexture?: THREE.Texture }).cloudTexture;
        if (cloud) this.volPass.uniforms.tCloud.value = cloud;
        this.volPass.uniforms.uCloudAmount.value = cloud ? 0.45 : 0;
      }
    }
    if (this.compositePass) {
      // Beyond this radius *from the shadow volume's centre* the forward shadow
      // map stops covering the world and the deferred terrain shadow takes over.
      // Measuring from the centre rather than from the camera is what stops the
      // two from overlapping (double-darkened shadows) during a cinematic where
      // the camera sits far from the player.
      const skyExt = sky as unknown as { shadowDistance?: number; shadowCenter?: THREE.Vector3 };
      this.compositePass.uniforms.uShadowFade.value = skyExt.shadowDistance ?? 140;
      if (skyExt.shadowCenter) {
        (this.compositePass.uniforms.uShadowCenter.value as THREE.Vector3).copy(skyExt.shadowCenter);
      }
      // Nominal N.L for a mountainside: slopes are typically tilted towards or
      // away from a low sun, so a little above the flat-ground value.
      const nominalNdl = THREE.MathUtils.clamp(sunDir.y * 1.5 + 0.12, 0.25, 0.85);
      const ratio = this.compositePass.uniforms.uShadowRatio.value as THREE.Vector3;
      ratio.set(
        this.ambientIrradiance.x / Math.max(this.ambientIrradiance.x + this.sunIrradiance.x * nominalNdl, 1e-4),
        this.ambientIrradiance.y / Math.max(this.ambientIrradiance.y + this.sunIrradiance.y * nominalNdl, 1e-4),
        this.ambientIrradiance.z / Math.max(this.ambientIrradiance.z + this.sunIrradiance.z * nominalNdl, 1e-4),
      );
    }
    if (this.finalPass && atmos) {
      (this.finalPass.uniforms.uSunTint.value as THREE.Vector3).set(
        atmos.sunColor.r,
        atmos.sunColor.g,
        atmos.sunColor.b,
      );
    }
  }

  dispose(): void {
    this.destroy();
    this.disposePasses();
    this.field?.dispose();
  }
}

/* ================================================================== */
/* Shaders                                                            */
/* ================================================================== */

/**
 * Horizon-based AO. For each of AO_DIRS screen directions it tracks the highest
 * elevation any sample rises above the tangent plane, weighted by a linear range
 * check. The range check is the important part: without it, a distant surface
 * sampled through a silhouette contributes full occlusion and you get the
 * characteristic dark halo around the character.
 */
const AO_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tDepth;
  uniform mat4 uInvProj;
  uniform vec2 uTexel;
  uniform float uRadius;
  uniform float uStrength;
  uniform float uProjScale;
  uniform float uFrame;
  uniform float uCameraFar;
  uniform float uMaxDistance;
  ${GBUFFER_GLSL}

  void main() {
    float d = texture2D(tDepth, vUv).x;
    if (d >= 0.99995) { gl_FragColor = vec4(1.0, 1.0, 0.0, 1.0); return; }

    vec3 p = pfxViewPos(vUv, d, uInvProj);
    // AO is a contact effect. Past a few tens of metres the depth-derived
    // normals are dominated by the terrain's own triangulation at grazing
    // angles, and the "occlusion" it finds is just the mesh tessellation
    // stamping a lattice across the slope. Fade it out instead.
    float distFade = 1.0 - smoothstep(uMaxDistance * 0.55, uMaxDistance, -p.z);
    if (distFade <= 0.01) { gl_FragColor = vec4(1.0, -p.z / uCameraFar, 0.0, 1.0); return; }
    vec3 n = pfxNormalFromDepth(tDepth, vUv, uTexel * 2.0, uInvProj);
    float linear = -p.z / uCameraFar;

    float radiusPx = uRadius * uProjScale / max(-p.z, 0.05);
    // Clamp: a close-up would otherwise sample a quarter of the screen per pixel.
    radiusPx = min(radiusPx, 150.0);
    if (radiusPx < 1.2) { gl_FragColor = vec4(1.0, linear, 0.0, 1.0); return; }

    float rot = pfxIGN(gl_FragCoord.xy, uFrame) * 6.2831853;
    float occ = 0.0;
    for (int di = 0; di < AO_DIRS; di++) {
      float a = rot + float(di) * (6.2831853 / float(AO_DIRS));
      vec2 dir = vec2(cos(a), sin(a));
      float best = 0.0;
      for (int s = 0; s < AO_STEPS; s++) {
        float t = (float(s) + 0.62) / float(AO_STEPS);
        vec2 suv = vUv + dir * (t * radiusPx) * uTexel;
        if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) continue;
        float sd = texture2D(tDepth, suv).x;
        if (sd >= 0.99995) continue;
        vec3 q = pfxViewPos(suv, sd, uInvProj);
        vec3 v = q - p;
        float len = length(v);
        if (len < 1e-4) continue;
        float h = dot(v, n) / len;
        float falloff = 1.0 - clamp(len / uRadius, 0.0, 1.0);
        best = max(best, h * falloff);
      }
      occ += clamp(best, 0.0, 1.0);
    }
    occ /= float(AO_DIRS);
    float ao = clamp(1.0 - occ * uStrength * distFade, 0.0, 1.0);
    gl_FragColor = vec4(ao, linear, 0.0, 1.0);
  }
`;

/** Depth-aware 3x3 blur: smooths the AO noise without bleeding across edges. */
const AO_BLUR_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tAO;
  uniform vec2 uTexel;
  void main() {
    vec2 c = texture2D(tAO, vUv).rg;
    float sum = 0.0;
    float wsum = 0.0;
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        vec2 s = texture2D(tAO, vUv + vec2(float(x), float(y)) * uTexel).rg;
        float w = exp(-abs(s.g - c.g) * 90.0);
        sum += s.r * w;
        wsum += w;
      }
    }
    gl_FragColor = vec4(sum / max(wsum, 1e-4), c.g, 0.0, 1.0);
  }
`;

/**
 * Volumetric sun shafts. Marches the view ray in world space and asks the
 * terrain shadow field whether each sample can see the sun, so the shafts are
 * genuinely cut by the ridge line rather than being a screen-space radial blur
 * (which cannot produce a shaft whose source is off-screen, and which smears
 * across the character).
 *
 * The scattering medium is deliberately two-part: thin high-altitude aerosol
 * plus a thick layer of blowing snow hugging the terrain. At 3.6 km the air
 * alone scatters almost nothing — it is the spindrift that makes the light
 * visible, which is also true on a real mountain.
 */
const VOLUMETRIC_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tDepth;
  uniform sampler2D tField;
  uniform sampler2D tCloud;
  uniform vec4 uRegion;
  uniform mat4 uInvProj;
  uniform mat4 uCamWorld;
  uniform vec3 uCamPos;
  uniform vec3 uSunDir;
  uniform float uTurbidity;
  uniform float uMieG;
  uniform float uFrame;
  uniform float uTime;
  uniform float uMaxDist;
  uniform float uStrength;
  uniform float uHazeHeight;
  uniform float uHazeAmount;
  uniform float uCloudY;
  uniform float uCloudAmount;
  uniform float uHasField;
  ${GBUFFER_GLSL}
  ${ATMOSPHERE_GLSL}
  ${TERRAIN_FIELD_GLSL}

  void main() {
    float d = texture2D(tDepth, vUv).x;
    vec3 vp = pfxViewPos(vUv, min(d, 0.999), uInvProj);
    vec3 wp = (uCamWorld * vec4(vp, 1.0)).xyz;
    vec3 ray = wp - uCamPos;
    float dist = length(ray);
    vec3 dir = dist > 1e-4 ? ray / dist : vec3(0.0, 0.0, -1.0);
    if (d >= 0.99995) dist = uMaxDist;
    dist = min(dist, uMaxDist);

    float mu = dot(dir, uSunDir);
    float jitter = pfxIGN(gl_FragCoord.xy, uFrame);
    float stepLen = dist / float(VOL_STEPS);
    float acc = 0.0;
    float od = 0.0;

    for (int i = 0; i < VOL_STEPS; i++) {
      float t = (float(i) + jitter) * stepLen;
      vec3 p = uCamPos + dir * t;

      float vis = 1.0;
      float terrainH = -9000.0;
      if (uHasField > 0.5) {
        vec2 field = pfxTerrainField(tField, uRegion, p.xz);
        // Penumbra widens a little with distance to hide the field's own
        // resolution, but stays tight enough that shafts keep their shape —
        // too much softening and the god rays become a formless glow.
        vis = smoothstep(-1.0 - t * 0.012, 1.0 + t * 0.012, p.y - (field.g + field.r));
        terrainH = field.g;
      }
      if (uCloudAmount > 0.001) {
        // Project the sample up the sun ray onto a virtual high cloud layer.
        vec2 cuv = (p.xz + uSunDir.xz * ((uCloudY - p.y) / max(uSunDir.y, 0.15))) * 0.00042;
        cuv += vec2(uTime * 0.0009, uTime * 0.0004);
        vis *= 1.0 - uCloudAmount * smoothstep(0.42, 0.78, texture2D(tCloud, cuv).b);
      }

      float haze = uHazeAmount * exp(-max(p.y - terrainH, 0.0) / uHazeHeight);
      float air = exp(-amAltitude(p.y) / AM_H_M);
      float density = air + haze;
      float trans = exp(-od * AM_BETA_M * uTurbidity * 1.1);
      acc += vis * density * stepLen * trans;
      od += density * stepLen * AM_UNIT_TO_M;
    }

    vec3 tSun = amSunTransmittance(uSunDir, amAltitude(uCamPos.y), uTurbidity);
    float k = AM_BETA_M * uTurbidity * amPhaseM(mu, uMieG) * AM_UNIT_TO_M * uStrength;
    vec3 col = AM_SUN_IRR * tSun * (k * acc) * step(0.0, uSunDir.y);
    gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
  }
`;

const COMPOSITE_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tScene;
  uniform sampler2D tDepth;
  uniform sampler2D tAO;
  uniform sampler2D tVol;
  uniform sampler2D tField;
  uniform vec4 uRegion;
  uniform mat4 uInvProj;
  uniform mat4 uCamWorld;
  uniform vec3 uCamPos;
  uniform vec3 uSunDir;
  uniform vec3 uSunIrradiance;
  uniform vec3 uAmbientIrr;
  uniform vec2 uTexel;
  uniform float uTurbidity;
  uniform float uMieG;
  uniform float uFogDensity;
  uniform float uAOStrength;
  uniform float uShadowFade;
  uniform vec3 uShadowCenter;
  uniform vec3 uShadowRatio;
  uniform float uHasAO;
  uniform float uHasVol;
  uniform float uHasField;
  ${GBUFFER_GLSL}
  ${ATMOSPHERE_GLSL}
  ${TERRAIN_FIELD_GLSL}

  void main() {
    vec4 s = texture2D(tScene, vUv);
    // alpha == 1: ordinary geometry. alpha < 1: a pixel that snow or cloud has
    // already fogged for itself, so scale the deferred scattering down by it.
    float mask = clamp(s.a, 0.0, 1.0);
    vec3 col = max(s.rgb, vec3(0.0));
    float d = texture2D(tDepth, vUv).x;

    if (d < 0.99995) {
      vec3 vp = pfxViewPos(vUv, d, uInvProj);
      vec3 wp = (uCamWorld * vec4(vp, 1.0)).xyz;
      vec3 delta = wp - uCamPos;
      float dist = length(delta);
      vec3 dir = dist > 1e-4 ? delta / dist : vec3(0.0, 0.0, -1.0);

      if (uHasAO > 0.5) {
        // The normal is reconstructed only here: it is five extra depth fetches
        // and an unprojection each, and the only consumer is the ambient share.
        vec3 nView = pfxNormalFromDepth(tDepth, vUv, uTexel, uInvProj);
        // mat3(mat4) truncation is not portable in GLSL ES 1.00; build it explicitly.
        mat3 camRot = mat3(uCamWorld[0].xyz, uCamWorld[1].xyz, uCamWorld[2].xyz);
        vec3 nWorld = normalize(camRot * nView);
        float ndl = max(dot(nWorld, uSunDir), 0.0);
        // How much of this pixel's light is ambient rather than direct sun. AO is
        // only allowed to remove that share, which is what keeps it from eating a
        // sunlit slope and turning snow grey.
        float ambL = pfxLuma(uAmbientIrr);
        float ambShare = ambL / max(ambL + pfxLuma(uSunIrradiance) * ndl, 1e-4);
        float ao = texture2D(tAO, vUv).r;
        col *= mix(1.0, ao, clamp(uAOStrength * ambShare, 0.0, 1.0) * mask);
      }

      if (uHasField > 0.5) {
        // Distant shadowing. The forward shadow map only covers the near field;
        // past that the terrain field takes over. Removing the sun is a per
        // channel ratio of ambient to total irradiance, which is albedo
        // independent for a diffuse surface — so it works without knowing
        // anything about the material.
        //
        // The ratio uses a *constant* nominal N.L rather than the per-pixel
        // reconstructed normal. Depth-derived normals are geometric, so on a
        // distant slope they follow the terrain's triangulation exactly and
        // stamp a lattice of the mesh across the shadow. At these distances the
        // haze dominates anyway, so a smooth approximation beats an accurate
        // faceted one.
        float w = smoothstep(uShadowFade * 0.7, uShadowFade * 1.05, distance(wp, uShadowCenter)) * mask;
        if (w > 0.002) {
          float lit = pfxSurfaceSunVisibility(tField, uRegion, wp.xz, 1.2);
          col *= mix(vec3(1.0), mix(uShadowRatio, vec3(1.0), lit), w);
        }
      }

      vec3 ins, tr;
      amAerial(uCamPos.y, dir.y, dist, dir, uSunDir, uTurbidity, uMieG, uFogDensity, ins, tr);
      col = mix(col, col * tr + ins, mask);
    }

    if (uHasVol > 0.5) col += texture2D(tVol, vUv).rgb;

    gl_FragColor = vec4(col, mask);
  }
`;

const TAA_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tCurrent;
  uniform sampler2D tHistory;
  uniform sampler2D tDepth;
  uniform mat4 uInvProj;
  uniform mat4 uCamWorld;
  uniform mat4 uPrevVP;
  uniform vec2 uTexel;
  uniform vec2 uResolution;
  uniform float uFeedback;
  uniform float uReset;
  ${GBUFFER_GLSL}
  ${CATMULL_GLSL}

  // Resolve in a reversible tonemapped space: blending HDR values directly lets
  // one very bright sample dominate the history and smear as a comet tail.
  vec3 tm(vec3 c) { return c / (1.0 + pfxLuma(c)); }
  vec3 itm(vec3 c) { return c / max(1.0 - pfxLuma(c), 1e-4); }

  void main() {
    vec4 cur = texture2D(tCurrent, vUv);
    if (uReset > 0.5) { gl_FragColor = cur; return; }

    float d = texture2D(tDepth, vUv).x;
    vec3 vp = pfxViewPos(vUv, d, uInvProj);
    vec4 wp = uCamWorld * vec4(vp, 1.0);
    vec4 pc = uPrevVP * wp;
    if (pc.w <= 0.0) { gl_FragColor = cur; return; }
    vec2 prevUv = (pc.xy / pc.w) * 0.5 + 0.5;
    if (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) {
      gl_FragColor = cur;
      return;
    }

    vec3 m1 = vec3(0.0);
    vec3 m2 = vec3(0.0);
    vec3 mn = vec3(1e9);
    vec3 mx = vec3(-1e9);
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        vec3 c = tm(texture2D(tCurrent, vUv + vec2(float(x), float(y)) * uTexel).rgb);
        m1 += c;
        m2 += c * c;
        mn = min(mn, c);
        mx = max(mx, c);
      }
    }
    m1 /= 9.0;
    m2 /= 9.0;
    vec3 sigma = sqrt(max(m2 - m1 * m1, vec3(0.0)));
    // Variance clipping (Salvi) intersected with the hard min/max: this is what
    // removes ghosting without the shimmer a pure min/max clamp leaves behind.
    vec3 lo = max(mn, m1 - sigma * 1.25);
    vec3 hi = min(mx, m1 + sigma * 1.25);

    vec3 hist = tm(pfxCatmullRom(tHistory, prevUv, uResolution, uTexel).rgb);
    hist = clamp(hist, lo, hi);

    float velPx = length((prevUv - vUv) * uResolution);
    float feedback = uFeedback;
    // Trust history less where snow and cloud live (alpha < 1) and where the
    // reprojection is moving fast — both are where ghosting would show.
    feedback *= mix(0.5, 1.0, clamp(cur.a, 0.0, 1.0));
    feedback *= 1.0 - clamp(velPx * 0.05, 0.0, 0.35);

    vec3 outc = itm(mix(tm(cur.rgb), hist, feedback));
    gl_FragColor = vec4(max(outc, vec3(0.0)), cur.a);
  }
`;

const DOF_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tColor;
  uniform vec2 uTexel;
  uniform sampler2D tDepth;
  uniform float uNear;
  uniform float uFar;
  uniform float uFocus;
  uniform float uScale;
  uniform float uMaxCoc;
  uniform float uFrame;
  ${GBUFFER_GLSL}

  /** Signed circle of confusion in pixels; negative in front of the focal plane.
   *  Uses the analytic depth linearisation rather than a full unprojection: this
   *  runs once per tap, and a mat4 multiply per tap is not worth an exact ray. */
  float coc(vec2 uv) {
    float d = texture2D(tDepth, uv).x;
    float z = d >= 0.99995 ? 1e5 : pfxViewZ(d, uNear, uFar);
    float c = (1.0 / max(uFocus, 0.1) - 1.0 / max(z, 0.05)) * uScale;
    return clamp(c, -uMaxCoc, uMaxCoc);
  }

  void main() {
    vec3 center = texture2D(tColor, vUv).rgb;
    float c0 = coc(vUv);
    float r = abs(c0);
    // Gameplay readability first: anything under a pixel of blur is left alone.
    if (r < 0.8) { gl_FragColor = vec4(center, 1.0); return; }

    float rot = pfxIGN(gl_FragCoord.xy, uFrame) * 6.2831853;
    vec3 sum = center;
    float wsum = 1.0;
    for (int i = 0; i < TAPS; i++) {
      // Golden-angle spiral: an even disc for very few taps, which reads as a
      // round bokeh rather than the cross a separable blur produces.
      float a = rot + float(i) * 2.39996323;
      float rr = sqrt((float(i) + 0.5) / float(TAPS));
      vec2 o = vec2(cos(a), sin(a)) * (rr * r);
      vec2 suv = vUv + o * uTexel;
      vec3 c = texture2D(tColor, suv).rgb;
      // Only accept a sample whose own circle of confusion actually reaches
      // this pixel, otherwise a sharp foreground bleeds outwards.
      float tc = abs(coc(suv));
      float w = smoothstep(rr * r - 1.2, rr * r + 0.6, tc);
      sum += c * w;
      wsum += w;
    }
    gl_FragColor = vec4(sum / max(wsum, 1e-4), 1.0);
  }
`;

const MOTION_BLUR_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tColor;
  uniform sampler2D tDepth;
  uniform mat4 uInvProj;
  uniform mat4 uCamWorld;
  uniform mat4 uPrevVP;
  uniform vec2 uResolution;
  uniform float uMaxPixels;
  uniform float uShutter;
  uniform float uFrame;
  ${GBUFFER_GLSL}

  void main() {
    vec3 center = texture2D(tColor, vUv).rgb;
    float d = texture2D(tDepth, vUv).x;
    vec3 vp = pfxViewPos(vUv, d, uInvProj);
    vec4 wp = uCamWorld * vec4(vp, 1.0);
    vec4 pc = uPrevVP * wp;
    if (pc.w <= 0.0) { gl_FragColor = vec4(center, 1.0); return; }
    vec2 prevUv = (pc.xy / pc.w) * 0.5 + 0.5;

    vec2 vel = (vUv - prevUv) * uShutter;
    float lenPx = length(vel * uResolution);
    // Static camera (and the whole of capture mode) exits here for free.
    if (lenPx < 0.75) { gl_FragColor = vec4(center, 1.0); return; }
    vel *= min(1.0, uMaxPixels / lenPx);

    const int TAPS = 7;
    float jitter = pfxIGN(gl_FragCoord.xy, uFrame) - 0.5;
    vec3 sum = vec3(0.0);
    for (int i = 0; i < TAPS; i++) {
      float t = (float(i) + 0.5 + jitter) / float(TAPS) - 0.5;
      sum += texture2D(tColor, clamp(vUv - vel * t, vec2(0.0), vec2(1.0))).rgb;
    }
    gl_FragColor = vec4(sum / float(TAPS), 1.0);
  }
`;

const LUM_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tSrc;
  uniform vec2 uTexel;
  ${GBUFFER_GLSL}
  void main() {
    // 4 bilinear taps spread over the footprint of this output pixel.
    vec2 o = uTexel * 6.0;
    vec3 c = texture2D(tSrc, vUv + vec2(-o.x, -o.y)).rgb;
    c += texture2D(tSrc, vUv + vec2(o.x, -o.y)).rgb;
    c += texture2D(tSrc, vUv + vec2(-o.x, o.y)).rgb;
    c += texture2D(tSrc, vUv + vec2(o.x, o.y)).rgb;
    float l = pfxLuma(max(c * 0.25, vec3(0.0)));
    gl_FragColor = vec4(log(max(l, 1e-4)), 0.0, 0.0, 1.0);
  }
`;

const LUM_REDUCE_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tSrc;
  void main() {
    float sum = 0.0;
    float wsum = 0.0;
    for (int y = 0; y < 8; y++) {
      for (int x = 0; x < 8; x++) {
        vec2 uv = (vec2(float(x), float(y)) + 0.5) / 8.0;
        vec2 c = uv - 0.5;
        // Centre-weighted metering, with the top of the frame pulled down: the
        // sky is a huge bright region the player is not looking at, and letting
        // it drive the meter is exactly how snow scenes end up grey.
        float w = mix(0.35, 1.0, exp(-3.0 * dot(c, c)));
        w *= mix(1.0, 0.5, smoothstep(0.55, 1.0, uv.y));
        sum += texture2D(tSrc, uv).r * w;
        wsum += w;
      }
    }
    gl_FragColor = vec4(sum / max(wsum, 1e-4), 0.0, 0.0, 1.0);
  }
`;

const ADAPT_FRAG = /* glsl */ `
  precision highp float;
  uniform sampler2D tLum;
  uniform sampler2D tPrev;
  uniform float uKey;
  uniform float uMin;
  uniform float uMax;
  uniform float uRate;
  uniform float uDt;
  uniform float uInstant;
  void main() {
    float avg = exp(texture2D(tLum, vec2(0.5)).r);
    float target = clamp(uKey / max(avg, 1e-4), uMin, uMax);
    float prev = texture2D(tPrev, vec2(0.5)).r;
    // Rejects the cleared-to-zero first frame and any NaN that ever creeps in;
    // a bad exposure value would black out the entire game.
    bool bad = !(prev > uMin * 0.4 && prev < uMax * 2.5);
    if (bad || uInstant > 0.5) prev = target;
    float e = prev + (target - prev) * (1.0 - exp(-uRate * uDt));
    gl_FragColor = vec4(clamp(e, uMin, uMax), 0.0, 0.0, 1.0);
  }
`;

const FINAL_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tColor;
  uniform sampler2D tBloom;
  uniform sampler2D tExposure;
  uniform vec2 uTexel;
  uniform float uBloom;
  uniform float uHasBloom;
  uniform float uFlash;
  uniform vec3 uFlashColor;
  uniform float uImpulse;
  uniform float uVignette;
  uniform float uGrain;
  uniform float uCA;
  uniform float uSaturation;
  uniform float uContrast;
  uniform vec3 uShadowTint;
  uniform vec3 uHighlightTint;
  uniform vec2 uSunScreen;
  uniform float uSunVisible;
  uniform vec3 uSunTint;
  uniform float uFrame;
  ${GBUFFER_GLSL}
  ${ACES_GLSL}

  /** Lateral chromatic aberration: grows with the square of the radius, like a
   *  real lens. Red is pushed out, blue pulled in. */
  vec3 sampleScene(vec2 uv) {
    vec2 c = uv - 0.5;
    vec2 off = c * dot(c, c) * uCA;
    float r = texture2D(tColor, clamp(uv + off, vec2(0.0), vec2(1.0))).r;
    vec3 g = texture2D(tColor, uv).rgb;
    float b = texture2D(tColor, clamp(uv - off, vec2(0.0), vec2(1.0))).b;
    return vec3(r, g.g, b);
  }

  void main() {
    vec2 uv = vUv;
    vec3 col;
    if (uImpulse > 0.002) {
      // Radial blur towards the centre: sells an impact far better than a flash.
      vec2 dir = uv - 0.5;
      col = vec3(0.0);
      for (int i = 0; i < 5; i++) {
        float t = float(i) / 4.0;
        col += sampleScene(clamp(uv - dir * t * 0.05 * uImpulse, vec2(0.0), vec2(1.0)));
      }
      col /= 5.0;
    } else {
      col = sampleScene(uv);
    }

    float exposure = texture2D(tExposure, vec2(0.5)).r;
    col = max(col, vec3(0.0)) * max(exposure, 1e-3);

    if (uHasBloom > 0.5) col += max(texture2D(tBloom, uv).rgb, vec3(0.0)) * uBloom;

    // Veiling glare around the sun: a lens flooded with light lifts the whole
    // region slightly. Cheap, and it makes the backlit shot feel photographic.
    if (uSunVisible > 0.5) {
      float sd = length((uv - uSunScreen) * vec2(uTexel.y / uTexel.x, 1.0));
      col += uSunTint * exp(-sd * 5.0) * 0.055;
    }

    col = pfxACES(col);

    // --- display-referred grade ---
    float l = pfxLuma(col);
    col = mix(vec3(l), col, uSaturation);
    // Contrast as an S-curve rather than a multiply about 0.5. A pivot multiply
    // drives anything under ~4% straight to absolute black, which turned dark
    // rock and the character's coat into featureless holes.
    col = clamp(col, 0.0, 1.0);
    col = mix(col, col * col * (3.0 - 2.0 * col), uContrast);
    // Cool shadows / warm highlights: the alpine split-tone.
    col *= mix(uShadowTint, uHighlightTint, smoothstep(0.12, 0.88, l));

    vec2 v = (uv - 0.5) * vec2(1.0, 1.0);
    float vig = 1.0 - dot(v, v) * uVignette;
    col *= clamp(vig, 0.0, 1.0);

    col += uFlashColor * uFlash;

    col = pfxLinearToSRGB(clamp(col, 0.0, 1.0));

    // Grain and dither are applied *after* the sRGB encode, in display space.
    // Added before it, a fixed linear amplitude becomes ~13x larger after the
    // encode's near-black slope, and a dark surface breaks out in a coarse
    // checkerboard instead of film grain.
    float n = pfxIGN(gl_FragCoord.xy, uFrame) - 0.5;
    float shadowWeight = 1.0 - smoothstep(0.45, 1.0, dot(col, vec3(0.333)));
    col += n * uGrain * shadowWeight;

    // Ordered dither: 8-bit sky gradients band badly and this is the cheapest
    // fix that does not soften the image.
    float dither = pfxIGN(gl_FragCoord.xy + 13.7, uFrame) - 0.5;
    col += dither / 255.0;

    gl_FragColor = vec4(col, 1.0);
  }
`;
