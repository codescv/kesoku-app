import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Sheet, UiIcon, isImeEvent, useT } from '@kesoku/ui';
import { num, pick, type Dict } from '../../cards/util';
import {
  EQUIP_SLOT_KEYS,
  STATUS_LABEL_KEYS,
  TRIGGER_FIELDS,
  TRIGGER_META,
  clampTriggerHp,
  formatTriggerEffect,
  isAllowedTriggerStatus,
  parseTrigger,
  stepTriggerHp,
  type EquipSlot,
  type TriggerField,
} from './equipUtils';

export interface EquipEditTarget {
  memberKey: string;
  memberName: string;
  slot: EquipSlot;
  item: Dict;
}

export interface EquipEditPeer {
  key: string;
  name: string;
}

interface TriggerDraft {
  enabled: boolean;
  status: string;
  hp: number;
  text: string;
}

interface EquipDraft {
  name: string;
  hit: number;
  ac: number;
  dmg: string;
  fx: string;
  custom_req: string;
  visual: string;
  cover: string;
  redirect: string;
  combo_gain: '' | 'hit' | 'crit';
  triggers: Record<TriggerField, TriggerDraft>;
}

const FX_MAX = 80;
const NAME_MAX = 40;
const REQ_MAX = 160;
const VISUAL_MAX = 200;
const TRIG_TEXT_MAX = 60;

function clampStat(raw: unknown): number {
  const n = num(raw);
  if (n === null) return 0;
  return Math.max(-5, Math.min(5, Math.trunc(n)));
}

function draftFromItem(item: Dict): EquipDraft {
  const cg = pick(item, 'combo_gain').toLowerCase();
  const triggers = {} as Record<TriggerField, TriggerDraft>;
  for (const field of TRIGGER_FIELDS) {
    const parsed = parseTrigger(item[field]);
    if (parsed) {
      const meta = TRIGGER_META[field];
      const st = parsed.status && isAllowedTriggerStatus(field, parsed.status.toLowerCase()) ? parsed.status.toLowerCase() : '';
      const hp = parsed.hp ? clampTriggerHp(parsed.hp, meta.hpMin, meta.hpMax) : 0;
      triggers[field] = { enabled: true, status: st, hp, text: parsed.text };
    } else {
      triggers[field] = { enabled: false, status: '', hp: 0, text: '' };
    }
  }
  return {
    name: pick(item, 'name', 'label', 'item'),
    hit: clampStat(item.hit),
    ac: clampStat(item.ac),
    dmg: pick(item, 'dmg'),
    fx: pick(item, 'fx'),
    custom_req: pick(item, 'custom_req'),
    visual: pick(item, 'visual'),
    cover: pick(item, 'cover'),
    redirect: pick(item, 'redirect'),
    combo_gain: cg === 'hit' || cg === 'crit' ? cg : '',
    triggers,
  };
}

export interface EquipEditSheetProps {
  target: EquipEditTarget | null;
  peers: readonly EquipEditPeer[];
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (memberKey: string, slot: EquipSlot, equip: Record<string, unknown>) => Promise<boolean>;
}

export function EquipEditSheet({ target, peers, busy, error, onClose, onSave }: EquipEditSheetProps) {
  const t = useT();
  const idPrefix = useId();
  const open = target !== null;
  const [draft, setDraft] = useState<EquipDraft | null>(() => (target ? draftFromItem(target.item) : null));
  const [localBusy, setLocalBusy] = useState(false);
  const busyRef = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const targetId = target ? `${target.memberKey}\0${target.slot}` : '';
  const targetItemRef = useRef(target?.item);
  targetItemRef.current = target?.item;

  useEffect(() => {
    if (!targetId || !targetItemRef.current) {
      setDraft(null);
      return;
    }
    setDraft(draftFromItem(targetItemRef.current));
  }, [targetId]);

  const effectiveBusy = busy || localBusy;
  busyRef.current = effectiveBusy;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeEvent(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!busyRef.current) closeRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  const close = () => {
    if (!busyRef.current) onClose();
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!target || !draft || busyRef.current) return;
    const cleanName = draft.name.trim();
    if (!cleanName) return;
    const equip: Record<string, unknown> = {
      name: cleanName,
      hit: draft.hit,
      ac: draft.ac,
      dmg: draft.dmg.trim(),
      fx: draft.fx.trim(),
      custom_req: draft.custom_req.trim(),
      visual: draft.visual.trim(),
      cover: draft.cover.trim(),
      redirect: draft.redirect.trim(),
      combo_gain: draft.combo_gain,
    };
    for (const field of TRIGGER_FIELDS) {
      const td = draft.triggers[field];
      if (!td.enabled) {
        equip[field] = null;
      } else {
        equip[field] = {
          status: td.status,
          hp: td.hp,
          text: td.text.trim(),
        };
      }
    }
    busyRef.current = true;
    setLocalBusy(true);
    try {
      const ok = await onSave(target.memberKey, target.slot, equip);
      if (ok) onClose();
    } finally {
      busyRef.current = false;
      setLocalBusy(false);
    }
  };

  const slotLabel = target ? t(EQUIP_SLOT_KEYS[target.slot]) : '';
  const title = target ? t('equip.edit.title', { member: target.memberName, slot: slotLabel }) : '';
  const peerKeys = new Set(peers.map((p) => p.key));
  const extraCover = draft?.cover && !peerKeys.has(draft.cover) ? draft.cover : '';
  const extraRedirect = draft?.redirect && !peerKeys.has(draft.redirect) ? draft.redirect : '';

  const updateTrigger = (field: TriggerField, patch: Partial<TriggerDraft>) => {
    setDraft((prev) =>
      prev ? { ...prev, triggers: { ...prev.triggers, [field]: { ...prev.triggers[field], ...patch } } } : prev,
    );
  };

  const sheetNode = (
    <div className="km-party-sheet-portal">
      <Sheet open={open} onClose={close} className="km-party-sheet km-equip-edit-sheet" title={title}>
        {open && target && draft && (
          <form className="km-eq-form" data-testid="equip-edit-sheet" onSubmit={(e) => void handleSubmit(e)}>
            <div className="km-eq-lead">{t('equip.edit.freeHint')}</div>

            <div className="km-eq-field">
              <label className="km-eq-lbl" htmlFor={`${idPrefix}-name`}>
                <span>{t('equip.edit.nameLabel')}</span>
                <span className={'km-eq-count' + (draft.name.length > NAME_MAX ? ' is-warn' : '')}>
                  {draft.name.length}/{NAME_MAX}
                </span>
              </label>
              <input
                id={`${idPrefix}-name`}
                type="text"
                className="km-eq-input"
                maxLength={Math.max(NAME_MAX, draft.name.length)}
                value={draft.name}
                disabled={effectiveBusy}
                placeholder={t('equip.edit.namePh')}
                onChange={(e) => setDraft((p) => (p ? { ...p, name: e.target.value } : p))}
              />
            </div>

            <div className="km-eq-stats-grid">
              <div className="km-eq-stepper">
                <span className="km-eq-lbl">{t('trpg.attr.hit')}</span>
                <div className="km-eq-step-ctl">
                  <button
                    type="button"
                    className="km-eq-step-btn"
                    disabled={effectiveBusy || draft.hit <= -5}
                    aria-label={`${t('trpg.attr.hit')} -1`}
                    onClick={() => setDraft((p) => (p ? { ...p, hit: Math.max(-5, p.hit - 1) } : p))}
                  >
                    −
                  </button>
                  <b className="km-eq-step-val">{draft.hit >= 0 ? `+${draft.hit}` : draft.hit}</b>
                  <button
                    type="button"
                    className="km-eq-step-btn"
                    disabled={effectiveBusy || draft.hit >= 5}
                    aria-label={`${t('trpg.attr.hit')} +1`}
                    onClick={() => setDraft((p) => (p ? { ...p, hit: Math.min(5, p.hit + 1) } : p))}
                  >
                    +
                  </button>
                </div>
              </div>

              <div className="km-eq-stepper">
                <span className="km-eq-lbl">{t('trpg.attr.ac')}</span>
                <div className="km-eq-step-ctl">
                  <button
                    type="button"
                    className="km-eq-step-btn"
                    disabled={effectiveBusy || draft.ac <= -5}
                    aria-label={`${t('trpg.attr.ac')} -1`}
                    onClick={() => setDraft((p) => (p ? { ...p, ac: Math.max(-5, p.ac - 1) } : p))}
                  >
                    −
                  </button>
                  <b className="km-eq-step-val">{draft.ac >= 0 ? `+${draft.ac}` : draft.ac}</b>
                  <button
                    type="button"
                    className="km-eq-step-btn"
                    disabled={effectiveBusy || draft.ac >= 5}
                    aria-label={`${t('trpg.attr.ac')} +1`}
                    onClick={() => setDraft((p) => (p ? { ...p, ac: Math.min(5, p.ac + 1) } : p))}
                  >
                    +
                  </button>
                </div>
              </div>

              <div className="km-eq-field km-eq-dmg">
                <label className="km-eq-lbl" htmlFor={`${idPrefix}-dmg`}>
                  {t('equip.edit.dmgLabel')}
                </label>
                <input
                  id={`${idPrefix}-dmg`}
                  type="text"
                  className="km-eq-input"
                  maxLength={32}
                  value={draft.dmg}
                  disabled={effectiveBusy}
                  placeholder={t(target.slot === 'weapon' ? 'equip.edit.dmgWeaponPh' : 'equip.edit.dmgBonusPh')}
                  onChange={(e) => setDraft((p) => (p ? { ...p, dmg: e.target.value } : p))}
                />
              </div>
            </div>

            <div className="km-eq-field">
              <label className="km-eq-lbl" htmlFor={`${idPrefix}-fx`}>
                <span>{t('equip.edit.fxLabel')}</span>
                <span className={'km-eq-count' + (draft.fx.length > FX_MAX ? ' is-warn' : '')}>
                  {draft.fx.length}/{FX_MAX}
                </span>
              </label>
              <textarea
                id={`${idPrefix}-fx`}
                className="km-eq-input km-eq-textarea"
                rows={2}
                maxLength={Math.max(FX_MAX, draft.fx.length)}
                value={draft.fx}
                disabled={effectiveBusy}
                placeholder={t('equip.edit.fxPh')}
                onChange={(e) => setDraft((p) => (p ? { ...p, fx: e.target.value } : p))}
              />
              <span className="km-eq-hint">{t('equip.edit.fxHint')}</span>
            </div>

            <div className="km-eq-field">
              <span className="km-eq-lbl">{t('shop.customComboLabel')}</span>
              <div className="km-eq-chips">
                {(
                  [
                    ['', 'shop.customComboNone'],
                    ['hit', 'trpg.comboGain.hit'],
                    ['crit', 'trpg.comboGain.crit'],
                  ] as const
                ).map(([val, lk]) => (
                  <button
                    key={val || 'none'}
                    type="button"
                    className={'km-eq-chip' + (draft.combo_gain === val ? ' is-on' : '')}
                    aria-pressed={draft.combo_gain === val}
                    disabled={effectiveBusy}
                    onClick={() => setDraft((p) => (p ? { ...p, combo_gain: val } : p))}
                  >
                    {t(lk)}
                  </button>
                ))}
              </div>
            </div>

            {(peers.length > 0 || extraCover || extraRedirect) && (
              <div className="km-eq-share-grid">
                <div className="km-eq-field">
                  <label className="km-eq-lbl" htmlFor={`${idPrefix}-cover`}>
                    {t('equip.edit.coverLabel')}
                  </label>
                  <span className="km-eq-select-wrap">
                    <select
                      id={`${idPrefix}-cover`}
                      className="km-eq-select"
                      value={draft.cover}
                      disabled={effectiveBusy}
                      onChange={(e) => setDraft((p) => (p ? { ...p, cover: e.target.value } : p))}
                    >
                      <option value="">{t('equip.edit.noneOption')}</option>
                      {peers.map((peer) => (
                        <option key={peer.key} value={peer.key}>
                          {peer.name}
                        </option>
                      ))}
                      {extraCover && <option value={extraCover}>{extraCover}</option>}
                    </select>
                    <UiIcon name="chevron-down" size={15} className="km-eq-select-caret" />
                  </span>
                </div>

                <div className="km-eq-field">
                  <label className="km-eq-lbl" htmlFor={`${idPrefix}-redirect`}>
                    {t('equip.edit.redirectLabel')}
                  </label>
                  <span className="km-eq-select-wrap">
                    <select
                      id={`${idPrefix}-redirect`}
                      className="km-eq-select"
                      value={draft.redirect}
                      disabled={effectiveBusy}
                      onChange={(e) => setDraft((p) => (p ? { ...p, redirect: e.target.value } : p))}
                    >
                      <option value="">{t('equip.edit.noneOption')}</option>
                      {peers.map((peer) => (
                        <option key={peer.key} value={peer.key}>
                          {peer.name}
                        </option>
                      ))}
                      {extraRedirect && <option value={extraRedirect}>{extraRedirect}</option>}
                    </select>
                    <UiIcon name="chevron-down" size={15} className="km-eq-select-caret" />
                  </span>
                </div>
              </div>
            )}

            <div className="km-eq-field">
              <span className="km-eq-lbl">{t('equip.edit.triggersLabel')}</span>
              <div className="km-eq-chips">
                {TRIGGER_FIELDS.map((field) => {
                  const meta = TRIGGER_META[field];
                  const on = draft.triggers[field].enabled;
                  return (
                    <button
                      key={field}
                      type="button"
                      className={'km-eq-chip' + (on ? ' is-on' : '')}
                      aria-pressed={on}
                      disabled={effectiveBusy}
                      onClick={() => updateTrigger(field, { enabled: !on })}
                    >
                      <UiIcon name={on ? 'check' : 'plus'} size={11} /> {t(meta.labelKey)}
                    </button>
                  );
                })}
              </div>

              <div className="km-eq-trig-list">
                {TRIGGER_FIELDS.map((field) => {
                  const td = draft.triggers[field];
                  if (!td.enabled) return null;
                  const meta = TRIGGER_META[field];
                  const evLabel = t(meta.labelKey);
                  const preview = formatTriggerEffect(field, td, t);
                  const canDec = td.hp === 0 ? meta.hpMin < 0 : td.hp > meta.hpMin || td.hp === 1;
                  const canInc = td.hp === 0 ? meta.hpMax > 0 : td.hp < meta.hpMax || td.hp === -1;
                  return (
                    <div key={field} className="km-eq-trig-card" data-testid={`equip-trig-${field}`}>
                      <div className="km-eq-trig-head">
                        <span className={`kc-badge ${meta.tone}`}>{evLabel}</span>
                        <span className={'kc-badge ' + (preview.flavorOnly ? 'kc-badge-tag' : meta.tone)}>
                          {preview.summary}
                        </span>
                        <button
                          type="button"
                          className="km-eq-trig-rm"
                          disabled={effectiveBusy}
                          aria-label={t('equip.edit.triggerRemoveAria', { event: evLabel })}
                          onClick={() => updateTrigger(field, { enabled: false })}
                        >
                          <UiIcon name="close" size={12} />
                        </button>
                      </div>

                      <div className="km-eq-trig-mech">
                        <label className="km-eq-trig-sub">
                          <span>{t('equip.edit.triggerStatusLabel')}</span>
                          <span className="km-eq-select-wrap">
                            <select
                              className="km-eq-select km-eq-select-sm"
                              aria-label={`${evLabel} ${t('equip.edit.triggerStatusLabel')}`}
                              value={td.status}
                              disabled={effectiveBusy}
                              onChange={(e) => updateTrigger(field, { status: e.target.value })}
                            >
                              <option value="">{t('equip.edit.triggerStatusNone')}</option>
                              {meta.statuses.map((st) => (
                                <option key={st} value={st}>
                                  {t(STATUS_LABEL_KEYS[st])}
                                </option>
                              ))}
                            </select>
                            <UiIcon name="chevron-down" size={14} className="km-eq-select-caret" />
                          </span>
                        </label>

                        <div className="km-eq-trig-sub">
                          <span>
                            {t('equip.edit.triggerHpLabel')} ({meta.hpMin}..{meta.hpMax > 0 ? `+${meta.hpMax}` : meta.hpMax})
                          </span>
                          <div className="km-eq-step-ctl km-eq-step-ctl-sm">
                            <button
                              type="button"
                              className="km-eq-step-btn"
                              disabled={effectiveBusy || !canDec}
                              aria-label={`${evLabel} HP -1`}
                              onClick={() => updateTrigger(field, { hp: stepTriggerHp(td.hp, -1, meta.hpMin, meta.hpMax) })}
                            >
                              −
                            </button>
                            <b className="km-eq-step-val">
                              {td.hp === 0 ? t('equip.edit.triggerHpNone') : td.hp > 0 ? `+${td.hp}` : td.hp}
                            </b>
                            <button
                              type="button"
                              className="km-eq-step-btn"
                              disabled={effectiveBusy || !canInc}
                              aria-label={`${evLabel} HP +1`}
                              onClick={() => updateTrigger(field, { hp: stepTriggerHp(td.hp, 1, meta.hpMin, meta.hpMax) })}
                            >
                              +
                            </button>
                          </div>
                        </div>
                      </div>

                      <input
                        type="text"
                        className="km-eq-input"
                        maxLength={Math.max(TRIG_TEXT_MAX, td.text.length)}
                        aria-label={`${evLabel} ${t('equip.edit.triggersLabel')}`}
                        value={td.text}
                        disabled={effectiveBusy}
                        placeholder={t('equip.edit.triggerTextPh')}
                        onChange={(e) => updateTrigger(field, { text: e.target.value })}
                      />
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="km-eq-field">
              <label className="km-eq-lbl" htmlFor={`${idPrefix}-req`}>
                <span>{t('equip.edit.customReqLabel')}</span>
                <span className={'km-eq-count' + (draft.custom_req.length > REQ_MAX ? ' is-warn' : '')}>
                  {draft.custom_req.length}/{REQ_MAX}
                </span>
              </label>
              <input
                id={`${idPrefix}-req`}
                type="text"
                className="km-eq-input"
                maxLength={Math.max(REQ_MAX, draft.custom_req.length)}
                value={draft.custom_req}
                disabled={effectiveBusy}
                placeholder={t('equip.edit.customReqPh')}
                onChange={(e) => setDraft((p) => (p ? { ...p, custom_req: e.target.value } : p))}
              />
            </div>

            <div className="km-eq-field">
              <label className="km-eq-lbl" htmlFor={`${idPrefix}-vis`}>
                <span>{t('equip.edit.visualLabel')}</span>
                <span className={'km-eq-count' + (draft.visual.length > VISUAL_MAX ? ' is-warn' : '')}>
                  {draft.visual.length}/{VISUAL_MAX}
                </span>
              </label>
              <input
                id={`${idPrefix}-vis`}
                type="text"
                className="km-eq-input"
                maxLength={Math.max(VISUAL_MAX, draft.visual.length)}
                value={draft.visual}
                disabled={effectiveBusy}
                placeholder={t('equip.edit.visualPh')}
                onChange={(e) => setDraft((p) => (p ? { ...p, visual: e.target.value } : p))}
              />
            </div>

            {error && (
              <div className="km-inline-msg is-err" role="alert">
                {error}
              </div>
            )}

            <div className="km-eq-actions">
              <button type="button" className="km-btn km-btn-ghost" disabled={effectiveBusy} onClick={close}>
                {t('equip.edit.cancel')}
              </button>
              <button type="submit" className="km-btn km-btn-primary" disabled={effectiveBusy || !draft.name.trim()}>
                <UiIcon name="check" size={14} /> {effectiveBusy ? t('equip.edit.saving') : t('equip.edit.save')}
              </button>
            </div>
          </form>
        )}
      </Sheet>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(sheetNode, document.body) : sheetNode;
}
