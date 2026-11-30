/**
 * GPU Geometry Clipmap Terrain (Crack-Free + Triplanar Detail + Seabed Disturbance).
 * - Static ring buffers created once per (N, rings, beamSteps, godRaySteps) config,
 *   split into 12 angular sectors.
 * - Inner hole overlaps parent ring by 2 cells so discrete snapping never opens a gap.
 * - Dedicated vertical drop-down skirt strips on ALL outer borders, inner hole borders,
 *   and sector boundaries so neither snapping nor sector culling ever reveals cracks.
 * - Geomorphing via effCell = mix(uCell, uCell * 2.0, morph) matches parent ring heights.
 * - Fragment shader blends multi-octave fBm/ridged strata, current-aligned sand ripples,
 *   triplanar procedural normal/roughness detail maps, and GPU seabed disturbance trails.
 */

import * as THREE from 'three';
import { TERRAIN_OCTAVES } from './heightfield';
import { computeExactLattice } from '../world/coords';
import { Reach, SonarState } from '../types';
import { CONFIG } from '../core/config';
import {
  WATER_UNIFORMS_GLSL,
  WATER_SHADE_GLSL,
  PROCEDURAL_NOISE_GLSL,
  WaterUniforms,
  buildAnalyticBeamGlsl,
} from '../shaders/waterCommon.glsl';

interface SectorMesh {
  mesh: THREE.Mesh;
  dirX: number;
  dirZ: number;
  midRadiusNorm: number;
  halfChordNorm: number;
}

interface ClipmapRing {
  ringIndex: number;
  group: THREE.Group;
  geometry: THREE.BufferGeometry;
  sectors: SectorMesh[];
  material: THREE.ShaderMaterial;
  enabled: boolean;
  cellSize: number;
  innerRadius: number;
  outerRadius: number;
}

const SECTOR_COUNT = 12;

function buildClipmapVertexShader(maxOctaves: number): string {
  const octFreqs = TERRAIN_OCTAVES.map((o) => o.freq.toFixed(6)).join(', ');
  const octAmps = TERRAIN_OCTAVES.map((o) => o.amp.toFixed(4)).join(', ');
  const octRidged = TERRAIN_OCTAVES.map((o) => (o.ridged ? '1.0' : '0.0')).join(', ');

  return /* glsl */ `
precision highp float;
precision highp int;

in vec2 aGrid;
in float aSkirt;

uniform vec2 uSnapRel;
uniform vec2 uCamWorldXZ;
uniform float uCell;
uniform float uRingHalfSpan;
uniform float uWorldLat;
uniform float uWorldLon;
uniform float uVerticalExag;
uniform float uDetailAmp;
uniform float uMicroEnabled;
uniform float uSeaLevel;
uniform vec2 uOrigIntF[10];
uniform vec2 uOrigFrac[10];
uniform sampler2D uDisturbanceMap;
uniform vec2 uDisturbOrigin;
uniform float uDisturbSpan;

out vec4 vA; // xyz = normal, w = predictedMask (Honest Map)
out vec4 vB; // xyz = camera-relative pos, w = view dist
out vec4 vC; // x = worldY, y = slope, z = cavity, w = skirt/border debug flag

const float OCT_FREQ[10] = float[10](${octFreqs});
const float OCT_AMP[10] = float[10](${octAmps});
const float OCT_RIDGED[10] = float[10](${octRidged});

uint pcg(uint v) {
  uint s = v * 747796405u + 2891336453u;
  uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}

float hash2(ivec2 c, uint seed) {
  uint hx = uint(c.x) * 1597334677u;
  uint hz = pcg(uint(c.y) + 0x9E3779B9u);
  return float(pcg(hx ^ hz ^ seed)) * (1.0 / 4294967295.0);
}

vec3 smoothNoiseDeriv(vec2 localXZ, int octIdx, float freq) {
  vec2 q = localXZ * freq + uOrigFrac[octIdx];
  vec2 fl = floor(q);
  ivec2 cell = ivec2(round(uOrigIntF[octIdx])) + ivec2(fl);
  vec2 f = q - fl;
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 du = 6.0 * f * (1.0 - f);

  uint seed = uint(${CONFIG.seed}) + uint(octIdx) * 101u;
  float a = hash2(cell, seed);
  float b = hash2(cell + ivec2(1, 0), seed);
  float c = hash2(cell + ivec2(0, 1), seed);
  float d = hash2(cell + ivec2(1, 1), seed);

  float k0 = a;
  float k1 = b - a;
  float k2 = c - a;
  float k3 = a - b - c + d;

  float val = k0 + k1 * u.x + k2 * u.y + k3 * u.x * u.y;
  float dx = (k1 + k3 * u.y) * du.x * freq;
  float dz = (k2 + k3 * u.x) * du.y * freq;
  return vec3(val, dx, dz);
}

float macroBathymetry(vec2 worldXZ) {
  float lat = uWorldLat + worldXZ.y / 111319.49;
  float cosLat = max(0.08, cos(radians(uWorldLat)));
  float lon = uWorldLon + worldXZ.x / (111319.49 * cosLat);

  float dDeans = length(vec2((lat - 23.10639) * 111319.0, (lon + 75.00861) * 102400.0));
  if (dDeans < 2500.0) {
    float shaft = dDeans < 65.0 ? -202.0 * (1.0 - pow(dDeans / 65.0, 3.0)) : 0.0;
    float bank = -12.0 - 0.08 * max(0.0, dDeans - 120.0);
    return min(bank, shaft - 6.0);
  }

  float dMariana = length(vec2((lat - 11.373) * 111319.0, (lon - 142.591) * 109100.0));
  if (dMariana < 35000.0) {
    return -10920.0 + min(4800.0, dMariana * 0.22);
  }

  float dGbr = length(vec2((lat + 18.287) * 111319.0, (lon - 147.699) * 105700.0));
  if (dGbr < 8000.0) {
    return -14.0 - max(0.0, dGbr - 800.0) * 0.04;
  }

  float dTitanic = length(vec2((lat - 41.73) * 111319.0, (lon + 49.95) * 83000.0));
  if (dTitanic < 15000.0) {
    return -3810.0 + sin(dTitanic * 0.0005) * 65.0;
  }

  float dFalse = length(vec2((lat + 34.135) * 111319.0, (lon - 18.586) * 92100.0));
  if (dFalse < 12000.0) {
    return -36.0 - dFalse * 0.015;
  }

  float basin = -2600.0 + 2250.0 * cos(lat * 0.14) * sin(lon * 0.14);
  float ridge = sin(lon * 0.35 + cos(lat * 0.22)) * 950.0;
  return min(-28.0, basin + ridge);
}

void main() {
  vec2 localXZ = uSnapRel + aGrid * uCell;
  vec2 worldXZ = uCamWorldXZ + localXZ;
  float cheb = max(abs(aGrid.x * uCell), abs(aGrid.y * uCell));
  float morph = smoothstep(uRingHalfSpan * 0.72, uRingHalfSpan * 0.96, cheb);
  // Geomorph effective cell size so ring outer border matches parent ring Nyquist cutoff
  float effCell = mix(uCell, uCell * 2.0, morph);

  float lat = uWorldLat + worldXZ.y / 111319.49;
  float cosLat = max(0.08, cos(radians(uWorldLat)));
  float lon = uWorldLon + worldXZ.x / (111319.49 * cosLat);
  float dDeans = length(vec2((lat - 23.10639) * 111319.0, (lon + 75.00861) * 102400.0));
  float dGbr = length(vec2((lat + 18.287) * 111319.0, (lon - 147.699) * 105700.0));
  float shallowDamp = min(1.0, dDeans < 400.0 ? max(0.05, (dDeans - 30.0) / 370.0) : (dGbr < 2000.0 ? 0.08 : 1.0));

  float tidSample = smoothNoiseDeriv(localXZ, 0, 0.00045).x;
  float predictedMask = smoothstep(0.35, 0.78, tidSample);
  float tidAmp = mix(0.65, 1.25, predictedMask);

  float relief = 0.0;
  vec2 grad = vec2(0.0);
  float cavity = 0.0;

  for (int i = 0; i < ${maxOctaves}; i++) {
    float freq = OCT_FREQ[i];
    float nyquist = smoothstep(4.0 * effCell, 8.0 * effCell, 1.0 / freq);
    float microGate = i >= 5 ? uMicroEnabled : 1.0;
    float bandScale = i < 2 ? shallowDamp : tidAmp;
    float weight = OCT_AMP[i] * uDetailAmp * nyquist * microGate * bandScale;

    vec3 nd = smoothNoiseDeriv(localXZ, i, freq);
    float s = nd.x * 2.0 - 1.0;
    float val = s;
    vec2 dval = nd.yz * 2.0;

    if (OCT_RIDGED[i] > 0.5) {
      float signS = s >= 0.0 ? 1.0 : -1.0;
      val = (1.0 - abs(s)) * 2.0 - 1.0;
      dval = -signS * dval * 2.0;
    }

    relief += val * weight;
    grad += dval * weight;
    if (i >= 4) cavity += val * 0.2;
  }

  vec3 normal = normalize(vec3(-grad.x * uVerticalExag, 1.0, -grad.y * uVerticalExag));
  float worldY = min(-4.0, macroBathymetry(worldXZ) + relief) * uVerticalExag;

  // Apply GPU-simulated seabed disturbance displacement (carved wake + raised berm on sediment)
  vec2 distUv = (worldXZ - uDisturbOrigin) / max(1.0, uDisturbSpan) + 0.5;
  if (distUv.x > 0.02 && distUv.x < 0.98 && distUv.y > 0.02 && distUv.y < 0.98) {
    vec4 distSample = texture(uDisturbanceMap, distUv);
    float sedMask = smoothstep(0.55, 0.92, normal.y);
    float trailDepth = distSample.r * 0.34;
    float bermHeight = distSample.b * 0.14;
    worldY += (bermHeight - trailDepth) * sedMask;
  }

  // Dedicated vertical skirt drop along outer ring border, inner hole border, and sector boundaries
  float skirtDrop = aSkirt * max(0.65, uCell * 3.0);
  worldY -= skirtDrop;

  vec4 mvPos = modelViewMatrix * vec4(localXZ.x, worldY, localXZ.y, 1.0);
  float dist = length(mvPos.xyz);

  vA = vec4(normal, predictedMask);
  vB = vec4(localXZ.x, worldY - cameraPosition.y, localXZ.y, dist);
  vC = vec4(worldY, 1.0 - normal.y, clamp(0.5 - cavity, 0.0, 1.0), max(aSkirt, morph * 0.5));

  gl_Position = projectionMatrix * mvPos;
}
`;
}

function buildClipmapFragmentShader(beamSteps: 0 | 4 | 6, godRaySteps: 0 | 4 | 6): string {
  return /* glsl */ `
precision mediump float;
precision mediump int;

${WATER_UNIFORMS_GLSL}
${PROCEDURAL_NOISE_GLSL}
${buildAnalyticBeamGlsl(beamSteps, godRaySteps)}
${WATER_SHADE_GLSL}

in vec4 vA;
in vec4 vB;
in vec4 vC;

uniform highp vec3 uCamRelPos;
uniform highp vec2 uCamWorldXZ;
uniform sampler2D uSandDetailMap;
uniform sampler2D uRockDetailMap;
uniform sampler2D uCoralDetailMap;
uniform sampler2D uDisturbanceMap;
uniform highp vec2 uDisturbOrigin;
uniform highp float uDisturbSpan;

out vec4 fragColor;

// Triplanar detail sampling: returns vec4(nx_world, nz_world, roughness, cavity)
mediump vec4 sampleTriplanar(sampler2D tex, highp vec3 wPos, mediump vec3 N, highp float scale) {
  mediump vec3 w = pow(abs(N), vec3(4.0));
  w /= max(0.001, w.x + w.y + w.z);
  mediump vec4 tx = texture(tex, wPos.zy * scale);
  mediump vec4 ty = texture(tex, wPos.xz * scale);
  mediump vec4 tz = texture(tex, wPos.xy * scale);
  return tx * w.x + ty * w.y + tz * w.z;
}

void main() {
  mediump vec3 N = normalize(vA.xyz);
  mediump float predictedMask = vA.w;
  highp float worldY = vC.x;
  mediump float slope = vC.y;
  mediump float cavity = vC.z;
  mediump float seamFlag = vC.w;

  highp vec2 xz = vB.xz + uCamWorldXZ;
  highp vec3 wPos = vec3(xz.x, worldY, xz.y);
  mediump float depthBelow = max(0.0, uSeaLevel - worldY);

  // Multi-octave fBm + ridged rock strata & macro biome patches (replaces simple sine waves)
  mediump float macroPatch = fbm4(xz * 0.032);
  mediump float microVar = fbm4(xz * 0.19);
  mediump float algaePatch = smoothstep(0.48, 0.76, fbm4(xz * 0.055 + vec2(31.4, -19.2)));
  mediump float strataNoise = ridgedFbm3(vec2(worldY * 0.38 + macroPatch * 2.2, xz.x * 0.045 + xz.y * 0.038));

  // Current-aligned directional sand ripples (flow vector ~ (0.86, 0.51))
  highp float flowU = dot(xz, vec2(0.86, 0.51)) + (macroPatch - 0.5) * 3.2;
  highp float flowV = dot(xz, vec2(-0.51, 0.86));
  mediump float rippleWave = sin(flowU * 2.6 + sin(flowV * 0.55) * 1.1) * 0.5 + 0.5;
  mediump float rippleSlope = cos(flowU * 2.6 + sin(flowV * 0.55) * 1.1);
  mediump float sedimentMask = smoothstep(0.36, 0.07, slope);

  // Rich substrate palette (carbonate sand, reef algae crust, basalt/limestone rock, abyssal silt)
  mediump vec3 rockDark = vec3(0.11, 0.11, 0.13);
  mediump vec3 rockLimestone = mix(vec3(0.28, 0.25, 0.21), vec3(0.42, 0.36, 0.29), strataNoise);
  mediump vec3 rockCol = mix(rockLimestone, rockDark, smoothstep(60.0, 900.0, depthBelow));

  mediump vec3 sandLight = vec3(0.68, 0.62, 0.49);
  mediump vec3 sandWarm = vec3(0.50, 0.44, 0.34);
  mediump vec3 sandCol = mix(sandWarm, sandLight, rippleWave * 0.55 + microVar * 0.35);

  // Sunlit reef algae & coralline patches
  mediump float shallowBio = (1.0 - smoothstep(18.0, 75.0, depthBelow)) * algaePatch;
  mediump vec3 algaeCol = mix(vec3(0.16, 0.34, 0.20), vec3(0.46, 0.28, 0.34), smoothstep(0.62, 0.85, microVar));
  sandCol = mix(sandCol, algaeCol, shallowBio * 0.52);

  mediump vec3 siltCol = mix(vec3(0.18, 0.20, 0.22), vec3(0.26, 0.26, 0.24), microVar);
  mediump vec3 sedCol = mix(sandCol, siltCol, smoothstep(55.0, 550.0, depthBelow));

  mediump vec3 albedo = mix(rockCol, sedCol, sedimentMask);
  mediump float roughness = mix(0.62, 0.72, sedimentMask);
  mediump vec3 shadedN = N;

  // Triplanar detail normal + roughness maps (quality-gated)
  if (uDetailMapsEnabled > 0.5) {
    mediump vec4 sandDet = sampleTriplanar(uSandDetailMap, wPos, N, 0.28);
    mediump vec4 rockDet = sampleTriplanar(uRockDetailMap, wPos, N, 0.16);
    mediump vec4 coralDet = sampleTriplanar(uCoralDetailMap, wPos, N, 0.34);

    mediump vec4 det = mix(rockDet, sandDet, sedimentMask);
    det = mix(det, coralDet, shallowBio * 0.55);

    mediump vec2 detN = (det.rg * 2.0 - 1.0) * mix(0.42, 0.28, sedimentMask);
    shadedN = normalize(N + vec3(detN.x + rippleSlope * 0.11 * sedimentMask, 0.0, detN.y + rippleSlope * 0.06 * sedimentMask));
    roughness = clamp(det.b * mix(0.95, 1.05, microVar), 0.18, 0.95);
    albedo *= mix(0.68, 1.15, det.a);
  } else {
    shadedN = normalize(N + vec3(rippleSlope * 0.14 * sedimentMask, 0.0, rippleSlope * 0.08 * sedimentMask));
  }

  albedo *= mix(0.62, 1.10, cavity);

  // GPU seabed disturbance map (trails, stirred silt, and normal disruption)
  mediump float trailMask = 0.0;
  mediump float siltCloud = 0.0;
  highp vec2 distUv = (xz - uDisturbOrigin) / max(1.0, uDisturbSpan) + 0.5;
  if (distUv.x > 0.01 && distUv.x < 0.99 && distUv.y > 0.01 && distUv.y < 0.99) {
    mediump vec4 dVal = texture(uDisturbanceMap, distUv);
    trailMask = dVal.r * sedimentMask;
    siltCloud = dVal.g * sedimentMask;
    albedo = mix(albedo, albedo * vec3(0.58, 0.56, 0.52), clamp(trailMask * 1.15, 0.0, 0.72));
    albedo = mix(albedo, vec3(0.46, 0.44, 0.39), clamp(siltCloud * 0.45, 0.0, 0.45));
    roughness = mix(roughness, 0.34, clamp(trailMask * 0.85, 0.0, 0.75));
  }

  highp vec3 relPos = vec3(vB.x, worldY - uCamRelPos.y, vB.z);
  highp float dist = length(relPos);

  mediump vec3 col = applyWaterOpticsPBR(albedo, shadedN, roughness, relPos, xz, dist, worldY, predictedMask);

  // Debug Seam / Ring Boundary View
  if (uDebugSeamView > 0.5) {
    if (seamFlag > 0.85) {
      col = mix(col, vec3(1.0, 0.15, 0.75), 0.85);
    } else if (seamFlag > 0.1) {
      col = mix(col, vec3(0.15, 0.95, 1.0), seamFlag * 0.55);
    }
  }

  // Debug Seabed Disturbance Field View
  if (uDebugDisturbanceView > 0.5 && (trailMask > 0.01 || siltCloud > 0.01)) {
    col = mix(col, vec3(0.1, 0.95, 0.85) * trailMask + vec3(1.0, 0.65, 0.1) * siltCloud, 0.8);
  }

  fragColor = vec4(col, 1.0);
}
`;
}

export class ClipmapTerrain {
  root = new THREE.Group();
  private rings: ClipmapRing[] = [];
  private materialsByRing: Map<string, THREE.ShaderMaterial> = new Map();
  private waterUniforms: WaterUniforms;
  private N = 192;
  private ringCount = 6;
  private beamSteps: 0 | 4 | 6 = 4;
  private godRaySteps: 0 | 4 | 6 = 4;

  // Pre-allocated culling scratch objects (zero GC)
  private frustum = new THREE.Frustum();
  private projScreenMat = new THREE.Matrix4();
  private scratchSphere = new THREE.Sphere();
  private scratchCenter = new THREE.Vector3();
  private scratchToSector = new THREE.Vector3();

  private origInts: THREE.Vector2[] = Array.from({ length: 10 }, () => new THREE.Vector2());
  private origFracs: THREE.Vector2[] = Array.from({ length: 10 }, () => new THREE.Vector2());
  private camRelPosUniform = new THREE.Vector3();
  private camWorldXZUniform = new THREE.Vector2();

  activeRingsCount = 0;
  visibleSectorsCount = 0;
  cell0Meters = 0.04;

  constructor(waterUniforms: WaterUniforms) {
    this.waterUniforms = waterUniforms;
    this.root.matrixAutoUpdate = false;
    this.rebuild(192, 6, 4, 4);
  }

  /**
   * Build clipmap ring meshes once for given N, ringCount, beamSteps, godRaySteps.
   * Uses a 2-cell inner hole overlap and explicit vertical drop-down skirts on ALL
   * outer edges, inner hole edges, and sector boundaries.
   */
  rebuild(N: number, ringCount: number, beamSteps: 0 | 4 | 6, godRaySteps: 0 | 4 | 6 = beamSteps) {
    if (
      this.N === N &&
      this.ringCount === ringCount &&
      this.beamSteps === beamSteps &&
      this.godRaySteps === godRaySteps &&
      this.rings.length > 0
    ) {
      return;
    }
    this.dispose();
    this.N = N;
    this.ringCount = ringCount;
    this.beamSteps = beamSteps;
    this.godRaySteps = godRaySteps;

    const half = N / 2;
    // 2-cell overlap with child ring so discrete 2*cell snapping never opens an inter-ring gap
    const holeOverlap = 2;

    for (let r = 0; r < ringCount; r++) {
      const hasHole = r > 0;
      const holeHalf = hasHole ? Math.max(4, N / 4 - holeOverlap) : 0;
      const vertsPerSide = N + 1;
      const baseVertCount = vertsPerSide * vertsPerSide;

      const gridList: number[] = [];
      const skirtList: number[] = [];

      for (let gz = -half; gz <= half; gz++) {
        for (let gx = -half; gx <= half; gx++) {
          gridList.push(gx, gz);
          skirtList.push(0.0);
        }
      }

      const addSkirtVertex = (gx: number, gz: number): number => {
        const idx = skirtList.length;
        gridList.push(gx, gz);
        skirtList.push(1.0);
        return idx;
      };

      const sectorIndices: number[][] = Array.from({ length: SECTOR_COUNT }, () => []);
      const quadSector = new Int8Array(N * N);
      quadSector.fill(-1);

      for (let gz = -half; gz < half; gz++) {
        for (let gx = -half; gx < half; gx++) {
          const cx = gx + 0.5;
          const cz = gz + 0.5;
          if (hasHole && Math.abs(cx) < holeHalf && Math.abs(cz) < holeHalf) {
            continue;
          }
          let angle = Math.atan2(cz, cx);
          if (angle < 0) angle += Math.PI * 2;
          const sIdx = Math.min(SECTOR_COUNT - 1, Math.floor((angle / (Math.PI * 2)) * SECTOR_COUNT));
          const qIdx = (gz + half) * N + (gx + half);
          quadSector[qIdx] = sIdx;

          const row = gz + half;
          const col = gx + half;
          const i00 = row * vertsPerSide + col;
          const i10 = i00 + 1;
          const i01 = (row + 1) * vertsPerSide + col;
          const i11 = i01 + 1;

          sectorIndices[sIdx].push(i00, i01, i10, i10, i01, i11);
        }
      }

      // Emit true vertical skirt quads on outer border, inner hole border, AND sector boundaries
      const emitEdgeSkirt = (sIdx: number, gx0: number, gz0: number, i0: number, gx1: number, gz1: number, i1: number) => {
        const k0 = addSkirtVertex(gx0, gz0);
        const k1 = addSkirtVertex(gx1, gz1);
        sectorIndices[sIdx].push(i0, k0, i1, i1, k0, k1);
      };

      for (let gz = -half; gz < half; gz++) {
        for (let gx = -half; gx < half; gx++) {
          const qIdx = (gz + half) * N + (gx + half);
          const sIdx = quadSector[qIdx];
          if (sIdx < 0) continue;

          const row = gz + half;
          const col = gx + half;
          const i00 = row * vertsPerSide + col;
          const i10 = i00 + 1;
          const i01 = (row + 1) * vertsPerSide + col;
          const i11 = i01 + 1;

          // Left edge (gx)
          const leftS = gx > -half ? quadSector[qIdx - 1] : -1;
          if (leftS !== sIdx) emitEdgeSkirt(sIdx, gx, gz, i00, gx, gz + 1, i01);

          // Right edge (gx + 1)
          const rightS = gx + 1 < half ? quadSector[qIdx + 1] : -1;
          if (rightS !== sIdx) emitEdgeSkirt(sIdx, gx + 1, gz + 1, i11, gx + 1, gz, i10);

          // Top edge (gz)
          const topS = gz > -half ? quadSector[qIdx - N] : -1;
          if (topS !== sIdx) emitEdgeSkirt(sIdx, gx + 1, gz, i10, gx, gz, i00);

          // Bottom edge (gz + 1)
          const botS = gz + 1 < half ? quadSector[qIdx + N] : -1;
          if (botS !== sIdx) emitEdgeSkirt(sIdx, gx, gz + 1, i01, gx + 1, gz + 1, i11);
        }
      }

      const maxOctaves = Math.max(3, Math.min(10, 10 - r));
      const mat = this.createRingMaterial(maxOctaves, beamSteps, godRaySteps);

      const group = new THREE.Group();
      group.matrixAutoUpdate = false;
      const sectors: SectorMesh[] = [];

      const baseGeo = new THREE.BufferGeometry();
      baseGeo.setAttribute('aGrid', new THREE.BufferAttribute(new Float32Array(gridList), 2));
      baseGeo.setAttribute('aSkirt', new THREE.BufferAttribute(new Float32Array(skirtList), 1));
      // Keep base vertex count clean
      void baseVertCount;

      for (let s = 0; s < SECTOR_COUNT; s++) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('aGrid', baseGeo.getAttribute('aGrid'));
        geo.setAttribute('aSkirt', baseGeo.getAttribute('aSkirt'));
        geo.setIndex(sectorIndices[s]);

        const mesh = new THREE.Mesh(geo, mat);
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        group.add(mesh);

        const midAngle = ((s + 0.5) / SECTOR_COUNT) * Math.PI * 2;
        const innerNorm = holeHalf;
        const outerNorm = half * 1.414;
        const midRadiusNorm = 0.5 * (innerNorm + outerNorm);
        const halfChordNorm = 0.5 * (outerNorm - innerNorm) + outerNorm * 0.30;

        sectors.push({
          mesh,
          dirX: Math.cos(midAngle),
          dirZ: Math.sin(midAngle),
          midRadiusNorm,
          halfChordNorm,
        });
      }

      this.root.add(group);
      this.rings.push({
        ringIndex: r,
        group,
        geometry: baseGeo,
        sectors,
        material: mat,
        enabled: true,
        cellSize: 0.04 * Math.pow(2, r),
        innerRadius: holeHalf * 0.04 * Math.pow(2, r),
        outerRadius: half * 0.04 * Math.pow(2, r),
      });
    }
  }

  private createRingMaterial(
    maxOctaves: number,
    beamSteps: 0 | 4 | 6,
    godRaySteps: 0 | 4 | 6
  ): THREE.ShaderMaterial {
    const key = `${maxOctaves}_${beamSteps}_${godRaySteps}`;
    const existing = this.materialsByRing.get(key);
    if (existing) return existing;

    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: buildClipmapVertexShader(maxOctaves),
      fragmentShader: buildClipmapFragmentShader(beamSteps, godRaySteps),
      uniforms: {
        ...this.waterUniforms,
        uSnapRel: { value: new THREE.Vector2() },
        uCell: { value: 0.1 },
        uRingHalfSpan: { value: 10 },
        uWorldLat: { value: 0 },
        uWorldLon: { value: 0 },
        uVerticalExag: { value: 1 },
        uDetailAmp: { value: 1 },
        uMicroEnabled: { value: 1 },
        uOrigIntF: { value: this.origInts },
        uOrigFrac: { value: this.origFracs },
        uCamRelPos: { value: this.camRelPosUniform },
        uCamWorldXZ: { value: this.camWorldXZUniform },
      },
      side: THREE.DoubleSide,
    });
    this.materialsByRing.set(key, mat);
    return mat;
  }

  setWireframe(wireframe: boolean) {
    this.materialsByRing.forEach((m) => {
      m.wireframe = wireframe;
    });
  }

  update(params: {
    camera: THREE.PerspectiveCamera;
    camEast: number;
    camNorth: number;
    camH: number;
    originLat: number;
    originLon: number;
    reach: Reach;
    minCell: number;
    maxCell: number;
    torchPos: THREE.Vector3;
    torchDir: THREE.Vector3;
    sonar: SonarState;
    verticalExag: number;
    detailAmp: number;
    microEnabled: boolean;
    seaLevel: number;
    isWarp: boolean;
  }) {
    const {
      camera,
      camEast,
      camNorth,
      camH,
      originLat,
      originLon,
      reach,
      minCell,
      maxCell,
      torchPos,
      torchDir,
      sonar,
      verticalExag,
      detailAmp,
      microEnabled,
      seaLevel,
      isWarp,
    } = params;

    for (let i = 0; i < TERRAIN_OCTAVES.length; i++) {
      const lat = computeExactLattice(camEast, camNorth, TERRAIN_OCTAVES[i].freq);
      this.origInts[i].set(lat.intX, lat.intZ);
      this.origFracs[i].set(lat.fracX, lat.fracZ);
    }

    this.camRelPosUniform.set(0, camH, 0);
    this.camWorldXZUniform.set(camEast, camNorth);

    const reachMax = Math.max(reach.cone, reach.coarse);
    const halfN = this.N * 0.5;
    const rawCell0 = (reachMax * 1.1) / (halfN * Math.pow(2, this.ringCount - 1));
    const cell0 = isWarp ? maxCell : Math.max(minCell, Math.min(maxCell, rawCell0));
    this.cell0Meters = cell0;

    camera.updateMatrixWorld();
    this.projScreenMat.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreenMat);

    const cosHalfCone = Math.cos(reach.coneHalfAngle + 0.25);
    const sinHalfCone = Math.sin(reach.coneHalfAngle + 0.25);

    let activeRings = 0;
    let visibleSectors = 0;

    for (let r = 0; r < this.rings.length; r++) {
      const ring = this.rings[r];
      const cell = cell0 * Math.pow(2, r);
      const innerR = r === 0 ? 0 : Math.max(4, this.N * 0.25 - 2) * cell;
      const outerR = halfN * cell;
      ring.cellSize = cell;
      ring.innerRadius = innerR;
      ring.outerRadius = outerR;

      ring.enabled = innerR < reachMax * 1.2;
      ring.group.visible = ring.enabled;
      if (!ring.enabled) continue;
      activeRings++;

      // Snap every ring cleanly to 2*cell multiples (2-cell hole overlap absorbs ±cell offset)
      const snapStep = cell * 2.0;
      const worldSnapX = Math.round(camEast / snapStep) * snapStep;
      const worldSnapZ = Math.round(camNorth / snapStep) * snapStep;
      const snapRelX = worldSnapX - camEast;
      const snapRelZ = worldSnapZ - camNorth;

      const u = ring.material.uniforms;
      u.uSnapRel.value.set(snapRelX, snapRelZ);
      u.uCell.value = cell;
      u.uRingHalfSpan.value = outerR;
      u.uWorldLat.value = originLat;
      u.uWorldLon.value = originLon;
      u.uVerticalExag.value = verticalExag;
      u.uDetailAmp.value = detailAmp;
      u.uMicroEnabled.value = microEnabled && !isWarp ? 1.0 : 0.0;
      u.uSeaLevel.value = seaLevel;

      for (let s = 0; s < ring.sectors.length; s++) {
        const sec = ring.sectors[s];
        const midR = sec.midRadiusNorm * cell;
        const sphereR = Math.max(sec.halfChordNorm * cell, 450.0);
        const cx = snapRelX + sec.dirX * midR;
        const cz = snapRelZ + sec.dirZ * midR;
        const cy = Math.min(-4, camH - 120);
        this.scratchCenter.set(cx, cy, cz);
        this.scratchSphere.set(this.scratchCenter, sphereR);

        if (!this.frustum.intersectsSphere(this.scratchSphere)) {
          sec.mesh.visible = false;
          continue;
        }

        const distXZ = Math.hypot(cx, cz);
        const inOmni = distXZ - sec.halfChordNorm * cell < reach.omni * 1.15;
        const inSonar = sonar.active && distXZ - sec.halfChordNorm * cell < reach.coarse;

        let inCone = false;
        if (this.waterUniforms.uTorchOn.value > 0.5 && distXZ - sec.halfChordNorm * cell < reach.cone * 1.1) {
          this.scratchToSector.set(cx - torchPos.x, 0, cz - torchPos.z);
          const len = this.scratchToSector.length();
          if (len < sec.halfChordNorm * cell + 12) {
            inCone = true;
          } else {
            this.scratchToSector.multiplyScalar(1 / len);
            const dirDot = this.scratchToSector.x * torchDir.x + this.scratchToSector.z * torchDir.z;
            const angExpand = (sec.halfChordNorm * cell) / len;
            inCone = dirDot > cosHalfCone - sinHalfCone * angExpand - 0.20;
          }
        }

        const vis = inOmni || inCone || inSonar || isWarp;
        sec.mesh.visible = vis;
        if (vis) visibleSectors++;
      }
    }

    this.activeRingsCount = activeRings;
    this.visibleSectorsCount = visibleSectors;
  }

  getAllMaterials(): THREE.Material[] {
    return Array.from(this.materialsByRing.values());
  }

  dispose() {
    for (const ring of this.rings) {
      ring.geometry.dispose();
      for (const s of ring.sectors) {
        s.mesh.geometry.dispose();
      }
      this.root.remove(ring.group);
    }
    this.rings = [];
    this.materialsByRing.forEach((m) => m.dispose());
    this.materialsByRing.clear();
  }
}
