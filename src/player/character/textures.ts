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

/** Sobel-derived tangent-space normal map. Wraps in u, clamps in v. */
function heightsToNormal(
  height: Float32Array,
  w: number,
  h: number,
  strength: number,
  aniso: number,
): THREE.Texture {
  const { c, g } = makeCanvas(w, h);
  const img = g.createImageData(w, h);
  const at = (x: number, y: number): number => {
    const xi = ((x % w) + w) % w;
    const yi = y < 0 ? 0 : y >= h ? h - 1 : y;
    return height[yi * w + xi];
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = at(x + 1, y) - at(x - 1, y);
      const dy = at(x, y + 1) - at(x, y - 1);
      let nx = -dx * strength;
      let ny = -dy * strength;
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

function mapsFrom(f: Fields, w: number, h: number, strength: number, aniso: number): SurfaceMaps {
  return {
    normalMap: heightsToNormal(f.height, w, h, strength, aniso),
    roughnessMap: fieldToTexture(f.rough, w, h, aniso),
  };
}

/* ------------------------------------------------------------------ */
/* Face                                                               */
/* ------------------------------------------------------------------ */

/**
 * Painted head texture. The head tube is UV'd with u = angle around the skull
 * (u = 0.25 is dead centre of the face) and v = 0 at the chin, 1 at the crown,
 * so features can be placed from anatomical measurements:
 *   eye line  y = 1.305 m -> v 0.465     mouth y = 1.258 m -> v 0.245
 * Values below are derived from those, not eyeballed.
 */
export function makeFaceMap(size: number, aniso: number): THREE.Texture {
  const w = size;
  const h = size;
  const { c, g } = makeCanvas(w, h);
  const n = new Simplex(24);

  // v -> canvas y. CanvasTexture has flipY = true, so v = 0 is the bottom row.
  const Y = (v: number) => (1 - v) * h;
  const X = (u: number) => u * w;

  const SKIN = '#c08454';
  g.fillStyle = SKIN;
  g.fillRect(0, 0, w, h);

  // Subtle tonal variation so large areas are not flat.
  const img = g.getImageData(0, 0, w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = fbm2(n, x / w * 8, y / h * 8, { octaves: 4 }) * 10;
      const o = (y * w + x) * 4;
      img.data[o] = Math.min(255, img.data[o] + t * 1.2);
      img.data[o + 1] = Math.min(255, img.data[o + 1] + t);
      img.data[o + 2] = Math.min(255, img.data[o + 2] + t * 0.6);
    }
  }
  g.putImageData(img, 0, 0);

  // Warm shadow under the jaw and a slightly darker nape.
  const jaw = g.createLinearGradient(0, Y(0.16), 0, Y(-0.02));
  jaw.addColorStop(0, 'rgba(120,66,36,0)');
  jaw.addColorStop(1, 'rgba(120,66,36,0.55)');
  g.fillStyle = jaw;
  g.fillRect(0, Y(0.16), w, h - Y(0.16));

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

  // Cold-flushed cheeks, nose and ears — the strongest "he is at altitude" cue
  // available in a diffuse map.
  soft(0.25 - 0.062, 0.315, 0.05, 0.055, 'rgba(196,74,58,ALPHA)', 0.42);
  soft(0.25 + 0.062, 0.315, 0.05, 0.055, 'rgba(196,74,58,ALPHA)', 0.42);
  soft(0.25, 0.36, 0.028, 0.03, 'rgba(198,86,64,ALPHA)', 0.34);
  soft(0.0, 0.42, 0.035, 0.05, 'rgba(190,80,64,ALPHA)', 0.3);
  soft(0.5, 0.42, 0.035, 0.05, 'rgba(190,80,64,ALPHA)', 0.3);
  // A hint of warmth on the brow bone and a cool tint in the eye sockets.
  soft(0.25, 0.5, 0.06, 0.05, 'rgba(150,96,62,ALPHA)', 0.22);

  /* ---- eyes ---- */
  const eyeDU = 0.047;
  const eyeV = 0.465;
  const eyeW = 0.023 * w;
  const eyeH = 0.0125 * h;

  const drawEye = (sign: number) => {
    const ex = X(0.25 + sign * eyeDU);
    const ey = Y(eyeV);
    // Almond sclera.
    g.save();
    g.beginPath();
    g.ellipse(ex, ey, eyeW, eyeH, 0, 0, Math.PI * 2);
    g.fillStyle = '#efe6dc';
    g.fill();
    g.clip();
    // Iris + pupil, sitting slightly high so he is not staring down.
    g.beginPath();
    g.arc(ex + sign * eyeW * 0.06, ey - eyeH * 0.08, eyeH * 1.02, 0, Math.PI * 2);
    g.fillStyle = '#43230f';
    g.fill();
    g.beginPath();
    g.arc(ex + sign * eyeW * 0.06, ey - eyeH * 0.08, eyeH * 0.46, 0, Math.PI * 2);
    g.fillStyle = '#140b06';
    g.fill();
    // Catch light: two specks read as wet cornea at any distance.
    g.fillStyle = 'rgba(255,255,255,0.9)';
    g.beginPath();
    g.arc(ex + sign * eyeW * 0.06 - eyeH * 0.4, ey - eyeH * 0.5, eyeH * 0.24, 0, Math.PI * 2);
    g.fill();
    g.restore();

    // Lash line: thick on top, faint underneath.
    g.strokeStyle = 'rgba(28,16,10,0.92)';
    g.lineWidth = Math.max(1.5, eyeH * 0.42);
    g.beginPath();
    g.ellipse(ex, ey, eyeW, eyeH, 0, Math.PI, Math.PI * 2);
    g.stroke();
    g.strokeStyle = 'rgba(60,34,20,0.4)';
    g.lineWidth = Math.max(1, eyeH * 0.2);
    g.beginPath();
    g.ellipse(ex, ey, eyeW * 0.95, eyeH, 0, 0, Math.PI);
    g.stroke();

    // Eyebrow: short, thick, slightly arched — child brows sit low.
    g.strokeStyle = '#33200f';
    g.lineWidth = eyeH * 0.42;
    g.lineCap = 'round';
    g.beginPath();
    const bx = ex - sign * eyeW * 0.85;
    g.moveTo(bx, Y(eyeV + 0.045));
    g.quadraticCurveTo(ex, Y(eyeV + 0.06), ex + sign * eyeW * 1.0, Y(eyeV + 0.048));
    g.stroke();
  };
  drawEye(-1);
  drawEye(1);

  /* ---- mouth ---- */
  // Anatomically the mouth sits ~62% of the way from the eye line to the chin,
  // but the *geometric* chin of the head tube tapers to a point below the visual
  // jaw, so the mouth has to ride a little higher or it lands under the jaw and
  // is never seen by the camera.
  const mouthV = 0.245;
  g.strokeStyle = 'rgba(72,26,22,1)';
  g.lineWidth = Math.max(2.5, 0.011 * h);
  g.lineCap = 'round';
  g.beginPath();
  g.moveTo(X(0.25 - 0.03), Y(mouthV + 0.004));
  g.quadraticCurveTo(X(0.25), Y(mouthV - 0.014), X(0.25 + 0.03), Y(mouthV + 0.004));
  g.stroke();
  // Lower lip highlight + chapped upper lip: cold, dry air.
  soft(0.25, mouthV - 0.022, 0.026, 0.014, 'rgba(206,124,104,ALPHA)', 0.5);
  soft(0.25, mouthV + 0.012, 0.024, 0.01, 'rgba(180,96,84,ALPHA)', 0.35);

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
  const faceSize = tier === 'mobile' ? 512 : 1024;

  const quilt = mapsFrom(quiltFields(s, s, 11, 4), s, s, 2.4, aniso);
  const knit = mapsFrom(knitFields(s, s, 5, 14, 18), s, s, 3.4, aniso);
  const leather = mapsFrom(leatherFields(s, s, 3), s, s, 2.0, aniso);
  const twill = mapsFrom(twillFields(s, s, 9), s, s, 1.6, aniso);
  const skin = mapsFrom(skinFields(s, s, 41), s, s, 0.7, aniso);
  const hair = mapsFrom(hairFields(s, s), s, s, 2.2, aniso);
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
