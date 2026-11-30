/**
 * WebGPU Compute Shader Backend (with automatic WebGL2 fallback).
 * When navigator.gpu is available (desktop/flagship mobile browsers), compiles
 * and dispatches a WGSL compute shader (@workgroup_size(8, 8)) for the 256x256
 * seabed disturbance & sediment-settling simulation grid.
 */

const SEABED_DISTURBANCE_WGSL = /* wgsl */ `
struct Params {
  gridSize: u32,
  dt: f32,
  shiftX: i32,
  shiftZ: i32,
  originX: f32,
  originZ: f32,
  spanM: f32,
  disturberCount: u32,
};

struct Disturber {
  wx: f32,
  wz: f32,
  radius: f32,
  strength: f32,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> srcGrid: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> dstGrid: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> disturbers: array<Disturber>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(params.gridSize);
  let x = i32(gid.x);
  let z = i32(gid.y);
  if (x >= n || z >= n) { return; }

  let sx = x + params.shiftX;
  let sz = z + params.shiftZ;

  var cur = vec4<f32>(0.0);
  if (sx >= 0 && sx < n && sz >= 0 && sz < n) {
    let sIdx = u32(sz * n + sx);
    cur = srcGrid[sIdx];
  }

  // Slow settling of carved sand trails (x), faster settling of silt plume (y), berm smoothing (z)
  let trailDecay = exp(-params.dt * 0.032);
  let siltDecay = exp(-params.dt * 0.28);
  cur.x = cur.x * trailDecay;
  cur.y = cur.y * siltDecay;
  cur.z = cur.z * exp(-params.dt * 0.045);

  let u = (f32(x) + 0.5) / f32(n) - 0.5;
  let v = (f32(z) + 0.5) / f32(n) - 0.5;
  let wx = params.originX + u * params.spanM;
  let wz = params.originZ + v * params.spanM;

  for (var i: u32 = 0u; i < params.disturberCount; i = i + 1u) {
    let d = disturbers[i];
    let dx = wx - d.wx;
    let dz = wz - d.wz;
    let dist = sqrt(dx * dx + dz * dz);
    if (dist < d.radius * 1.45) {
      let inner = 1.0 - smoothstep(0.0, d.radius, dist);
      let bermRing = exp(-pow((dist - d.radius * 0.92) / max(0.25, d.radius * 0.35), 2.0));
      cur.x = max(cur.x, clamp(inner * d.strength, 0.0, 1.0));
      cur.y = max(cur.y, clamp((inner + bermRing * 0.5) * d.strength, 0.0, 1.0));
      cur.z = max(cur.z, clamp(bermRing * d.strength * 0.85, 0.0, 1.0));
    }
  }

  let dIdx = u32(z * n + x);
  dstGrid[dIdx] = cur;
}
`;

interface WebGPUBufferLike {
  destroy(): void;
}
interface WebGPUBindGroupLike {}
interface WebGPUComputePipelineLike {
  getBindGroupLayout(index: number): unknown;
}
interface WebGPUDeviceLike {
  lost: Promise<unknown>;
  queue: {
    writeBuffer(buffer: WebGPUBufferLike, offset: number, data: ArrayBuffer | ArrayBufferView): void;
    submit(commands: unknown[]): void;
  };
  createBuffer(desc: { size: number; usage: number }): WebGPUBufferLike;
  createShaderModule(desc: { label?: string; code: string }): unknown;
  createComputePipeline(desc: unknown): WebGPUComputePipelineLike;
  createBindGroup(desc: unknown): WebGPUBindGroupLike;
  createCommandEncoder(): {
    beginComputePass(): {
      setPipeline(p: WebGPUComputePipelineLike): void;
      setBindGroup(index: number, bg: WebGPUBindGroupLike): void;
      dispatchWorkgroups(x: number, y?: number, z?: number): void;
      end(): void;
    };
    finish(): unknown;
  };
  destroy(): void;
}

const GPU_USAGE = {
  COPY_DST: 0x0008,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
};

export class WebGPUComputeBackend {
  private device: WebGPUDeviceLike | null = null;
  private pipeline: WebGPUComputePipelineLike | null = null;
  private bufA: WebGPUBufferLike | null = null;
  private bufB: WebGPUBufferLike | null = null;
  private uniformBuf: WebGPUBufferLike | null = null;
  private disturberBuf: WebGPUBufferLike | null = null;
  private bindGroupA: WebGPUBindGroupLike | null = null;
  private bindGroupB: WebGPUBindGroupLike | null = null;
  private ping = true;
  private ready = false;
  private disposed = false;

  readonly gridSize = 256;
  private uniformScratch = new ArrayBuffer(32);
  private uniformU32 = new Uint32Array(this.uniformScratch);
  private uniformF32 = new Float32Array(this.uniformScratch);
  private uniformI32 = new Int32Array(this.uniformScratch);
  private disturberScratch = new Float32Array(16 * 4);

  async init(isSoftwareGl: boolean): Promise<boolean> {
    if (isSoftwareGl || typeof navigator === 'undefined' || !('gpu' in navigator)) {
      return false;
    }
    try {
      const gpuApi = (
        navigator as unknown as {
          gpu?: {
            requestAdapter(opts?: { powerPreference?: string }): Promise<{
              requestDevice(): Promise<WebGPUDeviceLike>;
            } | null>;
          };
        }
      ).gpu;
      if (!gpuApi) return false;
      const adapter = await gpuApi.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter || this.disposed) return false;
      const device = await adapter.requestDevice();
      if (this.disposed) {
        device.destroy();
        return false;
      }
      this.device = device;
      device.lost.then(() => {
        this.ready = false;
      });

      const cellCount = this.gridSize * this.gridSize;
      const gridByteSize = cellCount * 16; // vec4<f32>

      this.bufA = device.createBuffer({
        size: gridByteSize,
        usage: GPU_USAGE.STORAGE | GPU_USAGE.COPY_DST,
      });
      this.bufB = device.createBuffer({
        size: gridByteSize,
        usage: GPU_USAGE.STORAGE | GPU_USAGE.COPY_DST,
      });
      this.uniformBuf = device.createBuffer({
        size: 32,
        usage: GPU_USAGE.UNIFORM | GPU_USAGE.COPY_DST,
      });
      this.disturberBuf = device.createBuffer({
        size: 16 * 16,
        usage: GPU_USAGE.STORAGE | GPU_USAGE.COPY_DST,
      });

      const module = device.createShaderModule({
        label: 'SeabedDisturbanceWGSL',
        code: SEABED_DISTURBANCE_WGSL,
      });
      this.pipeline = device.createComputePipeline({
        layout: 'auto',
        compute: {
          module,
          entryPoint: 'main',
        },
      });

      const layout = this.pipeline.getBindGroupLayout(0);
      this.bindGroupA = device.createBindGroup({
        layout,
        entries: [
          { binding: 0, resource: { buffer: this.uniformBuf } },
          { binding: 1, resource: { buffer: this.bufA } },
          { binding: 2, resource: { buffer: this.bufB } },
          { binding: 3, resource: { buffer: this.disturberBuf } },
        ],
      });
      this.bindGroupB = device.createBindGroup({
        layout,
        entries: [
          { binding: 0, resource: { buffer: this.uniformBuf } },
          { binding: 1, resource: { buffer: this.bufB } },
          { binding: 2, resource: { buffer: this.bufA } },
          { binding: 3, resource: { buffer: this.disturberBuf } },
        ],
      });

      this.ready = true;
      return true;
    } catch {
      this.ready = false;
      return false;
    }
  }

  isReady(): boolean {
    return this.ready && !this.disposed;
  }

  dispatch(
    dt: number,
    shiftTexelsX: number,
    shiftTexelsZ: number,
    originX: number,
    originZ: number,
    spanM: number,
    disturbers: Float32Array,
    disturberCount: number
  ) {
    if (!this.ready || !this.device || !this.pipeline || !this.uniformBuf || !this.disturberBuf) return;
    const count = Math.min(16, disturberCount);
    this.uniformU32[0] = this.gridSize;
    this.uniformF32[1] = dt;
    this.uniformI32[2] = shiftTexelsX;
    this.uniformI32[3] = shiftTexelsZ;
    this.uniformF32[4] = originX;
    this.uniformF32[5] = originZ;
    this.uniformF32[6] = spanM;
    this.uniformU32[7] = count;

    this.device.queue.writeBuffer(this.uniformBuf, 0, this.uniformScratch);
    this.disturberScratch.set(disturbers.subarray(0, count * 4));
    this.device.queue.writeBuffer(this.disturberBuf, 0, this.disturberScratch);

    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.ping ? this.bindGroupA! : this.bindGroupB!);
    const wg = Math.ceil(this.gridSize / 8);
    pass.dispatchWorkgroups(wg, wg, 1);
    pass.end();
    this.device.queue.submit([encoder.finish()]);
    this.ping = !this.ping;
  }

  dispose() {
    this.disposed = true;
    this.ready = false;
    this.bufA?.destroy();
    this.bufB?.destroy();
    this.uniformBuf?.destroy();
    this.disturberBuf?.destroy();
    this.device?.destroy();
    this.device = null;
  }
}
