import type { GameContext, HUDService, QuizQuestion, System } from '../core/types';
import * as THREE from 'three';
import { QuestionBanner } from './QuestionBanner';
import { deathCard, loadingCard, victoryCard } from './screens';
import {
  ICON_CHECK,
  ICON_CLOSE,
  ICON_MENU,
  ICON_SOUND_OFF,
  ICON_SOUND_ON,
  escapeHtml,
  isCoarsePointer,
  pick,
  uiRoot,
} from './dom';

type ScreenKind = 'none' | 'title' | 'loading' | 'dead' | 'victory';

/** Matches DirectorSystem's respawn delay so the death card's bar lands on it. */
const RESPAWN_SECONDS = 1.7;

/**
 * DOM HUD. Crisp at any DPR, costs zero draw calls, free wrapping/localisation.
 *
 * Input safety: `.hud` is `pointer-events: none` and only leaf controls opt back
 * in. The HUD layer sits *above* the touch-control layer so its buttons win the
 * hit test, and modal screens cover the whole viewport with `pointer-events:auto`
 * which is what suppresses drag-to-look while a death/victory card is up.
 */
export class HUDSystem implements System, HUDService {
  readonly name = 'hud';
  readonly order = 90;

  private ctx!: GameContext;
  private root!: HTMLElement;
  private quiz = new QuestionBanner();
  private progressEl!: HTMLElement;
  private progressLabel!: HTMLElement;
  private progressPips!: HTMLElement;
  private bannerEl!: HTMLElement;
  private toastEl!: HTMLElement;
  private screenEl!: HTMLElement;
  private menuEl!: HTMLElement;
  private muteBtn!: HTMLButtonElement;
  private menuBtn!: HTMLButtonElement;

  private bootEl: HTMLElement | null = null;
  private bootBar: HTMLElement | null = null;
  private bootLabel: HTMLElement | null = null;

  private bannerTimer = 0;
  private toastTimer = 0;
  private mutePoll = 0;
  private screenKind: ScreenKind = 'none';
  private lastMuted: boolean | null = null;
  /** False until init() has built the DOM; guards the pre-boot progress calls. */
  private mounted = false;

  private checkpoint = 0;
  private total = 4;
  private question: QuizQuestion | null = null;
  /** Answer order as laid out on the platforms, supplied by `quiz:show`. */
  private displayAnswers: string[] | null = null;
  private lastWrong: { slot: number; text: string } | null = null;
  private disposers: Array<() => void> = [];
  private objectiveEl: HTMLElement | null = null;
  private objectiveTextEl: HTMLElement | null = null;
  private objectiveText = '';
  private objectiveClock = 0;

  /* ---------------------------------------------------------------- */

  init(ctx: GameContext): void {
    this.ctx = ctx;

    const root = (this.root = document.createElement('div'));
    root.className = 'hud';
    root.innerHTML = `
      <div class="hud-progress" data-el="progress" aria-label="Checkpoint progress">
        <span class="hud-progress-label" data-el="progresslabel"></span>
        <span class="hud-progress-pips" data-el="pips" aria-hidden="true"></span>
      </div>

      <div class="hud-tools">
        <button class="hud-icon-btn" type="button" data-el="mute" aria-pressed="false"
          aria-label="Mute sound" title="Mute sound (M)">${ICON_SOUND_ON}</button>
        <button class="hud-icon-btn" type="button" data-el="menubtn" aria-expanded="false"
          aria-label="Menu" title="Menu">${ICON_MENU}</button>
      </div>

      <div class="hud-menu" data-el="menu" role="dialog" aria-label="Menu" hidden>
        <div class="hud-menu-head">
          <strong>Menu</strong>
          <button class="hud-icon-btn hud-icon-btn--sm" type="button" data-el="menuclose"
            aria-label="Close menu">${ICON_CLOSE}</button>
        </div>
        <button class="ui-btn ui-btn--row" type="button" data-el="menumute">Sound: on</button>
        <button class="ui-btn ui-btn--row" type="button" data-el="menurestart">Restart the climb</button>
        <ul class="hud-menu-help">
          <li><b>Move</b><span data-el="helpmove">W A S D</span></li>
          <li><b>Jump</b><span data-el="helpjump">Space</span></li>
          <li><b>Look</b><span data-el="helplook">Mouse</span></li>
        </ul>
      </div>

      <div class="hud-objective" data-el="objective" aria-hidden="true">
        <span class="hud-objective-arrow"></span>
        <span class="hud-objective-text" data-el="objectivetext"></span>
      </div>

      <div class="hud-banner" data-el="banner" role="status" aria-live="polite"></div>
      <div class="hud-toast" data-el="toast" role="status" aria-live="polite"></div>
      <div class="hud-screen" data-el="screen"></div>
    `;
    // Question banner first in the DOM so it is the first thing a screen reader
    // reaches, and so the screens paint over it.
    root.insertBefore(this.quiz.root, root.firstChild);
    uiRoot().appendChild(root);

    this.progressEl = pick(root, 'progress');
    this.progressLabel = pick(root, 'progresslabel');
    this.progressPips = pick(root, 'pips');
    this.bannerEl = pick(root, 'banner');
    this.toastEl = pick(root, 'toast');
    this.screenEl = pick(root, 'screen');
    this.menuEl = pick(root, 'menu');
    this.objectiveEl = pick(root, 'objective');
    this.objectiveTextEl = pick(root, 'objectivetext');
    this.muteBtn = pick<HTMLButtonElement>(root, 'mute');
    this.menuBtn = pick<HTMLButtonElement>(root, 'menubtn');

    this.bootEl = document.querySelector<HTMLElement>('[data-boot]');
    this.bootBar = document.querySelector<HTMLElement>('[data-boot-bar]');
    this.bootLabel = document.querySelector<HTMLElement>('[data-boot-label]');

    if (isCoarsePointer() || ctx.input.isTouch) {
      pick(root, 'helpmove').textContent = 'Left stick';
      pick(root, 'helpjump').textContent = 'JUMP button';
      pick(root, 'helplook').textContent = 'Drag the right side';
    }

    this.mounted = true;
    this.wireControls();
    this.wireEvents(ctx);
    this.setProgress(0, ctx.services.get('director')?.totalCheckpoints ?? 4);
    this.syncMute(true);

    ctx.services.set('hud', this);
  }

  /* ---------------------------------------------------------------- */
  /* Wiring                                                           */
  /* ---------------------------------------------------------------- */

  private on<T extends HTMLElement>(el: T, type: string, fn: (e: Event) => void): void {
    el.addEventListener(type, fn);
    this.disposers.push(() => el.removeEventListener(type, fn));
  }

  private wireControls(): void {
    this.on(this.muteBtn, 'click', () => this.toggleMute());
    this.on(pick(this.root, 'menumute'), 'click', () => this.toggleMute());
    this.on(this.menuBtn, 'click', () => this.setMenu(!this.menuOpen));
    this.on(pick(this.root, 'menuclose'), 'click', () => this.setMenu(false));
    this.on(pick(this.root, 'menurestart'), 'click', () => {
      this.setMenu(false);
      this.restart();
    });

    // Clicks on the screen backdrop must not fall through to the game.
    this.on(this.screenEl, 'pointerdown', (e) => {
      if (this.screenKind !== 'none') e.stopPropagation();
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && this.menuOpen) this.setMenu(false);
    };
    window.addEventListener('keydown', onKey);
    this.disposers.push(() => window.removeEventListener('keydown', onKey));
  }

  private wireEvents(ctx: GameContext): void {
    const off = ctx.events;

    // The director shuffles answer order per run, so the authored order on the
    // QuizQuestion is NOT the on-platform order. Take the display order from the
    // event, otherwise the HUD letters disagree with the platforms.
    this.disposers.push(
      off.on('quiz:show', ({ checkpoint, question, answers }) => {
        this.displayAnswers = answers.slice();
        this.checkpoint = checkpoint;
        this.lastWrong = null;
        this.quiz.show(question, this.displayAnswers, checkpoint, this.total);
        this.setProgress(checkpoint, this.total);
      }),
    );

    this.disposers.push(off.on('quiz:hide', () => this.hideQuestion()));

    this.disposers.push(
      off.on('quiz:answered', ({ answerIndex, correct }) => {
        // `answerIndex` indexes the *authored* answers; map it into the shuffled
        // display order so the marked chip is the platform the player landed on.
        const authored = this.question?.answers?.[answerIndex];
        const slot = authored !== undefined ? this.quiz.indexOfAnswer(authored) : -1;
        if (slot >= 0) {
          this.quiz.mark(slot, correct);
          if (!correct) this.lastWrong = { slot, text: this.quiz.answerAt(slot) ?? '' };
        }
      }),
    );

    this.disposers.push(
      off.on('checkpoint:reached', ({ index }) => {
        this.setProgress(index, this.total);
      }),
    );

    this.disposers.push(
      off.on('player:died', ({ reason }) => {
        // The director registers its own `player:died` handler first and calls
        // screen('dead') before we learn the reason, so re-render in place.
        this.deathReason = reason;
        if (this.screenKind === 'dead') this.renderDeath();
      }),
    );

    this.disposers.push(
      off.on('player:respawned', ({ checkpoint }) => {
        this.screen('none');
        this.quiz.clearMarks();
        // The question is live again but the player's eyes are on the character,
        // so replay the banner's entrance rather than leaving it sitting there.
        if (this.quiz.isVisible) this.quiz.flash();
        this.lastWrong = null;
        this.setProgress(checkpoint, this.total);
      }),
    );

    this.disposers.push(
      off.on('flag:hoisted', () => {
        if (this.screenKind !== 'victory') {
          this.screen('victory', { deaths: ctx.services.get('director')?.deaths ?? 0 });
        }
      }),
    );

    this.disposers.push(
      off.on('game:started', () => {
        this.root.classList.add('is-playing');
        if (isCoarsePointer() || ctx.input.isTouch) {
          this.toast('Left stick to move \u00b7 drag the right side to look \u00b7 JUMP to leap', 4600);
        } else {
          this.toast('WASD to move \u00b7 Space to jump \u00b7 M to mute', 3600);
        }
      }),
    );
  }

  private deathReason: 'wrong-answer' | 'fall' = 'wrong-answer';

  /* ---------------------------------------------------------------- */
  /* HUDService                                                       */
  /* ---------------------------------------------------------------- */

  showQuestion(question: QuizQuestion, checkpoint: number, total: number): void {
    this.question = question;
    this.total = total;
    this.checkpoint = checkpoint;
    const answers = this.displayAnswers ?? question.answers;
    this.quiz.show(question.question, answers, checkpoint, total);
    this.setProgress(checkpoint, total);
  }

  hideQuestion(): void {
    this.quiz.hide();
  }

  setProgress(checkpoint: number, total: number): void {
    this.total = Math.max(1, total);
    const done = Math.max(0, Math.min(checkpoint, this.total));
    const at = Math.min(done + 1, this.total);
    // Two forms, one visible: CSS picks the short one when the chip would
    // otherwise be wider than the room left of the tool buttons. Both are plain
    // numbers, and the honest full state lives on the aria-label below.
    this.progressLabel.innerHTML =
      `<span class="hud-progress-full">Checkpoint ${at} of ${this.total}</span>` +
      `<span class="hud-progress-abbr">CP ${at}/${this.total}</span>`;
    this.progressEl.setAttribute('aria-label', `${done} of ${this.total} checkpoints cleared`);
    this.progressPips.innerHTML = Array.from({ length: this.total }, (_, i) => {
      const state = i < done ? 'is-done' : i === done ? 'is-active' : '';
      // A drawn tick, not just a colour, carries the cleared state.
      return `<i class="${state}">${i < done ? ICON_CHECK : ''}</i>`;
    }).join('');
  }

  toast(text: string, ms = 2200): void {
    this.toastEl.textContent = text;
    this.toastEl.classList.add('is-visible');
    this.toastTimer = ms / 1000;
  }

  banner(text: string, sub = '', ms = 3200): void {
    this.bannerEl.innerHTML = `<strong>${escapeHtml(text)}</strong>${
      sub ? `<em>${escapeHtml(sub)}</em>` : ''
    }`;
    this.bannerEl.classList.add('is-visible');
    this.bannerTimer = ms / 1000;
  }

  screen(s: ScreenKind, data?: Record<string, unknown>): void {
    this.screenKind = s;
    this.root.classList.toggle('has-screen', s === 'dead' || s === 'victory');

    // `title` and `loading` are the boot overlay in index.html — one source of
    // truth beats a second look-alike panel.
    if (s === 'title' || s === 'loading') {
      this.hideScreenEl();
      if (this.bootEl) {
        this.bootEl.classList.remove('is-hidden');
        this.bootEl.classList.toggle('is-ready', s === 'title');
      }
      if (s === 'loading' && !this.bootEl) {
        this.showScreenEl('loading', loadingCard(String(data?.label ?? 'Loading\u2026')));
      }
      return;
    }

    if (s === 'none') {
      this.hideScreenEl();
      this.bootEl?.classList.add('is-hidden');
      return;
    }

    if (s === 'dead') {
      this.deaths = Number(data?.deaths ?? this.deaths);
      this.renderDeath();
      return;
    }

    // victory
    this.deaths = Number(data?.deaths ?? this.deaths);
    this.quiz.hide();
    this.showScreenEl('victory', victoryCard({ deaths: this.deaths, total: this.total }));
    const replay = this.screenEl.querySelector<HTMLButtonElement>('[data-el="replay"]');
    const linger = this.screenEl.querySelector<HTMLButtonElement>('[data-el="linger"]');
    replay?.addEventListener('click', () => this.restart());
    linger?.addEventListener('click', () => this.screen('none'));
    this.focusFirst(replay);
  }

  /**
   * Safe to call before `init()`: main.ts pipes engine boot progress in here
   * while the systems (including this one) are still being constructed.
   */
  setLoadingProgress(p: number, label = ''): void {
    const pct = `${Math.round(Math.max(0, Math.min(1, p)) * 100)}%`;
    this.bootBar ??= document.querySelector<HTMLElement>('[data-boot-bar]');
    this.bootLabel ??= document.querySelector<HTMLElement>('[data-boot-label]');
    if (this.bootBar) this.bootBar.style.width = pct;
    if (this.bootLabel && label) this.bootLabel.textContent = prettyLabel(label);
    if (!this.mounted) return;
    const bar = this.screenEl.querySelector<HTMLElement>('[data-el="screenbar"]');
    if (bar) bar.style.width = pct;
    const txt = this.screenEl.querySelector<HTMLElement>('[data-el="screenlabel"]');
    if (txt && label) txt.textContent = prettyLabel(label);
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                        */
  /* ---------------------------------------------------------------- */

  private deaths = 0;

  private renderDeath(): void {
    this.showScreenEl(
      'dead',
      deathCard({
        reason: this.deathReason,
        checkpoint: this.ctx.services.get('director')?.checkpointIndex ?? this.checkpoint,
        total: this.total,
        deaths: this.deaths,
        wrongSlot: this.lastWrong?.slot,
        wrongText: this.lastWrong?.text,
      }),
    );
    const bar = this.screenEl.querySelector<HTMLElement>('.screen-respawn i');
    if (bar) bar.style.animationDuration = `${RESPAWN_SECONDS}s`;
  }

  private showScreenEl(kind: string, html: string): void {
    this.screenEl.dataset.kind = kind;
    this.screenEl.innerHTML = html;
    this.screenEl.classList.add('is-visible');
  }

  private hideScreenEl(): void {
    this.screenEl.classList.remove('is-visible');
    this.screenEl.innerHTML = '';
    delete this.screenEl.dataset.kind;
  }

  private focusFirst(el: HTMLElement | null | undefined): void {
    if (!el) return;
    // Wait a frame so the transition has begun; avoids a scroll jump on iOS.
    requestAnimationFrame(() => el.focus({ preventScroll: true }));
  }

  private restart(): void {
    const director = this.ctx.services.get('director');
    this.screen('none');
    this.quiz.clearMarks();
    this.quiz.hide();
    this.lastWrong = null;
    this.displayAnswers = null;
    this.question = null;
    this.deaths = 0;
    this.setProgress(0, this.total);
    if (director) {
      director.restart();
      this.ctx.services.get('audio')?.music('explore', 1.5);
      this.banner('From the foothills again', 'Four questions stand between you and the summit', 2800);
    } else {
      this.toast('Restart is not available yet');
    }
  }

  private toggleMute(): void {
    const audio = this.ctx.services.get('audio');
    if (!audio) return;
    audio.setMuted(!audio.muted);
    this.syncMute(true);
    if (!audio.muted) audio.play('ui-click');
  }

  private menuOpen = false;

  private setMenu(open: boolean): void {
    this.menuOpen = open;
    this.menuEl.hidden = !open;
    this.menuEl.classList.toggle('is-visible', open);
    this.menuBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      this.focusFirst(this.menuEl.querySelector<HTMLElement>('[data-el="menumute"]'));
      // A tap anywhere else dismisses it; registered async so this very gesture
      // does not immediately close the panel it just opened.
      setTimeout(() => {
        if (!this.menuOpen) return;
        const away = (e: Event) => {
          const t = e.target as Node | null;
          if (t && (this.menuEl.contains(t) || this.menuBtn.contains(t))) return;
          window.removeEventListener('pointerdown', away, true);
          this.setMenu(false);
        };
        window.addEventListener('pointerdown', away, true);
        this.disposers.push(() => window.removeEventListener('pointerdown', away, true));
      }, 0);
    }
  }

  /** Keeps the icon honest even when the user presses `M` (owned by main.ts). */
  private syncMute(force = false): void {
    const audio = this.ctx.services.get('audio');
    const muted = audio?.muted ?? false;
    if (!force && muted === this.lastMuted) return;
    this.lastMuted = muted;
    this.muteBtn.innerHTML = muted ? ICON_SOUND_OFF : ICON_SOUND_ON;
    this.muteBtn.setAttribute('aria-pressed', String(muted));
    this.muteBtn.setAttribute('aria-label', muted ? 'Unmute sound' : 'Mute sound');
    this.muteBtn.classList.toggle('is-off', muted);
    const row = this.root.querySelector<HTMLElement>('[data-el="menumute"]');
    if (row) row.textContent = muted ? 'Sound: off' : 'Sound: on';
  }

  update(dt: number): void {
    if (this.bannerTimer > 0) {
      this.bannerTimer -= dt;
      if (this.bannerTimer <= 0) this.bannerEl.classList.remove('is-visible');
    }
    if (this.toastTimer > 0) {
      this.toastTimer -= dt;
      if (this.toastTimer <= 0) this.toastEl.classList.remove('is-visible');
    }
    this.mutePoll -= dt;
    if (this.mutePoll <= 0) {
      this.mutePoll = 0.3;
      this.syncMute();
    }
    // 20 Hz is plenty for a navigation marker and cuts the DOM writes to a third.
    this.objectiveClock -= dt;
    if (this.objectiveClock <= 0) {
      this.objectiveClock = 0.05;
      this.updateObjective();
    }
  }

  /**
   * THE OBJECTIVE MARKER — "checkpoint 4 is just a big wall".
   *
   * It is a wall: 4.8 m of ice across the whole 68 m gully with four openings in
   * it. Every cue the world carries for those openings — portal towers, a column
   * of light, a breadcrumb ribbon — only helps a player who is already looking at
   * the right few metres of it. Stand 20 m off to one side, as the play-tester
   * did twice, and there is nothing on screen to tell you the openings exist.
   *
   * So the crossing gets a screen-space marker: a chevron pinned to the way
   * through with the distance under it, clamped to the edge of the frame with the
   * chevron rotated to point off-screen when the target is behind you. That is
   * the one cue that cannot be missed by looking the wrong way, and it works
   * identically on a phone.
   */
  private updateObjective(): void {
    const el = this.objectiveEl;
    if (!el) return;
    const director = this.ctx.services.get('director');
    const player = this.ctx.services.get('player');
    // Hidden on the title/death/victory screens and while a cinematic owns the
    // camera: the marker is a navigation aid, not decoration.
    if (!director || !player || this.screenKind !== 'none'
      || this.ctx.services.get('cameraRig')?.cinematic) {
      el.classList.remove('is-visible');
      return;
    }
    const target = director.objective(player.position);
    if (!target) {
      el.classList.remove('is-visible');
      return;
    }

    const camera = this.ctx.camera;
    _v.copy(target.position).project(camera);
    // `project` gives z > 1 for points behind the near plane; the x/y it returns
    // for those is mirrored, so flip it back before deciding which edge to pin to.
    const behind = _v.z > 1;
    let nx = behind ? -_v.x : _v.x;
    let ny = behind ? -_v.y : _v.y;

    const clamped = behind
      || Math.abs(nx) > OBJ_SAFE_X || ny > OBJ_SAFE_TOP || ny < OBJ_SAFE_BOTTOM;
    if (clamped) {
      // Push out along the direction to the target and stop at the safe frame.
      const len = Math.max(1e-3, Math.hypot(nx, ny));
      const scale = Math.min(OBJ_SAFE_X / Math.abs(nx || 1e-3), OBJ_SAFE_TOP / Math.abs(ny || 1e-3));
      nx *= scale;
      ny *= scale;
      // Rotation so the chevron points outwards, i.e. at the target.
      el.style.setProperty('--obj-rot', `${(Math.atan2(-ny, nx) * 180) / Math.PI + 90}deg`);
      void len;
    } else {
      el.style.setProperty('--obj-rot', '0deg');
    }
    el.classList.toggle('is-edge', clamped);

    // NDC (-1..1, y up) to pixels from the centre of the canvas (y down), applied
    // as a transform so nothing in the HUD has to be laid out again this frame.
    // Rounded to whole pixels: sub-pixel churn is what makes a promoted layer
    // re-rasterise on every single frame.
    const rect = this.ctx.renderer.domElement.getBoundingClientRect();
    el.style.setProperty('--obj-x', `${Math.round((nx * rect.width) / 2)}px`);
    el.style.setProperty('--obj-y', `${Math.round((-ny * rect.height) / 2)}px`);
    el.classList.add('is-visible');

    const dist = Math.round(player.position.distanceTo(target.position));
    const text = `${target.label} · ${dist} m`;
    if (text !== this.objectiveText) {
      this.objectiveText = text;
      if (this.objectiveTextEl) this.objectiveTextEl.textContent = text;
    }
  }

  dispose(): void {
    for (const d of this.disposers) d();
    this.disposers.length = 0;
    this.quiz.dispose();
    this.root.remove();
  }
}


/**
 * The engine reports progress using raw system names ("terrain", "postfx").
 * Turn them into something a player is happy to read while waiting.
 */
/** The frame the objective marker is allowed to sit inside, in NDC. Kept clear of
 *  the question banner at the top and the touch controls at the bottom. */
const OBJ_SAFE_X = 0.82;
const OBJ_SAFE_TOP = 0.3;
const OBJ_SAFE_BOTTOM = -0.6;

const _v = new THREE.Vector3();

const LOADING_TEXT: Record<string, string> = {
  sky: 'Raising the sky\u2026',
  terrain: 'Carving the mountain\u2026',
  props: 'Scattering rocks and prayer flags\u2026',
  weather: 'Letting the snow fall\u2026',
  character: 'Dressing the climber\u2026',
  flag: 'Stitching the Tiranga\u2026',
  player: 'Finding your footing\u2026',
  cameraRig: 'Setting up the camera\u2026',
  director: 'Writing the questions\u2026',
  finale: 'Planting the flagpole\u2026',
  hud: 'Drawing the HUD\u2026',
  touchControls: 'Fitting the controls\u2026',
  audio: 'Tuning the wind\u2026',
  postfx: 'Polishing the light\u2026',
  ready: 'Ready',
};

function prettyLabel(label: string): string {
  return LOADING_TEXT[label] ?? label;
}
