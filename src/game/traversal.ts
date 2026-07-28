/**
 * TRAVERSAL COURSE
 * ================
 * The platforming between checkpoints: the moraine boulders, the ice causeway,
 * the timber staircase, the broken rope bridge, the wind pillars and the drift
 * ridges. Positions and jump distances are authored in layout.ts (and audited
 * against the real heightfield); this module turns that spec into meshes and
 * colliders.
 *
 * Two design rules run through all of it:
 *
 *  - Nothing here can kill. Every platform stands on the walkable gully floor,
 *    so a missed jump costs a metre of height and a re-try, never a life. The
 *    only lethal thing in the level is a wrong answer (and walking off the
 *    mountain, which PlayerSystem handles).
 *  - Every jump is sized for a *walking* player, because the touch controls have
 *    no sprint button. See the audit table in layout.ts.
 */

import * as THREE from 'three';
import type { BoxCollider } from '../core/types';
import { buildCourse, type CourseSegment, type PlatformSpec } from './layout';
import type { PlatformKit } from './platformKit';

/** How far a platform's collider extends below its top face. Deep enough that
 *  it is solid from the side even where the ground falls away around it. */
const COLLIDER_DEPTH = 2.6;

export class TraversalCourse {
  readonly group = new THREE.Group();
  readonly colliders: BoxCollider[] = [];
  readonly segments: CourseSegment[];
  /** Geometry created here rather than by the kit; the kit owns the rest. */
  private ownGeo: THREE.BufferGeometry[] = [];

  constructor(kit: PlatformKit) {
    this.group.name = 'traversal';
    this.segments = buildCourse();

    let seed = 5100;
    for (const seg of this.segments) {
      for (const p of seg.platforms) {
        seed += 13;
        const mesh = this.build(kit, p, seed);
        mesh.position.set(p.x, p.top, p.z);
        this.group.add(mesh);

        const surface =
          p.kind === 'timber' ? 'wood' : p.kind === 'ice' ? 'ice' : p.kind === 'stone' ? 'rock' : 'snow';
        this.colliders.push({
          min: new THREE.Vector3(p.x - p.w / 2, p.top - Math.max(COLLIDER_DEPTH, p.rise + 1.2), p.z - p.d / 2),
          max: new THREE.Vector3(p.x + p.w / 2, p.top, p.z + p.d / 2),
          surface,
          tag: `seg${seg.index}-${p.kind}`,
          enabled: true,
        });
      }

      // A pair of route wands at the head of each segment: the eye needs to know
      // where the authored line goes before the platforms resolve at distance.
      const first = seg.platforms[0];
      if (first) {
        this.group.add(this.wand(kit, first.x - 3.2, first.z + 5.5, first.top - first.rise));
        this.group.add(this.wand(kit, first.x + 3.2, first.z + 5.5, first.top - first.rise));
      }
    }
  }

  private build(kit: PlatformKit, p: PlatformSpec, seed: number): THREE.Group {
    switch (p.kind) {
      case 'stone':
        return kit.makeSteppingStone(p.w, p.d, p.rise, seed);
      case 'ice':
        return kit.makeIceBlock(p.w, p.d, p.rise, seed);
      case 'timber':
        return kit.makeTimberDeck(p.w, p.d, p.rise, seed, p.rails === true);
      case 'pillar':
        return kit.makeSnowPillar(p.w, p.d, p.rise, seed);
      case 'ridge':
        return kit.makeDriftRidge(p.w, p.d, p.rise, seed);
    }
  }

  /** Bamboo route wand with a tricolour flash — the classic glacier marker. */
  private wand(kit: PlatformKit, x: number, z: number, groundY: number): THREE.Group {
    const g = new THREE.Group();
    if (!this.wandGeo) {
      this.wandGeo = new THREE.CylinderGeometry(0.035, 0.045, 2.3, 5);
      this.flashGeo = new THREE.PlaneGeometry(0.34, 0.24);
      this.ownGeo.push(this.wandGeo, this.flashGeo);
    }
    const pole = new THREE.Mesh(this.wandGeo, kit.timber);
    pole.position.y = 1.15;
    pole.castShadow = true;
    g.add(pole);
    const flash = new THREE.Mesh(this.flashGeo!, kit.cloth);
    flash.position.set(0.18, 2.05, 0);
    g.add(flash);
    g.position.set(x, groundY, z);
    return g;
  }

  private wandGeo?: THREE.BufferGeometry;
  private flashGeo?: THREE.BufferGeometry;

  dispose(): void {
    for (const g of this.ownGeo) g.dispose();
    this.ownGeo.length = 0;
    this.group.clear();
    this.group.removeFromParent();
  }
}
