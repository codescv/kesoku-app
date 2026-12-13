import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { WS_CLOSE, makeEnvelope } from '@kesoku/protocol';
import { createGcpTokenProvider } from '../src/stt/gcpToken';
import { Peer, makeConfig, openEngine, sleep, startRelay, type Harness } from './helpers';

// Gate 2 adversarial edge cases for /stt (kesoku-tester).

interface Vtx {
  url: string;
  conns: Array<{ ws: WebSocket; received: any[]; closed: Promise<void> }>;
  close(): Promise<void>;
}

async function startVtx(onMsg: (ws: WebSocket, msg: any, received: any[]) => void): Promise<Vtx> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
  await new Promise<void>((r) => wss.once('listening', r));
  const conns: Vtx['conns'] = [];
  wss.on('connection', (ws) => {
    const received: any[] = [];
    const closed = new Promise<void>((r) => ws.once('close', () => r()));
    conns.push({ ws, received, closed });
    ws.on('message', (d) => {
      const msg = JSON.parse(d.toString());
      received.push(msg);
      onMsg(ws, msg, received);
    });
  });
  return {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    conns,
    close: () =>
      new Promise<void>((r) => {
        for (const c of conns) c.ws.terminate();
        wss.close(() => r());
      }),
  };
}

const bin = (ws: WebSocket, obj: unknown) => ws.readyState === WebSocket.OPEN && ws.send(Buffer.from(JSON.stringify(obj)), { binary: true });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

async function harness(
  onMsg: (ws: WebSocket, msg: any, received: any[]) => void,
  limits: Parameters<typeof makeConfig>[1] = {},
  tokenProvider: (signal?: AbortSignal) => Promise<string> = async () => 'mock-oauth-token',
): Promise<{ h: Harness; vtx: Vtx; factoryCalls: () => number }> {
  const vtx = await startVtx(onMsg);
  cleanups.push(() => vtx.close());
  let calls = 0;
  const h = await startRelay(
    makeConfig({ stt: { enabled: true, project: 'demo-project', location: 'us', model: 'gemini-transcribe-live-1' } }, limits),
    {
      sttTokenProvider: tokenProvider,
      sttUpstreamFactory: (_u, tok, o) => {
        calls += 1;
        return new WebSocket(vtx.url, { headers: { Authorization: `Bearer ${tok}` }, perMessageDeflate: false, maxPayload: o.maxPayload });
      },
    },
  );
  cleanups.push(() => h.stop());
  return { h, vtx, factoryCalls: () => calls };
}

const setupOnly = (ws: WebSocket, msg: any) => {
  if (msg.setup) bin(ws, { setupComplete: {} });
};

describe('/stt adversarial (Gate 2)', () => {
  it('mid-session revocation closes BOTH the client (4410) and the upstream Vertex socket', async () => {
    const { h, vtx } = await harness(setupOnly);
    const eng = await openEngine(h);
    const dev = h.relay.auth.issue('pair');
    const p = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await p.opened;
    p.send({ type: 'stt.start', device_token: dev.token });
    await p.next('stt.ready');
    eng.peer.send(makeEnvelope('device.revoked', { device_ids: [dev.claims.device_id] }));
    expect((await p.closed).code).toBe(WS_CLOSE.REVOKED);
    await Promise.race([vtx.conns[0]!.closed, sleep(1500).then(() => Promise.reject(new Error('upstream still open')))]);
    expect(h.relay.stt.activeCount).toBe(0);
    eng.peer.close();
  });

  it('abrupt client terminate during end-of-stream flush leaves no zombie upstream and frees the user slot', async () => {
    const { h, vtx } = await harness(
      (ws, msg) => {
        if (msg.setup) bin(ws, { setupComplete: {} });
        else if (msg.realtimeInput?.audio) bin(ws, { serverContent: { interimInputTranscription: { text: 'pending' } } });
        // never answers audioStreamEnd -> relay sits in flush until the 4s cap
      },
      { sttMaxConcurrentPerUser: 1 },
    );
    const eng = await openEngine(h);
    const dev = h.relay.auth.issue('pair');
    const p = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await p.opened;
    p.send({ type: 'stt.start', device_token: dev.token });
    await p.next('stt.ready');
    p.send(Buffer.alloc(3200));
    await p.next('stt.interim');
    p.send({ type: 'stt.end' });
    p.send({ type: 'stt.end' }); // double end must be harmless
    await sleep(50);
    expect(vtx.conns[0]!.received.filter((m) => m.realtimeInput?.audioStreamEnd).length).toBe(1);
    p.ws.terminate();
    await Promise.race([vtx.conns[0]!.closed, sleep(1500).then(() => Promise.reject(new Error('zombie upstream')))]);
    await sleep(20);
    expect(h.relay.stt.activeCount).toBe(0);
    // user slot released -> a new session for the same device works
    const p2 = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await p2.opened;
    p2.send({ type: 'stt.start', device_token: dev.token });
    await p2.next('stt.ready');
    p2.close();
    eng.peer.close();
  });

  it('double stt.end yields exactly one stt.done', async () => {
    const { h } = await harness(setupOnly, { sttGraceFlushMs: 50 });
    const eng = await openEngine(h);
    const dev = h.relay.auth.issue('pair');
    const p = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await p.opened;
    p.send({ type: 'stt.start', device_token: dev.token });
    await p.next('stt.ready');
    p.send({ type: 'stt.end' });
    p.send({ type: 'stt.end' });
    expect((await p.next('stt.done')).reason).toBe('ended');
    await p.closed;
    expect(p.msgs.filter((m) => m.type === 'stt.done').length).toBe(0);
    eng.peer.close();
  });

  it('client disconnect while the GCP token is still being fetched never opens an upstream socket', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { h, factoryCalls } = await harness(setupOnly, {}, async () => {
      await gate;
      return 'mock-slow-token';
    });
    const eng = await openEngine(h);
    const dev = h.relay.auth.issue('pair');
    const p = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await p.opened;
    p.send({ type: 'stt.start', device_token: dev.token });
    await sleep(50);
    p.ws.terminate();
    await p.closed;
    await sleep(20);
    release();
    await sleep(50);
    expect(factoryCalls()).toBe(0);
    expect(h.relay.stt.activeCount).toBe(0);
    eng.peer.close();
  });

  it('stt.end right after a burst of audio (finish-before-ready drain) still waits for Vertex VAD latency (~300 ms in live trace)', async () => {
    const { h } = await harness((ws, msg, received) => {
      if (msg.setup) bin(ws, { setupComplete: {} });
      else if (msg.realtimeInput?.audio && received.filter((m) => m.realtimeInput?.audio).length === 1) {
        // Live trace: ACTIVITY_START arrives ~280-310 ms after the speech audio reaches Vertex.
        setTimeout(() => bin(ws, { voiceActivity: { type: 'ACTIVITY_START' } }), 400);
        setTimeout(() => bin(ws, { serverContent: { interimInputTranscription: { text: 'OK' } } }), 500);
        setTimeout(() => bin(ws, { serverContent: { inputTranscription: { text: 'OK.' } } }), 700);
      }
    });
    const eng = await openEngine(h);
    const dev = h.relay.auth.issue('pair');
    const p = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await p.opened;
    p.send({ type: 'stt.start', device_token: dev.token });
    await p.next('stt.ready');
    for (let i = 0; i < 8; i++) p.send(Buffer.alloc(3200, 0x11)); // drained pre-buffer burst
    p.send({ type: 'stt.end' });
    const first = await p.next((m) => m.type === 'stt.final' || m.type === 'stt.done', 3000);
    expect(first.type).toBe('stt.final');
    expect(first.text).toBe('OK.');
    expect((await p.next('stt.done')).reason).toBe('ended');
    eng.peer.close();
  });

  it('oversized client text frame (>64 KiB) is rejected by maxPayload', async () => {
    const { h } = await harness(setupOnly);
    const p = new Peer(new WebSocket(`${h.wsBase}/stt`));
    await p.opened;
    p.send(JSON.stringify({ type: 'stt.start', device_token: 'x'.repeat(70_000) }));
    expect((await p.closed).code).toBe(1009);
  });
});

describe('gcpToken single-flight abort isolation (Gate 2)', () => {
  it('one caller aborting must not fail other concurrent callers sharing the in-flight fetch', async () => {
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 50);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new Error('aborted'));
        });
      });
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }) as unknown as typeof fetch;
    const provider = createGcpTokenProvider({ cloudRun: true, fetchImpl });
    const ac = new AbortController();
    const a = provider(ac.signal).catch((e: Error) => `A:${e.message}`);
    const b = provider(new AbortController().signal);
    await sleep(5);
    ac.abort(); // session A's client disconnected
    expect(await a).toMatch(/^A:/);
    await expect(b).resolves.toBe('tok');
  });
});
