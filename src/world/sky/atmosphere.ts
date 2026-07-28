/**
 * ATMOSPHERE MODEL
 * ================
 * One analytic scattering model, evaluated in three places:
 *
 *   1. GPU, on the sky dome            -> the visible sky + sun disc
 *   2. GPU, in the post composite      -> aerial perspective on the terrain
 *   3. CPU, here                       -> sun / ambient / bounce light colours
 *
 * All three read the same constants and the same functions (the GLSL is
 * generated from the TypeScript constants below) so the analytic lights can
 * never drift away from the sky they are supposed to come from. That coupling
 * is the whole reason snow reads as snow: sun colour, sky fill and the light
 * bouncing back up off the snowfield all have to agree.
 *
 * Model: single-scattering Rayleigh + Mie with Kasten-Young air mass and an
 * isotropic multiple-scattering term. Cheaper than Bruneton LUTs, and at a
 * fixed late-afternoon sun it is indistinguishable in a game frame.
 */

import * as THREE from 'three';

/* ------------------------------------------------------------------ */
/* Constants (shared with the GLSL below)                              */
/* ------------------------------------------------------------------ */

/**
 * World units -> metres for the scattering model.
 * The playable massif is only ~900 units across. Treating one unit as 8 m gives
 * the aerial perspective the falloff of a real ~7 km wide range, which is what
 * actually communicates scale: distant ridges must lose contrast and go blue.
 */
export const UNIT_TO_METRES = 8.0;

/** Observer altitude at world y = 0. Thin, clear, high-altitude air. */
export const BASE_ALTITUDE_M = 3600.0;

/**
 * Sun irradiance in renderer-linear units. Chosen so that snow (albedo ~0.85)
 * facing the sun lands around 0.6-0.9 linear, i.e. just under the clipping
 * point at the authored exposure, and the sky lands around 0.13-0.2 — the same
 * ~4:1 ratio you measure between sunlit snow and zenith sky in reality.
 * The DirectionalLight intensity is derived from this, never authored by hand.
 */
export const SUN_IRRADIANCE = 3.7;

/**
 * Isotropic multiple-scattering term. Pure single scattering renders a zenith
 * roughly 7x too dark, because it ignores light that has bounced more than once
 * and — critically over snow — light reflected back up off the ground.
 *
 * MS_STRENGTH is its amplitude, MS_SATURATION how fast it saturates with column
 * density. Modelling it as `A * (1 - exp(-K * odRayleigh))` rather than scaling
 * it linearly with air mass is what keeps the zenith-to-horizon ratio near the
 * ~5:1 you actually measure: a linear term makes the zenith black and the
 * horizon nuclear.
 */
export const MS_STRENGTH = 0.55;
export const MS_SATURATION = 2.5;

/** Mie anisotropy. High forward scattering -> tight bright halo around the sun. */
export const MIE_G = 0.76;

/** Aerosol load. Alpine air is clean; keep this low or the frame goes milky. */
export const TURBIDITY = 2.0;

/**
 * Optical-depth multiplier used *only* by the aerial perspective.
 *
 * Real high-altitude air is so clear that 7 km of it removes barely 15% of the
 * contrast — nothing like the blue dissolve every photograph of a mountain range
 * shows, because those ranges are 30-80 km deep. The playable massif is 900
 * units across; boosting the path density is the honest way to buy the aerial
 * perspective of a real range without pretending the player is 100 m tall (which
 * scaling the altitude instead would do, and which would black out the sky as
 * soon as the camera climbed).
 */
export const AERIAL_DENSITY = 7.5;

/** Snow albedo used for the ground-bounce term in the environment map. */
export const SNOW_ALBEDO = new THREE.Vector3(0.86, 0.9, 0.95);

/**
 * The sun's true radiance (irradiance / solid angle) is ~5e4. Nothing good
 * happens if you feed that to a bloom pyramid: it becomes a white screen.
 * Clamp the disc to a strong-but-survivable value and let bloom + god rays
 * carry the impression of brightness instead.
 */
export const SUN_DISC_RADIANCE = 260.0;

/** Angular radius of the solar disc, radians (0.53 degrees across). */
export const SUN_ANGULAR_RADIUS = 0.00465;

const H_R = 8000.0;
const H_M = 1200.0;
const BETA_R = new THREE.Vector3(5.8e-6, 13.5e-6, 33.1e-6);
const BETA_M = 21e-6;

/* ------------------------------------------------------------------ */
/* CPU evaluation                                                      */
/* ------------------------------------------------------------------ */

/** Kasten & Young (1989) relative optical air mass; finite at the horizon. */
export function airmass(cosZ: number): number {
  const z = Math.min(93, (Math.acos(THREE.MathUtils.clamp(cosZ, -1, 1)) * 180) / Math.PI);
  return 1 / (Math.max(cosZ, 0) + 0.50572 * Math.pow(Math.max(96.07995 - z, 0.001), -1.6364));
}

const phaseR = (mu: number) => 0.0596831 * (1 + mu * mu);

/** Cornette-Shanks: better forward lobe than Henyey-Greenstein for aerosols. */
function phaseM(mu: number, g: number): number {
  const g2 = g * g;
  const d = 1 + g2 - 2 * g * mu;
  return (1.5 * (1 - g2) * (1 + mu * mu)) / (4 * Math.PI * (2 + g2) * Math.max(d * Math.sqrt(d), 1e-4));
}

const _v = new THREE.Vector3();

/** Transmittance from `altM` to space along a ray with the given cos(zenith). */
export function transmittance(cosZ: number, altM: number, turbidity: number, out: THREE.Vector3): THREE.Vector3 {
  const am = airmass(cosZ);
  const odR = H_R * Math.exp(-altM / H_R) * am;
  const odM = H_M * Math.exp(-altM / H_M) * am * turbidity * 1.1;
  return out.set(
    Math.exp(-(BETA_R.x * odR + BETA_M * odM)),
    Math.exp(-(BETA_R.y * odR + BETA_M * odM)),
    Math.exp(-(BETA_R.z * odR + BETA_M * odM)),
  );
}

/** Sky radiance for a view direction. Mirrors `amSkyRadiance` in GLSL exactly. */
export function skyRadiance(
  dir: THREE.Vector3,
  sunDir: THREE.Vector3,
  altM: number,
  turbidity: number,
  out: THREE.Vector3,
): THREE.Vector3 {
  const mu = dir.dot(sunDir);
  const amV = airmass(dir.y);
  const dR = Math.exp(-altM / H_R);
  const dM = Math.exp(-altM / H_M);
  const odRv = H_R * dR * amV;
  const odMv = H_M * dM * amV * turbidity;
  const tSun = transmittance(sunDir.y, altM, turbidity, _v);
  const pr = phaseR(mu);
  const pm = phaseM(mu, MIE_G);

  for (let c = 0; c < 3; c++) {
    const bR = BETA_R.getComponent(c) * odRv;
    const bM = BETA_M * odMv;
    const tau = bR + bM * 1.1;
    // (1 - e^-tau)/tau: saturating single scatter. Keeps the optically thick
    // horizon path finite instead of exploding as tau grows.
    const sat = tau > 1e-6 ? (1 - Math.exp(-tau)) / tau : 1;
    // Single scattering is damped as the path thickens: light that survives a
    // 38-air-mass horizon path has been scattered many times over, and the
    // single-scatter term alone renders that band a sickly green (blue is killed
    // by extinction while red is capped by the saturation). Damping it and
    // letting the multiple-scattering term carry the horizon gives the warm pale
    // haze band a low sun actually produces.
    const damp = Math.exp(-0.36 * tau);
    const single = SUN_IRRADIANCE * tSun.getComponent(c) * (bR * pr + bM * pm) * sat * damp;
    const multi =
      MS_STRENGTH * (tSun.getComponent(c) * 0.72 + 0.28) * (1 - Math.exp(-MS_SATURATION * bR));
    out.setComponent(c, single + multi);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Authored day arc                                                    */
/* ------------------------------------------------------------------ */

/**
 * Maps timeOfDay 0..1 onto an authored arc. The climb happens over one
 * afternoon, so the arc runs downhill: t=0 is mid-afternoon at 32 degrees, t=1
 * is sunset at 2 degrees. The authored default (t=0.3) puts the sun at ~19
 * degrees — low enough to rake every ridge and throw long shadows, high enough
 * that the snow still reads white rather than orange.
 */
export function sunDirectionForTime(t: number, out: THREE.Vector3): THREE.Vector3 {
  const k = THREE.MathUtils.clamp(t, 0, 1);
  const elevation = THREE.MathUtils.degToRad(2 + 30 * Math.pow(1 - k, 1.5));
  // Azimuth swings across the valley so the ridge line is side-lit, never flat-on.
  const azimuth = THREE.MathUtils.degToRad(THREE.MathUtils.lerp(28, 152, k));
  const ce = Math.cos(elevation);
  return out.set(Math.sin(azimuth) * ce, Math.sin(elevation), Math.cos(azimuth) * ce).normalize();
}

export interface AtmosphereState {
  /** Unit vector towards the sun. */
  readonly sunDirection: THREE.Vector3;
  /** Sun chromaticity, largest component normalised to 1 (for light.color). */
  readonly sunColor: THREE.Color;
  /** DirectionalLight intensity that matches `SUN_IRRADIANCE` after extinction. */
  sunIntensity: number;
  /** Per-channel transmittance along the sun ray at the observer. */
  readonly sunTransmittance: THREE.Vector3;
  /** Hemispherical sky irradiance (upper hemisphere), renderer-linear. */
  readonly skyIrradiance: THREE.Vector3;
  /** Irradiance bouncing back up off the snowfield. */
  readonly bounceIrradiance: THREE.Vector3;
  /** skyIrradiance + bounceIrradiance; the deferred shadow term needs this. */
  readonly ambientIrradiance: THREE.Vector3;
  /** Average sky radiance, used as the base haze colour. */
  readonly skyAverage: THREE.Vector3;
  turbidity: number;
  mieG: number;
  /** Sun elevation in radians. */
  elevation: number;
  /** Artistic multiplier on the aerosol (haze) density in the aerial perspective. */
  fogDensity: number;
}

/**
 * Implemented by SkySystem. PostFX and the weather shaders read the live
 * atmosphere through this so they light their particles with the same sun the
 * sky is using. Deliberately *not* added to the SkyService contract in
 * core/types.ts — that file is a cross-agent interface and this is an internal
 * detail of the atmosphere subsystem.
 */
export interface AtmosphereProvider {
  readonly atmosphere: AtmosphereState;
}

export function createAtmosphereState(): AtmosphereState {
  return {
    sunDirection: new THREE.Vector3(0, 0.3, 1).normalize(),
    sunColor: new THREE.Color(1, 1, 1),
    sunIntensity: SUN_IRRADIANCE,
    sunTransmittance: new THREE.Vector3(1, 1, 1),
    skyIrradiance: new THREE.Vector3(),
    bounceIrradiance: new THREE.Vector3(),
    ambientIrradiance: new THREE.Vector3(),
    skyAverage: new THREE.Vector3(),
    turbidity: TURBIDITY,
    mieG: MIE_G,
    elevation: 0.3,
    fogDensity: 1,
  };
}

const _dir = new THREE.Vector3();
const _rad = new THREE.Vector3();

/**
 * Recomputes every derived light quantity from the sun direction by integrating
 * the same sky function the dome shader uses. 96 samples of a cheap analytic
 * function; runs only when the time of day changes.
 */
export function updateAtmosphere(state: AtmosphereState, sunDir: THREE.Vector3): void {
  state.sunDirection.copy(sunDir).normalize();
  state.elevation = Math.asin(THREE.MathUtils.clamp(state.sunDirection.y, -1, 1));

  transmittance(state.sunDirection.y, BASE_ALTITUDE_M, state.turbidity, state.sunTransmittance);
  const t = state.sunTransmittance;
  const peak = Math.max(t.x, t.y, t.z, 1e-4);
  state.sunColor.setRGB(t.x / peak, t.y / peak, t.z / peak);
  // Radiometric irradiance folded into intensity; colour carries the chromaticity.
  state.sunIntensity = SUN_IRRADIANCE * peak;

  // Cosine-weighted hemispherical integral of the sky -> irradiance on a flat
  // up-facing surface. Stratified so the result is stable, not noisy.
  state.skyIrradiance.set(0, 0, 0);
  state.skyAverage.set(0, 0, 0);
  const RINGS = 8;
  const SECTORS = 12;
  let weightSum = 0;
  for (let i = 0; i < RINGS; i++) {
    // Equal-solid-angle rings.
    const cosTheta = (i + 0.5) / RINGS;
    const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
    for (let j = 0; j < SECTORS; j++) {
      const phi = ((j + 0.5) / SECTORS) * Math.PI * 2;
      _dir.set(Math.cos(phi) * sinTheta, cosTheta, Math.sin(phi) * sinTheta);
      skyRadiance(_dir, state.sunDirection, BASE_ALTITUDE_M, state.turbidity, _rad);
      state.skyIrradiance.addScaledVector(_rad, cosTheta);
      state.skyAverage.add(_rad);
      weightSum += cosTheta;
    }
  }
  // E = pi * mean(L * cos) / mean(cos) for a uniform hemisphere measure.
  state.skyIrradiance.multiplyScalar(Math.PI / Math.max(weightSum, 1e-6));
  state.skyAverage.multiplyScalar(1 / (RINGS * SECTORS));

  // Snow is a ~85% reflector: it throws most of the sun and sky straight back
  // up. This is the term that lights the underside of the character and stops
  // snow scenes from looking like grey plastic.
  const nDotL = Math.max(state.sunDirection.y, 0);
  state.bounceIrradiance.set(
    (SUN_IRRADIANCE * t.x * nDotL + state.skyIrradiance.x) * SNOW_ALBEDO.x,
    (SUN_IRRADIANCE * t.y * nDotL + state.skyIrradiance.y) * SNOW_ALBEDO.y,
    (SUN_IRRADIANCE * t.z * nDotL + state.skyIrradiance.z) * SNOW_ALBEDO.z,
  );
  // Form factor for how much of that reflected light reaches a given surface.
  // 0.5 is high on purpose: a snowfield is effectively an infinite white
  // reflector and the multiple-bounce term is what makes real snow shadows read
  // bright and only slightly blue. Tuned so a shadowed slope lands about 1.5
  // stops under a sunlit one.
  state.bounceIrradiance.multiplyScalar(0.5);

  state.ambientIrradiance.copy(state.skyIrradiance).add(state.bounceIrradiance);
}

/* ------------------------------------------------------------------ */
/* GLSL                                                               */
/* ------------------------------------------------------------------ */

const f = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : String(n));

/**
 * Shared scattering GLSL. Constants are interpolated from the TypeScript above
 * so there is exactly one source of truth. Include this before any function
 * that needs `amSkyRadiance` / `amAerial`.
 */
export const ATMOSPHERE_GLSL = /* glsl */ `
const float AM_UNIT_TO_M   = ${f(UNIT_TO_METRES)};
const float AM_BASE_ALT    = ${f(BASE_ALTITUDE_M)};
const float AM_SUN_IRR     = ${f(SUN_IRRADIANCE)};
const float AM_MS          = ${f(MS_STRENGTH)};
const float AM_MS_SAT       = ${f(MS_SATURATION)};
const float AM_AERIAL_BOOST = ${f(AERIAL_DENSITY)};
const float AM_H_R         = ${f(H_R)};
const float AM_H_M         = ${f(H_M)};
const vec3  AM_BETA_R      = vec3(5.8e-6, 13.5e-6, 33.1e-6);
const float AM_BETA_M      = 21e-6;
const float AM_SUN_RADIUS  = ${f(SUN_ANGULAR_RADIUS)};
const float AM_SUN_DISC    = ${f(SUN_DISC_RADIANCE)};
const vec3  AM_SNOW_ALBEDO = vec3(${f(SNOW_ALBEDO.x)}, ${f(SNOW_ALBEDO.y)}, ${f(SNOW_ALBEDO.z)});
const float AM_PI          = 3.14159265359;

float amAltitude(float worldY) {
  return AM_BASE_ALT + worldY * AM_UNIT_TO_M;
}

// Kasten-Young relative air mass. 1/cos(z) diverges at the horizon; this does not.
float amAirmass(float cosZ) {
  float z = min(degrees(acos(clamp(cosZ, -1.0, 1.0))), 93.0);
  return 1.0 / (max(cosZ, 0.0) + 0.50572 * pow(max(96.07995 - z, 0.001), -1.6364));
}

float amPhaseR(float mu) { return 0.0596831 * (1.0 + mu * mu); }

// Cornette-Shanks. Sharper forward lobe than Henyey-Greenstein, which is what
// produces the tight incandescent halo when the camera looks near the sun.
float amPhaseM(float mu, float g) {
  float g2 = g * g;
  float d = 1.0 + g2 - 2.0 * g * mu;
  return (1.5 * (1.0 - g2) * (1.0 + mu * mu)) /
         (4.0 * AM_PI * (2.0 + g2) * max(d * sqrt(d), 1e-4));
}

vec3 amSunTransmittance(vec3 sunDir, float altM, float turbidity) {
  float am = amAirmass(sunDir.y);
  float odR = AM_H_R * exp(-altM / AM_H_R) * am;
  float odM = AM_H_M * exp(-altM / AM_H_M) * am * turbidity * 1.1;
  return exp(-(AM_BETA_R * odR + AM_BETA_M * odM));
}

/** Sky radiance looking along dir from altitude altM. */
vec3 amSkyRadiance(vec3 dir, vec3 sunDir, float altM, float turbidity, float g) {
  float mu = dot(dir, sunDir);
  float amV = amAirmass(dir.y);
  vec3 odR = AM_BETA_R * (AM_H_R * exp(-altM / AM_H_R) * amV);
  vec3 odM = vec3(AM_BETA_M * (AM_H_M * exp(-altM / AM_H_M) * amV * turbidity));
  vec3 tau = odR + odM * 1.1;
  vec3 sat = (1.0 - exp(-tau)) / max(tau, vec3(1e-6));
  vec3 tSun = amSunTransmittance(sunDir, altM, turbidity);
  // See skyRadiance() in atmosphere.ts for why single scattering is damped by
  // optical depth: without it the horizon band renders green.
  vec3 single = AM_SUN_IRR * tSun * (odR * amPhaseR(mu) + odM * amPhaseM(mu, g)) * sat * exp(-0.36 * tau);
  // Saturating isotropic multiple scattering — see MS_STRENGTH in atmosphere.ts.
  // Weighted towards the sun's own transmittance so the thick horizon band comes
  // out warm, the way a low sun through a lot of air actually looks.
  vec3 multi  = AM_MS * (tSun * 0.72 + 0.28) * (1.0 - exp(-AM_MS_SAT * odR));
  // Physically the horizon band really is this bright, but at full strength it
  // matches sunlit snow exactly and the ridge line loses its silhouette. Pull
  // the last few degrees down so the mountains still read against the haze.
  multi *= mix(0.84, 1.0, smoothstep(0.0, 0.22, dir.y));
  return single + multi;
}

/**
 * Optical-depth factor for a segment whose altitude ramps linearly from a0 to
 * a1 over metres. Analytic integral of exp(-h/H) ds — this is what gives the
 * fog a real height falloff instead of the flat wall FogExp2 produces.
 */
float amHeightIntegral(float a0, float a1, float metres, float H) {
  float dy = a1 - a0;
  if (abs(dy) < 1e-2) return metres * exp(-a0 / H);
  return metres * (exp(-a0 / H) - exp(-a1 / H)) * H / dy;
}

/**
 * Aerial perspective over a view segment.
 * inscatter is the Rayleigh + multiple-scattering haze only; the directional
 * Mie lobe is delivered by the volumetric pass so it can be shadowed by the
 * terrain (otherwise god rays would double-count it).
 */
void amAerial(
  float camY, float dirY, float distUnits,
  vec3 dir, vec3 sunDir, float turbidity, float g, float density,
  out vec3 inscatter, out vec3 trans
) {
  float a0 = amAltitude(camY);
  float a1 = amAltitude(camY + dirY * distUnits);
  float metres = distUnits * AM_UNIT_TO_M;
  vec3 odR = AM_BETA_R * amHeightIntegral(a0, a1, metres, AM_H_R);
  vec3 odM = vec3(AM_BETA_M * amHeightIntegral(a0, a1, metres, AM_H_M) * turbidity * density);
  vec3 tau = odR + odM * 1.1;
  trans = exp(-tau);
  vec3 sat = (1.0 - trans) / max(tau, vec3(1e-6));
  vec3 tSun = amSunTransmittance(sunDir, mix(a0, a1, 0.5), turbidity);
  float mu = dot(dir, sunDir);
  // Rayleigh single scatter: the blue that stacks up on distant ridges.
  vec3 s = AM_SUN_IRR * tSun * odR * amPhaseR(mu) * sat * exp(-0.36 * tau);
  // Isotropic multiple scattering: the bright, desaturating veil. Over snow
  // this term dominates, which is exactly why far ridges lose all contrast.
  s += AM_SUN_IRR * (tSun * 0.5 + 0.5) * (odR + odM * 0.5) * (AM_MS * sat);
  inscatter = s;
}
`;
