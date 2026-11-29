import type { StreamPreview } from '../../lib/types';

export function cpLen(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

export interface DeltaPayload {
  turn_id: string;
  round_id: number;
  offset: number;
  delta: string;
  phase?: 'text' | 'thought';
  thinking_ms?: number;
}

export interface ActiveTurnLike {
  turn_id: string;
  round_id: number;
  preview_text: string;
  started_at?: number;
  elapsed_ms?: number;
  thinking_ms?: number | null;
}

export interface DeltaResult {
  preview: StreamPreview | undefined;
  /** Offset mismatch (dropped frame / mid-stream reconnect) → caller must `sync.resume` and replace from `active_turn.preview_text`. */
  needResync: boolean;
  dropped: boolean;
}

/**
 * Apply a `stream.delta` to the preview buffer keyed by (turn_id, round_id) — Blueprint §3.2:
 * offset 0 → reset; offset == buffered code-point length → append; otherwise do not splice and resync.
 * Deltas for finalized turns and stale rounds are dropped.
 */
export function applyDelta(prev: StreamPreview | undefined, d: DeltaPayload, finalized: ReadonlySet<string>, now = Date.now()): DeltaResult {
  if (finalized.has(d.turn_id)) return { preview: prev, needResync: false, dropped: true };
  const phase = d.phase ?? 'text';
  let p = prev;
  if (!p || p.turn_id !== d.turn_id) {
    p = { turn_id: d.turn_id, round_id: d.round_id, text: '', thought: '', startedAt: now };
  } else if (d.round_id < p.round_id) {
    return { preview: prev, needResync: false, dropped: true };
  } else if (d.round_id > p.round_id) {
    p = { ...p, round_id: d.round_id, text: '', thought: '', thinkingMs: undefined };
  } else {
    p = { ...p };
  }
  const key = phase === 'thought' ? 'thought' : 'text';
  const buf = p[key];
  if (d.offset === 0) {
    p[key] = d.delta;
  } else if (d.offset === cpLen(buf)) {
    p[key] = buf + d.delta;
  } else {
    return { preview: p, needResync: true, dropped: false };
  }
  if (phase === 'text' && p.text.trim().length > 0) {
    if (typeof d.thinking_ms === 'number' && Number.isFinite(d.thinking_ms)) {
      p.thinkingMs = Math.max(0, d.thinking_ms);
    } else if (p.thinkingMs === undefined) {
      p.thinkingMs = Math.max(0, now - p.startedAt);
    }
  }
  return { preview: p, needResync: false, dropped: false };
}

/** `stream.clear{turn_id, round_id}` → preview invalidated (next tool round starts fresh). */
export function applyClear(prev: StreamPreview | undefined, c: { turn_id: string; round_id: number }, finalized: ReadonlySet<string>, now = Date.now()): StreamPreview | undefined {
  if (finalized.has(c.turn_id)) return prev;
  if (prev && prev.turn_id === c.turn_id && c.round_id < prev.round_id) return prev;
  return {
    turn_id: c.turn_id,
    round_id: c.round_id,
    text: '',
    thought: '',
    startedAt: prev?.turn_id === c.turn_id ? prev.startedAt : now,
    thinkingMs: undefined,
  };
}

/** Replace the buffer from `active_turn` after a resync or snapshot restore. */
export function fromActiveTurn(
  at: ActiveTurnLike | null | undefined,
  finalized: ReadonlySet<string>,
  now = Date.now(),
  prev?: StreamPreview,
): StreamPreview | undefined {
  if (!at || finalized.has(at.turn_id)) return undefined;
  let startedAt: number;
  if (typeof at.elapsed_ms === 'number' && Number.isFinite(at.elapsed_ms)) {
    startedAt = now - Math.max(0, at.elapsed_ms);
  } else if (typeof at.started_at === 'number' && Number.isFinite(at.started_at) && at.started_at > 1_000_000_000) {
    startedAt = Math.min(now, at.started_at > 1e12 ? at.started_at : at.started_at * 1000);
  } else if (prev && prev.turn_id === at.turn_id) {
    startedAt = prev.startedAt;
  } else {
    startedAt = now;
  }

  let thinkingMs: number | undefined;
  if (typeof at.thinking_ms === 'number' && Number.isFinite(at.thinking_ms)) {
    thinkingMs = Math.max(0, at.thinking_ms);
  } else if (at.thinking_ms === null) {
    thinkingMs = undefined;
  } else if (prev && prev.turn_id === at.turn_id && prev.round_id === at.round_id && prev.thinkingMs !== undefined) {
    thinkingMs = prev.thinkingMs;
  } else if (at.preview_text.trim().length > 0) {
    thinkingMs = Math.max(0, now - startedAt);
  } else {
    thinkingMs = undefined;
  }

  const thought = prev && prev.turn_id === at.turn_id && prev.round_id === at.round_id ? prev.thought : '';
  return {
    turn_id: at.turn_id,
    round_id: at.round_id,
    text: at.preview_text,
    thought,
    startedAt,
    ...(thinkingMs !== undefined ? { thinkingMs } : {}),
  };
}

/** Coalesce high-frequency updates into one flush per animation frame (60 fps). */
export function createFrameBatcher<T>(flush: (items: T[]) => void, raf: (cb: () => void) => unknown = defaultRaf) {
  let items: T[] = [];
  let scheduled = false;
  return {
    push(item: T) {
      items.push(item);
      if (scheduled) return;
      scheduled = true;
      raf(() => {
        scheduled = false;
        const batch = items;
        items = [];
        if (batch.length) flush(batch);
      });
    },
    flushNow() {
      const batch = items;
      items = [];
      scheduled = false;
      if (batch.length) flush(batch);
    },
  };
}

function defaultRaf(cb: () => void) {
  if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(() => cb());
  return setTimeout(cb, 16);
}
