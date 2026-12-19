import { useEffect, useMemo, useRef } from 'react';
import type { EngineToClientPayload, LexToken, Segment } from '@kesoku/protocol';
import { partsToPlain, resolveRubyParts, t, type RubySpecInput } from '@kesoku/ui';
import { kesoku } from './client';
import { actions, useStore } from './store';
import type { ChatItem } from './types';
import {
  PUNCT_ONLY,
  cacheSentenceLex,
  cachedWord,
  clearLexicalCache,
  deleteInflightSentence,
  getCacheGen,
  getInflightSentence,
  hasCachedSentenceLex,
  isPrefetchedSentence,
  markPrefetchedSentence,
  normalizeSentenceKey,
  onLexicalCacheClear,
  setInflightSentence,
} from './lexicalCache';

export * from './lexicalCache';

export const PREFETCH_BATCH_MAX = 4;
export const PREFETCH_DEBOUNCE_MS = 120;
export const PREFETCH_CONCURRENCY = 2;
export const PREFETCH_BUSY_RETRY_MS = 1_500;
export const LEXICAL_TEXT_MAX_CHARS = 2000;
export const LEXICAL_TOKEN_MAX_CHARS = 100;

const KANA_RE = /[\u3040-\u309f\u30a0-\u30ff]/;

let prefetchTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPrefetchResolve: (() => void) | null = null;
const retryTimers = new Set<ReturnType<typeof setTimeout>>();

function cancelPendingPrefetchTimer(): void {
  if (prefetchTimer !== null) {
    clearTimeout(prefetchTimer);
    prefetchTimer = null;
  }
  if (pendingPrefetchResolve) {
    const r = pendingPrefetchResolve;
    pendingPrefetchResolve = null;
    r();
  }
  for (const timer of Array.from(retryTimers)) {
    clearTimeout(timer);
    retryTimers.delete(timer);
  }
}

onLexicalCacheClear(cancelPendingPrefetchTimer);

function isBusyRpcError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'BUSY');
}

/**
 * `lexical.explain` for one word of `text` (at optional plain-text char `offset`).
 * The engine analyses the whole sentence; every sense-group is cached via `cacheSentenceLex`
 * so subsequent taps resolve locally. Returns null (and toasts) on failure.
 */
export async function explainLexical(
  sessionId: string,
  text: string,
  token: string,
  offset?: number,
): Promise<LexToken | null> {
  const gen = getCacheGen();
  const safeText = text.length > LEXICAL_TEXT_MAX_CHARS ? text.slice(0, LEXICAL_TEXT_MAX_CHARS) : text;
  const safeToken = token.length > LEXICAL_TOKEN_MAX_CHARS ? token.slice(0, LEXICAL_TOKEN_MAX_CHARS) : token;
  if (!safeToken.trim()) return null;
  const leadWs = safeText.length - safeText.trimStart().length;
  const payload: Record<string, unknown> = { session_id: sessionId, text: safeText, token: safeToken };
  if (typeof offset === 'number' && Number.isInteger(offset) && offset >= 0 && offset < safeText.length) {
    payload.offset = Math.max(0, offset - leadWs);
  }
  try {
    const r = await kesoku.rpc<EngineToClientPayload<'lexical.explain.result'> & { explanation_markdown?: string }>(
      'lexical.explain',
      payload,
      { timeoutMs: 30_000 },
    );
    const rawTok = (r as { token?: unknown }).token;
    if (gen === getCacheGen() && Array.isArray(r.tokens) && r.tokens.length > 0) {
      cacheSentenceLex(safeText, r.tokens);
    }
    if (rawTok && typeof rawTok === 'object') return rawTok as LexToken;
    const hit = cachedWord(safeText, safeToken, offset);
    if (hit) return hit;
    const md = typeof r.explanation_markdown === 'string' ? r.explanation_markdown : typeof rawTok === 'string' ? rawTok : '';
    return { surface: safeToken, note: md };
  } catch {
    actions.toast(t('lexical.unavailable'), 'error');
    return null;
  }
}

function buildPrefetchBatch(jpLines: readonly string[]): string[] {
  const batch: string[] = [];
  const localSeen = new Set<string>();
  for (const raw of jpLines) {
    if (batch.length >= PREFETCH_BATCH_MAX) break;
    const plain = normalizeSentenceKey(raw);
    if (
      !plain ||
      plain.length > LEXICAL_TEXT_MAX_CHARS ||
      PUNCT_ONLY.test(plain) ||
      localSeen.has(plain) ||
      hasCachedSentenceLex(plain) ||
      getInflightSentence(plain) ||
      isPrefetchedSentence(plain)
    ) {
      continue;
    }
    localSeen.add(plain);
    batch.push(plain);
  }
  return batch;
}

async function runPrefetchBatch(sessionId: string, jpLines: readonly string[], allowBusyRetry = true): Promise<void> {
  if (!sessionId) return;
  if (kesoku.socket && !kesoku.socket.engineOnline) return;
  const batch = buildPrefetchBatch(jpLines);
  if (!batch.length) return;

  const batchGen = getCacheGen();
  const queue = batch.slice();
  const busyRetryLines: string[] = [];

  const fetchOne = async (plain: string): Promise<void> => {
    if (batchGen !== getCacheGen()) return;
    if (hasCachedSentenceLex(plain) || getInflightSentence(plain) || isPrefetchedSentence(plain)) return;
    const gen = getCacheGen();
    const box: { p?: Promise<void> } = {};
    const p = (async () => {
      try {
        const r = await kesoku.rpc<EngineToClientPayload<'lexical.explain.result'>>(
          'lexical.explain',
          { session_id: sessionId, text: plain, prefetch: true },
          { timeoutMs: 30_000, noQueue: true },
        );
        if (gen === getCacheGen() && r && Array.isArray(r.tokens) && r.tokens.length > 0) {
          cacheSentenceLex(plain, r.tokens);
          markPrefetchedSentence(plain);
        }
      } catch (err) {
        // Silent background pre-warm: never toast and never poison PREFETCHED_SENTENCES.
        if (allowBusyRetry && gen === getCacheGen() && isBusyRpcError(err)) {
          busyRetryLines.push(plain);
        }
      } finally {
        deleteInflightSentence(plain, box.p);
      }
    })();
    box.p = p;
    setInflightSentence(plain, p);
    await p;
  };

  const worker = async (): Promise<void> => {
    while (queue.length && batchGen === getCacheGen()) {
      const next = queue.shift();
      if (next) await fetchOne(next);
    }
  };

  const count = Math.min(PREFETCH_CONCURRENCY, queue.length);
  await Promise.all(Array.from({ length: count }, worker));

  if (allowBusyRetry && busyRetryLines.length > 0 && batchGen === getCacheGen()) {
    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      if (batchGen !== getCacheGen()) return;
      void runPrefetchBatch(sessionId, busyRetryLines, false);
    }, PREFETCH_BUSY_RETRY_MS);
    retryTimers.add(timer);
  }
}

/**
 * Background pre-warm for Japanese sentences (`lexical.explain` with `prefetch: true`).
 * Debounces 120ms (unless `immediate: true`), caps at 4 unique sentences per batch, runs 2 concurrent workers,
 * deduplicates against cache/in-flight/seen sets, shares in-flight promises with interactive taps, and fails silently.
 */
export function prefetchLexicalLines(
  sessionId: string,
  jpLines: readonly string[],
  opts?: { immediate?: boolean },
): Promise<void> {
  if (!sessionId || !Array.isArray(jpLines) || !jpLines.length) return Promise.resolve();
  if (opts?.immediate) {
    return runPrefetchBatch(sessionId, jpLines);
  }
  cancelPendingPrefetchTimer();
  const snapshot = jpLines.slice();
  return new Promise<void>((resolve) => {
    pendingPrefetchResolve = resolve;
    prefetchTimer = setTimeout(() => {
      prefetchTimer = null;
      const done = pendingPrefetchResolve;
      pendingPrefetchResolve = null;
      void runPrefetchBatch(sessionId, snapshot).finally(() => done?.());
    }, PREFETCH_DEBOUNCE_MS);
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function pickStr(d: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = d[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function isJaLang(l: string): boolean {
  const low = l.toLowerCase();
  return low.startsWith('ja') || l === '日语' || l === '日本語';
}

function lineEntryToJaPlain(v: unknown): string {
  if (typeof v === 'string') {
    const s = v.trim();
    return s && KANA_RE.test(s) ? normalizeSentenceKey(s) : '';
  }
  if (!isRecord(v)) return '';
  if (Array.isArray(v.tokens) && v.tokens.length > 0) return '';
  const text = pickStr(v, 'ja', 'text', 'jp', 'sentence', 'source', 'local');
  if (!text) return '';
  const ruby = v.ruby;
  const rubyParts = Array.isArray(v.ruby_parts) ? (v.ruby_parts as Array<{ base: string; rt?: string }>) : undefined;
  const looksJa = KANA_RE.test(text) || KANA_RE.test(typeof ruby === 'string' ? ruby : '') || ruby != null || Boolean(rubyParts?.length);
  if (!looksJa) return '';
  const plain = partsToPlain(resolveRubyParts({ ja: text, ruby: ruby as RubySpecInput, ruby_parts: rubyParts })).trim();
  return plain || normalizeSentenceKey(text);
}

function extractLinesFromCard(seg: Extract<Segment, { type: 'card' }>): string[] {
  const d = isRecord(seg.data) ? seg.data : null;
  if (!d) return [];
  const out: string[] = [];

  if (seg.kind === 'translation') {
    const source = pickStr(d, 'source', 'src', 'original');
    const target = pickStr(d, 'target', 'translation', 'dst');
    const srcLang = pickStr(d, 'source_lang', 'src_lang');
    const dstLang = pickStr(d, 'target_lang', 'dst_lang');
    const srcIsJa = srcLang
      ? isJaLang(srcLang)
      : KANA_RE.test(source) || KANA_RE.test(String(d.source_ruby ?? '')) || d.source_ruby != null;
    const dstIsJa = dstLang
      ? isJaLang(dstLang)
      : KANA_RE.test(target) || KANA_RE.test(String(d.target_ruby ?? '')) || d.target_ruby != null || d.target_ruby_parts != null;

    const hasSrcTokens =
      (Array.isArray(d.source_tokens) && d.source_tokens.length > 0) ||
      (srcIsJa && Array.isArray(d.tokens) && d.tokens.length > 0);
    const hasDstTokens =
      (Array.isArray(d.target_tokens) && d.target_tokens.length > 0) ||
      (dstIsJa && !srcIsJa && Array.isArray(d.tokens) && d.tokens.length > 0);

    if (srcIsJa && source && !hasSrcTokens) {
      const rp = resolveRubyParts({
        ja: source,
        ruby: (d.source_ruby ?? d.ruby) as RubySpecInput,
        ruby_parts: Array.isArray(d.source_ruby_parts ?? d.ruby_parts)
          ? ((d.source_ruby_parts ?? d.ruby_parts) as Array<{ base: string; rt?: string }>)
          : undefined,
      });
      const p = partsToPlain(rp).trim();
      if (p) out.push(p);
    }
    if (dstIsJa && target && !hasDstTokens) {
      const rp = resolveRubyParts({
        ja: target,
        ruby: d.target_ruby as RubySpecInput,
        ruby_parts: Array.isArray(d.target_ruby_parts) ? (d.target_ruby_parts as Array<{ base: string; rt?: string }>) : undefined,
      });
      const p = partsToPlain(rp).trim();
      if (p) out.push(p);
    }
    const rawVariants = d.variants ?? d.alternatives ?? d.expressions;
    if (Array.isArray(rawVariants)) {
      for (const item of rawVariants) {
        if (!isRecord(item)) continue;
        const vTarget = pickStr(item, 'target', 'translation', 'text', 'ja');
        if (!vTarget) continue;
        const hasVTokens =
          (Array.isArray(item.tokens) && item.tokens.length > 0) ||
          (Array.isArray(item.target_tokens) && item.target_tokens.length > 0);
        if (hasVTokens) continue;
        const vLang = pickStr(item, 'lang', 'dst_lang', 'target_lang');
        const vRuby = item.target_ruby ?? item.ruby;
        const vRubyParts = item.target_ruby_parts ?? item.ruby_parts;
        const vIsJa = vLang
          ? isJaLang(vLang)
          : dstIsJa || KANA_RE.test(vTarget) || KANA_RE.test(String(vRuby ?? '')) || vRuby != null || vRubyParts != null;
        if (!vIsJa) continue;
        const rp = resolveRubyParts({
          ja: vTarget,
          ruby: vRuby as RubySpecInput,
          ruby_parts: Array.isArray(vRubyParts) ? (vRubyParts as Array<{ base: string; rt?: string }>) : undefined,
        });
        const p = partsToPlain(rp).trim();
        if (p) out.push(p);
      }
    }
    return out;
  }

  if (seg.kind === 'lesson_card' || seg.kind === 'lesson') {
    for (const field of [d.examples ?? d.example, d.textbook, d.native ?? d.colloquial ?? d.real]) {
      const list = Array.isArray(field) ? field : field == null ? [] : [field];
      for (const item of list) {
        const p = lineEntryToJaPlain(item);
        if (p) out.push(p);
      }
    }
    return out;
  }

  if (seg.kind === 'grading') {
    const p = lineEntryToJaPlain(d.upgrade ?? d.native_upgrade ?? d.native);
    if (p) out.push(p);
    return out;
  }

  return out;
}

/**
 * Extract unique Japanese lines worth prefetching from the latest finalized assistant message:
 * - `bilingual` segments (without pre-bundled `tokens`)
 * - interactive Japanese `card` segments (`translation`, `lesson_card`/`lesson`, `grading`)
 */
export function extractPrefetchableJpLines(messages: readonly ChatItem[]): string[] {
  let latest: ChatItem | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const it = messages[i];
    if (it && it.kind === 'assistant' && Array.isArray(it.segments) && it.segments.length > 0) {
      latest = it;
      break;
    }
  }
  if (!latest?.segments?.length) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const plain = normalizeSentenceKey(raw);
    if (!plain || PUNCT_ONLY.test(plain) || seen.has(plain)) return;
    seen.add(plain);
    out.push(plain);
  };

  for (const seg of latest.segments) {
    if (!seg) continue;
    if (seg.type === 'bilingual') {
      if (Array.isArray(seg.tokens) && seg.tokens.length > 0) continue;
      const parts = resolveRubyParts(seg as never);
      const fromParts = partsToPlain(parts).trim();
      if (fromParts) {
        push(fromParts);
      } else {
        const extra = seg as Record<string, unknown>;
        const raw =
          (typeof extra.jp_ruby === 'string' && extra.jp_ruby) ||
          (typeof extra.jp === 'string' && extra.jp) ||
          seg.ja ||
          seg.ja_plain ||
          '';
        if (raw) push(raw);
      }
    } else if (seg.type === 'card') {
      for (const line of extractLinesFromCard(seg)) push(line);
    }
  }
  return out;
}

/**
 * Automatically prefetch Japanese lines from the latest finalized assistant message.
 * Never fires while a turn is streaming, and deduplicates across unrelated re-renders.
 */
export function useLexicalPrefetch(
  sessionId: string | null | undefined,
  items: readonly ChatItem[],
  isStreaming: boolean,
): void {
  const online = useStore((s) => s.conn.status === 'online' && s.conn.engineOnline);
  const lines = useMemo(() => (isStreaming ? [] : extractPrefetchableJpLines(items)), [items, isStreaming]);
  const sig = useMemo(
    () => (sessionId && lines.length ? `${online ? '1' : '0'}:${sessionId}\u0000${lines.join('\u0001')}` : ''),
    [online, sessionId, lines],
  );
  const lastSigRef = useRef('');
  useEffect(() => {
    if (!sig || !sessionId || sig === lastSigRef.current) return;
    lastSigRef.current = sig;
    void prefetchLexicalLines(sessionId, lines);
  }, [sig, sessionId, lines]);
}

/** Mirror a tapped word into the desktop right-hand inspector (no-op on phones / tablets). */
export function showWordInInspector(token: LexToken, sentence: string): void {
  const desktop = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 1024px)').matches;
  if (desktop) actions.setUi({ inspector: { kind: 'word', token, sentence } });
}

export { clearLexicalCache };
