import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as RMouseEvent,
  type PointerEvent as RPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { BilingualSegment, FileSegment, LexToken, MemoryPolicy, Segment } from '@kesoku/protocol';
import { PolicyBadge, SceneChips } from '@kesoku/hud';
import { RubyText, Sheet, UiIcon, VoicePill, isImeEvent, parseRubyNotation, resolveRubyParts, t as tGlobal, useT, type RubyPart } from '@kesoku/ui';
import type { ChatItem, StreamPreview } from '../../../lib/types';
import { explainLexical, useLexicalPrefetch } from '../../../lib/lexical';
import { useStore } from '../../../lib/store';
import { sanitizeMediaRev } from '../../../lib/mediaCache';
import type { CardContext, MediaRef } from '../../cards/types';
import { toMediaRef, useImageUrl } from '../../cards/util';
import { LexCard, explainLexCached, findToken, mergeTokens, toWordUnits, useSentenceLex } from '../../segments/BilingualCard';
import { Markdown, renderInline, renderLinesWithBreaks } from '../../segments/Markdown';
import { CharacterPickerCard, hasCharacterPortraits } from '../../segments/CharacterPickerCard';
import { StickerThumb, isStickerMedia, useVoiceStatus } from '../../segments/SegmentRenderer';
import { ProposalCard } from '../../proposals/ProposalCard';
import { overlays, useOverlays } from '../../session/overlays';
import { StageChoices, choiceEntries, selectedIndices, useActivePick, type QuestionSeg } from './StageChoices';
import { useBodyBudget, useDockScroll, useScrollEdges } from './dockHooks';
import { buildStoryPages, buildStreamingStoryPages, computePageBudget } from './paginate';
import { useCgZoom, type CgZoomState } from './useCgZoom';

export interface GalgameStageProps {
  items: ChatItem[];
  preview: StreamPreview | null;
  stateFiles: Record<string, unknown>;
  ctx: CardContext;
  policy: MemoryPolicy;
  onPolicyChange: (p: MemoryPolicy) => void;
  /** @deprecated Choices now stage into `ui.composerPick` and send via Composer. Kept optional for test compatibility. */
  onPick?: (questionMessageId: string, choices: string[]) => void;
  onExit: () => void;
  /** Full display name of the active role (from the live persona list); generic agent sender names are never shown. */
  personaName?: string;
}

type AnySeg = Segment & Record<string, unknown>;

const AUDIO_EXT = /\.(mp3|wav|ogg|oga|m4a|aac|opus|flac|mp4|webm|mov)(\?|$)/i;

function isImageSeg(s: AnySeg): boolean {
  if (s.type !== 'file') return false;
  const mime = typeof s.mime === 'string' ? s.mime : '';
  if (mime) return mime.startsWith('image/');
  const name = [s.name, s.object, s.ref, s.url].find((x) => typeof x === 'string') as string | undefined;
  return !name || !AUDIO_EXT.test(name);
}

type MediaStatusMap = Record<string, { status?: string } | undefined>;

/**
 * Generation status of one CG image segment: its live placeholder's `pending` / `failed` / `expired`, or the
 * engine's `pending: true` flag (history / reload while still generating) until a `ref:` / placeholder settles.
 */
function cgSegStatus(s: AnySeg, media?: MediaStatusMap): 'pending' | 'failed' | 'expired' | null {
  const pid = typeof s.placeholder_id === 'string' ? s.placeholder_id : '';
  const st = pid ? media?.[pid]?.status : undefined;
  if (st === 'pending' || st === 'failed' || st === 'expired') return st;
  const refKey = typeof s.ref === 'string' && s.ref ? 'ref:' + s.ref : '';
  const rev = sanitizeMediaRev(typeof s.rev === 'string' ? s.rev : undefined);
  const refSt =
    (refKey && rev ? media?.[`${refKey}@${rev}`]?.status : undefined) ??
    (refKey && (!rev || (media?.[refKey] as { rev?: string } | undefined)?.rev === rev) ? media?.[refKey]?.status : undefined);
  if (refSt === 'expired') return 'expired';
  if (s.pending !== true || st === 'ready') return null;
  if (refSt === 'ready') return null;
  return refSt === 'failed' ? 'failed' : 'pending';
}

/**
 * Latest CG: newest non-sticker image `file` segment of any assistant row. Stickers / GIFs never become
 * the CG, and a placeholder that is still generating (or failed) is skipped so the previous ready CG
 * (or the fallback backdrop) stays until the new one is ready.
 */
export function latestCg(items: ChatItem[], media?: MediaStatusMap): MediaRef | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind !== 'assistant' || !Array.isArray(it.segments)) continue;
    for (let j = it.segments.length - 1; j >= 0; j--) {
      const s = it.segments[j] as AnySeg;
      if (s && isImageSeg(s)) {
        if (isStickerMedia(s)) continue;
        if (cgSegStatus(s, media)) continue;
        const ref = toMediaRef({ placeholder_id: s.placeholder_id, object: s.object, ref: s.ref, url: s.url, rev: s.rev });
        if (ref) return ref;
      }
    }
  }
  return null;
}

/** Newest assistant turn's scene illustration (non-sticker image) segment, if any. */
function newestCgSeg(items: ChatItem[]): AnySeg | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind !== 'assistant') continue;
    const segs = Array.isArray(it.segments) ? it.segments : [];
    for (let j = segs.length - 1; j >= 0; j--) {
      const s = segs[j] as AnySeg;
      if (s && isImageSeg(s) && !isStickerMedia(s)) return s;
    }
    return null;
  }
  return null;
}

/** Generation status of the newest assistant turn's scene illustration (non-sticker image). */
export function pendingCgStatus(items: ChatItem[], media?: MediaStatusMap): 'pending' | 'failed' | 'expired' | null {
  const s = newestCgSeg(items);
  return s ? cgSegStatus(s, media) : null;
}

/**
 * `ref` of the newest CG when it is a history segment (no live placeholder) the engine flagged as still generating:
 * the stage then resolves it in the background so a `media.ready` missed while offline still lands.
 */
export function pendingHistoryCgRef(items: ChatItem[], media?: MediaStatusMap): string | null {
  const s = newestCgSeg(items);
  if (!s || typeof s.placeholder_id === 'string' || typeof s.ref !== 'string' || !s.ref) return null;
  return cgSegStatus(s, media) === 'pending' ? s.ref : null;
}

type BilingualSeg = Extract<Segment, { type: 'bilingual' }>;
type StorySeg = Extract<Segment, { type: 'text' | 'bilingual' | 'file' }>;

function isStorySeg(s: Segment | undefined | null): s is StorySeg {
  if (!s) return false;
  if (s.type === 'text') return typeof s.markdown === 'string' && !!s.markdown.trim();
  if (s.type === 'bilingual') return typeof s.ja_plain === 'string';
  if (s.type === 'file') return isStickerMedia(s);
  return false;
}

/** Newest assistant turn with any story content: narration (`text`), dialogue (`bilingual`) or stickers. */
export function latestTurn(items: ChatItem[]): { item: ChatItem; segments: StorySeg[] } | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind !== 'assistant' || !Array.isArray(it.segments)) continue;
    const segments = it.segments.filter(isStorySeg);
    if (segments.length) return { item: it, segments };
  }
  return null;
}

const GENERIC_NAMES = new Set(['kesoku', 'assistant']);

function nonGeneric(n: unknown): string | undefined {
  if (typeof n !== 'string') return undefined;
  const t = n.trim();
  return t && !GENERIC_NAMES.has(t.toLowerCase()) ? t : undefined;
}

/** Speaker: segment speaker → live persona name → sender display name → non-generic sender name → generic fallback. */
export function resolveSpeaker(segSpeaker: unknown, item: ChatItem | undefined, personaName?: string): string {
  return (
    nonGeneric(segSpeaker) ||
    nonGeneric(personaName) ||
    nonGeneric(item?.sender?.display_name) ||
    nonGeneric(item?.sender?.name) ||
    tGlobal('common.aiAssistant')
  );
}

/** Latest bilingual line (+ its row, for the speaker fallback). */
export function latestLine(items: ChatItem[]): { seg: BilingualSeg; item: ChatItem } | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind !== 'assistant' || !Array.isArray(it.segments)) continue;
    for (let j = it.segments.length - 1; j >= 0; j--) {
      const s = it.segments[j];
      if (s && s.type === 'bilingual' && typeof s.ja_plain === 'string') return { seg: s, item: it };
    }
  }
  return null;
}

/** Open choices: the last question segment of the newest assistant row, unless already picked. */
export function openQuestion(items: ChatItem[]): { seg: QuestionSeg; id: string; itemKey: string } | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'user' && it.status !== 'failed') return null; // the player already answered
    if (it.kind !== 'assistant') continue;
    if (it.picked && it.picked.length) return null;
    const segs = Array.isArray(it.segments) ? it.segments : [];
    for (let j = segs.length - 1; j >= 0; j--) {
      const s = segs[j];
      if (s && s.type === 'question' && ((Array.isArray(s.choices) && s.choices.length) || hasCharacterPortraits(s))) {
        const id = s.question_message_id || it.message_id || it.key;
        return { seg: s, id, itemKey: it.key };
      }
    }
    return null;
  }
  return null;
}

/** Streaming preview → displayable line: the latest `ja:` value inside an open bilingual fence, else plain prose. */
export function previewLine(text: string): string {
  if (!text) return '';
  const fences = text.split('```');
  const inFence = fences.length % 2 === 0;
  if (inFence) {
    const body = fences[fences.length - 1];
    const ja = [...body.matchAll(/^\s*(?:ja|ja_plain)\s*:\s*["'「]?(.+?)["'」]?\s*$/gm)];
    if (ja.length) return ja[ja.length - 1][1];
  }
  // Keep only text outside complete fences; drop [file:…] tags.
  const prose = fences
    .filter((_, i) => i % 2 === 0)
    .join('\n')
    .replace(/\[file:[^\]]*\]/g, '')
    .trim();
  const paras = prose.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  return paras[paras.length - 1] ?? '';
}

/** Reveal `target` progressively (resets when the text is replaced rather than extended). */
function useTypewriter(target: string, cps = 45): string {
  const [n, setN] = useState(0);
  const prev = useRef('');
  useEffect(() => {
    if (!target.startsWith(prev.current)) setN(0);
    prev.current = target;
  }, [target]);
  useEffect(() => {
    if (n >= target.length) return;
    const t = setTimeout(() => setN((x) => Math.min(target.length, x + Math.max(1, Math.ceil((target.length - x) / 30)))), 1000 / cps);
    return () => clearTimeout(t);
  }, [n, target, cps]);
  return target.slice(0, n);
}

export type CgOrientation = 'portrait' | 'landscape' | 'square';

const CG_ORIENT_CACHE_MAX = 200;
const cgOrientationCache = new Map<string, CgOrientation>();

/** Classify a CG's natural orientation so wide/square illustrations stay uncropped on portrait screens. */
export function classifyCgOrientation(naturalWidth: number, naturalHeight: number): CgOrientation | null {
  if (!(naturalWidth > 0) || !(naturalHeight > 0)) return null;
  if (naturalWidth > naturalHeight) return 'landscape';
  if (naturalWidth < naturalHeight) return 'portrait';
  return 'square';
}

function rememberCgOrientation(url: string, orient: CgOrientation): void {
  if (!cgOrientationCache.has(url) && cgOrientationCache.size >= CG_ORIENT_CACHE_MAX) {
    const first = cgOrientationCache.keys().next().value;
    if (first !== undefined) cgOrientationCache.delete(first);
  }
  cgOrientationCache.set(url, orient);
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

interface CgLayerState {
  layers: string[];
  prevUrl: string | null;
  /** Previous-turn CG URL kept blurred during a turn transition until a new CG arrives or transition ends. */
  staleUrl: string | null;
  /** Departing CG URL kept blurred while fading out underneath a sharp new CG. */
  leavingStaleUrl: string | null;
  /** New CG URL that arrived while `transitioning` was still true, kept sharp for the rest of this turn. */
  freshUrl: string | null;
}

const EMPTY_CG_STATE: CgLayerState = {
  layers: [],
  prevUrl: null,
  staleUrl: null,
  leavingStaleUrl: null,
  freshUrl: null,
};

function stepCgLayerState(
  s: CgLayerState,
  url: string | null | undefined,
  transitioning: boolean,
  pendingCg: boolean,
  resolving: boolean,
  reduced: boolean,
): CgLayerState {
  let { layers, prevUrl, staleUrl, leavingStaleUrl, freshUrl } = s;

  const cleanUrl = url || null;
  if (cleanUrl && cleanUrl !== prevUrl) {
    const prevTop = layers[layers.length - 1] ?? null;
    const nextLeavingStale = !reduced && prevTop && (prevTop === staleUrl || prevTop === leavingStaleUrl) ? prevTop : null;
    layers = reduced || layers.length === 0 ? [cleanUrl] : [...layers.slice(-1), cleanUrl];
    prevUrl = cleanUrl;
    leavingStaleUrl = nextLeavingStale;
    staleUrl = null;
    // Initial mount (`prevTop === null`) shows the existing historical CG, which should still blur if a turn is active.
    // While `pendingCg` is true, the current turn's new CG is still generating, so any visible fallback CG must blur.
    freshUrl = transitioning && !pendingCg && prevTop !== null ? cleanUrl : null;
  }

  if (leavingStaleUrl && !layers.includes(leavingStaleUrl)) {
    leavingStaleUrl = null;
  }

  const topUrl = layers[layers.length - 1] ?? null;
  if (pendingCg) {
    freshUrl = null;
    if (topUrl && staleUrl !== topUrl) staleUrl = topUrl;
  } else if (transitioning) {
    if (topUrl && topUrl !== freshUrl && staleUrl !== topUrl) {
      staleUrl = topUrl;
    }
  } else {
    freshUrl = null;
    if (!resolving && staleUrl !== null) {
      staleUrl = null;
    }
  }

  if (
    layers === s.layers &&
    prevUrl === s.prevUrl &&
    staleUrl === s.staleUrl &&
    leavingStaleUrl === s.leavingStaleUrl &&
    freshUrl === s.freshUrl
  ) {
    return s;
  }
  return { layers, prevUrl, staleUrl, leavingStaleUrl, freshUrl };
}

/** Crossfading Ken Burns CG layers (blurs previous-turn CG during transition; frames wide/square CGs uncropped). */
function CgLayers({
  url,
  zoom,
  animating,
  transitioning,
  pendingCg,
  resolving,
}: {
  url: string | null | undefined;
  zoom: CgZoomState;
  animating: boolean;
  transitioning: boolean;
  pendingCg: boolean;
  resolving: boolean;
}) {
  const [cgState, setCgState] = useState<CgLayerState>(EMPTY_CG_STATE);
  const [orients, setOrients] = useState<Record<string, CgOrientation>>({});
  const imgRefs = useRef<Map<string, HTMLImageElement>>(new Map());
  const reduced = prefersReducedMotion();

  const nextState = stepCgLayerState(cgState, url, transitioning, pendingCg, resolving, reduced);
  if (nextState !== cgState) {
    setCgState(nextState);
  }
  const { layers, staleUrl, leavingStaleUrl } = nextState;

  useEffect(() => {
    if (layers.length <= 1) return;
    const timer = setTimeout(() => {
      setCgState((s) => (s.layers.length > 1 ? { ...s, layers: s.layers.slice(-1), leavingStaleUrl: null } : s));
    }, 1000);
    return () => clearTimeout(timer);
  }, [layers]);

  const recordImgOrientation = useCallback((u: string, img: HTMLImageElement) => {
    const orient = classifyCgOrientation(img.naturalWidth, img.naturalHeight);
    if (!orient) return;
    rememberCgOrientation(u, orient);
    setOrients((prev) => (prev[u] === orient ? prev : { ...prev, [u]: orient }));
  }, []);

  useLayoutEffect(() => {
    for (const u of layers) {
      const img = imgRefs.current.get(u);
      if (img && img.complete && img.naturalWidth > 0) {
        recordImgOrientation(u, img);
      }
    }
  }, [layers, recordImgOrientation]);

  if (!layers.length) return <div className="gg-cg-fallback" data-testid="gg-fallback" />;
  const orientOf = (u: string): CgOrientation | undefined => orients[u] ?? cgOrientationCache.get(u);
  const topUrl = layers[layers.length - 1]!;
  const topOrient = orientOf(topUrl);
  const topFramed = topOrient === 'landscape' || topOrient === 'square';
  const showAmbient = layers.some((u) => {
    const o = orientOf(u);
    return o === 'landscape' || o === 'square';
  });

  const isTopStale = staleUrl === topUrl || leavingStaleUrl === topUrl;
  const isZoomed = zoom.scale > 1.02;
  const hasTransform = isZoomed || zoom.tx !== 0 || zoom.ty !== 0;

  return (
    <>
      <img
        className={'gg-cg-ambient' + (showAmbient ? ' is-visible' : '')}
        src={topUrl}
        alt=""
        draggable={false}
        data-testid="gg-cg-ambient"
      />
      <div
        className={'gg-cg-viewport' + (animating ? ' is-animating' : '') + (isZoomed ? ' is-zoomed' : '')}
        data-testid="gg-cg-viewport"
        data-cg-transitioning={isTopStale ? 'true' : 'false'}
        data-scale={zoom.scale.toFixed(2)}
        style={hasTransform ? { transform: `translate3d(${zoom.tx}px, ${zoom.ty}px, 0) scale(${zoom.scale})` } : undefined}
      >
        {layers.map((u, i) => {
          const isTop = i === layers.length - 1;
          const isLeaving = !isTop && layers.length > 1;
          const isStale = staleUrl === u || leavingStaleUrl === u;
          const o = orientOf(u);
          const cls = [
            'gg-cg',
            isTop ? 'is-top' : '',
            isLeaving && topFramed ? 'is-leaving' : '',
            isStale ? 'is-stale' : '',
            o === 'landscape' ? 'is-landscape' : o === 'square' ? 'is-square' : '',
          ]
            .filter(Boolean)
            .join(' ');
          return (
            <img
              key={u}
              ref={(el) => {
                if (el) imgRefs.current.set(u, el);
                else imgRefs.current.delete(u);
              }}
              src={u}
              alt=""
              draggable={false}
              className={cls}
              data-testid="gg-cg"
              data-orient={o ?? undefined}
              data-stale={isStale ? 'true' : undefined}
              onLoad={(e) => recordImgOrientation(u, e.currentTarget)}
              onAnimationEnd={(e) => {
                if (e.animationName === 'gg-xfade' && layers.length > 1) {
                  setCgState((s) => (s.layers.length > 1 ? { ...s, layers: s.layers.slice(-1), leavingStaleUrl: null } : s));
                }
              }}
            />
          );
        })}
      </div>
    </>
  );
}

/** Tap-to-play voice for one dialogue line; synthesis status + background buffering (never autoplay). */
function SpeechVoice({ seg, ctx }: { seg: BilingualSegment; ctx: CardContext }) {
  const v = seg.voice;
  const st = useVoiceStatus(v, true);
  const ref = v ? toMediaRef(v) : null;
  if (!ref) return null;
  return (
    <VoicePill
      resolveUrl={(opts) => (opts?.forceRefresh ? ctx.resolveMedia(ref, { forceRefresh: true, priority: 'high' }) : ctx.resolveMedia(ref))}
      pending={st.pending}
      failed={st.failed}
      expired={st.expired}
      preload={!st.pending && !st.failed && !st.expired}
      preloadKey={st.preloadKey}
      durationMs={typeof v?.duration_ms === 'number' ? v.duration_ms : st.entry?.duration_ms}
    />
  );
}

function hasVoice(seg: BilingualSegment): boolean {
  const v = seg.voice;
  return !!v && !!(v.placeholder_id || v.object || v.ref || v.url);
}

function Speech({
  seg,
  ctx,
  speaker,
  showSpeaker,
  showVoice,
  onOpenLex,
  onLexOpenChange,
  lexCloseTick = 0,
}: {
  seg: BilingualSegment;
  ctx: CardContext;
  speaker: string;
  showSpeaker: boolean;
  showVoice: boolean;
  onOpenLex?: () => void;
  /** Reports when this line's LexCard opens / closes (the stage enters reading mode while one is open). */
  onLexOpenChange?: (open: boolean) => void;
  /** Bumped by the stage to close an open LexCard (a tap on the bare CG dismisses it). */
  lexCloseTick?: number;
}) {
  const t = useT();
  const parts = useMemo(() => resolveRubyParts(seg), [seg]);
  const plain = useMemo(() => parts.map((p) => p.base).join(''), [parts]);
  const sentenceTokens = useSentenceLex(plain);
  const effectiveTokens = useMemo(() => mergeTokens(seg.tokens, sentenceTokens), [seg.tokens, sentenceTokens]);
  const units = useMemo(() => toWordUnits(parts, seg.tokens?.length ? seg.tokens : sentenceTokens), [parts, seg.tokens, sentenceTokens]);
  const [activeAt, setActiveAt] = useState<number | null>(null);
  const active = useMemo(() => {
    if (activeAt === null) return null;
    const idx = units.findIndex((u) => u.start <= activeAt && activeAt < u.end);
    return idx >= 0 ? idx : null;
  }, [activeAt, units]);
  const [lex, setLex] = useState<LexToken | null>(null);
  const [loading, setLoading] = useState(false);
  const reqSeq = useRef(0);
  const lexRef = useRef<HTMLDivElement | null>(null);

  const lexIsOpen = !!lex;
  const lexCb = useRef(onLexOpenChange);
  lexCb.current = onLexOpenChange;
  const lexReported = useRef(false);
  useEffect(() => {
    if (lexIsOpen === lexReported.current) return;
    lexReported.current = lexIsOpen;
    lexCb.current?.(lexIsOpen);
  }, [lexIsOpen]);
  useEffect(
    () => () => {
      if (lexReported.current) {
        lexReported.current = false;
        lexCb.current?.(false);
      }
    },
    [],
  );
  const closeTickSeen = useRef(lexCloseTick);
  useEffect(() => {
    if (lexCloseTick === closeTickSeen.current) return;
    closeTickSeen.current = lexCloseTick;
    reqSeq.current++;
    setActiveAt(null);
    setLex(null);
    setLoading(false);
  }, [lexCloseTick]);

  useEffect(() => {
    if (lex && lexRef.current && typeof lexRef.current.scrollIntoView === 'function') {
      lexRef.current.scrollIntoView({ block: 'nearest' });
    }
  }, [lex]);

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
    onOpenLex?.();
    const hit = findToken(u, plain, effectiveTokens);
    if (hit) {
      setLoading(false);
      setLex(hit);
      return;
    }
    setLoading(true);
    setLex({ surface: u.base, reading: u.rt });
    try {
      const fetcher = (txt: string, tok: string, offset?: number) =>
        ctx.explain ? ctx.explain(txt, tok, offset) : explainLexical(ctx.sessionId, txt, tok, offset);
      const explained = await explainLexCached(plain, u.base, fetcher, u.start);
      if (seq !== reqSeq.current) return;
      if (explained) setLex(explained);
    } catch {
      /* keep surface/reading fallback */
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }

  const zhContent = useMemo(() => (seg.zh ? renderLinesWithBreaks(seg.zh) : ''), [seg.zh]);
  return (
    <div
      className="gg-speech"
      onClick={(e) => {
        if (activeAt !== null) {
          e.stopPropagation();
          setActiveAt(null);
          setLex(null);
        }
      }}
    >
      {(showSpeaker || showVoice) && (
        <div className="gg-speech-head">
          {showSpeaker ? <span className="gg-speech-name">{speaker}</span> : <span />}
          {showVoice && <SpeechVoice seg={seg} ctx={ctx} />}
        </div>
      )}
      <div className="gg-line">
        <RubyText parts={units} onPartClick={onPart} activeIndex={active} />
      </div>
      {zhContent && <div className="gg-zh">{zhContent}</div>}
      {lex && (
        <div ref={lexRef} className="gg-lex" onClick={(e) => e.stopPropagation()}>
          <LexCard token={lex} onClose={() => (setActiveAt(null), setLex(null))} />
          {loading && <div className="k-lex-loading">{t('seg.lexLoading')}</div>}
        </div>
      )}
    </div>
  );
}

type DockView = 'story' | 'choices';
type TurnInfo = ReturnType<typeof latestTurn>;

function isInlineChoicesLayout(stageEl: HTMLElement | null): boolean {
  if (!stageEl) return false;
  const w = stageEl.clientWidth;
  const h = stageEl.clientHeight;
  if (w <= 0 || h <= 0) return false;
  return w >= 760 || h >= 860;
}

/** True while the user's latest turn is still uploading/dispatching before the engine preview arrives. */
function hasSendingUserTurn(items: ChatItem[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'assistant') return false;
    if (it.kind === 'user') return it.status === 'sending';
  }
  return false;
}

/** Last narration paragraph of a markdown block (blank-line separated). */
function lastParagraph(md: string): string {
  const paras = md
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  return paras[paras.length - 1] ?? '';
}

/**
 * Question recap shown above the choice rows (spec §5.4). Source is the current turn only: its last bilingual
 * line, else the question prompt, else the last narration paragraph.
 */
function Recap({ turn, prompt, onBack }: { turn: TurnInfo; prompt: string; onBack: () => void }) {
  const segs = turn?.segments ?? [];
  let line: BilingualSegment | null = null;
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = segs[i];
    if (s && s.type === 'bilingual') {
      line = s;
      break;
    }
  }
  let body: ReactNode = null;
  if (line) {
    body = (
      <>
        <div className="gg-recap-ja" lang="ja">
          <RubyText parts={resolveRubyParts(line)} />
        </div>
        {line.zh && <div className="gg-recap-zh">{renderLinesWithBreaks(line.zh)}</div>}
      </>
    );
  } else if (prompt.trim()) {
    body = <div className="gg-recap-prompt">{renderInline(prompt, 'grp')}</div>;
  } else {
    let para = '';
    for (let i = segs.length - 1; i >= 0 && !para; i--) {
      const s = segs[i];
      if (s && s.type === 'text') para = lastParagraph(s.markdown);
    }
    if (para) body = <div className="gg-recap-narration">{renderInline(para, 'grn')}</div>;
  }
  if (!body) return null;
  // A div, not a button: it is a pointer shortcut back to the story (the back button is the keyboard path), and it
  // keeps role queries for choice labels unambiguous.
  return (
    <div className="gg-recap" data-testid="gg-recap" onClick={onBack}>
      {body}
    </div>
  );
}

/** Elements whose pointer events never count as a tap / swipe on the bare CG. */
const CHROME_SELECTOR = '.gg-top, .gg-bottom, .gg-cg-reset';
/** Overlays above the stage that own Escape (sheets, the mobile drawer, modals, the lightbox, fullscreen cards). */
const ESCAPE_OWNER_SELECTOR = '.k-sheet-root, .k-drawer-root.is-open, .k-drawer-root.is-closing, .k-sedit-root, .k-modal-backdrop, .k-imgview, .k-fullscreen';
/** Open transient layers that a tap on the CG dismisses instead of hiding the chrome (spec §5.6, N4). */
const DISMISS_SELECTOR = '.k-hud-policy-pop, .gg-lex';

function closestIn(target: EventTarget | null, selector: string): boolean {
  const el = target as Element | null;
  return !!el && typeof el.closest === 'function' && !!el.closest(selector);
}

function focusEl(el: HTMLElement | null | undefined): void {
  if (!el) return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
}

/**
 * Immersive visual-novel stage ("single flip dock" + fixed-height paged dialogue box): full-bleed CG,
 * one 36px HUD row, and a fixed-height paged story textbox (tap left/right to turn pages) or choices face.
 * Voice playback is strictly tap-to-play; clips are only buffered in the background.
 */
export function GalgameStage({ items, preview, stateFiles, ctx, policy, onPolicyChange, onExit, personaName }: GalgameStageProps) {
  const t = useT();
  const media = useStore((s) => s.media);
  const proposalsAll = useStore((s) => s.proposals);
  const autoHeight = useStore((s) => s.settings.galgameAutoHeight);
  const cgRef = useMemo(() => latestCg(items, media), [items, media]);
  const cgUrl = useImageUrl(ctx.resolveMedia, cgRef);
  const cgStatus = useMemo(() => pendingCgStatus(items, media), [items, media]);
  const pendingCgRef = useMemo(() => pendingHistoryCgRef(items, media), [items, media]);
  const resolveMediaRef = useRef(ctx.resolveMedia);
  resolveMediaRef.current = ctx.resolveMedia;
  useEffect(() => {
    if (!pendingCgRef) return;
    // Cancellable: unmount / a newer CG aborts the wait (and its fallback probes) immediately.
    const ac = new AbortController();
    resolveMediaRef.current({ ref: pendingCgRef, pending: true }, { signal: ac.signal }).catch(() => {});
    return () => ac.abort();
  }, [pendingCgRef, ctx.sessionId]);
  const turn = useMemo(() => latestTurn(items), [items]);
  const question = useMemo(() => openQuestion(items), [items]);
  const qid = question?.id;
  const activePick = useActivePick(ctx.sessionId, qid);
  const streamText = preview && !preview.interrupted && preview.text.trim() ? preview.text : '';
  const streaming = !!streamText;
  const isWaiting = !!preview && !preview.interrupted && !streamText;
  const busy = !!preview && !preview.interrupted;
  const cgPending = cgStatus === 'pending';
  const cgTransitioning = busy || hasSendingUserTurn(items);
  const cgResolving = !!cgRef && cgUrl === undefined;
  useLexicalPrefetch(ctx.sessionId, items, busy);

  // Which story belongs to the open question: a question-only turn never shows an older, stale story.
  const storyIsCurrent = !!turn && (!question || turn.item.key === question.itemKey);
  const qOnly = !!question && !storyIsCurrent && !busy;
  const portraits = !!question && hasCharacterPortraits(question.seg);
  const entries = useMemo(() => (question && !portraits ? choiceEntries(question.seg) : []), [question, portraits]);
  const inlineOne = !!question && !portraits && entries.length === 1 && !qOnly;
  const hasFace = !!question && !inlineOne;
  const stagedCount = portraits ? (activePick?.items.length ?? 0) : selectedIndices(entries, activePick).length;
  const pickKey = activePick ? activePick.items.map((it) => `${it.key ?? ''}:${it.value}`).join('|') : '';
  const choiceCount = portraits ? question!.seg.choice_items?.length || question!.seg.choices.length : entries.length;
  const pending = useMemo(
    () => Object.values(proposalsAll).filter((p) => p.session_id === ctx.sessionId && (p.status ?? 'pending') === 'pending'),
    [proposalsAll, ctx.sessionId],
  );

  const [view, setView] = useState<DockView>('story');
  const [expandSource, setExpandSource] = useState<'none' | 'manual' | 'lex'>('none');
  const expanded = expandSource !== 'none';
  const fullScene = expandSource === 'manual';
  const [uiHidden, setUiHidden] = useState(false);
  const [memOpen, setMemOpen] = useState(false);
  const [lexOpen, setLexOpen] = useState(0);
  const [lexCloseTick, setLexCloseTick] = useState(0);
  const [srText, setSrText] = useState('');
  const [focusNonce, setFocusNonce] = useState(0);
  const dismissOnly = useRef(false);
  const press = useRef<{ x: number; y: number } | null>(null);
  const suppressTap = useRef(false);
  const bodyPress = useRef<{ x: number; y: number } | null>(null);
  const bodyDragged = useRef(false);
  const focusAfter = useRef<'face' | 'body' | null>(null);
  const faceHasFocus = useRef(false);
  const freezeRec = useRef<{ top: number; bodyH: number } | null>(null);
  const frozenAt = useRef<{ w: number; h: number } | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const bodyWrapRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const faceRef = useRef<HTMLDivElement | null>(null);

  const effectiveView: DockView = qOnly ? 'choices' : hasFace ? view : 'story';
  const showBox = !!turn || streaming || isWaiting || !!question;

  // ---- Story content & pagination ----
  const segs = useMemo(() => (storyIsCurrent || !question ? (turn?.segments ?? []) : []), [storyIsCurrent, question, turn]);
  const speeches = useMemo(() => segs.filter((s): s is BilingualSegment => s.type === 'bilingual'), [segs]);
  const firstSpeech = speeches[0];
  const speaker = resolveSpeaker(firstSpeech?.speaker, turn?.item, personaName);
  const roleName = resolveSpeaker(undefined, turn?.item, personaName);
  const voicedSpeeches = speeches.filter(hasVoice);
  const headerVoiceSeg =
    speeches.length === 1 && hasVoice(speeches[0])
      ? speeches[0]
      : voicedSpeeches.length === 1 && resolveSpeaker(voicedSpeeches[0].speaker, turn?.item, personaName) === speaker
        ? voicedSpeeches[0]
        : null;

  const bodyDims = useBodyBudget(bodyRef, !qOnly && !expanded && showBox, { autoHeight, wrapRef: bodyWrapRef });
  const maxWeight = useMemo(() => computePageBudget(bodyDims.w, bodyDims.h, bodyDims.fontSize), [bodyDims.w, bodyDims.h, bodyDims.fontSize]);
  const pages = useMemo(
    () =>
      streaming
        ? buildStreamingStoryPages(streamText, {
            personaName,
            defaultSpeaker: roleName,
            maxWeight,
            resolveSpeaker,
            isSticker: (ref) => isStickerMedia({ ref }),
          })
        : buildStoryPages(segs, {
            turnItem: turn?.item,
            personaName,
            defaultSpeaker: speaker,
            headerVoiceSeg,
            maxWeight,
            resolveSpeaker,
            hasVoice,
          }),
    [streaming, streamText, segs, turn?.item, personaName, roleName, speaker, headerVoiceSeg, maxWeight],
  );
  const tailPage = streaming && pages.length > 0 ? pages[pages.length - 1]! : null;
  const tailTarget = !tailPage
    ? ''
    : tailPage.kind === 'narration'
      ? tailPage.markdown
      : tailPage.kind === 'streaming-speech' && !tailPage.closed && !tailPage.zh
        ? tailPage.jaPlain
        : '';
  const typedTail = useTypewriter(tailTarget);

  const [page, setPage] = useState(0);
  const prevSessionId = useRef(ctx.sessionId);
  const prevTurnKey = useRef(turn?.item.key);
  const prevBusy = useRef(busy);
  const prevPreviewTurnId = useRef(preview?.turn_id);
  const prevRoundId = useRef(preview?.round_id);
  useLayoutEffect(() => {
    const sessionChanged = prevSessionId.current !== ctx.sessionId;
    const turnChanged = prevTurnKey.current !== turn?.item.key;
    const startedBusy = !prevBusy.current && busy;
    const previewTurnChanged = busy && prevPreviewTurnId.current !== preview?.turn_id;
    const roundChanged = busy && prevRoundId.current !== preview?.round_id;
    const settledFromBusy = prevBusy.current && !busy;

    prevSessionId.current = ctx.sessionId;
    prevTurnKey.current = turn?.item.key;
    prevBusy.current = busy;
    prevPreviewTurnId.current = preview?.turn_id;
    prevRoundId.current = preview?.round_id;

    if (sessionChanged || startedBusy || previewTurnChanged || roundChanged || (!settledFromBusy && turnChanged)) {
      setPage(0);
    }
  }, [ctx.sessionId, turn?.item.key, busy, preview?.turn_id, preview?.round_id]);

  const safePage = pages.length ? Math.min(page, pages.length - 1) : 0;
  const activePage = pages[safePage];
  const isPaged = !qOnly && !isWaiting && !fullScene && pages.length > 0;
  const canOpenChoices = hasFace && !qOnly && !busy && effectiveView === 'story';
  const canPrev = isPaged && safePage > 0;
  const nextOpensChoices = isPaged && safePage >= pages.length - 1 && canOpenChoices;
  const canNext = isPaged && (safePage < pages.length - 1 || nextOpensChoices);
  const showPageNum = isPaged && pages.length > 1;

  // Question changed or closed: back to the story face. Focus moves only if it was inside the face.
  const prevQid = useRef(qid);
  useEffect(() => {
    if (prevQid.current === qid) return;
    prevQid.current = qid;
    const hadFocus = faceHasFocus.current || (!!faceRef.current && faceRef.current.contains(document.activeElement));
    faceHasFocus.current = false;
    setView('story');
    if (hadFocus) {
      focusAfter.current = 'body';
      setFocusNonce((n) => n + 1);
    }
  }, [qid]);

  // Screen-reader announcement, once per question id (never on unrelated re-renders).
  useEffect(() => {
    setSrText(qid ? t('galgame.choicesCountAria', { count: choiceCount }) : '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qid]);

  // A new turn starting leaves reading mode and pure-CG mode.
  useEffect(() => {
    if (!busy) return;
    setExpandSource('none');
    setUiHidden(false);
  }, [busy]);

  // LexCard expands the box vertically; closing the last LexCard collapses unless the user toggled manually.
  const lexWasOpen = useRef(false);
  useEffect(() => {
    const open = lexOpen > 0;
    if (open === lexWasOpen.current) return;
    lexWasOpen.current = open;
    if (open) {
      setExpandSource((src) => (src === 'none' ? 'lex' : src));
    } else {
      setExpandSource((src) => (src === 'lex' ? 'none' : src));
    }
  }, [lexOpen]);
  const onLexOpenChange = useCallback((open: boolean) => setLexOpen((n) => Math.max(0, n + (open ? 1 : -1))), []);

  // The memory sheet closes once nothing is pending.
  useEffect(() => {
    if (memOpen && pending.length === 0) setMemOpen(false);
  }, [memOpen, pending.length]);

  const toggleExpanded = useCallback(() => {
    setExpandSource((src) => (src === 'none' ? 'manual' : 'none'));
  }, []);
  const openChoices = useCallback(() => {
    focusAfter.current = 'face';
    setView('choices');
    setFocusNonce((n) => n + 1);
  }, []);
  const backToStory = useCallback(() => {
    focusAfter.current = 'body';
    faceHasFocus.current = false;
    setView('story');
    setFocusNonce((n) => n + 1);
  }, []);

  // Focus moves after the view switch has committed.
  useLayoutEffect(() => {
    const want = focusAfter.current;
    if (!want) return;
    focusAfter.current = null;
    if (want === 'face') {
      const face = faceRef.current;
      if (!face) return;
      focusEl(
        face.querySelector<HTMLElement>('.gg-choice.is-on, .k-cpick-card.is-selected .k-cpick-hit') ??
          face.querySelector<HTMLElement>('.gg-choice, .k-cpick-hit') ??
          face.querySelector<HTMLElement>('.gg-face-back'),
      );
    } else {
      focusEl(bodyRef.current);
    }
  }, [focusNonce]);

  const cgWrapRef = useRef<HTMLDivElement | null>(null);
  const enterPureCg = useCallback(() => setUiHidden(true), []);
  const exitPureCg = useCallback(() => setUiHidden(false), []);
  const cgZoom = useCgZoom({
    containerRef: cgWrapRef,
    enabled: !!cgUrl,
    active: uiHidden,
    resetKey: cgUrl ?? null,
    onEnterFullscreen: enterPureCg,
    onSingleTapExit: exitPureCg,
  });

  // Escape & ArrowLeft/ArrowRight paging.
  const latest = useRef({
    uiHidden,
    isZoomed: cgZoom.isZoomed,
    resetZoom: cgZoom.resetZoom,
    expanded,
    effectiveView,
    qOnly,
    backToStory,
    openChoices,
    isWaiting,
    safePage,
    pageCount: pages.length,
    canOpenChoices,
  });
  latest.current = {
    uiHidden,
    isZoomed: cgZoom.isZoomed,
    resetZoom: cgZoom.resetZoom,
    expanded,
    effectiveView,
    qOnly,
    backToStory,
    openChoices,
    isWaiting,
    safePage,
    pageCount: pages.length,
    canOpenChoices,
  };
  useEffect(() => {
    const ownedElsewhere = () =>
      !!document.querySelector(ESCAPE_OWNER_SELECTOR) ||
      !!useOverlays.getState().image ||
      !!useOverlays.getState().imageInfo ||
      !!stageRef.current?.querySelector('.k-hud-policy-pop');
    const isTextField = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      if (!el) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
    };
    // Snapshot in the capture phase: an overlay's own Escape handler may already have closed it (and flushed) by the
    // time the bubbling listener below runs.
    let snap: { ev: KeyboardEvent; owned: boolean } | null = null;
    const onCapture = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeEvent(e)) snap = { ev: e, owned: ownedElsewhere() };
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeEvent(e)) return;
      if (e.key === 'Escape') {
        const owned = (snap?.ev === e && snap.owned) || ownedElsewhere();
        snap = null;
        if (owned) return;
        const s = latest.current;
        if (s.uiHidden && s.isZoomed) {
          s.resetZoom(true);
        } else if (s.uiHidden) {
          setUiHidden(false);
        } else if (s.expanded) {
          setExpandSource('none');
        } else if (s.effectiveView === 'choices' && !s.qOnly) {
          s.backToStory();
        }
        return;
      }
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (ownedElsewhere() || isTextField(e.target) || isTextField(document.activeElement)) return;
        const s = latest.current;
        if (s.uiHidden || s.expanded || s.effectiveView !== 'story' || s.qOnly || s.isWaiting || s.pageCount === 0) return;
        if (e.key === 'ArrowLeft') {
          if (s.safePage > 0) setPage((p) => Math.max(0, Math.min(p, s.pageCount - 1) - 1));
        } else if (s.safePage < s.pageCount - 1) {
          setPage((p) => Math.min(s.pageCount - 1, p + 1));
        } else if (s.canOpenChoices && !isInlineChoicesLayout(stageRef.current)) {
          s.openChoices();
        }
      }
    };
    window.addEventListener('keydown', onCapture, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onCapture, true);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  // ---- Pick-shift freeze (spec §5.4, S1 + N3) ----
  const clearFreeze = useCallback(() => {
    const box = boxRef.current;
    const bodyWrap = bodyWrapRef.current;
    if (box) {
      box.style.maxHeight = '';
      box.style.transition = '';
    }
    if (bodyWrap) bodyWrap.style.flex = '';
    frozenAt.current = null;
  }, []);
  const onFaceClickCapture = () => {
    const box = boxRef.current;
    if (!box) return;
    freezeRec.current = { top: box.getBoundingClientRect().top, bodyH: bodyWrapRef.current?.offsetHeight ?? 0 };
    // Only the commit of this click may use the record.
    const drop = () => {
      freezeRec.current = null;
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(drop);
    else setTimeout(drop, 0);
  };
  useLayoutEffect(() => {
    const rec = freezeRec.current;
    freezeRec.current = null;
    if (!pickKey) {
      clearFreeze();
      return;
    }
    const box = boxRef.current;
    if (!rec || !box) return;
    const d = rec.top - box.getBoundingClientRect().top;
    if (d > 0.5) {
      // No max-height transition while frozen: rows must not slide (the dock animates only on real view changes).
      box.style.transition = 'none';
      box.style.maxHeight = `${Math.max(0, box.offsetHeight - d)}px`;
      if (bodyWrapRef.current && rec.bodyH > 0) bodyWrapRef.current.style.flex = `0 0 ${rec.bodyH}px`;
      const st = stageRef.current?.getBoundingClientRect();
      frozenAt.current = st ? { w: st.width, h: st.height } : null;
    } else if (d < -0.5) {
      clearFreeze();
    }
  }, [pickKey, clearFreeze]);
  useLayoutEffect(() => clearFreeze(), [effectiveView, qid, expanded, clearFreeze]);
  useEffect(() => {
    const st = stageRef.current;
    if (!st || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const f = frozenAt.current;
      if (!f) return;
      const r = st.getBoundingClientRect();
      if (Math.abs(r.width - f.w) > 0.5 || Math.abs(r.height - f.h) > 0.5) clearFreeze();
    });
    ro.observe(st);
    return () => ro.disconnect();
  }, [clearFreeze]);

  // ---- Story body scroll ----
  const followStream = streaming && (fullScene || (pages.length > 0 && safePage === pages.length - 1));
  useDockScroll(bodyRef, { streamText, turnKey: turn?.item.key, pageKey: activePage?.id, active: !qOnly, followStream });
  const edges = useScrollEdges(bodyRef, [turn?.item.key, activePage?.id, pages.length, streamText, expandSource, effectiveView, isWaiting, qOnly]);
  const metaRef = useRef<HTMLDivElement | null>(null);
  const metaEdges = useScrollEdges(metaRef, [stateFiles, cgStatus], 'x');

  // ---- Pure-CG gestures (tap CG hides UI; swipe-up exit removed to prevent accidental triggers) ----
  const onStagePointerDown = (e: RPointerEvent) => {
    dismissOnly.current = !!stageRef.current?.querySelector(DISMISS_SELECTOR);
    suppressTap.current = false;
    press.current = closestIn(e.target, CHROME_SELECTOR) ? null : { x: e.clientX ?? 0, y: e.clientY ?? 0 };
  };
  const onStagePointerMove = (e: RPointerEvent) => {
    const p = press.current;
    if (!p || typeof e.clientX !== 'number' || typeof e.clientY !== 'number') return;
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) suppressTap.current = true;
  };
  const onStagePointerUp = (e: RPointerEvent) => {
    const p = press.current;
    press.current = null;
    if (!p || typeof e.clientY !== 'number') return;
    if (typeof e.clientX === 'number' && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) suppressTap.current = true;
  };
  const onCgClick = () => {
    if (cgZoom.shouldSuppressClick()) return;
    if (uiHidden && cgZoom.zoom.scale > 1.02) return;
    if (dismissOnly.current) {
      dismissOnly.current = false;
      if (lexOpen > 0 || stageRef.current?.querySelector('.gg-lex')) setLexCloseTick((n) => n + 1);
      return;
    }
    if (suppressTap.current) {
      suppressTap.current = false;
      return;
    }
    setUiHidden((h) => !h);
  };

  // ---- Story textbox left/right click paging (last page forward opens choices on phone) ----
  const onBodyPointerDown = (e: RPointerEvent) => {
    bodyDragged.current = false;
    bodyPress.current = { x: e.clientX ?? 0, y: e.clientY ?? 0 };
  };
  const onBodyPointerMove = (e: RPointerEvent) => {
    const p = bodyPress.current;
    if (!p || typeof e.clientX !== 'number' || typeof e.clientY !== 'number') return;
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) bodyDragged.current = true;
  };
  const onBodyPointerUp = (e: RPointerEvent) => {
    const p = bodyPress.current;
    bodyPress.current = null;
    if (!p || typeof e.clientX !== 'number' || typeof e.clientY !== 'number') return;
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) bodyDragged.current = true;
  };
  const onBodyClick = (e: RMouseEvent<HTMLDivElement>) => {
    if (bodyDragged.current) {
      bodyDragged.current = false;
      return;
    }
    if (closestIn(e.target, 'button, a, [role="button"], .k-word, ruby, rt, img, .k-voice, .gg-lex, .k-spoiler, details, summary')) return;
    if (lexOpen > 0 || stageRef.current?.querySelector('.gg-lex')) {
      setLexCloseTick((n) => n + 1);
      return;
    }
    if (expanded || isWaiting || pages.length === 0) return;
    const r = e.currentTarget.getBoundingClientRect();
    const isLeft = r.width > 0 && e.clientX - r.left < r.width / 2;
    if (isLeft) {
      if (safePage > 0) setPage((p) => Math.max(0, Math.min(p, pages.length - 1) - 1));
    } else if (safePage < pages.length - 1) {
      setPage((p) => Math.min(pages.length - 1, p + 1));
    } else if (canOpenChoices && !isInlineChoicesLayout(stageRef.current)) {
      openChoices();
    }
  };

  const isMulti = !!question?.seg.multi;
  const prompt = question?.seg.prompt ?? '';
  const statusText = (() => {
    if (!question) return '';
    if (isMulti) {
      const cap = question.seg.max && question.seg.max > 0 ? `/${question.seg.max}` : '';
      return t('seg.selectedCount', { count: stagedCount, cap });
    }
    return stagedCount > 0 ? t('seg.selectedCount', { count: 1, cap: '/1' }) : t('seg.singleSelect');
  })();

  const memBtn =
    pending.length > 0 ? (
      <button
        type="button"
        className="gg-mem-btn"
        aria-label={t('galgame.memoryPending', { count: pending.length })}
        aria-haspopup="dialog"
        onClick={(e) => {
          e.stopPropagation();
          setMemOpen(true);
        }}
      >
        <UiIcon name="brain" size={16} />
        <span className="gg-mem-lbl" aria-hidden>
          {t('galgame.memoryPending', { count: pending.length })}
        </span>
        <span className="gg-mem-count" aria-hidden>
          {pending.length}
        </span>
      </button>
    ) : null;

  const faceHeadPlain = !portraits && !isMulti && !prompt;
  const showFaceBack = !qOnly;
  const showFaceHead = showFaceBack || (qOnly && !!memBtn) || !portraits;

  return (
    <div
      ref={stageRef}
      className={'gg-stage k-scope-dark' + (uiHidden ? ' is-ui-hidden' : '')}
      data-testid="galgame-stage"
      onPointerDown={onStagePointerDown}
      onPointerMove={onStagePointerMove}
      onPointerUp={onStagePointerUp}
      onPointerCancel={() => {
        press.current = null;
      }}
    >
      <div
        ref={cgWrapRef}
        className="gg-cg-wrap"
        aria-hidden
        data-drawer-no-swipe={uiHidden || cgZoom.isZoomed ? '' : undefined}
        onClick={onCgClick}
        {...cgZoom.handlers}
      >
        <CgLayers
          url={cgUrl}
          zoom={cgZoom.zoom}
          animating={cgZoom.animating}
          transitioning={cgTransitioning}
          pendingCg={cgPending}
          resolving={cgResolving}
        />
        <div className="gg-vignette" />
      </div>

      {uiHidden && cgZoom.isZoomed && (
        <button
          type="button"
          className="gg-cg-reset"
          data-testid="gg-cg-reset"
          onClick={(e) => {
            e.stopPropagation();
            cgZoom.resetZoom(true);
          }}
        >
          {t('shell.zoomReset', { pct: Math.round(cgZoom.zoom.scale * 100) })}
        </button>
      )}

      <div className="gg-top">
        <button type="button" className="gg-hud-btn gg-back" onClick={onExit} aria-label={t('galgame.backToBubblesAria')}>
          <UiIcon name="log" size={17} />
          <span className="gg-hud-lbl" aria-hidden>
            {t('galgame.logLabel')}
          </span>
        </button>
        <div ref={metaRef} className={'gg-top-meta' + (metaEdges.atEnd ? '' : ' has-more')} data-drawer-no-swipe="">
          {cgStatus && (
            <span
              className={'gg-cg-status is-' + cgStatus}
              role="status"
              data-testid="gg-cg-status"
              aria-label={cgStatus === 'pending' ? t('galgame.cgPending') : cgStatus === 'expired' ? t('media.expired') : t('galgame.cgFailed')}
              title={cgStatus === 'pending' ? t('galgame.cgPending') : cgStatus === 'expired' ? t('media.expired') : t('galgame.cgFailed')}
            >
              <UiIcon name={cgStatus === 'pending' ? 'palette' : 'image'} size={16} />
              <span className="gg-hud-lbl">
                {cgStatus === 'pending' ? t('galgame.cgPending') : cgStatus === 'expired' ? t('media.expired') : t('galgame.cgFailed')}
              </span>
            </span>
          )}
          <SceneChips scene={stateFiles['game/scene.json']} glass />
        </div>
        <div className="gg-top-actions">
          <PolicyBadge modeId="galgame" policy={policy} onPolicyChange={onPolicyChange} glass />
          {cgUrl && cgRef?.ref && (
            <button
              type="button"
              className="gg-hud-btn gg-info"
              data-testid="gg-info-btn"
              aria-label={t('mediaInfo.tip')}
              title={t('mediaInfo.tip')}
              onClick={() => overlays.imageInfo({ ref: cgRef.ref!, sessionId: ctx.sessionId, imageUrl: cgUrl })}
            >
              <UiIcon name="info" size={17} />
            </button>
          )}
          {uiHidden && cgUrl && (
            <button
              type="button"
              className="gg-hud-btn gg-zoom"
              aria-label={t('galgame.zoomCg')}
              title={t('galgame.zoomCg')}
              onClick={() => overlays.image(cgUrl, undefined, cgRef?.ref ? { ref: cgRef.ref, sessionId: ctx.sessionId } : undefined)}
            >
              <UiIcon name="maximize" size={17} />
            </button>
          )}
          <button
            type="button"
            className="gg-hud-btn gg-ui-toggle"
            aria-pressed={uiHidden}
            aria-label={uiHidden ? t('galgame.showUi') : t('galgame.hideUi')}
            title={uiHidden ? t('galgame.showUi') : t('galgame.hideUi')}
            onClick={() => setUiHidden((h) => !h)}
          >
            <UiIcon name={uiHidden ? 'eye' : 'eye-off'} size={17} />
          </button>
        </div>
      </div>

      <div className="gg-bottom">
        {showBox && (
          <div
            ref={boxRef}
            className={[
              'gg-box',
              autoHeight ? 'is-auto-height' : '',
              expanded ? 'is-expanded' : '',
              fullScene ? 'is-full-scene' : '',
              hasFace ? 'has-q' : '',
              portraits ? 'is-cpick' : '',
              qOnly ? 'is-q-only' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            data-view={effectiveView}
            data-testid="gg-box"
          >
            {!qOnly && (
              <div className="gg-box-head">
                <span className="gg-nameplate">
                  {isWaiting ? roleName : fullScene ? (streaming ? roleName : speaker) : (activePage?.speaker ?? (streaming ? roleName : speaker))}
                </span>
                <div className="gg-head-right">
                  {!streaming && !isWaiting && headerVoiceSeg && <SpeechVoice seg={headerVoiceSeg} ctx={ctx} />}
                  {memBtn}
                  <button
                    type="button"
                    className="gg-expand-btn"
                    aria-expanded={expanded}
                    aria-label={expanded ? t('galgame.collapse') : t('galgame.expand')}
                    title={expanded ? t('galgame.collapse') : t('galgame.expand')}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleExpanded();
                    }}
                  >
                    <UiIcon name={expanded ? 'chevron-down' : 'chevron-up'} size={16} />
                  </button>
                </div>
              </div>
            )}
            {!qOnly && (
              <div
                ref={bodyWrapRef}
                className={'gg-body-wrap' + (isPaged ? ' is-paged' : '') + (showPageNum ? ' has-page-num' : '')}
                data-testid="gg-body-wrap"
              >
                <div
                  ref={bodyRef}
                  tabIndex={-1}
                  className={
                    'gg-box-body' +
                    (isPaged ? ' is-paged' : '') +
                    (edges.atStart ? '' : ' has-top') +
                    (edges.atEnd ? '' : ' has-more')
                  }
                  data-testid="gg-box-body"
                  onPointerDown={onBodyPointerDown}
                  onPointerMove={onBodyPointerMove}
                  onPointerUp={onBodyPointerUp}
                  onPointerCancel={() => {
                    bodyPress.current = null;
                  }}
                  onClick={onBodyClick}
                >
                  {isWaiting || (streaming && pages.length === 0) ? (
                    <div className="gg-typing" role="status" data-testid="gg-typing">
                      <span className="k-typing-dots" aria-hidden>
                        <span />
                        <span />
                        <span />
                      </span>
                      <span className="k-typing-label">
                        <b>{roleName}</b> {t('stream.typing')}
                      </span>
                    </div>
                  ) : (
                    pages.map((p, i) => {
                      const isActive = i === safePage;
                      const isTailStreaming = streaming && i === pages.length - 1;
                      return (
                        <div
                          key={p.id}
                          className={'gg-page' + (isActive ? ' is-active' : '')}
                          data-page-index={i}
                          aria-hidden={!fullScene && !isActive ? true : undefined}
                        >
                          {p.kind === 'narration' ? (
                            isTailStreaming ? (
                              <div className="gg-narration is-typing">
                                {typedTail}
                                <span className="gg-caret" aria-hidden />
                              </div>
                            ) : (
                              <div className="gg-narration">
                                <Markdown text={p.markdown} />
                              </div>
                            )
                          ) : p.kind === 'speech' ? (
                            <Speech
                              seg={p.seg}
                              ctx={ctx}
                              speaker={p.speaker}
                              showSpeaker={fullScene && p.showSpeaker}
                              showVoice={p.showVoice}
                              onLexOpenChange={onLexOpenChange}
                              lexCloseTick={lexCloseTick}
                            />
                          ) : p.kind === 'streaming-speech' ? (
                            <div className="gg-speech">
                              {fullScene && p.showSpeaker && (
                                <div className="gg-speech-head">
                                  <span className="gg-speech-name">{p.speaker}</span>
                                </div>
                              )}
                              {isTailStreaming && !p.closed && !p.zh ? (
                                <div className="gg-line is-typing" lang="ja">
                                  {typedTail}
                                  <span className="gg-caret" aria-hidden />
                                </div>
                              ) : (
                                <div className="gg-line" lang="ja">
                                  <RubyText parts={parseRubyNotation(p.jaSource)} />
                                </div>
                              )}
                              {p.zh && (
                                <div className="gg-zh is-static">
                                  {renderLinesWithBreaks(p.zh)}
                                  {isTailStreaming && !p.closed && <span className="gg-caret" aria-hidden />}
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="gg-sticker">
                              <StickerThumb seg={p.seg} ctx={ctx} />
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
                {canPrev && (
                  <span className="gg-page-hint is-prev" data-testid="gg-page-hint-prev" aria-hidden="true">
                    <UiIcon name="chevron-left" size={14} />
                  </span>
                )}
                {canNext && (
                  <span
                    className={'gg-page-hint is-next' + (nextOpensChoices ? ' is-to-choices' : '')}
                    data-testid="gg-page-hint-next"
                    aria-hidden="true"
                  >
                    <UiIcon name="chevron-right" size={14} />
                  </span>
                )}
                {showPageNum && (
                  <span
                    className="gg-page-num"
                    data-testid="gg-page-indicator"
                    aria-label={t('galgame.pageStatus', { current: safePage + 1, total: pages.length })}
                  >
                    {safePage + 1}/{pages.length}
                  </span>
                )}
              </div>
            )}
            {!qOnly && (
              <span className={'gg-more' + (edges.atEnd ? '' : ' is-on')} aria-hidden>
                <UiIcon name="chevron-down" size={14} />
              </span>
            )}
            {inlineOne && question && <StageChoices seg={question.seg} qid={question.id} sessionId={ctx.sessionId} inline />}
            {hasFace && question && (
              <div
                ref={faceRef}
                id="gg-face"
                className="gg-face"
                role="region"
                aria-label={prompt || t('galgame.choicesAria')}
                onClickCapture={onFaceClickCapture}
                onFocusCapture={() => {
                  faceHasFocus.current = true;
                }}
                onBlurCapture={(e) => {
                  const next = e.relatedTarget as Node | null;
                  if (!next || !e.currentTarget.contains(next)) faceHasFocus.current = false;
                }}
              >
                {showFaceHead && (
                  <div className={'gg-face-head' + (faceHeadPlain ? ' is-plain' : '') + (portraits && !(qOnly && memBtn) ? ' is-back-only' : '')}>
                    {showFaceBack && (
                      <button type="button" className="gg-face-back" aria-label={t('galgame.backToStoryAria')} onClick={backToStory}>
                        <UiIcon name="chevron-left" size={16} />
                        <span className="gg-face-back-lbl" aria-hidden>
                          {t('galgame.backToStory')}
                        </span>
                      </button>
                    )}
                    {!portraits && <span className="gg-face-title">{prompt ? renderInline(prompt, 'gft') : t('galgame.choicesAria')}</span>}
                    {!portraits && <span className={'gg-face-status' + (stagedCount > 0 ? ' is-active' : '')}>{statusText}</span>}
                    {qOnly && memBtn}
                  </div>
                )}
                {portraits ? (
                  <div className="gg-cpick" data-testid="gg-cpick">
                    <CharacterPickerCard seg={question.seg} qid={question.id} ctx={ctx} variant="stage" />
                  </div>
                ) : (
                  <StageChoices
                    seg={question.seg}
                    qid={question.id}
                    sessionId={ctx.sessionId}
                    recap={effectiveView === 'choices' && !qOnly ? <Recap turn={turn} prompt={prompt} onBack={backToStory} /> : undefined}
                  />
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <span className="gg-sr" role="status" aria-live="polite" data-testid="gg-sr">
        {srText}
      </span>

      {typeof document !== 'undefined' &&
        createPortal(
          <Sheet open={memOpen && pending.length > 0} onClose={() => setMemOpen(false)} title={t('proposal.ariaLabel')} className="gg-mem-sheet">
            <div className="gg-mem-list">
              {pending.map((p) => (
                <ProposalCard key={p.proposal_id} proposal={p} />
              ))}
            </div>
          </Sheet>,
          document.body,
        )}
    </div>
  );
}
