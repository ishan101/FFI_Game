/**
 * Tiny DOM helpers shared by the HUD pieces.
 *
 * Everything that can ever contain authored or dynamic text goes through
 * `escapeHtml` before it is interpolated into an innerHTML template. Static
 * markup (icons, layout) is written inline; nothing else is.
 */

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ENTITIES[c]!);
}

/** `[data-el="key"]` lookup, throwing early if the template drifted. */
export function pick<T extends HTMLElement>(root: ParentNode, key: string): T {
  const el = root.querySelector(`[data-el="${key}"]`);
  if (!el) throw new Error(`[hud] missing element "${key}"`);
  return el as T;
}

/**
 * Where every overlay layer must be mounted.
 *
 * `#app` is `position: fixed`, which makes it a stacking context, so the boot
 * overlay's z-index is scoped *inside* it. Mounting the HUD or the touch layer
 * on `document.body` instead put them in the root context, where they painted
 * above `#app` regardless of their z-index — that is how the touch look-overlay
 * ended up covering the title screen's start button. Keeping every layer inside
 * `#app` puts the whole UI in one stacking context, so the z-index ladder in
 * style.css actually means something.
 */
export function uiRoot(): HTMLElement {
  return document.querySelector<HTMLElement>('#app') ?? document.body;
}

/** True for phones/tablets: coarse pointer with no hover. */
export function isCoarsePointer(): boolean {
  return typeof matchMedia !== 'undefined' && matchMedia('(hover: none) and (pointer: coarse)').matches;
}

/** Letter shown on both the HUD answer chip and the in-world platform board. */
export function slotLetter(slot: number): string {
  return String.fromCharCode(65 + slot);
}

/* ------------------------------------------------------------------ */
/* Inline icons — static markup, never user content.                  */
/* ------------------------------------------------------------------ */

export const ICON_SOUND_ON = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  <path d="M4 9.5h3L11.5 6v12L7 14.5H4z" />
  <path d="M15.2 8.6a4.6 4.6 0 0 1 0 6.8M18 6a8 8 0 0 1 0 12" fill="none" stroke-width="1.9" />
</svg>`;

export const ICON_SOUND_OFF = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  <path d="M4 9.5h3L11.5 6v12L7 14.5H4z" />
  <path d="M15.5 9.5l5 5m0-5l-5 5" fill="none" stroke-width="1.9" />
</svg>`;

export const ICON_MENU = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  <path d="M4 7h16M4 12h16M4 17h16" fill="none" stroke-width="1.9" />
</svg>`;

export const ICON_CLOSE = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  <path d="M6 6l12 12M18 6L6 18" fill="none" stroke-width="1.9" />
</svg>`;

/* Check / cross are drawn, not typed: a font that lacks U+2713 would render a
   tofu box, and these marks carry the correct/wrong meaning. */
export const ICON_CHECK = `<svg viewBox="0 0 24 24" class="mark-svg" aria-hidden="true" focusable="false">
  <path d="M5 13l4.2 4.4L19 7" fill="none" stroke-width="3" />
</svg>`;

export const ICON_CROSS = `<svg viewBox="0 0 24 24" class="mark-svg" aria-hidden="true" focusable="false">
  <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" fill="none" stroke-width="3" />
</svg>`;

/**
 * Chevron for the question banner's peek toggle. It points down when the card is
 * open ("fold this away") and CSS flips it when the card is collapsed.
 */
export const ICON_CHEVRON = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  <path d="M6 9.5l6 6 6-6" fill="none" stroke-width="2.4" />
</svg>`;

/** Small upward chevron used by the "jump onto the platform" hint. */
export const ICON_UP = `<svg viewBox="0 0 24 24" class="mark-svg" aria-hidden="true" focusable="false">
  <path d="M12 6l7 9H5z" />
</svg>`;
