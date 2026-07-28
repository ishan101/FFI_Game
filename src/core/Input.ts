import type { InputState } from './types';

/**
 * Unified input. Keyboard/mouse and touch both write into a single InputState so
 * gameplay code never branches on device. The on-screen controls (owned by the UI
 * layer) push values in through `setVirtualStick` / `setVirtualButton` / `addLook`.
 *
 * `jumpPressed` and `interactPressed` are edge-triggered and cleared by
 * `endFrame()`, which the Engine calls after all systems have updated.
 */
export class Input {
  readonly state: InputState = {
    moveX: 0,
    moveY: 0,
    lookX: 0,
    lookY: 0,
    jump: false,
    jumpPressed: false,
    sprint: false,
    interact: false,
    interactPressed: false,
    anyPressed: false,
    isTouch: false,
  };

  private keys = new Set<string>();
  private virtualStick = { x: 0, y: 0, active: false };
  private virtualJump = false;
  private virtualSprint = false;
  private prevJump = false;
  private prevInteract = false;
  private pointerLocked = false;
  private disposers: Array<() => void> = [];
  /** Mouse look sensitivity in radians per CSS pixel. */
  lookSensitivity = 0.0026;
  touchLookSensitivity = 0.0055;
  enabled = true;

  constructor(private readonly el: HTMLElement) {
    this.state.isTouch = typeof window !== 'undefined' &&
      ('ontouchstart' in window || navigator.maxTouchPoints > 0);
    this.bind();
  }

  private bind(): void {
    type AllEvents = WindowEventMap & DocumentEventMap;
    const add = <K extends keyof AllEvents>(
      target: EventTarget,
      type: K,
      fn: (e: AllEvents[K]) => void,
      opts?: AddEventListenerOptions,
    ) => {
      target.addEventListener(type as string, fn as EventListener, opts);
      this.disposers.push(() => target.removeEventListener(type as string, fn as EventListener, opts));
    };

    add(window, 'keydown', (e) => {
      // Never swallow browser shortcuts or typing in inputs.
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      this.keys.add(e.code);
      if (PREVENT.has(e.code)) e.preventDefault();
    });
    add(window, 'keyup', (e) => this.keys.delete(e.code));
    add(window, 'blur', () => this.reset());

    // Mouse look: only while the pointer is captured, so UI stays clickable.
    add(document, 'pointerlockchange', () => {
      this.pointerLocked = document.pointerLockElement === this.el;
    });
    add(window, 'mousemove', (e) => {
      if (!this.pointerLocked || !this.enabled) return;
      this.state.lookX += e.movementX * this.lookSensitivity;
      this.state.lookY += e.movementY * this.lookSensitivity;
    });
  }

  requestPointerLock(): void {
    if (this.state.isTouch) return;
    void this.el.requestPointerLock?.();
  }

  /** Called by the touch UI. `x`,`y` in [-1,1]; y positive is forward. */
  setVirtualStick(x: number, y: number): void {
    this.virtualStick.x = x;
    this.virtualStick.y = y;
    this.virtualStick.active = x !== 0 || y !== 0;
  }

  setVirtualButton(button: 'jump' | 'sprint', down: boolean): void {
    if (button === 'jump') this.virtualJump = down;
    else this.virtualSprint = down;
  }

  /** Touch-drag camera look, in CSS pixels. */
  addLook(dx: number, dy: number): void {
    if (!this.enabled) return;
    this.state.lookX += dx * this.touchLookSensitivity;
    this.state.lookY += dy * this.touchLookSensitivity;
  }

  reset(): void {
    this.keys.clear();
    this.virtualStick.x = this.virtualStick.y = 0;
    this.virtualStick.active = false;
    this.virtualJump = false;
    this.virtualSprint = false;
    const s = this.state;
    s.moveX = s.moveY = s.lookX = s.lookY = 0;
    s.jump = s.jumpPressed = s.interact = s.interactPressed = s.sprint = false;
  }

  /** Resolve keyboard + virtual sources into the shared state. */
  beginFrame(): void {
    const s = this.state;
    if (!this.enabled) {
      s.moveX = s.moveY = 0;
      s.jump = s.jumpPressed = false;
      return;
    }
    const k = this.keys;
    let mx = (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0) - (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0);
    let my = (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0);

    if (this.virtualStick.active) {
      mx = this.virtualStick.x;
      my = this.virtualStick.y;
    }

    // Clamp to the unit disc so diagonal input is not faster.
    const len = Math.hypot(mx, my);
    if (len > 1) {
      mx /= len;
      my /= len;
    }
    s.moveX = mx;
    s.moveY = my;

    const jump = k.has('Space') || this.virtualJump;
    s.jumpPressed = jump && !this.prevJump;
    s.jump = jump;
    this.prevJump = jump;

    const interact = k.has('KeyE') || k.has('Enter');
    s.interactPressed = interact && !this.prevInteract;
    s.interact = interact;
    this.prevInteract = interact;

    s.sprint = k.has('ShiftLeft') || k.has('ShiftRight') || this.virtualSprint;
    s.anyPressed = k.size > 0 || this.virtualStick.active || this.virtualJump;
  }

  /** Clear per-frame accumulators. */
  endFrame(): void {
    this.state.lookX = 0;
    this.state.lookY = 0;
    this.state.jumpPressed = false;
    this.state.interactPressed = false;
  }

  dispose(): void {
    for (const d of this.disposers) d();
    this.disposers.length = 0;
  }
}

const PREVENT = new Set(['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
