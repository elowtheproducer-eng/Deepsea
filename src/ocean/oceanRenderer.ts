/**
 * Ocean Surface (Clipmap-density radial mesh + 4/8/12 LOD Gerstner waves + Snell's window),
 * Far-Depth Sky/Water Background Quad ("skybox-last" trick, v2.2 §3.1),
 * Smooth -2m..+2m Sea-Level Breach Blend & Fallback Meniscus/Droplet Overlay,
 * and GPU-driven Marine Snow (zero CPU loop).
 */

import * as THREE from 'three';
import { hash2 } from '../core/hash';
import {
  WATER_UNIFORMS_GLSL,
  ACES_TONEMAP_GLSL,
  PROCEDURAL_NOISE_GLSL,
  WaterUniforms,
  buildAnalyticBeamGlsl,
} from '../shaders/waterCommon.glsl';

interface GerstnerSpec {
  dx: number;
  dz: number;
  steep: number;
  len: number;
}

const GERSTNER_WAVES: GerstnerSpec[] = [
  { dx: 0.96, dz: 0.28, steep: 0.24, len: 52.0 },
  { dx: 0.68, dz: 0.73, steep: 0.20, len: 31.0 },
  { dx: -0.42, dz: 0.91, steep: 0.16, len: 18.5 },
  { dx: 0.85, dz: -0.52, steep: 0.13, len: 11.2 },
  { dx: -0.78, dz: -0.62, steep: 0.10, len: 7.4 },
  { dx: 0.32, dz: 0.95, steep: 0.08, len: 5.1 },
  { dx: 0.92, dz: -0.39, steep: 0.07, len: 3.6 },
  { dx: -0.18, dz: 0.98, steep: 0.06, len: 2.5 },
  { dx: 0.61, dz: -0.79, steep: 0.05, len: 1.85 },
  { dx: -0.89, dz: 0.45, steep: 0.04, len: 1.35 },
  { dx: 0.15, dz: -0.99, steep: 0.035, len: 0.98 },
  { dx: -0.55, dz: -0.83, steep: 0.03, len: 0.72 },
];

function buildGerstnerCallsGlsl(waveCount: number): string {
  const count = Math.max(4, Math.min(GERSTNER_WAVES.length, waveCount));
  return GERSTNER_WAVES.slice(0, count)
    .map(
      (w) =>
        `  disp += gerstnerWaveLod(worldXZ, vec2(${w.dx.toFixed(3)}, ${w.dz.toFixed(3)}), s * ${w.steep.toFixed(3)}, ${w.len.toFixed(2)}, uTime, radialDist, tangent, binormal);`
    )
    .join('\n');
}

export class OceanRenderer {
  private scene: THREE.Scene;
  private waterUniforms: WaterUniforms;

  private skyQuadMesh: THREE.Mesh;
  private skyMaterial: THREE.ShaderMaterial;

  private surfaceMesh: THREE.Mesh;
  private surfaceMaterial: THREE.ShaderMaterial;

  private breachOverlayMesh: THREE.Mesh;
  private breachOverlayMaterial: THREE.ShaderMaterial;

  private snowPoints: THREE.Points;
  private snowMaterial: THREE.ShaderMaterial;
  private snowCount: number;

  private currentBeamSteps: 0 | 4 | 6 = 4;
  private currentGodRaySteps: 0 | 4 | 6 = 4;
  private currentWaveCount = 8;
  private currentGridSegments = 144;

  constructor(
    scene: THREE.Scene,
    waterUniforms: WaterUniforms,
    initialSnowCount: number = 16000,
    initialWaveCount: number = 8,
    initialGridSegments: number = 144,
    initialBeamSteps: 0 | 4 | 6 = 4,
    initialGodRaySteps: 0 | 4 | 6 = 4
  ) {
    this.scene = scene;
    this.waterUniforms = waterUniforms;
    this.snowCount = initialSnowCount;
    this.currentWaveCount = initialWaveCount;
    this.currentGridSegments = initialGridSegments;
    this.currentBeamSteps = initialBeamSteps;
    this.currentGodRaySteps = initialGodRaySteps;

    // 1. Background Far-Depth Quad ("skybox-last" trick, v2.2 §3.1)
    const skyGeo = new THREE.PlaneGeometry(2, 2);
    this.skyMaterial = this.createSkyMaterial(this.currentBeamSteps, this.currentGodRaySteps);
    this.skyQuadMesh = new THREE.Mesh(skyGeo, this.skyMaterial);
    this.skyQuadMesh.frustumCulled = false;
    this.skyQuadMesh.matrixAutoUpdate = false;
    this.skyQuadMesh.renderOrder = 100;
    this.scene.add(this.skyQuadMesh);

    // 2. Concentric clipmap-style radial Gerstner sea surface
    this.surfaceMaterial = this.createSurfaceMaterial(this.currentWaveCount);
    this.surfaceMesh = new THREE.Mesh(this.buildSurfaceGeometry(this.currentGridSegments), this.surfaceMaterial);
    this.surfaceMesh.frustumCulled = false;
    this.scene.add(this.surfaceMesh);

    // 3. Fallback Waterline Meniscus & Lens Droplets Overlay (active when post-FX composer is off)
    this.breachOverlayMaterial = this.createBreachOverlayMaterial();
    this.breachOverlayMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.breachOverlayMaterial);
    this.breachOverlayMesh.frustumCulled = false;
    this.breachOverlayMesh.matrixAutoUpdate = false;
    this.breachOverlayMesh.renderOrder = 200;
    this.scene.add(this.breachOverlayMesh);

    // 4. GPU-driven Marine Snow (zero CPU updates)
    this.snowMaterial = this.createSnowMaterial();
    this.snowPoints = this.buildSnowPoints(initialSnowCount);
    this.scene.add(this.snowPoints);
  }

  private buildSurfaceGeometry(segments: number): THREE.BufferGeometry {
    const seg = Math.max(48, segments);
    const geo = new THREE.PlaneGeometry(2, 2, seg, seg);
    geo.rotateX(-Math.PI / 2);
    const sPos = geo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < sPos.count; i++) {
      const ux = sPos.getX(i); // [-1, 1]
      const uz = sPos.getZ(i); // [-1, 1]
      const r = Math.max(Math.abs(ux), Math.abs(uz));
      // Dense 0..90m inner zone near camera, smooth expansion out to ~7.5 km horizon
      const warp = 90.0 + 7400.0 * Math.pow(r, 2.55);
      sPos.setX(i, ux * warp);
      sPos.setZ(i, uz * warp);
    }
    sPos.needsUpdate = true;
    return geo;
  }

  private createSkyMaterial(beamSteps: 0 | 4 | 6, godRaySteps: 0 | 4 | 6): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      depthTest: true,
      depthWrite: false,
      depthFunc: THREE.LessEqualDepth,
      uniforms: {
        ...this.waterUniforms,
        uInvProj: { value: new THREE.Matrix4() },
        uCamWorldMat: { value: new THREE.Matrix4() },
        uCamY: { value: 30.48 },
      },
      vertexShader: /* glsl */ `
precision highp float;
uniform mat4 uInvProj;
uniform mat4 uCamWorldMat;
out vec3 vRayDir;

void main() {
  vec4 clip = vec4(position.xy, 1.0, 1.0);
  vec4 viewPos = uInvProj * clip;
  vec3 viewDir = normalize(viewPos.xyz / viewPos.w);
  vRayDir = (uCamWorldMat * vec4(viewDir, 0.0)).xyz;
  gl_Position = vec4(position.xy, 0.99999, 1.0);
}
`,
      fragmentShader: /* glsl */ `
precision mediump float;
${WATER_UNIFORMS_GLSL}
${ACES_TONEMAP_GLSL}
${buildAnalyticBeamGlsl(beamSteps, godRaySteps)}

in mediump vec3 vRayDir;
uniform highp float uCamY;
out vec4 fragColor;

void main() {
  mediump vec3 rd = normalize(vRayDir);
  highp float depth = max(0.0, uSeaLevel - uCamY);

  // Above-water sky gradient + atmospheric horizon + sun halo/disk
  mediump float elev = clamp(rd.y, 0.0, 1.0);
  mediump float sunAmt = max(dot(rd, uSunDir), 0.0);
  mediump float day = clamp(uSunDir.y * 1.4 + 0.35, 0.04, 1.0);
  mediump vec3 skyZenith = vec3(0.06, 0.25, 0.56) * day;
  mediump vec3 skyHorizon = vec3(0.36, 0.58, 0.76) * day;
  mediump vec3 aboveCol = mix(skyHorizon, skyZenith, pow(elev, 0.52));
  aboveCol += vec3(1.45, 1.25, 0.92) * pow(sunAmt, 220.0);
  aboveCol += vec3(0.55, 0.72, 0.88) * pow(sunAmt, 10.0) * 0.32 * day;

  // Underwater depth-driven scatter + volumetric god rays + analytic beam
  mediump vec3 sunFactor = uSunColorAtDepth * vec3(exp(-uKd * depth * 0.42));
  mediump float upGlow = smoothstep(-0.38, 0.92, rd.y);
  mediump vec3 waterBg = uWaterScatterColor * sunFactor * mix(0.26, 1.45, upGlow);
  mediump vec3 beam = beamScatter(rd, uReachCone);
  mediump vec3 godRays = sunGodRays(rd, uReachCoarse, depth);
  mediump vec3 underCol = waterBg + beam + godRays;

  // Smooth -2m..+2m sea-level breach blend (no hard jump when breaching)
  mediump vec3 col = mix(underCol, aboveCol, uBreachBlend);

  fragColor = vec4(finalizeWaterColor(col), 1.0);
}
`,
    });
  }

  private createSurfaceMaterial(waveCount: number): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      side: THREE.DoubleSide,
      transparent: false,
      uniforms: {
        ...this.waterUniforms,
        uWaveSteepness: this.waterUniforms.uWaveSteepness,
        uCamWorldXZ: { value: new THREE.Vector2() },
        uCamWorldY: { value: 30.48 },
      },
      vertexShader: /* glsl */ `
precision highp float;
uniform float uTime;
uniform float uSeaLevel;
uniform float uWaveSteepness;
uniform vec2 uCamWorldXZ;

out vec4 vA; // xyz = normal, w = foam Jacobian
out vec4 vB; // xyz = relPos, w = dist
out vec2 vWorldXZ;

vec3 gerstnerWaveLod(
  vec2 pos,
  vec2 dir,
  float steepness,
  float wavelength,
  float t,
  float radialDist,
  inout vec3 tangent,
  inout vec3 binormal
) {
  // Fade short high-frequency waves cleanly with distance to eliminate horizon aliasing
  float lod = 1.0 - smoothstep(wavelength * 3.5, wavelength * 18.0 + 180.0, radialDist);
  float sEff = steepness * lod;
  if (sEff <= 0.0005) return vec3(0.0);

  float k = 6.2831853 / wavelength;
  float c = sqrt(9.81 / k);
  vec2 d = normalize(dir);
  float f = k * (dot(d, pos) - c * t);
  float a = sEff / k;

  tangent += vec3(
    -d.x * d.x * (sEff * sin(f)),
    d.x * (sEff * cos(f)),
    -d.x * d.y * (sEff * sin(f))
  );
  binormal += vec3(
    -d.x * d.y * (sEff * sin(f)),
    d.y * (sEff * cos(f)),
    -d.y * d.y * (sEff * sin(f))
  );
  return vec3(d.x * (a * cos(f)), a * sin(f), d.y * (a * cos(f)));
}

void main() {
  vec2 worldXZ = position.xz + uCamWorldXZ;
  float radialDist = length(position.xz);
  vec3 tangent = vec3(1.0, 0.0, 0.0);
  vec3 binormal = vec3(0.0, 0.0, 1.0);
  vec3 disp = vec3(0.0);

  float s = uWaveSteepness;
${buildGerstnerCallsGlsl(waveCount)}

  vec3 pos = vec3(position.x + disp.x, uSeaLevel + disp.y, position.z + disp.z);
  vec3 normal = normalize(cross(binormal, tangent));
  float foam = clamp(1.0 - (tangent.x * binormal.z), 0.0, 1.0);

  vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
  vA = vec4(normal, foam);
  vB = vec4(pos.x, pos.y - cameraPosition.y, pos.z, length(mvPos.xyz));
  vWorldXZ = worldXZ;
  gl_Position = projectionMatrix * mvPos;
}
`,
      fragmentShader: /* glsl */ `
precision mediump float;
${WATER_UNIFORMS_GLSL}
${PROCEDURAL_NOISE_GLSL}
${ACES_TONEMAP_GLSL}

in vec4 vA;
in vec4 vB;
in highp vec2 vWorldXZ;
uniform highp float uCamWorldY;
out vec4 fragColor;

void main() {
  mediump vec3 N = normalize(vA.xyz);
  mediump float foam = vA.w;
  highp float dist = vB.w;
  mediump vec3 V = normalize(vec3(-vB.xyz));

  // Procedural capillary micro-ripples attenuated cleanly at long distance
  mediump float rippleFade = 1.0 - smoothstep(20.0, 260.0, dist);
  if (rippleFade > 0.01) {
    highp vec2 p1 = vWorldXZ * 0.85 + vec2(uTime * 0.45, -uTime * 0.32);
    highp vec2 p2 = vWorldXZ * 1.65 + vec2(-uTime * 0.52, uTime * 0.41);
    mediump float r1 = vNoise2(p1);
    mediump float r2 = vNoise2(p2);
    mediump float rx = (r1 - vNoise2(p1 + vec2(0.18, 0.0))) * 0.9 + (r2 - vNoise2(p2 + vec2(0.18, 0.0))) * 0.55;
    mediump float rz = (r1 - vNoise2(p1 + vec2(0.0, 0.18))) * 0.9 + (r2 - vNoise2(p2 + vec2(0.0, 0.18))) * 0.55;
    N = normalize(N + vec3(rx, 0.0, rz) * 0.22 * rippleFade);
  }

  // Above-water shading: Schlick Fresnel + turquoise subsurface + sky reflection + whitecaps
  mediump float day = clamp(uSunDir.y * 1.4 + 0.35, 0.05, 1.0);
  mediump float fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
  mediump vec3 deepTint = mix(vec3(0.015, 0.11, 0.19), vec3(0.04, 0.28, 0.36), clamp(foam * 0.8, 0.0, 1.0)) * day;
  mediump vec3 skyRefl = vec3(0.28, 0.52, 0.76) * day;
  mediump vec3 H = normalize(uSunDir + V);
  mediump float specLod = 1.0 - smoothstep(110.0, 820.0, dist);
  mediump float spec = pow(max(dot(N, H), 0.0), mix(32.0, 190.0, specLod)) * 2.1 * day * mix(0.12, 1.0, specLod);
  mediump vec3 aboveCol = mix(deepTint, skyRefl, fresnel) + vec3(1.25, 1.15, 0.95) * spec;
  aboveCol = mix(aboveCol, vec3(0.88, 0.94, 0.98) * day, smoothstep(0.28, 0.65, foam) * 0.58);
  mediump vec3 skyHorizon = vec3(0.36, 0.58, 0.76) * day;
  mediump float horizonFade = smoothstep(550.0, 3200.0, dist);
  aboveCol = mix(aboveCol, skyHorizon, horizonFade);

  // Below-water shading: Snell's window (~97° bright cone overhead, TIR turquoise/deep scatter outside)
  mediump vec3 downN = -N;
  mediump float cosI = max(dot(downN, V), 0.0);
  mediump float sinI = sqrt(max(0.0, 1.0 - cosI * cosI));
  mediump float windowMask = 1.0 - smoothstep(0.69, 0.78, sinI);
  mediump vec3 skyWindow = vec3(0.35, 0.76, 0.96) * uSunColorAtDepth * (0.95 + max(dot(downN, uSunDir), 0.0) * 0.65);
  mediump vec3 tirCol = uWaterScatterColor * uSunColorAtDepth * 0.42;
  mediump vec3 underCol = mix(tirCol, skyWindow, windowMask);
  mediump float sunForward = pow(max(dot(-V, uSunDir), 0.0), 24.0) * windowMask;
  underCol += vec3(1.0, 0.92, 0.75) * sunForward * 0.9 * uSunColorAtDepth;
  mediump vec3 trans = vec3(exp(-uKd * dist * 0.75));
  underCol = underCol * trans + uWaterScatterColor * uSunColorAtDepth * 1.15 * (1.0 - trans);

  // Smooth blend over the -2m..+2m breach band
  mediump vec3 col = mix(underCol, aboveCol, uBreachBlend);

  fragColor = vec4(finalizeWaterColor(col), 1.0);
}
`,
    });
  }

  private createBreachOverlayMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NormalBlending,
      uniforms: {
        ...this.waterUniforms,
        uCamY: { value: 30.48 },
        uPitchRad: { value: 0 },
      },
      vertexShader: /* glsl */ `
        out vec2 vUv;
        void main() {
          vUv = position.xy * 0.5 + 0.5;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        precision mediump float;
        ${WATER_UNIFORMS_GLSL}
        in vec2 vUv;
        uniform highp float uCamY;
        uniform mediump float uPitchRad;
        out vec4 fragColor;

        void main() {
          highp float relH = uCamY - uSeaLevel;
          mediump float bandAlpha = 0.0;
          mediump vec3 col = vec3(0.0);

          // Screen-space waterline meniscus when within +/- 2.1m of waves
          if (abs(relH) < 2.1) {
            mediump float waveLine = 0.5 - relH * 0.19 - uPitchRad * 0.35
              + sin(vUv.x * 11.0 + uTime * 2.6) * 0.018
              + cos(vUv.x * 23.0 - uTime * 3.4) * 0.008;
            mediump float dLine = abs(vUv.y - waveLine);
            mediump float meniscus = exp(-dLine * 95.0);
            mediump float subTint = smoothstep(waveLine + 0.012, waveLine - 0.03, vUv.y);
            col = mix(vec3(0.06, 0.36, 0.48), vec3(0.76, 0.94, 1.0), meniscus);
            bandAlpha = meniscus * 0.42 + subTint * (1.0 - uBreachBlend) * 0.14;
          }

          // Sparse organic refracting lens droplets briefly after breaching
          if (uBreachWetness > 0.02) {
            mediump vec2 grid = vUv * vec2(7.0, 4.5);
            mediump vec2 cell = floor(grid);
            mediump vec2 f = fract(grid);
            mediump float rnd = fract(sin(dot(cell, vec2(127.1, 311.7))) * 43758.5453);
            mediump float rnd2 = fract(sin(dot(cell, vec2(269.5, 183.3))) * 19283.421);
            if (rnd > 0.72) {
              mediump float dropY = fract(rnd2 - uTime * (0.09 + rnd * 0.12));
              mediump vec2 dPos = vec2(0.2 + fract(rnd * 17.3) * 0.6, dropY);
              mediump vec2 diff = (f - dPos) * vec2(1.0, 0.68);
              mediump float rSize = mix(0.06, 0.13, rnd2);
              mediump float dist = length(diff);
              mediump float core = 1.0 - smoothstep(rSize * 0.4, rSize, dist);
              mediump float glint = smoothstep(rSize * 0.9, rSize * 0.1, length(diff - vec2(-0.015, 0.02))) * core;
              mediump float w = uBreachWetness * 0.42;
              col = mix(col, vec3(0.72, 0.88, 0.98) + vec3(0.4) * glint, core);
              bandAlpha = max(bandAlpha, (core * 0.24 + glint * 0.35) * w);
            }
          }

          if (bandAlpha <= 0.003) discard;
          fragColor = vec4(col, clamp(bandAlpha, 0.0, 0.55));
        }
      `,
    });
  }

  private createSnowMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        ...this.waterUniforms,
        uSpeedFactor: this.waterUniforms.uSpeedFactor,
        uCamWorldPos: { value: new THREE.Vector3() },
      },
      vertexShader: /* glsl */ `
precision highp float;
in vec3 aSeedVec;
uniform float uTime;
uniform float uSeaLevel;
uniform float uReachCone;
uniform float uSpeedFactor;
uniform vec3 uCamWorldPos;
uniform vec3 uTorchPos;
uniform mediump vec3 uTorchDir;
uniform mediump float uCosOuter;
uniform mediump float uTorchOn;

out float vAlpha;
out float vInBeam;

void main() {
  float shell = clamp(uReachCone * 0.85, 16.0, 64.0);
  vec3 drift = vec3(
    sin(uTime * 0.2 + aSeedVec.y * 6.28) * 0.4 + 0.18 * uTime,
    -0.55 * uTime,
    cos(uTime * 0.17 + aSeedVec.x * 6.28) * 0.4
  );
  vec3 wrapped = mod(aSeedVec * shell + drift - uCamWorldPos, shell) - shell * 0.5;
  float worldY = uCamWorldPos.y + wrapped.y;
  float underwater = step(worldY, uSeaLevel - 0.75) * (1.0 - smoothstep(-1.4, 0.25, uCamWorldPos.y - uSeaLevel));

  vec4 mvPos = modelViewMatrix * vec4(wrapped.x, uCamWorldPos.y + wrapped.y, wrapped.z, 1.0);
  float dist = max(0.5, length(mvPos.xyz));

  vec3 toP = wrapped - uTorchPos;
  float tDist = max(0.5, length(toP));
  float inCone = smoothstep(uCosOuter, uCosOuter + 0.15, dot(toP / tDist, uTorchDir)) * uTorchOn;

  vInBeam = inCone;
  vAlpha = underwater * (0.14 + 0.72 * inCone) * (1.0 - smoothstep(shell * 0.3, shell * 0.5, dist));

  float baseSize = mix(2.0, 5.2, aSeedVec.z);
  gl_PointSize = clamp(baseSize * (12.0 / dist) + uSpeedFactor * 1.5, 1.0, 6.0);
  gl_Position = projectionMatrix * mvPos;
}
`,
      fragmentShader: /* glsl */ `
precision mediump float;
${WATER_UNIFORMS_GLSL}
in float vAlpha;
in float vInBeam;
out vec4 fragColor;

void main() {
  vec2 c = gl_PointCoord - 0.5;
  float r2 = dot(c, c);
  float circle = 1.0 - smoothstep(0.08, 0.25, r2);
  mediump vec3 sunTint = uSunColorAtDepth * vec3(0.45, 0.75, 0.95);
  mediump vec3 beamTint = normalize(max(uTorchColorLumens, vec3(0.1))) * 1.1;
  mediump vec3 col = mix(sunTint, beamTint, vInBeam);
  mediump float hdrBoost = mix(1.0, 1.35, uLinearHdrOutput);
  fragColor = vec4(col * circle * vAlpha * hdrBoost, circle * vAlpha);
}
`,
    });
  }

  private buildSnowPoints(count: number): THREE.Points {
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(count * 3);
    const seeds = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      seeds[i * 3] = hash2(i, 17);
      seeds[i * 3 + 1] = hash2(i, 53);
      seeds[i * 3 + 2] = hash2(i, 109);
    }
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aSeedVec', new THREE.BufferAttribute(seeds, 3));
    const pts = new THREE.Points(geo, this.snowMaterial);
    pts.frustumCulled = false;
    pts.matrixAutoUpdate = false;
    pts.renderOrder = 110;
    return pts;
  }

  setQualityConfig(
    waveCount: number,
    gridSegments: number,
    beamSteps: 0 | 4 | 6,
    godRaySteps: 0 | 4 | 6
  ) {
    if (beamSteps !== this.currentBeamSteps || godRaySteps !== this.currentGodRaySteps) {
      this.currentBeamSteps = beamSteps;
      this.currentGodRaySteps = godRaySteps;
      this.skyMaterial.dispose();
      this.skyMaterial = this.createSkyMaterial(beamSteps, godRaySteps);
      this.skyQuadMesh.material = this.skyMaterial;
    }

    if (waveCount !== this.currentWaveCount) {
      this.currentWaveCount = waveCount;
      this.surfaceMaterial.dispose();
      this.surfaceMaterial = this.createSurfaceMaterial(waveCount);
      this.surfaceMesh.material = this.surfaceMaterial;
    }

    if (gridSegments !== this.currentGridSegments) {
      this.currentGridSegments = gridSegments;
      this.surfaceMesh.geometry.dispose();
      this.surfaceMesh.geometry = this.buildSurfaceGeometry(gridSegments);
    }
  }

  setSnowCount(count: number) {
    if (count === this.snowCount) return;
    this.snowCount = count;
    this.scene.remove(this.snowPoints);
    this.snowPoints.geometry.dispose();
    this.snowPoints = this.buildSnowPoints(count);
    this.scene.add(this.snowPoints);
  }

  setSnowVisible(visible: boolean) {
    this.snowPoints.visible = visible;
  }

  setBeamSteps(steps: 0 | 4 | 6) {
    this.setQualityConfig(this.currentWaveCount, this.currentGridSegments, steps, this.currentGodRaySteps);
  }

  update(camera: THREE.PerspectiveCamera, camEast: number, camNorth: number, camH: number, pitchRad: number = 0) {
    // Snap sea surface XZ to 10m grid cell in world space so waves don't swim
    const snap = 10.0;
    const snapX = Math.round(camEast / snap) * snap;
    const snapZ = Math.round(camNorth / snap) * snap;
    this.surfaceMesh.position.set(snapX - camEast, 0, snapZ - camNorth);
    this.surfaceMesh.updateMatrix();
    this.surfaceMaterial.uniforms.uCamWorldXZ.value.set(snapX, snapZ);
    this.surfaceMaterial.uniforms.uCamWorldY.value = camH;

    // Update skybox-last inverse projection & camera orientation
    this.skyMaterial.uniforms.uInvProj.value.copy(camera.projectionMatrixInverse);
    this.skyMaterial.uniforms.uCamWorldMat.value.copy(camera.matrixWorld);
    this.skyMaterial.uniforms.uCamY.value = camH;

    // Fallback breach meniscus & droplet overlay only runs when EffectComposer is disabled
    const relH = camH - this.waterUniforms.uSeaLevel.value;
    const useFallbackOverlay =
      this.waterUniforms.uLinearHdrOutput.value < 0.5 &&
      (Math.abs(relH) < 2.1 || this.waterUniforms.uBreachWetness.value > 0.02);
    this.breachOverlayMesh.visible = useFallbackOverlay;
    if (useFallbackOverlay) {
      this.breachOverlayMaterial.uniforms.uCamY.value = camH;
      this.breachOverlayMaterial.uniforms.uPitchRad.value = pitchRad;
    }

    // Update snow world pos
    this.snowMaterial.uniforms.uCamWorldPos.value.set(camEast, camH, camNorth);
  }

  getMaterials(): THREE.Material[] {
    return [this.skyMaterial, this.surfaceMaterial, this.snowMaterial, this.breachOverlayMaterial];
  }

  dispose() {
    this.skyQuadMesh.geometry.dispose();
    this.skyMaterial.dispose();
    this.surfaceMesh.geometry.dispose();
    this.surfaceMaterial.dispose();
    this.breachOverlayMesh.geometry.dispose();
    this.breachOverlayMaterial.dispose();
    this.snowPoints.geometry.dispose();
    this.snowMaterial.dispose();
  }
}
