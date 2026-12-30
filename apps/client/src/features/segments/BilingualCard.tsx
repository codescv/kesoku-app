import { useMemo, useRef, useState } from 'react';
import type { BilingualSegment, LexToken, LexWord } from '@kesoku/protocol';
import { RubyText, UiIcon, VoicePill, resolveRubyParts, useT, type RubyPart } from '@kesoku/ui';
import { useStore } from '../../lib/store';
import {
  cacheSentenceLex,
  explainLexCached,
  findToken,
  mergeTokens,
  sanitizeLexText,
  toWordUnits,
  useSentenceLex,
} from '../../lib/lexicalCache';
import { Markdown, renderLinesWithBreaks } from './Markdown';

export {
  alignSpansToRuby,
  cacheSentenceLex,
  cachedWord,
  clearLexCacheForTest,
  clearLexicalCache,
  explainLexCached,
  findToken,
  getCachedLex,
  getCachedSentenceLex,
  matchBySurface,
  mergeTokens,
  normalizeSentenceKey,
  sanitizeLexText,
  setCachedLex,
  subscribeSentenceLex,
  toWordUnits,
  tokenSpans,
  useSentenceLex,
  type AnnotatedRubyPart,
  type TokenSpan,
  type WordUnit,
} from '../../lib/lexicalCache';

export interface BilingualCardProps {
  seg: BilingualSegment;
  resolveVoice: (opts?: { forceRefresh?: boolean }) => Promise<string | null>;
  /** Called when a word without a bundled token is tapped (→ `lexical.explain`). */
  explain: (text: string, token: string, offset?: number) => Promise<LexToken | null>;
  onWord?: (token: LexToken, sentence: string) => void;
  compact?: boolean;
  /** Mobile shows the breakdown inline; the desktop workbench shows it in the right column instead. */
  inlineLex?: boolean;
  /** Buffer the voice clip in the background even when it is only a history `ref` (latest rows). */
  preloadVoice?: boolean;
}

export function LexCard({ token, onClose }: { token: LexToken; onClose?: () => void }) {
  const t = useT();
  const surf = sanitizeLexText(token.surface);
  const reading = sanitizeLexText(token.reading);
  const pos = sanitizeLexText(token.pos);
  const gloss = sanitizeLexText(token.gloss_zh);
  const lemma = sanitizeLexText(token.lemma);
  const conj = sanitizeLexText(token.conj);
  const textbook = sanitizeLexText(token.textbook);
  const colloquial = sanitizeLexText(token.colloquial);
  const note = token.note ?? '';
  const explanationMd = (token as unknown as { explanation_markdown?: string }).explanation_markdown;

  const words = (Array.isArray(token.words) ? token.words : []).filter(
    (wd): wd is LexWord => !!wd && typeof wd === 'object' && !!sanitizeLexText(wd.surface),
  );
  const showWords =
    words.length >= 2 ||
    (words.length === 1 &&
      (sanitizeLexText(words[0].surface) !== surf ||
        (!!sanitizeLexText(words[0].lemma) && sanitizeLexText(words[0].lemma) !== lemma)));

  return (
    <div className="k-lex" role="region" aria-label={t('seg.lexAria')}>
      <div className="k-lex-head">
        <span className="k-lex-surface" lang="ja">
          {surf || token.surface}
        </span>
        {reading && (
          <span className="k-lex-reading" lang="ja">
            {reading}
          </span>
        )}
        {pos && <span className="k-pill k-pill-accent k-pill-sm">{pos}</span>}
        {onClose && (
          <button type="button" className="k-lex-close" aria-label={t('common.collapse')} onClick={onClose}>
            ✕
          </button>
        )}
      </div>
      {gloss && <div className="k-lex-gloss">{gloss}</div>}
      {(lemma || conj) && (
        <div className="k-lex-grid">
          {lemma && (
            <span>
              <b>{t('seg.lemma')}</b> <span lang="ja">{lemma}</span>
            </span>
          )}
          {conj && (
            <span>
              <b>{t('seg.conj')}</b> {conj}
            </span>
          )}
        </div>
      )}
      {(textbook || colloquial) && (
        <div className="k-lex-dual">
          <div className="k-lex-col is-book">
            <span className="k-lex-tag">
              <UiIcon name="book" size={13} />
              <span>{t('seg.textbook')}</span>
            </span>
            <span lang="ja">{textbook || '—'}</span>
          </div>
          <div className="k-lex-col is-live">
            <span className="k-lex-tag">
              <UiIcon name="spark" size={13} />
              <span>{t('seg.colloquial')}</span>
            </span>
            <span lang="ja">{colloquial || '—'}</span>
          </div>
        </div>
      )}
      {showWords && (
        <div className="k-lex-words">
          <div className="k-lex-words-title">{t('seg.lexWords')}</div>
          <div className="k-lex-words-list">
            {words.map((wd, idx) => {
              const ws = sanitizeLexText(wd.surface);
              const wr = sanitizeLexText(wd.reading);
              const wp = sanitizeLexText(wd.pos);
              const wl = sanitizeLexText(wd.lemma);
              const wc = sanitizeLexText(wd.conj);
              const wg = sanitizeLexText(wd.gloss_zh);
              const meta = [wl && wl !== ws ? `${t('seg.lemma')} ${wl}` : '', wc].filter(Boolean).join(' · ');
              return (
                <div key={idx} className="k-lex-word-row">
                  <div className="k-lex-word-main">
                    <span className="k-lex-word-surf" lang="ja">
                      {ws}
                    </span>
                    {wr && wr !== ws && (
                      <span className="k-lex-word-read" lang="ja">
                        {wr}
                      </span>
                    )}
                    {wp && <span className="k-lex-word-pos">{wp}</span>}
                    {meta && <span className="k-lex-word-meta">{meta}</span>}
                  </div>
                  {wg && <div className="k-lex-word-gloss">{wg}</div>}
                </div>
              );
            })}
          </div>
        </div>
      )}
      {note ? (
        <div className="k-lex-note">
          <Markdown text={note} />
        </div>
      ) : explanationMd && !gloss && !lemma && !conj ? (
        <div className="k-lex-note">
          <Markdown text={explanationMd} />
        </div>
      ) : null}
    </div>
  );
}

/** Integrated bilingual card: real <ruby>, tap-to-play ▶ (never autoplay), tap-to-toggle 中文, tap-any-word breakdown. */
export function BilingualCard({ seg, resolveVoice, explain, onWord, compact, inlineLex = true, preloadVoice }: BilingualCardProps) {
  const t = useT();
  const entry = useStore(
    (s) =>
      (seg.voice?.placeholder_id ? s.media[seg.voice.placeholder_id] : undefined) ??
      (seg.voice?.ref ? s.media['ref:' + seg.voice.ref] : undefined),
  );
  const vSettled = entry?.status === 'ready' || entry?.status === 'failed' || entry?.status === 'expired';
  const vPending =
    !seg.voice?.object &&
    !seg.voice?.url &&
    ((!!seg.voice?.placeholder_id && (entry?.status === 'pending' || (!entry && !seg.voice?.ref))) ||
      (seg.voice?.pending === true && !vSettled));
  const vFailed = entry?.status === 'failed';
  const vExpired = entry?.status === 'expired';
  const readyKey = entry?.url || seg.voice?.object || seg.voice?.url || '';
  const parts = useMemo(() => resolveRubyParts(seg as never), [seg]);
  const plain = useMemo(() => parts.map((p) => p.base).join(''), [parts]);
  // Reactive whole-sentence analysis (updates automatically when background prefetch lands).
  const sentenceTokens = useSentenceLex(plain);
  const effectiveTokens = useMemo(() => mergeTokens(seg.tokens, sentenceTokens), [seg.tokens, sentenceTokens]);
  // Word boundaries: bundled tokens win; otherwise the sentence analysis; otherwise script heuristics.
  const units = useMemo(() => toWordUnits(parts, seg.tokens?.length ? seg.tokens : sentenceTokens), [parts, seg.tokens, sentenceTokens]);
  const [showZh, setShowZh] = useState(false);
  // Active word as a char offset (stable when the units are re-split by the sentence analysis).
  const [activeAt, setActiveAt] = useState<number | null>(null);
  const active = useMemo(() => {
    if (activeAt === null) return null;
    const idx = units.findIndex((u) => u.start <= activeAt && activeAt < u.end);
    return idx >= 0 ? idx : null;
  }, [activeAt, units]);
  const [lex, setLex] = useState<LexToken | null>(null);
  const [loading, setLoading] = useState(false);
  const reqSeq = useRef(0);

  async function onPart(_p: RubyPart, i: number) {
    const seq = ++reqSeq.current;
    if (active === i) {
      setActiveAt(null);
      setLex(null);
      setLoading(false);
      return;
    }
    const u = units[i];
    if (!u) return;
    setActiveAt(u.start);
    const hit = findToken(u, plain, effectiveTokens);
    if (hit) {
      // Zero RPC, zero spinner: the sentence (or this word) is already analysed.
      setLoading(false);
      setLex(hit);
      onWord?.(hit, plain);
      return;
    }
    setLoading(true);
    setLex({ surface: u.base, reading: u.rt });
    try {
      const r = await explainLexCached(plain, u.base, explain, u.start);
      if (seq !== reqSeq.current) return; // the user already tapped another word
      if (r) {
        setLex(r);
        onWord?.(r, plain);
      }
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }

  const hasVoice = !!seg.voice && !!(seg.voice.placeholder_id || seg.voice.object || seg.voice.ref || seg.voice.url);
  const zhContent = useMemo(() => (seg.zh ? renderLinesWithBreaks(seg.zh) : ''), [seg.zh]);
  return (
    <div className={'k-bi' + (compact ? ' is-compact' : '')} onClick={() => activeAt !== null && (setActiveAt(null), setLex(null))}>
      <div className="k-bi-head">
        {seg.speaker && <span className="k-bi-speaker">{seg.speaker}</span>}
        <span className="k-bi-spacer" />
        {hasVoice && (
          <VoicePill
            resolveUrl={resolveVoice}
            pending={vPending}
            failed={vFailed}
            expired={vExpired}
            preload={!vPending && !vFailed && !vExpired && Boolean(readyKey || preloadVoice)}
            preloadKey={readyKey || seg.voice?.ref || ''}
            durationMs={seg.voice?.duration_ms ?? entry?.duration_ms}
          />
        )}
      </div>
      <div className="k-bi-ja">
        <RubyText parts={units} onPartClick={onPart} activeIndex={active} />
      </div>
      {zhContent && (
        <button
          type="button"
          className={'k-bi-zh' + (showZh ? ' is-open' : '')}
          aria-expanded={showZh}
          onClick={(e) => {
            e.stopPropagation();
            setShowZh((v) => !v);
          }}
        >
          {zhContent}
        </button>
      )}
      {lex && inlineLex && (
        <div onClick={(e) => e.stopPropagation()}>
          <LexCard token={lex} onClose={() => (setActiveAt(null), setLex(null))} />
          {loading && <div className="k-lex-loading">{t('seg.lexLoading')}</div>}
        </div>
      )}
    </div>
  );
}

// Keep `cacheSentenceLex` imported reference available even if tree-shaken in callers.
void cacheSentenceLex;
