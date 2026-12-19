import {
  AVATAR_STYLE_PRESETS,
  LIMITS,
  MODEL_CATALOG,
  MODE_IDS,
  THINKING_LEVELS,
  type AvatarStylePreset,
  type EngineConfig,
  type EngineVoicePreset,
  type ModelCatalogEntry,
  type ModeId,
  type ThinkingLevel,
} from '@kesoku/protocol';
import { getModeList, modeMeta, type ModeMeta, type ResolvedLocale } from '@kesoku/ui';
import { VOICE_PRESETS } from '../features/persona/model';

const KNOWN_MODE_SET: ReadonlySet<string> = new Set(MODE_IDS);

export type LimitKey = keyof typeof LIMITS;

/** Active model catalog: server-sent `engine_config.models` in configured order, or built-in fallback. */
export function resolveModelCatalog(cfg: EngineConfig | null | undefined): readonly ModelCatalogEntry[] {
  if (cfg?.models && cfg.models.length > 0) return cfg.models;
  return MODEL_CATALOG;
}

/** Find one catalog entry by model_name in the active catalog or built-in fallback catalog. */
export function findCatalogEntry(
  modelName: string | undefined,
  catalog?: readonly ModelCatalogEntry[],
): ModelCatalogEntry | undefined {
  if (!modelName) return undefined;
  return catalog?.find((x) => x.model_name === modelName) ?? MODEL_CATALOG.find((x) => x.model_name === modelName);
}

/** Supported thinking levels for one model entry (defaults to all 4 levels when omitted). */
export function resolveThinkingLevels(model: Pick<ModelCatalogEntry, 'thinking_levels'> | null | undefined): readonly ThinkingLevel[] {
  if (model?.thinking_levels && model.thinking_levels.length > 0) return model.thinking_levels;
  return THINKING_LEVELS;
}

/** Engine's configured default role id (or null when offline / older engine). */
export function resolveDefaultRole(cfg: EngineConfig | null | undefined): string | null {
  const r = cfg?.default_role?.trim();
  return r || null;
}

/** Active avatar style presets: server-sent list, or built-in 4 presets. */
export function resolveAvatarStylePresets(cfg: EngineConfig | null | undefined): readonly AvatarStylePreset[] {
  if (cfg?.avatar_style_presets && cfg.avatar_style_presets.length > 0) return cfg.avatar_style_presets;
  return AVATAR_STYLE_PRESETS;
}

/** Active voice presets for persona binding: server-sent list, or built-in fallback. */
export function resolveVoicePresets(cfg: EngineConfig | null | undefined): readonly EngineVoicePreset[] {
  if (cfg?.voice_presets && cfg.voice_presets.length > 0) return cfg.voice_presets;
  return VOICE_PRESETS;
}

/** Format an unknown `snake_case` preset slug into a readable label (e.g. `oil_painting` -> `Oil Painting`). */
export function formatPresetSlug(slug: string): string {
  return slug
    .split(/[_-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ') || slug;
}

/**
 * Enabled launchable modes in server-configured order. Known built-in modes keep their rich localized
 * `modeMeta` (icon, palette, subtitle); extra server-defined modes render with a clean generic tile.
 */
export function resolveEnabledModeList(cfg: EngineConfig | null | undefined, locale?: ResolvedLocale): ModeMeta[] {
  if (!cfg?.modes || cfg.modes.length === 0) return getModeList(locale);
  const chatBase = modeMeta('chat', locale);
  const seen = new Set<string>();
  const out: ModeMeta[] = [];
  for (const m of cfg.modes) {
    if (!m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    if (KNOWN_MODE_SET.has(m.id)) {
      out.push(modeMeta(m.id, locale));
    } else {
      out.push({
        ...chatBase,
        id: m.id as ModeId,
        title: (m.title || '').trim() || formatPresetSlug(m.id),
        short: (m.title || '').trim() || formatPresetSlug(m.id),
        subtitle: '',
      });
    }
  }
  return out.length > 0 ? out : getModeList(locale);
}

/** Enabled mode IDs in server-configured order (falling back to the built-in 8 `MODE_IDS`). */
export function resolveEnabledModeIds(cfg: EngineConfig | null | undefined): string[] {
  if (!cfg?.modes || cfg.modes.length === 0) return [...MODE_IDS];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const m of cfg.modes) {
    if (m.id && !seen.has(m.id)) {
      seen.add(m.id);
      ids.push(m.id);
    }
  }
  return ids.length > 0 ? ids : [...MODE_IDS];
}

/** Server-configured numeric protocol/UI limit with built-in `LIMITS` fallback. */
export function resolveLimit(cfg: EngineConfig | null | undefined, key: LimitKey): number {
  const v = cfg?.limits?.[key];
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v);
  return LIMITS[key];
}

/** Read a mode's server-configured enum options from `engine_config.modes[].prefs_schema[prefKey]`. */
export function resolveModePrefEnum(
  cfg: EngineConfig | null | undefined,
  modeId: string,
  prefKey: string,
  fallback: readonly string[] = [],
): readonly string[] {
  const mode = cfg?.modes?.find((m) => m.id === modeId);
  const spec = mode?.prefs_schema?.[prefKey];
  if (Array.isArray(spec) && spec.length > 0 && spec.every((x) => typeof x === 'string')) {
    return spec as string[];
  }
  return fallback;
}
