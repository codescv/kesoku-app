import type { MessageKey } from '@kesoku/ui';
import { isObj, num, pick } from '../../cards/util';

export type EquipSlot = 'weapon' | 'armor' | 'accessory';
export type TriggerField = 'on_crit' | 'on_miss' | 'on_hit' | 'on_dodge';
export type TriggerKind = 'crit' | 'miss' | 'hit' | 'dodge';
export type TriggerStatus = 'exposed' | 'staggered' | 'weakened' | 'buffed';

export interface TriggerObj {
  text: string;
  status?: string;
  hp?: number;
}

export interface TriggerMeta {
  field: TriggerField;
  kind: TriggerKind;
  statuses: readonly TriggerStatus[];
  hpMin: number;
  hpMax: number;
  /** Narrower bounds enforced by `gm shop checkout` (`shop.py`). */
  shopHpMin: number;
  shopHpMax: number;
  labelKey: MessageKey;
  tone: string;
}

export const TRIGGER_FIELDS: readonly TriggerField[] = ['on_crit', 'on_miss', 'on_hit', 'on_dodge'];

export const TRIGGER_META: Record<TriggerField, TriggerMeta> = {
  on_crit: {
    field: 'on_crit',
    kind: 'crit',
    statuses: ['exposed', 'staggered', 'weakened'],
    hpMin: 1,
    hpMax: 10,
    shopHpMin: 1,
    shopHpMax: 8,
    labelKey: 'trpg.equipTag.crit',
    tone: 'kc-badge-primary',
  },
  on_miss: {
    field: 'on_miss',
    kind: 'miss',
    statuses: ['exposed', 'weakened'],
    hpMin: -10,
    hpMax: -1,
    shopHpMin: -8,
    shopHpMax: -1,
    labelKey: 'trpg.equipTag.miss',
    tone: 'kc-badge-warn',
  },
  on_hit: {
    field: 'on_hit',
    kind: 'hit',
    statuses: ['exposed', 'staggered', 'weakened'],
    hpMin: -10,
    hpMax: 10,
    shopHpMin: -8,
    shopHpMax: 8,
    labelKey: 'trpg.equipTag.hit',
    tone: 'kc-badge-accent',
  },
  on_dodge: {
    field: 'on_dodge',
    kind: 'dodge',
    statuses: ['exposed', 'weakened', 'buffed'],
    hpMin: 1,
    hpMax: 10,
    shopHpMin: 1,
    shopHpMax: 8,
    labelKey: 'trpg.equipTag.dodge',
    tone: 'kc-badge-mode',
  },
};

export const STATUS_LABEL_KEYS: Record<TriggerStatus, MessageKey> = {
  exposed: 'trpg.status.exposed',
  staggered: 'trpg.status.staggered',
  weakened: 'trpg.status.weakened',
  buffed: 'trpg.status.buffed',
};

export const EQUIP_SLOT_KEYS: Record<EquipSlot, MessageKey> = {
  weapon: 'trpg.slot.weapon',
  armor: 'trpg.slot.armor',
  accessory: 'trpg.slot.accessory',
};

export type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

/** Parse `{ text, status, hp }` or a legacy plain-string trigger. Returns null when `text` is blank (matches `triggers.py:fire`). */
export function parseTrigger(raw: unknown): TriggerObj | null {
  if (typeof raw === 'string') {
    const text = raw.trim();
    return text ? { text } : null;
  }
  if (!isObj(raw)) return null;
  const text = pick(raw, 'text');
  if (!text) return null;
  const status = pick(raw, 'status');
  const hp = num(raw.hp);
  return {
    text,
    ...(status ? { status } : {}),
    ...(hp !== null && hp !== 0 ? { hp: Math.trunc(hp) } : {}),
  };
}

/** Step a trigger HP delta within `[min, max]` while treating `0` as "none" (disabled). */
export function stepTriggerHp(current: number, dir: -1 | 1, min: number, max: number): number {
  const cur = Math.trunc(current);
  if (cur === 0) {
    if (dir > 0) return max > 0 ? Math.max(1, min) : 0;
    return min < 0 ? Math.min(-1, max) : 0;
  }
  const next = cur + dir;
  if (next === 0) return 0;
  if (next < min) return min;
  if (next > max) return max;
  if (dir > 0 && cur < 0 && max < 0) return Math.min(max, next);
  if (dir < 0 && cur > 0 && min > 0) return Math.max(min, next);
  return next;
}

/** Clamp a raw HP number onto `{0} ∪ [min, max]` (`0` = disabled). */
export function clampTriggerHp(raw: number, min: number, max: number): number {
  if (!Number.isFinite(raw) || Math.trunc(raw) === 0) return 0;
  const n = Math.trunc(raw);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

export function isAllowedTriggerStatus(field: TriggerField, status: string): status is TriggerStatus {
  return (TRIGGER_META[field].statuses as readonly string[]).includes(status);
}

/**
 * Format the concrete mechanical effect of a trigger matching `band/skills/gm/gm/triggers.py:fire`.
 * Returns `flavorOnly: true` when neither `status` nor non-zero `hp` is set.
 */
export function formatTriggerEffect(
  field: TriggerField,
  trig: Pick<TriggerObj, 'status' | 'hp'>,
  t: TranslateFn,
): { summary: string; flavorOnly: boolean } {
  const parts: string[] = [];
  const rawStatus = typeof trig.status === 'string' ? trig.status.trim().toLowerCase() : '';
  const hp = typeof trig.hp === 'number' && Number.isFinite(trig.hp) ? Math.trunc(trig.hp) : 0;

  if (rawStatus) {
    const statusLabel = isAllowedTriggerStatus(field, rawStatus)
      ? t(STATUS_LABEL_KEYS[rawStatus])
      : rawStatus in STATUS_LABEL_KEYS
        ? t(STATUS_LABEL_KEYS[rawStatus as TriggerStatus])
        : rawStatus;
    if (field === 'on_miss') {
      parts.push(t('equip.effect.selfStatus1t', { status: statusLabel }));
    } else if (field === 'on_crit') {
      parts.push(t('equip.effect.enemyStatus', { status: statusLabel }));
    } else if (field === 'on_hit') {
      parts.push(t('equip.effect.attackerStatus', { status: statusLabel }));
    } else if (rawStatus === 'buffed') {
      parts.push(t('equip.effect.selfStatus1t', { status: statusLabel }));
    } else {
      parts.push(t('equip.effect.attackerStatus', { status: statusLabel }));
    }
  }

  const effectiveHp =
    (field === 'on_miss' && hp < 0) ||
    ((field === 'on_crit' || field === 'on_dodge') && hp > 0) ||
    (field === 'on_hit' && hp !== 0)
      ? hp
      : 0;
  if (effectiveHp !== 0) {
    const delta = effectiveHp > 0 ? `+${effectiveHp}` : String(effectiveHp);
    parts.push(t('equip.effect.selfHp', { delta }));
  }

  if (!parts.length) {
    return { summary: t('equip.effect.flavorOnly'), flavorOnly: true };
  }
  return { summary: parts.join(' · '), flavorOnly: false };
}
