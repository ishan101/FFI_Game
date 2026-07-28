#!/usr/bin/env node
/**
 * Dev utility: crop and magnify a region of a captured PNG so a small subject
 * (the boy's face, a boot) can actually be judged. No image library needed —
 * the crop is done on a canvas inside the same headless Chromium the capture
 * harness already depends on.
 *
 * Usage:
 *   node tools/crop.mjs --in=shot.png --out=face.png --x=600 --y=240 --w=120 --h=120 --scale=6
 */
import { chromium } from 'playwright';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const args = new Map(
  process.argv.slice(2).map((a) => {
    const [k, v = 'true'] = a.replace(/^--/, '').split('=');
    return [k, v];
  }),
);

const ROOT = path.resolve(import.meta.dirname, '..');
const IN = path.resolve(ROOT, args.get('in'));
const OUT = path.resolve(ROOT, args.get('out'));
const X = Number(args.get('x') ?? 0);
const Y = Number(args.get('y') ?? 0);
const W = Number(args.get('w') ?? 200);
const H = Number(args.get('h') ?? 200);
const SCALE = Number(args.get('scale') ?? 4);

const src = await readFile(IN);
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
const dataUrl = `data:image/png;base64,${src.toString('base64')}`;
const out = await page.evaluate(
  async ({ dataUrl, X, Y, W, H, SCALE }) => {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = W * SCALE;
    c.height = H * SCALE;
    const g = c.getContext('2d');
    g.imageSmoothingEnabled = false;
    g.drawImage(img, X, Y, W, H, 0, 0, W * SCALE, H * SCALE);
    return c.toDataURL('image/png');
  },
  { dataUrl, X, Y, W, H, SCALE },
);
await writeFile(OUT, Buffer.from(out.split(',')[1], 'base64'));
await browser.close();
console.log(`${path.relative(ROOT, OUT)}  ${W}x${H} @${SCALE}x`);
