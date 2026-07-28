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
uniform float uRockSnow;    // how readily snow lodges on the rock micro-relief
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

  // Detail fade. Three ranges now, not two: the 3 mm grain is pointless past a
  // few metres, the decimetre wind ripple has to be gone long before the far
  // valley wall (a sub-pixel ripple field is pure aliasing, and that speckled
  // noise on the distant wall was exactly this band surviving to 240 m), and the
  // metre-scale drift structure survives furthest.
  float sf_fadeFine = 1.0 - smoothstep( uDetailFade.x * 0.40, uDetailFade.x, sf_dist );
  float sf_fadeMid  = 1.0 - smoothstep( uDetailFade.y * 0.30, uDetailFade.y, sf_dist );
  // The ripple band is the finest thing that survives past the near field, so it
  // is the first to alias. It now ends at 1.6x the fine range (was 2.6x): with
  // fadeFine = 22 m that is 35 m, i.e. gone five times over before the far valley
  // wall at 200-400 m, where its decimetre crests are far below one pixel.
  float sf_fadeRipple = 1.0 - smoothstep( uDetailFade.x * 0.6, uDetailFade.x * 1.6, sf_dist );

  vec2 sf_uv = sf_wp.xz;
  #ifdef SNOW_PARALLAX
    // Only on ground flat enough for the marching approximation to hold.
    float sf_pom = sf_fadeFine * smoothstep( 0.55, 0.86, sf_wn.y );
    // Scaled down along with the sastrugi amplitude: the relief being marched is
    // roughly half what it was, so the same offset would over-shear it.
    if ( sf_pom > 0.02 ) sf_uv = snowParallax( sf_uv, sf_view, 0.12 * sf_pom );
  #endif

  // Three decorrelated scales of the same tileable field. The offsets stop the
  // three samples from lining up into one recognisable pattern.
  vec4 sf_fine  = texture2D( uSnowTex, sf_uv / uSnowScales.x );
  vec4 sf_mid   = texture2D( uSnowTex, sf_uv / uSnowScales.y + vec2( 0.37, 0.12 ) );
  vec4 sf_macro = texture2D( uSnowTex, sf_uv / uSnowScales.z + vec2( 0.71, 0.55 ) );

  // ---- sastrugi ---------------------------------------------------------
  // Only on ground the wind can actually scour.
  float sf_windMask = smoothstep( 0.35, 0.8, sf_wn.y );

  // ONE band of ripple at ONE tile length, applied at full amplitude everywhere,
  // is precisely what reads as corduroy / a machine-groomed piste, and that is
  // what this was. Real windblown snow is:
  //   - MULTI-SCALE: metre-scale drift trains carrying decimetre ripples.
  //   - PATCHY: scoured trains alternate with smooth pillow snow that the wind
  //     never touched, so large areas have almost no ripple at all.
  //   - NOT GLOBALLY PARALLEL: the flow bends around every rib, so crest
  //     direction veers by tens of degrees across a slope.
  // All three are cheap: two taps of the same texture at different tile lengths,
  // a mask from the macro band, and a low-frequency advection of the wind-space
  // coordinate (which curves the crests instead of translating them).
  vec2  sf_windUv = snowWindSpace( sf_uv );
  vec2  sf_veer = ( sf_macro.ba * 2.0 - 1.0 ) * ( uSnowScales.w * 2.4 );
  // Coarse drift train: the structure that gives a snowfield its large form.
  // 5x the ripple tile, NOT 3x: at 3x the drift train landed at ~6.7 m, which is
  // within a few percent of the mid band's 7 m tile, and two nearly-equal
  // periods beat against each other into slow blotches. Every band in this
  // shader has to sit at least ~1.7x from its neighbours.
  vec2  sf_sasUv = ( sf_windUv + sf_veer ) / ( uSnowScales.w * 5.0 );
  vec4  sf_sas = texture2D( uSastrugiTex, sf_sasUv + vec2( 0.23, 0.61 ) );
  // Decimetre ripple riding on it, near-field only. 0.5 is the neutral value:
  // (0.5 * 2 - 1) == 0, so on mobile (where this second tap is compiled out) the
  // band simply contributes nothing rather than needing a second code path.
  vec4  sf_sasHi = vec4( 0.5 );
  #ifdef SNOW_RIPPLE2
    sf_sasHi = texture2D( uSastrugiTex, ( sf_windUv + sf_veer ) / uSnowScales.w );
  #endif
  // Patchiness. 0.15 floor, so the smooth pillows really do go almost smooth.
  float sf_sasPatch = 0.15 + 0.85 * smoothstep( 0.30, 0.70, sf_macro.r );

  // PROJECTION VALIDITY.
  // Every snow detail field above is sampled from world XZ, i.e. projected
  // straight down. That projection is degenerate on a vertical surface: it
  // stretches by 1/n.y, so as a face stands up the texture smears into long
  // vertical stripes. That is the streaking seen on the steep valley walls and on
  // the near seracs — it is not aliasing and no amount of mip or fade tuning
  // touches it, because the sample coordinates themselves have collapsed.
  //
  // The honest fix would be a triplanar snow set, but that triples the tap count
  // in the most expensive shader in the frame for surfaces the player never walks
  // on. Instead, fade the projected detail out as the face stands up: steep snow
  // resolves to its geometry (which is where the interesting shape is anyway),
  // and the rock and ice paths — both already triplanar — take over.
  //
  // The gate used to open at n.y = 0.25 and be fully open by 0.75, which left a
  // 41°-70° band of wall carrying half to full-strength projected detail — and at
  // 60° the projection is stretched 2x, which is exactly the diagonal/vertical
  // hatching the valley walls and seracs still showed (worst on the mobile tier,
  // where the coarser tessellation makes each face larger and flatter so a single
  // smeared sample covers more pixels). 0.45-0.86 means anything steeper than
  // ~55° gets essentially none of it and only genuinely walkable ground (< ~31°)
  // gets all of it, which is the only place the projection is honest.
  float sf_flat = smoothstep( 0.45, 0.86, sf_wn.y );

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
  // AMPLITUDE BUDGET — this is the DARK MOTTLING.
  //
  // These weights are all applied to gradients baked at a fixed strength "per
  // texel of the source texture", so a band's *world* slope is its weight divided
  // by its tile length. The macro band is sampled at a 46 m tile and carried a
  // weight of 0.72 — the largest in the set — which asks a 10-15 m drift bank to
  // present the same face slope as a 20 cm ripple. snowPerturb() then tilts the
  // normal by atan(|grad|), so a typical macro gradient of 0.3 x 0.72 tilted flat
  // ground by ~12-25°. With the sun only 30° up, N·L on level snow swings from
  // cos(30-25) = 1.0 down to cos(30+25) = 0.57 — a 2x tonal swing at 10 m scale,
  // which is precisely the large grey-blue "camouflage" patchwork, and once N·L
  // drops under 0.30 the (correctly blue) sky-fill takes over and the patch goes
  // frankly dark. It was never a texture-colour problem: snow albedo here varies
  // by 6%, the mottle was 240%.
  //
  // Measured on the real baked textures over a 26 m patch of level ground
  // (linear luminance percentiles, full lighting model, pre-tonemap):
  //     old weights  p5 0.315  p50 0.726  p95 1.155   p95/p5 = 3.67
  //     these        p5 0.509  p50 0.798  p95 1.063   p95/p5 = 2.09
  // Zeroing each band in turn identified macro as the dominant offender by a
  // wide margin (3.67 -> 2.65 on its own). Real sunlit windblown snow holds
  // roughly a stop of tonal range across a field, which is what 2.09 pre-tonemap
  // lands on; the structure is all still there, it just no longer reads as mud.
  //
  // Still deliberately weighted towards the LOW frequencies — the eye reads snow
  // form from metre-scale drift — but the low band no longer pretends to be a
  // cliff. The fine and ripple bands are halved as well: at 5 mm/texel they were
  // what gave the near field its corduroy / brushed-fabric weave.
  vec2 sf_grad =
      ( sf_fine.ba  * 2.0 - 1.0 ) * ( 0.16 * sf_fadeFine )
    + ( sf_mid.ba   * 2.0 - 1.0 ) * ( 0.20 * sf_fadeMid )
    + ( sf_macro.ba * 2.0 - 1.0 ) * 0.30
    + snowWindUnrot( sf_sas.ba   * 2.0 - 1.0 ) * ( 0.30 * sf_windMask * sf_fadeMid * sf_sasPatch )
    + snowWindUnrot( sf_sasHi.ba * 2.0 - 1.0 ) * ( 0.10 * sf_windMask * sf_fadeRipple * sf_sasPatch );
  sf_grad *= sf_flat;
  // Footprints cut in hard and only ever exist on walkable ground, so they are
  // added after the flatness gate rather than being scaled by it.
  sf_grad += sf_dfGrad * 26.0;
  vec3 sf_snowN = snowPerturb( sf_wn, sf_grad * uSnowLook.z );

  // ---- rock -------------------------------------------------------------
  // Snow sheds off steep ground. The macro noise shifts the snow line locally so
  // the boundary is ragged and snow survives in gullies and behind ribs.
  float sf_steep = 1.0 - sf_wn.y;
  // Jitter reduced from 0.20 to 0.12: at 0.20 the local snow line could wander to
  // 1 - 0.37 = 0.63 n.y (a 51° face) on the terrain material, and combined with
  // the 0.17 blend width the *foot* of the rock ramp reached ground gentle enough
  // to walk on. Snow does not shed off ground you can stand on.
  float sf_thr = uRockLook.x + ( sf_macro.r - 0.5 ) * 0.12;
  float sf_rock = smoothstep( sf_thr, sf_thr + uRockLook.y, sf_steep );
  // HARD SLOPE GATE. Rock albedo is 4-7x darker than snow, so even 5% of it
  // leaking onto level ground reads as a dirt stain — and nothing else in this
  // shader can darken snow that way. This gate is exactly 0 below 0.30x the
  // material's own snow-line threshold and exactly 1 above 0.62x it, so it cannot
  // change any face that was already rock (the ramp proper starts at 1.0x), while
  // making it arithmetically impossible for flat or gently sloping snow to pick up
  // rock tone. Scaling it by the material's own threshold keeps it correct for the
  // boulder material (threshold 0.13, so its snow-covered flat tops stay snow) and
  // for the distant peaks (0.52) without a second uniform.
  sf_rock *= smoothstep( uRockLook.x * 0.30, uRockLook.x * 0.62, sf_steep );

  // Mean linear reflectance of the rock texture, used as the far-distance
  // resolve target and as the fallback when the triplanar taps are skipped.
  const vec3 ROCK_MEAN = vec3( 0.245, 0.232, 0.216 );

  vec3 sf_rockAlb = ROCK_MEAN;
  float sf_rockRough = 0.88;
  vec3 sf_rockN = sf_wn;
  // How much snow has lodged on the rock's own micro-relief (see below).
  float sf_rockCatch = 0.0;
  if ( sf_rock > 0.004 ) {
    vec3 w3 = snowTriWeights( sf_wn );
    vec4 ra = snowTriplanar( uRockAlbedo, sf_wp, w3, uRockLook.z );
    sf_rockAlb = ra.rgb;
    sf_rockRough = ra.a;
    sf_rockN = snowTriNormal( uRockNormal, sf_wp, sf_wn, w3, uRockLook.z, uRockLook.w * sf_fadeMid );

    // Resolve the strata detail towards the rock's mean tone with distance. A
    // 13 m triplanar tile on a wall 400 m away is sub-pixel in two of the three
    // projections, and the beating between them is a large part of the noisy
    // speckle that the far valley wall was showing.
    float rockFar = 1.0 - smoothstep( uDetailFade.y * 0.55, uDetailFade.y * 1.5, sf_dist );
    sf_rockAlb = mix( ROCK_MEAN, sf_rockAlb, 0.30 + 0.70 * rockFar );
    sf_rockRough = mix( 0.86, sf_rockRough, 0.35 + 0.65 * rockFar );

    // SNOW ON THE ROCK. In winter an alpine outcrop is a dark skeleton under a
    // white filigree: snow sits on every upward-facing ledge and packs into every
    // crevice, and the bare stone only shows on the overhangs and the wind-blasted
    // windward faces. Clean bare rock in a snowfield is the single biggest tell
    // that the rock and the snow were authored by two different systems.
    //
    // Keyed off the *detailed* rock normal, not the geometric one, so the
    // accumulation follows the bedding steps and fracture ledges the normal map
    // describes — which is what makes the strata legible.
    // The 0.16 floor is rime and spindrift: at this altitude even a dead-vertical
    // wind-blasted face carries a thin frosting. Without a floor, every steep
    // face came out as clean bare stone, which is the look this is here to kill.
    sf_rockCatch = ( 0.16 + 0.84 * smoothstep( 0.02, 0.50, sf_rockN.y ) )
                 // Patchy: wind strips whole faces bare.
                 * ( 0.45 + 0.55 * smoothstep( 0.30, 0.72, sf_macro.r ) )
                 * uRockSnow;
  }

  // ---- wind-scoured ice -------------------------------------------------
  float sf_ice = 0.0;
  #ifdef SNOW_ICE
    // Exposure to the prevailing wind, biased upward so only crests qualify.
    float sf_expo = dot( normalize( vec3( uWind.x, 0.62, uWind.y ) ), sf_wn );
    // sf_flat matters a lot here. The scour mask is the same top-down projection
    // as every other detail field, so on a vertical face it smears into long
    // vertical bands — and because this mask drives an albedo *and* a roughness
    // change (snow -> pale blue polished ice) rather than just a normal, the
    // smear showed up as hard white/blue vertical striping. That is what the
    // near seracs and cornices were rendering as: what looked like ribbed sheet
    // metal on the ridge crest was wind-scoured ice, projected sideways.
    sf_ice = smoothstep( 0.74, 0.97, sf_expo )
           * smoothstep( 0.42, 0.78, sf_sas.g )
           * uIceLook.x * ( 1.0 - sf_rock ) * sf_flat;
  #endif

  // ---- composite --------------------------------------------------------
  // Self-shadowing of the drift structure. Snow's albedo barely varies; almost
  // all of its visible tonal range is occlusion, so this is what gives the
  // surface form. Without it snow renders as a flat white card.
  // Every band here is distance-faded. It was not, and that was the other half
  // of the far-wall speckle: a 7 m occlusion pattern rendered at 400 m is roughly
  // one texel per pixel with no mip help (it is an arithmetic combination, not a
  // texture fetch), so it aliased into stipple. Only the 46 m macro band, which
  // stays comfortably supra-pixel, survives to the horizon.
  // Gated by sf_flat as well, for the same reason the normal is: on a vertical
  // face these are stripes, and a striped occlusion pattern is even more visible
  // than a striped normal because it survives into the shadowed side.
  // Amplitudes cut by ~40% along with the normal bands they belong to: at
  // 0.16/0.11/0.08 the three could stack to a 35% multiply, and because this is a
  // straight albedo multiply it darkened the *sunlit* side of the mottle as well,
  // adding to a swing the normals had already over-driven. 0.10/0.08/0.05 caps the
  // stack at 23%, which still gives the drift structure its form.
  float sf_ao = 1.0 - sf_flat * (
      ( 1.0 - sf_mid.r ) * 0.10 * sf_fadeMid
    + ( 1.0 - sf_macro.r ) * 0.08
    + ( 1.0 - sf_sas.r ) * 0.05 * sf_windMask * sf_fadeMid * sf_sasPatch );

  vec3 sf_snowAlb = uSnowAlbedo * mix( 0.97, 0.94 + sf_macro.r * 0.06, sf_flat ) * sf_ao;
  // Compacted footprint interiors are denser: darker and bluer. The rim is
  // displaced powder, so it reads brighter than the surface it sits on.
  sf_snowAlb *= 1.0 - sf_df.x * 0.34;
  sf_snowAlb = mix( sf_snowAlb, sf_snowAlb + uSssColor * 0.16, sf_df.y );

  // Lodged snow: slightly duller than the open snowfield (it is thin, shaded by
  // the rock around it and dusted with grit off the stone).
  vec3 sf_rockAlbSnowy = mix( sf_rockAlb, sf_snowAlb * 0.9, sf_rockCatch );
  float sf_rockRoughSnowy = mix( sf_rockRough, uSnowLook.w, sf_rockCatch );
  // The lodged snow lies flat, so it partly fills in the rock's micro-relief.
  vec3 sf_rockNSnowy = normalize( mix( sf_rockN, sf_snowN, sf_rockCatch * 0.6 ) );

  vec3 sf_albedo = mix( sf_snowAlb, sf_rockAlbSnowy, sf_rock );
  sf_albedo = mix( sf_albedo, uIceColor, sf_ice * 0.85 );

  // Fresh snow is a diffuse mess (high roughness); wind pack and ice are far
  // smoother, which is what makes ridges catch the sun as hard highlights.
  // The wind-pack polish is faded with distance too: a sub-pixel roughness
  // pattern turns into specular sparkle noise, which is the worst kind of alias.
  float sf_rough = uSnowLook.w * ( 0.9 + 0.1 * mix( 0.5, sf_fine.r, sf_flat ) )
                 - sf_sas.g * 0.16 * sf_windMask * sf_fadeMid;
  sf_rough = mix( sf_rough, sf_rockRoughSnowy, sf_rock );
  sf_rough = mix( sf_rough, uIceLook.y, sf_ice );

  vec3 sf_N = normalize( mix( sf_snowN, sf_rockNSnowy, sf_rock ) );
  // Ice is polished flat, so pull the normal back towards the geometric one.
  sf_N = normalize( mix( sf_N, sf_wn, sf_ice * uIceLook.w ) );

  // From here on "rock" means BARE rock: everywhere snow has lodged, the lighting
  // terms below (wrapped subsurface, sky fill, sparkle) should behave as snow,
  // because that is what the light is actually hitting.
  sf_rock *= 1.0 - sf_rockCatch;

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
  //
  // The rock deduction used to be 0.55, i.e. exposed rock received less than half
  // the skylight the snow beside it did. There is no physical basis for that:
  // rock and snow under the same patch of sky receive the same irradiance and the
  // albedo difference is already carried by diffuseColor. All the deduction did
  // was take an already-dark surface and halve it again, which is a large part of
  // why the outcrops read as holes. 0.2 is kept only because the snow figure
  // stands in for multi-bounce between snow slopes, which rock does not get.
  //
  // SELF-SHADOWING BY NORMAL. getShadowMask() only knows about *geometric*
  // occlusion. A micro-face on the lee side of a drift is just as unlit by the
  // sun — and it still sees the whole sky dome, so it must receive the same
  // skylight fill. Gating this term on the shadow map alone meant every lump and
  // every ripple on the snowfield had a fill-free dark side lit by nothing but
  // the IBL, which is why the surface read as blue-grey mottle instead of white
  // snow, and why a slope merely facing away from the sun went almost black.
  //
  // This CANNOT affect the character's cast shadow. Flat ground under the
  // character has N·L ≈ 0.55, so smoothstep() saturates and the self-shadow term
  // is exactly 0 there; inside the cast shadow (1 - sf_shadow) is already 1. The
  // sunlit and the shadowed side of that shadow edge are both bit-identical to
  // before this change.
  float sf_sunOcc = max(
    1.0 - sf_shadow,
    ( 1.0 - smoothstep( -0.15, 0.30, sf_ndl ) ) * sf_shadow
  );
  float sf_skyFill = ( 0.5 + 0.5 * saturate( sf_N.y ) ) * sf_sunOcc;
  reflectedLight.indirectDiffuse +=
    diffuseColor.rgb * uSkyColor * ( sf_skyFill * ( 1.0 - sf_rock * 0.2 ) * uSnowLook.y * 0.55 );

  // SNOWFIELD BOUNCE.
  // The ground in this level is a 90%-reflectance mirror for diffuse light, and it
  // fills the entire lower hemisphere. Anything whose normal points away from the
  // sky — the flank of a boulder, a rock wall, the underside of a cornice — is
  // therefore lit from BELOW nearly as strongly as it is lit from above. This is
  // the single reason rock in a snowfield is never black, and its absence is what
  // made the outcrops read as holes punched in the world rather than as stone.
  //
  // Weighted by (1 - N.y)² so it is a vertical-surface term: flat snowfield gets
  // essentially none of it, which is exactly why it cannot touch the contrast of
  // the character's cast shadow — that shadow lands on ground with N.y ≈ 1. It is
  // deliberately NOT gated on this pixel's shadow mask either, because the snow
  // doing the bouncing is out in the sun even when this pixel is not.
  float sf_up = saturate( sf_N.y );
  float sf_bounce = ( 1.0 - sf_up ) * ( 1.0 - sf_up );
  reflectedLight.indirectDiffuse +=
    diffuseColor.rgb * uSssColor * uSunColor * ( sf_bounce * 0.42 );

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
      // sf_flat because the glint field is the same top-down projection as
      // everything else and streaks on a vertical face.
      uSunColor * ( g * uSnowLook.x * sf_fadeFine * sf_flat * sf_shadow * ( 1.0 - sf_rock ) );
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
  /** How readily snow lodges on the rock micro-relief. 0 = clean bare stone. */
  rockSnow?: number;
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
  // Fine = 1.4 m tile (≈ 5 mm/texel), mid = 7 m, macro = 46 m, and the sastrugi
  // BASE tile is 2.1 m — the shader samples it twice, at this length for the
  // decimetre ripple and at 3.2x it (≈ 6.7 m) for the drift train it rides on.
  // BASE tile is 2.4 m — the shader samples it twice, at this length for the
  // decimetre ripple and at 5x it (12 m) for the drift train it rides on. The old
  // single band at 3.2 m sat between the two and so was neither, which is why it
  // read as one uniform corduroy weave. Final spread: 1.4 / 2.4 / 7 / 12 / 46 m.
  scales: [1.4, 7.0, 46.0, 2.4],
  sparkle: 1.0,
  sss: 0.34,
  normalStrength: 1.0,
  roughness: 0.78,
  rockThreshold: 0.47, // matches SURFACE_ROCK_SLOPE in heightfield.ts (1 - 0.53)
  rockWidth: 0.17,
  rockTile: 0.075, // ≈ 13 m per rock tile
  rockNormalStrength: 1.1,
  rockSnow: 0.62,
  ice: 1.0,
  iceRoughness: 0.16,
  iceReflection: 0.5,
  iceFlatten: 0.7,
  // The mid band has to be gone WELL before the far valley wall (200-400 m out) or
  // its sub-pixel structure aliases into the speckle that wall was showing. 150 m
  // was not well before anything: the fade only *started* at 0.35 x 150 = 52 m and
  // the band was still at half strength at 100 m, so a 70 cm lump field was being
  // resolved at roughly one texel per pixel across the whole mid ground. At 100 m
  // (fade starting at 30 m) the mid band is finished at less than half the distance
  // to the nearest thing the eye reads as "far", and the 46 m macro band — which
  // stays comfortably supra-pixel — carries the surface from there to the horizon.
  fade: [22, 100],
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
  // Second sastrugi octave costs one extra texture tap. Mobile keeps only the
  // coarse drift train, which is the band that carries the form anyway.
  const ripple2 = q.tier !== 'mobile';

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
    uRockSnow: { value: L.rockSnow },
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
    if (ripple2) shader.fragmentShader = `#define SNOW_RIPPLE2\n${shader.fragmentShader}`;
  };

  // Without this, three reuses one compiled program for every variant of this
  // material and the defines from whichever compiled first would win.
  mat.customProgramCacheKey = () =>
    `snow|${parallax ? 1 : 0}${ice ? 1 : 0}${sparkle ? 1 : 0}${ripple2 ? 1 : 0}|${
      L.flatShading ? 1 : 0
    }`;

  return mat;
}
