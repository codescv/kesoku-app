import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { makeEnvelope, type EngineConfig, type LlmOverride } from '@kesoku/protocol';
import { actions, useStore } from '../src/lib/store';
import { __test } from '../src/lib/client';
import type { KesokuSocket } from '../src/lib/ws';
import { SettingsScreen } from '../src/features/settings/SettingsScreen';

const ENGINE_CONFIG: EngineConfig = {
  models: [
    { model_name: 'gemini-4-hydrogen', llm: 'gemini', label: 'Hydrogen', short_label: 'Hydrogen', thinking_levels: ['low', 'medium', 'high'], supports_explicit_cache: false },
    { model_name: 'gemini-helium', llm: 'gemini', label: 'Helium', short_label: 'Helium', thinking_levels: ['minimal', 'low', 'medium', 'high'], supports_explicit_cache: false },
    { model_name: 'gemini-4-neon', llm: 'gemini', label: 'Neon', short_label: 'Neon', thinking_levels: ['low', 'medium', 'high'], supports_explicit_cache: false },
    { model_name: 'gemini-3.5-flash-lite', llm: 'gemini', label: 'Flash Lite', short_label: 'Lite', thinking_levels: ['minimal', 'low', 'medium', 'high'], supports_explicit_cache: true },
    { model_name: 'claude-sonnet-5-5', llm: 'claude', label: 'Sonnet 5.5', short_label: 'Sonnet', thinking_levels: ['low', 'medium', 'high'], supports_explicit_cache: true },
  ],
  default_role: 'guide',
  avatar_style_presets: ['anime_clean'],
  voice_presets: [{ id: 'guide', label: 'Guide' }],
  modes: [
    { id: 'chat', title: '日常聊天', prefs_schema: {} },
    { id: 'translator', title: '通用翻译', prefs_schema: {} },
    { id: 'trpg', title: 'TRPG 跑团', prefs_schema: {} },
  ],
  limits: {},
};

const FACTORY_DEFAULT: LlmOverride = { llm: 'gemini', model_name: 'gemini-4-hydrogen', thinking_level: 'low', stream: true };
const FACTORY_TRANSLATOR: LlmOverride = { llm: 'gemini', model_name: 'gemini-4-hydrogen', thinking_level: 'low', stream: true };

function setupOnline(handler: (type: string, payload: Record<string, unknown>) => Record<string, unknown>) {
  const rpc = vi.fn(async (type: string, payload: Record<string, unknown>) =>
    makeEnvelope(`${type}.result`, handler(type, payload)),
  );
  __test.setSocket({ send: vi.fn(() => 'req'), rpc } as unknown as KesokuSocket);
  useStore.setState({
    conn: { status: 'online', engineOnline: true, latencyMs: 12, deviceId: 'dev1' },
  });
  return rpc;
}

describe('SettingsScreen · Model Settings & Memory Policy Subpages', () => {
  beforeEach(() => {
    actions.reset();
    actions.setEngineConfig(ENGINE_CONFIG);
    actions.setEngineModelDefaults(
      FACTORY_DEFAULT,
      { translator: FACTORY_TRANSLATOR },
      {
        lexicalModel: 'gemini-3.5-flash-lite',
        configDefaultModel: FACTORY_DEFAULT,
        configLexicalModel: 'gemini-3.5-flash-lite',
        configModeDefaultLlms: { translator: FACTORY_TRANSLATOR },
      },
    );
  });

  afterEach(() => {
    cleanup();
    __test.setSocket(null);
  });

  it('edits global default model, lexical fast model, per-mode defaults (including translator), and resets to factory defaults', async () => {
    let curDefault: LlmOverride = { ...FACTORY_DEFAULT };
    let curLexical = 'gemini-3.5-flash-lite';
    let curModes: Record<string, LlmOverride> = { translator: { ...FACTORY_TRANSLATOR } };

    const rpc = setupOnline((type, payload) => {
      if (type === 'device.list') return { devices: [] };
      if (type === 'llm.defaults.set') {
        if (payload.reset) {
          curDefault = { ...FACTORY_DEFAULT };
          curLexical = 'gemini-3.5-flash-lite';
          curModes = { translator: { ...FACTORY_TRANSLATOR } };
        } else {
          if (payload.default_llm) curDefault = payload.default_llm as LlmOverride;
          if (typeof payload.lexical_model === 'string') curLexical = payload.lexical_model;
          if (payload.mode_default_llms && typeof payload.mode_default_llms === 'object') {
            for (const [k, v] of Object.entries(payload.mode_default_llms as Record<string, LlmOverride | null>)) {
              if (v === null) delete curModes[k];
              else curModes[k] = v;
            }
          }
        }
        return {
          default_llm: curDefault,
          lexical_model: curLexical,
          mode_default_llms: { ...curModes },
          config_default_llm: FACTORY_DEFAULT,
          config_lexical_model: 'gemini-3.5-flash-lite',
          config_mode_default_llms: { translator: FACTORY_TRANSLATOR },
        };
      }
      return { ok: true };
    });

    render(<SettingsScreen onClose={() => {}} />);

    // Open Model Settings subpage
    fireEvent.click(screen.getByTestId('settings-open-models'));
    expect(screen.getByTestId('settings-models-subpage')).toBeTruthy();

    // Reset button disabled initially when matching factory config
    const resetBtn = screen.getByTestId('model-settings-reset-btn') as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(true);

    // Lexical fast model dropdown only offers Gemini models (excludes Claude Sonnet 5.5) and uses custom chevron caret
    const lexicalSelect = screen.getByTestId('settings-lexical-model-select') as HTMLSelectElement;
    for (const sel of [
      screen.getByTestId('settings-default-model-select'),
      lexicalSelect,
      screen.getByTestId('mode-model-select-chat'),
    ]) {
      expect(sel.parentElement?.className).toContain('k-select-wrap');
      expect(sel.parentElement?.querySelector('.k-select-caret[data-ui-icon="chevron-down"]')).toBeTruthy();
    }
    const lexicalVals = Array.from(lexicalSelect.options).map((o) => o.value);
    expect(lexicalVals).toContain('gemini-helium');
    expect(lexicalVals).not.toContain('claude-sonnet-5-5');

    // Change global default model to Helium
    await act(async () => {
      fireEvent.change(screen.getByTestId('settings-default-model-select'), { target: { value: 'gemini-helium' } });
    });
    expect(rpc).toHaveBeenCalledWith(
      'llm.defaults.set',
      { default_llm: { llm: 'gemini', model_name: 'gemini-helium', thinking_level: 'low', stream: true } },
      { retryOnReconnect: true },
    );

    // Change lexical fast model to Helium (mode-independent)
    await act(async () => {
      fireEvent.change(lexicalSelect, { target: { value: 'gemini-helium' } });
    });
    expect(rpc).toHaveBeenCalledWith('llm.defaults.set', { lexical_model: 'gemini-helium' }, { retryOnReconnect: true });
    expect(useStore.getState().lexicalModel).toBe('gemini-helium');

    // Per-mode list includes translator as a normal mode AND trpg; set trpg -> Neon, translator -> Follow default
    expect(screen.getByTestId('mode-model-row-translator')).toBeTruthy();
    await act(async () => {
      fireEvent.change(screen.getByTestId('mode-model-select-trpg'), { target: { value: 'gemini-4-neon' } });
    });
    expect(rpc).toHaveBeenCalledWith(
      'llm.defaults.set',
      { mode_default_llms: { trpg: { llm: 'gemini', model_name: 'gemini-4-neon', thinking_level: 'low', stream: true } } },
      { retryOnReconnect: true },
    );
    await act(async () => {
      fireEvent.change(screen.getByTestId('mode-model-select-translator'), { target: { value: '' } });
    });
    expect(rpc).toHaveBeenCalledWith(
      'llm.defaults.set',
      { mode_default_llms: { translator: null } },
      { retryOnReconnect: true },
    );
    expect(useStore.getState().modeDefaultLlms.translator).toBeUndefined();

    // Reset button is now enabled and restores factory defaults
    expect((screen.getByTestId('model-settings-reset-btn') as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByTestId('model-settings-reset-btn'));
    });
    expect(rpc).toHaveBeenCalledWith('llm.defaults.set', { reset: true }, { retryOnReconnect: true });
    await waitFor(() => {
      expect(useStore.getState().engineDefaultModel?.model_name).toBe('gemini-4-hydrogen');
      expect(useStore.getState().lexicalModel).toBe('gemini-3.5-flash-lite');
    });

    // Navigate back to root and open Memory Policy subpage
    fireEvent.click(screen.getByTestId('settings-subpage-back'));
    expect(screen.getByTestId('settings-open-memory')).toBeTruthy();
    fireEvent.click(screen.getByTestId('settings-open-memory'));
    expect(screen.getByTestId('settings-memory-subpage')).toBeTruthy();
    expect(document.querySelectorAll('.k-policy-row')).toHaveLength(3);
  });

  it('disables model editing controls and shows offline notice when engine is offline', () => {
    useStore.setState({ conn: { status: 'reconnecting', engineOnline: false, latencyMs: null, deviceId: 'dev1' } });
    render(<SettingsScreen onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('settings-open-models'));
    expect(screen.getByTestId('model-settings-offline-note')).toBeTruthy();
    expect((screen.getByTestId('settings-default-model-select') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByTestId('settings-lexical-model-select') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByTestId('mode-model-select-trpg') as HTMLSelectElement).disabled).toBe(true);
  });
});
