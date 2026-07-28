import { ICON_CHECK, ICON_CROSS, ICON_UP, escapeHtml, pick, slotLetter } from './dom';

/**
 * The top-of-screen question banner — the one piece of UI the brief demands
 * ("question related to India's independence written at the top").
 *
 * WHAT THIS FILE IS NOT ALLOWED TO DO AGAIN
 * -----------------------------------------
 * A previous pass met the height budget by collapsing the card, a few seconds
 * after it appeared, to a slim bar carrying the question and four *bare*
 * lettered chips: A B C D, no answer text. It measured beautifully and it
 * destroyed the feature — a letter cannot be matched to a platform, so the
 * player had nothing to choose with. Free screen space is worthless if the
 * information the player needs is gone.
 *
 * So: while a question is live, all four answers are on screen WITH their text,
 * at every viewport size. There is no collapsed state and nothing to re-open.
 *
 * The 30% contract, kept anyway
 * -----------------------------
 * The camera rig frames the answer platforms in the lower 60% of the screen and
 * the banner promises never to own more than the TOP 30% of viewport height.
 * That still holds, by layout rather than by hiding:
 *   - one compact type scale, a 2x2 answer grid in portrait and a single row of
 *     four in short landscape;
 *   - a hard `max-height` clamp in style.css as the backstop;
 *   - and a priority rule inside the card: the head (question) is the only
 *     shrinkable flex child, so when a freak-long question meets the clamp it
 *     is the QUESTION that loses lines. The answers are `flex: 0 0 auto`.
 * Measured live, all four answers showing: 15-22% of viewport height across
 * 1024x734, 1024x400, 844x390, 390x844, 360x640 and 1600x900.
 *
 * Being noticed
 * -------------
 * Play-testing: "the question comes in the air, and is easy to miss". The card
 * therefore arrives with a drop/overshoot, a single white flash and two
 * expanding rings (~1s, all transform/opacity), and the saffron "?" seal keeps
 * a slow pulse for as long as the question is live, so a player who looked away
 * can still tell at a glance. `flash()` replays the entrance — the HUD calls it
 * on a respawn onto the same question.
 *
 * Two invariants that earlier bugs were made of:
 * - The letters A-D come from the *display* order handed to us by the director,
 *   which shuffles the answers per attempt. Rendering `QuizQuestion.answers`
 *   here would silently disagree with the in-world platform boards.
 * - The background is a near-opaque scrim, not a blur. The level is white snow
 *   under a bright sun; a translucent panel turns to mush against it.
 */

/** Length of the entrance beat; the class comes off a little after it ends. */
const ENTER_MS = 900;

export class QuestionBanner {
  readonly root: HTMLElement;
  private label: HTMLElement;
  private text: HTMLElement;
  private list: HTMLElement;
  private live: HTMLElement;
  private items: HTMLElement[] = [];
  private answers: string[] = [];
  private visible = false;
  private enterTimer: number | null = null;

  constructor() {
    this.root = document.createElement('section');
    this.root.className = 'hud-quiz';
    this.root.setAttribute('aria-label', 'Checkpoint question');
    this.root.innerHTML = `
      <div class="hud-quiz-card">
        <div class="hud-quiz-rule" aria-hidden="true"><i></i><i></i><i></i></div>
        <div class="hud-quiz-head">
          <span class="hud-quiz-seal" aria-hidden="true">?</span>
          <div class="hud-quiz-q">
            <p class="hud-quiz-label" data-el="label"></p>
            <h2 class="hud-quiz-text" data-el="text"></h2>
          </div>
        </div>
        <ol class="hud-answers" data-el="list"></ol>
        <p class="hud-quiz-hint">${ICON_UP} Jump onto the platform showing the right answer</p>
      </div>
      <p class="sr-only" data-el="live" role="status" aria-live="polite"></p>
    `;

    this.label = pick(this.root, 'label');
    this.text = pick(this.root, 'text');
    this.list = pick(this.root, 'list');
    this.live = pick(this.root, 'live');
  }

  get isVisible(): boolean {
    return this.visible;
  }

  /** `answers` MUST be the on-platform display order. */
  show(question: string, answers: string[], checkpoint: number, total: number): void {
    this.answers = answers.slice();
    // "live" is the persistent affordance in words; the seal pulses beside it.
    this.label.textContent = `Question ${checkpoint + 1} of ${total} \u00b7 live`;
    this.text.textContent = question;
    // Tooltip for the rare question the two-line clamp had to trim.
    this.text.title = question;

    this.list.innerHTML = this.answers
      .map(
        (a, i) => `
        <li class="hud-answer" data-slot="${i}" title="${escapeHtml(a)}">
          <span class="hud-answer-key" aria-hidden="true">${escapeHtml(slotLetter(i))}</span>
          <span class="hud-answer-text">${escapeHtml(a)}</span>
          <span class="hud-answer-mark" aria-hidden="true"></span>
        </li>`,
      )
      .join('');
    this.items = Array.from(this.list.querySelectorAll<HTMLElement>('.hud-answer'));

    this.visible = true;
    this.root.classList.add('is-visible');
    this.flash();

    // One announcement carrying the whole question, so a screen reader does not
    // read four separate list mutations.
    const spoken = this.answers.map((a, i) => `${slotLetter(i)}. ${a}`).join('. ');
    this.live.textContent = `Question ${checkpoint + 1} of ${total}. ${question} ${spoken}`;
  }

  /**
   * Replay the entrance beat. Used when the same question becomes actionable
   * again (respawn after a wrong jump) — the player's eyes are on the character,
   * not on the top of the screen.
   */
  flash(): void {
    this.clearTimer();
    this.root.classList.remove('is-enter');
    // Force a style flush so re-adding the class restarts the animations.
    void this.root.offsetWidth;
    this.root.classList.add('is-enter');
    this.enterTimer = window.setTimeout(() => {
      this.enterTimer = null;
      this.root.classList.remove('is-enter');
    }, ENTER_MS + 120);
  }

  hide(): void {
    this.clearTimer();
    this.root.classList.remove('is-enter');
    if (!this.visible) return;
    this.visible = false;
    this.root.classList.remove('is-visible');
    this.live.textContent = '';
  }

  /**
   * Mark the answer the player jumped onto. Correctness is conveyed by a glyph
   * and a word as well as by colour, never colour alone.
   */
  mark(slot: number, correct: boolean): void {
    const item = this.items[slot];
    if (!item) return;
    item.classList.add(correct ? 'is-correct' : 'is-wrong');
    const mark = item.querySelector<HTMLElement>('.hud-answer-mark');
    if (mark) mark.innerHTML = correct ? ICON_CHECK : ICON_CROSS;
    const sr = document.createElement('span');
    sr.className = 'sr-only';
    sr.textContent = correct ? ' correct' : ' not correct';
    item.appendChild(sr);
    if (!correct) item.setAttribute('aria-disabled', 'true');
  }

  /** Clear per-attempt marks when the player respawns onto the same question. */
  clearMarks(): void {
    for (const item of this.items) {
      item.classList.remove('is-correct', 'is-wrong');
      item.removeAttribute('aria-disabled');
      const mark = item.querySelector<HTMLElement>('.hud-answer-mark');
      if (mark) mark.innerHTML = '';
      for (const sr of Array.from(item.querySelectorAll('.sr-only'))) sr.remove();
    }
  }

  /** Text of a display slot, used by the death card to name the wrong pick. */
  answerAt(slot: number): string | null {
    return this.answers[slot] ?? null;
  }

  indexOfAnswer(text: string): number {
    return this.answers.indexOf(text);
  }

  dispose(): void {
    this.clearTimer();
  }

  /* ---------------------------------------------------------------- */

  private clearTimer(): void {
    if (this.enterTimer !== null) {
      window.clearTimeout(this.enterTimer);
      this.enterTimer = null;
    }
  }
}
