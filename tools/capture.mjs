#!/usr/bin/env node
/**
 * Deterministic screenshot harness.
 *
 * Builds the game, serves it, then for every shot in shots.mjs: loads the page
 * in capture mode, runs the shot's setup against the live game context, advances
 * a fixed number of fixed-dt frames so temporal effects settle, and writes a PNG.
 *
 * Determinism matters: the critic loop compares frames across iterations, and
 * that is meaningless if the frames wobble on their own.
 *
 * Usage:
 *   node tools/capture.mjs                        # all shots, hd
 *   node tools/capture.mjs --shot=player-third-person
 *   node tools/capture.mjs --viewport=mobile --tier=mobile
 *   node tools/capture.mjs --out=.kiro/artifacts/screenshots/round-3
 *   node tools/capture.mjs --no-build              # reuse existing dist
 */

import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { SHOTS, VIEWPORTS } from './shots.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = new Map(
  process.argv.slice(2).map((a) => {
    const [k, v = 'true'] = a.replace(/^--/, '').split('=');
    return [k, v];
  }),
);

const VIEWPORT_NAME = args.get('viewport') ?? 'hd';
const VIEWPORT = VIEWPORTS[VIEWPORT_NAME];
if (!VIEWPORT) {
  console.error(`unknown viewport "${VIEWPORT_NAME}". options: ${Object.keys(VIEWPORTS).join(', ')}`);
  process.exit(1);
}
const TIER = args.get('tier') ?? 'ultra';
const OUT = path.resolve(ROOT, args.get('out') ?? '.kiro/artifacts/screenshots/latest');
const ONLY = args.get('shot');
const PORT = Number(args.get('port') ?? 4183);
const DO_BUILD = args.get('no-build') !== 'true';
/** Frames advanced before every shot, on top of any per-shot override. */
const BASE_SETTLE = Number(args.get('settle') ?? 40);

/* ------------------------------------------------------------------ */

function run(cmd, cmdArgs, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, cmdArgs, { cwd: ROOT, stdio: 'pipe', ...opts });
    let out = '';
    p.stdout?.on('data', (d) => (out += d));
    p.stderr?.on('data', (d) => (out += d));
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(out))));
  });
}

async function startServer() {
  const server = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], {
    cwd: ROOT,
    stdio: 'pipe',
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', (d) => process.stderr.write(`[preview] ${d}`));

  // Poll until the server answers rather than sleeping a fixed amount.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/`);
      if (res.ok) return server;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  server.kill();
  throw new Error('vite preview did not come up');
}

/* ------------------------------------------------------------------ */

async function main() {
  if (DO_BUILD) {
    process.stdout.write('building… ');
    await run('npx', ['vite', 'build']);
    process.stdout.write('ok\n');
  } else if (!existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    throw new Error('--no-build given but dist/ is missing');
  }

  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });

  const server = await startServer();
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--disable-frame-rate-limit',
      '--hide-scrollbars',
      '--mute-audio',
    ],
  });

  const shots = ONLY ? SHOTS.filter((s) => s.name === ONLY) : SHOTS;
  if (shots.length === 0) throw new Error(`no shot matched "${ONLY}"`);

  const report = [];

  for (const shot of shots) {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT.width, height: VIEWPORT.height },
      deviceScaleFactor: VIEWPORT.dpr,
      isMobile: VIEWPORT_NAME === 'mobile',
      hasTouch: VIEWPORT_NAME === 'mobile',
      reducedMotion: 'no-preference',
    });

    const consoleErrors = [];
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => consoleErrors.push(String(e)));

    const url = `http://127.0.0.1:${PORT}/?capture=1&q=${TIER}`;
    await page.goto(url, { waitUntil: 'load' });

    // Wait for the engine to finish generating the world. Surface the page's own
    // errors on failure — a bare "timeout" tells you nothing about the cause.
    try {
      await page.waitForFunction('window.__game && window.__game.ready === true', null, {
        timeout: 120_000,
      });
    } catch (err) {
      console.error(`\n✗ ${shot.name}: engine never reached ready state.`);
      if (consoleErrors.length) {
        console.error('  page errors:');
        for (const e of consoleErrors.slice(0, 6)) console.error(`    ${e}`);
      } else {
        console.error('  (no console errors captured — check that init() resolves)');
      }
      await page.close();
      await browser.close();
      server.kill();
      process.exit(1);
    }

    const settleFrames = shot.settleFrames ?? BASE_SETTLE;

    const stats = await page.evaluate(
      async ({ setup, settleFrames, baseSettle }) => {
        const g = window.__game;
        const THREE = g.THREE;
        // Prime one frame so every system has run init-to-first-update once.
        g.advance(1 / 60, 1);
        // eslint-disable-next-line no-new-func
        new Function('g', 'THREE', setup)(g, THREE);
        g.settle(Math.max(settleFrames, baseSettle), 1 / 60);
        return g.stats();
      },
      { setup: shot.setup, settleFrames, baseSettle: BASE_SETTLE },
    );

    // Read the WebGL backbuffer directly instead of going through the compositor.
    // Under swiftshader, page.screenshot() waits on a present that may never come;
    // toDataURL is synchronous against the preserved drawing buffer and is exactly
    // the pixels the renderer produced.
    const file = path.join(OUT, `${shot.name}.png`);
    const dataUrl = await page.evaluate(() => {
      const c = document.querySelector('#game');
      return c.toDataURL('image/png');
    });
    await writeFile(file, Buffer.from(dataUrl.split(',')[1], 'base64'));

    // Best-effort full-page grab so DOM UI (question banner, touch controls) can
    // also be reviewed. Non-fatal: the 3D readback above is the source of truth.
    if (shot.includeUI) {
      try {
        await page.screenshot({
          path: path.join(OUT, `${shot.name}--ui.png`),
          animations: 'disabled',
          timeout: 90_000,
        });
      } catch {
        console.warn(`  (ui screenshot unavailable for ${shot.name})`);
      }
    }

    report.push({
      shot: shot.name,
      intent: shot.intent,
      file: path.relative(ROOT, file),
      drawCalls: stats.calls,
      triangles: stats.triangles,
      programs: stats.programs,
      consoleErrors,
    });
    const warn = consoleErrors.length ? `  ⚠ ${consoleErrors.length} console error(s)` : '';
    console.log(
      `✓ ${shot.name.padEnd(22)} ${String(stats.calls).padStart(4)} calls  ` +
        `${String(Math.round(stats.triangles / 1000)).padStart(5)}k tris${warn}`,
    );
    await page.close();
  }

  await browser.close();
  server.kill();

  const meta = {
    generated: new Date().toISOString(),
    viewport: VIEWPORT_NAME,
    tier: TIER,
    shots: report,
  };
  await writeFile(path.join(OUT, 'report.json'), JSON.stringify(meta, null, 2));

  const errored = report.filter((r) => r.consoleErrors.length > 0);
  console.log(`\n${report.length} shot(s) → ${path.relative(ROOT, OUT)}`);
  if (errored.length) {
    console.log('\nConsole errors detected:');
    for (const e of errored) console.log(`  ${e.shot}: ${e.consoleErrors.slice(0, 3).join(' | ')}`);
    process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
