import type { GameContext, System } from '../core/types';
import type { Input } from '../core/Input';
import { isCoarsePointer, uiRoot } from './dom';

/**
 * On-screen controls for phones and tablets.
 *
 * LAYERING / HIT-TESTING (this is where the first pass was broken)
 * ---------------------------------------------------------------
 * The old build put a full-screen `.touch-look` overlay with
 * `pointer-events: auto` on a layer *above* the HUD, which meant:
 *   - every HUD button (mute, menu, "climb again") was unreachable on touch,
 *     because the invisible look overlay ate the tap first;
 *   - a drag that began near the stick could start a look at the same time;
 *   - a second finger landing on the stick reassigned `stickId`, so the first
 *     finger's moves were ignored and the stick stuck.
 *
 * The fix has three parts:
 *   1. Z-ORDER: the touch layer sits *below* the HUD (`--z-touch` < `--z-hud`).
 *      HUD leaves opt into pointer events, so they win the hit test; the HUD
 *      root itself is `pointer-events: none` so empty HUD space falls through
 *      to the look zone. A modal screen (death/victory) is `pointer-events:auto`
 *      across the viewport, which is exactly what suppresses look/stick while
 *      a card is up. No JS coordination needed.
 *   2. DOM ORDER: the look zone is declared first and the stick zone and JUMP
 *      button after it, so within the touch layer the controls are painted and
 *      hit-tested above the look zone. A pointer that lands on the stick or on
 *      JUMP can therefore never also start a look.
 *   3. POINTER OWNERSHIP: each of move / look / jump owns at most one
 *      `pointerId`, claimed on `pointerdown` (ignored if already owned) and
 *      released on up/cancel/lostpointercapture. `setPointerCapture` on the
 *      owning element guarantees the move and up events keep arriving even when
 *      the finger slides outside the element, so move + look + jump work at the
 *      same time and nothing sticks.
 */
export class TouchControls implements System {
  readonly name = 'touchControls';
  readonly order = 91;

  private root?: HTMLElement;
  private stick?: HTMLElement;
  private knob?: HTMLElement;
  private moveZone?: HTMLElement;
  private lookZone?: HTMLElement;
  private jumpBtn?: HTMLElement;

  private moveId: number | null = null;
  private lookId: number | null = null;
  private jumpId: number | null = null;

  private origin = { x: 0, y: 0 };
  private lastLook = { x: 0, y: 0 };
  private radius = 56;
  private sprinting = false;
  private disposers: Array<() => void> = [];

  /** Ignore sub-pixel jitter so a resting thumb does not creep. */
  private static readonly DEADZONE = 0.14;
  /** Full deflection auto-sprints; no extra button to reach for. */
  private static readonly SPRINT_AT = 0.86;

  constructor(private readonly input: Input) {}

  init(ctx: GameContext): void {
    const coarse = isCoarsePointer();
    if (!coarse && !ctx.input.isTouch) return;

    const root = (this.root = document.createElement('div'));
    root.className = 'touch';
    // The controls are decoration for assistive tech; the real affordances are
    // the game's keyboard bindings and the HUD buttons.
    root.setAttribute('aria-hidden', 'true');
    root.innerHTML = `
      <div class="touch-look" data-el="look"></div>
      <div class="touch-move" data-el="move">
        <div class="touch-stick" data-el="stick">
          <span class="touch-stick-ring"></span>
          <span class="touch-stick-arrows"></span>
          <div class="touch-knob" data-el="knob"></div>
        </div>
      </div>
      <div class="touch-jump" data-el="jump"><span>JUMP</span></div>
      <button class="touch-recentre" data-el="recentre" type="button">FIND ME</button>
    `;
    // Must live inside #app: see uiRoot() for why body-mounting broke layering.
    uiRoot().appendChild(root);

    const q = (k: string) => root.querySelector<HTMLElement>(`[data-el="${k}"]`)!;
    this.lookZone = q('look');
    this.moveZone = q('move');
    this.stick = q('stick');
    this.knob = q('knob');
    this.jumpBtn = q('jump');

    this.bindMove(this.moveZone);
    this.bindLook(this.lookZone);
    this.bindJump(this.jumpBtn);
    this.bindGlobalGuards();

    /* THE WAY BACK. A play-tester on a phone: "the character is just lost after
     * checkpoint 1. I have not been able to figure out how to get the character
     * back." The look zone covers the whole screen, so any stray swipe moves the
     * camera, and there was no reset — on a keyboard you can at least flick the
     * mouse around until you find him. One tap now snaps the camera back behind
     * the boy, whatever state it is in. */
    const recentre = q('recentre');
    this.listen(recentre, 'pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      ctx.services.get('cameraRig')?.recentre();
    });

    // Hybrid laptops report `isTouch` but are driven with a mouse; only reveal
    // (and only start intercepting) once a real touch arrives.
    if (coarse) root.classList.add('is-active');
    else {
      const wake = (e: PointerEvent) => {
        if (e.pointerType === 'touch') {
          root.classList.add('is-active');
          window.removeEventListener('pointerdown', wake, true);
        }
      };
      window.addEventListener('pointerdown', wake, true);
      this.disposers.push(() => window.removeEventListener('pointerdown', wake, true));
    }

    this.disposers.push(
      ctx.events.on('game:started', () => root.classList.add('is-playing')),
      ctx.events.on('player:died', () => this.releaseAll()),
    );
  }

  /* ---------------------------------------------------------------- */
  /* Movement stick (dynamic: the base jumps to wherever the thumb lands) */
  /* ---------------------------------------------------------------- */

  private bindMove(zone: HTMLElement): void {
    this.listen(zone, 'pointerdown', (e) => {
      if (this.moveId !== null) return;
      e.preventDefault();
      this.moveId = e.pointerId;
      try {
        zone.setPointerCapture(e.pointerId);
      } catch {
        /* capture is best-effort; implicit touch capture still applies */
      }

      const zr = zone.getBoundingClientRect();
      const base = this.stick!;
      const size = base.offsetWidth || 112;
      const half = size / 2;
      // Recentre the visual stick under the thumb, clamped inside its zone so
      // the ring never hangs off the screen edge or under the notch.
      const cx = clamp(e.clientX - zr.left, half + 6, Math.max(half + 6, zr.width - half - 6));
      const cy = clamp(e.clientY - zr.top, half + 6, Math.max(half + 6, zr.height - half - 6));
      base.style.left = `${cx}px`;
      base.style.top = `${cy}px`;
      base.classList.add('is-active');

      this.origin = { x: zr.left + cx, y: zr.top + cy };
      this.radius = Math.max(28, half - 6);
      this.applyStick(e.clientX, e.clientY);
    });

    this.listen(zone, 'pointermove', (e) => {
      if (e.pointerId !== this.moveId) return;
      e.preventDefault();
      this.applyStick(e.clientX, e.clientY);
    });

    const end = (e: PointerEvent) => {
      if (e.pointerId !== this.moveId) return;
      this.moveId = null;
      this.resetStick();
    };
    this.listen(zone, 'pointerup', end);
    this.listen(zone, 'pointercancel', end);
    this.listen(zone, 'lostpointercapture', end);
  }

  private applyStick(cx: number, cy: number): void {
    let dx = cx - this.origin.x;
    let dy = cy - this.origin.y;
    const len = Math.hypot(dx, dy);
    if (len > this.radius) {
      dx = (dx / len) * this.radius;
      dy = (dy / len) * this.radius;
    }
    if (this.knob) this.knob.style.transform = `translate(-50%, -50%) translate(${dx}px, ${dy}px)`;

    let nx = dx / this.radius;
    let ny = dy / this.radius;
    let mag = Math.hypot(nx, ny);
    if (mag < TouchControls.DEADZONE) {
      nx = ny = 0;
      mag = 0;
    } else {
      // Rescale past the deadzone and ease the low end so fine walking is easy
      // while full tilt still means full speed.
      const t = (mag - TouchControls.DEADZONE) / (1 - TouchControls.DEADZONE);
      const eased = t * t * 0.35 + t * 0.65;
      nx = (nx / mag) * eased;
      ny = (ny / mag) * eased;
      mag = eased;
    }
    // Screen-down is +y, but "forward" should be up, hence the negation.
    this.input.setVirtualStick(nx, -ny);

    const sprint = mag >= TouchControls.SPRINT_AT;
    if (sprint !== this.sprinting) {
      this.sprinting = sprint;
      this.input.setVirtualButton('sprint', sprint);
      this.stick?.classList.toggle('is-sprint', sprint);
    }
  }

  private resetStick(): void {
    this.input.setVirtualStick(0, 0);
    if (this.sprinting) {
      this.sprinting = false;
      this.input.setVirtualButton('sprint', false);
    }
    if (this.knob) this.knob.style.transform = 'translate(-50%, -50%)';
    if (this.stick) {
      this.stick.classList.remove('is-active', 'is-sprint');
      this.stick.style.left = '';
      this.stick.style.top = '';
    }
  }

  /* ---------------------------------------------------------------- */
  /* Drag to look                                                     */
  /* ---------------------------------------------------------------- */

  private bindLook(zone: HTMLElement): void {
    this.listen(zone, 'pointerdown', (e) => {
      if (this.lookId !== null) return;
      e.preventDefault();
      this.lookId = e.pointerId;
      try {
        zone.setPointerCapture(e.pointerId);
      } catch {
        /* best effort */
      }
      this.lastLook = { x: e.clientX, y: e.clientY };
    });

    this.listen(zone, 'pointermove', (e) => {
      if (e.pointerId !== this.lookId) return;
      e.preventDefault();
      this.input.addLook(e.clientX - this.lastLook.x, e.clientY - this.lastLook.y);
      this.lastLook = { x: e.clientX, y: e.clientY };
    });

    const end = (e: PointerEvent) => {
      if (e.pointerId === this.lookId) this.lookId = null;
    };
    this.listen(zone, 'pointerup', end);
    this.listen(zone, 'pointercancel', end);
    this.listen(zone, 'lostpointercapture', end);
  }

  /* ---------------------------------------------------------------- */
  /* Jump                                                             */
  /* ---------------------------------------------------------------- */

  private bindJump(btn: HTMLElement): void {
    this.listen(btn, 'pointerdown', (e) => {
      if (this.jumpId !== null) return;
      e.preventDefault();
      this.jumpId = e.pointerId;
      try {
        btn.setPointerCapture(e.pointerId);
      } catch {
        /* best effort */
      }
      this.input.setVirtualButton('jump', true);
      btn.classList.add('is-down');
      vibrate(8);
    });

    const end = (e: PointerEvent) => {
      if (e.pointerId !== this.jumpId) return;
      this.jumpId = null;
      this.input.setVirtualButton('jump', false);
      btn.classList.remove('is-down');
    };
    this.listen(btn, 'pointerup', end);
    this.listen(btn, 'pointercancel', end);
    this.listen(btn, 'lostpointercapture', end);
  }

  /* ---------------------------------------------------------------- */

  /**
   * Kill the browser gestures that make a canvas game feel broken on iOS:
   * double-tap zoom, pinch zoom, long-press callouts and text selection.
   * (`touch-action: none` and `user-select: none` in CSS cover the rest.)
   */
  private bindGlobalGuards(): void {
    const stop = (e: Event) => {
      if (e.cancelable) e.preventDefault();
    };
    const add = (type: string) => {
      document.addEventListener(type, stop, { passive: false });
      this.disposers.push(() => document.removeEventListener(type, stop));
    };
    add('gesturestart');
    add('gesturechange');
    add('dblclick');
    add('contextmenu');
    add('selectstart');

    // A second tap within ~320ms anywhere in the play area is iOS's zoom
    // gesture; swallowing the tail of it keeps the viewport put.
    let lastTouch = 0;
    const onTouchEnd = (e: TouchEvent) => {
      const now = performance.now();
      // `cancelable` is false once the browser has committed to a gesture;
      // calling preventDefault then only produces a console warning.
      if (now - lastTouch < 320 && e.cancelable) e.preventDefault();
      lastTouch = now;
    };
    document.addEventListener('touchend', onTouchEnd, { passive: false });
    this.disposers.push(() => document.removeEventListener('touchend', onTouchEnd));

    const blur = () => this.releaseAll();
    window.addEventListener('blur', blur);
    document.addEventListener('visibilitychange', blur);
    this.disposers.push(() => {
      window.removeEventListener('blur', blur);
      document.removeEventListener('visibilitychange', blur);
    });
  }

  /** Drop every held control; used on blur, death and hide. */
  private releaseAll(): void {
    this.moveId = this.lookId = null;
    if (this.jumpId !== null) {
      this.jumpId = null;
      this.input.setVirtualButton('jump', false);
      this.jumpBtn?.classList.remove('is-down');
    }
    this.resetStick();
  }

  private listen<K extends keyof HTMLElementEventMap>(
    el: HTMLElement,
    type: K,
    fn: (e: HTMLElementEventMap[K]) => void,
  ): void {
    const handler = fn as EventListener;
    el.addEventListener(type, handler, { passive: false });
    this.disposers.push(() => el.removeEventListener(type, handler));
  }

  dispose(): void {
    this.releaseAll();
    for (const d of this.disposers) d();
    this.disposers.length = 0;
    this.root?.remove();
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function vibrate(ms: number): void {
  const nav = navigator as Navigator & { vibrate?: (p: number | number[]) => boolean };
  try {
    nav.vibrate?.(ms);
  } catch {
    /* unsupported or blocked by the user's settings */
  }
}
