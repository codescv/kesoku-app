import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { ModeId, RuleRecord } from '@kesoku/protocol';
import { UiIcon, useLocale, useT } from '@kesoku/ui';
import { kesoku } from '../../lib/client';
import { resolveLimit } from '../../lib/engineConfig';
import { actions, useStore } from '../../lib/store';
import {
  extractAvailableScopes,
  extractTombstoneConflict,
  formatScopeLabel,
  getVisibleScopeKeys,
  isImeEvent,
  isRuleScopeVisible,
  parseHouseRules,
  utf8ByteLength,
  type TombstoneConflict,
} from './rulesModel';
import './rules.css';

export interface HouseRulesModalProps {
  open: boolean;
  sessionId: string | null;
  modeId?: ModeId | null;
  focusRuleId?: string;
  readOnly?: boolean;
  /** Optional override for streaming state; defaults to live store preview state. */
  isStreaming?: boolean;
  onClose: () => void;
}

const EMPTY_FILES: Record<string, unknown> = {};

/**
 * Session Rules modal (desktop) / bottom sheet (mobile).
 * Supports adding, inline editing with IME-safe 600 B UTF-8 byte counter, scope selection,
 * pinning, 2-step inline retire with reason, collapsible retired archive with 1-click restore,
 * unopened-session hydration (`openSession(..., { keepUi: true })`), and tombstone conflict
 * recovery (`RULE_TOMBSTONE_CONFLICT` → `force_revive`).
 */
export function HouseRulesModal({
  open,
  sessionId,
  modeId,
  focusRuleId,
  readOnly = false,
  isStreaming: isStreamingProp,
  onClose,
}: HouseRulesModalProps) {
  const tr = useT();
  const locale = useLocale();
  const titleId = useId();
  const rawStateFiles = useStore((s) => (sessionId ? s.stateFiles[sessionId] : undefined));
  const stateFiles = rawStateFiles ?? EMPTY_FILES;
  const currentSessionId = useStore((s) => s.currentSessionId);
  const sessionTitle = useStore((s) => (sessionId ? s.sessions[sessionId]?.title?.trim() || '' : ''));
  const storeStreaming = useStore((s) => Boolean(sessionId && s.previews[sessionId] && !s.previews[sessionId]?.interrupted));
  const isStreaming = isStreamingProp ?? storeStreaming;

  const { active, retired } = useMemo(() => parseHouseRules(stateFiles), [stateFiles]);
  const visibleScopes = useMemo(() => getVisibleScopeKeys(stateFiles, modeId), [stateFiles, modeId]);
  const addScopes = useMemo(() => extractAvailableScopes(stateFiles, modeId), [stateFiles, modeId]);
  const visibleActiveCount = useMemo(
    () => active.filter((r) => isRuleScopeVisible(r, visibleScopes)).length,
    [active, visibleScopes],
  );

  // Add form state
  const [addText, setAddText] = useState('');
  const [addScope, setAddScope] = useState('global');
  const [addConflict, setAddConflict] = useState<TombstoneConflict | null>(null);

  // Inline edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [editScope, setEditScope] = useState('global');
  const [editConflict, setEditConflict] = useState<TombstoneConflict | null>(null);

  // 2-step inline retire state
  const [retiringId, setRetiringId] = useState<string | null>(null);
  const [retireReason, setRetireReason] = useState('');

  // Retired archive & notices
  const [showRetired, setShowRetired] = useState(false);
  const [similarNotice, setSimilarNotice] = useState<{ id: string; text: string } | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [hydrating, setHydrating] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  const sessionIdRef = useRef<string | null>(sessionId);
  sessionIdRef.current = sessionId;
  const openRef = useRef(open);
  openRef.current = open;
  const mountedRef = useRef(true);
  const activeRpcRef = useRef<{ sid: string; token: number } | null>(null);
  const rpcSeqRef = useRef(0);
  const hydrateSeqRef = useRef(0);
  const backdropDownRef = useRef(false);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeRpcRef.current = null;
      rpcSeqRef.current += 1;
    };
  }, []);

  const triggerHydrate = useCallback((reqSessionId: string) => {
    const seq = ++hydrateSeqRef.current;
    setHydrating(true);
    setLoadFailed(false);
    void kesoku.openSession(reqSessionId, { keepUi: true }).then(
      () => {
        if (hydrateSeqRef.current !== seq || sessionIdRef.current !== reqSessionId) return;
        setHydrating(false);
      },
      () => {
        if (hydrateSeqRef.current !== seq || sessionIdRef.current !== reqSessionId) return;
        setHydrating(false);
        setLoadFailed(true);
      },
    );
  }, []);

  // Hydrate unopened sessions on demand without disturbing currentSessionId / screen / drawer.
  useEffect(() => {
    hydrateSeqRef.current += 1;
    if (!open || !sessionId) {
      setHydrating(false);
      setLoadFailed(false);
      return;
    }
    if (useStore.getState().stateFiles[sessionId] === undefined) {
      triggerHydrate(sessionId);
    } else {
      setHydrating(false);
      setLoadFailed(false);
    }
    return () => {
      hydrateSeqRef.current += 1;
    };
  }, [open, sessionId, triggerHydrate]);

  const showLoading = hydrating && rawStateFiles === undefined;
  const showLoadError = loadFailed && rawStateFiles === undefined;

  // Always reset all draft, scope, busy, and transient state when the target session changes.
  useEffect(() => {
    activeRpcRef.current = null;
    rpcSeqRef.current += 1;
    setAddText('');
    setAddScope('global');
    setAddConflict(null);
    setEditingId(null);
    setEditText('');
    setEditScope('global');
    setEditConflict(null);
    setRetiringId(null);
    setRetireReason('');
    setShowRetired(false);
    setSimilarNotice(null);
    setErrorText(null);
    setBusyKey(null);
    setHighlightedId(null);
  }, [sessionId]);

  // Reset transient modal state on open or focus change (preserve activeRpcRef/busyKey across open toggles for the same session).
  useEffect(() => {
    if (!open) return;
    setEditingId(null);
    setEditText('');
    setEditScope('global');
    setEditConflict(null);
    setRetiringId(null);
    setRetireReason('');
    setAddConflict(null);
    setSimilarNotice(null);
    setErrorText(null);
    setShowRetired(false);
    setHighlightedId(focusRuleId ?? null);
  }, [open, focusRuleId]);

  // Clamp addScope whenever available scopes change (e.g. a game stops while modal is open).
  const effectiveAddScope = addScopes.includes(addScope) ? addScope : 'global';
  useEffect(() => {
    if (addScope !== effectiveAddScope) {
      setAddScope(effectiveAddScope);
    }
  }, [addScope, effectiveAddScope]);

  // Scroll focused rule card into view when opened via a preview item.
  useEffect(() => {
    if (!open || !focusRuleId) return;
    const el = cardRefs.current[focusRuleId];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    const timer = setTimeout(() => setHighlightedId((cur) => (cur === focusRuleId ? null : cur)), 1800);
    return () => clearTimeout(timer);
  }, [open, focusRuleId]);

  // Auto-focus inline edit textarea when entering edit mode.
  useEffect(() => {
    if (editingId) {
      editTextareaRef.current?.focus();
    }
  }, [editingId]);

  // Escape key layering: inline edit -> inline retire -> close modal.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isImeEvent(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (editingId !== null) {
        setEditingId(null);
        setEditConflict(null);
        return;
      }
      if (retiringId !== null) {
        setRetiringId(null);
        setRetireReason('');
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, editingId, retiringId, onClose]);

  const handleBackdropDown = (e: ReactPointerEvent<HTMLDivElement> | ReactMouseEvent<HTMLDivElement>) => {
    backdropDownRef.current = e.target === e.currentTarget;
  };

  const handleBackdropClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const shouldClose = e.target === e.currentTarget && backdropDownRef.current;
    backdropDownRef.current = false;
    if (shouldClose) onClose();
  };

  const engineConfig = useStore((s) => s.engineConfig);
  const ruleTextMaxBytes = resolveLimit(engineConfig, 'RULE_TEXT_MAX_BYTES');
  const ruleTextWarnBytes = Math.floor(ruleTextMaxBytes * 0.8);
  const ruleReasonMaxChars = resolveLimit(engineConfig, 'RULE_REASON_MAX_CHARS');

  const addTrimmed = addText.trim();
  const addBytes = utf8ByteLength(addTrimmed);
  const addOver = addBytes > ruleTextMaxBytes;
  const addWarn = !addOver && addBytes >= ruleTextWarnBytes;

  const editTrimmed = editText.trim();
  const editBytes = utf8ByteLength(editTrimmed);
  const editOver = editBytes > ruleTextMaxBytes;
  const editWarn = !editOver && editBytes >= ruleTextWarnBytes;

  // Synchronous ref lock prevents same-frame double-submit before React commits disabled button state.
  const beginMutation = useCallback(
    (reqSessionId: string | null, key: string): number | null => {
      if (!openRef.current || !reqSessionId || readOnly) return null;
      if (activeRpcRef.current && activeRpcRef.current.sid === reqSessionId) return null;
      const token = ++rpcSeqRef.current;
      activeRpcRef.current = { sid: reqSessionId, token };
      setBusyKey(key);
      setErrorText(null);
      return token;
    },
    [readOnly],
  );

  const isCurrentMutation = (reqSessionId: string, token: number): boolean =>
    mountedRef.current &&
    sessionIdRef.current === reqSessionId &&
    activeRpcRef.current?.token === token;

  const endMutation = (reqSessionId: string, token: number): void => {
    if (activeRpcRef.current?.token === token) {
      activeRpcRef.current = null;
      if (mountedRef.current && sessionIdRef.current === reqSessionId) {
        setBusyKey(null);
      }
    }
  };

  const submitAdd = useCallback(
    async (forceRevive = false) => {
      const reqSessionId = sessionId;
      if (!openRef.current || !reqSessionId || readOnly) return;
      if (activeRpcRef.current && activeRpcRef.current.sid === reqSessionId) return;
      const text = addText.trim();
      const bytes = utf8ByteLength(text);
      if (!text || bytes > ruleTextMaxBytes) return;
      const targetScope = addScopes.includes(addScope) ? addScope : 'global';
      const token = beginMutation(reqSessionId, 'add');
      if (token === null) return;
      setAddConflict(null);
      try {
        const res = await kesoku.rulesUpdate({
          session_id: reqSessionId,
          action: 'add',
          text,
          scope: targetScope,
          ...(forceRevive ? { force_revive: true } : {}),
        });
        if (!isCurrentMutation(reqSessionId, token)) return;
        setAddText('');
        setAddScope('global');
        setAddConflict(null);
        if (res.similar_tombstone) {
          setSimilarNotice(res.similar_tombstone);
        }
        if (res.revived) {
          actions.toast(tr('rules.revivedToast', { id: res.rule.id }));
        } else if (res.duplicate) {
          actions.toast(tr('rules.duplicateToast', { id: res.rule.id }));
        } else {
          actions.toast(tr('rules.addedToast', { id: res.rule.id }));
        }
      } catch (err) {
        if (!isCurrentMutation(reqSessionId, token)) return;
        if ((err as { code?: unknown } | null)?.code === 'RULES_UPDATE_IN_FLIGHT') return;
        const conflict = extractTombstoneConflict(err);
        if (conflict) {
          setAddConflict(conflict);
        } else {
          const msg = err instanceof Error && err.message ? err.message : tr('rules.opFailed');
          setErrorText(msg);
          actions.toast(tr('rules.opFailed'), 'error');
        }
      } finally {
        endMutation(reqSessionId, token);
      }
    },
    [sessionId, readOnly, addText, addScope, addScopes, ruleTextMaxBytes, beginMutation, tr],
  );

  const startEdit = (rule: RuleRecord) => {
    if (readOnly || busyKey || activeRpcRef.current) return;
    setRetiringId(null);
    setRetireReason('');
    setEditConflict(null);
    setErrorText(null);
    setEditingId(rule.id);
    setEditText(rule.text);
    setEditScope((rule.scope || 'global').trim() || 'global');
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditConflict(null);
  };

  const submitEdit = useCallback(
    async (rule: RuleRecord, forceRevive = false) => {
      const reqSessionId = sessionId;
      if (!openRef.current || !reqSessionId || readOnly) return;
      if (activeRpcRef.current && activeRpcRef.current.sid === reqSessionId) return;
      const text = editText.trim();
      const bytes = utf8ByteLength(text);
      const origScope = (rule.scope || 'global').trim() || 'global';
      const editChoices = addScopes.includes(origScope) ? addScopes : [...addScopes, origScope];
      const nextScope = editChoices.includes(editScope) ? editScope : origScope;
      const scopeChanged = nextScope !== origScope;
      const dirty = text !== rule.text.trim() || scopeChanged;
      if (!text || bytes > ruleTextMaxBytes || (!dirty && !forceRevive)) return;
      const token = beginMutation(reqSessionId, `edit:${rule.id}`);
      if (token === null) return;
      setEditConflict(null);
      try {
        const res = await kesoku.rulesUpdate({
          session_id: reqSessionId,
          action: 'update',
          rule_id: rule.id,
          text,
          ...(scopeChanged ? { scope: nextScope } : {}),
          ...(forceRevive ? { force_revive: true } : {}),
        });
        if (!isCurrentMutation(reqSessionId, token)) return;
        setEditingId(null);
        setEditConflict(null);
        if (res.similar_tombstone) {
          setSimilarNotice(res.similar_tombstone);
        }
        actions.toast(res.revived ? tr('rules.revivedToast', { id: res.rule.id }) : tr('rules.updatedToast', { id: res.rule.id }));
      } catch (err) {
        if (!isCurrentMutation(reqSessionId, token)) return;
        if ((err as { code?: unknown } | null)?.code === 'RULES_UPDATE_IN_FLIGHT') return;
        const conflict = extractTombstoneConflict(err);
        if (conflict) {
          setEditConflict(conflict);
        } else {
          const msg = err instanceof Error && err.message ? err.message : tr('rules.opFailed');
          setErrorText(msg);
          actions.toast(tr('rules.opFailed'), 'error');
        }
      } finally {
        endMutation(reqSessionId, token);
      }
    },
    [sessionId, readOnly, editText, editScope, addScopes, ruleTextMaxBytes, beginMutation, tr],
  );

  const togglePin = useCallback(
    async (rule: RuleRecord) => {
      const reqSessionId = sessionId;
      const token = beginMutation(reqSessionId, `pin:${rule.id}`);
      if (token === null || !reqSessionId) return;
      const nextPinned = !rule.pinned;
      try {
        await kesoku.rulesUpdate({
          session_id: reqSessionId,
          action: 'pin',
          rule_id: rule.id,
          pinned: nextPinned,
        });
        if (!isCurrentMutation(reqSessionId, token)) return;
        actions.toast(tr(nextPinned ? 'rules.pinnedToast' : 'rules.unpinnedToast', { id: rule.id }));
      } catch (err) {
        if (!isCurrentMutation(reqSessionId, token)) return;
        if ((err as { code?: unknown } | null)?.code === 'RULES_UPDATE_IN_FLIGHT') return;
        const msg = err instanceof Error && err.message ? err.message : tr('rules.opFailed');
        setErrorText(msg);
        actions.toast(tr('rules.opFailed'), 'error');
      } finally {
        endMutation(reqSessionId, token);
      }
    },
    [sessionId, beginMutation, tr],
  );

  const confirmRetire = useCallback(
    async (rule: RuleRecord) => {
      const reqSessionId = sessionId;
      const token = beginMutation(reqSessionId, `retire:${rule.id}`);
      if (token === null || !reqSessionId) return;
      const reason = retireReason.trim();
      try {
        await kesoku.rulesUpdate({
          session_id: reqSessionId,
          action: 'retire',
          rule_id: rule.id,
          ...(reason ? { reason } : {}),
        });
        if (!isCurrentMutation(reqSessionId, token)) return;
        setRetiringId(null);
        setRetireReason('');
        if (editingId === rule.id) {
          setEditingId(null);
          setEditConflict(null);
        }
        actions.toast(tr('rules.retiredToast', { id: rule.id }));
      } catch (err) {
        if (!isCurrentMutation(reqSessionId, token)) return;
        if ((err as { code?: unknown } | null)?.code === 'RULES_UPDATE_IN_FLIGHT') return;
        const msg = err instanceof Error && err.message ? err.message : tr('rules.opFailed');
        setErrorText(msg);
        actions.toast(tr('rules.opFailed'), 'error');
      } finally {
        endMutation(reqSessionId, token);
      }
    },
    [sessionId, beginMutation, retireReason, editingId, tr],
  );

  const reviveRule = useCallback(
    async (rule: RuleRecord) => {
      const reqSessionId = sessionId;
      const token = beginMutation(reqSessionId, `revive:${rule.id}`);
      if (token === null || !reqSessionId) return;
      try {
        const res = await kesoku.rulesUpdate({
          session_id: reqSessionId,
          action: 'revive',
          rule_id: rule.id,
        });
        if (!isCurrentMutation(reqSessionId, token)) return;
        actions.toast(tr('rules.revivedToast', { id: res.rule.id }));
      } catch (err) {
        if (!isCurrentMutation(reqSessionId, token)) return;
        if ((err as { code?: unknown } | null)?.code === 'RULES_UPDATE_IN_FLIGHT') return;
        const msg = err instanceof Error && err.message ? err.message : tr('rules.opFailed');
        setErrorText(msg);
        actions.toast(tr('rules.opFailed'), 'error');
      } finally {
        endMutation(reqSessionId, token);
      }
    },
    [sessionId, beginMutation, tr],
  );

  if (!open || !sessionId) return null;

  const byteCounterLabel = (bytes: number, over: boolean) =>
    over
      ? tr('rules.bytesOver', { bytes, max: ruleTextMaxBytes })
      : tr('rules.bytesCount', { bytes, max: ruleTextMaxBytes });

  const renderAddKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !isImeEvent(e)) {
      e.preventDefault();
      void submitAdd(false);
    }
  };

  const renderEditKeyDown = (rule: RuleRecord) => (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !isImeEvent(e)) {
      e.preventDefault();
      void submitEdit(rule, false);
    }
  };

  const modalNode = (
    <div
      className="kr-backdrop"
      data-testid="house-rules-backdrop"
      onPointerDown={handleBackdropDown}
      onMouseDown={handleBackdropDown}
      onClick={handleBackdropClick}
    >
      <div
        className="kr-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="house-rules-modal"
      >
        <header className="kr-head">
          <div className="kr-head-left">
            <UiIcon name="scroll" size={20} />
            <h2 id={titleId} className="kr-head-title">
              {tr('rules.title')}
            </h2>
            {sessionId !== currentSessionId && sessionTitle && (
              <span className="k-pill k-pill-sm k-pill-neutral kr-session-pill" data-testid="house-rules-session-pill">
                {sessionTitle}
              </span>
            )}
            {!showLoading && !showLoadError && (
              <span className="kr-sec-cnt" data-testid="house-rules-active-count">
                {tr('rules.activeCount', { count: visibleActiveCount })}
              </span>
            )}
          </div>
          <button
            type="button"
            className="kr-close-btn"
            data-testid="house-rules-close"
            aria-label={tr('common.close')}
            onClick={onClose}
          >
            <UiIcon name="close" size={18} />
          </button>
        </header>

        <div className="kr-scroll">
          <p className="kr-hint">{readOnly ? tr('rules.readOnlyHint') : tr('rules.hint')}</p>

          {isStreaming && !readOnly && (
            <div className="kr-notice kr-notice-info" role="status" data-testid="house-rules-streaming-note">
              <UiIcon name="clock" size={16} />
              <span className="kr-notice-body">{tr('rules.streamingNote')}</span>
            </div>
          )}

          {similarNotice && (
            <div className="kr-notice kr-notice-warn" role="status" data-testid="house-rules-similar-notice">
              <UiIcon name="alert" size={16} />
              <span className="kr-notice-body">
                {tr('rules.similarNotice', { id: similarNotice.id, text: similarNotice.text })}
              </span>
              <button
                type="button"
                className="kr-notice-dismiss"
                aria-label={tr('common.close')}
                onClick={() => setSimilarNotice(null)}
              >
                <UiIcon name="close" size={14} />
              </button>
            </div>
          )}

          {showLoadError && (
            <div className="kr-notice kr-notice-warn" role="alert" data-testid="house-rules-error">
              <UiIcon name="alert" size={16} />
              <span className="kr-notice-body">{tr('rules.loadFailed')}</span>
              <button
                type="button"
                className="k-btn k-btn-sm k-btn-ghost"
                data-testid="house-rules-retry"
                onClick={() => triggerHydrate(sessionId)}
              >
                {tr('common.retry')}
              </button>
            </div>
          )}

          {!showLoadError && errorText && (
            <div className="kr-notice kr-notice-warn" role="alert" data-testid="house-rules-error">
              <UiIcon name="alert" size={16} />
              <span className="kr-notice-body">{errorText}</span>
              <button
                type="button"
                className="kr-notice-dismiss"
                aria-label={tr('common.close')}
                onClick={() => setErrorText(null)}
              >
                <UiIcon name="close" size={14} />
              </button>
            </div>
          )}

          {showLoading ? (
            <div className="kr-loading" data-testid="house-rules-loading">
              {tr('rules.loading')}
            </div>
          ) : !showLoadError ? (
            <>
              {/* Active rules list */}
          {active.length > 0 ? (
            <div className="kr-list" data-testid="house-rules-active-list">
              {active.map((rule) => {
                const isEditing = editingId === rule.id;
                const isRetiring = retiringId === rule.id;
                const itemBusy = busyKey !== null;
                const pinBusy = busyKey === `pin:${rule.id}`;
                const editBusy = busyKey === `edit:${rule.id}`;
                const retireBusy = busyKey === `retire:${rule.id}`;
                const origScope = (rule.scope || 'global').trim() || 'global';
                const editScopes = addScopes.includes(origScope) ? addScopes : [...addScopes, origScope];
                const effectiveEditScope = editScopes.includes(editScope) ? editScope : origScope;
                const editDirty = editTrimmed !== rule.text.trim() || effectiveEditScope !== origScope;
                const scopeVisible = isRuleScopeVisible(rule, visibleScopes);

                return (
                  <div
                    key={rule.id}
                    ref={(el) => {
                      cardRefs.current[rule.id] = el;
                    }}
                    className={
                      'kr-card' +
                      (rule.pinned ? ' is-pinned' : '') +
                      (!scopeVisible ? ' is-inactive-scope' : '') +
                      (highlightedId === rule.id ? ' is-focused' : '')
                    }
                    data-testid={`rule-card-${rule.id}`}
                    data-rule-id={rule.id}
                  >
                    <div className="kr-card-head">
                      <div className="kr-card-meta">
                        <span className="kr-id-pill">{rule.id}</span>
                        {rule.version > 1 && <span className="kr-ver-pill">{`v${rule.version}`}</span>}
                        {rule.pinned && (
                          <span className="kr-pin-pill" data-testid={`rule-pinned-badge-${rule.id}`}>
                            <UiIcon name="pin" size={11} />
                            <span>{tr('rules.pinnedBadge')}</span>
                          </span>
                        )}
                        {rule.scope && rule.scope !== 'global' && (
                          <span className="kr-scope-pill" data-testid={`rule-scope-${rule.id}`}>
                            {formatScopeLabel(rule.scope, locale)}
                          </span>
                        )}
                        {!scopeVisible && (
                          <span className="kr-inactive-pill" data-testid={`rule-inactive-scope-${rule.id}`}>
                            {tr('rules.scopeInactive')}
                          </span>
                        )}
                      </div>

                      {!readOnly && (
                        <div className="kr-card-acts">
                          <button
                            type="button"
                            className={'kr-act-btn' + (rule.pinned ? ' is-on' : '')}
                            data-testid={`rule-pin-${rule.id}`}
                            aria-label={tr(rule.pinned ? 'rules.unpinAria' : 'rules.pinAria', { id: rule.id })}
                            aria-pressed={Boolean(rule.pinned)}
                            aria-busy={pinBusy || undefined}
                            disabled={itemBusy}
                            onClick={() => void togglePin(rule)}
                          >
                            <UiIcon name="pin" size={15} />
                          </button>
                          <button
                            type="button"
                            className={'kr-act-btn' + (isEditing ? ' is-on' : '')}
                            data-testid={`rule-edit-${rule.id}`}
                            aria-label={tr('rules.editAria', { id: rule.id })}
                            aria-expanded={isEditing}
                            disabled={itemBusy}
                            onClick={() => (isEditing ? cancelEdit() : startEdit(rule))}
                          >
                            <UiIcon name="edit" size={15} />
                          </button>
                          <button
                            type="button"
                            className={'kr-act-btn' + (isRetiring ? ' is-danger' : '')}
                            data-testid={`rule-retire-${rule.id}`}
                            aria-label={tr('rules.retireAria', { id: rule.id })}
                            aria-expanded={isRetiring}
                            disabled={itemBusy}
                            onClick={() => {
                              if (readOnly || busyKey || activeRpcRef.current) return;
                              setEditingId(null);
                              setEditConflict(null);
                              setRetiringId((cur) => (cur === rule.id ? null : rule.id));
                              setRetireReason('');
                            }}
                          >
                            <UiIcon name="trash" size={15} />
                          </button>
                        </div>
                      )}
                    </div>

                    {isEditing && !readOnly ? (
                      <div className="kr-edit-box" data-testid={`rule-edit-form-${rule.id}`}>
                        {editConflict && (
                          <div className="kr-conflict" role="alert" data-testid="rules-edit-conflict">
                            <div className="kr-conflict-head">
                              <UiIcon name="alert" size={15} />
                              <span>{tr('rules.conflictTitle', { id: editConflict.id })}</span>
                            </div>
                            <p className="kr-conflict-body">
                              {tr('rules.conflictBody', { text: editConflict.text })}
                            </p>
                            <div className="kr-conflict-acts">
                              <button
                                type="button"
                                className="k-btn k-btn-sm k-btn-primary"
                                data-testid="rules-edit-conflict-revive"
                                disabled={itemBusy}
                                onClick={() => void submitEdit(rule, true)}
                              >
                                <UiIcon name="restore" size={14} />
                                <span>{tr('rules.conflictReviveBtn')}</span>
                              </button>
                              <button
                                type="button"
                                className="k-btn k-btn-sm k-btn-ghost"
                                disabled={itemBusy}
                                onClick={() => setEditConflict(null)}
                              >
                                {tr('common.cancel')}
                              </button>
                            </div>
                          </div>
                        )}
                        <div className="kr-scope-row">
                          <label htmlFor={`rule-edit-scope-${rule.id}`}>{tr('rules.scopeLabel')}</label>
                          <span className="kr-select-wrap">
                            <select
                              id={`rule-edit-scope-${rule.id}`}
                              className="kr-select"
                              data-testid={`rule-edit-scope-${rule.id}`}
                              value={effectiveEditScope}
                              disabled={itemBusy}
                              onChange={(e) => {
                                setEditScope(e.target.value);
                                setEditConflict(null);
                              }}
                            >
                              {editScopes.map((sc) => (
                                <option key={sc} value={sc}>
                                  {formatScopeLabel(sc, locale)}
                                </option>
                              ))}
                            </select>
                            <UiIcon name="chevron-down" size={14} className="kr-select-caret" />
                          </span>
                        </div>
                        {effectiveEditScope !== 'global' && (
                          <p className="kr-scope-hint" data-testid={`rule-edit-scope-hint-${rule.id}`}>
                            {tr('rules.gameScopeHint')}
                          </p>
                        )}
                        <textarea
                          ref={editTextareaRef}
                          className={'kr-textarea' + (editOver ? ' is-over' : '')}
                          data-testid={`rule-edit-textarea-${rule.id}`}
                          rows={2}
                          disabled={itemBusy}
                          value={editText}
                          onChange={(e) => {
                            setEditText(e.target.value);
                            if (editConflict) setEditConflict(null);
                          }}
                          onCompositionEnd={(e) => setEditText(e.currentTarget.value)}
                          onKeyDown={renderEditKeyDown(rule)}
                          aria-invalid={editOver || undefined}
                        />
                        <div className="kr-form-foot">
                          <span
                            className={
                              'kr-bytes' + (editOver ? ' is-over' : editWarn ? ' is-warn' : '')
                            }
                            data-testid={`rule-edit-bytes-${rule.id}`}
                          >
                            {byteCounterLabel(editBytes, editOver)}
                          </span>
                          <div className="kr-form-btns">
                            <button
                              type="button"
                              className="k-btn k-btn-sm k-btn-ghost"
                              data-testid={`rule-edit-cancel-${rule.id}`}
                              disabled={itemBusy}
                              onClick={cancelEdit}
                            >
                              {tr('common.cancel')}
                            </button>
                            <button
                              type="button"
                              className="k-btn k-btn-sm k-btn-primary"
                              data-testid={`rule-edit-save-${rule.id}`}
                              aria-busy={editBusy || undefined}
                              disabled={itemBusy || !editDirty || !editTrimmed || editOver}
                              onClick={() => void submitEdit(rule, false)}
                            >
                              <UiIcon name="check" size={14} />
                              <span>{editBusy ? tr('common.saving') : tr('common.save')}</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <p className="kr-rule-text">{rule.text}</p>
                    )}

                    {isRetiring && !readOnly && (
                      <div className="kr-retire-box" data-testid={`rule-retire-box-${rule.id}`}>
                        <p className="kr-retire-warn">{tr('rules.retireWarn')}</p>
                        <div className="kr-retire-row">
                          <input
                            type="text"
                            className="kr-retire-input"
                            data-testid={`rule-retire-reason-${rule.id}`}
                            maxLength={ruleReasonMaxChars}
                            disabled={itemBusy}
                            placeholder={tr('rules.retireReasonPlaceholder')}
                            value={retireReason}
                            onChange={(e) => setRetireReason(e.target.value)}
                          />
                          <button
                            type="button"
                            className="k-btn k-btn-sm k-btn-danger"
                            data-testid={`rule-retire-confirm-${rule.id}`}
                            aria-busy={retireBusy || undefined}
                            disabled={itemBusy}
                            onClick={() => void confirmRetire(rule)}
                          >
                            {retireBusy ? tr('rules.retiring') : tr('rules.retireConfirm')}
                          </button>
                          <button
                            type="button"
                            className="k-btn k-btn-sm k-btn-ghost"
                            data-testid={`rule-retire-cancel-${rule.id}`}
                            disabled={itemBusy}
                            onClick={() => {
                              setRetiringId(null);
                              setRetireReason('');
                            }}
                          >
                            {tr('common.cancel')}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="kr-empty" data-testid="house-rules-empty">
              {readOnly ? tr('rules.emptyReadOnly') : tr('rules.empty')}
            </div>
          )}

          {/* Add rule form */}
          {!readOnly && (
            <div className="kr-add-box" data-testid="house-rules-add-form">
              <div className="kr-add-head">
                <span className="kr-add-title">
                  <UiIcon name="plus" size={15} />
                  <span>{tr('rules.addTitle')}</span>
                </span>
                <div className="kr-scope-row">
                  <label htmlFor="kr-add-scope">{tr('rules.scopeLabel')}</label>
                  <span className="kr-select-wrap">
                    <select
                      id="kr-add-scope"
                      className="kr-select"
                      data-testid="rules-add-scope"
                      value={effectiveAddScope}
                      disabled={busyKey !== null}
                      onChange={(e) => {
                        setAddScope(e.target.value);
                        if (addConflict) setAddConflict(null);
                      }}
                    >
                      {addScopes.map((sc) => (
                        <option key={sc} value={sc}>
                          {formatScopeLabel(sc, locale)}
                        </option>
                      ))}
                    </select>
                    <UiIcon name="chevron-down" size={14} className="kr-select-caret" />
                  </span>
                </div>
              </div>

              {effectiveAddScope !== 'global' && (
                <p className="kr-scope-hint" data-testid="rules-add-scope-hint">
                  {tr('rules.gameScopeHint')}
                </p>
              )}

              {addConflict && (
                <div className="kr-conflict" role="alert" data-testid="rules-add-conflict">
                  <div className="kr-conflict-head">
                    <UiIcon name="alert" size={15} />
                    <span>{tr('rules.conflictTitle', { id: addConflict.id })}</span>
                  </div>
                  <p className="kr-conflict-body">
                    {tr('rules.conflictBody', { text: addConflict.text })}
                  </p>
                  <div className="kr-conflict-acts">
                    <button
                      type="button"
                      className="k-btn k-btn-sm k-btn-primary"
                      data-testid="rules-conflict-revive"
                      disabled={busyKey !== null}
                      onClick={() => void submitAdd(true)}
                    >
                      <UiIcon name="restore" size={14} />
                      <span>{tr('rules.conflictReviveBtn')}</span>
                    </button>
                    <button
                      type="button"
                      className="k-btn k-btn-sm k-btn-ghost"
                      disabled={busyKey !== null}
                      onClick={() => setAddConflict(null)}
                    >
                      {tr('common.cancel')}
                    </button>
                  </div>
                </div>
              )}

              <textarea
                className={'kr-textarea' + (addOver ? ' is-over' : '')}
                data-testid="rules-add-textarea"
                rows={2}
                disabled={busyKey !== null}
                placeholder={tr('rules.addPlaceholder')}
                aria-label={tr('rules.addTitle')}
                value={addText}
                onChange={(e) => {
                  setAddText(e.target.value);
                  if (addConflict) setAddConflict(null);
                }}
                onCompositionEnd={(e) => setAddText(e.currentTarget.value)}
                onKeyDown={renderAddKeyDown}
                aria-invalid={addOver || undefined}
              />

              <div className="kr-form-foot">
                <span
                  className={'kr-bytes' + (addOver ? ' is-over' : addWarn ? ' is-warn' : '')}
                  data-testid="rules-add-bytes"
                >
                  {byteCounterLabel(addBytes, addOver)}
                </span>
                <div className="kr-form-btns">
                  <button
                    type="button"
                    className="k-btn k-btn-sm k-btn-primary"
                    data-testid="rules-add-submit"
                    aria-busy={busyKey === 'add' || undefined}
                    disabled={busyKey !== null || !addTrimmed || addOver}
                    onClick={() => void submitAdd(false)}
                  >
                    <UiIcon name="plus" size={14} />
                    <span>{busyKey === 'add' ? tr('rules.adding') : tr('rules.addSubmit')}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Collapsible retired rules */}
          {retired.length > 0 && (
            <div className="kr-retired-wrap" data-testid="house-rules-retired-section">
              <button
                type="button"
                className="kr-retired-toggle"
                data-testid="house-rules-retired-toggle"
                aria-expanded={showRetired}
                onClick={() => setShowRetired((v) => !v)}
              >
                <UiIcon name="archive" size={15} />
                <span>{tr('rules.retiredToggle', { count: retired.length })}</span>
                <UiIcon name={showRetired ? 'chevron-down' : 'chevron-right'} size={14} />
              </button>

              {showRetired && (
                <div className="kr-retired-list" data-testid="house-rules-retired-list">
                  {retired.map((rule) => {
                    const reviving = busyKey === `revive:${rule.id}`;
                    return (
                      <div key={rule.id} className="kr-retired-item" data-testid={`rule-retired-${rule.id}`}>
                        <div className="kr-retired-main">
                          <div className="kr-retired-meta">
                            <span className="kr-id-pill">{rule.id}</span>
                            {rule.scope && rule.scope !== 'global' && (
                              <span className="kr-scope-pill">{formatScopeLabel(rule.scope, locale)}</span>
                            )}
                          </div>
                          <p className="kr-retired-text">{rule.text}</p>
                          {rule.retire_reason && (
                            <p className="kr-retired-reason">
                              {tr('rules.retiredReason', { reason: rule.retire_reason })}
                            </p>
                          )}
                        </div>
                        {!readOnly && (
                          <button
                            type="button"
                            className="k-btn k-btn-sm k-btn-ghost"
                            data-testid={`rule-revive-${rule.id}`}
                            aria-busy={reviving || undefined}
                            disabled={busyKey !== null}
                            onClick={() => void reviveRule(rule)}
                          >
                            <UiIcon name="restore" size={14} />
                            <span>{reviving ? tr('rules.reviving') : tr('rules.reviveBtn')}</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );

  if (typeof document === 'undefined') return modalNode;
  return createPortal(modalNode, document.body);
}
