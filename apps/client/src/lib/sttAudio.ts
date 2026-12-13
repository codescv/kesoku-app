import { stop as stopTts } from '../native/tts';
import { recordWebDiag } from '../features/settings/webDiagLog';

export const STT_TARGET_SAMPLE_RATE = 16000;
export const STT_CHUNK_SAMPLES = 1600; // 100 ms @ 16 kHz = 3200 bytes Int16LE
const MIN_FLUSH_SAMPLES = 160; // 10 ms @ 16 kHz
const LOWPASS_CUTOFF_HZ = 7200;
const WORKLET_FLUSH_WAIT_MS = 25;

export interface PcmChunk {
  pcm: ArrayBuffer;
  rms: number;
}

/**
 * Pure TypeScript anti-aliased linear resampler + Int16LE chunker.
 * Used by the `ScriptProcessorNode` fallback and directly unit-tested in Vitest.
 */
export class PcmResampler {
  private readonly ratio: number;
  private readonly needsLowpass: boolean;
  private readonly lpAlpha: number;
  private lpPrev = 0;
  private hasPrev = false;
  private prevSample = 0;
  private phase = 0;
  private out: Int16Array;
  private outIdx = 0;
  private energySum = 0;

  constructor(
    readonly inputRate: number,
    readonly targetRate: number = STT_TARGET_SAMPLE_RATE,
    readonly chunkSamples: number = STT_CHUNK_SAMPLES,
  ) {
    const safeIn = inputRate > 0 ? inputRate : 48000;
    this.ratio = safeIn / targetRate;
    this.needsLowpass = safeIn > targetRate;
    if (this.needsLowpass) {
      const dt = 1 / safeIn;
      const rc = 1 / (2 * Math.PI * LOWPASS_CUTOFF_HZ);
      this.lpAlpha = dt / (rc + dt);
    } else {
      this.lpAlpha = 1;
    }
    this.out = new Int16Array(chunkSamples);
  }

  private emit(count: number): PcmChunk {
    const slice = count === this.chunkSamples ? this.out.slice(0) : this.out.slice(0, count);
    const rms = count > 0 ? Math.min(1, Math.sqrt(this.energySum / count)) : 0;
    this.outIdx = 0;
    this.energySum = 0;
    return { pcm: slice.buffer, rms };
  }

  private pushOut(sample: number, chunks: PcmChunk[]): void {
    const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
    this.energySum += clamped * clamped;
    this.out[this.outIdx++] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    if (this.outIdx >= this.chunkSamples) {
      chunks.push(this.emit(this.chunkSamples));
    }
  }

  push(input: Float32Array): PcmChunk[] {
    const chunks: PcmChunk[] = [];
    if (!input.length) return chunks;

    if (this.inputRate === this.targetRate) {
      for (let i = 0; i < input.length; i++) {
        this.pushOut(input[i]!, chunks);
      }
      return chunks;
    }

    const alpha = this.lpAlpha;
    let lp = this.lpPrev;
    let prev = this.prevSample;
    let hasPrev = this.hasPrev;
    let phase = this.phase;
    const ratio = this.ratio;

    for (let i = 0; i < input.length; i++) {
      let s = input[i]!;
      if (this.needsLowpass) {
        lp = lp + alpha * (s - lp);
        s = lp;
      }
      if (!hasPrev) {
        prev = s;
        hasPrev = true;
        continue;
      }
      while (phase <= 1) {
        const interp = prev + (s - prev) * phase;
        this.pushOut(interp, chunks);
        phase += ratio;
      }
      phase -= 1;
      prev = s;
    }

    this.lpPrev = lp;
    this.prevSample = prev;
    this.hasPrev = hasPrev;
    this.phase = phase;
    return chunks;
  }

  flush(minSamples = MIN_FLUSH_SAMPLES): PcmChunk | null {
    if (this.outIdx >= minSamples) {
      return this.emit(this.outIdx);
    }
    this.outIdx = 0;
    this.energySum = 0;
    return null;
  }
}

export interface SttAudioCallbacks {
  onChunk: (pcm: ArrayBuffer, rms: number) => void;
  onError?: (err: unknown) => void;
}

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as Window & { webkitAudioContext?: AudioContextCtor };
  return window.AudioContext ?? w.webkitAudioContext ?? null;
}

/**
 * Cross-platform microphone PCM capture controller:
 * - Unlocks `AudioContext` synchronously inside the user tap gesture (iOS Safari / WKWebView).
 * - Stops active TTS before opening the mic.
 * - Uses same-origin `/stt-worklet.js` (`AudioWorkletNode`) with automatic `ScriptProcessorNode` fallback.
 * - Takes the resampler's input rate from `ctx.sampleRate` after attaching the media stream.
 */
export class SttAudioCapture {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private zeroGain: GainNode | null = null;
  private resampler: PcmResampler | null = null;
  private onChunk: ((pcm: ArrayBuffer, rms: number) => void) | null = null;
  private stopped = false;
  private mode: 'none' | 'worklet' | 'script_processor' = 'none';
  private flushResolve: (() => void) | null = null;

  static supported(): boolean {
    if (typeof window === 'undefined') return false;
    return typeof navigator.mediaDevices?.getUserMedia === 'function' && Boolean(getAudioContextCtor());
  }

  get captureMode(): 'none' | 'worklet' | 'script_processor' {
    return this.mode;
  }

  async start(callbacks: SttAudioCallbacks): Promise<void> {
    if (this.stopped) return;
    const AudioCtx = getAudioContextCtor();
    if (!AudioCtx || typeof navigator.mediaDevices?.getUserMedia !== 'function') {
      throw new Error('stt: audio capture unsupported');
    }

    this.onChunk = callbacks.onChunk;

    // Create & resume AudioContext synchronously inside user tap gesture before the first await.
    const ctx = new AudioCtx();
    this.ctx = ctx;
    if (typeof ctx.resume === 'function') {
      void ctx.resume().catch(() => {});
    }

    // Silence active TTS so it never echoes into the microphone or clashes with the audio session.
    void stopTts().catch(() => {});

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      if (this.stopped) {
        this.teardown();
        return;
      }
      const name = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : '';
      if (name === 'OverconstrainedError') {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } else {
        this.teardown();
        throw err;
      }
    }

    if (this.stopped) {
      stream.getTracks().forEach((tr) => tr.stop());
      this.teardown();
      return;
    }

    this.stream = stream;
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      await ctx.resume().catch(() => {});
    }
    if (this.stopped) {
      this.teardown();
      return;
    }

    // Attach MediaStreamSource before reading `ctx.sampleRate` so hardware rate changes are reflected.
    const source = ctx.createMediaStreamSource(stream);
    this.source = source;

    const zeroGain = ctx.createGain();
    zeroGain.gain.value = 0;
    this.zeroGain = zeroGain;

    let workletOk = false;
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        await ctx.audioWorklet.addModule('/stt-worklet.js');
        if (this.stopped) {
          this.teardown();
          return;
        }
        const node = new AudioWorkletNode(ctx, 'kesoku-stt-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        node.port.onmessage = (ev: MessageEvent) => {
          const data = ev.data as { type?: string; pcm?: ArrayBuffer; rms?: number } | null;
          if (!data || typeof data !== 'object') return;
          if (data.type === 'pcm' && data.pcm instanceof ArrayBuffer) {
            this.onChunk?.(data.pcm, typeof data.rms === 'number' ? data.rms : 0);
          } else if (data.type === 'flushed') {
            this.flushResolve?.();
            this.flushResolve = null;
          }
        };
        source.connect(node);
        node.connect(zeroGain);
        zeroGain.connect(ctx.destination);
        this.workletNode = node;
        this.mode = 'worklet';
        workletOk = true;
        recordWebDiag('STT', `capture=audio_worklet rate=${ctx.sampleRate}`);
      } catch {
        if (this.stopped) {
          this.teardown();
          return;
        }
        recordWebDiag('STT', 'capture=script_processor_fallback');
      }
    } else {
      recordWebDiag('STT', 'capture=script_processor_fallback');
    }

    if (!workletOk) {
      if (typeof ctx.createScriptProcessor !== 'function') {
        this.teardown();
        throw new Error('stt: no audio capture processor available');
      }
      const resampler = new PcmResampler(ctx.sampleRate, STT_TARGET_SAMPLE_RATE, STT_CHUNK_SAMPLES);
      this.resampler = resampler;
      const scriptNode = ctx.createScriptProcessor(4096, 1, 1);
      scriptNode.onaudioprocess = (ev: AudioProcessingEvent) => {
        if (this.stopped) return;
        const ch0 = ev.inputBuffer.getChannelData(0);
        const chunks = resampler.push(ch0);
        for (const chunk of chunks) {
          this.onChunk?.(chunk.pcm, chunk.rms);
        }
      };
      source.connect(scriptNode);
      scriptNode.connect(zeroGain);
      zeroGain.connect(ctx.destination);
      this.scriptNode = scriptNode;
      this.mode = 'script_processor';
    }
  }

  /** Flush any remaining buffered audio samples and immediately release the microphone. */
  async flushAndStop(): Promise<void> {
    if (this.stopped) return;
    if (this.workletNode) {
      try {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.flushResolve = null;
            resolve();
          }, WORKLET_FLUSH_WAIT_MS);
          this.flushResolve = () => {
            clearTimeout(timer);
            resolve();
          };
          this.workletNode?.port.postMessage({ type: 'flush' });
        });
      } catch {
        /* ignore */
      }
    } else if (this.resampler) {
      const tail = this.resampler.flush();
      if (tail) this.onChunk?.(tail.pcm, tail.rms);
    }
    this.stopped = true;
    this.teardown();
  }

  /** Immediately stop capturing without flushing remaining samples. */
  stop(): void {
    this.stopped = true;
    this.flushResolve?.();
    this.flushResolve = null;
    this.teardown();
  }

  private teardown(): void {
    this.onChunk = null;
    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {
        /* ignore */
      }
      this.workletNode = null;
    }
    if (this.scriptNode) {
      try {
        this.scriptNode.onaudioprocess = null;
        this.scriptNode.disconnect();
      } catch {
        /* ignore */
      }
      this.scriptNode = null;
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        /* ignore */
      }
      this.source = null;
    }
    if (this.zeroGain) {
      try {
        this.zeroGain.disconnect();
      } catch {
        /* ignore */
      }
      this.zeroGain = null;
    }
    if (this.stream) {
      for (const tr of this.stream.getTracks()) {
        try {
          tr.stop();
        } catch {
          /* ignore */
        }
      }
      this.stream = null;
    }
    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      if (ctx.state !== 'closed') {
        void ctx.close().catch(() => {});
      }
    }
    this.resampler = null;
    this.mode = 'none';
  }
}
