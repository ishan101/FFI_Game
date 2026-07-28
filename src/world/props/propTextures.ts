/**
 * Prop-only canvas textures. Everything that can reuse
 * `materials/proceduralTextures.ts` does (wood, prayer flags, pine foliage,
 * rock); this file only adds what does not exist there yet.
 */

import * as THREE from 'three';
import { mulberry32 } from '../../core/noise';
import { bakeAlphaCard } from '../../materials/proceduralTextures';

/**
 * Whole-tree silhouette for the distance LOD: a snow-laden conifer seen from the
 * side, drawn once into an alpha-tested card.
 *
 * A distant conifer is 95% silhouette and snow load; paying for 25 foliage cards
 * to render 8 screen pixels of it is the classic vegetation performance trap, and
 * the crossed-card version is indistinguishable past ~80 m.
 */
export function makeTreeBillboardTexture(size = 256): THREE.DataTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, size, size);
  const rand = mulberry32(30517);
  const cx = size * 0.5;

  // COLOUR NOTE. Everything below is authored in *sRGB display values*, because
  // the texture is flagged SRGBColorSpace and decoded in hardware. The previous
  // authoring painted needles #16301f / #1d3c26, which is 1-3% LINEAR
  // reflectance — blacker than asphalt. No sun, no ambient and no exposure can
  // rescue a 1% reflector, which is why these cards rendered as black specks and
  // why the fault was misread as a lighting bug for two rounds.
  //
  // What a snow-laden conifer at 300-600 m through alpine haze actually is:
  //   - MOSTLY SNOW. Every upward surface of every bough carries load; the dark
  //     needle mass is only visible as the shaded underside of each tier.
  //   - the needles themselves read desaturated blue-grey-green, ~#4a5f52 in
  //     shadow to ~#6a7d70 where the sky reaches them (7-15% linear).
  // Aerial perspective in PostFX then adds the distance haze on top; the texture
  // must NOT pre-bake it or near billboards go milky.
  const NEEDLE_DARK = '#4a5f52';
  const NEEDLE_LIT = '#6a7d70';
  // Opaque: at 2-4 screen pixels the snow load IS the tree, and every fraction of
  // alpha it gives up is coverage the distance mips cannot afford.
  const SNOW = '#eef5fc';

  // Trunk first, so foliage tiers overlap it. Frost-silvered bark, not tar.
  // #575046 is 8.6% linear — DARKER than the needle mass beside it (10.3%), and
  // the trunk is the one part of the card that is solidly opaque, so it is the
  // part that survives minification best. Making the most persistent feature the
  // darkest one is what turned a distant tree into a dark vertical dash. #6d665b
  // is 13.5% linear: still reads as wet, frost-streaked bark, but it can no longer
  // be the darkest thing on the mountain.
  g.fillStyle = '#6d665b';
  g.fillRect(cx - size * 0.016, size * 0.55, size * 0.032, size * 0.45);

  const tiers = 9;
  for (let t = tiers - 1; t >= 0; t--) {
    const f = t / (tiers - 1); // 0 = top
    // Jittered spacing and width. Evenly spaced tiers of equal width read as a
    // ladder once the card is mip-blurred down to a few pixels, which is a
    // different kind of wrong from a black speck but still wrong.
    const y = size * (0.1 + f * 0.86) + (rand() - 0.5) * size * 0.035;
    // Conifer profile: narrow at the crown, widest two thirds down, tucked at
    // the very bottom where the lowest boughs are buried in snow.
    const halfW =
      size * (0.045 + 0.33 * Math.pow(f, 0.85)) * (f > 0.9 ? 0.82 : 1) * (0.84 + rand() * 0.3);
    const drop = size * (0.055 + 0.055 * f) * (0.85 + rand() * 0.3);

    // Needle mass: a ragged skirt, drawn as a polygon so the outline is spiky.
    g.fillStyle = t % 2 === 0 ? NEEDLE_DARK : NEEDLE_LIT;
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
    // ALPHA DILATION. At 2-4 screen pixels a card is sampled from mip 5-6, where
    // a ragged silhouette's coverage has been averaged down to well under the
    // alphaTest threshold — the foliage vanishes and only the solid trunk column
    // survives, which is exactly the "broken vertical dashes" artefact. Stroking
    // the same path widens the opaque core by ~2% of the card on every edge, so
    // the reduced mips keep enough coverage to survive the test.
    g.lineWidth = size * 0.026;
    g.lineJoin = 'round';
    g.strokeStyle = g.fillStyle;
    g.stroke();

    // Snow load sitting on the upper surface of the tier. Two passes: a wide
    // shelf covering most of the tier (this is what makes the tree read as WHITE
    // at distance, which is what a laden conifer actually is) and a brighter
    // crest on top of it.
    g.fillStyle = SNOW;
    g.beginPath();
    g.moveTo(cx - halfW * 0.99, y + drop * 0.3);
    for (let k = -6; k <= 6; k++) {
      const u = (k / 6) * halfW * 1.0;
      g.lineTo(cx + u, y - drop * (0.4 - Math.abs(k) / 26) + (rand() - 0.5) * size * 0.012);
    }
    g.lineTo(cx + halfW * 0.99, y + drop * 0.28);
    g.closePath();
    g.fill();
    g.lineWidth = size * 0.02;
    g.strokeStyle = SNOW;
    g.stroke();

    // Individual pillows of snow caught along the bough tips, so the white edge
    // is lumpy rather than a clean sweep.
    g.fillStyle = '#fafdff';
    for (let k = 0; k < 7; k++) {
      const u = (rand() - 0.5) * 2 * halfW * 0.95;
      const r = size * (0.012 + rand() * 0.026) * (0.5 + f);
      g.beginPath();
      g.ellipse(cx + u, y - drop * 0.2 + (rand() - 0.5) * drop * 0.35, r * 1.6, r, 0, 0, Math.PI * 2);
      g.fill();
    }
  }

  // The stroke widening above only helps the mip levels a near-LOD card samples.
  // The far LOD samples mip 4-6, where the *background* of the card dominates every
  // average: a canvas stores transparent texels as premultiplied black, so those
  // mips were mixing this tree with black and delivering a dark speck no matter
  // what colour the needles were painted. bakeAlphaCard() floods the background
  // with the card's own colour and grows a soft alpha skirt; both are what make the
  // reduced mips resolve to "small pale snowy tree" instead of "dark dash".
  return bakeAlphaCard(c.getContext('2d')!, { alphaGrow: 3 });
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
