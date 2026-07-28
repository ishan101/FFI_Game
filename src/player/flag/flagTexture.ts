import * as THREE from 'three';
import { Simplex, fbm2, saturate } from '../../core/noise';

/**
 * THE TIRANGA
 * ===========
 * Drawn to the Flag Code of India / IS 1 construction:
 *   - aspect ratio 3:2 (length : width);
 *   - three equal horizontal bands: India saffron #FF9933 on top, white in the
 *     middle, India green #138808 at the bottom;
 *   - a navy blue #000080 Ashoka Chakra with EXACTLY 24 evenly spaced spokes,
 *     centred in the white band.
 *
 * Chakra diameter: the Flag Code words it as "approximately the width of the
 * white band". The BIS size table is more precise and every listed size uses
 * the same ratio — 1295/1400, 280/300, 185/200 — i.e. 0.925 of the band. We use
 * that ratio because it is what a real flag measures; at exactly 1.0 the rim
 * kisses the saffron and green bands, which no manufactured flag does.
 *
 * The reverse of a real cloth flag shows the same design mirrored left-right
 * (you are looking through the same piece of cloth), and the chakra is
 * mirror-symmetric about every spoke axis — 24 straight spokes at 15 degrees
 * and 24 teardrops at the 7.5 degree midpoints both map onto themselves under
 * reflection. So one texture on a double-sided material is not an
 * approximation: it is the physically correct result, with no wrong-way chakra.
 */

export const SAFFRON = '#FF9933';
export const WHITE = '#FFFFFF';
export const GREEN = '#138808';
export const NAVY = '#000080';

/** Chakra diameter as a fraction of the white band's height (BIS IS 1 ratio). */
export const CHAKRA_DIAMETER_RATIO = 1295 / 1400;

export const SPOKE_COUNT = 24;

export function makeFlagTexture(width: number, aniso: number): THREE.CanvasTexture {
  const w = width;
  const h = Math.round(width * (2 / 3));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (!g) throw new Error('[flag] 2D canvas unavailable');

  const band = h / 3;
  g.fillStyle = SAFFRON;
  g.fillRect(0, 0, w, band + 1);
  g.fillStyle = WHITE;
  g.fillRect(0, band, w, band + 1);
  g.fillStyle = GREEN;
  g.fillRect(0, band * 2, w, h - band * 2);

  drawChakra(g, w / 2, h / 2, (band * CHAKRA_DIAMETER_RATIO) / 2);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = aniso;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Ashoka Chakra, following the official construction sheet:
 * a rim ring, 24 spokes tapering outwards from the hub, a teardrop at each of
 * the 24 midpoints hanging off the inner edge of the rim, and a small hub disc.
 */
function drawChakra(g: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  g.save();
  g.translate(cx, cy);
  g.fillStyle = NAVY;

  // Rim: a navy disc with a white disc laid back over it leaves a clean ring,
  // which stays crisp under mipmapping far better than a stroked circle.
  // (Deliberately NOT punched with destination-out: that would erase the white
  // band to transparent and the chakra would read black in the base pass.)
  g.beginPath();
  g.arc(0, 0, r, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = WHITE;
  g.beginPath();
  g.arc(0, 0, r * 0.912, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = NAVY;

  const rimInner = r * 0.912;
  const hubR = r * 0.13;

  // 24 spokes. One spoke points straight up (-90 degrees) so the wheel is
  // symmetric about the vertical axis, exactly as on the construction sheet.
  for (let i = 0; i < SPOKE_COUNT; i++) {
    const a = -Math.PI / 2 + (i / SPOKE_COUNT) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    // Perpendicular, for the taper.
    const px = -sa;
    const py = ca;
    // Thin spokes: the chakra reads as mostly white with 24 fine navy rays. Fat
    // spokes turn the wheel into a dark disc, which is the classic mistake.
    const wBase = r * 0.022;
    const wTip = r * 0.011;
    const r0 = hubR * 0.9;
    const r1 = rimInner + r * 0.003;
    g.beginPath();
    g.moveTo(ca * r0 + px * wBase, sa * r0 + py * wBase);
    g.lineTo(ca * r1 + px * wTip, sa * r1 + py * wTip);
    g.lineTo(ca * r1 - px * wTip, sa * r1 - py * wTip);
    g.lineTo(ca * r0 - px * wBase, sa * r0 - py * wBase);
    g.closePath();
    g.fill();
  }

  // 24 teardrops, one between each pair of spokes, hanging inward off the rim.
  for (let i = 0; i < SPOKE_COUNT; i++) {
    const a = -Math.PI / 2 + ((i + 0.5) / SPOKE_COUNT) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    // Small round head just inside the rim, tapering to a point that reaches
    // about two thirds of the way in. Sized against the 15 degree spoke pitch so
    // the white between spokes survives.
    const headR = r * 0.046;
    const headD = rimInner - headR * 1.02;
    const tailD = r * 0.76;
    g.beginPath();
    g.arc(ca * headD, sa * headD, headR, a - Math.PI / 2, a + Math.PI / 2);
    g.lineTo(ca * tailD, sa * tailD);
    g.closePath();
    g.fill();
  }

  // Hub.
  g.beginPath();
  g.arc(0, 0, hubR, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = WHITE;
  g.beginPath();
  g.arc(0, 0, hubR * 0.62, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = NAVY;
  g.beginPath();
  g.arc(0, 0, hubR * 0.34, 0, Math.PI * 2);
  g.fill();

  g.restore();
}

/** Tileable weave for the cloth: fine warp/weft plus a hint of slub. */
export function makeClothMaps(
  size: number,
  aniso: number,
): { normalMap: THREE.Texture; roughnessMap: THREE.Texture } {
  const n = new Simplex(613);
  const height = new Float32Array(size * size);
  const rough = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const warp = Math.sin(u * Math.PI * 2 * 120);
      const weft = Math.sin(v * Math.PI * 2 * 120);
      // Plain weave: warp over weft in a checker, which is what gives cloth its
      // characteristic cross-hatch highlight.
      const weave = warp * 0.5 + weft * 0.5 + warp * weft * 0.35;
      const slub = fbm2(n, u * 42, v * 42, { octaves: 3 }) * 0.5;
      height[y * size + x] = weave * 0.4 + slub * 0.3;
      rough[y * size + x] = saturate(0.66 + weave * 0.05 + slub * 0.06);
    }
  }

  const mk = (data: Float32Array, normal: boolean): THREE.Texture => {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const g = c.getContext('2d');
    if (!g) throw new Error('[flag] 2D canvas unavailable');
    const img = g.createImageData(size, size);
    const at = (x: number, y: number) => data[(((y % size) + size) % size) * size + (((x % size) + size) % size)];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const o = (y * size + x) * 4;
        if (normal) {
          const dx = at(x + 1, y) - at(x - 1, y);
          const dy = at(x, y + 1) - at(x, y - 1);
          let nx = -dx * 1.5;
          let ny = -dy * 1.5;
          const l = Math.hypot(nx, ny, 1);
          nx /= l;
          ny /= l;
          img.data[o] = Math.round((nx * 0.5 + 0.5) * 255);
          img.data[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
          img.data[o + 2] = Math.round((1 / l * 0.5 + 0.5) * 255);
        } else {
          const val = Math.round(saturate(at(x, y)) * 255);
          img.data[o] = val;
          img.data[o + 1] = val;
          img.data[o + 2] = val;
        }
        img.data[o + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    const t = new THREE.CanvasTexture(c);
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = aniso;
    t.colorSpace = THREE.NoColorSpace;
    t.needsUpdate = true;
    return t;
  };

  return { normalMap: mk(height, true), roughnessMap: mk(rough, false) };
}
