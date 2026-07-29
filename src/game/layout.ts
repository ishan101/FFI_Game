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

/** How far before a checkpoint marker the player is STAGED: the cold-boot spawn
 *  for checkpoint 0, and where a fall (not a wrong answer) puts him back.
 *  The screenshot harness relies on `spawnPoint(i).z === CHECKPOINT_Z[i] + 12`
 *  (it derives the flagpole position from it), so this is effectively fixed. */
export const SPAWN_LEAD_Z = 12;

/**
 * THE WRONG-ANSWER RESPAWN
 * ------------------------
 * The play-tester: "If I answer a question of a checkpoint incorrectly, it brings
 * me to just before the PREVIOUS checkpoint. It should bring to just after the
 * cross of the previous checkpoint."
 *
 * He was right, and the old code was worse than it sounds: failing checkpoint N
 * used `spawnPoint(N-1)`, i.e. 12 m in FRONT of checkpoint N-1's cairn — inside
 * its arming radius, on the wrong side of a gate the player had already solved.
 * So the punishment for one wrong answer was to walk a whole traversal segment
 * AND sit through a question they had already got right.
 *
 * `retryZ(cp)` is the far (uphill) side of checkpoint `cp`'s gate: past the answer
 * plinths and past the rampart, on open route floor. Failing checkpoint N lands
 * the player at `retryZ(N-1)`, so the segment ahead is still to be run and no
 * solved question is repeated. Failing checkpoint 0 goes back to the level start.
 *
 * The clearance is measured from the plinth/barrier FACE, and both are exactly
 * PAD_D deep and centred on `answerZ`, so one number covers the whole gate. It is
 * comfortably more than the capsule radius (0.32) so the respawn can never land
 * inside a collider, and it is well inside `stagingBand()` — which is kept free of
 * traversal geometry — so the player never materialises inside an obstacle either.
 */
export const RETRY_CLEAR_Z = 3.2;

/** Route position just past checkpoint `cp`'s (already cleared) gate. */
export function retryZ(cp: number): number {
  return answerZ(cp) - PAD_D / 2 - RETRY_CLEAR_Z;
}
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

/* ---- the approach signpost -------------------------------------- */

/**
 * THE ROUTE SIGNPOST (and the billboard that used to be here)
 * ----------------------------------------------------------
 * There WAS a 9.6 x 5.4 m gantry straddling the route on the corridor centre,
 * carrying the question and all four lettered answers. It was a mistake, and the
 * play-tester's screenshots show why: it stood 9 m in front of the cairn, i.e. 3 m
 * in front of the cold-boot spawn, so the opening frame of the game was a
 * billboard rather than a mountain — and the same thing happened at every
 * checkpoint. Worse, the chase camera sits behind and above the boy, so the
 * moment he walked under it the boom was inside the panel.
 *
 * It was also redundant: the HUD now permanently carries the question AND all
 * four lettered answers with their text, which is a better place for words than a
 * 26 m-distant plank.
 *
 * What replaces it is a small weathered route signpost — the same 1.5 x 0.75 m
 * plate used on the traversal course, on a 1.9 m post — planted WELL off the
 * walking line. Constraints it exists to satisfy:
 *   - nothing tall stands on the corridor centre where the player is when the
 *     quiz arms (this is 11.5 m out; the plinth cluster only reaches 8.7 m),
 *   - it cannot occlude the four answer boards, which are 26 m further on and
 *     between x = -8.7 and +8.7,
 *   - it is 2.65 m tall, so it cannot dominate any frame.
 */
export const WAYPOST_X = -11.5;
/**
 * Lateral offset of the CAIRN mesh from the route centre. The cairn is slender
 * (1.15 m of stacked stone and a 3.6 m mast) so it was never the thing filling the
 * screen, but it is the only remaining tall object anywhere near where the player
 * stands when a quiz arms, and the chase camera's boom sits behind and above him.
 * Stepping it off the walking line costs nothing and keeps the corridor centre —
 * the whole 68 m of it — clear of anything the boom can end up inside.
 *
 * The arming TRIGGER stays anchored on the centre line (`markerPosition`), which
 * is what `ARM_RADIUS_Z` is measured against.
 */
export const CAIRN_X = -2.6;
/** Route offset of the signpost from the cairn, towards the approach. Inside the
 *  arming radius (20) and past the staging point (12), so a player who has just
 *  respawned walks towards it rather than away from it. */
export const WAYPOST_LEAD_Z = 7;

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
 * Deterministic per-block crest variation, in metres.
 *
 * Why the crests need it: a band is a continuous wall across the whole gully, and
 * with every block authored at exactly `rise` above the ground the crest is a
 * ruler-straight line 80 m long. Captures of the segment-2 approach read as a dam,
 * or a fence, or a stadium — anything but a mountain. Varying the crest is the one
 * change that breaks that silhouette without touching the seal.
 *
 * It is applied ONLY to unjumpable crests (gate walls and the checkpoint rampart).
 * A step band's crest is its landing surface at every x, so varying it would vary
 * the height of the jump the player is being asked for — and, worse, a crest that
 * rises anywhere would have to be checked against the jump budget everywhere.
 *
 * Hashed from the block's own left edge, so it is stable across runs, stable
 * between the runtime and the offline audits, and independent of iteration order.
 */
function crestJitter(seed: number, x0: number, lo: number, hi: number): number {
  let h = (Math.round(x0 * 16) ^ Math.round(seed * 2654435761)) | 0;
  h = Math.imul(h ^ (h >>> 15), 2246822519);
  h = Math.imul(h ^ (h >>> 13), 3266489917);
  const u = ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  return lo + u * (hi - lo);
}

/**
 * THE SADDLE — how a step band stops reading as a fence.
 *
 * A step band has to block the whole 68 m gully (that is the only shape a
 * play-test has ever proved unavoidable) and its crest was authored at one height
 * for every x. Captures of the approach show the result honestly: three or four
 * ruler-flat white walls running off both sides of the frame, i.e. a hurdles
 * track, which is the last big thing I have flagged as wrong with this level.
 *
 * The crossing does not need the whole wall to be low, though — only the middle of
 * it. So the authored rise now applies across the crossing zone and grows out on
 * the flanks, which turns each band into a ridge with a notch cut through it. Two
 * things fall out of that for free:
 *
 *   - the silhouette stops being a straight line, and every band gets a different
 *     one (the growth is seeded per band),
 *   - the notch IS the crossing, so the shape of the obstacle now tells the player
 *     where to cross from a long way off. That is the same job the portals do on a
 *     gate band, done by the geometry instead of by furniture.
 *
 * The jump budget is untouched: `SADDLE_HALF_X` is wider than the +/-6 m the jump
 * audit measures across, so every number `auditCourse` checks is still measured on
 * a crest at exactly the authored rise. Higher flanks can only ever make a band
 * harder to walk past, never easier, so the seal audits cannot regress either.
 */
const SADDLE_HALF_X = 6.5;
/** Where the flank growth tops out. */
const SADDLE_FULL_X = 19;
/** Multiplier on the authored rise out on the flanks. 2.3 turns a 1.2 m step into
 *  a 2.8 m spur — unwalkable, unjumpable, and clearly not the way through. */
const SADDLE_FLANK_SCALE = 2.3;

function saddleScale(seed: number, x: number): number {
  const a = Math.abs(x);
  if (a <= SADDLE_HALF_X) return 1;
  const u = Math.min(1, (a - SADDLE_HALF_X) / (SADDLE_FULL_X - SADDLE_HALF_X));
  // Smoothstep, so the notch has shoulders rather than corners.
  const e = u * u * (3 - 2 * u);
  // Seeded per-block wobble on top, so the spur is broken rather than moulded.
  const wobble = crestJitter(seed + 97, x, -0.16, 0.16) * e;
  return 1 + e * (SADDLE_FLANK_SCALE - 1) + wobble;
}

/** Crest variation allowed on a GATE band wall. The floor matters: the crest must
 *  clear a plug top (up to 1.35 m) by more than MAX_JUMP_RISE (2.44 m), i.e. stay
 *  above 3.79 m, and 4.4 - 0.3 = 4.1 does. */
const GATE_CREST_LO = -0.3;
const GATE_CREST_HI = 1.2;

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
      // Crest variation on the visible rampart only. Worst case 4.8 - 0.3 = 4.5 m
      // over the ground, against a 2.44 m apex from the snow and 3.25 m from a
      // plinth top: the seal audit's `minPillarOverPlinth` asserts this.
      top: visible
        ? hi + BARRIER_HEIGHT + crestJitter(cp * 131 + 7, x0, GATE_CREST_LO, GATE_CREST_HI)
        : hi + BARRIER_SEAL_HALF_HEIGHT,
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
/**
 * Block width out on the flanks, where the wall is scenery rather than gameplay.
 *
 * Was 6 m, and a capture of the segment-2 approach shows what that produced: the
 * gully walls climb steeply, each block's crest is flat, and 6 m of flat crest on
 * rising ground is a step — so both flanks read as giant staircases marching up the
 * hillsides. It is the single most artificial thing in the frame.
 *
 * The flanks cannot simply be made low: a player who scrambles up the gully wall
 * (and PlayerSystem has no slope limit, so he can) must not be able to jump the
 * band there, which means the crest has to stay more than MAX_JUMP_RISE above the
 * ground the whole way out. 3 m blocks keep that guarantee and cut the step height
 * on a 1:2 slope from ~3 m to ~1.5 m, so the crest follows the hillside instead of
 * terracing it.
 */
const BAND_FLANK_SEG_W = 3;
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
    else if (band.style === 'gate') {
      top = hi + BAND_GATE_RISE + crestJitter(band.seed, x0, GATE_CREST_LO, GATE_CREST_HI);
    } else {
      top = Math.max(front + band.rise * saddleScale(band.seed, (x0 + x1) / 2), hi + BAND_FLANK_CLEAR);
    }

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

/**
 * One landing surface in a lane's crossing chain, listed from the approach side
 * inward. A single-element chain is the classic notch/leap plug; two or more
 * elements are the new mechanics — see `buildCourse`.
 */
export interface LaneStep {
  /** Across the route. Defaults to the opening width (the first step's width).
   *  A step NARROWER than the opening leaves a pocket of snow beside it: a
   *  legal, escapable place to land badly, not a trap. */
  w?: number;
  /** Along the route. */
  d: number;
  /** Top above the terrain at the step's own centre. */
  rise: number;
  /** Open snow between this step and the one in front of it. 0 = flush, which
   *  makes a staircase; > 0 makes stepping stones with a hop between them. */
  gap?: number;
  kind?: PlatformKind;
  rails?: boolean;
}

interface GateOptions {
  u: number;
  kind: PlatformKind;
  label: string;
  /** Lane centres of the openings. */
  lanes: number[];
  /** Landing surface of a plug, across the route and along it. Narrower is
   *  harder, and this is the main escalation lever between segments. */
  plugW?: number;
  plugD?: number;
  /** Plug top above the terrain at its own centre. */
  plugRise?: number;
  /**
   * The crossing chain inside each opening, approach side first. Overrides the
   * plugW/plugD/plugRise shorthand. The band's thickness becomes the whole
   * chain's depth, so the wall grows into a broad rampart with a slot cut
   * through it — which is exactly what a stepping-stone or plank crossing wants
   * to read as.
   */
  steps?: LaneStep[];
  /**
   * Approach stone in front of each plug, and the open snow between the two.
   * Omitted (`launch: false`) for a NOTCH gate, where the crossing is a step-up
   * from the snow and the challenge is finding the lane rather than the leap —
   * which is also the only shape that is safe on a 0.36 ramp, where a stone
   * 3.9 m downhill of its plug would put the leap 1.4 m of pure gradient
   * out of budget.
   */
  launch?: boolean;
  launchGap?: number;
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
  const chain: LaneStep[] = o.steps ?? [
    {
      w: o.plugW ?? BAND_PLUG_W,
      d: o.plugD ?? BAND_PLUG_D,
      rise: o.plugRise ?? BAND_PLUG_RISE,
    },
  ];
  // The opening is exactly as wide as the FIRST step, because that step is what
  // seals the entry: anything wider and there is a walkable slot beside it.
  const openW = chain[0].w ?? BAND_PLUG_W;
  // Band thickness = the whole chain, gaps included, so the chain lives inside
  // the wall's opening rather than hanging out of the back of it.
  const bandD = chain.reduce((a, s) => a + s.d + (s.gap ?? 0), 0);
  const gap = o.launchGap ?? LAUNCH_GAP;
  const openings: GateSpan[] = [];
  const plugs: PlatformSpec[] = [];
  const launches: PlatformSpec[] = [];
  const lz = z + bandD / 2 + gap + LAUNCH_D / 2;
  for (const x of o.lanes) {
    openings.push({ x0: x - openW / 2, x1: x + openW / 2 });
    // Walk the chain from the approach face inward.
    let cursor = z + bandD / 2;
    for (const s of chain) {
      cursor -= s.gap ?? 0;
      const sz = cursor - s.d / 2;
      cursor -= s.d;
      plugs.push({
        kind: s.kind ?? o.kind,
        x,
        z: sz,
        w: Math.min(s.w ?? openW, openW),
        d: s.d,
        top: terrainHeight(x, sz) + s.rise,
        rise: s.rise,
        rails: s.rails ?? o.rails,
      });
    }
    if (o.launch === false) continue;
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
    // The wall is exactly as thick as the crossing chain that fills its
    // openings, or the chain does not plug it.
    d: bandD,
    rise: BAND_GATE_RISE,
    openings,
    plugs,
    launches,
    rails: o.rails === true,
    seed: 5100 + segment * 977 + out.length * 131,
  });
}

/**
 * THE THREE SEGMENTS
 * ------------------
 * The play-tester: "The obstacles between different checkpoints are exactly same.
 * Need to make different obstacles, and increase difficulty while moving from one
 * checkpoint to next." He was right — `buildCourse()` used to emit the same
 * recipe three times (three identical staircase steps, a ridge, two lips, a
 * two-lane gate) with only the material changed, so all three segments played
 * identically.
 *
 * There are three crossing MECHANICS available, and each segment is built from a
 * different mix of them with different numbers:
 *
 *   STEP     a full-width wall whose crest is the landing. Rhythm and timing:
 *            chain several and it is a staircase, alternate the rises and it is
 *            high/low ledges. Landing depth `d` is the precision knob.
 *   NOTCH    a tall unjumpable wall with a low plug in one or more lanes and no
 *            approach stone. The crossing is a step-up; the challenge is LATERAL
 *            — read which lane is open and be in it. Safe on the steep ramps,
 *            where a launch stone downhill of its plug would put the leap out of
 *            budget on gradient alone.
 *   LEAP     a tall wall with plugs AND approach stones, on a flat bench: a
 *            committed jump across `launchGap` of open snow. The set piece that
 *            closes each segment.
 *
 * THREE MORE, added after the play-tester asked for them ("Can we add some new
 * types of obstacles between different checkpoints"). All three are gate bands
 * with a multi-step chain in the opening (see `LaneStep`), which is why they need
 * no new physics and no new collider rules — the wall simply gets thicker and the
 * slot through it gets more interesting:
 *
 *   TERRACE  two flush steps at different heights inside one opening. Hop up onto
 *            the first, immediately up onto the second, then down the far side.
 *            The mechanic is VERTICAL: two committed hops with no run-up between
 *            them, on a wall thick enough that you cannot see the far side from
 *            the approach.
 *   STONES   three narrow blocks with open snow between them, cut through a broad
 *            ice rampart. The mechanic is RHYTHM under precision: hop, hop, hop,
 *            with a 1.5 m gap each time and nowhere to stop. Missing one drops you
 *            into the slot between two stones, which is walled on all four sides —
 *            and escapable, because the stone tops are 1.25 m up against a 2.44 m
 *            apex. It costs you the crossing, not the run.
 *   PLANK    a single timber span, 1.6 m wide and 5 m long, across the thickest
 *            rampart in the game. The mechanic is NERVE: the opening is half the
 *            width of every other crossing, so the lateral tolerance that has been
 *            forgiving all game suddenly is not.
 *
 * ESCALATION, and it is all measured by `auditDifficulty()` rather than asserted
 * in a comment:
 *
 *   seg 0   6 obstacles   landings 3.4 x 2.6 m   2 jumps in a row   leap 1.3 m
 *   seg 1   8 obstacles   landings 3.0 x 2.2 m   3 jumps in a row   leap 1.6 m
 *   seg 2  11 obstacles   landings 2.6 x 1.8 m   4 jumps in a row   leap 1.8 m
 *
 * plus a growing lateral demand (seg 0 offers three wide lanes side by side;
 * seg 2 asks for an 8.4 m shift onto a 2.6 m ledge) and growing height variance
 * (seg 2 alternates 1.45 m and 1.0 m crests, so the rhythm never settles).
 *
 * The hardest jump in the game is still sized against WALK_SPEED and stays under
 * SAFETY_FRACTION of a walking player's reach — difficulty is precision and
 * rhythm, never an impossible jump. A missed jump lands on snow: walk back and
 * retry.
 *
 * Route benches (heightfield BENCH_U) are u in [30,110], [180,260], [330,410],
 * [480,610] and the ramps between them run at 0.32-0.36. LEAP gates therefore sit
 * on the bench at the top of each segment; STEP and NOTCH obstacles climb the
 * ramp. Everything stays clear of `stagingBand()`, so the last thing the player
 * does before a question appears is walk.
 */
export function buildCourse(): CourseSegment[] {
  const segments: CourseSegment[] = [];

  /* ---- segment 0: THE MORAINE — wide, forgiving, well spaced ----
   * A first-timer's segment: every landing is at least 3.4 m across and 2.6 m
   * deep, no more than two jumps ever come in a row, and the one place a lane has
   * to be chosen offers three of them side by side. */
  {
    const b: BandSpec[] = [];
    // 1. One low step, on its own, with the shallowest crest in the game: this is
    //    where a young player learns that the crest IS the landing. Depth is kept
    //    to 2.4 m because a deeper block on a 0.32 ramp lifts its own crest (see
    //    BAND_FLANK_CLEAR in bandBoxes) and the first step of the game should not
    //    be the tallest step-up in it.
    stepBand(b, 0, { u: 120, kind: 'stone', rise: 1.2, d: 2.4, label: 'the first step' });
    // 2. Two steps in quick succession — short gaps, deep landings.
    stepBand(b, 0, { u: 133, kind: 'stone', rise: 1.2, d: 2.4, label: 'moraine step 1' });
    stepBand(b, 0, { u: 136.8, kind: 'stone', rise: 1.2, d: 2.4, label: 'moraine step 2' });
    // 3. NOTCH with three wide openings: the lateral idea, taught generously.
    gateBand(b, 0, {
      u: 152,
      kind: 'stone',
      label: 'the boulder notches',
      lanes: [-6.5, 0, 6.5],
      plugW: 3.6,
      plugD: 2.6,
      plugRise: 1.05,
      launch: false,
    });
    // 4. A single drifted ridge, for a breather with a bit of height.
    stepBand(b, 0, { u: 168, kind: 'ridge', rise: 1.3, d: 2.6, label: 'the wind drift' });
    // 5. LEAP on the flat bench: the shortest committed gap in the game.
    gateBand(b, 0, {
      u: 190,
      kind: 'ice',
      label: 'the ice causeway',
      lanes: [-4.4, 4.4],
      plugW: 3.4,
      plugD: 3.0,
      plugRise: 1.2,
      launchGap: 1.3,
    });
    segments.push({ index: 0, name: 'The Moraine', bands: b });
  }

  /* ---- segment 1: THE BROKEN BRIDGE — rhythm, then lateral work ----
   * Three jumps in a row on narrower crests, then two notch walls whose open
   * lanes are on OPPOSITE sides of the route, so the player has to cross 13 m of
   * corridor between them. Finishes with alternating high/low ledges and a longer
   * committed leap onto timber. */
  {
    const b: BandSpec[] = [];
    for (let k = 0; k < 3; k++) {
      stepBand(b, 1, {
        // NOT 'timber'. A band's kind skins the WHOLE wall — all 68 m of it, out
        // to the gully walls — and a capture of the timber-kinded plank band showed
        // exactly what that means: a brown wooden hoarding across a snow mountain.
        // Walls are always rock or ice. Timber is for decks, rails and signs.
        u: 264 + k * 3.8,
        kind: 'stone',
        rise: 1.2,
        d: 2.4,
        label: `expedition stair ${k + 1}`,
        rails: true,
      });
    }
    gateBand(b, 1, {
      u: 286,
      kind: 'ice',
      label: 'the leeward slot',
      lanes: [-6.6],
      plugW: 3.0,
      plugD: 2.4,
      plugRise: 1.1,
      launch: false,
    });
    // TERRACE — this segment's new mechanic, and the first time the game asks for
    // two hops with no ground in between. It replaces what used to be a second
    // identical notch slot 14 m after the first one.
    //
    // On a 0.32-0.36 ramp the ground itself climbs ~0.86 m between the two step
    // centres, so the SECOND rise is authored barely higher than the first: the
    // hop the player actually makes is ground gain plus rise difference, and
    // `auditCourse` measures exactly that.
    gateBand(b, 1, {
      u: 300,
      kind: 'ice',
      label: 'the windward terrace',
      lanes: [6.6],
      launch: false,
      steps: [
        { w: 3.0, d: 2.4, rise: 1.15 },
        { d: 2.4, rise: 1.35 },
      ],
    });
    // Alternating high then low: the second crest is a step DOWN relative to the
    // rhythm the first one sets, which is what stops the chain being metronomic.
    stepBand(b, 1, { u: 314, kind: 'ridge', rise: 1.45, d: 2.2, label: 'the cornice' });
    stepBand(b, 1, { u: 317.6, kind: 'ice', rise: 1.0, d: 2.2, label: 'the shelf' });
    gateBand(b, 1, {
      u: 340,
      kind: 'ice',
      label: 'the broken bridge',
      lanes: [-3.6, 3.6],
      launchGap: 1.6,
      // The wall is ice; only what the player lands ON is expedition decking.
      steps: [{ w: 3.0, d: 3.0, rise: 1.3, kind: 'timber', rails: true }],
    });
    segments.push({ index: 1, name: 'The Broken Bridge', bands: b });
  }

  /* ---- segment 2: THE WIND PILLARS — narrow, relentless, committed ----
   * Four jumps with no rest on 1.9 m crests, a single 2.6 m needle on the route
   * centre, an 8.4 m lateral shift onto another needle, three alternating ledges,
   * and the longest leap in the game onto the summit bench. */
  {
    const b: BandSpec[] = [];
    for (let k = 0; k < 4; k++) {
      stepBand(b, 2, {
        u: 414 + k * 3.4,
        kind: 'pillar',
        rise: 1.25,
        d: 1.9,
        label: `wind step ${k + 1}`,
      });
    }
    // PLANK — the narrowest crossing in the game: 1.4 m of timber where every
    // other landing has been at least 2.6 m. Replaces 'the needle', which was a
    // third notch gate and played like the two before it.
    gateBand(b, 2, {
      u: 440,
      kind: 'stone',
      label: 'the plank',
      lanes: [1.6],
      launch: false,
      steps: [{ w: 1.4, d: 3.0, rise: 1.1, kind: 'timber', rails: true }],
    });
    // STONES — three hops in a row across a slot cut through a broad rampart,
    // with open snow between each. Replaces 'the far slot'. Rises are all equal
    // because the ramp supplies the height: each hop is ~1.0 m up and 1.3 m
    // across, and there is nowhere to stop and think in the middle of it.
    gateBand(b, 2, {
      u: 455,
      kind: 'ice',
      label: 'the crevasse stones',
      lanes: [-8.4],
      launch: false,
      // EVERY STONE IS THE FULL WIDTH OF THE OPENING. A narrower inner stone
      // leaves a strip of open snow beside it inside the wall, and while that
      // strip is unreachable without first landing on the stone in front of it,
      // the seal audit sweeps a single plane and cannot know that — it reports a
      // walkable lane, and an audit that cries wolf is worse than no audit.
      //
      // AND NO OPEN GAPS. The first version had 1.3 m of bare snow between the
      // stones. It was escapable (the stone tops are 1.15 m up against a 2.44 m
      // apex) but it was a pit with ice on all four sides, and a play-tester who
      // fell into one reported it as the character getting *inside* the obstacle —
      // which is the correct reading. The gaps are now floored with a sunken tread
      // 0.6 m below the stone tops: the hop is stone-to-stone as before, and a
      // fluffed hop drops you 0.6 m onto a visible ledge you can see out of and
      // jump straight back up from.
      steps: [
        { w: 2.6, d: 1.6, rise: 1.15 },
        { d: 1.3, rise: 0.55, kind: 'ice' },
        { d: 1.6, rise: 1.15 },
        { d: 1.3, rise: 0.55, kind: 'ice' },
        { d: 1.6, rise: 1.15 },
      ],
    });
    stepBand(b, 2, { u: 470, kind: 'pillar', rise: 1.45, d: 1.8, label: 'sastrugi 1' });
    stepBand(b, 2, { u: 473.2, kind: 'pillar', rise: 1.0, d: 1.8, label: 'sastrugi 2' });
    stepBand(b, 2, { u: 476.4, kind: 'pillar', rise: 1.45, d: 1.8, label: 'sastrugi 3' });
    gateBand(b, 2, {
      u: 490,
      kind: 'ice',
      label: 'the summit gate',
      lanes: [-3.4, 3.4],
      plugW: 2.8,
      plugD: 3.0,
      plugRise: 1.35,
      launchGap: 1.8,
    });
    segments.push({ index: 2, name: 'The Wind Pillars', bands: b });
  }

  return segments;
}

/**
 * A gate band's crossings, grouped back into lanes. `plugs` is stored flat (the
 * seal audit and the mesh builder both want one list) but every consumer that
 * cares about the ORDER of hops — the jump audit, the mesh builder's portal, the
 * breadcrumb ribbon — needs them per lane, approach side first.
 */
export interface GateLane {
  x: number;
  /** Landing surfaces in crossing order: the one nearest the approach first. */
  steps: PlatformSpec[];
  /** The approach stone, on LEAP gates only. */
  launch?: PlatformSpec;
}

export function gateLanes(band: BandSpec): GateLane[] {
  const out: GateLane[] = [];
  for (const p of band.plugs) {
    let lane = out.find((l) => Math.abs(l.x - p.x) < 1e-6);
    if (!lane) {
      lane = { x: p.x, steps: [], launch: band.launches.find((l) => Math.abs(l.x - p.x) < 1e-6) };
      out.push(lane);
    }
    lane.steps.push(p);
  }
  // Approach side is the LARGER z: the route runs towards -Z.
  for (const lane of out) lane.steps.sort((a, b) => b.z - a.z);
  return out;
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
        const lanes = gateLanes(band);
        for (let i = 0; i < lanes.length; i++) {
          const lane = lanes[i];
          const plug = lane.steps[0];
          const launch = lane.launch;
          const plugFace = plug.z + plug.d / 2;
          if (launch) {
            // The authored crossing: run onto the stone, leap the open snow.
            const gap = launch.z - LAUNCH_D / 2 - plugFace;
            out.push(auditJump(
              `seg${seg.index} ${band.label} stone -> plug ${i}`,
              gap,
              plug.top - launch.top,
            ));
          }
          // The bail-out, and the ONLY crossing on a notch gate: standing on the
          // snow at the foot of the plug and hopping straight up onto it. This is
          // what keeps a fluffed leap free — you land in the strip, then climb.
          const stripZ = launch
            ? (plugFace + launch.z - LAUNCH_D / 2) / 2
            : plugFace + PLAYER_RADIUS;
          out.push(auditJump(
            `seg${seg.index} ${band.label} snow -> plug ${i}`,
            0,
            plug.top - terrainHeight(plug.x, stripZ),
          ));
          // Every hop further along the chain: step-to-step for a terrace, over
          // open snow for stepping stones. This is the audit that keeps the new
          // mechanics inside the same jump budget as everything else.
          for (let k = 1; k < lane.steps.length; k++) {
            const from = lane.steps[k - 1];
            const to = lane.steps[k];
            const hop = from.z - from.d / 2 - (to.z + to.d / 2);
            out.push(auditJump(
              `seg${seg.index} ${band.label} step ${k - 1} -> ${k}`,
              Math.max(0, hop),
              to.top - from.top,
            ));
            // And the recovery from the slot between two stones: land badly and
            // you must be able to climb out onto the stone ahead of you.
            if (hop > 0.4) {
              const slotZ = (from.z - from.d / 2 + to.z + to.d / 2) / 2;
              out.push(auditJump(
                `seg${seg.index} ${band.label} slot ${k} -> step ${k}`,
                0,
                to.top - terrainHeight(to.x, slotZ),
              ));
            }
          }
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

/* ---- respawn points ---------------------------------------------- */

export interface RetryAudit {
  /** The checkpoint that was failed. */
  failed: number;
  z: number;
  /** Metres between the respawn point and the nearest face of the gate it is
   *  meant to be past. Must exceed the capsule radius, or the player spawns
   *  inside a plinth. */
  clearOfGate: number;
  /** Is it on the uphill side of the gate it has already solved? */
  pastGate: boolean;
  /** Is it past the previous checkpoint's cairn (i.e. NOT sent back to re-answer
   *  a question that has already been solved)? */
  pastPreviousMarker: boolean;
  /** Inside the checkpoint staging band, which is kept clear of traversal
   *  geometry — so the respawn can never land inside an obstacle. */
  clearOfCourse: boolean;
  /** Route metres of traversal still ahead of the player. */
  segmentAhead: number;
}

/**
 * What a wrong answer actually costs, per checkpoint. Failing checkpoint 0 goes
 * to the level start; failing N > 0 goes to `retryZ(N-1)`.
 */
export function auditRetryPoints(): RetryAudit[] {
  const out: RetryAudit[] = [];
  for (let failed = 0; failed < CHECKPOINT_COUNT; failed++) {
    if (failed === 0) {
      const z = CHECKPOINT_Z[0] + SPAWN_LEAD_Z;
      out.push({
        failed,
        z,
        clearOfGate: Infinity,
        pastGate: true,
        pastPreviousMarker: true,
        clearOfCourse: true,
        segmentAhead: 0,
      });
      continue;
    }
    const prev = failed - 1;
    const z = retryZ(prev);
    const staging = stagingBand(prev);
    out.push({
      failed,
      z,
      clearOfGate: answerZ(prev) - PAD_D / 2 - z,
      pastGate: z < answerZ(prev) - PAD_D / 2,
      pastPreviousMarker: z < CHECKPOINT_Z[prev],
      clearOfCourse: z >= staging.min && z <= staging.max,
      segmentAhead: z - (CHECKPOINT_Z[failed] + ARM_RADIUS_Z),
    });
  }
  return out;
}

/* ---- difficulty curve -------------------------------------------- */

export interface SegmentDifficulty {
  segment: number;
  name: string;
  /** Number of obstacle clusters, i.e. things the player has to solve. */
  obstacles: number;
  bands: number;
  /** Hardest authored jump in the segment, as a fraction of a WALKING player's
   *  reach. Must stay under SAFETY_FRACTION in every segment. */
  maxLoad: number;
  /** Narrowest landing surface across the route, and shallowest along it. */
  minLandingW: number;
  minLandingD: number;
  /** Longest committed gap over open snow. */
  maxGap: number;
  /** Most jumps the player must chain with no ground in between. */
  maxChain: number;
  /** Biggest lateral shift demanded between two consecutive crossings. */
  maxLateralShift: number;
  /** Spread of crest heights, i.e. how much the rhythm changes. */
  riseVariance: number;
}

/**
 * The difficulty curve, measured rather than asserted. `DirectorSystem` logs this
 * in debug mode and the playtest asserts that every number that should escalate
 * does, and that `maxLoad` never reaches SAFETY_FRACTION in any segment.
 */
export function auditDifficulty(): SegmentDifficulty[] {
  const rows = auditCourse();
  const out: SegmentDifficulty[] = [];

  for (const seg of buildCourse()) {
    let maxLoad = 0;
    for (const r of rows) {
      if (!r.label.startsWith(`seg${seg.index} `)) continue;
      if (Number.isFinite(r.load) && r.load > maxLoad) maxLoad = r.load;
    }

    let minW = Infinity;
    let minD = Infinity;
    let maxGap = 0;
    let maxChain = 0;
    let chain = 0;
    let lastCrossZ = Infinity;
    let lastCrossX: number | null = null;
    let maxShift = 0;
    let riseLo = Infinity;
    let riseHi = -Infinity;
    let obstacles = 0;
    let prevZ = Infinity;

    for (const band of seg.bands) {
      // A cluster is a run of bands close enough to be one obstacle.
      if (prevZ - band.z > 9) obstacles++;
      prevZ = band.z;

      if (band.style === 'step') {
        minW = Math.min(minW, CORRIDOR_FLAT * 2);
        minD = Math.min(minD, band.d);
        riseLo = Math.min(riseLo, band.rise);
        riseHi = Math.max(riseHi, band.rise);
        if (lastCrossZ - band.z < 9) chain++;
        else chain = 1;
        if (lastCrossX !== null && Math.abs(lastCrossZ - band.z) < 20) {
          maxShift = Math.max(maxShift, Math.abs(0 - lastCrossX));
        }
        lastCrossX = 0;
      } else {
        for (const p of band.plugs) {
          minW = Math.min(minW, p.w);
          minD = Math.min(minD, p.d);
          riseLo = Math.min(riseLo, p.rise);
          riseHi = Math.max(riseHi, p.rise);
        }
        for (const lane of gateLanes(band)) {
          if (lane.launch) {
            const front = lane.steps[0];
            maxGap = Math.max(maxGap, lane.launch.z - LAUNCH_D / 2 - (front.z + front.d / 2));
          }
          // Stepping stones: the open snow between two stones is a committed gap
          // just as much as a launch stone's is, and the chain of them is the
          // longest run of consecutive jumps in the game.
          let hops = 1;
          for (let k = 1; k < lane.steps.length; k++) {
            const g0 = lane.steps[k - 1];
            const g1 = lane.steps[k];
            maxGap = Math.max(maxGap, g0.z - g0.d / 2 - (g1.z + g1.d / 2));
            hops++;
          }
          maxChain = Math.max(maxChain, hops);
        }
        chain = 1;
        // Nearest open lane to wherever the last crossing left the player.
        if (lastCrossX !== null) {
          let best = Infinity;
          for (const p of band.plugs) best = Math.min(best, Math.abs(p.x - lastCrossX));
          maxShift = Math.max(maxShift, best);
        }
        let nearest = band.plugs[0].x;
        for (const p of band.plugs) {
          if (lastCrossX !== null && Math.abs(p.x - lastCrossX) < Math.abs(nearest - lastCrossX)) {
            nearest = p.x;
          }
        }
        lastCrossX = nearest;
      }
      maxChain = Math.max(maxChain, chain);
      lastCrossZ = band.z;
    }

    out.push({
      segment: seg.index,
      name: seg.name,
      obstacles,
      bands: seg.bands.length,
      maxLoad,
      minLandingW: minW,
      minLandingD: minD,
      maxGap,
      maxChain,
      maxLateralShift: maxShift,
      riseVariance: riseHi - riseLo,
    });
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
