import { useEffect, useRef, useState, type MouseEvent as RMouseEvent } from 'react';
import type { CardSegment, ChoiceItem, DetailsSegment, FileSegment, LexToken, ModeId, QuestionSegment, Segment } from '@kesoku/protocol';
import { Skeleton, UiIcon, VoicePill, useT } from '@kesoku/ui';
import { BilingualCard } from './BilingualCard';
import { CharacterPickerCard, hasCharacterPortraits } from './CharacterPickerCard';
import { Markdown, renderInline } from './Markdown';
import { GenericCardSafe, getCard } from '../cards';
import type { CardContext } from '../cards/types';
import { ShopSheet } from '../modes/trpg/ShopSheet';
import { extractInlineShopFollowups, isInlineShopQuestion } from '../modes/trpg/inlineShop';
import { actions, useStore, type ComposerPickItem } from '../../lib/store';
import { nextPickFocusTick } from '../../lib/pick';
import { buildMediaAliases, invalidateCachedImage, onMediaCacheClear, onMediaCacheRevoke, sanitizeMediaRev } from '../../lib/mediaCache';
import { overlays } from '../session/overlays';

export interface SegmentEnv {
  ctx: CardContext;
  picked?: string[];
  /** @deprecated Choices now stage into `ui.composerPick` and send via Composer. Kept optional for test compatibility. */
  onPick?: (questionMessageId: string, choices: string[]) => void;
  explain: (text: string, token: string, offset?: number) => Promise<LexToken | null>;
  onWord?: (token: LexToken, sentence: string) => void;
  readOnly?: boolean;
  inlineLex?: boolean;
  /** Eagerly buffer voice clips of this row (the latest few rows when a session is opened from history). */
  preloadVoice?: boolean;
  /** Session state files (`game/*.json`) for inline mode UIs such as the TRPG Bazaar. */
  stateFiles?: Record<string, unknown>;
  /** Active session mode id (`trpg`, `galgame`, etc.). */
  modeId?: ModeId | string;
  /** True when this row is the latest assistant message in the session. */
  isLatestAssistant?: boolean;
  /** Optional handler to pop open the full-screen Shop modal from the inline Bazaar header. */
  onOpenShopModal?: () => void;
}

const EMPTY_STATE_FILES: Record<string, unknown> = {};

const STICKER_DIR = /(^|\/)stickers\//i;
const GIF_EXT = /\.gif$/i;
/** A bare file name (e.g. `scene_01.png`) is not a meaningful pending caption; show the localized copy instead. */
const RAW_FILENAME_RE = /\.[a-z0-9]{2,5}$/i;

/** Chibi sticker / GIF media: rendered small inline, never as a full-width card or a galgame CG. */
export function isStickerMedia(media: { mime?: unknown; name?: unknown; ref?: unknown; object?: unknown; url?: unknown } | Record<string, unknown>): boolean {
  const seg = media as { mime?: unknown; name?: unknown; ref?: unknown; object?: unknown; url?: unknown };
  if (String(seg.mime ?? '').toLowerCase() === 'image/gif') return true;
  for (const v of [seg.ref, seg.name, seg.object, seg.url]) {
    if (typeof v !== 'string' || !v) continue;
    const path = v.split('?')[0];
    if (STICKER_DIR.test(path) || GIF_EXT.test(path)) return true;
  }
  return false;
}

const CHOICE_BADGE_TONE_CLASS: Record<string, string> = {
  accent: 'kc-badge-accent',
  warn: 'kc-badge-warn',
  danger: 'kc-badge-danger-soft',
  primary: 'kc-badge-primary',
  muted: 'kc-badge-neutral',
};

/** Map a server `badge_tone` hint onto a whitelisted badge class; unknown / missing tones fall back to `accent`. */
export function choiceBadgeToneClass(tone: unknown): string {
  const key = typeof tone === 'string' ? tone.trim().toLowerCase() : '';
  return CHOICE_BADGE_TONE_CLASS[key] ?? CHOICE_BADGE_TONE_CLASS.accent!;
}

function QuestionPills({ seg, env }: { seg: QuestionSegment; env: SegmentEnv }) {
  const t = useT();
  const picked = env.picked;
  const qid = seg.question_message_id ?? env.ctx.messageId;
  const stagedPick = useStore((s) => s.ui.composerPick);
  const activePick =
    stagedPick && stagedPick.sessionId === env.ctx.sessionId && stagedPick.questionMessageId === qid ? stagedPick : null;
  const disabled = !!picked?.length || env.readOnly;
  const isExplicitShopLayout = typeof seg.layout === 'string' && seg.layout.trim().toLowerCase() === 'shop';
  // Rich-item-only questions (no plain `choices`) fall back to the item values as pills.
  const choices = seg.choices?.length ? seg.choices : (seg.choice_items ?? []).map((it) => it.value);
  const max = seg.max ?? (seg.multi ? choices.length : 1);
  if (picked?.length) {
    if (isExplicitShopLayout) {
      return (
        <div className="ks-answered-bar" data-testid="shop-inline-answered">
          <UiIcon name="store" size={14} />
          <span>{seg.prompt ? renderInline(seg.prompt, 'qp') : t('shop.inlineAnswered')}</span>
        </div>
      );
    }
    // Answered: the picked option is shown once as the user's own bubble right below — don't repeat it as a pill
    // (nor the portrait grid of a character picker).
    return seg.prompt ? (
      <div className="k-q is-answered">
        <div className="k-q-prompt">{renderInline(seg.prompt, 'qp')}</div>
      </div>
    ) : null;
  }
  if (
    isInlineShopQuestion({
      seg,
      modeId: env.modeId ?? env.ctx.modeId,
      stateFiles: env.stateFiles,
      isLatestAssistant: env.isLatestAssistant,
      picked,
    })
  ) {
    const followups = extractInlineShopFollowups(seg, env.stateFiles);
    return (
      <ShopSheet
        mode="inline"
        open
        sessionId={env.ctx.sessionId}
        stateFiles={env.stateFiles ?? EMPTY_STATE_FILES}
        ctx={env.ctx}
        readOnly={env.readOnly}
        onExpandModal={env.onOpenShopModal}
        followupChoices={followups}
        prompt={seg.prompt}
        questionMessageId={qid}
      />
    );
  }
  if (hasCharacterPortraits(seg)) return <CharacterPickerCard seg={seg} qid={qid} ctx={env.ctx} disabled={disabled} />;

  const choiceItems = seg.choice_items ?? [];
  const itemByValue = new Map<string, ChoiceItem>();
  for (const it of choiceItems) {
    if (it?.value && !itemByValue.has(it.value)) itemByValue.set(it.value, it);
  }
  const entries = choices.map((value, idx) => {
    const posItem = choiceItems[idx];
    const item = posItem?.value === value ? posItem : itemByValue.get(value);
    return {
      idx,
      value,
      label: item?.name || value,
      subtitle: item?.subtitle?.trim() || '',
      group: (item?.group ?? '').trim(),
      badge: typeof item?.badge === 'string' ? item.badge.trim() : '',
      badgeClass: choiceBadgeToneClass(item?.badge_tone),
      mutexGroup: typeof item?.mutex_group === 'string' ? item.mutex_group.trim() : '',
    };
  });

  const groupMap = new Map<string, typeof entries>();
  for (const entry of entries) {
    const bucket = groupMap.get(entry.group);
    if (bucket) bucket.push(entry);
    else groupMap.set(entry.group, [entry]);
  }
  const hasGroups = Array.from(groupMap.keys()).some((g) => g.length > 0);
  const sections = Array.from(groupMap.entries()).map(([group, items]) => ({ group, items }));

  const sel: number[] = [];
  if (activePick) {
    const used = new Set<number>();
    for (const it of activePick.items) {
      let idx = -1;
      if (it.key !== undefined) {
        const parsed = Number(it.key);
        if (Number.isInteger(parsed) && parsed >= 0 && parsed < entries.length && entries[parsed]!.value === it.value && !used.has(parsed)) {
          idx = parsed;
        }
      }
      if (idx < 0) {
        idx = entries.findIndex((entry, i) => entry.value === it.value && !used.has(i));
      }
      if (idx >= 0) {
        used.add(idx);
        sel.push(idx);
      }
    }
  }

  function stageIndices(nextIndices: number[], e: RMouseEvent<HTMLButtonElement>) {
    if (nextIndices.length === 0) {
      actions.setUi({ composerPick: null });
      return;
    }
    const sorted = [...nextIndices].sort((a, b) => a - b);
    const items: ComposerPickItem[] = sorted.map((i) => ({
      value: entries[i]!.value,
      label: entries[i]!.label,
      ...(entries[i]!.subtitle ? { subtitle: entries[i]!.subtitle } : {}),
      key: String(i),
    }));
    const focusTick = nextPickFocusTick(e) ?? activePick?.focusTick;
    actions.setUi({
      composerPick: {
        sessionId: env.ctx.sessionId,
        questionMessageId: qid,
        items,
        multi: !!seg.multi,
        ...(seg.multi ? (seg.max && seg.max > 0 ? { max: seg.max } : {}) : { max: 1 }),
        ...(seg.prompt ? { prompt: seg.prompt } : {}),
        ...(focusTick !== undefined ? { focusTick } : {}),
      },
    });
  }

  function toggleChoice(idx: number, e: RMouseEvent<HTMLButtonElement>) {
    if (disabled) return;
    const entry = entries[idx];
    if (!entry) return;
    if (!seg.multi) {
      stageIndices(sel.includes(idx) ? [] : [idx], e);
      return;
    }
    let next: number[];
    if (sel.includes(idx)) {
      next = sel.filter((x) => x !== idx);
    } else {
      // Same `group` and same cross-group `mutex_group` are mutually exclusive: picking replaces the rival.
      const filtered = sel.filter((x) => {
        const other = entries[x];
        if (!other) return false;
        if (entry.group && other.group === entry.group) return false;
        if (entry.mutexGroup && other.mutexGroup === entry.mutexGroup) return false;
        return true;
      });
      next = filtered.length < max ? [...filtered, idx] : sel;
    }
    if (next === sel) return;
    stageIndices(next, e);
  }

  function renderChoiceButton(entry: (typeof entries)[number]) {
    const on = sel.includes(entry.idx);
    const badge = entry.badge ? (
      <span className={'kc-badge k-choice-badge ' + entry.badgeClass} data-testid="k-choice-badge">
        {entry.badge}
      </span>
    ) : null;
    return (
      <button
        key={entry.idx}
        type="button"
        className={'k-choice' + (on ? ' is-on' : '') + (entry.subtitle ? ' has-sub' : '')}
        disabled={disabled}
        aria-pressed={on}
        onClick={(e) => toggleChoice(entry.idx, e)}
      >
        {on && (
          <span className="k-choice-check" aria-hidden>
            <UiIcon name="check" size={14} />
          </span>
        )}
        {entry.subtitle ? (
          <span className="k-choice-body">
            <span className={'k-choice-title' + (badge ? ' has-badge' : '')}>
              {renderInline(entry.label, `qc-${entry.idx}`)}
              {badge}
            </span>
            <span className="k-choice-sub">{renderInline(entry.subtitle, `qcs-${entry.idx}`)}</span>
          </span>
        ) : badge ? (
          <span className="k-choice-title has-badge">
            {renderInline(entry.label, `qc-${entry.idx}`)}
            {badge}
          </span>
        ) : (
          renderInline(entry.label, `qc-${entry.idx}`)
        )}
      </button>
    );
  }

  return (
    <div className={'k-q' + (hasGroups ? ' is-grouped' : '')}>
      {seg.prompt && <div className="k-q-prompt">{renderInline(seg.prompt, 'qp')}</div>}
      {hasGroups ? (
        <div className="k-q-groups">
          {sections.map((section, sIdx) => (
            <div
              key={section.group || `__ungrouped-${sIdx}`}
              className="k-q-group"
              role={section.group ? 'group' : undefined}
              aria-label={section.group || undefined}
            >
              {section.group && <div className="k-q-group-label">{renderInline(section.group, `qg-${sIdx}`)}</div>}
              <div className="k-q-choices">{section.items.map(renderChoiceButton)}</div>
            </div>
          ))}
        </div>
      ) : (
        <div className="k-q-choices">{entries.map(renderChoiceButton)}</div>
      )}
    </div>
  );
}

function DetailsBlock({ seg }: { seg: DetailsSegment }) {
  return (
    <details className="k-details">
      <summary>{seg.title}</summary>
      <Markdown text={seg.body_markdown} />
    </details>
  );
}

function isFreshEntryUrl(entry: { url?: string; expires_at?: number } | undefined): string | null {
  if (!entry?.url) return null;
  if (entry.expires_at && entry.expires_at > 1_000_000_000 && entry.expires_at - 30 <= Date.now() / 1000) return null;
  return entry.url;
}

/** Images: placeholder/object load when rendered; history `ref`-only media loads on tap or when scrolled into view. */
export function MediaImage({ seg, ctx, className, autoHydrate }: { seg: FileSegment; ctx: CardContext; className?: string; autoHydrate?: boolean }) {
  const t = useT();
  const sticker = isStickerMedia(seg);
  const segRev = sanitizeMediaRev(seg.rev);
  const refKey = seg.ref ? 'ref:' + seg.ref : undefined;
  const versionedRefKey = seg.ref && segRev ? `ref:${seg.ref}@${segRev}` : undefined;
  const objKey = seg.object ? 'obj:' + seg.object : undefined;
  const entry = useStore((s) => {
    if (seg.placeholder_id) {
      const ph = s.media[seg.placeholder_id];
      if (ph) return ph;
      if (objKey && s.media[objKey]) return s.media[objKey];
      if (versionedRefKey && s.media[versionedRefKey]) return s.media[versionedRefKey];
      if (segRev && refKey && s.media[refKey]?.rev === segRev) return s.media[refKey];
      if (!segRev && !seg.pending && refKey && s.media[refKey]?.status === 'expired') return s.media[refKey];
      return undefined;
    }
    if (objKey && s.media[objKey]) return s.media[objKey];
    if (segRev) {
      if (versionedRefKey && s.media[versionedRefKey]) return s.media[versionedRefKey];
      if (refKey && s.media[refKey]?.rev === segRev) return s.media[refKey];
      return undefined;
    }
    return refKey ? s.media[refKey] : undefined;
  });
  const freshEntryUrl = isFreshEntryUrl(entry);
  const mediaKey = `${seg.placeholder_id ?? ''}|${seg.object ?? ''}|${seg.ref ?? ''}|${segRev ?? ''}|${seg.url ?? ''}`;
  const [urlState, setUrlState] = useState<{ key: string; url: string | null }>({
    key: mediaKey,
    url: seg.url ?? freshEntryUrl ?? null,
  });
  const [statusState, setStatusState] = useState<{ key: string; status: 'idle' | 'loading' | 'failed' }>({
    key: mediaKey,
    status: 'idle',
  });
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [inView, setInView] = useState(Boolean(autoHydrate));
  const tapBtnRef = useRef<HTMLButtonElement | null>(null);
  const retryCountRef = useRef(0);
  const prevMediaKeyRef = useRef(mediaKey);
  const url = urlState.key === mediaKey ? urlState.url : (seg.url ?? freshEntryUrl ?? null);
  const state = statusState.key === mediaKey ? statusState.status : 'idle';
  const imgLoaded = Boolean(url && loadedUrl === url);
  const hadUrlRef = useRef(Boolean(url));
  if (url) hadUrlRef.current = true;

  const setUrl = (next: string | null, key = mediaKey) => setUrlState({ key, url: next });
  const setState = (next: 'idle' | 'loading' | 'failed', key = mediaKey) => setStatusState({ key, status: next });
  const lazyOnly =
    !inView && !hadUrlRef.current && !autoHydrate && !seg.placeholder_id && !seg.object && !seg.url && !freshEntryUrl && !seg.pending && !!seg.ref;

  useEffect(() => {
    if (prevMediaKeyRef.current === mediaKey) return;
    prevMediaKeyRef.current = mediaKey;
    retryCountRef.current = 0;
    setLoadedUrl(null);
    setStatusState({ key: mediaKey, status: 'idle' });
    setUrlState({ key: mediaKey, url: seg.url ?? freshEntryUrl ?? null });
    if (hadUrlRef.current && !inView) setInView(true);
  }, [mediaKey, seg.url, freshEntryUrl, inView]);

  useEffect(() => {
    if (inView || autoHydrate || !tapBtnRef.current || typeof IntersectionObserver === 'undefined') return;
    const el = tapBtnRef.current;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setInView(true);
          obs.disconnect();
        }
      },
      { rootMargin: '320px' },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [inView, autoHydrate]);

  useEffect(() => {
    if (!url?.startsWith('blob:')) return;
    const drop = () => {
      setLoadedUrl(null);
      setUrlState({ key: mediaKey, url: null });
      setStatusState({ key: mediaKey, status: 'idle' });
    };
    const offClear = onMediaCacheClear(drop);
    const offRevoke = onMediaCacheRevoke((revokedUrl) => {
      if (revokedUrl === url) drop();
    });
    return () => {
      offClear();
      offRevoke();
    };
  }, [url, mediaKey]);

  useEffect(() => {
    if (freshEntryUrl && !url) {
      setUrlState({ key: mediaKey, url: freshEntryUrl });
      setStatusState({ key: mediaKey, status: 'idle' });
      return;
    }
    if (lazyOnly || url) return;
    if (entry?.status === 'failed') return setStatusState({ key: mediaKey, status: 'failed' });
    if (entry?.status === 'expired') return setStatusState({ key: mediaKey, status: 'idle' });
    if (seg.placeholder_id && entry?.status !== 'ready' && !seg.object && !seg.ref) return;
    let alive = true;
    const ac = new AbortController();
    const targetKey = mediaKey;
    setStatusState({ key: targetKey, status: 'loading' });
    ctx
      .resolveMedia(
        {
          placeholder_id: seg.placeholder_id,
          object: seg.object ?? entry?.object,
          ref: seg.ref,
          ...(segRev ? { rev: segRev } : {}),
          ...(seg.pending ? { pending: true } : {}),
        },
        { signal: ac.signal },
      )
      .then(
        (u) =>
          alive &&
          (u
            ? (setUrlState({ key: targetKey, url: u }), setStatusState({ key: targetKey, status: 'idle' }))
            : setStatusState({ key: targetKey, status: 'failed' })),
        () => alive && setStatusState({ key: targetKey, status: 'failed' }),
      );
    return () => {
      alive = false;
      ac.abort();
    };
  }, [entry?.status, entry?.object, freshEntryUrl, seg.placeholder_id, seg.object, seg.ref, seg.pending, segRev, mediaKey, lazyOnly, url, ctx]);

  function retryLoad() {
    const targetKey = mediaKey;
    const curMedia = useStore.getState().media;
    for (const k of [seg.placeholder_id, objKey, versionedRefKey, refKey, entry?.object ? 'obj:' + entry.object : undefined]) {
      if (k && curMedia[k]?.url) {
        actions.setMedia(k, { ...curMedia[k], url: undefined });
      }
    }
    const aliases = buildMediaAliases({ object: seg.object ?? entry?.object, ref: seg.ref, sessionId: ctx.sessionId, rev: segRev });
    setInView(true);
    setLoadedUrl(null);
    setUrl(null, targetKey);
    setState('loading', targetKey);
    void invalidateCachedImage(aliases).finally(() => {
      ctx
        .resolveMedia(
          {
            placeholder_id: seg.placeholder_id,
            object: seg.object ?? entry?.object,
            ref: seg.ref,
            ...(segRev ? { rev: segRev } : {}),
          },
          { forceRefresh: true, ...(segRev ? { rev: segRev } : {}) },
        )
        .then(
          (u) => {
            if (prevMediaKeyRef.current !== targetKey) return;
            if (u) {
              setUrl(u, targetKey);
              setState('idle', targetKey);
            } else {
              setState('failed', targetKey);
            }
          },
          () => {
            if (prevMediaKeyRef.current === targetKey) setState('failed', targetKey);
          },
        );
    });
  }

  if (entry?.status === 'expired' && state !== 'loading') {
    const canRefresh = Boolean(seg.ref || seg.object || entry?.object || seg.placeholder_id);
    if (canRefresh) {
      return (
        <button
          type="button"
          className={['k-media', 'k-media-expired', sticker && 'is-sticker', className].filter(Boolean).join(' ')}
          onClick={(e) => {
            e.stopPropagation();
            retryCountRef.current = 0;
            retryLoad();
          }}
        >
          <span className="k-ico-label">
            <UiIcon name={sticker ? 'sticker' : 'image'} size={16} /> {t('media.expired')}
          </span>
        </button>
      );
    }
    return (
      <div className={['k-media', 'k-media-expired', sticker && 'is-sticker', className].filter(Boolean).join(' ')}>
        <span className="k-ico-label">
          <UiIcon name={sticker ? 'sticker' : 'image'} size={16} /> {t('media.expired')}
        </span>
      </div>
    );
  }
  // A pending store entry (engine says "still generating") never renders as failed, even if a fallback probe threw.
  if (entry?.status === 'failed' || (state === 'failed' && entry?.status !== 'pending')) {
    const canRetry = Boolean(seg.ref || seg.object || entry?.object || seg.placeholder_id);
    return (
      <div className="k-media k-media-failed">
        <span className="k-ico-label">
          <UiIcon name="image" size={16} /> {t('seg.attachmentFailed', { reason: entry?.reason ? ` · ${entry.reason}` : '' })}
        </span>
        {canRetry && (
          <button
            type="button"
            className="k-btn k-btn-sm k-btn-ghost"
            style={{ marginLeft: 8 }}
            onClick={(e) => {
              e.stopPropagation();
              retryCountRef.current = 0;
              retryLoad();
            }}
          >
            {t('common.retry')}
          </button>
        )}
      </div>
    );
  }
  if (url) {
    const infoRef = !sticker && typeof seg.ref === 'string' && seg.ref.trim() ? seg.ref.trim() : undefined;
    const imgBtn = (
      <button
        type="button"
        className={['k-media', 'k-media-img', sticker && 'is-sticker', imgLoaded ? 'is-loaded' : 'is-loading', className].filter(Boolean).join(' ')}
        onClick={(e) => {
          e.stopPropagation();
          overlays.image(url, undefined, infoRef ? { ref: infoRef, sessionId: ctx.sessionId, name: seg.name } : undefined);
        }}
        aria-label={sticker ? t('common.viewSticker') : t('common.viewLargeImage')}
      >
        <img
          src={url}
          alt={seg.name ?? (sticker ? t('common.sticker') : t('common.image'))}
          onLoad={() => setLoadedUrl(url)}
          onError={() => {
            if (retryCountRef.current < 1 && (seg.ref || seg.object || entry?.object || seg.placeholder_id)) {
              retryCountRef.current += 1;
              retryLoad();
            } else {
              setUrl(null);
              setState('failed');
            }
          }}
        />
      </button>
    );
    if (!infoRef) return imgBtn;
    return (
      <div className="k-media-wrap">
        {imgBtn}
        <button
          type="button"
          className="k-media-info-btn"
          data-testid="media-info-btn"
          title={t('mediaInfo.tip')}
          aria-label={t('mediaInfo.tip')}
          onClick={(e) => {
            e.stopPropagation();
            overlays.imageInfo({ ref: infoRef, sessionId: ctx.sessionId, imageUrl: url, name: seg.name });
          }}
        >
          <UiIcon name="info" size={15} />
        </button>
      </div>
    );
  }
  if (lazyOnly)
    return (
      <button
        ref={tapBtnRef}
        type="button"
        className={['k-media', 'k-media-tap', sticker && 'is-sticker', className].filter(Boolean).join(' ')}
        onClick={(e) => {
          e.stopPropagation();
          const targetKey = mediaKey;
          setInView(true);
          setState('loading', targetKey);
          ctx.resolveMedia({ ref: seg.ref, ...(segRev ? { rev: segRev } : {}) }).then(
            (u) => {
              if (prevMediaKeyRef.current !== targetKey) return;
              if (u) setUrl(u, targetKey);
              else setState('failed', targetKey);
            },
            () => {
              if (prevMediaKeyRef.current === targetKey) setState('failed', targetKey);
            },
          );
        }}
      >
        {state === 'loading' ? (
          t('common.loading')
        ) : (
          <span className="k-ico-label">
            <UiIcon name={sticker ? 'sticker' : 'image'} size={16} /> {sticker ? t('common.sticker') : t('seg.tapToViewImage')}
          </span>
        )}
      </button>
    );
  const pendingLabel =
    sticker ? entry?.label || t('common.sticker') : entry?.label && !RAW_FILENAME_RE.test(entry.label.trim()) ? entry.label : t('stream.generatingAttachment');
  return <div className={['k-media', 'k-media-pending', sticker && 'is-sticker', className].filter(Boolean).join(' ')}>
      <span className="k-ico-label">
        <UiIcon name="clock" size={16} /> {pendingLabel}
      </span>
    </div>;
}

/** Compact inline sticker for narrative flows (galgame dialogue box). */
export function StickerThumb({ seg, ctx }: { seg: FileSegment; ctx: CardContext }) {
  return <MediaImage seg={seg} ctx={ctx} className="k-sticker-thumb" autoHydrate />;
}

/** Pending/failed/expired/ready status of a voice clip, from the media placeholder store. */
export function useVoiceStatus(
  v: { placeholder_id?: string; object?: string; url?: string; ref?: string; pending?: boolean } | undefined,
  preloadVoice?: boolean,
) {
  const pid = v?.placeholder_id;
  const refKey = v?.ref ? 'ref:' + v.ref : undefined;
  const entry = useStore((s) => (pid ? s.media[pid] : undefined) ?? (refKey ? s.media[refKey] : undefined));
  const settled = entry?.status === 'ready' || entry?.status === 'failed' || entry?.status === 'expired';
  const pending =
    !v?.object &&
    !v?.url &&
    ((!!pid && (entry?.status === 'pending' || (!entry && !v?.ref))) || (v?.pending === true && !settled));
  const failed = entry?.status === 'failed';
  const expired = entry?.status === 'expired';
  const readyKey = entry?.url || v?.object || v?.url || '';
  return {
    entry,
    pending,
    failed,
    expired,
    preload: !pending && !failed && !expired && Boolean(readyKey || preloadVoice),
    preloadKey: readyKey || v?.ref || '',
  };
}

function VoiceSegment({ seg, ctx, preloadVoice }: { seg: FileSegment; ctx: CardContext; preloadVoice?: boolean }) {
  const st = useVoiceStatus(seg, preloadVoice);
  return (
    <div className="k-voice-row">
      <VoicePill
        pending={st.pending}
        failed={st.failed}
        expired={st.expired}
        preload={st.preload}
        preloadKey={st.preloadKey}
        durationMs={seg.duration_ms ?? st.entry?.duration_ms}
        resolveUrl={(opts) => {
          const refArg = { placeholder_id: seg.placeholder_id, object: seg.object, ref: seg.ref, url: seg.url, ...(seg.pending ? { pending: true } : {}) };
          return opts?.forceRefresh ? ctx.resolveMedia(refArg, { forceRefresh: true, priority: 'high' }) : ctx.resolveMedia(refArg);
        }}
      />
    </div>
  );
}

function CardBlock({ seg, ctx }: { seg: CardSegment; ctx: CardContext }) {
  const Comp = getCard(seg.kind) ?? GenericCardSafe;
  const cardCtx = seg.media ? { ...ctx, media: seg.media } : ctx;
  return (
    <div className={`k-card-wrap k-card-${seg.kind}`}>
      <Comp data={seg.data} ctx={cardCtx} />
    </div>
  );
}

export function SegmentView({ seg, env }: { seg: Segment; env: SegmentEnv }) {
  switch (seg.type) {
    case 'text':
      return <Markdown text={seg.markdown} />;
    case 'bilingual':
      return (
        <BilingualCard
          seg={seg}
          explain={env.explain}
          onWord={env.onWord}
          inlineLex={env.inlineLex}
          preloadVoice={env.preloadVoice}
          resolveVoice={(opts) => {
            const refArg = {
              placeholder_id: seg.voice?.placeholder_id,
              object: seg.voice?.object,
              ref: seg.voice?.ref,
              url: seg.voice?.url,
              ...(seg.voice?.pending ? { pending: true } : {}),
            };
            return opts?.forceRefresh ? env.ctx.resolveMedia(refArg, { forceRefresh: true, priority: 'high' }) : env.ctx.resolveMedia(refArg);
          }}
        />
      );
    case 'question':
      return <QuestionPills seg={seg} env={env} />;
    case 'details':
      return <DetailsBlock seg={seg} />;
    case 'file':
      return /^audio\//.test(seg.mime ?? '') ? (
        <VoiceSegment seg={seg} ctx={env.ctx} preloadVoice={env.preloadVoice} />
      ) : (
        <MediaImage seg={seg} ctx={env.ctx} autoHydrate={Boolean(env.preloadVoice)} />
      );
    case 'voice':
      return <VoiceSegment seg={seg} ctx={env.ctx} preloadVoice={env.preloadVoice} />;
    case 'card':
      return <CardBlock seg={seg} ctx={env.ctx} />;
    default:
      return null;
  }
}

export function SegmentList({ segments, env }: { segments: Segment[]; env: SegmentEnv }) {
  return (
    <div className="k-segs">
      {segments.map((s, i) => (
        <SegmentView key={i} seg={s} env={env} />
      ))}
    </div>
  );
}

export function CardSkeleton({ kind, title }: { kind?: string; title?: string }) {
  const t = useT();
  return (
    <div className="k-card-skel" data-kind={kind}>
      <div className="k-card-skel-title">{title || (kind ? t('seg.generatingCardKind', { kind }) : t('seg.generatingCard'))}</div>
      <Skeleton lines={3} />
    </div>
  );
}
