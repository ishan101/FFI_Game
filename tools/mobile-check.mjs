#!/usr/bin/env node
/**
 * MOBILE CHECK — "on mobile the character is just lost after checkpoint 1".
 *
 * The playtest harness runs in a 640x400 landscape window, so every camera bug
 * that only exists in a tall viewport has been invisible to it. A phone in
 * portrait is 412x915: aspect 0.45 against the desktop 1.6, and the question
 * banner owns a much bigger share of a tall frame.
 *
 * This drives the real bundle in a real portrait viewport with touch input and
 * measures, every frame, WHERE THE BOY IS ON SCREEN. It reports:
 *   - his normalised device coordinates (x, y in -1..1) and whether he is inside
 *     the frame at all,
 *   - whether he is inside the region the HUD covers (on screen but behind the
 *     question banner is just as lost, from the player's side of the glass),
 *   - the camera's boom length, pitch and aim lift, so a bad frame can be
 *     attributed rather than guessed at.
 *
 * Usage: node tools/mobile-check.mjs [--port=4400] [--tier=mobile]
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = new Map(process.argv.slice(2).map((a) => {
  const [k, v = 'true'] = a.replace(/^--/, '').split('=');
  return [k, v];
}));
const PORT = Number(args.get('port') ?? 4400);
const TIER = args.get('tier') ?? 'mobile';
/** Pixel 7-ish portrait, which is what the report came from. */
const VIEW = { width: 412, height: 915 };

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
const page = await browser.newPage({
  viewport: VIEW,
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
});
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(`http://127.0.0.1:${PORT}/?capture=1&q=${TIER}`, { waitUntil: 'load' });
await page.waitForFunction('window.__game && window.__game.ready === true', null, { timeout: 300_000 });
await page.evaluate(() => {
  const fx = window.__game.services.get('postfx');
  if (fx) fx.render = () => {};
});

console.log(`viewport ${VIEW.width}x${VIEW.height} (aspect ${(VIEW.width / VIEW.height).toFixed(2)}), tier ${TIER}`);

const layout = await page.evaluate(() => {
  const g = window.__game;
  const canvas = g.ctx.renderer.domElement;
  const r = canvas.getBoundingClientRect();
  // Every HUD panel that can hide the boy, in NDC.
  const panels = [];
  for (const el of document.querySelectorAll('[class*="hud"], [class*="banner"], [class*="touch"]')) {
    const b = el.getBoundingClientRect();
    if (b.width < 8 || b.height < 8) continue;
    panels.push({
      cls: el.className.toString().slice(0, 38),
      y1: 1 - (2 * (b.top - r.top)) / r.height,
      y0: 1 - (2 * (b.bottom - r.top)) / r.height,
      x0: (2 * (b.left - r.left)) / r.width - 1,
      x1: (2 * (b.right - r.left)) / r.width - 1,
    });
  }
  return { aspect: g.ctx.camera.aspect, fov: g.ctx.camera.fov, panels };
});
console.log(`camera aspect ${layout.aspect.toFixed(3)}, vertical fov ${layout.fov}`);
for (const p of layout.panels) {
  console.log(`  hud panel ${p.cls.padEnd(40)} ndc y ${p.y0.toFixed(2)}..${p.y1.toFixed(2)}`);
}

/**
 * Walk the boy forward from `z` for `frames` and report where he was on screen.
 * `armQuiz` waits for the question to come up first, which is the state the bug
 * report was taken in (the screenshot shows QUESTION 1 OF 4 · LIVE).
 */
async function probe(name, z, frames, armQuiz) {
  const r = await page.evaluate(async (o) => {
    const g = window.__game;
    const THREE = g.THREE;
    const player = g.services.need('player');
    const terrain = g.services.need('terrain');
    const input = g.input;
    g.services.need('director').restart();
    player.teleport(new THREE.Vector3(0, terrain.height(0, o.z), o.z), Math.PI);
    g.settle(30, 1 / 60);

    const v = new THREE.Vector3();
    const worst = { y: 2, x: 0, frame: -1 };
    let offScreen = 0;
    let behindHud = 0;
    const trail = [];
    for (let i = 0; i < o.frames; i++) {
      // Hold the virtual stick forward, exactly as a thumb does.
      input.setVirtualStick(0, 1);
      g.advance(1 / 60, 1);
      v.copy(player.position);
      v.y += 1.0;
      v.project(g.ctx.camera);
      const on = v.x > -1 && v.x < 1 && v.y > -1 && v.y < 1 && v.z < 1;
      if (!on) offScreen++;
      else if (v.y > o.hudY) behindHud++;
      if (v.y < worst.y) {
        worst.y = v.y;
        worst.x = v.x;
        worst.frame = i;
      }
      if (i % 60 === 0) {
        trail.push({
          i,
          z: +player.position.z.toFixed(1),
          ndcX: +v.x.toFixed(2),
          ndcY: +v.y.toFixed(2),
          on,
        });
      }
    }
    input.setVirtualStick(0, 0);
    const cam = g.ctx.camera;
    return {
      offScreen,
      behindHud,
      worst,
      trail,
      quiz: !!g.services.need('director').currentQuestion,
      camY: +cam.position.y.toFixed(2),
      playerY: +player.position.y.toFixed(2),
      boom: +cam.position.distanceTo(player.position).toFixed(2),
      pitchDeg: +((Math.asin(
        Math.max(-1, Math.min(1, (cam.position.y - (player.position.y + 1.15))
          / Math.max(0.01, cam.position.distanceTo(player.position)))),
      ) * 180) / Math.PI).toFixed(1),
      state: player.state,
    };
  }, { z, frames, hudY: armQuiz ? 0.45 : 0.8 });

  const verdict = r.offScreen > 0 ? `${r.offScreen} FRAMES OFF SCREEN`
    : r.behindHud > 0 ? `${r.behindHud} frames behind the HUD`
    : 'visible throughout';
  console.log(
    `\n${name}\n  boom ${r.boom} m, boom elevation ${r.pitchDeg} deg, quiz live: ${r.quiz}` +
    `, state ${r.state}\n  lowest on screen: ndcY ${r.worst.y.toFixed(2)} at frame ${r.worst.frame}` +
    `\n  ${verdict}`,
  );
  console.log(`  trail: ${r.trail.map((t) => `${t.i}:z=${t.z},ndc=(${t.ndcX},${t.ndcY})${t.on ? '' : ' OFF'}`).join('  ')}`);
  return r;
}

/**
 * "Lost" does not have to mean off screen. The camera always looks AT the boy, so
 * the two ways he can vanish while the rig is behaving are:
 *   - he is below the snow surface (walked or was pushed under the heightfield),
 *   - the line from the lens to him passes through the ground or through solid
 *     gameplay geometry, so he is behind the mountain from the camera's side.
 * This mashes the touch controls around a checkpoint and checks both, every frame.
 */
async function mash(name, z, frames) {
  const r = await page.evaluate(async (o) => {
    const g = window.__game;
    const THREE = g.THREE;
    const player = g.services.need('player');
    const terrain = g.services.need('terrain');
    const input = g.input;
    g.services.need('director').restart();
    player.teleport(new THREE.Vector3(0, terrain.height(0, o.z), o.z), Math.PI);
    g.settle(30, 1 / 60);

    const cam = g.ctx.camera;
    const v = new THREE.Vector3();
    let underSnow = 0;
    let worstUnder = 0;
    let occluded = 0;
    let insideWall = 0;
    let offScreen = 0;
    const offAt = [];
    let worstAt = null;
    for (let i = 0; i < o.frames; i++) {
      // A deterministic thumb: mostly forward, with lateral sweeps, jumps, and
      // drags on the look layer — which is what a player actually does when the
      // boy will not go where they want.
      const phase = i % 240;
      const sx = phase < 60 ? 0 : phase < 100 ? 1 : phase < 160 ? 0 : phase < 200 ? -1 : 0;
      input.setVirtualStick(sx, phase < 200 ? 1 : -1);
      input.setVirtualButton('jump', i % 37 < 4);
      // Look drags: sweep the pitch through its whole range and spin the yaw.
      input.lookX = Math.sin(i * 0.031) * 0.02;
      input.lookY = Math.sin(i * 0.017) * 0.03;
      g.advance(1 / 60, 1);

      const p = player.position;
      const ground = terrain.height(p.x, p.z);
      const under = ground - p.y;
      if (under > 0.35) {
        underSnow++;
        if (under > worstUnder) {
          worstUnder = under;
          worstAt = { x: +p.x.toFixed(1), z: +p.z.toFixed(1), under: +under.toFixed(2), frame: i };
        }
      }
      // Line-of-sight: march from the lens to his chest against the heightfield
      // AND against the solid gameplay colliders. The colliders matter most: a
      // checkpoint rampart is 4.8 m tall and spans the whole corridor, so a lens
      // that ends up inside one renders a wall of ice filling the screen with the
      // boy hidden behind it — which is indistinguishable, to the player, from
      // having lost the character.
      let hidden = false;
      let inWall = false;
      for (const c of player.colliders) {
        if (!c.enabled) continue;
        if (cam.position.x > c.min.x && cam.position.x < c.max.x
          && cam.position.y > c.min.y && cam.position.y < c.max.y
          && cam.position.z > c.min.z && cam.position.z < c.max.z) { inWall = true; break; }
      }
      // AIM AT THE FEET, not the chest. A play-tester's screenshots of the boy
      // "inside" an obstacle turned out to be the near lip of the ledge he was
      // standing on cutting him off at the hip: the boom had settled below crest
      // level behind him. Chest-height line of sight was clear in every one of
      // those frames, which is why the earlier version of this check passed them.
      for (let k = 1; k < 12 && !hidden; k++) {
        const t = k / 12;
        const sxp = cam.position.x + (p.x - cam.position.x) * t;
        const syp = cam.position.y + (p.y + 0.25 - cam.position.y) * t;
        const szp = cam.position.z + (p.z - cam.position.z) * t;
        if (syp < terrain.height(sxp, szp) - 0.15) hidden = true;
        for (const c of player.colliders) {
          if (!c.enabled) continue;
          // The boy's own capsule region is not an occluder.
          if (Math.hypot(sxp - p.x, szp - p.z) < 0.5) continue;
          if (sxp > c.min.x && sxp < c.max.x && syp > c.min.y && syp < c.max.y
            && szp > c.min.z && szp < c.max.z) { hidden = true; break; }
        }
      }
      if (inWall) insideWall++;
      if (hidden) occluded++;
      v.copy(p);
      v.y += 1;
      v.project(cam);
      // The death, climb and hoist shots deliberately take the camera off the
      // character — a death card is on screen at the same time. Only frames the
      // PLAYER is supposed to be in control of are judged.
      const owned = player.state === 'dead' || player.state === 'climb'
        || player.state === 'hoist' || player.state === 'celebrate'
        || g.services.get('cameraRig')?.cinematic === true;
      if (!owned && !(v.x > -1 && v.x < 1 && v.y > -1 && v.y < 1 && v.z < 1)) {
        offScreen++;
        if (offAt.length < 6) {
          offAt.push({ i, state: player.state, ndc: [+v.x.toFixed(2), +v.y.toFixed(2), +v.z.toFixed(2)] });
        }
      }
    }
    input.setVirtualStick(0, 0);
    input.setVirtualButton('jump', false);
    input.lookX = 0;
    input.lookY = 0;
    return { underSnow, worstUnder: +worstUnder.toFixed(2), worstAt, occluded, insideWall, offScreen, offAt, frames: o.frames };
  }, { z, frames });

  console.log(
    `\n${name} (${r.frames} frames of mashed touch input)\n` +
    `  frames with the boy under the snow : ${r.underSnow}` +
    `${r.worstAt ? ` (worst ${r.worstUnder} m at x=${r.worstAt.x} z=${r.worstAt.z})` : ''}\n` +
    `  frames with ground or a wall between lens and boy: ${r.occluded}\n` +
    `  frames with the LENS INSIDE solid geometry: ${r.insideWall}\n` +
    `  frames off screen                  : ${r.offScreen}` +
    `${r.offAt && r.offAt.length ? `\n  off-screen frames: ${r.offAt.map((a) => `#${a.i} ${a.state} ndc=${a.ndc.join(',')}`).join('; ')}` : ''}`,
  );
  return r;
}

/* The bug report's exact situation: checkpoint 1's question is up, and the player
   is walking towards the answer plinths. */
const results = [];
results.push(await probe('cold spawn, walking down the route', -40, 240, false));
results.push(await probe('approaching checkpoint 1 (quiz arms on the way)', -74, 480, true));
results.push(await probe('past checkpoint 1, into segment 0', -120, 480, false));
results.push(await probe('approaching checkpoint 2', -224, 480, true));

/* The objective marker: it is a DOM element driven from the render loop, so the
   only honest check is to read it back out of the document after some play. */
const marker = await page.evaluate(async () => {
  const g = window.__game;
  const THREE = g.THREE;
  const player = g.services.need('player');
  const terrain = g.services.need('terrain');
  g.services.need('director').restart();
  // Well off to one side of a checkpoint rampart: exactly where the world cues for
  // the openings are out of sight and the marker is the only thing left.
  player.teleport(new THREE.Vector3(-22, terrain.height(-22, -536), -536), Math.PI);
  g.settle(90, 1 / 60);
  const el = document.querySelector('.hud-objective');
  return {
    present: !!el,
    visible: !!el && el.classList.contains('is-visible'),
    edge: !!el && el.classList.contains('is-edge'),
    text: el ? (el.textContent || '').trim() : '',
    left: el ? el.style.left : '',
    top: el ? el.style.top : '',
  };
});
console.log(
  `\nobjective marker 22 m off-lane at a rampart: present=${marker.present}` +
  ` visible=${marker.visible} clampedToEdge=${marker.edge}\n  reads "${marker.text}" at (${marker.left}, ${marker.top})`,
);

const mashes = [];
mashes.push(await mash('checkpoint 1, quiz live', -74, 1800));
mashes.push(await mash('segment 0 obstacles', -112, 1800));
mashes.push(await mash('checkpoint 2 approach', -224, 1800));

const offScreen = results.reduce((a, r) => a + r.offScreen, 0)
  + mashes.reduce((a, r) => a + r.offScreen, 0);
const behindHud = results.reduce((a, r) => a + r.behindHud, 0);
const under = mashes.reduce((a, r) => a + r.underSnow, 0);
const occluded = mashes.reduce((a, r) => a + r.occluded, 0);
const insideWall = mashes.reduce((a, r) => a + r.insideWall, 0);

console.log(`\npage errors: ${errors.length}`);
for (const e of errors.slice(0, 4)) console.log(`  ${e}`);

await browser.close();
server.kill();

if (!marker.visible) {
  console.log('\nFAIL: the objective marker did not show while the player was off-lane at a rampart.');
  process.exit(1);
}
if (under > 0) {
  console.log(`\nFAIL: the character was under the snow surface for ${under} frame(s) — invisible, with the camera aimed at a point inside the mountain.`);
  process.exit(1);
}
if (insideWall > 0) {
  console.log(`\nFAIL: the lens was inside solid geometry for ${insideWall} frame(s) — the screen fills with the inside of a wall and the character is gone.`);
  process.exit(1);
}
if (occluded > 60) {
  console.log(`\nFAIL: the ground sat between the lens and the character for ${occluded} frame(s).`);
  process.exit(1);
}
if (offScreen > 0) {
  console.log(`\nFAIL: the character left the frame for ${offScreen} frame(s) in a portrait viewport.`);
  process.exit(1);
}
if (behindHud > 0) {
  console.log(`\nFAIL: the character spent ${behindHud} frame(s) behind the HUD, which is just as lost.`);
  process.exit(1);
}
console.log('\nPASS: the character stayed visible on a portrait phone viewport throughout.');
