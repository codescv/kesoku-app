import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { RegisteredCharacter } from '@kesoku/protocol';
import { HpBar, ModeIcon, ProgressBar, Sheet, UiIcon, isImeEvent, t as tGlobal, useLocale, useT, type MessageKey } from '@kesoku/ui';
import { VERSION_LABELS, comboGauge, partyCombos, resolveGameVersion, trpgPhase, type HudPanel } from '@kesoku/hud';
import type { CardContext, PartyUpdatePatch, RosterUpdatePatch } from '../../cards/types';
import { MatchupRows, TypeBadge, matchupOf } from '../../cards/pokemon';
import { PokemonDex } from '../../cards/kinds/PokemonDex';
import { arr, isObj, num, obj, pick, str, strList, toMediaRef, useImageUrl, type Dict } from '../../cards/util';
import { HouseRulesSection } from '../../rules/HouseRulesSection';
import { EquipEditSheet } from '../trpg/EquipEditSheet';
import { formatTriggerEffect, parseTrigger, type EquipSlot, type TriggerField } from '../trpg/equipUtils';
import { useStore } from '../../../lib/store';

export type ModePanelKind = HudPanel;

export interface ModePanelProps {
  panel: ModePanelKind | string;
  stateFiles: Record<string, unknown>;
  modePrefs: Record<string, unknown>;
  modeDefaults?: Record<string, Record<string, unknown>>;
  ctx: CardContext;
  /** Read-only session view: disables one-tap composer inserts (default false). */
  readOnly?: boolean;
}

const ARENA_EFFECT_KEYS: Record<string, MessageKey> = {
  stagger: 'trpg.arenaEffect.stagger',
  expose: 'trpg.arenaEffect.expose',
  blast: 'trpg.arenaEffect.blast',
  weaken: 'trpg.arenaEffect.weaken',
};

function file(stateFiles: Record<string, unknown> | undefined, name: string): Dict {
  return obj(stateFiles?.[name]);
}

function Panel({ title, badge, children, className }: { title: ReactNode; badge?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={['km-panel', className].filter(Boolean).join(' ')}>
      <header className="km-panel-head">
        <span className="km-panel-title">{title}</span>
        {badge}
      </header>
      {children}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="km-empty">{children}</div>;
}

/* ------------------------------ mistakes ------------------------------ */

export function mistakeItems(stateFiles: Record<string, unknown>): Dict[] {
  const m = stateFiles?.['game/mistakes.json'];
  const lesson = file(stateFiles, 'game/lesson.json');
  let list: unknown[] = [];
  if (Array.isArray(m)) list = m;
  else if (isObj(m)) list = arr(m.due ?? m.items ?? m.active);
  if (!list.length) list = arr(lesson.mistakes ?? lesson.due_items ?? lesson.due_mistakes_items);
  return list.filter(isObj) as Dict[];
}

function MistakesPanel({ stateFiles, ctx }: { stateFiles: Record<string, unknown>; ctx: CardContext }) {
  const t = useT();
  const items = mistakeItems(stateFiles);
  return (
    <Panel
      title={
        <>
          <UiIcon name="book" size={16} className="km-panel-title-icon is-danger" />
          <span>{t('panel.mistakesTitle')}</span>
        </>
      }
      badge={items.length ? <span className="kc-badge kc-badge-danger-soft">{t('panel.dueCount', { count: items.length })}</span> : undefined}
      className="km-mistakes"
    >
      {!items.length && <Empty>{t('panel.noDueMistakes')}</Empty>}
      <ul className="km-list">
        {items.map((it, i) => {
          const point = pick(it, 'point', 'title', 'grammar', 'note');
          const lessonNo = pick(it, 'lesson');
          const wrong = pick(it, 'user_answer', 'wrong', 'answer');
          const right = pick(it, 'correct', 'right');
          const id = pick(it, 'id');
          return (
            <li key={id || i} className="km-mistake">
              <div className="km-mistake-main">
                <div className="km-mistake-point">
                  <b lang="ja">{point || t('panel.mistakeFallback')}</b>
                  {lessonNo && <span className="kc-badge kc-badge-tag">{/^\d+$/.test(lessonNo) ? t('hud.lessonNo', { no: lessonNo }) : lessonNo}</span>}
                </div>
                {(wrong || right) && (
                  <div className="km-mistake-fix" lang="ja">
                    {wrong && <span className="km-wrong">{t('panel.wrongPrefix')}{wrong}</span>}
                    {wrong && right && ' → '}
                    {right && <span className="km-right">{t('panel.rightPrefix')}{right}</span>}
                  </div>
                )}
              </div>
              <button type="button" className="km-kill" onClick={() => ctx.sendText(t('panel.killMistakePrompt', { id: id ? ` #${id}` : '', point }))} disabled={!point}>
                {t('panel.drillNow')}
              </button>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

/* ------------------------------ roster ------------------------------ */

const CASTING_PRESETS = ['ask_main', 'ask_all', 'auto_random', 'manual_only'] as const;
type CastingPreset = (typeof CASTING_PRESETS)[number];

const CASTING_PRESET_KEYS: Record<CastingPreset, MessageKey> = {
  ask_main: 'panel.castingPreset.ask_main',
  ask_all: 'panel.castingPreset.ask_all',
  auto_random: 'panel.castingPreset.auto_random',
  manual_only: 'panel.castingPreset.manual_only',
};

function isCastingPreset(v: string): v is CastingPreset {
  return (CASTING_PRESETS as readonly string[]).includes(v);
}

interface RosterMemberDraft {
  key: string;
  name: string;
  ref: string;
  prompt: string;
  fusion: boolean;
  isTransformed: boolean;
  transformPrompt: string;
}

const CHAR_PICKER_PAGE = 24;

function RosterAvatar({
  refStr,
  rev,
  name,
  ctx,
  interactive = true,
  compact = false,
  lazy = false,
}: {
  refStr: string;
  rev?: string;
  name: string;
  ctx: CardContext;
  interactive?: boolean;
  compact?: boolean;
  lazy?: boolean;
}) {
  const t = useT();
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const [inView, setInView] = useState(!lazy || typeof IntersectionObserver === 'undefined');

  useEffect(() => {
    if (!lazy || inView || typeof IntersectionObserver === 'undefined') return;
    const el = hostRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '80px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [lazy, inView]);

  const ref = inView && refStr ? toMediaRef(rev ? { ref: refStr, rev } : { ref: refStr }) : null;
  const url = useImageUrl(ctx.resolveMedia, ref);
  const cls = 'km-roster-av' + (compact ? ' is-sm' : '');
  const inner = url ? <img src={url} alt={name} draggable={false} /> : <span aria-hidden>{name.slice(0, 1)}</span>;
  if (!interactive) {
    return (
      <span ref={hostRef} className={cls}>
        {inner}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={cls}
      aria-label={t('panel.rosterAvatarAria', { name })}
      onClick={() => url && ctx.openFullscreen(<img className="kc-full-img" src={url} alt={name} />)}
    >
      {inner}
    </button>
  );
}

function CastingPolicySection({
  modePrefs,
  modeDefaults,
  ctx,
}: {
  modePrefs: Record<string, unknown>;
  modeDefaults?: Record<string, Record<string, unknown>>;
  ctx: CardContext;
}) {
  const t = useT();
  const effectivePolicy =
    str(modePrefs.casting_policy) ||
    str(obj(modeDefaults?.story_theater).casting_policy) ||
    'ask_main';
  const effectiveIsPreset = isCastingPreset(effectivePolicy);

  const [editing, setEditing] = useState(false);
  const [selectedMode, setSelectedMode] = useState<CastingPreset | 'custom'>(effectiveIsPreset ? effectivePolicy : 'custom');
  const [customText, setCustomText] = useState(effectiveIsPreset ? '' : effectivePolicy);
  const [saving, setSaving] = useState<'default' | 'session' | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const customTaRef = useRef<HTMLTextAreaElement | null>(null);

  const toggleEditor = () => {
    if (!editing) {
      setSelectedMode(effectiveIsPreset ? effectivePolicy : 'custom');
      setCustomText(effectiveIsPreset ? '' : effectivePolicy);
      setFeedback(null);
      setEditing(true);
    } else {
      setEditing(false);
    }
  };

  useEffect(() => {
    if (editing && selectedMode === 'custom') {
      customTaRef.current?.focus();
    }
  }, [editing, selectedMode]);

  const candidate = selectedMode === 'custom' ? customText.trim() : selectedMode;

  const save = async (scope: 'default' | 'session') => {
    if (saving) return;
    if (!candidate) {
      setFeedback({ kind: 'err', text: t('panel.castingCustomRequired') });
      return;
    }
    setSaving(scope);
    setFeedback(null);
    try {
      if (scope === 'default') {
        if (ctx.setModeDefaults) {
          await ctx.setModeDefaults('story_theater', { casting_policy: candidate });
        }
        await ctx.setModePrefs({ casting_policy: candidate });
        setFeedback({ kind: 'ok', text: t('panel.castingSavedDefault') });
      } else {
        await ctx.setModePrefs({ casting_policy: candidate });
        setFeedback({ kind: 'ok', text: t('panel.castingSavedSession') });
      }
      setEditing(false);
    } catch {
      setFeedback({ kind: 'err', text: t('panel.castingSaveFailed') });
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="km-policy-card" data-testid="casting-policy-card">
      <div className="km-policy-bar">
        <div className="km-policy-summary">
          <span className="km-policy-label">{t('panel.castingPolicyTitle')}</span>
          {effectiveIsPreset ? (
            <span className="kc-badge kc-badge-mode">{t(CASTING_PRESET_KEYS[effectivePolicy])}</span>
          ) : (
            <>
              <span className="kc-badge kc-badge-accent">{t('panel.castingPreset.custom')}</span>
              <span className="km-policy-snippet" title={effectivePolicy}>
                {effectivePolicy}
              </span>
            </>
          )}
        </div>
        <button type="button" className="km-btn km-btn-sm km-btn-ghost" onClick={toggleEditor}>
          {editing ? t('panel.castingClose') : t('panel.castingEdit')}
        </button>
      </div>
      {feedback && (
        <div className={'km-inline-msg' + (feedback.kind === 'err' ? ' is-err' : ' is-ok')} role={feedback.kind === 'err' ? 'alert' : 'status'}>
          {feedback.text}
        </div>
      )}
      {editing && (
        <div className="km-policy-editor" data-testid="casting-policy-editor">
          <div className="km-policy-chips" role="group" aria-label={t('panel.castingPolicyTitle')}>
            {CASTING_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                className={'km-chip-btn' + (selectedMode === preset ? ' is-on' : '')}
                aria-pressed={selectedMode === preset}
                onClick={() => {
                  setSelectedMode(preset);
                  setFeedback(null);
                }}
              >
                {t(CASTING_PRESET_KEYS[preset])}
              </button>
            ))}
            <button
              type="button"
              className={'km-chip-btn' + (selectedMode === 'custom' ? ' is-on' : '')}
              aria-pressed={selectedMode === 'custom'}
              onClick={() => {
                setSelectedMode('custom');
                setFeedback(null);
              }}
            >
              {t('panel.castingPreset.custom')}
            </button>
          </div>
          {selectedMode === 'custom' && (
            <div className="km-field">
              <textarea
                ref={customTaRef}
                className="km-textarea"
                data-sheet-no-drag
                maxLength={600}
                rows={3}
                value={customText}
                onChange={(e) => {
                  setCustomText(e.target.value);
                  if (feedback?.kind === 'err') setFeedback(null);
                }}
                placeholder={t('panel.castingCustomPlaceholder')}
                aria-label={t('panel.castingCustomAria')}
              />
              <span className="km-char-count">{customText.length}/600</span>
            </div>
          )}
          <div className="km-policy-actions">
            <button
              type="button"
              className="km-btn km-btn-sm km-btn-primary"
              disabled={!!saving || !candidate}
              onClick={() => void save('default')}
            >
              {saving === 'default' ? t('common.saving') : t('panel.castingSaveDefault')}
            </button>
            <button
              type="button"
              className="km-btn km-btn-sm km-btn-ghost"
              disabled={!!saving || !candidate}
              onClick={() => void save('session')}
            >
              {saving === 'session' ? t('common.saving') : t('panel.castingApplySession')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function RosterEditSheet({
  member,
  ctx,
  prefetchedCharacters,
  prefetchedLoaded = false,
  readOnly,
  onRequestDelete,
  onClose,
}: {
  member: RosterMemberDraft | null;
  ctx: CardContext;
  prefetchedCharacters?: RegisteredCharacter[];
  prefetchedLoaded?: boolean;
  readOnly?: boolean;
  onRequestDelete?: (key: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [refVal, setRefVal] = useState('');
  const [promptVal, setPromptVal] = useState('');
  const [fusionVal, setFusionVal] = useState(false);
  const [transformPromptVal, setTransformPromptVal] = useState('');
  const [search, setSearch] = useState('');
  const [visibleCount, setVisibleCount] = useState(CHAR_PICKER_PAGE);
  const [characters, setCharacters] = useState<RegisteredCharacter[]>(() =>
    prefetchedCharacters?.length ? [...prefetchedCharacters] : ctx.characters?.length ? [...ctx.characters] : [],
  );
  const [charsLoading, setCharsLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const charsLoadedRef = useRef(Boolean(prefetchedLoaded || ctx.characters?.length));
  const listCharactersRef = useRef(ctx.listCharacters);
  listCharactersRef.current = ctx.listCharacters;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (prefetchedLoaded) {
      charsLoadedRef.current = true;
      if (prefetchedCharacters) setCharacters([...prefetchedCharacters]);
    }
  }, [prefetchedLoaded, prefetchedCharacters]);

  useEffect(() => {
    if (!member) return;
    setRefVal(member.ref);
    setPromptVal(member.prompt);
    setFusionVal(member.fusion);
    setTransformPromptVal(member.transformPrompt);
    setSearch('');
    setVisibleCount(CHAR_PICKER_PAGE);
    setError(null);
  }, [member]);

  useEffect(() => {
    setVisibleCount(CHAR_PICKER_PAGE);
  }, [search]);

  useEffect(() => {
    if (!member) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeEvent(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [member]);

  useEffect(() => {
    if (!member || charsLoadedRef.current || !listCharactersRef.current) return;
    let alive = true;
    setCharsLoading(true);
    listCharactersRef.current()
      .then((list) => {
        if (!alive) return;
        charsLoadedRef.current = true;
        setCharacters(Array.isArray(list) ? list : []);
        setCharsLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        // Keep charsLoadedRef false so transient offline/reconnect errors retry on reopen.
        setCharsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [member]);

  const q = search.trim().toLowerCase();
  const filteredChars = q
    ? characters.filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.ref.toLowerCase().includes(q) ||
          (c.group ?? '').toLowerCase().includes(q) ||
          (c.aliases ?? []).some((a) => a.toLowerCase().includes(q)),
      )
    : characters;
  const visibleChars = filteredChars.slice(0, visibleCount);
  const remainingChars = filteredChars.length - visibleChars.length;
  const transformMissing = Boolean(member?.isTransformed && !transformPromptVal.trim());

  const onSave = async () => {
    if (!member || saving) return;
    if (member.isTransformed && !transformPromptVal.trim()) {
      setError(t('panel.rosterTransformPromptRequired'));
      return;
    }
    if (!ctx.updateRoster) {
      setError(t('panel.rosterSaveFailed'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const patch: RosterUpdatePatch = {
        key: member.key,
        ref: refVal.trim(),
        prompt: promptVal,
        fusion: fusionVal,
        ...(member.isTransformed ? { transform_prompt: transformPromptVal.trim() } : {}),
      };
      await ctx.updateRoster(patch);
      onClose();
    } catch {
      setError(t('panel.rosterSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const sheetNode = (
    <div className="km-roster-sheet-portal">
      <Sheet
        open={!!member}
        onClose={onClose}
        className="km-roster-sheet"
        title={member ? t('panel.rosterEditTitle', { name: member.name }) : undefined}
      >
        {member && (
          <div className="km-roster-form" data-testid="roster-edit-form">
            <div className="km-field">
              <label htmlFor="km-roster-ref">{t('panel.rosterRefLabel')}</label>
              <div className="km-ref-row">
                <input
                  id="km-roster-ref"
                  type="text"
                  className="km-input"
                  maxLength={160}
                  value={refVal}
                  onChange={(e) => setRefVal(e.target.value)}
                  placeholder={t('panel.rosterRefPlaceholder')}
                />
                <button
                  type="button"
                  className="km-btn km-btn-sm km-btn-ghost"
                  disabled={!refVal}
                  onClick={() => setRefVal('')}
                >
                  {t('panel.rosterRefClear')}
                </button>
              </div>
              {ctx.listCharacters && (
                <div className="km-char-picker-wrap">
                  <input
                    type="search"
                    className="km-input km-input-sm"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={t('panel.rosterCharSearch')}
                    aria-label={t('panel.rosterCharSearch')}
                  />
                  <div className="km-char-picker" data-sheet-no-drag data-testid="roster-char-picker">
                    {charsLoading && <div className="km-char-empty">{t('panel.rosterCharLoading')}</div>}
                    {!charsLoading && filteredChars.length === 0 && <div className="km-char-empty">{t('panel.rosterCharEmpty')}</div>}
                    {!charsLoading &&
                      visibleChars.map((c) => {
                        const selected = refVal.trim().toLowerCase() === c.ref.toLowerCase();
                        return (
                          <button
                            key={`${c.group ?? ''}:${c.ref}:${c.name}`}
                            type="button"
                            className={'km-char-item' + (selected ? ' is-selected' : '')}
                            aria-pressed={selected}
                            onClick={() => setRefVal(c.ref)}
                          >
                            <RosterAvatar refStr={c.avatar || c.ref} rev={c.avatar_rev} name={c.name} ctx={ctx} interactive={false} compact lazy />
                            <span className="km-char-meta">
                              <span className="km-char-name">
                                <b>{c.name}</b>
                                {c.group && <span className="kc-badge kc-badge-tag">{c.group}</span>}
                              </span>
                              <span className="km-char-sub">
                                <code>{c.ref}</code>
                                {c.aliases && c.aliases.length > 0 && <span> · {c.aliases.slice(0, 3).join(' / ')}</span>}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    {!charsLoading && remainingChars > 0 && (
                      <button
                        type="button"
                        className="km-char-more"
                        onClick={() => setVisibleCount((n) => n + CHAR_PICKER_PAGE)}
                      >
                        {t('panel.rosterCharShowMore', { remaining: remainingChars })}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            <label className="km-roster-check">
              <input
                type="checkbox"
                checked={fusionVal}
                onChange={(e) => setFusionVal(e.target.checked)}
              />
              <span className="km-roster-check-copy">
                <b>{t('panel.rosterFusionLabel')}</b>
                <span>{t('panel.rosterFusionHint')}</span>
              </span>
            </label>

            <div className="km-field">
              <div className="km-field-head">
                <label htmlFor="km-roster-prompt">{t('panel.rosterPromptLabel')}</label>
                <span className="km-char-count">{promptVal.length}/2000</span>
              </div>
              <textarea
                id="km-roster-prompt"
                className="km-textarea"
                data-sheet-no-drag
                maxLength={2000}
                rows={4}
                value={promptVal}
                onChange={(e) => setPromptVal(e.target.value)}
                placeholder={t('panel.rosterPromptPlaceholder')}
              />
            </div>

            {member.isTransformed && (
              <div className="km-field">
                <div className="km-field-head">
                  <label htmlFor="km-roster-tf-prompt">{t('panel.rosterTransformPromptLabel')}</label>
                  <span className="km-char-count">{transformPromptVal.length}/2000</span>
                </div>
                <textarea
                  id="km-roster-tf-prompt"
                  className="km-textarea"
                  data-sheet-no-drag
                  maxLength={2000}
                  rows={3}
                  value={transformPromptVal}
                  onChange={(e) => {
                    setTransformPromptVal(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder={t('panel.rosterTransformPromptPlaceholder')}
                />
                {transformMissing && (
                  <div className="km-inline-msg is-err" role="alert">
                    {t('panel.rosterTransformPromptRequired')}
                  </div>
                )}
              </div>
            )}

            {error && (
              <div className="km-inline-msg is-err" role="alert">
                {error}
              </div>
            )}

            <div className="km-roster-sheet-actions">
              {!readOnly && ctx.deleteRoster && onRequestDelete && (
                <button
                  type="button"
                  className="km-btn km-btn-ghost km-btn-dismiss km-roster-sheet-del"
                  disabled={saving}
                  onClick={() => {
                    const targetKey = member.key;
                    onClose();
                    onRequestDelete(targetKey);
                  }}
                >
                  <UiIcon name="trash" size={14} /> {t('panel.rosterDeleteBtn')}
                </button>
              )}
              <button type="button" className="km-btn km-btn-ghost" disabled={saving} onClick={onClose}>
                {t('common.cancel')}
              </button>
              <button type="button" className="km-btn km-btn-primary" disabled={saving || transformMissing} onClick={() => void onSave()}>
                {saving ? t('common.saving') : t('common.save')}
              </button>
            </div>
          </div>
        )}
      </Sheet>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(sheetNode, document.body) : sheetNode;
}

interface RosterDeleteTarget {
  key: string;
  name: string;
  ref: string;
  prompt: string;
}

function RosterDeleteSheet({
  target,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  target: RosterDeleteTarget | null;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (key: string) => void;
}) {
  const t = useT();
  const open = target !== null;
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeEvent(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!busyRef.current) cancelRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  const name = target?.name ?? '';
  const close = () => {
    if (!busyRef.current) onCancel();
  };

  const sheetNode = (
    <div className="km-roster-sheet-portal">
      <Sheet open={open} onClose={close} className="km-roster-sheet km-dismiss-sheet" title={t('panel.rosterDeleteTitle', { name })}>
        {open && target && (
          <div className="km-dismiss-body" data-testid="roster-delete-sheet" role="alertdialog" aria-label={t('panel.rosterDeleteTitle', { name })}>
            <div className="km-dismiss-lead">
              <span className="km-dismiss-icon is-danger" aria-hidden="true">
                <UiIcon name="trash" size={18} />
              </span>
              <p>{t('panel.rosterDeleteBody', { name })}</p>
            </div>
            {(target.ref || target.prompt) && (
              <div className="km-roster-del-preview">
                {target.ref && <span className="kc-badge kc-badge-tag">{target.ref}</span>}
                {target.prompt && <p className="km-roster-prompt">{target.prompt}</p>}
              </div>
            )}
            <div className="km-inline-msg km-inline-warn">{t('panel.rosterDeleteWarn')}</div>
            {error && (
              <div className="km-inline-msg is-err" role="alert">
                {error}
              </div>
            )}
            <div className="km-dismiss-actions">
              <button type="button" className="km-btn km-btn-ghost" disabled={busy} onClick={onCancel}>
                {t('panel.rosterDeleteCancel')}
              </button>
              <button type="button" className="km-btn km-btn-danger" disabled={busy} onClick={() => onConfirm(target.key)}>
                <UiIcon name="trash" size={14} /> {busy ? t('panel.rosterDeleting') : t('panel.rosterDeleteConfirm')}
              </button>
            </div>
          </div>
        )}
      </Sheet>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(sheetNode, document.body) : sheetNode;
}

function buildRosterDeleteTarget(key: string, m: Dict): RosterDeleteTarget {
  const base = obj(m.base_appearance);
  const transformedObj = obj(m.transformed_appearance);
  const isTf = str(m.form_state).toLowerCase() === 'transformed';
  return {
    key,
    name: pick(m, 'name') || key,
    ref: pick(m, 'ref') || pick(base, 'ref') || pick(m, 'visual_ref'),
    prompt: isTf ? pick(transformedObj, 'prompt') || pick(m, 'prompt') : pick(base, 'prompt') || pick(m, 'prompt'),
  };
}

function RosterPanel({
  stateFiles,
  modePrefs,
  modeDefaults,
  ctx,
  readOnly,
}: {
  stateFiles: Record<string, unknown>;
  modePrefs: Record<string, unknown>;
  modeDefaults?: Record<string, Record<string, unknown>>;
  ctx: CardContext;
  readOnly?: boolean;
}) {
  const t = useT();
  const storeCharacters = useStore((s) => s.characters);
  const [editing, setEditing] = useState<RosterMemberDraft | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RosterDeleteTarget | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deletingRef = useRef(false);
  const mountedRef = useRef(true);
  const sessionIdRef = useRef(ctx.sessionId);
  sessionIdRef.current = ctx.sessionId;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    setEditing(null);
    setDeleteTarget(null);
    setDeleting(false);
    setDeleteError(null);
    deletingRef.current = false;
  }, [ctx.sessionId]);
  const roster = file(stateFiles, 'game/roster.json');
  const members = Object.entries(obj(roster.members ?? roster.cast ?? roster.characters)).filter(([, v]) => isObj(v)) as Array<[string, Dict]>;
  const memberByKey = new Map(members);
  const memberByKeyRef = useRef(memberByKey);
  memberByKeyRef.current = memberByKey;
  useEffect(() => {
    if (deletingRef.current) return;
    if (readOnly) {
      if (editing) setEditing(null);
      if (deleteTarget) {
        setDeleteTarget(null);
        setDeleteError(null);
      }
      return;
    }
    if (deleteTarget && !memberByKey.has(deleteTarget.key)) {
      setDeleteTarget(null);
      setDeleteError(null);
    }
  });
  const resolvedDefaults = modeDefaults ?? ctx.modeDefaults;
  const hasMemberRefs = members.some(([, m]) =>
    Boolean(pick(m, 'ref') || pick(obj(m.base_appearance), 'ref') || pick(m, 'visual_ref')),
  );
  const [charsSynced, setCharsSynced] = useState(() => !(hasMemberRefs && ctx.listCharacters));
  const [fetchedChars, setFetchedChars] = useState<{
    src: RegisteredCharacter[] | undefined;
    storeSrc: RegisteredCharacter[];
    list: RegisteredCharacter[];
  } | null>(null);
  const listCharactersRef = useRef(ctx.listCharacters);
  listCharactersRef.current = ctx.listCharacters;
  const ctxCharsRef = useRef(ctx.characters);
  ctxCharsRef.current = ctx.characters;
  const storeCharsRef = useRef(storeCharacters);
  storeCharsRef.current = storeCharacters;
  const syncedOnceRef = useRef(false);

  useEffect(() => {
    if (!hasMemberRefs || !listCharactersRef.current) {
      if (!charsSynced) setCharsSynced(true);
      return;
    }
    if (syncedOnceRef.current) return;
    syncedOnceRef.current = true;
    let alive = true;
    setCharsSynced(false);
    listCharactersRef.current()
      .then((list) => {
        if (!alive) return;
        setFetchedChars({ src: ctxCharsRef.current, storeSrc: storeCharsRef.current, list: Array.isArray(list) ? list : [] });
        setCharsSynced(true);
      })
      .catch(() => {
        if (!alive) return;
        // Graceful fallback on error so avatars still resolve using store/cached refs.
        syncedOnceRef.current = false;
        setCharsSynced(true);
      });
    return () => {
      alive = false;
    };
  }, [hasMemberRefs]);

  const effectiveCharacters =
    fetchedChars && fetchedChars.src === ctx.characters && fetchedChars.storeSrc === storeCharacters
      ? fetchedChars.list
      : storeCharacters.length
        ? storeCharacters
        : (ctx.characters ?? []);

  const charRevByRef = new Map<string, string>();
  for (const c of effectiveCharacters) {
    if (!c.avatar_rev) continue;
    for (const alias of [c.ref, c.avatar, c.name, ...(c.aliases ?? [])]) {
      const k = alias?.trim().toLowerCase();
      if (k) charRevByRef.set(k, c.avatar_rev);
    }
  }

  return (
    <Panel
      title={
        <>
          <ModeIcon mode="story_theater" size={16} className="km-panel-title-icon" />
          <span>{t('panel.rosterTitle')}</span>
        </>
      }
      badge={<span className="kc-badge kc-badge-mode">{members.length}</span>}
      className="km-roster"
    >
      <CastingPolicySection modePrefs={modePrefs} modeDefaults={resolvedDefaults} ctx={ctx} />
      {!members.length && <Empty>{t('panel.noRoster')}</Empty>}
      <ul className="km-list">
        {members.map(([key, m]) => {
          const name = pick(m, 'name') || key;
          const base = obj(m.base_appearance);
          const transformedObj = obj(m.transformed_appearance);
          const isTransformed = str(m.form_state).toLowerCase() === 'transformed';
          const tfPermanent = transformedObj.permanent === true;
          const tfRemRaw = num(transformedObj.remaining_turns);
          const tfRemaining = isTransformed && !tfPermanent && tfRemRaw !== null && tfRemRaw > 0 ? Math.floor(tfRemRaw) : null;
          const isFusion = m.fusion === true;
          const ref = pick(m, 'ref') || pick(base, 'ref') || pick(m, 'visual_ref');
          const avatarRev = ref ? charRevByRef.get(ref.trim().toLowerCase()) : undefined;
          const actor = pick(m, 'actor', 'cast', 'performer', 'display_name') || (ref ? ref.split('/').filter(Boolean).pop()?.replace(/[_-]+/g, ' ') ?? '' : '');
          const basePrompt = pick(base, 'prompt') || (!isTransformed ? pick(m, 'prompt') : '');
          const transformPrompt = isTransformed ? pick(transformedObj, 'prompt') || pick(m, 'prompt') : '';
          const tags = [...strList(m.tags), ...strList(m.traits), ...strList(m.costume), ...strList(pick(m, 'outfit'))].slice(0, 6);
          const role = pick(m, 'role');
          return (
            <li key={key} className="km-roster-row">
              <RosterAvatar refStr={charsSynced ? ref : ''} rev={avatarRev} name={name} ctx={ctx} />
              <div className="km-roster-main">
                <div className="km-roster-head">
                  <div className="km-roster-name">
                    <b>{name}</b>
                    {actor && <span className="km-roster-actor">· {actor}</span>}
                    {isFusion && (
                      <span className="kc-badge kc-badge-accent">
                        <UiIcon name="swap" size={11} />
                        <span>{t('panel.rosterFusionBadge')}</span>
                      </span>
                    )}
                    {isTransformed && (
                      <span className="kc-badge kc-badge-accent">
                        <UiIcon name="spark" size={11} />
                        <span>{t('panel.rosterTransformedBadge')}</span>
                      </span>
                    )}
                    {tfRemaining !== null && (
                      <span className={'kc-badge km-form-turns ' + (tfRemaining <= 1 ? 'kc-badge-warn' : 'kc-badge-tag')}>
                        {tfRemaining <= 1 ? t('panel.formTurnsLast') : t('panel.formTurnsLeft', { n: tfRemaining })}
                      </span>
                    )}
                    {role && <span className="kc-badge kc-badge-warn">{role}</span>}
                  </div>
                  {!readOnly && (
                    <div className="km-roster-acts">
                      <button
                        type="button"
                        className="km-roster-edit-btn"
                        aria-label={`${t('panel.rosterEditBtn')} ${name}`}
                        onClick={() =>
                          setEditing({
                            key,
                            name,
                            ref,
                            prompt: basePrompt,
                            fusion: isFusion,
                            isTransformed,
                            transformPrompt,
                          })
                        }
                      >
                        {t('panel.rosterEditBtn')}
                      </button>
                      {ctx.deleteRoster && (
                        <button
                          type="button"
                          className="km-roster-edit-btn km-roster-del-btn"
                          aria-label={`${t('panel.rosterDeleteBtn')} ${name}`}
                          title={t('panel.rosterDeleteBtn')}
                          onClick={() => {
                            if (deletingRef.current) return;
                            setDeleteError(null);
                            setDeleteTarget(buildRosterDeleteTarget(key, m));
                          }}
                        >
                          <UiIcon name="trash" size={14} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {isTransformed ? (
                  <>
                    {transformPrompt && (
                      <p className="km-roster-prompt" title={transformPrompt}>
                        {transformPrompt}
                      </p>
                    )}
                    {basePrompt && (
                      <p className="km-roster-base-note" title={basePrompt}>
                        {t('panel.rosterBaseNote', { prompt: basePrompt })}
                      </p>
                    )}
                  </>
                ) : (
                  basePrompt && (
                    <p className="km-roster-prompt" title={basePrompt}>
                      {basePrompt}
                    </p>
                  )
                )}
                {tags.length > 0 && (
                  <div className="kc-chips">
                    {tags.map((tag) => (
                      <span key={tag} className="kc-badge kc-badge-tag">
                        {tag}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <RosterEditSheet
        member={editing}
        ctx={ctx}
        prefetchedCharacters={effectiveCharacters}
        prefetchedLoaded={Boolean(fetchedChars)}
        readOnly={readOnly}
        onRequestDelete={(targetKey) => {
          if (deletingRef.current) return;
          const m = memberByKey.get(targetKey);
          if (!m) return;
          setDeleteError(null);
          setDeleteTarget(buildRosterDeleteTarget(targetKey, m));
        }}
        onClose={() => setEditing(null)}
      />
      <RosterDeleteSheet
        target={deleteTarget}
        busy={deleting}
        error={deleteError}
        onCancel={() => {
          if (deletingRef.current) return;
          setDeleteTarget(null);
          setDeleteError(null);
        }}
        onConfirm={(targetKey) => {
          if (!ctx.deleteRoster || deletingRef.current) return;
          const reqSessionId = ctx.sessionId;
          const displayName = deleteTarget?.name || targetKey;
          deletingRef.current = true;
          setDeleting(true);
          setDeleteError(null);
          void ctx
            .deleteRoster(targetKey)
            .then(() => {
              if (mountedRef.current && sessionIdRef.current === reqSessionId) {
                setDeleteTarget(null);
              }
              ctx.toast(t('panel.rosterDeletedToast', { name: displayName }));
            })
            .catch(() => {
              if (
                mountedRef.current &&
                sessionIdRef.current === reqSessionId &&
                memberByKeyRef.current.has(targetKey)
              ) {
                setDeleteError(t('panel.rosterDeleteFailed'));
              } else {
                ctx.toast(t('panel.rosterDeleteFailed'));
              }
            })
            .finally(() => {
              if (mountedRef.current && sessionIdRef.current === reqSessionId) {
                deletingRef.current = false;
                setDeleting(false);
              }
            });
        }}
      />
    </Panel>
  );
}

/* ------------------------------ party ------------------------------ */

const ROLE_KEYS: Record<string, MessageKey> = {
  player: 'trpg.role.player',
  active: 'trpg.role.active',
  support: 'trpg.role.support',
  narrator: 'trpg.role.narrator',
  reserve: 'trpg.role.reserve',
};
const ATTR_KEYS: ReadonlyArray<readonly [string, MessageKey]> = [
  ['ac', 'trpg.attr.ac'],
  ['hit', 'trpg.attr.hit'],
  ['dmg', 'trpg.attr.dmg'],
  ['atk', 'trpg.attr.atk'],
  ['def', 'trpg.attr.def'],
  ['mp', 'trpg.attr.mp'],
  ['max_mp', 'trpg.attr.max_mp'],
  ['spd', 'trpg.attr.spd'],
  ['str', 'trpg.attr.str'],
  ['dex', 'trpg.attr.dex'],
  ['int', 'trpg.attr.int'],
  ['level', 'trpg.attr.level'],
  ['xp', 'trpg.attr.xp'],
  ['gold', 'trpg.attr.gold'],
];

export interface ItemEntry {
  /** Display label (`name×qty` when qty ≠ 1). */
  label: string;
  /** Bare item name (used in tactical inserts). */
  name: string;
  /** `kind === 'consumable'` with stock left (qty missing or > 0). */
  consumable: boolean;
}

/** Inventory entries (`[{ name, qty, kind }]` or plain strings); blanks dropped. */
export function itemEntries(v: unknown): ItemEntry[] {
  return arr(v)
    .map((x): ItemEntry => {
      if (isObj(x)) {
        const n = pick(x, 'name', 'label', 'item');
        const q = num(x.qty ?? x.count);
        const consumable = str(x.kind).toLowerCase() === 'consumable' && (q === null || q > 0);
        return { label: n ? (q && q !== 1 ? `${n}×${q}` : n) : '', name: n, consumable: !!n && consumable };
      }
      const s = str(x);
      return { label: s, name: s, consumable: false };
    })
    .filter((e) => e.label);
}

function itemsList(v: unknown): string[] {
  return itemEntries(v).map((e) => e.label);
}

const EQUIP_SLOTS: ReadonlyArray<readonly [EquipSlot, MessageKey]> = [
  ['weapon', 'trpg.slot.weapon'],
  ['armor', 'trpg.slot.armor'],
  ['accessory', 'trpg.slot.accessory'],
];
const SKILL_TYPE_KEYS: Record<string, MessageKey> = {
  attack: 'trpg.skill.attack',
  control: 'trpg.skill.control',
  heal: 'trpg.skill.heal',
  guard: 'trpg.skill.guard',
  buff: 'trpg.skill.buff',
  transform: 'trpg.skill.transform',
  narrative: 'trpg.skill.narrative',
};

/** True for a set flag/text field (`true`, non-empty string other than "false"/"0", non-zero number). */
function flag(v: unknown): boolean {
  if (typeof v === 'string') return v.trim() !== '' && !/^(false|0|no)$/i.test(v.trim());
  if (typeof v === 'number') return v !== 0;
  return v === true;
}

function signed(n: number): string {
  return n >= 0 ? `+${n}` : String(n);
}

export interface EquipTag {
  kind: 'miss' | 'crit' | 'hit' | 'dodge' | 'cover' | 'redirect' | 'combo';
  text: string;
  /** Concrete mechanical effect summary for trigger tags (e.g. `敌 失衡 · 自身 HP+2`, or `仅演出`). */
  effect?: string;
  /** True when a trigger tag has neither `status` nor non-zero `hp`. */
  flavorOnly?: boolean;
}

export interface EquipRow {
  slot: string;
  name: string;
  bonuses: string[];
  /** Exclusive gear granted by a personal quest. */
  exclusive: boolean;
  /** Trigger affixes: on-miss / on-crit / on-hit / on-dodge text, damage sharing, and combo-gauge gain. */
  tags: EquipTag[];
  /** Player's per-item custom requirement from the shop / forge (omitted when empty). */
  customReq?: string;
}

const COMBO_GAIN_KEYS: Record<string, MessageKey> = { hit: 'trpg.comboGain.hit', crit: 'trpg.comboGain.crit' };
const EQUIP_TRIGGER_ORDER: ReadonlyArray<readonly [TriggerField, 'miss' | 'crit' | 'hit' | 'dodge']> = [
  ['on_miss', 'miss'],
  ['on_crit', 'crit'],
  ['on_hit', 'hit'],
  ['on_dodge', 'dodge'],
];

function equipTags(it: Dict): EquipTag[] {
  const tags: EquipTag[] = [];
  for (const [field, kind] of EQUIP_TRIGGER_ORDER) {
    const parsed = parseTrigger(it[field]);
    if (!parsed) continue;
    const eff = formatTriggerEffect(field, parsed, tGlobal);
    tags.push({ kind, text: parsed.text, effect: eff.summary, flavorOnly: eff.flavorOnly });
  }
  const cover = pick(it, 'cover');
  const redirect = pick(it, 'redirect');
  const gainKey = COMBO_GAIN_KEYS[str(it.combo_gain).toLowerCase()];
  const gain = gainKey ? tGlobal(gainKey) : '';
  if (cover) tags.push({ kind: 'cover', text: cover });
  if (redirect) tags.push({ kind: 'redirect', text: redirect });
  if (gain) tags.push({ kind: 'combo', text: gain });
  return tags;
}

function equipSlotEntries(equip: unknown): Array<{ slotKey: EquipSlot; row: EquipRow }> {
  const e = obj(equip);
  const out: Array<{ slotKey: EquipSlot; row: EquipRow }> = [];
  for (const [slot, labelKey] of EQUIP_SLOTS) {
    const label = tGlobal(labelKey);
    const it = e[slot];
    if (isObj(it)) {
      const name = pick(it, 'name', 'label', 'item');
      if (!name) continue;
      const hit = num(it.hit);
      const ac = num(it.ac);
      const dmg = pick(it, 'dmg');
      const fx = pick(it, 'fx');
      const bonuses = [
        hit ? `${tGlobal('trpg.attr.hit')}${signed(hit)}` : '',
        ac ? `AC${signed(ac)}` : '',
        dmg ? `${tGlobal('trpg.attr.dmg')}${dmg}` : '',
        fx,
      ].filter(Boolean);
      const customReq = pick(it, 'custom_req');
      out.push({
        slotKey: slot,
        row: { slot: label, name, bonuses, exclusive: it.exclusive === true, tags: equipTags(it), ...(customReq ? { customReq } : {}) },
      });
    } else {
      const name = str(it);
      if (name) out.push({ slotKey: slot, row: { slot: label, name, bonuses: [], exclusive: false, tags: [] } });
    }
  }
  return out;
}

/**
 * Equipped items per slot. Supports the structured engine shape
 * (`{ weapon: { name, hit, ac, dmg, fx, visual } }`) and legacy plain-string slots.
 */
export function equipRows(equip: unknown): EquipRow[] {
  return equipSlotEntries(equip).map((entry) => entry.row);
}

export interface SkillRow {
  name: string;
  type: string;
  tail: string;
  derivedFrom: string;
}

/** Structured skills (`{ name, type, dmg, status, guard, heal, buff, desc, derived_from }`) or plain strings. */
export function skillRows(skills: unknown): SkillRow[] {
  return arr(skills)
    .map((s) => {
      if (!isObj(s)) return { name: str(s), type: '', tail: '', derivedFrom: '' };
      const heal = pick(s, 'heal');
      const status = pick(s, 'status');
      const tail = [
        pick(s, 'dmg'),
        status ? tGlobal('trpg.statusPrefix', { val: status }) : '',
        flag(s.guard) ? tGlobal('trpg.guardText') : '',
        heal ? tGlobal('trpg.healPrefix', { val: heal }) : '',
        flag(s.buff) ? tGlobal('trpg.buffText') : '',
        pick(s, 'desc'),
      ]
        .filter(Boolean)
        .join(' · ');
      const type = pick(s, 'type').toLowerCase();
      const typeKey = SKILL_TYPE_KEYS[type];
      const derivedFrom = pick(s, 'derived_from').replace(/^★+/, '').trim();
      return { name: pick(s, 'name'), type: typeKey ? tGlobal(typeKey) : '', tail, derivedFrom };
    })
    .filter((s) => s.name);
}

const FORM_RANGE_KEYS: Record<string, MessageKey> = { melee: 'trpg.range.melee', ranged: 'trpg.range.ranged' };

function clipText(s: string, max = 60): string {
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : s;
}

export interface FormInfo {
  /** True when `form_state === 'transformed'`. */
  transformed: boolean;
  /** Active form badge label (`form_kit.key`, else `transformed_appearance.form_key`, else localized fallback). */
  badge: string;
  /** Tooltip on the active form badge (`transformed_appearance` prompt, else `form_kit.passive`). */
  tooltip: string;
  /** Combat range label from `form_kit.range`, or `''`. */
  range: string;
  /** Active form passive from `form_kit.passive`, or `''`. */
  passive: string;
  /** Full transformed appearance text (used for tooltip / fallback snippet when `passive` is absent). */
  appearance: string;
  /** Clipped appearance snippet for compact display when `passive` is absent. */
  appearanceSnippet: string;
  /** Remaining duration turns before auto-reverting to base form (omitted when permanent or untracked). */
  remainingTurns?: number;
  /** Initial duration turns configured for this transformation (omitted when untracked). */
  durationTurns?: number;
  /** True when explicitly marked `--permanent` (omitted otherwise). */
  permanent?: boolean;
  /** Registered form keys saved in `form_skills` (shown when untransformed). */
  availableForms: string[];
}

/** Polymorph / mascot form state (`form_state`, `transformed_appearance`, `form_kit`, `form_skills`); null when absent. */
export function formInfo(rec: unknown): FormInfo | null {
  if (!isObj(rec)) return null;
  const transformed = str(rec.form_state).toLowerCase() === 'transformed';
  if (transformed) {
    const kit = obj(rec.form_kit);
    const tf = rec.transformed_appearance;
    const appearance = isObj(tf) ? pick(tf, 'prompt') : str(tf);
    const tfKey = isObj(tf) ? pick(tf, 'form_key') : '';
    const kitKey = pick(kit, 'key');
    const passive = pick(kit, 'passive');
    const rawRange = pick(kit, 'range');
    const rangeKey = FORM_RANGE_KEYS[rawRange.toLowerCase()];
    const range = rangeKey ? tGlobal(rangeKey) : rawRange;
    const permanent = isObj(tf) && tf.permanent === true;
    const rawRem = isObj(tf) ? num(tf.remaining_turns) : null;
    const rawDur = isObj(tf) ? num(tf.duration_turns) : null;
    const remainingTurns = !permanent && rawRem !== null && rawRem > 0 ? Math.floor(rawRem) : undefined;
    const durationTurns = !permanent && rawDur !== null && rawDur > 0 ? Math.floor(rawDur) : undefined;
    return {
      transformed: true,
      badge: kitKey || tfKey || tGlobal('panel.transformed'),
      tooltip: appearance || passive,
      range,
      passive,
      appearance,
      appearanceSnippet: appearance ? clipText(appearance) : '',
      ...(remainingTurns !== undefined ? { remainingTurns } : {}),
      ...(durationTurns !== undefined ? { durationTurns } : {}),
      ...(permanent ? { permanent: true } : {}),
      availableForms: [],
    };
  }
  const availableForms = isObj(rec.form_skills)
    ? Object.keys(rec.form_skills)
        .map((k) => k.trim())
        .filter(Boolean)
    : [];
  if (!availableForms.length) return null;
  return {
    transformed: false,
    badge: '',
    tooltip: '',
    range: '',
    passive: '',
    appearance: '',
    appearanceSnippet: '',
    availableForms,
  };
}

export interface GrowthInfo {
  traits: string[];
  stats: string[];
}

/** Permanent personal-quest growth (`{ max_hp, hit, ac, dmg, traits }`); null when absent / empty. */
export function growthInfo(growth: unknown): GrowthInfo | null {
  if (!isObj(growth)) return null;
  const stats = (
    [
      ['max_hp', 'HP'],
      ['hit', tGlobal('trpg.attr.hit')],
      ['ac', 'AC'],
      ['dmg', tGlobal('trpg.attr.dmg')],
    ] as const
  )
    .map(([k, l]) => {
      const n = num(growth[k]);
      return n ? `${l}${signed(n)}` : '';
    })
    .filter(Boolean);
  const traits = strList(growth.traits);
  return traits.length || stats.length ? { traits, stats } : null;
}

const PENDING_KEYS: Record<string, MessageKey> = { gear: 'trpg.pending.gear', combo: 'trpg.pending.combo' };

export interface BondInfo {
  title: string;
  goal: string;
  done: boolean;
  /** `stage/stages`, completed label, or '' when the counters are missing. */
  progress: string;
  /** Completed acts for the progress bar; null when `stage` / `stages` are not numbers. */
  bar: { value: number; max: number } | null;
  pending: string[];
}

/** Multi-act personal quest (`{ title, stages, stage, goal, done, pending }`); null when absent. */
export function bondInfo(bond: unknown): BondInfo | null {
  if (!isObj(bond)) return null;
  const title = pick(bond, 'title');
  const done = bond.done === true;
  const goal = done ? '' : pick(bond, 'goal');
  const pending = strList(bond.pending).map((p) => (PENDING_KEYS[p] ? tGlobal(PENDING_KEYS[p]) : p));
  if (!title && !goal && !pending.length) return null;
  const stages = typeof bond.stages === 'number' && Number.isFinite(bond.stages) && bond.stages > 0 ? Math.floor(bond.stages) : null;
  const stage = typeof bond.stage === 'number' && Number.isFinite(bond.stage) ? Math.floor(bond.stage) : null;
  const bar = stages !== null && stage !== null ? { value: done ? stages : Math.max(0, Math.min(stages, stage - 1)), max: stages } : null;
  const progress = done ? tGlobal('panel.bondDone') : bar ? `${Math.max(1, Math.min(stages!, stage!))}/${stages}` : '';
  return { title, goal, done, progress, bar, pending };
}

const EQUIP_TAG_STYLE: Record<EquipTag['kind'], readonly [string, MessageKey]> = {
  miss: ['kc-badge-warn', 'trpg.equipTag.miss'],
  crit: ['kc-badge-primary', 'trpg.equipTag.crit'],
  hit: ['kc-badge-accent', 'trpg.equipTag.hit'],
  dodge: ['kc-badge-mode', 'trpg.equipTag.dodge'],
  cover: ['kc-badge-accent', 'trpg.equipTag.cover'],
  redirect: ['kc-badge-warn', 'trpg.equipTag.redirect'],
  combo: ['kc-badge-mode', 'trpg.equipTag.combo'],
};

const INTENT_KIND_KEYS: Record<string, MessageKey> = {
  strike: 'trpg.intent.strike',
  aoe: 'trpg.intent.aoe',
  heavy: 'trpg.intent.heavy',
  guard: 'trpg.intent.guard',
  mark: 'trpg.intent.mark',
  ambush: 'trpg.intent.ambush',
  aim: 'trpg.intent.aim',
  shot: 'trpg.intent.shot',
  heal: 'trpg.intent.heal',
};
/** Upcoming intents that hit hard / single out a member: rendered with the danger tone. */
const DANGER_INTENTS = new Set(['aoe', 'heavy', 'ambush', 'shot']);

export interface EnemyIntel {
  /** Upcoming intent kind (`intents[intent_idx % len].kind`), or `''` when the enemy has no intent cycle. */
  intentKind: string;
  /** Upcoming intent display label (server `label`, else localized kind name, else raw kind). */
  intentLabel: string;
  /** Member key the enemy is going after (`locked_target` wins over `next_target`). */
  target: string;
  /** True when `target` comes from `locked_target`. */
  locked: boolean;
  aoeDmg: string;
  /** Last round of stagger immunity (`poise_until`), or null. */
  poiseUntil: number | null;
  weakness: string;
}

/** Enemy combat intel read straight from `party.json` enemies; null when the enemy exposes none of it. */
export function enemyIntel(rec: unknown): EnemyIntel | null {
  if (!isObj(rec)) return null;
  const intents = arr(rec.intents).filter((it): it is Dict => isObj(it) && !!pick(it, 'kind', 'label'));
  let intentKind = '';
  let intentLabel = '';
  if (intents.length) {
    const rawIdx = num(rec.intent_idx);
    const idx = rawIdx !== null && Number.isFinite(rawIdx) ? Math.floor(rawIdx) : 0;
    const cur = intents[((idx % intents.length) + intents.length) % intents.length]!;
    intentKind = pick(cur, 'kind').toLowerCase();
    const kindKey = INTENT_KIND_KEYS[intentKind];
    intentLabel = pick(cur, 'label') || (kindKey ? tGlobal(kindKey) : intentKind);
  }
  const lockedTarget = pick(rec, 'locked_target');
  const target = lockedTarget || pick(rec, 'next_target');
  const poise = num(rec.poise_until);
  const intel: EnemyIntel = {
    intentKind,
    intentLabel,
    target,
    locked: !!lockedTarget,
    aoeDmg: pick(rec, 'aoe_dmg'),
    poiseUntil: poise !== null && poise > 0 ? Math.floor(poise) : null,
    weakness: pick(rec, 'weakness'),
  };
  return intel.intentLabel || intel.target || intel.aoeDmg || intel.poiseUntil !== null || intel.weakness ? intel : null;
}

function EnemyIntelRow({ intel, nameOf }: { intel: EnemyIntel; nameOf?: (key: string) => string }) {
  const t = useT();
  const danger = DANGER_INTENTS.has(intel.intentKind);
  const targetName = intel.target ? (nameOf ? nameOf(intel.target) : intel.target) : '';
  return (
    <div className="km-enemy-intel" aria-label={t('panel.enemyIntelAria')}>
      {intel.intentLabel && (
        <span className={'kc-badge km-intel-intent ' + (danger ? 'kc-badge-danger-soft' : 'kc-badge-warn')} data-intent={intel.intentKind || undefined}>
          <UiIcon name="spark" size={12} /> {t('panel.intentNext', { intent: intel.intentLabel })}
        </span>
      )}
      {targetName && (
        <span className={'kc-badge km-intel-target ' + (intel.locked ? 'kc-badge-danger-soft' : 'kc-badge-tag')}>
          <UiIcon name={intel.locked ? 'target' : 'eye'} size={12} />{' '}
          {t(intel.locked ? 'panel.intentTargetLocked' : 'panel.intentTarget', { name: targetName })}
        </span>
      )}
      {intel.aoeDmg && (
        <span className={'kc-badge km-intel-aoe ' + (intel.intentKind === 'aoe' ? 'kc-badge-danger-soft' : 'kc-badge-tag')}>
          {t('panel.intentAoe', { dmg: intel.aoeDmg })}
        </span>
      )}
      {intel.poiseUntil !== null && (
        <span className="kc-badge kc-badge-primary km-intel-poise">
          <UiIcon name="shield" size={12} /> {t('panel.poiseUntil', { round: intel.poiseUntil })}
        </span>
      )}
      {intel.weakness && (
        <span className="kc-badge kc-badge-accent km-intel-weak">
          <UiIcon name="target" size={12} /> {t('panel.weakness', { tag: intel.weakness })}
        </span>
      )}
    </div>
  );
}

function TacticButton({ text, className, onInsert, children }: { text: string; className?: string; onInsert: (text: string) => void; children: ReactNode }) {
  const t = useT();
  return (
    <button
      type="button"
      className={['km-tactic-btn', className].filter(Boolean).join(' ')}
      aria-label={t('panel.tacticTapAria', { text })}
      title={t('panel.tacticTapAria', { text })}
      onClick={() => onInsert(text)}
    >
      {children}
    </button>
  );
}

function Fighter({
  name,
  rec,
  enemy,
  actions,
  onTactic,
  nameOf,
  onEditEquip,
}: {
  name: string;
  rec: Dict;
  enemy?: boolean;
  actions?: ReactNode;
  /** In-combat one-tap tactical insert (skills / available forms); omitted when not tappable. */
  onTactic?: (text: string) => void;
  /** Resolve a member key (enemy `next_target` / `locked_target`) to its display name. */
  nameOf?: (key: string) => string;
  /** Open the equipment editor for one equipped slot (non-enemy, writable sessions only). */
  onEditEquip?: (slot: EquipSlot) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const listSep = locale === 'en' ? ', ' : '、';
  const colon = locale === 'en' ? ': ' : '：';
  const hp = num(rec.hp);
  const max = num(rec.max_hp ?? rec.hp_max) ?? hp;
  const role = pick(rec, 'role');
  const cls = pick(rec, 'class', 'job');
  const level = num(rec.level);
  const status = strList(rec.status ?? rec.statuses);
  const attrs = { ...obj(rec.base), ...rec };
  const attrRows = ATTR_KEYS
    .filter(([k]) => k !== 'level' && (typeof attrs[k] === 'number' || (typeof attrs[k] === 'string' && attrs[k] !== '')))
    .map(([k, lKey]) => [t(lKey), String(attrs[k])] as const);
  const skills = skillRows(rec.skills);
  const equip = equipSlotEntries(rec.equip);
  const inv = itemsList(rec.inventory ?? rec.items ?? rec.bag);
  const growth = growthInfo(rec.growth);
  const bond = bondInfo(rec.bond);
  const form = formInfo(rec);
  const formStripText = form?.transformed ? form.passive || form.appearanceSnippet : '';
  const formStripTitle = form?.transformed ? form.passive || form.appearance : '';
  const roleKey = role ? ROLE_KEYS[role] : undefined;
  const intel = enemy ? enemyIntel(rec) : null;
  const displayName = pick(rec, 'display_name', 'name') || name;
  return (
    <li className={'km-fighter' + (enemy ? ' is-enemy' : '') + (form?.transformed ? ' is-transformed' : '')}>
      <div className="km-fighter-head">
        <b className="km-fighter-name">
          {enemy && <UiIcon name="target" size={13} className="km-enemy-ico" />}
          <span>{displayName}</span>
        </b>
        {roleKey && <span className="kc-badge kc-badge-tag">{t(roleKey)}</span>}
        {cls && <span className="kc-badge kc-badge-tag">{cls}</span>}
        {level !== null && <span className="kc-badge kc-badge-primary">Lv {level}</span>}
        {form?.transformed && (
          <span className="kc-badge kc-badge-accent km-form-badge" title={form.tooltip || undefined}>
            <UiIcon name="spark" size={11} />
            <span>{form.badge}</span>
          </span>
        )}
        {form?.transformed && !form.permanent && form.remainingTurns !== undefined && (
          <span className={'kc-badge km-form-turns ' + (form.remainingTurns <= 1 ? 'kc-badge-warn' : 'kc-badge-tag')}>
            {form.remainingTurns <= 1 ? t('panel.formTurnsLast') : t('panel.formTurnsLeft', { n: form.remainingTurns })}
          </span>
        )}
        {status.map((s) => (
          <span key={s} className="kc-badge kc-badge-warn">
            {s}
          </span>
        ))}
        {hp !== null && (
          <span className="km-hp-num">
            HP {hp}
            {max !== null ? `/${max}` : ''}
          </span>
        )}
      </div>
      {hp !== null && max ? <HpBar hp={hp} max={max} /> : null}
      {intel && <EnemyIntelRow intel={intel} nameOf={nameOf} />}
      {form?.transformed && (form.range || formStripText) && (
        <div className="km-form-strip" aria-label={t('panel.formStripAria')}>
          {form.range && <span className="kc-badge kc-badge-tag km-form-range">{form.range}</span>}
          {formStripText && (
            <span className="km-form-text" title={formStripTitle || undefined}>
              {formStripText}
            </span>
          )}
        </div>
      )}
      {form && !form.transformed && form.availableForms.length > 0 && (
        <div className="km-form-avail" aria-label={t('panel.availFormsAria')}>
          {onTactic ? (
            <>
              <span className="kc-chip-k km-form-pill">{t('panel.availFormsShort')}</span>
              {form.availableForms.map((f) => (
                <TacticButton key={f} text={t('trpg.insert.form', { name: displayName, form: f })} className="kc-badge kc-badge-accent km-tactic-form" onInsert={onTactic}>
                  <UiIcon name="swap" size={11} /> {f}
                </TacticButton>
              ))}
            </>
          ) : (
            <span className="kc-badge kc-badge-tag km-form-pill">{t('panel.availFormsLabel', { forms: form.availableForms.join(listSep) })}</span>
          )}
        </div>
      )}
      {attrRows.length > 0 && (
        <div className="km-attrs">
          {attrRows.map(([l, v]) => (
            <span key={l} className="km-attr">
              <i>{l}</i> {v}
            </span>
          ))}
        </div>
      )}
      {growth && (
        <div className="kc-chips km-growth" aria-label={t('panel.growth')}>
          <span className="kc-chip-k">{t('panel.growth')}</span>
          {growth.traits.map((tr) => (
            <span key={tr} className="kc-badge kc-badge-mode">
              {tr}
            </span>
          ))}
          {growth.stats.map((s) => (
            <span key={s} className="km-attr">
              {s}
            </span>
          ))}
        </div>
      )}
      {bond && (
        <div className="km-bond" aria-label={t('panel.bondAria')}>
          <div className="kc-chips">
            {bond.title && <b>《{bond.title}》</b>}
            {bond.progress && <span className={'kc-badge ' + (bond.done ? 'kc-badge-primary' : 'kc-badge-tag')}>{bond.progress}</span>}
            {bond.goal && <span className="km-bond-goal">{bond.goal}</span>}
            {bond.pending.length > 0 && <span className="kc-badge kc-badge-warn">{t('panel.bondPending', { items: bond.pending.join(' / ') })}</span>}
          </div>
          {bond.bar && <ProgressBar value={bond.bar.value} max={bond.bar.max} />}
        </div>
      )}
      {skills.length > 0 && (
        <ul className="km-skills" aria-label={t('panel.skillsAria')}>
          {skills.map((s, i) => (
            <li key={i} title={s.derivedFrom ? t('panel.derivedFromTitle', { name: s.derivedFrom }) : undefined}>
              {onTactic ? (
                <TacticButton text={t('trpg.insert.skill', { name: displayName, skill: s.name })} className="km-tactic-skill" onInsert={onTactic}>
                  <UiIcon name="spark" size={11} />
                  <b>{s.name}</b>
                </TacticButton>
              ) : (
                <b>{s.name}</b>
              )}
              {s.type && <span className="kc-badge kc-badge-tag km-skill-type">{s.type}</span>}
              {s.derivedFrom && (
                <span className="kc-badge kc-badge-accent km-skill-derived" title={t('panel.derivedFromTitle', { name: s.derivedFrom })}>
                  {t('panel.derivedFrom', { name: s.derivedFrom })}
                </span>
              )}
              {s.tail && <span> · {s.tail}</span>}
            </li>
          ))}
        </ul>
      )}
      {equip.length > 0 && (
        <ul className="km-equip" aria-label={t('panel.equipAria')}>
          {equip.map(({ slotKey, row: e }) => (
            <li key={slotKey} className="km-equip-row">
              <span className="km-equip-slot">{e.slot}</span>
              <b className="km-equip-name">
                {e.exclusive && '★'}
                {e.name}
              </b>
              {e.exclusive && <span className="kc-badge kc-badge-primary">{t('panel.exclusive')}</span>}
              {e.bonuses.length > 0 && <span className="km-equip-bonus">{e.bonuses.join(' · ')}</span>}
              {onEditEquip && (
                <button
                  type="button"
                  className="km-equip-edit-btn"
                  data-testid={`equip-edit-${slotKey}`}
                  aria-label={t('equip.edit.btnAria', { name: e.name })}
                  title={t('equip.edit.btnTitle')}
                  onClick={() => onEditEquip(slotKey)}
                >
                  <UiIcon name="edit" size={12} />
                </button>
              )}
              {e.tags.length > 0 && (
                <span className="km-equip-tags">
                  {e.tags.map((tag) => {
                    const [tone, prefixKey] = EQUIP_TAG_STYLE[tag.kind];
                    const prefix = t(prefixKey);
                    const head = tag.effect ? `${prefix} · ${tag.effect}` : prefix;
                    const showText = Boolean(tag.text && tag.text !== tag.effect);
                    const tip = showText ? `${head}${colon}${tag.text}` : head;
                    return (
                      <span
                        key={tag.kind}
                        className={`kc-badge ${tone} km-equip-tag${tag.flavorOnly ? ' is-flavor' : ''}`}
                        title={tip}
                      >
                        <strong className="km-equip-tag-head">{head}</strong>
                        {showText && (
                          <>
                            {' '}
                            <span className="km-equip-tag-text">{tag.text}</span>
                          </>
                        )}
                      </span>
                    );
                  })}
                </span>
              )}
              {e.customReq && (
                <span className="km-equip-req" title={e.customReq}>
                  {t('panel.equipCustomReq', { req: e.customReq })}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {inv.length > 0 && (
        <div className="kc-chips">
          <span className="kc-chip-k km-chip-ico">
            <UiIcon name="bag" size={14} title={t('panel.personalBag')} />
          </span>
          {inv.map((x) => (
            <span key={x} className="kc-badge kc-badge-tag">
              {x}
            </span>
          ))}
        </div>
      )}
      {actions && <div className="km-fighter-actions">{actions}</div>}
    </li>
  );
}

const MAX_COMBATANTS = 4;
const FIELD_ROLE_ORDER: Record<string, number> = { player: 0, active: 1, support: 2 };

function memberDisplayName(key: string, rec?: Dict): string {
  return (rec ? pick(rec, 'display_name', 'name') : '') || key;
}

function SwapMemberRow({
  memberKey,
  rec,
  className,
  actions,
}: {
  memberKey: string;
  rec: Dict;
  className?: string;
  actions: ReactNode;
}) {
  const t = useT();
  const disp = memberDisplayName(memberKey, rec);
  const role = pick(rec, 'role').toLowerCase();
  const roleKey = role ? ROLE_KEYS[role] : undefined;
  const cls = pick(rec, 'class', 'job');
  const level = num(rec.level);
  const hp = num(rec.hp);
  const max = num(rec.max_hp ?? rec.hp_max) ?? hp;
  return (
    <li className={['km-swap-row', className].filter(Boolean).join(' ')}>
      <div className="km-swap-row-info">
        <div className="km-swap-row-head">
          <b>{disp}</b>
          {roleKey && <span className="kc-badge kc-badge-tag">{t(roleKey)}</span>}
          {cls && <span className="kc-badge kc-badge-tag">{cls}</span>}
          {level !== null && <span className="kc-badge kc-badge-primary">Lv {level}</span>}
        </div>
        {hp !== null && (
          <div className="km-swap-row-hp">
            HP {hp}
            {max !== null ? `/${max}` : ''}
          </div>
        )}
      </div>
      <div className="km-swap-row-actions">{actions}</div>
    </li>
  );
}

interface PartySwapSheetProps {
  open: boolean;
  onClose: () => void;
  combatMembers: Array<[string, Dict]>;
  supportMembers: Array<[string, Dict]>;
  reserveMembers: Array<[string, Dict]>;
  combatCount: number;
  maxCombatants: number;
  reserveLabel: string;
  inCombat: boolean;
  pendingJoin: string | null;
  pendingLeave: string | null;
  setPendingJoin: (k: string | null) => void;
  setPendingLeave: (k: string | null) => void;
  busy: boolean;
  error: string | null;
  displayNameOf: (k: string) => string;
  onAction: (patch: PartyUpdatePatch) => Promise<boolean>;
  /** Opens the dismiss confirmation for an off-field teammate (omitted when dismissal is unavailable). */
  onDismiss?: (k: string) => void;
}

function PartySwapSheet({
  open,
  onClose,
  combatMembers,
  supportMembers,
  reserveMembers,
  combatCount,
  maxCombatants,
  reserveLabel,
  inCombat,
  pendingJoin,
  pendingLeave,
  setPendingJoin,
  setPendingLeave,
  busy,
  error,
  displayNameOf,
  onAction,
  onDismiss,
}: PartySwapSheetProps) {
  const t = useT();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeEvent(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  const slotsFull = combatCount >= maxCombatants;
  const hasJoinCandidates = reserveMembers.length > 0 || supportMembers.length > 0;
  const hasSwappableActive = combatMembers.some(([, m]) => str(m.role).toLowerCase() === 'active');
  const activeHeading = t('panel.partyActiveHeading', { count: combatCount, max: maxCombatants });
  const dismissFor = (k: string, m: Dict): ReactNode =>
    onDismiss && !inCombat && !pendingJoin && !pendingLeave && isDismissible(m) ? (
      <DismissButton memberKey={k} rec={m} busy={busy} onDismiss={onDismiss} />
    ) : null;

  const sheetNode = (
    <div className="km-party-sheet-portal">
      <Sheet open={open} onClose={onClose} className="km-party-sheet" title={t('panel.partySheetTitle')}>
        {open && (
          <div className="km-swap-body" data-testid="party-swap-sheet">
            {inCombat && <div className="km-inline-msg km-inline-warn">{t('panel.partyCombatNotice')}</div>}
            {error && (
              <div className="km-inline-msg is-err" role="alert">
                {error}
              </div>
            )}
            {pendingJoin && (
              <div className="km-swap-banner" data-testid="party-swap-banner">
                <span>{t('panel.partyPickLeaveHint', { name: displayNameOf(pendingJoin) })}</span>
                <div className="km-swap-banner-actions">
                  <button type="button" className="km-btn km-btn-sm km-btn-ghost" disabled={busy} onClick={() => setPendingJoin(null)}>
                    {t('panel.partyCancelPick')}
                  </button>
                </div>
              </div>
            )}
            {!pendingJoin && pendingLeave && (
              <div className="km-swap-banner" data-testid="party-swap-banner">
                <span>{t('panel.partyPickJoinHint', { name: displayNameOf(pendingLeave) })}</span>
                <div className="km-swap-banner-actions">
                  <button
                    type="button"
                    className="km-btn km-btn-sm km-btn-ghost"
                    disabled={busy}
                    onClick={() =>
                      void onAction({ action: 'bench', member: pendingLeave, to_role: 'reserve' }).then((ok) => {
                        if (ok) setPendingLeave(null);
                      })
                    }
                  >
                    <UiIcon name="arrow-down" size={12} /> {t('panel.partyBenchDirect')}
                  </button>
                  <button type="button" className="km-btn km-btn-sm km-btn-ghost" disabled={busy} onClick={() => setPendingLeave(null)}>
                    {t('panel.partyCancelPick')}
                  </button>
                </div>
              </div>
            )}
            {!pendingJoin && !pendingLeave && slotsFull && hasSwappableActive && (
              <div className="km-inline-msg">{t('panel.partySlotsFullHint', { count: combatCount, max: maxCombatants })}</div>
            )}

            <div className="km-sub">{activeHeading}</div>
            <ul className="km-swap-list" aria-label={activeHeading}>
              {combatMembers.map(([k, m]) => {
                const role = str(m.role).toLowerCase();
                const disp = memberDisplayName(k, m);
                const isSelectedLeave = pendingLeave === k;
                const isTarget = Boolean(pendingJoin && role === 'active');
                return (
                  <SwapMemberRow
                    key={k}
                    memberKey={k}
                    rec={m}
                    className={(isSelectedLeave ? 'is-selected ' : '') + (isTarget ? 'is-target' : '')}
                    actions={
                      role === 'player' ? (
                        <span className="kc-badge kc-badge-tag">{t('panel.partyLockedPlayer')}</span>
                      ) : role === 'active' ? (
                        pendingJoin ? (
                          <button
                            type="button"
                            className="km-btn km-btn-sm km-btn-primary"
                            disabled={busy}
                            aria-label={`${t('panel.partySwapOutBtn')} ${disp}`}
                            onClick={() =>
                              void onAction({ action: 'swap', member: pendingJoin, replace_member: k, to_role: 'reserve' }).then((ok) => {
                                if (ok) setPendingJoin(null);
                              })
                            }
                          >
                            <UiIcon name="swap" size={12} /> {t('panel.partySwapOutBtn')}
                          </button>
                        ) : (
                          <>
                            {hasJoinCandidates && (
                              <button
                                type="button"
                                className={'km-btn km-btn-sm ' + (isSelectedLeave ? 'km-btn-primary' : 'km-btn-ghost')}
                                disabled={busy}
                                aria-label={`${t('panel.partyReplaceBtn')} ${disp}`}
                                onClick={() => {
                                  setPendingJoin(null);
                                  setPendingLeave(isSelectedLeave ? null : k);
                                }}
                              >
                                <UiIcon name="swap" size={12} /> {t('panel.partyReplaceBtn')}
                              </button>
                            )}
                            <button
                              type="button"
                              className="km-btn km-btn-sm km-btn-ghost"
                              disabled={busy}
                              aria-label={`${t('panel.partyBenchBtn')} ${disp}`}
                              onClick={() =>
                                void onAction({ action: 'bench', member: k, to_role: 'reserve' }).then((ok) => {
                                  if (ok && pendingLeave === k) setPendingLeave(null);
                                })
                              }
                            >
                              <UiIcon name="arrow-down" size={12} /> {t('panel.partyBenchBtn')}
                            </button>
                          </>
                        )
                      ) : null
                    }
                  />
                );
              })}
            </ul>

            {supportMembers.length > 0 && (
              <>
                <div className="km-sub">{t('panel.partySupportHeading')}</div>
                <ul className="km-swap-list" aria-label={t('panel.partySupportHeading')}>
                  {supportMembers.map(([k, m]) => {
                    const disp = memberDisplayName(k, m);
                    const isSelectedJoin = pendingJoin === k;
                    const isTarget = Boolean(pendingLeave);
                    return (
                      <SwapMemberRow
                        key={k}
                        memberKey={k}
                        rec={m}
                        className={(isSelectedJoin ? 'is-selected ' : '') + (isTarget ? 'is-target' : '')}
                        actions={
                          pendingLeave ? (
                            <button
                              type="button"
                              className="km-btn km-btn-sm km-btn-primary"
                              disabled={busy}
                              aria-label={`${t('panel.partySwapInBtn')} ${disp}`}
                              onClick={() =>
                                void onAction({ action: 'swap', member: k, replace_member: pendingLeave, to_role: 'reserve' }).then((ok) => {
                                  if (ok) setPendingLeave(null);
                                })
                              }
                            >
                              <UiIcon name="swap" size={12} /> {t('panel.partySwapInBtn')}
                            </button>
                          ) : (
                            <>
                              {!slotsFull ? (
                                <button
                                  type="button"
                                  className="km-btn km-btn-sm km-btn-primary"
                                  disabled={busy}
                                  aria-label={`${t('panel.partyDeployBtn')} ${disp}`}
                                  onClick={() => void onAction({ action: 'deploy', member: k })}
                                >
                                  <UiIcon name="arrow-up" size={12} /> {t('panel.partyDeployBtn')}
                                </button>
                              ) : (
                                hasSwappableActive && (
                                  <button
                                    type="button"
                                    className={'km-btn km-btn-sm ' + (isSelectedJoin ? 'km-btn-primary' : 'km-btn-ghost')}
                                    disabled={busy}
                                    aria-label={`${t('panel.partyReplaceInBtn')} ${disp}`}
                                    onClick={() => {
                                      setPendingLeave(null);
                                      setPendingJoin(isSelectedJoin ? null : k);
                                    }}
                                  >
                                    <UiIcon name="swap" size={12} /> {t('panel.partyReplaceInBtn')}
                                  </button>
                                )
                              )}
                              <button
                                type="button"
                                className="km-btn km-btn-sm km-btn-ghost"
                                disabled={busy}
                                aria-label={`${t('panel.partyBenchBtn')} ${disp}`}
                                onClick={() =>
                                  void onAction({ action: 'bench', member: k, to_role: 'reserve' }).then((ok) => {
                                    if (ok && pendingJoin === k) setPendingJoin(null);
                                  })
                                }
                              >
                                <UiIcon name="arrow-down" size={12} /> {t('panel.partyBenchBtn')}
                              </button>
                              {dismissFor(k, m)}
                            </>
                          )
                        }
                      />
                    );
                  })}
                </ul>
              </>
            )}

            <div className="km-sub">{reserveLabel}</div>
            {!reserveMembers.length ? (
              <Empty>{t('panel.partyNoReserve')}</Empty>
            ) : (
              <ul className="km-swap-list" aria-label={reserveLabel}>
                {reserveMembers.map(([k, m]) => {
                  const disp = memberDisplayName(k, m);
                  const isSelectedJoin = pendingJoin === k;
                  const isTarget = Boolean(pendingLeave);
                  return (
                    <SwapMemberRow
                      key={k}
                      memberKey={k}
                      rec={m}
                      className={(isSelectedJoin ? 'is-selected ' : '') + (isTarget ? 'is-target' : '')}
                      actions={
                        pendingLeave ? (
                          <button
                            type="button"
                            className="km-btn km-btn-sm km-btn-primary"
                            disabled={busy}
                            aria-label={`${t('panel.partySwapInBtn')} ${disp}`}
                            onClick={() =>
                              void onAction({ action: 'swap', member: k, replace_member: pendingLeave, to_role: 'reserve' }).then((ok) => {
                                if (ok) setPendingLeave(null);
                              })
                            }
                          >
                            <UiIcon name="swap" size={12} /> {t('panel.partySwapInBtn')}
                          </button>
                        ) : (
                          <>
                            {!slotsFull ? (
                              <button
                                type="button"
                                className="km-btn km-btn-sm km-btn-primary"
                                disabled={busy}
                                aria-label={`${t('panel.partyDeployBtn')} ${disp}`}
                                onClick={() => void onAction({ action: 'deploy', member: k })}
                              >
                                <UiIcon name="arrow-up" size={12} /> {t('panel.partyDeployBtn')}
                              </button>
                            ) : hasSwappableActive ? (
                              <button
                                type="button"
                                className={'km-btn km-btn-sm ' + (isSelectedJoin ? 'km-btn-primary' : 'km-btn-ghost')}
                                disabled={busy}
                                aria-label={`${t('panel.partyReplaceInBtn')} ${disp}`}
                                onClick={() => {
                                  setPendingLeave(null);
                                  setPendingJoin(isSelectedJoin ? null : k);
                                }}
                              >
                                <UiIcon name="swap" size={12} /> {t('panel.partyReplaceInBtn')}
                              </button>
                            ) : null}
                            {dismissFor(k, m)}
                          </>
                        )
                      }
                    />
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </Sheet>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(sheetNode, document.body) : sheetNode;
}

/** Off-field teammates (reserve / support, never the protagonist) can be dismissed outside combat. */
function isDismissible(rec: Dict | undefined): boolean {
  if (!rec || rec.protagonist === true) return false;
  const role = str(rec.role).toLowerCase();
  return role === 'reserve' || role === 'support';
}

function DismissButton({ memberKey, rec, busy, onDismiss }: { memberKey: string; rec: Dict; busy: boolean; onDismiss: (k: string) => void }) {
  const t = useT();
  return (
    <button
      type="button"
      className="km-btn km-btn-sm km-btn-ghost km-btn-dismiss"
      disabled={busy}
      aria-label={`${t('panel.partyDismissBtn')} ${memberDisplayName(memberKey, rec)}`}
      onClick={() => onDismiss(memberKey)}
    >
      <UiIcon name="graduate" size={12} /> {t('panel.partyDismissBtn')}
    </button>
  );
}

interface PartyDismissSheetProps {
  target: { key: string; rec: Dict } | null;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (key: string) => void;
}

/** Confirmation sheet for dismissing an off-field teammate: lists the gear that is sold on the spot. */
function PartyDismissSheet({ target, busy, error, onCancel, onConfirm }: PartyDismissSheetProps) {
  const t = useT();
  const open = target !== null;
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeEvent(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!busyRef.current) cancelRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  const name = target ? memberDisplayName(target.key, target.rec) : '';
  const gear = target ? equipRows(target.rec.equip) : [];
  const close = () => {
    if (!busyRef.current) onCancel();
  };

  const sheetNode = (
    <div className="km-party-sheet-portal">
      <Sheet open={open} onClose={close} className="km-party-sheet km-dismiss-sheet" title={t('panel.partyDismissTitle', { name })}>
        {open && target && (
          <div className="km-dismiss-body" data-testid="party-dismiss-sheet" role="alertdialog" aria-label={t('panel.partyDismissTitle', { name })}>
            <div className="km-dismiss-lead">
              <span className="km-dismiss-icon" aria-hidden="true">
                <UiIcon name="graduate" size={20} />
              </span>
              <p>{t('panel.partyDismissBody', { name })}</p>
            </div>
            <div className="km-sub">{t('panel.partyDismissGearHeading')}</div>
            {gear.length > 0 ? (
              <ul className="km-dismiss-gear" aria-label={t('panel.partyDismissGearHeading')}>
                {gear.map((e) => (
                  <li key={e.slot} className="km-equip-row">
                    <span className="km-equip-slot">{e.slot}</span>
                    <b className="km-equip-name">{e.name}</b>
                    {e.bonuses.length > 0 && <span className="km-equip-bonus">{e.bonuses.join(' · ')}</span>}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="km-inline-msg km-dismiss-nogear">{t('panel.partyDismissNoGear')}</div>
            )}
            <div className="km-inline-msg km-inline-warn">{t('panel.partyDismissWarn')}</div>
            {error && (
              <div className="km-inline-msg is-err" role="alert">
                {error}
              </div>
            )}
            <div className="km-dismiss-actions">
              <button type="button" className="km-btn km-btn-ghost" disabled={busy} onClick={onCancel}>
                {t('panel.partyDismissCancel')}
              </button>
              <button type="button" className="km-btn km-btn-danger" disabled={busy} onClick={() => onConfirm(target.key)}>
                <UiIcon name="graduate" size={14} /> {busy ? t('panel.partyDismissing') : t('panel.partyDismissConfirm')}
              </button>
            </div>
          </div>
        )}
      </Sheet>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(sheetNode, document.body) : sheetNode;
}

function PartyPanel({ stateFiles, ctx, readOnly }: { stateFiles: Record<string, unknown>; ctx: CardContext; readOnly?: boolean }) {
  const t = useT();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [pendingJoin, setPendingJoin] = useState<string | null>(null);
  const [pendingLeave, setPendingLeave] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dismissKey, setDismissKey] = useState<string | null>(null);
  const [editingEquip, setEditingEquip] = useState<{ memberKey: string; slot: EquipSlot } | null>(null);
  const busyRef = useRef(false);
  const sheetOpenRef = useRef(false);

  const party = file(stateFiles, 'game/party.json');
  const ledger = file(stateFiles, 'game/ledger.json');
  const base = file(stateFiles, 'game/base.json');
  const baseName = typeof base.name === 'string' ? base.name.trim() : '';
  const reserveLabel = t('panel.reserveLabel', { base: baseName || t('panel.standby') });
  const rawMembers = obj(party.members);
  const allMembers = Object.entries(rawMembers).filter(([, v]) => isObj(v)) as Array<[string, Dict]>;
  const activeMembers: Array<[string, Dict]> = [];
  const reserveMembers: Array<[string, Dict]> = [];
  for (const entry of allMembers) {
    const role = str(entry[1].role).toLowerCase();
    if (role === 'narrator') continue;
    if (role === 'reserve') reserveMembers.push(entry);
    else activeMembers.push(entry);
  }
  activeMembers.sort((a, b) => {
    const ra = FIELD_ROLE_ORDER[str(a[1].role).toLowerCase()] ?? 1;
    const rb = FIELD_ROLE_ORDER[str(b[1].role).toLowerCase()] ?? 1;
    return ra - rb;
  });

  const combatMembers = activeMembers.filter(([, m]) => str(m.role).toLowerCase() !== 'support');
  const supportMembers = activeMembers.filter(([, m]) => str(m.role).toLowerCase() === 'support');
  const swappableActive = activeMembers.filter(([, m]) => str(m.role).toLowerCase() === 'active');
  const combatCount = combatMembers.length;
  const slotsFull = combatCount >= MAX_COMBATANTS;
  const hasJoinCandidates = reserveMembers.length > 0 || supportMembers.length > 0;
  const canEditEquip = !readOnly && Boolean(ctx.updateParty);
  const canManage = !readOnly && Boolean(ctx.updateParty) && (swappableActive.length > 0 || supportMembers.length > 0 || reserveMembers.length > 0);

  const memberByKey = new Map(allMembers);
  const editTarget = (() => {
    if (!canEditEquip || !editingEquip) return null;
    const rec = memberByKey.get(editingEquip.memberKey);
    if (!rec || str(rec.role).toLowerCase() === 'narrator') return null;
    const rawSlot = obj(rec.equip)[editingEquip.slot];
    if (isObj(rawSlot) && pick(rawSlot, 'name', 'label', 'item')) {
      return {
        memberKey: editingEquip.memberKey,
        memberName: memberDisplayName(editingEquip.memberKey, rec),
        slot: editingEquip.slot,
        item: rawSlot,
      };
    }
    const legacyName = str(rawSlot);
    if (legacyName) {
      return {
        memberKey: editingEquip.memberKey,
        memberName: memberDisplayName(editingEquip.memberKey, rec),
        slot: editingEquip.slot,
        item: { name: legacyName },
      };
    }
    return null;
  })();
  sheetOpenRef.current = sheetOpen || dismissKey !== null || editTarget !== null;
  useEffect(() => {
    if (pendingJoin) {
      const rec = memberByKey.get(pendingJoin);
      const role = rec ? str(rec.role).toLowerCase() : '';
      if (role !== 'reserve' && role !== 'support') setPendingJoin(null);
    }
    if (pendingLeave) {
      const rec = memberByKey.get(pendingLeave);
      const role = rec ? str(rec.role).toLowerCase() : '';
      if (role !== 'active') setPendingLeave(null);
    }
    // A teammate that left the bench (deployed, or already dismissed elsewhere) can no longer be dismissed here.
    if (dismissKey && !busyRef.current && !isDismissible(memberByKey.get(dismissKey))) setDismissKey(null);
    if (editingEquip && !busyRef.current && !editTarget) {
      setEditingEquip(null);
      setError(null);
    }
  });

  const displayNameOf = (k: string) => memberDisplayName(k, memberByKey.get(k));

  const runPartyAction = async (patch: PartyUpdatePatch): Promise<boolean> => {
    if (!ctx.updateParty || busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const memberName = displayNameOf(patch.member);
    try {
      const res = await ctx.updateParty(patch);
      if (patch.action === 'dismiss') {
        const gained = num(obj(res).gold_gained);
        ctx.toast(
          gained !== null && gained > 0
            ? t('panel.partyDismissedGoldToast', { name: memberName, gold: gained })
            : t('panel.partyDismissedToast', { name: memberName }),
        );
      } else if (patch.action === 'deploy') {
        ctx.toast(t('panel.partyDeployedToast', { name: displayNameOf(patch.member) }));
      } else if (patch.action === 'bench') {
        ctx.toast(t('panel.partyBenchedToast', { name: displayNameOf(patch.member) }));
      } else if (patch.action === 'equip_edit') {
        const resObj = obj(res);
        const savedName = pick(obj(resObj.equipped), 'name') || str(obj(patch.equip).name);
        const notice = pick(resObj, 'notice');
        const baseMsg = t('panel.equipEditedToast', { name: savedName });
        ctx.toast(notice ? `${baseMsg} (${notice})` : baseMsg);
      } else if (patch.action === 'swap' && patch.replace_member) {
        ctx.toast(
          t('panel.partySwappedToast', {
            join: displayNameOf(patch.member),
            leave: displayNameOf(patch.replace_member),
          }),
        );
      }
      return true;
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message.trim() : '';
      const msg = detail || t('panel.partyUpdateFailed');
      setError(msg);
      if (!sheetOpenRef.current) ctx.toast(msg);
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const openManageSheet = (opts?: { join?: string | null; leave?: string | null }) => {
    setError(null);
    setPendingJoin(opts?.join ?? null);
    setPendingLeave(opts?.leave ?? null);
    setSheetOpen(true);
  };

  const closeManageSheet = () => {
    setSheetOpen(false);
    setPendingJoin(null);
    setPendingLeave(null);
    setError(null);
  };

  const openDismiss = (k: string) => {
    if (busyRef.current) return;
    setSheetOpen(false);
    setPendingJoin(null);
    setPendingLeave(null);
    setError(null);
    setDismissKey(k);
  };

  const closeDismiss = () => {
    if (busyRef.current) return;
    setDismissKey(null);
    setError(null);
  };

  const confirmDismiss = (k: string) => {
    void runPartyAction({ action: 'dismiss', member: k }).then((ok) => {
      if (ok) setDismissKey(null);
    });
  };

  const openEquipEdit = (memberKey: string, slot: EquipSlot) => {
    if (busyRef.current) return;
    setError(null);
    setEditingEquip({ memberKey, slot });
  };

  const closeEquipEdit = () => {
    if (busyRef.current) return;
    setEditingEquip(null);
    setError(null);
  };

  const saveEquipEdit = (memberKey: string, slot: EquipSlot, equip: Record<string, unknown>) =>
    runPartyAction({ action: 'equip_edit', member: memberKey, slot, equip });

  const enemies = Object.entries(obj(party.enemies)).filter(([, v]) => isObj(v)) as Array<[string, Dict]>;
  const phase = trpgPhase(stateFiles);
  const inCamp = phase === 'camp';
  const inCombat = !inCamp && (phase === 'combat' || enemies.length > 0);
  // Entering combat (e.g. a live state.sync) withdraws an open, idle dismiss confirmation.
  useEffect(() => {
    if (inCombat && dismissKey && !busyRef.current) {
      setDismissKey(null);
      setError(null);
    }
  }, [inCombat, dismissKey]);
  const showEnemies = inCombat && enemies.length > 0;
  const showReserve = inCamp && reserveMembers.length > 0;
  const shared = itemEntries(party.inventory ?? party.bag ?? party.loot);
  const gold = num(obj(ledger.global).gold ?? party.gold);
  const combos = partyCombos(party);
  const gauge = comboGauge(party);

  // One-tap tactical inserts: in combat and writable only; never touches staged question picks.
  const tactical = inCombat && !readOnly;
  const insertTactic = (text: string) => {
    ctx.insertComposer(text);
    ctx.toast(t('panel.tacticInserted', { text }));
  };
  const combatKeys = new Set(combatMembers.map(([k]) => k));
  const canAct = (k: string, m: Dict): boolean => {
    if (!tactical || !combatKeys.has(k)) return false;
    const hp = num(m.hp);
    return hp === null || hp > 0;
  };

  const arena = obj(party.arena);
  const arenaName = pick(arena, 'name');
  const arenaUses = num(arena.uses) ?? 0;
  const showArena = showEnemies && !!arenaName && arenaUses > 0;
  const arenaEffectRaw = pick(arena, 'effect');
  const arenaEffectKey = ARENA_EFFECT_KEYS[arenaEffectRaw.toLowerCase()];
  const arenaEffect = (arenaEffectKey ? t(arenaEffectKey, { dmg: pick(arena, 'dmg') }) : arenaEffectRaw).trim();
  const arenaDc = num(arena.dc);

  const objective = obj(party.objective);
  const objTitle = pick(objective, 'title', 'name', 'label');
  const objDesc = pick(objective, 'desc', 'effect');
  const objSegmentsRaw = num(objective.segments);
  const objSegments = objSegmentsRaw !== null && objSegmentsRaw > 0 ? Math.floor(objSegmentsRaw) : null;
  const objProgress = Math.max(0, Math.floor(num(objective.progress) ?? 0));
  const objDc = num(objective.dc);
  const showObjective = showEnemies && !!objTitle;

  const inlineActions = (k: string, m: Dict): ReactNode => {
    if (!canManage || inCombat) return null;
    const role = str(m.role).toLowerCase();
    const disp = memberDisplayName(k, m);
    if (role === 'active') {
      return (
        <>
          {hasJoinCandidates && (
            <button
              type="button"
              className="km-btn km-btn-sm km-btn-ghost"
              disabled={busy}
              aria-label={`${t('panel.partyReplaceBtn')} ${disp}`}
              onClick={() => openManageSheet({ leave: k })}
            >
              <UiIcon name="swap" size={12} /> {t('panel.partyReplaceBtn')}
            </button>
          )}
          <button
            type="button"
            className="km-btn km-btn-sm km-btn-ghost"
            disabled={busy}
            aria-label={`${t('panel.partyBenchBtn')} ${disp}`}
            onClick={() => void runPartyAction({ action: 'bench', member: k, to_role: 'reserve' })}
          >
            <UiIcon name="arrow-down" size={12} /> {t('panel.partyBenchBtn')}
          </button>
        </>
      );
    }
    if (role === 'support') {
      return (
        <>
          <button
            type="button"
            className="km-btn km-btn-sm km-btn-ghost"
            disabled={busy}
            aria-label={`${t('panel.partyDeployBtn')} ${disp}`}
            onClick={() => {
              if (!slotsFull) void runPartyAction({ action: 'deploy', member: k });
              else openManageSheet({ join: swappableActive.length > 0 ? k : null });
            }}
          >
            <UiIcon name="arrow-up" size={12} /> {t('panel.partyDeployBtn')}
          </button>
          <button
            type="button"
            className="km-btn km-btn-sm km-btn-ghost"
            disabled={busy}
            aria-label={`${t('panel.partyBenchBtn')} ${disp}`}
            onClick={() => void runPartyAction({ action: 'bench', member: k, to_role: 'reserve' })}
          >
            <UiIcon name="arrow-down" size={12} /> {t('panel.partyBenchBtn')}
          </button>
          {isDismissible(m) && <DismissButton memberKey={k} rec={m} busy={busy} onDismiss={openDismiss} />}
        </>
      );
    }
    if (role === 'reserve') {
      return (
        <>
          <button
            type="button"
            className="km-btn km-btn-sm km-btn-ghost"
            disabled={busy}
            aria-label={`${t('panel.partyDeployBtn')} ${disp}`}
            onClick={() => {
              if (!slotsFull) void runPartyAction({ action: 'deploy', member: k });
              else openManageSheet({ join: swappableActive.length > 0 ? k : null });
            }}
          >
            <UiIcon name="arrow-up" size={12} /> {t('panel.partyDeployBtn')}
          </button>
          {isDismissible(m) && <DismissButton memberKey={k} rec={m} busy={busy} onDismiss={openDismiss} />}
        </>
      );
    }
    return null;
  };

  const canOpenShop = !readOnly && Boolean(ctx.openShop) && allMembers.length > 0;
  const headerBadge = canManage || canOpenShop ? (
    <div className="km-party-head-actions">
      {canOpenShop && (
        <button
          type="button"
          className="km-roster-edit-btn km-party-shop-btn"
          title={t('hud.shopBtnTitle')}
          onClick={() => ctx.openShop?.()}
        >
          <UiIcon name="store" size={13} /> {t('hud.shopBtn')}
        </button>
      )}
      {canManage && (
        <>
          <span className="kc-badge kc-badge-tag km-party-slots" aria-label={t('panel.partySlotsAria', { count: combatCount, max: MAX_COMBATANTS })}>
            {combatCount}/{MAX_COMBATANTS}
          </span>
          <button
            type="button"
            className="km-roster-edit-btn km-party-manage-btn"
            disabled={busy}
            onClick={() => openManageSheet()}
          >
            <UiIcon name="swap" size={13} /> {t('panel.partySwapBtn')}
          </button>
        </>
      )}
    </div>
  ) : undefined;

  return (
    <Panel
      title={
        <>
          <UiIcon name="swords" size={16} className="km-panel-title-icon" />
          <span>{t('panel.partyTitle')}</span>
        </>
      }
      badge={headerBadge}
      className="km-party"
    >
      {!activeMembers.length && !showEnemies && !showReserve && <Empty>{t('panel.noParty')}</Empty>}
      {activeMembers.length > 0 && (
        <ul className="km-list" aria-label={t('panel.activeMembersAria')}>
          {activeMembers.map(([k, m]) => (
            <Fighter
              key={k}
              name={k}
              rec={m}
              actions={inlineActions(k, m)}
              onTactic={canAct(k, m) ? insertTactic : undefined}
              onEditEquip={canEditEquip ? (slot) => openEquipEdit(k, slot) : undefined}
            />
          ))}
        </ul>
      )}
      {(showArena || showObjective) && (
        <div className="km-battlefield" role="group" aria-label={t('panel.battlefieldAria')}>
          {showArena && (
            <div className="km-bf-row km-bf-arena">
              <div className="km-bf-head">
                <span className="kc-badge kc-badge-mode km-bf-kind">
                  <UiIcon name="location" size={12} /> {t('panel.arenaLabel')}
                </span>
                <b className="km-bf-name">{arenaName}</b>
                {tactical && (
                  <TacticButton text={t('trpg.insert.arena', { name: arenaName })} className="km-btn km-btn-sm km-btn-ghost km-bf-btn" onInsert={insertTactic}>
                    <UiIcon name="plus" size={12} /> {t('panel.tacticUseBtn')}
                  </TacticButton>
                )}
              </div>
              <div className="km-bf-meta">
                {arenaEffect && <span className="km-bf-effect">{arenaEffect}</span>}
                {arenaDc !== null && <span className="kc-badge kc-badge-tag">{t('panel.dcLabel', { dc: arenaDc })}</span>}
                <span className="kc-badge kc-badge-warn">{t('panel.arenaUsesLeft', { uses: arenaUses })}</span>
              </div>
            </div>
          )}
          {showObjective && (
            <div className="km-bf-row km-bf-objective">
              <div className="km-bf-head">
                <span className="kc-badge kc-badge-primary km-bf-kind">
                  <UiIcon name="target" size={12} /> {t('panel.objectiveLabel')}
                </span>
                <b className="km-bf-name">{objTitle}</b>
                {tactical && (
                  <TacticButton text={t('trpg.insert.objective', { title: objTitle })} className="km-btn km-btn-sm km-btn-ghost km-bf-btn" onInsert={insertTactic}>
                    <UiIcon name="plus" size={12} /> {t('panel.tacticPushBtn')}
                  </TacticButton>
                )}
              </div>
              {(objDesc || objDc !== null || objSegments !== null) && (
                <div className="km-bf-meta">
                  {objDesc && <span className="km-bf-effect">{objDesc}</span>}
                  {objSegments !== null && (
                    <span className="kc-badge kc-badge-tag km-bf-progress-num">
                      {Math.min(objProgress, objSegments)}/{objSegments}
                    </span>
                  )}
                  {objDc !== null && <span className="kc-badge kc-badge-tag">{t('panel.dcLabel', { dc: objDc })}</span>}
                </div>
              )}
              {objSegments !== null && <ProgressBar value={Math.min(objProgress, objSegments)} max={objSegments} />}
            </div>
          )}
        </div>
      )}
      {showEnemies && (
        <>
          <div className="km-sub">{t('panel.enemies')}</div>
          <ul className="km-list" aria-label={t('panel.enemies')}>
            {enemies.map(([k, e]) => (
              <Fighter key={k} name={k} rec={e} enemy nameOf={displayNameOf} />
            ))}
          </ul>
        </>
      )}
      {showReserve && (
        <>
          <div className="km-sub">{reserveLabel}</div>
          <ul className="km-list" aria-label={reserveLabel}>
            {reserveMembers.map(([k, m]) => (
              <Fighter
                key={k}
                name={k}
                rec={m}
                actions={inlineActions(k, m)}
                onEditEquip={canEditEquip ? (slot) => openEquipEdit(k, slot) : undefined}
              />
            ))}
          </ul>
        </>
      )}
      {combos.length > 0 && (
        <>
          <div className="km-sub">
            {t('panel.combos')}{' '}
            <span className="km-combo-gauge" aria-label={t('hud.comboGaugeAria', { value: gauge.value, max: gauge.max })}>
              {'▰'.repeat(gauge.value) + '▱'.repeat(gauge.max - gauge.value)} {gauge.value}/{gauge.max}
            </span>
          </div>
          <ul className="km-list" aria-label={t('panel.combos')}>
            {combos.map((c, i) => {
              const typeLabel = SKILL_TYPE_KEYS[c.type] ? t(SKILL_TYPE_KEYS[c.type]) : c.type;
              return (
                <li key={`${c.name}#${i}`} className="km-combo-row" title={c.fx}>
                  {tactical && c.state === 'ready' ? (
                    <TacticButton text={t('trpg.insert.combo', { combo: c.name })} className="km-tactic-combo" onInsert={insertTactic}>
                      <UiIcon name="spark" size={11} />
                      <b>{c.name}</b>
                    </TacticButton>
                  ) : (
                    <b>{c.name}</b>
                  )}
                  <span>· {c.members.join('×')}</span>
                  <span>· {t('panel.comboCost', { cost: c.cost })}</span>
                  {typeLabel && <span className="kc-badge kc-badge-tag">{typeLabel}</span>}
                  {c.tail && <span>· {c.tail}</span>}
                  {c.state === 'ready' && <span className="kc-badge kc-badge-primary">{t('panel.comboReady')}</span>}
                  {c.state === 'need' && <span className="kc-badge kc-badge-tag">{t('panel.comboNeed', { cost: c.cost })}</span>}
                  {c.state === 'missing' && <span className="kc-badge kc-badge-warn">{t('panel.comboMissing', { names: c.missing.join(' · ') })}</span>}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {(shared.length > 0 || gold !== null) && (
        <div className="kc-chips">
          <span className="kc-chip-k km-chip-ico">
            <UiIcon name="bag" size={13} />
            <span>{t('panel.sharedBag')}</span>
          </span>
          {gold !== null && (
            <span className="kc-badge kc-badge-warn km-gold-badge" data-testid="party-gold-badge">
              <UiIcon name="coins" size={12} />
              <span>{gold}</span>
            </span>
          )}
          {shared.map((x, i) =>
            tactical && x.consumable ? (
              <TacticButton key={`${x.label}#${i}`} text={t('trpg.insert.item', { item: x.name })} className="kc-badge kc-badge-tag km-tactic-item" onInsert={insertTactic}>
                <UiIcon name="plus" size={11} /> {x.label}
              </TacticButton>
            ) : (
              <span key={`${x.label}#${i}`} className="kc-badge kc-badge-tag">
                {x.label}
              </span>
            ),
          )}
        </div>
      )}
      {canManage && (
        <PartySwapSheet
          open={sheetOpen}
          onClose={closeManageSheet}
          combatMembers={combatMembers}
          supportMembers={supportMembers}
          reserveMembers={reserveMembers}
          combatCount={combatCount}
          maxCombatants={MAX_COMBATANTS}
          reserveLabel={reserveLabel}
          inCombat={inCombat}
          pendingJoin={pendingJoin}
          pendingLeave={pendingLeave}
          setPendingJoin={setPendingJoin}
          setPendingLeave={setPendingLeave}
          busy={busy}
          error={error}
          displayNameOf={displayNameOf}
          onAction={runPartyAction}
          onDismiss={openDismiss}
        />
      )}
      {canManage && (
        <PartyDismissSheet
          target={dismissKey && memberByKey.get(dismissKey) ? { key: dismissKey, rec: memberByKey.get(dismissKey)! } : null}
          busy={busy}
          error={dismissKey ? error : null}
          onCancel={closeDismiss}
          onConfirm={confirmDismiss}
        />
      )}
      {canEditEquip && (
        <EquipEditSheet
          target={editTarget}
          peers={
            editTarget
              ? allMembers
                  .filter(([k, m]) => k !== editTarget.memberKey && str(m.role).toLowerCase() !== 'narrator')
                  .map(([k, m]) => ({ key: k, name: memberDisplayName(k, m) }))
              : []
          }
          busy={busy}
          error={editingEquip ? error : null}
          onClose={closeEquipEdit}
          onSave={saveEquipEdit}
        />
      )}
    </Panel>
  );
}

/* ------------------------------ dex ------------------------------ */

function DexPanel({ stateFiles, modePrefs, ctx }: { stateFiles: Record<string, unknown>; modePrefs: Record<string, unknown>; ctx: CardContext }) {
  const t = useT();
  const pk = file(stateFiles, 'game/pokemon.json');
  const version = resolveGameVersion(modePrefs, stateFiles);
  const pinned = modePrefs && Object.prototype.hasOwnProperty.call(modePrefs, 'pinned_context') ? str(modePrefs.pinned_context) : pick(pk, 'pinned_context', 'pinned');
  const pinnedId = pick(pk, 'pinned_species_id');
  const history = (arr(pk.history).filter(isObj) as Dict[]).filter((h) => !h.version || String(h.version).toLowerCase() === version);
  const nameOf = (h: Dict) => pick(obj(h.name), 'zh') || pick(h, 'name_zh', 'name');
  const pinnedCard = pinned || pinnedId ? [...history].reverse().find((h) => (pinnedId && pick(h, 'species_id') === pinnedId) || (pinned && nameOf(h) === pinned)) : undefined;
  const recentQueries = strList(pk.recent_queries).slice(-6).reverse();
  return (
    <Panel
      title={
        <>
          <ModeIcon mode="pokemon_assistant" size={16} className="km-panel-title-icon" />
          <span>{t('panel.dexTitle')}</span>
        </>
      }
      badge={<span className={`kc-badge kc-ver kc-ver-${version}`}>{VERSION_LABELS[version]}</span>}
      className={`km-dex kc-pkmn kc-pkmn-${version}`}
    >
      {pinned || pinnedCard ? (
        <div className="km-dex-pinned">
          <div className="km-dex-name">
            <span className="km-k km-k-ico">
              <UiIcon name="pin" size={13} />
              <span>{t('panel.pinned')}</span>
            </span>
            <b>{pinnedCard ? nameOf(pinnedCard) : pinned}</b>
            {pinnedCard && strList(pinnedCard.types).map((tp) => <TypeBadge key={tp} t={tp} />)}
          </div>
          {pinnedCard ? <MatchupRows m={matchupOf(pinnedCard.matchup)} foldResist={false} /> : <Empty>{t('panel.queryOnceMatchup')}</Empty>}
        </div>
      ) : (
        <Empty>{t('panel.noPinnedPkmn')}</Empty>
      )}
      {history.length > 0 && (
        <>
          <div className="km-sub">{t('panel.recentQueries')}</div>
          <ul className="km-list km-dex-hist">
            {[...history]
              .reverse()
              .slice(0, 8)
              .map((h, i) => (
                <li key={i}>
                  <button type="button" className="km-dex-hist-btn" onClick={() => ctx.openFullscreen(<PokemonDex data={h} ctx={ctx} />)}>
                    <b>{nameOf(h)}</b>
                    {strList(h.types).map((tp) => (
                      <TypeBadge key={tp} t={tp} />
                    ))}
                    <span aria-hidden>›</span>
                  </button>
                </li>
              ))}
          </ul>
        </>
      )}
      {!history.length && recentQueries.length > 0 && (
        <div className="kc-chips">
          <span className="kc-chip-k">{t('panel.recentQueries')}</span>
          {recentQueries.map((q) => (
            <button key={q} type="button" className="kc-gloss" onClick={() => ctx.insertComposer(q)}>
              {q}
            </button>
          ))}
        </div>
      )}
    </Panel>
  );
}

/* ------------------------------ lesson ------------------------------ */

function LessonPanel({ stateFiles, ctx }: { stateFiles: Record<string, unknown>; ctx: CardContext }) {
  const t = useT();
  const l = file(stateFiles, 'game/lesson.json');
  const segs = arr(l.segments);
  const idx = Math.max(0, Math.floor(num(l.segment_index) ?? 0));
  const book = pick(l, 'book');
  const no = pick(l, 'lesson');
  const title = pick(l, 'title');
  const head = [book, no ? (/^\d+$/.test(no) ? t('hud.lessonNo', { no }) : no) : ''].filter(Boolean).join(' ');
  return (
    <>
      <Panel
        title={
          <>
            <UiIcon name="book" size={16} className="km-panel-title-icon" />
            <span>{head || t('panel.lessonOutlineFallback')}</span>
          </>
        }
        badge={segs.length ? <span className="kc-badge kc-badge-mode">{Math.min(idx + 1, segs.length)}/{segs.length}</span> : undefined}
        className="km-lesson"
      >
        {title && <div className="km-lesson-title">《{title}》</div>}
        {segs.length > 0 && <ProgressBar value={Math.min(idx + 1, segs.length)} max={segs.length} />}
        {!segs.length && <Empty>{t('panel.noLessonLoaded')}</Empty>}
        <ol className="km-outline">
          {segs.map((s, i) => {
            const so = obj(s);
            const label = pick(so, 'title', 'scene', 'name') || (pick(so, 'kind') === 'vocab' ? t('panel.vocab') : pick(so, 'id')) || t('panel.segmentN', { n: i + 1 });
            const state = i < idx ? 'is-done' : i === idx ? 'is-cur' : '';
            return (
              <li key={i} className={state}>
                <span className="km-outline-dot" aria-hidden>
                  {i < idx ? '✓' : i + 1}
                </span>
                <span>{label}</span>
              </li>
            );
          })}
        </ol>
      </Panel>
      {mistakeItems(stateFiles).length > 0 && <MistakesPanel stateFiles={stateFiles} ctx={ctx} />}
    </>
  );
}

/* ------------------------------ travel ------------------------------ */

function TravelPanel({ stateFiles }: { stateFiles: Record<string, unknown> }) {
  const t = useT();
  const tr = file(stateFiles, 'game/travel.json');
  const dietary = strList(tr.dietary);
  const order = arr(tr.order ?? tr.orders ?? tr.items)
    .map((o) => (isObj(o) ? { name: pick(o, 'name_zh', 'name_local', 'name'), local: pick(o, 'name_local'), qty: num(o.qty) ?? 1, done: o.done === true || o.checked === true } : { name: str(o), local: '', qty: 1, done: false }))
    .filter((o) => o.name);
  const [checked, setChecked] = useState<Record<number, boolean>>({});
  return (
    <Panel
      title={
        <>
          <ModeIcon mode="travel_companion" size={16} className="km-panel-title-icon" />
          <span>{pick(tr, 'city') || t('panel.travelFallback')}</span>
        </>
      }
      className="km-travel"
    >
      {dietary.length > 0 && (
        <div className="kc-chips">
          <span className="kc-chip-k km-chip-ico">
            <UiIcon name="shield" size={13} />
            <span>{t('panel.dietary')}</span>
          </span>
          {dietary.map((d) => (
            <span key={d} className="kc-badge kc-badge-warn">
              {d}
            </span>
          ))}
        </div>
      )}
      <div className="km-sub">{t('panel.currentOrder')}</div>
      {!order.length && <Empty>{t('panel.noDishes')}</Empty>}
      <ul className="km-list km-order">
        {order.map((o, i) => {
          const on = checked[i] ?? o.done;
          return (
            <li key={i}>
              <label className={'km-order-row' + (on ? ' is-on' : '')}>
                <input type="checkbox" checked={on} onChange={() => setChecked((c) => ({ ...c, [i]: !on }))} />
                <b>{o.name}</b>
                {o.local && o.local !== o.name && (
                  <span className="km-order-local" lang="ja">
                    {o.local}
                  </span>
                )}
                <span className="km-order-qty">×{o.qty}</span>
              </label>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

class PanelBoundary extends Component<{ children?: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override render(): ReactNode {
    return this.state.failed ? <Empty>{tGlobal('panel.boundaryFallback')}</Empty> : this.props.children;
  }
}

/** Mode inspector panels (desktop right column / mobile half-sheet body). Unknown or `memory` → null. */
export function ModePanel(props: ModePanelProps) {
  return (
    <PanelBoundary key={`${props.panel}:${props.ctx.sessionId}`}>
      <ModePanelInner {...props} />
    </PanelBoundary>
  );
}

function ModePanelInner({ panel, stateFiles, modePrefs, modeDefaults, ctx, readOnly }: ModePanelProps) {
  const sf = stateFiles ?? {};
  const prefs = modePrefs ?? {};
  let content: ReactNode = null;
  switch (panel) {
    case 'mistakes':
      content = <MistakesPanel stateFiles={sf} ctx={ctx} />;
      break;
    case 'roster':
      content = <RosterPanel stateFiles={sf} modePrefs={prefs} modeDefaults={modeDefaults} ctx={ctx} readOnly={readOnly} />;
      break;
    case 'party':
      content = <PartyPanel stateFiles={sf} ctx={ctx} readOnly={readOnly} />;
      break;
    case 'dex':
      content = <DexPanel stateFiles={sf} modePrefs={prefs} ctx={ctx} />;
      break;
    case 'lesson':
      content = <LessonPanel stateFiles={sf} ctx={ctx} />;
      break;
    case 'travel':
      content = <TravelPanel stateFiles={sf} />;
      break;
    default:
      return null;
  }
  return (
    <>
      {content}
      {ctx.sessionId && (
        <HouseRulesSection
          sessionId={ctx.sessionId}
          stateFiles={sf}
          modeId={ctx.modeId}
          readOnly={readOnly}
          embedded
        />
      )}
    </>
  );
}
