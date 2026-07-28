import * as THREE from 'three';

/**
 * Analytic two-bone IK.
 *
 * The usual textbook solution assumes the bind chain is perfectly straight, so
 * the knee angle drops out of the law of cosines. Our bind chain is *not*
 * straight (see rig.ts — a straight bind chain is a singularity), so we solve
 * the exact trigonometric equation instead:
 *
 *   |hip->ankle|^2 = L1^2 + L2^2 + 2*L1*L2 * (a1 . Rx(t) a2)
 *
 * with a1 / a2 the bind directions of the two segments. Expanding the dot
 * product gives  A cos t + B sin t + C , a plain sinusoid we can invert
 * exactly. Two roots exist (knee bending forwards / backwards); we always take
 * the branch that bends *away* from the pole vector, which for a leg is the
 * anatomically correct one.
 */

const _pInv = new THREE.Matrix4();
const _target = new THREE.Vector3();
const _v = new THREE.Vector3();
const _a1 = new THREE.Vector3();
const _a2 = new THREE.Vector3();
const _p = new THREE.Vector3();
const _rot = new THREE.Vector3();
const _axis = new THREE.Vector3();
const _knee = new THREE.Vector3();
const _pole = new THREE.Vector3();
const _cur = new THREE.Vector3();
const _des = new THREE.Vector3();
const _cross = new THREE.Vector3();
const _qParent = new THREE.Quaternion();
const _qInv = new THREE.Quaternion();
const _qUpper = new THREE.Quaternion();
const _qMid = new THREE.Quaternion();
const _qTwist = new THREE.Quaternion();

export interface LimbIKResult {
  /** Chain was clamped because the target was out of reach. */
  clamped: boolean;
  /** World-space rotation of the mid bone after the solve (for the end joint). */
  midWorldQuat: THREE.Quaternion;
}

const _midWorld = new THREE.Quaternion();
const _result: LimbIKResult = { clamped: false, midWorldQuat: _midWorld };

/**
 * Rotates `upper` and `mid` so that the origin of `end` lands on `targetWorld`.
 *
 * @param poleDirWorld  Direction the mid joint (knee/elbow) should point.
 * @param weight        0 leaves the incoming FK pose untouched, 1 is full IK.
 *                      Anything between slerps, which is how we cross-fade
 *                      between IK locomotion and hand-authored FK poses
 *                      (climbing, jumping) without a pop.
 * @param maxBend       Upper clamp on the joint angle, radians.
 *
 * Requires `upper.parent.matrixWorld` to be up to date.
 */
export function solveLimbIK(
  upper: THREE.Bone,
  mid: THREE.Bone,
  end: THREE.Bone,
  targetWorld: THREE.Vector3,
  poleDirWorld: THREE.Vector3,
  weight: number,
  maxBend = 2.45,
): LimbIKResult {
  const parent = upper.parent;
  _result.clamped = false;
  if (!parent) return _result;

  parent.getWorldQuaternion(_qParent);

  // Everything below happens in the upper bone's PARENT space, where the upper
  // bone's own quaternion is exactly the rotation we are solving for.
  _pInv.copy(parent.matrixWorld).invert();
  _target.copy(targetWorld).applyMatrix4(_pInv);
  _v.copy(_target).sub(upper.position);

  const l1 = mid.position.length();
  const l2 = end.position.length();
  if (l1 < 1e-6 || l2 < 1e-6) return _result;
  _a1.copy(mid.position).divideScalar(l1);
  _a2.copy(end.position).divideScalar(l2);

  let d = _v.length();
  const minD = Math.abs(l1 - l2) + 0.02;
  const maxD = (l1 + l2) * 0.998;
  if (d < 1e-5) {
    // Degenerate target sitting on the hip: nudge it downwards so the solve is
    // well defined instead of producing NaNs.
    _v.set(0, -minD, 0);
    d = minD;
  }
  if (d > maxD) {
    _result.clamped = true;
    d = maxD;
  } else if (d < minD) {
    _result.clamped = true;
    d = minD;
  }

  // A cos t + B sin t + C  ==  (d^2 - L1^2 - L2^2) / (2 L1 L2)
  const A = _a1.y * _a2.y + _a1.z * _a2.z;
  const B = _a1.z * _a2.y - _a1.y * _a2.z;
  const C = _a1.x * _a2.x;
  const want = (d * d - l1 * l1 - l2 * l2) / (2 * l1 * l2);
  const R = Math.hypot(A, B);
  let t = 0;
  if (R > 1e-6) {
    const k = Math.min(1, Math.max(-1, (want - C) / R));
    const phi = Math.atan2(B, A);
    // phi is the fully extended solution; phi + acos(k) bends the joint the
    // anatomically correct way (see the derivation in the header).
    t = phi + Math.acos(k);
    if (t < phi) t = phi;
    if (t > maxBend) t = maxBend;
  }

  // Ankle position in upper-bone space for the chosen joint angle.
  const ct = Math.cos(t);
  const st = Math.sin(t);
  _rot.set(_a2.x, _a2.y * ct - _a2.z * st, _a2.y * st + _a2.z * ct).multiplyScalar(l2);
  _p.copy(_a1).multiplyScalar(l1).add(_rot);

  const pLen = _p.length();
  if (pLen < 1e-6) return _result;
  _axis.copy(_v).normalize();
  _qUpper.setFromUnitVectors(_p.divideScalar(pLen), _axis);

  // Twist the whole chain about the hip->ankle axis so the knee faces the pole.
  _knee.copy(_a1).multiplyScalar(l1).applyQuaternion(_qUpper);
  _qInv.copy(_qParent).invert();
  _pole.copy(poleDirWorld).applyQuaternion(_qInv);
  _cur.copy(_knee).addScaledVector(_axis, -_knee.dot(_axis));
  _des.copy(_pole).addScaledVector(_axis, -_pole.dot(_axis));
  if (_cur.lengthSq() > 1e-8 && _des.lengthSq() > 1e-8) {
    _cur.normalize();
    _des.normalize();
    const angle = Math.atan2(_cross.crossVectors(_cur, _des).dot(_axis), _cur.dot(_des));
    _qTwist.setFromAxisAngle(_axis, angle);
    _qUpper.premultiply(_qTwist);
  }

  _qMid.setFromAxisAngle(X_AXIS, t);

  const w = Math.min(1, Math.max(0, weight));
  upper.quaternion.slerp(_qUpper, w);
  mid.quaternion.slerp(_qMid, w);

  // World rotation of the mid bone, so the caller can orient the end joint
  // (foot on a slope) without a second matrixWorld pass. Valid because every
  // bone has an identity rest rotation and no scale.
  _midWorld.copy(_qParent).multiply(upper.quaternion).multiply(mid.quaternion);
  return _result;
}

const X_AXIS = new THREE.Vector3(1, 0, 0);
