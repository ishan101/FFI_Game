import { ICON_CHEVRON, ICON_CHECK, ICON_CROSS, ICON_UP, escapeHtml, pick, slotLetter } from './dom';

/**
 * The top-of-screen question banner — the one piece of UI the brief demands
 * ("question related to India's independence written at the top").
 *
 * The 30% contract
 * ----------------
 * Play-testing killed the original card: on a short landscape window
 * (1024x400) it owned ~45% of the viewport and sat exactly on top of the four
 * answer platforms, so the player could not see what to jump onto. The camera
 * rig now frames the platforms in the lower 60% of the screen and the HUD
 * promises never to take more than the TOP 30% of viewport height. That budget
 * is enforced three ways:
 *
 *   1. Layout: compact type scale, one row of chips in landscape, no
 *      decoration that costs height.
 *   2. Two-stage presentation (below), so the tall state is transient.
 *   3. A hard `max-height` clamp in style.css that the card can never beat,
 *      with line clamping inside it. Belt and braces.
 *
 * Two-stage presentation
 * ----------------------
 * `show()` opens FULL — question plus all four answers — for a few seconds,
 * which is the reading phase (the player is still walking up to the gap). It
 * then collapses to a slim bar: the question on one line plus the four lettered
 * pills, which is all you need while you are actually aiming and jumping. The
 * full text stays retrievable from the peek toggle (tap / click / keyboard, and
 * hover on a mouse), and the marks still land on the pills.
 *
 * Two invariants that earlier bugs were made of:
 * - The letters A-D come from the *display* order handed to us by the director,
 *   which shuffles the answers per attempt. Rendering `QuizQuestion.answers`
 *   here would silently disagree with the in-world platform boards.
 * - The background is a near-opaque scrim, not a blur. The level is white snow
 *   under a bright sun; a translucent panel turns to mush against it.
 */

/** How long the full card stays up before it collapses to the slim bar. */
const FULL_STAGE_MS = 3200;
/** How long a peek lasts before it folds itself away again. */
const PEEK_MS = 5000;

export class QuestionBanner {
  readonly root: HTMLElement;
  private label: HTMLElement;
  private text: HTMLElement;
  private list: HTMLElement;
  private live: HTMLElement;
  private peek: HTMLButtonElement;
  private items: HTMLElement[] = [];
  private answers: string[] = [];
  private visible = false;
  private expanded = true;
  /** Player asked for the card and wants it to stay: survives every timer. */
  private pinned = false;
  /** The opening beat, or a keyboard peek: expanded until the timer fires. */
  private autoOpen = false;
  private hovering = false;
  /** A click while hovering must win over the hover, until the mouse leaves. */
  private hoverBlocked = false;
  private timer: number | null = null;

  constructor() {
    this.root = document.createElement('section');
    this.root.className = 'hud-quiz';
    this.root.setAttribute('aria-label', 'Checkpoint question');
    this.root.innerHTML = `
      <div class="hud-quiz-card" data-el="card">
        <div class="hud-quiz-rule" aria-hidden="true"><i></i><i></i><i></i></div>
        <div class="hud-quiz-body">
          <p class="hud-quiz-label" data-el="label"></p>
          <h2 class="hud-quiz-text" data-el="text"></h2>
          <ol class="hud-answers" data-el="list"></ol>
          <p class="hud-quiz-hint">${ICON_UP} Jump onto the platform showing the right answer</p>
        </div>
      </div>
      <!-- Sibling of the card, not a child: the card clips its own content to
           hold the height budget, and a child button's 44px tap ring would be
           clipped away with it. -->
      <button class="hud-quiz-peek" type="button" data-el="peek" aria-expanded="true"
        aria-label="Hide the answers">${ICON_CHEVRON}</button>
      <p class="sr-only" data-el="live" role="status" aria-live="polite"></p>
    `;

    this.label = pick(this.root, 'label');
    this.text = pick(this.root, 'text');
    this.list = pick(this.root, 'list');
    this.live = pick(this.root, 'live');
    this.peek = pick<HTMLButtonElement>(this.root, 'peek');

    // Sticky toggle: a tap opens the card and keeps it open until tapped again,
    // so a player who reads slowly is never fighting a timer.
    this.peek.addEventListener('click', () => {
      if (this.pinned) {
        this.pinned = false;
        this.autoOpen = false;
        // The pointer is still on the button after the click (and touch fires a
        // phantom mouseenter too); without this the hover rule would re-open
        // what the player just closed.
        this.hoverBlocked = true;
      } else {
        // Covers all three ways in: collapsed, opening beat, hover peek. The
        // click always means "keep this open".
        this.pinned = true;
        this.hoverBlocked = false;
      }
      this.apply();
    });
    // Mouse users get a free look without committing to a click.
    this.peek.addEventListener('mouseenter', () => {
      this.hovering = true;
      this.apply();
    });
    this.peek.addEventListener('mouseleave', () => {
      this.hovering = false;
      this.hoverBlocked = false;
      this.apply();
    });
    // Keyboard: tabbing to the toggle reveals the question for a while.
    this.peek.addEventListener('focus', () => {
      if (!this.expanded) this.openFor(PEEK_MS);
    });
  }

  get isVisible(): boolean {
    return this.visible;
  }

  /** `answers` MUST be the on-platform display order. */
  show(question: string, answers: string[], checkpoint: number, total: number): void {
    this.answers = answers.slice();
    this.label.textContent = `Checkpoint ${checkpoint + 1} of ${total}`;
    this.text.textContent = question;
    // Desktop tooltip for a question the slim bar had to trim.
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
    this.pinned = false;
    this.hoverBlocked = false;
    // Full for the reading beat, then out of the way of the platforms.
    this.openFor(FULL_STAGE_MS);

    // One announcement carrying the whole question, so a screen reader does not
    // read four separate list mutations.
    const spoken = this.answers.map((a, i) => `${slotLetter(i)}. ${a}`).join('. ');
    this.live.textContent = `Checkpoint ${checkpoint + 1} of ${total}. ${question} ${spoken}`;
  }

  hide(): void {
    this.clearTimer();
    if (!this.visible) return;
    this.visible = false;
    this.pinned = false;
    this.autoOpen = false;
    this.hovering = false;
    this.hoverBlocked = false;
    this.root.classList.remove('is-visible');
    this.live.textContent = '';
  }

  /**
   * Mark the answer the player jumped onto. Correctness is conveyed by a glyph
   * and a word as well as by colour, never colour alone. The marked chip is
   * pulled back into view so the player sees the verdict even from the slim bar.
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
    if (!this.pinned) this.openFor(FULL_STAGE_MS);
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

  /** Open the full card for `ms`, then fold back unless the player pinned it. */
  private openFor(ms: number): void {
    this.clearTimer();
    this.autoOpen = true;
    this.apply();
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.autoOpen = false;
      this.apply();
    }, ms);
  }

  /** One place decides the stage, so the three ways in cannot fight. */
  private apply(): void {
    const next = this.pinned || this.autoOpen || (this.hovering && !this.hoverBlocked);
    this.expanded = next;
    this.root.classList.toggle('is-collapsed', !next);
    this.peek.setAttribute('aria-expanded', String(next));
    const label = next ? 'Hide the answers' : 'Show the question and answers';
    this.peek.setAttribute('aria-label', label);
    this.peek.title = label;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
