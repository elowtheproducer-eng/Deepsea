/**
 * Layered Instanced Environmental Life, Reef Detail & GPU Boid Schooling.
 * - 6 instanced layers: Rocks, Corals, Kelp, Foreground Small Detail, Far Impostors, and GPU Fish Schools.
 * - Fish kinematics (boids-style schooling swirl, analytical heading rotation, camera avoidance,
 *   and spine-wave swimming) run 100% in the vertex shader using InstancedBufferAttributes.
 * - Triplanar detail normal & roughness response + PBR lighting via applyWaterOpticsPBR.
 * - Stamps nearby benthic fauna into SeabedDisturbanceSystem to leave soft silt trails.
 */

import * as THREE from 'three';
import {
  WATER_UNIFORMS_GLSL,
  WATER_SHADE_GLSL,
  PROCEDURAL_NOISE_GLSL,
  WaterUniforms,
  buildAnalyticBeamGlsl,
} from '../shaders/waterCommon.glsl';
import type { SeabedDisturbanceSystem } from '../gpu/seabedSimulation';

const STRIDE = 8;
const FISH_STRIDE = 10;

type LayerMode = 'rock' | 'coral' | 'kelp' | 'small' | 'impostor' | 'fish';

function createInstancedBioMaterial(
  waterUniforms: WaterUniforms,
  beamSteps: 0 | 4 | 6,
  godRaySteps: 0 | 4 | 6,
  mode: LayerMode
): THREE.ShaderMaterial {
  const isFish = mode === 'fish';
  const roughnessLiteral =
    mode === 'fish'
      ? '0.32'
      : mode === 'coral'
      ? '0.58'
      : mode === 'kelp'
      ? '0.45'
      : mode === 'small'
      ? '0.52'
      : '0.78';

  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: mode === 'kelp' ? THREE.DoubleSide : THREE.FrontSide,
    uniforms: {
      ...waterUniforms,
      uCamWorldXZ: { value: new THREE.Vector2() },
      uCamWorldY: { value: 0 },
    },
    vertexShader: /* glsl */ `
precision highp float;

uniform float uTime;
uniform vec2 uCamWorldXZ;
uniform float uCamWorldY;
${
  isFish
    ? `
in vec4 aFishAnchor; // xyz = world anchor, w = scale
in vec4 aFishMeta;   // x = phase, y = orbitRadius, z = speed (+ school/cruise, - benthic), w = id
`
    : ''
}

out vec4 vA; // xyz = normal, w = tint/eyeshine
out vec4 vB; // xyz = relPos, w = dist
out vec4 vC; // rgb = instanceColor, w = worldY

void main() {
  vec3 pos = position;
  vec3 norm = normal;

  #ifdef USE_INSTANCING_COLOR
    vec3 instCol = instanceColor;
  #else
    vec3 instCol = vec3(0.65, 0.72, 0.78);
  #endif

  ${
    isFish
      ? /* glsl */ `
  // Pure-GPU boid-like schooling swirl + analytical heading + camera avoidance
  float scale = max(0.08, aFishAnchor.w);
  float phase = aFishMeta.x;
  float rad = aFishMeta.y;
  float signedSpd = aFishMeta.z;
  float spd = abs(signedSpd);
  float isBenthic = step(signedSpd, 0.0);

  float t = uTime * spd + phase;
  float swirlX = cos(t) * rad + sin(t * 2.1 + phase) * 1.4;
  float swirlZ = sin(t * 0.87) * rad + cos(t * 1.7 - phase) * 1.4;
  float bobY = isBenthic > 0.5 ? 0.0 : sin(t * 0.65 + phase) * 1.1;

  // Velocity tangent -> smooth yaw & gentle bank
  float vx = -sin(t) * rad * spd + cos(t * 2.1 + phase) * 2.9 * spd;
  float vz = cos(t * 0.87) * rad * 0.87 * spd - sin(t * 1.7 - phase) * 2.4 * spd;
  float yaw = atan(vx, vz);

  // Camera avoidance radial push when diving close
  vec3 relCenter = vec3(
    aFishAnchor.x + swirlX - uCamWorldXZ.x,
    aFishAnchor.y + bobY,
    aFishAnchor.z + swirlZ - uCamWorldXZ.y
  );
  vec2 away = relCenter.xz;
  float camDist2D = length(away);
  if (camDist2D < 5.5 && abs(relCenter.y - uCamWorldY) < 4.5 && camDist2D > 0.05) {
    float push = (5.5 - camDist2D) * 0.65;
    relCenter.xz += normalize(away) * push;
  }

  // Spine sine-wave swim stroke
  float swimPhase = uTime * (6.5 + spd * 3.2) + phase * 3.0;
  float tailMask = smoothstep(-0.08, 0.55, -pos.z);
  pos.x += sin(swimPhase - pos.z * 5.2) * 0.17 * tailMask;
  pos *= scale;

  float cy = cos(yaw);
  float sy = sin(yaw);
  vec3 rotPos = vec3(pos.x * cy + pos.z * sy, pos.y, -pos.x * sy + pos.z * cy);
  vec3 worldN = normalize(vec3(norm.x * cy + norm.z * sy, norm.y, -norm.x * sy + norm.z * cy));
  vec4 worldPos = vec4(relCenter + rotPos, 1.0);
  `
      : /* glsl */ `
  #ifdef USE_INSTANCING
    mat4 instMat = instanceMatrix;
  #else
    mat4 instMat = mat4(1.0);
  #endif
  ${
    mode === 'coral'
      ? `
  float swayPhase = uTime * 1.35 + instMat[3][0] * 0.35 + instMat[3][2] * 0.28;
  float bend = max(0.0, pos.y) * 0.12;
  pos.x += sin(swayPhase) * bend;
  pos.z += cos(swayPhase * 0.8) * bend * 0.7;
  `
      : mode === 'kelp'
      ? `
  float kPhase = uTime * 1.65 + instMat[3][0] * 0.25 + instMat[3][2] * 0.32;
  float h01 = clamp(pos.y * 0.35, 0.0, 1.4);
  pos.x += sin(kPhase + pos.y * 1.2) * h01 * 0.28;
  pos.z += cos(kPhase * 0.85 + pos.y * 0.9) * h01 * 0.22;
  `
      : ''
  }
  vec4 worldPos = instMat * vec4(pos, 1.0);
  vec3 worldN = normalize(mat3(instMat) * norm);
  `
  }

  vec4 mvPos = viewMatrix * worldPos;
  float dist = length(mvPos.xyz);

  vA = vec4(worldN, ${isFish ? 'step(0.24, position.z)' : '0.0'});
  vB = vec4(worldPos.x, worldPos.y - uCamWorldY, worldPos.z, dist);
  vC = vec4(instCol, worldPos.y);
  gl_Position = projectionMatrix * mvPos;
}
`,
    fragmentShader: /* glsl */ `
precision mediump float;
${WATER_UNIFORMS_GLSL}
${PROCEDURAL_NOISE_GLSL}
${buildAnalyticBeamGlsl(beamSteps, godRaySteps)}
${WATER_SHADE_GLSL}

in vec4 vA;
in vec4 vB;
in vec4 vC;
uniform highp vec2 uCamWorldXZ;
uniform sampler2D uRockDetailMap;
uniform sampler2D uCoralDetailMap;
out vec4 fragColor;

void main() {
  mediump vec3 N = normalize(vA.xyz);
  mediump vec3 albedo = vC.rgb;
  highp vec2 worldXZ = vB.xz + uCamWorldXZ;
  mediump float roughness = ${roughnessLiteral};

  if (uDetailMapsEnabled > 0.5) {
    highp vec2 detUv = worldXZ * ${mode === 'small' ? '1.6' : '0.45'} + vec2(vC.w * 0.3);
    ${
      mode === 'rock' || mode === 'impostor'
        ? `
    mediump vec4 det = texture(uRockDetailMap, detUv);
    N = normalize(N + vec3(det.r * 2.0 - 1.0, 0.0, det.g * 2.0 - 1.0) * 0.32);
    roughness = clamp(det.b, 0.25, 0.94);
    albedo *= mix(0.75, 1.15, det.a);
    `
        : mode === 'coral' || mode === 'small'
        ? `
    mediump vec4 det = texture(uCoralDetailMap, detUv);
    N = normalize(N + vec3(det.r * 2.0 - 1.0, 0.0, det.g * 2.0 - 1.0) * 0.28);
    roughness = clamp(det.b * 0.85, 0.22, 0.88);
    albedo *= mix(0.82, 1.18, det.a);
    `
        : ''
    }
  }

  // Upward silt dusting on rocks/impostors
  ${
    mode === 'rock' || mode === 'impostor'
      ? `albedo = mix(albedo, vec3(0.42, 0.40, 0.34), smoothstep(0.55, 0.92, N.y) * 0.35);`
      : ''
  }

  mediump vec3 col = applyWaterOpticsPBR(albedo, N, roughness, vB.xyz, worldXZ, vB.w, vC.w, 0.0);

  // Bioluminescence & eyeshine glint for fauna inside torch cone
  if (vA.w > 0.5 && uTorchOn > 0.5) {
    mediump vec3 dir = normalize(vec3(vB.xyz - uTorchPos));
    mediump float inCone = smoothstep(uCosOuter, uCosInner, dot(dir, uTorchDir));
    col += vec3(0.45, 0.95, 1.0) * inCone * exp(-vB.w * 0.055) * 0.6;
  }

  fragColor = vec4(col, 1.0);
}
`,
  });
}

function buildFishGeometry(): THREE.BufferGeometry {
  const geo = new THREE.OctahedronGeometry(0.22, 2);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const tail = z < -0.07 ? 1.95 : 1.0;
    const dorsal = y > 0.10 && Math.abs(z) < 0.08 ? 1.45 : 1.0;
    pos.setXYZ(i, x * 0.52, y * 0.88 * tail * dorsal, z * 2.45);
  }
  geo.computeVertexNormals();
  return geo;
}

function buildCoralGeometry(): THREE.BufferGeometry {
  const geo = new THREE.ConeGeometry(0.46, 1.25, 7, 3);
  geo.translate(0, 0.62, 0);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const flare = 0.55 + 0.92 * y + Math.sin(Math.atan2(z, x) * 5.0) * 0.14 * y;
    pos.setXYZ(i, x * flare, y, z * flare);
  }
  geo.computeVertexNormals();
  return geo;
}

function buildKelpGeometry(): THREE.BufferGeometry {
  const geo = new THREE.PlaneGeometry(0.38, 2.8, 1, 6);
  geo.translate(0, 1.4, 0);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const taper = Math.sin(Math.min(1, y / 2.8) * Math.PI) * 1.15 + 0.2;
    const twist = Math.sin(y * 2.4) * 0.09;
    pos.setXYZ(i, x * taper + twist, y, Math.cos(y * 1.8) * 0.07);
  }
  geo.computeVertexNormals();
  return geo;
}

export class LifeSystem {
  group = new THREE.Group();
  private waterUniforms: WaterUniforms;

  private rocksMesh: THREE.InstancedMesh;
  private coralsMesh: THREE.InstancedMesh;
  private kelpMesh: THREE.InstancedMesh;
  private smallMesh: THREE.InstancedMesh;
  private impostorMesh: THREE.InstancedMesh;
  private fishMesh: THREE.InstancedMesh;

  private rockMat: THREE.ShaderMaterial;
  private coralMat: THREE.ShaderMaterial;
  private kelpMat: THREE.ShaderMaterial;
  private smallMat: THREE.ShaderMaterial;
  private impostorMat: THREE.ShaderMaterial;
  private fishMat: THREE.ShaderMaterial;

  private fishAnchorAttr: THREE.InstancedBufferAttribute;
  private fishMetaAttr: THREE.InstancedBufferAttribute;
  private fishAnchorArr: Float32Array;
  private fishMetaArr: Float32Array;

  private maxRocks = 3600;
  private maxCorals = 2600;
  private maxKelp = 1800;
  private maxSmall = 2200;
  private maxImpostors = 1200;
  private maxFish = 700;

  private rockData = new Float32Array(0);
  private rockCount = 0;
  private coralData = new Float32Array(0);
  private coralCount = 0;
  private kelpData = new Float32Array(0);
  private kelpCount = 0;
  private smallData = new Float32Array(0);
  private smallCount = 0;
  private impostorData = new Float32Array(0);
  private impostorCount = 0;
  private fishData = new Float32Array(0);
  private fishCount = 0;

  private worker: Worker | null = null;
  private pendingRequest = false;
  private nextRequestId = 1;
  private minValidRequestId = 1;
  private lastSpawnEast = 1e9;
  private lastSpawnNorth = 1e9;
  private lastSpawnCamH = 1e9;
  private lastSpawnOriginLat = Number.NaN;
  private lastSpawnOriginLon = Number.NaN;
  private lastSpawnScale = -1;

  // Debug Scale Cubes (1m & 10m) and Torch Gizmo
  scaleCubesGroup = new THREE.Group();
  torchGizmo: THREE.LineSegments;

  // Pre-allocated scratch math (zero GC)
  private mat4 = new THREE.Matrix4();
  private quat = new THREE.Quaternion();
  private euler = new THREE.Euler();
  private pos = new THREE.Vector3();
  private scale = new THREE.Vector3();
  private color = new THREE.Color();
  private identityMat4 = new THREE.Matrix4();

  countsSummary = {
    rocks: 0,
    corals: 0,
    kelp: 0,
    small: 0,
    impostors: 0,
    fish: 0,
  };

  constructor(waterUniforms: WaterUniforms) {
    this.waterUniforms = waterUniforms;
    this.group.matrixAutoUpdate = false;

    const rockGeo = new THREE.DodecahedronGeometry(0.65, 1);
    this.rockMat = createInstancedBioMaterial(waterUniforms, 4, 4, 'rock');
    this.rocksMesh = new THREE.InstancedMesh(rockGeo, this.rockMat, this.maxRocks);
    this.rocksMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.rocksMesh.setColorAt(0, this.color.setRGB(0.28, 0.26, 0.23));
    this.rocksMesh.count = 0;
    this.rocksMesh.frustumCulled = false;
    this.group.add(this.rocksMesh);

    const coralGeo = buildCoralGeometry();
    this.coralMat = createInstancedBioMaterial(waterUniforms, 4, 4, 'coral');
    this.coralsMesh = new THREE.InstancedMesh(coralGeo, this.coralMat, this.maxCorals);
    this.coralsMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.coralsMesh.setColorAt(0, this.color.setRGB(0.85, 0.55, 0.42));
    this.coralsMesh.count = 0;
    this.coralsMesh.frustumCulled = false;
    this.group.add(this.coralsMesh);

    const kelpGeo = buildKelpGeometry();
    this.kelpMat = createInstancedBioMaterial(waterUniforms, 4, 4, 'kelp');
    this.kelpMesh = new THREE.InstancedMesh(kelpGeo, this.kelpMat, this.maxKelp);
    this.kelpMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.kelpMesh.setColorAt(0, this.color.setRGB(0.16, 0.46, 0.22));
    this.kelpMesh.count = 0;
    this.kelpMesh.frustumCulled = false;
    this.group.add(this.kelpMesh);

    const smallGeo = new THREE.OctahedronGeometry(0.45, 0);
    this.smallMat = createInstancedBioMaterial(waterUniforms, 4, 4, 'small');
    this.smallMesh = new THREE.InstancedMesh(smallGeo, this.smallMat, this.maxSmall);
    this.smallMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.smallMesh.setColorAt(0, this.color.setRGB(0.92, 0.65, 0.38));
    this.smallMesh.count = 0;
    this.smallMesh.frustumCulled = false;
    this.group.add(this.smallMesh);

    const impostorGeo = new THREE.DodecahedronGeometry(0.85, 0);
    this.impostorMat = createInstancedBioMaterial(waterUniforms, 4, 4, 'impostor');
    this.impostorMesh = new THREE.InstancedMesh(impostorGeo, this.impostorMat, this.maxImpostors);
    this.impostorMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.impostorMesh.setColorAt(0, this.color.setRGB(0.32, 0.36, 0.32));
    this.impostorMesh.count = 0;
    this.impostorMesh.frustumCulled = false;
    this.group.add(this.impostorMesh);

    // GPU-driven fish schools (position/rotation animated in vertex shader via aFishAnchor & aFishMeta)
    const fishGeo = buildFishGeometry();
    this.fishAnchorArr = new Float32Array(this.maxFish * 4);
    this.fishMetaArr = new Float32Array(this.maxFish * 4);
    this.fishAnchorAttr = new THREE.InstancedBufferAttribute(this.fishAnchorArr, 4);
    this.fishAnchorAttr.setUsage(THREE.DynamicDrawUsage);
    this.fishMetaAttr = new THREE.InstancedBufferAttribute(this.fishMetaArr, 4);
    this.fishMetaAttr.setUsage(THREE.DynamicDrawUsage);
    fishGeo.setAttribute('aFishAnchor', this.fishAnchorAttr);
    fishGeo.setAttribute('aFishMeta', this.fishMetaAttr);

    this.fishMat = createInstancedBioMaterial(waterUniforms, 4, 4, 'fish');
    this.fishMesh = new THREE.InstancedMesh(fishGeo, this.fishMat, this.maxFish);
    this.fishMesh.setColorAt(0, this.color.setRGB(0.72, 0.82, 0.90));
    for (let i = 0; i < this.maxFish; i++) {
      this.fishMesh.setMatrixAt(i, this.identityMat4);
    }
    this.fishMesh.instanceMatrix.needsUpdate = true;
    this.fishMesh.count = 0;
    this.fishMesh.frustumCulled = false;
    this.group.add(this.fishMesh);

    // Build 1m & 10m Scale Check Cubes (§20.3)
    const cube1 = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
      new THREE.LineBasicMaterial({ color: 0x38bdf8 })
    );
    cube1.position.set(-2.5, 0, -8);
    const cube10 = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(10, 10, 10)),
      new THREE.LineBasicMaterial({ color: 0xf59e0b })
    );
    cube10.position.set(8, 0, -24);
    this.scaleCubesGroup.add(cube1, cube10);
    this.scaleCubesGroup.visible = false;
    this.group.add(this.scaleCubesGroup);

    // Torch cone gizmo
    const coneGeo = new THREE.ConeGeometry(4.5, 16, 12, 1, true);
    coneGeo.rotateX(Math.PI / 2);
    coneGeo.translate(0, 0, -8);
    this.torchGizmo = new THREE.LineSegments(
      new THREE.EdgesGeometry(coneGeo),
      new THREE.LineBasicMaterial({ color: 0xfef08a })
    );
    this.torchGizmo.visible = false;
    this.group.add(this.torchGizmo);

    // Web Worker #1: SpawnWorker
    try {
      this.worker = new Worker(new URL('../workers/spawnWorker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker.onmessage = (e) => {
        const d = e.data;
        if (d.requestId < this.minValidRequestId) {
          return;
        }
        this.pendingRequest = false;
        this.rockData = d.rocks;
        this.rockCount = d.rockCount;
        this.coralData = d.corals;
        this.coralCount = d.coralCount;
        this.kelpData = d.kelp;
        this.kelpCount = d.kelpCount;
        this.smallData = d.small;
        this.smallCount = d.smallCount;
        this.impostorData = d.impostors;
        this.impostorCount = d.impostorCount;
        this.fishData = d.fish;
        this.fishCount = d.fishCount;
        this.applyStaticBuffers(d.camEast, d.camNorth);
      };
      this.worker.onerror = () => {
        this.pendingRequest = false;
      };
    } catch {
      this.worker = null;
    }
  }

  private uploadLayer(
    mesh: THREE.InstancedMesh,
    data: Float32Array,
    count: number,
    maxCount: number,
    camEast: number,
    camNorth: number,
    yScale: number
  ): number {
    const active = Math.min(count, maxCount);
    mesh.count = active;
    for (let i = 0; i < active; i++) {
      const off = i * STRIDE;
      this.pos.set(data[off] - camEast, data[off + 1], data[off + 2] - camNorth);
      this.euler.set(0, data[off + 4], 0);
      this.quat.setFromEuler(this.euler);
      const s = data[off + 3];
      this.scale.set(s, s * yScale, s);
      this.mat4.compose(this.pos, this.quat, this.scale);
      mesh.setMatrixAt(i, this.mat4);
      this.color.setRGB(data[off + 5], data[off + 6], data[off + 7]);
      mesh.setColorAt(i, this.color);
    }
    mesh.instanceMatrix.clearUpdateRanges();
    mesh.instanceMatrix.addUpdateRange(0, active * 16);
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) {
      mesh.instanceColor.clearUpdateRanges();
      mesh.instanceColor.addUpdateRange(0, active * 3);
      mesh.instanceColor.needsUpdate = true;
    }
    return active;
  }

  private applyStaticBuffers(camEast: number, camNorth: number) {
    this.countsSummary.rocks = this.uploadLayer(
      this.rocksMesh,
      this.rockData,
      this.rockCount,
      this.maxRocks,
      camEast,
      camNorth,
      0.72
    );
    this.countsSummary.corals = this.uploadLayer(
      this.coralsMesh,
      this.coralData,
      this.coralCount,
      this.maxCorals,
      camEast,
      camNorth,
      1.0
    );
    this.countsSummary.kelp = this.uploadLayer(
      this.kelpMesh,
      this.kelpData,
      this.kelpCount,
      this.maxKelp,
      camEast,
      camNorth,
      1.0
    );
    this.countsSummary.small = this.uploadLayer(
      this.smallMesh,
      this.smallData,
      this.smallCount,
      this.maxSmall,
      camEast,
      camNorth,
      0.65
    );
    this.countsSummary.impostors = this.uploadLayer(
      this.impostorMesh,
      this.impostorData,
      this.impostorCount,
      this.maxImpostors,
      camEast,
      camNorth,
      0.55
    );

    // Upload GPU fish anchors & attributes (zero per-frame CPU matrix loop)
    const activeFish = Math.min(this.fishCount, this.maxFish);
    this.fishMesh.count = activeFish;
    this.countsSummary.fish = activeFish;
    for (let i = 0; i < activeFish; i++) {
      const off = i * FISH_STRIDE;
      const a = i * 4;
      this.fishAnchorArr[a] = this.fishData[off];
      this.fishAnchorArr[a + 1] = this.fishData[off + 1];
      this.fishAnchorArr[a + 2] = this.fishData[off + 2];
      this.fishAnchorArr[a + 3] = this.fishData[off + 3];

      this.fishMetaArr[a] = this.fishData[off + 4];
      this.fishMetaArr[a + 1] = this.fishData[off + 8];
      this.fishMetaArr[a + 2] = this.fishData[off + 9];
      this.fishMetaArr[a + 3] = i;

      this.color.setRGB(this.fishData[off + 5], this.fishData[off + 6], this.fishData[off + 7]);
      this.fishMesh.setColorAt(i, this.color);
    }
    this.fishAnchorAttr.needsUpdate = true;
    this.fishMetaAttr.needsUpdate = true;
    if (this.fishMesh.instanceColor) {
      this.fishMesh.instanceColor.clearUpdateRanges();
      this.fishMesh.instanceColor.addUpdateRange(0, activeFish * 3);
      this.fishMesh.instanceColor.needsUpdate = true;
    }
  }

  private reoffsetLayer(
    mesh: THREE.InstancedMesh,
    data: Float32Array,
    camEast: number,
    camNorth: number,
    yScale: number
  ) {
    if (mesh.count <= 0) return;
    for (let i = 0; i < mesh.count; i++) {
      const off = i * STRIDE;
      this.pos.set(data[off] - camEast, data[off + 1], data[off + 2] - camNorth);
      this.euler.set(0, data[off + 4], 0);
      this.quat.setFromEuler(this.euler);
      const s = data[off + 3];
      this.scale.set(s, s * yScale, s);
      this.mat4.compose(this.pos, this.quat, this.scale);
      mesh.setMatrixAt(i, this.mat4);
    }
    mesh.instanceMatrix.needsUpdate = true;
  }

  feedDisturbers(sim: SeabedDisturbanceSystem, timeSec: number, camEast: number, camNorth: number) {
    if (this.fishCount <= 0) return;
    let added = 0;
    const strideStep = Math.max(1, Math.floor(this.fishCount / 24));
    for (let i = 0; i < this.fishCount && added < 6; i += strideStep) {
      const off = i * FISH_STRIDE;
      const signedSpd = this.fishData[off + 9];
      if (signedSpd >= 0) continue; // Only benthic/near-seabed fauna stamp silt trails
      const ax = this.fishData[off];
      const az = this.fishData[off + 2];
      if (Math.hypot(ax - camEast, az - camNorth) > 48) continue;
      const phase = this.fishData[off + 4];
      const rad = this.fishData[off + 8];
      const t = timeSec * Math.abs(signedSpd) + phase;
      const wx = ax + Math.cos(t) * rad;
      const wz = az + Math.sin(t * 0.87) * rad;
      sim.addDisturber(wx, wz, 0.9, 0.55);
      added++;
    }
  }

  update(params: {
    timeSec: number;
    camEast: number;
    camNorth: number;
    camH: number;
    originLat: number;
    originLon: number;
    reachMeters: number;
    maxSpawnRadiusM: number;
    spawnScale: number;
    timeOfDay: number;
    seed: number;
    showActors: boolean;
    showScaleCubes: boolean;
    showTorchGizmo: boolean;
    camera: THREE.PerspectiveCamera;
    isWarp: boolean;
  }) {
    const {
      camEast,
      camNorth,
      camH,
      originLat,
      originLon,
      reachMeters,
      maxSpawnRadiusM,
      spawnScale,
      timeOfDay,
      seed,
      showActors,
      showScaleCubes,
      showTorchGizmo,
      camera,
      isWarp,
    } = params;

    this.rocksMesh.visible = !isWarp;
    this.coralsMesh.visible = !isWarp;
    this.kelpMesh.visible = !isWarp;
    this.smallMesh.visible = !isWarp;
    this.impostorMesh.visible = !isWarp;
    this.fishMesh.visible = showActors && !isWarp;

    const mats = this.getMaterials() as THREE.ShaderMaterial[];
    for (let i = 0; i < mats.length; i++) {
      mats[i].uniforms.uCamWorldY.value = camH;
      mats[i].uniforms.uCamWorldXZ.value.set(camEast, camNorth);
    }

    this.scaleCubesGroup.visible = showScaleCubes;
    if (showScaleCubes) {
      this.scaleCubesGroup.position.set(0, camH, 0);
    }
    this.torchGizmo.visible = showTorchGizmo;
    if (showTorchGizmo) {
      this.torchGizmo.position.set(0, camH, 0);
      this.torchGizmo.quaternion.copy(camera.quaternion);
    }

    if (isWarp) return;

    const moved = Math.hypot(camEast - this.lastSpawnEast, camNorth - this.lastSpawnNorth);
    const originChanged =
      !Number.isFinite(this.lastSpawnOriginLat) ||
      Math.abs(originLat - this.lastSpawnOriginLat) > 1e-6 ||
      Math.abs(originLon - this.lastSpawnOriginLon) > 1e-6;
    const depthChanged = Math.abs(camH - this.lastSpawnCamH) > 14.0;
    const scaleChanged = Math.abs(spawnScale - this.lastSpawnScale) > 0.08;

    if (originChanged) {
      this.rockCount = 0;
      this.coralCount = 0;
      this.kelpCount = 0;
      this.smallCount = 0;
      this.impostorCount = 0;
      this.fishCount = 0;
      this.rocksMesh.count = 0;
      this.coralsMesh.count = 0;
      this.kelpMesh.count = 0;
      this.smallMesh.count = 0;
      this.impostorMesh.count = 0;
      this.fishMesh.count = 0;
      this.countsSummary.rocks = 0;
      this.countsSummary.corals = 0;
      this.countsSummary.kelp = 0;
      this.countsSummary.small = 0;
      this.countsSummary.impostors = 0;
      this.countsSummary.fish = 0;
      this.minValidRequestId = this.nextRequestId;
      this.pendingRequest = false;
    }

    if (this.worker && !this.pendingRequest && (originChanged || moved > 12.0 || depthChanged || scaleChanged)) {
      this.pendingRequest = true;
      this.lastSpawnEast = camEast;
      this.lastSpawnNorth = camNorth;
      this.lastSpawnCamH = camH;
      this.lastSpawnOriginLat = originLat;
      this.lastSpawnOriginLon = originLon;
      this.lastSpawnScale = spawnScale;
      this.worker.postMessage({
        requestId: this.nextRequestId++,
        camEast,
        camNorth,
        camH,
        originLat,
        originLon,
        reachMeters,
        maxSpawnRadiusM,
        spawnScale,
        maxRocks: Math.min(this.maxRocks, Math.round(2200 * spawnScale)),
        maxCorals: Math.min(this.maxCorals, Math.round(1600 * spawnScale)),
        maxKelp: Math.min(this.maxKelp, Math.round(1100 * spawnScale)),
        maxSmall: Math.min(this.maxSmall, Math.round(1400 * spawnScale)),
        maxImpostors: Math.min(this.maxImpostors, Math.round(750 * spawnScale)),
        maxFish: Math.min(this.maxFish, Math.round(420 * spawnScale)),
        timeOfDay,
        seed,
      });
    }

    // Re-offset static ground layers cleanly when floating origin shifts slightly between worker runs
    if (moved > 0.01 && !originChanged) {
      this.reoffsetLayer(this.rocksMesh, this.rockData, camEast, camNorth, 0.72);
      this.reoffsetLayer(this.coralsMesh, this.coralData, camEast, camNorth, 1.0);
      this.reoffsetLayer(this.kelpMesh, this.kelpData, camEast, camNorth, 1.0);
      this.reoffsetLayer(this.smallMesh, this.smallData, camEast, camNorth, 0.65);
      this.reoffsetLayer(this.impostorMesh, this.impostorData, camEast, camNorth, 0.55);
    }
  }

  getMaterials(): THREE.Material[] {
    return [this.rockMat, this.coralMat, this.kelpMat, this.smallMat, this.impostorMat, this.fishMat];
  }

  dispose() {
    this.worker?.terminate();
    this.rocksMesh.geometry.dispose();
    this.rockMat.dispose();
    this.coralsMesh.geometry.dispose();
    this.coralMat.dispose();
    this.kelpMesh.geometry.dispose();
    this.kelpMat.dispose();
    this.smallMesh.geometry.dispose();
    this.smallMat.dispose();
    this.impostorMesh.geometry.dispose();
    this.impostorMat.dispose();
    this.fishMesh.geometry.dispose();
    this.fishMat.dispose();
  }
}
