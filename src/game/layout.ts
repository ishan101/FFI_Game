/**
 * LEVEL LAYOUT & JUMP BUDGET
 * ==========================
 * Every gameplay coordinate in the run lives here, and nothing in this file
 * imports three.js. Two reasons:
 *
 *  1. The layout is the contract between the terrain (which authored flat
 *     benches at exactly these z values) and the director (which puts colliders
 *     on them). Keeping it in one pure module means the numbers can be audited
 *     in plain node against `terrainHeight()` — the same function the physics
 *     capsule stands on — instead of being eyeballed in a screenshot.
 *  2. Every jump in the level is checked against the *player's* capability,
 *     which is derived below from PlayerSystem's tuning constants rather than
 *     guessed. PlayerSystem is owned by another agent and must not change, so
 *     the level bends to the controller.
 *
 * THE JUMP BUDGET
 * ---------------
 * PlayerSystem: JUMP_VELOCITY 10.2, GRAVITY -26 with a 0.82 multiplier while
 * rising and 1.15 while falling, WALK_SPEED 3.4, RUN_SPEED 7.2.
 *
 *   apex        = v0^2 / (2 * 26*0.82)            = 2.44 m
 *   rise time   = v0 / (26*0.82)                  = 0.478 s
 *   fall to +dy = sqrt(2*(apex-dy) / (26*1.15))
 *
 * Horizontal reach is airtime * speed. The critical case is NOT the sprinting
 * desktop player: TouchControls exposes a jump button but no sprint button, so
 * a phone player is capped at WALK_SPEED. Every authored jump is therefore
 * sized against the *walk* reach, which makes it roughly half the sprint reach.
 * `auditCourse()` fails loudly if anything creeps past the safety fraction.
 */

import {
  ANSWER_OFFSET_Z,
  CHECKPOINT_Z,
  CORRIDOR_FLAT,
  SUMMIT_Z,
  TERRAIN_BOUNDS,
  terrainHeight,
} from '../world/terrain/heightfield';

/* ------------------------------------------------------------------ */
/* 1. Player capability (mirrors PlayerSystem — do not diverge)        */
/* ------------------------------------------------------------------ */

export const WALK_SPEED = 3.4;
export const RUN_SPEED = 7.2;
const JUMP_VELOCITY = 10.2;
const GRAVITY = 26;
const RISE_GRAVITY = GRAVITY * 0.82;
const FALL_GRAVITY = GRAVITY * 1.15;
/** Capsule radius: the player is supported while their centre is this far
 *  outside a collider, which is free margin on both the take-off and the
 *  landing edge. Authored gaps deliberately ignore it. */
export const PLAYER_RADIUS = 0.32;

/** Highest point above the take-off surface the player can reach. */
export const MAX_JUMP_RISE = (JUMP_VELOCITY * JUMP_VELOCITY) / (2 * RISE_GRAVITY);
const RISE_TIME = JUMP_VELOCITY / RISE_GRAVITY;

/** Airtime from take-off until the feet next pass through height `dy`. */
export function airTimeToHeight(dy: number): number {
  if (dy > MAX_JUMP_RISE) return 0;
  return RISE_TIME + Math.sqrt((2 * (MAX_JUMP_RISE - dy)) / FALL_GRAVITY);
}

/** Horizontal distance covered by a jump that lands `dy` above take-off. */
export function jumpReach(dy: number, speed: number = WALK_SPEED): number {
  const t = airTimeToHeight(dy);
  return t <= 0 ? 0 : speed * t;
}

/** Hard ceiling on any authored jump: fraction of the walking player's reach. */
export const SAFETY_FRACTION = 0.75;

/** Tallest step-up the level may ever ask for, on the walking line. Anything
 *  above this and a walking phone player starts clipping the lip. */
export const MAX_AUTHORED_STEP_UP = MAX_JUMP_RISE * SAFETY_FRACTION;

/* ------------------------------------------------------------------ */
/* 2. Checkpoints                                                      */
/* ------------------------------------------------------------------ */

export const CHECKPOINT_COUNT = CHECKPOINT_Z.length;
export { CHECKPOINT_Z };

/** How far before a checkpoint marker the player spawns / respawns.
 *  The screenshot harness relies on `spawnPoint(i).z === CHECKPOINT_Z[i] + 12`
 *  (it derives the flagpole position from it), so this is effectively fixed. */
export const SPAWN_LEAD_Z = 12;
/**
 * Distance from the marker at which the quiz arms. Must be > SPAWN_LEAD_Z so
 * the question is already up when the harness teleports the player to spawn.
 *
 * Was 17 and fired on proximity alone, which meant the question could appear
 * while the player was mid-jump over the last traversal hurdle — the play-tester
 * reported "the question comes in the air, and is easy to miss". Two things fix
 * that: the director now requires the player to be GROUNDED for
 * `ARM_GROUNDED_BEAT` before arming (see DirectorSystem), and the whole band
 * from here to past the answer platforms is kept clear of traversal obstacles by
 * `auditStagingClearance()`, so there is nothing left to be mid-jump over.
 */
export const ARM_RADIUS_Z = 20;
export const ARM_RADIUS_X = 26;
/** Seconds of continuous grounded contact inside the arming volume before the
 *  question appears. Long enough that a landing is over, short enough that the
 *  player never walks into the gate wondering what the question is. */
export const ARM_GROUNDED_BEAT = 0.42;

/* ---- the four answer platforms ---------------------------------- */

/**
 * Lane centres.
 *
 * Was 6.8 m, which spread the four plinths over 23.6 m. Two problems fell out of
 * that: fitting the cluster on screen pushed the checkpoint camera so far back
 * that the boards stopped resolving, and the cluster only covered a third of the
 * 68 m walkable corridor so the player strolled round the side of it.
 *
 * 4.8 m is the tightest spacing that still leaves a 1.8 m solid ice pillar
 * between neighbouring plinths (see `gateSolidSpans`). That pillar is what makes
 * the four platforms *independently* reachable: its crest stands
 * BARRIER_HEIGHT - PAD_RISE = 3.55 m above a plinth top, comfortably above
 * MAX_JUMP_RISE (2.44 m), so a plinth-to-plinth hop is geometrically impossible
 * rather than merely discouraged. `setExclusive` in checkpointGate.ts is kept as
 * the belt to this braces.
 */
export const LANE_SPACING = 4.8;
export const PAD_W = 3.0;
/** Plinth depth along the route. Also the thickness of the gate barrier, so the
 *  plinth plugs its opening exactly and there is no walkable slot beside it. */
export const PAD_D = 3.0;
/** Plinth top above the snow at its own centre. */
export const PAD_RISE = 1.25;

/** Approach stone in front of each lane: the thing you run onto and leap from. */
export const LAUNCH_W = 2.8;
export const LAUNCH_D = 2.4;
export const LAUNCH_RISE = 0.5;
/** Open snow between the approach stone and the plinth. */
export const LAUNCH_GAP = 1.5;

export const laneX = (slot: number): number => (slot - 1.5) * LANE_SPACING;
export const answerZ = (cp: number): number => CHECKPOINT_Z[cp] + ANSWER_OFFSET_Z;
/**
 * The approach stone sits *before* the plinth as the player travels. The route
 * runs towards -Z, so "before" is the LARGER (less negative) z — hence `+`.
 * Ordering along the walk is therefore
 *   CHECKPOINT_Z[cp]  >  launchZ(cp)  >  answerZ(cp)
 * i.e. cairn, then approach stones, then the answer platforms, then uphill.
 * `auditRouteOrder()` asserts exactly that, because getting this sign wrong puts
 * the launch pads past the platforms and the level reads backwards.
 */
export const launchZ = (cp: number): number =>
  answerZ(cp) + PAD_D / 2 + LAUNCH_GAP + LAUNCH_D / 2;

/* ---- the answer board ------------------------------------------- */

/**
 * Panel size in metres. The aspect MUST equal signage.ts's BOARD_TEX_W /
 * BOARD_TEX_H (1280 / 600 = 2.13333) or the type is stretched; the director
 * asserts it against `BOARD_TEX_ASPECT` on boot.
 *
 * The play-tester photographed the cluster from the approach and could not read
 * a single answer. The board was 4.0 x 1.479 m carrying ~132 px glyphs on a
 * 568 px-tall texture, i.e. 0.34 m of letter height — about five screen pixels
 * from 26 m out on a phone. The panel is now 4.4 x 2.06 m (1.7x the area) with
 * a squarer texture that gives the auto-fitted type 158 px on a 600 px canvas,
 * i.e. 0.54 m of letter height: 1.6x taller glyphs AND more pixels per glyph.
 *
 * 4.4 m is the widest panel that still leaves 0.4 m of daylight between
 * neighbouring boards at LANE_SPACING 4.8.
 */
export const BOARD_TEX_ASPECT_EXPECTED = 1280 / 600;
export const BOARD_W = 4.4;
export const BOARD_H = BOARD_W / BOARD_TEX_ASPECT_EXPECTED;
/**
 * Board bottom above the plinth's top face. The player's capsule is 1.42 m tall,
 * so anything below 1.42 would be intersecting his head while he stands on the
 * plinth he just picked. 1.72 leaves 0.3 m of clearance and lifts the taller
 * panel clear of the rampart crest, so it is readable over the wall from the
 * approach instead of peeping over it.
 */
export const BOARD_LIFT = 1.72;
/**
 * Board plane on the plinth's APPROACH (+Z) edge, inside the footprint so its
 * posts land on stone instead of hanging in the air.
 *
 * The board used to sit at -PAD_D/2 - 0.18, i.e. on the far side of the plinth
 * and 0.18 m *outside* it. A PlaneGeometry faces +Z, so it did face the
 * approaching player — but it faced them from the wrong side of the obstacle
 * they were being asked to read it off, its posts stood on nothing, and once the
 * player was level with the cluster every board was behind its own plinth.
 *
 * Just clear of the rampart's front face (the barrier is BARRIER_THICKNESS deep
 * and centred on the plinth, so its face is at +PAD_D/2): the board is wider
 * than the 3.0 m opening, so part of it overhangs the ice pillar either side and
 * it has to sit in front of that, not inside it.
 */
export const BOARD_Z = PAD_D / 2 + 0.14;
/** Board posts, relative to BOARD_Z. Far enough back that they stand on the
 *  plinth (|z| < PAD_D/2) and still touch the back of the panel. */
export const BOARD_POST_Z_OFFSET = -0.22;
/**
 * Board lean, radians about +X. Rotating a +Z-facing plane by a positive angle
 * about X tips its normal DOWNWARDS, i.e. the top edge leans out over the
 * approach — which is what points the panel at the player's eyeline instead of
 * at the sky. 0.26 rad (15 deg) is sized for the worst case, a player stood on
 * the approach stone 2.6 m out and 2.7 m below the middle of the board.
 */
export const BOARD_TILT = 0.26;

/* ---- the approach gantry ---------------------------------------- */

/**
 * THE APPROACH SIGN
 * -----------------
 * A gantry straddling the route at the cairn carrying the question and all four
 * lettered answers at full size. It exists because the four boards, however big,
 * are 26 m past the point where the quiz arms — the play-tester's complaint was
 * that "at that time, the answers are not clearly visible". This sign is 3 m from
 * his face as he walks under it, so the reading happens on the ground, at
 * walking pace, before he is anywhere near a jump.
 *
 * Deliberately collider-free: it must never be something you can be blocked by
 * or stand on.
 */
/** Aspect of the gantry texture (see signage.ts makeApproachSignTexture). */
export const GANTRY_TEX_ASPECT_EXPECTED = 1280 / 720;
export const GANTRY_W = 9.6;
export const GANTRY_H = GANTRY_W / GANTRY_TEX_ASPECT_EXPECTED;
/** Clearance under the panel: the player walks beneath it. */
export const GANTRY_CLEAR = 2.9;
/**
 * Route offset of the gantry from the cairn, towards the approach. Chosen so the
 * sign is INSIDE the arming radius (20) and still ahead of the respawn point
 * (SPAWN_LEAD_Z, 12): the player meets it just after the question appears, and a
 * player who has just died walks towards it rather than away from it.
 */
export const GANTRY_LEAD_Z = 9;

/* ------------------------------------------------------------------ */
/* 2b. The checkpoint gate barrier                                     */
/* ------------------------------------------------------------------ */

/**
 * THE GATE
 * --------
 * The bug this exists to kill: `CORRIDOR_FLAT` is 34, so the walkable route is
 * 68 m wide, and the answer cluster only ever covered the middle 24 m of it.
 * A play-test confirmed the obvious consequence — the player simply walked round
 * the platforms on the open snow either side and never answered a question. The
 * quiz, which is the entire game, was optional.
 *
 * The fix is a continuous ice rampart across the gate's z, pierced by exactly
 * four openings, each of which is *plugged* by an answer plinth:
 *
 *      x:  -40 ........ -8.7 [ A ] -5.7 .. -3.9 [ B ] -0.9 .. 0.9 [ C ] ...  +40
 *          |=== solid ====|  1.25m  |=solid=|  1.25m  |=solid=|  ...
 *                            step             step
 *
 * The openings are the full thickness of the wall (PAD_D) and exactly the width
 * of a plinth (PAD_W), so in the plane z ∈ [answerZ ± PAD_D/2] every single x is
 * covered by either a solid block or a plinth. The plinth's own collider blocks
 * laterally too (its top is 1.25 m up and its body runs below the snow), so the
 * only way across is to get your feet ON a plinth top — which needs a jump, and
 * a jump is a choice, and a choice is an answer.
 *
 * Why a wall and not a chasm: `terrainHeight()` is owned by the terrain agent and
 * is not editable here, so there is no way to author a hole in the ground. A
 * wall also cannot swallow the player, which keeps the "a missed jump is free"
 * rule intact — fluff the leap and you bonk the stone face and land on snow.
 *
 * Why it cannot be jumped: BARRIER_HEIGHT is 4.8 m above the local ground, and
 * MAX_JUMP_RISE is 2.44 m. Even taking off from a plinth top (1.25 m) or an
 * approach stone (0.5 m) the crest is 3.55 m / 4.3 m away. The controller's
 * land-on-top test additionally requires the feet to have been above the top
 * face on the previous tick, so there is no edge case at exactly 2.44.
 *
 * Why it cannot be walked around: `PlayerSystem` has no slope limit — it snaps
 * the capsule to `terrainHeight()` whatever the gradient — so steep ground is
 * NOT a barrier and "the terrain will stop them" is not an argument that holds.
 * The rampart is therefore sealed all the way to the playable bounds. It is
 * modelled out to |x| = BARRIER_VISIBLE_X, which is past CORRIDOR_FLAT and well
 * up the gully walls; from there to |x| = 400 the seal is two collider-only
 * blocks buried inside the massif, 520 m tall, which nothing can climb over,
 * squeeze past or drop under.
 *
 * The traversal course now uses exactly this pattern — see section 3.
 */

/** Crest height of the visible rampart above the ground beneath it. */
export const BARRIER_HEIGHT = 4.8;
/** Thickness along the route. Equal to PAD_D so a plinth plugs its opening. */
export const BARRIER_THICKNESS = PAD_D;
/** How far out the wall is actually modelled. Past CORRIDOR_FLAT (34) so a
 *  player hugging the wild terrain edge still walks into visible ice. */
export const BARRIER_VISIBLE_X = 40;
/** How far out the seal reaches. The player's x is clamped to the terrain
 *  bounds by PlayerSystem, so this genuinely is "everywhere". */
export const BARRIER_SEAL_X = TERRAIN_BOUNDS.maxX;
/** Collider skirt below the lowest ground under a visible block. */
export const BARRIER_FOOT_DEPTH = 8;
/** Half-extent of the buried outer seal blocks. Absurd on purpose: the massif
 *  reaches ~330 m above the corridor floor at the bounds and the chasm cuts
 *  ~96 m below it, and no player may ever top out over either. */
export const BARRIER_SEAL_HALF_HEIGHT = 520;
/** Nominal width of one modelled block. */
const BARRIER_SEG_W = 7;

/** Half-width of the cluster the checkpoint camera has to frame, boards
 *  included. Was 12.9; the camera agent may use this to size its shot. */
export const GATE_CLUSTER_HALF_X = LANE_SPACING * 1.5 + BOARD_W / 2;
/** Top of the thing being framed, above the bench floor. */
export const GATE_FRAME_TOP_Y = PAD_RISE + BOARD_LIFT + BOARD_H;

export interface GateSpan {
  x0: number;
  x1: number;
}

/** The four openings, left to right as the approaching player sees them
 *  (world +X is screen right when facing -Z, which is why slot 0 = 'A' is the
 *  leftmost lane and matches the HUD's top-to-bottom A,B,C,D list). */
export function gateOpenings(): GateSpan[] {
  const out: GateSpan[] = [];
  for (let slot = 0; slot < 4; slot++) {
    out.push({ x0: laneX(slot) - PAD_W / 2, x1: laneX(slot) + PAD_W / 2 });
  }
  return out;
}

/**
 * Tile [-sealX, +sealX] with everything the openings do NOT cover. Shared by the
 * checkpoint rampart and by every traversal band, because "the seal is an exact
 * complement of the openings" is the one property that makes either of them
 * impossible to walk through, and it should only be implemented once.
 */
function solidSpans(openings: GateSpan[], sealX: number): GateSpan[] {
  const out: GateSpan[] = [];
  let x = -sealX;
  for (const o of openings) {
    if (o.x0 > x) out.push({ x0: x, x1: o.x0 });
    x = Math.max(x, o.x1);
  }
  out.push({ x0: x, x1: sealX });
  return out;
}

/** The impassable spans. Together with `gateOpenings()` these tile
 *  [-BARRIER_SEAL_X, +BARRIER_SEAL_X] with no gaps and no overlaps. */
export function gateSolidSpans(): GateSpan[] {
  return solidSpans(gateOpenings(), BARRIER_SEAL_X);
}

export interface BarrierBox {
  x0: number;
  x1: number;
  /** World y of the top face. */
  top: number;
  /** World y of the bottom face. */
  bottom: number;
  /** Lowest / highest ground sampled under the footprint. */
  groundMin: number;
  groundMax: number;
  /** False for the buried outer seal blocks: collider only, no mesh. */
  visible: boolean;
}

type HeightFn = (x: number, z: number) => number;

/**
 * The barrier as a list of axis-aligned boxes. Shared by the runtime (which
 * turns each into a collider, and each visible one into a mesh) and by the
 * offline seal audit, so the thing that is asserted is literally the thing that
 * is built.
 *
 * Each block's crest tracks the ground under it, so the rampart climbs the gully
 * walls instead of being swallowed by them: the terrain at |x| = 40 sits some
 * 10 m above the corridor floor, and a wall authored at a single height would
 * simply be buried there — leaving a walkable ramp over the top.
 */
export function barrierBoxes(cp: number, height: HeightFn = terrainHeight): BarrierBox[] {
  const z = answerZ(cp);
  const t = BARRIER_THICKNESS / 2;
  const out: BarrierBox[] = [];

  const push = (x0: number, x1: number, visible: boolean): void => {
    if (x1 - x0 <= 1e-6) return;
    // Sample density scales with span: the buried seal blocks are hundreds of
    // metres wide and cross both the massif and the chasm.
    const n = Math.min(72, Math.max(6, Math.round((x1 - x0) / 6)));
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n;
      for (const dz of [-t, 0, t]) {
        const h = height(x, z + dz);
        if (h < lo) lo = h;
        if (h > hi) hi = h;
      }
    }
    out.push({
      x0,
      x1,
      top: visible ? hi + BARRIER_HEIGHT : hi + BARRIER_SEAL_HALF_HEIGHT,
      bottom: visible ? lo - BARRIER_FOOT_DEPTH : lo - BARRIER_SEAL_HALF_HEIGHT,
      groundMin: lo,
      groundMax: hi,
      visible,
    });
  };

  for (const s of gateSolidSpans()) {
    if (s.x0 < -BARRIER_VISIBLE_X) push(s.x0, Math.min(s.x1, -BARRIER_VISIBLE_X), false);
    const vx0 = Math.max(s.x0, -BARRIER_VISIBLE_X);
    const vx1 = Math.min(s.x1, BARRIER_VISIBLE_X);
    if (vx1 > vx0) {
      const n = Math.max(1, Math.round((vx1 - vx0) / BARRIER_SEG_W));
      for (let i = 0; i < n; i++) {
        push(vx0 + ((vx1 - vx0) * i) / n, vx0 + ((vx1 - vx0) * (i + 1)) / n, true);
      }
    }
    if (s.x1 > BARRIER_VISIBLE_X) push(Math.max(s.x0, BARRIER_VISIBLE_X), s.x1, false);
  }

  return out;
}

/* ---- the finale ------------------------------------------------- */

/** Flagpole. `SUMMIT_Z + 10` is the spot the heightfield documents (and the
 *  screenshot harness computes as spawnPoint(3).z - 48), on the flat cap. */
export const POLE_X = 0;
export const POLE_Z = SUMMIT_Z + 10;
export const POLE_HEIGHT = 9.5;
/** Where the flag's hoist edge tops out, in pole-local space. The harness
 *  hard-codes 8.9 for its `flag-hoisted` shot, so keep them equal. */
export const POLE_TOP_LOCAL_Y = POLE_HEIGHT - 0.6;

/* ------------------------------------------------------------------ */
/* 3. The traversal course                                             */
/* ------------------------------------------------------------------ */

/**
 * WHY THE COURSE IS BUILT OUT OF BANDS
 * ------------------------------------
 * It used to be built out of `chain()`s: runs of 2-3 m stepping platforms with a
 * lateral `sway`, plus a `ridge()` that defaulted to 26 m wide. Everything sat
 * inside |x| <= 13 of a corridor that is 68 m wide, so the player walked past all
 * of it on open snow. The play-tester's verdict — "I am able to cross by
 * bypassing hurdles" — was exactly right, and a previous pass calling them
 * "flavour obstacles, not gates" was exactly wrong: if you can walk round every
 * obstacle, the platforming does not exist.
 *
 * So the traversal course now uses the same shape as the checkpoint gate, which
 * is the one thing in this level that has been *proven* unavoidable by a real
 * play-test: a blocking volume across the WHOLE corridor, sealed out to the
 * playable bounds with collider-only blocks, with openings only where the player
 * is meant to cross.
 *
 * Two styles of band:
 *
 *  STEP band — a low wall right across the gully whose crest IS the opening. The
 *    crest stands `rise` (1.2-1.55 m) above the snow immediately in front of it,
 *    so it cannot be walked over (any collider whose top is above the player's
 *    feet blocks him: PlayerSystem has no step-up) but is always inside the jump
 *    budget. Three of them 3.8 m apart make a genuine staircase up the ramp,
 *    which is what the diagonal "scenery" chain was trying and failing to be.
 *
 *  GATE band — a tall, unjumpable wall (BAND_GATE_RISE, 4.4 m) pierced by two
 *    openings, each plugged by a landing platform exactly the width of its
 *    opening, with an approach stone in front of it. Structurally identical to
 *    the checkpoint rampart, minus the quiz. One per segment, on the flat bench,
 *    as the set-piece.
 *
 * Nothing here can kill or soft-lock. Every crest and every plug stands on the
 * walkable gully floor: fluff the jump and you bonk the face, land on snow, and
 * walk back. The crest also always sits ABOVE the ground behind it, so a player
 * who has crossed can always get back the way he came.
 */

export type PlatformKind = 'stone' | 'ice' | 'timber' | 'pillar' | 'ridge';
export type BandStyle = 'step' | 'gate';

/** A landing surface: the plug in a gate band's opening, or its approach stone. */
export interface PlatformSpec {
  kind: PlatformKind;
  x: number;
  z: number;
  w: number;
  d: number;
  /** World-space height of the walkable top face. */
  top: number;
  /** Height of the top above the terrain directly under the centre. */
  rise: number;
  rails?: boolean;
}

export interface BandSpec {
  /** Segment i runs from checkpoint i's platforms to checkpoint i+1. */
  segment: number;
  index: number;
  label: string;
  kind: PlatformKind;
  style: BandStyle;
  /** Centre of the band along the route. */
  z: number;
  /** Thickness along the route. */
  d: number;
  /** STEP bands: crest above the snow immediately in front of the block. */
  rise: number;
  /** GATE bands: lateral openings, each exactly plugged by one of `plugs`. */
  openings: GateSpan[];
  plugs: PlatformSpec[];
  launches: PlatformSpec[];
  /** Timber hand-lines along the crest, pointing down the route. */
  rails: boolean;
  seed: number;
}

export interface CourseSegment {
  index: number;
  name: string;
  bands: BandSpec[];
}

/** Width of one modelled block inside the corridor. Small enough that the flat
 *  crest of a block never rides more than ~0.5 m above the undulating snow it
 *  spans, which is what keeps the step-up honest at every x. */
const BAND_SEG_W = 2.4;
/** Coarser blocks out on the flanks, where the wall is scenery, not gameplay. */
const BAND_FLANK_SEG_W = 6;
/** Modelled out to here; sealed with buried collider-only blocks beyond. */
export const BAND_VISIBLE_X = BARRIER_VISIBLE_X;
export const BAND_SEAL_X = BARRIER_SEAL_X;
/** Minimum crest clearance over the HIGHEST ground inside a block's footprint.
 *  Guarantees no block is ever undercut into a walkable ramp, whatever the
 *  gradient — including out on the gully walls where the ground climbs fast. */
const BAND_FLANK_CLEAR = 0.4;
/** Collider skirt below a step band, so it is solid from the side. */
const BAND_FOOT_DEPTH = 5;
/** Crest of a gate band's wall above the ground: unjumpable by construction
 *  (4.4 m against a 2.44 m apex, 3.15 m of it even from a plug top). */
export const BAND_GATE_RISE = 4.4;
/** Depth of a gate band's plug platform and therefore of its wall. */
export const BAND_PLUG_D = 3.0;
export const BAND_PLUG_W = 3.0;
export const BAND_PLUG_RISE = 1.25;

export interface BandBox {
  x0: number;
  x1: number;
  top: number;
  bottom: number;
  /** Lowest ground on the approach side, one capsule radius out: this is the
   *  ground the player is actually standing on when the block stops him. */
  groundFront: number;
  groundMin: number;
  groundMax: number;
  visible: boolean;
  /** What the player has to climb here: top - groundFront. */
  stepUp: number;
}

/**
 * One band as a list of axis-aligned boxes, exactly as the runtime will register
 * them. The runtime builds meshes from the visible ones and colliders from all of
 * them, and the audits classify these same boxes, so what is asserted is what is
 * built.
 */
export function bandBoxes(band: BandSpec, height: HeightFn = terrainHeight): BandBox[] {
  const t = band.d / 2;
  const frontZ = band.z + t + PLAYER_RADIUS;
  const out: BandBox[] = [];

  const push = (x0: number, x1: number, visible: boolean): void => {
    if (x1 - x0 <= 1e-6) return;
    const n = Math.min(64, Math.max(4, Math.round((x1 - x0) / 1.2)));
    let lo = Infinity;
    let hi = -Infinity;
    let front = Infinity;
    for (let i = 0; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n;
      const hf = height(x, frontZ);
      if (hf < front) front = hf;
      for (const dz of [-t, 0, t]) {
        const h = height(x, band.z + dz);
        if (h < lo) lo = h;
        if (h > hi) hi = h;
      }
    }
    if (front < lo) lo = front;

    let top: number;
    if (!visible) top = hi + BARRIER_SEAL_HALF_HEIGHT;
    else if (band.style === 'gate') top = hi + BAND_GATE_RISE;
    else top = Math.max(front + band.rise, hi + BAND_FLANK_CLEAR);

    out.push({
      x0,
      x1,
      top,
      bottom: visible ? lo - BAND_FOOT_DEPTH : lo - BARRIER_SEAL_HALF_HEIGHT,
      groundFront: front,
      groundMin: lo,
      groundMax: hi,
      visible,
      stepUp: top - front,
    });
  };

  for (const s of solidSpans(band.openings, BAND_SEAL_X)) {
    if (s.x0 < -BAND_VISIBLE_X) push(s.x0, Math.min(s.x1, -BAND_VISIBLE_X), false);
    const vx0 = Math.max(s.x0, -BAND_VISIBLE_X);
    const vx1 = Math.min(s.x1, BAND_VISIBLE_X);
    if (vx1 > vx0) {
      // Fine blocks across the walkable corridor, coarse ones up the flanks.
      const cut0 = Math.max(vx0, -CORRIDOR_FLAT);
      const cut1 = Math.min(vx1, CORRIDOR_FLAT);
      const tile = (a: number, b: number, w: number): void => {
        if (b - a <= 1e-6) return;
        const n = Math.max(1, Math.round((b - a) / w));
        for (let i = 0; i < n; i++) push(a + ((b - a) * i) / n, a + ((b - a) * (i + 1)) / n, true);
      };
      tile(vx0, Math.min(cut0, vx1), BAND_FLANK_SEG_W);
      tile(cut0, cut1, BAND_SEG_W);
      tile(Math.max(cut1, vx0), vx1, BAND_FLANK_SEG_W);
    }
    if (s.x1 > BAND_VISIBLE_X) push(Math.max(s.x0, BAND_VISIBLE_X), s.x1, false);
  }

  return out;
}

/** Crest height of whatever covers `x` in this band, or -Infinity if nothing
 *  does (which for a correctly sealed band only happens inside an opening). */
export function bandCrestAt(band: BandSpec, x: number, boxes?: BandBox[]): number {
  let best = -Infinity;
  for (const b of boxes ?? bandBoxes(band)) {
    if (x >= b.x0 && x <= b.x1 && b.top > best) best = b.top;
  }
  return best;
}

/* ---- the authored course ---------------------------------------- */

/**
 * Route benches — see heightfield.ts BENCH_U — are u in [30,110], [180,260],
 * [330,410], [480,610]; the ramps are the stretches in between. Each segment
 * therefore gets a staircase and a hurdle on the ramp, and its gate band on the
 * flat bench where the jump budget is not being eaten by the gradient.
 *
 * Every band is clear of `stagingBand()`, so the last thing the player does
 * before a checkpoint arms is walk, not jump.
 */
interface StepOptions {
  u: number;
  kind: PlatformKind;
  rise: number;
  d: number;
  label: string;
  rails?: boolean;
}

interface GateOptions {
  u: number;
  kind: PlatformKind;
  label: string;
  /** Lane centres of the openings. */
  lanes: number[];
  rise?: number;
  rails?: boolean;
}

function stepBand(out: BandSpec[], segment: number, o: StepOptions): void {
  out.push({
    segment,
    index: out.length,
    label: o.label,
    kind: o.kind,
    style: 'step',
    z: -o.u,
    d: o.d,
    rise: o.rise,
    openings: [],
    plugs: [],
    launches: [],
    rails: o.rails === true,
    seed: 5100 + segment * 977 + out.length * 131,
  });
}

function gateBand(out: BandSpec[], segment: number, o: GateOptions): void {
  const z = -o.u;
  const rise = o.rise ?? BAND_PLUG_RISE;
  const openings: GateSpan[] = [];
  const plugs: PlatformSpec[] = [];
  const launches: PlatformSpec[] = [];
  const lz = z + BAND_PLUG_D / 2 + LAUNCH_GAP + LAUNCH_D / 2;
  for (const x of o.lanes) {
    openings.push({ x0: x - BAND_PLUG_W / 2, x1: x + BAND_PLUG_W / 2 });
    plugs.push({
      kind: o.kind,
      x,
      z,
      w: BAND_PLUG_W,
      d: BAND_PLUG_D,
      top: terrainHeight(x, z) + rise,
      rise,
      rails: o.rails,
    });
    launches.push({
      kind: 'stone',
      x,
      z: lz,
      w: LAUNCH_W,
      d: LAUNCH_D,
      top: terrainHeight(x, lz) + LAUNCH_RISE,
      rise: LAUNCH_RISE,
    });
  }
  // Sorted because `solidSpans` walks the openings in ascending x.
  openings.sort((a, b) => a.x0 - b.x0);
  out.push({
    segment,
    index: out.length,
    label: o.label,
    kind: o.kind,
    style: 'gate',
    z,
    d: BAND_PLUG_D,
    rise: BAND_GATE_RISE,
    openings,
    plugs,
    launches,
    rails: o.rails === true,
    seed: 5100 + segment * 977 + out.length * 131,
  });
}

/** Centre-to-centre spacing of a staircase's steps. Sized so a crest-to-crest
 *  hop stays under the safety fraction on the steepest ramp (0.36). */
const STAIR_STEP = 3.8;
const STAIR_RISE = 1.3;
const STAIR_D = 2.2;

export function buildCourse(): CourseSegment[] {
  const segments: CourseSegment[] = [];

  /* ---- segment 0: the moraine steps, then the ice causeway ---- */
  {
    const b: BandSpec[] = [];
    for (let k = 0; k < 3; k++) {
      stepBand(b, 0, {
        u: 118 + k * STAIR_STEP,
        kind: 'stone',
        rise: STAIR_RISE,
        d: STAIR_D,
        label: `moraine step ${k + 1}`,
      });
    }
    stepBand(b, 0, { u: 140, kind: 'ridge', rise: 1.5, d: 2.6, label: 'the wind drift' });
    stepBand(b, 0, { u: 152, kind: 'ice', rise: 1.25, d: 2.2, label: 'causeway lip 1' });
    stepBand(b, 0, { u: 155.8, kind: 'ice', rise: 1.25, d: 2.2, label: 'causeway lip 2' });
    gateBand(b, 0, { u: 190, kind: 'ice', label: 'the ice gate', lanes: [-4.2, 4.2] });
    segments.push({ index: 0, name: 'The Moraine', bands: b });
  }

  /* ---- segment 1: the expedition stair, then the trestle ---- */
  {
    const b: BandSpec[] = [];
    for (let k = 0; k < 3; k++) {
      stepBand(b, 1, {
        u: 268 + k * STAIR_STEP,
        kind: 'timber',
        rise: STAIR_RISE,
        d: STAIR_D,
        label: `expedition stair ${k + 1}`,
        rails: true,
      });
    }
    stepBand(b, 1, { u: 292, kind: 'ridge', rise: 1.5, d: 2.6, label: 'the cornice' });
    stepBand(b, 1, { u: 304, kind: 'ice', rise: 1.25, d: 2.2, label: 'serac lip 1' });
    stepBand(b, 1, { u: 307.8, kind: 'ice', rise: 1.25, d: 2.2, label: 'serac lip 2' });
    gateBand(b, 1, {
      u: 340, kind: 'timber', label: 'the broken bridge', lanes: [-4.2, 4.2], rails: true,
    });
    segments.push({ index: 1, name: 'The Broken Bridge', bands: b });
  }

  /* ---- segment 2: wind-carved steps, then the summit gate ---- */
  {
    const b: BandSpec[] = [];
    for (let k = 0; k < 3; k++) {
      stepBand(b, 2, {
        u: 418 + k * STAIR_STEP,
        kind: 'pillar',
        rise: STAIR_RISE,
        d: STAIR_D,
        label: `wind step ${k + 1}`,
      });
    }
    stepBand(b, 2, { u: 442, kind: 'ridge', rise: 1.5, d: 2.6, label: 'the sastrugi' });
    stepBand(b, 2, { u: 456, kind: 'pillar', rise: 1.25, d: 2.2, label: 'summit lip 1' });
    stepBand(b, 2, { u: 459.8, kind: 'pillar', rise: 1.25, d: 2.2, label: 'summit lip 2' });
    gateBand(b, 2, { u: 490, kind: 'ice', label: 'the summit gate', lanes: [-4.2, 4.2] });
    segments.push({ index: 2, name: 'The Wind Pillars', bands: b });
  }

  return segments;
}

/** Every band in route order, flattened. */
export function allBands(): BandSpec[] {
  const out: BandSpec[] = [];
  for (const s of buildCourse()) out.push(...s.bands);
  return out;
}

/* ------------------------------------------------------------------ */
/* 4. Audit                                                            */
/* ------------------------------------------------------------------ */

export interface JumpAudit {
  label: string;
  /** Horizontal edge-to-edge distance the player must clear. */
  gap: number;
  /** Height difference between take-off and landing surfaces. */
  rise: number;
  /** Horizontal distance a *walking* player covers on that arc. */
  walkReach: number;
  runReach: number;
  /** gap / walkReach. Must stay below SAFETY_FRACTION. */
  load: number;
  /** rise / MAX_AUTHORED_STEP_UP. Must stay below 1. */
  riseLoad: number;
}

function auditJump(label: string, gap: number, rise: number): JumpAudit {
  const walkReach = jumpReach(rise, WALK_SPEED);
  const runReach = jumpReach(rise, RUN_SPEED);
  return {
    label,
    gap,
    rise,
    walkReach,
    runReach,
    load: walkReach > 0 ? gap / walkReach : Infinity,
    riseLoad: rise / MAX_AUTHORED_STEP_UP,
  };
}

/**
 * Every jump the level asks for, with the arc that makes it. Called by the
 * director in debug mode and by the offline audit script; anything at or above
 * SAFETY_FRACTION is a level-design bug, not a player-skill problem.
 */
export function auditCourse(): JumpAudit[] {
  const out: JumpAudit[] = [];

  for (let cp = 0; cp < CHECKPOINT_COUNT; cp++) {
    const x = laneX(0);
    const lz = launchZ(cp);
    const az = answerZ(cp);
    const launchTop = terrainHeight(x, lz) + LAUNCH_RISE;
    const padTop = terrainHeight(x, az) + PAD_RISE;
    out.push(auditJump(`cp${cp} approach stone -> answer plinth`, LAUNCH_GAP, padTop - launchTop));
    // The bail-out: squeezing into the strip of snow between the approach stone
    // and the wall, then hopping straight up onto the plinth.
    const stripZ = az + PAD_D / 2 + LAUNCH_GAP / 2;
    out.push(auditJump(`cp${cp} snow -> answer plinth`, 0, padTop - terrainHeight(x, stripZ)));
  }

  for (const seg of buildCourse()) {
    let prev: BandSpec | null = null;
    for (const band of seg.bands) {
      const boxes = bandBoxes(band);
      if (band.style === 'step') {
        // The authored crossing: walk up to the face on the route line and hop.
        let worst = 0;
        for (const b of boxes) {
          if (!b.visible || b.x1 < -6 || b.x0 > 6) continue;
          if (b.stepUp > worst) worst = b.stepUp;
        }
        out.push(auditJump(`seg${seg.index} snow -> ${band.label} crest`, 0, worst));
        // Chaining a staircase: crest to crest, which is how it is meant to read.
        if (prev && prev.style === 'step') {
          const gap = prev.z - prev.d / 2 - (band.z + band.d / 2);
          if (gap > 0 && gap < 6) {
            const rise = bandCrestAt(band, 0, boxes) - bandCrestAt(prev, 0);
            out.push(auditJump(`seg${seg.index} ${prev.label} -> ${band.label} crest`, gap, rise));
          }
        }
      } else {
        for (let i = 0; i < band.plugs.length; i++) {
          const plug = band.plugs[i];
          const launch = band.launches[i];
          out.push(auditJump(
            `seg${seg.index} ${band.label} stone -> plug ${i}`,
            LAUNCH_GAP,
            plug.top - launch.top,
          ));
          const stripZ = plug.z + plug.d / 2 + LAUNCH_GAP / 2;
          out.push(auditJump(
            `seg${seg.index} ${band.label} snow -> plug ${i}`,
            0,
            plug.top - terrainHeight(plug.x, stripZ),
          ));
        }
      }
      prev = band;
    }
  }

  return out;
}

/* ---- gate seal --------------------------------------------------- */

export type LaneClass = 'wall' | 'platform' | 'OPEN';

export interface GateSealAudit {
  checkpoint: number;
  z: number;
  /** Half-width swept by the sampler: the whole corridor plus margin. */
  sampledHalfWidth: number;
  samples: number;
  wallSamples: number;
  platformSamples: number;
  /** Anything here is a walk-through bug. */
  openSamples: number;
  /** x values that were neither wall nor platform. */
  openAt: number[];
  /** How far out the seal actually reaches. */
  sealHalfWidth: number;
  /** Lowest crest-over-ground of any modelled block. Must beat MAX_JUMP_RISE. */
  minCrestOverGround: number;
  /** Lowest crest-over-plinth-top of the three pillars between the lanes.
   *  This is what makes the four platforms independently reachable. */
  minPillarOverPlinth: number;
  /** Crest of the outer wall over the plinth tops. */
  minWallOverPlinth: number;
  boxes: number;
  visibleBoxes: number;
}

/**
 * Sweeps x across the full walkable corridor plus margin at the gate's z and
 * classifies every sample. `openSamples` MUST be zero: a single open sample is a
 * lane the player can stroll down without answering, which is exactly the bug
 * this gate was built to close.
 */
export function auditGateSeal(cp: number, step = 0.05, margin = 40): GateSealAudit {
  const z = answerZ(cp);
  const spans = gateSolidSpans();
  const openings = gateOpenings();
  const boxes = barrierBoxes(cp);
  const half = CORRIDOR_FLAT + margin;

  const classify = (x: number): LaneClass => {
    for (const s of spans) if (x >= s.x0 && x <= s.x1) return 'wall';
    for (const o of openings) if (x >= o.x0 && x <= o.x1) return 'platform';
    return 'OPEN';
  };

  let wall = 0;
  let platform = 0;
  const openAt: number[] = [];
  const n = Math.round((half * 2) / step);
  for (let i = 0; i <= n; i++) {
    const x = -half + i * step;
    const c = classify(x);
    if (c === 'wall') wall++;
    else if (c === 'platform') platform++;
    else openAt.push(x);
  }

  let minCrest = Infinity;
  for (const b of boxes) {
    if (!b.visible) continue;
    minCrest = Math.min(minCrest, b.top - b.groundMax);
  }

  // Pillar crests versus the plinth tops on either side of them.
  const padTop = (slot: number): number => terrainHeight(laneX(slot), z) + PAD_RISE;
  const crestAt = (x: number): number => {
    let best = -Infinity;
    for (const b of boxes) if (x >= b.x0 && x <= b.x1) best = Math.max(best, b.top);
    return best;
  };
  let minPillar = Infinity;
  for (let slot = 0; slot < 3; slot++) {
    const mid = (laneX(slot) + laneX(slot + 1)) / 2;
    const c = crestAt(mid) - Math.max(padTop(slot), padTop(slot + 1));
    minPillar = Math.min(minPillar, c);
  }
  let minWall = Infinity;
  for (let slot = 0; slot < 4; slot++) {
    for (const dx of [-1, 1]) {
      const x = laneX(slot) + dx * (PAD_W / 2 + 0.4);
      const c = crestAt(x);
      if (Number.isFinite(c)) minWall = Math.min(minWall, c - padTop(slot));
    }
  }

  return {
    checkpoint: cp,
    z,
    sampledHalfWidth: half,
    samples: n + 1,
    wallSamples: wall,
    platformSamples: platform,
    openSamples: openAt.length,
    openAt: openAt.slice(0, 12),
    sealHalfWidth: BARRIER_SEAL_X,
    minCrestOverGround: minCrest,
    minPillarOverPlinth: minPillar,
    minWallOverPlinth: minWall,
    boxes: boxes.length,
    visibleBoxes: boxes.reduce((a, b) => a + (b.visible ? 1 : 0), 0),
  };
}

/* ---- traversal band seal ----------------------------------------- */

export interface BandSealAudit {
  segment: number;
  label: string;
  style: BandStyle;
  z: number;
  sampledHalfWidth: number;
  samples: number;
  /** Samples where a block crest stands above the snow in front of it. */
  blockedSamples: number;
  /** Samples covered by a plug platform (a legitimate crossing). */
  platformSamples: number;
  /** Samples the player could WALK past. Must be zero. */
  openSamples: number;
  openAt: number[];
  /** Smallest crest-over-approach-snow anywhere. Must be > 0 or it is walkable. */
  minStepUp: number;
  /** Largest step-up on the walking line (|x| <= 6) and corridor-wide. */
  lineStepUp: number;
  maxStepUpInCorridor: number;
  boxes: number;
  visibleBoxes: number;
  sealHalfWidth: number;
}

/**
 * The traversal equivalent of `auditGateSeal`, and the reason defect 1 cannot
 * come back: sweeps the full corridor plus margin at the band's z and asserts
 * that at every single x the player is either blocked by a crest standing above
 * the snow he is walking on, or standing in front of an authored plug platform.
 *
 * NOTE this is the *offline* audit. It proves the authored boxes tile the
 * corridor; it does not prove the runtime registered them or that the capsule
 * resolves against them. `tools/playtest.mjs` asserts both of those against the
 * real bundle, because an offline audit once claimed the checkpoint gate was
 * sealed while a human walked straight past it.
 */
export function auditBandSeal(
  band: BandSpec,
  step = 0.05,
  margin = 40,
  height: HeightFn = terrainHeight,
): BandSealAudit {
  const boxes = bandBoxes(band, height);
  const half = CORRIDOR_FLAT + margin;
  const frontZ = band.z + band.d / 2 + PLAYER_RADIUS;

  let blocked = 0;
  let platform = 0;
  const openAt: number[] = [];
  let minStepUp = Infinity;
  let lineStepUp = 0;
  let maxStepUp = 0;

  const n = Math.round((half * 2) / step);
  for (let i = 0; i <= n; i++) {
    const x = -half + i * step;
    let inPlug = false;
    for (const p of band.plugs) {
      if (x >= p.x - p.w / 2 && x <= p.x + p.w / 2) inPlug = true;
    }
    if (inPlug) {
      platform++;
      continue;
    }
    let crest = -Infinity;
    for (const b of boxes) if (x >= b.x0 && x <= b.x1 && b.top > crest) crest = b.top;
    const ground = height(x, frontZ);
    const stepUp = crest - ground;
    if (!Number.isFinite(crest) || stepUp <= 0) {
      openAt.push(+x.toFixed(2));
      continue;
    }
    blocked++;
    if (stepUp < minStepUp) minStepUp = stepUp;
    if (Math.abs(x) <= 6 && stepUp > lineStepUp) lineStepUp = stepUp;
    if (Math.abs(x) <= CORRIDOR_FLAT && stepUp > maxStepUp) maxStepUp = stepUp;
  }

  return {
    segment: band.segment,
    label: band.label,
    style: band.style,
    z: band.z,
    sampledHalfWidth: half,
    samples: n + 1,
    blockedSamples: blocked,
    platformSamples: platform,
    openSamples: openAt.length,
    openAt: openAt.slice(0, 12),
    minStepUp: Number.isFinite(minStepUp) ? minStepUp : 0,
    lineStepUp,
    maxStepUpInCorridor: maxStepUp,
    boxes: boxes.length,
    visibleBoxes: boxes.reduce((a, b) => a + (b.visible ? 1 : 0), 0),
    sealHalfWidth: BAND_SEAL_X,
  };
}

/* ---- route order ------------------------------------------------- */

export interface RouteOrderAudit {
  checkpoint: number;
  markerZ: number;
  launchZ: number;
  answerZ: number;
  /** cairn -> approach stones -> plinths, walking towards -Z. */
  ordered: boolean;
  /** Metres of snow between the approach stone's far edge and the plinth face. */
  launchToPad: number;
  /** Metres between the cairn and the approach stones. */
  markerToLaunch: number;
}

export function auditRouteOrder(): RouteOrderAudit[] {
  const out: RouteOrderAudit[] = [];
  for (let cp = 0; cp < CHECKPOINT_COUNT; cp++) {
    const m = CHECKPOINT_Z[cp];
    const l = launchZ(cp);
    const a = answerZ(cp);
    out.push({
      checkpoint: cp,
      markerZ: m,
      launchZ: l,
      answerZ: a,
      ordered: m > l && l > a,
      launchToPad: l - LAUNCH_D / 2 - (a + PAD_D / 2),
      markerToLaunch: m - (l + LAUNCH_D / 2),
    });
  }
  return out;
}

/* ---- staging clearance ------------------------------------------- */

export interface StagingConflict {
  segment: number;
  label: string;
  z: number;
  checkpoint: number;
  /** How far into the reserved band it reaches. */
  overlap: number;
}

/**
 * The z range around a checkpoint that traversal geometry may not touch. It
 * reaches from just past the answer platforms all the way back past the arming
 * radius, so the last thing the player does before the question appears is WALK.
 * That is half of the fix for "the question comes in the air": there is no jump
 * left to be airborne over.
 */
export function stagingBand(cp: number): { min: number; max: number } {
  return {
    min: answerZ(cp) - BARRIER_THICKNESS / 2 - 8,
    max: CHECKPOINT_Z[cp] + ARM_RADIUS_Z + 2,
  };
}

export function auditStagingClearance(): StagingConflict[] {
  const out: StagingConflict[] = [];
  for (const seg of buildCourse()) {
    for (const band of seg.bands) {
      const zMin = Math.min(band.z - band.d / 2, ...band.launches.map((l) => l.z - l.d / 2));
      const zMax = Math.max(band.z + band.d / 2, ...band.launches.map((l) => l.z + l.d / 2));
      for (let cp = 0; cp < CHECKPOINT_COUNT; cp++) {
        const b = stagingBand(cp);
        const overlap = Math.min(zMax, b.max) - Math.max(zMin, b.min);
        if (overlap > 0) {
          out.push({ segment: seg.index, label: band.label, z: band.z, checkpoint: cp, overlap });
        }
      }
    }
  }
  return out;
}

/** Does the course sit ON the walking line? Every band spans the whole corridor
 *  by construction now, so what this reports is the crossing the player is
 *  actually offered on the route centre — and that every band is centred on it. */
export function auditOnRoute(): {
  bands: number;
  /** Worst step-up asked for on the walking line. */
  maxLineStepUp: number;
  /** Widest lateral offset of an authored crossing point from the route line. */
  maxCrossingOffset: number;
  worst: string;
} {
  let maxLineStepUp = 0;
  let maxCrossingOffset = 0;
  let worst = '';
  let count = 0;
  for (const band of allBands()) {
    count++;
    const boxes = bandBoxes(band);
    if (band.style === 'step') {
      for (const b of boxes) {
        if (!b.visible || b.x1 < -6 || b.x0 > 6) continue;
        if (b.stepUp > maxLineStepUp) {
          maxLineStepUp = b.stepUp;
          worst = band.label;
        }
      }
    }
    for (const p of band.plugs) {
      maxCrossingOffset = Math.max(maxCrossingOffset, Math.abs(p.x) + p.w / 2);
    }
  }
  return { bands: count, maxLineStepUp, maxCrossingOffset, worst };
}
