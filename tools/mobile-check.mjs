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
          // Is the rig even aiming at him? If the lens IS pointed at his chest and
          // he still projects off screen, the bug is in this measurement, not there.
          const fwd2 = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
          const toChest = p.clone().setY(p.y + 1).sub(cam.position).normalize();
          offAt.push({
            i,
            state: player.state,
            ndc: [+v.x.toFixed(2), +v.y.toFixed(2), +v.z.toFixed(2)],
            aimErrDeg: +((fwd2.angleTo(toChest) * 180) / Math.PI).toFixed(1),
            camAbove: +(cam.position.y - p.y).toFixed(2),
            dist: +cam.position.distanceTo(p).toFixed(2),
          });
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
    `${r.offAt && r.offAt.length ? `\n  off-screen frames: ${r.offAt.map((a) => `#${a.i} ${a.state} ndc=${a.ndc.join(',')} aimErr=${a.aimErrDeg}deg camAbove=${a.camAbove} dist=${a.dist}`).join('; ')}` : ''}`,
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

/**
 * FLICKER. A play-tester: "after a few seconds it starts flickering and the
 * flickering is not stopping. This is happening in this version only."
 *
 * The signature of a camera oscillating between two poses is a per-frame movement
 * vector that REVERSES: step one way, step back, over and over, while the
 * character himself is barely moving. That is what this measures — consecutive
 * lens movements whose directions oppose each other, with the boy nearly still, so
 * ordinary camera follow and player motion cannot be mistaken for it.
 */
async function flicker(name, x, z, armQuiz = false) {
  const r = await page.evaluate(async (o) => {
    const g = window.__game;
    const THREE = g.THREE;
    const player = g.services.need('player');
    const terrain = g.services.need('terrain');
    const input = g.input;
    const director = g.services.need('director');
    director.restart();
    if (o.armQuiz) {
      // Walk in until the question is up, then jump the player forward past the
      // plinths WITHOUT answering, which is the state the bug report was in.
      player.teleport(new THREE.Vector3(0, terrain.height(0, -84), -84), Math.PI);
      for (let i = 0; i < 300 && !director.currentQuestion; i++) {
        input.setVirtualStick(0, 1);
        g.advance(1 / 60, 1);
      }
      input.setVirtualStick(0, 0);
    }
    player.teleport(new THREE.Vector3(o.x, terrain.height(o.x, o.z) + 0.4, o.z), Math.PI);
    g.settle(40, 1 / 60);

    const cam = g.ctx.camera;
    const prev = cam.position.clone();
    const step = new THREE.Vector3();
    const lastStep = new THREE.Vector3();
    /* AND THE AIM. The first version of this test watched the lens POSITION only,
       and missed the bug completely for four rounds: the checkpoint framing and the
       on-screen guarantee both write the LOOK-AT point, not the position. The lens
       sits perfectly still while the picture whips between two directions — which is
       exactly what a rolling-shutter photo of the screen showed, two scenes banded
       into one frame. */
    const fwd = new THREE.Vector3();
    const prevFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
    let lastTurn = 0;
    let aimReversals = 0;
    let worstTurn = 0;
    let reversals = 0;
    let worst = 0;
    let sumMove = 0;
    let maxStep = 0;
    for (let i = 0; i < o.frames; i++) {
      // Stand still for the first half, then creep forward: the report says it
      // starts after a few seconds and does not stop, so both matter.
      // Stand still, then creep forward, then slide ALONG the wall — sliding is
      // what makes the geometry behind the lens change while the boy barely moves,
      // and that is when a pose chooser with no hysteresis starts hunting.
      const phase = i / o.frames;
      input.setVirtualStick(phase > 0.66 ? 0.5 : 0, phase < 0.33 ? 0 : phase < 0.66 ? 0.35 : 0);
      // A phone does not deliver 60 Hz. Alternating 30/15 Hz steps also exercise
      // every damp() in the rig at the frame times it actually sees.
      g.advance(i % 2 === 0 ? 1 / 30 : 1 / 15, 1);
      step.copy(cam.position).sub(prev);
      prev.copy(cam.position);
      const mag = step.length();
      if (mag > maxStep) maxStep = mag;
      sumMove += mag;
      if (i > 2 && mag > o.minStep && lastStep.length() > o.minStep) {
        // Opposing consecutive movements = the lens is being pulled two ways.
        const cos = step.dot(lastStep) / (mag * lastStep.length());
        if (cos < -0.5) {
          reversals++;
          if (mag > worst) worst = mag;
        }
      }
      lastStep.copy(step);

      // Angular step of the view direction, signed by which way it swung.
      fwd.set(0, 0, -1).applyQuaternion(cam.quaternion);
      const turn = fwd.angleTo(prevFwd);
      const sign = fwd.x - prevFwd.x + (fwd.y - prevFwd.y) >= 0 ? 1 : -1;
      const signed = turn * sign;
      if (i > 2 && turn > o.minTurn && Math.abs(lastTurn) > o.minTurn
        && Math.sign(signed) !== Math.sign(lastTurn)) {
        aimReversals++;
        if (turn > worstTurn) worstTurn = turn;
      }
      lastTurn = signed;
      prevFwd.copy(fwd);
    }
    input.setVirtualStick(0, 0);
    return {
      reversals,
      aimReversals,
      worstTurnDeg: +((worstTurn * 180) / Math.PI).toFixed(2),
      worst: +worst.toFixed(3),
      avgMove: +(sumMove / o.frames).toFixed(4),
      maxStep: +maxStep.toFixed(3),
      frames: o.frames,
    };
  }, { x, z, frames: 600, minStep: 0.05, minTurn: 0.004, armQuiz });

  console.log(
    `  ${name.padEnd(34)} reversals/${r.frames}:` +
    `  lens ${String(r.reversals).padStart(3)}  AIM ${String(r.aimReversals).padStart(4)}` +
    ` (worst swing ${r.worstTurnDeg.toFixed(2)} deg)  largest lens jump ${r.maxStep.toFixed(3)} m`,
  );
  return r;
}

/**
 * HOW BIG IS HE ON SCREEN? A play-tester: "on mobile the character looks very
 * small." three.js `fov` is the VERTICAL angle, so it is aspect-independent — which
 * means the boy subtends exactly the same fraction of a portrait phone's height as
 * of a 1600x900 monitor's, on a screen that is a fraction of the physical size and
 * held at arm's length. This measures the fraction so the fix can be aimed rather
 * than eyeballed: project his feet and the top of his head and report the span.
 */
const size = await page.evaluate(async () => {
  const g = window.__game;
  const THREE = g.THREE;
  const player = g.services.need('player');
  const terrain = g.services.need('terrain');
  g.services.need('director').restart();
  const out = [];
  for (const [name, z] of [['open snow', -40], ['on the route, walking', -60]]) {
    player.teleport(new THREE.Vector3(0, terrain.height(0, z), z), Math.PI);
    for (let i = 0; i < 90; i++) {
      g.input.setVirtualStick(0, name === 'open snow' ? 0 : 1);
      g.advance(1 / 60, 1);
    }
    g.input.setVirtualStick(0, 0);
    const feet = player.position.clone();
    const head = feet.clone();
    // Capsule height, from PlayerSystem.
    head.y += 1.42;
    feet.project(g.ctx.camera);
    head.project(g.ctx.camera);
    out.push({
      name,
      // NDC spans 2 units over the viewport height.
      pct: +((Math.abs(feet.y - head.y) / 2) * 100).toFixed(1),
      boom: +g.ctx.camera.position.distanceTo(player.position).toFixed(2),
      fov: g.ctx.camera.fov,
      aspect: +g.ctx.camera.aspect.toFixed(3),
    });
  }
  return out;
});
console.log('\ncharacter size on screen (portrait phone):');
for (const s of size) {
  console.log(`  ${s.name.padEnd(24)} ${s.pct}% of viewport height  (boom ${s.boom} m, fov ${s.fov}, aspect ${s.aspect})`);
}
const smallest = Math.min(...size.map((s) => s.pct));

/**
 * The adaptive-resolution governor, driven with synthetic frame times. Each scale
 * change reallocates the post stack and is plainly visible, so a governor that
 * hunts between two scales IS a flicker that never stops. The nastiest input is a
 * cost that sits right on the boundary — which is exactly where a phone running at
 * 45-55 fps lives.
 */
const governor = await page.evaluate(() => {
  const g = window.__game;
  const gov = g.governor;
  if (!gov) return null;
  const runs = [];
  for (const profile of [
    { name: 'steady 21 ms (just over budget)', ms: () => 21 },
    { name: 'steady 45 ms (a slow phone)', ms: () => 45 },
    { name: 'on the boundary, 17-24 ms', ms: (i) => 17 + (i % 7) },
    { name: 'noisy: mostly 14 ms, spikes to 60', ms: (i) => (i % 23 === 0 ? 60 : 14) },
  ]) {
    gov.scale = 1;
    let changes = 0;
    const seen = [];
    for (let i = 0; i < 3600; i++) {
      // Feed the measured cost back: a lower scale really does cost less.
      const cost = profile.ms(i) * (0.45 + 0.55 * gov.scale);
      if (gov.update(cost, 1 / 60)) {
        changes++;
        if (seen.length < 10) seen.push(+gov.scale.toFixed(2));
      }
    }
    runs.push({ name: profile.name, changes, scale: +gov.scale.toFixed(2), seen });
  }
  return runs;
});

if (governor) {
  console.log('\nresolution governor over 60 s of synthetic frames (each change is a visible reallocation):');
  for (const r of governor) {
    console.log(`  ${r.name.padEnd(36)} ${String(r.changes).padStart(3)} changes, settled at ${r.scale}  ${r.seen.join(' -> ')}`);
  }
}
const govChanges = governor ? Math.max(...governor.map((r) => r.changes)) : 0;

console.log('\ncamera stability (opposing lens movements = flicker):');
const flickers = [];
/* Right up against geometry, which is where the boom has to fight for a pose. */
flickers.push(await flicker('just past checkpoint 1 rampart', -2.4, -99));
/* THE CASE THE EARLIER VERSION OF THIS TEST MISSED. A play-tester photographed a
   frame containing two different camera poses at once — a phone's rolling shutter
   catching alternating frames — with the quiz banner LIVE and the objective marker
   already reading "JUMP UP", i.e. the question still armed while he stood well past
   the answer plinths. Checkpoint framing aims the lens BACK at those plinths, the
   on-screen guarantee then drags the aim forward onto the boy, and neither
   remembers what the other did, so they trade the pose every frame for ever. */
flickers.push(await flicker('quiz armed, 25 m past the pads', 0, -121, true));
flickers.push(await flicker('against the summit gate wall', 0, -486));
flickers.push(await flicker('on a step band crest', 0, -120));
flickers.push(await flicker('open snow (control)', 0, -60));
const reversals = flickers.reduce((a, r) => a + r.reversals + r.aimReversals, 0);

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
    left: el ? el.style.getPropertyValue('--obj-x') : '',
    top: el ? el.style.getPropertyValue('--obj-y') : '',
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

if (smallest < 15) {
  console.log(`\nFAIL: the character is only ${smallest}% of the frame height on a portrait phone.`);
  process.exit(1);
}
if (govChanges > 8) {
  console.log(`\nFAIL: the resolution governor changed scale up to ${govChanges} times in 60 s — that is a flickering screen.`);
  process.exit(1);
}
if (reversals > 12) {
  console.log(`\nFAIL: the camera reversed direction ${reversals} time(s) between consecutive frames — that is the flicker.`);
  process.exit(1);
}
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
