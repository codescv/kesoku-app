import { LIMITS, type ModeId, type RuleRecord } from '@kesoku/protocol';
import { normalizeModeId } from '@kesoku/hud';
import { modeMeta, t, type ResolvedLocale } from '@kesoku/ui';

export const RULES_FILE = 'game/rules.json';
export const INSTANCES_FILE = 'game/instances.json';
export const GAMES_FILE = 'game/games.json';

export const RULE_TEXT_MAX_BYTES = LIMITS.RULE_TEXT_MAX_BYTES;
export const RULE_TEXT_WARN_BYTES = 480;
export const RULE_REASON_MAX_CHARS = LIMITS.RULE_REASON_MAX_CHARS;

const SCOPE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const encoder = new TextEncoder();

/** UTF-8 byte length of `str` (matches protocol / engine 600-byte validation). */
export function utf8ByteLength(str: string): number {
  return encoder.encode(str).length;
}

export function isValidRuleScope(scope: string): boolean {
  return SCOPE_RE.test(scope);
}

export interface ParsedHouseRules {
  counter: number;
  all: RuleRecord[];
  active: RuleRecord[];
  retired: RuleRecord[];
}

function asObject(v: unknown): Record<string, unknown> | null {
  if (typeof v === 'string') {
    try {
      const parsed: unknown = JSON.parse(v);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function normalizeRule(raw: unknown): RuleRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  const text = typeof r.text === 'string' ? r.text : '';
  if (!id || !text) return null;
  const rawScope = typeof r.scope === 'string' && r.scope.trim() ? r.scope.trim() : 'global';
  const rawVersion = typeof r.version === 'number' && Number.isFinite(r.version) && r.version >= 1 ? Math.floor(r.version) : 1;
  const status: 'active' | 'retired' = r.status === 'retired' ? 'retired' : 'active';
  const rec: RuleRecord = {
    ...r,
    id,
    version: rawVersion,
    scope: rawScope,
    status,
    text,
    pinned: Boolean(r.pinned),
  };
  if (typeof r.turn === 'number' && Number.isFinite(r.turn) && r.turn >= 0) {
    rec.turn = Math.floor(r.turn);
  } else {
    delete rec.turn;
  }
  if (typeof r.retire_reason === 'string' && r.retire_reason.trim()) {
    rec.retire_reason = r.retire_reason.trim();
  } else {
    delete rec.retire_reason;
  }
  return rec;
}

/**
 * Safely parse `stateFiles['game/rules.json']`.
 * Active rules are stably sorted with pinned rules first, then original order.
 */
export function parseHouseRules(stateFiles: Record<string, unknown> | undefined | null): ParsedHouseRules {
  const raw = stateFiles?.[RULES_FILE];
  let list: unknown[] = [];
  let counter = 0;

  if (Array.isArray(raw)) {
    list = raw;
  } else {
    const obj = asObject(raw);
    if (obj) {
      if (Array.isArray(obj.rules)) list = obj.rules;
      if (typeof obj.counter === 'number' && Number.isFinite(obj.counter) && obj.counter >= 0) {
        counter = Math.floor(obj.counter);
      }
    }
  }

  const all: RuleRecord[] = [];
  const activeIndexed: Array<{ rule: RuleRecord; index: number }> = [];
  const retired: RuleRecord[] = [];

  for (let i = 0; i < list.length; i += 1) {
    const rule = normalizeRule(list[i]);
    if (!rule) continue;
    all.push(rule);
    if (rule.status === 'retired') {
      retired.push(rule);
    } else {
      activeIndexed.push({ rule, index: i });
    }
  }

  activeIndexed.sort((a, b) => {
    const pinDiff = Number(Boolean(b.rule.pinned)) - Number(Boolean(a.rule.pinned));
    return pinDiff !== 0 ? pinDiff : a.index - b.index;
  });

  return {
    counter: Math.max(counter, all.length),
    all,
    active: activeIndexed.map((x) => x.rule),
    retired,
  };
}

function collectInstanceRecords(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) {
    return raw.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)));
  }
  const obj = asObject(raw);
  if (!obj) return [];
  if (Array.isArray(obj.instances)) {
    return collectInstanceRecords(obj.instances);
  }
  const out: Array<Record<string, unknown>> = [];
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(v as Record<string, unknown>);
    }
  }
  return out;
}

function isInstanceActive(rec: Record<string, unknown>): boolean {
  if (rec.active === false || rec.archived === true) return false;
  if (typeof rec.status === 'string') {
    const st = rec.status.toLowerCase();
    if (st === 'stopped' || st === 'archived' || st === 'ended' || st === 'closed' || st === 'inactive') {
      return false;
    }
  }
  return true;
}

/** True when `game/games.json` (or `game/instances.json`) has been materialized in `stateFiles`. */
export function hasGamesManifest(stateFiles: Record<string, unknown> | undefined | null): boolean {
  if (!stateFiles) return false;
  return (
    (GAMES_FILE in stateFiles && stateFiles[GAMES_FILE] !== undefined && stateFiles[GAMES_FILE] !== null) ||
    (INSTANCES_FILE in stateFiles && stateFiles[INSTANCES_FILE] !== undefined && stateFiles[INSTANCES_FILE] !== null)
  );
}

function getActiveInstances(stateFiles: Record<string, unknown> | undefined | null): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  // Read `game/games.json` first (engine truth), plus `game/instances.json` if present.
  for (const key of [GAMES_FILE, INSTANCES_FILE]) {
    const records = collectInstanceRecords(stateFiles?.[key]);
    for (const rec of records) {
      if (isInstanceActive(rec)) out.push(rec);
    }
  }
  return out;
}

/**
 * Mirror `band`'s `active_scope_keys(staging_dir)` 1:1:
 * `'global'` plus every active instance's `game`, `short`, and `id` from `game/games.json`.
 * Falls back to `modeId` (when non-chat) ONLY when no games manifest exists yet (deferred start before turn 1).
 */
export function getVisibleScopeKeys(
  stateFiles: Record<string, unknown> | undefined | null,
  modeId?: ModeId | string | null,
): Set<string> {
  const keys = new Set<string>(['global']);
  const manifestPresent = hasGamesManifest(stateFiles);
  for (const rec of getActiveInstances(stateFiles)) {
    for (const field of ['game', 'short', 'id'] as const) {
      const val = typeof rec[field] === 'string' ? (rec[field] as string).trim() : '';
      if (val) keys.add(val);
    }
  }
  if (!manifestPresent && modeId && modeId !== 'chat' && SCOPE_RE.test(modeId)) {
    keys.add(modeId);
  }
  return keys;
}

/** True when `rule.scope` is currently rendered into `context/50-rules.md` by the engine. */
export function isRuleScopeVisible(rule: Pick<RuleRecord, 'scope'>, visibleScopes: ReadonlySet<string>): boolean {
  const sc = (rule.scope || 'global').trim() || 'global';
  return visibleScopes.has(sc);
}

/** Count active rules whose scope is currently visible (matches what the engine injects). */
export function countVisibleActiveRules(
  stateFiles: Record<string, unknown> | undefined | null,
  modeId?: ModeId | string | null,
): number {
  const { active } = parseHouseRules(stateFiles);
  if (!active.length) return 0;
  const visible = getVisibleScopeKeys(stateFiles, modeId);
  return active.filter((r) => isRuleScopeVisible(r, visible)).length;
}

/**
 * Extract valid, deduplicated rule scopes for the dropdown:
 * `'global'` first, followed by active instance game names (`game/games.json` & `game/instances.json`),
 * falling back to `modeId` ONLY when no games manifest exists yet (so stopped games are never offered).
 * When `existingRules` is supplied, valid scopes referenced by those rules are appended.
 */
export function extractAvailableScopes(
  stateFiles: Record<string, unknown> | undefined | null,
  modeId?: ModeId | string | null,
  existingRules?: readonly RuleRecord[],
): string[] {
  const seen = new Set<string>(['global']);
  const out: string[] = ['global'];

  const add = (candidate: unknown) => {
    if (typeof candidate !== 'string') return;
    const s = candidate.trim();
    if (!s || seen.has(s) || !SCOPE_RE.test(s)) return;
    seen.add(s);
    out.push(s);
  };

  const manifestPresent = hasGamesManifest(stateFiles);
  for (const rec of getActiveInstances(stateFiles)) {
    add(rec.game ?? rec.short ?? rec.name);
  }

  if (!manifestPresent && modeId && modeId !== 'chat') {
    add(modeId);
  }

  if (existingRules) {
    for (const r of existingRules) add(r.scope);
  }

  return out;
}

/** Localize a scope identifier for display (`'global'` → Session-wide; known modes → mode title; else raw). */
export function formatScopeLabel(scope: string, locale?: ResolvedLocale): string {
  if (!scope || scope === 'global') return t('rules.scopeGlobal', undefined, locale);
  const modeId = normalizeModeId(scope);
  if (modeId) return modeMeta(modeId, locale).title;
  return scope;
}

export interface TombstoneConflict {
  id: string;
  text: string;
}

/** Extract `{ id, text }` from an `RpcError` carrying `RULE_TOMBSTONE_CONFLICT`. */
export function extractTombstoneConflict(err: unknown): TombstoneConflict | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: unknown; details?: unknown };
  if (e.code !== 'RULE_TOMBSTONE_CONFLICT') return null;
  const d =
    e.details && typeof e.details === 'object' && !Array.isArray(e.details)
      ? (e.details as Record<string, unknown>)
      : {};
  const id = typeof d.tombstone_id === 'string' && d.tombstone_id.trim() ? d.tombstone_id.trim() : '';
  const text = typeof d.tombstone_text === 'string' ? d.tombstone_text : '';
  return { id, text };
}

/** True when a keyboard event originates from an active IME composition session. */
export function isImeEvent(e: {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}): boolean {
  return Boolean(e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229);
}
