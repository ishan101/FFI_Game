/**
 * SNOW / ROCK / ICE MATERIAL
 * ==========================
 * A MeshStandardMaterial extended through onBeforeCompile rather than a full
 * ShaderMaterial, so we keep three's shadow cascades, VSM filtering, fog and
 * IBL for free and only replace the parts we care about: albedo, roughness,
 * normal, and two extra lighting terms.
 *
 * What it does, and why each piece exists:
 *
 *  1. MULTI-SCALE SNOW. One tileable detail texture sampled at three world
 *     scales (fine grain / mid lumps / macro drift) plus one wind-aligned
 *     sastrugi texture. Real snow has structure at every scale at once; a single
 *     scale always reads as "noise texture on a plane".
 *
 *  2. GLITTER. Ice crystals are tiny mirrors at random orientations. We store
 *     random facet normals in a texture and test each against the eye/sun half
 *     vector with a very high exponent, so a sparse scatter of pixels flashes.
 *     This is the strongest single cue that a white surface is snow.
 *
 *  3. SUBSURFACE APPROXIMATION. Light entering snow scatters over several grain
 *     diameters before leaving, which (a) softens the terminator well past 90°
 *     (wrapped diffuse) and (b) tints the exiting light. Crucially, snow in
 *     shadow is lit only by the sky dome, so it is BLUE — never grey. Grey
 *     shadowed snow is the classic tell of a naive renderer.
 *
 *  4. SLOPE-BASED ROCK with a noise-modulated snow line, sampled triplanar so
 *     nothing stretches on the near-vertical faces.
 *
 *  5. WIND-SCOURED ICE on crests that face the prevailing wind.
 *
 *  6. PARALLAX OCCLUSION on the sastrugi within a few metres of the camera.
 *
 *  7. DEFORMATION: footprints and landing craters read from the deformation
 *     target as (compression, displaced rim) and applied to normal + albedo.
 *
 * Everything fades out with distance so nothing shimmers at range.
 */

import * as THREE from 'three';
import type { QualitySettings } from '../core/types';
import {
  makeGlintTexture,
  makeRockTextures,
  makeSastrugiTexture,
  makeSnowDetailTexture,
} from './proceduralTextures';

/* ------------------------------------------------------------------ */
/* Shared environment                                                 */
/* ------------------------------------------------------------------ */

type U<T> = { value: T };

/** Uniform objects shared by *reference* across every snow-family material, so
 *  one write per frame updates the terrain, the rocks and the ice together. */
export interface SnowEnvUniforms {
  uSnowTex: U<THREE.Texture>;
  uSastrugiTex: U<THREE.Texture>;
  uGlintTex: U<THREE.Texture>;
  uRockAlbedo: U<THREE.Texture>;
  uRockNormal: U<THREE.Texture>;
  uDeformTex: U<THREE.Texture | null>;
  /** xy = world min corner (x,z) of the deformation window, zw = 1/size. */
  uDeformRect: U<THREE.Vector4>;
  uDeformAmount: U<number>;
  uSunDir: U<THREE.Vector3>;
  uSunColor: U<THREE.Color>;
  /** Sky dome colour used for the shadow fill and ice reflections. */
  uSkyColor: U<THREE.Color>;
  uSssColor: U<THREE.Color>;
  uIceColor: U<THREE.Color>;
  /** Prevailing wind, normalised, in world XZ. Drives sastrugi + ice + scour. */
  uWind: U<THREE.Vector2>;
  uTime: U<number>;
}

export interface SnowEnv {
  uniforms: SnowEnvUniforms;
  textures: THREE.Texture[];
  dispose(): void;
}

export function createSnowEnv(q: QualitySettings): SnowEnv {
  // Mobile halves every texture: these are baked on the CPU at load time, and
  // 256² costs ~4x what 128² does.
  const detail = q.tier === 'mobile' ? 128 : 256;
  const rock = q.tier === 'mobile' ? 128 : 256;
  const glint = q.tier === 'mobile' ? 64 : 128;

  const snowTex = makeSnowDetailTexture(detail, q.anisotropy);
  const sastrugi = makeSastrugiTexture(detail, q.anisotropy);
  const glintTex = makeGlintTexture(glint);
  const rocks = makeRockTextures(rock, q.anisotropy);

  const uniforms: SnowEnvUniforms = {
    uSnowTex: { value: snowTex },
    uSastrugiTex: { value: sastrugi },
    uGlintTex: { value: glintTex },
    uRockAlbedo: { value: rocks.albedo },
    uRockNormal: { value: rocks.normal },
    uDeformTex: { value: null },
    uDeformRect: { value: new THREE.Vector4(0, 0, 1, 1) },
    uDeformAmount: { value: 0 },
    uSunDir: { value: new THREE.Vector3(0.42, 0.5, 0.76).normalize() },
    uSunColor: { value: new THREE.Color(1.0, 0.94, 0.84) },
    // Zenith skylight at altitude: strongly blue, and brighter than you expect —
    // above 4000 m the sky is the dominant fill light.
    uSkyColor: { value: new THREE.Color(0.42, 0.58, 0.86) },
    // Light that has travelled *through* snow comes back cyan-shifted.
    uSssColor: { value: new THREE.Color(0.72, 0.86, 1.0) },
    uIceColor: { value: new THREE.Color(0.62, 0.76, 0.84) },
    uWind: { value: new THREE.Vector2(0.92, 0.39) },
    uTime: { value: 0 },
  };

  const textures = [snowTex, sastrugi, glintTex, rocks.albedo, rocks.normal];
  return {
    uniforms,
    textures,
    dispose() {
      for (const t of textures) t.dispose();
    },
  };
}

/* ------------------------------------------------------------------ */
/* GLSL                                                               */
/* ------------------------------------------------------------------ */

const VERT_PARS = /* glsl */ `
varying vec3 vSnowWPos;
varying vec3 vSnowWNrm;
`;

/**
 * World position and world normal, computed so they are correct for instanced
 * props as well as for the (identity-transform) terrain. Note there is NO vertex
 * displacement here: the terrain mesh already *is* the height function, and
 * displacing in the shader would desynchronise rendering from physics.
 */
const VERT_WPOS = /* glsl */ `
  vec4 snowWorld4 = vec4( transformed, 1.0 );
  #ifdef USE_INSTANCING
    snowWorld4 = instanceMatrix * snowWorld4;
  #endif
  snowWorld4 = modelMatrix * snowWorld4;
  vSnowWPos = snowWorld4.xyz;
`;

const VERT_WNRM = /* glsl */ `
  vec3 snowObjNrm = objectNormal;
  #ifdef USE_INSTANCING
    snowObjNrm = mat3( instanceMatrix ) * snowObjNrm;
  #endif
  vSnowWNrm = normalize( mat3( modelMatrix ) * snowObjNrm );
`;

const FRAG_PARS = /* glsl */ `
uniform sampler2D uSnowTex;
uniform sampler2D uSastrugiTex;
uniform sampler2D uGlintTex;
uniform sampler2D uRockAlbedo;
uniform sampler2D uRockNormal;
uniform sampler2D uDeformTex;
uniform vec4  uDeformRect;
uniform float uDeformAmount;
uniform vec3  uSunDir;
uniform vec3  uSunColor;
uniform vec3  uSkyColor;
uniform vec3  uSssColor;
uniform vec3  uIceColor;
uniform vec2  uWind;
uniform float uTime;

// Per-material look controls (see SnowLook).
uniform vec4  uSnowScales;  // x fine tile, y mid tile, z macro tile, w sastrugi tile
uniform vec4  uSnowLook;    // x sparkle, y sss, z normal strength, w roughness
uniform vec4  uRockLook;    // x snow-line threshold, y width, z rock tile, w normal strength
uniform vec4  uIceLook;     // x amount, y roughness, z reflection, w flattening
uniform vec3  uSnowAlbedo;
uniform vec2  uDetailFade;  // x = fine detail gone by, y = mid detail gone by

varying vec3 vSnowWPos;
varying vec3 vSnowWNrm;

/** World XZ rotated into wind space: u along the wind, v across it. */
vec2 snowWindSpace( vec2 p ) {
  return vec2( dot( p, uWind ), dot( p, vec2( -uWind.y, uWind.x ) ) );
}
/** Inverse rotation, for bringing a wind-space gradient back to world XZ. */
vec2 snowWindUnrot( vec2 g ) {
  return vec2( g.x * uWind.x - g.y * uWind.y, g.x * uWind.y + g.y * uWind.x );
}

/**
 * Tilt a world normal by a height gradient expressed in world XZ. The two
 * tangents are world X and world Z projected onto the surface; they are not
 * orthonormalised because the perturbation is small and this saves two
 * normalize() calls in the hottest shader in the frame.
 */
vec3 snowPerturb( vec3 n, vec2 grad ) {
  vec3 t = vec3( 1.0, 0.0, 0.0 ) - n * n.x;
  vec3 b = vec3( 0.0, 0.0, 1.0 ) - n * n.z;
  return normalize( n - t * grad.x - b * grad.y );
}

vec3 snowTriWeights( vec3 n ) {
  vec3 w = abs( n );
  // High power => each face is dominated by a single projection, which keeps the
  // strata sharp instead of cross-fading three copies of them.
  w = w * w; w = w * w;
  return w / max( w.x + w.y + w.z, 1e-4 );
}

vec4 snowTriplanar( sampler2D m, vec3 p, vec3 w, float s ) {
  return texture2D( m, p.zy * s ) * w.x
       + texture2D( m, p.xz * s ) * w.y
       + texture2D( m, p.xy * s ) * w.z;
}

/** Triplanar bump: each projection's 2D gradient is lifted into its own plane. */
vec3 snowTriNormal( sampler2D m, vec3 p, vec3 n, vec3 w, float s, float k ) {
  vec2 gx = texture2D( m, p.zy * s ).rg * 2.0 - 1.0;
  vec2 gy = texture2D( m, p.xz * s ).rg * 2.0 - 1.0;
  vec2 gz = texture2D( m, p.xy * s ).rg * 2.0 - 1.0;
  vec3 g = vec3( 0.0, gx.y, gx.x ) * w.x
         + vec3( gy.x, 0.0, gy.y ) * w.y
         + vec3( gz.x, gz.y, 0.0 ) * w.z;
  return normalize( n - g * k );
}

/** Footprint field: r = compression depth, g = displaced rim. */
vec2 snowDeform( vec2 wxz ) {
  vec2 uv = ( wxz - uDeformRect.xy ) * uDeformRect.zw;
  if ( uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0 ) return vec2( 0.0 );
  return texture2D( uDeformTex, uv ).rg;
}

#ifdef SNOW_PARALLAX
/**
 * Parallax occlusion on the sastrugi ridges. The surface is world-aligned so we
 * can march directly in world XZ instead of building a tangent frame. Six steps
 * with no refinement is enough: the relief is only ~4 cm and the effect only
 * runs within a few metres of the camera.
 */
vec2 snowParallax( vec2 wxz, vec3 viewW, float amount ) {
  vec2 dir = -viewW.xz / max( abs( viewW.y ), 0.25 );
  vec2 stp = dir * amount * ( 1.0 / 6.0 );
  vec2 p = wxz;
  float rayH = 1.0;
  for ( int i = 0; i < 6; i ++ ) {
    if ( texture2D( uSastrugiTex, snowWindSpace( p ) / uSnowScales.w ).r >= rayH ) break;
    p += stp;
    rayH -= 1.0 / 6.0;
  }
  return p;
}
#endif
`;

/** Replaces <map_fragment>: computes albedo and stashes everything the later
 *  injections need in main()-scope locals prefixed `sf_`. */
const FRAG_SURFACE = /* glsl */ `
  vec3 sf_wp = vSnowWPos;
  vec3 sf_wn = normalize( vSnowWNrm );
  vec3 sf_toEye = cameraPosition - sf_wp;
  float sf_dist = length( sf_toEye );
  vec3 sf_view = sf_toEye / max( sf_dist, 1e-4 );

  // Detail fade. Two ranges: the 3 mm grain is pointless past a few metres and
  // would only alias, the metre-scale structure survives much further out.
  float sf_fadeFine = 1.0 - smoothstep( uDetailFade.x * 0.45, uDetailFade.x, sf_dist );
  float sf_fadeMid  = 1.0 - smoothstep( uDetailFade.y * 0.35, uDetailFade.y, sf_dist );

  vec2 sf_uv = sf_wp.xz;
  #ifdef SNOW_PARALLAX
    // Only on ground flat enough for the marching approximation to hold.
    float sf_pom = sf_fadeFine * smoothstep( 0.55, 0.86, sf_wn.y );
    if ( sf_pom > 0.02 ) sf_uv = snowParallax( sf_uv, sf_view, 0.22 * sf_pom );
  #endif

  // Three decorrelated scales of the same tileable field. The offsets stop the
  // three samples from lining up into one recognisable pattern.
  vec4 sf_fine  = texture2D( uSnowTex, sf_uv / uSnowScales.x );
  vec4 sf_mid   = texture2D( uSnowTex, sf_uv / uSnowScales.y + vec2( 0.37, 0.12 ) );
  vec4 sf_macro = texture2D( uSnowTex, sf_uv / uSnowScales.z + vec2( 0.71, 0.55 ) );

  // Wind ripples: only on ground the wind can actually scour.
  float sf_windMask = smoothstep( 0.35, 0.8, sf_wn.y );
  vec2  sf_sasUv = snowWindSpace( sf_uv ) / uSnowScales.w;
  vec4  sf_sas = texture2D( uSastrugiTex, sf_sasUv );

  // Footprints. Gated by distance because it costs five taps and is invisible
  // beyond the player's immediate surroundings.
  vec2 sf_df = vec2( 0.0 );
  vec2 sf_dfGrad = vec2( 0.0 );
  if ( uDeformAmount > 0.0 && sf_dist < 80.0 ) {
    sf_df = snowDeform( sf_uv ) * uDeformAmount;
    float e = 0.13;
    sf_dfGrad = vec2(
      snowDeform( sf_uv + vec2( e, 0.0 ) ).r - snowDeform( sf_uv - vec2( e, 0.0 ) ).r,
      snowDeform( sf_uv + vec2( 0.0, e ) ).r - snowDeform( sf_uv - vec2( 0.0, e ) ).r
    ) * uDeformAmount;
  }

  // ---- snow normal ------------------------------------------------------
  vec2 sf_grad =
      ( sf_fine.ba  * 2.0 - 1.0 ) * ( 0.55 * sf_fadeFine )
    + ( sf_mid.ba   * 2.0 - 1.0 ) * ( 0.85 * sf_fadeMid )
    + ( sf_macro.ba * 2.0 - 1.0 ) * 0.42
    + snowWindUnrot( sf_sas.ba * 2.0 - 1.0 ) * ( 0.95 * sf_windMask * sf_fadeMid );
  // Footprints cut in hard: a boot leaves a much sharper edge than wind does.
  sf_grad += sf_dfGrad * 26.0;
  vec3 sf_snowN = snowPerturb( sf_wn, sf_grad * uSnowLook.z );

  // ---- rock -------------------------------------------------------------
  // Snow sheds off steep ground. The macro noise shifts the snow line locally so
  // the boundary is ragged and snow survives in gullies and behind ribs.
  float sf_steep = 1.0 - sf_wn.y;
  float sf_thr = uRockLook.x + ( sf_macro.r - 0.5 ) * 0.20;
  float sf_rock = smoothstep( sf_thr, sf_thr + uRockLook.y, sf_steep );

  vec3 sf_rockAlb = vec3( 0.32 );
  float sf_rockRough = 0.88;
  vec3 sf_rockN = sf_wn;
  if ( sf_rock > 0.004 ) {
    vec3 w3 = snowTriWeights( sf_wn );
    vec4 ra = snowTriplanar( uRockAlbedo, sf_wp, w3, uRockLook.z );
    sf_rockAlb = ra.rgb;
    sf_rockRough = ra.a;
    sf_rockN = snowTriNormal( uRockNormal, sf_wp, sf_wn, w3, uRockLook.z, uRockLook.w * sf_fadeMid );
  }

  // ---- wind-scoured ice -------------------------------------------------
  float sf_ice = 0.0;
  #ifdef SNOW_ICE
    // Exposure to the prevailing wind, biased upward so only crests qualify.
    float sf_expo = dot( normalize( vec3( uWind.x, 0.62, uWind.y ) ), sf_wn );
    sf_ice = smoothstep( 0.74, 0.97, sf_expo )
           * smoothstep( 0.42, 0.78, sf_sas.g )
           * uIceLook.x * ( 1.0 - sf_rock );
  #endif

  // ---- composite --------------------------------------------------------
  // Self-shadowing of the drift structure. Snow's albedo barely varies; almost
  // all of its visible tonal range is occlusion, so this is what gives the
  // surface form. Without it snow renders as a flat white card.
  float sf_ao = 1.0
    - ( 1.0 - sf_mid.r ) * 0.16
    - ( 1.0 - sf_macro.r ) * 0.10
    - ( 1.0 - sf_sas.r ) * 0.09 * sf_windMask;

  vec3 sf_snowAlb = uSnowAlbedo * ( 0.94 + sf_macro.r * 0.06 ) * sf_ao;
  // Compacted footprint interiors are denser: darker and bluer. The rim is
  // displaced powder, so it reads brighter than the surface it sits on.
  sf_snowAlb *= 1.0 - sf_df.x * 0.34;
  sf_snowAlb = mix( sf_snowAlb, sf_snowAlb + uSssColor * 0.16, sf_df.y );

  vec3 sf_albedo = mix( sf_snowAlb, sf_rockAlb, sf_rock );
  sf_albedo = mix( sf_albedo, uIceColor, sf_ice * 0.85 );

  // Fresh snow is a diffuse mess (high roughness); wind pack and ice are far
  // smoother, which is what makes ridges catch the sun as hard highlights.
  float sf_rough = uSnowLook.w * ( 0.9 + 0.1 * sf_fine.r ) - sf_sas.g * 0.16 * sf_windMask;
  sf_rough = mix( sf_rough, sf_rockRough, sf_rock );
  sf_rough = mix( sf_rough, uIceLook.y, sf_ice );

  vec3 sf_N = normalize( mix( sf_snowN, sf_rockN, sf_rock ) );
  // Ice is polished flat, so pull the normal back towards the geometric one.
  sf_N = normalize( mix( sf_N, sf_wn, sf_ice * uIceLook.w ) );

  diffuseColor.rgb *= sf_albedo;
`;

const FRAG_ROUGHNESS = /* glsl */ `
  float roughnessFactor = clamp( sf_rough, 0.045, 1.0 );
`;

const FRAG_NORMAL = /* glsl */ `
  // Our normal is built in world space (all the detail fields are world-space
  // projections), so convert once here rather than fighting a tangent frame.
  normal = normalize( ( viewMatrix * vec4( sf_N, 0.0 ) ).xyz );
`;

/** Injected after <aomap_fragment>, where reflectedLight is still writable. */
const FRAG_LIGHTING = /* glsl */ `
  float sf_shadow = getShadowMask();
  float sf_ndl = dot( sf_N, uSunDir );

  // Wrapped diffuse: photons enter the pack, bounce between grains for a few
  // millimetres and leave somewhere else, so the terminator is soft and light
  // bleeds past the geometric 90°. Tinted cyan because ice absorbs red first.
  float sf_wrap = max( 0.0, ( sf_ndl + 0.4 ) / 1.4 );
  sf_wrap *= sf_wrap; // squared: keeps the lit side clean, only fills the terminator
  reflectedLight.indirectDiffuse +=
    diffuseColor.rgb * uSssColor * uSunColor * ( sf_wrap * uSnowLook.y * sf_shadow * ( 1.0 - sf_rock ) );

  // Snow in shadow is lit by the sky dome and is therefore BLUE. Rendering it
  // grey is the single most common way snow is got wrong.
  //
  // SHADOW/LIGHTING AGENT — the amplitude here was 1.7 and that is why nothing
  // in the scene appeared to cast a shadow. This term is gated on
  // (1 - sf_shadow), i.e. it is added *only* where the sun is occluded, so its
  // magnitude is exactly the contrast of every shadow on snow. At 1.7 it
  // evaluated to diffuse * (0.42,0.58,0.86) * 0.34 * 1.7 ~= 0.29 luma, which is
  // numerically identical to the direct sun term it replaces
  // (NdotL 0.335 * intensity 3.37 / PI * diffuse ~= 0.29 luma) — the shadow and
  // the sun cancelled to within a rounding error and every cast shadow vanished.
  // 0.55 leaves shadowed snow ~1.5 stops under sunlit snow (about right for a
  // snowfield, which really is a bright shadow) and still strongly sky-blue.
  // Do not raise this without re-checking a rendered frame for cast shadows.
  float sf_skyFill = ( 0.5 + 0.5 * saturate( sf_N.y ) ) * ( 1.0 - sf_shadow );
  reflectedLight.indirectDiffuse +=
    diffuseColor.rgb * uSkyColor * ( sf_skyFill * ( 1.0 - sf_rock * 0.55 ) * uSnowLook.y * 0.55 );

  // Compression darkens the pit floor: less light gets in, less comes out.
  reflectedLight.indirectDiffuse *= 1.0 - sf_df.x * 0.4;

  #ifdef SNOW_SPARKLE
  // Ice-crystal glitter. Two scales so the sparkles have a size distribution
  // instead of all being one pixel. The exponent is deliberately extreme: a
  // facet should flash only when it very nearly bisects eye and sun.
  if ( sf_fadeFine > 0.002 && sf_ndl > 0.0 ) {
    vec3 sf_H = normalize( uSunDir + sf_view );
    vec4 f1 = texture2D( uGlintTex, sf_uv * 2.7 );
    vec4 f2 = texture2D( uGlintTex, sf_uv * 0.83 + vec2( 0.37 ) );
    vec3 n1 = normalize( sf_N * 1.05 + ( f1.xyz * 2.0 - 1.0 ) * 0.95 );
    vec3 n2 = normalize( sf_N * 1.35 + ( f2.xyz * 2.0 - 1.0 ) * 0.65 );
    float g = pow( max( dot( n1, sf_H ), 0.0 ), 800.0 ) * f1.a * 1.6
            + pow( max( dot( n2, sf_H ), 0.0 ), 260.0 ) * f2.a * 0.35;
    reflectedLight.directSpecular +=
      uSunColor * ( g * uSnowLook.x * sf_fadeFine * sf_shadow * ( 1.0 - sf_rock ) );
  }
  #endif

  #ifdef SNOW_ICE
  // Bare ice is a dielectric mirror at grazing angles: a Fresnel-weighted lift
  // of the sky colour is enough to sell it without a real reflection probe.
  if ( sf_ice > 0.002 ) {
    float fres = pow( 1.0 - saturate( dot( sf_view, sf_N ) ), 5.0 );
    reflectedLight.directSpecular += uSkyColor * ( ( 0.06 + fres ) * sf_ice * uIceLook.z );
  }
  #endif
`;

/* ------------------------------------------------------------------ */
/* Material factory                                                   */
/* ------------------------------------------------------------------ */

export interface SnowLook {
  /** World size in units of one tile of each detail scale. */
  scales?: [fine: number, mid: number, macro: number, sastrugi: number];
  sparkle?: number;
  sss?: number;
  normalStrength?: number;
  roughness?: number;
  /** Snow line: `1 - n.y` above which rock shows through, and the blend width. */
  rockThreshold?: number;
  rockWidth?: number;
  rockTile?: number;
  rockNormalStrength?: number;
  ice?: number;
  iceRoughness?: number;
  iceReflection?: number;
  iceFlatten?: number;
  albedo?: THREE.ColorRepresentation;
  /** Distances at which the fine and mid detail have completely faded. */
  fade?: [fine: number, mid: number];
  color?: THREE.ColorRepresentation;
  /** Set for materials used on instanced props (skips the parallax path). */
  parallax?: boolean;
  sparkleEnabled?: boolean;
  flatShading?: boolean;
}

export interface SnowMaterial extends THREE.MeshStandardMaterial {
  /** Live uniform bag, valid after the first compile. */
  snowUniforms: Record<string, U<unknown>>;
}

const DEFAULTS: Required<Omit<SnowLook, 'albedo' | 'color'>> = {
  // Fine = 1.4 m tile (≈ 5 mm/texel), mid = 7 m, macro = 46 m, sastrugi = 3.2 m.
  scales: [1.4, 7.0, 46.0, 3.2],
  sparkle: 1.0,
  sss: 0.34,
  normalStrength: 1.0,
  roughness: 0.78,
  rockThreshold: 0.47, // matches SURFACE_ROCK_SLOPE in heightfield.ts (1 - 0.53)
  rockWidth: 0.17,
  rockTile: 0.075, // ≈ 13 m per rock tile
  rockNormalStrength: 1.1,
  ice: 1.0,
  iceRoughness: 0.16,
  iceReflection: 0.5,
  iceFlatten: 0.7,
  fade: [26, 240],
  parallax: true,
  sparkleEnabled: true,
  flatShading: false,
};

/**
 * Builds a snow/rock/ice material. Pass `look` to retune per surface: the same
 * shader drives the terrain, the rock outcrops (high rock bias) and the seracs
 * (high ice bias).
 */
export function createSnowMaterial(
  env: SnowEnv,
  q: QualitySettings,
  look: SnowLook = {},
): SnowMaterial {
  const L = { ...DEFAULTS, ...look };
  const parallax = L.parallax && q.parallaxSnow;
  const ice = L.ice > 0 && q.iceReflections;
  // Sparkle is the cheapest big win in the whole shader; keep it on mobile too,
  // but drop the second octave there (handled by the sparkle strength).
  const sparkle = L.sparkleEnabled;

  const mat = new THREE.MeshStandardMaterial({
    color: look.color ?? 0xffffff,
    roughness: L.roughness,
    metalness: 0,
    // Snow's diffuse response is not Lambertian; a touch of sheen-free specular
    // via low reflectivity keeps highlights from looking plastic.
    envMapIntensity: 0.6,
    dithering: true,
    flatShading: L.flatShading,
  }) as SnowMaterial;

  const own: Record<string, U<unknown>> = {
    uSnowScales: { value: new THREE.Vector4(...L.scales) },
    uSnowLook: { value: new THREE.Vector4(L.sparkle, L.sss, L.normalStrength, L.roughness) },
    uRockLook: {
      value: new THREE.Vector4(L.rockThreshold, L.rockWidth, L.rockTile, L.rockNormalStrength),
    },
    uIceLook: { value: new THREE.Vector4(L.ice, L.iceRoughness, L.iceReflection, L.iceFlatten) },
    uSnowAlbedo: { value: new THREE.Color(look.albedo ?? 0xf3f7ff) },
    uDetailFade: { value: new THREE.Vector2(L.fade[0], L.fade[1]) },
  };
  mat.snowUniforms = own;

  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, env.uniforms, own);

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace(
        '#include <defaultnormal_vertex>',
        `#include <defaultnormal_vertex>\n${VERT_WNRM}`,
      )
      .replace('#include <project_vertex>', `${VERT_WPOS}\n#include <project_vertex>`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      // getShadowMask() lives in a chunk meshphysical does not pull in, and it
      // must come after the shadow map declarations — hence this late splice.
      .replace(
        '#include <clipping_planes_pars_fragment>',
        '#include <clipping_planes_pars_fragment>\n#include <shadowmask_pars_fragment>',
      )
      .replace('#include <map_fragment>', FRAG_SURFACE)
      .replace('#include <roughnessmap_fragment>', FRAG_ROUGHNESS)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\n${FRAG_NORMAL}`)
      .replace('#include <aomap_fragment>', `#include <aomap_fragment>\n${FRAG_LIGHTING}`);

    if (parallax) shader.fragmentShader = `#define SNOW_PARALLAX\n${shader.fragmentShader}`;
    if (ice) shader.fragmentShader = `#define SNOW_ICE\n${shader.fragmentShader}`;
    if (sparkle) shader.fragmentShader = `#define SNOW_SPARKLE\n${shader.fragmentShader}`;
  };

  // Without this, three reuses one compiled program for every variant of this
  // material and the defines from whichever compiled first would win.
  mat.customProgramCacheKey = () =>
    `snow|${parallax ? 1 : 0}${ice ? 1 : 0}${sparkle ? 1 : 0}|${L.flatShading ? 1 : 0}`;

  return mat;
}
