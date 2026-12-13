import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ttsStopMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../src/native/tts', () => ({ stop: ttsStopMock }));

import { PcmResampler, STT_CHUNK_SAMPLES, STT_TARGET_SAMPLE_RATE, SttAudioCapture } from '../src/lib/sttAudio';

describe('PcmResampler', () => {
  it('downsamples 48 kHz to 16 kHz Int16LE 100ms chunks (3200 bytes) with RMS', () => {
    const resampler = new PcmResampler(48000, STT_TARGET_SAMPLE_RATE, STT_CHUNK_SAMPLES);
    // 0.25s @ 48 kHz = 12000 samples -> 4000 output samples -> 2 full 1600-sample chunks + 800-sample tail
    const input = new Float32Array(12000);
    for (let i = 0; i < input.length; i++) {
      input[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
    }
    const chunks = resampler.push(input);
    expect(chunks.length).toBe(2);
    expect(chunks[0]!.pcm.byteLength).toBe(STT_CHUNK_SAMPLES * 2);
    expect(chunks[0]!.rms).toBeGreaterThan(0.2);
    expect(chunks[0]!.rms).toBeLessThan(0.6);

    const tail = resampler.flush();
    expect(tail).not.toBeNull();
    expect(tail!.pcm.byteLength).toBeGreaterThan(320);
  });

  it('passes through 16 kHz directly and clamps out-of-range samples', () => {
    const resampler = new PcmResampler(16000, 16000, 4);
    const chunks = resampler.push(new Float32Array([-2, -1, 0, 2]));
    expect(chunks).toHaveLength(1);
    const view = new Int16Array(chunks[0]!.pcm);
    expect(Array.from(view)).toEqual([-32768, -32768, 0, 32767]);
  });

  it('downsamples 44.1 kHz cleanly and suppresses tiny sub-10ms flush tails', () => {
    const resampler = new PcmResampler(44100, 16000, 1600);
    const chunks = resampler.push(new Float32Array(4410).fill(0.25));
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(resampler.flush(2000)).toBeNull();
  });
});

describe('SttAudioCapture', () => {
  beforeEach(() => {
    ttsStopMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('creates & resumes AudioContext synchronously before getUserMedia, stops TTS, and uses AudioWorklet when available', async () => {
    const events: string[] = [];
    const track = { stop: vi.fn() };
    const workletPortMessages: unknown[] = [];

    class FakeAudioWorkletNode {
      port = {
        onmessage: null as ((ev: MessageEvent) => void) | null,
        postMessage: (msg: unknown) => {
          workletPortMessages.push(msg);
          if ((msg as { type?: string }).type === 'flush') {
            this.port.onmessage?.({ data: { type: 'flushed' } } as MessageEvent);
          }
        },
      };
      connect = vi.fn();
      disconnect = vi.fn();
    }

    class FakeAudioContext {
      state: AudioContextState = 'suspended';
      sampleRate = 48000;
      destination = {};
      audioWorklet = {
        addModule: vi.fn(async (url: string) => {
          events.push(`addModule:${url}`);
        }),
      };
      constructor() {
        events.push('new AudioContext');
      }
      resume = vi.fn(async () => {
        events.push('ctx.resume');
        this.state = 'running';
      });
      createMediaStreamSource = vi.fn(() => {
        events.push('createMediaStreamSource');
        return { connect: vi.fn(), disconnect: vi.fn() };
      });
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }));
      close = vi.fn(async () => {
        this.state = 'closed';
      });
    }

    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => {
          events.push('getUserMedia');
          return { getTracks: () => [track] };
        }),
      },
    });

    const capture = new SttAudioCapture();
    expect(SttAudioCapture.supported()).toBe(true);
    await capture.start({ onChunk: vi.fn() });

    expect(events[0]).toBe('new AudioContext');
    expect(events[1]).toBe('ctx.resume');
    expect(events).toContain('getUserMedia');
    expect(events).toContain('addModule:/stt-worklet.js');
    expect(ttsStopMock).toHaveBeenCalledTimes(1);
    expect(capture.captureMode).toBe('worklet');

    await capture.flushAndStop();
    expect(workletPortMessages).toContainEqual({ type: 'flush' });
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it('falls back automatically to ScriptProcessorNode when AudioWorklet.addModule fails and reads sampleRate after attach (M4)', async () => {
    const track = { stop: vi.fn() };
    let scriptHandler: ((ev: AudioProcessingEvent) => void) | null = null;

    class FakeAudioContext {
      state: AudioContextState = 'running';
      sampleRate = 48000;
      destination = {};
      audioWorklet = {
        addModule: vi.fn(async () => {
          throw new Error('worklet blocked by scheme');
        }),
      };
      resume = vi.fn(async () => {});
      createMediaStreamSource = vi.fn(() => {
        // Simulate hardware rate switch after attaching Bluetooth/iOS mic stream
        this.sampleRate = 16000;
        return { connect: vi.fn(), disconnect: vi.fn() };
      });
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }));
      createScriptProcessor = vi.fn(() => ({
        set onaudioprocess(fn: ((ev: AudioProcessingEvent) => void) | null) {
          scriptHandler = fn;
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      close = vi.fn(async () => {
        this.state = 'closed';
      });
    }

    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('AudioWorkletNode', class {});
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
    });

    const received: Array<{ pcm: ArrayBuffer; rms: number }> = [];
    const capture = new SttAudioCapture();
    await capture.start({ onChunk: (pcm, rms) => received.push({ pcm, rms }) });

    expect(capture.captureMode).toBe('script_processor');
    expect(scriptHandler).not.toBeNull();
    // 1600 samples at 16 kHz -> 1 exact 3200-byte chunk (proving post-attach 16000 Hz sampleRate was used!)
    scriptHandler!({ inputBuffer: { getChannelData: () => new Float32Array(1600).fill(0.5) } } as unknown as AudioProcessingEvent);
    expect(received).toHaveLength(1);
    expect(received[0]!.pcm.byteLength).toBe(3200);

    await capture.flushAndStop();
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it('cleans up mic tracks without leaking if stop() is called while getUserMedia is pending', async () => {
    const track = { stop: vi.fn() };
    let resolveMic!: (stream: unknown) => void;
    const closeSpy = vi.fn(async () => {});

    class FakeAudioContext {
      state: AudioContextState = 'running';
      sampleRate = 48000;
      resume = vi.fn(async () => {});
      close = closeSpy;
    }

    vi.stubGlobal('AudioContext', FakeAudioContext);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveMic = resolve;
            }),
        ),
      },
    });

    const capture = new SttAudioCapture();
    const startP = capture.start({ onChunk: vi.fn() });
    capture.stop();
    resolveMic({ getTracks: () => [track] });
    await startP;

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalled();
  });
});
