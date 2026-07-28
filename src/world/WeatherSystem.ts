import * as THREE from 'three';
import { Simplex, clamp, damp, mulberry32, saturate } from '../core/noise';
import type { GameContext, QualitySettings, SkyService, System, WeatherService } from '../core/types';
import { ATMOSPHERE_GLSL, SUN_IRRADIANCE } from './sky/atmosphere';
import type { AtmosphereProvider } from './sky/atmosphere';
import { configureAtmosphericBlend } from './sky/clouds';

/**
 * WEATHER
 * =======
 * Two instanced-quad systems, both integrated on the GPU:
 *
 *   1. SNOWFALL — three depth layers in a single draw call. Positions are a pure
 *      function of (seed, time) evaluated in the vertex shader and wrapped
 *      modulo a box that follows the camera, so there is no per-frame CPU work
 *      and the volume is effectively infinite. Quads are billboarded and
 *      stretched along their own velocity, which is what makes falling snow read
 *      as streaks of motion instead of a field of dots.
 *
 *   2. PUFFS — a CPU-spawned, GPU-integrated pool used for three things that are
 *      the same effect with different parameters: footfall/landing bursts,
 *      spindrift torn off the ridges, and the ground blizzard haze.
 *
 * Both are lit by the real sun (with a strong forward-scattering lobe, so flakes
 * blaze when the camera looks towards the sun) and both apply the same aerial
 * perspective the rest of the frame gets. They also mark themselves in the
 * destination alpha so the deferred fog in PostFX does not fog them twice.
 */
export class WeatherSystem implements System, WeatherService {
  readonly name = 'weather';
  readonly order = 40;

  readonly windDirection = new THREE.Vector3(0.78, 0, 0.28).normalize();
  windStrength = 0.55;

  private ctx!: GameContext;
  private snow?: THREE.Mesh;
  private puffs?: THREE.Mesh;
  private snowUniforms!: Record<string, THREE.IUniform>;
  private puffUniforms!: Record<string, THREE.IUniform>;
  private intensity = 0.62;
  private noise = new Simplex(90210);
  private baseWindAngle = Math.atan2(0.28, 0.78);

  /* puff pool bookkeeping ----------------------------------------- */
  private puffCount = 0;
  private puffCursor = 0;
  private puffOrigin?: THREE.InstancedBufferAttribute;
  private puffVel?: THREE.InstancedBufferAttribute;
  /** x = spawn time, y = life, z = size, w = kind (0 burst, 1 drift, 2 haze) */
  private puffParams?: THREE.InstancedBufferAttribute;
  /** Instances reserved for continuously respawning ambient effects. */
  private ambientPuffs = 0;
  private ridgeAnchors: THREE.Vector3[] = [];
  private ridgeCursor = 0;
  private nextDrift = 0;
  private primed = false;

  /* --------------------------------------------------------------- */

  init(ctx: GameContext): void {
    this.ctx = ctx;
    this.build(ctx);
    ctx.services.set('weather', this);

    ctx.events.on('player:land', ({ impact }) => {
      const player = ctx.services.get('player');
      if (player) this.burst(player.position, 0.4 + impact);
    });
  }

  private build(ctx: GameContext): void {
    const count = Math.max(200, Math.floor(ctx.quality.snowParticles));
    this.snowUniforms = {
      uTime: { value: 0 },
      uCamPos: { value: new THREE.Vector3() },
      uWind: { value: new THREE.Vector2(1, 0.2) },
      uWindStrength: { value: 0.55 },
      uIntensity: { value: 1 },
      uSunDir: { value: new THREE.Vector3(0, 0.32, 1).normalize() },
      uSunIrradiance: { value: new THREE.Vector3(3, 2.8, 2.4) },
      uAmbient: { value: new THREE.Vector3(0.5, 0.55, 0.7) },
      uTurbidity: { value: 2 },
      uMieG: { value: 0.76 },
      uFogDensity: { value: 1 },
      uResolution: { value: new THREE.Vector2(1280, 720) },
      uProjScale: { value: 600 },
      // Per-layer: box extent, fall speed, quad size. Near layer is large and
      // fast, far layers are small and slow, which is what builds parallax.
      // Boxes are small on purpose: particle *density* is count / volume, and a
      // generous box spreads a few thousand flakes so thinly that the snowfall
      // becomes invisible. Each layer covers only the shell it is meant to.
      uLayerBox: { value: new THREE.Vector3(24, 78, 240) },
      uLayerFall: { value: new THREE.Vector3(3.4, 2.5, 1.7) },
      uLayerSize: { value: new THREE.Vector3(0.075, 0.17, 0.44) },
      uLayerAlpha: { value: new THREE.Vector3(0.9, 0.62, 0.34) },
    };

    this.snow = new THREE.Mesh(this.buildSnowGeometry(count), this.buildSnowMaterial());
    this.snow.frustumCulled = false;
    this.snow.renderOrder = 20;
    this.snow.name = 'snowfall';
    ctx.scene.add(this.snow);

    /* --- puffs -------------------------------------------------- */
    const puffCap = ctx.quality.tier === 'mobile' ? 190 : 420;
    this.puffUniforms = {
      uTime: { value: 0 },
      uGravity: { value: -3.2 },
      uSunDir: { value: new THREE.Vector3(0, 0.32, 1).normalize() },
      uSunIrradiance: { value: new THREE.Vector3(3, 2.8, 2.4) },
      uAmbient: { value: new THREE.Vector3(0.5, 0.55, 0.7) },
      uTurbidity: { value: 2 },
      uMieG: { value: 0.76 },
      uFogDensity: { value: 1 },
      uWind: { value: new THREE.Vector2(1, 0.2) },
      uWindStrength: { value: 0.55 },
      uResolution: { value: new THREE.Vector2(1280, 720) },
      uProjScale: { value: 600 },
    };
    this.puffs = new THREE.Mesh(this.buildPuffGeometry(puffCap), this.buildPuffMaterial());
    this.puffs.frustumCulled = false;
    this.puffs.renderOrder = 18;
    this.puffs.name = 'snow-puffs';
    ctx.scene.add(this.puffs);

    this.collectRidgeAnchors(ctx);
  }

  /* --------------------------------------------------------------- */
  /* Geometry                                                        */
  /* --------------------------------------------------------------- */

  private static quadGeometry(): THREE.InstancedBufferGeometry {
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3),
    );
    geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    return geo;
  }

  private buildSnowGeometry(count: number): THREE.InstancedBufferGeometry {
    const geo = WeatherSystem.quadGeometry();
    const seeds = new Float32Array(count * 3);
    const layers = new Float32Array(count);
    const rands = new Float32Array(count);
    // Seeded, so the snow field is byte-identical between runs — the capture
    // harness compares frames and cannot tolerate a random particle field.
    const rand = mulberry32(1337);
    for (let i = 0; i < count; i++) {
      seeds[i * 3] = rand();
      seeds[i * 3 + 1] = rand();
      seeds[i * 3 + 2] = rand();
      // 28 / 34 / 38 split: more distant flakes than near ones, because the far
      // layers cover vastly more volume.
      const r = rand();
      layers[i] = r < 0.28 ? 0 : r < 0.62 ? 1 : 2;
      rands[i] = rand();
    }
    geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 3));
    geo.setAttribute('aLayer', new THREE.InstancedBufferAttribute(layers, 1));
    geo.setAttribute('aRand', new THREE.InstancedBufferAttribute(rands, 1));
    geo.instanceCount = count;
    return geo;
  }

  private buildPuffGeometry(cap: number): THREE.InstancedBufferGeometry {
    const geo = WeatherSystem.quadGeometry();
    const origin = new Float32Array(cap * 3);
    const vel = new Float32Array(cap * 3);
    const params = new Float32Array(cap * 4);
    for (let i = 0; i < cap; i++) {
      // Spawn time far in the past => dead until claimed.
      params[i * 4] = -1000;
      params[i * 4 + 1] = 1;
      params[i * 4 + 2] = 0.5;
    }
    this.puffOrigin = new THREE.InstancedBufferAttribute(origin, 3);
    this.puffVel = new THREE.InstancedBufferAttribute(vel, 3);
    this.puffParams = new THREE.InstancedBufferAttribute(params, 4);
    this.puffOrigin.setUsage(THREE.DynamicDrawUsage);
    this.puffVel.setUsage(THREE.DynamicDrawUsage);
    this.puffParams.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aOrigin', this.puffOrigin);
    geo.setAttribute('aVel', this.puffVel);
    geo.setAttribute('aParams', this.puffParams);
    geo.instanceCount = cap;
    this.puffCount = cap;
    this.ambientPuffs = Math.floor(cap * 0.55);
    this.puffCursor = this.ambientPuffs;
    return geo;
  }

  /**
   * Ridge anchors for spindrift: high, wind-exposed, steep places. Sampled once
   * from the terrain service, so the plumes stay where the wind would actually
   * tear snow off a crest.
   */
  private collectRidgeAnchors(ctx: GameContext): void {
    this.ridgeAnchors.length = 0;
    const terrain = ctx.services.get('terrain');
    if (!terrain) return;
    const b = terrain.bounds;
    const n = new THREE.Vector3();
    const rand = mulberry32(4242);
    let tries = 0;
    while (this.ridgeAnchors.length < 60 && tries < 2400) {
      tries++;
      const x = b.minX + rand() * (b.maxX - b.minX);
      const z = b.minZ + rand() * (b.maxZ - b.minZ);
      const h = terrain.height(x, z);
      terrain.normal(x, z, n);
      // Crests only: high ground with a real slope on it.
      if (h < 45 || n.y > 0.86) continue;
      this.ridgeAnchors.push(new THREE.Vector3(x, h + 1.2, z));
    }
  }

  /* --------------------------------------------------------------- */
  /* Materials                                                       */
  /* --------------------------------------------------------------- */

  private buildSnowMaterial(): THREE.ShaderMaterial {
    const mat = new THREE.ShaderMaterial({
      uniforms: this.snowUniforms,
      vertexShader: SNOW_VERT,
      fragmentShader: PARTICLE_FRAG,
    });
    configureAtmosphericBlend(mat);
    // Billboards are assembled in view space, so their winding depends on the
    // projection; double-siding removes any chance of the whole field culling.
    mat.side = THREE.DoubleSide;
    return mat;
  }

  private buildPuffMaterial(): THREE.ShaderMaterial {
    const mat = new THREE.ShaderMaterial({
      uniforms: this.puffUniforms,
      vertexShader: PUFF_VERT,
      fragmentShader: PARTICLE_FRAG,
    });
    configureAtmosphericBlend(mat);
    mat.side = THREE.DoubleSide;
    return mat;
  }

  /* --------------------------------------------------------------- */
  /* Service API                                                     */
  /* --------------------------------------------------------------- */

  setIntensity(v: number): void {
    this.intensity = clamp(v, 0, 1.4);
  }

  /** Read by PostFX to scale the blowing-snow density in the volumetrics. */
  get visualIntensity(): number {
    return this.intensity;
  }

  /**
   * A puff of spray. Called by the player controller on landing and by the
   * footstep events; also used internally for spindrift and ground haze.
   */
  burst(at: THREE.Vector3, amount: number): void {
    if (!this.puffParams || !this.puffOrigin || !this.puffVel) return;
    const a = saturate(amount / 2);
    const n = Math.max(3, Math.round(4 + a * 14));
    const t = this.ctx.time.elapsed;
    for (let i = 0; i < n; i++) {
      // Ring buffer over the non-ambient portion of the pool.
      const idx = this.ambientPuffs + (this.puffCursor++ % Math.max(1, this.puffCount - this.ambientPuffs));
      const ang = (i / n) * Math.PI * 2 + t * 3.1;
      const speed = 0.9 + a * 2.6 + (i % 3) * 0.35;
      const up = 0.7 + a * 2.4;
      this.puffOrigin.setXYZ(idx, at.x, at.y + 0.12, at.z);
      this.puffVel.setXYZ(idx, Math.cos(ang) * speed, up, Math.sin(ang) * speed);
      this.puffParams.setXYZW(idx, t, 0.55 + a * 0.5, 0.22 + a * 0.4, 0);
    }
    this.puffOrigin.needsUpdate = true;
    this.puffVel.needsUpdate = true;
    this.puffParams.needsUpdate = true;
  }

  /* --------------------------------------------------------------- */
  /* Frame                                                           */
  /* --------------------------------------------------------------- */

  update(dt: number, ctx: GameContext): void {
    const t = ctx.time.elapsed;

    /* --- wind ------------------------------------------------- */
    // Gusts: a slow noise on strength plus a slower wander on direction. Audio
    // and the flag cloth both read these, so they have to be smooth.
    const gust = this.noise.noise2D(t * 0.11, 3.7) * 0.5 + 0.5;
    const swirl = this.noise.noise2D(t * 0.05, 11.3);
    const target = 0.32 + gust * 0.72 * (0.55 + this.intensity * 0.6);
    this.windStrength = damp(this.windStrength, target, 1.4, dt);
    const angle = this.baseWindAngle + swirl * 0.5;
    this.windDirection.set(Math.cos(angle), 0, Math.sin(angle)).normalize();

    /* --- uniforms --------------------------------------------- */
    const su = this.snowUniforms;
    su.uTime.value = t;
    (su.uCamPos.value as THREE.Vector3).copy(ctx.camera.position);
    (su.uWind.value as THREE.Vector2).set(this.windDirection.x, this.windDirection.z);
    su.uWindStrength.value = this.windStrength;
    su.uIntensity.value = saturate(this.intensity / 1.1);
    su.uProjScale.value = (0.5 * ctx.size.height) / Math.tan(THREE.MathUtils.degToRad(ctx.camera.fov * 0.5));
    (su.uResolution.value as THREE.Vector2).set(ctx.size.width, ctx.size.height);

    const pu = this.puffUniforms;
    pu.uTime.value = t;
    (pu.uWind.value as THREE.Vector2).set(this.windDirection.x, this.windDirection.z);
    pu.uWindStrength.value = this.windStrength;
    (pu.uResolution.value as THREE.Vector2).copy(su.uResolution.value as THREE.Vector2);
    pu.uProjScale.value = su.uProjScale.value;

    this.syncAtmosphere(ctx);
    this.spawnAmbient(ctx, t);
  }

  /** Pulls sun/ambient/haze from SkySystem so particles sit in the same light. */
  private syncAtmosphere(ctx: GameContext): void {
    const sky = ctx.services.get('sky') as (SkyService & Partial<AtmosphereProvider>) | undefined;
    if (!sky) return;
    const a = sky.atmosphere;
    for (const u of [this.snowUniforms, this.puffUniforms]) {
      (u.uSunDir.value as THREE.Vector3).copy(sky.sunDirection);
      if (a) {
        (u.uSunIrradiance.value as THREE.Vector3).copy(a.sunTransmittance).multiplyScalar(SUN_IRRADIANCE);
        (u.uAmbient.value as THREE.Vector3).copy(a.ambientIrradiance);
        u.uTurbidity.value = a.turbidity;
        u.uMieG.value = a.mieG;
        u.uFogDensity.value = a.fogDensity;
      }
    }
  }

  /**
   * Keeps the ambient half of the puff pool alive: spindrift streaming off the
   * ridges plus a low ground-blizzard haze near the player. Recycling a handful
   * of instances per frame is cheap and it lets both effects follow the camera.
   */
  private spawnAmbient(ctx: GameContext, t: number): void {
    if (!this.puffParams || !this.puffOrigin || !this.puffVel || this.ambientPuffs === 0) return;

    if (!this.primed) {
      // Fill the whole ambient pool at once with spawn times spread backwards
      // through one lifetime, so the drift and haze are already established on
      // the very first frame. Without this the screenshot harness (which settles
      // for well under a second) photographs a mountain with no weather on it.
      this.primed = true;
      const life = 2.6;
      for (let i = 0; i < this.ambientPuffs; i++) {
        this.spawnAmbientPuff(ctx, i, t - (i / this.ambientPuffs) * life);
      }
      this.puffOrigin.needsUpdate = true;
      this.puffVel.needsUpdate = true;
      this.puffParams.needsUpdate = true;
      return;
    }

    if (t < this.nextDrift) return;
    this.nextDrift = t + 0.05;
    const perBatch = 6;
    for (let k = 0; k < perBatch; k++) {
      this.spawnAmbientPuff(ctx, (this.ridgeCursor + k) % this.ambientPuffs, t);
    }
    this.ridgeCursor = (this.ridgeCursor + perBatch) % Math.max(1, this.ambientPuffs);
    this.puffOrigin.needsUpdate = true;
    this.puffVel.needsUpdate = true;
    this.puffParams.needsUpdate = true;
  }

  /**
   * One ambient instance. Two thirds become spindrift streaming off a crest, one
   * third becomes ground-blizzard haze scouring the snow around the player —
   * which is what stops the surface from feeling like a still photograph.
   */
  private spawnAmbientPuff(ctx: GameContext, idx: number, spawnTime: number): void {
    if (!this.puffParams || !this.puffOrigin || !this.puffVel) return;
    const terrain = ctx.services.get('terrain');
    const cam = ctx.camera.position;
    const wind = this.windDirection;

    if (idx % 3 === 0) {
      const ang = this.noise.noise2D(idx * 3.1, spawnTime * 0.3) * Math.PI * 2;
      const r = 5 + ((idx * 7.3) % 30);
      const x = cam.x + Math.cos(ang) * r;
      const z = cam.z + Math.sin(ang) * r;
      const y = terrain ? terrain.height(x, z) : 0;
      this.puffOrigin.setXYZ(idx, x, y + 0.2, z);
      const s = 2.2 + this.windStrength * 5.5;
      this.puffVel.setXYZ(idx, wind.x * s, 0.22 + this.windStrength * 0.45, wind.z * s);
      this.puffParams.setXYZW(idx, spawnTime, 2.6, 1.4 + this.windStrength * 1.6, 2);
      return;
    }

    if (this.ridgeAnchors.length === 0) return;
    const anchor = this.ridgeAnchors[(idx * 7 + idx) % this.ridgeAnchors.length];
    // Distant crests are wasted instances; recycle them close to the action.
    if (anchor.distanceToSquared(cam) > 340 * 340) {
      this.puffParams.setXYZW(idx, -1000, 1, 0.5, 1);
      return;
    }
    this.puffOrigin.setXYZ(idx, anchor.x, anchor.y, anchor.z);
    const s = 4 + this.windStrength * 9;
    this.puffVel.setXYZ(idx, wind.x * s, 1.1 + this.windStrength * 2.2, wind.z * s);
    this.puffParams.setXYZW(idx, spawnTime, 2.2, 1.1 + this.windStrength * 1.4, 1);
  }

  applyQuality(_q: QualitySettings, ctx: GameContext): void {
    this.disposeMeshes();
    this.primed = false;
    this.build(ctx);
  }

  private disposeMeshes(): void {
    for (const m of [this.snow, this.puffs]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    this.snow = undefined;
    this.puffs = undefined;
  }

  dispose(): void {
    this.disposeMeshes();
  }
}

/* ================================================================== */
/* Shaders                                                            */
/* ================================================================== */

/** Shared billboard + minimum-pixel-size logic. */
const BILLBOARD_GLSL = /* glsl */ `
  /**
   * Places a billboarded, velocity-stretched quad at a view-space point.
   * Enforcing a minimum on-screen size (and paying for it with alpha) is what
   * stops distant flakes from becoming a field of flickering sub-pixel dots,
   * which TAA would then smear into streaks.
   */
  vec4 billboard(vec3 viewPos, vec3 viewVel, vec2 corner, float size, float stretch, out float alphaScale) {
    float projPx = size * uProjScale / max(-viewPos.z, 0.05);
    float minPx = 1.6;
    float grow = max(1.0, minPx / max(projPx, 1e-3));
    alphaScale = 1.0 / (grow * grow);
    float s = size * grow;

    vec2 dir = vec2(0.0, 1.0);
    float vl = length(viewVel.xy);
    if (vl > 1e-3) dir = viewVel.xy / vl;
    vec2 perp = vec2(-dir.y, dir.x);
    float along = 1.0 + stretch * clamp(vl * 0.09, 0.0, 2.2);
    vec2 local = corner * s * vec2(1.0, along);
    vec3 p = viewPos;
    p.xy += perp * local.x + dir * local.y;
    return projectionMatrix * vec4(p, 1.0);
  }
`;

const SNOW_VERT = /* glsl */ `
  precision highp float;
  attribute vec3 aSeed;
  attribute float aLayer;
  attribute float aRand;

  uniform float uTime;
  uniform vec3 uCamPos;
  uniform vec2 uWind;
  uniform float uWindStrength;
  uniform float uIntensity;
  uniform vec3 uSunDir;
  uniform float uProjScale;
  uniform vec3 uLayerBox;
  uniform vec3 uLayerFall;
  uniform vec3 uLayerSize;
  uniform vec3 uLayerAlpha;

  varying vec2 vLocal;
  varying float vAlpha;
  varying float vLight;
  varying vec3 vWorld;

  ${BILLBOARD_GLSL}

  void main() {
    // Vector component selection by weights: dynamic indexing of a vec3 is not
    // portable in GLSL ES 1.00.
    vec3 sel = vec3(
      step(aLayer, 0.5),
      step(0.5, aLayer) * step(aLayer, 1.5),
      step(1.5, aLayer)
    );
    float box = dot(sel, uLayerBox);
    float fall = dot(sel, uLayerFall);
    float size = dot(sel, uLayerSize) * (0.65 + aRand * 0.8);
    float layerAlpha = dot(sel, uLayerAlpha);

    // Intensity thins the field out without reallocating buffers.
    if (aRand > uIntensity + 0.02) {
      vAlpha = 0.0;
      vLocal = vec2(0.0);
      vLight = 0.0;
      vWorld = uCamPos;
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    float phase = aSeed.z * 6.2831853 + aRand * 12.0;
    vec3 p = aSeed * box;
    p.y = aSeed.y * box * 1.35;

    // Fall + wind advection.
    float t = uTime;
    vec3 vel = vec3(uWind.x, 0.0, uWind.y) * (1.4 + uWindStrength * 7.0);
    vel.y = -fall * (0.7 + uWindStrength * 0.5);
    p += vel * t;

    // Turbulence. Two decorrelated sinusoids in each axis driven by the
    // particle's own height and phase: a cheap stand-in for curl noise that is
    // divergence-free enough to look like air, not like a wobble.
    float tumble = t * (0.7 + aRand * 0.9) + phase;
    vec3 turb = vec3(
      sin(tumble) * 0.55 + sin(tumble * 2.3 + p.y * 0.11) * 0.3,
      sin(tumble * 0.7 + 1.3) * 0.2,
      cos(tumble * 1.1 + 2.1) * 0.55 + cos(tumble * 1.9 + p.y * 0.09) * 0.3
    );
    p += turb * (0.5 + uWindStrength * 1.6) * (0.35 + size * 3.0);
    vel += turb * 0.6;

    // Wrap the whole field into a box centred on the camera: an infinite volume
    // for zero CPU cost. The edge fade below hides the teleport.
    vec3 half3 = vec3(box * 0.5, box * 0.7, box * 0.5);
    vec3 rel = p - uCamPos;
    rel = mod(rel + half3, half3 * 2.0) - half3;
    vec3 world = uCamPos + rel;
    vWorld = world;

    vec3 viewPos = (viewMatrix * vec4(world, 1.0)).xyz;
    vec3 viewVel = (viewMatrix * vec4(vel, 0.0)).xyz;

    float alphaScale;
    gl_Position = billboard(viewPos, viewVel, position.xy, size, 1.6, alphaScale);

    float dist = length(rel);
    // Fade in from the near plane and out at the wrap boundary.
    float nearFade = smoothstep(0.35, 1.8, dist);
    float farFade = 1.0 - smoothstep(half3.x * 0.72, half3.x * 0.99, dist);
    vAlpha = layerAlpha * alphaScale * nearFade * farFade * clamp(uIntensity * 1.4, 0.0, 1.0);

    // Forward scattering: ice crystals blaze when the camera looks into the sun.
    vec3 toEye = normalize(uCamPos - world);
    float mu = dot(-toEye, uSunDir);
    vLight = 0.42 + 1.35 * pow(clamp(mu, 0.0, 1.0), 4.0) + 0.25 * pow(clamp(-mu, 0.0, 1.0), 2.0);

    vLocal = position.xy * 2.0;
  }
`;

const PUFF_VERT = /* glsl */ `
  precision highp float;
  attribute vec3 aOrigin;
  attribute vec3 aVel;
  attribute vec4 aParams;   // spawnTime, life, size, kind

  uniform float uTime;
  uniform float uGravity;
  uniform vec2 uWind;
  uniform float uWindStrength;
  uniform vec3 uSunDir;
  uniform float uProjScale;

  varying vec2 vLocal;
  varying float vAlpha;
  varying float vLight;
  varying vec3 vWorld;

  ${BILLBOARD_GLSL}

  void main() {
    float age = uTime - aParams.x;
    float life = max(aParams.y, 0.01);
    float kind = aParams.w;
    if (age < 0.0 || age > life) {
      vAlpha = 0.0;
      vLocal = vec2(0.0);
      vLight = 0.0;
      vWorld = aOrigin;
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    float k = age / life;

    // Drag: spray decelerates fast, wind-borne drift does not.
    float drag = kind < 0.5 ? 2.6 : 0.55;
    float decay = (1.0 - exp(-drag * age)) / drag;
    vec3 vel = aVel;
    vec3 p = aOrigin + vel * decay;
    p.y += 0.5 * uGravity * (kind < 0.5 ? age * age * 0.55 : age * age * 0.06);
    // Wind pushes the plume as it ages.
    p.xz += vec2(uWind.x, uWind.y) * uWindStrength * age * age * (kind < 0.5 ? 0.7 : 2.4);

    // Puffs expand as they dissipate.
    float size = aParams.z * (0.45 + k * (kind < 0.5 ? 2.1 : 3.4));

    vec3 viewPos = (viewMatrix * vec4(p, 1.0)).xyz;
    vec3 viewVel = (viewMatrix * vec4(vel * exp(-drag * age), 0.0)).xyz;
    float alphaScale;
    gl_Position = billboard(viewPos, viewVel, position.xy, size, 0.7, alphaScale);

    // Fast rise, slow fade: reads as a puff rather than a blob.
    float envelope = smoothstep(0.0, 0.12, k) * (1.0 - smoothstep(0.35, 1.0, k));
    float base = kind < 0.5 ? 0.85 : kind < 1.5 ? 0.5 : 0.34;
    vAlpha = envelope * base * alphaScale;
    vWorld = p;

    vec3 toEye = normalize(cameraPosition - p);
    float mu = dot(-toEye, uSunDir);
    vLight = 0.5 + 1.1 * pow(clamp(mu, 0.0, 1.0), 3.0);
    vLocal = position.xy * 2.0;
  }
`;

/** Shared fragment shader: soft particle, sun-lit, aerially perspectived. */
const PARTICLE_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vLocal;
  varying float vAlpha;
  varying float vLight;
  varying vec3 vWorld;

  uniform vec3 uSunDir;
  uniform vec3 uSunIrradiance;
  uniform vec3 uAmbient;
  uniform float uTurbidity;
  uniform float uMieG;
  uniform float uFogDensity;

  ${ATMOSPHERE_GLSL}

  void main() {
    if (vAlpha <= 0.002) discard;
    float r = length(vLocal);
    if (r > 1.0) discard;
    // Soft radial profile with a slightly denser core. A hard-edged quad is what
    // made the original snow read as white squares.
    float a = pow(1.0 - r, 1.7) * (0.75 + 0.45 * (1.0 - r));
    a *= vAlpha;
    if (a <= 0.003) discard;

    vec3 albedo = AM_SNOW_ALBEDO / AM_PI;
    vec3 col = albedo * (uSunIrradiance * vLight + uAmbient);

    // Same aerial perspective as everything else, applied here because these
    // pixels opt out of the deferred fog (see the alpha convention in PostFX).
    vec3 d = vWorld - cameraPosition;
    float dist = length(d);
    vec3 dir = d / max(dist, 1e-4);
    vec3 ins, tr;
    amAerial(cameraPosition.y, dir.y, dist, dir, uSunDir, uTurbidity, uMieG, uFogDensity, ins, tr);
    col = col * tr + ins;

    gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
  }
`;
