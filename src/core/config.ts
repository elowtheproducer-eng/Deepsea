/**
 * Speed modes, Redmi Note 13 Pro+ 5G hardware budgets,
 * Low/Medium/High Quality Presets, and live-tunable optics/tone-mapping parameters.
 */

import { DeviceBudget, DeviceModeName, QualityPreset, QualityTier, SpeedModeName } from '../types';
import { WORLD_SEED } from './hash';

export interface SpeedModeSpec {
  name: SpeedModeName;
  minMs: number;
  maxMs: number;
  defaultSlider: number;
}

export const SPEED_MODES: Record<SpeedModeName, SpeedModeSpec> = {
  CRAWL: { name: 'CRAWL', minMs: 0.1, maxMs: 10.0, defaultSlider: 0.45 },
  CRUISE: { name: 'CRUISE', minMs: 5.0, maxMs: 250.0, defaultSlider: 0.38 },
  WARP: { name: 'WARP', minMs: 250.0, maxMs: 50000.0, defaultSlider: 0.35 },
};

export const QUALITY_PRESETS: Record<QualityTier, QualityPreset> = {
  Low: {
    tier: 'Low',
    waveCount: 4,
    oceanGridSegments: 96,
    clipmapN: 128,
    clipmapRings: 5,
    beamSteps: 0,
    godRaySteps: 0,
    snowCount: 6000,
    plumeParticles: 160,
    detailMaps: false,
    postProcessing: false,
    aoEnabled: false,
    bloomEnabled: false,
    dofEnabled: false,
    chromaticAberration: false,
    seabedDisturbance: true,
    spawnScale: 0.55,
    maxSpawnRadiusM: 160,
    maxDpr: 1.5,
  },
  Medium: {
    tier: 'Medium',
    waveCount: 8,
    oceanGridSegments: 144,
    clipmapN: 192,
    clipmapRings: 6,
    beamSteps: 4,
    godRaySteps: 4,
    snowCount: 16000,
    plumeParticles: 360,
    detailMaps: true,
    postProcessing: true,
    aoEnabled: true,
    bloomEnabled: true,
    dofEnabled: false,
    chromaticAberration: true,
    seabedDisturbance: true,
    spawnScale: 1.0,
    maxSpawnRadiusM: 260,
    maxDpr: 2.0,
  },
  High: {
    tier: 'High',
    waveCount: 12,
    oceanGridSegments: 192,
    clipmapN: 256,
    clipmapRings: 6,
    beamSteps: 6,
    godRaySteps: 6,
    snowCount: 24000,
    plumeParticles: 640,
    detailMaps: true,
    postProcessing: true,
    aoEnabled: true,
    bloomEnabled: true,
    dofEnabled: true,
    chromaticAberration: true,
    seabedDisturbance: true,
    spawnScale: 1.65,
    maxSpawnRadiusM: 380,
    maxDpr: 2.2,
  },
};

export const DEVICE_BUDGETS: Record<DeviceModeName, DeviceBudget> = {
  Balanced: {
    name: 'Balanced',
    targetFps: 60,
    initialRenderScale: 0.75,
    clipmapN: 192,
    clipmapRings: 6,
    beamSteps: 4,
    snowCount: 16000,
    caustics: true,
    maxDpr: 2.0,
  },
  Detail: {
    name: 'Detail',
    targetFps: 40,
    initialRenderScale: 0.85,
    clipmapN: 256,
    clipmapRings: 6,
    beamSteps: 6,
    snowCount: 24000,
    caustics: true,
    maxDpr: 2.2,
  },
  Max: {
    name: 'Max',
    targetFps: 60,
    initialRenderScale: 0.85,
    clipmapN: 256,
    clipmapRings: 6,
    beamSteps: 6,
    snowCount: 24000,
    caustics: true,
    maxDpr: 2.2,
  },
  Cool: {
    name: 'Cool',
    targetFps: 30,
    initialRenderScale: 0.60,
    clipmapN: 128,
    clipmapRings: 5,
    beamSteps: 0,
    snowCount: 6000,
    caustics: false,
    maxDpr: 1.5,
  },
};

export const DEFAULT_CONFIG = {
  seed: WORLD_SEED,
  absorbR: 0.37,
  absorbG: 0.082,
  absorbB: 0.038,
  kdClear: 1.0,
  kdCoastal: 2.1,
  kdMurky: 4.5,
  torchLumensStd: 85,
  backscatterStrength: 0.085,
  snowDensity: 1.0,
  waveSteepness: 0.30,
  detailAmplitude: 1.0,
  tDark: 220,
  verticalExag: 1.0,
  darknessFidelity: 1.0,
  exposure: 1.18,
  godRayIntensity: 0.72,
  causticIntensity: 1.15,
  bloomStrength: 0.36,
  aoStrength: 0.45,
  dofStrength: 0.35,
  chromaticAberration: 0.0022,
};

export const CONFIG = { ...DEFAULT_CONFIG };

export function resetConfig() {
  Object.assign(CONFIG, DEFAULT_CONFIG);
}
