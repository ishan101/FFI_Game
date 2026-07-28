import * as THREE from 'three';

/**
 * SKELETON
 * ========
 * A real THREE.Skeleton for the boy. Proportions are deliberately *childlike*:
 * total height 1.42 m with a 0.225 m head, i.e. ~6.3 heads tall. An adult is
 * 7.5-8 heads; using adult proportions on a short character is the single
 * biggest reason procedural humans read as "tiny adult" instead of "child".
 *
 * Conventions that the rest of the character code depends on:
 *  - Character-local space: feet on y = 0, faces +Z, +X is the character's LEFT.
 *    (+Z forward comes from PlayerSystem: yaw = atan2(wishX, wishZ) and
 *     object.rotation.y = yaw, so yaw 0 means "moving towards +Z".)
 *  - EVERY bone has an identity rest rotation. Only positions differ. That makes
 *    a bone's local axes identical to its parent's at rest, which is what lets
 *    the IK solver treat `bone.quaternion` as a plain parent-space rotation and
 *    lets the pose channels use intuitive euler angles.
 *  - ARM SPLAY. The arm chain hangs at 7.7 degrees from vertical
 *    (shoulder x 0.128 -> wrist x 0.172), which puts the wrists 0.344 m apart.
 *    An earlier revision had the chain at 0.136 -> 0.228, i.e. 13 degrees of
 *    splay and wrists 0.456 m apart on a 1.42 m child. That is the single
 *    reason he read as having one arm: the shoulder joint sat *inside* the
 *    jacket's own half-width, so the relaxed arm was swallowed by the torso
 *    silhouette and only the flag arm — swung forward, clear of the body —
 *    was visible at all. The relationship that has to hold is
 *      arm centre x  >  torso half-width  >  arm centre x - arm radius
 *    i.e. a relaxed arm overlaps the ribcage by about half its own width,
 *    which is what a real arm does. mesh.ts is authored against that.
 *  - The legs have a deliberate 4.8 cm knee offset in +Z at bind time. A
 *    perfectly straight bind leg is singular for two-bone IK (the bend plane is
 *    undefined and the solver pops), so the rest pose is *almost* extended:
 *    hip->ankle distance 0.642 against a 0.649 chain length.
 */

export type BoneName =
  | 'hips' | 'spine' | 'chest' | 'neck' | 'head'
  | 'shoulderL' | 'armL' | 'forearmL' | 'handL'
  | 'shoulderR' | 'armR' | 'forearmR' | 'handR'
  | 'thighL' | 'shinL' | 'footL' | 'toeL'
  | 'thighR' | 'shinR' | 'footR' | 'toeR';

/** Bind-pose joint positions in character-local space, metres. */
export const BIND: Record<BoneName, readonly [number, number, number]> = {
  hips: [0, 0.735, 0],
  spine: [0, 0.868, 0.004],
  chest: [0, 0.998, -0.002],
  neck: [0, 1.138, -0.01],
  head: [0, 1.196, 0.004],

  shoulderL: [0.045, 1.108, 0],
  armL: [0.128, 1.074, 0.004],
  forearmL: [0.152, 0.862, 0.008],
  handL: [0.172, 0.674, 0.012],

  shoulderR: [-0.045, 1.108, 0],
  armR: [-0.128, 1.074, 0.004],
  forearmR: [-0.152, 0.862, 0.008],
  handR: [-0.172, 0.674, 0.012],

  thighL: [0.08, 0.72, 0.002],
  shinL: [0.086, 0.402, 0.048],
  footL: [0.088, 0.078, 0],
  toeL: [0.088, 0.032, 0.108],

  thighR: [-0.08, 0.72, 0.002],
  shinR: [-0.086, 0.402, 0.048],
  footR: [-0.088, 0.078, 0],
  toeR: [-0.088, 0.032, 0.108],
};

export const PARENT: Record<BoneName, BoneName | null> = {
  hips: null,
  spine: 'hips',
  chest: 'spine',
  neck: 'chest',
  head: 'neck',

  shoulderL: 'chest',
  armL: 'shoulderL',
  forearmL: 'armL',
  handL: 'forearmL',

  shoulderR: 'chest',
  armR: 'shoulderR',
  forearmR: 'armR',
  handR: 'forearmR',

  thighL: 'hips',
  shinL: 'thighL',
  footL: 'shinL',
  toeL: 'footL',

  thighR: 'hips',
  shinR: 'thighR',
  footR: 'shinR',
  toeR: 'footR',
};

export const BONE_ORDER = Object.keys(BIND) as BoneName[];

/** Silhouette constants shared by the mesh builder, the poser and the IK. */
export const METRICS = {
  height: 1.42,
  headTop: 1.42,
  chinY: 1.205,
  hipY: BIND.hips[1],
  /** Hip joint height above the soles in the rest pose — the "leg length". */
  standHeight: BIND.thighL[1],
  footY: BIND.footL[1],
  shoulderY: BIND.armL[1],
  hipHalfWidth: BIND.thighL[0],
  footHalfWidth: 0.088,
} as const;

export interface Rig {
  /** Root bone (hips). Parent it into the character root. */
  readonly root: THREE.Bone;
  readonly bones: THREE.Bone[];
  readonly byName: Record<BoneName, THREE.Bone>;
  readonly boneIndex: Record<BoneName, number>;
  readonly skeleton: THREE.Skeleton;
  /** Bind-pose positions as vectors, character-local. */
  readonly bind: Record<BoneName, THREE.Vector3>;
}

/**
 * Builds the bone hierarchy and the Skeleton.
 *
 * The skeleton is created while the hierarchy is still *detached*, so every
 * bone.matrixWorld equals its character-local bind matrix and therefore
 * Skeleton's auto-computed boneInverses are character-local too. That is what
 * allows the skinned geometry to be authored directly in character-local space
 * with an identity bind matrix.
 */
export function buildRig(): Rig {
  const byName = {} as Record<BoneName, THREE.Bone>;
  const boneIndex = {} as Record<BoneName, number>;
  const bind = {} as Record<BoneName, THREE.Vector3>;
  const bones: THREE.Bone[] = [];

  for (const name of BONE_ORDER) {
    const bone = new THREE.Bone();
    bone.name = name;
    const p = BIND[name];
    bind[name] = new THREE.Vector3(p[0], p[1], p[2]);
    const parentName = PARENT[name];
    if (parentName) {
      const q = BIND[parentName];
      bone.position.set(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
      byName[parentName].add(bone);
    } else {
      bone.position.set(p[0], p[1], p[2]);
    }
    byName[name] = bone;
    boneIndex[name] = bones.length;
    bones.push(bone);
  }

  const root = byName.hips;
  root.updateMatrixWorld(true);
  const skeleton = new THREE.Skeleton(bones);

  return { root, bones, byName, boneIndex, skeleton, bind };
}

/** Length of the segment from `bone` to `child`, i.e. the bone's own length. */
export function boneLength(child: THREE.Bone): number {
  return child.position.length();
}
