import * as THREE from 'three';
import type { AtmosphereProvider, AtmosphereState } from './sky/atmosphere';
import {
  SUN_IRRADIANCE,
  createAtmosphereState,
  sunDirectionForTime,
  updateAtmosphere,
} from './sky/atmosphere';
import { createCloudBands, createCloudDeck, createCloudTexture, createCloudUniforms } from './sky/clouds';
import { createSkyDome, createSkyUniforms } from './sky/skyDome';
import type { GameContext, QualitySettings, SkyService, System } from '../core/types';

/**
 * SKY, ATMOSPHERE AND LIGHTING
 * ============================
 * Owns everything that decides what colour the world is:
 *
 *   - a per-pixel scattering dome (deep saturated zenith, warm low sun, bright
 *     horizon haze) authored for a late-afternoon high-altitude look;
 *   - an environment map generated from that same dome, so PBR materials get
 *     real image-based lighting. Without this, snow renders as grey plastic no
 *     matter how good the material is;
 *   - the light rig: warm sun key, sky fill through the IBL, and a bounce term
 *     from the snowfield that lights the character from below. Snow is an 85%
 *     reflector — the underlight is the signature of a real snow scene;
 *   - a stabilised, texel-snapped shadow frustum that follows the player, sized
 *     from quality.shadowMapSize / shadowCascades;
 *   - cloud staging: a sea of cloud far below the ridge line and torn bands
 *     drifting through the peaks.
 *
 * The aerial perspective that goes with all of this lives in PostFXSystem,
 * because it has to be applied to materials this agent does not own. Both read
 * the same model from sky/atmosphere.ts.
 */
export class SkySystem implements System, SkyService, AtmosphereProvider {
  readonly name = 'sky';
  readonly order = 10;

  readonly sunDirection = new THREE.Vector3(0.42, 0.5, 0.76).normalize();
  readonly sunColor = new THREE.Color(1.0, 0.94, 0.84);
  readonly atmosphere: AtmosphereState = createAtmosphereState();

  private ctx!: GameContext;
  private sun!: THREE.DirectionalLight;
  private bounce!: THREE.DirectionalLight;
  private fill!: THREE.HemisphereLight;
  private interreflect!: THREE.AmbientLight;
  private dome?: THREE.Mesh;
  private skyUniforms = createSkyUniforms();
  private cloudUniforms = createCloudUniforms(createCloudTexture(256));
  private deck?: THREE.Mesh;
  private bands?: THREE.Group;
  private pmrem?: THREE.PMREMGenerator;
  private envScene?: THREE.Scene;
  private envRT?: THREE.WebGLRenderTarget;
  /**
   * Authored moment in the day arc.
   *
   * THIS NUMBER DECIDES WHETHER THE GAME HAS SHADOWS AT ALL. The route runs up a
   * valley with a high ridge to its east, and the authored arc swings the sun's
   * azimuth from 28 degrees (t=0) round to 152 degrees (t=1) while dropping its
   * elevation from 32 degrees to 2. Ray-marching the heightfield up-sun from
   * every checkpoint shows the sun only clears that ridge for t <= ~0.06:
   *
   *   t=0.00  elev 32.0  azi  28   5/5 checkpoints in sun
   *   t=0.05  elev 29.8  azi  34   5/5
   *   t=0.10  elev 27.6  azi  40   2/5
   *   t=0.30  elev 19.6  azi  65   1/5   <-- the previous default
   *   t>=0.55                      0/5
   *
   * At the old 0.3 the entire playable corridor sat inside the mountain's own
   * shadow, so every surface in frame was lit by ambient alone and *nothing could
   * cast a shadow onto anything*. That, not the shadow map, was the reason the
   * character floated and the platforms read as cut-outs.
   *
   * t=0 (32 degrees elevation) is the only point on the arc with real margin, and
   * 32 degrees still throws a shadow 1.6x an object's height — plenty to ground
   * it. See also `applyAuthoredSun()` for the azimuth mirror.
   */
  private timeOfDay = 0;
  private shadowRadius = 70;
  private warnedFog = false;
  private readonly focusPoint = new THREE.Vector3();

  /* --------------------------------------------------------------- */

  init(ctx: GameContext): void {
    this.ctx = ctx;
    const { scene, renderer } = ctx;

    // PCF rather than the engine default of VSM: VSM's light bleeding is brutal
    // on snow (bright, low-contrast, mostly flat) and it cannot hold the crisp
    // contact shadow under the character's feet, which is the one shadow the
    // player actually reads. (PCFSoftShadowMap is deprecated in this version of
    // three and silently falls back to PCF, so ask for PCF directly.)
    renderer.shadowMap.type = THREE.PCFShadowMap;

    // Fog is done deferred in PostFX with real height falloff and inscatter;
    // FogExp2 would fight it and flatten the distance.
    scene.fog = null;
    scene.background = null;

    this.applyAuthoredSun();

    /* --- sky dome ---------------------------------------------- */
    this.dome = createSkyDome(this.skyUniforms, 5000);
    scene.add(this.dome);

    /* --- clouds ------------------------------------------------ */
    this.deck = createCloudDeck(this.cloudUniforms);
    // Well below the traversable valley floor so the player is always looking
    // down on it: that single relationship is what says "high altitude".
    this.deck.position.y = -120;
    scene.add(this.deck);
    this.bands = createCloudBands(this.cloudUniforms);
    scene.add(this.bands);

    /* --- lights ------------------------------------------------ */
    this.sun = new THREE.DirectionalLight(this.sunColor, this.atmosphere.sunIntensity);
    this.sun.castShadow = true;
    this.sun.shadow.camera.near = 1;
    this.sun.shadow.camera.far = 1500;
    scene.add(this.sun, this.sun.target);

    // Light bouncing back up off the snowfield. The environment map already
    // carries most of this; the explicit light is a directional kicker so the
    // underside of the character and the flag reads even on materials that do
    // not respond to IBL.
    this.bounce = new THREE.DirectionalLight(0xffffff, 0.2);
    this.bounce.castShadow = false;
    scene.add(this.bounce, this.bounce.target);

    // Insurance for any material that ignores scene.environment. Deliberately
    // weak: stacking a hemisphere light on top of correct IBL is exactly how
    // you get the flat, washed-out ambient this frame had before.
    // Another unshadowed flat term, so it is deliberately tiny: see the note on
    // interreflect in pushUniforms() for why every one of these costs shadow
    // contrast one-for-one.
    this.fill = new THREE.HemisphereLight(0xbcd9ff, 0xfaf6ee, 0.05);
    scene.add(this.fill);

    // Snow interreflection. A snowfield bounces light between its own slopes
    // many times over, which is why real snow shadows are bright and only
    // *slightly* blue. Sky-only IBL makes them dark and violently blue, so this
    // near-white isotropic term stands in for the second and later bounces.
    this.interreflect = new THREE.AmbientLight(0xffffff, 0.2);
    scene.add(this.interreflect);

    this.applyShadowSettings(ctx.quality);
    this.pushUniforms();
    this.buildEnvironment();

    ctx.services.set('sky', this);
  }

  /* --------------------------------------------------------------- */
  /* Environment map                                                 */
  /* --------------------------------------------------------------- */

  /**
   * Renders the dome into a PMREM and installs it as scene.environment.
   * Because it is the *same shader*, the image-based lighting is guaranteed to
   * agree with the visible sky, including the bright lower hemisphere that
   * stands in for the snowfield.
   */
  private buildEnvironment(): void {
    const { renderer, scene } = this.ctx;
    try {
      if (!this.pmrem) {
        this.pmrem = new THREE.PMREMGenerator(renderer);
        this.pmrem.compileEquirectangularShader();
      }
      if (!this.envScene) {
        this.envScene = new THREE.Scene();
        // A small copy of the dome: PMREM's internal cube camera has a modest
        // near/far, and the geometry has to sit inside it.
        this.envScene.add(createSkyDome(this.skyUniforms, 400));
      }
      const prev = this.envRT;
      const rt = this.pmrem.fromScene(this.envScene, 0, 1, 4000);
      this.envRT = rt;
      scene.environment = rt.texture;
      // The IBL is the largest single *unshadowed* contribution in the frame, so
      // it directly sets the ceiling on how deep any shadow can go. 0.82 keeps
      // the sky-lit blue in the shadows and the snow-bounce underlight on the
      // character, while leaving room for the sun to actually make a difference.
      scene.environmentIntensity = 0.82;
      prev?.dispose();
    } catch (err) {
      console.warn('[sky] environment map generation failed; falling back to hemisphere fill', err);
      // Without IBL the frame would go dull, so compensate with the cheap fill.
      this.fill.intensity = 0.85;
    }
  }

  /* --------------------------------------------------------------- */
  /* Shadows                                                         */
  /* --------------------------------------------------------------- */

  /**
   * quality.shadowCascades is honoured as "how tight is the near cascade":
   * three's forward renderer has no cascade selection in the shader, so instead
   * of N overlapping maps (which double-count the sun and produce banded
   * penumbras) this keeps one high-resolution map fitted to the innermost
   * cascade's worth of world around the player, and PostFX picks up the
   * remaining distance with the terrain shadow field. The visible result is
   * what cascades are for: centimetre-scale contact shadows at the feet and
   * shadowed ridges to the horizon.
   */
  private applyShadowSettings(q: QualitySettings): void {
    const shadow = this.sun.shadow;
    shadow.mapSize.setScalar(q.shadowMapSize);
    // Fitted TIGHTLY around the player. The previous 66-85 unit half-extent gave
    // 6.5-8 cm texels and forced a normalBias large enough to eat the contact
    // shadow. A 48 unit box is still four times the width of the widest quiz
    // staging and gives 4.7 cm texels, which is what a boot's worth of contact
    // shadow actually needs. Everything beyond it is covered by the deferred
    // terrain shadow field in PostFX (uShadowFade reads shadowDistance).
    this.shadowRadius = q.tier === 'mobile' ? 34 : q.shadowCascades >= 4 ? 62 : 48;

    const texel = (this.shadowRadius * 2) / q.shadowMapSize;
    // normalBias is in world units and offsets the lookup along the surface
    // normal, so it displaces the shadow by normalBias / tan(sunElevation) —
    // at this sun's 32 degrees that is 1.6x. The old 1.9-texel setting worked out
    // to 12 cm of bias and so ~20 cm of peter-panning, enough to detach a boot's
    // contact shadow from the boot. Keep it under one texel and let the (tiny,
    // negative) depth bias handle the rest.
    shadow.normalBias = Math.max(0.012, texel * 0.7);
    shadow.bias = -0.00008;
    // Penumbra width in texels. 1.5 keeps the edge crisp enough to read as a
    // single hard sun while still hiding the texel grid.
    shadow.radius = Math.max(1, 1.5 * q.shadowSoftness);
    shadow.blurSamples = 8;
    // Full-strength occlusion: the sky/bounce fill is what keeps shadowed snow
    // bright and blue, not a partially-transparent shadow.
    shadow.intensity = 1;
    if (shadow.map) {
      shadow.map.dispose();
      shadow.map = null;
    }
    shadow.camera.left = -this.shadowRadius;
    shadow.camera.right = this.shadowRadius;
    shadow.camera.top = this.shadowRadius;
    shadow.camera.bottom = -this.shadowRadius;
    shadow.camera.near = 1;
    // The frustum has to reach back far enough that a ridge above the region
    // still casts into it: 200 units of relief at ~20 degrees of elevation is
    // nearly 600 units of horizontal reach.
    shadow.camera.far = 1600;
    shadow.camera.updateProjectionMatrix();
  }

  /** Radius of the forward shadow volume; PostFX crossfades to the deferred
   *  terrain shadow outside it. */
  get shadowDistance(): number {
    return this.shadowRadius;
  }

  /** Centre of the forward shadow volume (the player), in world space. */
  get shadowCenter(): THREE.Vector3 {
    return this.focusPoint;
  }

  get cloudTexture(): THREE.Texture {
    return this.cloudUniforms.uNoise.value as THREE.Texture;
  }

  private readonly _lx = new THREE.Vector3();
  private readonly _ly = new THREE.Vector3();
  private readonly _snap = new THREE.Vector3();
  private readonly _bounceOffset = new THREE.Vector3();

  /**
   * Texel-snapped shadow volume. Without the snap, sub-texel translation of the
   * shadow camera makes every shadow edge crawl and shimmer as the player walks
   * — the single most obvious "this is a demo" artefact in a moving frame.
   */
  private fitShadow(): void {
    const { quality } = this.ctx;
    const radius = this.shadowRadius;
    const texel = (radius * 2) / quality.shadowMapSize;

    // Light-space basis.
    this._lx.set(0, 1, 0).cross(this.sunDirection);
    if (this._lx.lengthSq() < 1e-6) this._lx.set(1, 0, 0);
    this._lx.normalize();
    this._ly.copy(this.sunDirection).cross(this._lx).normalize();

    const cx = Math.round(this.focusPoint.dot(this._lx) / texel) * texel;
    const cy = Math.round(this.focusPoint.dot(this._ly) / texel) * texel;
    const cz = this.focusPoint.dot(this.sunDirection);
    this._snap
      .copy(this._lx)
      .multiplyScalar(cx)
      .addScaledVector(this._ly, cy)
      .addScaledVector(this.sunDirection, cz);

    this.sun.target.position.copy(this._snap);
    this.sun.position.copy(this._snap).addScaledVector(this.sunDirection, 700);
    this.sun.target.updateMatrixWorld();
    this.sun.updateMatrixWorld();

    this.bounce.target.position.copy(this.focusPoint);
    // Straight up, leaned very slightly towards the sun's azimuth so the bounce
    // is not perfectly symmetric (a perfectly vertical fill looks synthetic).
    this._bounceOffset.set(this.sunDirection.x * 0.25, -1, this.sunDirection.z * 0.25).multiplyScalar(60);
    this.bounce.position.copy(this.focusPoint).add(this._bounceOffset);
    this.bounce.target.updateMatrixWorld();
    this.bounce.updateMatrixWorld();
  }

  /* --------------------------------------------------------------- */
  /* Service API                                                     */
  /* --------------------------------------------------------------- */

  /**
   * Resolves `timeOfDay` into the sun direction, then MIRRORS THE AZIMUTH about
   * north (negating x maps azimuth a -> -a).
   *
   * Why: the authored arc in sky/atmosphere.ts sweeps the azimuth from 28 to 152
   * degrees, i.e. from north-east round to south-east. The route climbs a valley
   * whose eastern wall is the tallest thing in the level, so every azimuth east
   * of about 45 degrees puts the corridor in that wall's shadow. Ray-marching the
   * heightfield up-sun from every checkpoint over a full azimuth/elevation grid
   * shows the usable band is roughly -30..+45 degrees, and that the *best*
   * direction is around -28: it lights all five checkpoints and, because the
   * cameras all look south down the route, it also throws the shadows across the
   * frame instead of straight away from the viewer (73 degrees off the view axis
   * for the character shot, versus 10 degrees before the mirror — the difference
   * between a shadow you can see and a shadow hidden behind its own object).
   *
   * The mirror is applied here rather than in atmosphere.ts because the arc
   * itself is shared with the sky/aerial-perspective model and only the light rig
   * cares which side of north the sun sits on. Everything downstream reads
   * `sunDirection`, so the sky, the IBL, the aerial perspective and the baked
   * terrain shadow field all stay in agreement automatically.
   */
  private applyAuthoredSun(): void {
    sunDirectionForTime(this.timeOfDay, this.sunDirection);
    this.sunDirection.x = -this.sunDirection.x;
    this.sunDirection.normalize();
    updateAtmosphere(this.atmosphere, this.sunDirection);
    this.sunColor.copy(this.atmosphere.sunColor);
  }

  setTimeOfDay(t: number): void {
    this.timeOfDay = THREE.MathUtils.clamp(t, 0, 1);
    this.applyAuthoredSun();
    this.pushUniforms();
    // The IBL and the baked terrain shadow field are both functions of the sun,
    // so they have to be rebuilt. Rare and deliberate, hence not amortised.
    this.buildEnvironment();
  }

  get currentTimeOfDay(): number {
    return this.timeOfDay;
  }

  private readonly _sunPoint = new THREE.Vector3();

  /**
   * Screen position of the sun, in 0..1 with y pointing *down* (the convention
   * the original stub established and that the HUD/DOM shares). Returns false
   * when the sun is behind the camera or well outside the frame.
   */
  sunScreenPosition(camera: THREE.PerspectiveCamera, out: THREE.Vector2): boolean {
    this._sunPoint.copy(this.sunDirection).multiplyScalar(3000).add(camera.position);
    this._sunPoint.project(camera);
    out.set((this._sunPoint.x + 1) / 2, (-this._sunPoint.y + 1) / 2);
    return (
      this._sunPoint.z < 1 &&
      Math.abs(this._sunPoint.x) < 1.6 &&
      Math.abs(this._sunPoint.y) < 1.6 &&
      this.sunDirection.y > -0.02
    );
  }

  /* --------------------------------------------------------------- */

  private pushUniforms(): void {
    const a = this.atmosphere;
    (this.skyUniforms.uSunDir.value as THREE.Vector3).copy(this.sunDirection);
    (this.skyUniforms.uSunIrradiance.value as THREE.Vector3)
      .copy(a.sunTransmittance)
      .multiplyScalar(SUN_IRRADIANCE);
    (this.skyUniforms.uAmbient.value as THREE.Vector3).copy(a.ambientIrradiance);
    this.skyUniforms.uTurbidity.value = a.turbidity;
    this.skyUniforms.uMieG.value = a.mieG;

    (this.cloudUniforms.uSunDir.value as THREE.Vector3).copy(this.sunDirection);
    (this.cloudUniforms.uSunIrradiance.value as THREE.Vector3)
      .copy(a.sunTransmittance)
      .multiplyScalar(SUN_IRRADIANCE);
    (this.cloudUniforms.uAmbient.value as THREE.Vector3).copy(a.ambientIrradiance);
    this.cloudUniforms.uTurbidity.value = a.turbidity;
    this.cloudUniforms.uMieG.value = a.mieG;

    this.sun.color.copy(a.sunColor);
    this.sun.intensity = a.sunIntensity;

    // Bounce colour is the snow's own reflected spectrum, normalised so the
    // intensity carries the magnitude. It is split between an isotropic term
    // (interreflection between snow slopes, whitens shadows) and an upward
    // directional term (lights undersides — the signature snow underlight).
    const b = a.bounceIrradiance;
    const peak = Math.max(b.x, b.y, b.z, 1e-4);
    this.bounce.color.setRGB(b.x / peak, b.y / peak, b.z / peak);
    this.bounce.intensity = peak * 0.42;
    this.interreflect.color.copy(this.bounce.color);
    // 0.30, not 0.55. This term is a *flat* isotropic floor: it is added
    // identically to lit and shadowed pixels, so every unit of it is a unit of
    // shadow contrast destroyed. At 0.55 it alone put shadowed snow within a
    // third of a stop of sunlit snow. The blue in the shadows now comes from the
    // sky-fill term in the snow shader and from the IBL, which is where it
    // physically belongs; this stays only as a whitening second-bounce hint.
    this.interreflect.intensity = peak * 0.2;
  }

  update(_dt: number, ctx: GameContext): void {
    // Atmosphere is owned here and applied deferred in PostFX with real height
    // falloff and in-scattering. If anything else installs a THREE.Fog the two
    // stack up and the distance flattens into a grey wall, so clear it once and
    // say so rather than silently fighting over it every frame.
    if (ctx.scene.fog && !this.warnedFog) {
      this.warnedFog = true;
      console.warn('[sky] scene.fog was set by another system; clearing it (atmosphere is deferred in PostFX)');
      ctx.scene.fog = null;
    }

    const player = ctx.services.get('player');
    this.focusPoint.copy(player ? player.position : ctx.camera.position);
    this.fitShadow();

    // Keep the dome and the cloud deck centred on the viewer so they never run
    // out of geometry, and so the deck's noise does not swim.
    if (this.dome) this.dome.position.copy(ctx.camera.position);
    if (this.deck) {
      this.deck.position.x = ctx.camera.position.x;
      this.deck.position.z = ctx.camera.position.z;
    }
    if (this.bands) {
      this.bands.position.x = ctx.camera.position.x;
      this.bands.position.z = ctx.camera.position.z;
    }

    const weather = ctx.services.get('weather');
    if (weather) {
      const w = weather.windDirection;
      (this.cloudUniforms.uWind.value as THREE.Vector2).set(
        w.x * (0.4 + weather.windStrength),
        w.z * (0.4 + weather.windStrength),
      );
    }
    this.cloudUniforms.uTime.value = ctx.time.elapsed;
  }

  applyQuality(q: QualitySettings): void {
    this.applyShadowSettings(q);
  }

  dispose(): void {
    this.dome?.geometry.dispose();
    (this.dome?.material as THREE.Material | undefined)?.dispose();
    this.deck?.geometry.dispose();
    (this.deck?.material as THREE.Material | undefined)?.dispose();
    this.bands?.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose();
      (m.material as THREE.Material | undefined)?.dispose();
    });
    (this.cloudUniforms.uNoise.value as THREE.Texture | null)?.dispose();
    this.envRT?.dispose();
    this.pmrem?.dispose();
  }
}
