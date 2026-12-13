import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { z } from 'zod';
import { WS_CLOSE } from '@kesoku/protocol';
import type { RelayConfig } from '../config';
import type { DeviceAuth } from '../auth/device';
import { sessionTokenFromCookie } from '../auth/cookie';
import { originAllowsCookie, verifyClientAuth } from '../auth/wsAuth';
import { ConcurrencyLimiter, SlidingWindowLimiter, clientIp } from '../ratelimit';
import type { Logger } from '../log';
import { createGcpTokenProvider, type AccessTokenProvider } from './gcpToken';
import {
  buildVertexAudioFrame,
  buildVertexAudioStreamEndFrame,
  buildVertexSetupFrame,
  parseVertexServerMessage,
  vertexBidiUrl,
  type SttMode,
  type SttSampleRate,
} from './sttVertex';

const QUERY_SECRET_RE = /^(token|device_token|access_token|auth|key|api_key)$/i;
const BCP47_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;
const ASCII_CTRL_RE = /[\u0000-\u001f\u007f]/g;
const UPSTREAM_BACKPRESSURE_BYTES = 512 * 1024;
const RECENT_AUDIO_GRACE_WINDOW_MS = 1_000;
const MAX_BAD_FRAMES = 3;
const SERVICE_RESTART = 1012;
const TRY_AGAIN_LATER = 1013;
const POLICY_VIOLATION = 1008;
const INTERNAL_ERROR = 1011;

export type SttDoneReason = 'ended' | 'max_duration' | 'idle_timeout' | 'go_away' | 'upstream_closed';
export type SttErrorCode = 'BAD_REQUEST' | 'UNAVAILABLE' | 'UPSTREAM_ERROR' | 'RATE_LIMITED' | 'TOO_MANY_SESSIONS' | 'CAPACITY';

export type SttServerMessage =
  | { type: 'stt.ready'; mode: SttMode; max_duration_ms: number }
  | { type: 'stt.interim'; text: string; language?: string }
  | { type: 'stt.final'; text: string; mode: SttMode; language?: string }
  | { type: 'stt.done'; reason: SttDoneReason }
  | { type: 'stt.error'; code: SttErrorCode; message: string }
  | { type: 'pong' };

const SttControlSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('stt.end') }).strict(),
  z.object({ type: z.literal('stt.cancel') }).strict(),
  z.object({ type: z.literal('ping') }).strict(),
]);

export type SttUpstreamFactory = (
  url: string,
  accessToken: string,
  opts: { maxPayload: number; handshakeTimeout: number },
) => WebSocket;

export interface SttBridgeDeps {
  config: RelayConfig;
  auth: DeviceAuth;
  logger: Logger;
  /** Fail-closed guard: returns true once `engine.hello` has seeded the revocation set. */
  isRevocationsSynced: () => boolean;
  /** Override GCP OAuth2 token provider (for tests). */
  tokenProvider?: AccessTokenProvider;
  /** Override upstream Vertex WebSocket factory (for tests). */
  upstreamFactory?: SttUpstreamFactory;
}

class TokenBucket {
  private tokens: number;
  private lastMs: number;

  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number,
    nowMs = Date.now(),
  ) {
    this.tokens = burst;
    this.lastMs = nowMs;
  }

  consume(amount: number, nowMs = Date.now()): boolean {
    if (nowMs > this.lastMs) {
      const elapsedSec = (nowMs - this.lastMs) / 1000;
      this.tokens = Math.min(this.burst, this.tokens + elapsedSec * this.ratePerSec);
      this.lastMs = nowMs;
    }
    if (this.tokens < amount) return false;
    this.tokens -= amount;
    return true;
  }
}

interface ActiveSttSession {
  ws: WebSocket;
  deviceId: string;
  userKey: string;
  mode: SttMode;
  sampleRate: SttSampleRate;
  upstream: WebSocket | null;
  ready: boolean;
  ending: boolean;
  endingReason: SttDoneReason | null;
  pendingInterim: boolean;
  lastAudioForwardedAt: number;
  cleaned: boolean;
  badFrameCount: number;
  byteBucket: TokenBucket;
  frameBucket: TokenBucket;
  abortToken: AbortController;
  setupTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  maxDurationTimer?: NodeJS.Timeout;
  flushTimer?: NodeJS.Timeout;
  graceTimer?: NodeJS.Timeout;
  cleanup: (closeCode?: number, closeReason?: string) => void;
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  if (socket.writable) {
    socket.write(
      `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\n` +
        `X-Content-Type-Options: nosniff\r\n\r\n${text}`,
    );
  }
  socket.destroy();
}

function sendJson(ws: WebSocket, msg: SttServerMessage): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data as ArrayBuffer).toString('utf8');
}

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

function defaultUpstreamFactory(
  url: string,
  accessToken: string,
  opts: { maxPayload: number; handshakeTimeout: number },
): WebSocket {
  return new WebSocket(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    perMessageDeflate: false,
    maxPayload: opts.maxPayload,
    handshakeTimeout: opts.handshakeTimeout,
  });
}

/**
 * `/stt` streaming WebSocket proxy between authenticated Kesoku clients and Vertex AI
 * `gemini-transcribe-live-1` (`v1beta1` LlmBidiService MREP endpoint).
 */
export class SttBridge {
  private readonly config: RelayConfig;
  private readonly auth: DeviceAuth;
  private readonly log: Logger;
  private readonly isRevocationsSynced: () => boolean;
  private readonly tokenProvider: AccessTokenProvider;
  private readonly upstreamFactory: SttUpstreamFactory;
  private readonly wss: WebSocketServer;
  private readonly hsRate: SlidingWindowLimiter;
  private readonly hsConcurrent: ConcurrencyLimiter;
  private readonly userConcurrent: ConcurrencyLimiter;
  private readonly pendingClients = new Set<WebSocket>();
  private readonly activeSessions = new Set<ActiveSttSession>();
  private readonly startSchema: z.ZodType<
    {
      type: 'stt.start';
      device_token?: string;
      mode: SttMode;
      sample_rate: SttSampleRate;
      language_codes: string[];
      custom_vocabulary: string[];
    },
    z.ZodTypeDef,
    unknown
  >;
  private closed = false;

  constructor(deps: SttBridgeDeps) {
    this.config = deps.config;
    this.auth = deps.auth;
    this.log = deps.logger;
    this.isRevocationsSynced = deps.isRevocationsSynced;
    this.tokenProvider = deps.tokenProvider ?? createGcpTokenProvider({ cloudRun: deps.config.cloudRun });
    this.upstreamFactory = deps.upstreamFactory ?? defaultUpstreamFactory;
    const L = this.config.limits;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: L.sttMaxFrameBytes,
      perMessageDeflate: false,
    });
    this.hsRate = new SlidingWindowLimiter(L.sttUpgradesPerMinutePerIp, 60_000);
    this.hsConcurrent = new ConcurrencyLimiter(L.sttHandshakeConcurrentPerIp);
    this.userConcurrent = new ConcurrencyLimiter(L.sttMaxConcurrentPerUser);
    this.startSchema = z
      .object({
        type: z.literal('stt.start'),
        device_token: z.string().min(1).max(1024).optional(),
        mode: z.enum(['SMART', 'VERBATIM']).optional().default('SMART'),
        sample_rate: z.union([z.literal(16000), z.literal(8000)]).optional().default(16000),
        language_codes: z.array(z.string().regex(BCP47_RE)).max(5).optional().default([]),
        custom_vocabulary: z.array(z.string().max(L.sttMaxVocabTermChars)).max(L.sttMaxVocabTerms).optional().default([]),
      })
      .strict();
  }

  get activeCount(): number {
    return this.activeSessions.size;
  }

  get pendingCount(): number {
    return this.pendingClients.size;
  }

  /** Returns true when `/stt` handled (or rejected) the upgrade request. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? '/', 'http://relay.invalid');
    if (url.pathname !== '/stt') return false;

    for (const key of url.searchParams.keys()) {
      if (QUERY_SECRET_RE.test(key)) {
        rejectUpgrade(socket, 400, 'Bad Request');
        return true;
      }
    }

    if (this.closed || !this.config.stt.enabled || !this.config.stt.project) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return true;
    }

    const L = this.config.limits;
    if (this.pendingClients.size >= L.sttMaxPendingGlobal || this.activeSessions.size >= L.sttMaxGlobalSessions) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return true;
    }

    const ip = clientIp(req.headers['x-forwarded-for'], req.socket.remoteAddress, this.config.trustProxy);
    if (!this.hsRate.hit(ip) || !this.hsConcurrent.acquire(ip)) {
      rejectUpgrade(socket, 429, 'Too Many Requests');
      return true;
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.hsConcurrent.release(ip);
    };
    socket.once('close', release);

    const cookieToken = originAllowsCookie(req, this.config) ? sessionTokenFromCookie(req.headers.cookie) : undefined;
    const deviceParam = url.searchParams.get('device') || undefined;
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onClient(ws, { cookieToken, deviceParam, release }));
    return true;
  }

  /** Immediately close active `/stt` sessions belonging to any revoked device ID. */
  revokeDevices(ids: string[]): void {
    if (!ids.length) return;
    const set = new Set(ids);
    for (const s of [...this.activeSessions]) {
      if (set.has(s.deviceId)) {
        this.log.info('stt session revoked', { device_id: s.deviceId });
        s.cleanup(WS_CLOSE.REVOKED, 'revoked');
      }
    }
  }

  close(code: number = WS_CLOSE.GOING_AWAY, reason = 'going away'): void {
    if (this.closed) return;
    this.closed = true;
    for (const ws of [...this.pendingClients]) {
      ws.close(code, reason);
    }
    this.pendingClients.clear();
    for (const s of [...this.activeSessions]) {
      s.cleanup(code, reason);
    }
    const t = setTimeout(() => {
      for (const ws of this.wss.clients) ws.terminate();
    }, 500);
    t.unref();
    this.wss.close();
  }

  shutdown(): void {
    this.close(SERVICE_RESTART, 'restarting');
  }

  private sanitizeVocabulary(raw: string[]): { ok: true; terms: string[] } | { ok: false } {
    const seen = new Set<string>();
    const terms: string[] = [];
    let totalBytes = 0;
    const maxBytes = this.config.limits.sttMaxVocabTotalBytes;
    const maxChars = this.config.limits.sttMaxVocabTermChars;
    for (const entry of raw) {
      const cleaned = entry.replace(ASCII_CTRL_RE, '').trim();
      if (!cleaned || cleaned.length > maxChars || seen.has(cleaned)) continue;
      const bytes = Buffer.byteLength(cleaned, 'utf8');
      if (totalBytes + bytes > maxBytes) return { ok: false };
      seen.add(cleaned);
      terms.push(cleaned);
      totalBytes += bytes;
    }
    return { ok: true, terms };
  }

  private onClient(ws: WebSocket, ctx: { cookieToken?: string; deviceParam?: string; release: () => void }): void {
    this.pendingClients.add(ws);
    let session: ActiveSttSession | null = null;

    const authTimer = setTimeout(() => {
      if (!session && ws.readyState === WebSocket.OPEN) {
        ws.close(WS_CLOSE.UNAUTHORIZED, 'auth timeout');
      }
    }, this.config.limits.authHelloTimeoutMs);

    const releasePending = () => {
      clearTimeout(authTimer);
      ctx.release();
      this.pendingClients.delete(ws);
    };

    ws.on('message', (data, isBinary) => {
      if (session) {
        this.onSessionFrame(session, data, isBinary);
        return;
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      releasePending();
      session = this.handleStartFrame(ws, data, isBinary, ctx);
    });

    ws.on('error', (err) => {
      this.log.warn('stt client error', { error: err.message });
    });

    ws.on('close', () => {
      releasePending();
      if (session) session.cleanup();
    });
  }

  private handleStartFrame(
    ws: WebSocket,
    data: RawData,
    isBinary: boolean,
    ctx: { cookieToken?: string; deviceParam?: string },
  ): ActiveSttSession | null {
    if (isBinary) {
      ws.close(WS_CLOSE.UNAUTHORIZED, 'auth required');
      return null;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawToString(data));
    } catch {
      sendJson(ws, { type: 'stt.error', code: 'BAD_REQUEST', message: 'Invalid start frame' });
      ws.close(POLICY_VIOLATION, 'invalid start');
      return null;
    }
    const parsed = this.startSchema.safeParse(parsedJson);
    if (!parsed.success) {
      sendJson(ws, { type: 'stt.error', code: 'BAD_REQUEST', message: 'Invalid start frame' });
      ws.close(POLICY_VIOLATION, 'invalid start');
      return null;
    }

    const start = parsed.data;
    const vocabRes = this.sanitizeVocabulary(start.custom_vocabulary);
    if (!vocabRes.ok) {
      sendJson(ws, { type: 'stt.error', code: 'BAD_REQUEST', message: 'Vocabulary limit exceeded' });
      ws.close(POLICY_VIOLATION, 'vocab limit');
      return null;
    }

    const authRes = verifyClientAuth(this.auth, this.config, {
      payloadToken: start.device_token,
      cookieToken: ctx.cookieToken,
      deviceParam: ctx.deviceParam,
    });
    if (!authRes.ok) {
      ws.close(authRes.closeCode, authRes.reason);
      return null;
    }

    // Fail closed until `engine.hello` has seeded the revocation set after relay startup.
    if (!this.isRevocationsSynced()) {
      sendJson(ws, { type: 'stt.error', code: 'UNAVAILABLE', message: 'Voice dictation is temporarily unavailable' });
      ws.close(TRY_AGAIN_LATER, 'unavailable');
      return null;
    }

    const L = this.config.limits;
    const claims = authRes.claims;
    const userKey = claims.email ? `email:${claims.email}` : `dev:${claims.device_id}`;

    if (this.activeSessions.size >= L.sttMaxGlobalSessions) {
      sendJson(ws, { type: 'stt.error', code: 'CAPACITY', message: 'Voice dictation service is busy' });
      ws.close(TRY_AGAIN_LATER, 'capacity');
      return null;
    }
    if (!this.userConcurrent.acquire(userKey)) {
      sendJson(ws, { type: 'stt.error', code: 'TOO_MANY_SESSIONS', message: 'Too many active voice dictation sessions' });
      ws.close(WS_CLOSE.RATE_LIMITED, 'too many sessions');
      return null;
    }

    const session: ActiveSttSession = {
      ws,
      deviceId: claims.device_id,
      userKey,
      mode: start.mode,
      sampleRate: start.sample_rate,
      upstream: null,
      ready: false,
      ending: false,
      endingReason: null,
      pendingInterim: false,
      lastAudioForwardedAt: 0,
      cleaned: false,
      badFrameCount: 0,
      byteBucket: new TokenBucket(L.sttMaxAudioBytesPerSec, L.sttMaxAudioBytesPerSec * 2),
      frameBucket: new TokenBucket(L.sttMaxAudioFramesPerSec, L.sttMaxAudioFramesPerSec * 2),
      abortToken: new AbortController(),
      cleanup: () => undefined,
    };

    session.cleanup = (closeCode?: number, closeReason?: string) => {
      if (session.cleaned) return;
      session.cleaned = true;
      session.abortToken.abort();
      if (session.setupTimer) clearTimeout(session.setupTimer);
      if (session.idleTimer) clearTimeout(session.idleTimer);
      if (session.maxDurationTimer) clearTimeout(session.maxDurationTimer);
      if (session.flushTimer) clearTimeout(session.flushTimer);
      if (session.graceTimer) clearTimeout(session.graceTimer);
      session.setupTimer = undefined;
      session.idleTimer = undefined;
      session.maxDurationTimer = undefined;
      session.flushTimer = undefined;
      session.graceTimer = undefined;

      this.activeSessions.delete(session);
      this.userConcurrent.release(session.userKey);

      const up = session.upstream;
      session.upstream = null;
      if (up) {
        try {
          if (up.readyState === WebSocket.OPEN) {
            up.close(WS_CLOSE.NORMAL, 'done');
            const kill = setTimeout(() => {
              if (up.readyState !== WebSocket.CLOSED) up.terminate();
            }, 300);
            kill.unref();
          } else if (up.readyState !== WebSocket.CLOSED) {
            up.terminate();
          }
        } catch {
          /* closing */
        }
      }

      if (closeCode !== undefined && ws.readyState === WebSocket.OPEN) {
        ws.close(closeCode, closeReason ?? '');
      }
    };

    this.activeSessions.add(session);
    void this.connectUpstream(session, start.language_codes, vocabRes.terms);
    return session;
  }

  private async connectUpstream(session: ActiveSttSession, languageCodes: string[], customVocabulary: string[]): Promise<void> {
    const L = this.config.limits;
    const project = this.config.stt.project;
    if (!project) {
      sendJson(session.ws, { type: 'stt.error', code: 'UNAVAILABLE', message: 'Voice dictation is temporarily unavailable' });
      session.cleanup(TRY_AGAIN_LATER, 'unavailable');
      return;
    }

    session.setupTimer = setTimeout(() => {
      if (!session.ready && !session.cleaned) {
        this.log.warn('stt upstream setup timeout', { device_id: session.deviceId });
        sendJson(session.ws, { type: 'stt.error', code: 'UPSTREAM_ERROR', message: 'Voice dictation connection timed out' });
        session.cleanup(INTERNAL_ERROR, 'setup timeout');
      }
    }, L.sttSetupTimeoutMs);

    let accessToken: string;
    try {
      accessToken = await this.tokenProvider(session.abortToken.signal);
    } catch {
      if (session.cleaned) return;
      this.log.warn('stt token acquisition failed', { device_id: session.deviceId });
      sendJson(session.ws, { type: 'stt.error', code: 'UNAVAILABLE', message: 'Voice dictation is temporarily unavailable' });
      session.cleanup(TRY_AGAIN_LATER, 'auth unavailable');
      return;
    }

    if (session.cleaned) return;

    let upstream: WebSocket;
    try {
      const url = vertexBidiUrl(this.config.stt.location);
      upstream = this.upstreamFactory(url, accessToken, {
        maxPayload: L.sttUpstreamMaxPayloadBytes,
        handshakeTimeout: L.sttSetupTimeoutMs,
      });
    } catch {
      if (session.cleaned) return;
      this.log.warn('stt upstream creation failed', { device_id: session.deviceId });
      sendJson(session.ws, { type: 'stt.error', code: 'UPSTREAM_ERROR', message: 'Voice dictation service unavailable' });
      session.cleanup(INTERNAL_ERROR, 'upstream error');
      return;
    }

    session.upstream = upstream;

    upstream.on('open', () => {
      if (session.cleaned) {
        upstream.terminate();
        return;
      }
      const setupFrame = buildVertexSetupFrame({
        project,
        location: this.config.stt.location,
        model: this.config.stt.model,
        mode: session.mode,
        languageCodes,
        customVocabulary,
      });
      upstream.send(setupFrame);
    });

    upstream.on('message', (raw) => {
      if (session.cleaned) return;
      const events = parseVertexServerMessage(raw);
      for (const ev of events) {
        if (session.cleaned) return;
        switch (ev.kind) {
          case 'setup_complete': {
            if (session.ready) break;
            session.ready = true;
            if (session.setupTimer) {
              clearTimeout(session.setupTimer);
              session.setupTimer = undefined;
            }
            sendJson(session.ws, { type: 'stt.ready', mode: session.mode, max_duration_ms: L.sttMaxDurationMs });
            this.resetIdleTimer(session);
            session.maxDurationTimer = setTimeout(() => {
              this.beginEnding(session, 'max_duration');
            }, L.sttMaxDurationMs);
            break;
          }
          case 'activity_start': {
            session.pendingInterim = true;
            if (session.ending && session.graceTimer) {
              clearTimeout(session.graceTimer);
              session.graceTimer = undefined;
            }
            break;
          }
          case 'interim': {
            session.pendingInterim = true;
            if (session.ending && session.graceTimer) {
              clearTimeout(session.graceTimer);
              session.graceTimer = undefined;
            }
            sendJson(session.ws, {
              type: 'stt.interim',
              text: ev.text,
              ...(ev.language ? { language: ev.language } : {}),
            });
            break;
          }
          case 'final': {
            session.pendingInterim = false;
            sendJson(session.ws, {
              type: 'stt.final',
              text: ev.text,
              mode: session.mode,
              ...(ev.language ? { language: ev.language } : {}),
            });
            if (session.ending) {
              this.finishDone(session, session.endingReason ?? 'ended');
            }
            break;
          }
          case 'go_away': {
            this.beginEnding(session, 'go_away');
            break;
          }
          default:
            break;
        }
      }
    });

    upstream.on('error', () => {
      if (session.cleaned) return;
      this.log.warn('stt upstream error', { device_id: session.deviceId, ready: session.ready });
      if (session.ending) {
        this.finishDone(session, session.endingReason ?? 'ended');
        return;
      }
      sendJson(session.ws, { type: 'stt.error', code: 'UPSTREAM_ERROR', message: 'Voice dictation connection interrupted' });
      session.cleanup(INTERNAL_ERROR, 'upstream error');
    });

    upstream.on('close', (code) => {
      if (session.cleaned) return;
      this.log.info('stt upstream closed', { device_id: session.deviceId, close_code: code, ready: session.ready });
      if (session.ending) {
        this.finishDone(session, session.endingReason ?? 'ended');
        return;
      }
      if (!session.ready) {
        sendJson(session.ws, { type: 'stt.error', code: 'UPSTREAM_ERROR', message: 'Voice dictation service unavailable' });
        session.cleanup(INTERNAL_ERROR, 'upstream closed');
        return;
      }
      if (code === WS_CLOSE.NORMAL) {
        this.finishDone(session, 'upstream_closed');
      } else {
        sendJson(session.ws, { type: 'stt.error', code: 'UPSTREAM_ERROR', message: 'Voice dictation connection interrupted' });
        session.cleanup(INTERNAL_ERROR, 'upstream error');
      }
    });
  }

  private resetIdleTimer(session: ActiveSttSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (session.ending || session.cleaned) return;
    session.idleTimer = setTimeout(() => {
      if (session.cleaned || session.ending) return;
      if (session.pendingInterim) {
        this.beginEnding(session, 'idle_timeout');
      } else {
        this.finishDone(session, 'idle_timeout');
      }
    }, this.config.limits.sttIdleTimeoutMs);
  }

  private beginEnding(session: ActiveSttSession, reason: SttDoneReason): void {
    if (session.cleaned || session.ending) return;
    session.ending = true;
    session.endingReason = reason;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    if (session.maxDurationTimer) {
      clearTimeout(session.maxDurationTimer);
      session.maxDurationTimer = undefined;
    }
    if (!session.ready || !session.upstream || session.upstream.readyState !== WebSocket.OPEN) {
      this.finishDone(session, reason);
      return;
    }

    session.upstream.send(buildVertexAudioStreamEndFrame());
    const L = this.config.limits;
    session.flushTimer = setTimeout(() => {
      this.finishDone(session, reason);
    }, L.sttFlushTimeoutMs);

    if (!session.pendingInterim) {
      // Account for Vertex VAD reaction latency (~300ms+ in live trace) when audio was just forwarded
      // (e.g. short utterance or finish-before-ready prebuffer burst), while keeping fast 300ms grace when idle.
      const recentAudioRemainMs =
        session.lastAudioForwardedAt > 0
          ? session.lastAudioForwardedAt + RECENT_AUDIO_GRACE_WINDOW_MS - Date.now()
          : 0;
      const graceMs = Math.min(L.sttFlushTimeoutMs, Math.max(L.sttGraceFlushMs, recentAudioRemainMs));
      session.graceTimer = setTimeout(() => {
        this.finishDone(session, reason);
      }, graceMs);
    }
  }

  private finishDone(session: ActiveSttSession, reason: SttDoneReason): void {
    if (session.cleaned) return;
    sendJson(session.ws, { type: 'stt.done', reason });
    session.cleanup(WS_CLOSE.NORMAL, reason);
  }

  private recordBadFrame(session: ActiveSttSession, message = 'Invalid frame'): void {
    sendJson(session.ws, { type: 'stt.error', code: 'BAD_REQUEST', message });
    session.badFrameCount += 1;
    if (session.badFrameCount >= MAX_BAD_FRAMES) {
      session.cleanup(POLICY_VIOLATION, 'too many invalid frames');
    }
  }

  private onSessionFrame(session: ActiveSttSession, data: RawData, isBinary: boolean): void {
    if (session.cleaned) return;
    const L = this.config.limits;

    if (isBinary) {
      if (!session.ready) {
        this.recordBadFrame(session, 'Session not ready');
        return;
      }
      if (session.ending) return; // Ignore late in-flight audio frames during graceful flush.
      const buf = rawToBuffer(data);
      if (buf.length === 0 || buf.length > L.sttMaxFrameBytes || buf.length % 2 !== 0) {
        this.recordBadFrame(session, 'Invalid audio frame');
        return;
      }
      if (!session.byteBucket.consume(buf.length) || !session.frameBucket.consume(1)) {
        sendJson(session.ws, { type: 'stt.error', code: 'RATE_LIMITED', message: 'Audio rate limit exceeded' });
        session.cleanup(WS_CLOSE.RATE_LIMITED, 'rate limited');
        return;
      }
      const up = session.upstream;
      if (!up || up.readyState !== WebSocket.OPEN) return;
      if (up.bufferedAmount > UPSTREAM_BACKPRESSURE_BYTES) {
        sendJson(session.ws, { type: 'stt.error', code: 'RATE_LIMITED', message: 'Upstream audio buffer exceeded' });
        session.cleanup(WS_CLOSE.RATE_LIMITED, 'backpressure');
        return;
      }
      this.resetIdleTimer(session);
      session.lastAudioForwardedAt = Date.now();
      up.send(buildVertexAudioFrame(session.sampleRate, buf));
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawToString(data));
    } catch {
      this.recordBadFrame(session);
      return;
    }
    const parsed = SttControlSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.recordBadFrame(session);
      return;
    }
    switch (parsed.data.type) {
      case 'stt.end':
        this.beginEnding(session, 'ended');
        return;
      case 'stt.cancel':
        session.cleanup(WS_CLOSE.NORMAL, 'cancelled');
        return;
      case 'ping':
        // Keepalive does not reset idleTimer so silent sessions cannot hold Vertex open.
        sendJson(session.ws, { type: 'pong' });
        return;
    }
  }
}
