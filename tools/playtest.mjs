#!/usr/bin/env node
/**
 * GAMEPLAY PLAYTEST — drives the REAL built game with REAL input.
 *
 * Written because agent self-reports and offline geometry audits both claimed the
 * checkpoint gate was sealed, while a human play-tester walked straight past it.
 * An offline audit of `barrierBoxes()` only proves the *authored boxes* tile the
 * corridor; it does NOT prove the runtime registers them as colliders, nor that
 * the capsule resolves against them. This drives the actual shipped bundle:
 * synthesise keydown events, advance the fixed-step loop, and see where the boy
 * ends up.
 *
 * WHAT IT ASSERTS
 *   1. CONTROL — walking on open snow actually moves the boy. If this fails every
 *      other "he didn't get through" result below is meaningless.
 *   2. CHECKPOINT GATES — 8 lateral offsets across the corridor and up the flanks
 *      cannot get past the answer plinths, and a plinth IS reachable by walking
 *      and jumping (or we have swapped a bypass bug for an unwinnable game).
 *   3. TRAVERSAL BANDS — the same two questions for every authored obstacle in the
 *      course, which is the defect the play-tester reported second: "I am able to
 *      cross by bypassing hurdles." The bands are DISCOVERED from the colliders
 *      the runtime actually registered (`player.colliders`), not from a list
 *      copied out of the source, so a band that fails to register at all shows up
 *      as a missing band rather than as a silent pass.
 *      a. collider sweep: 0.25 m steps across the whole corridor plus margin,
 *         comparing the real registered crest against the real terrain height in
 *         front of it. Any x where the crest is at or below the snow is a
 *         walkable lane.
 *      b. simulated motion: sprint into every band at 13 lateral offsets with the
 *         jump button never pressed, and assert nobody gets through.
 *      c. crossing: walk (no sprint — TouchControls has no sprint button) into
 *         each cluster mashing jump, and assert the player DOES get through.
 *
 * Usage: node tools/playtest.mjs [--tier=high] [--port=4200]
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = new Map(process.argv.slice(2).map((a) => {
  const [k, v = 'true'] = a.replace(/^--/, '').split('=');
  return [k, v];
}));
const PORT = Number(args.get('port') ?? 4200);
const TIER = args.get('tier') ?? 'high';

/* Layout constants, mirrored from src/game/layout.ts + heightfield.ts.
   Kept literal on purpose: if these drift from the source the test should FAIL
   loudly rather than silently follow the code it is meant to be checking. */
const CHECKPOINT_Z = -70;
const ANSWER_OFFSET_Z = -26;
const GATE_Z = CHECKPOINT_Z + ANSWER_OFFSET_Z; // -96
const LANE_SPACING = 4.8;
const LANES = [0, 1, 2, 3].map((s) => (s - 1.5) * LANE_SPACING);
const PAD_RISE = 1.25;
/** Walkable corridor half-width (CORRIDOR_FLAT) plus margin up the flanks. */
const SWEEP_HALF_X = 45;
/** Lateral offsets used for the motion tests. Covers the route line, the whole
 *  flat corridor and well past it into the wild terrain. */
const BAND_OFFSETS = [0, 5, -5, 11, -11, 17, -17, 24, -24, 31, -31, 38, -38];

async function serve() {
  const s = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], {
    cwd: ROOT, stdio: 'pipe',
  });
  s.stdout.on('data', () => {});
  s.stderr.on('data', () => {});
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) return s;
    } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  s.kill();
  throw new Error('preview did not start');
}

const server = await serve();
const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--use-gl=angle',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 640, height: 400 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(`http://127.0.0.1:${PORT}/?capture=1&q=${TIER}`, { waitUntil: 'load' });
await page.waitForFunction('window.__game && window.__game.ready === true', null, { timeout: 300_000 });

/** Physics does not need pixels. The engine draws through PostFXService every
 *  step, and on the CPU rasterizer that is ~1 s per frame — which made a 9 s walk
 *  take 9 minutes. Stubbing the draw leaves fixedUpdate (and therefore all
 *  collision) completely untouched and runs thousands of times faster. */
await page.evaluate(() => {
  const post = window.__game.services.get('postfx');
  if (post && !post.__stubbed) {
    post.render = () => {};
    post.__stubbed = true;
  }
});

/**
 * Walk forward from a start offset and report how far past the gate we got.
 * `pulseJump` re-presses the (edge-triggered) jump key the way a player mashing
 * the button would.
 */
async function walk(startX, startZ, seconds, pulseJump = false, sprint = true) {
  return page.evaluate(async (o) => {
    const g = window.__game;
    const THREE = g.THREE;
    const player = g.services.need('player');
    const terrain = g.services.need('terrain');

    player.teleport(new THREE.Vector3(o.startX, terrain.height(o.startX, o.startZ), o.startZ), Math.PI);
    // Settle so the camera rig swings behind him: "forward" is camera-relative.
    g.settle(30, 1 / 60);
    player.teleport(new THREE.Vector3(o.startX, terrain.height(o.startX, o.startZ), o.startZ), Math.PI);

    const press = (code) =>
      window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true }));
    const release = (code) =>
      window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true }));

    press('KeyW');
    // Sprinting is the most favourable case for a BYPASS, so bypass cases use it.
    // The reachability case deliberately walks: TouchControls has no sprint
    // button, so a phone player is capped at WALK_SPEED and the gate must be
    // clearable at that speed.
    if (o.sprint) press('ShiftLeft');

    let minZ = player.position.z;
    let stoodOnPad = false;
    let jumps = 0;
    let maxRise = 0;
    let maxTopDelta = -99;
    g.ctx.events.on('player:jump', () => { jumps++; });
    const steps = Math.round(o.seconds * 60);
    for (let i = 0; i < steps; i++) {
      // `jumpPressed` is EDGE-triggered, so a held key jumps exactly once. To
      // test whether a plinth is reachable at all we have to re-press, the way a
      // player mashing the button would.
      if (o.pulseJump) {
        if (i % 24 === 0) press('Space');
        else if (i % 24 === 4) release('Space');
      }
      g.advance(1 / 60, 1);
      const p = player.position;
      if (p.z < minZ) minZ = p.z;
      const gh = terrain.height(p.x, p.z);
      if (p.y - gh > maxRise) maxRise = p.y - gh;
      // How high he got relative to the plinth TOP he is trying to reach.
      const padTop = terrain.height(o.lanes[1], o.gateZ) + o.padRise;
      if (p.y - padTop > maxTopDelta) maxTopDelta = p.y - padTop;
      // Standing on a plinth: compare against the plinth's OWN top face, not
      // against the terrain under his feet. The bench undulates, so sampling the
      // ground where he happens to be standing mis-measures the pad by tens of
      // centimetres and the check silently never fires.
      if (player.grounded) {
        for (const lx of o.lanes) {
          const top = terrain.height(lx, o.gateZ) + o.padRise;
          if (Math.abs(p.x - lx) < 1.9 && Math.abs(p.z - o.gateZ) < 2.2 && p.y > top - 0.25) {
            stoodOnPad = true;
          }
        }
      }
    }
    release('KeyW');
    release('ShiftLeft');
    release('Space');

    return { minZ, endZ: player.position.z, endX: player.position.x, stoodOnPad,
             jumps, maxRise, maxTopDelta };
  }, { startX, startZ, seconds, pulseJump, sprint, gateZ: GATE_Z, lanes: LANES, padRise: PAD_RISE });
}

/* ------------------------------------------------------------------ */
/* 0. CONTROL — does walking work at all?                             */
/* ------------------------------------------------------------------ */

const control = await walk(0, -170, 4);
const controlDistance = -170 - control.minZ;
console.log(`control walk on open snow (z=-170, no obstacles): moved ${controlDistance.toFixed(1)} m\n`);

/* ------------------------------------------------------------------ */
/* 1. CHECKPOINT GATES                                                */
/* ------------------------------------------------------------------ */

/* Start well before the gate. Lane centres are +-7.2 / +-2.4, so x=0 and x=+-4.8
   are between plinths (solid ice), and the wide offsets test walking around. */
const CASES = [
  { name: 'centre (between B and C)', x: 0 },
  { name: 'between A and B', x: -4.8 },
  { name: 'just outside lane D', x: 11 },
  { name: 'mid-corridor right', x: 20 },
  { name: 'corridor edge right', x: 30 },
  { name: 'outside flat corridor', x: 45 },
  { name: 'far up the flank', x: 60 },
  { name: 'mid-corridor left', x: -25 },
];

console.log(`gate plane z = ${GATE_Z}   lanes x = ${LANES.join(', ')}\n`);
console.log('case                        startX   minZ    passed?  stoodOnPad');
let bypasses = 0;
for (const c of CASES) {
  const r = await walk(c.x, GATE_Z + 26, 9);
  // "Passed" = got more than 3 m beyond the gate plane (through the wall line).
  const passed = r.minZ < GATE_Z - 3;
  const bypass = passed && !r.stoodOnPad;
  if (bypass) bypasses++;
  console.log(
    `${c.name.padEnd(26)} ${String(c.x).padStart(6)}  ${r.minZ.toFixed(1).padStart(7)}` +
    `  ${(passed ? 'YES' : 'no').padStart(6)}   ${r.stoodOnPad ? 'yes' : 'no'}` +
    `${bypass ? '   <-- BYPASS' : ''}`,
  );
}

/* Sanity check the other direction: the gate must be PASSABLE via a plinth,
   or we have replaced a bypass bug with an unwinnable game. */
const viaPad = await walk(LANES[1], GATE_Z + 10, 12, true, false);
console.log(
  `\nreachability check (lane B, holding jump): minZ=${viaPad.minZ.toFixed(1)} ` +
  `stoodOnPad=${viaPad.stoodOnPad} jumps=${viaPad.jumps} ` +
  `maxRise=${viaPad.maxRise.toFixed(2)} maxAbovePadTop=${viaPad.maxTopDelta.toFixed(2)}`,
);

/* ------------------------------------------------------------------ */
/* 2. TRAVERSAL BANDS — discovered from the REGISTERED colliders      */
/* ------------------------------------------------------------------ */

const world = await page.evaluate(() => {
  const g = window.__game;
  const player = g.services.need('player');
  // TS `private` is erased at runtime, so this is the actual live array the
  // capsule is resolved against every fixed step.
  const cols = player.colliders;
  const groups = new Map();
  for (const c of cols) {
    if (!c.tag || !/^seg\d+-/.test(c.tag)) continue;
    let g2 = groups.get(c.tag);
    if (!g2) groups.set(c.tag, (g2 = { tag: c.tag, boxes: 0, z0: Infinity, z1: -Infinity }));
    g2.boxes++;
    g2.z0 = Math.min(g2.z0, c.min.z);
    g2.z1 = Math.max(g2.z1, c.max.z);
  }
  const bands = [];
  for (const g2 of groups.values()) {
    if (/-plug$|-stone$/.test(g2.tag)) continue;
    const plug = groups.get(`${g2.tag}-plug`);
    const crossings = [];
    if (plug) {
      for (const c of cols) if (c.tag === `${g2.tag}-plug`) crossings.push((c.min.x + c.max.x) / 2);
    } else {
      crossings.push(0);
    }
    bands.push({
      tag: g2.tag, boxes: g2.boxes, z0: g2.z0, z1: g2.z1,
      style: plug ? 'gate' : 'step', crossings: crossings.sort((a, b) => a - b),
    });
  }
  bands.sort((a, b) => b.z1 - a.z1);
  return { totalColliders: cols.length, bands };
});

console.log(
  `\n${world.totalColliders} colliders registered at runtime; ` +
  `${world.bands.length} traversal bands discovered from their tags`,
);

/* Put the world back in a neutral state before the traversal tests. The
   checkpoint phase above leaves cp0's quiz armed (the boy is standing on a
   plinth), and while a quiz is armed the camera rig frames the answer cluster —
   which ROTATES the movement basis, because "forward" is camera-relative. That
   once made the gate unreachable in the real game, and here it silently walked
   the boy backwards. Every run below therefore also records the movement basis
   and the test fails if it is ever not pointing down the route. */
await page.evaluate(() => window.__game.services.need('director').restart());

/** Sweep the real registered colliders across the corridor at a band's plane. */
const sweep = await page.evaluate((o) => {
  const g = window.__game;
  const player = g.services.need('player');
  const terrain = g.services.need('terrain');
  const cols = player.colliders;
  const out = [];
  for (const band of o.bands) {
    const zMid = (band.z0 + band.z1) / 2;
    // Where the player's feet are when the band stops him: one capsule radius
    // in front of the approach face.
    const frontZ = band.z1 + 0.32;
    let minClear = Infinity;
    let maxClear = -Infinity;
    let lineClear = 0;
    const open = [];
    let samples = 0;
    for (let x = -o.half; x <= o.half + 1e-9; x += o.step) {
      samples++;
      let crest = -Infinity;
      for (const c of cols) {
        if (!c.enabled) continue;
        if (x < c.min.x || x > c.max.x) continue;
        if (zMid < c.min.z || zMid > c.max.z) continue;
        if (c.max.y > crest) crest = c.max.y;
      }
      const ground = terrain.height(x, frontZ);
      const clear = crest - ground;
      if (!Number.isFinite(crest) || clear <= 0) {
        if (open.length < 8) open.push(+x.toFixed(2));
        continue;
      }
      if (clear < minClear) minClear = clear;
      if (clear > maxClear) maxClear = clear;
      if (Math.abs(x) <= 6 && clear > lineClear) lineClear = clear;
    }
    out.push({
      tag: band.tag, samples, open: open.length, openAt: open,
      minClear: Number.isFinite(minClear) ? minClear : 0,
      maxClear: Number.isFinite(maxClear) ? maxClear : 0,
      lineClear,
    });
  }
  return out;
}, { bands: world.bands, half: SWEEP_HALF_X, step: 0.25 });

console.log(
  `\ncollider sweep across +/-${SWEEP_HALF_X} m at every band plane, against the ` +
  `colliders the runtime actually registered\n(crest height above the snow the ` +
  `player is standing on in front of it — anything <= 0 is a walkable lane):`,
);
console.log('band                                 samples  walkable  minCrest  lineCrest');
let sweepOpen = 0;
for (const s of sweep) {
  sweepOpen += s.open;
  console.log(
    `${s.tag.padEnd(36)} ${String(s.samples).padStart(7)} ${String(s.open).padStart(9)}` +
    ` ${s.minClear.toFixed(2).padStart(9)} ${s.lineClear.toFixed(2).padStart(10)}` +
    `${s.open ? `  <-- WALKABLE at x=${s.openAt.join(',')}` : ''}`,
  );
}

/* ---- clusters: bands closer than this are one obstacle (a staircase) ---- */
const CLUSTER_GAP = 9;
const clusters = [];
for (const band of world.bands) {
  const last = clusters[clusters.length - 1];
  if (last && last.z0 - band.z1 < CLUSTER_GAP) {
    last.z0 = band.z0;
    last.bands.push(band);
  } else {
    clusters.push({ z1: band.z1, z0: band.z0, first: band, bands: [band] });
  }
}
console.log(`\n${clusters.length} obstacle clusters (bands within ${CLUSTER_GAP} m are one)`);

/**
 * Sprint at an obstacle from `fromZ` with the jump key NEVER pressed, at many
 * lateral offsets. `standOn` lifts the start onto a crest so an interior band of a
 * staircase is tested from the step before it rather than from behind step one.
 */
async function driveAt(zTarget, fromZ, offsets, standOn) {
  return page.evaluate(async (o) => {
    const g = window.__game;
    const THREE = g.THREE;
    const player = g.services.need('player');
    const terrain = g.services.need('terrain');
    const cols = player.colliders;
    const press = (code) =>
      window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true }));
    const release = (code) =>
      window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true }));
    const rows = [];
    for (const x of o.offsets) {
      let y = terrain.height(x, o.fromZ);
      if (o.standOn !== null) {
        // Highest registered collider top at this x in the crest plane.
        let crest = -Infinity;
        for (const c of cols) {
          if (!c.enabled) continue;
          if (x < c.min.x || x > c.max.x) continue;
          if (o.standOn < c.min.z || o.standOn > c.max.z) continue;
          if (c.max.y > crest) crest = c.max.y;
        }
        if (Number.isFinite(crest)) y = crest + 0.02;
      }
      player.teleport(new THREE.Vector3(x, y, o.fromZ), Math.PI);
      g.settle(24, 1 / 60);
      player.teleport(new THREE.Vector3(x, y, o.fromZ), Math.PI);
      // The movement basis, flattened, exactly as PlayerSystem derives it.
      const f = new THREE.Vector3(0, 0, -1).applyQuaternion(g.ctx.camera.quaternion);
      f.y = 0;
      f.normalize();
      press('KeyW');
      press('ShiftLeft');
      let minZ = player.position.z;
      for (let i = 0; i < o.steps; i++) {
        g.advance(1 / 60, 1);
        if (player.position.z < minZ) minZ = player.position.z;
      }
      release('KeyW');
      release('ShiftLeft');
      rows.push({ x, minZ, moved: o.fromZ - minZ, fwdZ: f.z, died: player.state === 'dead' });
    }
    return rows;
  }, { zTarget, fromZ, offsets, standOn: standOn ?? null, steps: 216 });
}

console.log('\nwalk-through test: sprint into every obstacle, jump key never pressed');
console.log('obstacle                             lanes  from     worst minZ  must stop by  through?');
let bandBypasses = 0;
let badBasis = 0;
let frozen = 0;
for (const c of clusters) {
  const rows = await driveAt(c.first.z1, c.first.z1 + 9, BAND_OFFSETS, null);
  report(c.first.tag, `${c.bands.length > 1 ? `+${c.bands.length - 1}` : ''}`, c.first, rows, c.first.z1 + 9);
  // Interior bands of a staircase: start ON the crest of the step before, which
  // is where a player who has cleared step one actually stands.
  for (let i = 1; i < c.bands.length; i++) {
    const prev = c.bands[i - 1];
    const band = c.bands[i];
    const crestZ = (prev.z0 + prev.z1) / 2;
    const inner = await driveAt(band.z1, crestZ, [0, 8, -8, 16, -16], crestZ);
    report(band.tag, ' (from crest)', band, inner, crestZ);
  }
}

function report(tag, suffix, band, rows, fromZ) {
  const through = rows.filter((r) => r.minZ < band.z0 - 1.5);
  bandBypasses += through.length;
  badBasis += rows.filter((r) => r.fwdZ > -0.5).length;
  frozen += rows.filter((r) => r.moved < 1).length;
  const worst = rows.reduce((a, b) => (b.minZ < a.minZ ? b : a), rows[0]);
  const minMoved = rows.reduce((a, b) => Math.min(a, b.moved), Infinity);
  console.log(
    `${(tag + suffix).padEnd(36)} ${String(rows.length).padStart(5)} ${fromZ.toFixed(1).padStart(7)}` +
    ` ${worst.minZ.toFixed(1).padStart(11)} ${(band.z0 - 1.5).toFixed(1).padStart(13)}  ` +
    `${through.length ? `${through.length} BYPASS` : `no (min advance ${minMoved.toFixed(1)} m)`}`,
  );
}

/* ---- and the other direction: every cluster must be CROSSABLE ---- */

console.log('\ncrossing test: WALK (no sprint, phone pace) into each cluster mashing jump');
console.log('cluster                                     from      minZ   must pass  crossed?');
let uncrossed = 0;
for (const c of clusters) {
  const x = c.bands[c.bands.length - 1].crossings[0] ?? 0;
  const r = await page.evaluate(async (o) => {
    const g = window.__game;
    const THREE = g.THREE;
    const player = g.services.need('player');
    const terrain = g.services.need('terrain');
    const press = (code) =>
      window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true }));
    const release = (code) =>
      window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true }));
    const z = o.z1 + 8;
    player.teleport(new THREE.Vector3(o.x, terrain.height(o.x, z), z), Math.PI);
    g.settle(24, 1 / 60);
    player.teleport(new THREE.Vector3(o.x, terrain.height(o.x, z), z), Math.PI);
    const f = new THREE.Vector3(0, 0, -1).applyQuaternion(g.ctx.camera.quaternion);
    f.y = 0;
    f.normalize();
    press('KeyW');
    let minZ = player.position.z;
    let jumps = 0;
    g.ctx.events.on('player:jump', () => { jumps++; });
    for (let i = 0; i < o.steps; i++) {
      if (i % 20 === 0) press('Space');
      else if (i % 20 === 4) release('Space');
      g.advance(1 / 60, 1);
      if (player.position.z < minZ) minZ = player.position.z;
    }
    release('KeyW');
    release('Space');
    return { minZ, jumps, from: z, fwdZ: f.z, died: player.state === 'dead' };
  }, { x, z1: c.z1, steps: 960 });
  const crossed = r.minZ < c.z0 - 1.5;
  if (!crossed || r.died) uncrossed++;
  if (r.fwdZ > -0.5) badBasis++;
  console.log(
    `${c.bands.map((b) => b.tag.replace(/^seg\d+-/, '')).join('+').slice(0, 42).padEnd(43)}` +
    ` ${r.from.toFixed(1).padStart(7)} ${r.minZ.toFixed(1).padStart(9)}` +
    ` ${(c.z0 - 1.5).toFixed(1).padStart(10)}  ` +
    `${crossed ? `yes (${r.jumps} jumps, x=${x})` : 'NO'}${r.died ? ' DIED' : ''}`,
  );
}

await browser.close();
server.kill();

/* ------------------------------------------------------------------ */

console.log('');
if (errors.length) {
  console.log(`page errors: ${errors.length}`);
  for (const e of errors.slice(0, 4)) console.log(`  ${e}`);
}

let fail = 0;
if (controlDistance < 15) {
  console.log(`FAIL: control walk only moved ${controlDistance.toFixed(1)} m — the harness is not driving the player.`);
  fail++;
}
if (bypasses > 0) {
  console.log(`FAIL: ${bypasses} checkpoint bypass route(s) — the player can skip the quiz.`);
  fail++;
}
if (!viaPad.stoodOnPad) {
  console.log('FAIL: could not land on a plinth by walking+jumping into it.');
  fail++;
}
if (world.bands.length < 21) {
  console.log(`FAIL: only ${world.bands.length} traversal bands registered colliders (expected 21).`);
  fail++;
}
if (sweepOpen > 0) {
  console.log(`FAIL: ${sweepOpen} walkable sample(s) past a traversal band — obstacles can be walked round.`);
  fail++;
}
if (bandBypasses > 0) {
  console.log(`FAIL: ${bandBypasses} lane(s) walked through a traversal band without jumping.`);
  fail++;
}
if (frozen > 0) {
  console.log(`FAIL: ${frozen} lane(s) never advanced — a walk-through result there proves nothing.`);
  fail++;
}
if (badBasis > 0) {
  console.log(`FAIL: ${badBasis} run(s) had the movement basis pointing away from the route.`);
  fail++;
}
if (uncrossed > 0) {
  console.log(`FAIL: ${uncrossed} obstacle cluster(s) could not be crossed by walking+jumping.`);
  fail++;
}
if (fail) process.exit(1);
console.log(
  'PASS: no bypass route at any checkpoint gate or traversal band, ' +
  'and every obstacle is crossable at walking pace.',
);
