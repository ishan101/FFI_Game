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
import { Simplex, clamp, fbm2, lerp, mulberry32, saturate, smoothstep, worley2 } from '../core/noise';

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
/* Alpha-tested cards                                                 */
/* ------------------------------------------------------------------ */

/**
 * Finish an alpha-tested foliage/billboard card drawn on a canvas.
 *
 * WHY THIS EXISTS — ALPHA BLEEDING. A 2D canvas stores colour *premultiplied*, so
 * every fully transparent texel is (0,0,0,0): its colour is literally black. GPU
 * mipmap generation averages RGB and A independently and knows nothing about
 * coverage, so each mip level mixes the card's real colour with that black
 * background. A conifer card is ~70% background, so by mip 4-5 — which is what a
 * 2-4 pixel distant tree samples — the surviving colour has been dragged 3/4 of
 * the way to black. That is the "distant trees are black specks" defect, and no
 * amount of re-authoring the needle colour can fix it: the colour being sampled
 * at range is not the colour that was painted.
 *
 * Two corrections, both standard practice for alpha-tested vegetation:
 *
 *  1. COLOUR DILATION. Flood every transparent texel with the colour of its
 *     nearest opaque texel (breadth-first from the silhouette, so the whole
 *     background ends up carrying tree colour) while leaving alpha at zero. The
 *     mip chain then averages tree colour with tree colour, and a distant card
 *     resolves to the tree's mean tone instead of to black.
 *
 *  2. ALPHA DILATION. A ragged silhouette loses coverage under minification, so
 *     the alpha test starts rejecting the whole canopy and only the solid trunk
 *     column survives — the "broken vertical dashes". Growing a soft alpha skirt
 *     of a few texels means the reduced mips still carry enough coverage to pass.
 *
 * Returns a DataTexture rather than a CanvasTexture because the pixels have to be
 * rewritten before upload.
 */
export function bakeAlphaCard(
  g: CanvasRenderingContext2D,
  opts: { alphaGrow?: number; anisotropy?: number } = {},
): THREE.DataTexture {
  const w = g.canvas.width;
  const h = g.canvas.height;
  const src = g.getImageData(0, 0, w, h).data;
  const px = new Uint8Array(src.length);
  px.set(src);
  const n = w * h;

  // ---- 1. soft alpha skirt ------------------------------------------
  // Each pass adds one texel of coverage at 62% of its neighbour's alpha, so the
  // silhouette grows by well under 1% of the card while the *area* of non-zero
  // alpha (which is what a mip average measures) grows a lot.
  const grow = opts.alphaGrow ?? 2;
  const alpha = new Uint8Array(n);
  for (let i = 0; i < n; i++) alpha[i] = px[i * 4 + 3];
  for (let pass = 0; pass < grow; pass++) {
    const prev = alpha.slice();
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const k = y * w + x;
        if (prev[k] >= 250) continue;
        let m = 0;
        if (x > 0) m = Math.max(m, prev[k - 1]);
        if (x < w - 1) m = Math.max(m, prev[k + 1]);
        if (y > 0) m = Math.max(m, prev[k - w]);
        if (y < h - 1) m = Math.max(m, prev[k + w]);
        const v = Math.round(m * 0.62);
        if (v > prev[k]) alpha[k] = v;
      }
    }
  }

  // ---- 2. colour dilation -------------------------------------------
  // Seeded from the texels that were painted opaque enough to carry a colour, so
  // the growth above inherits colour too.
  const filled = new Uint8Array(n);
  let queue = new Int32Array(n);
  let qn = 0;
  for (let i = 0; i < n; i++) {
    if (src[i * 4 + 3] > 8) {
      filled[i] = 1;
      queue[qn++] = i;
    }
  }
  if (qn > 0) {
    while (qn > 0) {
      const next = new Int32Array(n);
      let nn = 0;
      for (let q = 0; q < qn; q++) {
        const k = queue[q];
        const x = k % w;
        const y = (k - x) / w;
        for (let d = 0; d < 4; d++) {
          const nx = x + (d === 0 ? -1 : d === 1 ? 1 : 0);
          const ny = y + (d === 2 ? -1 : d === 3 ? 1 : 0);
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const m = ny * w + nx;
          if (filled[m]) continue;
          filled[m] = 1;
          px[m * 4] = px[k * 4];
          px[m * 4 + 1] = px[k * 4 + 1];
          px[m * 4 + 2] = px[k * 4 + 2];
          next[nn++] = m;
        }
      }
      queue = next;
      qn = nn;
    }
  }

  for (let i = 0; i < n; i++) px[i * 4 + 3] = alpha[i];

  // ---- 3. row order -------------------------------------------------
  // A CanvasTexture has flipY = true, so v = 0 samples the BOTTOM canvas row —
  // which is what these cards are authored against (trunk at the bottom, crown at
  // the top). UNPACK_FLIP_Y_WEBGL is not dependable for raw pixel uploads, so the
  // flip is done here instead of asking the driver for it: row 0 of the buffer is
  // the last canvas row, and flipY stays false. Get this wrong and every tree in
  // the level renders upside down.
  const flipped = new Uint8Array(px.length);
  const rowBytes = w * 4;
  for (let y = 0; y < h; y++) {
    flipped.set(px.subarray((h - 1 - y) * rowBytes, (h - y) * rowBytes), y * rowBytes);
  }

  const t = new THREE.DataTexture(flipped, w, h, THREE.RGBAFormat);
  t.flipY = false;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = opts.anisotropy ?? 4;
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
/* Glacier ice                                                        */
/* ------------------------------------------------------------------ */

/**
 * Glacier ice for the gate walls.
 *
 * WHY THIS EXISTS. The traversal gate walls and the checkpoint rampart used a
 * flat `MeshStandardMaterial({ color: 0x9dc6de })` with no maps at all. A 4.4 m
 * wall of untextured pale blue has no scale cues in it whatsoever, and a
 * play-tester photographed one and reported that the character had "become very
 * small and the obstacle very large" — which is exactly what a featureless
 * surface does: with no grain to measure it against, the eye reads it as a much
 * bigger object much further away. Texture *is* the scale cue.
 *
 * The three features that make ice read as ice at 2-8 m:
 *   - shear planes: near-vertical bands of alternating clarity, the frozen record
 *     of the glacier folding. These give the wall a vertical grain.
 *   - bubble clouds: milky patches of trapped air, the reason glacier ice is
 *     white rather than clear.
 *   - fracture jointing: widely spaced, narrow, deep cracks.
 *
 * Tone is authored in sRGB (the albedo is flagged SRGBColorSpace). Sunlit
 * glacier ice measures 30-45% linear reflectance, i.e. sRGB 0.58-0.68 — dimmer
 * than the 90% snow around it, which is what makes it read as blue ice next to a
 * white cornice rather than as dirty snow.
 */
export function makeIceTextures(
  size: number,
  anisotropy: number,
): { albedo: THREE.DataTexture; normal: THREE.DataTexture } {
  const n = new Simplex(4409);
  const period = 4;

  // Shear planes. Frequency is deliberately anisotropic so the bands run up the
  // wall face rather than making a plaid.
  //
  // FREQUENCY AND WARP ARE BOTH UP, AND THE BANDS ARE SOFTER. At 3.1 bands per
  // period-4 tile on a 4.2 m wall tile, one band was ~34 cm wide and dead
  // straight — which is not glacier shear, it is planking, and a capture of a gate
  // wall showed exactly that: blue vertical stripes at regular spacing. 7.4 bands
  // with a warp comparable to a band's own width gives folded, interrupted planes
  // at ~14 cm, which reads as grain instead of as joinery.
  const shear = bakeField(size, period, (x, y) => {
    const warp = fbm2(n, x * 1.1, y * 0.8 + 9, { octaves: 3 }) * 1.1;
    const bands = Math.sin((x + warp) * Math.PI * 7.4) * 0.5 + 0.5;
    // Only part of the surface is banded at all; the rest is massive ice.
    const mask = saturate(fbm2(n, x * 0.5 - 4, y * 0.5 + 2, { octaves: 2 }) * 1.6 + 0.35);
    return bands * mask;
  });

  // Trapped-air clouds: large, soft, and only covering part of the surface, so
  // there are still panes of clear blue between them.
  const bubbles = bakeField(size, period, (x, y) =>
    saturate(fbm2(n, x * 1.5 + 3, y * 1.5 - 7, { octaves: 4 }) * 1.5 + 0.45),
  );

  // Jointing: worley edges, sparse and narrow (see makeRockTextures for why a
  // high cell count turns into a honeycomb instead of fractures).
  const joints = bakeField(size, period, (x, y) => {
    const w = worley2(x * 0.95 + 11, y * 0.95, 37);
    return 1 - smoothstep(0, 0.055, w);
  });

  const albedoData = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  for (let i = 0; i < size * size; i++) {
    const s = shear[i];
    const b = bubbles[i];
    const j = joints[i];
    // Clear ice is the darker, bluer end; bubble-rich ice is the pale end.
    const tone = 0.58 + b * 0.1 + s * 0.022;
    // Joints lose some sky but are not black holes — the same mistake the rock
    // texture documents at length.
    const shade = 1 - j * 0.22;
    const base = tone * shade;
    // Blue cast rises as the ice gets clearer: absorption is a path-length
    // effect, so it is strongest exactly where there are no bubbles to scatter
    // the light straight back out.
    const blue = 1 + (1 - b) * 0.085;
    albedoData[i * 4] = byte(base * (1 - (1 - b) * 0.075));
    albedoData[i * 4 + 1] = byte(base * (1 + (1 - b) * 0.012));
    albedoData[i * 4 + 2] = byte(base * blue);
    // Alpha carries roughness: bubble-rich ice is matte, clear ice is glassy.
    albedoData[i * 4 + 3] = byte(0.14 + b * 0.34 + j * 0.2);
    // Relief: shear planes stand proud where the ice is harder, joints cut in.
    height[i] = s * 0.5 + b * 0.45 - j * 0.5;
  }

  const normalData = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) normalData[i * 4 + 2] = 255;
  gradientTo(normalData, 4, 0, height, size, size * 0.075);

  return {
    albedo: makeTexture(albedoData, size, anisotropy, true),
    normal: makeTexture(normalData, size, anisotropy),
  };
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
    //
    // BAND COUNT. 5.5 bands over a period-5 field is 13.75 bands per texture
    // tile; at the 3.3 m tile the rock props use that is a 24 cm band, which does
    // not read as bedding at all — it reads as pebbly stipple, and stipple plus a
    // dark tone is what made the outcrops look like noise-covered holes. 3.2 gives
    // 8 bands per tile: ~40 cm on a boulder, ~1.6 m on a terrain wall, both of
    // which read unmistakably as strata.
    // WARP FREQUENCY IS THE WHOLE GAME HERE. One bed spans 2/3.2 = 0.625 units of
    // y. The original warp had amplitude 0.55 at frequency 0.7 — a displacement
    // of almost a whole bed, changing over the width of a bed — which does not
    // bend bedding, it shreds it into a brain-coral swirl. Warping at a *much*
    // lower frequency than one bed instead does what geology does:
    //
    //   dip     — a gentle tilt across x, so the beds are not dead level.
    //   stretch — a slow squeeze/spread along y, so bed THICKNESS varies down the
    //             sequence instead of every bed being identical (which is what
    //             made the first fixed version read as corrugated pipe).
    const dip = fbm2(n, x * 0.28 + 5, y * 0.05, { octaves: 2 }) * 0.3;
    const stretch = fbm2(n, x * 0.06, y * 0.22 - 3, { octaves: 2 }) * 0.42;
    const bands = Math.sin((y + dip + stretch) * Math.PI * 3.2) * 0.5 + 0.5;
    // Competence: only some beds are hard enough to stand proud of the face. The
    // rest weather back flush and read as tone rather than as relief.
    const competent = 0.3 + 0.7 * saturate(fbm2(n, x * 0.05, y * 0.75 + 11, { octaves: 2 }) * 1.7 + 0.5);
    return (
      Math.pow(bands, 1.6) * 0.82 * competent + fbm2(n, x * 1.8, y * 1.8, { octaves: 4 }) * 0.42
    );
  });

  const cracks = bakeField(size, period, (x, y) => {
    // Worley *edges* (distance to the second-nearest boundary) read as fractures.
    //
    // FREQUENCY. At x2.6 this was 13 cells across a tile with a wide (0.13) edge
    // band, which is not jointing — it is a honeycomb, and on a boulder it read
    // unmistakably as cobblestone or a golf ball. Real jointing is a handful of
    // widely spaced, narrow planes. x1.15 gives ~6 blocks per tile and the
    // narrower edge band keeps them as lines rather than gutters.
    const w = worley2(x * 1.15, y * 1.15, 19);
    return 1 - smoothstep(0.0, 0.07, w);
  });

  // Mineral speckle. Dropped from x9 to x5: at x9 this was a 7 cm feature on a
  // boulder, i.e. sub-pixel noise that only ever aliased.
  const grit = bakeField(size, period, (x, y) => fbm2(n, x * 5, y * 5, { octaves: 3 }));

  const albedoData = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  for (let i = 0; i < size * size; i++) {
    const s = strata[i];
    const c = cracks[i];
    const g = grit[i];
    // TONE. This is written in *sRGB* (the texture is flagged SRGBColorSpace and
    // decoded in hardware), so the numbers here are display values, not
    // reflectances. That distinction was the whole bug: the previous authoring
    // used 0.15..0.30, which reads as "15-30% grey" but decodes to 2-5% LINEAR
    // reflectance — an order of magnitude darker than any real stone, and no
    // amount of sunlight can make a 3% reflector look like anything but a hole
    // punched in the world.
    //
    // Sunlit alpine gneiss/schist is 15-25% linear reflectance. Encoded:
    //   linear 0.16 -> sRGB 0.44      linear 0.32 -> sRGB 0.60
    // The band below runs to the top of that and slightly past it: rock beside
    // 90%-albedo snow is competing with the brightest natural surface there is,
    // and half a stop of licence is what keeps it reading as stone rather than as
    // a silhouette. The two lithologies (pale quartz-rich bands vs darker
    // biotite-rich ones) are the strata lerp.
    const tone = 0.44 + s * 0.16;
    // Fractures are *shadowed*, not black: a joint 3 cm deep loses maybe a third
    // of its sky, and that is all. c * 0.34 as a multiply on an already-dark
    // value is what turned every crack into a black line.
    const shade = 1 - c * 0.26;
    // Mineral speckle, signed so it does not bias the mean brightness.
    const speck = (g - 0.5) * 0.055;
    const base = tone * shade + speck;
    // Faint warm cast. Himalayan gneiss is grey with an iron-stained warmth;
    // pushing it further reads as desert sandstone, which is worse than neutral.
    albedoData[i * 4] = byte(base * 1.035);
    albedoData[i * 4 + 1] = byte(base);
    albedoData[i * 4 + 2] = byte(base * 0.955);
    // Alpha carries roughness: fractured rock is rougher, polished strata less so.
    albedoData[i * 4 + 3] = byte(0.68 + c * 0.22 + s * 0.08);
    // Relief: strata stand proud, cracks cut in. Weighted so BEDDING dominates —
    // that is the read the whole texture exists to deliver, and previously the
    // crack field out-shouted it by a factor of more than one.
    // The crack field is a thin-line field: its *gradient* is an order of
    // magnitude steeper than the smooth bedding sine, so even at a weight of 0.6
    // it completely dominated the derived normal map and turned every rock into a
    // honeycomb of cobbles. It belongs in the albedo (where it reads as fracture
    // staining) and only barely in the relief.
    height[i] = s * 1.5 - c * 0.18 + g * 0.12;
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

/**
 * Weathered timber for route markers, ladders and buried expedition debris.
 *
 * `bleach` (0..1) lerps the palette from oiled/weathered brown towards the silver
 * grey of standing deadwood. It is a palette parameter rather than a material
 * colour multiply because a colour multiply can only ever make a texture darker:
 * the brown palette bottoms out around 5% linear reflectance, and a 5% reflector
 * seen as a 2 px pole at 200 m is a black dash on white snow no matter what the
 * light is doing. Sun-bleached, frost-shattered deadwood measures 18-25% linear,
 * and that is what `bleach = 1` delivers (measured mean 0.21 linear).
 */
export function makeWoodTexture(
  size: number,
  anisotropy: number,
  bleach = 0,
): THREE.DataTexture {
  const n = new Simplex(2255);
  const period = 4;
  const rings = bakeField(size, period, (x, y) => {
    // Grain runs along y; the sine of a warped coordinate gives the growth rings.
    const warp = fbm2(n, x * 3.2, y * 0.6, { octaves: 3 }) * 0.4;
    return Math.sin((x + warp) * Math.PI * 9) * 0.5 + 0.5 + fbm2(n, x * 12, y * 3, { octaves: 2 }) * 0.35;
  });
  const b = clamp(bleach, 0, 1);
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const v = rings[i];
    // Weathered pine: grey-brown, low saturation. Values are sRGB display values.
    // Bleached target is a near-neutral silver: the grain survives as tone, but the
    // mean lands at sRGB ~0.49 (linear ~0.21) instead of sRGB ~0.36 (linear ~0.075).
    data[i * 4] = byte(lerp(0.26, 0.42, b) + v * lerp(0.20, 0.14, b));
    data[i * 4 + 1] = byte(lerp(0.20, 0.425, b) + v * lerp(0.16, 0.14, b));
    data[i * 4 + 2] = byte(lerp(0.155, 0.43, b) + v * lerp(0.12, 0.13, b));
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
export function makePineFoliageTexture(size = 256): THREE.DataTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, size, size);

  const rand = mulberry32(51721);
  const cx = size * 0.5;

  // Needle sprays fanning out from a central twig, drawn dark-to-light.
  // These are sRGB display values: rgb(18,42,30) is 1-2% LINEAR reflectance,
  // i.e. darker than soot, and nothing can light a 1% reflector. Real snow-dusted
  // conifer needles measure ~6-12% linear, which is sRGB 0.28-0.38.
  for (let pass = 0; pass < 2; pass++) {
    const dark = pass === 0;
    g.strokeStyle = dark ? 'rgba(58,84,66,0.95)' : 'rgba(94,124,102,0.85)';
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

  // Needle sprays are 1.5-3 px strokes on a mostly empty card, so they are the
  // worst case for both alpha bleeding and coverage loss: see bakeAlphaCard.
  return bakeAlphaCard(g, { alphaGrow: 2 });
}


