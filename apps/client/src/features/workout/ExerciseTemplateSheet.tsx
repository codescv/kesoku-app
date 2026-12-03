import { useEffect, useState, type FormEvent } from 'react';
import { Sheet, useLocale, useT } from '@kesoku/ui';
import { hapticTap } from '../../native/haptics';
import { equipmentLabel } from './format';
import type { CatalogMutationResult } from './store';
import {
  DEFAULT_STEP_KG,
  DEFAULT_WEIGHT_BASIS,
  EQUIPMENT_TYPES,
  supportsWeightBasisToggle,
  type EquipmentType,
  type ExerciseTemplate,
  type WeightBasis,
} from './types';

const STEP_PRESETS = [0.5, 1, 2, 2.5, 5] as const;

export interface ExerciseTemplateSheetProps {
  open: boolean;
  mode: 'create' | 'edit';
  template: ExerciseTemplate | null;
  initialName?: string;
  initialEquipment?: EquipmentType;
  onClose: () => void;
  onSave: (input: {
    name: string;
    equipment: EquipmentType;
    weightBasis: WeightBasis;
    stepKg: number;
  }) => CatalogMutationResult;
  onDelete?: (templateId: string) => void;
}

/**
 * Create/Edit modal sheet for an exercise template (name, equipment, weight basis, weight step, and 2-step delete).
 */
export function ExerciseTemplateSheet({
  open,
  mode,
  template,
  initialName,
  initialEquipment,
  onClose,
  onSave,
  onDelete,
}: ExerciseTemplateSheetProps) {
  const locale = useLocale();
  const tr = useT();

  const [name, setName] = useState('');
  const [equipment, setEquipment] = useState<EquipmentType>('dumbbell');
  const [weightBasis, setWeightBasis] = useState<WeightBasis>('per_hand');
  const [stepInput, setStepInput] = useState('2');
  const [stepTouched, setStepTouched] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (mode === 'edit' && template) {
      setName(template.name);
      setEquipment(template.equipment);
      setWeightBasis(
        supportsWeightBasisToggle(template.equipment) ? template.weightBasis : 'total',
      );
      setStepInput(String(template.stepKg));
      setStepTouched(template.stepKg !== DEFAULT_STEP_KG[template.equipment]);
    } else {
      const initEq = initialEquipment ?? 'dumbbell';
      setName(initialName ?? '');
      setEquipment(initEq);
      setWeightBasis(supportsWeightBasisToggle(initEq) ? DEFAULT_WEIGHT_BASIS[initEq] : 'total');
      setStepInput(String(DEFAULT_STEP_KG[initEq]));
      setStepTouched(false);
    }
    setErrorMsg(null);
    setConfirmDelete(false);
  }, [open, mode, template?.id, initialName, initialEquipment]);

  const handleSelectEquipment = (nextEq: EquipmentType) => {
    void hapticTap();
    const prevEq = equipment;
    setEquipment(nextEq);
    if (!supportsWeightBasisToggle(nextEq)) {
      setWeightBasis('total');
    } else if (!supportsWeightBasisToggle(prevEq)) {
      setWeightBasis(DEFAULT_WEIGHT_BASIS[nextEq]);
    }
    if (!stepTouched) {
      setStepInput(String(DEFAULT_STEP_KG[nextEq]));
    }
    setErrorMsg(null);
  };

  const errorMessageForCode = (code: Exclude<CatalogMutationResult, { ok: true }>['error']): string => {
    switch (code) {
      case 'empty_name':
        return tr('workout.templateErrorEmptyName');
      case 'duplicate':
        return tr('workout.templateErrorDuplicate');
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
    const res = onSave({ name, equipment, weightBasis, stepKg: parsedStep });
    if (res.ok) {
      onClose();
      return;
    }
    setErrorMsg(errorMessageForCode(res.error));
  };

  const showBasis = supportsWeightBasisToggle(equipment);
  const parsedStepNum = Number(stepInput.trim());

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={mode === 'create' ? tr('workout.newTemplateTitle') : tr('workout.editTemplateTitle')}
      className="k-wk-tpl-sheet"
    >
      <form className="k-wk-tpl-form" onSubmit={handleSubmit} data-testid="template-form">
        <label className="k-wk-field">
          <span>{tr('workout.templateNameLabel')}</span>
          <input
            type="text"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setErrorMsg(null);
            }}
            placeholder={tr('workout.templateNamePlaceholder')}
            maxLength={60}
            data-testid="template-name-input"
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
                  data-testid={`template-eq-${eq}`}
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
                data-testid="template-basis-per-hand"
                onClick={() => {
                  void hapticTap();
                  setWeightBasis('per_hand');
                }}
              >
                {tr('workout.perHand')}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={weightBasis === 'total'}
                className={'k-wk-basis-pill' + (weightBasis === 'total' ? ' is-on' : '')}
                data-testid="template-basis-total"
                onClick={() => {
                  void hapticTap();
                  setWeightBasis('total');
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
                    data-testid={`template-step-preset-${preset}`}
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
              data-testid="template-step-input"
            />
          </div>
        </div>

        {errorMsg && (
          <div className="k-wk-form-error" role="alert" data-testid="template-form-error">
            {errorMsg}
          </div>
        )}

        <div className="k-wk-tpl-actions">
          <button
            type="button"
            className="k-btn k-btn-ghost"
            onClick={onClose}
          >
            {tr('common.cancel')}
          </button>
          <button
            type="submit"
            className="k-btn k-btn-primary"
            data-testid="template-save-btn"
          >
            {tr('common.save')}
          </button>
        </div>

        {mode === 'edit' && template && onDelete && (
          <div className="k-wk-tpl-danger-zone">
            {confirmDelete ? (
              <div className="k-wk-tpl-delete-confirm">
                <button
                  type="button"
                  className="k-btn k-btn-danger k-btn-sm"
                  data-testid="template-sheet-confirm-delete"
                  onClick={() => {
                    void hapticTap();
                    onDelete(template.id);
                    onClose();
                  }}
                >
                  {tr('workout.confirmDeleteTemplate')}
                </button>
                <button
                  type="button"
                  className="k-btn k-btn-ghost k-btn-sm"
                  onClick={() => {
                    void hapticTap();
                    setConfirmDelete(false);
                  }}
                >
                  {tr('common.cancel')}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="k-btn k-btn-danger-ghost k-btn-sm"
                data-testid="template-sheet-delete-btn"
                onClick={() => {
                  void hapticTap();
                  setConfirmDelete(true);
                }}
              >
                {tr('workout.deleteTemplate')}
              </button>
            )}
          </div>
        )}
      </form>
    </Sheet>
  );
}
