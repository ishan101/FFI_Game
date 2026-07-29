import * as THREE from 'three';
import { lerp, saturate, smoothstep } from '../../core/noise';
import type { QualitySettings } from '../../core/types';
import { SkinnedGeometryBuilder, type Section, type Weights } from './geobuilder';
import type { Rig } from './rig';
import { FACE, SKULL, faceZ, skullCz, skullRx, skullRz, vOf } from './skull';
import { buildCharacterTextures, type CharacterTextureSet } from './textures';

/**
 * THE BOY — MESH
 * ==============
 * Seven skinned meshes sharing one skeleton: skin, eyes, hair, garment fabric
 * (jacket + sleeves + collar), knitwear (cap + scarf wrap), trousers and
 * leather (boots + mittens). Sharing the skeleton keeps deformation identical
 * across garments (no sleeve sliding off an arm) while letting each material
 * family keep its own PBR maps. Seven meshes is seven draw calls, which is the
 * price of seven genuinely different surface responses.
 *
 * Three ideas do most of the work here:
 *
 * 1. THE ARM HAS TO CLEAR THE TORSO. This is not a detail. A relaxed human arm
 *    overlaps the ribcage by roughly half its own width, so the invariant is
 *      sleeve centre x  >  jacket half-width  >  sleeve centre x - sleeve radius
 *    A previous revision had a jacket half-width of 0.167 with the upper arm
 *    centred at 0.144..0.166, i.e. the entire relaxed arm was *inside* the
 *    torso silhouette. Only the flag arm, swung forward and clear of the body,
 *    was visible at all — which is why he read as having one arm ending in a
 *    blob. The fix is in two places: the arm chain came inboard (rig.ts) and
 *    the jacket lost 3.5 cm of half-width and gained a real waist.
 *
 * 2. FORM BY DISPLACEMENT. Every tube gets a per-vertex radius modulation, so
 *    a lathe becomes anatomy: brow ridge, eye socket, cheek, chin, deltoid,
 *    elbow point, quadriceps, calf, the raised zip placket, the pocket flap,
 *    the hem roll. A plain lathe reads as a primitive however good the material.
 *
 * 3. PANELS, NOT STRIPES. Garment colour is a function of the arc distance
 *    *around* the body as well as of height, and every boundary follows a
 *    garment shape: a raglan yoke seam that is highest at the centre front and
 *    dives to the underarm, princess seams up the panels, a centre placket,
 *    pocket welts, cuffs, a hem band with a drawcord. Colour that varies only
 *    with height can only ever produce horizontal bands, and a horizontal band
 *    across a chest is the single loudest "toy" tell there is.
 *
 * Palette echoes the Tiranga without being fancy dress: expedition navy body,
 * a rust-saffron shoulder yoke, off-white piping, a single green cuff tab.
 */

/* ---- palette ---- */
// Values are deliberately a couple of stops lighter than a real expedition
// jacket. Against sunlit snow the eye adapts to the snow, and anything under
// about 18% reflectance collapses to one black shape: at 20 m the previous
// navy/near-black palette turned the whole boy into a silhouette with no
// readable garment at all. Lifting the mid-tones is what lets the panelling,
// the yoke and the arm/torso separation survive to gameplay distance.
const NAVY = 0x33425e;
const NAVY_MID = 0x3d4e6d;
const NAVY_DARK = 0x1f2a3d;
const SAFFRON = 0xc6721d;
const SAFFRON_DARK = 0x93511a;
const PIPING = 0xcbc3b4;
const GREEN = 0x2c6b45;
const ZIP = 0x555c66;
const FROST = 0xe4ebf2;

const TROUSER = 0x474e5b;
const TROUSER_LIGHT = 0x555e6c;
const TROUSER_DARK = 0x2d323b;

const BOOT = 0x64492f;
const BOOT_DARK = 0x412e1f;
const SOLE = 0x27241f;
/** Mitten leather. Lifted from 0x7a5539: against snow at 90% albedo the old tone
 *  bottomed out and both hands read as dark lumps on the end of the sleeves. */
const GLOVE = 0x8f6742;
/** Axe head and ferrule. */
const STEEL = 0x8d949c;

const CAP = 0xcf7519;
const CAP_RIB = 0xa55a18;
const CAP_BAND = 0xc9bda9;
const CREAM = 0xded5c6;

const HAIR = 0x241b13;
const SKIN_TINT = 0xffffff;
const IRIS = 0x2e1c0d;
const PUPIL = 0x080605;

/** Flat patch of the head atlas used by blobs that must not sample the face. */
const PLAIN_SKIN_UV = [0.72, 0.42] as const;

/* ---- small maths helpers (all deterministic) ---- */

/** Hex lerp, done in gamma space because it is an art-direction control. */
const mixHex = (a: number, b: number, t: number): number => {
  const k = saturate(t);
  const r = Math.round(lerp((a >> 16) & 255, (b >> 16) & 255, k));
  const g = Math.round(lerp((a >> 8) & 255, (b >> 8) & 255, k));
  const bl = Math.round(lerp(a & 255, b & 255, k));
  return (r << 16) | (g << 8) | bl;
};

/** Signed u-distance from the centre front (u = 0.25 is +Z, the face/chest).
 *  Positive is his RIGHT (-X), because x = rx*cos(2*pi*u). */
const front = (u: number): number => ((u - 0.25 + 1.5) % 1) - 0.5;
/** Distance from the nearest mid-line: 0 at centre front AND centre back. */
const midline = (u: number): number => {
  const d = Math.abs(front(u));
  return Math.min(d, 0.5 - d);
};
/** u-space distance -> arc length in metres on a ring of radius r. */
const arc = (d: number, r: number): number => d * Math.PI * 2 * r;
/** Gaussian bump, for anatomy that peaks at a height and fades. */
const bell = (x: number, c: number, w: number): number => Math.exp(-(((x - c) / w) ** 2));
/** Smooth band between a and b. */
const band = (x: number, a: number, b: number, soft = 0.02): number =>
  smoothstep(a - soft, a + soft, x) * smoothstep(b + soft, b - soft, x);
/** Soft 2D box in (across, up) space: 1 inside, falling off over `soft`. */
const patch = (
  x: number,
  y: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  soft = 0.004,
): number => band(x, x0, x1, soft) * band(y, y0, y1, soft);
/** Deterministic 0..1 wobble, used for frost mottle and hair tufts. */
const wob = (x: number, f: number, p: number): number =>
  0.5 + 0.5 * Math.sin(x * Math.PI * 2 * f + p);

export interface CharacterMeshes {
  meshes: THREE.SkinnedMesh[];
  materials: THREE.Material[];
  textures: CharacterTextureSet;
  /** Attachment point on the right hand for the flag staff. */
  flagHand: THREE.Object3D;
  /** Emitter transform for breath vapour, on the head bone. */
  mouth: THREE.Object3D;
  dispose(): void;
}

type W = Weights;

const w = (...pairs: [string, number][]): W => pairs as unknown as W;

export function buildCharacterMeshes(
  rig: Rig,
  q: QualitySettings,
  flagHand: THREE.Object3D,
  mouth: THREE.Object3D,
): CharacterMeshes {
  const tex = buildCharacterTextures(q.tier, q.anisotropy);
  const lo = q.tier === 'mobile';
  /** Ring resolution. The silhouette is what sells him at 20 m, so the torso
   *  and head are the densest; limbs need taper more than facets, but they still
   *  need enough rings that an elbow is a curve and not a corner. */
  const segTorso = lo ? 12 : 32;
  const segHead = lo ? 12 : 30;
  const segLimb = lo ? 8 : 24;
  const segSmall = lo ? 6 : 14;

  /* ---------------------------------------------------------------- */
  /* materials                                                        */
  /* ---------------------------------------------------------------- */

  const repeat = (t: THREE.Texture | undefined, u: number, v: number) => {
    if (t) t.repeat.set(u, v);
  };
  // Repeats are chosen so a baffle is ~7 cm and a knit stitch ~8 mm on screen;
  // too many repeats and the normal map turns to grey mush at gameplay range.
  repeat(tex.quilt.normalMap, 1.5, 1);
  repeat(tex.quilt.roughnessMap, 1.5, 1);
  repeat(tex.knit.normalMap, 1.7, 1.2);
  repeat(tex.knit.roughnessMap, 1.7, 1.2);
  repeat(tex.leather.normalMap, 2, 2);
  repeat(tex.leather.roughnessMap, 2, 2);
  repeat(tex.twill.normalMap, 2.2, 3);
  repeat(tex.twill.roughnessMap, 2.2, 3);
  repeat(tex.skin.normalMap, 4, 4);
  repeat(tex.skin.roughnessMap, 4, 4);
  repeat(tex.hair.normalMap, 1, 1);
  repeat(tex.hair.roughnessMap, 1, 1);

  /** Cloth wants a sheen lobe; on mobile we drop to Standard to save a variant. */
  const fabric = (
    normalMap: THREE.Texture,
    roughnessMap: THREE.Texture,
    normalScale: number,
    sheen: number,
    sheenColor: number,
  ): THREE.Material => {
    if (lo) {
      return new THREE.MeshStandardMaterial({
        vertexColors: true,
        normalMap,
        roughnessMap,
        roughness: 1,
        metalness: 0,
        normalScale: new THREE.Vector2(normalScale, normalScale),
      });
    }
    const m = new THREE.MeshPhysicalMaterial({
      vertexColors: true,
      normalMap,
      roughnessMap,
      roughness: 1,
      metalness: 0,
      normalScale: new THREE.Vector2(normalScale, normalScale),
    });
    m.sheen = sheen;
    m.sheenRoughness = 0.68;
    m.sheenColor = new THREE.Color(sheenColor);
    return m;
  };

  const skinMat = new THREE.MeshStandardMaterial({
    color: SKIN_TINT,
    vertexColors: true,
    map: tex.face,
    normalMap: tex.skin.normalMap,
    roughnessMap: tex.skin.roughnessMap,
    roughness: 1,
    metalness: 0,
    normalScale: new THREE.Vector2(0.45, 0.45),
    // Cheap stand-in for subsurface scattering: a low warm emissive lifts the
    // shadow side of the face the way blood-through-skin does. Without it, skin
    // in a cold blue key light reads as painted plastic.
    emissive: new THREE.Color(0x3c1810),
    emissiveIntensity: 0.24,
  });

  const hairMat = new THREE.MeshStandardMaterial({
    color: HAIR,
    vertexColors: true,
    normalMap: tex.hair.normalMap,
    roughnessMap: tex.hair.roughnessMap,
    roughness: 0.6,
    metalness: 0,
    normalScale: new THREE.Vector2(1.0, 1.0),
  });

  // Eyes are their own material for one reason: they are the only wet surface
  // on him. A low roughness gives a real specular catch-light from the sun,
  // which is what makes eyes read as eyes rather than as painted dots.
  const eyeMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.16,
    metalness: 0,
  });

  const jacketMat = fabric(tex.quilt.normalMap, tex.quilt.roughnessMap, 1.5, 0.42, 0xc6cedb);
  // Sheen dropped from 0.66/white to 0.34/warm. A strong white sheen lobe under
  // a blue sky is a broadband desaturator: it turned the rust cap into a grey-
  // mauve bowl in capture, which cost the silhouette its only warm accent. Wool
  // does have a sheen, but it is weak and it takes the fibre's own colour.
  const knitMat = fabric(tex.knit.normalMap, tex.knit.roughnessMap, 1.7, 0.34, 0xffe2c4);
  const trouserMat = fabric(tex.twill.normalMap, tex.twill.roughnessMap, 1.1, 0.24, 0x9aa2ad);
  const leatherMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    normalMap: tex.leather.normalMap,
    roughnessMap: tex.leather.roughnessMap,
    roughness: 1,
    metalness: 0,
    normalScale: new THREE.Vector2(1.15, 1.15),
  });

  /* ---------------------------------------------------------------- */
  /* shared blob helper                                               */
  /* ---------------------------------------------------------------- */

  // Indexed spheres, and their own normals are carried through the placement
  // matrix (see geobuilder.addGeometry) so a blob is smooth instead of faceted.
  const sphere = new THREE.SphereGeometry(1, lo ? 8 : 12, lo ? 6 : 8);
  const sphereFine = new THREE.SphereGeometry(1, lo ? 10 : 16, lo ? 6 : 10);
  const m4 = new THREE.Matrix4();
  const vTmp = new THREE.Vector3();
  const qTmp = new THREE.Quaternion();
  const eTmp = new THREE.Euler();
  const addBlob = (
    b: SkinnedGeometryBuilder,
    pos: readonly [number, number, number],
    scale: readonly [number, number, number],
    weights: W,
    color: number,
    uv?: readonly [number, number],
    rot?: readonly [number, number, number],
    shade?: number | ((x: number, y: number, z: number) => number),
    geo: THREE.BufferGeometry = sphere,
  ) => {
    eTmp.set(rot?.[0] ?? 0, rot?.[1] ?? 0, rot?.[2] ?? 0);
    m4.compose(
      vTmp.set(pos[0], pos[1], pos[2]),
      qTmp.setFromEuler(eTmp),
      new THREE.Vector3(scale[0], scale[1], scale[2]),
    );
    b.addGeometry(geo, m4, weights, color, uv, shade, true);
  };

  /* ---------------------------------------------------------------- */
  /* skin: head, neck, ears, nose, lids                               */
  /* ---------------------------------------------------------------- */

  const skinB = new SkinnedGeometryBuilder(rig.boneIndex);
  const HEAD: W = w(['head', 1]);

  /**
   * Facial anatomy as a radius field. Bands are in METRES of arc from the
   * centre line (not in u), so the shape is independent of the skull's radius
   * at that height — which is what lets the profile be retuned without every
   * landmark sliding sideways. Every term is a real landmark: without the brow
   * ridge and the socket recess the eyes have nowhere to sit and the face
   * resolves as a pale smear past 3 m.
   */
  const headForm = (u: number, _t: number, s: Section): number => {
    const y = s.y ?? 0;
    const dm = arc(Math.abs(front(u)), s.rx);
    const back = arc(0.5 - Math.abs(front(u)), s.rx);
    let k = 1;
    k += 0.038 * smoothstep(0.034, 0.008, dm) * bell(y, 1.328, 0.014); // brow ridge
    k -= 0.075 * band(dm, 0.007, 0.041, 0.011) * bell(y, 1.309, 0.014); // eye socket
    k += 0.034 * band(dm, 0.021, 0.056, 0.014) * bell(y, 1.272, 0.019); // cheek
    k -= 0.03 * band(dm, 0.05, 0.08, 0.014) * bell(y, 1.318, 0.028); // temple
    k += 0.026 * smoothstep(0.027, 0.006, dm) * bell(y, 1.2525, 0.012); // upper lip
    k -= 0.02 * smoothstep(0.03, 0.008, dm) * bell(y, 1.2355, 0.009); // sublabial
    k += 0.058 * smoothstep(0.026, 0.005, dm) * bell(y, 1.2255, 0.018); // chin
    // Jaw taper eased from 0.05: a child's mandible is short and comparatively
    // WIDE, and the stronger taper pinched the lower face into an adult wedge.
    k -= 0.034 * band(dm, 0.04, 0.088, 0.016) * bell(y, 1.238, 0.023); // jaw taper
    k += 0.024 * smoothstep(0.04, 0.006, back) * bell(y, 1.348, 0.042); // occiput
    return k;
  };

  /** Baked occlusion on the face: sockets, under the brow, under the jaw. */
  const headShade = (u: number, _t: number, s: Section): number => {
    const y = s.y ?? 0;
    const dm = arc(Math.abs(front(u)), s.rx);
    let ao = 1;
    // The socket AO is deliberately strong. At 20 m the eyes are three pixels
    // and what survives is a dark mass under the brow; without it the whole
    // upper face averages to one flat tone.
    // Trimmed from 0.30: with the socket AO, the painted socket pigment, the
    // lash line, the brow and the fringe all stacking up, the whole eye band
    // fused into one dark mass at full-figure distance — he looked like he was
    // wearing sunglasses. The eyes need a dark *anchor*, not a dark region.
    ao *= 1 - 0.21 * band(dm, 0.005, 0.04, 0.01) * bell(y, 1.3115, 0.011);
    ao *= 1 - 0.13 * band(dm, 0.024, 0.062, 0.014) * bell(y, 1.2885, 0.013); // under cheekbone
    ao *= 1 - 0.15 * smoothstep(1.236, 1.208, y); // under the jaw
    ao *= 1 - 0.11 * smoothstep(0.07, 0.16, dm) * smoothstep(1.29, 1.24, y); // jaw sides
    return ao;
  };

  // v is authored from anatomy: v = (y - 1.205) / 0.215 (chin -> crown), the
  // mapping the painted face atlas is drawn against (see skull.ts).
  skinB.addTube(
    SKULL.map((r) => ({ y: r.y, z: r.z, rx: r.rx, rz: r.rz, v: vOf(r.y), w: HEAD, color: SKIN_TINT })),
    { segments: segHead, capStart: true, capEnd: true, displace: headForm, shade: headShade },
  );

  // Neck. Its v is pinned to a featureless band of the atlas, otherwise the
  // face would be smeared around the throat.
  const neckW: W = w(['neck', 0.7], ['chest', 0.3]);
  const neckTopW: W = w(['head', 0.55], ['neck', 0.45]);
  skinB.addTube(
    [
      // A child's neck is SHORT and thick relative to the head. At rx 0.043 the
      // close-up read as a long thin stalk with the head balanced on it, which
      // is an adolescent/adult cue; +5 mm of radius and a taller scarf wrap
      // (below) together take about a third off the apparent neck length.
      { y: 1.098, rx: 0.051, rz: 0.053, v: 0.75, w: neckW, color: SKIN_TINT },
      { y: 1.152, rx: 0.048, rz: 0.05, v: 0.76, w: neckW, color: SKIN_TINT },
      { y: 1.196, rx: 0.049, rz: 0.052, v: 0.77, w: neckTopW, color: SKIN_TINT },
      { y: 1.216, rx: 0.053, rz: 0.057, v: 0.78, w: neckTopW, color: SKIN_TINT },
    ],
    {
      segments: segSmall,
      capStart: true,
      // Dark inside the collar, and a hollow at the throat.
      shade: (u, t) =>
        (0.66 + 0.34 * t) * (1 - 0.14 * smoothstep(0.18, 0.0, Math.abs(front(u))) * (1 - t)),
    },
  );

  // Ears: helix plus a shaded concha, in front of the hairline.
  const earX = skullRx(FACE.earY) - 0.003;
  for (const side of [1, -1] as const) {
    addBlob(
      skinB,
      [side * earX, FACE.earY, -0.002],
      [0.0098, 0.0265, 0.0195],
      HEAD,
      SKIN_TINT,
      PLAIN_SKIN_UV,
      [0, 0, side * -0.08],
      0.94,
    );
    addBlob(
      skinB,
      [side * (earX + 0.002), FACE.earY + 0.002, 0.002],
      [0.0056, 0.016, 0.011],
      HEAD,
      SKIN_TINT,
      PLAIN_SKIN_UV,
      undefined,
      0.62,
    );
  }

  // Nose: bridge, tip, two wings, placed off the measured face plane. A single
  // sphere reads as a snout — and so does a tip standing more than ~8 mm off the
  // cheek plane on a 0.21 m head.
  addBlob(skinB, [0, 1.293, faceZ(1.293) - 0.021], [0.0072, 0.021, 0.0115], HEAD, SKIN_TINT, PLAIN_SKIN_UV);
  addBlob(
    skinB,
    [0, FACE.noseTipY, faceZ(FACE.noseTipY) - 0.0045],
    [0.0122, 0.0098, 0.0125],
    HEAD,
    SKIN_TINT,
    PLAIN_SKIN_UV,
  );
  for (const side of [1, -1] as const) {
    addBlob(
      skinB,
      [side * 0.0112, 1.2715, faceZ(1.2715) - 0.0075],
      [0.0062, 0.007, 0.0088],
      HEAD,
      SKIN_TINT,
      PLAIN_SKIN_UV,
      undefined,
      0.88,
    );
  }

  /**
   * Eyelids. Real geometry, because the eyeball has to be *set into* something
   * or it reads as a bead glued on. The socket plane is the face plane pulled
   * back by the socket recess, so the lids sit in the hollow that headForm cut.
   */
  const socketZ = faceZ(FACE.eyeY) - 0.011;
  for (const side of [1, -1] as const) {
    addBlob(
      skinB,
      [side * FACE.eyeX, 1.3225, socketZ - 0.004],
      [0.0215, 0.009, 0.0098],
      HEAD,
      SKIN_TINT,
      PLAIN_SKIN_UV,
      [0.12, 0, side * -0.06],
      0.84,
      sphereFine,
    );
    addBlob(
      skinB,
      [side * FACE.eyeX, 1.2945, socketZ - 0.004],
      [0.0205, 0.006, 0.0092],
      HEAD,
      SKIN_TINT,
      PLAIN_SKIN_UV,
      [-0.1, 0, 0],
      0.9,
      sphereFine,
    );
  }

  /* ---------------------------------------------------------------- */
  /* eyes                                                             */
  /* ---------------------------------------------------------------- */

  const eyeB = new SkinnedGeometryBuilder(rig.boneIndex);
  for (const side of [1, -1] as const) {
    // A full eyeball sphere set into a lathe skull loses: the socket recess only
    // exists at whichever ring vertices happen to fall inside it, so the
    // interpolated skin surface swallows everything but the very front of the
    // sphere. So the *shape* of the eye — whites, canthi, lid line, limbal ring
    // — is painted (textures.ts, aligned through skull.ts to these very
    // coordinates) and the geometry is a wet cornea bead sitting on the paint.
    // It cannot wash out with the mip chain, and being the only low-roughness
    // surface on him it picks up a real specular catch-light.
    // 10 mm across: a child's iris is nearly adult-sized on a much smaller face,
    // and that is most of what makes a child's eyes read as large.
    // 12.4 mm iris, 5.6 mm pupil. The previous 10 mm/4.4 mm bead was
    // anatomically defensible but read as a bead: on a 0.168 m head an iris has
    // to be near adult size for the eyes to look like a child's, and the pupil
    // has to be big enough to still be a dark dot after three mip levels.
    addBlob(
      eyeB,
      [side * FACE.eyeX, FACE.eyeY, socketZ - 0.001],
      [0.0062, 0.0062, 0.0037],
      HEAD,
      IRIS,
      undefined,
      undefined,
      1,
      sphereFine,
    );
    addBlob(
      eyeB,
      [side * FACE.eyeX, FACE.eyeY, socketZ + 0.0021],
      [0.0028, 0.0028, 0.0017],
      HEAD,
      PUPIL,
      undefined,
      undefined,
      1,
      sphere,
    );
  }

  /* ---------------------------------------------------------------- */
  /* hair                                                             */
  /* ---------------------------------------------------------------- */

  const hairB = new SkinnedGeometryBuilder(rig.boneIndex);
  // Shell 5 mm outside the skull. `profile` collapses it *inside* the skull
  // across the face, which is how a closed shell becomes a hairline. Face: well
  // inside. Ear zone: tucked *behind* the ear, so the ears read as ears instead
  // of the hair swallowing them into a headphone shape. Back and nape: full.
  const faceMask = (u: number): number => {
    const d = Math.abs(front(u));
    if (d < 0.19) return 0.9;
    return lerp(0.925, 1, smoothstep(0.21, 0.34, d));
  };
  /** A shell `grow` metres outside the skull surface, following its own profile. */
  const hairShell = (y: number, grow: number): Section => ({
    y,
    z: skullCz(y),
    rx: skullRx(y) + grow,
    rz: skullRz(y) + grow,
    v: vOf(y),
    w: HEAD,
    color: HAIR,
  });
  hairB.addTube(
    [
      hairShell(1.256, 0.005),
      hairShell(1.282, 0.005),
      hairShell(1.304, 0.005),
      hairShell(1.328, 0.005),
      hairShell(1.35, 0.005),
      hairShell(1.372, 0.005),
      hairShell(1.392, 0.005),
    ],
    {
      segments: segHead,
      profile: faceMask,
      // Nape hair is thicker than the sides; tufts break the shell's edge.
      displace: (u, t) => 1 + 0.03 * smoothstep(0.18, 0.05, 0.5 - Math.abs(front(u))) * (1 - t),
      shade: (_u, t) => 0.78 + 0.22 * t,
    },
  );
  // Solid fringe backing from the cap band down to just above the brow (1.3295),
  // leaving a centimetre of forehead. A fringe that reaches the brows merges
  // with the eyes into one dark horizontal mass and the whole face is lost.
  // Backing follows the tufts down so there is mass *behind* the ragged edge
  // rather than a gap between the fringe blobs and the cap brim.
  hairB.addTube(
    [hairShell(1.339, 0.005), hairShell(1.349, 0.006), hairShell(1.36, 0.006)],
    {
      segments: segHead,
      displace: (u) => lerp(0.88, 1, smoothstep(0.22, 0.13, Math.abs(front(u)))),
      shade: (_u, t) => 0.72 + 0.28 * t,
    },
  );
  // Tufts: wide, flat and heavily overlapping. Round blobs at this scale read as
  // a string of beads; what makes hair read as hair is a soft ragged BOTTOM edge
  // on an otherwise continuous mass.
  const tufts = lo ? 7 : 13;
  for (let i = 0; i < tufts; i++) {
    const f = i / (tufts - 1);
    const du = lerp(-0.18, 0.18, f);
    const a = Math.PI * 2 * du;
    const j = wob(f, 2.7, 0.9) * 0.6 + wob(f, 5.3, 2.4) * 0.4;
    const sy = lerp(0.0055, 0.0085, j);
    // The bottom edge is RAGGED (a fringe with a constant hemline reads as a
    // headband) but it must never reach the brow at 1.3295. Dropping it to the
    // brow merged fringe + brow + lash into one dark horizontal mass, and at
    // full-figure distance that mass reads as sunglasses — the single worst
    // failure mode this face has. 7 mm of lit forehead between the lowest tuft
    // and the brow is what keeps the eyes legible as eyes.
    const bottom = lerp(1.3365, 1.346, wob(f, 3.4, 1.7) * 0.7 + wob(f, 7.1, 0.3) * 0.3);
    const rx = skullRx(bottom) + 0.004;
    const rz = skullRz(bottom) + 0.004;
    addBlob(
      hairB,
      [-rx * Math.sin(a), bottom + sy, rz * Math.cos(a)],
      [lerp(0.018, 0.025, 1 - j), sy, lerp(0.009, 0.013, j)],
      HEAD,
      HAIR,
      undefined,
      [0.12, -a * 0.9, du * 1.6],
      0.76 + 0.16 * j,
    );
  }
  // Nape hair. The main shell stops at 1.256 because it has to clear the face;
  // from behind that left the whole lower skull bare, so at gameplay distance
  // the back of his head read as a pale blob with a black band on it. This tube
  // exists only where u is behind the ears.
  const napeProfile = (u: number): number => (Math.abs(front(u)) > 0.31 ? 1 : 0.8);
  hairB.addTube(
    [hairShell(1.228, 0.004), hairShell(1.244, 0.005), hairShell(1.264, 0.005)],
    { segments: segHead, profile: napeProfile, shade: (_u, t) => 0.62 + 0.26 * t },
  );

  // Sideburns in front of the ears, kept low and thin.
  for (const side of [1, -1] as const) {
    addBlob(
      hairB,
      [side * (earX - 0.002), 1.3, 0.012],
      [0.0075, 0.016, 0.014],
      HEAD,
      HAIR,
      undefined,
      [0, 0, side * 0.1],
      0.85,
    );
  }
  // Brows and lash lines as real (dark, hair-material) geometry. At gameplay
  // distance the whole face is a dozen pixels; a hard dark horizontal at the top
  // of each eye and a brow above it are the two shapes that survive, and they
  // are the difference between "a face" and "a pale smear". Painted ones blur
  // away with the mip chain; geometry does not.
  for (const side of [1, -1] as const) {
    // Brow and lash line: shorter, thinner and a warmer brown than before. They
    // still have to survive the mip chain, but a 49 mm brow on a 168 mm head was
    // both too long and too heavy — stacked with the lash line it produced a
    // continuous dark band right across the eyes.
    addBlob(
      hairB,
      [side * 0.0275, FACE.browY, socketZ - 0.0035],
      [0.021, 0.0042, 0.0085],
      HEAD,
      mixHex(HAIR, 0x4a3520, 0.55),
      undefined,
      [0, side * -0.12, side * -0.14],
      1,
      sphereFine,
    );
    addBlob(
      hairB,
      [side * FACE.eyeX, 1.3165, socketZ - 0.0008],
      [0.0176, 0.0024, 0.0052],
      HEAD,
      mixHex(HAIR, 0x3a2a1a, 0.3),
      undefined,
      [0.18, 0, side * -0.08],
      1,
      sphereFine,
    );
  }

  /* ---------------------------------------------------------------- */
  /* jacket + sleeves + collar                                        */
  /* ---------------------------------------------------------------- */

  const jacketB = new SkinnedGeometryBuilder(rig.boneIndex);
  const HIPS: W = w(['hips', 1]);
  const CHEST: W = w(['chest', 1]);

  /**
   * RAGLAN YOKE SEAM. Highest at the centre front and the centre back, diving to
   * the underarm at the sides — the path a real raglan seam takes. From any
   * camera angle it is a diagonal, which is the whole point: the previous
   * revision put the colour break at a near-constant height and it read as a
   * painted stripe across his chest.
   */
  // Dropped from 1.086 to 1.038 at the centre front. At 1.086 the yoke was
  // almost entirely hidden behind the scarf wrap, so from any gameplay camera he
  // was a uniformly navy figure and the one warm accent in the costume did no
  // work at all. At 1.038 the saffron covers both shoulder caps and the upper
  // chest below the wool, dives to the underarm at the sides, and is still a
  // raglan seam rather than a stripe.
  //
  // AND THE DIVE IS 0.10, NOT 0.38. At 0.38 the "seam" reached y = 0.664 at the
  // sides — the hem — so the saffron was not a yoke at all, it was the entire
  // flank of the jacket. A front-on capture reads it as an orange smear across his
  // chest and down his arms, which is what a play-tester called tan patches on the
  // shoulders. 0.10 puts the seam at the underarm (0.94) where a raglan actually
  // ends, so the saffron becomes two shoulder caps and a chest band: an accent
  // against navy rather than half the costume.
  const yokeY = (u: number): number => 1.044 - 0.1 * midline(u);

  const HEM_TOP = 0.704;
  const HEM_BOTTOM = 0.666;

  const jacketTint = (u: number, _t: number, s: Section): number => {
    const y = s.y ?? 0;
    const f = front(u);
    const am = arc(Math.abs(f), s.rx);
    const yk = yokeY(u);

    // Centre-front zip placket, full height.
    if (am < 0.011) return ZIP;
    if (am < 0.019) return mixHex(NAVY_DARK, PIPING, 0.3);

    let c: number;
    if (y > yk + 0.01) {
      // Rust-saffron yoke, darker on the flanks so it is not a flat fill.
      c = mixHex(SAFFRON, SAFFRON_DARK, smoothstep(0.05, 0.16, am) * 0.7);
    } else if (y > yk) {
      c = mixHex(PIPING, NAVY_DARK, 0.35); // stitched piping along the raglan seam
    } else if (y < HEM_TOP) {
      c = NAVY_DARK; // hem band
      // Drawcord channel, with the cord itself a shade lighter.
      if (Math.abs(y - 0.688) < 0.004) c = mixHex(NAVY_DARK, PIPING, 0.4);
    } else {
      // Princess seams. These are what actually kill the banding: the eye reads
      // the verticals as tailoring and stops reading the horizontals.
      c = am > 0.09 && am < 0.19 ? NAVY_MID : NAVY;
      const seam = Math.min(Math.abs(am - 0.09), Math.abs(am - 0.19));
      if (seam < 0.004) c = mixHex(c, NAVY_DARK, 0.8);
      else if (seam < 0.008) c = mixHex(c, PIPING, 0.13);
    }

    // Chest pocket on his right (f > 0 is -X), with a vertical zip.
    const pocket = patch(f > 0 ? am : -1, y, 0.028, 0.104, 0.876, 0.952, 0.005);
    if (pocket > 0.5) {
      c = mixHex(NAVY_MID, NAVY_DARK, 0.35);
      if (Math.abs(am - 0.066) < 0.004) c = ZIP;
    }
    // Two symmetric hand-pocket welts. A welt is a *local* horizontal, which
    // reads as a pocket; a full-width horizontal reads as a toy.
    const welt = patch(am, y, 0.042, 0.132, 0.756, 0.774, 0.004);
    if (welt > 0.5) c = mixHex(c, NAVY_DARK, 0.75);

    // Frost caught on the up-facing shoulder shelf.
    const frost =
      0.36 * smoothstep(1.03, 1.07, y) * band(Math.abs(f), 0.08, 0.42, 0.08) * (0.5 + 0.5 * wob(u, 9, 1.3));
    return mixHex(c, FROST, frost);
  };

  const jacketShade = (u: number, _t: number, s: Section): number => {
    const y = s.y ?? 0;
    const f = front(u);
    const am = arc(Math.abs(f), s.rx);
    let ao = 0.9 + 0.1 * smoothstep(0.6, 1.02, y); // ambient gradient
    // ARMPIT. This is the shadow that separates the arm from the body: without
    // a dark wedge under the shoulder the sleeve and the chest merge into one
    // silhouette however well the radii are arranged.
    ao *= 1 - 0.4 * band(am, 0.15, 0.215, 0.045) * bell(y, 1.045, 0.05);
    ao *= 1 - 0.34 * smoothstep(HEM_TOP, HEM_BOTTOM, y); // hem underside
    ao *= 1 - 0.1 * bell(y, 0.78, 0.026); // waist crease
    ao *= 1 - 0.32 * smoothstep(1.082, 1.13, y); // inside the collar
    ao *= 1 - 0.16 * bell(y, yokeY(u) - 0.011, 0.01); // shadow under the yoke seam
    ao *= 1 - 0.08 * bell(am, 0.42, 0.09); // centre back
    ao *= 1 - 0.3 * patch(f > 0 ? am : -1, y, 0.028, 0.104, 0.944, 0.956, 0.004); // pocket flap
    ao *= 1 - 0.35 * patch(am, y, 0.042, 0.132, 0.756, 0.766, 0.003); // welt shadow
    return ao;
  };

  const jacketForm = (u: number, _t: number, s: Section): number => {
    const y = s.y ?? 0;
    const f = front(u);
    const am = arc(Math.abs(f), s.rx);
    let k = 1;
    k += 0.055 * smoothstep(0.022, 0.006, am); // raised zip placket
    k += 0.022 * smoothstep(0.11, 0.0, am) * bell(y, 0.96, 0.05); // chest
    k += 0.018 * smoothstep(0.09, 0.02, arc(0.5 - Math.abs(f), s.rx)) * bell(y, 1.0, 0.05); // shoulder blades
    k -= 0.022 * band(am, 0.15, 0.2, 0.04) * bell(y, 0.82, 0.09); // flank tuck
    k += 0.014 * bell(y, 0.678, 0.013); // hem roll
    k -= 0.012 * bell(y, yokeY(u), 0.006); // raglan seam groove
    k += 0.02 * patch(f > 0 ? am : -1, y, 0.028, 0.104, 0.876, 0.95, 0.006); // pocket
    return k;
  };

  jacketB.addTube(
    [
      { y: HEM_BOTTOM, rx: 0.118, rz: 0.094, w: HIPS },
      { y: 0.676, rx: 0.132, rz: 0.105, w: HIPS },
      { y: 0.69, rx: 0.138, rz: 0.11, w: HIPS },
      { y: 0.708, rx: 0.132, rz: 0.106, w: HIPS },
      { y: 0.728, rx: 0.125, rz: 0.101, w: w(['hips', 0.75], ['spine', 0.25]) },
      { y: 0.752, rx: 0.121, rz: 0.098, w: w(['hips', 0.55], ['spine', 0.45]) },
      { y: 0.78, rx: 0.118, rz: 0.096, w: w(['hips', 0.3], ['spine', 0.7]) },
      { y: 0.808, rx: 0.119, rz: 0.097, w: w(['spine', 1]) },
      { y: 0.836, rx: 0.122, rz: 0.099, w: w(['spine', 0.85], ['chest', 0.15]) },
      { y: 0.864, rx: 0.126, rz: 0.102, w: w(['spine', 0.6], ['chest', 0.4]) },
      { y: 0.892, rx: 0.129, rz: 0.104, w: w(['spine', 0.35], ['chest', 0.65]) },
      { y: 0.92, rx: 0.132, rz: 0.106, w: CHEST },
      { y: 0.948, rx: 0.134, rz: 0.108, w: CHEST },
      { y: 0.976, rx: 0.136, rz: 0.109, w: CHEST },
      { y: 1.002, rx: 0.136, rz: 0.109, w: CHEST },
      { y: 1.024, rx: 0.134, rz: 0.108, w: CHEST },
      { y: 1.044, rx: 0.129, rz: 0.105, w: CHEST },
      { y: 1.062, rx: 0.121, rz: 0.1, w: CHEST },
      { y: 1.08, rx: 0.111, rz: 0.094, w: CHEST },
      { y: 1.098, rx: 0.099, rz: 0.086, w: w(['chest', 0.85], ['neck', 0.15]) },
      { y: 1.114, rx: 0.088, rz: 0.079, w: w(['chest', 0.7], ['neck', 0.3]) },
      { y: 1.128, rx: 0.079, rz: 0.073, w: w(['chest', 0.6], ['neck', 0.4]) },
    ],
    {
      segments: segTorso,
      capStart: true,
      capEnd: true,
      uScale: 2,
      displace: jacketForm,
      tint: jacketTint,
      shade: jacketShade,
    },
  );

  // Collar: navy outside, fleece-lined lip that folds over at the top.
  // Collar lowered and narrowed so it sits INSIDE the scarf wrap. It used to top
  // out at 1.204 with the scarf ending at 1.194, which put a hard navy ring
  // around his jaw above the wool — a scarf goes over a collar, never under it.
  // Now only the cream fleece lip shows above the wrap, as a soft edge.
  jacketB.addTube(
    [
      { y: 1.086, rx: 0.072, rz: 0.068, w: w(['chest', 0.6], ['neck', 0.4]), color: NAVY_DARK },
      { y: 1.126, rx: 0.068, rz: 0.065, w: w(['neck', 0.9], ['chest', 0.1]), color: NAVY_DARK },
      { y: 1.16, rx: 0.066, rz: 0.064, w: w(['neck', 0.85], ['head', 0.15]), color: NAVY },
      { y: 1.176, rx: 0.061, rz: 0.06, w: w(['neck', 0.75], ['head', 0.25]), color: CREAM },
    ],
    {
      segments: segTorso,
      uScale: 2,
      shade: (u, t) => (0.7 + 0.3 * (1 - t)) * (1 - 0.12 * bell(Math.abs(front(u)), 0.5, 0.12)),
      tint: (u, t, s) => {
        if (t < 0.9 && arc(Math.abs(front(u)), s.rx) < 0.012) return ZIP;
        return s.color;
      },
    },
  );

  /**
   * SLEEVE. Section x follows the arm chain (0.128 at the shoulder, 0.152 at the
   * elbow, 0.172 at the wrist) so the skinning rotates the tube about its own
   * axis, and every radius is chosen against the jacket half-width at the same
   * height so the arm always shows at least half its width outside the torso.
   */
  const sleeve = (side: 1 | -1) => {
    const s = side === 1 ? 'L' : 'R';
    const x = (v: number) => side * v;
    // u facing the torso: the +X arm sees the body at -X (u = 0.5), and v.v.
    const innerU = side === 1 ? 0.5 : 0.0;
    const dInner = (u: number) => Math.abs(((u - innerU + 1.5) % 1) - 0.5);
    jacketB.addTube(
      [
        { y: 1.104, x: x(0.098), rx: 0.062, rz: 0.06, w: w(['shoulder' + s, 0.55], ['chest', 0.45]) },
        { y: 1.086, x: x(0.112), rx: 0.062, rz: 0.06, w: w(['shoulder' + s, 0.5], ['arm' + s, 0.5]) },
        { y: 1.062, x: x(0.124), rx: 0.06, rz: 0.058, w: w(['arm' + s, 0.8], ['shoulder' + s, 0.2]) },
        { y: 1.03, x: x(0.132), rx: 0.054, rz: 0.053, w: w(['arm' + s, 1]) },
        { y: 0.995, x: x(0.137), rx: 0.05, rz: 0.049, w: w(['arm' + s, 1]) },
        { y: 0.955, x: x(0.142), rx: 0.047, rz: 0.046, w: w(['arm' + s, 1]) },
        { y: 0.915, x: x(0.147), rx: 0.045, rz: 0.045, w: w(['arm' + s, 0.85], ['forearm' + s, 0.15]) },
        { y: 0.885, x: x(0.15), rx: 0.044, rz: 0.044, w: w(['arm' + s, 0.5], ['forearm' + s, 0.5]) },
        { y: 0.862, x: x(0.152), rx: 0.044, rz: 0.045, w: w(['forearm' + s, 0.7], ['arm' + s, 0.3]) },
        { y: 0.835, x: x(0.155), rx: 0.043, rz: 0.044, w: w(['forearm' + s, 1]) },
        { y: 0.795, x: x(0.159), rx: 0.041, rz: 0.042, w: w(['forearm' + s, 1]) },
        { y: 0.755, x: x(0.163), rx: 0.039, rz: 0.04, w: w(['forearm' + s, 1]) },
        { y: 0.72, x: x(0.167), rx: 0.036, rz: 0.037, w: w(['forearm' + s, 1]) },
        { y: 0.7, x: x(0.169), rx: 0.035, rz: 0.036, w: w(['forearm' + s, 0.85], ['hand' + s, 0.15]) },
        { y: 0.69, x: x(0.171), rx: 0.041, rz: 0.042, w: w(['hand' + s, 0.5], ['forearm' + s, 0.5]) },
        { y: 0.68, x: x(0.172), rx: 0.038, rz: 0.039, w: w(['hand' + s, 0.7], ['forearm' + s, 0.3]) },
      ],
      {
        segments: segLimb,
        capStart: true,
        capEnd: true,
        vScale: 1.4,
        displace: (u, t) => {
          const out = 0.5 - dInner(u);
          const back = Math.abs(dInner(u) - 0.25);
          return (
            1 +
            // Deltoid cap on the outboard face: the shoulder is a ball, and a
            // sleeve that steps straight down off the torso is what produced
            // the square shoulders.
            0.085 * smoothstep(0.3, 0.05, out) * bell(t, 0.08, 0.11) +
            // Elbow point on the back of the arm.
            0.05 * smoothstep(0.16, 0.02, Math.abs(back - 0.25)) * bell(t, 0.52, 0.07) -
            // Flattened where it presses against the ribcage.
            0.055 * smoothstep(0.14, 0.02, dInner(u)) * bell(t, 0.16, 0.16)
          );
        },
        tint: (u, t) => {
          const inner = dInner(u);
          // The yoke wraps onto the shoulder cap, then a piping seam, then navy.
          // Yoke carried further down the sleeve (to ~y 1.05) so the shoulder
          // cap reads as one saffron mass with the torso yoke instead of a thin
          // orange rim that disappears past a few metres.
          if (t < 0.215) {
            return mixHex(SAFFRON, SAFFRON_DARK, 0.2 + 0.55 * smoothstep(0.3, 0.05, inner));
          }
          if (t < 0.25) return mixHex(PIPING, NAVY_DARK, 0.3);
          // Cuff: a knitted storm cuff with a single green tab.
          if (t > 0.87) return t > 0.93 ? GREEN : NAVY_DARK;
          // Elbow reinforcement patch, a garment shape rather than a ring.
          const elbow = patch(Math.abs(inner - 0.5), t, 0.0, 0.19, 0.44, 0.62, 0.05);
          let c = inner > 0.3 ? NAVY : NAVY_MID;
          if (elbow > 0.5) c = mixHex(c, NAVY_DARK, 0.45);
          // Outboard sleeve seam.
          if (Math.abs(inner - 0.5) < 0.017) c = mixHex(c, NAVY_DARK, 0.6);
          const frost = 0.32 * smoothstep(0.2, 0.04, t) * smoothstep(0.3, 0.1, inner);
          return mixHex(c, FROST, frost);
        },
        shade: (u, t) =>
          (0.88 + 0.12 * smoothstep(0.85, 0.2, t)) *
          // Deep shadow on the inboard face near the armpit — the other half of
          // separating the arm from the body.
          (1 - 0.42 * smoothstep(0.2, 0.02, dInner(u)) * smoothstep(0.5, 0.02, t)) *
          (1 - 0.1 * bell(t, 0.53, 0.05)),
      },
    );
  };
  sleeve(1);
  sleeve(-1);

  /* ---------------------------------------------------------------- */
  /* knitwear: cap, pom-pom, scarf wrap                               */
  /* ---------------------------------------------------------------- */

  const knitB = new SkinnedGeometryBuilder(rig.boneIndex);
  // Beanie with a rolled band. The band is a real fold with thickness, and it
  // sits above the brow so there is a forehead and a fringe under it — pulling a
  // cap down to the eyebrows is what turned the old head into a featureless blob.
  const ribs = lo ? 8 : 13;
  /** Cap ring: the hair shell plus the wool's own thickness. */
  const capRing = (y: number, grow: number, color: number): Section => ({
    y,
    z: skullCz(y),
    rx: skullRx(y) + grow,
    rz: skullRz(y) + grow,
    w: HEAD,
    color,
  });
  // The brim comes down to 1.342, i.e. 12 mm above the brow ridge. The previous
  // brim at 1.350 left a 15 mm strip of *solid* fringe between the wool and the
  // forehead, and a constant-height dark strip across a forehead does not read
  // as hair — it reads as a headband, which is exactly how it looked in the
  // capture. Lower brim + a scalloped fringe edge (below) turns the same pixels
  // into hair escaping from under a hat.
  knitB.addTube(
    [
      capRing(1.348, 0.011, CAP_BAND),
      capRing(1.356, 0.018, CAP_BAND),
      capRing(1.366, 0.019, CAP_BAND),
      capRing(1.376, 0.016, CAP),
      capRing(1.385, 0.014, CAP),
      capRing(1.397, 0.013, CAP),
      capRing(1.407, 0.012, CAP),
      { y: 1.418, rx: 0.05, rz: 0.056, w: HEAD, color: CAP },
      { y: 1.428, rx: 0.038, rz: 0.042, w: HEAD, color: CAP },
      { y: 1.437, rx: 0.024, rz: 0.026, w: HEAD, color: CAP },
      { y: 1.444, rx: 0.011, rz: 0.012, w: HEAD, color: CAP },
    ],
    {
      segments: segHead,
      capEnd: true,
      uScale: 3,
      vScale: 1.3,
      // Knit ribs as real geometry, not just a normal map: at 20 m the normal
      // map is gone but a 1.5 mm rib still breaks the silhouette highlight.
      displace: (u, t) => 1 + 0.009 * Math.cos(u * Math.PI * 2 * ribs) * smoothstep(0.95, 0.5, t),
      tint: (u, t, s) => {
        const rib = 0.5 + 0.5 * Math.cos(u * Math.PI * 2 * ribs);
        const base = s.color ?? CAP;
        // Rib valleys darken their own colour rather than cross-fading to the
        // contrast colour: mixing cream against rust made the band read as a
        // row of teeth.
        let c = mixHex(base, mixHex(base, CAP_RIB, 0.5), (1 - rib) * 0.32);
        // Frost on the crown, but kept light: at 0.34 it desaturated the rust
        // wool into a flat pink-grey and the cap lost the one warm accent in
        // his silhouette.
        // Frost is a *rim* accent, not a wash. At 0.19 across the whole crown
        // the rust wool desaturated to a grey-mauve bowl in capture, and the cap
        // is the only warm mass in his silhouette; it has to stay rust.
        if (t > 0.62) {
          c = mixHex(c, FROST, 0.1 * smoothstep(0.62, 0.98, t) * (0.35 + 0.65 * wob(u, 7, 0.4)));
        }
        return c;
      },
      shade: (_u, t) => 0.85 + 0.15 * smoothstep(0.0, 0.35, t),
    },
  );
  addBlob(knitB, [0, 1.455, 0], [0.03, 0.029, 0.03], HEAD, mixHex(CAP_BAND, FROST, 0.32));

  // Scarf wrapped twice around the neck, tucked into the jacket. The flapping
  // tail is a separate cloth strip driven by the wind (see CharacterSystem).
  // The wrap used to reach y = 1.194 at rx 0.078 — above the chin (1.206) and
  // wider than the skull at that height. It read as a clown ruff and, worse, it
  // hid the jaw, so the head looked shrunken and stuck on a cone. It now tops
  // out at 1.166, below the jawline, which leaves the chin, the jaw and the
  // jacket collar all visible. That is the shape that makes the head read as a
  // head sitting on a neck.
  knitB.addTube(
    [
      { y: 1.038, rx: 0.09, rz: 0.085, w: w(['chest', 0.75], ['neck', 0.25]), color: CREAM },
      { y: 1.07, rx: 0.096, rz: 0.091, w: w(['chest', 0.45], ['neck', 0.55]), color: CREAM },
      { y: 1.1, rx: 0.097, rz: 0.092, w: w(['neck', 0.85], ['chest', 0.15]), color: CREAM },
      { y: 1.126, rx: 0.091, rz: 0.087, w: w(['neck', 1]), color: mixHex(CREAM, GREEN, 0.5) },
      { y: 1.152, rx: 0.079, rz: 0.076, w: w(['neck', 1]), color: CREAM },
      // Tops out 24 mm under the chin (1.206): high enough that the neck reads
      // as a child's short neck, low enough that the jawline is still free.
      { y: 1.182, rx: 0.066, rz: 0.064, w: w(['neck', 0.85], ['head', 0.15]), color: CREAM },
    ],
    {
      segments: segTorso,
      uScale: 3,
      vScale: 1.2,
      // The wrap is thicker where it crosses at the back left, like real cloth
      // doubling over itself.
      displace: (u, t) =>
        1 + 0.05 * smoothstep(0.22, 0.05, Math.abs(front(u) - 0.36)) * bell(t, 0.45, 0.35),
      tint: (u, _t, s) => mixHex(s.color ?? CREAM, FROST, 0.2 * wob(u, 5, 2.2)),
      shade: (u, t) =>
        (0.8 + 0.2 * t) * (1 - 0.16 * bell(Math.abs(front(u)), 0.0, 0.12) * smoothstep(0.6, 0.1, t)),
    },
  );

  /* ---------------------------------------------------------------- */
  /* trousers                                                         */
  /* ---------------------------------------------------------------- */

  const trouserB = new SkinnedGeometryBuilder(rig.boneIndex);
  const leg = (side: 1 | -1) => {
    const s = side === 1 ? 'L' : 'R';
    const x = (v: number) => side * v;
    // Inner face of the leg: the +X leg is closest to the body at -X (u = 0.5).
    const innerU = side === 1 ? 0.5 : 0.0;
    const dInner = (u: number) => Math.abs(((u - innerU + 1.5) % 1) - 0.5);
    trouserB.addTube(
      [
        { y: 0.758, x: x(0.075), rx: 0.06, rz: 0.064, w: w(['hips', 0.75], ['thigh' + s, 0.25]) },
        { y: 0.7, x: x(0.077), rx: 0.06, rz: 0.064, w: w(['thigh' + s, 0.85], ['hips', 0.15]) },
        { y: 0.64, x: x(0.079), rx: 0.058, rz: 0.062, z: 0.002, w: w(['thigh' + s, 1]) },
        { y: 0.57, x: x(0.081), rx: 0.054, rz: 0.058, z: 0.004, w: w(['thigh' + s, 1]) },
        { y: 0.5, x: x(0.083), rx: 0.049, rz: 0.053, z: 0.008, w: w(['thigh' + s, 1]) },
        { y: 0.455, x: x(0.084), rx: 0.046, rz: 0.05, z: 0.012, w: w(['thigh' + s, 0.75], ['shin' + s, 0.25]) },
        { y: 0.418, x: x(0.085), rx: 0.044, rz: 0.047, z: 0.018, w: w(['thigh' + s, 0.5], ['shin' + s, 0.5]) },
        { y: 0.395, x: x(0.086), rx: 0.043, rz: 0.046, z: 0.02, w: w(['shin' + s, 0.6], ['thigh' + s, 0.4]) },
        { y: 0.36, x: x(0.086), rx: 0.046, rz: 0.049, z: 0.014, w: w(['shin' + s, 1]) },
        { y: 0.32, x: x(0.087), rx: 0.048, rz: 0.05, z: 0.009, w: w(['shin' + s, 1]) },
        { y: 0.27, x: x(0.087), rx: 0.044, rz: 0.046, z: 0.005, w: w(['shin' + s, 1]) },
        { y: 0.225, x: x(0.088), rx: 0.039, rz: 0.041, z: 0.002, w: w(['shin' + s, 1]) },
        { y: 0.19, x: x(0.088), rx: 0.037, rz: 0.039, w: w(['shin' + s, 1]) },
        { y: 0.166, x: x(0.088), rx: 0.048, rz: 0.05, w: w(['shin' + s, 0.85], ['foot' + s, 0.15]) },
        { y: 0.142, x: x(0.088), rx: 0.051, rz: 0.053, w: w(['shin' + s, 0.7], ['foot' + s, 0.3]) },
        { y: 0.13, x: x(0.088), rx: 0.047, rz: 0.049, w: w(['shin' + s, 0.6], ['foot' + s, 0.4]) },
      ],
      {
        segments: segLimb,
        capStart: true,
        capEnd: true,
        vScale: 2,
        // Quadriceps at the front of the thigh, calf at the back of the shin.
        displace: (u, _t, sec) => {
          const y = sec.y ?? 0;
          const dOut = 0.5 - dInner(u);
          const fwd = Math.abs(front(u));
          let k = 1;
          k += 0.032 * smoothstep(0.22, 0.02, fwd) * bell(y, 0.6, 0.08); // quad
          k += 0.04 * smoothstep(0.22, 0.03, 0.5 - fwd) * bell(y, 0.33, 0.05); // calf
          k -= 0.022 * smoothstep(0.16, 0.02, dInner(u)) * bell(y, 0.72, 0.06); // inner tuck
          k += 0.012 * smoothstep(0.2, 0.05, dOut) * bell(y, 0.5, 0.15); // side seam bulk
          k -= 0.02 * bell(y, 0.183, 0.012); // gaiter elastic
          return k;
        },
        tint: (u, _t, sec) => {
          const y = sec.y ?? 0;
          const fwd = Math.abs(front(u));
          let c = TROUSER;
          // Reinforced knee panel with stitched edges — a garment shape, so the
          // leg stops reading as a painted pipe.
          const knee = patch(fwd, y, 0.0, 0.25, 0.372, 0.468, 0.02);
          if (knee > 0.5) c = TROUSER_LIGHT;
          if (knee > 0.2 && knee < 0.5) c = mixHex(c, TROUSER_DARK, 0.5);
          // Cargo pocket on the outer thigh.
          const cargo = patch(0.5 - dInner(u), y, 0.0, 0.11, 0.55, 0.65, 0.012);
          if (cargo > 0.5) c = mixHex(TROUSER_LIGHT, TROUSER_DARK, 0.3);
          if (y < 0.176) c = TROUSER_DARK; // gaiter
          const seam = Math.abs(dInner(u) - 0.5);
          if (seam < 0.012) c = mixHex(c, TROUSER_DARK, 0.7);
          // Snow kicked up onto the lower leg, heaviest at the gaiter.
          const snow = saturate(smoothstep(0.3, 0.15, y)) * (0.25 + 0.5 * wob(u, 8, 1.7));
          return mixHex(c, FROST, snow * 0.55);
        },
        shade: (u, _t, sec) => {
          const y = sec.y ?? 0;
          let ao = 0.9 + 0.1 * smoothstep(0.2, 0.7, y);
          ao *= 1 - 0.32 * smoothstep(0.2, 0.03, dInner(u)) * smoothstep(0.6, 0.76, y); // crotch
          ao *= 1 - 0.16 * smoothstep(0.24, 0.04, 0.5 - Math.abs(front(u))) * bell(y, 0.41, 0.03);
          ao *= 1 - 0.36 * smoothstep(0.65, 0.75, y); // under the jacket hem
          ao *= 1 - 0.22 * bell(y, 0.183, 0.01); // gaiter elastic shadow
          return ao;
        },
      },
    );
  };
  leg(1);
  leg(-1);

  /* ---------------------------------------------------------------- */
  /* leather: boots + mittens                                         */
  /* ---------------------------------------------------------------- */

  const leatherB = new SkinnedGeometryBuilder(rig.boneIndex);
  const lace = new THREE.BoxGeometry(1, 1, 1);
  const boot = (side: 1 | -1) => {
    const s = side === 1 ? 'L' : 'R';
    const x = side * 0.088;
    // Snow crust on the welt and the top of the toe box.
    const snowTint = (u: number, y: number): number =>
      mixHex(BOOT, FROST, saturate(smoothstep(0.05, 0.022, y)) * (0.3 + 0.55 * wob(u, 6, 0.9)));

    // Ankle shaft, tucked under the trouser gaiter.
    leatherB.addTube(
      [
        { y: 0.05, x, rx: 0.046, rz: 0.049, w: w(['foot' + s, 0.85], ['shin' + s, 0.15]), color: BOOT },
        { y: 0.1, x, rx: 0.046, rz: 0.049, w: w(['foot' + s, 0.55], ['shin' + s, 0.45]), color: BOOT },
        { y: 0.155, x, rx: 0.044, rz: 0.047, w: w(['foot' + s, 0.3], ['shin' + s, 0.7]), color: BOOT_DARK },
      ],
      { segments: segSmall, capEnd: true, shade: (_u, t) => 0.78 + 0.22 * t },
    );
    // Foot, built along +Z. The sole sits on y = 0 from the heel to the toe so
    // that an ankle IK target of groundY + 0.078 plants the boot exactly.
    leatherB.addTube(
      [
        { z: -0.062, y: 0.055, x, rx: 0.029, rz: 0.031, boxy: 1.3, w: w(['foot' + s, 1]) },
        { z: -0.042, y: 0.05, x, rx: 0.04, rz: 0.047, boxy: 1.5, w: w(['foot' + s, 1]) },
        { z: -0.012, y: 0.047, x, rx: 0.044, rz: 0.047, boxy: 1.6, w: w(['foot' + s, 1]) },
        { z: 0.022, y: 0.045, x, rx: 0.045, rz: 0.045, boxy: 1.6, w: w(['foot' + s, 0.9], ['toe' + s, 0.1]) },
        { z: 0.058, y: 0.043, x, rx: 0.044, rz: 0.042, boxy: 1.55, w: w(['foot' + s, 0.6], ['toe' + s, 0.4]) },
        { z: 0.095, y: 0.041, x, rx: 0.042, rz: 0.04, boxy: 1.5, w: w(['toe' + s, 0.6], ['foot' + s, 0.4]) },
        { z: 0.128, y: 0.038, x, rx: 0.035, rz: 0.035, boxy: 1.4, w: w(['toe' + s, 0.85], ['foot' + s, 0.15]) },
        { z: 0.147, y: 0.036, x, rx: 0.018, rz: 0.022, boxy: 1.2, w: w(['toe' + s, 1]) },
      ],
      {
        segments: segLimb,
        axis: 'z',
        capStart: true,
        capEnd: true,
        // For an axis-'z' tube, u = 0.25 is the *underside* (see geobuilder).
        tint: (u, t, sec) => {
          const yy = (sec.y ?? 0) - (sec.rz ?? sec.rx) * Math.sin(u * Math.PI * 2);
          const c = t > 0.62 ? mixHex(BOOT, BOOT_DARK, 0.55) : BOOT; // toe cap
          return mixHex(c, snowTint(u, yy), 0.9);
        },
        shade: (u) => 1 - 0.22 * smoothstep(0.16, 0.3, Math.abs(front(u))),
      },
    );
    // Rubber sole slab.
    leatherB.addTube(
      [
        { z: -0.056, y: 0.014, x, rx: 0.029, rz: 0.014, boxy: 2, w: w(['foot' + s, 1]), color: SOLE },
        { z: 0.0, y: 0.013, x, rx: 0.047, rz: 0.014, boxy: 2.4, w: w(['foot' + s, 1]), color: SOLE },
        { z: 0.06, y: 0.012, x, rx: 0.046, rz: 0.013, boxy: 2.4, w: w(['toe' + s, 0.5], ['foot' + s, 0.5]), color: SOLE },
        { z: 0.132, y: 0.012, x, rx: 0.034, rz: 0.012, boxy: 2, w: w(['toe' + s, 1]), color: SOLE },
      ],
      { segments: segSmall, axis: 'z', capStart: true, capEnd: true, shade: () => 0.8 },
    );
    // Instep lace panel: a dark tongue with three bands over it. Boxes, so no
    // authored normals — a box wants its hard edges.
    m4.compose(
      vTmp.set(x, 0.062, 0.03),
      qTmp.setFromEuler(eTmp.set(-0.18, 0, 0)),
      new THREE.Vector3(0.03, 0.03, 0.06),
    );
    leatherB.addGeometry(lace, m4, w(['foot' + s, 1]), BOOT_DARK, PLAIN_SKIN_UV, 0.8);
    for (let i = 0; i < 3; i++) {
      m4.compose(
        vTmp.set(x, 0.076 - i * 0.005, 0.004 + i * 0.026),
        qTmp.identity(),
        new THREE.Vector3(0.045, 0.006, 0.008),
      );
      leatherB.addGeometry(lace, m4, w(['foot' + s, 1]), i === 1 ? GREEN : CREAM, PLAIN_SKIN_UV);
    }

    /**
     * MITTEN. Four blobs: palm, knuckle block, thumb, cuff ring. The hand bone
     * is at x = 0.172, y = 0.674; the mitten hangs below it. The flag staff
     * passes through the fist via `flagHand`, so the palm must stay a closed
     * volume around that point.
     */
    const hx = side * 0.178;
    addBlob(
      leatherB,
      [hx, 0.634, 0.008],
      [0.033, 0.045, 0.038],
      w(['hand' + s, 1]),
      GLOVE,
      undefined,
      undefined,
      (_x, y) => 0.8 + 0.2 * smoothstep(0.6, 0.68, y),
      sphereFine,
    );
    addBlob(
      leatherB,
      [hx, 0.612, 0.014],
      [0.03, 0.027, 0.034],
      w(['hand' + s, 1]),
      mixHex(GLOVE, BOOT_DARK, 0.28),
      undefined,
      undefined,
      0.82,
    );
    // TAPERED TIP. Three stacked ellipsoids of similar size are a ball however
    // they are shaded — the free hand read as a dark lump hanging off the cuff.
    // A mitten narrows to a rounded, slightly forward-curled end, and that
    // taper is the entire difference between "hand" and "blob".
    addBlob(
      leatherB,
      [hx, 0.5945, 0.019],
      [0.023, 0.017, 0.028],
      w(['hand' + s, 1]),
      mixHex(GLOVE, BOOT_DARK, 0.42),
      undefined,
      [0.34, 0, 0],
      0.74,
      sphereFine,
    );
    addBlob(
      leatherB,
      [side * 0.152, 0.6455, 0.029],
      [0.016, 0.031, 0.02],
      w(['hand' + s, 1]),
      GLOVE,
      undefined,
      [0.3, 0, side * 0.5],
      0.9,
    );
    addBlob(
      leatherB,
      [side * 0.172, 0.676, 0.006],
      [0.043, 0.016, 0.046],
      w(['hand' + s, 1]),
      BOOT_DARK,
      undefined,
      undefined,
      0.84,
    );
  };
  boot(1);
  boot(-1);

  /**
   * THE DAYPACK.
   *
   * The chase camera looks at his BACK for essentially the whole run, and his back
   * was a flat navy slab with a scarf tail on it — every piece of costume detail in
   * this model (yoke, zip, pockets, face) is on surfaces the player almost never
   * sees. A small climbing pack is the single highest-value thing that can go on the
   * surface he does see: it breaks the silhouette at the shoulders, it reads
   * instantly as "mountaineer", and it gives the walk cycle something that catches
   * the light as he moves.
   *
   * Skinned to the chest bone so it swings with the torso rather than floating.
   * +Z is his front, so the pack sits at negative z. Sized against a 1.42 m child:
   * 23 cm wide, 32 cm tall, a daypack rather than an expedition haul bag.
   */
  {
    const PACK = mixHex(GLOVE, BOOT_DARK, 0.45);
    const PACK_LID = mixHex(GLOVE, BOOT_DARK, 0.2);
    const STRAP = mixHex(BOOT_DARK, 0x000000, 0.25);
    const packW: W = w(['chest', 0.85], ['neck', 0.15]);

    // Main body, slightly wider at the bottom the way a loaded sack sits.
    addBlob(leatherB, [0, 0.9, -0.112], [0.113, 0.15, 0.072], packW, PACK,
      undefined, [0.06, 0, 0], (_x, y) => 0.72 + 0.28 * smoothstep(0.76, 1.02, y), sphereFine);
    // Lid, overhanging the top of the sack.
    addBlob(leatherB, [0, 1.008, -0.104], [0.104, 0.042, 0.07], packW, PACK_LID,
      undefined, [0.14, 0, 0], 0.86, sphereFine);
    // Rolled mat strapped under the lid: a horizontal that reads as kit, and the
    // one light-toned element, so the pack does not go to a silhouette in shadow.
    addBlob(leatherB, [0, 0.962, -0.166], [0.096, 0.026, 0.026], packW, CREAM,
      undefined, [0, 0, 0], 0.8, sphereFine);

    for (const side of [1, -1]) {
      // Shoulder strap: over the trapezius and down to the chest.
      addBlob(leatherB, [side * 0.062, 1.014, -0.03], [0.022, 0.028, 0.086], packW, STRAP,
        undefined, [0.34, 0, 0], 0.78, sphereFine);
      addBlob(leatherB, [side * 0.07, 0.952, 0.052], [0.02, 0.055, 0.018], packW, STRAP,
        undefined, [-0.16, 0, side * 0.06], 0.82, sphereFine);
      // Compression strap across the sack, with a buckle.
      addBlob(leatherB, [side * 0.052, 0.9, -0.152], [0.02, 0.014, 0.05], packW, STRAP,
        undefined, undefined, 0.84, sphereFine);
    }
    // Sternum strap, the detail that stops the two shoulder straps reading as
    // stripes painted on his chest.
    addBlob(leatherB, [0, 0.986, 0.068], [0.058, 0.012, 0.014], packW, STRAP,
      undefined, undefined, 0.88, sphereFine);

    /* ICE AXE, strapped diagonally across the sack. The one prop that says
     * "climbing" rather than "hiking", and it sits exactly where the chase camera
     * looks. Shaft leaning across the pack, head crossing it at the top: a diagonal
     * over a boxy silhouette is what stops the pack reading as a parcel. */
    addBlob(leatherB, [0.026, 0.912, -0.176], [0.012, 0.15, 0.012], packW,
      mixHex(BOOT_DARK, CREAM, 0.22), undefined, [0.04, 0, 0.34], 0.9, sphereFine);
    addBlob(leatherB, [-0.012, 1.028, -0.17], [0.05, 0.011, 0.014], packW, STEEL,
      undefined, [0, 0, -0.22], 1, sphereFine);
    addBlob(leatherB, [0.062, 0.79, -0.166], [0.012, 0.026, 0.012], packW, STEEL,
      undefined, [0, 0, 0.34], 1, sphereFine);
  }

  sphere.dispose();
  sphereFine.dispose();
  lace.dispose();

  /* ---------------------------------------------------------------- */

  const parts: { b: SkinnedGeometryBuilder; m: THREE.Material; name: string }[] = [
    { b: skinB, m: skinMat, name: 'skin' },
    { b: eyeB, m: eyeMat, name: 'eyes' },
    { b: hairB, m: hairMat, name: 'hair' },
    { b: jacketB, m: jacketMat, name: 'jacket' },
    { b: knitB, m: knitMat, name: 'knit' },
    { b: trouserB, m: trouserMat, name: 'trousers' },
    { b: leatherB, m: leatherMat, name: 'leather' },
  ];

  const meshes: THREE.SkinnedMesh[] = [];
  const geometries: THREE.BufferGeometry[] = [];
  for (const part of parts) {
    const geo = part.b.build(part.name);
    geometries.push(geo);
    const mesh = new THREE.SkinnedMesh(geo, part.m);
    mesh.name = `boy-${part.name}`;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    // The boy is on screen in nearly every frame and his skinned bounds move
    // well outside the bind-pose sphere; culling him is never a win.
    mesh.frustumCulled = false;
    // Identity bind matrix: the geometry is authored in the same character-local
    // space the skeleton's boneInverses were captured in (see rig.ts).
    mesh.bind(rig.skeleton, new THREE.Matrix4());
    meshes.push(mesh);
  }

  /* ---------------------------------------------------------------- */
  /* attachments                                                      */
  /* ---------------------------------------------------------------- */

  flagHand.name = 'flagHand';
  // In the fist, tilted back over the shoulder and slightly outboard so the
  // cloth flies clear of his head instead of clipping it.
  flagHand.position.set(-0.012, -0.014, 0.026);
  // Rotation is re-solved in world space every frame by
  // CharacterSystem.orientStaff; this is just a sane starting value.
  flagHand.rotation.set(-0.28, 0, 0.26);
  rig.byName.handR.add(flagHand);

  mouth.name = 'mouth';
  // Head-bone local position of the lips (world 0, 1.2435, 0.084 at bind).
  mouth.position.set(0, FACE.mouthY - rig.bind.head.y, faceZ(FACE.mouthY) - 0.002);
  rig.byName.head.add(mouth);

  return {
    meshes,
    materials: parts.map((p) => p.m),
    textures: tex,
    flagHand,
    mouth,
    dispose() {
      for (const g of geometries) g.dispose();
      for (const p of parts) p.m.dispose();
      tex.dispose();
    },
  };
}
