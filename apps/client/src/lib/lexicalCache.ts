import { useCallback, useSyncExternalStore } from 'react';
import type { LexToken } from '@kesoku/protocol';
import { stripRubyNotation, type RubyPart } from '@kesoku/ui';

export interface WordUnit extends RubyPart {
  start: number;
  end: number;
  clickable?: boolean;
  phrase?: boolean;
  parts?: Array<{ base: string; rt?: string }>;
  token?: LexToken;
}

export interface AnnotatedRubyPart {
  base: string;
  rt: string;
  start: number;
  end: number;
}

export interface TokenSpan {
  start: number;
  end: number;
  token: LexToken;
}

const RUBY_TAG_RE = /<ruby\b[^>]*>([\s\S]*?)<\/ruby>/gi;
const ANY_TAG_RE = /<\s*\/?\s*[a-zA-Z][a-zA-Z0-9_-]*(?:\s[^>]*)?>/g;
const PUNCT_CH = /[\s、。！？!?,.，「」『』（）()【】《》〈〉…・〜~：:；;―—\-'’"“”]/;
export const PUNCT_ONLY = /^[\s、。！？!?,.，「」『』（）()【】《》〈〉…・〜~：:；;―—\-'’"“”]+$/;

export const SENTENCE_LEX_MAX = 128;
export const LEX_CACHE_MAX = 512;
export const PREFETCH_SEEN_MAX = 256;

const SENTENCE_LEX_CACHE = new Map<string, LexToken[]>();
const lexCache = new Map<string, LexToken>();
const INFLIGHT_SENTENCE = new Map<string, Promise<unknown>>();
const lexInflight = new Map<string, Promise<LexToken | null>>();
const PREFETCHED_SENTENCES = new Set<string>();
const sentenceListeners = new Map<string, Set<() => void>>();
const clearListeners = new Set<() => void>();

let cacheGen = 0;

function lruPut<K, V>(map: Map<K, V>, k: K, v: V, max: number): void {
  if (map.has(k)) map.delete(k);
  map.set(k, v);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function lruGet<K, V>(map: Map<K, V>, k: K): V | undefined {
  const hit = map.get(k);
  if (hit !== undefined) {
    map.delete(k);
    map.set(k, hit);
  }
  return hit;
}

/** Strip HTML/XML tags repeatedly and trim (safe display text for lexical fields). */
export function sanitizeLexText(raw: unknown): string {
  let cur = raw === undefined || raw === null ? '' : String(raw);
  let prev: string;
  do {
    prev = cur;
    cur = cur.replace(ANY_TAG_RE, '');
  } while (cur !== prev);
  return cur.trim();
}

/** Strip `<ruby>漢字<rt>かな</rt></ruby>`, `漢字(かな)`, `{漢字|かな}`, etc. until stable while preserving surrounding spacing. */
export function stripRubyForLex(raw: string): string {
  let cur = String(raw ?? '');
  if (!cur) return '';
  let prev: string;
  do {
    prev = cur;
    const withoutHtmlRuby = cur.replace(RUBY_TAG_RE, (_m, inner: string) =>
      inner
        .replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, '')
        .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '')
        .replace(/<[^>]+>/g, ''),
    );
    cur = stripRubyNotation(withoutHtmlRuby);
  } while (cur !== prev);
  return cur;
}

/** Normalized cache key so ruby-annotated and plain-text queries share cache entries. */
export function normalizeSentenceKey(raw: string): string {
  return stripRubyForLex(raw).trim();
}

function scriptOf(ch: string): 'hira' | 'kata' | 'kanji' | 'punct' | 'other' {
  if (PUNCT_CH.test(ch)) return 'punct';
  if (/[\u3041-\u309F]/.test(ch)) return 'hira';
  if (/[\u30A0-\u30FFー]/.test(ch)) return 'kata';
  if (/[\u3400-\u9FFF\uF900-\uFAFF々〆ヶヵ]/.test(ch)) return 'kanji';
  return 'other';
}

function toHiragana(s: string): string {
  return String(s || '').replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

function isFallbackToken(t: unknown): boolean {
  return Boolean(t && typeof t === 'object' && (t as { fallback?: unknown }).fallback);
}

/** Token boundaries (char offsets in plain text) honoring non-overlapping explicit offsets and sequential surface matching. */
export function tokenSpans(plain: string, tokens: LexToken[] | undefined): TokenSpan[] {
  const spans: TokenSpan[] = [];
  if (!plain || !Array.isArray(tokens) || !tokens.length) return spans;
  const used: Array<[number, number]> = [];
  const overlaps = (s: number, e: number) => used.some(([a, b]) => s < b && e > a);
  const leadWs = plain.length - plain.trimStart().length;
  let cursor = 0;

  for (const tok of tokens) {
    if (!tok || typeof tok !== 'object') continue;
    const surf = sanitizeLexText(tok.surface);
    let start = -1;
    let end = -1;

    if (typeof tok.start === 'number' && typeof tok.end === 'number' && tok.start >= 0 && tok.end > tok.start) {
      if (tok.end <= plain.length && !overlaps(tok.start, tok.end) && (!surf || plain.slice(tok.start, tok.end) === surf)) {
        start = tok.start;
        end = tok.end;
      } else if (
        leadWs > 0 &&
        tok.end + leadWs <= plain.length &&
        !overlaps(tok.start + leadWs, tok.end + leadWs) &&
        surf &&
        plain.slice(tok.start + leadWs, tok.end + leadWs) === surf
      ) {
        start = tok.start + leadWs;
        end = tok.end + leadWs;
      } else if (
        tok.end + leadWs <= plain.length &&
        !overlaps(tok.start + leadWs, tok.end + leadWs) &&
        (!surf || !plain.includes(surf))
      ) {
        start = tok.start + leadWs;
        end = tok.end + leadWs;
      }
    }

    if (start < 0 && surf) {
      let idx = plain.indexOf(surf, cursor);
      while (idx >= 0 && overlaps(idx, idx + surf.length)) idx = plain.indexOf(surf, idx + 1);
      if (idx < 0) {
        idx = plain.indexOf(surf);
        while (idx >= 0 && overlaps(idx, idx + surf.length)) idx = plain.indexOf(surf, idx + 1);
      }
      if (idx >= 0) {
        start = idx;
        end = idx + surf.length;
      }
    }

    if (start < 0 || end <= start) continue;
    while (start < end && PUNCT_CH.test(plain[start])) start++;
    while (end > start && PUNCT_CH.test(plain[end - 1])) end--;
    if (start >= end || PUNCT_ONLY.test(plain.slice(start, end)) || overlaps(start, end)) continue;
    used.push([start, end]);
    if (end > cursor) cursor = end;
    spans.push({ start, end, token: tok });
  }

  return spans.sort((a, b) => a.start - b.start);
}

/** Align token spans to ruby boundaries so a phrase span never splits inside a `<ruby>` pair. */
export function alignSpansToRuby(
  plain: string,
  annotated: AnnotatedRubyPart[],
  rawSpans: TokenSpan[],
): TokenSpan[] {
  const rubyParts = annotated.filter((p) => !!p.rt);
  const out: TokenSpan[] = [];
  let prevEnd = 0;
  for (const sp of rawSpans) {
    let s = Math.max(sp.start, prevEnd);
    let e = sp.end;
    if (s >= e) continue;
    for (const rp of rubyParts) {
      if (rp.start < s && s < rp.end) s = rp.start >= prevEnd ? rp.start : rp.end;
      if (rp.start < e && e < rp.end) e = rp.end;
    }
    if (s >= e || e > plain.length || PUNCT_ONLY.test(plain.slice(s, e))) continue;
    out.push({ start: s, end: e, token: sp.token });
    prevEnd = e;
  }
  return out;
}

function sliceParts(annotated: AnnotatedRubyPart[], s: number, e: number): AnnotatedRubyPart[] {
  const out: AnnotatedRubyPart[] = [];
  for (const p of annotated) {
    if (p.end <= s) continue;
    if (p.start >= e) break;
    if (p.rt) {
      if (p.start >= s && p.end <= e) out.push({ base: p.base, rt: p.rt, start: p.start, end: p.end });
      continue;
    }
    const lo = Math.max(s, p.start);
    const hi = Math.min(e, p.end);
    if (hi > lo) out.push({ base: p.base.slice(lo - p.start, hi - p.start), rt: '', start: lo, end: hi });
  }
  return out;
}

function emitFallbackUnits(segParts: AnnotatedRubyPart[], out: WordUnit[]): void {
  for (const p of segParts) {
    if (p.rt) {
      out.push({
        base: p.base,
        rt: p.rt,
        parts: [{ base: p.base, rt: p.rt }],
        start: p.start,
        end: p.end,
        clickable: !PUNCT_ONLY.test(p.base),
        phrase: false,
      });
      continue;
    }
    let cur = '';
    let curStart = p.start;
    for (let i = 0; i < p.base.length; i++) {
      const ch = p.base[i];
      const abs = p.start + i;
      const prev = cur ? cur[cur.length - 1] : '';
      const sc = scriptOf(ch);
      const sp = prev ? scriptOf(prev) : '';
      if (cur && (ch === '\n' || prev === '\n' || sc === 'punct' || sp === 'punct' || sc !== sp)) {
        out.push({
          base: cur,
          parts: [{ base: cur }],
          start: curStart,
          end: abs,
          clickable: !PUNCT_ONLY.test(cur),
          phrase: false,
        });
        cur = '';
        curStart = abs;
      }
      cur += ch;
    }
    if (cur) {
      out.push({
        base: cur,
        parts: [{ base: cur }],
        start: curStart,
        end: p.end,
        clickable: !PUNCT_ONLY.test(cur),
        phrase: false,
      });
    }
  }
}

/**
 * Split ruby parts into tappable word / sense-group phrase units.
 * When whole-sentence `tokens` are available, emits AI sense-group phrase units (`phrase: true`)
 * preserving nested `<ruby>` runs cleanly without splitting inside any ruby pair.
 * Otherwise falls back to script-change heuristics.
 */
export function toWordUnits(parts: RubyPart[], tokens?: LexToken[]): WordUnit[] {
  const annotated: AnnotatedRubyPart[] = [];
  const units: WordUnit[] = [];
  let off = 0;
  for (const p of parts) {
    annotated.push({ base: p.base, rt: p.rt || '', start: off, end: off + p.base.length });
    off += p.base.length;
  }
  const plain = parts.map((p) => p.base).join('');
  const spans = alignSpansToRuby(plain, annotated, tokenSpans(plain, tokens));
  if (!spans.length) {
    emitFallbackUnits(annotated, units);
    return units;
  }
  let cursor = 0;
  for (const sp of spans) {
    if (sp.start > cursor) emitFallbackUnits(sliceParts(annotated, cursor, sp.start), units);
    const seg = sliceParts(annotated, sp.start, sp.end);
    const segText = seg.map((x) => x.base).join('');
    if (segText && !PUNCT_ONLY.test(segText)) {
      const cleanParts = seg.map((x) => (x.rt ? { base: x.base, rt: x.rt } : { base: x.base }));
      units.push({
        base: segText,
        rt: cleanParts.length === 1 && cleanParts[0].rt ? cleanParts[0].rt : undefined,
        parts: cleanParts,
        start: sp.start,
        end: sp.end,
        clickable: true,
        phrase: true,
        token: sp.token,
      });
    } else if (seg.length) {
      emitFallbackUnits(seg, units);
    }
    cursor = sp.end;
  }
  if (cursor < plain.length) emitFallbackUnits(sliceParts(annotated, cursor, plain.length), units);
  return units;
}

/** Bundled tokens plus whole-sentence tokens whose span/surface is not already covered. */
export function mergeTokens(base: LexToken[] | undefined, extra: LexToken[] | undefined): LexToken[] {
  const b = base ?? [];
  if (!extra?.length) return b;
  if (!b.length) return extra;
  const seen = new Set(b.map((t) => `${t.start ?? ''}:${t.end ?? ''}:${sanitizeLexText(t.surface)}`));
  const seenSurf = new Set(b.filter((t) => t.start === undefined).map((t) => sanitizeLexText(t.surface)));
  return [
    ...b,
    ...extra.filter((t) => {
      const surf = sanitizeLexText(t.surface);
      if (!surf) return false;
      const key = `${t.start ?? ''}:${t.end ?? ''}:${surf}`;
      if (seen.has(key)) return false;
      if (t.start === undefined && seenSurf.has(surf)) return false;
      return true;
    }),
  ];
}

/** Match a word (surface string) against a token list: exact surface → kana reading → containment. */
export function matchBySurface(base: string, tokens: LexToken[] | undefined): LexToken | undefined {
  const b = sanitizeLexText(base);
  if (!b || !tokens?.length) return undefined;
  const bh = toHiragana(b);
  const sOf = (t: LexToken) => sanitizeLexText(t?.surface);
  return (
    tokens.find((t) => t && sOf(t) === b) ??
    tokens.find(
      (t) =>
        t &&
        (toHiragana(sOf(t)) === bh || (t.reading && toHiragana(sanitizeLexText(t.reading)) === bh)),
    ) ??
    tokens
      .filter((t) => t && sOf(t).includes(b))
      .sort((a, c) => sOf(a).length - sOf(c).length)[0] ??
    tokens
      .filter((t) => t && sOf(t).length >= 2 && b.includes(sOf(t)))
      .sort((a, c) => sOf(c).length - sOf(a).length)[0]
  );
}

function lexCacheKey(text: string, token: string): string {
  return `${normalizeSentenceKey(text)}\u0000${sanitizeLexText(token)}`;
}

function notifySentenceListeners(key: string): void {
  const set = sentenceListeners.get(key);
  if (!set) return;
  for (const fn of Array.from(set)) fn();
}

export function getCacheGen(): number {
  return cacheGen;
}

export function onLexicalCacheClear(listener: () => void): () => void {
  clearListeners.add(listener);
  return () => {
    clearListeners.delete(listener);
  };
}

/** Subscribe to whole-sentence lexical cache updates for `sentence` (normalized). */
export function subscribeSentenceLex(sentence: string, listener: () => void): () => void {
  const key = normalizeSentenceKey(sentence);
  if (!key) return () => {};
  let set = sentenceListeners.get(key);
  if (!set) {
    set = new Set();
    sentenceListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) sentenceListeners.delete(key);
  };
}

/** React hook: reactively reads the cached whole-sentence tokens for `sentence`, re-rendering when prefetch lands. */
export function useSentenceLex(sentence: string): LexToken[] | undefined {
  const key = normalizeSentenceKey(sentence);
  const subscribe = useCallback((listener: () => void) => subscribeSentenceLex(key, listener), [key]);
  const getSnapshot = useCallback(() => (key ? SENTENCE_LEX_CACHE.get(key) : undefined), [key]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function hasCachedSentenceLex(sentence: string): boolean {
  const key = normalizeSentenceKey(sentence);
  return Boolean(key && SENTENCE_LEX_CACHE.has(key));
}

export function getCachedSentenceLex(sentence: string): LexToken[] | undefined {
  const key = normalizeSentenceKey(sentence);
  if (!key) return undefined;
  return lruGet(SENTENCE_LEX_CACHE, key);
}

export function cacheSentenceLex(sentence: string, tokens: LexToken[]): void {
  const key = normalizeSentenceKey(sentence);
  const valid = (tokens ?? []).filter(
    (t): t is LexToken => !!t && typeof t === 'object' && !isFallbackToken(t) && typeof t.surface === 'string' && !!sanitizeLexText(t.surface),
  );
  if (!key || !valid.length) return;
  if (SENTENCE_LEX_CACHE.has(key)) SENTENCE_LEX_CACHE.delete(key);
  SENTENCE_LEX_CACHE.set(key, valid);
  while (SENTENCE_LEX_CACHE.size > SENTENCE_LEX_MAX) {
    const oldest = SENTENCE_LEX_CACHE.keys().next().value;
    if (oldest === undefined) break;
    SENTENCE_LEX_CACHE.delete(oldest);
    PREFETCHED_SENTENCES.delete(oldest);
  }
  for (const t of valid) setCachedLex(key, sanitizeLexText(t.surface), t);
  notifySentenceListeners(key);
}

export function getCachedLex(text: string, token: string): LexToken | undefined {
  const key = lexCacheKey(text, token);
  return lruGet(lexCache, key);
}

export function setCachedLex(text: string, token: string, value: LexToken): void {
  if (!value || typeof value !== 'object' || isFallbackToken(value)) return;
  const cleanTok = sanitizeLexText(token);
  const cleanSurf = sanitizeLexText(value.surface);
  const keys: string[] = [];
  if (cleanTok) keys.push(lexCacheKey(text, cleanTok));
  if (cleanSurf && cleanSurf !== cleanTok) keys.push(lexCacheKey(text, cleanSurf));
  for (const key of keys) lruPut(lexCache, key, value, LEX_CACHE_MAX);
}

/** Offset-aware lookup in whole-sentence cache BEFORE per-word cache / surface heuristics. */
export function cachedWord(text: string, token: string, offset?: number): LexToken | undefined {
  const sent = getCachedSentenceLex(text);
  if (sent && typeof offset === 'number') {
    const plain = stripRubyForLex(text);
    const sp = tokenSpans(plain, sent).find((s) => s.start <= offset && offset < s.end);
    if (sp?.token) return sp.token;
  }
  return getCachedLex(text, token) ?? matchBySurface(token, sent);
}

/**
 * Resolve the token for a tapped word unit without any network:
 * offset-aware positional spans → whole-sentence cached spans → surface/reading match → per-word cache.
 */
export function findToken(unit: WordUnit, plain: string, tokens?: LexToken[]): LexToken | undefined {
  if (!unit) return undefined;
  const list = tokens?.length ? tokens : getCachedSentenceLex(plain);
  const spanHit = tokenSpans(plain, list).find((s) => s.start <= unit.start && unit.start < s.end);
  if (spanHit?.token) return spanHit.token;
  if (tokens?.length) {
    const cachedSent = getCachedSentenceLex(plain);
    const cachedSpan = tokenSpans(plain, cachedSent).find((s) => s.start <= unit.start && unit.start < s.end);
    if (cachedSpan?.token) return cachedSpan.token;
  }
  return matchBySurface(unit.base, list) ?? matchBySurface(unit.base, getCachedSentenceLex(plain)) ?? getCachedLex(plain, unit.base);
}

export function getInflightSentence(sentence: string): Promise<unknown> | undefined {
  const key = normalizeSentenceKey(sentence);
  return key ? INFLIGHT_SENTENCE.get(key) : undefined;
}

export function setInflightSentence(sentence: string, p: Promise<unknown>): void {
  const key = normalizeSentenceKey(sentence);
  if (key) INFLIGHT_SENTENCE.set(key, p);
}

export function deleteInflightSentence(sentence: string, expected?: Promise<unknown>): void {
  const key = normalizeSentenceKey(sentence);
  if (!key) return;
  if (!expected || INFLIGHT_SENTENCE.get(key) === expected) INFLIGHT_SENTENCE.delete(key);
}

export function isPrefetchedSentence(sentence: string): boolean {
  const key = normalizeSentenceKey(sentence);
  return Boolean(key && PREFETCHED_SENTENCES.has(key));
}

export function markPrefetchedSentence(sentence: string): void {
  const key = normalizeSentenceKey(sentence);
  if (!key) return;
  if (PREFETCHED_SENTENCES.has(key)) PREFETCHED_SENTENCES.delete(key);
  PREFETCHED_SENTENCES.add(key);
  while (PREFETCHED_SENTENCES.size > PREFETCH_SEEN_MAX) {
    const oldest = PREFETCHED_SENTENCES.values().next().value;
    if (oldest === undefined) break;
    PREFETCHED_SENTENCES.delete(oldest);
  }
}

/**
 * Explain `token` in `text` (at optional char `offset`) with caching and in-flight sharing.
 * A tap while a background prefetch or another word of the same sentence is loading awaits that same request
 * instead of firing a duplicate RPC.
 */
export async function explainLexCached(
  text: string,
  token: string,
  fetcher: (text: string, token: string, offset?: number) => Promise<LexToken | null>,
  offset?: number,
): Promise<LexToken | null> {
  const cached = cachedWord(text, token, offset);
  if (cached) return cached;

  const baseKey = lexCacheKey(text, token);
  const inflightKey = typeof offset === 'number' ? `${baseKey}\u0000@${offset}` : baseKey;
  const pending = lexInflight.get(inflightKey);
  if (pending) return pending;

  const sentKey = normalizeSentenceKey(text);
  const sentPending = sentKey ? INFLIGHT_SENTENCE.get(sentKey) : undefined;
  if (sentPending) {
    await sentPending.catch(() => null);
    const hit = cachedWord(text, token, offset);
    if (hit) return hit;
    const again = lexInflight.get(inflightKey);
    if (again) return again;
  }

  const gen = cacheGen;
  const box: { p?: Promise<LexToken | null> } = {};
  const p = (async () => {
    try {
      const res = await Promise.resolve().then(() => fetcher(text, token, offset));
      if (res && gen === cacheGen) setCachedLex(text, token, res);
      return res;
    } finally {
      if (lexInflight.get(inflightKey) === box.p) lexInflight.delete(inflightKey);
      if (sentKey && INFLIGHT_SENTENCE.get(sentKey) === box.p) INFLIGHT_SENTENCE.delete(sentKey);
    }
  })();
  box.p = p;
  lexInflight.set(inflightKey, p);
  if (sentKey && !INFLIGHT_SENTENCE.has(sentKey)) INFLIGHT_SENTENCE.set(sentKey, p);
  return p;
}

/** Clear all lexical caches, invalidate in-flight responses via `cacheGen`, and notify mounted subscribers. */
export function clearLexicalCache(): void {
  cacheGen += 1;
  lexCache.clear();
  lexInflight.clear();
  SENTENCE_LEX_CACHE.clear();
  INFLIGHT_SENTENCE.clear();
  PREFETCHED_SENTENCES.clear();
  for (const fn of Array.from(clearListeners)) fn();
  for (const set of Array.from(sentenceListeners.values())) {
    for (const fn of Array.from(set)) fn();
  }
}

export const clearLexCacheForTest = clearLexicalCache;
