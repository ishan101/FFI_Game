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

/* ------------------------------------------------------------------ */
/* 2. Checkpoints                                                      */
/* ------------------------------------------------------------------ */

export const CHECKPOINT_COUNT = CHECKPOINT_Z.length;
export { CHECKPOINT_Z };

/** How far before a checkpoint marker the player spawns / respawns.
 *  The screenshot harness relies on `spawnPoint(i).z === CHECKPOINT_Z[i] + 12`
 *  (it derives the flagpole position from it), so this is effectively fixed. */
export const SPAWN_LEAD_Z = 12;
/** Distance from the marker at which the quiz arms. Must be > SPAWN_LEAD_Z so
 *  the question is already up when the harness teleports the player to spawn. */
export const ARM_RADIUS_Z = 17;
export const ARM_RADIUS_X = 26;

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
 * BOARD_TEX_H (1536 / 568 = 2.7042) or the type is stretched.
 *
 * Was 5.4 m wide, which at the old 6.8 m lane spacing left 1.4 m between
 * neighbouring boards and at the new 4.8 m spacing would have overlapped them
 * outright. 4.0 m keeps 0.8 m of daylight between boards and raises the texel
 * density from 285 to 384 px per metre, so the smaller board is actually
 * *sharper* than the old one.
 */
export const BOARD_W = 4.0;
export const BOARD_H = 1.479;
/**
 * Board bottom above the plinth's top face. The player's capsule is 1.42 m tall,
 * so anything below 1.42 would be intersecting his head while he stands on the
 * plinth he just picked. 1.62 leaves 0.2 m of clearance.
 */
export const BOARD_LIFT = 1.62;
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
 * and centred on the plinth, so its face is at +PAD_D/2): the board is 4.0 m wide
 * against a 3.0 m opening, so 0.5 m of it overhangs the ice pillar either side
 * and it has to sit in front of that, not inside it.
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

/** The impassable spans. Together with `gateOpenings()` these tile
 *  [-BARRIER_SEAL_X, +BARRIER_SEAL_X] with no gaps and no overlaps. */
export function gateSolidSpans(): GateSpan[] {
  const out: GateSpan[] = [];
  let x = -BARRIER_SEAL_X;
  for (const o of gateOpenings()) {
    if (o.x0 > x) out.push({ x0: x, x1: o.x0 });
    x = o.x1;
  }
  out.push({ x0: x, x1: BARRIER_SEAL_X });
  return out;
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

export type PlatformKind = 'stone' | 'ice' | 'timber' | 'pillar' | 'ridge';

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
  /** Set on the platform you are expected to leap to from the previous one. */
  fromIndex: number;
  /** Decorative rope rail along the +x/-x edges (timber walkways). */
  rails?: boolean;
}

export interface CourseSegment {
  /** Segment i runs from checkpoint i's platforms to checkpoint i+1. */
  index: number;
  name: string;
  platforms: PlatformSpec[];
}

interface ChainOptions {
  kind: PlatformKind;
  /** Route distance (u = -z) of the first platform centre. */
  u0: number;
  count: number;
  /** Centre-to-centre spacing along the route. */
  step: number;
  w: number;
  d: number;
  /** Top height above local ground for the first platform. */
  rise: number;
  /** Lateral zigzag, alternating +/-. */
  sway?: number;
  /** Lateral centre of the chain. */
  x0?: number;
  /** Keep every top at the height of the first (only sane on a flat bench). */
  level?: boolean;
  rails?: boolean;
}

const MIN_RISE = 0.45;
const MAX_RISE = 1.8;

/**
 * A run of stepping platforms along the route. On a ramp the ground climbs
 * faster than any sensible platform chain, so tops are pinned to `ground+rise`
 * and the step-up between platforms ends up being the ground's own gain — which
 * is what makes a ramp chain read as a staircase. On a bench (`level`) the tops
 * are held flat and the jump is purely horizontal.
 */
function chain(out: PlatformSpec[], o: ChainOptions): void {
  const sway = o.sway ?? 0;
  const x0 = o.x0 ?? 0;
  let firstTop = 0;
  for (let k = 0; k < o.count; k++) {
    const x = x0 + (k % 2 === 0 ? -sway : sway);
    const z = -(o.u0 + k * o.step);
    const ground = terrainHeight(x, z);
    let top = ground + o.rise;
    if (k === 0) firstTop = top;
    else if (o.level) top = Math.min(Math.max(firstTop, ground + MIN_RISE), ground + MAX_RISE);
    out.push({
      kind: o.kind,
      x,
      z,
      w: o.w,
      d: o.d,
      top,
      rise: top - ground,
      fromIndex: k === 0 ? -1 : out.length - 1,
      rails: o.rails,
    });
  }
}

/** A wind drift / ice ridge spanning the corridor: hop over it or go round. */
function ridge(out: PlatformSpec[], u: number, rise = 1.0, w = 26, d = 1.7): void {
  const z = -u;
  const ground = terrainHeight(0, z);
  out.push({
    kind: 'ridge',
    x: 0,
    z,
    w,
    d,
    top: ground + rise,
    rise,
    fromIndex: -1,
  });
}

/**
 * The authored course. Three segments, one per gap between checkpoints, each
 * with a ramp section (a climbing staircase of stepping platforms) and a bench
 * set-piece on the flat ground before the next checkpoint (level jumps, which
 * is where the real leaps live because the ground is not stealing the budget).
 *
 * Route benches — see heightfield.ts BENCH_U — are u in [30,110], [180,260],
 * [330,410], [480,610]; the ramps are the stretches in between.
 */
export function buildCourse(): CourseSegment[] {
  const segments: CourseSegment[] = [];

  /* ---- segment 0: the moraine, then the ice causeway ---- */
  {
    const p: PlatformSpec[] = [];
    // Ramp 108..182: boulders left by a glacier, climbing the grade.
    chain(p, { kind: 'stone', u0: 120, count: 5, step: 3.6, w: 2.4, d: 2.4, rise: 0.8, sway: 0.75 });
    // A drifted ice ridge across the gully. Small enough to hop onto.
    ridge(p, 141, 1.0);
    chain(p, { kind: 'ice', u0: 152, count: 3, step: 4.0, w: 2.9, d: 2.9, rise: 1.1, sway: 0.6 });
    // Bench 180..260: level blue-ice blocks with real gaps between them.
    chain(p, {
      kind: 'ice', u0: 187, count: 4, step: 4.7, w: 3.0, d: 3.0, rise: 1.35, level: true,
    });
    segments.push({ index: 0, name: 'The Moraine', platforms: p });
  }

  /* ---- segment 1: the timber stair, then the broken bridge ---- */
  {
    const p: PlatformSpec[] = [];
    // Ramp 258..332: an expedition ladder-and-deck staircase.
    chain(p, {
      kind: 'timber', u0: 268, count: 6, step: 4.2, w: 3.2, d: 3.0, rise: 1.3, sway: 0.5,
      rails: true,
    });
    ridge(p, 296, 1.05);
    // Bench 330..410: a rope bridge with its middle span gone. Narrow decks,
    // level tops, and the widest single leap in the game.
    chain(p, {
      kind: 'timber', u0: 336, count: 2, step: 8.0, w: 1.7, d: 6.0, rise: 1.5, level: true,
      rails: true,
    });
    chain(p, {
      kind: 'timber', u0: 350, count: 1, step: 0, w: 4.2, d: 4.0, rise: 1.5, rails: true,
    });
    // Shifted 1.5 downhill (was u0 356.5, step 4.6): the tail block used to
    // finish at u = 361.1, which put its far edge 0.5 m inside checkpoint 2's
    // staging band and dropped a timber/ice cluster right beside the gate.
    // `auditStagingClearance()` now guards this.
    chain(p, {
      kind: 'ice', u0: 355, count: 2, step: 4.2, w: 2.8, d: 2.8, rise: 1.3, level: true, sway: 0.5,
    });
    segments.push({ index: 1, name: 'The Broken Bridge', platforms: p });
  }

  /* ---- segment 2: wind-carved pillars, then the summit steps ---- */
  {
    const p: PlatformSpec[] = [];
    // Ramp 408..482, the steepest grade in the level (0.36).
    chain(p, {
      kind: 'pillar', u0: 418, count: 6, step: 3.8, w: 2.2, d: 2.2, rise: 1.0, sway: 0.4,
    });
    ridge(p, 448, 1.1);
    chain(p, {
      kind: 'pillar', u0: 458, count: 4, step: 3.7, w: 2.3, d: 2.3, rise: 1.0, sway: 0.4,
    });
    // Bench 480..610: the last flat run up to checkpoint 4.
    chain(p, {
      kind: 'ice', u0: 488, count: 3, step: 4.7, w: 3.0, d: 3.0, rise: 1.4, level: true,
    });
    segments.push({ index: 2, name: 'The Wind Pillars', platforms: p });
  }

  return segments;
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
  };
}

/** Edge-to-edge horizontal gap between two boxes, along the line of travel. */
function boxGap(a: PlatformSpec, b: PlatformSpec): number {
  const dx = Math.abs(b.x - a.x);
  const dz = Math.abs(b.z - a.z);
  const overlapX = Math.max(0, dx - (a.w + b.w) / 2);
  const overlapZ = Math.max(0, dz - (a.d + b.d) / 2);
  return Math.hypot(overlapX, overlapZ);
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
    seg.platforms.forEach((p, i) => {
      if (p.fromIndex < 0) {
        // Entered from the snow: only the step-up matters.
        out.push(auditJump(`seg${seg.index} snow -> ${p.kind} #${i}`, 0, p.rise));
        return;
      }
      const from = seg.platforms[p.fromIndex];
      out.push(
        auditJump(`seg${seg.index} ${from.kind} #${p.fromIndex} -> ${p.kind} #${i}`,
          boxGap(from, p), p.top - from.top),
      );
    });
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
  index: number;
  kind: PlatformKind;
  x: number;
  z: number;
  checkpoint: number;
  /** How far into the reserved band it reaches. */
  overlap: number;
}

/**
 * Traversal scenery must not stand in a checkpoint's staging area — the band
 * from just past the answer platforms back to just before the cairn. The
 * play-tester photographed a timber walkway apparently sitting beside the route
 * at a checkpoint; segment 1's tail used to finish 0.5 m inside checkpoint 2's
 * band, which is what put it there.
 */
export function auditStagingClearance(clear = 8): StagingConflict[] {
  const out: StagingConflict[] = [];
  for (const seg of buildCourse()) {
    seg.platforms.forEach((p, i) => {
      const pMin = p.z - p.d / 2;
      const pMax = p.z + p.d / 2;
      for (let cp = 0; cp < CHECKPOINT_COUNT; cp++) {
        const bandMin = answerZ(cp) - BARRIER_THICKNESS / 2 - clear;
        const bandMax = CHECKPOINT_Z[cp] + clear;
        const overlap = Math.min(pMax, bandMax) - Math.max(pMin, bandMin);
        if (overlap > 0) {
          out.push({
            segment: seg.index, index: i, kind: p.kind, x: p.x, z: p.z, checkpoint: cp, overlap,
          });
        }
      }
    });
  }
  return out;
}

/** Every traversal platform's lateral offset from the route centre. The course
 *  is meant to sit ON the walking line, not beside it. */
export function auditOnRoute(): { maxAbsX: number; worst: string } {
  let maxAbsX = 0;
  let worst = '';
  for (const seg of buildCourse()) {
    seg.platforms.forEach((p, i) => {
      const a = Math.abs(p.x) + p.w / 2;
      if (a > maxAbsX) {
        maxAbsX = a;
        worst = `seg${seg.index} ${p.kind} #${i}`;
      }
    });
  }
  return { maxAbsX, worst };
}
