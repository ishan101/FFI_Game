import { ICON_CHECK, ICON_CROSS, ICON_UP, escapeHtml, pick, slotLetter } from './dom';

/**
 * The top-of-screen question banner — the one piece of UI the brief demands
 * ("question related to India's independence written at the top").
 *
 * Design notes
 * ------------
 * - The background is a near-opaque scrim, not a blur. The level is white snow
 *   under a bright sun; a translucent/blurred panel turns to mush against it and
 *   `backdrop-filter` is both expensive and unsupported in places. A solid dark
 *   slab with a tricolour top rule always reads.
 * - The letters A-D come from the *display* order handed to us by the director,
 *   which shuffles the answers per run. Rendering `QuizQuestion.answers` here
 *   would silently disagree with the in-world platform boards.
 * - Height is the scarce resource on a phone in landscape, so the layout goes
 *   2x2 in portrait and 4-across in short landscape, and every type size is
 *   fluid. Nothing is ever clipped: long answers wrap instead.
 */
export class QuestionBanner {
  readonly root: HTMLElement;
  private card: HTMLElement;
  private label: HTMLElement;
  private text: HTMLElement;
  private list: HTMLElement;
  private live: HTMLElement;
  private items: HTMLElement[] = [];
  private answers: string[] = [];
  private visible = false;

  constructor() {
    this.root = document.createElement('section');
    this.root.className = 'hud-quiz';
    this.root.setAttribute('aria-label', 'Checkpoint question');
    this.root.innerHTML = `
      <div class="hud-quiz-card" data-el="card">
        <div class="hud-quiz-rule" aria-hidden="true"><i></i><i></i><i></i></div>
        <p class="hud-quiz-label" data-el="label"></p>
        <h2 class="hud-quiz-text" data-el="text"></h2>
        <ol class="hud-answers" data-el="list"></ol>
        <p class="hud-quiz-hint">${ICON_UP} Jump onto the platform showing the right answer</p>
      </div>
      <p class="sr-only" data-el="live" role="status" aria-live="polite"></p>
    `;

    this.card = pick(this.root, 'card');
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
    this.label.textContent = `Checkpoint ${checkpoint + 1} of ${total}`;
    this.text.textContent = question;

    this.list.innerHTML = this.answers
      .map(
        (a, i) => `
        <li class="hud-answer" data-slot="${i}">
          <span class="hud-answer-key" aria-hidden="true">${escapeHtml(slotLetter(i))}</span>
          <span class="hud-answer-text">${escapeHtml(a)}</span>
          <span class="hud-answer-mark" aria-hidden="true"></span>
        </li>`,
      )
      .join('');
    this.items = Array.from(this.list.querySelectorAll<HTMLElement>('.hud-answer'));

    this.card.classList.remove('is-settled');
    this.visible = true;
    this.root.classList.add('is-visible');

    // One announcement carrying the whole question, so a screen reader does not
    // read four separate list mutations.
    const spoken = this.answers.map((a, i) => `${slotLetter(i)}. ${a}`).join('. ');
    this.live.textContent = `Checkpoint ${checkpoint + 1} of ${total}. ${question} ${spoken}`;
  }

  hide(): void {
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
}
