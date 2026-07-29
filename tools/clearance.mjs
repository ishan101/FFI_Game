#!/usr/bin/env node
/**
 * BODY CLEARANCE — "the character is still entering the obstacles."
 *
 * Twice now I have shipped decoration that occupies space the player can stand
 * in: crown rubble sitting above a step band's crest (which IS its landing
 * surface), and snow drift banked 0.6 m up the approach face of every wall with no
 * collider behind it. Both looked right in a screenshot of an empty obstacle and
 * both buried the boy to the hips the moment someone walked up to it. Neither the
 * seal audits nor the playtest could see them, because both of those reason about
 * COLLIDERS and this is a bug about MESHES.
 *
 * So this test reasons about meshes. It walks the player along the whole route at
 * several lateral offsets, lets him settle onto whatever he is standing on, then
 * casts a ray straight down from his chest height at his own footprint. If that
 * ray hits solid geometry ABOVE his feet, something is inside him — and the name
 * of the offending mesh is printed, which is the part that turns a bug report into
 * a fix.
 *
 * Additive decals (landing mats, breadcrumb ribbons, light columns, halos) are
 * skipped: they are meant to pass through him.
 *
 * Usage: node tools/clearance.mjs [--port=4500] [--tier=high] [--step=3]
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = new Map(process.argv.slice(2).map((a) => {
  const [k, v = 'true'] = a.replace(/^--/, '').split('=');
  return [k, v];
}));
const PORT = Number(args.get('port') ?? 4500);
const TIER = args.get('tier') ?? 'high';
/** Route sampling interval in metres. */
const STEP = Number(args.get('step') ?? 3);
/** Lateral offsets: the crossing line, the lanes, and out onto the flanks. */
const OFFSETS = [0, 1.6, -2.4, 3.4, -3.4, 6.6, -6.6, 8.4, -8.4, 13, -13];
/** How far above his feet a mesh has to reach before it counts as being in him.
 *  Generous: snow caps and crest lips legitimately sit within a few centimetres
 *  of the surface he stands on. */
const TOLERANCE = 0.28;
/** How far fore and aft to look for the walls of a pit, and how far above his feet
 *  they have to reach before being stood between them counts as being swallowed.
 *  0.75 m is just past the capsule; 0.8 m is waist height on a 1.42 m child. */
const PIT_REACH = 1.15;
const PIT_DEPTH = 0.8;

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
const page = await browser.newPage({ viewport: { width: 640, height: 400 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(`http://127.0.0.1:${PORT}/?capture=1&q=${TIER}`, { waitUntil: 'load' });
await page.waitForFunction('window.__game && window.__game.ready === true', null, { timeout: 300_000 });
await page.evaluate(() => {
  const fx = window.__game.services.get('postfx');
  if (fx) fx.render = () => {};
});

const report = await page.evaluate(async (o) => {
  const g = window.__game;
  const THREE = g.THREE;
  const player = g.services.need('player');
  const terrain = g.services.need('terrain');

  // Everything belonging to the boy himself, so his own jacket is not a hit.
  const own = new Set();
  player.object.traverse((n) => own.add(n));

  const ray = new THREE.Raycaster();
  ray.far = 1.45;
  const down = new THREE.Vector3(0, -1, 0);
  const from = new THREE.Vector3();

  /** Decals are supposed to pass through the player. */
  const isDecal = (m) => {
    const mat = m.material;
    if (!mat) return false;
    const one = Array.isArray(mat) ? mat[0] : mat;
    return !!one.transparent && one.depthWrite === false;
  };

  /**
   * WHERE TO SAMPLE. A uniform grid along the route does not work, and I proved
   * that by writing one first: the drift banks this test was built to catch are a
   * ~1 m strip against each wall face, and a grid stepping 4 m along z walks
   * straight over them. Sample AT the obstacles instead — every registered gameplay
   * collider contributes two places the player really stands: one capsule radius in
   * front of its approach face, and on top of it.
   */
  const groups = new Map();
  for (const c of player.colliders) {
    if (!c.tag) continue;
    // Skip the buried outer seal blocks: 1040 m tall and inside the massif.
    if (c.max.y - c.min.y > 30) continue;
    let e = groups.get(c.tag);
    if (!e) groups.set(c.tag, (e = { tag: c.tag, zFace: -Infinity, zMid: 0, n: 0 }));
    e.zFace = Math.max(e.zFace, c.max.z);
    e.zMid += (c.min.z + c.max.z) / 2;
    e.n++;
  }
  const spots = [];
  for (const e of groups.values()) {
    const zMid = e.zMid / e.n;
    for (const x of o.offsets) {
      // In front of the face, exactly where a player who walked into it stands.
      spots.push({ x, z: e.zFace + 0.33, tag: e.tag });
      // And on the crest, which for a step band is the landing surface.
      spots.push({ x, z: zMid, tag: e.tag });
    }
  }

  const hits = [];
  let samples = 0;
  {
    for (const spot of spots) {
      const x = spot.x;
      const z = spot.z;
      samples++;
      // Drop him in from just above, so he lands on the crest if he can reach it
      // and on the snow in front if he cannot.
      player.teleport(new THREE.Vector3(x, terrain.height(x, z) + 2.6, z), Math.PI);
      g.settle(26, 1 / 60);
      const p = player.position;
      // He may have slid off a ledge; only judge where he actually ended up.
      if (Math.abs(p.x - x) > 1.2 || Math.abs(p.z - z) > 1.2) continue;
      const feet = p.y;
      from.set(p.x, feet + 1.4, p.z);
      ray.set(from, down);
      /* ---- pits ----
       * The other half of "the character gets inside the obstacles" is not a mesh
       * clipping him, it is being STOOD IN A HOLE: solid ground rising above his
       * waist both in front of him and behind him, so the screen fills with wall
       * and he cannot see out. That is what the slot between two consecutive step
       * crests was, and what the gaps between the crevasse stones were.
       *
       * Only the ALONG-ROUTE direction is judged. Walls to the left and right are
       * the whole design of a gate opening — the player stands in a 3 m lane
       * between two ice pillars on purpose — but a wall fore AND aft means he has
       * fallen into something.
       */
      const solidAbove = (px, pz) => {
        let crest = -Infinity;
        for (const c of player.colliders) {
          if (!c.enabled) continue;
          if (c.max.y - c.min.y > 30) continue;
          if (px < c.min.x || px > c.max.x || pz < c.min.z || pz > c.max.z) continue;
          if (c.max.y > crest) crest = c.max.y;
        }
        return crest === -Infinity ? 0 : crest - feet;
      };
      const ahead = solidAbove(p.x, p.z - o.pitReach);
      const behind = solidAbove(p.x, p.z + o.pitReach);
      if (ahead > o.pitDepth && behind > o.pitDepth) {
        hits.push({
          x: +p.x.toFixed(1),
          z: +p.z.toFixed(1),
          above: +Math.min(ahead, behind).toFixed(2),
          mesh: `PIT: walls ${ahead.toFixed(2)} m ahead and ${behind.toFixed(2)} m behind`,
          tag: spot.tag,
        });
      }

      const found = ray.intersectObject(g.ctx.scene, true);
      for (const h of found) {
        if (own.has(h.object) || isDecal(h.object)) continue;
        const above = h.point.y - feet;
        if (above > o.tolerance) {
          hits.push({
            x: +p.x.toFixed(1),
            z: +p.z.toFixed(1),
            above: +above.toFixed(2),
            mesh: (h.object.name || h.object.type)
              + (h.object.parent?.name ? ` in ${h.object.parent.name}` : ''),
            tag: spot.tag,
          });
        }
        break;
      }
    }
  }
  return { samples, hits };
}, { step: STEP, offsets: OFFSETS, tolerance: TOLERANCE, pitReach: PIT_REACH, pitDepth: PIT_DEPTH });

console.log(`sampled ${report.samples} standing positions: in front of, and on top of, every registered gameplay collider group at ${OFFSETS.length} lateral offsets`);
console.log(`tolerance: geometry may reach ${TOLERANCE} m above his feet\n`);

if (report.hits.length === 0) {
  console.log('no geometry found inside the character at any sampled position.');
} else {
  // Group by mesh, which is what a fix is keyed off.
  const byMesh = new Map();
  for (const h of report.hits) {
    const k = h.mesh;
    let e = byMesh.get(k);
    if (!e) byMesh.set(k, (e = { mesh: k, n: 0, worst: 0, at: null }));
    e.n++;
    if (h.above > e.worst) {
      e.worst = h.above;
      e.at = h;
    }
  }
  console.log('mesh                                            hits   worst   at');
  for (const e of [...byMesh.values()].sort((a, b) => b.worst - a.worst)) {
    console.log(
      `${e.mesh.slice(0, 46).padEnd(47)} ${String(e.n).padStart(4)}` +
      ` ${e.worst.toFixed(2).padStart(7)}   x=${e.at.x} z=${e.at.z} (${e.at.tag})`,
    );
  }
}

/**
 * SECOND TEST: can the camera actually SEE him while he is standing on a crest?
 *
 * This is the other reading of "the character is entering the obstacles", and the
 * one the screenshots actually show: he is stood on top of a ledge, the chase boom
 * has settled in the dip behind that ledge, and the ledge's own near lip cuts him
 * off at the hip. He is not inside anything — he just looks it, and from the
 * player's side of the glass there is no difference.
 *
 * Stand him on every crest, let the rig settle with no input, and march from the
 * lens to five points up his body.
 */
const view = await page.evaluate(async (o) => {
  const g = window.__game;
  const THREE = g.THREE;
  const player = g.services.need('player');
  const terrain = g.services.need('terrain');

  const groups = new Map();
  for (const c of player.colliders) {
    if (!c.tag || c.max.y - c.min.y > 30) continue;
    if (/-fill$|-stone$/.test(c.tag)) continue;
    let e = groups.get(c.tag);
    if (!e) groups.set(c.tag, (e = { tag: c.tag, z: 0, n: 0, top: -Infinity }));
    e.z += (c.min.z + c.max.z) / 2;
    e.n++;
    if (Math.abs((c.min.x + c.max.x) / 2) < 3 && c.max.y > e.top) e.top = c.max.y;
  }

  // Two places per obstacle: ON its crest, and on the snow just PAST it — the
  // second is where the screenshots were taken from, with the crest he has just
  // cleared sitting between him and the lens.
  const stands = [];
  for (const e of groups.values()) {
    const z = e.z / e.n;
    if (!Number.isFinite(e.top)) continue;
    stands.push({ tag: e.tag, x: 0, y: e.top + 0.06, z, where: 'on the crest' });
    const past = z - 2.2;
    stands.push({ tag: e.tag, x: 0, y: terrain.height(0, past) + 0.3, z: past, where: 'just past it' });
  }

  const rows = [];
  for (const e of stands) {
    player.teleport(new THREE.Vector3(e.x, e.y, e.z), Math.PI);
    // Let the rig ease all the way in with no input at all.
    g.settle(90, 1 / 60);
    const cam = g.ctx.camera;
    const p = player.position;
    let blocked = 0;
    const heights = [0.15, 0.45, 0.75, 1.05, 1.35];
    for (const hy of heights) {
      let hit = false;
      for (let k = 1; k < 16 && !hit; k++) {
        const t = k / 16;
        const sx = cam.position.x + (p.x - cam.position.x) * t;
        const sy = cam.position.y + (p.y + hy - cam.position.y) * t;
        const sz = cam.position.z + (p.z - cam.position.z) * t;
        if (sy < terrain.height(sx, sz) - 0.1) hit = true;
        for (const c of player.colliders) {
          if (!c.enabled || c.max.y - c.min.y > 30) continue;
          if (Math.hypot(sx - p.x, sz - p.z) < 0.45) continue;
          if (sx > c.min.x && sx < c.max.x && sy > c.min.y && sy < c.max.y
            && sz > c.min.z && sz < c.max.z) { hit = true; break; }
        }
      }
      if (hit) blocked++;
    }
    if (blocked > 0 && !window.__dumped) {
      window.__dumped = true;
      // First failure only: what is actually in the way, and where is the lens?
      const detail = [];
      for (let k = 1; k < 16; k++) {
        const t = k / 16;
        const sx = cam.position.x + (p.x - cam.position.x) * t;
        const sy = cam.position.y + (p.y + 0.15 - cam.position.y) * t;
        const sz = cam.position.z + (p.z - cam.position.z) * t;
        if (Math.hypot(sx - p.x, sz - p.z) < 0.45) continue;
        if (sy < terrain.height(sx, sz) - 0.1) { detail.push(`t=${t.toFixed(2)} TERRAIN`); continue; }
        for (const c of player.colliders) {
          if (!c.enabled || c.max.y - c.min.y > 30) continue;
          if (sx > c.min.x && sx < c.max.x && sy > c.min.y && sy < c.max.y
            && sz > c.min.z && sz < c.max.z) {
            detail.push(`t=${t.toFixed(2)} ${c.tag} y=${sy.toFixed(2)} in [${c.min.y.toFixed(2)},${c.max.y.toFixed(2)}] z=${sz.toFixed(2)} in [${c.min.z.toFixed(2)},${c.max.z.toFixed(2)}]`);
            break;
          }
        }
      }
      rows.dump = {
        tag: e.tag,
        where: e.where,
        player: [+p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2)],
        cam: [+cam.position.x.toFixed(2), +cam.position.y.toFixed(2), +cam.position.z.toFixed(2)],
        boom: +cam.position.distanceTo(p).toFixed(2),
        detail: detail.slice(0, 6),
      };
    }
    if (blocked > 0) {
      rows.push({
        tag: `${e.tag} (${e.where})`,
        blocked,
        of: heights.length,
        camY: +(cam.position.y - p.y).toFixed(2),
      });
    }
  }
  return { rows, dump: rows.dump ?? null };
}, {});

if (view.dump) console.log(`\nfirst failure detail: ${JSON.stringify(view.dump, null, 1)}`);
const viewRows = view.rows;
console.log('\ncamera view of the character while he stands on each crest:');
if (viewRows.length === 0) {
  console.log('  every crest: his whole body is visible from the chase camera.');
} else {
  console.log('  crest                                    body samples hidden   lens above his feet');
  for (const r of viewRows) {
    console.log(`  ${r.tag.padEnd(40)} ${r.blocked}/${r.of} hidden          ${r.camY} m`);
  }
}

console.log(`\npage errors: ${errors.length}`);
await browser.close();
server.kill();

if (viewRows.length > 0) {
  console.log(`\nFAIL: on ${viewRows.length} crest(s) part of the character is hidden behind geometry from the chase camera.`);
  process.exit(1);
}

if (report.hits.length > 0) {
  console.log(`\nFAIL: ${report.hits.length} standing position(s) have geometry inside the character.`);
  process.exit(1);
}
console.log('\nPASS: nothing the player can stand on has decoration standing inside him.');
