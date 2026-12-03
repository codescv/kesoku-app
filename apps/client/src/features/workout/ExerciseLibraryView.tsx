import { useMemo, useState } from 'react';
import { UiIcon, useLocale, useT } from '@kesoku/ui';
import { hapticTap } from '../../native/haptics';
import { equipmentLabel, formatNumberCompact } from './format';
import { deriveTemplateStats, filterAndSortTemplates } from './merge';
import {
  EQUIPMENT_TYPES,
  supportsWeightBasisToggle,
  type EquipmentType,
  type ExerciseTemplate,
  type MonthlyWorkoutLogFile,
} from './types';

export interface ExerciseLibraryViewProps {
  templates: readonly ExerciseTemplate[];
  logs: Record<string, MonthlyWorkoutLogFile>;
  readOnly?: boolean;
  onCreateNew: (initialName?: string, initialEquipment?: EquipmentType) => void;
  onEditTemplate: (template: ExerciseTemplate) => void;
  onDeleteTemplate: (templateId: string) => void;
}

/**
 * Full exercise library management stage (search, filter by equipment, create, edit, inline 2-step delete).
 */
export function ExerciseLibraryView({
  templates,
  logs,
  readOnly = false,
  onCreateNew,
  onEditTemplate,
  onDeleteTemplate,
}: ExerciseLibraryViewProps) {
  const locale = useLocale();
  const tr = useT();
  const [query, setQuery] = useState('');
  const [eqFilter, setEqFilter] = useState<EquipmentType | 'all'>('all');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const stats = useMemo(() => deriveTemplateStats(logs), [logs]);

  const visibleTemplates = useMemo(
    () => filterAndSortTemplates(templates, stats, eqFilter, query, (eq) => equipmentLabel(eq, locale)),
    [templates, stats, eqFilter, query, locale],
  );

  const trimmedQuery = query.trim();

  const updateQuery = (next: string) => {
    setQuery(next);
    setConfirmDeleteId(null);
  };

  const updateFilter = (next: EquipmentType | 'all') => {
    void hapticTap();
    setEqFilter(next);
    setConfirmDeleteId(null);
  };

  return (
    <div className="k-wk-stage k-wk-catalog" data-testid="workout-catalog-view">
      <div className="k-wk-qa-search">
        <UiIcon name="search" size={18} className="k-wk-qa-search-icon" />
        <input
          type="search"
          value={query}
          onChange={(e) => updateQuery(e.target.value)}
          placeholder={tr('workout.searchPlaceholder')}
          aria-label={tr('workout.searchAria')}
          data-testid="catalog-search"
        />
        {query && (
          <button
            type="button"
            className="k-wk-qa-clear"
            aria-label={tr('common.clear')}
            onClick={() => updateQuery('')}
          >
            <UiIcon name="close" size={16} />
          </button>
        )}
      </div>

      <div className="k-wk-qa-chips" role="tablist" aria-label={tr('workout.eq.all')}>
        <button
          type="button"
          role="tab"
          aria-selected={eqFilter === 'all'}
          className={'k-wk-chip' + (eqFilter === 'all' ? ' is-on' : '')}
          data-testid="catalog-eq-filter-all"
          onClick={() => updateFilter('all')}
        >
          {tr('workout.eq.all')}
        </button>
        {EQUIPMENT_TYPES.map((eq) => (
          <button
            key={eq}
            type="button"
            role="tab"
            aria-selected={eqFilter === eq}
            className={'k-wk-chip' + (eqFilter === eq ? ' is-on' : '')}
            data-testid={`catalog-eq-filter-${eq}`}
            onClick={() => updateFilter(eq)}
          >
            {equipmentLabel(eq, locale)}
          </button>
        ))}
      </div>

      <div className="k-wk-cat-count" data-testid="catalog-count">
        {tr('workout.catalogCount', { n: visibleTemplates.length })}
      </div>

      {visibleTemplates.length > 0 ? (
        <div className="k-wk-cat-list" role="list">
          {visibleTemplates.map((tpl) => {
            const isConfirming = confirmDeleteId === tpl.id;
            const stepText = tr('workout.templateStepMeta', { step: formatNumberCompact(tpl.stepKg) });
            const basisText = supportsWeightBasisToggle(tpl.equipment)
              ? ` · ${tr(tpl.weightBasis === 'per_hand' ? 'workout.perHand' : 'workout.totalWeight')}`
              : '';
            return (
              <div key={tpl.id} className="k-wk-cat-row" role="listitem" data-testid={`catalog-item-${tpl.id}`}>
                <button
                  type="button"
                  className="k-wk-cat-main"
                  disabled={readOnly}
                  onClick={() => {
                    if (readOnly) return;
                    void hapticTap();
                    setConfirmDeleteId(null);
                    onEditTemplate(tpl);
                  }}
                >
                  <span className="k-wk-cat-title-row">
                    <b className="k-wk-cat-name">{tpl.name}</b>
                    <span className="k-wk-eq-tag">{equipmentLabel(tpl.equipment, locale)}</span>
                  </span>
                  <span className="k-wk-cat-meta">
                    {stepText}
                    {basisText}
                  </span>
                </button>

                {!readOnly && (
                  <div className="k-wk-cat-actions">
                    {isConfirming ? (
                      <>
                        <button
                          type="button"
                          className="k-btn k-btn-danger k-btn-sm"
                          data-testid={`catalog-confirm-delete-${tpl.id}`}
                          onClick={() => {
                            void hapticTap();
                            setConfirmDeleteId(null);
                            onDeleteTemplate(tpl.id);
                          }}
                        >
                          {tr('workout.confirmDeleteTemplate')}
                        </button>
                        <button
                          type="button"
                          className="k-btn k-btn-ghost k-btn-sm"
                          data-testid={`catalog-cancel-delete-${tpl.id}`}
                          onClick={() => {
                            void hapticTap();
                            setConfirmDeleteId(null);
                          }}
                        >
                          {tr('common.cancel')}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="k-wk-mini-btn"
                          aria-label={tr('workout.editTemplateAria', { name: tpl.name })}
                          data-testid={`catalog-edit-${tpl.id}`}
                          onClick={() => {
                            void hapticTap();
                            setConfirmDeleteId(null);
                            onEditTemplate(tpl);
                          }}
                        >
                          <UiIcon name="edit" size={16} />
                        </button>
                        <button
                          type="button"
                          className="k-wk-mini-btn is-danger"
                          aria-label={tr('workout.deleteTemplateAria', { name: tpl.name })}
                          data-testid={`catalog-delete-${tpl.id}`}
                          onClick={() => {
                            void hapticTap();
                            setConfirmDeleteId(tpl.id);
                          }}
                        >
                          <UiIcon name="trash" size={16} />
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : trimmedQuery ? (
        <div className="k-wk-cat-empty-box">
          <div className="k-empty">{tr('workout.catalogSearchEmpty')}</div>
          {!readOnly && (
            <button
              type="button"
              className="k-wk-qa-create-btn"
              data-testid="catalog-create-from-search"
              onClick={() => {
                void hapticTap();
                setConfirmDeleteId(null);
                onCreateNew(trimmedQuery, eqFilter === 'all' ? 'dumbbell' : eqFilter);
              }}
            >
              <UiIcon name="plus" size={18} />
              <span>{tr('workout.createTemplateNamed', { name: trimmedQuery })}</span>
            </button>
          )}
        </div>
      ) : (
        <div className="k-empty">{tr('workout.catalogEmpty')}</div>
      )}
    </div>
  );
}
