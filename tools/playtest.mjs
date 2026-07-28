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

/**
 * Walk forward from a start offset and report how far past the gate we got.
 * `hold` presses a key for the whole run (used for the jump-assist case).
 */
async function walk(startX, startZ, seconds, pulseJump = false, sprint = true) {
  return page.evaluate(async (o) => {
    const g = window.__game;
    const THREE = g.THREE;
    const player = g.services.need('player');
    const terrain = g.services.need('terrain');

    // Physics does not need pixels. The engine draws through PostFXService every
    // step, and on the CPU rasterizer that is ~1 s per frame — which made a 9 s
    // walk take 9 minutes. Stubbing the draw leaves fixedUpdate (and therefore
    // all collision) completely untouched and runs thousands of times faster.
    const post = g.services.get('postfx');
    if (post && !post.__stubbed) {
      post.render = () => {};
      post.__stubbed = true;
    }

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

await browser.close();
server.kill();

console.log('');
if (errors.length) console.log(`page errors: ${errors.length}`);
if (bypasses > 0) {
  console.log(`FAIL: ${bypasses} bypass route(s) — the player can skip the quiz.`);
  process.exit(1);
}
if (!viaPad.stoodOnPad) {
  console.log('WARN: could not land on a plinth by walking+jumping into it.');
}
console.log('PASS: no bypass route found.');
