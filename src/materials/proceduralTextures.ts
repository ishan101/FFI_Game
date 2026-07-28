/**
 * PROCEDURAL TEXTURES
 * ===================
 * Every texture in the environment is generated here, on the CPU, from the
 * seeded noise in core/noise.ts. Reasons:
 *
 *  - the bundle stays tiny (no image downloads, works offline, instant cold start)
 *  - the world is byte-identical across reloads, which the screenshot harness needs
 *  - the same noise that shapes the terrain shapes its texture, so drift patterns
 *    on the surface agree with drift patterns in the geometry
 *
 * All of these are *tileable*, because they are sampled by world position at
 * several scales at once. Tiling is achieved with the four-corner wrap blend:
 * for period P, blend f(x,y), f(x-P,y), f(x,y-P), f(x-P,y-P) with bilinear
 * weights. The seams cancel exactly; the cost is a slight loss of contrast in
 * the middle of the tile, which we win back by renormalising afterwards.
 */

import * as THREE from 'three';
import { Simplex, fbm2, mulberry32, saturate, smoothstep, worley2 } from '../core/noise';

/* ------------------------------------------------------------------ */
/* Field helpers                                                      */
/* ------------------------------------------------------------------ */

type Field2 = (x: number, y: number) => number;

/** Four-corner wrap blend — makes any 2D field exactly periodic with period P. */
function tileable(fn: Field2, x: number, y: number, p: number): number {
  const fx = x / p;
  const fy = y / p;
  const a = fn(x, y);
  const b = fn(x - p, y);
  const c = fn(x, y - p);
  const d = fn(x - p, y - p);
  return (
    a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy
  );
}

/** Rasterise a tileable field into a Float32Array and renormalise to 0..1. */
function bakeField(size: number, period: number, fn: Field2): Float32Array {
  const out = new Float32Array(size * size);
  let lo = Infinity;
  let hi = -Infinity;
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const v = tileable(fn, (i / size) * period, (j / size) * period, period);
      out[j * size + i] = v;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  const inv = hi > lo ? 1 / (hi - lo) : 1;
  for (let i = 0; i < out.length; i++) out[i] = (out[i] - lo) * inv;
  return out;
}

/** Wrapped fetch, so gradients are seamless across the tile boundary. */
function at(f: Float32Array, size: number, i: number, j: number): number {
  return f[((j + size) % size) * size + ((i + size) % size)];
}

/**
 * Central-difference gradient of a height field, packed to 0..1 bytes.
 * `strength` is in "height units per texel"; it is baked in so the shader only
 * has to scale by one artistic multiplier.
 */
function gradientTo(
  dst: Uint8Array,
  stride: number,
  offset: number,
  h: Float32Array,
  size: number,
  strength: number,
): void {
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const dx = (at(h, size, i + 1, j) - at(h, size, i - 1, j)) * 0.5 * strength;
      const dy = (at(h, size, i, j + 1) - at(h, size, i, j - 1)) * 0.5 * strength;
      const o = (j * size + i) * stride + offset;
      dst[o] = Math.max(0, Math.min(255, Math.round((dx * 0.5 + 0.5) * 255)));
      dst[o + 1] = Math.max(0, Math.min(255, Math.round((dy * 0.5 + 0.5) * 255)));
    }
  }
}

function byte(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255);
}

function makeTexture(data: Uint8Array, size: number, anisotropy: number, srgb = false): THREE.DataTexture {
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = anisotropy;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

/* ------------------------------------------------------------------ */
/* Snow surface detail                                                */
/* ------------------------------------------------------------------ */

/**
 * Multi-purpose snow detail texture, sampled at three different world scales by
 * the shader so one 256² texture provides everything from 3 mm grain to 20 m
 * drift banks.
 *
 *   R = surface height (drifted, lumpy)
 *   G = granular sparkle mask (worley cores — individual crystal clusters)
 *   B = gradient of R along x  (encoded)
 *   A = gradient of R along y  (encoded)
 */
export function makeSnowDetailTexture(size: number, anisotropy: number): THREE.DataTexture {
  const n = new Simplex(9081);
  const period = 6;

  const height = bakeField(size, period, (x, y) => {
    // Rounded lumps rather than fbm's fractal fuzz: snow is a settled granular
    // medium, its surface is made of overlapping soft mounds.
    const lumps = 1 - worley2(x * 1.7, y * 1.7, 31);
    const fine = fbm2(n, x * 5.5, y * 5.5, { octaves: 4, gain: 0.55 });
    const soft = fbm2(n, x * 1.3, y * 1.3, { octaves: 2 });
    return Math.pow(saturate(lumps), 1.4) * 0.55 + fine * 0.22 + soft * 0.42;
  });

  const grain = bakeField(size, period, (x, y) => {
    // Tight worley cores read as clumps of crystals catching the light.
    const w = worley2(x * 9.0, y * 9.0, 77);
    return Math.pow(1 - saturate(w * 1.6), 3.0);
  });

  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    data[i * 4] = byte(height[i]);
    data[i * 4 + 1] = byte(grain[i]);
  }
  // 3.2 is tuned so the encoded gradient uses most of the byte range at the
  // scales the shader actually samples; the shader still scales it artistically.
  gradientTo(data, 4, 2, height, size, size * 0.055);
  return makeTexture(data, size, anisotropy);
}

/**
 * Sastrugi: the wind-carved ripple/ridge structure that covers every exposed
 * snowfield above the treeline. Deliberately anisotropic — sharp crests running
 * *across* the wind, smeared streaks running *along* it. The shader samples this
 * in wind-aligned space, so the whole mountain shares one wind direction, which
 * is the detail that makes a snow surface read as real rather than as noise.
 *
 *   R = ripple height
 *   G = scour mask (where the wind has stripped down to hard, icy pack)
 *   B/A = gradient of R
 */
export function makeSastrugiTexture(size: number, anisotropy: number): THREE.DataTexture {
  const n = new Simplex(4413);
  const period = 4;

  const height = bakeField(size, period, (x, y) => {
    // 6:1 anisotropy: features stretched along x (which the shader aligns to the
    // wind), so ridges run across it.
    const sx = x * 0.55;
    const sy = y * 3.4;
    // Warp the ripple field along the wind so crests are curved, not straight.
    const w = fbm2(n, sx * 0.8, sy * 0.25, { octaves: 2 }) * 0.9;
    const ridge = 1 - Math.abs(fbm2(n, sx + w, sy, { octaves: 3, gain: 0.5 }));
    const chunk = fbm2(n, x * 1.1, y * 1.1, { octaves: 3 });
    return Math.pow(saturate(ridge), 2.6) * 0.8 + chunk * 0.3;
  });

  const scour = bakeField(size, period, (x, y) =>
    saturate(fbm2(n, x * 0.9 + 13, y * 2.2 - 5, { octaves: 3 }) * 1.6 + 0.5),
  );

  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    data[i * 4] = byte(height[i]);
    data[i * 4 + 1] = byte(scour[i]);
  }
  gradientTo(data, 4, 2, height, size, size * 0.045);
  return makeTexture(data, size, anisotropy);
}

/**
 * Glint facets. Each texel is a random unit vector: the orientation of one ice
 * crystal facet. The shader treats it as a micro-normal and tests whether it
 * bisects the eye and the sun — which is literally how snow sparkle works, and
 * is the single strongest "this is real snow" cue available.
 *
 * Kept small and low-frequency in texel terms (worley cells, not white noise) so
 * the sparkles have a believable *size* and survive mip filtering.
 */
export function makeGlintTexture(size: number): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      // Hash of the *cell* rather than the texel, so a facet covers several
      // texels and does not dissolve into noise under minification.
      const cx = Math.floor((i / size) * 26);
      const cy = Math.floor((j / size) * 26);
      let h = (cx * 374761393 + cy * 668265263) | 0;
      h = (h ^ (h >>> 13)) * 1274126177;
      const a = (((h >>> 8) & 0xffff) / 65535) * Math.PI * 2;
      const t = (((h >>> 20) & 0xfff) / 4095) * 0.85;
      // Facets tilt away from the surface normal by up to ~49°.
      const s = Math.sin(t);
      const o = (j * size + i) * 4;
      data[o] = byte(Math.cos(a) * s * 0.5 + 0.5);
      data[o + 1] = byte(Math.cos(t) * 0.5 + 0.5);
      data[o + 2] = byte(Math.sin(a) * s * 0.5 + 0.5);
      // Per-facet size/brightness jitter, so not every crystal flashes equally.
      data[o + 3] = byte(((h >>> 4) & 0xff) / 255);
    }
  }
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  // Mipmaps intentionally: at distance the facets average out and the sparkle
  // fades instead of aliasing into a shimmering mess.
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.colorSpace = THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

/* ------------------------------------------------------------------ */
/* Rock                                                              */
/* ------------------------------------------------------------------ */

/**
 * Stratified alpine rock: dark grey-brown gneiss with sedimentary banding and
 * fracture lines. Sampled triplanar, so the horizontal banding in the texture
 * becomes horizontal strata on vertical faces — the give-away detail of real
 * mountain rock.
 *
 * Returns albedo (RGB, sRGB) + a matching normal/roughness texture.
 */
export function makeRockTextures(
  size: number,
  anisotropy: number,
): { albedo: THREE.DataTexture; normal: THREE.DataTexture } {
  const n = new Simplex(6721);
  const period = 5;

  const strata = bakeField(size, period, (x, y) => {
    // Bedding planes, bent by a low-frequency warp so they are not ruler-straight.
    const warp = fbm2(n, x * 0.7, y * 0.7, { octaves: 3 }) * 0.55;
    const bands = Math.sin((y + warp) * Math.PI * 5.5) * 0.5 + 0.5;
    return Math.pow(bands, 1.6) * 0.7 + fbm2(n, x * 2.2, y * 2.2, { octaves: 4 }) * 0.5;
  });

  const cracks = bakeField(size, period, (x, y) => {
    // Worley *edges* (distance to the second-nearest boundary) read as fractures.
    const w = worley2(x * 2.6, y * 2.6, 19);
    return 1 - smoothstep(0.0, 0.13, w);
  });

  const grit = bakeField(size, period, (x, y) => fbm2(n, x * 9, y * 9, { octaves: 3 }));

  const albedoData = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  for (let i = 0; i < size * size; i++) {
    const s = strata[i];
    const c = cracks[i];
    const g = grit[i];
    // Two rock tones lerped by the strata mask, darkened in the fractures.
    const dark = 0.5 - c * 0.34;
    const r = (0.30 + s * 0.20) * dark + g * 0.05;
    const gg = (0.29 + s * 0.19) * dark + g * 0.05;
    const b = (0.30 + s * 0.185) * dark + g * 0.055;
    albedoData[i * 4] = byte(r);
    albedoData[i * 4 + 1] = byte(gg);
    albedoData[i * 4 + 2] = byte(b);
    // Alpha carries roughness: fractured rock is rougher, polished strata less so.
    albedoData[i * 4 + 3] = byte(0.68 + c * 0.22 + s * 0.08);
    // Relief: strata stand proud, cracks cut in.
    height[i] = s * 0.7 - c * 0.9 + g * 0.25;
  }

  const normalData = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) normalData[i * 4 + 2] = 255;
  gradientTo(normalData, 4, 0, height, size, size * 0.09);

  return {
    albedo: makeTexture(albedoData, size, anisotropy, true),
    normal: makeTexture(normalData, size, anisotropy),
  };
}

/* ------------------------------------------------------------------ */
/* Props                                                              */
/* ------------------------------------------------------------------ */

/** Weathered timber for route markers, ladders and buried expedition debris. */
export function makeWoodTexture(size: number, anisotropy: number): THREE.DataTexture {
  const n = new Simplex(2255);
  const period = 4;
  const rings = bakeField(size, period, (x, y) => {
    // Grain runs along y; the sine of a warped coordinate gives the growth rings.
    const warp = fbm2(n, x * 3.2, y * 0.6, { octaves: 3 }) * 0.4;
    return Math.sin((x + warp) * Math.PI * 9) * 0.5 + 0.5 + fbm2(n, x * 12, y * 3, { octaves: 2 }) * 0.35;
  });
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const v = rings[i];
    // Sun-bleached, frost-cracked pine: grey-brown, low saturation.
    data[i * 4] = byte(0.26 + v * 0.20);
    data[i * 4 + 1] = byte(0.20 + v * 0.16);
    data[i * 4 + 2] = byte(0.155 + v * 0.12);
    data[i * 4 + 3] = 255;
  }
  return makeTexture(data, size, anisotropy, true);
}

/**
 * Prayer-flag fabric strip (lungta). Five panels in the traditional order —
 * blue (sky), white (air), red (fire), green (water), yellow (earth) — printed
 * with faded block-text rows and worn thin at the edges by the wind.
 */
export function makePrayerFlagTexture(width = 512, height = 128): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const g = c.getContext('2d')!;
  const colors = ['#2f6fd0', '#f2f4f6', '#d0342b', '#2f9152', '#f0c024'];
  const panel = width / colors.length;

  for (let i = 0; i < colors.length; i++) {
    g.fillStyle = colors[i];
    g.fillRect(i * panel, 0, panel + 1, height);

    // Faded print rows. Deterministic: index-driven, no randomness.
    g.save();
    g.globalAlpha = 0.3;
    g.fillStyle = i === 1 ? '#334' : 'rgba(20,20,24,0.9)';
    for (let row = 0; row < 4; row++) {
      const y = 20 + row * 24;
      let x = i * panel + 10;
      while (x < (i + 1) * panel - 12) {
        const w = 5 + ((i * 7 + row * 3 + x) % 9);
        g.fillRect(x, y, w, 7);
        x += w + 5;
      }
    }
    g.restore();

    // Sun bleaching towards the trailing edge of each panel.
    const grad = g.createLinearGradient(i * panel, 0, (i + 1) * panel, 0);
    grad.addColorStop(0, 'rgba(255,255,255,0)');
    grad.addColorStop(1, 'rgba(255,255,255,0.28)');
    g.fillStyle = grad;
    g.fillRect(i * panel, 0, panel + 1, height);
  }

  // Frost/wear along the bottom hem.
  const hem = g.createLinearGradient(0, height * 0.72, 0, height);
  hem.addColorStop(0, 'rgba(255,255,255,0)');
  hem.addColorStop(1, 'rgba(230,238,248,0.55)');
  g.fillStyle = hem;
  g.fillRect(0, height * 0.72, width, height * 0.28);

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.anisotropy = 4;
  return t;
}

/** Snow-laden conifer foliage card: needle clusters with white loading on top. */
export function makePineFoliageTexture(size = 256): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, size, size);

  const rand = mulberry32(51721);
  const cx = size * 0.5;

  // Needle sprays fanning out from a central twig, drawn dark-to-light.
  for (let pass = 0; pass < 2; pass++) {
    const dark = pass === 0;
    g.strokeStyle = dark ? 'rgba(18,42,30,0.95)' : 'rgba(46,86,58,0.85)';
    for (let i = 0; i < 150; i++) {
      const t = rand();
      const y = size * (0.05 + t * 0.92);
      // The spray narrows towards the tip, like a real branchlet.
      const reach = (1 - Math.abs(t - 0.5) * 0.7) * size * 0.44;
      const dir = rand() < 0.5 ? -1 : 1;
      const len = reach * (0.35 + rand() * 0.65);
      g.lineWidth = dark ? 3.1 : 1.5;
      g.beginPath();
      g.moveTo(cx, y);
      g.lineTo(cx + dir * len, y + (rand() - 0.5) * size * 0.09 + size * 0.05);
      g.stroke();
    }
  }

  // Snow load: bright caps sitting on the upper side of the needle mass.
  g.fillStyle = 'rgba(244,249,255,0.94)';
  for (let i = 0; i < 90; i++) {
    const t = rand();
    const y = size * (0.06 + t * 0.9);
    const reach = (1 - Math.abs(t - 0.5) * 0.7) * size * 0.4;
    const x = cx + (rand() - 0.5) * 2 * reach;
    const r = size * (0.012 + rand() * 0.035);
    g.beginPath();
    g.ellipse(x, y - r * 0.5, r * 1.7, r, 0, 0, Math.PI * 2);
    g.fill();
  }

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.anisotropy = 4;
  return t;
}


