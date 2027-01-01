import { useEffect, useMemo, useRef, useState } from 'react';
import type { LlmOverride, ModelCatalogEntry, ThinkingLevel } from '@kesoku/protocol';
import { ModeIcon, Segmented, UiIcon, useLocale, useT } from '@kesoku/ui';
import { thinkingLevelLabel } from '../../app/TopBar';
import { kesoku } from '../../lib/client';
import {
  findCatalogEntry,
  resolveEnabledModeList,
  resolveModelCatalog,
  resolveThinkingLevels,
} from '../../lib/engineConfig';
import { actions, DEFAULT_SETTINGS, useStore } from '../../lib/store';

const DEFAULT_LEXICAL_FALLBACK = 'gemini-3.5-flash-lite';

function clampThinkingLevel(level: string | undefined, entry: ModelCatalogEntry | undefined): ThinkingLevel {
  const supported = resolveThinkingLevels(entry);
  if (level && supported.includes(level as ThinkingLevel)) return level as ThinkingLevel;
  if (supported.includes('low')) return 'low';
  return supported[0] ?? 'low';
}

function sameOverride(a: LlmOverride | null | undefined, b: LlmOverride | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    (a.model_name ?? '') === (b.model_name ?? '') &&
    (a.llm ?? '') === (b.llm ?? '') &&
    (a.thinking_level ?? '') === (b.thinking_level ?? '')
  );
}

function sameModeOverrides(
  a: Record<string, LlmOverride>,
  b: Record<string, LlmOverride>,
  modeIds: readonly string[],
): boolean {
  for (const id of modeIds) {
    if (!sameOverride(a[id], b[id])) return false;
  }
  return true;
}

export function ModelSettingsPage({ onBack }: { onBack: () => void }) {
  const locale = useLocale();
  const tr = useT();
  const conn = useStore((s) => s.conn);
  const engineConfig = useStore((s) => s.engineConfig);
  const engineDefaultModel = useStore((s) => s.engineDefaultModel);
  const lexicalModel = useStore((s) => s.lexicalModel);
  const modeDefaultLlms = useStore((s) => s.modeDefaultLlms);
  const configDefaultModel = useStore((s) => s.configDefaultModel);
  const configLexicalModel = useStore((s) => s.configLexicalModel);
  const configModeDefaultLlms = useStore((s) => s.configModeDefaultLlms);
  const [saving, setSaving] = useState(false);
  const mountedRef = useRef(true);
  const savingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const catalog = useMemo(() => resolveModelCatalog(engineConfig), [engineConfig]);
  const modes = useMemo(() => resolveEnabledModeList(engineConfig, locale), [engineConfig, locale]);
  const canEdit = conn.status === 'online' && conn.engineOnline;

  const currentDefault: LlmOverride = engineDefaultModel ?? DEFAULT_SETTINGS.defaultModel;
  const currentDefaultEntry = findCatalogEntry(currentDefault.model_name, catalog);
  const defaultThinkingLevels = resolveThinkingLevels(currentDefaultEntry);
  const currentDefaultThinking = clampThinkingLevel(currentDefault.thinking_level, currentDefaultEntry);

  const effectiveLexical = lexicalModel ?? configLexicalModel ?? DEFAULT_LEXICAL_FALLBACK;
  const lexicalOptions = useMemo(() => {
    const geminiModels = catalog.filter((m) => m.llm === 'gemini');
    if (effectiveLexical && !geminiModels.some((m) => m.model_name === effectiveLexical)) {
      return [
        ...geminiModels,
        {
          model_name: effectiveLexical,
          llm: 'gemini' as const,
          label: effectiveLexical,
          thinking_levels: ['minimal', 'low', 'medium', 'high'] as ThinkingLevel[],
          supports_explicit_cache: false,
        },
      ];
    }
    return geminiModels;
  }, [catalog, effectiveLexical]);

  const defaultSelectOptions = useMemo(() => {
    const curName = currentDefault.model_name;
    if (curName && !catalog.some((m) => m.model_name === curName)) {
      return [
        ...catalog,
        {
          model_name: curName,
          llm: (currentDefault.llm ?? 'gemini') as 'gemini' | 'claude',
          label: curName,
          thinking_levels: ['low', 'medium', 'high'] as ThinkingLevel[],
          supports_explicit_cache: false,
        },
      ];
    }
    return catalog;
  }, [catalog, currentDefault.llm, currentDefault.model_name]);

  const differsFromFactory = useMemo(() => {
    if (!configDefaultModel && !configLexicalModel && Object.keys(configModeDefaultLlms).length === 0) {
      return false;
    }
    if (configDefaultModel && !sameOverride(currentDefault, configDefaultModel)) return true;
    if (configLexicalModel && effectiveLexical !== configLexicalModel) return true;
    return !sameModeOverrides(
      modeDefaultLlms,
      configModeDefaultLlms,
      modes.map((m) => m.id),
    );
  }, [
    configDefaultModel,
    configLexicalModel,
    configModeDefaultLlms,
    currentDefault,
    effectiveLexical,
    modeDefaultLlms,
    modes,
  ]);

  const runSave = async (
    patch: Parameters<typeof kesoku.setLlmDefaults>[0],
    toastKey: 'settings.modelSaved' | 'settings.modelResetDone' = 'settings.modelSaved',
  ) => {
    const liveConn = useStore.getState().conn;
    if (liveConn.status !== 'online' || !liveConn.engineOnline || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await kesoku.setLlmDefaults(patch);
      actions.toast(tr(toastKey));
    } catch {
      actions.toast(tr('settings.modelSaveFailed'), 'error');
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const onDefaultModelChange = (modelName: string) => {
    if (modelName === (currentDefault.model_name ?? '')) return;
    const entry = findCatalogEntry(modelName, catalog);
    const nextThinking = clampThinkingLevel(currentDefault.thinking_level, entry);
    void runSave({
      default_llm: {
        llm: entry?.llm ?? (modelName.startsWith('claude') ? 'claude' : 'gemini'),
        model_name: modelName,
        thinking_level: nextThinking,
        stream: true,
      },
    });
  };

  const onDefaultThinkingChange = (level: ThinkingLevel) => {
    if (level === currentDefault.thinking_level) return;
    const modelName = currentDefault.model_name ?? defaultSelectOptions[0]?.model_name ?? 'gemini-4-hydrogen';
    const entry = findCatalogEntry(modelName, catalog);
    void runSave({
      default_llm: {
        llm: entry?.llm ?? currentDefault.llm ?? 'gemini',
        model_name: modelName,
        thinking_level: level,
        stream: true,
      },
    });
  };

  const onLexicalModelChange = (modelName: string) => {
    if (modelName === effectiveLexical) return;
    void runSave({ lexical_model: modelName });
  };

  const onModeModelChange = (modeId: string, modelName: string) => {
    const existing = modeDefaultLlms[modeId];
    if (modelName === (existing?.model_name ?? '')) return;
    if (!modelName) {
      void runSave({ mode_default_llms: { [modeId]: null } });
      return;
    }
    const entry = findCatalogEntry(modelName, catalog);
    const nextThinking = clampThinkingLevel(existing?.thinking_level ?? currentDefault.thinking_level, entry);
    void runSave({
      mode_default_llms: {
        [modeId]: {
          llm: entry?.llm ?? (modelName.startsWith('claude') ? 'claude' : 'gemini'),
          model_name: modelName,
          thinking_level: nextThinking,
          stream: true,
        },
      },
    });
  };

  const onModeThinkingChange = (modeId: string, level: ThinkingLevel) => {
    const existing = modeDefaultLlms[modeId];
    if (!existing?.model_name) return;
    if (level === existing.thinking_level) return;
    const entry = findCatalogEntry(existing.model_name, catalog);
    void runSave({
      mode_default_llms: {
        [modeId]: {
          llm: entry?.llm ?? existing.llm ?? 'gemini',
          model_name: existing.model_name,
          thinking_level: level,
          stream: true,
        },
      },
    });
  };

  return (
    <div className="k-screen k-settings" data-testid="settings-models-subpage">
      <header className="k-screen-head">
        <button
          type="button"
          className="k-icon-btn"
          data-testid="settings-subpage-back"
          aria-label={tr('common.back')}
          onClick={onBack}
        >
          <UiIcon name="arrow-left" size={22} />
        </button>
        <h1>{tr('settings.modelSection')}</h1>
        <button
          type="button"
          className="k-btn k-btn-sm k-btn-ghost k-screen-head-end"
          data-testid="model-settings-reset-btn"
          disabled={!canEdit || saving || !differsFromFactory}
          aria-busy={saving || undefined}
          onClick={() => {
            if (!differsFromFactory) return;
            void runSave({ reset: true }, 'settings.modelResetDone');
          }}
        >
          {tr('settings.resetDefaults')}
        </button>
      </header>
      <div className="k-screen-body">
        {!canEdit && (
          <p className="k-set-note k-set-offline-note" data-testid="model-settings-offline-note">
            {tr('settings.offlineReadOnly')}
          </p>
        )}

        <section className="k-set-card" data-testid="settings-default-model-card">
          <h2>
            <UiIcon name="spark" size={20} /> {tr('settings.defaultModel')}
          </h2>
          <label className="k-kv">
            <span>{tr('settings.defaultModel')}</span>
            <span className="k-select-wrap">
              <select
                aria-label={tr('settings.defaultModel')}
                data-testid="settings-default-model-select"
                disabled={!canEdit || saving}
                aria-busy={saving || undefined}
                value={currentDefault.model_name ?? ''}
                onChange={(e) => onDefaultModelChange(e.target.value)}
              >
                {defaultSelectOptions.map((m) => (
                  <option key={m.model_name} value={m.model_name}>
                    {m.label} ({m.model_name})
                  </option>
                ))}
              </select>
              <UiIcon name="chevron-down" size={15} className="k-select-caret" />
            </span>
          </label>
          <div className="k-kv k-kv-stack" data-testid="settings-default-model-thinking" aria-busy={saving || undefined}>
            <span>{tr('settings.thinkingLevel')}</span>
            <Segmented<ThinkingLevel>
              ariaLabel={tr('settings.thinkingLevel')}
              size="sm"
              disabled={!canEdit || saving}
              value={currentDefaultThinking}
              onChange={onDefaultThinkingChange}
              options={defaultThinkingLevels.map((l) => ({ value: l, label: thinkingLevelLabel(l) }))}
            />
          </div>
          <p className="k-set-note">{tr('settings.defaultModelHint')}</p>
        </section>

        <section className="k-set-card" data-testid="settings-lexical-model-card">
          <h2>
            <UiIcon name="globe" size={20} /> {tr('settings.lexicalFastModel')}
          </h2>
          <label className="k-kv">
            <span>{tr('settings.lexicalFastModel')}</span>
            <span className="k-select-wrap">
              <select
                aria-label={tr('settings.lexicalFastModel')}
                data-testid="settings-lexical-model-select"
                disabled={!canEdit || saving}
                aria-busy={saving || undefined}
                value={effectiveLexical}
                onChange={(e) => onLexicalModelChange(e.target.value)}
              >
                {lexicalOptions.map((m) => (
                  <option key={m.model_name} value={m.model_name}>
                    {m.label} ({m.model_name})
                  </option>
                ))}
              </select>
              <UiIcon name="chevron-down" size={15} className="k-select-caret" />
            </span>
          </label>
          <p className="k-set-note">{tr('settings.lexicalFastModelHint')}</p>
        </section>

        <section className="k-set-card" data-testid="settings-mode-models-card">
          <h2>
            <UiIcon name="sliders" size={20} /> {tr('settings.modeModelsSection')}
          </h2>
          <p className="k-set-note">{tr('settings.modeModelsHint')}</p>
          <div className="k-mode-model-rows">
            {modes.map((m) => {
              const modeOverride = modeDefaultLlms[m.id];
              const modeModelName = modeOverride?.model_name ?? '';
              const modeEntry = modeModelName ? findCatalogEntry(modeModelName, catalog) : undefined;
              const modeThinkingLevels = modeModelName ? resolveThinkingLevels(modeEntry) : [];
              const modeThinking = modeModelName ? clampThinkingLevel(modeOverride?.thinking_level, modeEntry) : undefined;
              const modeOptions =
                modeModelName && !catalog.some((c) => c.model_name === modeModelName)
                  ? [
                      ...catalog,
                      {
                        model_name: modeModelName,
                        llm: (modeOverride?.llm ?? 'gemini') as 'gemini' | 'claude',
                        label: modeModelName,
                        thinking_levels: ['low', 'medium', 'high'] as ThinkingLevel[],
                        supports_explicit_cache: false,
                      },
                    ]
                  : catalog;
              return (
                <div key={m.id} className="k-mode-model-row" data-testid={`mode-model-row-${m.id}`}>
                  <div className="k-mode-model-top">
                    <span className="k-policy-mode">
                      <ModeIcon mode={m.id} size={22} /> {m.title}
                    </span>
                    <span className="k-select-wrap">
                      <select
                        aria-label={m.title}
                        data-testid={`mode-model-select-${m.id}`}
                        disabled={!canEdit || saving}
                        aria-busy={saving || undefined}
                        value={modeModelName}
                        onChange={(e) => onModeModelChange(m.id, e.target.value)}
                      >
                        <option value="">{tr('settings.followGlobalDefault')}</option>
                        {modeOptions.map((c) => (
                          <option key={c.model_name} value={c.model_name}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                      <UiIcon name="chevron-down" size={15} className="k-select-caret" />
                    </span>
                  </div>
                  {modeModelName && (
                    <div className="k-mode-model-think" data-testid={`mode-model-thinking-${m.id}`} aria-busy={saving || undefined}>
                      <Segmented<ThinkingLevel>
                        ariaLabel={`${m.title} ${tr('settings.thinkingLevel')}`}
                        size="sm"
                        disabled={!canEdit || saving}
                        value={modeThinking}
                        onChange={(lvl) => onModeThinkingChange(m.id, lvl)}
                        options={modeThinkingLevels.map((l) => ({ value: l, label: thinkingLevelLabel(l) }))}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
