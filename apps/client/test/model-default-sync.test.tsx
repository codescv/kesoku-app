import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { makeEnvelope, type LlmOverride } from '@kesoku/protocol';
import { modeMeta } from '@kesoku/ui';
import { actions, initialState, useStore } from '../src/lib/store';
import { __test, kesoku } from '../src/lib/client';
import type { KesokuSocket } from '../src/lib/ws';
import { ModelCapsule, modelLabel, modelShortLabel } from '../src/app/TopBar';
import { SettingsScreen } from '../src/features/settings/SettingsScreen';
import { Launchpad } from '../src/features/session/Launchpad';

const now = () => Date.now() / 1000;

const STALE_HYDROGEN: LlmOverride = { llm: 'gemini', model_name: 'gemini-4-hydrogen', thinking_level: 'low', stream: true };
const ENGINE_NEON: LlmOverride = { llm: 'gemini', model_name: 'gemini-4-neon', thinking_level: 'low', stream: true };
const ENGINE_SONNET: LlmOverride = { llm: 'claude', model_name: 'claude-sonnet-5-5', thinking_level: 'medium', stream: true };
const TRANSLATOR_LITE: LlmOverride = { llm: 'gemini', model_name: 'gemini-3.5-flash-lite', thinking_level: 'minimal', stream: true };

function fakeSocket(handler?: (type: string, payload?: Record<string, unknown>) => Record<string, unknown>) {
  const rpc = vi.fn(async (type: string, payload?: Record<string, unknown>) => {
    const out = handler?.(type, payload) ?? { ok: true };
    const replyType = type === 'session.open' || type === 'session.create' ? 'session.snapshot' : `${type}.result`;
    return makeEnvelope(replyType, out);
  });
  __test.setSocket({ send: vi.fn(() => 'req'), rpc } as unknown as KesokuSocket);
  return rpc;
}

function callsOf(rpc: ReturnType<typeof fakeSocket>, type: string) {
  return rpc.mock.calls.filter((c) => c[0] === type).map((c) => c[1] as Record<string, unknown>);
}

beforeEach(() => {
  useStore.setState(initialState());
  __test.tracked.clear();
});

afterEach(() => {
  cleanup();
  __test.setSocket(null);
  vi.restoreAllMocks();
});

describe('default model sync from engine (ignore stale IndexedDB settings)', () => {
  it('modelLabel and modelShortLabel fall back to raw model_name for non-catalog models and omit level when thinking_level is absent', () => {
    const custom: LlmOverride = { llm: 'claude', model_name: 'claude-3-7-sonnet', thinking_level: 'high', stream: true };
    expect(modelLabel(custom)).toBe('claude-3-7-sonnet · 高');
    expect(modelShortLabel(custom)).toBe('claude-3-7-sonnet · 高');

    const noLevel: LlmOverride = { llm: 'claude', model_name: 'claude-opus-5-5', stream: true };
    expect(modelLabel(noLevel)).toBe('Opus 5.5');
    expect(modelShortLabel(noLevel)).toBe('Opus');
  });

  it('ModelCapsule ignores stale settings.defaultModel and reflects engineDefaultModel from applySnapshot and refreshAll', async () => {
    // Simulate legacy IndexedDB settings holding stale gemini-4-hydrogen / low.
    actions.setSettings({ defaultModel: STALE_HYDROGEN, translatorModel: 'gemini-4-hydrogen' });
    useStore.setState({
      sessions: { s1: { session_id: 's1', title: '旧会话', role: 'default', mode_id: 'chat', chatbot_id: 'app', updated_at: now() } as never },
      llmOverride: { s1: null },
      currentSessionId: 's1',
    });

    render(<ModelCapsule sessionId="s1" />);
    const btn = () => screen.getByRole('button', { name: '模型与思考档位' });

    // Even before engine responds, falls back to DEFAULT_SETTINGS.defaultModel (Neon · 低), never stale Hydrogen.
    expect(btn().querySelector('.k-model-text-full')?.textContent).toBe('Neon · 低');

    // applySnapshot with engine default_llm updates engineDefaultModel.
    act(() => {
      actions.applySnapshot({
        session: { session_id: 's1', title: '旧会话', role: 'default', mode_id: 'chat', chatbot_id: 'app', updated_at: now() },
        last_messages: [],
        state_files: {},
        head_seq: 1,
        origin_channel: 'app',
        llm_override: null,
        default_llm: ENGINE_NEON,
        mode_default_llms: { translator: TRANSLATOR_LITE },
      });
    });
    expect(btn().querySelector('.k-model-text-full')?.textContent).toBe('Neon · 低');
    expect(useStore.getState().engineDefaultModel).toEqual(ENGINE_NEON);
    expect(useStore.getState().modeDefaultLlms).toEqual({ translator: TRANSLATOR_LITE });

    // refreshAll() updates engineDefaultModel and modeDefaultLlms from mode.defaults.get.
    fakeSocket((type) => {
      if (type === 'session.list') return { sessions: [] };
      if (type === 'memory.policy.list') return { policies: {}, defaults: {}, updated_at: 1 };
      if (type === 'persona.list') return { roles: [] };
      if (type === 'user_profile.get') return { nickname: '', bio: '', cameo_opt_in: false, avatar_rev: 0 };
      if (type === 'memory.proposal.list') return { proposals: [] };
      if (type === 'mode.defaults.get') {
        return {
          defaults: { story_theater: { casting_policy: 'auto_random' } },
          default_llm: ENGINE_SONNET,
          mode_default_llms: { translator: ENGINE_NEON },
        };
      }
      return { ok: true };
    });
    await act(async () => {
      await kesoku.refreshAll();
    });
    expect(useStore.getState().engineDefaultModel).toEqual(ENGINE_SONNET);
    expect(useStore.getState().modeDefaultLlms).toEqual({ translator: ENGINE_NEON });
    expect(btn().querySelector('.k-model-text-full')?.textContent).toBe('Sonnet 5.5 · 中');
  });

  it('ModelCapsule displays an explicit session llmOverride over engineDefaultModel', () => {
    actions.setEngineModelDefaults(ENGINE_NEON, {});
    useStore.setState({
      llmOverride: { s1: STALE_HYDROGEN },
    });
    render(<ModelCapsule sessionId="s1" />);
    expect(screen.getByRole('button', { name: '模型与思考档位' }).querySelector('.k-model-text-full')?.textContent).toBe('Hydrogen · 低');
  });

  it('Launchpad ModelCapsule sets ui.draftModel without mutating settings.defaultModel, sends llm_override on session.create, and clears draftModel', async () => {
    actions.setSettings({ defaultModel: STALE_HYDROGEN });
    actions.setEngineModelDefaults(ENGINE_NEON, {});

    const rpc = fakeSocket((type, payload) => {
      if (type === 'session.create') {
        return {
          session: { session_id: 'new1', title: '', role: String(payload?.role ?? 'default'), mode_id: String(payload?.mode ?? 'chat'), chatbot_id: 'app', updated_at: now() },
          last_messages: [],
          state_files: {},
          head_seq: 0,
          origin_channel: 'app',
          llm_override: (payload?.llm_override as LlmOverride | undefined) ?? null,
          default_llm: ENGINE_NEON,
        };
      }
      if (type === 'session.open') {
        return {
          session: { session_id: String(payload?.session_id), title: '旧', role: 'default', mode_id: 'chat', chatbot_id: 'app', updated_at: now() },
          last_messages: [],
          state_files: {},
          head_seq: 0,
          origin_channel: 'app',
          llm_override: null,
          default_llm: ENGINE_NEON,
        };
      }
      return { ok: true };
    });

    render(<ModelCapsule sessionId={null} />);
    const capsule = () => screen.getByRole('button', { name: '模型与思考档位' });
    expect(capsule().querySelector('.k-model-text-full')?.textContent).toBe('Neon · 低');

    // Open model sheet and pick Claude Sonnet 5.5 · medium (row with Sonnet 5.5, 3rd thinking level = medium).
    fireEvent.click(capsule());
    const rows = Array.from(document.querySelectorAll('.k-model-grid-row'));
    const sonnetRow = rows.find((r) => r.textContent?.includes('claude-sonnet-5-5'))!;
    const cells = sonnetRow.querySelectorAll<HTMLButtonElement>('button.k-model-cell');
    // THINKING_LEVELS = ['minimal', 'low', 'medium', 'high']
    fireEvent.click(cells[2]!);

    expect(useStore.getState().ui.draftModel).toEqual(ENGINE_SONNET);
    expect(useStore.getState().settings.defaultModel).toEqual(STALE_HYDROGEN);
    expect(capsule().querySelector('.k-model-text-full')?.textContent).toBe('Sonnet 5.5 · 中');

    // Creating a session forwards draftModel as llm_override and clears draftModel.
    await act(async () => {
      await kesoku.createSession({ mode: 'chat' });
    });
    expect(callsOf(rpc, 'session.create')[0]).toMatchObject({ llm_override: ENGINE_SONNET });
    expect(useStore.getState().ui.draftModel).toBeNull();
    expect(useStore.getState().llmOverride.new1).toEqual(ENGINE_SONNET);

    // Opening an existing session also clears draftModel.
    act(() => actions.setUi({ draftModel: ENGINE_SONNET }));
    await act(async () => {
      await kesoku.openSession('existing1');
    });
    expect(useStore.getState().ui.draftModel).toBeNull();
  });

  it('SettingsScreen summarizes authoritative engineDefaultModel, lexicalModel, and modeDefaultLlms, and opens editable Model Settings subpage', () => {
    fakeSocket((type) => (type === 'device.list' ? { devices: [] } : { ok: true }));
    actions.setSettings({ defaultModel: STALE_HYDROGEN, translatorModel: 'gemini-4-hydrogen' });
    actions.setEngineModelDefaults(
      ENGINE_SONNET,
      { translator: TRANSLATOR_LITE },
      { lexicalModel: 'gemini-3.5-flash-lite' },
    );

    render(<SettingsScreen onClose={() => {}} />);

    const summary = screen.getByTestId('settings-model-summary');
    expect(summary.textContent).toContain('Sonnet 5.5 · 中');
    expect(summary.textContent).toContain('Lite');
    expect(summary.textContent).toContain('1 个模式独立设置');
    expect(summary.textContent).not.toContain('Hydrogen');

    // Clicking the Model Settings nav row opens the dedicated subpage with global, lexical, and per-mode controls.
    fireEvent.click(screen.getByTestId('settings-open-models'));
    expect(screen.getByTestId('settings-models-subpage')).toBeTruthy();
    expect((screen.getByTestId('settings-default-model-select') as HTMLSelectElement).value).toBe('claude-sonnet-5-5');
    expect((screen.getByTestId('settings-lexical-model-select') as HTMLSelectElement).value).toBe('gemini-3.5-flash-lite');
    expect((screen.getByTestId('mode-model-select-translator') as HTMLSelectElement).value).toBe('gemini-3.5-flash-lite');
  });

  it('Launchpad mode info sheet displays engine modeDefaultLlms[modeId] when present', () => {
    actions.setEngineModelDefaults(ENGINE_NEON, { translator: TRANSLATOR_LITE });
    render(<Launchpad />);
    const translatorTitle = modeMeta('translator').title;
    fireEvent.contextMenu(screen.getByRole('button', { name: translatorTitle }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Flash Lite · 极简');
  });

  it('startMode keeps session llmOverride unlocked so ModelCapsule and server dynamically follow modeDefaultLlms', async () => {
    actions.setSettings({ translatorModel: 'gemini-4-hydrogen' });
    useStore.setState({
      currentSessionId: 's1',
      sessions: { s1: { session_id: 's1', title: '空会话', role: 'default', mode_id: 'chat', chatbot_id: 'app', updated_at: now() } as never },
      items: { s1: [] },
      llmOverride: { s1: null },
      modeDefaultLlms: {},
    });
    fakeSocket();

    // Case 1: no modeDefaultLlms.translator -> llmOverride stays null (NOT stale gemini-4-hydrogen).
    await act(async () => {
      await kesoku.startMode('translator');
    });
    expect(useStore.getState().llmOverride.s1).toBeNull();

    // Case 2: modeDefaultLlms.translator is set -> session stays unlocked (null) while ModelCapsule displays mode default dynamically.
    act(() => {
      actions.setEngineModelDefaults(ENGINE_NEON, { translator: TRANSLATOR_LITE, jp_classroom: ENGINE_SONNET });
    });
    const { rerender } = render(<ModelCapsule sessionId="s1" modeId="translator" />);
    expect(screen.getByRole('button', { name: '模型与思考档位' }).querySelector('.k-model-text-full')?.textContent).toBe(
      'Flash Lite · 极简',
    );

    // Case 3: switching mode updates ModelCapsule immediately to the new mode's default model.
    await act(async () => {
      await kesoku.startMode('jp_classroom');
    });
    expect(useStore.getState().llmOverride.s1).toBeNull();
    rerender(<ModelCapsule sessionId="s1" modeId="jp_classroom" />);
    expect(screen.getByRole('button', { name: '模型与思考档位' }).querySelector('.k-model-text-full')?.textContent).toBe(
      'Sonnet 5.5 · 中',
    );

    // Case 4: an explicit per-session override stays preserved across mode switches.
    act(() => actions.setLlmOverride('s1', ENGINE_SONNET));
    await act(async () => {
      await kesoku.startMode('translator');
    });
    expect(useStore.getState().llmOverride.s1).toEqual(ENGINE_SONNET);
    rerender(<ModelCapsule sessionId="s1" modeId="translator" />);
    expect(screen.getByRole('button', { name: '模型与思考档位' }).querySelector('.k-model-text-full')?.textContent).toBe(
      'Sonnet 5.5 · 中',
    );
  });
});
