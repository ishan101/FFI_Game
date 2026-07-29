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
  type BandBox,
  type BandSpec,
  type CourseSegment,
  type PlatformSpec,
  bandBoxes,
  bandCrestAt,
  buildCourse,
  gateLanes,
} from './layout';
import type { PlatformKit } from './platformKit';
import { makeWaySignTexture } from './signage';

/** How far a plug platform's collider extends below its top face. Deep enough
 *  that it seals its opening from the side even where the ground falls away. */
const PLUG_COLLIDER_DEPTH = 2.8;
/** How far a glowing landing mat floats above the surface it marks. Doubled from
 *  4 cm: on a phone's depth buffer 4 cm at 100 m is inside the quantisation, and a
 *  decal that shares a depth bucket with the ground shimmers as the camera moves.
 *  See PlatformKit.decalDepth for the hardware half of the same fix. */
const MAT_LIFT = 0.09;

/** Widest slot between two consecutive step crests that gets floored over. Any
 *  wider than this and the gap is a legitimate stretch of route rather than a pit
 *  the player can fall into and feel swallowed by. */
const MAX_FILLED_SLOT = 6;

/** Route distance before a band at which its wands and signpost stand. */
const WAND_LEAD = 4.6;
/** How far back up the route a crossing's breadcrumb ribbon starts. Long enough
 *  that the player is standing on it before the wall fills the frame. */
const RIBBON_LEAD = 15;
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
      /** The previous STEP band, for filling the slot between it and this one. */
      let prevStep: { band: BandSpec; boxes: BandBox[] } | null = null;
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
            ? kit.makeGateWall(visible, band.d, band.kind, band.seed, band.openings)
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
            mat.position.set(0, crest + MAT_LIFT, band.z);
            this.group.add(mat);
          }
          this.crossingWands(kit, 0, band.z + WAND_LEAD, false);
        } else {
          for (const lane of gateLanes(band)) {
            // A NOTCH gate has no approach stone: the crossing is a step-up from
            // the snow and the challenge is being in the open lane at all. A
            // TERRACE/STONES/PLANK lane has several landings in series; the front
            // one is what the portal and the breadcrumbs are aimed at.
            const front = lane.steps[0];
            const launch = lane.launch;
            for (const step of lane.steps) {
              // Surface comes from the STEP, not the band: you are standing on a
              // timber deck set into an ice wall, and the footstep audio should
              // know that.
              this.buildPlug(kit, band, step, seg.index, surfaceOf(step.kind));
            }
            if (launch) this.buildLaunch(kit, band, launch, seg.index);
            this.crossingWands(kit, front.x, (launch?.z ?? front.z + front.d / 2) + WAND_LEAD, true);
            // The portal, and the breadcrumbs that lead to it. Without these the
            // player meets a 4.4 m wall with a 2.8 m slot in it somewhere and no
            // way to know where — see makeGatePortal.
            this.buildPortal(kit, band, front, boxes);
            this.buildApproachRibbon(kit, front, launch);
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
        /* ---- fill the slot behind the previous step of a staircase ---- */
        if (band.style === 'step') {
          if (prevStep) {
            // prev is downhill (larger z); this band is uphill (smaller z).
            const backOfPrev = prevStep.band.z - prevStep.band.d / 2;
            const frontOfThis = band.z + band.d / 2;
            const slot = backOfPrev - frontOfThis;
            if (slot > 0.05 && slot <= MAX_FILLED_SLOT) {
              this.buildCrestFill(kit, prevStep.band, prevStep.boxes, frontOfThis, backOfPrev);
            }
          }
          prevStep = { band, boxes };
        } else {
          prevStep = null;
        }

        prevZ = band.z;
      }
    }
  }

  /**
   * Solid ground between two consecutive step crests, flush with the downhill
   * one. See `PlatformKit.makeCrestFill` for why this exists — in short, the slot
   * between two 1.2 m walls 3.8 m apart is a chest-deep pit, and a play-tester
   * kept falling into one and reporting that the obstacle had swallowed him.
   */
  private buildCrestFill(
    kit: PlatformKit,
    band: BandSpec,
    boxes: BandBox[],
    z0: number,
    z1: number,
  ): void {
    const visible = boxes.filter((b) => b.visible);
    const mesh = kit.makeCrestFill(visible, z0, z1, band.kind, band.seed + 1301);
    this.group.add(mesh);
    const surface = surfaceOf(band.kind);
    for (const b of boxes) {
      this.colliders.push({
        min: new THREE.Vector3(b.x0, b.bottom, z0),
        max: new THREE.Vector3(b.x1, b.top, z1),
        surface,
        // `-fill` so the playtest's band discovery does not count this as an
        // obstacle in its own right: it is the floor of one, not a new one.
        tag: `seg${band.segment}-${band.label}-fill`,
        enabled: true,
      });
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
    mat.position.set(p.x, p.top + MAT_LIFT, p.z);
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

  /**
   * Portal towers + light column standing in one opening of a gate band. Sized
   * off the crest of the wall block immediately beside the opening, so the towers
   * clear it wherever the wall happens to be riding the ground.
   */
  private buildPortal(
    kit: PlatformKit,
    band: BandSpec,
    p: PlatformSpec,
    boxes: ReadonlyArray<{ x0: number; x1: number; top: number; visible: boolean }>,
  ): void {
    const ground = terrainHeight(p.x, band.z);
    // Crest of the wall next to this opening. `bandCrestAt` inside the opening
    // returns -Infinity by construction (that is what makes it an opening), so
    // sample just outside the jamb instead.
    let crest = -Infinity;
    for (const dx of [-(p.w / 2 + 0.6), p.w / 2 + 0.6]) {
      const c = bandCrestAt(band, p.x + dx, boxes as never);
      if (Number.isFinite(c) && c > crest) crest = c;
    }
    if (!Number.isFinite(crest)) crest = ground + 4.4;

    const portal = kit.makeGatePortal(p.w, crest - ground, band.d, band.seed + 211);
    portal.position.set(p.x, ground, band.z);
    this.group.add(portal);
  }

  /**
   * Breadcrumb ribbon on the snow: from the corridor centre line, out to this
   * lane, and up to the crossing. The lanes of a gate band can sit 8.4 m off the
   * route, and a player walking the centre line has no reason to look there.
   */
  private buildApproachRibbon(
    kit: PlatformKit,
    p: PlatformSpec,
    launch: PlatformSpec | undefined,
  ): void {
    const nearZ = (launch?.z ?? p.z + p.d / 2) + 1.1;
    const pts: THREE.Vector3[] = [];
    const at = (x: number, z: number): THREE.Vector3 =>
      new THREE.Vector3(x, terrainHeight(x, z), z);
    // Start on the centre line well back, angle across, then run straight in.
    pts.push(at(0, nearZ + RIBBON_LEAD));
    // One sample every ~1.2 m. At the old 6 samples over 15 m each segment spanned
    // 2.5 m, and a straight chord over 2.5 m of drifted snow can sink below the
    // surface in the middle — which reads as the ribbon flickering in and out.
    const steps = Math.max(6, Math.round(RIBBON_LEAD / 1.2));
    for (let i = 1; i <= steps; i++) {
      const u = i / steps;
      // Smoothstep the lateral move so the ribbon curves instead of doglegging.
      const e = u * u * (3 - 2 * u);
      pts.push(at(p.x * e, nearZ + RIBBON_LEAD * (1 - u) + 0.6 * (1 - u)));
    }
    pts.push(at(p.x, nearZ));
    const ribbon = kit.makeRouteRibbon(pts, 1.0);
    if (ribbon) this.group.add(ribbon);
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
  private crossingWands(kit: PlatformKit, x: number, z: number, lit: boolean): void {
    for (const dx of [-2.7, 2.7]) {
      this.group.add(this.wand(kit, x + dx, z, lit));
    }
  }

  /**
   * `lit` is reserved for GATE crossings. A step band can be crossed anywhere
   * along its crest, so its wands only have to say "the route is this way" and a
   * bare flagged pole does that; a gate band has one narrow slot in a wall taller
   * than the player, and that is worth two lanterns. Cost matters too — a lantern
   * is two draw calls and there are 42 wands in the run.
   */
  private wand(kit: PlatformKit, x: number, z: number, lit: boolean): THREE.Group {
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
    if (lit) {
      // Same warm light the gate portals use, so one language marks every
      // crossing the player has to aim at.
      const lantern = kit.makeLantern(0.6);
      lantern.position.set(0, 2.34, 0);
      g.add(lantern);
    }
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
