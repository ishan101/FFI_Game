import type { EventBus, GameEvents } from './types';

type Handler = (p: unknown) => void;

/** Minimal typed pub/sub. Handlers added during an emit are not called until the
 *  next emit, and removal during emit is safe (we iterate a copy). */
export function createEventBus(): EventBus {
  const map = new Map<string, Set<Handler>>();

  const on = <K extends keyof GameEvents>(k: K, fn: (p: GameEvents[K]) => void) => {
    let set = map.get(k as string);
    if (!set) map.set(k as string, (set = new Set()));
    set.add(fn as Handler);
    return () => void set!.delete(fn as Handler);
  };

  return {
    on,
    once<K extends keyof GameEvents>(k: K, fn: (p: GameEvents[K]) => void) {
      const dispose = on(k, (p) => {
        dispose();
        fn(p);
      });
      return dispose;
    },
    off<K extends keyof GameEvents>(k: K, fn: (p: GameEvents[K]) => void) {
      map.get(k as string)?.delete(fn as Handler);
    },
    emit<K extends keyof GameEvents>(k: K, p: GameEvents[K]) {
      const set = map.get(k as string);
      if (!set || set.size === 0) return;
      for (const fn of [...set]) {
        try {
          fn(p as unknown);
        } catch (err) {
          console.error(`[events] handler for "${String(k)}" threw`, err);
        }
      }
    },
  };
}
