import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';
import { WS_CLOSE, makeEnvelope } from '@kesoku/protocol';
import { ConfigError, loadConfig } from '../src/config';
import { DeviceAuth } from '../src/auth/device';
import { originAllowsCookie, verifyClientAuth } from '../src/auth/wsAuth';
import { createGcpTokenProvider } from '../src/stt/gcpToken';
import {
  buildVertexAudioFrame,
  buildVertexAudioStreamEndFrame,
  buildVertexSetupFrame,
  parseVertexServerMessage,
  vertexBidiUrl,
} from '../src/stt/sttVertex';
import { ENGINE_TOKEN, HMAC_KEY, Peer, makeConfig, openEngine, sleep, startRelay, type Harness } from './helpers';

interface MockVertexServer {
  wss: WebSocketServer;
  url: string;
  connections: Array<{
    ws: WebSocket;
    req: IncomingMessage;
    received: unknown[];
    sendBinaryJson(obj: unknown): void;
  }>;
  lastUrlRequested: string[];
  lastTokens: string[];
  close(): Promise<void>;
}

async function startMockVertex(onConn?: (conn: MockVertexServer['connections'][number]) => void): Promise<MockVertexServer> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address() as AddressInfo;
  const connections: MockVertexServer['connections'] = [];
  const lastUrlRequested: string[] = [];
  const lastTokens: string[] = [];

  wss.on('connection', (ws, req) => {
    const conn: MockVertexServer['connections'][number] = {
      ws,
      req,
      received: [],
      sendBinaryJson(obj: unknown) {
        if (ws.readyState === WebSocket.OPEN) {
          // Vertex AI sends JSON payloads inside binary WS frames.
          ws.send(Buffer.from(JSON.stringify(obj), 'utf8'), { binary: true });
        }
      },
    };
    connections.push(conn);
    ws.on('message', (data) => {
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      try {
        conn.received.push(JSON.parse(text));
      } catch {
        conn.received.push(text);
      }
    });
    onConn?.(conn);
  });

  return {
    wss,
    url: `ws://127.0.0.1:${addr.port}`,
    connections,
    lastUrlRequested,
    lastTokens,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of connections) c.ws.terminate();
        wss.close(() => resolve());
      }),
  };
}

function mockUpstreamFactory(mock: MockVertexServer) {
  return (url: string, accessToken: string, opts: { maxPayload: number; handshakeTimeout: number }) => {
    mock.lastUrlRequested.push(url);
    mock.lastTokens.push(accessToken);
    return new WebSocket(mock.url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      perMessageDeflate: false,
      maxPayload: opts.maxPayload,
      handshakeTimeout: opts.handshakeTimeout,
    });
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function setupSttHarness(
  over: Parameters<typeof makeConfig>[0] = {},
  limits: Parameters<typeof makeConfig>[1] = {},
  onVertexConn?: (conn: MockVertexServer['connections'][number]) => void,
  tokenProvider?: () => Promise<string>,
): Promise<{ h: Harness; vertex: MockVertexServer; tokenCalls: () => number }> {
  const vertex = await startMockVertex(onVertexConn);
  cleanups.push(() => vertex.close());
  let calls = 0;
  const tp = tokenProvider
    ? async () => {
        calls += 1;
        return tokenProvider();
      }
    : async () => {
        calls += 1;
        return 'mock-gcp-token';
      };

  const cfg = makeConfig(
    {
      stt: { enabled: true, project: 'demo-project', location: 'us', model: 'gemini-transcribe-live-1' },
      ...over,
    },
    limits,
  );
  const h = await startRelay(cfg, {
    sttTokenProvider: tp,
    sttUpstreamFactory: mockUpstreamFactory(vertex),
  });
  cleanups.push(() => h.stop());
  return { h, vertex, tokenCalls: () => calls };
}

function autoSetupReady(conn: MockVertexServer['connections'][number]) {
  conn.ws.once('message', () => {
    conn.sendBinaryJson({ setupComplete: { sessionId: 'sess-demo-1' } });
  });
}

describe('STT config & Vertex wire protocol helpers', () => {
  it('enables STT only when VERTEX_STT_PROJECT is explicitly set (never falls back to FIREBASE_PROJECT_ID)', () => {
    const base = { ENGINE_TOKEN, DEVICE_HMAC_KEY: HMAC_KEY, FIREBASE_PROJECT_ID: 'demo-project' };
    const off = loadConfig(base);
    expect(off.stt.enabled).toBe(false);
    expect(off.stt.project).toBeUndefined();

    const on = loadConfig({ ...base, VERTEX_STT_PROJECT: 'demo-project', VERTEX_STT_LOCATION: 'eu' });
    expect(on.stt.enabled).toBe(true);
    expect(on.stt.project).toBe('demo-project');
    expect(on.stt.location).toBe('eu');
    expect(on.stt.model).toBe('gemini-transcribe-live-1');

    const disabled = loadConfig({ ...base, VERTEX_STT_PROJECT: 'demo-project', STT_DISABLED: '1' });
    expect(disabled.stt.enabled).toBe(false);
  });

  it('rejects unsupported locations (only us and eu MREP allowed) and invalid project IDs', () => {
    const base = { ENGINE_TOKEN, DEVICE_HMAC_KEY: HMAC_KEY, VERTEX_STT_PROJECT: 'demo-project' };
    expect(() => loadConfig({ ...base, VERTEX_STT_LOCATION: 'us-central1' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, VERTEX_STT_LOCATION: 'global' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, VERTEX_STT_PROJECT: 'INVALID_PROJECT' })).toThrow(ConfigError);
  });

  it('builds exact MREP URLs, setup, audio, and audioStreamEnd frames and parses binary server messages', () => {
    expect(vertexBidiUrl('us')).toBe(
      'wss://aiplatform.us.rep.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent',
    );
    expect(vertexBidiUrl('eu')).toBe(
      'wss://aiplatform.eu.rep.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent',
    );
    expect(() => vertexBidiUrl('global' as 'us')).toThrow();

    const setup = JSON.parse(
      buildVertexSetupFrame({
        project: 'demo-project',
        location: 'us',
        model: 'gemini-transcribe-live-1',
        mode: 'SMART',
        languageCodes: ['zh-CN', 'en-US'],
        customVocabulary: ['Kesoku'],
      }),
    );
    expect(setup).toEqual({
      setup: {
        model: 'projects/demo-project/locations/us/publishers/google/models/gemini-transcribe-live-1',
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: {
          mode: 'SMART',
          languageCodes: ['zh-CN', 'en-US'],
          customVocabulary: ['Kesoku'],
        },
      },
    });
    expect(setup.setup.inputAudioTranscription.sourceText).toBeUndefined();

    const pcm = Buffer.from([1, 2, 3, 4]);
    expect(JSON.parse(buildVertexAudioFrame(16000, pcm))).toEqual({
      realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: pcm.toString('base64') } },
    });
    expect(JSON.parse(buildVertexAudioStreamEndFrame())).toEqual({
      realtimeInput: { audioStreamEnd: true },
    });

    // Unset text in inputTranscription -> ""
    const cleared = parseVertexServerMessage(Buffer.from(JSON.stringify({ serverContent: { inputTranscription: {} } })));
    expect(cleared).toEqual([{ kind: 'final', text: '' }]);
  });
});

describe('wsAuth shared auth parity', () => {
  it('enforces CSWSH cookie origin rules and allowlist / revocation checks', () => {
    const cfg = {
      publicOrigin: 'https://relay.example.com',
      corsOrigins: ['capacitor://localhost'],
      allowedEmails: ['owner@example.com'],
      firebaseWeb: { apiKey: 'k', authDomain: 'demo.firebaseapp.com', projectId: 'demo-project' },
    };
    const mkReq = (origin?: string, host = 'relay.example.com') =>
      ({ headers: { ...(origin ? { origin } : {}), host } }) as unknown as IncomingMessage;

    expect(originAllowsCookie(mkReq(undefined), cfg)).toBe(true);
    expect(originAllowsCookie(mkReq('https://relay.example.com'), cfg)).toBe(true);
    expect(originAllowsCookie(mkReq('capacitor://localhost'), cfg)).toBe(true);
    expect(originAllowsCookie(mkReq('https://evil.example'), cfg)).toBe(false);

    const auth = new DeviceAuth(HMAC_KEY);
    const pairTok = auth.issue('pair');
    const googleOk = auth.issue('google', undefined, undefined, 'owner@example.com');
    const googleDenied = auth.issue('google', undefined, undefined, 'other@example.com');

    expect(verifyClientAuth(auth, cfg, { cookieToken: pairTok.token })).toEqual({
      ok: false,
      closeCode: WS_CLOSE.FORBIDDEN,
      reason: 'forbidden',
    });
    expect(verifyClientAuth(auth, cfg, { cookieToken: googleDenied.token })).toEqual({
      ok: false,
      closeCode: WS_CLOSE.FORBIDDEN,
      reason: 'forbidden',
    });
    expect(verifyClientAuth(auth, cfg, { cookieToken: googleOk.token }).ok).toBe(true);
    expect(verifyClientAuth(auth, cfg, { payloadToken: pairTok.token }).ok).toBe(true);

    auth.revoke([pairTok.claims.device_id]);
    expect(verifyClientAuth(auth, cfg, { payloadToken: pairTok.token })).toEqual({
      ok: false,
      closeCode: WS_CLOSE.REVOKED,
      reason: 'revoked',
    });
  });
});

describe('gcpToken zero-dep provider', () => {
  it('caches metadata tokens with expiry margin and deduplicates concurrent fetches', async () => {
    let nowMs = 1_000_000;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toContain('metadata.google.internal');
      expect((init?.headers as Record<string, string>)['Metadata-Flavor']).toBe('Google');
      await sleep(10);
      return new Response(JSON.stringify({ access_token: `tok-${fetchMock.mock.calls.length}`, expires_in: 120 }), {
        status: 200,
      });
    });

    const provider = createGcpTokenProvider({ cloudRun: true, fetchImpl: fetchMock as unknown as typeof fetch, now: () => nowMs });
    const [a, b] = await Promise.all([provider(), provider()]);
    expect(a).toBe('tok-1');
    expect(b).toBe('tok-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Still valid inside margin
    nowMs += 30_000;
    expect(await provider()).toBe('tok-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Past 60s expiry margin -> refreshes
    nowMs += 40_000;
    expect(await provider()).toBe('tok-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('Relay /stt WebSocket proxy', () => {
  it('returns 404 JSON on plain HTTP GET /stt and rejects query-string tokens with HTTP 400', async () => {
    const { h } = await setupSttHarness({}, {}, autoSetupReady);
    const httpRes = await fetch(`${h.base}/stt`);
    expect(httpRes.status).toBe(404);
    expect(await httpRes.json()).toEqual({ error: 'NOT_FOUND' });

    for (const q of ['token=abc', 'device_token=abc', 'api_key=abc']) {
      const peer = new Peer(new WebSocket(`${h.wsBase}/stt?${q}`));
      await expect(peer.opened).rejects.toThrow('HTTP 400');
    }
  });

  it('fails closed with UNAVAILABLE until engine.hello syncs revocations, then enforces revocations (M3)', async () => {
    const { h, tokenCalls } = await setupSttHarness({}, {}, autoSetupReady);
    const pair = h.relay.auth.issue('pair');

    // Before engine connects -> fail closed without calling GCP token provider
    const p1 = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await p1.opened;
    p1.send({ type: 'stt.start', device_token: pair.token });
    const err = await p1.next('stt.error');
    expect(err.code).toBe('UNAVAILABLE');
    const c1 = await p1.closed;
    expect(c1.code).toBe(1013);
    expect(tokenCalls()).toBe(0);

    // Engine connects and revokes a different device -> revocationsSynced becomes true
    const revoked = h.relay.auth.issue('pair');
    const eng = await openEngine(h, { boot_id: 1, conn_seq: 1, revoked_device_ids: [revoked.claims.device_id] });

    // Revoked device rejected with 4410 (zero token calls)
    const pRevoked = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await pRevoked.opened;
    pRevoked.send({ type: 'stt.start', device_token: revoked.token });
    expect((await pRevoked.closed).code).toBe(WS_CLOSE.REVOKED);
    expect(tokenCalls()).toBe(0);

    // Valid device succeeds
    const p2 = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await p2.opened;
    p2.send({ type: 'stt.start', device_token: pair.token });
    const ready = await p2.next('stt.ready');
    expect(ready.mode).toBe('SMART');
    expect(tokenCalls()).toBe(1);

    // Live mid-session revocation immediately closes /stt with 4410
    eng.peer.send(makeEnvelope('device.revoked', { device_ids: [pair.claims.device_id] }));
    const c2 = await p2.closed;
    expect(c2.code).toBe(WS_CLOSE.REVOKED);
    eng.peer.close();
  });

  it('enforces CSWSH cross-origin cookie rejection and Google Sign-In allowlist parity (4403)', async () => {
    const { h } = await setupSttHarness(
      {
        publicOrigin: 'https://relay.example.com',
        allowedEmails: ['owner@example.com'],
        firebaseWeb: { apiKey: 'k', authDomain: 'demo.firebaseapp.com', projectId: 'demo-project' },
      },
      {},
      autoSetupReady,
    );
    const eng = await openEngine(h);

    const googleOk = h.relay.auth.issue('google', undefined, undefined, 'owner@example.com');
    const googleBad = h.relay.auth.issue('google', undefined, undefined, 'intruder@example.com');
    const pairTok = h.relay.auth.issue('pair');

    // Cross-origin browser cookie -> ignored -> 4401
    const evil = new Peer(
      new WebSocket(`${h.wsBase}/stt`, {
        headers: { Origin: 'https://evil.example', Cookie: `__Host-kesoku_session=${googleOk.token}` },
      }),
    );
    await evil.opened;
    evil.send({ type: 'stt.start' });
    expect((await evil.closed).code).toBe(WS_CLOSE.UNAUTHORIZED);

    // Same-origin pair cookie when Google Sign-In required -> 4403
    const pairCookie = new Peer(
      new WebSocket(`${h.wsBase}/stt`, {
        headers: { Origin: 'https://relay.example.com', Cookie: `__Host-kesoku_session=${pairTok.token}` },
      }),
    );
    await pairCookie.opened;
    pairCookie.send({ type: 'stt.start' });
    expect((await pairCookie.closed).code).toBe(WS_CLOSE.FORBIDDEN);

    // Non-allowlisted email cookie -> 4403
    const badEmail = new Peer(
      new WebSocket(`${h.wsBase}/stt`, {
        headers: { Origin: 'https://relay.example.com', Cookie: `__Host-kesoku_session=${googleBad.token}` },
      }),
    );
    await badEmail.opened;
    badEmail.send({ type: 'stt.start' });
    expect((await badEmail.closed).code).toBe(WS_CLOSE.FORBIDDEN);

    // Allowlisted Google cookie -> stt.ready
    const okPeer = new Peer(
      new WebSocket(`${h.wsBase}/stt`, {
        headers: { Origin: 'https://relay.example.com', Cookie: `__Host-kesoku_session=${googleOk.token}` },
      }),
    );
    await okPeer.opened;
    okPeer.send({ type: 'stt.start' });
    expect((await okPeer.next('stt.ready')).mode).toBe('SMART');
    okPeer.close();
    eng.peer.close();
  });

  it('replays live-observed Vertex SMART trace (M1a): binary JSON frames, stale turnComplete ignored, final flushed on stt.end', async () => {
    const { h, vertex } = await setupSttHarness({}, { sttFlushTimeoutMs: 1500, sttGraceFlushMs: 100 }, (conn) => {
      conn.ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.setup) {
          conn.sendBinaryJson({ setupComplete: { sessionId: 'live-trace-1' } });
        } else if (msg.realtimeInput?.audio) {
          if (conn.received.filter((r: any) => r.realtimeInput?.audio).length === 1) {
            // Turn 1 observed order: ACTIVITY_START -> interim -> inputTranscription -> generationComplete -> ACTIVITY_END
            conn.sendBinaryJson({ voiceActivity: { type: 'ACTIVITY_START', audioOffset: '0.360s' } });
            conn.sendBinaryJson({ serverContent: { interimInputTranscription: { text: 'Hello' } } });
            conn.sendBinaryJson({ serverContent: { inputTranscription: { text: 'Hello world.' } } });
            conn.sendBinaryJson({ serverContent: { generationComplete: true } });
            conn.sendBinaryJson({ voiceActivity: { type: 'ACTIVITY_END', audioOffset: '2.880s' } });
            // Turn 2 starts and leaves an interim pending
            conn.sendBinaryJson({ voiceActivity: { type: 'ACTIVITY_START', audioOffset: '4.040s' } });
            conn.sendBinaryJson({ serverContent: { interimInputTranscription: { text: ' How are' } } });
          }
        } else if (msg.realtimeInput?.audioStreamEnd) {
          // Stale turnComplete/generationComplete arrives BEFORE final inputTranscription — must NOT close early!
          conn.sendBinaryJson({ serverContent: { turnComplete: true } });
          conn.sendBinaryJson({ serverContent: { interimInputTranscription: { text: ' How are you' } } });
          setTimeout(() => {
            conn.sendBinaryJson({ serverContent: { inputTranscription: { text: 'Hello world. How are you?' } } });
            conn.sendBinaryJson({ serverContent: { generationComplete: true } });
            conn.sendBinaryJson({ voiceActivity: { type: 'ACTIVITY_END', audioOffset: '5.500s' } });
          }, 40);
        }
      });
    });

    const eng = await openEngine(h);
    const { token } = h.relay.auth.issue('pair');
    const p = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await p.opened;
    p.send({ type: 'stt.start', device_token: token, mode: 'SMART', custom_vocabulary: ['Kesoku', '  Kesoku\u0000 '] });
    const ready = await p.next('stt.ready');
    expect(ready.mode).toBe('SMART');
    expect(vertex.lastUrlRequested[0]).toBe(
      'wss://aiplatform.us.rep.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent',
    );

    // Send binary PCM chunk
    const pcm = Buffer.alloc(3200, 0x11);
    p.send(pcm);

    expect((await p.next('stt.interim')).text).toBe('Hello');
    expect((await p.next('stt.final')).text).toBe('Hello world.');
    expect((await p.next('stt.interim')).text).toBe(' How are');

    // End dictation -> relay sends audioStreamEnd, ignores stale turnComplete, emits late interim + final + done
    p.send({ type: 'stt.end' });
    expect((await p.next('stt.interim')).text).toBe(' How are you');
    const final2 = await p.next('stt.final');
    expect(final2.text).toBe('Hello world. How are you?');
    expect(final2.mode).toBe('SMART');
    const done = await p.next('stt.done');
    expect(done.reason).toBe('ended');
    expect((await p.closed).code).toBe(WS_CLOSE.NORMAL);

    // Verify setup customVocabulary was sanitized & deduplicated
    const setupMsg = vertex.connections[0]!.received[0] as any;
    expect(setupMsg.setup.inputAudioTranscription.customVocabulary).toEqual(['Kesoku']);
    eng.peer.close();
  });

  it('routes go_away and max_duration through the same graceful audioStreamEnd flush path (M1c)', async () => {
    // 1. go_away with pending interim flushes final before stt.done('go_away')
    const { h } = await setupSttHarness({}, { sttFlushTimeoutMs: 1000, sttMaxDurationMs: 250 }, (conn) => {
      conn.ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.setup) {
          conn.sendBinaryJson({ setupComplete: {} });
        } else if (msg.realtimeInput?.audio) {
          conn.sendBinaryJson({ serverContent: { interimInputTranscription: { text: 'almost done' } } });
          if (msg.realtimeInput.audio.data === Buffer.from([0xaa, 0xbb]).toString('base64')) {
            conn.sendBinaryJson({ goAway: { timeLeft: '5s' } });
          }
        } else if (msg.realtimeInput?.audioStreamEnd) {
          setTimeout(() => {
            conn.sendBinaryJson({ serverContent: { inputTranscription: { text: 'Almost done!' } } });
          }, 25);
        }
      });
    });

    const eng = await openEngine(h);
    const { token } = h.relay.auth.issue('pair');

    const pGoAway = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await pGoAway.opened;
    pGoAway.send({ type: 'stt.start', device_token: token });
    await pGoAway.next('stt.ready');
    pGoAway.send(Buffer.from([0xaa, 0xbb]));
    await pGoAway.next('stt.interim');
    expect((await pGoAway.next('stt.final')).text).toBe('Almost done!');
    expect((await pGoAway.next('stt.done')).reason).toBe('go_away');
    expect((await pGoAway.closed).code).toBe(WS_CLOSE.NORMAL);

    // 2. max_duration triggers audioStreamEnd flush and emits final before stt.done('max_duration')
    const pMax = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await pMax.opened;
    pMax.send({ type: 'stt.start', device_token: token });
    await pMax.next('stt.ready');
    pMax.send(Buffer.from([0x11, 0x22]));
    await pMax.next('stt.interim');
    expect((await pMax.next('stt.final')).text).toBe('Almost done!');
    expect((await pMax.next('stt.done')).reason).toBe('max_duration');
    expect((await pMax.closed).code).toBe(WS_CLOSE.NORMAL);
    eng.peer.close();
  });

  it('rejects base64 JSON stt.audio frames (M6), enforces pending/user/global caps, and sanitizes upstream errors', async () => {
    const { h } = await setupSttHarness(
      {},
      {
        sttMaxPendingGlobal: 2,
        sttHandshakeConcurrentPerIp: 10,
        sttMaxConcurrentPerUser: 1,
        sttMaxGlobalSessions: 2,
        sttIdleTimeoutMs: 120,
      },
      (conn) => {
        conn.ws.on('message', (data) => {
          const msg = JSON.parse(data.toString());
          if (msg.setup) {
            if (msg.setup.inputAudioTranscription.customVocabulary?.includes('CRASH_ME')) {
              conn.ws.close(1011, 'INTERNAL_GCP_PROJECT_SECRET_DETAILS');
              return;
            }
            conn.sendBinaryJson({ setupComplete: {} });
          }
        });
      },
    );
    const eng = await openEngine(h);

    // Global pending unauth socket cap (sttMaxPendingGlobal = 2)
    const u1 = new Peer(new WebSocket(`${h.wsBase}/stt`));
    const u2 = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await Promise.all([u1.opened, u2.opened]);
    const u3 = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await expect(u3.opened).rejects.toThrow('HTTP 503');
    u1.close();
    u2.close();
    await Promise.all([u1.closed, u2.closed]);

    // Per-user concurrency cap (1) + base64 stt.audio rejection (BAD_REQUEST -> 1008 on 3 bad frames)
    const devA = h.relay.auth.issue('pair');
    const s1 = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await s1.opened;
    s1.send({ type: 'stt.start', device_token: devA.token });
    await s1.next('stt.ready');

    const s2 = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await s2.opened;
    s2.send({ type: 'stt.start', device_token: devA.token });
    expect((await s2.next('stt.error')).code).toBe('TOO_MANY_SESSIONS');
    expect((await s2.closed).code).toBe(WS_CLOSE.RATE_LIMITED);

    // ping -> pong does not crash; base64 stt.audio rejected
    s1.send({ type: 'ping' });
    await s1.next('pong');
    s1.send({ type: 'stt.audio', data: Buffer.from([1, 2]).toString('base64') });
    expect((await s1.next('stt.error')).code).toBe('BAD_REQUEST');
    s1.send(Buffer.from([1, 2, 3])); // odd PCM length
    expect((await s1.next('stt.error')).code).toBe('BAD_REQUEST');
    s1.send({ type: 'unknown.frame' });
    expect((await s1.next('stt.error')).code).toBe('BAD_REQUEST');
    expect((await s1.closed).code).toBe(1008);

    // Upstream error sanitization: internal details NEVER leaked to client
    const sCrash = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await sCrash.opened;
    sCrash.send({ type: 'stt.start', device_token: devA.token, custom_vocabulary: ['CRASH_ME'] });
    const errFrame = await sCrash.next('stt.error');
    expect(errFrame.code).toBe('UPSTREAM_ERROR');
    expect(errFrame.message).not.toContain('INTERNAL_GCP_PROJECT_SECRET_DETAILS');
    await sCrash.closed;

    // Idle timeout triggers even if ping frames are sent
    const sIdle = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await sIdle.opened;
    sIdle.send({ type: 'stt.start', device_token: devA.token });
    await sIdle.next('stt.ready');
    sIdle.send({ type: 'ping' });
    await sIdle.next('pong');
    expect((await sIdle.next('stt.done')).reason).toBe('idle_timeout');
    await sIdle.closed;
    eng.peer.close();
  });
});
