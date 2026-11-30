/**
 * Procedural Web Audio Engine + External Audio/Music Hook Surface.
 * - Above water: gentle wind noise
 * - Breach transition: whoosh + low-frequency underwater thump + low-pass sweep
 * - Underwater: depth-modulated low-pass abyssal ambience + sediment rustle + sonar ping
 * - Clean OceanAudioHooks & music bus so external generated stems/soundscapes can plug in seamlessly.
 * - Paused automatically on visibilitychange.
 */

export interface AudioTelemetryFrame {
  depthM: number;
  zoneName: string;
  speedMs: number;
  breachBlend: number; // 0 = underwater, 1 = above water
  disturbanceIntensity: number;
}

export interface OceanAudioHooks {
  onInit?: (ctx: AudioContext, masterOut: GainNode, musicBus: GainNode) => void;
  onDepthZoneChange?: (zoneName: string, depthM: number, ctx: AudioContext | null) => void;
  onAmbientTick?: (telemetry: AudioTelemetryFrame, ctx: AudioContext | null) => void;
  onMusicStemUpdate?: (telemetry: AudioTelemetryFrame, musicBus: GainNode | null) => void;
  onBreach?: (enteringWater: boolean, ctx: AudioContext | null) => void;
  onSonarPing?: (ctx: AudioContext | null) => void;
}

export class OceanAudioEngine {
  private ctx: AudioContext | null = null;
  private noiseNode: AudioBufferSourceNode | null = null;
  private filter: BiquadFilterNode | null = null;
  private masterGain: GainNode | null = null;
  private musicGain: GainNode | null = null;
  private musicSource: AudioBufferSourceNode | null = null;
  private enabled = true;
  private initialized = false;
  private hooks: OceanAudioHooks = {};
  private lastZone = '';
  private lastSedimentAudioMs = 0;

  registerHooks(hooks: OceanAudioHooks) {
    this.hooks = { ...this.hooks, ...hooks };
    if (this.initialized && this.ctx && this.masterGain && this.musicGain && this.hooks.onInit) {
      this.hooks.onInit(this.ctx, this.masterGain, this.musicGain);
    }
  }

  getAudioContext(): AudioContext | null {
    return this.ctx;
  }

  getMusicBus(): GainNode | null {
    return this.musicGain;
  }

  setMusicGain(gain: number) {
    if (this.musicGain && this.ctx) {
      this.musicGain.gain.setTargetAtTime(Math.max(0, Math.min(1, gain)), this.ctx.currentTime, 0.15);
    }
  }

  playMusicBuffer(buffer: AudioBuffer, loop: boolean = true) {
    if (!this.ctx || !this.musicGain) return;
    try {
      this.musicSource?.stop();
      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = loop;
      src.connect(this.musicGain);
      src.start();
      this.musicSource = src;
    } catch {
      // Ignore if context closed
    }
  }

  unlock() {
    if (!this.enabled || this.initialized) return;
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();

      // Create 2-second pink/brown noise loop
      const length = this.ctx.sampleRate * 2;
      const buffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
      const data = buffer.getChannelData(0);
      let lastOut = 0;
      for (let i = 0; i < length; i++) {
        const white = (((i * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
        data[i] = (lastOut + 0.02 * white) / 1.02;
        lastOut = data[i];
        data[i] *= 2.8;
      }

      this.noiseNode = this.ctx.createBufferSource();
      this.noiseNode.buffer = buffer;
      this.noiseNode.loop = true;

      this.filter = this.ctx.createBiquadFilter();
      this.filter.type = 'lowpass';
      this.filter.frequency.value = 1400;

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 0.06;

      this.musicGain = this.ctx.createGain();
      this.musicGain.gain.value = 0.35;

      this.noiseNode.connect(this.filter);
      this.filter.connect(this.masterGain);
      this.masterGain.connect(this.ctx.destination);
      this.musicGain.connect(this.ctx.destination);

      this.noiseNode.start();
      this.initialized = true;
      this.hooks.onInit?.(this.ctx, this.masterGain, this.musicGain);
    } catch {
      // Ignore audio errors on restricted devices
    }
  }

  setEnabled(enabled: boolean) {
    this.enabled = enabled;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(enabled ? 0.06 : 0.0, this.ctx.currentTime, 0.08);
    }
    if (this.musicGain && this.ctx) {
      this.musicGain.gain.setTargetAtTime(enabled ? 0.35 : 0.0, this.ctx.currentTime, 0.12);
    }
  }

  setPaused(paused: boolean) {
    if (!this.ctx) return;
    if (paused && this.ctx.state === 'running') {
      this.ctx.suspend().catch(() => {});
    } else if (!paused && this.ctx.state === 'suspended' && this.enabled) {
      this.ctx.resume().catch(() => {});
    }
  }

  updateDepth(depthM: number) {
    if (!this.ctx || !this.filter || !this.enabled) return;
    const cutoff = depthM <= 0 ? 1600 : Math.max(95, 650 * Math.exp(-depthM / 450));
    this.filter.frequency.setTargetAtTime(cutoff, this.ctx.currentTime, 0.1);
  }

  updateTelemetry(telemetry: AudioTelemetryFrame) {
    this.updateDepth(telemetry.depthM);
    if (telemetry.zoneName !== this.lastZone) {
      this.lastZone = telemetry.zoneName;
      this.hooks.onDepthZoneChange?.(telemetry.zoneName, telemetry.depthM, this.ctx);
    }
    if (this.enabled) {
      this.hooks.onAmbientTick?.(telemetry, this.ctx);
      this.hooks.onMusicStemUpdate?.(telemetry, this.musicGain);
      if (telemetry.disturbanceIntensity > 0.35) {
        const now = performance.now();
        if (now - this.lastSedimentAudioMs > 650) {
          this.lastSedimentAudioMs = now;
          this.playSedimentDisturbance(telemetry.disturbanceIntensity);
        }
      }
    }
  }

  playSedimentDisturbance(intensity: number) {
    if (!this.ctx || !this.enabled || !this.noiseNode?.buffer) return;
    try {
      const now = this.ctx.currentTime;
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseNode.buffer;
      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(240, now);
      bp.Q.setValueAtTime(1.4, now);
      const gain = this.ctx.createGain();
      const peak = Math.min(0.05, 0.015 + intensity * 0.03);
      gain.gain.setValueAtTime(0.0005, now);
      gain.gain.linearRampToValueAtTime(peak, now + 0.08);
      gain.gain.exponentialRampToValueAtTime(0.0005, now + 0.55);
      src.connect(bp);
      bp.connect(gain);
      gain.connect(this.ctx.destination);
      src.start(now);
      src.stop(now + 0.6);
    } catch {
      // Ignore
    }
  }

  playBreach(enteringWater: boolean) {
    this.hooks.onBreach?.(enteringWater, this.ctx);
    if (!this.ctx || !this.enabled) return;
    try {
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(enteringWater ? 130 : 85, now);
      osc.frequency.exponentialRampToValueAtTime(enteringWater ? 42 : 160, now + 0.35);

      gain.gain.setValueAtTime(0.18, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.38);

      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + 0.4);
    } catch {
      // Ignore
    }
  }

  playSonarPing() {
    this.hooks.onSonarPing?.(this.ctx);
    if (!this.ctx || !this.enabled) return;
    try {
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1180, now);
      osc.frequency.exponentialRampToValueAtTime(920, now + 0.7);

      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.85);

      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + 0.9);
    } catch {
      // Ignore
    }
  }

  dispose() {
    try {
      this.musicSource?.stop();
      this.noiseNode?.stop();
      this.ctx?.close();
    } catch {
      // Ignore
    }
  }
}
