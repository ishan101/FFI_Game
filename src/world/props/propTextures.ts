/**
 * Prop-only canvas textures. Everything that can reuse
 * `materials/proceduralTextures.ts` does (wood, prayer flags, pine foliage,
 * rock); this file only adds what does not exist there yet.
 */

import * as THREE from 'three';
import { mulberry32 } from '../../core/noise';

/**
 * Whole-tree silhouette for the distance LOD: a snow-laden conifer seen from the
 * side, drawn once into an alpha-tested card.
 *
 * A distant conifer is 95% silhouette and snow load; paying for 25 foliage cards
 * to render 8 screen pixels of it is the classic vegetation performance trap, and
 * the crossed-card version is indistinguishable past ~80 m.
 */
export function makeTreeBillboardTexture(size = 256): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, size, size);
  const rand = mulberry32(30517);
  const cx = size * 0.5;

  // Trunk first, so foliage tiers overlap it.
  g.fillStyle = '#2a2118';
  g.fillRect(cx - size * 0.016, size * 0.55, size * 0.032, size * 0.45);

  const tiers = 9;
  for (let t = tiers - 1; t >= 0; t--) {
    const f = t / (tiers - 1); // 0 = top
    const y = size * (0.1 + f * 0.86);
    // Conifer profile: narrow at the crown, widest two thirds down, tucked at
    // the very bottom where the lowest boughs are buried in snow.
    const halfW = size * (0.045 + 0.33 * Math.pow(f, 0.85)) * (f > 0.9 ? 0.82 : 1);
    const drop = size * (0.055 + 0.055 * f);

    // Needle mass: a ragged skirt, drawn as a polygon so the outline is spiky.
    g.fillStyle = t % 2 === 0 ? '#16301f' : '#1d3c26';
    g.beginPath();
    g.moveTo(cx, y - drop * 0.8);
    for (let s = -1; s <= 1; s += 2) {
      for (let k = 0; k <= 6; k++) {
        const u = (k / 6) * halfW * s;
        const jag = (rand() - 0.5) * size * 0.02;
        g.lineTo(cx + u, y + drop * (k / 6) * (0.75 + rand() * 0.5) + jag);
      }
      g.lineTo(cx, y - drop * 0.8);
    }
    g.closePath();
    g.fill();

    // Snow load sitting on the upper surface of the tier.
    g.fillStyle = 'rgba(240,247,255,0.93)';
    g.beginPath();
    g.moveTo(cx - halfW * 0.9, y + drop * 0.12);
    for (let k = -5; k <= 5; k++) {
      const u = (k / 5) * halfW * 0.92;
      g.lineTo(cx + u, y - drop * (0.34 - Math.abs(k) / 22) + (rand() - 0.5) * size * 0.012);
    }
    g.lineTo(cx + halfW * 0.9, y + drop * 0.1);
    g.closePath();
    g.fill();
  }

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.anisotropy = 4;
  return t;
}

/**
 * Weathered route-marker pennant: faded saffron cloth, frayed edge, frost on the
 * lower hem. Small enough that it never competes with the national flag.
 */
export function makeMarkerRagTexture(w = 128, h = 64): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  g.fillStyle = '#c4551f';
  g.fillRect(0, 0, w, h);

  // Sun bleaching towards the free end.
  const grad = g.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, 'rgba(255,255,255,0.02)');
  grad.addColorStop(1, 'rgba(255,244,225,0.5)');
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);

  // Frost/wear on the hem, and a dirt band where it is lashed to the stake.
  g.fillStyle = 'rgba(226,238,250,0.5)';
  g.fillRect(0, h - 7, w, 7);
  g.fillStyle = 'rgba(40,32,24,0.45)';
  g.fillRect(0, 0, 8, h);

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.anisotropy = 4;
  return t;
}
