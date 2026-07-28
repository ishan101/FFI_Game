import { ICON_CROSS, escapeHtml, slotLetter } from './dom';

/**
 * Full-screen state cards. Pure markup builders: they never touch the DOM
 * directly, so HUDSystem stays in charge of visibility and focus.
 *
 * Tone matters here. The audience is young, so a wrong answer is framed as a
 * retry with a nudge, not a punishment — and we deliberately do NOT reveal the
 * right answer, only the option that did not work, so the retry still teaches.
 */

export interface DeathData {
  reason: 'wrong-answer' | 'fall';
  /** Checkpoint the player is about to restart from, 0-indexed. */
  checkpoint: number;
  total: number;
  deaths: number;
  /** Display slot of the answer the player jumped onto, if any. */
  wrongSlot?: number;
  wrongText?: string;
}

export interface VictoryData {
  deaths: number;
  total: number;
}

const ENCOURAGE = [
  'Shake off the snow and try again.',
  'Every climber slips. Keep going.',
  'The mountain is patient. So are you.',
  'Dust yourself off, the summit is still there.',
];

export function deathCard(d: DeathData): string {
  const nudge = ENCOURAGE[Math.min(d.deaths, ENCOURAGE.length) - 1] ?? ENCOURAGE[0];
  const heading = d.reason === 'fall' ? 'That was a long slide!' : 'Not that platform';

  const detail =
    d.reason === 'fall'
      ? '<p>You lost your footing on the snow. The flag is safe — the climb starts again from your last checkpoint.</p>'
      : d.wrongText !== undefined
        ? `<p class="screen-pick">
             <span class="screen-pick-mark">${ICON_CROSS}</span>
             <span><span class="sr-only">Incorrect answer: </span>${
               d.wrongSlot !== undefined ? `<b>${escapeHtml(slotLetter(d.wrongSlot))}.</b> ` : ''
             }${escapeHtml(d.wrongText)}</span>
           </p>
           <p>Read the question at the top again and pick another platform.</p>`
        : '<p>Read the question at the top again and pick another platform.</p>';

  return `
    <div class="screen-card screen-card--dead" role="alertdialog" aria-labelledby="screen-dead-title">
      <p class="screen-eyebrow">Checkpoint ${d.checkpoint + 1} of ${d.total}</p>
      <h2 id="screen-dead-title">${escapeHtml(heading)}</h2>
      ${detail}
      <p class="screen-nudge">${escapeHtml(nudge)}</p>
      <div class="screen-respawn" aria-hidden="true"><i></i></div>
      <p class="screen-foot">Returning to checkpoint ${d.checkpoint + 1}&hellip;</p>
    </div>`;
}

export function victoryCard(d: VictoryData): string {
  // 15 drifting tricolour ribbons; CSS stops them dead under reduced motion.
  const confetti = Array.from({ length: 15 }, (_, i) => `<span style="--i:${i}"></span>`).join('');
  return `
    <div class="screen-confetti" aria-hidden="true">${confetti}</div>
    <div class="screen-card screen-card--victory" role="dialog" aria-labelledby="screen-win-title">
      <div class="screen-rule" aria-hidden="true"><i></i><i></i><i></i></div>
      <div class="screen-chakra" aria-hidden="true"><span></span></div>
      <p class="screen-eyebrow">15 August &middot; Summit reached</p>
      <h2 id="screen-win-title">Jai Hind!</h2>
      <p class="screen-lede">The Tiranga flies over the Himalaya. You carried it all the way up.</p>
      <dl class="screen-stats">
        <div><dt>Checkpoints</dt><dd>${d.total} of ${d.total}</dd></div>
        <div><dt>Questions right</dt><dd>${d.total}</dd></div>
        <div><dt>Falls</dt><dd>${Math.max(0, Math.floor(d.deaths))}</dd></div>
      </dl>
      <div class="screen-actions">
        <button class="ui-btn ui-btn--primary" type="button" data-el="replay">Climb again</button>
        <button class="ui-btn ui-btn--ghost" type="button" data-el="linger">Stay on the summit</button>
      </div>
      <p class="screen-foot screen-foot--quiet">
        India became independent on 15 August 1947.
      </p>
    </div>`;
}

export function loadingCard(label: string): string {
  return `
    <div class="screen-card screen-card--loading" role="status" aria-live="polite">
      <div class="screen-chakra screen-chakra--sm" aria-hidden="true"><span></span></div>
      <h2>Preparing the mountain</h2>
      <div class="screen-bar"><i data-el="screenbar"></i></div>
      <p class="screen-foot" data-el="screenlabel">${escapeHtml(label)}</p>
    </div>`;
}
