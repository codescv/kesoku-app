import { kvGet, kvSet } from './db';

/** Distance from the bottom (px) within which the message list stays pinned to the live tail. */
export const STICK_THRESHOLD = 80;

const KV_KEY = 'session_scroll';
const MAX_SAVED_SESSIONS = 60;
const PERSIST_DEBOUNCE_MS = 250;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface SavedScrollPosition {
  /** Scroller `scrollTop` in CSS pixels (>= 0). */
  top: number;
  /** True when the user was pinned at/near the bottom tail (`scrollHeight - scrollTop - clientHeight < STICK_THRESHOLD`). */
  atBottom: boolean;
  /** Key (`ChatItem.key`) of the first visible message row near the top of the scroller viewport, if available. */
  anchorKey?: string;
  /** Visual Y offset of the anchor row's top edge relative to the scroller's top edge (`rowRect.top - scrollerRect.top`). */
  anchorOffset?: number;
}

const positions = new Map<string, SavedScrollPosition>();
const dirtyDuringBoot = new Set<string>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let flushHooksInstalled = false;

function isSafeSessionId(sessionId: string): boolean {
  return typeof sessionId === 'string' && sessionId.length > 0 && !FORBIDDEN_KEYS.has(sessionId);
}

function normalizePosition(raw: unknown): SavedScrollPosition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.top !== 'number' || !Number.isFinite(r.top) || r.top < 0) return null;
  if (typeof r.atBottom !== 'boolean') return null;
  const out: SavedScrollPosition = {
    top: Math.round(r.top * 100) / 100,
    atBottom: r.atBottom,
  };
  if (typeof r.anchorKey === 'string' && r.anchorKey.length > 0 && typeof r.anchorOffset === 'number' && Number.isFinite(r.anchorOffset)) {
    out.anchorKey = r.anchorKey;
    out.anchorOffset = Math.round(r.anchorOffset * 100) / 100;
  }
  return out;
}

function trimLru(): void {
  while (positions.size > MAX_SAVED_SESSIONS) {
    const oldest = positions.keys().next().value;
    if (oldest === undefined) break;
    positions.delete(oldest);
  }
}

function serializePositions(): Record<string, SavedScrollPosition> {
  const out: Record<string, SavedScrollPosition> = Object.create(null);
  for (const [sid, pos] of positions) {
    if (isSafeSessionId(sid)) out[sid] = pos;
  }
  return out;
}

function flushPendingPersist(): void {
  if (persistTimer === null) return;
  clearTimeout(persistTimer);
  persistTimer = null;
  void kvSet(KV_KEY, serializePositions()).catch(() => {});
}

function ensureFlushHooks(): void {
  if (flushHooksInstalled || typeof window === 'undefined' || typeof document === 'undefined') return;
  flushHooksInstalled = true;
  window.addEventListener('pagehide', flushPendingPersist);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingPersist();
  });
}

function schedulePersist(): void {
  ensureFlushHooks();
  if (persistTimer !== null) clearTimeout(persistTimer);
  persistTimer = setTimeout(flushPendingPersist, PERSIST_DEBOUNCE_MS);
}

/** Read the saved scroll position for `sessionId`, if any. */
export function getSessionScroll(sessionId: string): SavedScrollPosition | undefined {
  if (!isSafeSessionId(sessionId)) return undefined;
  return positions.get(sessionId);
}

/** Record the latest scroll position for `sessionId` (isolated per session, LRU-bounded, debounced to IndexedDB). */
export function saveSessionScroll(sessionId: string, pos: SavedScrollPosition): void {
  if (!isSafeSessionId(sessionId)) return;
  const normalized = normalizePosition(pos);
  if (!normalized) return;
  dirtyDuringBoot.add(sessionId);
  positions.delete(sessionId);
  positions.set(sessionId, normalized);
  trimLru();
  schedulePersist();
}

/** Forget saved scroll state for a deleted session. */
export function deleteSessionScroll(sessionId: string): void {
  if (!isSafeSessionId(sessionId)) return;
  dirtyDuringBoot.add(sessionId);
  if (positions.delete(sessionId)) {
    schedulePersist();
  }
}

/** Clear all saved scroll positions (on logout or test reset). */
export function clearSessionScrolls(opts?: { persist?: boolean }): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  positions.clear();
  dirtyDuringBoot.clear();
  if (opts?.persist) {
    void kvSet(KV_KEY, {}).catch(() => {});
  }
}

/** Hydrate persisted per-session scroll positions from IndexedDB on app boot. */
export async function hydrateSessionScrolls(): Promise<void> {
  const raw = await kvGet<Record<string, unknown>>(KV_KEY, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  for (const sid of Object.keys(raw)) {
    if (!isSafeSessionId(sid) || dirtyDuringBoot.has(sid) || positions.has(sid)) continue;
    if (!Object.prototype.hasOwnProperty.call(raw, sid)) continue;
    const normalized = normalizePosition(raw[sid]);
    if (normalized) positions.set(sid, normalized);
  }
  trimLru();
}

/**
 * Snapshot the scroller's current position and first visible message anchor (`[data-msg-key]`).
 * Anchoring lets restoration survive height changes from async images or cards above the viewport.
 */
export function captureScrollPosition(el: HTMLElement, stickThreshold = STICK_THRESHOLD): SavedScrollPosition {
  const top = Math.max(0, el.scrollTop);
  const dist = el.scrollHeight - top - el.clientHeight;
  const atBottom = dist < stickThreshold;
  if (atBottom) {
    return { top, atBottom: true };
  }
  const elRect = el.getBoundingClientRect();
  if (elRect.height > 0) {
    const rows = el.querySelectorAll<HTMLElement>('[data-msg-key]');
    for (const row of rows) {
      const key = row.dataset.msgKey;
      if (!key) continue;
      const r = row.getBoundingClientRect();
      if (r.height > 0 && r.bottom > elRect.top + 1) {
        return {
          top,
          atBottom: false,
          anchorKey: key,
          anchorOffset: Math.round((r.top - elRect.top) * 100) / 100,
        };
      }
    }
  }
  return { top, atBottom: false };
}

/**
 * Compute the target `scrollTop` and tail-stick flag when restoring a session into `el`.
 * Unvisited sessions and sessions left at the bottom always start pinned to the bottom tail.
 */
export function computeRestoreScrollTop(
  el: HTMLElement,
  saved: SavedScrollPosition | undefined,
): { top: number; stick: boolean } {
  if (!saved || saved.atBottom) {
    return { top: el.scrollHeight > el.clientHeight ? el.scrollHeight : 0, stick: true };
  }
  const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
  if (maxScroll <= 0) {
    return { top: 0, stick: true };
  }
  let target = saved.top;
  if (saved.anchorKey && typeof saved.anchorOffset === 'number' && Number.isFinite(saved.anchorOffset)) {
    const elRect = el.getBoundingClientRect();
    if (elRect.height > 0) {
      const rows = el.querySelectorAll<HTMLElement>('[data-msg-key]');
      for (const row of rows) {
        if (row.dataset.msgKey === saved.anchorKey) {
          const r = row.getBoundingClientRect();
          if (r.height > 0) {
            target = el.scrollTop + (r.top - elRect.top) - saved.anchorOffset;
          }
          break;
        }
      }
    }
  }
  const clamped = Math.min(Math.max(0, target), maxScroll);
  return { top: clamped, stick: false };
}
