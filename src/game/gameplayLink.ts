/**
 * INTERNAL GAMEPLAY HANDSHAKE
 * ===========================
 * `GameEvents` is a fixed contract shared with the HUD and audio subsystems, so
 * the two gameplay systems cannot invent new events to talk to each other. They
 * need two things the event bus cannot express safely:
 *
 *  - the director must be able to *reset* the finale on restart (an event would
 *    have to be added to the contract, and "reset" has no listener anywhere
 *    else in the game),
 *  - the finale must share the director's PlatformKit rather than build a
 *    second copy of every procedural texture.
 *
 * Both interfaces live here so neither system imports the other's module, which
 * keeps the import graph acyclic.
 */

import type { PlatformKit } from './platformKit';

export interface FinaleHooks {
  /** Raise the flagpole out of the summit snow. Idempotent. */
  reveal(): void;
  /** Return to the pre-finale state: pole hidden, flag back in the boy's hand. */
  reset(): void;
}

/** The parts of DirectorSystem the finale is allowed to reach for. */
export interface DirectorInternals {
  attachFinale(f: FinaleHooks): void;
  readonly platformKit: PlatformKit;
}
