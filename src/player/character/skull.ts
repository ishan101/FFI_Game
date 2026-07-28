/**
 * SKULL PROFILE
 * =============
 * One table, two consumers: mesh.ts lathes the head from it, textures.ts paints
 * the face against it. Before this existed the paint used a hard-coded head
 * circumference while the mesh used its own radii, so every painted feature
 * landed a few millimetres off the geometry it was supposed to sit under — on a
 * 0.17 m head that is enough to slide an iris off its eyeball.
 *
 * Conventions (character-local, metres): +X is his LEFT, +Z is forward, the head
 * spans y 1.206 (chin) .. 1.419 (crown) on a 1.42 m body.
 *
 * A ring at height y is  x = cz? no:  x = rx*cos(2*pi*u),  z = cz + rz*sin(2*pi*u)
 * so u = 0.25 is dead centre of the face (+Z) and u = 0.75 the back of the head.
 */

export interface SkullRing {
  /** Height, metres. */
  y: number;
  /** Half-breadth (across X). */
  rx: number;
  /** Half-depth (along Z). */
  rz: number;
  /** Ring centre offset along Z: the face plane leans forward low on the head. */
  z: number;
}

/**
 * Child proportions: breadth 0.168, depth 0.192, chin-to-crown 0.213. An earlier
 * revision used breadth 0.196 — wider than it was deep, which is a shape no
 * human skull has, and it left the (correctly spaced) eyes marooned in the
 * middle of a slab so the face resolved as a pale smear at any distance.
 */
export const SKULL: readonly SkullRing[] = [
  { y: 1.206, rx: 0.040, rz: 0.047, z: 0.006 },
  { y: 1.218, rx: 0.052, rz: 0.060, z: 0.007 },
  { y: 1.232, rx: 0.062, rz: 0.071, z: 0.008 },
  { y: 1.248, rx: 0.070, rz: 0.079, z: 0.008 },
  { y: 1.266, rx: 0.076, rz: 0.086, z: 0.008 },
  { y: 1.284, rx: 0.080, rz: 0.092, z: 0.007 },
  { y: 1.302, rx: 0.083, rz: 0.096, z: 0.006 },
  { y: 1.320, rx: 0.084, rz: 0.098, z: 0.005 },
  { y: 1.340, rx: 0.084, rz: 0.099, z: 0.003 },
  { y: 1.362, rx: 0.082, rz: 0.096, z: 0.001 },
  { y: 1.384, rx: 0.075, rz: 0.088, z: 0.0 },
  { y: 1.402, rx: 0.061, rz: 0.072, z: 0.0 },
  { y: 1.414, rx: 0.041, rz: 0.048, z: 0.0 },
  { y: 1.419, rx: 0.019, rz: 0.022, z: 0.0 },
];

/** Anatomical landmarks. Every feature in mesh.ts and textures.ts uses these. */
export const FACE = {
  chinY: 1.206,
  crownY: 1.419,
  /** v = 0 of the head atlas, and its span. */
  vBase: 1.205,
  vSpan: 0.215,
  mouthY: 1.2435,
  noseBaseY: 1.2705,
  noseTipY: 1.2745,
  eyeY: 1.3075,
  /** Half the interpupillary distance. */
  eyeX: 0.0265,
  browY: 1.3295,
  earY: 1.292,
  /** How much the eye socket recesses the skull radius, as a multiplier. */
  socketK: 0.94,
} as const;

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

function sample(y: number, key: 'rx' | 'rz' | 'z'): number {
  const n = SKULL.length;
  if (y <= SKULL[0].y) return SKULL[0][key];
  if (y >= SKULL[n - 1].y) return SKULL[n - 1][key];
  for (let i = 1; i < n; i++) {
    if (y <= SKULL[i].y) {
      const a = SKULL[i - 1];
      const b = SKULL[i];
      const t = (y - a.y) / (b.y - a.y);
      return lerp(a[key], b[key], t);
    }
  }
  return SKULL[n - 1][key];
}

export const skullRx = (y: number): number => sample(y, 'rx');
export const skullRz = (y: number): number => sample(y, 'rz');
export const skullCz = (y: number): number => sample(y, 'z');

/** Surface z on the centre line of the face at height y. */
export const faceZ = (y: number): number => skullCz(y) + skullRz(y);

/** Head-atlas v for an anatomical height. */
export const vOf = (y: number): number => (y - FACE.vBase) / FACE.vSpan;

/**
 * Head-atlas u for a lateral offset. Exact inverse of the lathe:
 * x = rx*k*cos(2*pi*u) and u = 0.25 + du gives x = -rx*k*sin(2*pi*du), so a
 * feature at +X (his left) lives at u slightly BELOW 0.25.
 *
 * `k` is the local radius multiplier from the anatomy displacement — the eyes
 * sit in a recess, and ignoring that pushes the painted iris ~1.5 mm outboard
 * of the geometry bead it has to line up with.
 */
export function uOf(x: number, y: number, k = 1): number {
  const r = Math.max(1e-4, skullRx(y) * k);
  const s = Math.max(-1, Math.min(1, x / r));
  return 0.25 - Math.asin(s) / (Math.PI * 2);
}

/** Arc length (metres) around the skull for a u-space distance at height y. */
export const arcOf = (du: number, y: number): number => du * Math.PI * 2 * skullRx(y);
