import { LIMITS, WS_CLOSE, makeEnvelope, newId, parseEnvelope, type Envelope } from '@kesoku/protocol';
import { recordWebDiag } from '../features/settings/webDiagLog';

export type SocketStatus = 'idle' | 'connecting' | 'authenticating' | 'online' | 'reconnecting' | 'unauthorized' | 'suspended';

export interface SocketOptions {
  url: string;
  /** Device token from secure storage; `null` → rely on the HttpOnly cookie (Web). */
  getToken: () => Promise<string | null>;
  client: { platform: 'web' | 'android' | 'ios'; version: string; locale: string };
  onEnvelope: (env: Envelope) => void;
  onStatus: (status: SocketStatus, info?: { retryInMs?: number; deviceId?: string; engineOnline?: boolean; latencyMs?: number }) => void;
  /** Test seam. */
  WebSocketImpl?: typeof WebSocket;
  rpcTimeoutMs?: number;
  /** Foreground zombie-socket probe timeout in ms (default 3_000). */
  resumeProbeTimeoutMs?: number;
}

interface Pending {
  resolve: (env: Envelope) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  sentOn: WebSocket | null;
  frame: string;
  retryOnReconnect: boolean;
  retried: boolean;
  noQueue: boolean;
}

interface QueuedFrame {
  id: string;
  frame: string;
  isRpc: boolean;
}

type RotatingWebSocket = WebSocket & { __rotating?: boolean };

export class RpcError extends Error {
  constructor(
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message || code);
    this.name = 'RpcError';
  }
}

/**
 * Client leg: auth.hello first frame, 25 s ping, exponential backoff (1 s → 30 s), seamless
 * `relay.rotate`, foreground zombie-socket probe, request/response pairing via `reply_to`. Never logs tokens.
 */
export class KesokuSocket {
  private ws: WebSocket | null = null;
  private status: SocketStatus = 'idle';
  private attempt = 0;
  private openSeq = 0;
  private pending = new Map<string, Pending>();
  private queue: QueuedFrame[] = [];
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private missedPongs = 0;
  private lastPingAt = 0;
  private stopped = false;
  deviceId: string | null = null;
  engineOnline = false;

  constructor(private opts: SocketOptions) {}

  get state(): SocketStatus {
    return this.status;
  }

  private setStatus(s: SocketStatus, info?: Parameters<SocketOptions['onStatus']>[1]) {
    this.status = s;
    this.opts.onStatus(s, info);
  }

  start(): void {
    this.stopped = false;
    if (this.ws) return;
    void this.open();
  }

  /** Background suspension (native: 30 s after hide). */
  suspend(): void {
    this.stopped = true;
    this.openSeq += 1;
    this.clearTimers();
    const old = this.ws;
    this.ws = null;
    if (old) {
      this.quietClose(old, WS_CLOSE.NORMAL, 'suspend');
      this.settleInFlightForSocket(old);
    }
    this.setStatus('suspended');
  }

  resume(): void {
    if (this.status === 'connecting' || this.status === 'authenticating' || this.status === 'unauthorized') return;
    if (this.status === 'online') {
      const ws = this.ws;
      if (!ws || ws.readyState !== 1) {
        this.stopped = false;
        this.handleSocketLoss(ws, { reconnect: 'immediate' });
        return;
      }
      if (this.probeTimer) return;
      this.lastPingAt = Date.now();
      this.missedPongs += 1;
      if (!this.trySendRaw(ws, JSON.stringify(makeEnvelope('ping', {})))) {
        this.stopped = false;
        this.handleSocketLoss(ws, { reconnect: 'immediate' });
        return;
      }
      const probeMs = this.opts.resumeProbeTimeoutMs ?? 3_000;
      this.probeTimer = setTimeout(() => {
        this.probeTimer = null;
        if (this.ws !== ws) return;
        this.handleSocketLoss(ws, { reconnect: 'immediate', closeReason: 'resume probe timeout' });
      }, probeMs);
      return;
    }
    this.clearTimers();
    this.attempt = 0;
    this.stopped = false;
    void this.open();
  }

  stop(): void {
    this.stopped = true;
    this.openSeq += 1;
    this.clearTimers();
    const old = this.ws;
    this.ws = null;
    if (old) this.quietClose(old, WS_CLOSE.NORMAL, 'bye');
    this.rejectAllPending('CLOSED', 'socket closed');
    this.setStatus('idle');
  }

  private clearTimers() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.probeTimer = null;
  }

  private clearProbeTimer() {
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
  }

  private trySendRaw(ws: WebSocket, frame: string): boolean {
    try {
      ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  private quietClose(ws: WebSocket, code: number, reason: string) {
    (ws as RotatingWebSocket).__rotating = false;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    try {
      if (ws.readyState === 0 || ws.readyState === 1) ws.close(code, reason);
    } catch {
      /* ignore */
    }
  }

  private enqueueFrame(item: QueuedFrame) {
    if (this.queue.some((q) => q.id === item.id)) return;
    this.queue.push(item);
  }

  private settleInFlightForSocket(ws: WebSocket) {
    for (const [id, p] of Array.from(this.pending.entries())) {
      if (p.sentOn !== ws) continue;
      if (p.retryOnReconnect && !p.retried && !p.noQueue && !this.stopped) {
        p.retried = true;
        p.sentOn = null;
        this.enqueueFrame({ id, frame: p.frame, isRpc: true });
      } else {
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.reject(new RpcError('DISCONNECTED', 'connection lost'));
      }
    }
  }

  private rejectAllPending(code: string, message: string) {
    this.queue.length = 0;
    for (const p of Array.from(this.pending.values())) {
      clearTimeout(p.timer);
      p.reject(new RpcError(code, message));
    }
    this.pending.clear();
  }

  private handleSocketLoss(
    ws: WebSocket | null,
    opts: { reconnect: 'immediate' | 'backoff' | 'none'; closeCode?: number; closeReason?: string },
  ) {
    if (!ws || this.ws === ws) this.ws = null;
    this.clearTimers();
    if (ws) {
      this.quietClose(ws, opts.closeCode ?? WS_CLOSE.GOING_AWAY, opts.closeReason ?? 'connection lost');
      this.settleInFlightForSocket(ws);
    }
    if (this.stopped) return;
    if (opts.reconnect === 'immediate') {
      this.attempt = 0;
      void this.open();
    } else if (opts.reconnect === 'backoff') {
      this.scheduleReconnect();
    }
  }

  private flushQueue(ws: WebSocket): boolean {
    const q = this.queue.splice(0);
    for (let i = 0; i < q.length; i += 1) {
      const item = q[i]!;
      const p = this.pending.get(item.id);
      if (item.isRpc && !p) continue;
      if (!this.trySendRaw(ws, item.frame)) {
        if (p) p.sentOn = ws;
        else if (!item.isRpc) this.queue.unshift(item);
        const rest = q.slice(i + 1);
        for (const r of rest) this.enqueueFrame(r);
        this.handleSocketLoss(ws, { reconnect: 'backoff' });
        return false;
      }
      if (p) p.sentOn = ws;
    }
    return true;
  }

  private async open(): Promise<void> {
    const seq = ++this.openSeq;
    const prev = this.ws;
    if (prev) {
      this.ws = null;
      this.quietClose(prev, WS_CLOSE.GOING_AWAY, 'reopen');
      this.settleInFlightForSocket(prev);
    }
    const Impl = this.opts.WebSocketImpl ?? WebSocket;
    this.setStatus(this.attempt ? 'reconnecting' : 'connecting');
    const token = await this.opts.getToken();
    if (this.stopped || seq !== this.openSeq) return;
    const ws = new Impl(this.opts.url);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.setStatus('authenticating');
      const payload: Record<string, unknown> = { client: this.opts.client };
      if (token) payload.device_token = token;
      if (!this.trySendRaw(ws, JSON.stringify(makeEnvelope('auth.hello', payload, { id: newId('req') })))) {
        this.handleSocketLoss(ws, { reconnect: 'backoff' });
      }
    };
    ws.onmessage = (ev) => {
      const isCurrent = this.ws === ws;
      if (!isCurrent && !(ws as RotatingWebSocket).__rotating) return;
      if (typeof ev.data !== 'string') return;
      const res = parseEnvelope(ev.data);
      if (!res.ok) return;
      if (isCurrent) {
        this.clearProbeTimer();
        this.missedPongs = 0;
      }
      this.handle(res.envelope, ws);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) {
        if ((ws as RotatingWebSocket).__rotating) {
          (ws as RotatingWebSocket).__rotating = false;
          this.settleInFlightForSocket(ws);
          if (this.ws && this.status === 'online' && this.ws.readyState === 1 && this.queue.length > 0) {
            this.flushQueue(this.ws);
          }
        }
        return;
      }
      this.ws = null;
      this.clearTimers();
      if (ev.code === WS_CLOSE.UNAUTHORIZED || ev.code === WS_CLOSE.REVOKED || ev.code === WS_CLOSE.FORBIDDEN) {
        recordWebDiag('WS', `closed unauthorized code=${ev.code}`);
        this.rejectAllPending('UNAUTHORIZED', 'unauthorized');
        this.setStatus('unauthorized');
        return;
      }
      recordWebDiag('WS', `closed code=${ev.code}`);
      this.settleInFlightForSocket(ws);
      if (!this.stopped) this.scheduleReconnect();
    };
    ws.onerror = () => {
      recordWebDiag('WS', 'socket error');
    };
  }

  private scheduleReconnect(delayOverride?: number) {
    this.attempt += 1;
    const base = Math.min(30_000, 1000 * 2 ** Math.min(this.attempt - 1, 5));
    const delay = delayOverride ?? Math.round(base * (0.8 + Math.random() * 0.4));
    this.setStatus('reconnecting', { retryInMs: delay });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) void this.open();
    }, delay);
  }

  private handle(env: Envelope, ws: WebSocket) {
    switch (env.type) {
      case 'auth.ok': {
        const p = env.payload as { device_id: string; engine_online: boolean };
        this.deviceId = p.device_id;
        this.engineOnline = !!p.engine_online;
        this.attempt = 0;
        this.missedPongs = 0;
        recordWebDiag('WS', `auth.ok engineOnline=${this.engineOnline}`);
        this.startPing();
        // Immediate probe so the latency badge fills in right away.
        this.missedPongs = 1;
        this.lastPingAt = Date.now();
        if (!this.trySendRaw(ws, JSON.stringify(makeEnvelope('ping', {})))) {
          this.handleSocketLoss(ws, { reconnect: 'backoff' });
          return;
        }
        this.setStatus('online', { deviceId: p.device_id, engineOnline: this.engineOnline });
        if (!this.flushQueue(ws)) return;
        break;
      }
      case 'pong': {
        this.clearProbeTimer();
        this.missedPongs = 0;
        const latency = Date.now() - this.lastPingAt;
        this.opts.onStatus('online', { latencyMs: latency, engineOnline: this.engineOnline });
        return;
      }
      case 'engine.status': {
        this.engineOnline = !!(env.payload as { online?: boolean }).online;
        break;
      }
      case 'relay.rotate': {
        // Open a fresh leg; the old one is closed by the relay after grace.
        const old = this.ws;
        if (old) (old as RotatingWebSocket).__rotating = true;
        this.ws = null;
        this.clearTimers();
        void this.open();
        break;
      }
      case 'relay.restarting': {
        const retry = Number((env.payload as { retry_ms?: number }).retry_ms ?? 3000);
        this.ws = null;
        this.clearTimers();
        this.quietClose(ws, WS_CLOSE.NORMAL, 'restart');
        this.settleInFlightForSocket(ws);
        if (!this.stopped) this.scheduleReconnect(retry);
        break;
      }
    }
    if (env.reply_to) {
      const p = this.pending.get(env.reply_to);
      if (p) {
        this.pending.delete(env.reply_to);
        clearTimeout(p.timer);
        if (env.type === 'error') {
          const e = env.payload as { code?: string; message?: string; details?: unknown };
          const details =
            e.details && typeof e.details === 'object' && !Array.isArray(e.details)
              ? (e.details as Record<string, unknown>)
              : undefined;
          p.reject(new RpcError(String(e.code ?? 'ERROR'), String(e.message ?? ''), details));
        } else p.resolve(env);
      }
    }
    this.opts.onEnvelope(env);
  }

  private startPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (!this.ws || this.status !== 'online') return;
      if (this.missedPongs >= 2) {
        this.handleSocketLoss(this.ws, {
          reconnect: 'backoff',
          closeCode: WS_CLOSE.GOING_AWAY,
          closeReason: 'ping timeout',
        });
        return;
      }
      this.missedPongs += 1;
      this.lastPingAt = Date.now();
      if (!this.trySendRaw(this.ws, JSON.stringify(makeEnvelope('ping', {})))) {
        this.handleSocketLoss(this.ws, { reconnect: 'backoff' });
      }
    }, LIMITS.PING_INTERVAL_MS);
  }

  /** Fire-and-forget (queued while reconnecting unless `noQueue: true`). Returns the envelope id. */
  send(type: string, payload: Record<string, unknown>, opts: { session_id?: string; id?: string; noQueue?: boolean } = {}): string {
    const env = makeEnvelope(type, payload, { id: opts.id ?? newId('req'), session_id: opts.session_id });
    const frame = JSON.stringify(env);
    this.dispatchFrame(env.id, frame, !!opts.noQueue, false);
    return env.id;
  }

  private dispatchFrame(id: string, frame: string, noQueue: boolean, isRpc: boolean): void {
    const p = this.pending.get(id);
    if (this.ws && this.status === 'online' && this.ws.readyState === 1) {
      const ws = this.ws;
      if (this.trySendRaw(ws, frame)) {
        if (p) p.sentOn = ws;
        return;
      }
      if (p) {
        p.sentOn = ws;
        this.handleSocketLoss(ws, { reconnect: 'backoff' });
        return;
      }
      if (noQueue) {
        this.handleSocketLoss(ws, { reconnect: 'backoff' });
        throw new RpcError('OFFLINE', 'socket offline');
      }
      this.enqueueFrame({ id, frame, isRpc });
      this.handleSocketLoss(ws, { reconnect: 'backoff' });
      return;
    }
    if (noQueue) throw new RpcError('OFFLINE', 'socket offline');
    this.enqueueFrame({ id, frame, isRpc });
  }

  /** Request/response via `reply_to`. Rejects with RpcError on `error` (or `OFFLINE` immediately when `noQueue: true`). */
  rpc(
    type: string,
    payload: Record<string, unknown>,
    opts: { session_id?: string; timeoutMs?: number; noQueue?: boolean; retryOnReconnect?: boolean } = {},
  ): Promise<Envelope> {
    if (opts.noQueue && (!this.ws || this.status !== 'online' || this.ws.readyState !== 1)) {
      return Promise.reject(new RpcError('OFFLINE', 'socket offline'));
    }
    const env = makeEnvelope(type, payload, { id: newId('req'), session_id: opts.session_id });
    const id = env.id;
    const frame = JSON.stringify(env);
    return new Promise<Envelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError('TIMEOUT', `${type} timed out`));
      }, opts.timeoutMs ?? this.opts.rpcTimeoutMs ?? 20_000);
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        sentOn: null,
        frame,
        retryOnReconnect: !!opts.retryOnReconnect,
        retried: false,
        noQueue: !!opts.noQueue,
      });
      try {
        this.dispatchFrame(id, frame, !!opts.noQueue, true);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new RpcError('OFFLINE', String(err)));
      }
    });
  }
}
