/**
 * Procedural Tileable Detail Textures (Sand, Rock, Coral/Algae).
 * Packs tangent-space normal (RG), roughness (B), and micro-height/cavity (A)
 * into periodic 256x256 DataTextures using deterministic PCG hashing so
 * triplanar mapping has zero seams and zero external 404 image dependencies.
 */

import * as THREE from 'three';
import { hash2, WORLD_SEED } from '../core/hash';

export interface DetailTextureSet {
  sandDetailMap: THREE.DataTexture;
  rockDetailMap: THREE.DataTexture;
  coralDetailMap: THREE.DataTexture;
  dispose: () => void;
}

function periodicNoise(
  u: number,
  v: number,
  period: number,
  seed: number
): number {
  const x = u * period;
  const y = v * period;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);

  const x0 = ((ix % period) + period) % period;
  const y0 = ((iy % period) + period) % period;
  const x1 = (x0 + 1) % period;
  const y1 = (y0 + 1) % period;

  const a = hash2(x0, y0, seed);
  const b = hash2(x1, y0, seed);
  const c = hash2(x0, y1, seed);
  const d = hash2(x1, y1, seed);

  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function tileableFbm(u: number, v: number, basePeriod: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let period = basePeriod;
  for (let i = 0; i < octaves; i++) {
    sum += periodicNoise(u, v, period, seed + i * 73) * amp;
    norm += amp;
    amp *= 0.5;
    period *= 2;
  }
  return sum / Math.max(1e-4, norm);
}

function buildDetailTexture(
  size: number,
  maxAnisotropy: number,
  heightFn: (u: number, v: number) => { h: number; rough: number; cavity: number }
): THREE.DataTexture {
  const heights = new Float32Array(size * size);
  const roughs = new Float32Array(size * size);
  const cavities = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const res = heightFn(u, v);
      heights[idx] = res.h;
      roughs[idx] = res.rough;
      cavities[idx] = res.cavity;
    }
  }

  const data = new Uint8Array(size * size * 4);
  const strength = 2.8;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const idx = y * size + x;

      const dhdx = (heights[y * size + xp] - heights[y * size + xm]) * strength;
      const dhdy = (heights[yp * size + x] - heights[ym * size + x]) * strength;

      let nx = -dhdx;
      let ny = -dhdy;
      let nz = 1.0;
      const len = Math.hypot(nx, ny, nz);
      nx /= len;
      ny /= len;
      nz /= len;

      const p = idx * 4;
      data[p] = Math.max(0, Math.min(255, Math.round((nx * 0.5 + 0.5) * 255)));
      data[p + 1] = Math.max(0, Math.min(255, Math.round((ny * 0.5 + 0.5) * 255)));
      data[p + 2] = Math.max(0, Math.min(255, Math.round(roughs[idx] * 255)));
      data[p + 3] = Math.max(0, Math.min(255, Math.round(cavities[idx] * 255)));
    }
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = Math.min(8, Math.max(1, maxAnisotropy));
  tex.needsUpdate = true;
  return tex;
}

export function createDetailTextureSet(maxAnisotropy: number = 4): DetailTextureSet {
  const size = 256;

  // 1. Sand: current-aligned asymmetric ripples + fine carbonate grains
  const sandDetailMap = buildDetailTexture(size, maxAnisotropy, (u, v) => {
    const warp = tileableFbm(u, v, 4, 3, WORLD_SEED + 11) * 0.12;
    const phase = (u * 7.0 + v * 4.0 + warp * 4.0) * Math.PI * 2.0;
    // Asymmetric wave crest (steeper leeward face like real seabed sand ripples)
    const ripple = Math.sin(phase) * 0.65 + Math.sin(phase * 2.0 - 0.55) * 0.22;
    const grain = tileableFbm(u, v, 32, 3, WORLD_SEED + 29);
    const h = 0.5 + ripple * 0.28 + (grain - 0.5) * 0.22;
    const rough = Math.max(0.28, Math.min(0.92, 0.58 + (grain - 0.5) * 0.35 - ripple * 0.08));
    const cavity = Math.max(0.35, Math.min(1.0, 0.72 + ripple * 0.24 + (grain - 0.5) * 0.18));
    return { h, rough, cavity };
  });

  // 2. Rock: fractured basalt & limestone strata + pitting
  const rockDetailMap = buildDetailTexture(size, maxAnisotropy, (u, v) => {
    const macro = tileableFbm(u, v, 6, 4, WORLD_SEED + 101);
    const ridged = 1.0 - Math.abs(tileableFbm(u + macro * 0.1, v, 10, 3, WORLD_SEED + 203) * 2.0 - 1.0);
    const micro = tileableFbm(u, v, 28, 2, WORLD_SEED + 307);
    const h = macro * 0.45 + ridged * 0.40 + micro * 0.15;
    const rough = Math.max(0.22, Math.min(0.95, 0.62 - ridged * 0.22 + (micro - 0.5) * 0.25));
    const cavity = Math.max(0.25, Math.min(1.0, 0.48 + ridged * 0.42 + (macro - 0.5) * 0.25));
    return { h, rough, cavity };
  });

  // 3. Coral & Bio-crust: porous polyps & organic ridges
  const coralDetailMap = buildDetailTexture(size, maxAnisotropy, (u, v) => {
    const lobes = tileableFbm(u, v, 8, 3, WORLD_SEED + 503);
    const pores = Math.abs(Math.sin((u * 24.0 + lobes * 2.0) * Math.PI) * Math.cos((v * 24.0 - lobes * 2.0) * Math.PI));
    const micro = tileableFbm(u, v, 24, 2, WORLD_SEED + 607);
    const h = lobes * 0.5 + pores * 0.32 + micro * 0.18;
    const rough = Math.max(0.25, Math.min(0.90, 0.46 + (1.0 - pores) * 0.32));
    const cavity = Math.max(0.3, Math.min(1.0, 0.55 + pores * 0.35 + (lobes - 0.5) * 0.2));
    return { h, rough, cavity };
  });

  return {
    sandDetailMap,
    rockDetailMap,
    coralDetailMap,
    dispose: () => {
      sandDetailMap.dispose();
      rockDetailMap.dispose();
      coralDetailMap.dispose();
    },
  };
}
