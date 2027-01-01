import { LIMITS } from '@kesoku/protocol';
import { db } from './db';
import { isSameOriginUrl, rewriteHostMediaUrl } from './hostBridge';

/** Default persistent image cache cap: 1 GiB (configurable for tests). */
export const MAX_MEDIA_CACHE_BYTES = 1024 * 1024 * 1024;
/** Maximum single image blob eligible for persistent caching (25 MiB). */
export const MAX_SINGLE_IMAGE_BYTES = LIMITS.MESSAGE_MEDIA_MAX_BYTES;

const TOUCH_THROTTLE_MS = 60_000;
const GLOBAL_REF_PREFIX_RE = /^(roles|user|pkmn|characters|games)\//;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|heic|heif|bmp|avif)$/i;
const AUDIO_EXT_RE = /\.(m4a|webm|wav|mp3|ogg|oga|opus|aac|flac)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|m4v|mkv|avi|ogv)$/i;
const REJECTED_MIME_RE = /^(text\/|audio\/|video\/|application\/(xml|xhtml\+xml|json|pdf|zip|javascript))/i;

let maxCacheBytes = MAX_MEDIA_CACHE_BYTES;
/** Monotonic generation bumped on `clearMediaCache()` / `resetMemory()` to cancel late in-flight writes. */
let cacheEpoch = 0;

/** In-memory blob: URL map keyed by canonical `media_cache.id`. */
const idToBlobUrl = new Map<string, string>();
/** Set of currently live (non-revoked) `blob:` URLs minted by this cache. */
const liveBlobUrls = new Set<string>();
/** In-memory alias -> canonical `media_cache.id` map. */
const aliasToId = new Map<string, string>();
/** Last IndexedDB `accessedAt` write timestamp per `media_cache.id` (for 60s throttling). */
const lastTouchAt = new Map<string, number>();
/** Deduplicate concurrent remote fetches by alias. */
const inflight = new Map<string, Promise<string>>();
/** Newest revision seen per ref base (guards against older remounted messages pruning a newer rev). */
const latestRevByBase = new Map<string, string>();
/** Set of revisions already seen per ref base so re-encountering an older rev never overwrites `latestRevByBase`. */
const seenRevsByBase = new Map<string, Set<string>>();
/** Listeners notified when `clearMediaCache()` runs (e.g., avatar / store caches). */
const clearListeners = new Set<() => void>();
/** Listeners notified whenever a single cached `blob:` URL is revoked (eviction, invalidate, prune, purge, clear). */
const revokeListeners = new Set<(url: string) => void>();

export interface MediaCacheStats {
  bytes: number;
  count: number;
  limitBytes: number;
}

export function onMediaCacheClear(cb: () => void): () => void {
  clearListeners.add(cb);
  return () => {
    clearListeners.delete(cb);
  };
}

export function onMediaCacheRevoke(cb: (url: string) => void): () => void {
  revokeListeners.add(cb);
  return () => {
    revokeListeners.delete(cb);
  };
}

/** True when `url` is a live (non-revoked) `blob:` URL currently owned by the image cache. */
export function isLiveCachedBlobUrl(url: string): boolean {
  return liveBlobUrls.has(url);
}

function stripUrlQuery(input: string): string {
  const hash = input.indexOf('#');
  const noHash = hash >= 0 ? input.slice(0, hash) : input;
  const q = noHash.indexOf('?');
  return q >= 0 ? noHash.slice(0, q) : noHash;
}

function normalizeMime(mime?: string | null): string {
  return (mime ?? '').split(';')[0].trim().toLowerCase();
}

function normalizeAliases(aliases: readonly (string | undefined | null)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of aliases) {
    const a = typeof raw === 'string' ? raw.trim() : '';
    if (a && !seen.has(a)) {
      seen.add(a);
      out.push(a);
    }
  }
  return out;
}

/** True when a media descriptor refers to an image (by MIME or file extension; never audio/video/documents). */
export function isImageMedia(input: { mime?: string; object?: string; ref?: string; url?: string; filename?: string }): boolean {
  const m = normalizeMime(input.mime);
  if (m) {
    if (m.startsWith('image/')) return true;
    if (m !== 'application/octet-stream') return false;
  }
  for (const candidate of [input.filename, input.object, input.ref, input.url]) {
    if (!candidate) continue;
    const clean = stripUrlQuery(candidate);
    if (AUDIO_EXT_RE.test(clean) || VIDEO_EXT_RE.test(clean)) return false;
    if (IMAGE_EXT_RE.test(clean)) return true;
  }
  return false;
}

/** Sanitize a media revision token (trim, strip control/whitespace chars, cap at 64 chars). */
export function sanitizeMediaRev(rev?: string | null): string | undefined {
  if (typeof rev !== 'string') return undefined;
  const cleaned = rev.replace(/[\u0000-\u001f\u007f\s]+/g, '').trim().slice(0, 64);
  return cleaned || undefined;
}

function refBaseSuffix(ref: string, sessionId?: string): string {
  if (GLOBAL_REF_PREFIX_RE.test(ref)) return ref;
  if (sessionId) return `${sessionId}:${ref}`;
  return ref;
}

function refAliasBase(ref: string, sessionId?: string): string {
  return `ref:${refBaseSuffix(ref, sessionId)}`;
}

function parseRefvAlias(alias: string): { base: string; rev: string } | null {
  if (!alias.startsWith('refv:')) return null;
  const at = alias.lastIndexOf('@');
  if (at <= 'refv:'.length || at >= alias.length - 1) return null;
  return { base: alias.slice('refv:'.length, at), rev: alias.slice(at + 1) };
}

/**
 * Record a revision seen for `base`. Returns `true` when `rev` is newly discovered or matches the latest rev;
 * returns `false` when `rev` is an older already-seen revision superseded by a newer rev.
 */
function noteRefRev(base: string, rev: string): boolean {
  let seen = seenRevsByBase.get(base);
  if (!seen) {
    seen = new Set<string>();
    seenRevsByBase.set(base, seen);
  }
  if (!seen.has(rev)) {
    seen.add(rev);
    latestRevByBase.set(base, rev);
    return true;
  }
  return latestRevByBase.get(base) === rev;
}

/**
 * True when an alias uniquely identifies immutable/versioned content (`obj:*`, `avatar:*@*`, or `refv:*@*`).
 * Unversioned `ref:` aliases (including filenames with `@` like `assets/logo@2x.png`, `Mika@home`, `icon@hover`)
 * are NEVER classified as authoritative.
 */
export function isAuthoritativeAlias(alias: string): boolean {
  if (alias.startsWith('obj:') && alias.length > 4) return true;
  if (alias.startsWith('avatar:')) {
    const at = alias.lastIndexOf('@');
    return at > 'avatar:'.length && at < alias.length - 1;
  }
  if (alias.startsWith('refv:')) {
    const at = alias.lastIndexOf('@');
    return at > 'refv:'.length && at < alias.length - 1;
  }
  return false;
}

function isCacheableImageMime(mime: string, aliases: readonly string[], url?: string): boolean {
  const m = normalizeMime(mime);
  if (m) {
    if (REJECTED_MIME_RE.test(m) || m.includes('xml') || m.includes('html')) return false;
    if (m.startsWith('image/')) return true;
    if (m !== 'application/octet-stream') return false;
  }
  for (const candidate of [...aliases, url]) {
    if (!candidate) continue;
    const clean = stripUrlQuery(candidate);
    if (AUDIO_EXT_RE.test(clean) || VIDEO_EXT_RE.test(clean)) return false;
    if (IMAGE_EXT_RE.test(clean)) return true;
    if (/^(avatar|refv):/.test(clean)) {
      const at = clean.lastIndexOf('@');
      const colon = clean.indexOf(':');
      if (at > colon + 1 && at < clean.length - 1) {
        const base = clean.slice(0, at);
        if (AUDIO_EXT_RE.test(base) || VIDEO_EXT_RE.test(base)) return false;
        if (IMAGE_EXT_RE.test(base)) return true;
      }
    }
  }
  return false;
}

/**
 * Build stable logical cache keys that survive 15-minute signed URL rotation:
 * - Avatars with numeric revision: `avatar:${ref}@${avatarRev}`
 * - Versioned refs (`rev`): `refv:${ref}@${rev}` (global) or `refv:${sessionId}:${ref}@${rev}` (session-scoped)
 * - Global shared refs (`roles/`, `user/`, `pkmn/`, `characters/`, `games/`): `ref:${ref}`
 * - Session-scoped refs: `ref:${sessionId}:${ref}`
 * - Relay objects: `obj:${object}`
 */
export function buildMediaAliases(opts: {
  object?: string;
  ref?: string;
  sessionId?: string;
  avatarRev?: number;
  rev?: string;
}): string[] {
  const out: string[] = [];
  const ref = opts.ref?.trim();
  const rev = sanitizeMediaRev(opts.rev);
  if (ref) {
    if (opts.avatarRev !== undefined) {
      out.push(`avatar:${ref}@${opts.avatarRev}`);
    } else if (rev) {
      out.push(`refv:${refBaseSuffix(ref, opts.sessionId)}@${rev}`);
    } else {
      out.push(refAliasBase(ref, opts.sessionId));
    }
  }
  if (opts.object) {
    out.push(`obj:${opts.object}`);
  }
  return normalizeAliases(out);
}

/**
 * Build ONLY authoritative (immutable/versioned) aliases from a media descriptor.
 * Never returns an unversioned mutable `ref:` alias (even when a filename contains `@`, like `assets/logo@2x.png`).
 */
export function buildAuthoritativeMediaAliases(opts: {
  object?: string;
  ref?: string;
  sessionId?: string;
  avatarRev?: number;
  rev?: string;
}): string[] {
  const out: string[] = [];
  const ref = opts.ref?.trim();
  const rev = sanitizeMediaRev(opts.rev);
  if (ref) {
    if (opts.avatarRev !== undefined) {
      out.push(`avatar:${ref}@${opts.avatarRev}`);
    } else if (rev) {
      out.push(`refv:${refBaseSuffix(ref, opts.sessionId)}@${rev}`);
    }
  }
  if (opts.object) {
    out.push(`obj:${opts.object}`);
  }
  return normalizeAliases(out);
}

function canMintObjectUrl(): boolean {
  return typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
}

function mintBlobUrl(id: string, blob: Blob): string | null {
  const existing = idToBlobUrl.get(id);
  if (existing) return existing;
  if (!canMintObjectUrl()) return null;
  const url = URL.createObjectURL(blob);
  idToBlobUrl.set(id, url);
  liveBlobUrls.add(url);
  return url;
}

function revokeId(id: string): void {
  const url = idToBlobUrl.get(id);
  if (url) {
    liveBlobUrls.delete(url);
    idToBlobUrl.delete(id);
    try {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url);
      }
    } catch {
      /* ignore revoke failure */
    }
    for (const cb of revokeListeners) {
      try {
        cb(url);
      } catch {
        /* ignore listener error */
      }
    }
  }
  lastTouchAt.delete(id);
  for (const [alias, targetId] of aliasToId.entries()) {
    if (targetId === id) aliasToId.delete(alias);
  }
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number; inner?: { name?: string; code?: number } };
  return (
    e.name === 'QuotaExceededError' ||
    e.code === 22 ||
    e.inner?.name === 'QuotaExceededError' ||
    e.inner?.code === 22
  );
}

function touchLruThrottled(id: string, previousAccessedAt?: number): void {
  const now = Date.now();
  const last = Math.max(lastTouchAt.get(id) ?? 0, previousAccessedAt ?? 0);
  if (now - last < TOUCH_THROTTLE_MS) return;
  lastTouchAt.set(id, now);
  void db.media_cache.update(id, { accessedAt: now }).catch(() => {});
}

function linkAliasesInMemory(id: string, aliases: readonly string[]): string[] {
  const newlyLinked: string[] = [];
  for (const alias of aliases) {
    if (aliasToId.get(alias) !== id) {
      aliasToId.set(alias, id);
      newlyLinked.push(alias);
    }
  }
  return newlyLinked;
}

function resolveAliasGroups(
  aliases: readonly string[],
  explicitAuthoritative?: readonly string[],
): { keys: string[]; authKeys: string[]; nonAuthKeys: string[]; lookupKeys: string[] } {
  const keys = normalizeAliases(explicitAuthoritative ? [...aliases, ...explicitAuthoritative] : aliases);
  const authKeys =
    explicitAuthoritative !== undefined ? normalizeAliases(explicitAuthoritative) : keys.filter(isAuthoritativeAlias);
  const authSet = new Set(authKeys);
  const nonAuthKeys = keys.filter((k) => !authSet.has(k));
  const lookupKeys = authKeys.length > 0 ? authKeys : keys;
  return { keys, authKeys, nonAuthKeys, lookupKeys };
}

function isSupersededRemainingAlias(alias: string, nonAuthKeys: readonly string[]): boolean {
  if (alias.startsWith('obj:')) return true;
  return nonAuthKeys.some((base) => {
    if (!base.startsWith('ref:')) return false;
    const prefix = `refv:${base.slice(4)}@`;
    return alias.startsWith(prefix) && alias.lastIndexOf('@') === prefix.length - 1;
  });
}

/** Synchronous in-memory cache peek for 0ms initial render (e.g., right after Composer upload). */
export function peekCachedImageUrl(
  aliases: readonly string[],
  opts: { authoritative?: readonly string[] } = {},
): string | null {
  const { keys, lookupKeys } = resolveAliasGroups(aliases, opts.authoritative);
  for (const alias of lookupKeys) {
    const id = aliasToId.get(alias);
    if (!id) continue;
    const url = idToBlobUrl.get(id);
    if (url) {
      const missing = linkAliasesInMemory(id, keys);
      if (missing.length) {
        void db.media_aliases.bulkPut(missing.map((a) => ({ alias: a, targetId: id }))).catch(() => {});
      }
      touchLruThrottled(id);
      return url;
    }
  }
  return null;
}

/** Look up any alias in memory or IndexedDB, returning a reusable `blob:` URL (0 RPCs, 0 network). */
export async function getCachedImageUrl(
  aliases: readonly string[],
  opts: { authoritative?: readonly string[] } = {},
): Promise<string | null> {
  const { keys, lookupKeys } = resolveAliasGroups(aliases, opts.authoritative);
  if (!keys.length) return null;

  const memHit = peekCachedImageUrl(keys, opts);
  if (memHit) return memHit;

  const myEpoch = cacheEpoch;
  const lookupSet = new Set(lookupKeys);
  try {
    const aliasRows = await db.media_aliases.bulkGet(keys);
    if (myEpoch !== cacheEpoch) return null;
    let targetId: string | undefined;
    for (let i = 0; i < keys.length; i++) {
      if (!lookupSet.has(keys[i])) continue;
      if (aliasRows[i]?.targetId) {
        targetId = aliasRows[i]!.targetId;
        break;
      }
    }
    if (!targetId) {
      const directRows = await db.media_cache.bulkGet(lookupKeys);
      if (myEpoch !== cacheEpoch) return null;
      const hit = directRows.find((r) => Boolean(r));
      if (hit) targetId = hit.id;
    }
    if (!targetId) return null;

    const entry = await db.media_cache.get(targetId);
    if (myEpoch !== cacheEpoch) return null;
    if (!entry) {
      // Clean up orphaned aliases pointing to missing blob row.
      await db.media_aliases.where('targetId').equals(targetId).delete().catch(() => {});
      return null;
    }

    const url = mintBlobUrl(entry.id, entry.blob);
    if (!url) return null;

    linkAliasesInMemory(entry.id, keys);
    const missingAliases = keys.filter((k, idx) => aliasRows[idx]?.targetId !== entry.id);
    if (missingAliases.length && myEpoch === cacheEpoch) {
      void db.media_aliases.bulkPut(missingAliases.map((alias) => ({ alias, targetId: entry.id }))).catch(() => {});
    }
    touchLruThrottled(entry.id, entry.accessedAt);
    return url;
  } catch {
    return null;
  }
}

async function repointNonAuthAliases(
  targetId: string,
  nonAuthKeys: readonly string[],
  expectedEpoch: number,
): Promise<void> {
  if (!nonAuthKeys.length || expectedEpoch !== cacheEpoch) return;
  const needsCheck = nonAuthKeys.some((k) => aliasToId.get(k) !== targetId);
  if (!needsCheck) return;
  try {
    const rows = await db.media_aliases.bulkGet([...nonAuthKeys]);
    if (expectedEpoch !== cacheEpoch) return;
    const oldTargetIds = normalizeAliases(rows.map((r) => r?.targetId)).filter((tid) => tid !== targetId);
    const removedIds: string[] = [];
    const nonAuthSet = new Set(nonAuthKeys);
    await db.transaction('rw', [db.media_cache, db.media_aliases], async () => {
      if (expectedEpoch !== cacheEpoch) return;
      await db.media_aliases.bulkPut(nonAuthKeys.map((alias) => ({ alias, targetId })));
      for (const oldId of oldTargetIds) {
        const remaining = (await db.media_aliases.where('targetId').equals(oldId).toArray()).filter(
          (r) => !nonAuthSet.has(r.alias),
        );
        if (remaining.every((r) => isSupersededRemainingAlias(r.alias, nonAuthKeys))) {
          removedIds.push(oldId);
        }
      }
      if (removedIds.length) {
        await db.media_cache.bulkDelete(removedIds);
        await db.media_aliases.where('targetId').anyOf(removedIds).delete();
      }
    });
    if (expectedEpoch !== cacheEpoch) return;
    linkAliasesInMemory(targetId, nonAuthKeys);
    for (const oldId of removedIds) revokeId(oldId);
  } catch {
    /* ignore IDB error */
  }
}

async function evictByTargetIds(evictIds: string[]): Promise<void> {
  if (!evictIds.length) return;
  await db.transaction('rw', [db.media_cache, db.media_aliases], async () => {
    await db.media_cache.bulkDelete(evictIds);
    await db.media_aliases.where('targetId').anyOf(evictIds).delete();
  });
  for (const id of evictIds) revokeId(id);
}

async function writeCacheEntry(
  id: string,
  aliases: string[],
  blob: Blob,
  mime: string,
  bytes: number,
  now: number,
  staleIdsToDrop: string[],
  supersededCandidateIds: string[],
  nonAuthKeys: string[],
  expectedEpoch: number,
): Promise<{ committed: boolean; removedIds: string[] }> {
  const evictedIds: string[] = [];
  const droppedSupersededIds: string[] = [];
  let committed = false;
  const aliasSet = new Set(aliases);
  await db.transaction('rw', [db.media_cache, db.media_aliases], async () => {
    if (expectedEpoch !== cacheEpoch) return;
    for (const candId of supersededCandidateIds) {
      const rows = await db.media_aliases.where('targetId').equals(candId).toArray();
      const remaining = rows.filter((r) => !aliasSet.has(r.alias));
      if (remaining.every((r) => isSupersededRemainingAlias(r.alias, nonAuthKeys))) {
        droppedSupersededIds.push(candId);
      }
    }
    const allStaleIds = normalizeAliases([...staleIdsToDrop, ...droppedSupersededIds]);
    if (allStaleIds.length) {
      await db.media_cache.bulkDelete(allStaleIds);
      await db.media_aliases.where('targetId').anyOf(allStaleIds).delete();
    }

    // Stream metadata only via `each` so we never hold all Blob references in memory at once.
    const meta: Array<{ id: string; bytes: number }> = [];
    let totalBytes = 0;
    await db.media_cache.orderBy('accessedAt').each((row) => {
      if (row.id !== id) {
        meta.push({ id: row.id, bytes: row.bytes });
        totalBytes += row.bytes;
      }
    });

    if (expectedEpoch !== cacheEpoch) return;

    if (totalBytes + bytes > maxCacheBytes) {
      let current = totalBytes;
      for (const row of meta) {
        if (current + bytes <= maxCacheBytes) break;
        evictedIds.push(row.id);
        current -= row.bytes;
      }
      if (evictedIds.length) {
        await db.media_cache.bulkDelete(evictedIds);
        await db.media_aliases.where('targetId').anyOf(evictedIds).delete();
      }
    }

    if (expectedEpoch !== cacheEpoch) return;

    await db.media_cache.put({
      id,
      blob,
      mime,
      bytes,
      createdAt: now,
      accessedAt: now,
    });
    await db.media_aliases.bulkPut(aliases.map((alias) => ({ alias, targetId: id })));
    committed = true;
  });
  return { committed, removedIds: normalizeAliases([...staleIdsToDrop, ...droppedSupersededIds, ...evictedIds]) };
}

async function evictAggressively(minBytesToFree: number, keepId: string): Promise<void> {
  const candidates: Array<{ id: string; bytes: number }> = [];
  await db.media_cache.orderBy('accessedAt').each((row) => {
    if (row.id !== keepId) candidates.push({ id: row.id, bytes: row.bytes });
  });
  if (!candidates.length) return;
  const totalBytes = candidates.reduce((acc, r) => acc + r.bytes, 0);
  const targetFree = Math.max(minBytesToFree, Math.ceil(totalBytes / 2));
  let freed = 0;
  const evictIds: string[] = [];
  for (const row of candidates) {
    evictIds.push(row.id);
    freed += row.bytes;
    if (freed >= targetFree && evictIds.length >= Math.ceil(candidates.length / 2)) break;
  }
  await evictByTargetIds(evictIds);
}

async function putCachedImageInternal(
  aliases: readonly string[],
  blob: Blob,
  mime: string | undefined,
  expectedEpoch: number,
  explicitAuthoritative?: readonly string[],
): Promise<string | null> {
  const { keys, authKeys, nonAuthKeys } = resolveAliasGroups(aliases, explicitAuthoritative);
  if (!keys.length || !blob || expectedEpoch !== cacheEpoch) return null;

  const effectiveMime = normalizeMime(mime || blob.type);
  if (!isCacheableImageMime(effectiveMime, keys)) return null;

  const bytes = blob.size;
  if (!Number.isFinite(bytes) || bytes <= 0 || bytes > MAX_SINGLE_IMAGE_BYTES || bytes > maxCacheBytes) {
    return null;
  }

  const now = Date.now();
  const authSet = new Set(authKeys);
  try {
    const existingAliasRows = await db.media_aliases.bulkGet(keys);
    if (expectedEpoch !== cacheEpoch) return null;

    const authMatchedIds: string[] = [];
    const nonAuthMatchedIds: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      const tid = existingAliasRows[i]?.targetId;
      if (!tid) continue;
      if (authSet.has(keys[i])) authMatchedIds.push(tid);
      else nonAuthMatchedIds.push(tid);
    }
    const uniqAuthIds = normalizeAliases(authMatchedIds);
    const uniqNonAuthIds = normalizeAliases(nonAuthMatchedIds);

    let id: string;
    let staleIds: string[];
    let supersededCandidateIds: string[];
    if (authKeys.length > 0) {
      // Never merge a brand-new authoritative alias onto a stale targetId matched only by an unversioned `ref:`.
      id = uniqAuthIds[0] ?? authKeys[0];
      staleIds = uniqAuthIds.slice(1).filter((tid) => tid !== id);
      supersededCandidateIds = uniqNonAuthIds.filter((tid) => tid !== id && !staleIds.includes(tid));
    } else {
      id = uniqNonAuthIds[0] ?? keys[0];
      staleIds = uniqNonAuthIds.slice(1).filter((tid) => tid !== id);
      supersededCandidateIds = [];
    }

    // If overwriting an existing row's blob, revoke its old blob: URL before minting the new one.
    const hadOldUrl = idToBlobUrl.has(id);

    let writeRes: { committed: boolean; removedIds: string[] };
    try {
      writeRes = await writeCacheEntry(
        id,
        keys,
        blob,
        effectiveMime || 'image/octet-stream',
        bytes,
        now,
        staleIds,
        supersededCandidateIds,
        nonAuthKeys,
        expectedEpoch,
      );
    } catch (err) {
      if (!isQuotaExceededError(err) || expectedEpoch !== cacheEpoch) return null;
      try {
        await evictAggressively(bytes * 2, id);
        if (expectedEpoch !== cacheEpoch) return null;
        writeRes = await writeCacheEntry(
          id,
          keys,
          blob,
          effectiveMime || 'image/octet-stream',
          bytes,
          now,
          staleIds,
          supersededCandidateIds,
          nonAuthKeys,
          expectedEpoch,
        );
      } catch {
        return null;
      }
    }

    if (!writeRes.committed) return null;

    // Guard against clearMediaCache() / logout racing while the IDB transaction was committing.
    if (expectedEpoch !== cacheEpoch) {
      await db
        .transaction('rw', [db.media_cache, db.media_aliases], async () => {
          await db.media_cache.delete(id);
          await db.media_aliases.where('targetId').equals(id).delete();
          await db.media_aliases.bulkDelete(keys);
        })
        .catch(() => {});
      return null;
    }

    if (hadOldUrl) revokeId(id);

    const url = mintBlobUrl(id, blob);
    if (!url) {
      for (const evId of writeRes.removedIds) revokeId(evId);
      return null;
    }
    linkAliasesInMemory(id, keys);
    for (const k of authKeys) {
      const parsed = parseRefvAlias(k);
      if (parsed) noteRefRev(parsed.base, parsed.rev);
    }
    lastTouchAt.set(id, now);
    for (const evId of writeRes.removedIds) revokeId(evId);
    return url;
  } catch {
    return null;
  }
}

/** Store an image Blob under one or more logical aliases with 1 GiB LRU enforcement and QuotaExceededError recovery. */
export async function putCachedImage(
  aliases: readonly string[],
  blob: Blob,
  mime?: string,
  opts?: { authoritative?: readonly string[] },
): Promise<string | null> {
  return putCachedImageInternal(aliases, blob, mime, cacheEpoch, opts?.authoritative);
}

/**
 * Single-download image fetch + cache: checks persistent cache first, deduplicates concurrent fetches,
 * fetches once with `{ mode: 'cors', credentials: 'omit' }`, validates HTTP 2xx + image content-type,
 * stores in IndexedDB, and returns a `blob:` URL. Gracefully falls back to the raw signed URL on error.
 */
export async function fetchAndCacheImage(
  url: string,
  aliases: readonly string[],
  opts: { mime?: string; authoritative?: readonly string[] } = {},
): Promise<string> {
  if (!url || /^(blob|data):/i.test(url)) return url;
  const { keys, authKeys, nonAuthKeys, lookupKeys } = resolveAliasGroups(aliases, opts.authoritative);
  if (!keys.length) return url;

  const myEpoch = cacheEpoch;
  // When authoritative aliases exist (e.g. `obj:*` or versioned `ref:*@rev`), check ONLY those so a
  // stale unversioned `ref:` alias never short-circuits a fetch for a newly replaced image.
  const existing = await getCachedImageUrl(lookupKeys, { authoritative: authKeys });
  if (existing) {
    if (authKeys.length > 0 && nonAuthKeys.length > 0 && myEpoch === cacheEpoch) {
      const targetId = authKeys.map((a) => aliasToId.get(a)).find(Boolean);
      if (targetId) await repointNonAuthAliases(targetId, nonAuthKeys, myEpoch);
    }
    return existing;
  }

  // Deduplicate inflight requests ONLY on lookupKeys so a new object/rev never attaches to an older fetch.
  for (const alias of lookupKeys) {
    const running = inflight.get(alias);
    if (running) return running;
  }

  const promise: Promise<string> = (async (): Promise<string> => {
    const fetchUrl = rewriteHostMediaUrl(url, 'get');
    const sameOrigin = isSameOriginUrl(fetchUrl);
    try {
      const res = await fetch(fetchUrl, {
        mode: sameOrigin ? 'same-origin' : 'cors',
        credentials: sameOrigin ? 'same-origin' : 'omit',
      });
      if (myEpoch !== cacheEpoch || !res || !res.ok) return fetchUrl;

      const contentLength = Number(res.headers?.get?.('content-length') ?? '');
      if (Number.isFinite(contentLength) && contentLength > MAX_SINGLE_IMAGE_BYTES) {
        return fetchUrl;
      }

      const headerMime = normalizeMime(res.headers?.get?.('content-type'));
      if (headerMime && (REJECTED_MIME_RE.test(headerMime) || headerMime.includes('xml') || headerMime.includes('html'))) {
        return fetchUrl;
      }
      const candidateMime = headerMime && headerMime !== 'application/octet-stream' ? headerMime : normalizeMime(opts.mime);
      if (!isCacheableImageMime(candidateMime, keys, url)) {
        return fetchUrl;
      }

      const blob = await res.blob();
      if (myEpoch !== cacheEpoch || !blob || blob.size <= 0 || blob.size > MAX_SINGLE_IMAGE_BYTES) {
        return fetchUrl;
      }
      const blobMime = normalizeMime(blob.type);
      if (blobMime && (REJECTED_MIME_RE.test(blobMime) || blobMime.includes('xml') || blobMime.includes('html'))) {
        return fetchUrl;
      }
      const finalMime = candidateMime || blobMime || 'image/octet-stream';
      const cachedUrl = await putCachedImageInternal(keys, blob, finalMime, myEpoch, authKeys);
      if (myEpoch !== cacheEpoch) return fetchUrl;
      return cachedUrl ?? fetchUrl;
    } catch {
      return fetchUrl;
    }
  })().finally(() => {
    for (const alias of lookupKeys) {
      if (inflight.get(alias) === promise) inflight.delete(alias);
    }
  });

  for (const alias of lookupKeys) inflight.set(alias, promise);
  return promise;
}

/** Invalidate cached image(s) for the given aliases (revoking blob URLs and deleting IDB rows). */
export async function invalidateCachedImage(aliases: readonly string[]): Promise<void> {
  const keys = normalizeAliases(aliases);
  if (!keys.length) return;

  const memIds = new Set<string>();
  for (const alias of keys) {
    const id = aliasToId.get(alias);
    if (id) memIds.add(id);
    if (idToBlobUrl.has(alias)) memIds.add(alias);
    aliasToId.delete(alias);
  }
  for (const id of memIds) revokeId(id);

  try {
    const rows = await db.media_aliases.bulkGet(keys);
    const ids = new Set<string>(memIds);
    for (const r of rows) {
      if (r?.targetId) ids.add(r.targetId);
    }
    for (const k of keys) ids.add(k);
    const idList = [...ids];
    await db.transaction('rw', [db.media_cache, db.media_aliases], async () => {
      await db.media_cache.bulkDelete(idList);
      await db.media_aliases.where('targetId').anyOf(idList).delete();
      await db.media_aliases.bulkDelete(keys);
    });
    for (const id of idList) revokeId(id);
  } catch {
    /* ignore IDB error */
  }
}

/** Prune older cached revisions for an avatar ref, keeping only `avatar:${ref}@${keepRev}`. */
export async function pruneOldAvatarRevs(ref: string, keepRev: number): Promise<void> {
  if (!ref) return;
  const prefix = `avatar:${ref}@`;
  const keepAlias = `${prefix}${keepRev}`;
  try {
    const all = await db.media_aliases.where('alias').startsWith(prefix).toArray();
    const keepTargetId = all.find((r) => r.alias === keepAlias)?.targetId;
    const stale = all.filter((r) => r.alias !== keepAlias);
    if (!stale.length) return;
    const staleAliases = stale.map((r) => r.alias);
    const staleTargetIds = normalizeAliases(stale.map((r) => r.targetId)).filter((id) => id !== keepTargetId);
    await db.transaction('rw', [db.media_cache, db.media_aliases], async () => {
      await db.media_aliases.bulkDelete(staleAliases);
      if (staleTargetIds.length) {
        await db.media_cache.bulkDelete(staleTargetIds);
        await db.media_aliases.where('targetId').anyOf(staleTargetIds).delete();
      }
    });
    for (const a of staleAliases) aliasToId.delete(a);
    for (const id of staleTargetIds) revokeId(id);
  } catch {
    /* ignore IDB error */
  }
}

/**
 * Prune older versioned revisions (`refv:<base>@<oldRev>`) AND any legacy unversioned `ref:<base>` alias
 * for a file ref, keeping `refv:<base>@<keepRev>` and its target blob intact while deleting & revoking
 * unreferenced stale blobs. Skips pruning if `keepRev` is an older already-seen revision superseded by a newer rev.
 */
export async function pruneStaleRefRevs(ref: string, keepRev: string, sessionId?: string): Promise<void> {
  const cleanRef = ref?.trim();
  const cleanRev = sanitizeMediaRev(keepRev);
  if (!cleanRef || !cleanRev) return;
  const baseSuffix = refBaseSuffix(cleanRef, sessionId);
  if (!noteRefRev(baseSuffix, cleanRev)) return;
  const versionedPrefix = `refv:${baseSuffix}@`;
  const keepAlias = `${versionedPrefix}${cleanRev}`;
  const legacyAlias = `ref:${baseSuffix}`;
  try {
    const [versionedRows, legacyRow] = await Promise.all([
      db.media_aliases.where('alias').startsWith(versionedPrefix).toArray(),
      db.media_aliases.get(legacyAlias),
    ]);
    const matchingVersioned = versionedRows.filter(
      (r) => r.alias === keepAlias || r.alias.lastIndexOf('@') === versionedPrefix.length - 1,
    );
    const keepTargetId = matchingVersioned.find((r) => r.alias === keepAlias)?.targetId ?? aliasToId.get(keepAlias);
    const stale = matchingVersioned.filter((r) => r.alias !== keepAlias);
    if (legacyRow) stale.push(legacyRow);
    if (!stale.length) return;

    const staleAliases = normalizeAliases(stale.map((r) => r.alias));
    const candidateTargetIds = normalizeAliases(stale.map((r) => r.targetId)).filter((id) => id !== keepTargetId);
    const removedTargetIds: string[] = [];

    await db.transaction('rw', [db.media_cache, db.media_aliases], async () => {
      await db.media_aliases.bulkDelete(staleAliases);
      for (const tid of candidateTargetIds) {
        const remaining = await db.media_aliases.where('targetId').equals(tid).toArray();
        if (remaining.every((r) => r.alias.startsWith('obj:'))) {
          removedTargetIds.push(tid);
        }
      }
      if (removedTargetIds.length) {
        await db.media_cache.bulkDelete(removedTargetIds);
        await db.media_aliases.where('targetId').anyOf(removedTargetIds).delete();
      }
    });
    for (const a of staleAliases) aliasToId.delete(a);
    for (const id of removedTargetIds) revokeId(id);
  } catch {
    /* ignore IDB error */
  }
}

/** Purge all cached media rows scoped to a deleted session (`ref:${sessionId}:*`, `refv:${sessionId}:*`, and `obj:media/${sessionId}/*`). */
export async function purgeSessionMediaCache(sessionId: string): Promise<void> {
  if (!sessionId) return;
  const refPrefix = `ref:${sessionId}:`;
  const refvPrefix = `refv:${sessionId}:`;
  const objPrefix = `obj:media/${sessionId}/`;
  try {
    const [refRows, refvRows, objRows] = await Promise.all([
      db.media_aliases.where('alias').startsWith(refPrefix).toArray(),
      db.media_aliases.where('alias').startsWith(refvPrefix).toArray(),
      db.media_aliases.where('alias').startsWith(objPrefix).toArray(),
    ]);
    const rows = [...refRows, ...refvRows, ...objRows];
    if (!rows.length) return;
    const targetIds = normalizeAliases(rows.map((r) => r.targetId));
    await evictByTargetIds(targetIds);
    for (const r of rows) aliasToId.delete(r.alias);
  } catch {
    /* ignore IDB error */
  }
}

/** Return current persistent image cache usage (`bytes`, `count`, `limitBytes`). */
export async function getMediaCacheStats(opts?: { throwOnError?: boolean }): Promise<MediaCacheStats> {
  try {
    let bytes = 0;
    let count = 0;
    await db.media_cache.each((row) => {
      bytes += row.bytes || 0;
      count += 1;
    });
    return { bytes, count, limitBytes: maxCacheBytes };
  } catch (err) {
    if (opts?.throwOnError) throw err;
    return { bytes: 0, count: 0, limitBytes: maxCacheBytes };
  }
}

/** Clear all cached images from memory and IndexedDB, revoking all minted `blob:` URLs. */
export async function clearMediaCache(opts?: { throwOnError?: boolean }): Promise<void> {
  const clearMemoryAndNotify = () => {
    cacheEpoch += 1;
    const ids = [...idToBlobUrl.keys()];
    for (const id of ids) revokeId(id);
    idToBlobUrl.clear();
    liveBlobUrls.clear();
    aliasToId.clear();
    lastTouchAt.clear();
    inflight.clear();
    latestRevByBase.clear();
    seenRevsByBase.clear();
    for (const cb of clearListeners) {
      try {
        cb();
      } catch {
        /* ignore listener error */
      }
    }
  };

  if (opts?.throwOnError) {
    await db.transaction('rw', [db.media_cache, db.media_aliases], async () => {
      await db.media_cache.clear();
      await db.media_aliases.clear();
    });
    clearMemoryAndNotify();
    return;
  }

  cacheEpoch += 1;
  const ids = [...idToBlobUrl.keys()];
  for (const id of ids) revokeId(id);
  idToBlobUrl.clear();
  liveBlobUrls.clear();
  aliasToId.clear();
  lastTouchAt.clear();
  inflight.clear();
  latestRevByBase.clear();
  seenRevsByBase.clear();
  try {
    await db.transaction('rw', [db.media_cache, db.media_aliases], async () => {
      await db.media_cache.clear();
      await db.media_aliases.clear();
    });
  } catch {
    /* ignore IDB error */
  }
  for (const cb of clearListeners) {
    try {
      cb();
    } catch {
      /* ignore listener error */
    }
  }
}

/** Test helpers (for resetting memory vs IDB, configuring LRU cap, etc.). */
export const __mediaCacheTest = {
  resetMemory(): void {
    cacheEpoch += 1;
    const ids = [...idToBlobUrl.keys()];
    for (const id of ids) revokeId(id);
    idToBlobUrl.clear();
    liveBlobUrls.clear();
    aliasToId.clear();
    lastTouchAt.clear();
    inflight.clear();
  },
  async resetAll(): Promise<void> {
    maxCacheBytes = MAX_MEDIA_CACHE_BYTES;
    await clearMediaCache();
  },
  setLimitBytes(bytes: number): void {
    maxCacheBytes = bytes;
  },
  getLimitBytes(): number {
    return maxCacheBytes;
  },
  getMemoryEntryCount(): number {
    return idToBlobUrl.size;
  },
};
