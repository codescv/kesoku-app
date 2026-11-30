import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, purgeSessionFromDb } from '../src/lib/db';
import {
  MAX_SINGLE_IMAGE_BYTES,
  __mediaCacheTest,
  buildAuthoritativeMediaAliases,
  buildMediaAliases,
  clearMediaCache,
  fetchAndCacheImage,
  getCachedImageUrl,
  getMediaCacheStats,
  invalidateCachedImage,
  isAuthoritativeAlias,
  isImageMedia,
  onMediaCacheClear,
  onMediaCacheRevoke,
  peekCachedImageUrl,
  pruneOldAvatarRevs,
  pruneStaleRefRevs,
  purgeSessionMediaCache,
  putCachedImage,
  sanitizeMediaRev,
} from '../src/lib/mediaCache';

function makeBlob(size: number, type = 'image/png', fill = 65): Blob {
  const buf = new Uint8Array(size);
  buf.fill(fill);
  return new Blob([buf], { type });
}

let blobSeq = 0;
let revokedUrls: string[] = [];

beforeEach(async () => {
  blobSeq = 0;
  revokedUrls = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test/${++blobSeq}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u) => {
    revokedUrls.push(u);
  });
  await __mediaCacheTest.resetAll();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await __mediaCacheTest.resetAll();
});

describe('mediaCache', () => {
  it('builds stable logical aliases for avatars, global refs, session refs, and objects', () => {
    expect(buildMediaAliases({ ref: 'roles/asuka/avatar.webp', avatarRev: 3 })).toEqual(['avatar:roles/asuka/avatar.webp@3']);
    expect(buildMediaAliases({ ref: 'pkmn/0987.webp', sessionId: 's1' })).toEqual(['ref:pkmn/0987.webp']);
    expect(buildMediaAliases({ ref: 'characters/hero/p.png', sessionId: 's1' })).toEqual(['ref:characters/hero/p.png']);
    expect(buildMediaAliases({ ref: 'games/g1/cg.jpg', sessionId: 's1' })).toEqual(['ref:games/g1/cg.jpg']);
    expect(buildMediaAliases({ ref: 'photos/1.jpg', sessionId: 's1', object: 'media/s1/abc.jpg' })).toEqual([
      'ref:s1:photos/1.jpg',
      'obj:media/s1/abc.jpg',
    ]);
  });

  it('persists blobs in IndexedDB across simulated app restarts (in-memory reset)', async () => {
    const url1 = await putCachedImage(['obj:media/s1/a.png'], makeBlob(1024), 'image/png');
    expect(url1).toBe('blob:test/1');
    expect(peekCachedImageUrl(['obj:media/s1/a.png'])).toBe('blob:test/1');

    // Simulate page reload / app restart: memory maps are wiped, IDB remains intact.
    __mediaCacheTest.resetMemory();
    expect(peekCachedImageUrl(['obj:media/s1/a.png'])).toBeNull();

    const url2 = await getCachedImageUrl(['obj:media/s1/a.png']);
    expect(url2).toBe('blob:test/2');
    // Subsequent lookup hits in-memory blob map (same URL, no duplicate ObjectURL minted).
    expect(await getCachedImageUrl(['obj:media/s1/a.png'])).toBe('blob:test/2');
  });

  it('deduplicates storage across multiple aliases (live object+ref hit by history ref-only)', async () => {
    const aliases = buildMediaAliases({ object: 'media/s1/pic.webp', ref: 'gen/pic.webp', sessionId: 's1' });
    const url = await putCachedImage(aliases, makeBlob(2048, 'image/webp'), 'image/webp');
    expect(url).toMatch(/^blob:test\//);

    // Only ONE row in media_cache, TWO rows in media_aliases.
    expect(await db.media_cache.count()).toBe(1);
    expect(await db.media_aliases.count()).toBe(2);

    // After restart, history snapshot only has `ref` (no `object`).
    __mediaCacheTest.resetMemory();
    const historyHit = await getCachedImageUrl(['ref:s1:gen/pic.webp']);
    expect(historyHit).toMatch(/^blob:test\//);
    expect(await db.media_cache.count()).toBe(1);
  });

  it('auto-links newly provided aliases on cache hit so later ref-only lookups succeed', async () => {
    await putCachedImage(['obj:media/s1/u1.jpg'], makeBlob(512, 'image/jpeg'), 'image/jpeg');
    expect(await db.media_aliases.count()).toBe(1);

    // Live echo carries both object and ref -> hit on obj links ref.
    const hit = await getCachedImageUrl(['obj:media/s1/u1.jpg', 'ref:s1:uploads/u1.jpg']);
    expect(hit).toMatch(/^blob:test\//);

    // Wait a microtask for background alias bulkPut.
    await vi.waitFor(async () => expect(await db.media_aliases.count()).toBe(2));

    __mediaCacheTest.resetMemory();
    expect(await getCachedImageUrl(['ref:s1:uploads/u1.jpg'])).toMatch(/^blob:test\//);
  });

  it('evicts least-recently-used entries when exceeding configured byte limit and revokes evicted blob URLs', async () => {
    __mediaCacheTest.setLimitBytes(1000);

    const u1 = await putCachedImage(['ref:pkmn/1.png'], makeBlob(400), 'image/png');
    await db.media_cache.update('ref:pkmn/1.png', { accessedAt: 1000 });
    const u2 = await putCachedImage(['ref:pkmn/2.png'], makeBlob(400), 'image/png');
    await db.media_cache.update('ref:pkmn/2.png', { accessedAt: 2000 });

    // Writing a 400-byte entry pushes total to 1200 > 1000 -> evicts oldest (`ref:pkmn/1.png`).
    const u3 = await putCachedImage(['ref:pkmn/3.png'], makeBlob(400), 'image/png');
    expect(u1).toBeTruthy();
    expect(u2).toBeTruthy();
    expect(u3).toBeTruthy();

    expect(revokedUrls).toContain(u1);
    expect(revokedUrls).not.toContain(u2);
    expect(await getCachedImageUrl(['ref:pkmn/1.png'])).toBeNull();
    expect(await getCachedImageUrl(['ref:pkmn/2.png'])).toBe(u2);
    expect(await getCachedImageUrl(['ref:pkmn/3.png'])).toBe(u3);

    const stats = await getMediaCacheStats();
    expect(stats.count).toBe(2);
    expect(stats.bytes).toBe(800);
    expect(stats.limitBytes).toBe(1000);
  });

  it('handles QuotaExceededError gracefully by aggressively evicting and retrying once without throwing', async () => {
    await putCachedImage(['ref:pkmn/old1.png'], makeBlob(300), 'image/png');
    await db.media_cache.update('ref:pkmn/old1.png', { accessedAt: 100 });
    await putCachedImage(['ref:pkmn/old2.png'], makeBlob(300), 'image/png');
    await db.media_cache.update('ref:pkmn/old2.png', { accessedAt: 200 });

    const origPut = db.media_cache.put.bind(db.media_cache);
    let attempts = 0;
    vi.spyOn(db.media_cache, 'put').mockImplementation((...args) => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        return Promise.reject(err) as never;
      }
      return origPut(...args);
    });

    const url = await putCachedImage(['ref:pkmn/new.png'], makeBlob(300), 'image/png');
    expect(url).toMatch(/^blob:test\//);
    expect(attempts).toBe(2);
    // Oldest entry should have been aggressively evicted.
    expect(await getCachedImageUrl(['ref:pkmn/old1.png'])).toBeNull();
    expect(await getCachedImageUrl(['ref:pkmn/new.png'])).toBe(url);

    // If retry ALSO fails with QuotaExceededError, returns null and never throws.
    vi.spyOn(db.media_cache, 'put').mockImplementation(() => {
      const err = new Error('Still full');
      err.name = 'QuotaExceededError';
      return Promise.reject(err) as never;
    });
    await expect(putCachedImage(['ref:pkmn/fail.png'], makeBlob(200), 'image/png')).resolves.toBeNull();
  });

  it('prunes older avatar revisions while keeping the active revision', async () => {
    const v1 = await putCachedImage(['avatar:roles/asuka/avatar.webp@1'], makeBlob(256, 'image/webp'), 'image/webp');
    const v2 = await putCachedImage(['avatar:roles/asuka/avatar.webp@2'], makeBlob(256, 'image/webp'), 'image/webp');
    const other = await putCachedImage(['avatar:roles/rei/avatar.webp@1'], makeBlob(256, 'image/webp'), 'image/webp');

    await pruneOldAvatarRevs('roles/asuka/avatar.webp', 2);

    expect(revokedUrls).toContain(v1);
    expect(await getCachedImageUrl(['avatar:roles/asuka/avatar.webp@1'])).toBeNull();
    expect(await getCachedImageUrl(['avatar:roles/asuka/avatar.webp@2'])).toBe(v2);
    expect(await getCachedImageUrl(['avatar:roles/rei/avatar.webp@1'])).toBe(other);
  });

  it('rejects non-images, oversized blobs, non-2xx responses, and HTML/XML error payloads', async () => {
    expect(isImageMedia({ mime: 'audio/webm', filename: 'v.webm' })).toBe(false);
    expect(isImageMedia({ mime: 'video/mp4', filename: 'v.mp4' })).toBe(false);
    expect(isImageMedia({ mime: 'application/pdf', filename: 'doc.pdf' })).toBe(false);
    expect(isImageMedia({ mime: 'image/webp', filename: 'a.webp' })).toBe(true);

    expect(await putCachedImage(['obj:media/s1/v.webm'], makeBlob(100, 'audio/webm'), 'audio/webm')).toBeNull();
    expect(await putCachedImage(['obj:media/s1/err.png'], makeBlob(100, 'text/html'), 'text/html')).toBeNull();
    expect(await putCachedImage(['obj:media/s1/xml.png'], makeBlob(100, 'application/xml'), 'application/xml')).toBeNull();
    expect(await putCachedImage(['obj:media/s1/empty.png'], makeBlob(0, 'image/png'), 'image/png')).toBeNull();

    // Oversized blob (> 25 MiB) rejected without allocating 25 MiB in RAM via fake size.
    const huge = { size: MAX_SINGLE_IMAGE_BYTES + 1, type: 'image/png' } as Blob;
    expect(await putCachedImage(['obj:media/s1/huge.png'], huge, 'image/png')).toBeNull();

    // fetchAndCacheImage rejects 403 / XML error body and falls back to raw URL without caching.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 403,
        headers: new Headers({ 'content-type': 'application/xml' }),
        blob: async () => new Blob(['<Error>Expired</Error>'], { type: 'application/xml' }),
      })),
    );
    const signedErr = 'https://storage.invalid/expired.png?sig=1';
    expect(await fetchAndCacheImage(signedErr, ['obj:media/s1/expired.png'])).toBe(signedErr);
    expect((await getMediaCacheStats()).count).toBe(0);

    // Even HTTP 200 with text/html must never be cached.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        blob: async () => new Blob(['<html>Login</html>'], { type: 'text/html' }),
      })),
    );
    const htmlUrl = 'https://storage.invalid/login.png';
    expect(await fetchAndCacheImage(htmlUrl, ['obj:media/s1/login.png'])).toBe(htmlUrl);
    expect((await getMediaCacheStats()).count).toBe(0);
    vi.unstubAllGlobals();
  });

  it('deduplicates concurrent remote fetches and downloads once with cors + credentials omit', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/webp' }),
      blob: async () => makeBlob(512, 'image/webp'),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const aliases = ['obj:media/s1/dup.webp', 'ref:s1:dup.webp'];
    const [a, b] = await Promise.all([
      fetchAndCacheImage('https://cdn.invalid/dup.webp', aliases),
      fetchAndCacheImage('https://cdn.invalid/dup.webp', aliases),
    ]);

    expect(a).toMatch(/^blob:test\//);
    expect(b).toBe(a);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('https://cdn.invalid/dup.webp', { mode: 'cors', credentials: 'omit' });
    vi.unstubAllGlobals();
  });

  it('supports invalidateCachedImage, purgeSessionMediaCache, purgeSessionFromDb, and clearMediaCache', async () => {
    const uS1 = await putCachedImage(['ref:s1:p1.png', 'obj:media/s1/p1.png'], makeBlob(300), 'image/png');
    const uS2 = await putCachedImage(['ref:s2:p2.png', 'obj:media/s2/p2.png'], makeBlob(400), 'image/png');
    const uGlobal = await putCachedImage(['ref:pkmn/0025.webp'], makeBlob(500, 'image/webp'), 'image/webp');

    await invalidateCachedImage(['obj:media/s1/p1.png']);
    expect(revokedUrls).toContain(uS1);
    expect(await getCachedImageUrl(['ref:s1:p1.png'])).toBeNull();
    expect((await getMediaCacheStats()).count).toBe(2);

    // Re-add s1 image and verify purgeSessionFromDb cleans it without touching s2 or global refs.
    await putCachedImage(['ref:s1:p3.png'], makeBlob(200), 'image/png');
    await purgeSessionFromDb('s1');
    expect(await getCachedImageUrl(['ref:s1:p3.png'])).toBeNull();
    expect(await getCachedImageUrl(['ref:s2:p2.png'])).toBe(uS2);
    expect(await getCachedImageUrl(['ref:pkmn/0025.webp'])).toBe(uGlobal);

    // Direct purgeSessionMediaCache cleans s2.
    await purgeSessionMediaCache('s2');
    expect(await getCachedImageUrl(['ref:s2:p2.png'])).toBeNull();
    expect(await getCachedImageUrl(['ref:pkmn/0025.webp'])).toBe(uGlobal);

    // clearMediaCache clears remaining entries and notifies listeners.
    const onClear = vi.fn();
    const unsub = onMediaCacheClear(onClear);
    await clearMediaCache();
    unsub();
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(await getMediaCacheStats()).toEqual({ bytes: 0, count: 0, limitBytes: __mediaCacheTest.getLimitBytes() });
  });

  it('sanitizes rev tokens and builds unambiguous refv: versioned aliases while keeping avatarRev precedence', () => {
    expect(sanitizeMediaRev('  a1b2\nc3\t\x07d4  ')).toBe('a1b2c3d4');
    expect(sanitizeMediaRev('   \r\n\t  ')).toBeUndefined();
    expect(sanitizeMediaRev('x'.repeat(100))).toHaveLength(64);

    expect(buildMediaAliases({ ref: 'roles/asuka/stickers/01_happy.gif', sessionId: 's1', rev: 'deadbeef1234' })).toEqual([
      'refv:roles/asuka/stickers/01_happy.gif@deadbeef1234',
    ]);
    expect(buildMediaAliases({ ref: 'photos/1.jpg', sessionId: 's1', rev: 'rev1', object: 'media/s1/o1.jpg' })).toEqual([
      'refv:s1:photos/1.jpg@rev1',
      'obj:media/s1/o1.jpg',
    ]);
    expect(buildMediaAliases({ ref: 'photos/1.jpg', rev: 'rev1' })).toEqual(['refv:photos/1.jpg@rev1']);
    // avatarRev takes precedence over string rev.
    expect(buildMediaAliases({ ref: 'roles/asuka/avatar.webp', avatarRev: 5, rev: 'ignored' })).toEqual([
      'avatar:roles/asuka/avatar.webp@5',
    ]);
  });

  it('never misclassifies unversioned refs containing @ (logo@2x.png, Mika@home, icon@hover) as authoritative', async () => {
    expect(isAuthoritativeAlias('ref:assets/logo@2x.png')).toBe(false);
    expect(isAuthoritativeAlias('ref:s1:assets/logo@2x.png')).toBe(false);
    expect(isAuthoritativeAlias('ref:s1:icon@2x')).toBe(false);
    expect(isAuthoritativeAlias('ref:s1:Mika@home')).toBe(false);
    expect(isAuthoritativeAlias('ref:roles/a/icon@hover')).toBe(false);
    expect(isAuthoritativeAlias('ref:s1:Xiao Zhang@school.png')).toBe(false);
    expect(isAuthoritativeAlias('ref:s1:user@host.com/pic.png')).toBe(false);
    expect(isAuthoritativeAlias('ref:s1:Xiao Zhang')).toBe(false);

    expect(isAuthoritativeAlias('obj:media/s1/NEW.webp')).toBe(true);
    expect(isAuthoritativeAlias('avatar:roles/asuka/avatar.webp@3')).toBe(true);
    expect(isAuthoritativeAlias('refv:roles/asuka/stickers/01_happy.gif@a1b2c3d4e5f6')).toBe(true);
    expect(isAuthoritativeAlias('refv:s1:assets/logo@2x.png@a1b2c3d4e5f6')).toBe(true);

    expect(buildAuthoritativeMediaAliases({ ref: 'assets/logo@2x.png', sessionId: 's1' })).toEqual([]);
    expect(buildAuthoritativeMediaAliases({ ref: 'Mika@home', sessionId: 's1' })).toEqual([]);
    expect(buildAuthoritativeMediaAliases({ ref: 'assets/logo@2x.png', sessionId: 's1', rev: 'a1b2c3d4e5f6' })).toEqual([
      'refv:s1:assets/logo@2x.png@a1b2c3d4e5f6',
    ]);
    expect(buildAuthoritativeMediaAliases({ ref: 'Xiao Zhang', sessionId: 's1', object: 'media/s1/NEW.webp' })).toEqual([
      'obj:media/s1/NEW.webp',
    ]);

    // Even without an explicit `authoritative` option, fetchAndCacheImage on `ref:s1:Mika@home` + `obj:NEW`
    // must NOT short-circuit to stale `obj:OLD`!
    const oldUrl = await putCachedImage(['ref:s1:Mika@home', 'obj:OLD_MIKA'], makeBlob(200, 'image/webp', 1), 'image/webp');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/webp' }),
      blob: async () => makeBlob(350, 'image/webp', 2),
    }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const newUrl = await fetchAndCacheImage('https://cdn.invalid/mika_new.webp', ['ref:s1:Mika@home', 'obj:NEW_MIKA']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(newUrl).not.toBe(oldUrl);
      expect(revokedUrls).toContain(oldUrl);
      expect(await getCachedImageUrl(['ref:s1:Mika@home'])).toBe(newUrl);
      expect(await getCachedImageUrl(['obj:OLD_MIKA'])).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('re-points stale unversioned ref on new authoritative obj without poisoning obj:NEW and revokes old blob URL', async () => {
    const oldBlob = makeBlob(300, 'image/webp', 1);
    const newBlob = makeBlob(500, 'image/webp', 2);
    const oldUrl = await putCachedImage(['ref:s1:Xiao Zhang', 'obj:OLD'], oldBlob, 'image/webp');
    expect(oldUrl).toBe('blob:test/1');

    const revoked: string[] = [];
    const unsub = onMediaCacheRevoke((u) => revoked.push(u));
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/webp' }),
      blob: async () => newBlob,
    }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const newUrl = await fetchAndCacheImage('https://cdn.invalid/new.webp', ['ref:s1:Xiao Zhang', 'obj:NEW'], {
        authoritative: ['obj:NEW'],
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(newUrl).toBe('blob:test/2');
      expect(revokedUrls).toContain(oldUrl);
      expect(revoked).toContain(oldUrl);

      // `ref:s1:Xiao Zhang` now points to `obj:NEW`, `obj:OLD` is gone, and `obj:NEW` stores the NEW bytes.
      expect(await getCachedImageUrl(['ref:s1:Xiao Zhang'])).toBe(newUrl);
      expect(await getCachedImageUrl(['obj:NEW'])).toBe(newUrl);
      expect(await getCachedImageUrl(['obj:OLD'])).toBeNull();
      const row = await db.media_cache.get('obj:NEW');
      expect(row?.bytes).toBe(500);
      expect((await getMediaCacheStats()).count).toBe(1);
    } finally {
      unsub();
      vi.unstubAllGlobals();
    }
  });

  it('does not attach a new authoritative inflight fetch to an older fetch sharing an unversioned ref', async () => {
    let resolveOld!: () => void;
    const oldGate = new Promise<void>((r) => {
      resolveOld = r;
    });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('old')) await oldGate;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/webp' }),
        blob: async () => makeBlob(url.includes('old') ? 200 : 400, 'image/webp'),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const pOld = fetchAndCacheImage('https://cdn.invalid/old.webp', ['ref:s1:Xiao Zhang', 'obj:OLD'], {
        authoritative: ['obj:OLD'],
      });
      const pNew = fetchAndCacheImage('https://cdn.invalid/new.webp', ['ref:s1:Xiao Zhang', 'obj:NEW'], {
        authoritative: ['obj:NEW'],
      });
      const newUrl = await pNew;
      resolveOld();
      const oldUrl = await pOld;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(newUrl).not.toBe(oldUrl);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('prunes older refv revisions and legacy unversioned ref while keeping active rev, unrelated @-files, and newer revs intact', async () => {
    const legacy = await putCachedImage(['ref:roles/asuka/stickers/01_happy.gif', 'obj:OLD0'], makeBlob(100, 'image/gif'), 'image/gif');
    const rev1 = await putCachedImage(['refv:roles/asuka/stickers/01_happy.gif@r1', 'obj:OLD1'], makeBlob(150, 'image/gif'), 'image/gif');
    const rev2 = await putCachedImage(['refv:roles/asuka/stickers/01_happy.gif@r2', 'obj:NEW2'], makeBlob(200, 'image/gif'), 'image/gif');
    const other = await putCachedImage(['refv:roles/asuka/stickers/02_sad.gif@r1'], makeBlob(120, 'image/gif'), 'image/gif');

    // Unrelated files whose names start with `Xiao Zhang@`: must NEVER be pruned by `pruneStaleRefRevs('Xiao Zhang', ...)`.
    const xzSchool = await putCachedImage(['ref:s1:Xiao Zhang@school.png'], makeBlob(140, 'image/png'), 'image/png');
    const xzSchoolVer = await putCachedImage(['refv:s1:Xiao Zhang@school.png@r1'], makeBlob(160, 'image/png'), 'image/png');
    const xzOld = await putCachedImage(['refv:s1:Xiao Zhang@r1'], makeBlob(130, 'image/webp'), 'image/webp');
    const xzNew = await putCachedImage(['refv:s1:Xiao Zhang@r2'], makeBlob(170, 'image/webp'), 'image/webp');

    await pruneStaleRefRevs('roles/asuka/stickers/01_happy.gif', 'r2', 's1');
    await pruneStaleRefRevs('Xiao Zhang', 'r2', 's1');

    expect(revokedUrls).toContain(legacy);
    expect(revokedUrls).toContain(rev1);
    expect(revokedUrls).toContain(xzOld);
    expect(revokedUrls).not.toContain(rev2);
    expect(revokedUrls).not.toContain(other);
    expect(revokedUrls).not.toContain(xzSchool);
    expect(revokedUrls).not.toContain(xzSchoolVer);
    expect(revokedUrls).not.toContain(xzNew);

    expect(await getCachedImageUrl(['ref:roles/asuka/stickers/01_happy.gif'])).toBeNull();
    expect(await getCachedImageUrl(['refv:roles/asuka/stickers/01_happy.gif@r1'])).toBeNull();
    expect(await getCachedImageUrl(['obj:OLD0'])).toBeNull();
    expect(await getCachedImageUrl(['obj:OLD1'])).toBeNull();
    expect(await getCachedImageUrl(['refv:roles/asuka/stickers/01_happy.gif@r2'])).toBe(rev2);
    expect(await getCachedImageUrl(['refv:roles/asuka/stickers/02_sad.gif@r1'])).toBe(other);
    expect(await getCachedImageUrl(['ref:s1:Xiao Zhang@school.png'])).toBe(xzSchool);
    expect(await getCachedImageUrl(['refv:s1:Xiao Zhang@school.png@r1'])).toBe(xzSchoolVer);
    expect(await getCachedImageUrl(['refv:s1:Xiao Zhang@r1'])).toBeNull();
    expect(await getCachedImageUrl(['refv:s1:Xiao Zhang@r2'])).toBe(xzNew);

    // Older already-seen revision r1 remounting later must NOT prune newer revision r2 (A4).
    const rev1Again = await putCachedImage(['refv:roles/asuka/stickers/01_happy.gif@r1'], makeBlob(150, 'image/gif'), 'image/gif');
    await pruneStaleRefRevs('roles/asuka/stickers/01_happy.gif', 'r1', 's1');
    expect(await getCachedImageUrl(['refv:roles/asuka/stickers/01_happy.gif@r2'])).toBe(rev2);
    expect(await getCachedImageUrl(['refv:roles/asuka/stickers/01_happy.gif@r1'])).toBe(rev1Again);

    // purgeSessionMediaCache also purges `refv:<sid>:*` rows.
    await purgeSessionMediaCache('s1');
    expect(await getCachedImageUrl(['refv:s1:Xiao Zhang@r2'])).toBeNull();
    expect(await getCachedImageUrl(['refv:roles/asuka/stickers/01_happy.gif@r2'])).toBe(rev2);
  });

  it('recognizes image extensions on versioned refv aliases even when mime is application/octet-stream', async () => {
    const url = await putCachedImage(
      ['refv:roles/asuka/stickers/01_happy.gif@deadbeef1234'],
      makeBlob(128, 'application/octet-stream'),
      'application/octet-stream',
    );
    expect(url).toMatch(/^blob:test\//);
    expect(
      await putCachedImage(
        ['refv:s1:clip.m4a@deadbeef1234'],
        makeBlob(128, 'application/octet-stream'),
        'application/octet-stream',
      ),
    ).toBeNull();
  });
});
