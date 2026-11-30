/**
 * GPU Seabed Interaction & Disturbance Map + Sediment Plume Particle System.
 * - Maintains a 256x256 world-anchored GPU ping-pong simulation texture (128m x 128m window,
 *   0.5m resolution) so trails carved by the player, fish, and vehicles persist and slowly settle.
 * - Dispatches WebGPU compute shader when available AND runs zero-copy WebGL2 GPU ping-pong
 *   so the Three.js terrain shader binds the disturbance map directly without CPU readback.
 * - Emits GPU-animated billowing sediment clouds when entities disturb the seabed.
 */

import * as THREE from 'three';
import { WebGPUComputeBackend } from './webgpuCompute';
import {
  WATER_UNIFORMS_GLSL,
  WATER_SHADE_GLSL,
  WaterUniforms,
  buildAnalyticBeamGlsl,
} from '../shaders/waterCommon.glsl';

const GRID_RES = 256;
const WINDOW_SPAN_M = 128.0;
const TEXEL_SIZE_M = WINDOW_SPAN_M / GRID_RES; // 0.5 m per texel
const MAX_DISTURBERS = 16;

export class SeabedDisturbanceSystem {
  private rtA: THREE.WebGLRenderTarget;
  private rtB: THREE.WebGLRenderTarget;
  private simScene: THREE.Scene;
  private simCamera: THREE.OrthographicCamera;
  private simMat: THREE.ShaderMaterial;
  private simQuad: THREE.Mesh;

  private waterUniforms: WaterUniforms;
  private webgpuBackend = new WebGPUComputeBackend();
  computeBackendLabel: 'WebGPU Compute' | 'WebGL2 GPU Ping-Pong' = 'WebGL2 GPU Ping-Pong';

  private originX = 0;
  private originZ = 0;
  private initializedOrigin = false;
  private disturberVecs: THREE.Vector4[] = Array.from(
    { length: MAX_DISTURBERS },
    () => new THREE.Vector4(0, 0, 0, 0)
  );
  private disturberFlat = new Float32Array(MAX_DISTURBERS * 4);
  private disturberCount = 0;

  // Sediment plume particles (ring buffer updated only on emit, animated on GPU)
  private plumeMesh: THREE.Points;
  private plumeMat: THREE.ShaderMaterial;
  private plumeMaxCount: number;
  private plumeCursor = 0;
  private plumeOriginAttr: THREE.BufferAttribute;
  private plumeMetaAttr: THREE.BufferAttribute;
  private plumeVelAttr: THREE.BufferAttribute;
  private plumeOriginArr: Float32Array;
  private plumeMetaArr: Float32Array;
  private plumeVelArr: Float32Array;
  private plumeEmitTimer = 0;

  currentIntensity = 0;

  constructor(
    scene: THREE.Scene,
    waterUniforms: WaterUniforms,
    isSoftwareGl: boolean,
    initialPlumeCount: number = 360
  ) {
    this.waterUniforms = waterUniforms;
    this.plumeMaxCount = initialPlumeCount;

    const rtOpts: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this.rtA = new THREE.WebGLRenderTarget(GRID_RES, GRID_RES, rtOpts);
    this.rtB = new THREE.WebGLRenderTarget(GRID_RES, GRID_RES, rtOpts);

    this.simScene = new THREE.Scene();
    this.simCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    this.simMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uPrevMap: { value: this.rtA.texture },
        uDt: { value: 0.016 },
        uShiftUV: { value: new THREE.Vector2(0, 0) },
        uOrigin: { value: new THREE.Vector2(0, 0) },
        uSpanM: { value: WINDOW_SPAN_M },
        uDisturberCount: { value: 0 },
        uDisturbers: { value: this.disturberVecs },
      },
      vertexShader: /* glsl */ `
        out vec2 vUv;
        void main() {
          vUv = position.xy * 0.5 + 0.5;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        in vec2 vUv;
        uniform sampler2D uPrevMap;
        uniform float uDt;
        uniform vec2 uShiftUV;
        uniform vec2 uOrigin;
        uniform float uSpanM;
        uniform int uDisturberCount;
        uniform vec4 uDisturbers[16];
        out vec4 fragColor;

        void main() {
          vec2 prevUv = vUv + uShiftUV;
          vec4 cur = vec4(0.0);
          if (prevUv.x > 0.004 && prevUv.x < 0.996 && prevUv.y > 0.004 && prevUv.y < 0.996) {
            // Subtle neighborhood smoothing for natural sand settling
            float texel = 1.0 / ${GRID_RES}.0;
            vec4 c0 = texture(uPrevMap, prevUv);
            vec4 cx = texture(uPrevMap, prevUv + vec2(texel, 0.0)) + texture(uPrevMap, prevUv - vec2(texel, 0.0));
            vec4 cz = texture(uPrevMap, prevUv + vec2(0.0, texel)) + texture(uPrevMap, prevUv - vec2(0.0, texel));
            cur = mix(c0, (cx + cz) * 0.25, clamp(uDt * 0.65, 0.0, 0.15));
          }

          // Slow trail settlement (r) & faster suspended silt settling (g) & berm decay (b)
          cur.r *= exp(-uDt * 0.032);
          cur.g *= exp(-uDt * 0.28);
          cur.b *= exp(-uDt * 0.045);

          vec2 worldXZ = uOrigin + (vUv - 0.5) * uSpanM;
          for (int i = 0; i < 16; i++) {
            if (i >= uDisturberCount) break;
            vec4 d = uDisturbers[i];
            float dist = length(worldXZ - d.xy);
            if (dist < d.z * 1.5) {
              float inner = 1.0 - smoothstep(0.0, max(0.25, d.z), dist);
              float berm = exp(-pow((dist - d.z * 0.92) / max(0.25, d.z * 0.36), 2.0));
              cur.r = max(cur.r, clamp(inner * d.w, 0.0, 1.0));
              cur.g = max(cur.g, clamp((inner + berm * 0.55) * d.w, 0.0, 1.0));
              cur.b = max(cur.b, clamp(berm * d.w * 0.85, 0.0, 1.0));
            }
          }

          fragColor = clamp(cur, 0.0, 1.0);
        }
      `,
    });

    const quadGeo = new THREE.PlaneGeometry(2, 2);
    this.simQuad = new THREE.Mesh(quadGeo, this.simMat);
    this.simQuad.frustumCulled = false;
    this.simScene.add(this.simQuad);

    this.waterUniforms.uDisturbanceMap.value = this.rtA.texture;
    this.waterUniforms.uDisturbSpan.value = WINDOW_SPAN_M;

    // Sediment plume GPU particle buffer
    this.plumeOriginArr = new Float32Array(this.plumeMaxCount * 3);
    this.plumeMetaArr = new Float32Array(this.plumeMaxCount * 3); // [spawnTime, lifeSec, size]
    this.plumeVelArr = new Float32Array(this.plumeMaxCount * 3);
    // Initialize expired particles
    for (let i = 0; i < this.plumeMaxCount; i++) {
      this.plumeMetaArr[i * 3] = -100;
      this.plumeMetaArr[i * 3 + 1] = 0.01;
      this.plumeMetaArr[i * 3 + 2] = 1.0;
    }

    const plumeGeo = new THREE.BufferGeometry();
    plumeGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.plumeMaxCount * 3), 3));
    this.plumeOriginAttr = new THREE.BufferAttribute(this.plumeOriginArr, 3);
    this.plumeOriginAttr.setUsage(THREE.DynamicDrawUsage);
    this.plumeMetaAttr = new THREE.BufferAttribute(this.plumeMetaArr, 3);
    this.plumeMetaAttr.setUsage(THREE.DynamicDrawUsage);
    this.plumeVelAttr = new THREE.BufferAttribute(this.plumeVelArr, 3);
    this.plumeVelAttr.setUsage(THREE.DynamicDrawUsage);

    plumeGeo.setAttribute('aOrigin', this.plumeOriginAttr);
    plumeGeo.setAttribute('aMeta', this.plumeMetaAttr);
    plumeGeo.setAttribute('aVel', this.plumeVelAttr);

    this.plumeMat = this.createPlumeMaterial();
    this.plumeMesh = new THREE.Points(plumeGeo, this.plumeMat);
    this.plumeMesh.frustumCulled = false;
    this.plumeMesh.matrixAutoUpdate = false;
    this.plumeMesh.renderOrder = 105;
    scene.add(this.plumeMesh);

    // Async WebGPU compute pipeline probe (non-blocking)
    this.webgpuBackend.init(isSoftwareGl).then((ok) => {
      if (ok) {
        this.computeBackendLabel = 'WebGPU Compute';
      }
    });
  }

  private createPlumeMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      uniforms: {
        ...this.waterUniforms,
        uCamWorldXZ: { value: new THREE.Vector2() },
        uCamWorldY: { value: 0 },
      },
      vertexShader: /* glsl */ `
        precision highp float;
        in vec3 aOrigin;
        in vec3 aMeta; // x = spawnTime, y = lifeSec, z = size
        in vec3 aVel;

        uniform float uTime;
        uniform vec2 uCamWorldXZ;
        uniform float uCamWorldY;

        out float vAlpha;
        out vec4 vRelPos;

        void main() {
          float age = uTime - aMeta.x;
          float life = max(0.01, aMeta.y);
          float t01 = clamp(age / life, 0.0, 1.0);
          float alive = step(0.0, age) * step(age, life);

          // Buoyant turbulent plume rise then slow gravitational sand settle
          vec3 drift = aVel * age + vec3(
            sin(age * 2.1 + aOrigin.z) * 0.35 * t01,
            (1.1 * t01 - 1.35 * t01 * t01) * 1.4,
            cos(age * 1.9 + aOrigin.x) * 0.35 * t01
          );
          vec3 worldPos = aOrigin + drift;
          vec3 relPos = vec3(worldPos.x - uCamWorldXZ.x, worldPos.y - uCamWorldY, worldPos.z - uCamWorldXZ.y);

          vec4 mvPos = viewMatrix * vec4(worldPos.x - uCamWorldXZ.x, worldPos.y, worldPos.z - uCamWorldXZ.y, 1.0);
          float dist = max(0.4, length(mvPos.xyz));

          vAlpha = alive * sin(t01 * 3.14159) * 0.42;
          vRelPos = vec4(relPos, worldPos.y);
          gl_PointSize = clamp(aMeta.z * (18.0 + t01 * 24.0) / dist, 1.0, 26.0) * alive;
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: /* glsl */ `
        precision mediump float;
        ${WATER_UNIFORMS_GLSL}
        ${buildAnalyticBeamGlsl(0, 0)}
        ${WATER_SHADE_GLSL}

        in float vAlpha;
        in vec4 vRelPos;
        out vec4 fragColor;

        void main() {
          if (vAlpha <= 0.005) discard;
          vec2 c = gl_PointCoord - 0.5;
          float r2 = dot(c, c);
          if (r2 > 0.25) discard;
          float soft = 1.0 - smoothstep(0.02, 0.25, r2);
          mediump vec3 sandDust = vec3(0.54, 0.49, 0.39);
          mediump vec3 lit = applyWaterOpticsPBR(
            sandDust,
            vec3(0.0, 1.0, 0.0),
            0.9,
            vRelPos.xyz,
            vRelPos.xz,
            length(vRelPos.xyz),
            vRelPos.w,
            0.0
          );
          fragColor = vec4(lit, soft * vAlpha);
        }
      `,
    });
  }

  setPlumeLimit(limit: number) {
    this.plumeMaxCount = Math.min(this.plumeOriginArr.length / 3, Math.max(32, limit));
  }

  beginFrame(camEast: number, camNorth: number) {
    this.disturberCount = 0;
    const snapX = Math.round(camEast / TEXEL_SIZE_M) * TEXEL_SIZE_M;
    const snapZ = Math.round(camNorth / TEXEL_SIZE_M) * TEXEL_SIZE_M;
    if (!this.initializedOrigin) {
      this.originX = snapX;
      this.originZ = snapZ;
      this.initializedOrigin = true;
    }
    this.plumeMat.uniforms.uCamWorldXZ.value.set(camEast, camNorth);
  }

  addDisturber(worldX: number, worldZ: number, radiusM: number, strength: number) {
    if (this.disturberCount >= MAX_DISTURBERS || strength <= 0.01) return;
    const i = this.disturberCount;
    this.disturberVecs[i].set(worldX, worldZ, radiusM, Math.min(1.0, strength));
    this.disturberFlat[i * 4] = worldX;
    this.disturberFlat[i * 4 + 1] = worldZ;
    this.disturberFlat[i * 4 + 2] = radiusM;
    this.disturberFlat[i * 4 + 3] = Math.min(1.0, strength);
    this.disturberCount++;
  }

  emitPlumeBurst(
    worldX: number,
    worldY: number,
    worldZ: number,
    timeSec: number,
    count: number,
    spread: number = 1.6,
    speed: number = 1.0
  ) {
    for (let k = 0; k < count; k++) {
      const idx = this.plumeCursor % this.plumeMaxCount;
      this.plumeCursor++;
      // Deterministic pseudo-random angle from cursor
      const a = ((idx * 2654435761) >>> 0) / 4294967295 * Math.PI * 2;
      const r = (((idx * 1597334677) >>> 0) / 4294967295) * spread;
      const o = idx * 3;
      this.plumeOriginArr[o] = worldX + Math.cos(a) * r;
      this.plumeOriginArr[o + 1] = worldY + 0.12;
      this.plumeOriginArr[o + 2] = worldZ + Math.sin(a) * r;

      this.plumeMetaArr[o] = timeSec;
      this.plumeMetaArr[o + 1] = 2.4 + (idx % 5) * 0.45;
      this.plumeMetaArr[o + 2] = 0.8 + (idx % 4) * 0.35;

      this.plumeVelArr[o] = Math.cos(a) * (0.45 + speed * 0.35);
      this.plumeVelArr[o + 1] = 0.35 + (idx % 3) * 0.25;
      this.plumeVelArr[o + 2] = Math.sin(a) * (0.45 + speed * 0.35);
    }
    this.plumeOriginAttr.needsUpdate = true;
    this.plumeMetaAttr.needsUpdate = true;
    this.plumeVelAttr.needsUpdate = true;
  }

  step(
    renderer: THREE.WebGLRenderer,
    dt: number,
    timeSec: number,
    camEast: number,
    camNorth: number,
    camH: number,
    seabedY: number,
    playerSpeedMs: number,
    enabled: boolean
  ) {
    this.plumeMesh.visible = enabled;
    this.plumeMat.uniforms.uCamWorldY.value = camH;

    if (!enabled) {
      this.currentIntensity = 0;
      return;
    }

    const clearance = camH - seabedY;
    let playerStrength = 0;
    if (clearance < 5.2 && clearance > -1.0) {
      const prox = 1.0 - Math.max(0, clearance) / 5.2;
      const motion = Math.min(1.0, 0.22 + playerSpeedMs / 6.0);
      playerStrength = prox * motion;
      this.addDisturber(camEast, camNorth, 1.8 + prox * 1.4, playerStrength);

      this.plumeEmitTimer += dt * (4.0 + playerSpeedMs * 1.5);
      if (this.plumeEmitTimer >= 1.0 && playerStrength > 0.12) {
        const burst = Math.min(8, Math.floor(this.plumeEmitTimer * 2));
        this.plumeEmitTimer = 0;
        this.emitPlumeBurst(camEast, seabedY, camNorth, timeSec, burst, 1.4, Math.min(3.0, playerSpeedMs));
      }
    }
    this.currentIntensity = playerStrength;

    const newOriginX = Math.round(camEast / TEXEL_SIZE_M) * TEXEL_SIZE_M;
    const newOriginZ = Math.round(camNorth / TEXEL_SIZE_M) * TEXEL_SIZE_M;
    const shiftX = newOriginX - this.originX;
    const shiftZ = newOriginZ - this.originZ;
    this.originX = newOriginX;
    this.originZ = newOriginZ;

    // 1. Execute WebGPU compute shader dispatch when available
    if (this.webgpuBackend.isReady()) {
      this.webgpuBackend.dispatch(
        dt,
        Math.round(shiftX / TEXEL_SIZE_M),
        Math.round(shiftZ / TEXEL_SIZE_M),
        this.originX,
        this.originZ,
        WINDOW_SPAN_M,
        this.disturberFlat,
        this.disturberCount
      );
    }

    // 2. Execute zero-copy WebGL2 GPU ping-pong update bound to clipmap terrain
    this.simMat.uniforms.uPrevMap.value = this.rtA.texture;
    this.simMat.uniforms.uDt.value = dt;
    this.simMat.uniforms.uShiftUV.value.set(shiftX / WINDOW_SPAN_M, shiftZ / WINDOW_SPAN_M);
    this.simMat.uniforms.uOrigin.value.set(this.originX, this.originZ);
    this.simMat.uniforms.uDisturberCount.value = this.disturberCount;

    const prevTarget = renderer.getRenderTarget();
    renderer.setRenderTarget(this.rtB);
    renderer.render(this.simScene, this.simCamera);
    renderer.setRenderTarget(prevTarget);

    // Swap ping-pong buffers
    const tmp = this.rtA;
    this.rtA = this.rtB;
    this.rtB = tmp;

    this.waterUniforms.uDisturbanceMap.value = this.rtA.texture;
    this.waterUniforms.uDisturbOrigin.value.set(this.originX, this.originZ);
    this.waterUniforms.uDisturbSpan.value = WINDOW_SPAN_M;
  }

  dispose() {
    this.webgpuBackend.dispose();
    this.rtA.dispose();
    this.rtB.dispose();
    this.simQuad.geometry.dispose();
    this.simMat.dispose();
    this.plumeMesh.geometry.dispose();
    this.plumeMat.dispose();
  }
}
