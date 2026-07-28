import './style.css';
import { Engine } from './core/Engine';
import type { QualityTier } from './core/types';
import { SkySystem } from './world/SkySystem';
import { TerrainSystem } from './world/TerrainSystem';
import { PropsSystem } from './world/PropsSystem';
import { WeatherSystem } from './world/WeatherSystem';
import { CharacterSystem } from './player/CharacterSystem';
import { FlagSystem } from './player/FlagSystem';
import { PlayerSystem } from './player/PlayerSystem';
import { CameraRigSystem } from './camera/CameraRigSystem';
import { DirectorSystem } from './game/DirectorSystem';
import { FinaleSystem } from './game/FinaleSystem';
import { AudioSystem } from './audio/AudioSystem';
import { HUDSystem } from './ui/HUDSystem';
import { TouchControls } from './ui/TouchControls';
import { PostFXSystem } from './render/PostFXSystem';

const params = new URLSearchParams(location.search);
const canvas = document.querySelector<HTMLCanvasElement>('#game')!;

const engine = new Engine({
  canvas,
  tier: (params.get('q') as QualityTier | null) ?? undefined,
  capture: params.get('capture') === '1',
  debug: params.get('debug') === '1',
});

const audio = new AudioSystem();
const hud = new HUDSystem();

engine.add(
  new SkySystem(),
  new TerrainSystem(),
  new PropsSystem(),
  new WeatherSystem(),
  new CharacterSystem(),
  new FlagSystem(),
  new PlayerSystem(),
  new CameraRigSystem(),
  new DirectorSystem(),
  new FinaleSystem(),
  hud,
  new TouchControls(engine.input),
  audio,
  new PostFXSystem(),
);

/* ------------------------------------------------------------------ */

const boot = document.querySelector<HTMLElement>('[data-boot]')!;
const startBtn = document.querySelector<HTMLButtonElement>('[data-start]')!;

async function main(): Promise<void> {
  try {
    await engine.init((p, label) => hud.setLoadingProgress?.(p, label));
  } catch (err) {
    console.error('[boot] init failed', err);
    boot.innerHTML = `<div class="boot-error"><h2>Could not start</h2><pre>${String(err)}</pre></div>`;
    return;
  }

  boot.classList.add('is-ready');
  engine.start();

  // In capture mode the harness drives frames itself; skip the title gate.
  if (engine.ctx.flags.capture) {
    boot.classList.add('is-hidden');
    engine.ctx.events.emit('game:started', undefined);
  }
}

startBtn.addEventListener('click', async () => {
  boot.classList.add('is-hidden');
  // Audio must be unlocked inside the gesture handler or mobile browsers ignore it.
  await audio.unlock();
  audio.music('explore', 2);
  engine.input.requestPointerLock();
  engine.ctx.events.emit('game:started', undefined);
});

// Click the canvas to recapture the mouse after Escape.
canvas.addEventListener('click', () => {
  if (!engine.ctx.input.isTouch && boot.classList.contains('is-hidden')) {
    engine.input.requestPointerLock();
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) engine.input.reset();
});

window.addEventListener('keydown', (e) => {
  if (e.code === 'KeyM') audio.setMuted(!audio.muted);
  if (e.code === 'KeyR' && e.shiftKey) engine.ctx.services.get('director')?.restart();
});

void main();
