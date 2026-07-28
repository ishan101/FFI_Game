/**
 * TRAVERSAL COURSE
 * ================
 * The platforming between checkpoints: moraine steps, drift ridges, the
 * expedition stair, the broken bridge, the wind steps and two gates. Positions
 * come from layout.ts (and are audited against the real heightfield); this module
 * turns that spec into meshes and colliders.
 *
 * THE RULE THAT USED TO BE MISSING
 * --------------------------------
 * Every obstacle here is UNAVOIDABLE. The course used to be free-standing
 * stepping platforms a few metres wide, swayed off to one side of a 68 m corridor;
 * the play-tester walked past every one of them on open snow and said so: "I am
 * able to cross by bypassing hurdles." Each obstacle is now a band right across
 * the gully, sealed out to the playable bounds exactly like the checkpoint
 * rampart, whose only crossing is a jump — onto the crest of a step band, or onto
 * a plug platform in a gate band's opening. See the long note in layout.ts.
 *
 * AND THE TWO RULES THAT WERE ALREADY HERE
 * ----------------------------------------
 *  - Nothing here can kill or soft-lock. Every crest and plug stands on the
 *    walkable gully floor, so a missed jump costs a metre of height and a retry.
 *    The crest also always stands above the ground BEHIND it, so a player who has
 *    crossed can always hop back.
 *  - Every jump is sized for a *walking* player, because the touch controls have
 *    no sprint button. See the audit table in layout.ts.
 *
 * DIRECTION — every band presents the same face to the player: chevrons and a
 * cornice on the approach side, a glowing landing mat on the crest at the route
 * centre, route wands leading into it and a signpost with an arrow at the head of
 * each cluster. The far side is bare. Looking at bare ice means facing downhill.
 */

import * as THREE from 'three';
import type { BoxCollider, SurfaceKind } from '../core/types';
import { terrainHeight } from '../world/terrain/heightfield';
import {
  type BandSpec,
  type CourseSegment,
  type PlatformSpec,
  bandBoxes,
  bandCrestAt,
  buildCourse,
} from './layout';
import type { PlatformKit } from './platformKit';
import { makeWaySignTexture } from './signage';

/** How far a plug platform's collider extends below its top face. Deep enough
 *  that it seals its opening from the side even where the ground falls away. */
const PLUG_COLLIDER_DEPTH = 2.8;
/** Route distance before a band at which its wands and signpost stand. */
const WAND_LEAD = 4.6;
const SIGN_LEAD = 6.4;
/** Lateral position of a signpost: off the walking line and off every lane. */
const SIGN_X = -11.5;
/** A signpost is only planted at the head of a cluster: three staircase steps
 *  3.8 m apart do not need three signs. */
const CLUSTER_GAP = 9;

function surfaceOf(kind: BandSpec['kind']): SurfaceKind {
  switch (kind) {
    case 'timber':
      return 'wood';
    case 'ice':
      return 'ice';
    case 'stone':
      return 'rock';
    default:
      return 'snow';
  }
}

export class TraversalCourse {
  readonly group = new THREE.Group();
  readonly colliders: BoxCollider[] = [];
  readonly segments: CourseSegment[];

  private ownGeo: THREE.BufferGeometry[] = [];
  private ownTex: THREE.Texture[] = [];
  private wandGeo?: THREE.BufferGeometry;
  private flashGeo?: THREE.BufferGeometry;

  constructor(kit: PlatformKit, anisotropy = 4) {
    this.group.name = 'traversal';
    this.segments = buildCourse();

    // One plate per crossing MECHANIC, because the three now play differently and
    // the sign is where that gets taught: hop the crest, find the open lane, or
    // commit to the leap.
    const stepSign = makeWaySignTexture('JUMP UP', anisotropy);
    const notchSign = makeWaySignTexture('OPEN LANE', anisotropy);
    const leapSign = makeWaySignTexture('LEAP THE GAP', anisotropy);
    this.ownTex.push(stepSign, notchSign, leapSign);

    for (const seg of this.segments) {
      let prevZ = Infinity;
      for (const band of seg.bands) {
        const boxes = bandBoxes(band);
        const t = band.d / 2;
        const surface = surfaceOf(band.kind);

        /* ---- colliders: every box, buried seals included ---- */
        for (const b of boxes) {
          this.colliders.push({
            min: new THREE.Vector3(b.x0, b.bottom, band.z - t),
            max: new THREE.Vector3(b.x1, b.top, band.z + t),
            surface,
            tag: `seg${seg.index}-${band.label}`,
            enabled: true,
          });
        }

        /* ---- the wall itself, one mesh set for the whole band ---- */
        const visible = boxes.filter((b) => b.visible);
        const wall =
          band.style === 'gate'
            ? kit.makeGateWall(visible, band.d, band.kind, band.seed)
            : kit.makeBandWall(visible, band.d, band.kind, band.seed);
        wall.position.z = band.z;
        this.group.add(wall);

        /* ---- the authored crossing points ---- */
        if (band.style === 'step') {
          // Landing mat on the crest, on the route centre line: this is where the
          // player is meant to cross, and it has to be visible from 30 m back.
          const crest = bandCrestAt(band, 0, boxes);
          if (Number.isFinite(crest)) {
            const mat = kit.makeLandingMat(4.4, band.d * 1.5);
            mat.position.set(0, crest + 0.04, band.z);
            this.group.add(mat);
          }
          this.crossingWands(kit, 0, band.z + WAND_LEAD);
        } else {
          for (let i = 0; i < band.plugs.length; i++) {
            const plug = band.plugs[i];
            // A NOTCH gate has no approach stone: the crossing is a step-up from
            // the snow and the challenge is being in the open lane at all.
            const launch = band.launches[i] as PlatformSpec | undefined;
            this.buildPlug(kit, band, plug, seg.index, surface);
            if (launch) this.buildLaunch(kit, band, launch, seg.index);
            this.crossingWands(kit, plug.x, (launch?.z ?? plug.z + plug.d / 2) + WAND_LEAD);
          }
        }

        /* ---- signpost at the head of each cluster ---- */
        if (prevZ - band.z > CLUSTER_GAP) {
          const signZ = band.z + SIGN_LEAD + (band.style === 'gate' ? 4 : 0);
          const plate =
            band.style === 'step' ? stepSign : band.launches.length > 0 ? leapSign : notchSign;
          const sign = kit.makeWaySign(plate);
          // Well off the walking line: the lanes of a gate band can sit as far out
          // as 8.4 m, and a post standing in a lane reads as an obstacle.
          sign.position.set(SIGN_X, terrainHeight(SIGN_X, signZ), signZ);
          sign.rotation.y = -0.22;
          this.group.add(sign);
        }
        prevZ = band.z;
      }
    }
  }

  /** Plug platform: the landable surface that fills one opening of a gate band. */
  private buildPlug(
    kit: PlatformKit,
    band: BandSpec,
    p: PlatformSpec,
    segment: number,
    surface: SurfaceKind,
  ): void {
    const mesh = this.platformMesh(kit, p, band.seed + Math.round(p.x * 7) + 31);
    mesh.position.set(p.x, p.top, p.z);
    this.group.add(mesh);

    const mat = kit.makeLandingMat(p.w * 1.05, p.d * 1.6);
    mat.position.set(p.x, p.top + 0.04, p.z);
    this.group.add(mat);

    this.colliders.push({
      min: new THREE.Vector3(
        p.x - p.w / 2,
        p.top - Math.max(PLUG_COLLIDER_DEPTH, p.rise + 1.4),
        p.z - p.d / 2,
      ),
      max: new THREE.Vector3(p.x + p.w / 2, p.top, p.z + p.d / 2),
      surface,
      tag: `seg${segment}-${band.label}-plug`,
      enabled: true,
    });
  }

  /** Approach stone in front of a plug — the thing you run onto and leap from. */
  private buildLaunch(kit: PlatformKit, band: BandSpec, p: PlatformSpec, segment: number): void {
    const stone = kit.makeSteppingStone(p.w, p.d, p.rise, band.seed + Math.round(p.x * 11) + 71);
    stone.position.set(p.x, p.top, p.z);
    this.group.add(stone);
    this.colliders.push({
      min: new THREE.Vector3(p.x - p.w / 2, p.top - 2.4, p.z - p.d / 2),
      max: new THREE.Vector3(p.x + p.w / 2, p.top, p.z + p.d / 2),
      surface: 'rock',
      tag: `seg${segment}-${band.label}-stone`,
      enabled: true,
    });
  }

  private platformMesh(kit: PlatformKit, p: PlatformSpec, seed: number): THREE.Group {
    switch (p.kind) {
      case 'stone':
        return kit.makeSteppingStone(p.w, p.d, p.rise, seed);
      case 'timber':
        return kit.makeTimberDeck(p.w, p.d, p.rise, seed, p.rails === true);
      case 'pillar':
      case 'ridge':
        return kit.makeSnowPillar(p.w, p.d, p.rise, seed);
      case 'ice':
        return kit.makeIceBlock(p.w, p.d, p.rise, seed);
    }
  }

  /** A pair of bamboo route wands flanking a crossing point — the classic
   *  glacier marker, and the cheapest way to say "the route goes through here". */
  private crossingWands(kit: PlatformKit, x: number, z: number): void {
    for (const dx of [-2.7, 2.7]) {
      this.group.add(this.wand(kit, x + dx, z));
    }
  }

  private wand(kit: PlatformKit, x: number, z: number): THREE.Group {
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
    g.position.set(x, terrainHeight(x, z), z);
    return g;
  }

  dispose(): void {
    for (const g of this.ownGeo) g.dispose();
    for (const t of this.ownTex) t.dispose();
    this.ownGeo.length = 0;
    this.ownTex.length = 0;
    this.group.clear();
    this.group.removeFromParent();
  }
}
