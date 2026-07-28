import * as THREE from 'three';
import { Simplex, fbm2, saturate, smoothstep, worley2 } from '../../core/noise';

/**
 * Every map the boy wears is generated on a canvas at load time — no external
 * assets. The generators all work the same way: build a float height field, then
 * derive a tangent-space normal map (Sobel) and a roughness map from it. Doing
 * it from a shared height field is what keeps the normal and the roughness
 * *correlated*, which is the difference between "fabric" and "noise".
 *
 * All tube UVs run u = around the limb, v = along it, so every pattern is
 * tileable in u.
 */

function makeCanvas(w: number, h: number): { c: HTMLCanvasElement; g: CanvasRenderingContext2D } {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (!g) throw new Error('[character] 2D canvas unavailable');
  return { c, g };
}

function finish(tex: THREE.Texture, aniso: number, srgb: boolean): THREE.Texture {
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = aniso;
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Sobel-derived tangent-space normal map. Wraps in u, clamps in v.
 *
 * The gradient is sampled at TWO scales. A single-texel Sobel only sees the
 * highest frequency in the field: a quilt baffle 200 texels wide changes by a
 * fraction of a percent between neighbouring texels, so it comes out of a naive
 * Sobel as a ~2 degree tilt — i.e. invisible. That is exactly why procedural
 * fabric reads as plastic: all the macro structure is there in the height field
 * and none of it survives into the normal map. The wide stencil recovers the
 * baffles, the seams and the knit stitches; the narrow one keeps the weave.
 */
function heightsToNormal(
  height: Float32Array,
  w: number,
  h: number,
  macroGain: number,
  microGain: number,
  aniso: number,
): THREE.Texture {
  const { c, g } = makeCanvas(w, h);
  const img = g.createImageData(w, h);
  const at = (x: number, y: number): number => {
    const xi = ((x % w) + w) % w;
    const yi = y < 0 ? 0 : y >= h ? h - 1 : y;
    return height[yi * w + xi];
  };
  /** Wide stencil, ~1.2% of the map: catches features tens of texels across. */
  const s = Math.max(2, Math.round(w * 0.012));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dxM = at(x + s, y) - at(x - s, y);
      const dyM = at(x, y + s) - at(x, y - s);
      const dx = at(x + 1, y) - at(x - 1, y);
      const dy = at(x, y + 1) - at(x, y - 1);
      let nx = -(dxM * macroGain + dx * microGain);
      let ny = -(dyM * macroGain + dy * microGain);
      const nz = 1;
      const l = Math.hypot(nx, ny, nz);
      nx /= l;
      ny /= l;
      const o = (y * w + x) * 4;
      img.data[o] = Math.round((nx * 0.5 + 0.5) * 255);
      img.data[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      img.data[o + 2] = Math.round((nz / l * 0.5 + 0.5) * 255);
      img.data[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return finish(new THREE.CanvasTexture(c), aniso, false);
}

function fieldToTexture(
  field: Float32Array,
  w: number,
  h: number,
  aniso: number,
): THREE.Texture {
  const { c, g } = makeCanvas(w, h);
  const img = g.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const v = Math.round(saturate(field[i]) * 255);
    img.data[i * 4] = v;
    img.data[i * 4 + 1] = v;
    img.data[i * 4 + 2] = v;
    img.data[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return finish(new THREE.CanvasTexture(c), aniso, false);
}

export interface SurfaceMaps {
  normalMap: THREE.Texture;
  roughnessMap: THREE.Texture;
  /** Optional colour detail (used for hair and the boot leather). */
  map?: THREE.Texture;
}

type Fields = { height: Float32Array; rough: Float32Array };

/** Quilted down-jacket baffles: puffed horizontal panels with stitch grooves. */
function quiltFields(w: number, h: number, seed: number, baffles: number): Fields {
  const n = new Simplex(seed);
  const height = new Float32Array(w * h);
  const rough = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const v = y / h;
    const t = (v * baffles) % 1;
    // Puffed panel: a squashed sine so the crest is broad and the seam is sharp.
    const puff = Math.pow(Math.sin(Math.PI * t), 0.55);
    // Stitch groove where two baffles meet.
    const groove = smoothstep(0.06, 0, Math.min(t, 1 - t));
    for (let x = 0; x < w; x++) {
      const u = x / w;
      // Weave: fine cross-hatch, plus a low-frequency wrinkle field.
      const weave =
        0.06 * Math.sin(u * Math.PI * 2 * 160) * Math.sin(v * Math.PI * 2 * 160) +
        0.1 * fbm2(n, u * 26, v * 26, { octaves: 4 });
      const wrinkle = 0.12 * fbm2(n, u * 7 + 3.1, v * 7, { octaves: 3 });
      const hgt = puff * 0.75 - groove * 0.65 + weave + wrinkle;
      height[y * w + x] = hgt;
      // Crests catch the light (compressed fibres), grooves are matte.
      rough[y * w + x] = 0.82 - puff * 0.16 + groove * 0.1 + weave * 0.3;
    }
  }
  return { height, rough };
}

/** Chunky hand-knit: vertical ribs of interlocking stitches. */
function knitFields(w: number, h: number, seed: number, ribs: number, rows: number): Fields {
  const n = new Simplex(seed);
  const height = new Float32Array(w * h);
  const rough = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const v = y / h;
    for (let x = 0; x < w; x++) {
      const u = x / w;
      // A knit stitch is a "V" of yarn: two opposing diagonals per cell.
      const cu = (u * ribs) % 1;
      const cv = (v * rows) % 1;
      const d1 = Math.abs(cu - cv);
      const d2 = Math.abs(cu - (1 - cv));
      const yarn = Math.max(
        smoothstep(0.32, 0.0, d1),
        smoothstep(0.32, 0.0, d2),
      );
      // Rib channel between stitch columns.
      const rib = Math.pow(Math.sin(Math.PI * cu), 0.7);
      const fuzz = 0.16 * fbm2(n, u * 90, v * 90, { octaves: 3 });
      const hgt = yarn * 0.55 + rib * 0.3 + fuzz;
      height[y * w + x] = hgt;
      // Wool is uniformly matte; the fuzz only breaks up specular banding.
      rough[y * w + x] = 0.9 - yarn * 0.05 + fuzz * 0.2;
    }
  }
  return { height, rough };
}

/** Grained leather for boots and gloves. */
function leatherFields(w: number, h: number, seed: number): Fields {
  const n = new Simplex(seed);
  const height = new Float32Array(w * h);
  const rough = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const v = y / h;
    for (let x = 0; x < w; x++) {
      const u = x / w;
      const cell = worley2(u * 34, v * 34, seed);
      const grain = 1 - saturate(cell * 2.4);
      const crease = Math.pow(saturate(1 - Math.abs(fbm2(n, u * 9, v * 9, { octaves: 4 })) * 5), 2);
      const micro = 0.1 * fbm2(n, u * 120, v * 120, { octaves: 2 });
      height[y * w + x] = grain * 0.35 - crease * 0.5 + micro;
      // Worn leather: creases stay matte, the raised grain is polished.
      rough[y * w + x] = 0.58 - grain * 0.16 + crease * 0.2 + micro;
    }
  }
  return { height, rough };
}

/** Twill trousers: a tight diagonal weave. */
function twillFields(w: number, h: number, seed: number): Fields {
  const n = new Simplex(seed);
  const height = new Float32Array(w * h);
  const rough = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const v = y / h;
    for (let x = 0; x < w; x++) {
      const u = x / w;
      const diag = Math.sin((u * 64 + v * 64) * Math.PI * 2);
      const wrinkle = fbm2(n, u * 12, v * 12, { octaves: 4 });
      height[y * w + x] = diag * 0.12 + wrinkle * 0.3;
      rough[y * w + x] = 0.86 + diag * 0.05 + wrinkle * 0.06;
    }
  }
  return { height, rough };
}

/** Skin: pores only. The colour comes from the painted face map. */
function skinFields(w: number, h: number, seed: number): Fields {
  const n = new Simplex(seed);
  const height = new Float32Array(w * h);
  const rough = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const v = y / h;
    for (let x = 0; x < w; x++) {
      const u = x / w;
      const pores = worley2(u * 150, v * 150, seed);
      const fine = fbm2(n, u * 60, v * 60, { octaves: 3 });
      height[y * w + x] = (1 - pores) * 0.16 + fine * 0.1;
      // Children's skin is soft and slightly oily on the nose/forehead; a wide
      // roughness range is what stops it reading as plastic.
      rough[y * w + x] = 0.52 + pores * 0.16 + fine * 0.08;
    }
  }
  return { height, rough };
}

function mapsFrom(
  f: Fields,
  w: number,
  h: number,
  macroGain: number,
  microGain: number,
  aniso: number,
): SurfaceMaps {
  return {
    normalMap: heightsToNormal(f.height, w, h, macroGain, microGain, aniso),
    roughnessMap: fieldToTexture(f.rough, w, h, aniso),
  };
}

/* ------------------------------------------------------------------ */
/* Face                                                               */
/* ------------------------------------------------------------------ */

/**
 * Painted head texture. The head tube is UV'd with u = angle around the skull
 * (u = 0.25 is dead centre of the face) and v = 0 at the chin, 1 at the crown.
 *
 * Every feature is placed through `skull.ts`, i.e. through the SAME table the
 * head geometry is lathed from, using the exact inverse of the lathe mapping.
 * The previous version hard-coded one head circumference for the whole atlas,
 * which (a) drifted from the geometry whenever the profile was retuned and
 * (b) applied the eye-line circumference to the mouth, where the skull is 30%
 * narrower — so the painted mouth came out a third too small.
 *
 * The eyeballs, lids, lashes and brows are GEOMETRY (see mesh.ts) — a painted
 * eye on a smooth lathe collapses into a dark smear two mip levels down, which
 * is exactly how this face used to fail. What is painted here is only what
 * geometry cannot do: pigment, blush, socket shading, lips and creases.
 */
export function makeFaceMap(size: number, aniso: number): THREE.Texture {
  const w = size;
  const h = size;
  const { c, g } = makeCanvas(w, h);
  const n = new Simplex(24);

  // v -> canvas y. CanvasTexture has flipY = true, so v = 0 is the bottom row.
  const Y = (v: number) => (1 - v) * h;
  const X = (u: number) => u * w;

  const SKIN = '#cd9463';
  g.fillStyle = SKIN;
  g.fillRect(0, 0, w, h);

  // Subtle tonal variation so large areas are not flat, plus the classic three
  // zones of a face: cooler forehead, warmer mid-face, slightly grey jaw.
  const img = g.getImageData(0, 0, w, h);
  for (let y = 0; y < h; y++) {
    const v = 1 - y / h;
    const zone = smoothstep(0.3, 0.62, v);
    for (let x = 0; x < w; x++) {
      const t = fbm2(n, (x / w) * 9, (y / h) * 9, { octaves: 4 }) * 9;
      const grain = fbm2(n, (x / w) * 70, (y / h) * 70, { octaves: 2 }) * 4;
      const o = (y * w + x) * 4;
      img.data[o] = Math.min(255, img.data[o] + t * 1.25 + grain + zone * 4);
      img.data[o + 1] = Math.min(255, img.data[o + 1] + t + grain + zone * 5);
      img.data[o + 2] = Math.min(255, img.data[o + 2] + t * 0.5 + grain + zone * 8);
    }
  }
  g.putImageData(img, 0, 0);

  // Warm shadow under the jaw and a slightly darker nape.
  const jaw = g.createLinearGradient(0, Y(0.16), 0, Y(-0.02));
  jaw.addColorStop(0, 'rgba(120,66,36,0)');
  jaw.addColorStop(1, 'rgba(120,66,36,0.55)');
  g.fillStyle = jaw;
  g.fillRect(0, Y(0.16), w, h - Y(0.16));

  /** Metres -> u. u is arc length around the skull; the circumference is 0.616 m. */
  const MU = (m: number) => m / 0.616;
  /**
   * Metres -> v. Chin to crown spans 0.215 m, so the head atlas is strongly
   * ANISOTROPIC: one millimetre across the face costs 2.9x fewer texels than
   * one millimetre up it. Authoring features in texel space instead of metres
   * squashes every one of them by that factor — which is precisely why the old
   * eyes came out as a single wide dark bar across the face.
   */
  const MV = (m: number) => m / 0.215;

  const soft = (u: number, v: number, ru: number, rv: number, colour: string, alpha: number) => {
    g.save();
    g.translate(X(u), Y(v));
    g.scale(1, rv / ru);
    const grad = g.createRadialGradient(0, 0, 0, 0, 0, ru * w);
    grad.addColorStop(0, colour.replace('ALPHA', String(alpha)));
    grad.addColorStop(1, colour.replace('ALPHA', '0'));
    g.fillStyle = grad;
    g.beginPath();
    g.arc(0, 0, ru * w, 0, Math.PI * 2);
    g.fill();
    g.restore();
  };

  /** Anatomical y (metres) -> v. */
  const AY = (y: number) => MV(y - 1.205);
  const eyeDU = MU(0.0265);
  const eyeV = AY(1.3075);

  // Cold-flushed cheeks and nose — the strongest "he is at altitude" cue
  // available in a diffuse map.
  // Trimmed from 0.42/0.34. Windburn has to be a flush, not a stain: at close
  // range the stronger version landed as two brown patches on the cheeks that
  // read as dirt rather than as cold, and it muddied the mid-tone the whole face
  // is judged on at distance.
  soft(0.25 - MU(0.036), AY(1.278), MU(0.021), MV(0.019), 'rgba(196,88,68,ALPHA)', 0.29);
  soft(0.25 + MU(0.036), AY(1.278), MU(0.021), MV(0.019), 'rgba(196,88,68,ALPHA)', 0.29);
  soft(0.25, AY(1.2745), MU(0.011), MV(0.009), 'rgba(200,96,72,ALPHA)', 0.24);
  // Warmth on the brow bone.
  soft(0.25, AY(1.334), MU(0.042), MV(0.014), 'rgba(158,102,64,ALPHA)', 0.2);

  /* ---- eyes ---- */
  // Sizes are a real child's: palpebral fissure 27 mm wide, 13 mm tall, iris
  // 12 mm. The eyeball's wet iris bead is geometry (mesh.ts) and sits exactly on
  // top of this paint; the paint supplies the whites, the corners and the lids,
  // which no amount of blob geometry can shape.
  const eyeHW = MU(0.0152);
  const eyeHH = MV(0.0078);
  const irisR = MU(0.0072);

  const drawEye = (sign: number) => {
    const cu = 0.25 + sign * eyeDU;
    const cx = X(cu);
    const cy = Y(eyeV);
    const hw = eyeHW * w;
    const hh = eyeHH * h;

    // Socket pigment first: a cool recess with the crease above it.
    // Kept light: at gameplay distance the socket, the brow and the fringe all
    // average together, and too much pigment turns the whole upper face into one
    // dark mass — the same failure as the old painted eyes, just browner.
    soft(cu, eyeV + MV(0.004), MU(0.019), MV(0.014), 'rgba(104,64,46,ALPHA)', 0.2);
    soft(cu, eyeV + MV(0.011), MU(0.017), MV(0.005), 'rgba(88,54,40,ALPHA)', 0.22);

    // Almond opening: two arcs meeting at the inner and outer canthus.
    g.save();
    g.beginPath();
    g.moveTo(cx - hw, cy);
    g.quadraticCurveTo(cx - hw * 0.35, cy + hh * 1.5, cx + hw * 0.15, cy + hh * 0.92);
    g.quadraticCurveTo(cx + hw * 0.8, cy + hh * 0.5, cx + hw, cy - hh * 0.1);
    g.quadraticCurveTo(cx + hw * 0.5, cy - hh * 1.35, cx - hw * 0.2, cy - hh * 1.2);
    g.quadraticCurveTo(cx - hw * 0.75, cy - hh * 0.9, cx - hw, cy);
    g.closePath();
    const sclera = g.createLinearGradient(0, cy + hh, 0, cy - hh);
    sclera.addColorStop(0, '#b4a99c'); // lid shadow on the upper sclera
    sclera.addColorStop(0.45, '#e8e1d6');
    sclera.addColorStop(1, '#d8cfc2');
    g.fillStyle = sclera;
    g.fill();
    g.clip();

    // Iris, sitting a touch high so he is not staring at his boots.
    const iy = cy - hh * 0.12;
    g.beginPath();
    g.ellipse(cx, iy, irisR * w, MV(0.0072) * h, 0, 0, Math.PI * 2);
    g.fillStyle = '#4a2d13';
    g.fill();
    // Limbal ring: a real iris is darkest at its rim, and the ring is what
    // makes an eye read as an eye when it is only a few pixels wide.
    g.strokeStyle = 'rgba(26,14,6,0.85)';
    g.lineWidth = Math.max(1.5, MV(0.0012) * h);
    g.stroke();
    g.beginPath();
    g.ellipse(cx, iy, irisR * w * 0.44, MV(0.0031) * h, 0, 0, Math.PI * 2);
    g.fillStyle = '#0c0705';
    g.fill();
    // Catch light, up and inboard of the pupil.
    g.fillStyle = 'rgba(255,255,255,0.85)';
    g.beginPath();
    g.ellipse(cx - sign * irisR * w * 0.42, iy - MV(0.003) * h, irisR * w * 0.3, MV(0.002) * h, 0, 0, Math.PI * 2);
    g.fill();
    g.restore();

    // Lash line along the upper lid: thick, dark, and following the almond.
    g.strokeStyle = 'rgba(24,14,9,0.95)';
    g.lineWidth = Math.max(2, MV(0.0016) * h);
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(cx - hw, cy);
    g.quadraticCurveTo(cx - hw * 0.2, cy - hh * 1.5, cx + hw, cy - hh * 0.1);
    g.stroke();
    // Faint lower lash and the warm catch below it.
    g.strokeStyle = 'rgba(70,40,24,0.45)';
    g.lineWidth = Math.max(1, MV(0.0008) * h);
    g.beginPath();
    g.moveTo(cx - hw * 0.9, cy + hh * 0.1);
    g.quadraticCurveTo(cx, cy + hh * 1.35, cx + hw * 0.95, cy);
    g.stroke();
    soft(cu, eyeV - MV(0.009), MU(0.012), MV(0.0035), 'rgba(190,120,92,ALPHA)', 0.3);

    // Brow: painted soft under the geometry brow so its edge is never hard.
    g.strokeStyle = 'rgba(46,29,16,0.5)';
    g.lineWidth = Math.max(2, MV(0.006) * h);
    g.beginPath();
    g.moveTo(X(0.25 + sign * MU(0.009)), Y(AY(1.3255)));
    g.quadraticCurveTo(X(cu), Y(AY(1.3305)), X(0.25 + sign * MU(0.046)), Y(AY(1.3265)));
    g.stroke();
  };
  drawEye(-1);
  drawEye(1);

  // Hairline shadow: the fringe casts onto the forehead. Subtle — it only has
  // to make the fringe geometry feel attached.
  soft(0.25, AY(1.336), MU(0.085), MV(0.008), 'rgba(70,42,26,ALPHA)', 0.22);

  /* ---- nose ---- */
  // Nostril shadows and the shadow the nose casts on the upper lip.
  soft(0.25 - MU(0.0085), AY(1.2695), MU(0.005), MV(0.0035), 'rgba(64,32,20,ALPHA)', 0.65);
  soft(0.25 + MU(0.0085), AY(1.2695), MU(0.005), MV(0.0035), 'rgba(64,32,20,ALPHA)', 0.65);
  soft(0.25, AY(1.2655), MU(0.014), MV(0.005), 'rgba(112,62,42,ALPHA)', 0.42);
  // Philtrum: two faint verticals from the nose base to the lip.
  g.strokeStyle = 'rgba(126,74,50,0.3)';
  g.lineWidth = Math.max(1, MU(0.0012) * w);
  for (const sign of [-1, 1]) {
    g.beginPath();
    g.moveTo(X(0.25 + sign * MU(0.0045)), Y(AY(1.2645)));
    g.lineTo(X(0.25 + sign * MU(0.004)), Y(AY(1.2495)));
    g.stroke();
  }

  /* ---- mouth ---- */
  const mouthV = AY(1.2435);
  // Lips: a warm mass first, then the dark seam, then a lit lower lip. Painting
  // the seam alone gives the "line drawn on a ball" look. All of it has to be
  // strong enough to survive three mip levels, or the lower face goes blank.
  // 44 mm wide rather than 38, and the seam a third heavier. The mouth is the
  // second-strongest shape in a face after the eyes, and at 512 texels across a
  // 2 mm seam is a single pixel that the mip chain eats immediately.
  soft(0.25, mouthV + MV(0.0038), MU(0.022), MV(0.004), 'rgba(158,78,66,ALPHA)', 0.66);
  soft(0.25, mouthV - MV(0.0044), MU(0.023), MV(0.0045), 'rgba(198,116,96,ALPHA)', 0.68);
  g.strokeStyle = 'rgba(66,25,21,1)';
  g.lineWidth = Math.max(2.5, MV(0.003) * h);
  g.lineCap = 'round';
  g.beginPath();
  g.moveTo(X(0.25 - MU(0.022)), Y(mouthV + MV(0.001)));
  g.quadraticCurveTo(X(0.25), Y(mouthV - MV(0.003)), X(0.25 + MU(0.022)), Y(mouthV + MV(0.001)));
  g.stroke();
  // Cupid's bow highlight and the shadow under the lower lip.
  soft(0.25, mouthV + MV(0.0065), MU(0.011), MV(0.002), 'rgba(224,168,140,ALPHA)', 0.3);
  soft(0.25, mouthV - MV(0.009), MU(0.016), MV(0.003), 'rgba(112,64,44,ALPHA)', 0.36);

  return finish(new THREE.CanvasTexture(c), aniso, true);
}

/** Dark hair: strand-aligned colour plus a matching bump. */
function hairFields(w: number, h: number): Fields {
  const n = new Simplex(77);
  const height = new Float32Array(w * h);
  const rough = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const v = y / h;
    for (let x = 0; x < w; x++) {
      const u = x / w;
      // Strands run along v (down the skull) with slight waviness in u.
      const wob = fbm2(n, u * 4, v * 2, { octaves: 3 }) * 0.06;
      const strand = Math.sin((u + wob) * Math.PI * 2 * 120);
      height[y * w + x] = strand * 0.5 + fbm2(n, u * 40, v * 12, { octaves: 3 }) * 0.3;
      rough[y * w + x] = 0.42 + strand * 0.12;
    }
  }
  return { height, rough };
}

/* ------------------------------------------------------------------ */

export interface CharacterTextureSet {
  quilt: SurfaceMaps;
  knit: SurfaceMaps;
  leather: SurfaceMaps;
  twill: SurfaceMaps;
  skin: SurfaceMaps;
  face: THREE.Texture;
  hair: SurfaceMaps;
  dispose(): void;
}

export function buildCharacterTextures(
  tier: 'mobile' | 'high' | 'ultra',
  aniso: number,
): CharacterTextureSet {
  const s = tier === 'mobile' ? 256 : 512;
  // The jacket and the knitwear cover the most screen area and are the two
  // surfaces a player actually looks at, so they get double resolution.
  const big = tier === 'mobile' ? 256 : 1024;
  const faceSize = tier === 'mobile' ? 512 : 1024;
  /**
   * The micro (single-texel) gradient shrinks as the resolution rises — the same
   * weave spread over twice the texels has half the per-texel slope — so its
   * gain is scaled with the map size. The macro gradient uses a stencil that is
   * already a fraction of the map, so it needs no such correction.
   */
  const micro = (base: number, size: number) => (base * size) / 512;

  const quilt = mapsFrom(quiltFields(big, big, 11, 5), big, big, 3.1, micro(2.4, big), aniso);
  const knit = mapsFrom(knitFields(big, big, 5, 11, 14), big, big, 2.4, micro(3.0, big), aniso);
  const leather = mapsFrom(leatherFields(s, s, 3), s, s, 1.8, micro(2.0, s), aniso);
  const twill = mapsFrom(twillFields(s, s, 9), s, s, 1.5, micro(1.7, s), aniso);
  const skin = mapsFrom(skinFields(s, s, 41), s, s, 0.5, micro(0.8, s), aniso);
  const hair = mapsFrom(hairFields(s, s), s, s, 1.2, micro(2.2, s), aniso);
  const face = makeFaceMap(faceSize, aniso);

  const all: THREE.Texture[] = [
    quilt.normalMap, quilt.roughnessMap,
    knit.normalMap, knit.roughnessMap,
    leather.normalMap, leather.roughnessMap,
    twill.normalMap, twill.roughnessMap,
    skin.normalMap, skin.roughnessMap,
    hair.normalMap, hair.roughnessMap,
    face,
  ];

  return {
    quilt,
    knit,
    leather,
    twill,
    skin,
    face,
    hair,
    dispose() {
      for (const t of all) t.dispose();
    },
  };
}

/** Soft round sprite used for breath vapour puffs. */
export function makePuffTexture(size = 64): THREE.Texture {
  const { c, g } = makeCanvas(size, size);
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(255,255,255,0.9)');
  grad.addColorStop(0.45, 'rgba(255,255,255,0.35)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}
