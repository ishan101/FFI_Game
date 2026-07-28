#!/usr/bin/env node
/** Drops the player straight down onto each lane centre and reports what
 *  surface catches him. Isolates "is the lane opening actually open?" from
 *  "can he jump well enough?". */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 4211;
const GATE_Z = -96;
const LANES = [0, 1, 2, 3].map((s) => (s - 1.5) * 4.8);

const server = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'],
  { cwd: ROOT, stdio: 'pipe' });
server.stdout.on('data', () => {});
server.stderr.on('data', () => {});
for (let i = 0; i < 120; i++) {
  try { if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 250));
}

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--use-gl=angle',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 480, height: 320 } });
page.on('pageerror', (e) => console.error('PAGE ERROR', String(e)));
await page.goto(`http://127.0.0.1:${PORT}/?capture=1&q=mobile`, { waitUntil: 'load' });
await page.waitForFunction('window.__game && window.__game.ready === true', null, { timeout: 300_000 });

const out = await page.evaluate(({ gateZ, lanes }) => {
  const g = window.__game;
  const THREE = g.THREE;
  const post = g.services.get('postfx');
  if (post) post.render = () => {};
  const player = g.services.need('player');
  const terrain = g.services.need('terrain');
  const rows = [];

  const probe = (x, z, label) => {
    const ground = terrain.height(x, z);
    player.teleport(new THREE.Vector3(x, ground + 9, z), Math.PI);
    player.setControlEnabled(false);      // pure gravity drop, no input
    player.velocity.set(0, 0, 0);
    for (let i = 0; i < 180; i++) g.advance(1 / 60, 1);
    player.setControlEnabled(true);
    rows.push({
      label, x, z,
      ground: +ground.toFixed(2),
      landedY: +player.position.y.toFixed(2),
      aboveGround: +(player.position.y - ground).toFixed(2),
      grounded: player.grounded,
    });
  };

  for (let i = 0; i < lanes.length; i++) probe(lanes[i], gateZ, `lane ${'ABCD'[i]} centre`);
  // Between lanes should be the solid ice pillar (4.8 m above ground).
  probe((lanes[1] + lanes[2]) / 2, gateZ, 'between B and C');
  probe(20, gateZ, 'x=20 (open snow)');
  probe(0, gateZ + 26, 'approach, well before gate');

  // Every traversal band's authored crossing point, discovered from the
  // colliders the runtime registered rather than from a list in this file.
  const cols = player.colliders;
  const groups = new Map();
  for (const c of cols) {
    if (!c.tag || !/^seg\d+-/.test(c.tag)) continue;
    let e = groups.get(c.tag);
    if (!e) groups.set(c.tag, (e = { tag: c.tag, z0: Infinity, z1: -Infinity, xs: [] }));
    e.z0 = Math.min(e.z0, c.min.z);
    e.z1 = Math.max(e.z1, c.max.z);
    e.xs.push((c.min.x + c.max.x) / 2);
  }
  for (const e of [...groups.values()].sort((a, b) => b.z1 - a.z1)) {
    if (/-stone$/.test(e.tag)) continue;
    const plug = groups.get(`${e.tag}-plug`);
    if (/-plug$/.test(e.tag)) continue;
    const zMid = (e.z0 + e.z1) / 2;
    const xs = plug ? [...new Set(plug.xs.map((v) => +v.toFixed(2)))] : [0];
    for (const x of xs) probe(x, zMid, `${e.tag.replace(/^seg\d+-/, '')} @ x=${x}`);
  }
  return rows;
}, { gateZ: GATE_Z, lanes: LANES });

console.log('label                      x        z    ground  landedY  above  grounded');
for (const r of out) {
  console.log(
    `${r.label.padEnd(24)} ${String(r.x).padStart(6)} ${String(r.z).padStart(6)}` +
    ` ${String(r.ground).padStart(8)} ${String(r.landedY).padStart(8)}` +
    ` ${String(r.aboveGround).padStart(6)}  ${r.grounded}`,
  );
}
await browser.close();
server.kill();
