import * as THREE from 'three';
import type { QualitySettings } from '../../core/types';
import { SkinnedGeometryBuilder, type Section, type Weights } from './geobuilder';
import type { Rig } from './rig';
import { buildCharacterTextures, type CharacterTextureSet } from './textures';

/**
 * The boy, built as five skinned meshes that all share one skeleton:
 * skin, hair, garment-fabric (jacket + sleeves + collar), knitwear (cap +
 * scarf wrap), trousers and leather (boots + mittens).
 *
 * Sharing the skeleton keeps the deformation identical across garments (no
 * sleeve sliding off the arm) while letting each material family keep its own
 * PBR maps. Garment *panels* (saffron yoke, white piping, green cuffs) are
 * vertex colours, so recolouring never costs a draw call.
 *
 * Palette: India-saffron and navy dominate, with white piping and a green cuff /
 * hem accent. Deliberately restrained — expedition kit that happens to echo the
 * Tiranga rather than a fancy-dress tricolour.
 */

const NAVY = 0x1d3a63;
const NAVY_DARK = 0x16294a;
const SAFFRON = 0xd9752a;
const WHITE = 0xe8e4dc;
const GREEN = 0x17803d;
const TROUSER = 0x363b43;
const TROUSER_DARK = 0x2a2f37;
const BOOT = 0x4a3324;
const SOLE = 0x1f1d1b;
const GLOVE = 0x54382a;
const CAP = 0xe07a26;
const CAP_BRIM = 0xefe8dc;
const CREAM = 0xe6ded0;
const HAIR = 0x120d0a;
const SKIN_TINT = 0xffffff;

/** Flat patch of the head atlas used by blobs that must not sample the face. */
const PLAIN_SKIN_UV = [0.75, 0.45] as const;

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
  const seg = lo ? 8 : 14;
  const segSmall = lo ? 6 : 10;

  /* ---------------------------------------------------------------- */
  /* materials                                                        */
  /* ---------------------------------------------------------------- */

  const repeat = (t: THREE.Texture | undefined, u: number, v: number) => {
    if (t) t.repeat.set(u, v);
  };
  repeat(tex.quilt.normalMap, 1.6, 1);
  repeat(tex.quilt.roughnessMap, 1.6, 1);
  repeat(tex.knit.normalMap, 2, 1.4);
  repeat(tex.knit.roughnessMap, 2, 1.4);
  repeat(tex.leather.normalMap, 2, 2);
  repeat(tex.leather.roughnessMap, 2, 2);
  repeat(tex.twill.normalMap, 2, 3);
  repeat(tex.twill.roughnessMap, 2, 3);
  repeat(tex.skin.normalMap, 5, 5);
  repeat(tex.skin.roughnessMap, 5, 5);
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
    m.sheenRoughness = 0.72;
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
    // Cheap stand-in for subsurface scattering: a very low warm emissive lifts
    // the shadow side of the face the way blood-through-skin does. Without it,
    // skin in a cold blue key light reads as painted plastic.
    emissive: new THREE.Color(0x3a120a),
    emissiveIntensity: 0.16,
  });

  const hairMat = new THREE.MeshStandardMaterial({
    color: HAIR,
    vertexColors: true,
    normalMap: tex.hair.normalMap,
    roughnessMap: tex.hair.roughnessMap,
    roughness: 1,
    metalness: 0,
    normalScale: new THREE.Vector2(0.8, 0.8),
  });

  const jacketMat = fabric(tex.quilt.normalMap, tex.quilt.roughnessMap, 1.0, 0.35, 0xbfc7d2);
  const knitMat = fabric(tex.knit.normalMap, tex.knit.roughnessMap, 1.2, 0.6, 0xffffff);
  const trouserMat = fabric(tex.twill.normalMap, tex.twill.roughnessMap, 0.8, 0.2, 0x9aa2ad);
  const leatherMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    normalMap: tex.leather.normalMap,
    roughnessMap: tex.leather.roughnessMap,
    roughness: 1,
    metalness: 0,
    normalScale: new THREE.Vector2(0.9, 0.9),
  });

  /* ---------------------------------------------------------------- */
  /* skin: head, neck, ears, nose                                     */
  /* ---------------------------------------------------------------- */

  const skinB = new SkinnedGeometryBuilder(rig.boneIndex);
  const HEAD: W = w(['head', 1]);
  // v is authored from anatomy: v = (y - 1.205) / 0.215 (chin -> crown), which
  // is the mapping the painted face atlas is drawn against.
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
  skinB.addTube(
    [
      headSection(1.208, 0.04, 0.046, 0.004),
      headSection(1.222, 0.062, 0.068, 0.005),
      headSection(1.245, 0.078, 0.085, 0.006),
      headSection(1.268, 0.088, 0.094, 0.006),
      headSection(1.292, 0.095, 0.1, 0.006),
      headSection(1.312, 0.098, 0.103, 0.005),
      headSection(1.34, 0.098, 0.102, 0.003),
      headSection(1.37, 0.092, 0.095, 0.001),
      headSection(1.398, 0.072, 0.075, 0),
      headSection(1.416, 0.04, 0.042, 0),
    ],
    { segments: seg + 6, capStart: true, capEnd: true },
  );

  // Neck. Its own v is pinned to a featureless band of the atlas, otherwise the
  // face would be smeared around the throat.
  const neckW: W = w(['neck', 0.7], ['chest', 0.3]);
  const neckTopW: W = w(['head', 0.55], ['neck', 0.45]);
  skinB.addTube(
    [
      { y: 1.1, rx: 0.052, rz: 0.052, v: 0.75, w: neckW, color: SKIN_TINT },
      { y: 1.16, rx: 0.049, rz: 0.05, v: 0.76, w: neckW, color: SKIN_TINT },
      { y: 1.215, rx: 0.05, rz: 0.052, v: 0.77, w: neckTopW, color: SKIN_TINT },
    ],
    { segments: segSmall, capStart: true },
  );

  const sphere = new THREE.SphereGeometry(1, lo ? 8 : 14, lo ? 6 : 10);
  const m4 = new THREE.Matrix4();
  const addBlob = (
    b: SkinnedGeometryBuilder,
    pos: readonly [number, number, number],
    scale: readonly [number, number, number],
    weights: W,
    color: number,
    uv?: readonly [number, number],
    rot?: readonly [number, number, number],
  ) => {
    m4.identity();
    const e = new THREE.Euler(rot?.[0] ?? 0, rot?.[1] ?? 0, rot?.[2] ?? 0);
    m4.compose(
      new THREE.Vector3(pos[0], pos[1], pos[2]),
      new THREE.Quaternion().setFromEuler(e),
      new THREE.Vector3(scale[0], scale[1], scale[2]),
    );
    b.addGeometry(sphere, m4, weights, color, uv);
  };

  // Ears and nose. Small, blobby, child-like.
  addBlob(skinB, [0.096, 1.3, -0.004], [0.012, 0.028, 0.019], HEAD, SKIN_TINT, PLAIN_SKIN_UV);
  addBlob(skinB, [-0.096, 1.3, -0.004], [0.012, 0.028, 0.019], HEAD, SKIN_TINT, PLAIN_SKIN_UV);
  addBlob(skinB, [0, 1.28, 0.097], [0.016, 0.013, 0.019], HEAD, SKIN_TINT, PLAIN_SKIN_UV);

  /* ---------------------------------------------------------------- */
  /* hair                                                             */
  /* ---------------------------------------------------------------- */

  const hairB = new SkinnedGeometryBuilder(rig.boneIndex);
  // The hair is a thin shell 6 mm outside the skull. `profile` collapses it to
  // *inside* the skull across the face (u 0.25 is dead centre front), which is
  // how the shell becomes a hairline instead of a mask.
  const faceMask = (u: number): number => {
    const d = Math.abs(((u - 0.25 + 1.5) % 1) - 0.5); // distance from the face centre
    return d < 0.28 ? 0.93 : 1;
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
      hairShell(1.268, 0.09, 0.096),
      hairShell(1.295, 0.1, 0.105),
      hairShell(1.325, 0.104, 0.109),
      hairShell(1.355, 0.104, 0.108),
      hairShell(1.382, 0.098, 0.101),
      hairShell(1.402, 0.076, 0.079),
    ],
    { segments: seg + 6, profile: faceMask, vScale: 1 },
  );
  // Fringe peeking out under the cap brim. Kept wide, flat and low: three fat
  // spheres at forehead height read as a spiky wig, not as hair.
  // No forehead fringe: the cap is pulled down to the brows, and any blob big
  // enough to read as hair at this scale reads as a black bar across the eyes
  // instead. Only the sideburns in front of the ears are modelled.
  addBlob(hairB, [0.093, 1.311, 0.028], [0.012, 0.026, 0.026], HEAD, HAIR, undefined, [0, 0, 0.1]);
  addBlob(hairB, [-0.093, 1.311, 0.028], [0.012, 0.026, 0.026], HEAD, HAIR, undefined, [0, 0, -0.1]);

  /* ---------------------------------------------------------------- */
  /* jacket + sleeves + collar                                        */
  /* ---------------------------------------------------------------- */

  const jacketB = new SkinnedGeometryBuilder(rig.boneIndex);
  const HIPS: W = w(['hips', 1]);
  const CHEST: W = w(['chest', 1]);
  jacketB.addTube(
    [
      { y: 0.585, rx: 0.146, rz: 0.118, w: HIPS, color: GREEN },
      { y: 0.608, rx: 0.152, rz: 0.124, w: HIPS, color: GREEN },
      { y: 0.65, rx: 0.152, rz: 0.124, w: HIPS, color: NAVY },
      { y: 0.7, rx: 0.15, rz: 0.122, w: w(['hips', 0.75], ['spine', 0.25]), color: NAVY },
      { y: 0.78, rx: 0.146, rz: 0.12, w: w(['hips', 0.35], ['spine', 0.65]), color: NAVY },
      { y: 0.86, rx: 0.15, rz: 0.122, w: w(['spine', 1]), color: NAVY },
      { y: 0.93, rx: 0.16, rz: 0.128, w: w(['spine', 0.5], ['chest', 0.5]), color: NAVY },
      { y: 0.948, rx: 0.163, rz: 0.13, w: w(['spine', 0.3], ['chest', 0.7]), color: WHITE },
      { y: 0.968, rx: 0.166, rz: 0.131, w: CHEST, color: WHITE },
      { y: 1.0, rx: 0.172, rz: 0.134, w: CHEST, color: SAFFRON },
      { y: 1.06, rx: 0.174, rz: 0.135, w: CHEST, color: SAFFRON },
      { y: 1.1, rx: 0.166, rz: 0.129, w: CHEST, color: SAFFRON },
      { y: 1.132, rx: 0.13, rz: 0.11, w: w(['chest', 0.8], ['neck', 0.2]), color: SAFFRON },
    ],
    { segments: seg + 4, capStart: true, capEnd: true, uScale: 2 },
  );

  // Collar, standing up around the neck.
  jacketB.addTube(
    [
      { y: 1.1, rx: 0.078, rz: 0.074, w: w(['chest', 0.6], ['neck', 0.4]), color: NAVY_DARK },
      { y: 1.15, rx: 0.072, rz: 0.07, w: w(['neck', 0.9], ['chest', 0.1]), color: NAVY_DARK },
      { y: 1.208, rx: 0.076, rz: 0.074, w: w(['neck', 0.75], ['head', 0.25]), color: NAVY },
    ],
    { segments: seg + 2, uScale: 2 },
  );

  const sleeve = (side: 1 | -1) => {
    const s = side === 1 ? 'L' : 'R';
    const x = (v: number) => side * v;
    jacketB.addTube(
      [
        { y: 1.108, x: x(0.118), rx: 0.064, w: w(['shoulder' + s, 0.5], ['chest', 0.5]), color: SAFFRON },
        { y: 1.06, x: x(0.141), rx: 0.058, w: w(['arm' + s, 0.75], ['shoulder' + s, 0.25]), color: SAFFRON },
        { y: 1.0, x: x(0.157), rx: 0.054, w: w(['arm' + s, 1]), color: SAFFRON },
        { y: 0.96, x: x(0.167), rx: 0.052, w: w(['arm' + s, 1]), color: NAVY },
        { y: 0.9, x: x(0.183), rx: 0.05, w: w(['arm' + s, 0.7], ['forearm' + s, 0.3]), color: NAVY },
        { y: 0.866, x: x(0.192), rx: 0.049, w: w(['forearm' + s, 0.6], ['arm' + s, 0.4]), color: NAVY },
        { y: 0.82, x: x(0.201), rx: 0.047, w: w(['forearm' + s, 1]), color: NAVY },
        { y: 0.75, x: x(0.2145), rx: 0.045, w: w(['forearm' + s, 1]), color: NAVY },
        { y: 0.702, x: x(0.2235), rx: 0.047, w: w(['forearm' + s, 0.8], ['hand' + s, 0.2]), color: NAVY },
        { y: 0.686, x: x(0.2266), rx: 0.049, w: w(['hand' + s, 0.6], ['forearm' + s, 0.4]), color: GREEN },
      ],
      { segments: seg, capStart: true, capEnd: true },
    );
  };
  sleeve(1);
  sleeve(-1);

  /* ---------------------------------------------------------------- */
  /* knitwear: cap, pom-pom, scarf wrap                               */
  /* ---------------------------------------------------------------- */

  const knitB = new SkinnedGeometryBuilder(rig.boneIndex);
  knitB.addTube(
    [
      { y: 1.326, rx: 0.104, rz: 0.108, w: HEAD, color: CAP_BRIM },
      { y: 1.35, rx: 0.108, rz: 0.112, w: HEAD, color: CAP_BRIM },
      { y: 1.372, rx: 0.104, rz: 0.108, w: HEAD, color: CAP },
      { y: 1.392, rx: 0.098, rz: 0.101, w: HEAD, color: CAP },
      { y: 1.412, rx: 0.084, rz: 0.087, w: HEAD, color: CAP },
      { y: 1.43, rx: 0.058, rz: 0.06, w: HEAD, color: CAP },
      { y: 1.442, rx: 0.028, rz: 0.03, w: HEAD, color: CAP },
    ],
    { segments: seg + 4, capEnd: true, uScale: 3, vScale: 1.2 },
  );
  addBlob(knitB, [0, 1.462, 0], [0.032, 0.03, 0.032], HEAD, CAP_BRIM);

  // Scarf wrapped twice around the neck. The flapping tail is a separate cloth
  // strip driven by the wind (see CharacterSystem).
  knitB.addTube(
    [
      // Rolled, not conical, and its lower rings are buried inside the jacket so
      // no floating hem shows where wool meets nylon.
      { y: 1.05, rx: 0.1, rz: 0.096, w: w(['chest', 0.7], ['neck', 0.3]), color: CREAM },
      { y: 1.095, rx: 0.114, rz: 0.108, w: w(['chest', 0.4], ['neck', 0.6]), color: CREAM },
      { y: 1.128, rx: 0.12, rz: 0.113, w: w(['neck', 0.9], ['chest', 0.1]), color: CREAM },
      { y: 1.152, rx: 0.113, rz: 0.107, w: w(['neck', 1]), color: GREEN },
      { y: 1.176, rx: 0.1, rz: 0.095, w: w(['neck', 1]), color: CREAM },
      { y: 1.198, rx: 0.086, rz: 0.083, w: w(['neck', 0.7], ['head', 0.3]), color: CREAM },
    ],
    { segments: seg + 8, uScale: 3, vScale: 1.2 },
  );

  /* ---------------------------------------------------------------- */
  /* trousers                                                         */
  /* ---------------------------------------------------------------- */

  const trouserB = new SkinnedGeometryBuilder(rig.boneIndex);
  const leg = (side: 1 | -1) => {
    const s = side === 1 ? 'L' : 'R';
    const x = (v: number) => side * v;
    trouserB.addTube(
      [
        { y: 0.775, x: x(0.079), rx: 0.072, rz: 0.075, w: w(['hips', 0.7], ['thigh' + s, 0.3]), color: TROUSER },
        { y: 0.7, x: x(0.08), rx: 0.07, rz: 0.073, w: w(['thigh' + s, 0.85], ['hips', 0.15]), color: TROUSER },
        { y: 0.6, x: x(0.082), rx: 0.065, rz: 0.068, w: w(['thigh' + s, 1]), color: TROUSER },
        { y: 0.5, x: x(0.084), rx: 0.059, rz: 0.062, w: w(['thigh' + s, 1]), color: TROUSER },
        { y: 0.435, x: x(0.085), z: 0.012, rx: 0.056, rz: 0.06, w: w(['thigh' + s, 0.7], ['shin' + s, 0.3]), color: TROUSER },
        { y: 0.402, x: x(0.086), z: 0.02, rx: 0.055, rz: 0.06, w: w(['shin' + s, 0.55], ['thigh' + s, 0.45]), color: TROUSER },
        { y: 0.34, x: x(0.087), z: 0.014, rx: 0.052, rz: 0.055, w: w(['shin' + s, 1]), color: TROUSER },
        { y: 0.25, x: x(0.087), z: 0.006, rx: 0.048, rz: 0.05, w: w(['shin' + s, 1]), color: TROUSER },
        { y: 0.2, x: x(0.088), z: 0.002, rx: 0.046, rz: 0.048, w: w(['shin' + s, 1]), color: TROUSER },
        { y: 0.155, x: x(0.088), rx: 0.056, rz: 0.058, w: w(['shin' + s, 0.85], ['foot' + s, 0.15]), color: TROUSER_DARK },
        { y: 0.125, x: x(0.088), rx: 0.058, rz: 0.06, w: w(['shin' + s, 0.7], ['foot' + s, 0.3]), color: TROUSER_DARK },
      ],
      { segments: seg, capStart: true, capEnd: true, vScale: 2 },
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
    // Ankle shaft, tucked under the trouser gaiter.
    leatherB.addTube(
      [
        { y: 0.05, x, rx: 0.049, rz: 0.052, w: w(['foot' + s, 0.85], ['shin' + s, 0.15]), color: BOOT },
        { y: 0.1, x, rx: 0.05, rz: 0.053, w: w(['foot' + s, 0.55], ['shin' + s, 0.45]), color: BOOT },
        { y: 0.15, x, rx: 0.051, rz: 0.054, w: w(['foot' + s, 0.35], ['shin' + s, 0.65]), color: BOOT },
      ],
      { segments: segSmall, capEnd: true },
    );
    // Foot, built along +Z. The sole sits on y = 0 from the heel to the toe so
    // that an ankle IK target of groundY + 0.078 plants the boot exactly.
    leatherB.addTube(
      [
        { z: -0.062, y: 0.055, x, rx: 0.03, rz: 0.03, boxy: 1.3, w: w(['foot' + s, 1]), color: BOOT },
        { z: -0.04, y: 0.05, x, rx: 0.042, rz: 0.046, boxy: 1.5, w: w(['foot' + s, 1]), color: BOOT },
        { z: 0.0, y: 0.046, x, rx: 0.046, rz: 0.046, boxy: 1.6, w: w(['foot' + s, 1]), color: BOOT },
        { z: 0.045, y: 0.043, x, rx: 0.046, rz: 0.043, boxy: 1.6, w: w(['foot' + s, 0.8], ['toe' + s, 0.2]), color: BOOT },
        { z: 0.09, y: 0.04, x, rx: 0.043, rz: 0.04, boxy: 1.5, w: w(['toe' + s, 0.5], ['foot' + s, 0.5]), color: BOOT },
        { z: 0.125, y: 0.038, x, rx: 0.034, rz: 0.034, boxy: 1.4, w: w(['toe' + s, 0.8], ['foot' + s, 0.2]), color: BOOT },
        { z: 0.145, y: 0.036, x, rx: 0.018, rz: 0.022, boxy: 1.2, w: w(['toe' + s, 1]), color: BOOT },
      ],
      { segments: seg, axis: 'z', capStart: true, capEnd: true },
    );
    // Rubber sole slab.
    leatherB.addTube(
      [
        { z: -0.056, y: 0.014, x, rx: 0.03, rz: 0.014, boxy: 2, w: w(['foot' + s, 1]), color: SOLE },
        { z: 0.0, y: 0.013, x, rx: 0.049, rz: 0.014, boxy: 2.4, w: w(['foot' + s, 1]), color: SOLE },
        { z: 0.06, y: 0.012, x, rx: 0.047, rz: 0.013, boxy: 2.4, w: w(['toe' + s, 0.5], ['foot' + s, 0.5]), color: SOLE },
        { z: 0.13, y: 0.012, x, rx: 0.034, rz: 0.012, boxy: 2, w: w(['toe' + s, 1]), color: SOLE },
      ],
      { segments: segSmall, axis: 'z', capStart: true, capEnd: true },
    );
    // Laces: three green bands over the instep.
    const lace = new THREE.BoxGeometry(1, 1, 1);
    for (let i = 0; i < 3; i++) {
      m4.compose(
        new THREE.Vector3(x, 0.074 - i * 0.004, 0.005 + i * 0.026),
        new THREE.Quaternion(),
        new THREE.Vector3(0.05, 0.007, 0.009),
      );
      leatherB.addGeometry(lace, m4, w(['foot' + s, 1]), GREEN, PLAIN_SKIN_UV);
    }
    lace.dispose();

    // Mitten: palm blob plus a thumb.
    const hx = side * 0.238;
    addBlob(leatherB, [hx, 0.632, 0.012], [0.036, 0.055, 0.042], w(['hand' + s, 1]), GLOVE);
    addBlob(
      leatherB,
      [side * 0.212, 0.648, 0.03],
      [0.016, 0.028, 0.018],
      w(['hand' + s, 1]),
      GLOVE,
      undefined,
      [0.3, 0, side * 0.5],
    );
    // Cuff ring where the mitten meets the sleeve.
    addBlob(leatherB, [side * 0.229, 0.679, 0.008], [0.043, 0.016, 0.046], w(['hand' + s, 1]), BOOT);
  };
  boot(1);
  boot(-1);

  sphere.dispose();

  /* ---------------------------------------------------------------- */

  const parts: { b: SkinnedGeometryBuilder; m: THREE.Material; name: string }[] = [
    { b: skinB, m: skinMat, name: 'skin' },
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
