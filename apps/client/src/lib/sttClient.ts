import { getDeviceToken, sttWsUrl } from './auth';
import { STT_TARGET_SAMPLE_RATE, SttAudioCapture } from './sttAudio';
import { recordWebDiag } from '../features/settings/webDiagLog';

export type SttMode = 'SMART' | 'VERBATIM';
export type SttPhase = 'idle' | 'connecting' | 'listening' | 'finalizing';
export type SttErrorReason = 'unsupported' | 'mic_denied' | 'unavailable' | 'rate_limited' | 'auth' | 'failed';
export type SttDoneReason = 'ended' | 'max_duration' | 'idle_timeout' | 'go_away' | 'upstream_closed';

/** Client flush wait = relay flush timeout (4000 ms) + 1000 ms margin. */
export const STT_CLIENT_FLUSH_TIMEOUT_MS = 5_000;
/** Faster flush wait when the user presses Send while dictating. */
export const STT_SEND_FLUSH_TIMEOUT_MS = 1_500;
const MAX_PREBUFFER_CHUNKS = 32;

const NEEDS_SPACE_LEFT_RE = /[A-Za-z0-9.,!?;:)\]]$/;
const NEEDS_SPACE_RIGHT_RE = /^[A-Za-z0-9(\[]/;

/** Join two speech segments with smart ASCII spacing (never injects spaces between CJK). */
export function joinSpeechSegment(existing: string, incoming: string): string {
  const left = existing.trimEnd();
  const right = incoming.trimStart();
  if (!left) return incoming;
  if (!right) return existing;
  if (existing.endsWith(' ') || existing.endsWith('\n') || incoming.startsWith(' ') || incoming.startsWith('\n')) {
    return existing + incoming;
  }
  const sep = NEEDS_SPACE_LEFT_RE.test(left) && NEEDS_SPACE_RIGHT_RE.test(right) ? ' ' : '';
  return left + sep + right;
}

/** Compose `prefix + dictated + suffix` with natural spacing at Latin boundaries and return new caret position. */
export function composeDictationDraft(prefix: string, dictated: string, suffix: string): { text: string; caretPos: number } {
  if (!dictated) {
    return { text: prefix + suffix, caretPos: prefix.length };
  }
  const left = joinSpeechSegment(prefix, dictated);
  const caretPos = left.length;
  if (!suffix) {
    return { text: left, caretPos };
  }
  const needsRightSpace =
    !left.endsWith(' ') &&
    !left.endsWith('\n') &&
    !suffix.startsWith(' ') &&
    !suffix.startsWith('\n') &&
    NEEDS_SPACE_LEFT_RE.test(left) &&
    NEEDS_SPACE_RIGHT_RE.test(suffix);
  return {
    text: needsRightSpace ? `${left} ${suffix}` : `${left}${suffix}`,
    caretPos,
  };
}

export interface SttSessionOptions {
  mode?: SttMode;
  languageCodes?: string[];
  customVocabulary?: string[];
  onPhase?: (phase: SttPhase) => void;
  onLevel?: (rms: number) => void;
  onInterim?: (text: string) => void;
  onFinal?: (text: string, mode: SttMode) => void;
  onDone?: (reason: SttDoneReason) => void;
  onError?: (reason: SttErrorReason) => void;
  /** Test seams. */
  captureFactory?: () => SttAudioCapture;
  wsFactory?: (url: string) => WebSocket;
  resolveUrl?: () => Promise<string>;
  resolveToken?: () => Promise<string | null>;
}

/**
 * Streaming client session for Kesoku `/stt` live voice dictation.
 * Starts audio capture synchronously (preserving iOS tap gesture activation) while connecting
 * the WebSocket in parallel and pre-buffering up to ~3.2s of PCM audio until `stt.ready`.
 */
export class SttSession {
  private readonly opts: SttSessionOptions;
  private readonly capture: SttAudioCapture;
  private ws: WebSocket | null = null;
  private prebuffer: ArrayBuffer[] = [];
  private phase: SttPhase = 'idle';
  private ready = false;
  private everOpened = false;
  private openingSocket = false;
  private finishing = false;
  private flushCaptureDone = false;
  private endSent = false;
  private doneReceived = false;
  private errorEmitted = false;
  private closed = false;
  private finishWaiters: Array<() => void> = [];
  private lastLevelMs = 0;

  constructor(opts: SttSessionOptions = {}) {
    this.opts = opts;
    this.capture = opts.captureFactory ? opts.captureFactory() : new SttAudioCapture();
  }

  static supported(): boolean {
    return SttAudioCapture.supported() && typeof WebSocket !== 'undefined';
  }

  get currentPhase(): SttPhase {
    return this.phase;
  }

  private setPhase(next: SttPhase): void {
    if (this.phase === next) return;
    this.phase = next;
    this.opts.onPhase?.(next);
  }

  private resolveFinishWaiters(): void {
    const waiters = this.finishWaiters;
    this.finishWaiters = [];
    for (const w of waiters) w();
  }

  private emitError(reason: SttErrorReason): void {
    if (this.closed || this.errorEmitted) return;
    this.errorEmitted = true;
    this.opts.onError?.(reason);
  }

  private enqueueOrSend(pcm: ArrayBuffer): void {
    if (this.closed || this.endSent) return;
    if (this.ready && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(pcm);
      return;
    }
    if (this.prebuffer.length >= MAX_PREBUFFER_CHUNKS) {
      this.prebuffer.shift();
    }
    this.prebuffer.push(pcm);
  }

  private sendEndFrame(): boolean {
    if (this.closed || this.endSent) return false;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    this.drainPrebuffer();
    this.endSent = true;
    try {
      ws.send(JSON.stringify({ type: 'stt.end' }));
      return true;
    } catch {
      this.teardown(true);
      return false;
    }
  }

  private drainPrebuffer(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const queued = this.prebuffer;
    this.prebuffer = [];
    for (const chunk of queued) {
      if (this.ws.readyState !== WebSocket.OPEN) break;
      this.ws.send(chunk);
    }
  }

  /**
   * Kick off microphone capture (synchronously creating AudioContext before first await)
   * and relay `/stt` WebSocket handshake concurrently.
   */
  start(): void {
    if (this.closed || this.phase !== 'idle') return;
    this.setPhase('connecting');

    // Start capture FIRST synchronously before any await so iOS unlocks AudioContext in the tap gesture.
    const capturePromise = this.capture
      .start({
        onChunk: (pcm, rms) => {
          if (this.closed) return;
          const now = Date.now();
          if (now - this.lastLevelMs >= 65) {
            this.lastLevelMs = now;
            this.opts.onLevel?.(rms);
          }
          this.enqueueOrSend(pcm);
        },
      })
      .catch(() => {
        if (this.closed) return;
        recordWebDiag('STT', 'mic capture failed');
        this.emitError('mic_denied');
        this.teardown(false);
      });

    void capturePromise;
    void this.openSocket();
  }

  private async openSocket(): Promise<void> {
    this.openingSocket = true;
    let url: string;
    let token: string | null;
    try {
      [url, token] = await Promise.all([
        this.opts.resolveUrl ? this.opts.resolveUrl() : sttWsUrl(),
        this.opts.resolveToken ? this.opts.resolveToken() : getDeviceToken(),
      ]);
    } catch {
      this.openingSocket = false;
      if (this.closed) return;
      this.emitError('unavailable');
      this.teardown(false);
      return;
    }

    if (this.closed) {
      this.openingSocket = false;
      return;
    }

    let ws: WebSocket;
    try {
      ws = this.opts.wsFactory ? this.opts.wsFactory(url) : new WebSocket(url);
      ws.binaryType = 'arraybuffer';
    } catch {
      this.openingSocket = false;
      this.emitError('unavailable');
      this.teardown(false);
      return;
    }
    this.ws = ws;
    this.openingSocket = false;

    ws.onopen = () => {
      if (this.closed) {
        try {
          ws.close(1000);
        } catch {
          /* ignore */
        }
        return;
      }
      this.everOpened = true;
      recordWebDiag('STT', 'open');
      const startMsg: Record<string, unknown> = {
        type: 'stt.start',
        mode: this.opts.mode ?? 'SMART',
        sample_rate: STT_TARGET_SAMPLE_RATE,
        language_codes: this.opts.languageCodes ?? [],
        custom_vocabulary: this.opts.customVocabulary ?? [],
      };
      if (token) startMsg.device_token = token;
      ws.send(JSON.stringify(startMsg));
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (this.closed || typeof ev.data !== 'string') return;
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(ev.data);
        if (!parsed || typeof parsed !== 'object') return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      switch (msg.type) {
        case 'stt.ready': {
          this.ready = true;
          recordWebDiag('STT', `ready mode=${String(msg.mode ?? 'SMART')}`);
          if (!this.finishing) {
            this.setPhase('listening');
            this.drainPrebuffer();
          } else if (this.flushCaptureDone) {
            // User already tapped Finish while connecting: drain pre-buffered speech + tail, then send stt.end.
            this.sendEndFrame();
          } else {
            // Capture is still flushing its final tail chunk; drain existing chunks now and let finish() send stt.end after tail.
            this.drainPrebuffer();
          }
          break;
        }
        case 'stt.interim': {
          if (typeof msg.text === 'string') {
            this.opts.onInterim?.(msg.text);
          }
          break;
        }
        case 'stt.final': {
          const mode: SttMode = msg.mode === 'VERBATIM' ? 'VERBATIM' : 'SMART';
          this.opts.onFinal?.(typeof msg.text === 'string' ? msg.text : '', mode);
          break;
        }
        case 'stt.done': {
          this.doneReceived = true;
          const reason = (typeof msg.reason === 'string' ? msg.reason : 'ended') as SttDoneReason;
          recordWebDiag('STT', `done reason=${reason}`);
          this.opts.onDone?.(reason);
          this.teardown(false);
          break;
        }
        case 'stt.error': {
          const code = typeof msg.code === 'string' ? msg.code : 'UPSTREAM_ERROR';
          recordWebDiag('STT', `error code=${code}`);
          const reason: SttErrorReason =
            code === 'UNAVAILABLE' || code === 'CAPACITY'
              ? 'unavailable'
              : code === 'RATE_LIMITED' || code === 'TOO_MANY_SESSIONS'
                ? 'rate_limited'
                : 'failed';
          this.emitError(reason);
          this.teardown(false);
          break;
        }
        default:
          break;
      }
    };

    ws.onerror = () => {
      if (this.closed) return;
      recordWebDiag('STT', 'socket error');
    };

    ws.onclose = (ev: CloseEvent) => {
      if (this.closed) return;
      recordWebDiag('STT', `closed code=${ev.code}`);
      if (!this.doneReceived && !this.errorEmitted) {
        if (ev.code === 4401 || ev.code === 4403 || ev.code === 4410) {
          this.emitError('auth');
        } else if (ev.code === 4429) {
          this.emitError('rate_limited');
        } else if (ev.code === 1013 || (!this.everOpened && ev.code === 1006)) {
          // Old relay 404 or disabled /stt: surface unavailable once without retrying.
          this.emitError('unavailable');
        } else if (ev.code !== 1000 && !this.finishing) {
          this.emitError('failed');
        }
      }
      this.teardown(false);
    };
  }

  /**
   * Stop recording immediately (releasing the mic right away), flush final audio,
   * send `stt.end`, and wait up to `timeoutMs` for the final transcript & `stt.done`.
   */
  async finish(timeoutMs = STT_CLIENT_FLUSH_TIMEOUT_MS): Promise<void> {
    if (this.closed) return;
    if (this.finishing) {
      return new Promise<void>((resolve) => this.finishWaiters.push(resolve));
    }
    this.finishing = true;
    this.setPhase('finalizing');

    await this.capture.flushAndStop();
    this.flushCaptureDone = true;
    if (this.closed) return;

    const ws = this.ws;
    const socketAlive = this.openingSocket || Boolean(ws && ws.readyState !== WebSocket.CLOSING && ws.readyState !== WebSocket.CLOSED);
    if (!socketAlive) {
      this.teardown(true);
      return;
    }

    if (this.ready && !this.sendEndFrame()) {
      return;
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.teardown(true);
        resolve();
      }, timeoutMs);
      this.finishWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Abort immediately without waiting for flush; suppresses all late callbacks. */
  cancel(): void {
    if (this.closed) return;
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'stt.cancel' }));
      } catch {
        /* ignore */
      }
    }
    this.teardown(true);
  }

  private teardown(closeWs: boolean): void {
    if (this.closed) return;
    this.closed = true;
    this.prebuffer = [];
    this.capture.stop();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (closeWs && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        try {
          ws.close(1000);
        } catch {
          /* ignore */
        }
      }
    }
    this.setPhase('idle');
    this.resolveFinishWaiters();
  }
}
