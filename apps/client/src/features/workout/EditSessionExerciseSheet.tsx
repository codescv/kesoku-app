import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Sheet, UiIcon, useLocale, useT } from '@kesoku/ui';
import { hapticTap } from '../../native/haptics';
import { equipmentLabel } from './format';
import { deriveTemplateStats, filterAndSortTemplates } from './merge';
import type { SessionExerciseMutationResult } from './store';
import {
  DEFAULT_STEP_KG,
  DEFAULT_WEIGHT_BASIS,
  EQUIPMENT_TYPES,
  makeTemplateId,
  supportsWeightBasisToggle,
  type EquipmentType,
  type ExerciseEntry,
  type ExerciseTemplate,
  type MonthlyWorkoutLogFile,
  type WeightBasis,
} from './types';

const STEP_PRESETS = [0.5, 1, 2, 2.5, 5] as const;

export interface EditSessionExerciseSheetProps {
  open: boolean;
  exercise: ExerciseEntry | null;
  templates: readonly ExerciseTemplate[];
  logs: Record<string, MonthlyWorkoutLogFile>;
  onClose: () => void;
  onSaveDetails: (input: {
    name: string;
    equipment: EquipmentType;
    weightBasis?: WeightBasis;
    stepKg?: number;
  }) => SessionExerciseMutationResult;
  onReplaceWithTemplate: (templateId: string) => void;
}

/**
 * Modify an exercise inside an active workout or unlocked history session:
 *  - Edit name, equipment, weight basis, and stepKg directly (preserving logged sets)
 *  - Or replace in 1 tap from the exercise library (preserving logged sets)
 */
export function EditSessionExerciseSheet({
  open,
  exercise,
  templates,
  logs,
  onClose,
  onSaveDetails,
  onReplaceWithTemplate,
}: EditSessionExerciseSheetProps) {
  const locale = useLocale();
  const tr = useT();

  const [tab, setTab] = useState<'details' | 'library'>('details');
  const [name, setName] = useState('');
  const [equipment, setEquipment] = useState<EquipmentType>('dumbbell');
  const [weightBasis, setWeightBasis] = useState<WeightBasis>('per_hand');
  const [basisTouched, setBasisTouched] = useState(false);
  const [stepInput, setStepInput] = useState('2');
  const [stepTouched, setStepTouched] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [eqFilter, setEqFilter] = useState<EquipmentType | 'all'>('all');

  const activeTemplates = useMemo(() => templates.filter((t) => !t.archived), [templates]);
  const stats = useMemo(() => deriveTemplateStats(logs), [logs]);
  const visibleTemplates = useMemo(
    () => filterAndSortTemplates(templates, stats, eqFilter, query, (eq) => equipmentLabel(eq, locale)),
    [templates, stats, eqFilter, query, locale],
  );

  useEffect(() => {
    if (!open || !exercise) return;
    const matchedTpl = templates.find((t) => t.id === exercise.templateId && !t.archived);
    const initStep = matchedTpl?.stepKg ?? DEFAULT_STEP_KG[exercise.equipment];
    setTab('details');
    setName(exercise.name);
    setEquipment(exercise.equipment);
    setWeightBasis(supportsWeightBasisToggle(exercise.equipment) ? exercise.weightBasis : 'total');
    setBasisTouched(false);
    setStepInput(String(initStep));
    setStepTouched(false);
    setErrorMsg(null);
    setQuery('');
    setEqFilter('all');
  }, [open, exercise?.id]);

  if (!exercise) return null;

  const findActiveTemplate = (candidateName: string, candidateEq: EquipmentType): ExerciseTemplate | undefined => {
    const trimmed = candidateName.trim();
    if (!trimmed) return undefined;
    const id = makeTemplateId(trimmed, candidateEq);
    return activeTemplates.find((t) => t.id === id);
  };

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    const matched = findActiveTemplate(nextName, equipment);
    if (matched) {
      if (!stepTouched) setStepInput(String(matched.stepKg));
      if (!basisTouched && supportsWeightBasisToggle(equipment)) setWeightBasis(matched.weightBasis);
    }
    setErrorMsg(null);
  };

  const handleSelectEquipment = (nextEq: EquipmentType) => {
    void hapticTap();
    const matched = findActiveTemplate(name, nextEq);
    setEquipment(nextEq);
    if (!supportsWeightBasisToggle(nextEq)) {
      setWeightBasis('total');
    } else if (!basisTouched) {
      setWeightBasis(matched?.weightBasis ?? DEFAULT_WEIGHT_BASIS[nextEq]);
    }
    if (!stepTouched) {
      setStepInput(String(matched?.stepKg ?? DEFAULT_STEP_KG[nextEq]));
    }
    setErrorMsg(null);
  };

  const errorMessageForCode = (code: Exclude<SessionExerciseMutationResult, { ok: true }>['error']): string => {
    switch (code) {
      case 'empty_name':
        return tr('workout.templateErrorEmptyName');
      case 'invalid_step':
        return tr('workout.templateErrorInvalidStep');
      case 'not_found':
        return tr('workout.templateErrorNotFound');
      case 'readonly':
        return tr('workout.readOnlyTabBanner');
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void hapticTap();
    if (!name.trim()) {
      setErrorMsg(tr('workout.templateErrorEmptyName'));
      return;
    }
    const parsedStep = Number(stepInput.trim());
    if (!Number.isFinite(parsedStep) || parsedStep <= 0) {
      setErrorMsg(tr('workout.templateErrorInvalidStep'));
      return;
    }
    const nextId = makeTemplateId(name.trim(), equipment);
    const matchedTarget = nextId !== exercise.templateId ? activeTemplates.find((t) => t.id === nextId) : undefined;
    const res = onSaveDetails({
      name,
      equipment,
      weightBasis: matchedTarget && !basisTouched ? undefined : weightBasis,
      stepKg: matchedTarget && !stepTouched ? undefined : parsedStep,
    });
    if (res.ok) {
      onClose();
      return;
    }
    setErrorMsg(errorMessageForCode(res.error));
  };

  const showBasis = supportsWeightBasisToggle(equipment);
  const parsedStepNum = Number(stepInput.trim());

  return (
    <Sheet open={open} onClose={onClose} title={tr('workout.editExerciseTitle')} className="k-wk-ex-edit-sheet">
      <div className="k-wk-ex-edit" data-testid="edit-session-exercise-sheet">
        {activeTemplates.length > 0 && (
          <div className="k-wk-basis-toggle" role="tablist" aria-label={tr('workout.editExerciseTitle')}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'details'}
              className={'k-wk-basis-pill' + (tab === 'details' ? ' is-on' : '')}
              data-testid="edit-ex-tab-details"
              onClick={() => {
                void hapticTap();
                setTab('details');
              }}
            >
              {tr('workout.editExerciseTabDetails')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'library'}
              className={'k-wk-basis-pill' + (tab === 'library' ? ' is-on' : '')}
              data-testid="edit-ex-tab-library"
              onClick={() => {
                void hapticTap();
                setTab('library');
              }}
            >
              {tr('workout.editExerciseTabLibrary')}
            </button>
          </div>
        )}

        {tab === 'details' || activeTemplates.length === 0 ? (
          <form className="k-wk-tpl-form" onSubmit={handleSubmit} data-testid="edit-session-exercise-form">
            <label className="k-wk-field">
              <span>{tr('workout.templateNameLabel')}</span>
              <input
                type="text"
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                placeholder={tr('workout.templateNamePlaceholder')}
                maxLength={60}
                data-testid="edit-ex-name-input"
              />
            </label>

            <div className="k-wk-field">
              <span>{tr('workout.templateEquipmentLabel')}</span>
              <div className="k-wk-eq-grid" role="group" aria-label={tr('workout.templateEquipmentLabel')}>
                {EQUIPMENT_TYPES.map((eq) => {
                  const on = equipment === eq;
                  return (
                    <button
                      key={eq}
                      type="button"
                      aria-pressed={on}
                      className={'k-wk-chip' + (on ? ' is-on' : '')}
                      data-testid={`edit-ex-eq-${eq}`}
                      onClick={() => handleSelectEquipment(eq)}
                    >
                      {equipmentLabel(eq, locale)}
                    </button>
                  );
                })}
              </div>
            </div>

            {showBasis && (
              <div className="k-wk-field">
                <span>{tr('workout.templateWeightBasisLabel')}</span>
                <div className="k-wk-basis-toggle" role="radiogroup" aria-label={tr('workout.templateWeightBasisLabel')}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={weightBasis === 'per_hand'}
                    className={'k-wk-basis-pill' + (weightBasis === 'per_hand' ? ' is-on' : '')}
                    data-testid="edit-ex-basis-per-hand"
                    onClick={() => {
                      void hapticTap();
                      setWeightBasis('per_hand');
                      setBasisTouched(true);
                    }}
                  >
                    {tr('workout.perHand')}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={weightBasis === 'total'}
                    className={'k-wk-basis-pill' + (weightBasis === 'total' ? ' is-on' : '')}
                    data-testid="edit-ex-basis-total"
                    onClick={() => {
                      void hapticTap();
                      setWeightBasis('total');
                      setBasisTouched(true);
                    }}
                  >
                    {tr('workout.totalWeight')}
                  </button>
                </div>
              </div>
            )}

            <div className="k-wk-field">
              <span>{tr('workout.templateStepLabel')}</span>
              <div className="k-wk-step-row">
                <div className="k-wk-step-presets" data-sheet-no-drag>
                  {STEP_PRESETS.map((preset) => {
                    const on = Number.isFinite(parsedStepNum) && parsedStepNum === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        aria-pressed={on}
                        className={'k-wk-chip is-sm' + (on ? ' is-on' : '')}
                        data-testid={`edit-ex-step-preset-${preset}`}
                        onClick={() => {
                          void hapticTap();
                          setStepInput(String(preset));
                          setStepTouched(true);
                          setErrorMsg(null);
                        }}
                      >
                        {preset}
                      </button>
                    );
                  })}
                </div>
                <input
                  type="text"
                  inputMode="decimal"
                  value={stepInput}
                  onChange={(e) => {
                    setStepInput(e.target.value);
                    setStepTouched(true);
                    setErrorMsg(null);
                  }}
                  aria-label={tr('workout.templateStepLabel')}
                  className="k-wk-step-input"
                  data-testid="edit-ex-step-input"
                />
              </div>
            </div>

            <p className="k-wk-ex-edit-hint">{tr('workout.editExerciseKeepSetsHint')}</p>

            {errorMsg && (
              <div className="k-wk-form-error" role="alert" data-testid="edit-ex-error">
                {errorMsg}
              </div>
            )}

            <div className="k-wk-tpl-actions">
              <button type="button" className="k-btn k-btn-ghost" onClick={onClose}>
                {tr('common.cancel')}
              </button>
              <button type="submit" className="k-btn k-btn-primary" data-testid="edit-ex-save-btn">
                {tr('common.save')}
              </button>
            </div>
          </form>
        ) : (
          <div className="k-wk-qa" data-testid="edit-ex-library-picker">
            <div className="k-wk-qa-search">
              <UiIcon name="search" size={18} className="k-wk-qa-search-icon" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tr('workout.searchPlaceholder')}
                aria-label={tr('workout.searchAria')}
                data-testid="edit-ex-lib-search"
              />
              {query && (
                <button
                  type="button"
                  className="k-wk-qa-clear"
                  aria-label={tr('common.clear')}
                  onClick={() => setQuery('')}
                >
                  <UiIcon name="close" size={16} />
                </button>
              )}
            </div>

            <div className="k-wk-qa-chips" data-sheet-no-drag role="tablist" aria-label={tr('workout.eq.all')}>
              <button
                type="button"
                role="tab"
                aria-selected={eqFilter === 'all'}
                className={'k-wk-chip' + (eqFilter === 'all' ? ' is-on' : '')}
                data-testid="edit-ex-lib-eq-all"
                onClick={() => {
                  void hapticTap();
                  setEqFilter('all');
                }}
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
                  data-testid={`edit-ex-lib-eq-${eq}`}
                  onClick={() => {
                    void hapticTap();
                    setEqFilter(eq);
                  }}
                >
                  {equipmentLabel(eq, locale)}
                </button>
              ))}
            </div>

            <p className="k-wk-ex-edit-hint">{tr('workout.editExerciseKeepSetsHint')}</p>

            <div className="k-wk-qa-list" role="list">
              {visibleTemplates.length > 0 ? (
                visibleTemplates.map((tpl) => {
                  const isCurrent = tpl.id === exercise.templateId;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      role="listitem"
                      className={'k-wk-qa-item' + (isCurrent ? ' is-current' : '')}
                      data-testid={`edit-ex-lib-item-${tpl.id}`}
                      onClick={() => {
                        void hapticTap();
                        onReplaceWithTemplate(tpl.id);
                        onClose();
                      }}
                    >
                      <b className="k-wk-qa-item-name">{tpl.name}</b>
                      <span className="k-wk-qa-item-tags">
                        {isCurrent && <span className="k-wk-current-tag">{tr('workout.currentExerciseTag')}</span>}
                        <span className="k-wk-eq-tag">{equipmentLabel(tpl.equipment, locale)}</span>
                      </span>
                    </button>
                  );
                })
              ) : (
                <div className="k-empty">{tr('workout.catalogSearchEmpty')}</div>
              )}
            </div>
          </div>
        )}
      </div>
    </Sheet>
  );
}
