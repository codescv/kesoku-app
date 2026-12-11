import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isPendingHydrateError, kesoku, waitForMedia } from '../src/lib/client';
import { RpcError } from '../src/lib/ws';
import { __mediaCacheTest, getCachedImageUrl, getMediaCacheStats, onMediaCacheRevoke, putCachedImage } from '../src/lib/mediaCache';
import { actions, initialState, useStore } from '../src/lib/store';

let blobSeq = 0;

beforeEach(async () => {
  blobSeq = 0;
  useStore.setState(initialState(), true);
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:resolve/${++blobSeq}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  await __mediaCacheTest.resetAll();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await __mediaCacheTest.resetAll();
});

describe('kesoku.resolveMedia placeholder fallback', () => {
  it('an unknown placeholder with a durable ref hydrates the ref immediately (no long wait)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network error')));
    const rpc = vi.spyOn(kesoku, 'rpc').mockResolvedValue({ kind: 'image', url: 'https://media.test/0987.webp' } as never);
    const url = await kesoku.resolveMedia({ placeholder_id: 'ph_lost', ref: 'pkmn/0987.webp' }, { sessionId: 's1' });
    expect(url).toBe('https://media.test/0987.webp');
    expect(rpc).toHaveBeenCalledWith('media.hydrate', expect.objectContaining({ ref: 'pkmn/0987.webp', session_id: 's1' }), expect.anything());
  });

  it('a failed placeholder still falls back to the ref', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network error')));
    actions.setMedia('ph_bad', { status: 'failed' });
    vi.spyOn(kesoku, 'rpc').mockResolvedValue({ kind: 'image', url: 'https://media.test/r.webp' } as never);
    expect(await kesoku.resolveMedia({ placeholder_id: 'ph_bad', ref: 'pkmn/r.webp' })).toBe('https://media.test/r.webp');
  });

  it('a pending placeholder waits only briefly before using the ref', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network error')));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    actions.setMedia('ph_slow', { status: 'pending' });
    const rpc = vi.spyOn(kesoku, 'rpc').mockResolvedValue({ kind: 'image', url: 'https://media.test/s.webp' } as never);
    const p = kesoku.resolveMedia({ placeholder_id: 'ph_slow', ref: 'pkmn/s.webp' });
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await p).toBe('https://media.test/s.webp');
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('a placeholder that becomes ready wins over the ref', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network error')));
    actions.setMedia('ph_ok', { status: 'pending' });
    const rpc = vi.spyOn(kesoku, 'rpc');
    const p = kesoku.resolveMedia({ placeholder_id: 'ph_ok', ref: 'pkmn/o.webp' });
    actions.setMedia('ph_ok', { status: 'ready', url: 'https://media.test/live.webp' });
    expect(await p).toBe('https://media.test/live.webp');
    expect(rpc).not.toHaveBeenCalled();
  });
});

const pendingErr = () => new RpcError('NOT_FOUND', 'media generating', { pending: true });
const FAKE: Parameters<typeof vi.useFakeTimers>[0] = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] };

describe('kesoku.resolveMedia server-confirmed pending media (never "failed" before "generating")', () => {
  it('isPendingHydrateError only matches NOT_FOUND with details.pending === true', () => {
    expect(isPendingHydrateError(pendingErr())).toBe(true);
    expect(isPendingHydrateError(new RpcError('NOT_FOUND', 'media not available'))).toBe(false);
    expect(isPendingHydrateError(new RpcError('NOT_FOUND', 'x', { pending: 'yes' }))).toBe(false);
    expect(isPendingHydrateError(new RpcError('INTERNAL', 'x', { pending: true }))).toBe(false);
    expect(isPendingHydrateError(new Error('NOT_FOUND'))).toBe(false);
  });

  it('waitForMedia reports ready / failed / timeout / aborted', async () => {
    vi.useFakeTimers(FAKE);
    actions.setMedia('w_ready', { status: 'pending' });
    const ready = waitForMedia('w_ready', 1_000);
    actions.setMedia('w_ready', { status: 'ready', url: 'https://media.test/w.png' });
    expect(await ready).toEqual({ status: 'ready', url: 'https://media.test/w.png' });
    actions.setMedia('w_failed', { status: 'failed' });
    expect(await waitForMedia('w_failed', 1_000)).toEqual({ status: 'failed' });
    const timeout = waitForMedia('w_never', 1_000);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await timeout).toEqual({ status: 'timeout' });
    const ac = new AbortController();
    const aborted = waitForMedia('w_never', 60_000, ac.signal);
    ac.abort();
    expect(await aborted).toEqual({ status: 'aborted' });
    const pre = new AbortController();
    pre.abort();
    expect(await waitForMedia('w_never', 60_000, pre.signal)).toEqual({ status: 'aborted' });
  });

  it('unknown placeholder whose hydrate says {pending:true} stays pending and resolves on media.ready (older engine order)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network error')));
    vi.useFakeTimers(FAKE);
    const rpc = vi.spyOn(kesoku, 'rpc').mockRejectedValue(pendingErr());
    let settled = false;
    const p = kesoku.resolveMedia({ placeholder_id: 'ph_race', ref: 'yoda_ice_trap.png' }, { sessionId: 's1' });
    void p.then(() => (settled = true), () => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(rpc).toHaveBeenCalledTimes(1);
    // Seeded so the UI keeps showing "generating" even before `media.pending` arrives.
    expect(useStore.getState().media.ph_race).toMatchObject({ status: 'pending', label: 'yoda_ice_trap.png' });
    actions.applySessionEvent('s1', 'media.pending', { placeholder_id: 'ph_race', kind: 'file', label: 'yoda_ice_trap.png' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(settled).toBe(false);
    actions.applySessionEvent('s1', 'media.ready', {
      placeholder_id: 'ph_race',
      kind: 'file',
      object: 'media/s1/yoda.png',
      ref: 'yoda_ice_trap.png',
      url: 'https://media.test/yoda.png',
      mime: 'image/png',
    });
    expect(await p).toBe('https://media.test/yoda.png');
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('a pending:true live placeholder outlives 15 s with zero hydrate probes and resolves via push', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network error')));
    vi.useFakeTimers(FAKE);
    actions.setMedia('ph_cg', { status: 'pending', label: 'cg.png' });
    const rpc = vi.spyOn(kesoku, 'rpc').mockRejectedValue(pendingErr());
    let settled = false;
    const p = kesoku.resolveMedia({ placeholder_id: 'ph_cg', ref: 'cg.png', pending: true }, { sessionId: 's1' });
    void p.then(() => (settled = true), () => (settled = true));
    await vi.advanceTimersByTimeAsync(35_000);
    expect(settled).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
    actions.setMedia('ph_cg', { status: 'ready', url: 'https://media.test/cg.png' });
    expect(await p).toBe('https://media.test/cg.png');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('a pending:true live placeholder probes after 45 s, keeps waiting on {pending:true}, then resolves from the probe', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network error')));
    vi.useFakeTimers(FAKE);
    actions.setMedia('ph_slow', { status: 'pending' });
    const rpc = vi
      .spyOn(kesoku, 'rpc')
      .mockRejectedValueOnce(pendingErr())
      .mockResolvedValueOnce({ kind: 'image', url: 'https://media.test/slow.png', object: 'media/s1/slow.png' } as never);
    const p = kesoku.resolveMedia({ placeholder_id: 'ph_slow', ref: 'slow.png', pending: true }, { sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(44_000);
    expect(rpc).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(rpc).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(rpc).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await p).toBe('https://media.test/slow.png');
    expect(rpc).toHaveBeenCalledTimes(2);
    const m = useStore.getState().media;
    expect(m['ref:slow.png']).toMatchObject({ status: 'ready', url: 'https://media.test/slow.png' });
    expect(m['obj:media/s1/slow.png']).toMatchObject({ status: 'ready' });
    expect(m.ph_slow).toMatchObject({ status: 'ready', url: 'https://media.test/slow.png' });
  });

  it('a pending placeholder settles to null (never throws) on media.failed', async () => {
    vi.useFakeTimers(FAKE);
    actions.setMedia('ph_fail', { status: 'pending' });
    const rpc = vi.spyOn(kesoku, 'rpc');
    const p = kesoku.resolveMedia({ placeholder_id: 'ph_fail', ref: 'fail.png', pending: true }, { sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(10_000);
    actions.applySessionEvent('s1', 'media.failed', { placeholder_id: 'ph_fail', reason: 'quota', ref: 'fail.png' });
    expect(await p).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('history pending ref (no placeholder) skips stale same-name entries, probes with backoff and resolves via media.ready ref', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network error')));
    vi.useFakeTimers(FAKE);
    const rpc = vi.spyOn(kesoku, 'rpc').mockRejectedValue(pendingErr());
    let settled = false;
    const p = kesoku.resolveMedia({ ref: 'scene.png', pending: true }, { sessionId: 's1' });
    void p.then(() => (settled = true), () => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(useStore.getState().media['ref:scene.png']).toMatchObject({ status: 'pending', label: 'scene.png' });
    expect(rpc).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_001);
    expect(rpc).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6_001);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(settled).toBe(false);
    actions.applySessionEvent('s1', 'media.ready', {
      placeholder_id: 'ph_live_elsewhere',
      kind: 'file',
      object: 'media/s1/scene.png',
      ref: 'scene.png',
      url: 'https://media.test/scene.png',
    });
    expect(await p).toBe('https://media.test/scene.png');
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('history pending ref settles to null on media.failed carrying the ref', async () => {
    vi.useFakeTimers(FAKE);
    vi.spyOn(kesoku, 'rpc').mockRejectedValue(pendingErr());
    const p = kesoku.resolveMedia({ ref: 'boom.png', pending: true }, { sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(5_000);
    actions.applySessionEvent('s1', 'media.failed', { placeholder_id: 'ph_x', reason: 'quota', ref: 'boom.png' });
    expect(await p).toBeNull();
  });

  it('a genuine NOT_FOUND (without details.pending) still rejects promptly, also mid-wait', async () => {
    vi.useFakeTimers(FAKE);
    const notFound = new RpcError('NOT_FOUND', 'media not available');
    vi.spyOn(kesoku, 'rpc').mockRejectedValueOnce(notFound);
    await expect(kesoku.resolveMedia({ ref: 'gone.png' }, { sessionId: 's1' })).rejects.toBe(notFound);

    vi.spyOn(kesoku, 'rpc').mockRejectedValueOnce(pendingErr()).mockRejectedValueOnce(notFound);
    const p = kesoku.resolveMedia({ ref: 'later_gone.png' }, { sessionId: 's1' });
    const outcome = p.then(
      () => 'resolved',
      (e) => e,
    );
    await vi.advanceTimersByTimeAsync(4_001);
    expect(await outcome).toBe(notFound);
  });

  it('aborting stops waiting and polling immediately (resolves null, no further probes)', async () => {
    vi.useFakeTimers(FAKE);
    const rpc = vi.spyOn(kesoku, 'rpc').mockRejectedValue(pendingErr());
    const ac = new AbortController();
    const p = kesoku.resolveMedia({ ref: 'abort.png', pending: true }, { sessionId: 's1', signal: ac.signal });
    await vi.advanceTimersByTimeAsync(4_001);
    expect(rpc).toHaveBeenCalledTimes(1);
    ac.abort();
    expect(await p).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(rpc).toHaveBeenCalledTimes(1);

    const ac2 = new AbortController();
    actions.setMedia('ph_ab', { status: 'pending' });
    const p2 = kesoku.resolveMedia({ placeholder_id: 'ph_ab', ref: 'ab.png' }, { sessionId: 's1', signal: ac2.signal });
    ac2.abort();
    expect(await p2).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('gives up with a pending TIMEOUT error after the 240 s budget', async () => {
    vi.useFakeTimers(FAKE);
    vi.spyOn(kesoku, 'rpc').mockRejectedValue(pendingErr());
    const p = kesoku.resolveMedia({ ref: 'forever.png', pending: true }, { sessionId: 's1' });
    const outcome = p.then(
      () => null,
      (e) => e as RpcError,
    );
    await vi.advanceTimersByTimeAsync(240_001);
    const err = await outcome;
    expect(err).toBeInstanceOf(RpcError);
    expect(err?.code).toBe('TIMEOUT');
  });
});

describe('kesoku.resolveMedia persistent image cache integration', () => {
  it('returns cached blob URL directly with 0 RPCs on persistent cache hit', async () => {
    await putCachedImage(['obj:media/s1/pic.png', 'ref:s1:gen/pic.png'], new Blob([new Uint8Array(64)], { type: 'image/png' }), 'image/png');
    __mediaCacheTest.resetMemory();

    const rpc = vi.spyOn(kesoku, 'rpc');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const url = await kesoku.resolveMedia({ ref: 'gen/pic.png' }, { sessionId: 's1' });
    expect(url).toMatch(/^blob:resolve\//);
    expect(rpc).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('on cache miss, resolves signed URL, fetches & caches once under both object and ref, and serves history from IDB', async () => {
    const rpc = vi.spyOn(kesoku, 'rpc').mockResolvedValue({
      url: 'https://signed.invalid/photo.webp?X-Goog-Signature=abc',
      expires_at: Math.floor(Date.now() / 1000) + 900,
    } as never);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/webp' }),
      blob: async () => new Blob([new Uint8Array(128)], { type: 'image/webp' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const liveUrl = await kesoku.resolveMedia(
      { object: 'media/s1/photo.webp', ref: 'uploads/photo.webp' },
      { sessionId: 's1' },
    );
    expect(liveUrl).toBe('blob:resolve/1');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('media.refresh', { object: 'media/s1/photo.webp' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Simulate app restart (empty store + empty in-memory blob map), history only carries `ref`.
    useStore.setState(initialState(), true);
    __mediaCacheTest.resetMemory();

    const historyUrl = await kesoku.resolveMedia({ ref: 'uploads/photo.webp' }, { sessionId: 's1' });
    expect(historyUrl).toBe('blob:resolve/2');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await getMediaCacheStats()).count).toBe(1);
  });

  it('falls back to raw signed URL when fetch fails (e.g. CORS error) without breaking rendering', async () => {
    vi.spyOn(kesoku, 'rpc').mockResolvedValue({
      url: 'https://signed.invalid/cors-blocked.jpg',
      expires_at: Math.floor(Date.now() / 1000) + 900,
    } as never);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));

    const url = await kesoku.resolveMedia({ object: 'media/s1/cors-blocked.jpg' }, { sessionId: 's1' });
    expect(url).toBe('https://signed.invalid/cors-blocked.jpg');
    expect((await getMediaCacheStats()).count).toBe(0);
  });

  it('invalidates cache and re-fetches via RPC when forceRefresh is true', async () => {
    await putCachedImage(['obj:media/s1/stale.png'], new Blob([new Uint8Array(64)], { type: 'image/png' }), 'image/png');
    const rpc = vi.spyOn(kesoku, 'rpc').mockResolvedValue({
      url: 'https://signed.invalid/fresh.png',
      expires_at: Math.floor(Date.now() / 1000) + 900,
    } as never);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png' }),
      blob: async () => new Blob([new Uint8Array(96)], { type: 'image/png' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const url = await kesoku.resolveMedia(
      { object: 'media/s1/stale.png' },
      { sessionId: 's1', forceRefresh: true },
    );
    expect(url).toBe('blob:resolve/2');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never caches audio attachments in media_cache', async () => {
    vi.spyOn(kesoku, 'rpc').mockResolvedValue({
      url: 'https://signed.invalid/clip.m4a',
      mime: 'audio/mp4',
      expires_at: Math.floor(Date.now() / 1000) + 900,
    } as never);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const url = await kesoku.resolveMedia({ object: 'media/s1/clip.m4a' }, { sessionId: 's1', mime: 'audio/mp4' });
    expect(url).toBe('https://signed.invalid/clip.m4a');
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await getMediaCacheStats()).count).toBe(0);
  });

  it('caches avatars under versioned avatar:${ref}@${rev} keys and misses on bumped rev', async () => {
    const rpc = vi
      .spyOn(kesoku, 'rpc')
      .mockResolvedValueOnce({ url: 'https://signed.invalid/av-v1.webp' } as never)
      .mockResolvedValueOnce({ url: 'https://signed.invalid/av-v2.webp' } as never);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/webp' }),
      blob: async () => new Blob([new Uint8Array(64)], { type: 'image/webp' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const v1 = await kesoku.resolveMedia({ ref: 'roles/asuka/avatar.webp' }, { kind: 'image', avatarRev: 1 });
    expect(v1).toBe('blob:resolve/1');
    expect(rpc).toHaveBeenCalledTimes(1);

    // After restart, rev 1 hits IDB with 0 RPCs.
    useStore.setState(initialState(), true);
    __mediaCacheTest.resetMemory();
    const v1Hit = await kesoku.resolveMedia({ ref: 'roles/asuka/avatar.webp' }, { kind: 'image', avatarRev: 1 });
    expect(v1Hit).toBe('blob:resolve/2');
    expect(rpc).toHaveBeenCalledTimes(1);

    // Bumped rev 2 misses cache and hydrates fresh URL.
    const v2 = await kesoku.resolveMedia({ ref: 'roles/asuka/avatar.webp' }, { kind: 'image', avatarRev: 2 });
    expect(v2).toBe('blob:resolve/3');
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('replaces cached GIF sticker on bumped rev, prunes old & legacy entries, and hits IDB with 0 RPCs when unchanged', async () => {
    // Seed a legacy unversioned cache entry plus an older revision.
    await putCachedImage(
      ['ref:roles/asuka/stickers/01_happy.gif', 'obj:media/s1/legacy.gif'],
      new Blob([new Uint8Array(64)], { type: 'image/gif' }),
      'image/gif',
    );
    const oldRevUrl = await putCachedImage(
      ['refv:roles/asuka/stickers/01_happy.gif@oldrev111111', 'obj:media/s1/old.gif'],
      new Blob([new Uint8Array(80)], { type: 'image/gif' }),
      'image/gif',
    );
    const revoked: string[] = [];
    const unsub = onMediaCacheRevoke((u) => revoked.push(u));

    const rpc = vi.spyOn(kesoku, 'rpc').mockResolvedValue({
      kind: 'image',
      object: 'media/s1/new.gif',
      url: 'https://signed.invalid/01_happy_v2.gif',
      mime: 'image/gif',
      rev: 'newrev222222',
    } as never);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/gif' }),
      blob: async () => new Blob([new Uint8Array(128)], { type: 'image/gif' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      // Bumped rev misses old cache, fetches new blob, and prunes old rev + legacy unversioned entry.
      const v2 = await kesoku.resolveMedia(
        { ref: 'roles/asuka/stickers/01_happy.gif', rev: 'newrev222222' },
        { sessionId: 's1' },
      );
      expect(v2).toMatch(/^blob:resolve\//);
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(revoked).toContain(oldRevUrl);
      expect(await getCachedImageUrl(['refv:roles/asuka/stickers/01_happy.gif@oldrev111111'])).toBeNull();
      expect(await getCachedImageUrl(['ref:roles/asuka/stickers/01_happy.gif'])).toBeNull();
      expect((await getMediaCacheStats()).count).toBe(1);

      // Unchanged rev hits IndexedDB with 0 RPCs & 0 network fetches even after restart.
      useStore.setState(initialState(), true);
      __mediaCacheTest.resetMemory();
      const v2Hit = await kesoku.resolveMedia(
        { ref: 'roles/asuka/stickers/01_happy.gif', rev: 'newrev222222' },
        { sessionId: 's1' },
      );
      expect(v2Hit).toMatch(/^blob:resolve\//);
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
    }
  });

  it('does not short-circuit live placeholder to unversioned ref cache, but hits versioned refv cache when rev matches', async () => {
    await putCachedImage(
      ['ref:roles/asuka/stickers/01_happy.gif'],
      new Blob([new Uint8Array(64)], { type: 'image/gif' }),
      'image/gif',
    );
    await putCachedImage(
      ['refv:roles/asuka/stickers/01_happy.gif@rev_cached'],
      new Blob([new Uint8Array(96)], { type: 'image/gif' }),
      'image/gif',
    );

    const rpc = vi.spyOn(kesoku, 'rpc');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/gif' }),
      blob: async () => new Blob([new Uint8Array(120)], { type: 'image/gif' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    // 1. Live placeholder WITH matching rev -> 0-RPC instant hit on versioned cache!
    actions.setMedia('ph_ver', { status: 'pending' });
    const verHit = await kesoku.resolveMedia(
      { placeholder_id: 'ph_ver', ref: 'roles/asuka/stickers/01_happy.gif', rev: 'rev_cached' },
      { sessionId: 's1' },
    );
    expect(verHit).toBe('blob:resolve/2');
    expect(rpc).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. Legacy live placeholder WITHOUT rev -> does NOT short-circuit to unversioned ref cache; waits for media.ready!
    actions.setMedia('ph_legacy', { status: 'pending' });
    const p = kesoku.resolveMedia(
      { placeholder_id: 'ph_legacy', ref: 'roles/asuka/stickers/01_happy.gif' },
      { sessionId: 's1' },
    );
    actions.applySessionEvent('s1', 'media.ready', {
      placeholder_id: 'ph_legacy',
      kind: 'image',
      object: 'media/s1/live_new.gif',
      ref: 'roles/asuka/stickers/01_happy.gif',
      url: 'https://signed.invalid/live_new.gif',
      mime: 'image/gif',
      rev: 'rev_live_new',
    });
    const liveUrl = await p;
    expect(liveUrl).toBe('blob:resolve/3');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useStore.getState().media['ph_legacy']?.rev).toBe('rev_live_new');
    expect(useStore.getState().media['ref:roles/asuka/stickers/01_happy.gif@rev_live_new']?.rev).toBe('rev_live_new');
  });

  it('refreshes Cast Sheet extensionless ref when media.hydrate returns obj:NEW (with or without rev) without poisoning obj:NEW', async () => {
    // Subcase A: engine returns obj:NEW without rev.
    const oldUrlA = await putCachedImage(
      ['ref:s1:Xiao Zhang', 'obj:OLD'],
      new Blob([new Uint8Array(64)], { type: 'image/webp' }),
      'image/webp',
    );
    const revokedA: string[] = [];
    const unsubA = onMediaCacheRevoke((u) => revokedA.push(u));
    const rpc = vi.spyOn(kesoku, 'rpc').mockResolvedValueOnce({
      kind: 'image',
      object: 'NEW',
      url: 'https://signed.invalid/xz_new.webp',
      mime: 'image/webp',
    } as never);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/webp' }),
      blob: async () => new Blob([new Uint8Array(128)], { type: 'image/webp' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const urlA = await kesoku.resolveMedia({ ref: 'Xiao Zhang' }, { sessionId: 's1' });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(urlA).toMatch(/^blob:resolve\//);
      expect(urlA).not.toBe(oldUrlA);
      expect(revokedA).toContain(oldUrlA);
      expect(await getCachedImageUrl(['ref:s1:Xiao Zhang'])).toBe(urlA);
      expect(await getCachedImageUrl(['obj:NEW'])).toBe(urlA);
      expect(await getCachedImageUrl(['obj:OLD'])).toBeNull();
    } finally {
      unsubA();
    }

    // Subcase B: engine returns obj:NEW2 WITH rev: 'xzrev2'.
    useStore.setState(initialState(), true);
    const prevUrlB = await getCachedImageUrl(['ref:s1:Xiao Zhang']);
    const revokedB: string[] = [];
    const unsubB = onMediaCacheRevoke((u) => revokedB.push(u));
    rpc.mockResolvedValueOnce({
      kind: 'image',
      object: 'NEW2',
      url: 'https://signed.invalid/xz_new2.webp',
      mime: 'image/webp',
      rev: 'xzrev2',
    } as never);

    try {
      const urlB = await kesoku.resolveMedia({ ref: 'Xiao Zhang' }, { sessionId: 's1' });
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(urlB).toMatch(/^blob:resolve\//);
      expect(urlB).not.toBe(prevUrlB);
      expect(revokedB).toContain(prevUrlB);
      expect(await getCachedImageUrl(['refv:s1:Xiao Zhang@xzrev2'])).toBe(urlB);
      expect(await getCachedImageUrl(['obj:NEW2'])).toBe(urlB);
      expect(await getCachedImageUrl(['ref:s1:Xiao Zhang'])).toBeNull();
      expect(useStore.getState().media['ref:Xiao Zhang@xzrev2']?.rev).toBe('xzrev2');
      expect(useStore.getState().media['ref:Xiao Zhang']?.rev).toBe('xzrev2');
    } finally {
      unsubB();
    }
  });

  it('does not prune a newer cached rev when an older object-backed message refreshes via media.refresh', async () => {
    const r2Url = await putCachedImage(
      ['refv:roles/asuka/stickers/01_happy.gif@r2', 'obj:media/s1/v2.gif'],
      new Blob([new Uint8Array(128)], { type: 'image/gif' }),
      'image/gif',
    );
    const rpc = vi.spyOn(kesoku, 'rpc').mockResolvedValueOnce({
      url: 'https://signed.invalid/v1.gif',
      expires_at: Math.floor(Date.now() / 1000) + 900,
    } as never);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/gif' }),
      blob: async () => new Blob([new Uint8Array(96)], { type: 'image/gif' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const r1Url = await kesoku.resolveMedia(
      { object: 'media/s1/v1.gif', ref: 'roles/asuka/stickers/01_happy.gif', rev: 'r1' },
      { sessionId: 's1' },
    );
    expect(rpc).toHaveBeenCalledWith('media.refresh', { object: 'media/s1/v1.gif' });
    expect(r1Url).toMatch(/^blob:resolve\//);
    // Newer revision r2 MUST remain intact in cache (no scroll ping-pong pruning).
    expect(await getCachedImageUrl(['refv:roles/asuka/stickers/01_happy.gif@r2'])).toBe(r2Url);
    expect(await getCachedImageUrl(['refv:roles/asuka/stickers/01_happy.gif@r1'])).toBe(r1Url);
  });
});
