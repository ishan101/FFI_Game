import type { QualitySettings, QualityTier } from './types';

const PRESETS: Record<QualityTier, Omit<QualitySettings, 'tier' | 'anisotropy'>> = {
  mobile: {
    dpr: 1.5,
    shadowMapSize: 1024,
    shadowCascades: 2,
    shadowSoftness: 1.2,
    terrainSegments: 128,
    terrainLodRings: 3,
    ssao: false,
    ssaoSamples: 0,
    bloom: true,
    dof: false,
    motionBlur: false,
    godRays: true,
    volumetricSteps: 12,
    taa: false,
    msaa: 0,
    snowParticles: 1400,
    clothIterations: 3,
    clothResolution: 12,
    parallaxSnow: false,
    iceReflections: false,
  },
  high: {
    dpr: 2,
    shadowMapSize: 2048,
    shadowCascades: 3,
    shadowSoftness: 1.0,
    terrainSegments: 256,
    terrainLodRings: 4,
    ssao: true,
    ssaoSamples: 12,
    bloom: true,
    dof: true,
    motionBlur: true,
    godRays: true,
    volumetricSteps: 24,
    taa: true,
    msaa: 0,
    snowParticles: 4000,
    clothIterations: 6,
    clothResolution: 18,
    parallaxSnow: true,
    iceReflections: true,
  },
  ultra: {
    dpr: 2,
    shadowMapSize: 4096,
    shadowCascades: 4,
    shadowSoftness: 0.85,
    terrainSegments: 384,
    terrainLodRings: 5,
    ssao: true,
    ssaoSamples: 24,
    bloom: true,
    dof: true,
    motionBlur: true,
    godRays: true,
    volumetricSteps: 40,
    taa: true,
    msaa: 0,
    snowParticles: 9000,
    clothIterations: 10,
    clothResolution: 26,
    parallaxSnow: true,
    iceReflections: true,
  },
};

function isMobileUA(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android|iPhone|iPad|iPod|Mobile|Silk/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
}

/** Rough device classification. Deliberately conservative: a wrong `ultra`
 *  guess costs far more than a wrong `high` guess. */
export function detectTier(): QualityTier {
  if (typeof window === 'undefined') return 'high';
  const override = new URLSearchParams(location.search).get('q');
  if (override === 'mobile' || override === 'high' || override === 'ultra') return override;

  if (isMobileUA()) return 'mobile';

  const cores = navigator.hardwareConcurrency ?? 4;
  const mem = (navigator as { deviceMemory?: number }).deviceMemory ?? 8;
  if (cores >= 8 && mem >= 8) return 'ultra';
  if (cores <= 4) return 'high';
  return 'high';
}

export function createQuality(tier: QualityTier = detectTier(), maxAnisotropy = 8): QualitySettings {
  return { tier, anisotropy: Math.min(maxAnisotropy, tier === 'mobile' ? 4 : 16), ...PRESETS[tier] };
}

/** Mutates `q` in place so every holder of the reference observes the change. */
export function applyTier(q: QualitySettings, tier: QualityTier, maxAnisotropy = 8): QualitySettings {
  Object.assign(q, createQuality(tier, maxAnisotropy));
  return q;
}

/**
 * Adaptive resolution governor. Keeps frame time inside a budget by scaling the
 * render resolution before sacrificing effects, which is far less visible.
 */
export class PerfGovernor {
  private samples: number[] = [];
  private cooldown = 0;
  scale = 1;
  constructor(
    private readonly targetMs = 16.7,
    private readonly minScale = 0.62,
  ) {}

  /** Returns true when the resolution scale changed. */
  update(frameMs: number, dt: number): boolean {
    this.samples.push(frameMs);
    if (this.samples.length > 45) this.samples.shift();
    this.cooldown -= dt;
    if (this.samples.length < 45 || this.cooldown > 0) return false;

    const sorted = [...this.samples].sort((a, b) => a - b);
    const p80 = sorted[Math.floor(sorted.length * 0.8)];
    const prev = this.scale;

    if (p80 > this.targetMs * 1.25) this.scale = Math.max(this.minScale, this.scale - 0.1);
    else if (p80 < this.targetMs * 0.7) this.scale = Math.min(1, this.scale + 0.05);

    if (this.scale !== prev) {
      this.cooldown = 1.5;
      this.samples.length = 0;
      return true;
    }
    return false;
  }
}
