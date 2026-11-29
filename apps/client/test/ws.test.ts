import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeEnvelope } from '@kesoku/protocol';
import { KesokuSocket, RpcError, type SocketOptions } from '../src/lib/ws';

class FakeWS {
  static last: FakeWS | null = null;
  static all: FakeWS[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  throwOnSend = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWS.last = this;
    FakeWS.all.push(this);
  }
  send(d: string) {
    if (this.throwOnSend) throw new Error('broken pipe');
    this.sent.push(d);
  }
  close(code = 1000) {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code });
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  recv(env: object) {
    this.onmessage?.({ data: JSON.stringify(env) });
  }
}

afterEach(() => {
  FakeWS.all = [];
  FakeWS.last = null;
  vi.useRealTimers();
});

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function connect(token: string | null = 'kdt1.x.y', extra: Partial<SocketOptions> = {}) {
  const statuses: string[] = [];
  const envs: string[] = [];
  const s = new KesokuSocket({
    url: 'ws://127.0.0.1:1/ws',
    getToken: async () => token,
    client: { platform: 'web', version: '0.1.0', locale: 'zh-CN' },
    onEnvelope: (e) => envs.push(e.type),
    onStatus: (st) => statuses.push(st),
    WebSocketImpl: FakeWS as unknown as typeof WebSocket,
    rpcTimeoutMs: 10_000,
    resumeProbeTimeoutMs: 1_000,
    ...extra,
  });
  s.start();
  await flushMicrotasks();
  const ws = FakeWS.last!;
  ws.open();
  return { s, ws, statuses, envs };
}

function authOk(ws: FakeWS) {
  ws.recv(makeEnvelope('auth.ok', { device_id: 'dev_abcdefghij', engine_online: true, server_ts: 1 }));
}

describe('KesokuSocket', () => {
  it('sends auth.hello as the first frame (token only when present)', async () => {
    const { ws } = await connect();
    const hello = JSON.parse(ws.sent[0]!);
    expect(hello.type).toBe('auth.hello');
    expect(hello.payload.device_token).toBe('kdt1.x.y');
    expect(hello.payload.client.platform).toBe('web');
    const { ws: ws2 } = await connect(null);
    expect(JSON.parse(ws2.sent[0]!).payload.device_token).toBeUndefined();
  });

  it('queues frames until auth.ok then flushes', async () => {
    const { s, ws, statuses } = await connect();
    s.send('session.list', {});
    expect(ws.sent).toHaveLength(1);
    authOk(ws);
    expect(statuses).toContain('online');
    expect(ws.sent.map((f) => JSON.parse(f).type).filter((t) => t !== 'ping')).toEqual(['auth.hello', 'session.list']);
    expect(s.deviceId).toBe('dev_abcdefghij');
  });

  it('pairs rpc replies by reply_to and rejects on error', async () => {
    const { s, ws } = await connect();
    authOk(ws);
    const p = s.rpc('session.open', { session_id: 'a' });
    const req = JSON.parse(ws.sent.at(-1)!);
    ws.recv(makeEnvelope('session.snapshot', { ok: 1 }, { reply_to: req.id }));
    await expect(p).resolves.toMatchObject({ type: 'session.snapshot' });
    const p2 = s.rpc('persona.delete', { role_id: 'asuka' });
    const req2 = JSON.parse(ws.sent.at(-1)!);
    ws.recv(makeEnvelope('error', { code: 'PERSONA_BUILTIN', message: 'builtin' }, { reply_to: req2.id }));
    await expect(p2).rejects.toBeInstanceOf(RpcError);
  });

  it('4401 close → unauthorized (no reconnect loop), rejects pending RPCs and clears queue', async () => {
    const { s, ws, statuses } = await connect();
    // Queue an RPC before auth.ok, then close with 4401.
    const queuedRpc = s.rpc('session.list', {}, { retryOnReconnect: true });
    // Also test an in-flight RPC after auth.ok on a second socket.
    ws.close(4401);
    await expect(queuedRpc).rejects.toMatchObject({ name: 'RpcError', code: 'UNAUTHORIZED' });
    expect(statuses.at(-1)).toBe('unauthorized');

    const { s: s2, ws: ws2 } = await connect();
    authOk(ws2);
    const inflight = s2.rpc('session.rename', { session_id: 's1', title: 'X' }, { retryOnReconnect: true });
    ws2.close(4401);
    await expect(inflight).rejects.toMatchObject({ name: 'RpcError', code: 'UNAUTHORIZED' });
    // Calling resume after unauthorized does not open a new socket or flush old queued frames.
    const countBefore = FakeWS.all.length;
    s2.resume();
    await flushMicrotasks();
    expect(FakeWS.all.length).toBe(countBefore);
  });

  it('abnormal close schedules a reconnect with backoff', async () => {
    vi.useFakeTimers();
    const { ws, statuses } = await connect();
    const before = FakeWS.all.length;
    ws.close(1006);
    expect(statuses.at(-1)).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(1500);
    expect(FakeWS.all.length).toBe(before + 1);
  });

  it('noQueue rejects OFFLINE immediately when offline and never queues frames', async () => {
    const { s, ws } = await connect();
    // Before auth.ok, socket status is authenticating (not online)
    await expect(s.rpc('workspace.write', { path: 'a.json', content: '{}' }, { noQueue: true })).rejects.toMatchObject({
      code: 'OFFLINE',
    });
    expect(() => s.send('workspace.write', { path: 'a.json', content: '{}' }, { noQueue: true })).toThrow(RpcError);
    // After auth.ok, nothing queued from those noQueue calls should be flushed
    authOk(ws);
    expect(ws.sent.map((f) => JSON.parse(f).type).filter((t) => t !== 'ping')).toEqual(['auth.hello']);
  });

  it('resume() while online sends a ping probe and keeps the socket open when pong arrives', async () => {
    vi.useFakeTimers();
    const { s, ws } = await connect('kdt1.x.y', { resumeProbeTimeoutMs: 1_500 });
    authOk(ws);
    // Drain the initial auth.ok latency ping.
    ws.recv(makeEnvelope('pong', { server_ts: 2 }));
    const beforePings = ws.sent.filter((f) => JSON.parse(f).type === 'ping').length;
    const beforeSockets = FakeWS.all.length;

    s.resume();
    // Duplicate resume while probe is active should not emit a second ping.
    s.resume();
    const afterPings = ws.sent.filter((f) => JSON.parse(f).type === 'ping').length;
    expect(afterPings).toBe(beforePings + 1);

    // Reply arrives before timeout → socket stays open and no reconnect occurs.
    ws.recv(makeEnvelope('pong', { server_ts: 3 }));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(FakeWS.all.length).toBe(beforeSockets);
    expect(ws.closed).toBe(false);
    expect(s.state).toBe('online');
  });

  it('resume() while online detects a zombie socket after resumeProbeTimeoutMs, reconnects, and replays retryOnReconnect RPC', async () => {
    vi.useFakeTimers();
    const { s, ws: ws1 } = await connect('kdt1.x.y', { resumeProbeTimeoutMs: 1_500, rpcTimeoutMs: 20_000 });
    authOk(ws1);
    ws1.recv(makeEnvelope('pong', { server_ts: 2 }));

    // In-flight retryable RPC (e.g. session.rename) sent into the half-open zombie socket.
    const renamePromise = s.rpc('session.rename', { session_id: 's1', title: 'Renamed' }, { retryOnReconnect: true });
    const req1 = JSON.parse(ws1.sent.at(-1)!);
    expect(req1.type).toBe('session.rename');

    // Foreground wake probes the zombie socket; no pong ever arrives.
    s.resume();
    await vi.advanceTimersByTimeAsync(1_500);
    await flushMicrotasks();

    expect(ws1.closed).toBe(true);
    expect(FakeWS.all.length).toBe(2);

    const ws2 = FakeWS.last!;
    expect(ws2).not.toBe(ws1);
    ws2.open();
    authOk(ws2);

    // Replayed automatically on ws2 with the exact same request id!
    const replayed = ws2.sent.map((f) => JSON.parse(f)).find((e) => e.type === 'session.rename');
    expect(replayed).toBeDefined();
    expect(replayed.id).toBe(req1.id);
    expect(replayed.payload).toEqual({ session_id: 's1', title: 'Renamed' });

    ws2.recv(makeEnvelope('session.rename.result', { ok: true, session_id: 's1', title: 'Renamed' }, { reply_to: req1.id }));
    await expect(renamePromise).resolves.toMatchObject({
      type: 'session.rename.result',
      payload: { ok: true, session_id: 's1', title: 'Renamed' },
    });
  });

  it('resume() while online immediately reconnects if underlying ws is no longer OPEN', async () => {
    const { s, ws: ws1 } = await connect();
    authOk(ws1);
    ws1.readyState = 3; // Closed without delivering onclose
    const before = FakeWS.all.length;

    s.resume();
    await flushMicrotasks();

    expect(FakeWS.all.length).toBe(before + 1);
    expect(FakeWS.last).not.toBe(ws1);
  });

  it('ws.onclose fast-fails non-retryable in-flight RPCs with DISCONNECTED instead of waiting for rpcTimeoutMs', async () => {
    vi.useFakeTimers();
    const { s, ws } = await connect('kdt1.x.y', { rpcTimeoutMs: 20_000 });
    authOk(ws);

    const p = s.rpc('session.delete', { session_id: 's1' });
    ws.close(1006);

    // Rejects immediately without advancing timers toward 20s timeout.
    await expect(p).rejects.toMatchObject({ name: 'RpcError', code: 'DISCONNECTED' });
  });

  it('retryOnReconnect RPCs retry at most once (second disconnect rejects with DISCONNECTED)', async () => {
    vi.useFakeTimers();
    const { s, ws: ws1 } = await connect('kdt1.x.y', { rpcTimeoutMs: 20_000 });
    authOk(ws1);

    const p = s.rpc('session.rename', { session_id: 's1', title: 'Once' }, { retryOnReconnect: true });
    const reqId = JSON.parse(ws1.sent.at(-1)!).id;

    // First disconnect: re-queued for replay.
    ws1.close(1006);
    await vi.advanceTimersByTimeAsync(1_500);
    await flushMicrotasks();

    const ws2 = FakeWS.last!;
    expect(ws2).not.toBe(ws1);
    ws2.open();
    authOk(ws2);

    const replayed = ws2.sent.map((f) => JSON.parse(f)).filter((e) => e.id === reqId);
    expect(replayed).toHaveLength(1);

    // Second disconnect while still unanswered: must reject with DISCONNECTED (no infinite retry).
    ws2.close(1006);
    await expect(p).rejects.toMatchObject({ name: 'RpcError', code: 'DISCONNECTED' });
  });

  it('synchronous ws.send() throw treats socket as lost with backoff, replays retryOnReconnect RPC and fast-fails non-retryable RPC', async () => {
    vi.useFakeTimers();
    const { s, ws: ws1 } = await connect();
    authOk(ws1);
    ws1.throwOnSend = true;

    const retryable = s.rpc('session.rename', { session_id: 's1', title: 'SyncThrow' }, { retryOnReconnect: true });
    expect(ws1.closed).toBe(true);
    expect(s.state).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(1_500);
    await flushMicrotasks();

    const ws2 = FakeWS.last!;
    expect(ws2).not.toBe(ws1);
    ws2.open();
    authOk(ws2);
    const replayed = ws2.sent.map((f) => JSON.parse(f)).find((e) => e.type === 'session.rename');
    expect(replayed).toBeDefined();
    ws2.recv(makeEnvelope('session.rename.result', { ok: true }, { reply_to: replayed.id }));
    await expect(retryable).resolves.toMatchObject({ type: 'session.rename.result' });

    // Non-retryable RPC on synchronous send throw rejects immediately with DISCONNECTED.
    ws2.throwOnSend = true;
    const nonRetryable = s.rpc('session.delete', { session_id: 's1' });
    await expect(nonRetryable).rejects.toMatchObject({ name: 'RpcError', code: 'DISCONNECTED' });
  });

  it('resume() while reconnecting with a CONNECTING ws detaches/closes the old ws and prevents stale open/flush races', async () => {
    vi.useFakeTimers();
    let resolveToken: ((tok: string) => void) | null = null;
    let deferToken = false;
    const { s, ws: ws1 } = await connect('kdt1.x.y', {
      getToken: () =>
        deferToken
          ? new Promise<string>((resolve) => {
              resolveToken = resolve;
            })
          : Promise.resolve('kdt1.x.y'),
    });
    authOk(ws1);

    // Disconnect -> backoff timer opens ws2 (still CONNECTING, readyState 0, status 'reconnecting').
    ws1.close(1006);
    await vi.advanceTimersByTimeAsync(1_500);
    await flushMicrotasks();
    const ws2 = FakeWS.last!;
    expect(ws2).not.toBe(ws1);
    expect(ws2.readyState).toBe(0);
    expect(s.state).toBe('reconnecting');

    // Queue an RPC while reconnecting, then trigger resume() with an async getToken() window.
    const queuedRpc = s.rpc('session.rename', { session_id: 's1', title: 'AfterResume' }, { retryOnReconnect: true });
    deferToken = true;
    s.resume();

    // Case (a): ws2 must already be closed and detached before getToken() even resolves.
    expect(ws2.closed).toBe(true);
    expect(ws2.onopen).toBeNull();
    expect(ws2.onmessage).toBeNull();
    expect(ws2.onclose).toBeNull();

    // Case (b): even if ws2 tries to open/receive during the getToken() window, it cannot go online or drain the queue.
    ws2.open();
    expect(ws2.sent).toHaveLength(0);
    expect(s.state).toBe('connecting');

    // Now getToken() resolves -> ws3 connects, authenticates, flushes queuedRpc once, and resolves cleanly.
    resolveToken!('kdt1.x.y');
    await flushMicrotasks();
    const ws3 = FakeWS.last!;
    expect(ws3).not.toBe(ws2);
    ws3.open();
    authOk(ws3);

    const sentRename = ws3.sent.map((f) => JSON.parse(f)).find((e) => e.type === 'session.rename');
    expect(sentRename).toBeDefined();
    ws3.recv(makeEnvelope('session.rename.result', { ok: true }, { reply_to: sentRename.id }));
    await expect(queuedRpc).resolves.toMatchObject({ type: 'session.rename.result' });
  });

  it('relay.rotate keeps resolving replies on the draining old socket and handles loss if old socket closes without replying', async () => {
    const { s, ws: oldWs } = await connect();
    authOk(oldWs);

    // Three in-flight RPCs on oldWs before relay.rotate:
    // 1. Answered on oldWs during grace
    // 2. Retryable RPC left unanswered when oldWs closes
    // 3. Non-retryable RPC left unanswered when oldWs closes
    const answeredDuringGrace = s.rpc('session.open', { session_id: 's1' });
    const id1 = JSON.parse(oldWs.sent.at(-1)!).id;
    const lostRetryable = s.rpc('session.rename', { session_id: 's1', title: 'RotateRetry' }, { retryOnReconnect: true });
    const id2 = JSON.parse(oldWs.sent.at(-1)!).id;
    const lostNonRetryable = s.rpc('session.delete', { session_id: 's2' });

    oldWs.recv(makeEnvelope('relay.rotate', { grace_ms: 3000 }));
    await flushMicrotasks();
    expect(FakeWS.all.length).toBe(2);
    const newWs = FakeWS.last!;
    newWs.open();
    authOk(newWs);

    // Reply for id1 arrives on the draining oldWs during grace -> resolves cleanly!
    oldWs.recv(makeEnvelope('session.snapshot', { ok: 1 }, { reply_to: id1 }));
    await expect(answeredDuringGrace).resolves.toMatchObject({ type: 'session.snapshot' });

    // Now oldWs closes without answering id2 or lostNonRetryable.
    oldWs.close(1000);

    // Non-retryable RPC fast-fails immediately with DISCONNECTED.
    await expect(lostNonRetryable).rejects.toMatchObject({ name: 'RpcError', code: 'DISCONNECTED' });

    // Retryable RPC flushes immediately onto already-online newWs and resolves when answered!
    const replayed = newWs.sent.map((f) => JSON.parse(f)).find((e) => e.id === id2);
    expect(replayed).toBeDefined();
    newWs.recv(makeEnvelope('session.rename.result', { ok: true }, { reply_to: id2 }));
    await expect(lostRetryable).resolves.toMatchObject({ type: 'session.rename.result' });
  });
});
