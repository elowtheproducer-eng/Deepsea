/**
 * Web Worker #1: Off-thread deterministic multi-layer cell spawner.
 * Generates 6 layered reef/pelagic/far-field buffers using deterministic PCG hashing:
 *  1) rocks (boulders & outcrops across reach)
 *  2) corals (branching/table corals & cold-water sponges)
 *  3) kelp (swaying kelp fronds & seagrass in sunlit/coastal zones)
 *  4) small (foreground <65m shells, sea fans, anemones & polyps)
 *  5) impostors (85m..maxSpawnRadiusM far-field reef/boulder cluster mounds)
 *  6) fish (GPU-driven schooling anchors + benthic crawlers + solo cruisers)
 */

import { DeterministicRng, hash2, WORLD_SEED } from '../core/hash';
import { heightAt } from '../terrain/heightfield';
import speciesData from '../data/species.mini.json';
import { SpeciesRecord } from '../types';

export interface SpawnRequest {
  requestId: number;
  camEast: number;
  camNorth: number;
  camH: number;
  originLat: number;
  originLon: number;
  reachMeters: number;
  maxSpawnRadiusM: number;
  spawnScale: number;
  maxRocks: number;
  maxCorals: number;
  maxKelp: number;
  maxSmall: number;
  maxImpostors: number;
  maxFish: number;
  timeOfDay: number;
  seed: number;
}

const SPECIES = speciesData as SpeciesRecord[];

function computeCellSize(radiusM: number): number {
  return radiusM < 60 ? 16 : 32;
}

self.onmessage = (e: MessageEvent<SpawnRequest>) => {
  const req = e.data;
  const maxR = Math.max(80, Math.min(420, req.maxSpawnRadiusM || 260));
  const nearReach = Math.min(maxR * 0.85, Math.max(32, req.reachMeters * 1.15));
  const cellSize = computeCellSize(nearReach);
  const spawnScale = Math.max(0.4, Math.min(2.0, req.spawnScale || 1.0));

  const minCx = Math.floor((req.camEast - nearReach) / cellSize);
  const maxCx = Math.floor((req.camEast + nearReach) / cellSize);
  const minCz = Math.floor((req.camNorth - nearReach) / cellSize);
  const maxCz = Math.floor((req.camNorth + nearReach) / cellSize);

  const STRIDE = 8;
  const FISH_STRIDE = 10;

  const rocks = new Float32Array(req.maxRocks * STRIDE);
  const corals = new Float32Array(req.maxCorals * STRIDE);
  const kelp = new Float32Array(req.maxKelp * STRIDE);
  const small = new Float32Array(req.maxSmall * STRIDE);
  const impostors = new Float32Array(req.maxImpostors * STRIDE);
  const fish = new Float32Array(req.maxFish * FISH_STRIDE);

  let rockCount = 0;
  let coralCount = 0;
  let kelpCount = 0;
  let smallCount = 0;
  let impostorCount = 0;
  let fishCount = 0;

  const nightFactor = 1.0 - Math.max(0, Math.cos(((req.timeOfDay - 12) / 12) * Math.PI));
  const dslShift = nightFactor * 220;

  for (let cz = minCz; cz <= maxCz; cz++) {
    for (let cx = minCx; cx <= maxCx; cx++) {
      const cellSeed = (Math.imul(cx, 73856093) ^ Math.imul(cz, 19349663) ^ req.seed) >>> 0;
      const rng = new DeterministicRng(cellSeed || WORLD_SEED);

      const cellCenterX = (cx + 0.5) * cellSize;
      const cellCenterZ = (cz + 0.5) * cellSize;
      const dx = cellCenterX - req.camEast;
      const dz = cellCenterZ - req.camNorth;
      const dist = Math.hypot(dx, dz);
      if (dist > nearReach) continue;

      // Smooth distance density falloff
      const distFalloff = 1.0 - Math.max(0, (dist - 35) / Math.max(40, nearReach - 35)) * 0.65;

      const centerY = heightAt(cellCenterX, cellCenterZ, req.originLat, req.originLon, 4, req.seed);
      const centerDepth = -centerY;
      const isShallowReef = centerDepth < 58;
      const patchCluster = hash2(Math.floor(cx / 2), Math.floor(cz / 2), req.seed + 71);

      // 1. Rocks & reef outcrops
      const rawRockTarget = Math.max(2, Math.round((isShallowReef ? 14 : 7) * spawnScale * distFalloff));
      const rockTarget = Math.min(rawRockTarget, req.maxRocks - rockCount);
      for (let i = 0; i < rockTarget; i++) {
        const wx = cx * cellSize + rng.next() * cellSize;
        const wz = cz * cellSize + rng.next() * cellSize;
        const wy = heightAt(wx, wz, req.originLat, req.originLon, 5, req.seed);
        const scale = rng.range(0.65, 3.6);
        const yaw = rng.range(0, Math.PI * 2);
        const tint = rng.range(0.75, 1.25);
        const off = rockCount * STRIDE;
        rocks[off] = wx;
        rocks[off + 1] = wy - scale * 0.20;
        rocks[off + 2] = wz;
        rocks[off + 3] = scale;
        rocks[off + 4] = yaw;
        rocks[off + 5] = (isShallowReef ? 0.40 : 0.22) * tint;
        rocks[off + 6] = (isShallowReef ? 0.36 : 0.23) * tint;
        rocks[off + 7] = (isShallowReef ? 0.30 : 0.24) * tint;
        rockCount++;
      }

      // 2. Corals & sponges (clustered in reefs, cold-water pale sponges deeper)
      const clusterBoost = isShallowReef ? (patchCluster > 0.30 ? 1.55 : 0.90) : 0.55;
      const rawCoralTarget = Math.max(isShallowReef ? 3 : 1, Math.round((isShallowReef ? 19 : 4) * spawnScale * distFalloff * clusterBoost));
      const coralTarget = Math.min(rawCoralTarget, req.maxCorals - coralCount);
      for (let i = 0; i < coralTarget; i++) {
        const wx = cx * cellSize + rng.next() * cellSize;
        const wz = cz * cellSize + rng.next() * cellSize;
        const wy = heightAt(wx, wz, req.originLat, req.originLon, 5, req.seed);
        const scale = isShallowReef ? rng.range(0.85, 2.95) : rng.range(0.35, 1.05);
        const yaw = rng.range(0, Math.PI * 2);
        const huePick = hash2(cx * 31 + i, cz * 17, req.seed);
        const off = coralCount * STRIDE;
        corals[off] = wx;
        corals[off + 1] = wy - 0.08;
        corals[off + 2] = wz;
        corals[off + 3] = scale;
        corals[off + 4] = yaw;
        if (isShallowReef) {
          if (huePick < 0.28) {
            corals[off + 5] = 0.96; corals[off + 6] = 0.44; corals[off + 7] = 0.36; // coral pink/orange
          } else if (huePick < 0.55) {
            corals[off + 5] = 0.92; corals[off + 6] = 0.74; corals[off + 7] = 0.24; // golden staghorn
          } else if (huePick < 0.78) {
            corals[off + 5] = 0.24; corals[off + 6] = 0.82; corals[off + 7] = 0.68; // teal acropora
          } else {
            corals[off + 5] = 0.72; corals[off + 6] = 0.38; corals[off + 7] = 0.82; // lavender sea fan
          }
        } else {
          corals[off + 5] = 0.72;
          corals[off + 6] = 0.78;
          corals[off + 7] = 0.84;
        }
        coralCount++;
      }

      // 3. Kelp fronds & seagrass in sunlit/coastal depth zone (< 54m)
      if (centerDepth > 2 && centerDepth < 54) {
        const kelpTarget = Math.min(
          Math.max(2, Math.round((patchCluster > 0.3 ? 11 : 4) * spawnScale * distFalloff)),
          req.maxKelp - kelpCount
        );
        for (let i = 0; i < kelpTarget; i++) {
          const wx = cx * cellSize + rng.next() * cellSize;
          const wz = cz * cellSize + rng.next() * cellSize;
          const wy = heightAt(wx, wz, req.originLat, req.originLon, 5, req.seed);
          const headroomM = Math.max(0.8, -wy - 1.2);
          const maxScaleForDepth = Math.max(0.55, Math.min(3.6, headroomM / 2.85));
          const minScaleForDepth = Math.min(1.1, maxScaleForDepth * 0.65);
          const scale = rng.range(minScaleForDepth, maxScaleForDepth);
          const yaw = rng.range(0, Math.PI * 2);
          const shade = rng.range(0.75, 1.2);
          const off = kelpCount * STRIDE;
          kelp[off] = wx;
          kelp[off + 1] = wy - 0.08;
          kelp[off + 2] = wz;
          kelp[off + 3] = scale;
          kelp[off + 4] = yaw;
          kelp[off + 5] = 0.16 * shade;
          kelp[off + 6] = 0.48 * shade;
          kelp[off + 7] = 0.22 * shade;
          kelpCount++;
        }
      }

      // 4. Foreground small detail (< 68 m): shells, sea stars, small fans & polyps
      if (dist < 68) {
        const smallTarget = Math.min(
          Math.round((isShallowReef ? 14 : 6) * spawnScale),
          req.maxSmall - smallCount
        );
        for (let i = 0; i < smallTarget; i++) {
          const wx = cx * cellSize + rng.next() * cellSize;
          const wz = cz * cellSize + rng.next() * cellSize;
          const wy = heightAt(wx, wz, req.originLat, req.originLon, 5, req.seed);
          const scale = rng.range(0.24, 0.68);
          const yaw = rng.range(0, Math.PI * 2);
          const huePick = rng.next();
          const off = smallCount * STRIDE;
          small[off] = wx;
          small[off + 1] = wy + 0.03;
          small[off + 2] = wz;
          small[off + 3] = scale;
          small[off + 4] = yaw;
          if (isShallowReef) {
            small[off + 5] = huePick < 0.4 ? 0.92 : huePick < 0.75 ? 0.95 : 0.35;
            small[off + 6] = huePick < 0.4 ? 0.78 : huePick < 0.75 ? 0.52 : 0.82;
            small[off + 7] = huePick < 0.4 ? 0.58 : huePick < 0.75 ? 0.22 : 0.74;
          } else {
            small[off + 5] = 0.52;
            small[off + 6] = 0.56;
            small[off + 7] = 0.60;
          }
          smallCount++;
        }
      }

      // 5. Fish schools & pelagic/benthic fauna
      const camDepth = Math.max(0, -req.camH);
      for (let s = 0; s < SPECIES.length && fishCount < req.maxFish; s++) {
        const sp = SPECIES[s];
        const minD = Math.max(0, sp.depthM.min - (sp.behavior === 'school' ? dslShift * 0.4 : 0));
        const maxD = sp.depthM.max;
        if (camDepth < minD - 45 || camDepth > maxD + 45) continue;

        const spawnChance = Math.min(1, sp.densityPerCell * 0.48 * spawnScale);
        if (rng.next() > spawnChance) continue;

        const isSchool = sp.behavior === 'school';
        const isBenthic = sp.behavior === 'bentho_crawler';
        const schoolCount = isSchool
          ? Math.min(Math.round(14 * spawnScale), req.maxFish - fishCount)
          : 1;

        const anchorX = cx * cellSize + rng.next() * cellSize;
        const anchorZ = cz * cellSize + rng.next() * cellSize;
        const seabedY = heightAt(anchorX, anchorZ, req.originLat, req.originLon, 4, req.seed);
        const minY = Math.max(seabedY + 1.0, -maxD);
        const maxY = Math.min(-Math.max(1.0, minD), -1.0);
        if (!isBenthic && minY >= maxY) continue;

        const anchorY = isBenthic ? seabedY + 0.55 : rng.range(minY, maxY);
        const schoolPhase = rng.range(0, Math.PI * 2);
        const schoolRadius = isSchool ? rng.range(5.5, 11.5) : rng.range(3.5, 8.0);
        const schoolSpeed = isBenthic ? 0.25 : rng.range(0.42, 0.92);

        for (let k = 0; k < schoolCount; k++) {
          const off = fishCount * FISH_STRIDE;
          const rawSizeM = rng.range(sp.sizeM.min, Math.min(sp.sizeM.max, sp.sizeM.typ * 1.35));
          const visualSizeM = rawSizeM < 0.45 ? Math.max(0.28, rawSizeM * 2.4) : rawSizeM;
          fish[off] = anchorX + (isSchool ? rng.range(-3.2, 3.2) : 0);
          fish[off + 1] = anchorY + (isBenthic ? 0 : rng.range(-1.2, 1.2));
          fish[off + 2] = anchorZ + (isSchool ? rng.range(-3.2, 3.2) : 0);
          fish[off + 3] = visualSizeM;
          fish[off + 4] = schoolPhase + k * 0.35;

          if (sp.palette === 'reef_gold') {
            fish[off + 5] = 0.96; fish[off + 6] = 0.74; fish[off + 7] = 0.20;
          } else if (sp.palette === 'abyssal_red') {
            fish[off + 5] = 0.76; fish[off + 6] = 0.16; fish[off + 7] = 0.14;
          } else if (sp.palette === 'biolum_cyan') {
            fish[off + 5] = 0.18; fish[off + 6] = 0.88; fish[off + 7] = 0.98;
          } else if (sp.palette === 'shark_grey') {
            fish[off + 5] = 0.44; fish[off + 6] = 0.48; fish[off + 7] = 0.54;
          } else {
            fish[off + 5] = 0.72; fish[off + 6] = 0.82; fish[off + 7] = 0.90;
          }
          fish[off + 8] = schoolRadius + (k % 4) * 0.9;
          fish[off + 9] = isBenthic ? -schoolSpeed : schoolSpeed;
          fishCount++;
        }
      }
    }
  }

  // 6. Far-field impostors / reef mounds (85m .. maxSpawnRadiusM) for rich horizon depth
  const impCell = 48;
  const minIx = Math.floor((req.camEast - maxR) / impCell);
  const maxIx = Math.floor((req.camEast + maxR) / impCell);
  const minIz = Math.floor((req.camNorth - maxR) / impCell);
  const maxIz = Math.floor((req.camNorth + maxR) / impCell);

  for (let iz = minIz; iz <= maxIz && impostorCount < req.maxImpostors; iz++) {
    for (let ix = minIx; ix <= maxIx && impostorCount < req.maxImpostors; ix++) {
      const cx = (ix + 0.5) * impCell;
      const cz = (iz + 0.5) * impCell;
      const d = Math.hypot(cx - req.camEast, cz - req.camNorth);
      if (d < Math.max(70, nearReach * 0.75) || d > maxR) continue;

      const impSeed = (Math.imul(ix, 83492791) ^ Math.imul(iz, 2971215073) ^ (req.seed + 313)) >>> 0;
      const rng = new DeterministicRng(impSeed || WORLD_SEED);
      const countInCell = Math.min(Math.round(3 * spawnScale), req.maxImpostors - impostorCount);

      for (let i = 0; i < countInCell; i++) {
        const wx = ix * impCell + rng.next() * impCell;
        const wz = iz * impCell + rng.next() * impCell;
        const wy = heightAt(wx, wz, req.originLat, req.originLon, 3, req.seed);
        const depth = -wy;
        const scale = rng.range(3.2, 6.8);
        const off = impostorCount * STRIDE;
        impostors[off] = wx;
        impostors[off + 1] = wy - scale * 0.25;
        impostors[off + 2] = wz;
        impostors[off + 3] = scale;
        impostors[off + 4] = rng.range(0, Math.PI * 2);
        if (depth < 60) {
          impostors[off + 5] = rng.range(0.32, 0.52);
          impostors[off + 6] = rng.range(0.36, 0.48);
          impostors[off + 7] = rng.range(0.28, 0.42);
        } else {
          impostors[off + 5] = 0.20;
          impostors[off + 6] = 0.22;
          impostors[off + 7] = 0.24;
        }
        impostorCount++;
      }
    }
  }

  const rocksOut = rocks.slice(0, rockCount * STRIDE);
  const coralsOut = corals.slice(0, coralCount * STRIDE);
  const kelpOut = kelp.slice(0, kelpCount * STRIDE);
  const smallOut = small.slice(0, smallCount * STRIDE);
  const impostorsOut = impostors.slice(0, impostorCount * STRIDE);
  const fishOut = fish.slice(0, fishCount * FISH_STRIDE);

  self.postMessage(
    {
      requestId: req.requestId,
      camEast: req.camEast,
      camNorth: req.camNorth,
      rocks: rocksOut,
      rockCount,
      corals: coralsOut,
      coralCount,
      kelp: kelpOut,
      kelpCount,
      small: smallOut,
      smallCount,
      impostors: impostorsOut,
      impostorCount,
      fish: fishOut,
      fishCount,
    },
    // @ts-expect-error Web Worker postMessage transferables
    [
      rocksOut.buffer,
      coralsOut.buffer,
      kelpOut.buffer,
      smallOut.buffer,
      impostorsOut.buffer,
      fishOut.buffer,
    ]
  );
};
