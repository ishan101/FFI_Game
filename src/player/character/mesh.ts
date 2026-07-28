import * as THREE from 'three';
import { lerp, saturate, smoothstep } from '../../core/noise';
import type { QualitySettings } from '../../core/types';
import { SkinnedGeometryBuilder, type Section, type Weights } from './geobuilder';
import type { Rig } from './rig';
import { buildCharacterTextures, type CharacterTextureSet } from './textures';

/**
 * THE BOY — MESH
 * ==============
 * Seven skinned meshes sharing one skeleton: skin, eyes, hair, garment fabric
 * (jacket + sleeves + collar), knitwear (cap + scarf wrap), trousers and
 * leather (boots + mittens). Sharing the skeleton keeps deformation identical
 * across garments (no sleeve sliding off an arm) while letting each material
 * family keep its own PBR maps.
 *
 * Two ideas do most of the work here:
 *
 * 1. FORM BY DISPLACEMENT. Every tube gets a per-vertex radius modulation, so
 *    a lathe becomes anatomy: brow ridge, eye socket, cheek, chin, chest,
 *    shoulder blade, deltoid, calf, the raised zip placket, the hem roll. A
 *    plain lathe reads as a primitive no matter how good the material is.
 *
 * 2. PANELS, NOT STRIPES. Garment colour is authored as a function of position
 *    *around* the body as well as up it, so the saffron reads as a chevron yoke
 *    with a stitched piping seam, cut by vertical panel seams and a centre zip.
 *    Colour that only varies with height can only ever produce horizontal
 *    bands, and horizontal bands on a torso are the single loudest "toy" tell.
 *    Vertex colours also carry baked occlusion (armpit, hem underside, collar
 *    shadow, crotch) and baked frost on up-facing surfaces.
 *
 * Palette echoes the Tiranga without being a fancy-dress tricolour: expedition
 * navy body, saffron yoke, off-white piping, a single green cuff tab.
 */

/* ---- palette ---- */
const NAVY = 0x2c3c54;
const NAVY_MID = 0x25334a;
const NAVY_DARK = 0x1a2434;
const SAFFRON = 0xc4712c;
const SAFFRON_DARK = 0x9d5722;
const PIPING = 0xd6cfc2;
const GREEN = 0x2c6b45;
const ZIP = 0x596069;
const FROST = 0xe4ebf2;

const TROUSER = 0x3b4048;
const TROUSER_LIGHT = 0x474d57;
const TROUSER_DARK = 0x282c33;

const BOOT = 0x59402e;
const BOOT_DARK = 0x3a291d;
const SOLE = 0x201e1c;
const GLOVE = 0x6d4a33;

const CAP = 0xc4702a;
const CAP_RIB = 0xb0621f;
const CAP_BAND = 0xcfc3af;
const CREAM = 0xe4dbcc;

const HAIR = 0x2a2018;
const SKIN_TINT = 0xffffff;
const IRIS = 0x33200f;
const PUPIL = 0x0a0705;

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

/** Signed u-distance from the centre front (u = 0.25 is +Z, the face/chest). */
const front = (u: number): number => ((u - 0.25 + 1.5) % 1) - 0.5;
/** Distance from the nearest mid-line: 0 at centre front AND centre back. */
const midline = (u: number): number => {
  const d = Math.abs(front(u));
  return Math.min(d, 0.5 - d);
};
/** Gaussian bump, for anatomy that peaks at a height and fades. */
const bell = (x: number, c: number, w: number): number => Math.exp(-(((x - c) / w) ** 2));
/** Smooth band between a and b. */
const band = (x: number, a: number, b: number, soft = 0.02): number =>
  smoothstep(a - soft, a + soft, x) * smoothstep(b + soft, b - soft, x);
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
   *  and head are the densest; sleeves and legs need taper more than facets. */
  const segTorso = lo ? 12 : 28;
  const segHead = lo ? 12 : 26;
  const segLimb = lo ? 8 : 20;
  const segSmall = lo ? 6 : 12;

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
    normalScale: new THREE.Vector2(0.5, 0.5),
    // Cheap stand-in for subsurface scattering: a low warm emissive lifts the
    // shadow side of the face the way blood-through-skin does. Without it, skin
    // in a cold blue key light reads as painted plastic.
    emissive: new THREE.Color(0x38160c),
    emissiveIntensity: 0.2,
  });

  const hairMat = new THREE.MeshStandardMaterial({
    color: HAIR,
    vertexColors: true,
    normalMap: tex.hair.normalMap,
    roughnessMap: tex.hair.roughnessMap,
    roughness: 0.62,
    metalness: 0,
    normalScale: new THREE.Vector2(1.0, 1.0),
  });

  // Eyes are their own material for one reason: they are the only wet surface
  // on him. A low roughness gives a real specular catch-light from the sun,
  // which is what makes eyes read as eyes rather than as painted dots.
  const eyeMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.28,
    metalness: 0,
  });

  const jacketMat = fabric(tex.quilt.normalMap, tex.quilt.roughnessMap, 1.35, 0.4, 0xc6cedb);
  const knitMat = fabric(tex.knit.normalMap, tex.knit.roughnessMap, 1.55, 0.62, 0xffffff);
  const trouserMat = fabric(tex.twill.normalMap, tex.twill.roughnessMap, 1.0, 0.22, 0x9aa2ad);
  const leatherMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    normalMap: tex.leather.normalMap,
    roughnessMap: tex.leather.roughnessMap,
    roughness: 1,
    metalness: 0,
    normalScale: new THREE.Vector2(1.1, 1.1),
  });

  /* ---------------------------------------------------------------- */
  /* shared blob helper                                               */
  /* ---------------------------------------------------------------- */

  const sphere = new THREE.SphereGeometry(1, lo ? 8 : 14, lo ? 6 : 10);
  const sphereFine = new THREE.SphereGeometry(1, lo ? 8 : 16, lo ? 6 : 12);
  const m4 = new THREE.Matrix4();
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
    m4.identity();
    const e = new THREE.Euler(rot?.[0] ?? 0, rot?.[1] ?? 0, rot?.[2] ?? 0);
    m4.compose(
      new THREE.Vector3(pos[0], pos[1], pos[2]),
      new THREE.Quaternion().setFromEuler(e),
      new THREE.Vector3(scale[0], scale[1], scale[2]),
    );
    b.addGeometry(geo, m4, weights, color, uv, shade);
  };

  /* ---------------------------------------------------------------- */
  /* skin: head, neck, ears, nose, lids                               */
  /* ---------------------------------------------------------------- */

  const skinB = new SkinnedGeometryBuilder(rig.boneIndex);
  const HEAD: W = w(['head', 1]);
  // v is authored from anatomy: v = (y - 1.205) / 0.215 (chin -> crown), which
  // is the mapping the painted face atlas is drawn against. Feature heights:
  //   eye line 1.308 -> v 0.479   brow 1.330 -> v 0.581   mouth 1.245 -> v 0.186
  const headV = (y: number) => (y - 1.205) / 0.215;
  const headSection = (y: number, rx: number, rz: number, z = 0): Section => ({
    y,
    z,
    rx,
    rz,
    v: headV(y),
    w: HEAD,
    color: SKIN_TINT,
  });

  /**
   * Facial anatomy as a radius field. Every term is a real landmark: without
   * the brow ridge and the socket recess the eyes have nowhere to sit and the
   * face resolves as a pale smear at any distance past 3 m.
   */
  const headForm = (u: number, _t: number, s: Section): number => {
    const y = s.y ?? 0;
    const d = Math.abs(front(u));
    let k = 1;
    k += 0.032 * smoothstep(0.115, 0.03, d) * bell(y, 1.327, 0.015); // brow ridge
    k -= 0.062 * band(d, 0.012, 0.095, 0.022) * bell(y, 1.309, 0.015); // eye socket
    k += 0.03 * band(d, 0.045, 0.125, 0.03) * bell(y, 1.272, 0.02); // cheek
    k -= 0.028 * band(d, 0.15, 0.235, 0.03) * bell(y, 1.318, 0.03); // temple
    k += 0.022 * smoothstep(0.085, 0.02, d) * bell(y, 1.253, 0.013); // upper lip
    k += 0.05 * smoothstep(0.09, 0.015, d) * bell(y, 1.227, 0.019); // chin
    k -= 0.045 * band(d, 0.125, 0.27, 0.035) * bell(y, 1.235, 0.022); // jaw taper
    k += 0.022 * smoothstep(0.12, 0.02, 0.5 - d) * bell(y, 1.345, 0.045); // occiput
    return k;
  };

  /** Baked occlusion on the face: sockets, under the brow, under the jaw. */
  const headShade = (u: number, _t: number, s: Section): number => {
    const y = s.y ?? 0;
    const d = Math.abs(front(u));
    let ao = 1;
    ao *= 1 - 0.24 * band(d, 0.015, 0.09, 0.02) * bell(y, 1.311, 0.011); // socket
    ao *= 1 - 0.12 * band(d, 0.05, 0.14, 0.03) * bell(y, 1.288, 0.014); // under cheekbone
    ao *= 1 - 0.13 * smoothstep(1.235, 1.208, y); // under the jaw
    ao *= 1 - 0.1 * smoothstep(0.16, 0.4, d) * smoothstep(1.29, 1.24, y); // jaw sides
    return ao;
  };

  skinB.addTube(
    [
      headSection(1.208, 0.048, 0.052, 0.004),
      headSection(1.22, 0.062, 0.066, 0.005),
      headSection(1.235, 0.073, 0.078, 0.006),
      headSection(1.252, 0.081, 0.086, 0.006),
      headSection(1.27, 0.088, 0.093, 0.006),
      headSection(1.288, 0.094, 0.098, 0.006),
      headSection(1.306, 0.097, 0.101, 0.005),
      headSection(1.326, 0.098, 0.102, 0.004),
      headSection(1.348, 0.098, 0.101, 0.002),
      headSection(1.372, 0.094, 0.096, 0),
      headSection(1.394, 0.082, 0.084, 0),
      headSection(1.41, 0.06, 0.062, 0),
      headSection(1.419, 0.03, 0.032, 0),
    ],
    { segments: segHead, capStart: true, capEnd: true, displace: headForm, shade: headShade },
  );

  // Neck. Its v is pinned to a featureless band of the atlas, otherwise the
  // face would be smeared around the throat.
  const neckW: W = w(['neck', 0.7], ['chest', 0.3]);
  const neckTopW: W = w(['head', 0.55], ['neck', 0.45]);
  const neckShade = (u: number, t: number): number =>
    (1 - 0.22 * t) * (1 - 0.12 * smoothstep(0.2, 0.0, Math.abs(front(u))));
  skinB.addTube(
    [
      { y: 1.1, rx: 0.052, rz: 0.052, v: 0.75, w: neckW, color: SKIN_TINT },
      { y: 1.16, rx: 0.049, rz: 0.05, v: 0.76, w: neckW, color: SKIN_TINT },
      { y: 1.215, rx: 0.051, rz: 0.053, v: 0.77, w: neckTopW, color: SKIN_TINT },
    ],
    { segments: segSmall, capStart: true, shade: (u, t) => neckShade(u, 1 - t) },
  );

  // Ears: helix plus a shaded concha, in front of the hairline.
  for (const side of [1, -1] as const) {
    addBlob(
      skinB,
      [side * 0.0955, 1.292, -0.002],
      [0.0105, 0.026, 0.019],
      HEAD,
      SKIN_TINT,
      PLAIN_SKIN_UV,
      [0, 0, side * -0.08],
      0.94,
    );
    addBlob(
      skinB,
      [side * 0.0975, 1.294, 0.002],
      [0.006, 0.016, 0.011],
      HEAD,
      SKIN_TINT,
      PLAIN_SKIN_UV,
      undefined,
      0.68,
    );
  }

  // Nose: bridge, tip, two wings. A single sphere reads as a snout — and so does
  // a tip that stands more than ~8 mm off the cheek plane on a 22 cm head.
  addBlob(skinB, [0, 1.293, 0.0865], [0.008, 0.02, 0.0105], HEAD, SKIN_TINT, PLAIN_SKIN_UV);
  addBlob(skinB, [0, 1.2745, 0.0925], [0.0125, 0.0098, 0.0115], HEAD, SKIN_TINT, PLAIN_SKIN_UV);
  for (const side of [1, -1] as const) {
    addBlob(
      skinB,
      [side * 0.0112, 1.2715, 0.089],
      [0.0062, 0.007, 0.0085],
      HEAD,
      SKIN_TINT,
      PLAIN_SKIN_UV,
      undefined,
      0.9,
    );
  }

  // Eyelids. Real geometry, because the eyeball has to be *set into* something
  // or it reads as a bead glued on. Upper lid edge 1.3125, lower 1.3035, so the
  // aperture is 9 mm — a child's eye is proportionally large.
  for (const side of [1, -1] as const) {
    addBlob(
      skinB,
      [side * 0.0265, 1.324, 0.0885],
      [0.0205, 0.0086, 0.0092],
      HEAD,
      SKIN_TINT,
      PLAIN_SKIN_UV,
      [0.12, 0, side * -0.06],
      0.86,
      sphereFine,
    );
    addBlob(
      skinB,
      [side * 0.0265, 1.2952, 0.0885],
      [0.0195, 0.0058, 0.0088],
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
    const ex = side * 0.0265;
    // A full eyeball sphere set into a lathe skull loses: the socket recess only
    // exists at whichever ring vertices happen to fall inside it, so the
    // interpolated skin surface swallows everything but the very front of the
    // sphere. So the *shape* of the eye — whites, canthi, lid line, limbal ring
    // — is painted (textures.ts, aligned to these same coordinates) and the
    // geometry is reduced to a small wet cornea bead that sits on the paint.
    // It cannot wash out with the mip chain, and being the only low-roughness
    // surface on him it picks up a real specular catch-light.
    addBlob(eyeB, [ex, 1.3068, 0.0925], [0.0042, 0.0042, 0.0026], HEAD, IRIS, undefined, undefined, 1, sphereFine);
    addBlob(eyeB, [ex, 1.3068, 0.0942], [0.0021, 0.0021, 0.0012], HEAD, PUPIL, undefined, undefined, 1, sphereFine);
  }

  /* ---------------------------------------------------------------- */
  /* hair                                                             */
  /* ---------------------------------------------------------------- */

  const hairB = new SkinnedGeometryBuilder(rig.boneIndex);
  // Shell 5 mm outside the skull. `profile` collapses it *inside* the skull
  // across the face, which is how a closed shell becomes a hairline.
  // Face: well inside the skull. Ear zone: tucked *behind* the ear, so the ears
  // read as ears instead of the hair swallowing them into a headphone shape.
  // Back and nape: full thickness.
  const faceMask = (u: number): number => {
    const d = Math.abs(front(u));
    if (d < 0.19) return 0.9;
    return lerp(0.925, 1, smoothstep(0.21, 0.34, d));
  };
  const hairShell = (y: number, rx: number, rz: number): Section => ({
    y,
    rx,
    rz,
    v: headV(y),
    w: HEAD,
    color: HAIR,
  });
  hairB.addTube(
    [
      hairShell(1.258, 0.088, 0.093),
      hairShell(1.282, 0.098, 0.103),
      hairShell(1.305, 0.102, 0.106),
      hairShell(1.328, 0.103, 0.107),
      hairShell(1.35, 0.103, 0.106),
      hairShell(1.372, 0.099, 0.101),
      hairShell(1.394, 0.087, 0.089),
    ],
    {
      segments: segHead,
      profile: faceMask,
      // Nape hair is thicker than the sides; tufts break the shell's edge.
      displace: (u, t) => 1 + 0.03 * smoothstep(0.18, 0.05, 0.5 - Math.abs(front(u))) * (1 - t),
      shade: (_u, t) => 0.8 + 0.2 * t,
    },
  );
  // Fringe under the cap band, sitting ABOVE the brow line (1.330) with a
  // centimetre of forehead showing. A fringe that reaches the brows merges with
  // the eyes into one dark horizontal mass and the whole face is lost — the
  // gap between hair and brow is what makes a head read as a head.
  //
  // The lower edge is jagged in u, not straight: where the ripple dips, the
  // shell sinks inside the skull and the hair simply is not there, which is
  // what reads as separate tufts.
  // A closed shell across the forehead — however its lower edge is modulated —
  // still reads as one hard black band, i.e. as a headband rather than as hair.
  // Individual overlapping tufts, each with its own length and thickness, give
  // the ragged edge and the depth variation that read as a child's fringe.
  // A solid backing from the cap band down to just above the brow, so the tufts
  // only have to supply the ragged edge and never read as separate beads.
  hairB.addTube(
    [
      { y: 1.343, rx: 0.101, rz: 0.105, v: headV(1.343), w: HEAD, color: HAIR },
      { y: 1.352, rx: 0.103, rz: 0.107, v: headV(1.352), w: HEAD, color: HAIR },
      { y: 1.361, rx: 0.103, rz: 0.106, v: headV(1.361), w: HEAD, color: HAIR },
    ],
    {
      segments: segHead,
      displace: (u) => lerp(0.88, 1, smoothstep(0.22, 0.13, Math.abs(front(u)))),
      shade: (_u, t) => 0.74 + 0.26 * t,
    },
  );
  // Tufts: wide, flat and heavily overlapping. Round blobs at this scale read as
  // a string of beads; what makes hair read as hair is a soft ragged BOTTOM edge
  // on an otherwise continuous mass.
  const tufts = lo ? 8 : 14;
  for (let i = 0; i < tufts; i++) {
    const f = i / (tufts - 1);
    const du = lerp(-0.175, 0.175, f);
    const a = Math.PI * 2 * du;
    const j = wob(f, 2.7, 0.9) * 0.6 + wob(f, 5.3, 2.4) * 0.4;
    const sy = lerp(0.0055, 0.0085, j);
    const bottom = lerp(1.3335, 1.3425, wob(f, 3.4, 1.7));
    const rx = 0.0985;
    const rz = 0.1025;
    addBlob(
      hairB,
      [-rx * Math.sin(a), bottom + sy, rz * Math.cos(a)],
      [lerp(0.019, 0.026, 1 - j), sy, lerp(0.009, 0.013, j)],
      HEAD,
      HAIR,
      undefined,
      [0.12, -a * 0.9, du * 1.6],
      0.78 + 0.16 * j,
    );
  }
  // Nape hair. The main shell stops at 1.258 because it has to clear the face;
  // from behind that left the whole lower skull bare, so at gameplay distance
  // the back of his head read as a pale blob with a black band on it. This tube
  // exists only where u is behind the ears.
  const napeProfile = (u: number): number => (Math.abs(front(u)) > 0.31 ? 1 : 0.8);
  hairB.addTube(
    [
      { y: 1.231, rx: 0.079, rz: 0.083, v: headV(1.231), w: HEAD, color: HAIR },
      { y: 1.248, rx: 0.085, rz: 0.089, v: headV(1.248), w: HEAD, color: HAIR },
      { y: 1.266, rx: 0.091, rz: 0.096, v: headV(1.266), w: HEAD, color: HAIR },
    ],
    {
      segments: segHead,
      profile: napeProfile,
      shade: (_u, t) => 0.66 + 0.24 * t,
    },
  );

  // Sideburns in front of the ears, kept low and thin.
  for (const side of [1, -1] as const) {
    addBlob(
      hairB,
      [side * 0.0925, 1.3, 0.012],
      [0.008, 0.016, 0.014],
      HEAD,
      HAIR,
      undefined,
      [0, 0, side * 0.1],
      0.85,
    );
  }
  // Brows and lash lines as real (dark, hair-material) geometry. At gameplay
  // distance the whole face is a dozen pixels; a hard dark horizontal at the
  // top of each eye and a brow above it are the two shapes that survive, and
  // they are the difference between "a face" and "a pale smear". Painted ones
  // blur away with the mip chain, geometry does not.
  for (const side of [1, -1] as const) {
    addBlob(
      hairB,
      [side * 0.0285, 1.3275, 0.0885],
      [0.0235, 0.0042, 0.0085],
      HEAD,
      mixHex(HAIR, 0x3a2a1a, 0.45),
      undefined,
      [0, side * -0.12, side * -0.13],
      1,
      sphereFine,
    );
    addBlob(
      hairB,
      [side * 0.0265, 1.3145, 0.0915],
      [0.0185, 0.0024, 0.005],
      HEAD,
      HAIR,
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

  /** Chevron yoke boundary: lowest at the centre front and back, high at the
   *  shoulders. A curved seam is the cheapest way to stop a colour change from
   *  reading as a stripe. */
  const yokeY = (u: number): number => 0.962 + 0.3 * midline(u);

  const HEM_TOP = 0.712;

  const jacketTint = (u: number, _t: number, s: Section): number => {
    const y = s.y ?? 0;
    const d = Math.abs(front(u));
    const yk = yokeY(u);

    // Centre-front zip placket, full height.
    if (d < 0.013) return ZIP;
    if (d < 0.023) return mixHex(NAVY_DARK, PIPING, 0.35);

    let c: number;
    if (y > yk + 0.013) {
      // Saffron yoke, darker on the flanks so it is not a flat fill.
      c = mixHex(SAFFRON, SAFFRON_DARK, smoothstep(0.1, 0.24, d) * 0.75);
    } else if (y > yk + 0.004) {
      c = mixHex(PIPING, NAVY_DARK, 0.4); // stitched piping along the chevron seam
    } else if (y < HEM_TOP) {
      c = NAVY_DARK; // hem band
      if (y > HEM_TOP - 0.007) c = mixHex(NAVY_DARK, PIPING, 0.5);
    } else {
      c = d > 0.16 && d < 0.34 ? NAVY_MID : NAVY;
      // Vertical panel seams. These are what actually kill the banding: the eye
      // reads the verticals as tailoring and stops reading the horizontals.
      const seam = Math.min(
        Math.abs(d - 0.16),
        Math.abs(d - 0.34),
        Math.abs(d - 0.085),
      );
      if (seam < 0.006) c = mixHex(c, NAVY_DARK, 0.75);
      else if (seam < 0.011) c = mixHex(c, PIPING, 0.16);
    }
    // Frost caught on the up-facing shoulder shelf.
    const frost =
      0.34 * smoothstep(1.015, 1.06, y) * band(d, 0.1, 0.4, 0.08) * (0.5 + 0.5 * wob(u, 9, 1.3));
    return mixHex(c, FROST, frost);
  };

  const jacketShade = (u: number, _t: number, s: Section): number => {
    const y = s.y ?? 0;
    const d = Math.abs(front(u));
    let ao = 0.9 + 0.1 * smoothstep(0.6, 1.02, y); // ambient gradient
    ao *= 1 - 0.26 * band(d, 0.19, 0.31, 0.07) * bell(y, 1.05, 0.05); // armpit
    ao *= 1 - 0.34 * smoothstep(HEM_TOP, 0.668, y); // hem underside
    ao *= 1 - 0.1 * bell(y, 0.778, 0.028); // waist crease
    ao *= 1 - 0.3 * smoothstep(1.085, 1.135, y); // inside the collar
    ao *= 1 - 0.13 * bell(y, yokeY(u) - 0.014, 0.012); // shadow under the yoke seam
    ao *= 1 - 0.08 * bell(d, 0.5, 0.1); // centre back
    return ao;
  };

  const jacketForm = (u: number, _t: number, s: Section): number => {
    const y = s.y ?? 0;
    const d = Math.abs(front(u));
    let k = 1;
    k += 0.05 * smoothstep(0.028, 0.008, d); // raised zip placket
    k += 0.02 * band(d, 0.0, 0.14, 0.05) * bell(y, 0.955, 0.05); // chest
    k += 0.016 * band(d, 0.36, 0.5, 0.07) * bell(y, 1.01, 0.05); // shoulder blades
    k -= 0.02 * band(d, 0.22, 0.28, 0.05) * bell(y, 0.82, 0.09); // flank tuck
    k += 0.012 * bell(y, 0.694, 0.014); // hem roll
    return k;
  };

  jacketB.addTube(
    [
      { y: 0.672, rx: 0.14, rz: 0.11, w: HIPS },
      { y: 0.682, rx: 0.153, rz: 0.121, w: HIPS },
      { y: 0.696, rx: 0.158, rz: 0.126, w: HIPS },
      { y: 0.716, rx: 0.152, rz: 0.121, w: HIPS },
      { y: 0.744, rx: 0.146, rz: 0.116, w: w(['hips', 0.7], ['spine', 0.3]) },
      { y: 0.775, rx: 0.142, rz: 0.113, w: w(['hips', 0.35], ['spine', 0.65]) },
      { y: 0.805, rx: 0.142, rz: 0.114, w: w(['spine', 1]) },
      { y: 0.835, rx: 0.146, rz: 0.117, w: w(['spine', 0.8], ['chest', 0.2]) },
      { y: 0.868, rx: 0.151, rz: 0.121, w: w(['spine', 0.5], ['chest', 0.5]) },
      { y: 0.9, rx: 0.157, rz: 0.126, w: CHEST },
      { y: 0.93, rx: 0.162, rz: 0.13, w: CHEST },
      { y: 0.96, rx: 0.165, rz: 0.132, w: CHEST },
      { y: 0.995, rx: 0.167, rz: 0.133, w: CHEST },
      { y: 1.025, rx: 0.165, rz: 0.131, w: CHEST },
      { y: 1.055, rx: 0.158, rz: 0.126, w: CHEST },
      { y: 1.08, rx: 0.146, rz: 0.118, w: CHEST },
      { y: 1.1, rx: 0.13, rz: 0.108, w: w(['chest', 0.85], ['neck', 0.15]) },
      { y: 1.118, rx: 0.112, rz: 0.098, w: w(['chest', 0.7], ['neck', 0.3]) },
      { y: 1.132, rx: 0.098, rz: 0.09, w: w(['chest', 0.6], ['neck', 0.4]) },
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
  jacketB.addTube(
    [
      { y: 1.1, rx: 0.082, rz: 0.078, w: w(['chest', 0.6], ['neck', 0.4]), color: NAVY_DARK },
      { y: 1.15, rx: 0.079, rz: 0.076, w: w(['neck', 0.9], ['chest', 0.1]), color: NAVY_DARK },
      { y: 1.192, rx: 0.083, rz: 0.08, w: w(['neck', 0.8], ['head', 0.2]), color: NAVY },
      { y: 1.208, rx: 0.079, rz: 0.076, w: w(['neck', 0.7], ['head', 0.3]), color: CREAM },
    ],
    {
      segments: segTorso,
      uScale: 2,
      shade: (u, t) => (0.72 + 0.28 * (1 - t)) * (1 - 0.12 * bell(Math.abs(front(u)), 0.5, 0.12)),
      tint: (u, t, s) => {
        if (t < 0.9 && Math.abs(front(u)) < 0.02) return ZIP;
        return s.color;
      },
    },
  );

  const sleeve = (side: 1 | -1) => {
    const s = side === 1 ? 'L' : 'R';
    const x = (v: number) => side * v;
    // u facing the torso: +X arm sees the body at -X (u = 0.5), and vice versa.
    const innerU = side === 1 ? 0.5 : 0.0;
    const dInner = (u: number) => {
      const d = Math.abs(((u - innerU + 1.5) % 1) - 0.5);
      return d;
    };
    jacketB.addTube(
      [
        { y: 1.108, x: x(0.108), rx: 0.07, rz: 0.068, w: w(['shoulder' + s, 0.55], ['chest', 0.45]) },
        { y: 1.082, x: x(0.126), rx: 0.068, rz: 0.066, w: w(['shoulder' + s, 0.5], ['arm' + s, 0.5]) },
        { y: 1.05, x: x(0.144), rx: 0.064, rz: 0.062, w: w(['arm' + s, 0.8], ['shoulder' + s, 0.2]) },
        { y: 1.012, x: x(0.155), rx: 0.058, rz: 0.056, w: w(['arm' + s, 1]) },
        { y: 0.97, x: x(0.166), rx: 0.053, rz: 0.052, w: w(['arm' + s, 1]) },
        { y: 0.925, x: x(0.177), rx: 0.05, rz: 0.05, w: w(['arm' + s, 0.85], ['forearm' + s, 0.15]) },
        { y: 0.884, x: x(0.188), rx: 0.049, rz: 0.05, w: w(['arm' + s, 0.5], ['forearm' + s, 0.5]) },
        { y: 0.858, x: x(0.195), rx: 0.05, rz: 0.051, w: w(['forearm' + s, 0.7], ['arm' + s, 0.3]) },
        { y: 0.82, x: x(0.202), rx: 0.048, rz: 0.049, w: w(['forearm' + s, 1]) },
        { y: 0.775, x: x(0.211), rx: 0.045, rz: 0.046, w: w(['forearm' + s, 1]) },
        { y: 0.735, x: x(0.219), rx: 0.042, rz: 0.043, w: w(['forearm' + s, 1]) },
        { y: 0.708, x: x(0.224), rx: 0.041, rz: 0.042, w: w(['forearm' + s, 0.85], ['hand' + s, 0.15]) },
        { y: 0.696, x: x(0.2265), rx: 0.047, rz: 0.048, w: w(['hand' + s, 0.5], ['forearm' + s, 0.5]) },
        { y: 0.684, x: x(0.229), rx: 0.044, rz: 0.045, w: w(['hand' + s, 0.7], ['forearm' + s, 0.3]) },
      ],
      {
        segments: segLimb,
        capStart: true,
        capEnd: true,
        vScale: 1.4,
        // Deltoid on the outboard face, elbow point on the back of the arm.
        displace: (u, t) =>
          1 +
          0.07 * smoothstep(0.34, 0.1, dInner(u)) * bell(t, 0.1, 0.1) -
          0.05 * smoothstep(0.16, 0.02, dInner(u)) * bell(t, 0.06, 0.08),
        tint: (u, t) => {
          // The yoke wraps onto the shoulder cap, then a piping seam, then navy.
          if (t < 0.13) return mixHex(SAFFRON, SAFFRON_DARK, 0.25 + 0.5 * smoothstep(0.3, 0.05, dInner(u)));
          if (t < 0.17) return PIPING;
          if (t > 0.88) return t > 0.93 ? GREEN : NAVY_DARK; // cuff + green tab
          let c = dInner(u) > 0.3 ? NAVY : NAVY_MID;
          // Outboard sleeve seam.
          if (Math.abs(dInner(u) - 0.5) < 0.02) c = mixHex(c, NAVY_DARK, 0.6);
          const frost = 0.3 * smoothstep(0.22, 0.05, t) * smoothstep(0.3, 0.1, dInner(u));
          return mixHex(c, FROST, frost);
        },
        shade: (u, t) =>
          (0.88 + 0.12 * smoothstep(0.85, 0.2, t)) *
          (1 - 0.28 * smoothstep(0.22, 0.02, dInner(u)) * smoothstep(0.55, 0.05, t)) *
          (1 - 0.12 * bell(t, 0.55, 0.06)),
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
  // sits above the brow so there is a forehead and a fringe under it — pulling
  // a cap to the eyebrows is what turned the old head into a featureless blob.
  const ribs = lo ? 8 : 13;
  knitB.addTube(
    [
      { y: 1.352, rx: 0.103, rz: 0.107, w: HEAD, color: CAP_BAND },
      { y: 1.361, rx: 0.11, rz: 0.113, w: HEAD, color: CAP_BAND },
      { y: 1.372, rx: 0.11, rz: 0.113, w: HEAD, color: CAP_BAND },
      { y: 1.381, rx: 0.105, rz: 0.108, w: HEAD, color: CAP },
      { y: 1.392, rx: 0.101, rz: 0.104, w: HEAD, color: CAP },
      { y: 1.404, rx: 0.094, rz: 0.096, w: HEAD, color: CAP },
      { y: 1.414, rx: 0.082, rz: 0.084, w: HEAD, color: CAP },
      { y: 1.424, rx: 0.062, rz: 0.064, w: HEAD, color: CAP },
      { y: 1.432, rx: 0.038, rz: 0.039, w: HEAD, color: CAP },
      { y: 1.438, rx: 0.017, rz: 0.018, w: HEAD, color: CAP },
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
        let c = mixHex(base, mixHex(base, CAP_RIB, 0.5), (1 - rib) * 0.3);
        if (t > 0.55) c = mixHex(c, FROST, 0.3 * smoothstep(0.55, 0.95, t) * (0.4 + 0.6 * wob(u, 7, 0.4)));
        return c;
      },
      shade: (_u, t) => 0.86 + 0.14 * smoothstep(0.0, 0.35, t),
    },
  );
  addBlob(knitB, [0, 1.451, 0], [0.031, 0.03, 0.031], HEAD, mixHex(CAP_BAND, FROST, 0.3));

  // Scarf wrapped twice around the neck, tucked into the jacket. The flapping
  // tail is a separate cloth strip driven by the wind (see CharacterSystem).
  knitB.addTube(
    [
      { y: 1.048, rx: 0.103, rz: 0.1, w: w(['chest', 0.7], ['neck', 0.3]), color: CREAM },
      { y: 1.09, rx: 0.116, rz: 0.111, w: w(['chest', 0.4], ['neck', 0.6]), color: CREAM },
      { y: 1.124, rx: 0.122, rz: 0.116, w: w(['neck', 0.9], ['chest', 0.1]), color: CREAM },
      { y: 1.15, rx: 0.115, rz: 0.11, w: w(['neck', 1]), color: mixHex(CREAM, GREEN, 0.55) },
      { y: 1.174, rx: 0.102, rz: 0.098, w: w(['neck', 1]), color: CREAM },
      { y: 1.196, rx: 0.088, rz: 0.086, w: w(['neck', 0.7], ['head', 0.3]), color: CREAM },
    ],
    {
      segments: segTorso,
      uScale: 3,
      vScale: 1.2,
      // The wrap is thicker where it crosses at the back left, like real cloth
      // doubling over itself.
      displace: (u, t) => 1 + 0.045 * smoothstep(0.22, 0.05, Math.abs(front(u) - 0.36)) * bell(t, 0.45, 0.35),
      tint: (u, _t, s) => mixHex(s.color ?? CREAM, FROST, 0.18 * wob(u, 5, 2.2)),
      shade: (u, t) =>
        (0.82 + 0.18 * t) * (1 - 0.16 * bell(Math.abs(front(u)), 0.0, 0.12) * smoothstep(0.6, 0.1, t)),
    },
  );

  /* ---------------------------------------------------------------- */
  /* trousers                                                         */
  /* ---------------------------------------------------------------- */

  const trouserB = new SkinnedGeometryBuilder(rig.boneIndex);
  const leg = (side: 1 | -1) => {
    const s = side === 1 ? 'L' : 'R';
    const x = (v: number) => side * v;
    // Inner face of the leg: +X leg is closest to the body at -X (u = 0.5).
    const innerU = side === 1 ? 0.5 : 0.0;
    const dInner = (u: number) => Math.abs(((u - innerU + 1.5) % 1) - 0.5);
    trouserB.addTube(
      [
        { y: 0.762, x: x(0.078), rx: 0.076, rz: 0.079, w: w(['hips', 0.75], ['thigh' + s, 0.25]) },
        { y: 0.7, x: x(0.079), rx: 0.074, rz: 0.077, w: w(['thigh' + s, 0.85], ['hips', 0.15]) },
        { y: 0.64, x: x(0.08), rx: 0.071, rz: 0.074, z: 0.002, w: w(['thigh' + s, 1]) },
        { y: 0.57, x: x(0.082), rx: 0.066, rz: 0.069, z: 0.004, w: w(['thigh' + s, 1]) },
        { y: 0.5, x: x(0.084), rx: 0.06, rz: 0.063, z: 0.008, w: w(['thigh' + s, 1]) },
        { y: 0.455, x: x(0.085), rx: 0.056, rz: 0.059, z: 0.012, w: w(['thigh' + s, 0.75], ['shin' + s, 0.25]) },
        { y: 0.418, x: x(0.086), rx: 0.053, rz: 0.057, z: 0.018, w: w(['thigh' + s, 0.5], ['shin' + s, 0.5]) },
        { y: 0.395, x: x(0.086), rx: 0.052, rz: 0.056, z: 0.02, w: w(['shin' + s, 0.6], ['thigh' + s, 0.4]) },
        { y: 0.36, x: x(0.087), rx: 0.056, rz: 0.059, z: 0.014, w: w(['shin' + s, 1]) },
        { y: 0.32, x: x(0.087), rx: 0.057, rz: 0.06, z: 0.009, w: w(['shin' + s, 1]) },
        { y: 0.27, x: x(0.087), rx: 0.051, rz: 0.053, z: 0.005, w: w(['shin' + s, 1]) },
        { y: 0.225, x: x(0.088), rx: 0.045, rz: 0.047, z: 0.002, w: w(['shin' + s, 1]) },
        { y: 0.19, x: x(0.088), rx: 0.042, rz: 0.044, w: w(['shin' + s, 1]) },
        { y: 0.166, x: x(0.088), rx: 0.053, rz: 0.055, w: w(['shin' + s, 0.85], ['foot' + s, 0.15]) },
        { y: 0.142, x: x(0.088), rx: 0.056, rz: 0.058, w: w(['shin' + s, 0.7], ['foot' + s, 0.3]) },
        { y: 0.13, x: x(0.088), rx: 0.051, rz: 0.053, w: w(['shin' + s, 0.6], ['foot' + s, 0.4]) },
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
          k += 0.03 * smoothstep(0.22, 0.02, fwd) * bell(y, 0.6, 0.08); // quad
          k += 0.035 * smoothstep(0.22, 0.03, 0.5 - fwd) * bell(y, 0.33, 0.05); // calf
          k -= 0.02 * smoothstep(0.16, 0.02, dInner(u)) * bell(y, 0.72, 0.06); // inner tuck
          k += 0.012 * smoothstep(0.2, 0.05, dOut) * bell(y, 0.5, 0.15); // side seam bulk
          return k;
        },
        tint: (u, _t, sec) => {
          const y = sec.y ?? 0;
          let c = TROUSER;
          // Reinforced knee panel with stitched edges — a garment shape, so the
          // leg stops reading as a painted pipe.
          const knee = smoothstep(0.47, 0.44, y) * smoothstep(0.36, 0.39, y);
          if (knee > 0.5 && Math.abs(front(u)) < 0.26) c = TROUSER_LIGHT;
          if (y < 0.176) c = TROUSER_DARK; // gaiter
          const seam = Math.abs(dInner(u) - 0.5);
          if (seam < 0.012) c = mixHex(c, TROUSER_DARK, 0.7);
          // Snow kicked up onto the lower leg, heaviest at the gaiter.
          const snow = saturate(smoothstep(0.28, 0.14, y)) * (0.25 + 0.5 * wob(u, 8, 1.7));
          return mixHex(c, FROST, snow * 0.5);
        },
        shade: (u, _t, sec) => {
          const y = sec.y ?? 0;
          let ao = 0.9 + 0.1 * smoothstep(0.2, 0.7, y);
          ao *= 1 - 0.3 * smoothstep(0.2, 0.03, dInner(u)) * smoothstep(0.6, 0.76, y); // crotch
          ao *= 1 - 0.16 * smoothstep(0.24, 0.04, 0.5 - Math.abs(front(u))) * bell(y, 0.41, 0.03); // knee back
          ao *= 1 - 0.34 * smoothstep(0.63, 0.73, y); // under the jacket hem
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
  const boot = (side: 1 | -1) => {
    const s = side === 1 ? 'L' : 'R';
    const x = side * 0.088;
    // Snow crust on the welt and the top of the toe box.
    const snowTint = (u: number, y: number): number =>
      mixHex(BOOT, FROST, saturate(smoothstep(0.05, 0.022, y)) * (0.3 + 0.55 * wob(u, 6, 0.9)));

    // Ankle shaft, tucked under the trouser gaiter.
    leatherB.addTube(
      [
        { y: 0.05, x, rx: 0.05, rz: 0.053, w: w(['foot' + s, 0.85], ['shin' + s, 0.15]), color: BOOT },
        { y: 0.1, x, rx: 0.051, rz: 0.054, w: w(['foot' + s, 0.55], ['shin' + s, 0.45]), color: BOOT },
        { y: 0.155, x, rx: 0.052, rz: 0.055, w: w(['foot' + s, 0.3], ['shin' + s, 0.7]), color: BOOT_DARK },
      ],
      { segments: segSmall, capEnd: true, shade: (_u, t) => 0.8 + 0.2 * t },
    );
    // Foot, built along +Z. The sole sits on y = 0 from the heel to the toe so
    // that an ankle IK target of groundY + 0.078 plants the boot exactly.
    leatherB.addTube(
      [
        { z: -0.064, y: 0.055, x, rx: 0.031, rz: 0.031, boxy: 1.3, w: w(['foot' + s, 1]) },
        { z: -0.042, y: 0.05, x, rx: 0.043, rz: 0.047, boxy: 1.5, w: w(['foot' + s, 1]) },
        { z: -0.012, y: 0.047, x, rx: 0.047, rz: 0.047, boxy: 1.6, w: w(['foot' + s, 1]) },
        { z: 0.022, y: 0.045, x, rx: 0.048, rz: 0.045, boxy: 1.6, w: w(['foot' + s, 0.9], ['toe' + s, 0.1]) },
        { z: 0.058, y: 0.043, x, rx: 0.047, rz: 0.042, boxy: 1.55, w: w(['foot' + s, 0.6], ['toe' + s, 0.4]) },
        { z: 0.095, y: 0.041, x, rx: 0.044, rz: 0.04, boxy: 1.5, w: w(['toe' + s, 0.6], ['foot' + s, 0.4]) },
        { z: 0.128, y: 0.038, x, rx: 0.036, rz: 0.035, boxy: 1.4, w: w(['toe' + s, 0.85], ['foot' + s, 0.15]) },
        { z: 0.147, y: 0.036, x, rx: 0.019, rz: 0.023, boxy: 1.2, w: w(['toe' + s, 1]) },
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
        { z: -0.058, y: 0.014, x, rx: 0.031, rz: 0.014, boxy: 2, w: w(['foot' + s, 1]), color: SOLE },
        { z: 0.0, y: 0.013, x, rx: 0.05, rz: 0.014, boxy: 2.4, w: w(['foot' + s, 1]), color: SOLE },
        { z: 0.06, y: 0.012, x, rx: 0.048, rz: 0.013, boxy: 2.4, w: w(['toe' + s, 0.5], ['foot' + s, 0.5]), color: SOLE },
        { z: 0.132, y: 0.012, x, rx: 0.035, rz: 0.012, boxy: 2, w: w(['toe' + s, 1]), color: SOLE },
      ],
      { segments: segSmall, axis: 'z', capStart: true, capEnd: true, shade: () => 0.8 },
    );
    // Instep lace panel: a dark tongue with three bands over it.
    const lace = new THREE.BoxGeometry(1, 1, 1);
    m4.compose(
      new THREE.Vector3(x, 0.062, 0.03),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.18, 0, 0)),
      new THREE.Vector3(0.032, 0.03, 0.062),
    );
    leatherB.addGeometry(lace, m4, w(['foot' + s, 1]), BOOT_DARK, PLAIN_SKIN_UV, 0.8);
    for (let i = 0; i < 3; i++) {
      m4.compose(
        new THREE.Vector3(x, 0.076 - i * 0.005, 0.004 + i * 0.026),
        new THREE.Quaternion(),
        new THREE.Vector3(0.048, 0.006, 0.008),
      );
      leatherB.addGeometry(lace, m4, w(['foot' + s, 1]), i === 1 ? GREEN : CREAM, PLAIN_SKIN_UV);
    }
    lace.dispose();

    // Mitten: palm, knuckle block, thumb, cuff ring.
    const hx = side * 0.236;
    addBlob(leatherB, [hx, 0.633, 0.008], [0.037, 0.05, 0.043], w(['hand' + s, 1]), GLOVE, undefined, undefined, (
      _x,
      y,
    ) => 0.82 + 0.18 * smoothstep(0.6, 0.68, y));
    addBlob(leatherB, [hx, 0.612, 0.014], [0.033, 0.026, 0.036], w(['hand' + s, 1]), mixHex(GLOVE, BOOT_DARK, 0.3), undefined, undefined, 0.82);
    addBlob(
      leatherB,
      [side * 0.211, 0.647, 0.028],
      [0.016, 0.03, 0.019],
      w(['hand' + s, 1]),
      GLOVE,
      undefined,
      [0.3, 0, side * 0.5],
      0.9,
    );
    addBlob(leatherB, [side * 0.229, 0.678, 0.006], [0.045, 0.017, 0.048], w(['hand' + s, 1]), BOOT_DARK, undefined, undefined, 0.86);
  };
  boot(1);
  boot(-1);

  sphere.dispose();
  sphereFine.dispose();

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
    const geo = part.b.build();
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
  flagHand.position.set(-0.012, -0.012, 0.026);
  // Rotation is re-solved in world space every frame by
  // CharacterSystem.orientStaff; this is just a sane starting value.
  flagHand.rotation.set(-0.28, 0, 0.26);
  rig.byName.handR.add(flagHand);

  mouth.name = 'mouth';
  // Head-bone local position of the lips (world 0, 1.243, 0.091 at bind).
  mouth.position.set(0, 0.047, 0.087);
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
