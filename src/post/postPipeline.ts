/**
 * Quality-Gated HDR Post-Processing Pipeline.
 * - Uses an EffectComposer backed by a HalfFloatType RenderTarget + DepthTexture.
 * - Passes:
 *   1) RenderPass (scene rendered in linear HDR when uLinearHdrOutput = 1.0)
 *   2) UnderwaterPostPass (depth-guided cheap AO, subtle DOF, gentle chromatic aberration,
 *      plus screen-space breach waterline meniscus & refracting lens droplets)
 *   3) UnrealBloomPass (blooms bright caustics, sun glints, and bioluminescence)
 *   4) FilmicOutputPass (ACES Filmic tone mapping + sRGB conversion + IGN dither)
 * - Cleanly bypassed on Low quality, Software WebGL (SwiftShader), or Debug disablePost.
 */

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { QualityPreset } from '../types';

const UnderwaterPostShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    tDepth: { value: null as THREE.Texture | null },
    uResolution: { value: new THREE.Vector2(1280, 720) },
    uCameraNear: { value: 0.25 },
    uCameraFar: { value: 2000.0 },
    uAoStrength: { value: 0.45 },
    uDofStrength: { value: 0.35 },
    uChromatic: { value: 0.0022 },
    uTime: { value: 0.0 },
    uCamRelSeaLevel: { value: 30.0 },
    uBreachBlend: { value: 1.0 },
    uBreachWetness: { value: 0.0 },
    uPitchRad: { value: 0.0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform sampler2D tDepth;
    uniform vec2 uResolution;
    uniform float uCameraNear;
    uniform float uCameraFar;
    uniform float uAoStrength;
    uniform float uDofStrength;
    uniform float uChromatic;
    uniform float uTime;
    uniform float uCamRelSeaLevel;
    uniform float uBreachBlend;
    uniform float uBreachWetness;
    uniform float uPitchRad;
    varying vec2 vUv;

    float readLinearDepth(vec2 uv) {
      float z = texture2D(tDepth, clamp(uv, 0.001, 0.999)).r;
      float ndc = z * 2.0 - 1.0;
      return (2.0 * uCameraNear * uCameraFar) / max(0.001, uCameraFar + uCameraNear - ndc * (uCameraFar - uCameraNear));
    }

    void main() {
      vec2 texel = 1.0 / max(vec2(1.0), uResolution);
      vec2 centerDelta = vUv - 0.5;
      float radial = dot(centerDelta, centerDelta);

      // 1. Waterline meniscus & refractive lens droplets UV warp when breaching
      vec2 uv = vUv;
      float meniscusGlow = 0.0;
      float dropletRim = 0.0;
      if (abs(uCamRelSeaLevel) < 2.15) {
        float waveY = 0.5 - uCamRelSeaLevel * 0.19 - uPitchRad * 0.35
          + sin(vUv.x * 11.0 + uTime * 2.6) * 0.018
          + cos(vUv.x * 23.0 - uTime * 3.4) * 0.008;
        float dLine = abs(vUv.y - waveY);
        meniscusGlow = exp(-dLine * 90.0);
        uv.y += meniscusGlow * 0.012 * sign(vUv.y - waveY);
      }

      if (uBreachWetness > 0.02) {
        vec2 grid = vUv * vec2(7.0, 4.5);
        vec2 cell = floor(grid);
        vec2 f = fract(grid);
        float rnd = fract(sin(dot(cell, vec2(127.1, 311.7))) * 43758.5453);
        float rnd2 = fract(sin(dot(cell, vec2(269.5, 183.3))) * 19283.421);
        if (rnd > 0.72) {
          float dropY = fract(rnd2 - uTime * (0.09 + rnd * 0.12));
          vec2 dPos = vec2(0.2 + fract(rnd * 17.3) * 0.6, dropY);
          vec2 diff = (f - dPos) * vec2(1.0, 0.68);
          float rSize = mix(0.06, 0.13, rnd2);
          float dist = length(diff);
          float inside = 1.0 - smoothstep(rSize * 0.45, rSize, dist);
          uv -= diff * inside * 0.07 * uBreachWetness;
          dropletRim = smoothstep(rSize * 0.9, rSize * 0.15, length(diff - vec2(-0.015, 0.02))) * inside * uBreachWetness * 0.6;
        }
      }

      // 2. Gentle radial chromatic aberration (stronger underwater)
      float caScale = uChromatic * (0.5 + radial * 2.4) * mix(1.35, 0.55, uBreachBlend);
      vec2 caOffset = centerDelta * caScale;
      vec3 col;
      col.r = texture2D(tDiffuse, clamp(uv + caOffset, 0.001, 0.999)).r;
      col.g = texture2D(tDiffuse, clamp(uv, 0.001, 0.999)).g;
      col.b = texture2D(tDiffuse, clamp(uv - caOffset, 0.001, 0.999)).b;

      // 3. Subtle Depth of Field (far underwater haze/background softening + peripheral softness)
      float centerDepth = readLinearDepth(uv);
      if (uDofStrength > 0.01) {
        float blurAmt = smoothstep(14.0, 110.0, centerDepth) * 0.65 + smoothstep(0.18, 0.48, radial) * 0.35;
        blurAmt *= uDofStrength * mix(1.0, 0.35, uBreachBlend);
        if (blurAmt > 0.02) {
          vec2 bOff = texel * (1.5 + blurAmt * 2.2);
          vec3 blurCol = (
            texture2D(tDiffuse, clamp(uv + vec2(bOff.x, bOff.y), 0.001, 0.999)).rgb +
            texture2D(tDiffuse, clamp(uv + vec2(-bOff.x, bOff.y), 0.001, 0.999)).rgb +
            texture2D(tDiffuse, clamp(uv + vec2(bOff.x, -bOff.y), 0.001, 0.999)).rgb +
            texture2D(tDiffuse, clamp(uv + vec2(-bOff.x, -bOff.y), 0.001, 0.999)).rgb
          ) * 0.25;
          col = mix(col, blurCol, clamp(blurAmt * 0.55, 0.0, 0.55));
        }
      }

      // 4. Lightweight Screen-Space AO from 4-tap depth discontinuity
      if (uAoStrength > 0.01 && centerDepth < uCameraFar * 0.75) {
        float aoRadius = clamp(2.8 * (1.0 - smoothstep(5.0, 75.0, centerDepth)), 0.75, 2.8);
        vec2 o = texel * aoRadius * 2.2;
        float d0 = readLinearDepth(uv + vec2(o.x, 0.0));
        float d1 = readLinearDepth(uv - vec2(o.x, 0.0));
        float d2 = readLinearDepth(uv + vec2(0.0, o.y));
        float d3 = readLinearDepth(uv - vec2(0.0, o.y));
        float avgN = (d0 + d1 + d2 + d3) * 0.25;
        float occ = clamp((centerDepth - avgN) / max(0.35, centerDepth * 0.14), 0.0, 1.0);
        // Reject sky/far discontinuity halos
        float rangeGate = 1.0 - smoothstep(1.2, 6.5, abs(centerDepth - avgN));
        float aoFactor = 1.0 - occ * rangeGate * uAoStrength * 0.52;
        col *= aoFactor;
      }

      // Meniscus foam & droplet highlight
      col = mix(col, vec3(0.65, 0.92, 1.0), meniscusGlow * 0.42 + dropletRim * 0.28);

      gl_FragColor = vec4(col, 1.0);
    }
  `,
};

const FilmicOutputShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uVignette: { value: 0.16 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uVignette;
    varying vec2 vUv;

    vec3 acesFilm(vec3 x) {
      float a = 2.51;
      float b = 0.03;
      float c = 2.43;
      float d = 0.59;
      float e = 0.14;
      return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
    }

    void main() {
      vec3 hdr = max(vec3(0.0), texture2D(tDiffuse, vUv).rgb);
      vec2 d = vUv - 0.5;
      float vig = 1.0 - dot(d, d) * uVignette;
      hdr *= clamp(vig, 0.65, 1.0);

      vec3 mapped = acesFilm(hdr);
      mapped = pow(mapped, vec3(1.0 / 2.2));
      float dither = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
      mapped += (dither - 0.5) / 255.0;

      gl_FragColor = vec4(clamp(mapped, 0.0, 1.0), 1.0);
    }
  `,
};

export class OceanPostPipeline {
  private composer: EffectComposer;
  private renderTarget: THREE.WebGLRenderTarget;
  private depthTexture: THREE.DepthTexture;
  private renderPass: RenderPass;
  private underwaterPass: ShaderPass;
  private bloomPass: UnrealBloomPass;
  private outputPass: ShaderPass;

  private width = 1280;
  private height = 720;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
    const size = new THREE.Vector2();
    renderer.getDrawingBufferSize(size);
    this.width = Math.max(2, size.x);
    this.height = Math.max(2, size.y);

    this.depthTexture = new THREE.DepthTexture(this.width, this.height, THREE.UnsignedIntType);
    this.depthTexture.format = THREE.DepthFormat;

    this.renderTarget = new THREE.WebGLRenderTarget(this.width, this.height, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture: this.depthTexture,
    });

    this.composer = new EffectComposer(renderer, this.renderTarget);
    this.composer.setPixelRatio(1); // drawing buffer size already includes DPR
    this.composer.setSize(this.width, this.height);

    this.renderPass = new RenderPass(scene, camera);
    this.composer.addPass(this.renderPass);

    this.underwaterPass = new ShaderPass(UnderwaterPostShader);
    this.underwaterPass.uniforms.tDepth.value = this.depthTexture;
    this.underwaterPass.uniforms.uResolution.value.set(this.width, this.height);
    this.composer.addPass(this.underwaterPass);

    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(Math.max(2, Math.floor(this.width / 2)), Math.max(2, Math.floor(this.height / 2))),
      0.34,
      0.45,
      0.88
    );
    this.composer.addPass(this.bloomPass);

    this.outputPass = new ShaderPass(FilmicOutputShader);
    this.composer.addPass(this.outputPass);
  }

  resize(drawingWidth: number, drawingHeight: number) {
    const w = Math.max(2, Math.round(drawingWidth));
    const h = Math.max(2, Math.round(drawingHeight));
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.composer.setSize(w, h);
    this.bloomPass.resolution.set(Math.max(2, Math.floor(w / 2)), Math.max(2, Math.floor(h / 2)));
    this.underwaterPass.uniforms.uResolution.value.set(w, h);
  }

  shouldUsePost(preset: QualityPreset, isSoftwareGl: boolean, disablePostOverlay: boolean): boolean {
    return !isSoftwareGl && preset.postProcessing && !disablePostOverlay;
  }

  render(params: {
    preset: QualityPreset;
    camera: THREE.PerspectiveCamera;
    timeSec: number;
    camRelSeaLevel: number;
    breachBlend: number;
    breachWetness: number;
    pitchRad: number;
    aoStrength: number;
    bloomStrength: number;
    dofStrength: number;
    chromaticAberration: number;
  }) {
    const {
      preset,
      camera,
      timeSec,
      camRelSeaLevel,
      breachBlend,
      breachWetness,
      pitchRad,
      aoStrength,
      bloomStrength,
      dofStrength,
      chromaticAberration,
    } = params;

    this.underwaterPass.uniforms.uCameraNear.value = camera.near;
    this.underwaterPass.uniforms.uCameraFar.value = camera.far;
    this.underwaterPass.uniforms.uAoStrength.value = preset.aoEnabled ? aoStrength : 0.0;
    this.underwaterPass.uniforms.uDofStrength.value = preset.dofEnabled ? dofStrength : 0.0;
    this.underwaterPass.uniforms.uChromatic.value = preset.chromaticAberration ? chromaticAberration : 0.0;
    this.underwaterPass.uniforms.uTime.value = timeSec;
    this.underwaterPass.uniforms.uCamRelSeaLevel.value = camRelSeaLevel;
    this.underwaterPass.uniforms.uBreachBlend.value = breachBlend;
    this.underwaterPass.uniforms.uBreachWetness.value = breachWetness;
    this.underwaterPass.uniforms.uPitchRad.value = pitchRad;

    this.bloomPass.enabled = preset.bloomEnabled && bloomStrength > 0.01;
    this.bloomPass.strength = bloomStrength;

    this.composer.render();
  }

  dispose() {
    this.depthTexture.dispose();
    this.renderTarget.dispose();
    this.bloomPass.dispose();
    this.underwaterPass.dispose();
    this.outputPass.dispose();
    this.composer.dispose();
  }
}
