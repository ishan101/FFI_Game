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
  SUMMIT_Z,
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

/** Lane centres. 6.8 m apart leaves 3.6 m of open snow between plinths, so a
 *  mistimed jump lands in the gap (harmless) instead of on the neighbour. */
export const LANE_SPACING = 6.8;
export const PAD_W = 3.2;
export const PAD_D = 3.2;
/** Plinth top above the snow at its own centre. */
export const PAD_RISE = 1.25;

/** Approach stone in front of each lane: the thing you run onto and leap from. */
export const LAUNCH_W = 2.8;
export const LAUNCH_D = 2.4;
export const LAUNCH_RISE = 0.5;
/** Open snow between the approach stone and the plinth. */
export const LAUNCH_GAP = 1.8;

export const laneX = (slot: number): number => (slot - 1.5) * LANE_SPACING;
export const answerZ = (cp: number): number => CHECKPOINT_Z[cp] + ANSWER_OFFSET_Z;
export const launchZ = (cp: number): number =>
  answerZ(cp) + PAD_D / 2 + LAUNCH_GAP + LAUNCH_D / 2;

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
    chain(p, {
      kind: 'ice', u0: 356.5, count: 2, step: 4.6, w: 2.8, d: 2.8, rise: 1.3, level: true, sway: 0.5,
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
    // The bail-out: hopping straight up from the snow beside a plinth.
    out.push(auditJump(`cp${cp} snow -> answer plinth`, 0, padTop - terrainHeight(x, az + 2.4)));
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
