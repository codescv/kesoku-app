import { useMemo } from 'react';
import type { ModeId } from '@kesoku/protocol';
import { UiIcon, useLocale, useT } from '@kesoku/ui';
import { actions, useStore } from '../../lib/store';
import { formatScopeLabel, getVisibleScopeKeys, isRuleScopeVisible, parseHouseRules } from './rulesModel';
import './rules.css';

export interface HouseRulesSectionProps {
  sessionId: string;
  /** Optional explicit state files (falls back to live store `stateFiles[sessionId]`). */
  stateFiles?: Record<string, unknown>;
  /** Optional explicit mode id (falls back to store `sessions[sessionId]?.mode_id`). */
  modeId?: ModeId | string | null;
  readOnly?: boolean;
  /** Extra outer margin when mounted directly in the desktop right workbench column. */
  embedded?: boolean;
  /** Optional click handler override; defaults to opening the global `HouseRulesModal`. */
  onOpen?: (focusRuleId?: string) => void;
}

/**
 * Compact active session-rules preview card rendered in the right workbench panel and mode panels.
 * Click any rule item to jump straight to it in `HouseRulesModal`, or use the empty CTA to add one.
 */
export function HouseRulesSection({
  sessionId,
  stateFiles: stateFilesProp,
  modeId: modeIdProp,
  readOnly = false,
  embedded = false,
  onOpen,
}: HouseRulesSectionProps) {
  const tr = useT();
  const locale = useLocale();
  const storeFiles = useStore((s) => (stateFilesProp === undefined ? s.stateFiles[sessionId] : undefined));
  const storeModeId = useStore((s) => (modeIdProp === undefined ? s.sessions[sessionId]?.mode_id : undefined));
  const files = stateFilesProp ?? storeFiles;
  const effectiveModeId = modeIdProp ?? storeModeId ?? null;

  const { active, retired } = useMemo(() => parseHouseRules(files), [files]);
  const visibleScopes = useMemo(() => getVisibleScopeKeys(files, effectiveModeId), [files, effectiveModeId]);
  const visibleActiveCount = useMemo(
    () => active.filter((r) => isRuleScopeVisible(r, visibleScopes)).length,
    [active, visibleScopes],
  );

  const handleOpen = (focusRuleId?: string) => {
    if (onOpen) {
      onOpen(focusRuleId);
      return;
    }
    actions.setUi({ houseRulesModal: { sessionId, focusRuleId } });
  };

  return (
    <section
      className={'kr-sec' + (embedded ? ' kr-sec-embedded' : '')}
      aria-label={tr('rules.title')}
      data-testid="house-rules-section"
    >
      <header className="kr-sec-head">
        <span className="kr-sec-title">
          <UiIcon name="scroll" size={16} />
          <span>{tr('rules.title')}</span>
        </span>
        {visibleActiveCount > 0 && (
          <span className="kr-sec-cnt" data-testid="house-rules-section-count">
            {visibleActiveCount}
          </span>
        )}
        {(active.length > 0 || retired.length > 0 || !readOnly) && (
          <button
            type="button"
            className="kr-sec-manage"
            data-testid="house-rules-section-manage"
            onClick={() => handleOpen()}
          >
            <UiIcon name={readOnly ? 'eye' : 'edit'} size={13} />
            <span>{readOnly ? tr('rules.viewBtn') : tr('rules.manageBtn')}</span>
          </button>
        )}
      </header>

      {active.length > 0 ? (
        <div className="kr-sec-list" data-testid="house-rules-section-list">
          {active.map((rule) => {
            const scopeVisible = isRuleScopeVisible(rule, visibleScopes);
            return (
              <button
                key={rule.id}
                type="button"
                className={
                  'kr-sec-item' +
                  (rule.pinned ? ' is-pinned' : '') +
                  (!scopeVisible ? ' is-inactive-scope' : '')
                }
                data-testid={`house-rules-section-item-${rule.id}`}
                aria-label={tr('rules.clickItemAria', { id: rule.id, text: rule.text })}
                onClick={() => handleOpen(rule.id)}
              >
                <span className="kr-sec-meta">
                  {rule.pinned && (
                    <span className="kr-sec-pin" aria-label={tr('rules.pinnedBadge')}>
                      <UiIcon name="pin" size={12} />
                    </span>
                  )}
                  <span className="kr-id-pill">{rule.id}</span>
                  {rule.scope && rule.scope !== 'global' && (
                    <span className="kr-scope-pill">{formatScopeLabel(rule.scope, locale)}</span>
                  )}
                  {!scopeVisible && (
                    <span className="kr-inactive-pill" data-testid={`house-rules-section-inactive-${rule.id}`}>
                      {tr('rules.scopeInactive')}
                    </span>
                  )}
                </span>
                <span className="kr-sec-txt">{rule.text}</span>
              </button>
            );
          })}
        </div>
      ) : !readOnly ? (
        <button
          type="button"
          className="kr-sec-empty-cta"
          data-testid="house-rules-section-empty-cta"
          onClick={() => handleOpen()}
        >
          <UiIcon name="plus" size={14} />
          <span>{tr('rules.emptyCta')}</span>
        </button>
      ) : (
        <div className="kr-sec-empty-ro" data-testid="house-rules-section-empty-ro">
          {tr('rules.emptyReadOnly')}
        </div>
      )}
    </section>
  );
}
