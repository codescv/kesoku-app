import { afterEach, describe, expect, it, vi } from 'vitest';
import { sttWsUrl } from '../src/lib/auth';
import {
  STT_CLIENT_FLUSH_TIMEOUT_MS,
  SttSession,
  composeDictationDraft,
  joinSpeechSegment,
} from '../src/lib/sttClient';
import type { SttAudioCapture } from '../src/lib/sttAudio';

class FakeWs {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeWs.CONNECTING;
  binaryType = 'blob';
  sent: Array<string | ArrayBuffer> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  closeCalls: Array<{ code?: number }> = [];

  constructor(readonly url: string) {}

  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }

  close(code = 1000) {
    this.closeCalls.push({ code });
    this.readyState = FakeWs.CLOSED;
  }

  emitOpen() {
    this.readyState = FakeWs.OPEN;
    this.onopen?.();
  }

  emitJson(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) } as MessageEvent);
  }

  emitClose(code: number) {
    this.readyState = FakeWs.CLOSED;
    this.onclose?.({ code } as CloseEvent);
  }
}

class FakeCapture {
  onChunk: ((pcm: ArrayBuffer, rms: number) => void) | null = null;
  flushed = false;
  stopped = false;
  async start(cb: { onChunk: (pcm: ArrayBuffer, rms: number) => void }) {
    this.onChunk = cb.onChunk;
  }
  async flushAndStop() {
    this.flushed = true;
    this.stopped = true;
  }
  stop() {
    this.stopped = true;
  }
}

afterEach(() => {
  delete (window as unknown as { __KESOKU_HOST__?: unknown }).__KESOKU_HOST__;
  vi.useRealTimers();
});

describe('sttWsUrl & draft helpers', () => {
  it('derives /stt from host bridge wsUrl (stripping query and hash)', async () => {
    (window as unknown as { __KESOKU_HOST__?: unknown }).__KESOKU_HOST__ = {
      getWsUrl: () => 'wss://relay.example.com/ws?foo=bar#hash',
    };
    expect(await sttWsUrl()).toBe('wss://relay.example.com/stt');
  });

  it('joins segments cleanly without inserting spaces between CJK characters', () => {
    expect(joinSpeechSegment('你好', '世界')).toBe('你好世界');
    expect(joinSpeechSegment('Hello', 'world')).toBe('Hello world');
    expect(composeDictationDraft('Hi', 'there', 'friend')).toEqual({ text: 'Hi there friend', caretPos: 8 });
    expect(composeDictationDraft('前文', '', '后文')).toEqual({ text: '前文后文', caretPos: 2 });
  });
});

describe('SttSession', () => {
  it('pre-buffers binary PCM chunks until stt.ready, streams binary frames, and flushes cleanly on finish()', async () => {
    const capture = new FakeCapture();
    let ws!: FakeWs;
    const phases: string[] = [];
    const interims: string[] = [];
    const finals: Array<{ text: string; mode: string }> = [];
    const dones: string[] = [];

    const session = new SttSession({
      mode: 'SMART',
      customVocabulary: ['Kesoku'],
      captureFactory: () => capture as unknown as SttAudioCapture,
      wsFactory: (url) => {
        ws = new FakeWs(url);
        return ws as unknown as WebSocket;
      },
      resolveUrl: async () => 'wss://relay.example.com/stt',
      resolveToken: async () => 'kdt1.demo.token',
      onPhase: (p) => phases.push(p),
      onInterim: (t) => interims.push(t),
      onFinal: (t, m) => finals.push({ text: t, mode: m }),
      onDone: (r) => dones.push(r),
    });

    session.start();
    // Wait for async openSocket microtasks
    await Promise.resolve();
    await Promise.resolve();

    // Emit audio chunk BEFORE stt.ready -> pre-buffered
    const chunk1 = new ArrayBuffer(3200);
    capture.onChunk?.(chunk1, 0.3);
    ws.emitOpen();
    expect(JSON.parse(ws.sent[0] as string)).toEqual({
      type: 'stt.start',
      device_token: 'kdt1.demo.token',
      mode: 'SMART',
      sample_rate: 16000,
      language_codes: [],
      custom_vocabulary: ['Kesoku'],
    });
    expect(ws.sent).toHaveLength(1);

    // stt.ready drains pre-buffer as binary ArrayBuffer
    ws.emitJson({ type: 'stt.ready', mode: 'SMART', max_duration_ms: 570000 });
    expect(ws.sent[1]).toBe(chunk1);
    expect(phases).toEqual(['connecting', 'listening']);

    ws.emitJson({ type: 'stt.interim', text: 'hello' });
    ws.emitJson({ type: 'stt.final', text: 'Hello.', mode: 'SMART' });
    expect(interims).toEqual(['hello']);
    expect(finals).toEqual([{ text: 'Hello.', mode: 'SMART' }]);

    // finish() stops mic immediately, sends stt.end, and resolves on stt.done
    const finishP = session.finish();
    await Promise.resolve();
    expect(capture.flushed).toBe(true);
    expect(JSON.parse(ws.sent[ws.sent.length - 1] as string)).toEqual({ type: 'stt.end' });
    ws.emitJson({ type: 'stt.done', reason: 'ended' });
    await finishP;
    expect(dones).toEqual(['ended']);
    expect(phases[phases.length - 1]).toBe('idle');
  });

  it('caps finish() wait at 5s client timeout (relay 4s + 1s) and maps auth/unavailable/rate-limit close codes without retry', async () => {
    vi.useFakeTimers();
    const capture = new FakeCapture();
    let ws!: FakeWs;
    const errors: string[] = [];

    const s1 = new SttSession({
      captureFactory: () => capture as unknown as SttAudioCapture,
      wsFactory: (u) => ((ws = new FakeWs(u)) as unknown as WebSocket),
      resolveUrl: async () => 'wss://relay.example.com/stt',
      resolveToken: async () => null,
      onError: (e) => errors.push(e),
    });
    s1.start();
    await vi.advanceTimersByTimeAsync(0);
    // Simulate old relay returning HTTP 404 (close 1006 before open) -> unavailable once
    ws.emitClose(1006);
    expect(errors).toEqual(['unavailable']);

    // Close 4401 -> 'auth'
    const errors2: string[] = [];
    const s2 = new SttSession({
      captureFactory: () => new FakeCapture() as unknown as SttAudioCapture,
      wsFactory: (u) => ((ws = new FakeWs(u)) as unknown as WebSocket),
      resolveUrl: async () => 'wss://relay.example.com/stt',
      resolveToken: async () => null,
      onError: (e) => errors2.push(e),
    });
    s2.start();
    await vi.advanceTimersByTimeAsync(0);
    ws.emitOpen();
    ws.emitClose(4401);
    expect(errors2).toEqual(['auth']);

    // Flush timeout resolves cleanly after STT_CLIENT_FLUSH_TIMEOUT_MS (5000ms)
    const s3 = new SttSession({
      captureFactory: () => new FakeCapture() as unknown as SttAudioCapture,
      wsFactory: (u) => ((ws = new FakeWs(u)) as unknown as WebSocket),
      resolveUrl: async () => 'wss://relay.example.com/stt',
      resolveToken: async () => null,
    });
    s3.start();
    await vi.advanceTimersByTimeAsync(0);
    ws.emitOpen();
    ws.emitJson({ type: 'stt.ready', mode: 'SMART', max_duration_ms: 570000 });
    let finished = false;
    const fp = s3.finish().then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(STT_CLIENT_FLUSH_TIMEOUT_MS - 100);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(150);
    await fp;
    expect(finished).toBe(true);
  });
});
