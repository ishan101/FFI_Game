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
 *   4. THE FULL PLAYTHROUGH — nobody had ever verified the game is finishable.
 *      An autopilot drives the real bundle with the virtual stick and jump button
 *      from the cold-boot spawn to the summit: four checkpoints answered by
 *      landing on the correct plinth, all three traversal segments crossed at
 *      WALKING pace, the flagpole climbed and the flag hoisted. It asserts
 *      `flag:hoisted` and `game:completed` actually fire.
 *      The same run deliberately fails checkpoint 2 on the way and asserts the
 *      new respawn rule: the player must land just PAST checkpoint 1's gate (not
 *      before it), checkpoint 1 must stay open, and checkpoint 2 must re-arm with
 *      the correct answer in a different lane.
 *      The autopilot steers by projecting its desired world direction onto the
 *      CAMERA basis, exactly as a human reading the screen does, so a camera that
 *      rotates the movement basis at a checkpoint is not a way for this test to
 *      accidentally pass.
 *   5. THE AUTHORED-GEOMETRY AUDITS — the page is loaded with `debug=1`, so the
 *      director prints its seal/jump-budget/difficulty/respawn audits, and any
 *      `[director]` console error fails the run.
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
const CHECKPOINT_SPACING = 150;
const CP_Z = [0, 1, 2, 3].map((i) => CHECKPOINT_Z - i * CHECKPOINT_SPACING);
const ANSWER_OFFSET_Z = -26;
const GATE_Z = CHECKPOINT_Z + ANSWER_OFFSET_Z; // -96
const LANE_SPACING = 4.8;
const LANES = [0, 1, 2, 3].map((s) => (s - 1.5) * LANE_SPACING);
const PAD_RISE = 1.25;
const PAD_D = 3.0;
/** layout.ts RETRY_CLEAR_Z: how far past a cleared gate a wrong answer respawns. */
const RETRY_CLEAR_Z = 3.2;
const retryZ = (cp) => CP_Z[cp] + ANSWER_OFFSET_Z - PAD_D / 2 - RETRY_CLEAR_Z;
/** layout.ts POLE_X / POLE_Z. */
const POLE_X = 0;
const POLE_Z = -556;
/** Number of traversal bands the course authors. Literal on purpose: if the
 *  course changes shape this test should be re-read, not silently follow it. */
const EXPECTED_BANDS = 24;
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
/** `debug=1` makes the director print its authored-geometry audits. An audit
 *  console.error is a level-design bug and fails this run. */
const auditErrors = [];
const auditInfo = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  const t = m.text();
  if (!t.includes('[director]')) return;
  if (m.type() === 'error') auditErrors.push(t);
  else auditInfo.push(t);
});
await page.goto(`http://127.0.0.1:${PORT}/?capture=1&debug=1&q=${TIER}`, { waitUntil: 'load' });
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
    if (/-plug$|-stone$|-fill$/.test(g2.tag)) continue;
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

/* ------------------------------------------------------------------ */
/* 3. FULL PLAYTHROUGH — cold spawn to hoisted flag, with one failure */
/* ------------------------------------------------------------------ */

/**
 * Install the autopilot. It lives in the page so it can drive the fixed step
 * loop tightly; the node side only asks it to run N frames at a time and reads
 * back the event log, which keeps any single `evaluate` short.
 */
await page.evaluate((K) => {
  const g = window.__game;
  const THREE = g.THREE;
  const player = g.services.need('player');
  const terrain = g.services.need('terrain');
  const director = g.services.need('director');
  const input = g.input;

  const log = [];
  const record = (n, p) => {
    const e = {
      n,
      p: p === undefined ? null : JSON.parse(JSON.stringify(p)),
      frame: g.ctx.time.frame,
      z: +player.position.z.toFixed(2),
      x: +player.position.x.toFixed(2),
    };
    if (n === 'quiz:show') {
      // Which LANE the correct answer is in this time round. `arm()` sets the
      // active gate before it emits, so the authored question is available here.
      const q = director.currentQuestion;
      e.correctText = q ? q.answers[q.correctIndex] : null;
      e.correctSlot = q ? p.answers.indexOf(q.answers[q.correctIndex]) : -1;
    }
    log.push(e);
  };
  for (const n of ['quiz:show', 'quiz:answered', 'checkpoint:reached', 'player:died',
    'player:respawned', 'climb:started', 'flag:hoisting', 'flag:hoisted',
    'game:completed']) {
    g.ctx.events.on(n, (p) => record(n, p));
  }

  /* Obstacles, discovered from the colliders the runtime actually registered —
     the same source as the seal sweep, so the autopilot cannot be aiming at
     geometry that was never registered. */
  const walls = new Map();
  for (const c of player.colliders) {
    if (!c.tag || !/^seg\d+-/.test(c.tag)) continue;
    const base = c.tag.replace(/-plug$|-stone$|-fill$/, '');
    let w = walls.get(base);
    if (!w) walls.set(base, (w = { tag: base, zFace: -Infinity, zBack: Infinity, lanes: [] }));
    // `zApproach` includes the approach stone, because that is the first thing
    // the player has to jump ONTO — measuring the jump window from the wall alone
    // leaves him walking into the stone and never pressing the button.
    w.zApproach = Math.max(w.zApproach ?? -Infinity, c.max.z);
    if (/-plug$/.test(c.tag)) w.lanes.push((c.min.x + c.max.x) / 2);
    else if (!/-stone$/.test(c.tag)) {
      w.zFace = Math.max(w.zFace, c.max.z);
      w.zBack = Math.min(w.zBack, c.min.z);
    }
  }
  const obstacles = [...walls.values()]
    .map((w) => ({ ...w, lanes: w.lanes.length ? w.lanes : [0] }))
    .sort((a, b) => b.zFace - a.zFace);

  const fwd = new THREE.Vector3();
  const right = new THREE.Vector3();

  window.__pt = {
    log,
    obstacles,
    /** Checkpoint index to deliberately get WRONG, or -1. */
    wrongAt: -1,
    /** Lane the autopilot aimed at, per checkpoint attempt. */
    chose: [],

    /** One frame of "what would a player looking at this screen do". */
    drive(i) {
      const p = player.position;
      const st = player.state;
      const idle = () => {
        input.setVirtualStick(0, 0);
        input.setVirtualButton('jump', false);
      };
      // Cinematics and death own the character; hands off.
      if (st === 'climb' || st === 'hoist' || st === 'celebrate' || st === 'dead') return idle();

      let aimX = 0;
      let aimZ = p.z - 25;
      let jump = false;

      const q = director.currentQuestion;
      if (q) {
        let show = null;
        for (let k = log.length - 1; k >= 0; k--) if (log[k].n === 'quiz:show') { show = log[k]; break; }
        const cp = show ? show.p.checkpoint : 0;
        const correct = q.answers[q.correctIndex];
        const want = this.wrongAt === cp
          ? q.answers.find((a) => a !== correct)
          : correct;
        let slot = show ? show.p.answers.indexOf(want) : 0;
        if (slot < 0) slot = 0;
        this.chose[cp] = slot;
        const lane = (slot - 1.5) * K.LANE_SPACING;
        const az = K.CP_Z[cp] + K.ANSWER_OFFSET_Z;
        const top = terrain.height(lane, az) + K.PAD_RISE;
        // On the chosen plinth: stand still and let the commit timer run out.
        if (player.grounded && Math.abs(p.x - lane) < 1.9 && Math.abs(p.z - az) < 1.8 &&
            p.y > top - 0.3) {
          return idle();
        }
        const dz = p.z - (az + K.PAD_D / 2);
        aimX = lane;
        // Line up in the lane before committing to the approach.
        aimZ = Math.abs(p.x - lane) > 0.5 && dz < 8 ? p.z : az - 3;
        jump = player.grounded && dz < 6 && dz > -1.6 && Math.abs(p.x - lane) < 1.4;
      } else if (director.completed) {
        // The summit: walk into the ring at the foot of the pole.
        aimX = K.POLE_X;
        aimZ = K.POLE_Z;
      } else {
        let ob = null;
        for (const o of this.obstacles) {
          if (o.zBack < p.z + 0.05) { ob = o; break; }
        }
        if (ob) {
          let lane = ob.lanes[0];
          for (const l of ob.lanes) if (Math.abs(l - p.x) < Math.abs(lane - p.x)) lane = l;
          const dz = p.z - ob.zFace;
          aimX = lane;
          aimZ = Math.abs(p.x - lane) > 0.6 && dz < 7 ? p.z : ob.zBack - 5;
          jump = player.grounded && p.z - ob.zApproach < 2.4 && p.z - ob.zBack > -3;
        }
      }

      // Camera-relative basis, derived exactly as PlayerSystem derives it. This
      // is the honest way to drive: it is what the on-screen stick means.
      fwd.set(0, 0, -1).applyQuaternion(g.ctx.camera.quaternion);
      fwd.y = 0;
      if (fwd.lengthSq() < 1e-5) fwd.set(0, 0, -1);
      fwd.normalize();
      right.set(-fwd.z, 0, fwd.x);
      let dx = aimX - p.x;
      let dz = aimZ - p.z;
      const len = Math.hypot(dx, dz);
      if (len > 1e-4) { dx /= len; dz /= len; }
      input.setVirtualStick(dx * right.x + dz * right.z, dx * fwd.x + dz * fwd.z);
      // `jumpPressed` is edge-triggered, so mash: three frames down, eleven up.
      input.setVirtualButton('jump', jump && i % 14 < 3);
    },

    run(steps, stopOn) {
      const stop = new Set(stopOn || []);
      const start = log.length;
      let stopped = null;
      let bestZ = player.position.z;
      let stall = 0;
      let maxStall = 0;
      for (let i = 0; i < steps; i++) {
        this.drive(i);
        g.advance(1 / 60, 1);
        const p = player.position;
        if (p.z < bestZ - 0.02) { bestZ = p.z; stall = 0; } else stall++;
        if (stall > maxStall) maxStall = stall;
        for (let k = start; k < log.length; k++) if (stop.has(log[k].n)) stopped = log[k].n;
        if (stopped) break;
      }
      input.setVirtualStick(0, 0);
      input.setVirtualButton('jump', false);
      const p = player.position;
      return {
        z: +p.z.toFixed(2), x: +p.x.toFixed(2), y: +p.y.toFixed(2),
        state: player.state, grounded: player.grounded,
        checkpointIndex: director.checkpointIndex, deaths: director.deaths,
        completed: director.completed, armed: director.currentQuestion !== null,
        stopped, maxStall, events: log.slice(start),
      };
    },
  };
}, { LANE_SPACING, CP_Z, ANSWER_OFFSET_Z, PAD_RISE, PAD_D, POLE_X, POLE_Z });

/** Drive the autopilot until one of `stopOn` fires, or `maxFrames` elapse. */
async function play(stopOn, maxFrames, label) {
  const CHUNK = 600;
  let frames = 0;
  let last = null;
  const events = [];
  while (frames < maxFrames) {
    const r = await page.evaluate(
      ([n, s]) => window.__pt.run(n, s),
      [Math.min(CHUNK, maxFrames - frames), stopOn],
    );
    frames += CHUNK;
    last = r;
    events.push(...r.events);
    if (r.stopped) break;
  }
  console.log(
    `${label.padEnd(34)} ${(frames / 60).toFixed(1).padStart(6)}s  z=${String(last.z).padStart(8)}` +
    `  cp=${last.checkpointIndex}  deaths=${last.deaths}` +
    `  ${last.stopped ? `<- ${last.stopped}` : 'TIMED OUT'}`,
  );
  return { ...last, events, frames };
}

console.log('\nfull playthrough: autopilot drives the virtual stick + jump button from the spawn');
console.log('phase                              time         z  progress');

await page.evaluate(() => {
  window.__game.services.need('director').restart();
  window.__pt.log.length = 0;
  window.__pt.chose = [];
  window.__pt.wrongAt = 2;
});

const play0 = await play(['quiz:answered'], 4200, 'walk to checkpoint 1');
const play1 = await play(['quiz:answered'], 6000, 'segment 0 -> checkpoint 2');
/* Deliberate failure at checkpoint 2 (index 2), then the respawn assertion. */
const play2 = await play(['player:died'], 6000, 'segment 1 -> WRONG at cp 3');
const respawned = await play(['player:respawned'], 400, 'respawn after wrong answer');
const respawnZ = respawned.z;
const cp1Open = await page.evaluate(() => {
  const cols = window.__game.services.need('player').colliders;
  const barrier = cols.filter((c) => c.tag === 'cp1-barrier');
  const plinths = cols.filter((c) => c.tag === undefined || c.tag === null);
  return {
    barrierBoxes: barrier.length,
    barrierEnabled: barrier.filter((c) => c.enabled).length,
    plinthColliders: plinths.length,
  };
});
await page.evaluate(() => { window.__pt.wrongAt = -1; });
const play3 = await play(['quiz:answered'], 8000, 'retry segment 1 -> cp 3');
const play4 = await play(['quiz:answered'], 8000, 'segment 2 -> checkpoint 4');
const play5 = await play(['flag:hoisted'], 3000, 'summit: climb + hoist');

const allEvents = [
  ...play0.events, ...play1.events, ...play2.events, ...respawned.events,
  ...play3.events, ...play4.events, ...play5.events,
];
const answered = allEvents.filter((e) => e.n === 'quiz:answered');
const shows = allEvents.filter((e) => e.n === 'quiz:show');
const cp2Shows = shows.filter((e) => e.p.checkpoint === 2);

console.log('\nanswers committed by landing on a plinth:');
for (const a of answered) {
  console.log(
    `  cp${a.p.checkpoint + 1}  answerIndex=${a.p.answerIndex}  ` +
    `${a.p.correct ? 'CORRECT' : 'wrong (deliberate)'}  at z=${a.z} x=${a.x}`,
  );
}
console.log(
  `\nrespawn after failing checkpoint 3: z=${respawnZ} ` +
  `(want ~${retryZ(1).toFixed(1)}, gate plane ${(CP_Z[1] + ANSWER_OFFSET_Z).toFixed(1)}, ` +
  `old broken behaviour was ${(CP_Z[1] + 12).toFixed(1)})`,
);
console.log(
  `checkpoint 2's gate after the respawn: ${cp1Open.barrierBoxes} barrier boxes, ` +
  `${cp1Open.barrierEnabled} still solid (must be 0 — a cleared gate never re-seals)`,
);
console.log(
  `checkpoint 3 reshuffled on retry: correct answer in lane ` +
  `${cp2Shows.map((s) => 'ABCD'[s.correctSlot] ?? '?').join(' then ')}`,
);
const completedFired = allEvents.some((e) => e.n === 'game:completed');
const hoistedFired = allEvents.some((e) => e.n === 'flag:hoisted');
const climbFired = allEvents.some((e) => e.n === 'climb:started');
console.log(
  `\nfinale: climb:started=${climbFired} game:completed=${completedFired} ` +
  `flag:hoisted=${hoistedFired}; final state=${play5.state}`,
);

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
if (world.bands.length !== EXPECTED_BANDS) {
  console.log(
    `FAIL: ${world.bands.length} traversal bands registered colliders (expected ${EXPECTED_BANDS}).`,
  );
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

/* ---- the authored-geometry audits (debug=1) ---- */
if (auditErrors.length) {
  console.log(`FAIL: ${auditErrors.length} director audit error(s):`);
  for (const e of auditErrors.slice(0, 6)) console.log(`   ${e}`);
  fail++;
}

/* ---- the full playthrough ---- */
const correctAnswers = answered.filter((a) => a.p.correct).length;
if (correctAnswers !== 4) {
  console.log(`FAIL: only ${correctAnswers}/4 checkpoints were answered correctly by landing on a plinth.`);
  fail++;
}
if (answered.filter((a) => !a.p.correct).length !== 1) {
  console.log('FAIL: the deliberate wrong answer at checkpoint 3 did not resolve.');
  fail++;
}
if (play2.deaths !== 1) {
  console.log(`FAIL: expected exactly 1 death (the deliberate one), saw ${play2.deaths}.`);
  fail++;
}
/* The respawn must be PAST checkpoint 2's gate (uphill of the plinth plane) and
   not miles past it, and definitely not back on the approach side where the old
   code put it. */
const gate1Z = CP_Z[1] + ANSWER_OFFSET_Z;
if (!(respawnZ < gate1Z - PAD_D / 2)) {
  console.log(
    `FAIL: respawn z=${respawnZ} is NOT past checkpoint 2's gate plane ${gate1Z} — ` +
    'the player was sent back to re-answer a question he had already solved.',
  );
  fail++;
}
if (respawnZ > CP_Z[1] - 5) {
  console.log(`FAIL: respawn z=${respawnZ} is still before checkpoint 2's cairn (${CP_Z[1]}).`);
  fail++;
}
if (Math.abs(respawnZ - retryZ(1)) > 1.5) {
  console.log(`FAIL: respawn z=${respawnZ} is not at the authored retry point ${retryZ(1).toFixed(1)}.`);
  fail++;
}
if (cp1Open.barrierEnabled > 0) {
  console.log(`FAIL: ${cp1Open.barrierEnabled} collider(s) of checkpoint 2's cleared gate were re-sealed.`);
  fail++;
}
if (cp2Shows.length < 2) {
  console.log('FAIL: checkpoint 3 did not re-arm after the failure.');
  fail++;
} else if (cp2Shows[0].correctSlot === cp2Shows[1].correctSlot) {
  console.log('FAIL: checkpoint 3 did not reshuffle — the correct answer stayed in the same lane.');
  fail++;
}
if (!climbFired || !completedFired || !hoistedFired) {
  console.log(
    `FAIL: the game is not finishable — climb:started=${climbFired} ` +
    `game:completed=${completedFired} flag:hoisted=${hoistedFired}.`,
  );
  fail++;
}
if (play5.state !== 'celebrate') {
  console.log(`FAIL: the run did not end in the victory state (state=${play5.state}).`);
  fail++;
}

if (fail) process.exit(1);
console.log(
  'PASS: no bypass route at any checkpoint gate or traversal band, every obstacle is\n' +
  '      crossable at walking pace, the game is finishable end-to-end (4 correct\n' +
  '      answers, flagpole climbed, flag hoisted), and a wrong answer respawns just\n' +
  '      past the previous cleared gate.',
);
