#!/usr/bin/env node
/**
 * Verifies the production build in docs/ actually boots when served from a
 * SUBPATH (e.g. /FFI_Game/), which is how GitHub Pages project sites work.
 * An absolute-base build passes locally and 404s every asset on Pages, so this
 * check serves the bundle nested one directory deep on purpose.
 */
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const PREFIX = '/FFI_Game';
const PORT = 4199;

if (!existsSync(path.join(DOCS, 'index.html'))) {
  console.error('docs/index.html missing — run `npx vite build` first');
  process.exit(1);
}

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png',
};

const requested = [];
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let rel = url.pathname;
  if (!rel.startsWith(PREFIX)) {
    res.writeHead(404).end('outside prefix');
    requested.push([rel, 404]);
    return;
  }
  rel = rel.slice(PREFIX.length) || '/';
  if (rel === '/') rel = '/index.html';
  const file = path.join(DOCS, rel);
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    res.end(body);
    requested.push([rel, 200]);
  } catch {
    res.writeHead(404).end('not found');
    requested.push([rel, 404]);
  }
});
await new Promise((r) => server.listen(PORT, r));

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--use-gl=angle',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 900, height: 560 } });
const errors = [];
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
page.on('pageerror', (e) => errors.push(String(e)));

let ok = true;
try {
  await page.goto(`http://127.0.0.1:${PORT}${PREFIX}/?capture=1&q=high`, { waitUntil: 'load' });
  await page.waitForFunction('window.__game && window.__game.ready === true', null, { timeout: 300_000 });

  // Prove it renders actual geometry rather than an empty clear colour.
  const stats = await page.evaluate(() => {
    const g = window.__game;
    g.advance(1 / 60, 1);
    g.settle(20, 1 / 60);
    return g.stats();
  });
  const startVisible = await page.evaluate(
    () => !!document.querySelector('[data-start]') &&
      document.querySelector('[data-boot]')?.classList.contains('is-ready'),
  );

  console.log(`boot            : ok`);
  console.log(`draw calls      : ${stats.calls}`);
  console.log(`triangles       : ${stats.triangles.toLocaleString()}`);
  console.log(`start button    : ${startVisible ? 'ready' : 'NOT READY'}`);
  console.log(`console errors  : ${errors.length}`);
  if (stats.calls < 20) { console.error('FAIL: suspiciously few draw calls'); ok = false; }
  if (!startVisible) { console.error('FAIL: start button never became clickable'); ok = false; }
} catch (err) {
  ok = false;
  console.error('FAIL:', err.message);
}

const missing = requested.filter(([, code]) => code === 404);
if (missing.length) {
  ok = false;
  console.error('FAIL: 404s (base path is wrong for subpath hosting):');
  for (const [p] of missing.slice(0, 10)) console.error('   ' + p);
}
if (errors.length) for (const e of errors.slice(0, 5)) console.error('  err: ' + e);

await browser.close();
server.close();
console.log(ok ? '\nBUILD OK — safe to host from a subpath' : '\nBUILD BROKEN');
process.exit(ok ? 0 : 1);
