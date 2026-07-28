/**
 * SIGNAGE
 * =======
 * Canvas textures for everything the player has to *read*: the four answer
 * boards, their A/B/C/D medallions and the checkpoint markers.
 *
 * Legibility is a gameplay requirement here, not decoration — the player cannot
 * choose an answer they cannot read — so these are authored like road signs:
 *
 *  - high resolution (1536x568 for a 5.4x2.0 m board => ~285 px per metre, which
 *    still resolves at a 2x mobile DPR from the far side of the checkpoint)
 *  - opaque dark panel behind the glyphs, never text floating on the snow
 *  - auto-fitted font: the largest size from a ladder that fits in <=2 lines,
 *    so "15 August 1947" is huge and "Quit India Movement" is merely large
 *  - a dark outline on every glyph, so the text survives bloom and a white sky
 *  - generous padding, and a tricolour rule to tie it to the subject
 *
 * All colours are authored for the HDR/ACES post stack: the board material
 * multiplies these by a small factor (see BOARD_GAIN) so white reads as white
 * after tonemapping rather than as mid-grey against sunlit snow.
 */

import * as THREE from 'three';

/** Board panel pixel size. Aspect must match BOARD_W / BOARD_H in layout.ts. */
const BOARD_TEX_W = 1536;
const BOARD_TEX_H = 568;
/** Exported so the geometry side can be checked against it: layout.ts authors
 *  BOARD_W / BOARD_H in metres and stretched type is the failure mode. */
export const BOARD_TEX_ASPECT = BOARD_TEX_W / BOARD_TEX_H;
/** Left inset reserved for the letter medallion, in texture pixels. */
const BADGE_INSET = 400;

const SAFFRON = '#ff9933';
const GREEN = '#138808';
const PANEL_TOP = '#0d1a2b';
const PANEL_BOTTOM = '#05090f';

/** Emissive-ish gain applied by the board material; see platformKit. */
export const BOARD_GAIN = 2.1;

function ctx2d(w: number, h: number): CanvasRenderingContext2D {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (!g) throw new Error('[signage] 2d canvas context unavailable');
  return g;
}

function finish(g: CanvasRenderingContext2D, anisotropy = 8): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(g.canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = anisotropy;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export function roundRect(
  g: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + rr, y);
  g.arcTo(x + w, y, x + w, y + h, rr);
  g.arcTo(x + w, y + h, x, y + h, rr);
  g.arcTo(x, y + h, x, y, rr);
  g.arcTo(x, y, x + w, y, rr);
  g.closePath();
}

/** Greedy word wrap. Returns null when the text cannot fit in `maxLines`. */
function wrap(
  g: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] | null {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (g.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = w;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) return null;
  for (const l of lines) if (g.measureText(l).width > maxWidth) return null;
  return lines;
}

const FONT_STACK = '"Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif';

/** Largest font from the ladder whose wrapped text fits the box. */
function fitText(
  g: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
  ladder: readonly number[],
): { lines: string[]; size: number } {
  for (const size of ladder) {
    g.font = `800 ${size}px ${FONT_STACK}`;
    const lines = wrap(g, text, maxWidth, maxLines);
    if (lines) return { lines, size };
  }
  const size = ladder[ladder.length - 1];
  g.font = `800 ${size}px ${FONT_STACK}`;
  return { lines: [text], size };
}

/** Text with a dark outline, so it holds up against snow, bloom and shadow. */
function outlinedText(
  g: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  outline: number,
): void {
  g.lineJoin = 'round';
  g.lineWidth = outline;
  g.strokeStyle = 'rgba(2,5,10,0.92)';
  g.strokeText(text, x, y);
  g.fillText(text, x, y);
}

/* ------------------------------------------------------------------ */
/* Answer board                                                        */
/* ------------------------------------------------------------------ */

/**
 * One candidate answer, on its own board. The letter medallion is a separate
 * mesh laid over the reserved left inset — that way the director can reshuffle
 * which answer sits on which platform by swapping this map, without rebuilding
 * or re-baking anything, and the letters stay welded to their slot (matching the
 * HUD, which numbers by display order).
 */
export function makeAnswerBoardTexture(
  answer: string,
  anisotropy = 8,
  scale = 1,
): THREE.CanvasTexture {
  // Sixteen of these exist at once (four checkpoints x four candidates), so the
  // mobile tier renders them smaller. Everything below is authored in logical
  // pixels and the context is scaled once: measureText is unaffected by the CTM,
  // so the auto-fitted type keeps the same layout at every resolution.
  const g = ctx2d(Math.round(BOARD_TEX_W * scale), Math.round(BOARD_TEX_H * scale));
  if (scale !== 1) g.scale(scale, scale);
  const w = BOARD_TEX_W;
  const h = BOARD_TEX_H;

  // Panel.
  const grad = g.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, PANEL_TOP);
  grad.addColorStop(1, PANEL_BOTTOM);
  g.fillStyle = grad;
  roundRect(g, 0, 0, w, h, 34);
  g.fill();

  // Saffron frame.
  g.strokeStyle = SAFFRON;
  g.lineWidth = 12;
  roundRect(g, 10, 10, w - 20, h - 20, 28);
  g.stroke();

  // Tricolour rule along the bottom, inside the frame.
  const barY = h - 46;
  const barX = BADGE_INSET - 30;
  const barW = w - barX - 44;
  for (let i = 0; i < 3; i++) {
    g.fillStyle = [SAFFRON, '#f2f4f6', GREEN][i];
    g.fillRect(barX, barY + i * 6, barW, 5);
  }

  // Answer text.
  const textX = BADGE_INSET;
  const maxWidth = w - textX - 56;
  const { lines, size } = fitText(g, answer, maxWidth, 2, [132, 120, 108, 96, 86, 76, 68]);
  g.textAlign = 'left';
  g.textBaseline = 'middle';
  g.fillStyle = '#ffffff';
  const lineHeight = size * 1.12;
  const centreY = h / 2 - 14;
  const startY = centreY - ((lines.length - 1) * lineHeight) / 2;
  lines.forEach((line, i) => outlinedText(g, line, textX, startY + i * lineHeight, size * 0.14));

  return finish(g, anisotropy);
}

/** Saffron medallion carrying the slot letter. Four of these, shared by all
 *  checkpoints, because slot -> letter never changes. */
export function makeLetterTexture(slot: number, anisotropy = 8): THREE.CanvasTexture {
  const s = 320;
  const g = ctx2d(s, s);
  const c = s / 2;

  g.fillStyle = 'rgba(4,8,14,0.0)';
  g.fillRect(0, 0, s, s);

  // Disc with a dark ring, so it reads as a plaque and not a glow.
  g.beginPath();
  g.arc(c, c, c - 16, 0, Math.PI * 2);
  g.fillStyle = SAFFRON;
  g.fill();
  g.lineWidth = 14;
  g.strokeStyle = 'rgba(6,12,20,0.9)';
  g.stroke();

  g.beginPath();
  g.arc(c, c, c - 44, 0, Math.PI * 2);
  g.lineWidth = 6;
  g.strokeStyle = 'rgba(255,255,255,0.55)';
  g.stroke();

  g.font = `900 ${Math.round(s * 0.62)}px ${FONT_STACK}`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = '#10141b';
  g.fillText(String.fromCharCode(65 + slot), c, c + s * 0.03);

  return finish(g, anisotropy);
}

/* ------------------------------------------------------------------ */
/* Checkpoint marker                                                   */
/* ------------------------------------------------------------------ */

/** "CHECKPOINT 2 / 4" plate for the route cairn. */
export function makeCheckpointPlateTexture(
  index: number,
  total: number,
  anisotropy = 8,
): THREE.CanvasTexture {
  const w = 512;
  const h = 320;
  const g = ctx2d(w, h);

  g.fillStyle = 'rgba(9,17,28,0.92)';
  roundRect(g, 4, 4, w - 8, h - 8, 26);
  g.fill();
  g.strokeStyle = SAFFRON;
  g.lineWidth = 9;
  roundRect(g, 12, 12, w - 24, h - 24, 20);
  g.stroke();

  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = '#ffd9a8';
  g.font = `800 52px ${FONT_STACK}`;
  g.fillText('CHECKPOINT', w / 2, 84);

  g.fillStyle = '#ffffff';
  g.font = `900 150px ${FONT_STACK}`;
  outlinedText(g, String(index + 1), w / 2 - 34, h / 2 + 46, 14);

  g.fillStyle = SAFFRON;
  g.font = `800 74px ${FONT_STACK}`;
  g.fillText(`/${total}`, w / 2 + 78, h / 2 + 60);

  return finish(g, anisotropy);
}

/** Small tricolour pennant used on markers and rails. */
export function makePennantTexture(anisotropy = 4): THREE.CanvasTexture {
  const w = 128;
  const h = 96;
  const g = ctx2d(w, h);
  const bands = ['#ff9933', '#f7f7f7', '#138808'];
  for (let i = 0; i < 3; i++) {
    g.fillStyle = bands[i];
    g.fillRect(0, (i * h) / 3, w, h / 3);
  }
  // Frayed fly end.
  g.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 8; i++) {
    g.fillRect(w - 10 + (i % 3), (i * h) / 8, 10, h / 16);
  }
  g.globalCompositeOperation = 'source-over';
  return finish(g, anisotropy);
}


/* ------------------------------------------------------------------ */
/* Verdict stamps                                                      */
/* ------------------------------------------------------------------ */

/**
 * The stamp slapped over a board once the platform has been answered: a green
 * tick or a red cross. Colour alone is not enough (colour-blind players, and the
 * snow washes out hue at distance), so the shape carries the meaning too.
 */
export function makeVerdictTexture(kind: 'correct' | 'wrong', anisotropy = 8): THREE.CanvasTexture {
  const s = 256;
  const g = ctx2d(s, s);
  const c = s / 2;
  const ring = kind === 'correct' ? '#2fd06a' : '#ff3b30';

  g.beginPath();
  g.arc(c, c, c - 14, 0, Math.PI * 2);
  g.fillStyle = kind === 'correct' ? 'rgba(6,32,16,0.88)' : 'rgba(38,6,6,0.88)';
  g.fill();
  g.lineWidth = 16;
  g.strokeStyle = ring;
  g.stroke();

  g.strokeStyle = '#ffffff';
  g.lineWidth = 26;
  g.lineCap = 'round';
  g.beginPath();
  if (kind === 'correct') {
    g.moveTo(c - 54, c + 4);
    g.lineTo(c - 14, c + 46);
    g.lineTo(c + 58, c - 46);
  } else {
    g.moveTo(c - 44, c - 44);
    g.lineTo(c + 44, c + 44);
    g.moveTo(c + 44, c - 44);
    g.lineTo(c - 44, c + 44);
  }
  g.stroke();

  return finish(g, anisotropy);
}
