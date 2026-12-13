import { describe, expect, it } from 'vitest';
import { SttSession } from '../src/lib/sttClient';
import type { SttAudioCapture } from '../src/lib/sttAudio';

// Gate 2 adversarial edge cases for SttSession (kesoku-tester).

class FakeWs {
  readyState = 0;
  binaryType = 'blob';
  sent: Array<string | ArrayBuffer> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  emitOpen() {
    this.readyState = 1;
    this.onopen?.();
  }
  emitJson(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) } as MessageEvent);
  }
}

/** Capture whose flushAndStop() emits a trailing tail chunk (as the real worklet/resampler does). */
class TailCapture {
  onChunk: ((pcm: ArrayBuffer, rms: number) => void) | null = null;
  readonly tail = new ArrayBuffer(640);
  async start(cb: { onChunk: (pcm: ArrayBuffer, rms: number) => void }) {
    this.onChunk = cb.onChunk;
  }
  async flushAndStop() {
    this.onChunk?.(this.tail, 0.1);
    this.onChunk = null;
  }
  stop() {
    this.onChunk = null;
  }
}

function makeSession(capture: TailCapture, wsBox: { ws?: FakeWs }) {
  return new SttSession({
    captureFactory: () => capture as unknown as SttAudioCapture,
    wsFactory: (u) => ((wsBox.ws = new FakeWs(u)) as unknown as WebSocket),
    resolveUrl: async () => 'wss://relay.example.com/stt',
    resolveToken: async () => 'kdt1.demo.token',
  });
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('SttSession adversarial (Gate 2)', () => {
  it('sends the flushed tail chunk produced by flushAndStop() before stt.end', async () => {
    const capture = new TailCapture();
    const box: { ws?: FakeWs } = {};
    const s = makeSession(capture, box);
    s.start();
    await flush();
    box.ws!.emitOpen();
    box.ws!.emitJson({ type: 'stt.ready', mode: 'SMART', max_duration_ms: 570000 });
    const fp = s.finish(50);
    await flush();
    const ws = box.ws!;
    const endIdx = ws.sent.findIndex((m) => typeof m === 'string' && m.includes('"stt.end"'));
    expect(endIdx).toBeGreaterThan(0);
    expect(ws.sent.slice(0, endIdx)).toContain(capture.tail);
    ws.emitJson({ type: 'stt.done', reason: 'ended' });
    await fp;
  });

  it('finish() while still connecting keeps pre-buffered speech: drains it and sends stt.end once stt.ready arrives', async () => {
    const capture = new TailCapture();
    const box: { ws?: FakeWs } = {};
    const s = makeSession(capture, box);
    s.start();
    await flush();
    const early = new ArrayBuffer(3200);
    capture.onChunk?.(early, 0.4); // user speaks a short word before the relay is ready
    box.ws!.emitOpen();
    const fp = s.finish(2000); // user taps Done before stt.ready
    await flush();
    const ws = box.ws!;
    ws.emitJson({ type: 'stt.ready', mode: 'SMART', max_duration_ms: 570000 });
    expect(ws.sent).toContain(early);
    expect(ws.sent.some((m) => typeof m === 'string' && m.includes('"stt.end"'))).toBe(true);
    ws.emitJson({ type: 'stt.final', text: 'OK.', mode: 'SMART' });
    ws.emitJson({ type: 'stt.done', reason: 'ended' });
    await fp;
  });
});
