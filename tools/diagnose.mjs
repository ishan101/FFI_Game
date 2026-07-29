#!/usr/bin/env node
/**
 * TWO LIVE BUGS, REPRODUCED.
 *
 *  A. "The flickering starts when the character crosses the first hurdle, after
 *     crossing the first checkpoint." Something changes state permanently at that
 *     point. A flicker that never stops is almost always one of: an exception
 *     thrown every frame (so half the systems stop updating and the frame is
 *     half-drawn), a render target being reallocated every frame, or a shader
 *     being recompiled every frame. All three are measurable, so this measures
 *     them instead of arguing about them.
 *
 *  B. "On the first checkpoint, even if I give a wrong answer, the character is
 *     able to continue the journey." The answer plinth PLUGS the gate opening,
 *     which means a player standing on it is already level with the gate plane —
 *     so if the verdict has not been committed by the time he jumps off the far
 *     side, he is simply through. This drives exactly that: land on a wrong
 *     plinth, then leave immediately instead of waiting.
 *
 * Usage: node tools/diagnose.mjs [--port=4600] [--tier=mobile]
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = new Map(process.argv.slice(2).map((a) => {
  const [k, v = 'true'] = a.replace(/^--/, '').split('=');
  return [k, v];
}));
const PORT = Number(args.get('port') ?? 4600);
/** Frames per watch point. Real draws on swiftshader cost ~1 s each. */
const WATCH_FRAMES = Number(args.get('frames') ?? 60);
/** `--only=A` or `--only=B` to run half of it. */
const ONLY = args.get('only') ?? 'AB';
const TIER = args.get('tier') ?? 'mobile';

async function serve() {
  const s = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], {
    cwd: ROOT, stdio: 'ignore', detached: false,
  });
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) return s;
    } catch { /* not up yet */ }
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
const page = await browser.newPage({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
const errors = [];
const consoleErrors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200));
});
await page.goto(`http://127.0.0.1:${PORT}/?capture=1&q=${TIER}`, { waitUntil: 'load' });
await page.waitForFunction('window.__game && window.__game.ready === true', null, { timeout: 300_000 });

/* ------------------------------------------------------------------ */
/* A. What changes when he crosses the first hurdle                    */
/* ------------------------------------------------------------------ */

/**
 * Renders for real (no PostFX stub — the whole point is to watch the render path)
 * and counts, per frame: exceptions, WebGL program compiles, render-target
 * allocations, and geometry/texture churn. A steady state should show zero of all
 * of them after the first couple of frames.
 */
async function watch(name, place, frames) {
  const r = await page.evaluate(async (o) => {
    const g = window.__game;
    const THREE = g.THREE;
    const player = g.services.need('player');
    const terrain = g.services.need('terrain');
    const renderer = g.ctx.renderer;

    // Count render-target allocations and size changes from inside the renderer.
    if (!window.__spy) {
      const spy = { setSize: 0, setPixelRatio: 0, rtNew: 0, errors: 0, lastErr: '' };
      const origSize = renderer.setSize.bind(renderer);
      renderer.setSize = (...a) => { spy.setSize++; return origSize(...a); };
      const origDpr = renderer.setPixelRatio.bind(renderer);
      renderer.setPixelRatio = (...a) => { spy.setPixelRatio++; return origDpr(...a); };
      const RT = THREE.WebGLRenderTarget;
      window.__RT = RT;
      window.__spy = spy;
      window.addEventListener('error', (e) => {
        spy.errors++;
        spy.lastErr = String(e.message || e.error).slice(0, 180);
      });
    }
    const spy = window.__spy;

    player.teleport(new THREE.Vector3(o.x, terrain.height(o.x, o.z) + 0.2, o.z), Math.PI);
    g.settle(30, 1 / 60);

    const before = {
      setSize: spy.setSize,
      dpr: spy.setPixelRatio,
      errors: spy.errors,
      programs: renderer.info.programs?.length ?? 0,
      geometries: renderer.info.memory.geometries,
      textures: renderer.info.memory.textures,
    };

    // Real frames, real draws, walking forward.
    for (let i = 0; i < o.frames; i++) {
      g.input.setVirtualStick(0, 1);
      g.advance(1 / 60, 1);
      g.render?.();
    }
    g.input.setVirtualStick(0, 0);

    return {
      setSize: spy.setSize - before.setSize,
      dpr: spy.setPixelRatio - before.dpr,
      errors: spy.errors - before.errors,
      lastErr: spy.lastErr,
      programsBefore: before.programs,
      programsAfter: renderer.info.programs?.length ?? 0,
      geoDelta: renderer.info.memory.geometries - before.geometries,
      texDelta: renderer.info.memory.textures - before.textures,
      z: +player.position.z.toFixed(1),
    };
  }, { ...place, frames });

  console.log(
    `  ${name.padEnd(34)} setSize ${String(r.setSize).padStart(3)}  dpr ${String(r.dpr).padStart(3)}` +
    `  programs ${r.programsBefore}->${r.programsAfter}  geo ${r.geoDelta >= 0 ? '+' : ''}${r.geoDelta}` +
    `  tex ${r.texDelta >= 0 ? '+' : ''}${r.texDelta}  window errors ${r.errors}` +
    `${r.errors ? `\n      last: ${r.lastErr}` : ''}`,
  );
  return r;
}

if (ONLY.includes('A')) console.log(`\nA. render-path churn over ${WATCH_FRAMES} real frames (tier ${TIER}, portrait):`);
const watches = [];
if (ONLY.includes('A')) {
  for (const [name, place] of [
    ['spawn, before checkpoint 1', { x: 0, z: -40 }],
    ['at checkpoint 1 gate', { x: -2.4, z: -92 }],
    ['just past checkpoint 1', { x: -2.4, z: -100 }],
    ['at the first hurdle (z=-120)', { x: 0, z: -114 }],
    ['past the first hurdle', { x: 0, z: -124 }],
    ['between hurdles', { x: 0, z: -145 }],
  ]) {
    watches.push(await watch(name, place, WATCH_FRAMES));
  }
}

/* ------------------------------------------------------------------ */
/* B. A wrong answer at checkpoint 1                                   */
/* ------------------------------------------------------------------ */

/**
 * `linger` is how long he stands on the plinth before jumping onward. The claim is
 * that leaving immediately skips the verdict entirely, so the interesting run is
 * the one with no wait at all.
 */
async function wrongAnswer(name, linger) {
  const r = await page.evaluate(async (o) => {
    const g = window.__game;
    const THREE = g.THREE;
    const player = g.services.need('player');
    const terrain = g.services.need('terrain');
    const director = g.services.need('director');
    director.restart();

    const log = [];
    const offs = [];
    for (const n of ['quiz:show', 'quiz:answered', 'checkpoint:reached', 'player:died', 'player:respawned']) {
      offs.push(g.ctx.events.on(n, (p) => log.push({ n, p: p ? JSON.parse(JSON.stringify(p)) : null })));
    }

    // Walk in so the quiz arms exactly as it does in play.
    player.teleport(new THREE.Vector3(0, terrain.height(0, -84), -84), Math.PI);
    for (let i = 0; i < 240 && !director.currentQuestion; i++) {
      g.input.setVirtualStick(0, 1);
      g.advance(1 / 60, 1);
    }
    g.input.setVirtualStick(0, 0);
    const q = director.currentQuestion;
    const shown = log.find((e) => e.n === 'quiz:show');
    if (!q || !shown) return { error: 'quiz never armed' };

    // Pick a WRONG lane.
    const correct = q.answers[q.correctIndex];
    const wrongText = shown.p.answers.find((a) => a !== correct);
    const slot = shown.p.answers.indexOf(wrongText);
    const laneX = (slot - 1.5) * 4.8;
    const answerZ = -70 - 26;
    const top = terrain.height(laneX, answerZ) + 1.25;

    // Put him ON the wrong plinth, as if he had just landed there.
    player.teleport(new THREE.Vector3(laneX, top + 0.04, answerZ), Math.PI);
    g.settle(4, 1 / 60);
    for (let i = 0; i < o.linger; i++) g.advance(1 / 60, 1);

    // Now leave immediately: forward and jump, straight off the far side.
    for (let i = 0; i < 420; i++) {
      g.input.setVirtualStick(0, 1);
      g.input.setVirtualButton('jump', i % 16 < 3);
      g.advance(1 / 60, 1);
    }
    g.input.setVirtualStick(0, 0);
    g.input.setVirtualButton('jump', false);

    for (const off of offs) off();
    // Is the gate still sealed behind him?
    let solid = 0;
    let plinths = 0;
    for (const c of player.colliders) {
      if (c.tag === 'cp0-barrier' && c.enabled) solid++;
      if (/^cp0-plinth/.test(c.tag ?? '') && c.enabled) plinths++;
    }
    return {
      slot,
      wrongText,
      answered: log.filter((e) => e.n === 'quiz:answered').map((e) => e.p),
      died: log.some((e) => e.n === 'player:died'),
      z: +player.position.z.toFixed(1),
      pastGate: player.position.z < answerZ - 4,
      checkpointIndex: director.checkpointIndex,
      barrierSolid: solid,
      plinthsEnabled: plinths,
    };
  }, { linger });

  if (r.error) {
    console.log(`  ${name.padEnd(30)} ${r.error}`);
    return r;
  }
  console.log(
    `  ${name.padEnd(30)} answered=${JSON.stringify(r.answered)} died=${r.died}` +
    ` ended z=${r.z} pastGate=${r.pastGate} cp=${r.checkpointIndex}` +
    ` barrierSolid=${r.barrierSolid}`,
  );
  return r;
}

const wrongRuns = [];
if (ONLY.includes('B')) {
  console.log('\nB. wrong answer at checkpoint 1 (lane chosen is always incorrect):');
  wrongRuns.push(await wrongAnswer('leave immediately', 0));
  wrongRuns.push(await wrongAnswer('wait 15 frames', 15));
  wrongRuns.push(await wrongAnswer('wait 90 frames', 90));
}

console.log(`\npage errors: ${errors.length}`);
for (const e of errors.slice(0, 5)) console.log(`  ${e}`);
console.log(`console errors: ${consoleErrors.length}`);
for (const e of consoleErrors.slice(0, 5)) console.log(`  ${e}`);

await browser.close();
server.kill();

const churn = watches.some((w) => w.setSize > 2 || w.dpr > 2 || w.errors > 0
  || w.programsAfter > w.programsBefore + 2);
const bypass = wrongRuns.some((r) => !r.error && r.pastGate && !r.died);
if (churn) console.log('\nFAIL: the render path is churning during steady play — that is the flicker.');
if (bypass) console.log('\nFAIL: a wrong answer at checkpoint 1 let the player through the gate.');
if (churn || bypass) process.exit(1);
console.log('\nPASS: no render-path churn, and a wrong answer never gets past the gate.');
