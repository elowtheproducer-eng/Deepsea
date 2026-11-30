/**
 * Shared WATER uniform block, Volumetric God Rays, Analytic Torch Beam scatter,
 * Animated Caustics, Beer-Lambert spectral absorption, Triplanar/fBm helpers,
 * Smooth Sea-Level Breach Blending (-2m..+2m), and ACES Filmic Tone Mapping.
 */

import * as THREE from 'three';

export interface WaterUniforms {
  uTime: { value: number };
  uDepth: { value: number };
  uSeaLevel: { value: number };
  uKd: { value: THREE.Vector3 };
  uWaterScatterColor: { value: THREE.Vector3 };
  uSunColorAtDepth: { value: THREE.Vector3 };
  uSunDir: { value: THREE.Vector3 };
  uReachOmni: { value: number };
  uReachCone: { value: number };
  uReachCoarse: { value: number };
  uTorchOn: { value: number };
  uTorchPos: { value: THREE.Vector3 };
  uTorchDir: { value: THREE.Vector3 };
  uCosInner: { value: number };
  uCosOuter: { value: number };
  uTorchColorLumens: { value: THREE.Vector3 };
  uSnowDensity: { value: number };
  uCausticsEnabled: { value: number };
  uCausticIntensity: { value: number };
  uGodRayIntensity: { value: number };
  uSonarActive: { value: number };
  uSonarOrigin: { value: THREE.Vector3 };
  uSonarRadius: { value: number };
  uSurveyView: { value: number };
  uDarkAdaptation: { value: number };
  uDarknessFidelity: { value: number };
  uWaveSteepness: { value: number };
  uSpeedFactor: { value: number };
  uExposure: { value: number };
  uLinearHdrOutput: { value: number };
  uBreachBlend: { value: number }; // 0 = full underwater, 1 = full above-water (-2m..+2m smooth band)
  uBreachWetness: { value: number }; // 0..1 decaying lens droplet intensity after surfacing
  uDetailMapsEnabled: { value: number };
  uDebugSeamView: { value: number };
  uDebugDisturbanceView: { value: number };
  uSandDetailMap: { value: THREE.Texture | null };
  uRockDetailMap: { value: THREE.Texture | null };
  uCoralDetailMap: { value: THREE.Texture | null };
  uDisturbanceMap: { value: THREE.Texture | null };
  uDisturbOrigin: { value: THREE.Vector2 };
  uDisturbSpan: { value: number };
}

export function createWaterUniforms(): WaterUniforms {
  return {
    uTime: { value: 0 },
    uDepth: { value: 0 },
    uSeaLevel: { value: 0 },
    uKd: { value: new THREE.Vector3(0.37, 0.082, 0.038) },
    uWaterScatterColor: { value: new THREE.Vector3(0.028, 0.21, 0.32) },
    uSunColorAtDepth: { value: new THREE.Vector3(1.0, 0.98, 0.94) },
    uSunDir: { value: new THREE.Vector3(0.35, 0.88, 0.32).normalize() },
    uReachOmni: { value: 65.0 },
    uReachCone: { value: 65.0 },
    uReachCoarse: { value: 65.0 },
    uTorchOn: { value: 1.0 },
    uTorchPos: { value: new THREE.Vector3(0.32, -0.28, 0.0) },
    uTorchDir: { value: new THREE.Vector3(0.0, 0.0, -1.0) },
    uCosInner: { value: Math.cos(THREE.MathUtils.degToRad(20)) },
    uCosOuter: { value: Math.cos(THREE.MathUtils.degToRad(36)) },
    uTorchColorLumens: { value: new THREE.Vector3(85, 85, 85) },
    uSnowDensity: { value: 1.0 },
    uCausticsEnabled: { value: 1.0 },
    uCausticIntensity: { value: 1.15 },
    uGodRayIntensity: { value: 0.72 },
    uSonarActive: { value: 0.0 },
    uSonarOrigin: { value: new THREE.Vector3(0, 0, 0) },
    uSonarRadius: { value: 0.0 },
    uSurveyView: { value: 0.0 },
    uDarkAdaptation: { value: 0.0 },
    uDarknessFidelity: { value: 1.0 },
    uWaveSteepness: { value: 0.30 },
    uSpeedFactor: { value: 0.0 },
    uExposure: { value: 1.18 },
    uLinearHdrOutput: { value: 0.0 },
    uBreachBlend: { value: 1.0 },
    uBreachWetness: { value: 0.0 },
    uDetailMapsEnabled: { value: 1.0 },
    uDebugSeamView: { value: 0.0 },
    uDebugDisturbanceView: { value: 0.0 },
    uSandDetailMap: { value: null },
    uRockDetailMap: { value: null },
    uCoralDetailMap: { value: null },
    uDisturbanceMap: { value: null },
    uDisturbOrigin: { value: new THREE.Vector2(0, 0) },
    uDisturbSpan: { value: 128.0 },
  };
}

export const WATER_UNIFORMS_GLSL = /* glsl */ `
uniform highp float uTime;
uniform highp float uDepth;
uniform highp float uSeaLevel;
uniform highp vec3 uKd;
uniform mediump vec3 uWaterScatterColor;
uniform mediump vec3 uSunColorAtDepth;
uniform mediump vec3 uSunDir;
uniform highp float uReachOmni;
uniform highp float uReachCone;
uniform highp float uReachCoarse;
uniform mediump float uTorchOn;
uniform highp vec3 uTorchPos;
uniform mediump vec3 uTorchDir;
uniform mediump float uCosInner;
uniform mediump float uCosOuter;
uniform mediump vec3 uTorchColorLumens;
uniform mediump float uSnowDensity;
uniform mediump float uCausticsEnabled;
uniform mediump float uCausticIntensity;
uniform mediump float uGodRayIntensity;
uniform mediump float uSonarActive;
uniform highp vec3 uSonarOrigin;
uniform highp float uSonarRadius;
uniform mediump float uSurveyView;
uniform mediump float uDarkAdaptation;
uniform mediump float uDarknessFidelity;
uniform mediump float uExposure;
uniform mediump float uLinearHdrOutput;
uniform mediump float uBreachBlend;
uniform mediump float uBreachWetness;
uniform mediump float uDetailMapsEnabled;
uniform mediump float uDebugSeamView;
uniform mediump float uDebugDisturbanceView;
`;

export const ACES_TONEMAP_GLSL = /* glsl */ `
mediump vec3 acesFilm(mediump vec3 x) {
  mediump float a = 2.51;
  mediump float b = 0.03;
  mediump float c = 2.43;
  mediump float d = 0.59;
  mediump float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

mediump vec3 finalizeWaterColor(mediump vec3 hdrColor) {
  mediump vec3 exposed = max(hdrColor, vec3(0.0)) * uExposure;
  if (uLinearHdrOutput > 0.5) {
    return exposed;
  }
  mediump vec3 mapped = acesFilm(exposed);
  mediump float dither = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  mapped = pow(mapped, vec3(1.0 / 2.2));
  mapped += (dither - 0.5) / 255.0;
  return clamp(mapped, 0.0, 1.0);
}
`;

export const PROCEDURAL_NOISE_GLSL = /* glsl */ `
mediump float hash21(highp vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

mediump float vNoise2(highp vec2 p) {
  highp vec2 i = floor(p);
  mediump vec2 f = fract(p);
  mediump vec2 u = f * f * (3.0 - 2.0 * f);
  mediump float a = hash21(i);
  mediump float b = hash21(i + vec2(1.0, 0.0));
  mediump float c = hash21(i + vec2(0.0, 1.0));
  mediump float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

mediump float fbm4(highp vec2 p) {
  mediump float v = 0.0;
  mediump float a = 0.5;
  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    v += a * vNoise2(p);
    p = rot * p * 2.03 + vec2(17.1, 31.7);
    a *= 0.5;
  }
  return v;
}

mediump float ridgedFbm3(highp vec2 p) {
  mediump float v = 0.0;
  mediump float a = 0.5;
  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    mediump float n = 1.0 - abs(vNoise2(p) * 2.0 - 1.0);
    v += a * n * n;
    p = rot * p * 2.11 + vec2(11.3, 23.9);
    a *= 0.5;
  }
  return v;
}
`;

/**
 * Analytic Beam volumetric torch backscatter + Volumetric Sun God Rays.
 * Branchless ray-cone chord + unrolled steps + IGN jitter.
 */
export function buildAnalyticBeamGlsl(beamSteps: 0 | 4 | 6, godRaySteps: 0 | 4 | 6 = beamSteps): string {
  const beamBody =
    beamSteps === 0
      ? /* glsl */ `
mediump vec3 beamScatter(mediump vec3 rd, highp float dist) {
  return vec3(0.0);
}
`
      : /* glsl */ `
mediump vec3 beamScatter(mediump vec3 rd, highp float dist) {
  if (uTorchOn < 0.5 || uBreachBlend > 0.94) return vec3(0.0);
  highp float tEnd = min(dist, min(uReachCone, 58.0));
  highp float tStart = 0.75;
  highp float chord = max(0.0, tEnd - tStart);
  if (chord <= 0.05) return vec3(0.0);
  mediump float j = ignNoise(gl_FragCoord.xy + fract(uTime) * 37.0);
  mediump vec3 acc = vec3(0.0);
  mediump float hg = phaseHG(dot(rd, -uTorchDir), 0.6);

  // Quadratic importance sampling concentrates samples inside 1..18m and prevents near-lens 1/d^2 fireflies
  for (int i = 0; i < ${beamSteps}; i++) {
    mediump float u = (float(i) + j) / ${beamSteps}.0;
    highp float t = mix(tStart, tEnd, u * u);
    highp float dt = (2.0 * u * chord) / ${beamSteps}.0;
    highp vec3 p = rd * t - uTorchPos;
    highp float d = max(length(p), 0.85);
    mediump float cone = smoothstep(uCosOuter, uCosInner, dot(vec3(p / d), uTorchDir));
    highp vec3 atten = exp(-uKd * (d + t));
    acc += uTorchColorLumens * cone * vec3(atten) * (dt / (d * d));
  }

  mediump float underwaterBeam = 1.0 - smoothstep(0.15, 0.94, uBreachBlend);
  return acc * hg * uSnowDensity * 0.075 * underwaterBeam;
}
`;

  const godRayBody =
    godRaySteps === 0
      ? /* glsl */ `
mediump vec3 sunGodRays(mediump vec3 rd, highp float dist, highp float camDepth) {
  return vec3(0.0);
}
`
      : /* glsl */ `
mediump vec3 sunGodRays(mediump vec3 rd, highp float dist, highp float camDepth) {
  if (uGodRayIntensity <= 0.01 || uCausticsEnabled < 0.5 || camDepth > 85.0) return vec3(0.0);
  mediump float underwaterMask = 1.0 - smoothstep(0.35, 0.85, uBreachBlend);
  if (underwaterMask <= 0.01) return vec3(0.0);

  highp float tMax = min(dist, 95.0);
  mediump float j = ignNoise(gl_FragCoord.xy + fract(uTime * 0.7) * 53.0);
  mediump float phase = phaseHG(dot(rd, uSunDir), 0.72);
  mediump vec3 sunDirSafe = vec3(uSunDir.x, max(0.22, uSunDir.y), uSunDir.z);
  mediump vec3 rayAcc = vec3(0.0);

  for (int i = 0; i < ${godRaySteps}; i++) {
    highp float t = mix(1.5, tMax, (float(i) + j) / ${godRaySteps}.0);
    highp float sampleDepth = max(0.0, camDepth - rd.y * t);
    if (sampleDepth > 0.0 && sampleDepth < 75.0) {
      highp vec2 projXZ = rd.xz * t + sunDirSafe.xz * (sampleDepth / sunDirSafe.y);
      highp vec2 p1 = projXZ * 0.14 + vec2(uTime * 0.14, -uTime * 0.11);
      highp vec2 p2 = projXZ * 0.21 + vec2(-uTime * 0.12, uTime * 0.16);
      mediump float shaft = sin(p1.x * 2.1 + cos(p1.y * 1.9 + uTime * 0.4)) * 0.5 + 0.5;
      shaft *= sin(p2.y * 2.3 - sin(p2.x * 2.0 - uTime * 0.35)) * 0.5 + 0.5;
      shaft = pow(shaft, 2.2);
      highp vec3 atten = exp(-uKd * (sampleDepth * 0.42 + t * 0.65));
      rayAcc += shaft * vec3(atten);
    }
  }

  mediump float depthFade = 1.0 - smoothstep(25.0, 82.0, camDepth);
  return rayAcc * uSunColorAtDepth * vec3(0.42, 0.85, 1.0) * (0.35 + phase * 1.45)
    * (tMax / ${godRaySteps}.0) * 0.022 * uGodRayIntensity * depthFade * underwaterMask;
}
`;

  return /* glsl */ `
mediump float ignNoise(highp vec2 xy) {
  return fract(52.9829189 * fract(dot(xy, vec2(0.06711056, 0.00583715))));
}

mediump float phaseHG(mediump float cosTheta, mediump float g) {
  mediump float g2 = g * g;
  return (1.0 - g2) / (4.0 * 3.14159265 * pow(max(0.05, 1.0 + g2 - 2.0 * g * cosTheta), 1.5));
}

${beamBody}
${godRayBody}
`;
}

export const WATER_SHADE_GLSL = /* glsl */ `
${ACES_TONEMAP_GLSL}

mediump float causticCell(highp vec2 p, highp float t) {
  highp vec2 i = floor(p);
  mediump vec2 f = fract(p);
  mediump float minDist = 1.5;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      mediump vec2 neighbor = vec2(float(x), float(y));
      highp vec2 cell = i + neighbor;
      mediump vec2 rnd = vec2(
        fract(sin(dot(cell, vec2(127.1, 311.7))) * 43758.5453),
        fract(sin(dot(cell, vec2(269.5, 183.3))) * 43758.5453)
      );
      mediump vec2 pt = 0.5 + 0.42 * sin(t * 1.15 + 6.2831 * rnd);
      mediump vec2 diff = neighbor + pt - f;
      minDist = min(minDist, dot(diff, diff));
    }
  }
  return clamp(minDist, 0.0, 1.0);
}

mediump float causticPattern(highp vec2 p, highp float t) {
  // Dual-layer animated cellular caustic network with gentle chromatic dispersion feel
  mediump float c1 = causticCell(p * 0.24 + vec2(t * 0.08, -t * 0.06), t);
  mediump float c2 = causticCell(p * 0.37 + vec2(-t * 0.07, t * 0.09), t * 1.25);
  mediump float net = pow(clamp((c1 + c2) * 0.58, 0.0, 1.0), 3.4);
  return net * 1.85;
}

mediump vec3 computeTorchAtPoint(highp vec3 relPos, mediump vec3 normal, mediump vec3 V, mediump float roughness) {
  if (uTorchOn < 0.5) return vec3(0.0);
  highp vec3 toFrag = relPos - uTorchPos;
  highp float d = max(length(toFrag), 0.35);
  mediump vec3 L = vec3(-toFrag / d);
  mediump float cone = smoothstep(uCosOuter, uCosInner, dot(-L, uTorchDir));
  mediump float ndl = max(dot(normal, L), 0.04);
  mediump vec3 H = normalize(L + V);
  mediump float shininess = mix(128.0, 10.0, clamp(roughness, 0.05, 0.98));
  mediump float spec = pow(max(dot(normal, H), 0.0), shininess) * mix(0.65, 0.06, roughness);
  highp vec3 atten = exp(-uKd * d);
  return uTorchColorLumens * cone * (ndl * 0.52 + spec * 0.45) * vec3(atten) / (d * d);
}

mediump vec3 applyWaterOpticsPBR(
  mediump vec3 albedo,
  mediump vec3 normal,
  mediump float roughness,
  highp vec3 relPos,
  highp vec2 worldXZ,
  highp float dist,
  highp float fragWorldY,
  mediump float predictedMask
) {
  highp float depthBelowSurface = max(0.0, uSeaLevel - fragWorldY);
  mediump vec3 V = normalize(vec3(-relPos));
  mediump float ndlSun = max(dot(normal, uSunDir), 0.0);
  mediump float wrapSun = max(0.0, (dot(normal, uSunDir) + 0.45) / 1.45);

  // Sunlit / shallow caustics with sun refraction projection
  mediump float caustic = 0.0;
  if (uCausticsEnabled > 0.5 && depthBelowSurface < 58.0) {
    mediump float cFade = (1.0 - smoothstep(10.0, 58.0, depthBelowSurface)) * smoothstep(0.0, 0.8, depthBelowSurface);
    highp vec2 causticXZ = worldXZ - uSunDir.xz * (depthBelowSurface * 0.25);
    caustic = causticPattern(causticXZ, uTime) * cFade * max(dot(normal, vec3(0.0, 1.0, 0.0)), 0.15) * uCausticIntensity;
  }

  // Depth-based spectral absorption (red vanishes first, green next, blue persists)
  mediump vec3 sunDepthFactor = uSunColorAtDepth * vec3(exp(-uKd * depthBelowSurface * 0.42));

  // Sun specular response (crisp wet glints on rocks/corals/wrecks)
  mediump vec3 HSun = normalize(uSunDir + V);
  mediump float shininess = mix(110.0, 8.0, clamp(roughness, 0.05, 0.98));
  mediump float specSun = pow(max(dot(normal, HSun), 0.0), shininess) * mix(0.48, 0.03, roughness) * (0.45 + caustic * 0.85);

  // Sky/water hemisphere indirect fill (cool downward scatter + subtle seabed bounce)
  mediump float hemi = normal.y * 0.5 + 0.5;
  mediump vec3 hemiFill = mix(vec3(0.04, 0.07, 0.10), vec3(0.14, 0.28, 0.38), hemi) * sunDepthFactor;
  mediump vec3 ambientFloor = vec3(0.008, 0.016, 0.028) * (1.0 - uDarknessFidelity);

  mediump vec3 torchIrrad = computeTorchAtPoint(relPos, normal, V, roughness);
  mediump vec3 sunIrrad = sunDepthFactor * (ndlSun * 1.15 + wrapSun * 0.35 + caustic * 1.35);

  mediump vec3 lit = albedo * (sunIrrad + hemiFill + torchIrrad + ambientFloor) + sunDepthFactor * specSun;

  // Smooth above/below water optical transition across -2m..+2m band
  highp float underwaterPath = max(0.0, (uSeaLevel - fragWorldY) / max(0.05, abs(V.y) + 0.15));
  highp float opticalDist = mix(dist, min(dist, underwaterPath), uBreachBlend);
  highp float airFactor = mix(0.55, 0.035, uBreachBlend * step(uSeaLevel, fragWorldY));
  mediump vec3 effectiveKd = mix(uKd, vec3(0.00045, 0.00055, 0.00075), uBreachBlend * 0.92 * step(uSeaLevel - 0.5, fragWorldY));
  mediump vec3 trans = vec3(exp(-effectiveKd * opticalDist * airFactor));

  mediump vec3 rd = normalize(vec3(relPos));
  // Match skybox-last background scatter at camera depth so terrain horizon blends seamlessly
  mediump vec3 camSunFactor = uSunColorAtDepth * vec3(exp(-uKd * max(0.0, uDepth) * 0.42));
  mediump float upGlow = smoothstep(-0.38, 0.92, rd.y);
  mediump vec3 waterScatterEnv = uWaterScatterColor * camSunFactor * mix(0.26, 1.45, upGlow);
  mediump vec3 airFogCol = vec3(0.36, 0.58, 0.76) * clamp(uSunDir.y * 1.4 + 0.35, 0.08, 1.0);
  mediump vec3 fogScatter = mix(waterScatterEnv, airFogCol, uBreachBlend * 0.9);
  mediump vec3 inscatter = fogScatter * (1.0 - trans);

  mediump vec3 beam = beamScatter(rd, dist) * (1.0 - uBreachBlend * 0.75);
  mediump vec3 godRays = sunGodRays(rd, dist, max(0.0, uDepth));

  mediump vec3 finalColor = lit * trans + inscatter + beam + godRays;

  // Honest Map survey view tint
  if (uSurveyView > 0.5) {
    mediump vec3 surveyTint = mix(vec3(0.08, 0.65, 0.45), vec3(0.45, 0.28, 0.75), predictedMask);
    finalColor = mix(finalColor, surveyTint * 0.4 + finalColor * 0.7, 0.55);
  }

  // Sonar expanding wireframe pulse
  if (uSonarActive > 0.5) {
    highp float sDist = length(relPos.xz - uSonarOrigin.xz);
    highp float ring = 1.0 - smoothstep(0.0, 16.0, abs(sDist - uSonarRadius));
    mediump float gridX = abs(fract(relPos.x * 0.125) - 0.5);
    mediump float gridZ = abs(fract(relPos.z * 0.125) - 0.5);
    mediump float wire = 1.0 - smoothstep(0.04, 0.10, min(gridX, gridZ));
    mediump float trail = smoothstep(uSonarRadius - 180.0, uSonarRadius, sDist) * step(sDist, uSonarRadius);
    mediump vec3 sonarCol = mix(vec3(0.15, 0.95, 0.65), vec3(0.95, 0.65, 0.25), predictedMask);
    finalColor += sonarCol * (ring * 0.95 + wire * trail * 0.5);
  }

  // Dark adaptation modest sensitivity boost in deep midnight zone
  mediump float sens = mix(1.0, 1.45, uDarkAdaptation);
  finalColor *= sens;

  return finalizeWaterColor(finalColor);
}

// Legacy 6-arg signature wrapper so existing callers compile cleanly
mediump vec3 applyWaterOptics(
  mediump vec3 albedo,
  mediump vec3 normal,
  highp vec3 relPos,
  highp float dist,
  highp float fragWorldY,
  mediump float predictedMask
) {
  return applyWaterOpticsPBR(albedo, normal, 0.62, relPos, relPos.xz, dist, fragWorldY, predictedMask);
}
`;
