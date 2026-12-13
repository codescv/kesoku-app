import { useEffect, useRef, useState, type MouseEvent as RMouseEvent } from 'react';
import type { ChoiceItem, QuestionSegment } from '@kesoku/protocol';
import { UiIcon, useT } from '@kesoku/ui';
import type { CardContext } from '../cards/types';
import { buildMediaAliases, invalidateCachedImage, onMediaCacheClear, onMediaCacheRevoke, sanitizeMediaRev } from '../../lib/mediaCache';
import { actions, useStore, type ComposerPickItem } from '../../lib/store';
import { nextPickFocusTick } from '../../lib/pick';
import { overlays } from '../session/overlays';
import { renderInline } from './Markdown';

/** Avatars that are already loadable URLs (no `media.hydrate` round trip needed). */
const DIRECT_URL = /^(https?:|data:|blob:)/i;

/** True when a question carries at least one portrait option → render the character picker card. */
export function hasCharacterPortraits(seg: Pick<QuestionSegment, 'choice_items'> | null | undefined): boolean {
  return Array.isArray(seg?.choice_items) && seg.choice_items.some((it) => Boolean(it?.avatar));
}

function freshUrl(entry: { url?: string; expires_at?: number } | undefined): string | null {
  if (!entry?.url) return null;
  if (entry.expires_at && entry.expires_at > 1_000_000_000 && entry.expires_at - 30 <= Date.now() / 1000) return null;
  return entry.url;
}

/** First visible character of a name, for the error / no-image badge. */
function initialOf(label: string): string {
  return Array.from(label.trim())[0]?.toUpperCase() ?? '?';
}

/**
 * Eagerly resolve a portrait ref via `ctx.resolveMedia({ ref, rev? })`. The resolved URL is kept in the shared media
 * store keyed by `'ref:' + avatar` (or `'ref:' + avatar + '@' + rev` when `avatarRev` is set), so re-renders /
 * remounts reuse it instantly while bumped revisions cleanly miss and re-hydrate; one silent retry on `<img>` error.
 */
function usePortraitUrl(avatar: string, avatarRev: string | undefined, ctx: CardContext) {
  const rev = sanitizeMediaRev(avatarRev);
  const direct = DIRECT_URL.test(avatar) ? avatar : null;
  const unversionedKey = 'ref:' + avatar;
  const refKey = rev ? `ref:${avatar}@${rev}` : unversionedKey;
  const entry = useStore((s) => {
    if (direct) return null;
    const hit = s.media[refKey];
    if (hit) return hit;
    if (rev && s.media[unversionedKey]?.rev === rev) return s.media[unversionedKey];
    return null;
  });
  const cached = entry ? freshUrl(entry) : null;
  const expired = entry?.status === 'expired';
  const [localState, setLocalState] = useState<{ key: string; url: string | null }>({ key: refKey, url: null });
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retriedRef = useRef<{ key: string; retried: boolean }>({ key: refKey, retried: false });
  if (retriedRef.current.key !== refKey) {
    retriedRef.current = { key: refKey, retried: false };
  }
  const local = localState.key === refKey ? localState.url : null;
  const failed = failedKey === refKey;
  // The card context is recreated on every list render; keep the latest without re-triggering loads.
  const resolveRef = useRef(ctx.resolveMedia);
  resolveRef.current = ctx.resolveMedia;
  const url = direct ?? cached ?? local;

  useEffect(() => {
    if (!local?.startsWith('blob:')) return;
    const drop = () => {
      setLocalState({ key: refKey, url: null });
      setAttempt((n) => n + 1);
    };
    const offClear = onMediaCacheClear(drop);
    const offRevoke = onMediaCacheRevoke((revokedUrl) => {
      if (revokedUrl === local) drop();
    });
    return () => {
      offClear();
      offRevoke();
    };
  }, [local, refKey]);

  useEffect(() => {
    if (direct || cached || failed || expired) return;
    let alive = true;
    const targetKey = refKey;
    resolveRef.current(rev ? { ref: avatar, rev } : { ref: avatar }).then(
      (u) => {
        if (!alive) return;
        if (!u) return setFailedKey(targetKey);
        if (!freshUrl(useStore.getState().media[targetKey])) {
          actions.setMedia(targetKey, { status: 'ready', url: u, ...(rev ? { rev } : {}) });
        }
        setLocalState({ key: targetKey, url: u });
      },
      () => alive && setFailedKey(targetKey),
    );
    return () => {
      alive = false;
    };
  }, [avatar, rev, direct, cached, failed, refKey, attempt]);

  /** `<img>` failed: drop the stale cached URL and re-resolve once, then give up (initial badge). */
  function onImgError() {
    if (retriedRef.current.retried || direct) return setFailedKey(refKey);
    retriedRef.current = { key: refKey, retried: true };
    const media = useStore.getState().media;
    const entry = media[refKey];
    if (entry?.url) actions.setMedia(refKey, { ...entry, url: undefined });
    if (rev && media[unversionedKey]?.rev === rev && media[unversionedKey]?.url) {
      actions.setMedia(unversionedKey, { ...media[unversionedKey], url: undefined });
    }
    const aliases = buildMediaAliases({ ref: avatar, sessionId: ctx.sessionId, rev });
    setLocalState({ key: refKey, url: null });
    void invalidateCachedImage(aliases).finally(() => {
      setAttempt((n) => n + 1);
    });
  }

  return { url: failed || expired ? null : url, failed: failed || expired, onImgError };
}

interface CharacterCardProps {
  item: ChoiceItem & { avatar: string };
  ctx: CardContext;
  selected: boolean;
  dim: boolean;
  disabled?: boolean;
  onSelect: (e: RMouseEvent<HTMLButtonElement>) => void;
}

function CharacterCard({ item, ctx, selected, dim, disabled, onSelect }: CharacterCardProps) {
  const t = useT();
  const label = item.name || item.value;
  const { url, failed, onImgError } = usePortraitUrl(item.avatar, item.avatar_rev, ctx);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const loaded = !!url && loadedUrl === url;
  return (
    <div
      className={['k-cpick-card', selected && 'is-selected', dim && 'is-dim'].filter(Boolean).join(' ')}
      data-testid="cpick-card"
      data-value={item.value}
    >
      <button
        type="button"
        className="k-cpick-hit"
        aria-pressed={selected}
        aria-disabled={dim || undefined}
        disabled={disabled}
        onClick={onSelect}
      >
        <span className={'k-cpick-portrait' + (!failed && !loaded ? ' is-loading' : '')}>
          {url ? (
            <img src={url} alt={label} loading="eager" decoding="async" draggable={false} onLoad={() => setLoadedUrl(url)} onError={onImgError} />
          ) : failed ? (
            <span className="k-cpick-initial" aria-hidden data-testid="cpick-initial">
              {initialOf(label)}
            </span>
          ) : null}
        </span>
        <span className="k-cpick-text">
          <span className="k-cpick-name">{label}</span>
          {item.subtitle && <span className="k-cpick-sub">{item.subtitle}</span>}
        </span>
      </button>
      {selected && (
        <span className="k-cpick-check" aria-hidden>
          <UiIcon name="check" size={13} />
        </span>
      )}
      {url && (
        <button
          type="button"
          className="k-cpick-zoom"
          aria-label={t('seg.zoomCharacterAria', { label })}
          onClick={(e) => {
            e.stopPropagation();
            overlays.image(url);
          }}
        >
          <UiIcon name="search" size={14} />
        </button>
      )}
    </div>
  );
}

export interface CharacterPickerCardProps {
  seg: QuestionSegment;
  /** Question message id staged into `ui.composerPick`. */
  qid: string;
  ctx: CardContext;
  /** @deprecated Choices now stage into `ui.composerPick` and send via Composer. Kept optional for test compatibility. */
  onPick?: (questionMessageId: string, choices: string[]) => void;
  disabled?: boolean;
  /** `stage` = frosted-glass container for the galgame stage; `list` = inline in the bubble flow. */
  variant?: 'list' | 'stage';
}

/**
 * Portrait character picker for `question` segments whose `choice_items` carry avatars.
 * Selections stage into `ui.composerPick` (staying bidirectionally synced with Composer) so the user can
 * review choices, optionally add a note, and send via the unified Composer Send button.
 */
export function CharacterPickerCard({ seg, qid, ctx, disabled, variant = 'list' }: CharacterPickerCardProps) {
  const t = useT();
  const stagedPick = useStore((s) => s.ui.composerPick);
  const activePick =
    stagedPick && stagedPick.sessionId === ctx.sessionId && stagedPick.questionMessageId === qid ? stagedPick : null;
  const sel = activePick ? activePick.items.map((it) => it.value) : [];

  const items = seg.choice_items ?? [];
  const itemByValue = new Map<string, ChoiceItem>();
  for (const it of items) {
    if (it?.value && !itemByValue.has(it.value)) itemByValue.set(it.value, it);
  }
  const avatarItems = items.filter((it): it is ChoiceItem & { avatar: string } => Boolean(it.avatar));
  const actionItems = items.filter((it) => !it.avatar);
  const actionValueSet = new Set(actionItems.map((it) => it.value));
  const multi = !!seg.multi;
  const max = seg.max ?? 0;
  const capLabel = max > 1 ? '/' + max : '';
  const avatarSelCount = sel.filter((v) => !actionValueSet.has(v)).length;
  const full = multi && max > 1 && avatarSelCount >= max;

  const groupOf = (value: string) => (itemByValue.get(value)?.group ?? '').trim();

  function stageValues(nextValues: string[], e: RMouseEvent<HTMLButtonElement>) {
    if (nextValues.length === 0) {
      actions.setUi({ composerPick: null });
      return;
    }
    const nextItems: ComposerPickItem[] = nextValues.map((value) => {
      const item = itemByValue.get(value);
      const subtitle = item?.subtitle?.trim();
      return {
        value,
        label: item?.name || value,
        ...(subtitle ? { subtitle } : {}),
        key: value,
      };
    });
    const focusTick = nextPickFocusTick(e) ?? activePick?.focusTick;
    actions.setUi({
      composerPick: {
        sessionId: ctx.sessionId,
        questionMessageId: qid,
        items: nextItems,
        multi,
        ...(multi ? (max > 0 ? { max } : {}) : { max: 1 }),
        ...(seg.prompt ? { prompt: seg.prompt } : {}),
        ...(focusTick !== undefined ? { focusTick } : {}),
      },
    });
  }

  /** Multi-select toggle honouring `max` and per-group mutual exclusion (a cap of 1 swaps the selection instead of blocking). */
  function computeToggled(current: string[], value: string): string[] {
    if (current.includes(value)) return current.filter((x) => x !== value);
    if (max === 1) return [value];
    const g = groupOf(value);
    if (g) {
      const withoutGroup = current.filter((x) => groupOf(x) !== g);
      return max === 0 || withoutGroup.length < max ? [...withoutGroup, value] : current;
    }
    if (max > 0 && current.length >= max) return current;
    return [...current, value];
  }

  function pickItem(value: string, e: RMouseEvent<HTMLButtonElement>) {
    if (disabled) return;
    if (!multi) {
      stageValues(sel.length === 1 && sel[0] === value ? [] : [value], e);
      return;
    }
    // Portrait cards and non-avatar reroll/action pills are mutually exclusive.
    const portraitsOnly = sel.filter((v) => !actionValueSet.has(v));
    const next = computeToggled(portraitsOnly, value);
    if (next === portraitsOnly && portraitsOnly.length === sel.length) return;
    stageValues(next, e);
  }

  function pickActionItem(value: string, e: RMouseEvent<HTMLButtonElement>) {
    if (disabled) return;
    // Non-avatar action pills always replace portrait selections (or deselect on re-tap).
    stageValues(sel.length === 1 && sel[0] === value ? [] : [value], e);
  }

  const statusText = multi
    ? t('seg.selectedCount', { count: sel.length, cap: capLabel })
    : sel.length > 0
      ? t('seg.selectedCount', { count: 1, cap: '/1' })
      : t('seg.singleSelect');

  return (
    <div className={'k-cpick' + (variant === 'stage' ? ' is-stage' : '')} data-testid="character-picker" role="group" aria-label={seg.prompt || t('seg.chooseCharacter')}>
      <div className="k-cpick-head">
        <div className="k-cpick-prompt">{seg.prompt ? renderInline(seg.prompt, 'cpp') : t('seg.chooseCharacter')}</div>
        <span className={'k-cpick-status' + (sel.length > 0 ? ' is-active' : '')} data-testid="cpick-status">
          {statusText}
        </span>
      </div>
      <div className="k-cpick-grid">
        {avatarItems.map((it) => {
          const selected = sel.includes(it.value);
          return (
            <CharacterCard
              key={it.value}
              item={it}
              ctx={ctx}
              selected={selected}
              dim={full && !selected}
              disabled={disabled}
              onSelect={(e) => pickItem(it.value, e)}
            />
          );
        })}
      </div>
      {actionItems.length > 0 && (
        <div className="k-cpick-actions">
          {actionItems.map((it, idx) => {
            const on = sel.includes(it.value);
            return (
              <button
                key={it.value}
                type="button"
                className={'k-cpick-action' + (on ? ' is-on' : '')}
                aria-pressed={on}
                disabled={disabled}
                onClick={(e) => pickActionItem(it.value, e)}
              >
                {renderInline(it.name || it.value, `cpa-${idx}`)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
