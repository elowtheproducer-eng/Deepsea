/**
 * GPU Capability Auto-Detection & Quality Tier Resolution.
 * Probes WebGL2 renderer string, texture limits, navigator.gpu (WebGPU),
 * and CPU core count to choose an optimal initial Low / Medium / High tier
 * without requiring user setup, while supporting manual override.
 */

import { GpuCapabilityInfo, QualitySetting, QualityTier } from '../types';

export function detectGpuCapabilities(): GpuCapabilityInfo {
  if (typeof document === 'undefined') {
    return {
      detectedTier: 'Medium',
      rendererName: 'Node/Test',
      isSoftwareGl: false,
      hasWebGPU: false,
      computeBackend: 'WebGL2 GPU Ping-Pong',
      maxTextureSize: 4096,
      cores: 4,
    };
  }

  let rendererName = 'Unknown WebGL2';
  let maxTextureSize = 4096;
  let isSoftwareGl = false;

  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) {
      isSoftwareGl = true;
      rendererName = 'No WebGL2';
    } else {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
      rendererName = String(gl.getParameter(param) ?? 'WebGL2');
      maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE) ?? 4096);
      isSoftwareGl = /SwiftShader|llvmpipe|softpipe|Software|Basic Render|WARP/i.test(rendererName);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    isSoftwareGl = true;
  }

  const hasWebGPU = typeof navigator !== 'undefined' && 'gpu' in navigator && !isSoftwareGl;
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
  const memGb =
    typeof navigator !== 'undefined' && 'deviceMemory' in navigator
      ? Number((navigator as unknown as { deviceMemory?: number }).deviceMemory ?? 4)
      : 4;

  let detectedTier: QualityTier = 'Medium';

  if (isSoftwareGl) {
    detectedTier = 'Low';
  } else if (
    /RTX|Radeon RX|Apple M[1-4]|Apple GPU|Arc A|GTX 16|GTX 20|GTX 30|Adreno 7[45]0|Immortalis/i.test(
      rendererName
    ) ||
    (hasWebGPU && cores >= 8 && memGb >= 8 && maxTextureSize >= 16384 && !/Mali-G[56]/i.test(rendererName))
  ) {
    detectedTier = 'High';
  } else if (/Mali-G5|Adreno [345]|PowerVR|Intel HD [45]/i.test(rendererName) || cores <= 4 || memGb <= 3) {
    detectedTier = 'Low';
  }

  return {
    detectedTier,
    rendererName,
    isSoftwareGl,
    hasWebGPU,
    computeBackend: hasWebGPU ? 'WebGPU Compute' : 'WebGL2 GPU Ping-Pong',
    maxTextureSize,
    cores,
  };
}

export function resolveQualityTier(
  setting: QualitySetting,
  detected: QualityTier
): QualityTier {
  return setting === 'Auto' ? detected : setting;
}
