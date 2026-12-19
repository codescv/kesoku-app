import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { EngineConfig, PersonaSummary } from '@kesoku/protocol';
import { setUiLanguage } from '@kesoku/ui';
import { actions, initialState, useStore } from '../src/lib/store';
import {
  formatPresetSlug,
  resolveAvatarStylePresets,
  resolveDefaultRole,
  resolveEnabledModeList,
  resolveLimit,
  resolveModelCatalog,
  resolveModePrefEnum,
  resolveThinkingLevels,
  resolveVoicePresets,
} from '../src/lib/engineConfig';
import { ModelCapsule, modelLabel, modelShortLabel } from '../src/app/TopBar';
import { fallbackRoleId, sortRoles, voicePresetOptions } from '../src/features/persona/model';
import { AvatarSheet } from '../src/features/persona/AvatarSheet';
import { Launchpad } from '../src/features/session/Launchpad';
import { MemoryPolicyCard } from '../src/features/settings/SettingsScreen';
import { HouseRulesModal } from '../src/features/rules/HouseRulesModal';

const CUSTOM_CONFIG: EngineConfig = {
  models: [
    {
      model_name: 'gemini-4-hydrogen',
      llm: 'gemini',
      label: 'Hydrogen',
      short_label: 'Hydrogen',
      thinking_levels: ['low', 'medium', 'high'],
      supports_explicit_cache: false,
    },
    {
      model_name: 'gemini-5-lithium',
      llm: 'gemini',
      label: 'Lithium Preview',
      short_label: 'Lithium',
      thinking_levels: ['minimal', 'low', 'medium', 'high'],
      supports_explicit_cache: false,
    },
  ],
  default_role: 'rei',
  avatar_style_presets: ['anime_clean', 'oil_painting'],
  voice_presets: [
    { id: 'custom_soft', label: 'Custom Soft' },
    { id: 'custom_deep', label: 'Custom Deep' },
  ],
  modes: [
    { id: 'trpg', title: 'TRPG 跑团', prefs_schema: {} },
    { id: 'chat', title: '日常聊天', prefs_schema: {} },
    { id: 'english_coach', title: 'English Coach', prefs_schema: { accent: ['us', 'uk'] } },
  ],
  limits: {
    RULE_TEXT_MAX_BYTES: 900,
    RULE_REASON_MAX_CHARS: 120,
    PROMPT_HINT_MAX: 40,
    DISPLAY_NAME_MAX: 24,
  },
};

describe('server-driven engine_config (items 1-6)', () => {
  beforeEach(() => {
    setUiLanguage('zh-CN');
    useStore.setState(initialState());
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('1. renders server models in configured order and disables unsupported thinking levels', () => {
    actions.setEngineConfig(CUSTOM_CONFIG);
    const catalog = resolveModelCatalog(useStore.getState().engineConfig);
    expect(catalog.map((m) => m.model_name)).toEqual(['gemini-4-hydrogen', 'gemini-5-lithium']);
    expect(resolveThinkingLevels(catalog[0])).toEqual(['low', 'medium', 'high']);
    expect(modelLabel({ llm: 'gemini', model_name: 'gemini-5-lithium', thinking_level: 'minimal' }, catalog)).toBe('Lithium Preview · 极简');
    expect(modelShortLabel({ llm: 'gemini', model_name: 'gemini-5-lithium', thinking_level: 'low' }, catalog)).toBe('Lithium · 低');

    render(<ModelCapsule sessionId={null} />);
    fireEvent.click(screen.getByRole('button', { name: '模型与思考档位' }));

    expect(screen.getByText('Lithium Preview')).toBeTruthy();
    expect(screen.queryByText('Opus 5.5')).toBeNull();

    const rows = screen.getAllByRole('row');
    // Row 0 is header, Row 1 is Hydrogen (minimal disabled), Row 2 is Lithium (minimal enabled).
    const hydrogenCells = rows[1]!.querySelectorAll('button[role="gridcell"]');
    const lithiumCells = rows[2]!.querySelectorAll('button[role="gridcell"]');
    expect((hydrogenCells[0] as HTMLButtonElement).disabled).toBe(true);
    expect((hydrogenCells[1] as HTMLButtonElement).disabled).toBe(false);
    expect((lithiumCells[0] as HTMLButtonElement).disabled).toBe(false);
  });

  it('2. uses server voice_presets in voicePresetOptions with local fallback', () => {
    const presets = resolveVoicePresets(CUSTOM_CONFIG);
    const opts = voicePresetOptions({ role_id: 'rei', display_name: 'Rei', voice_preset: null }, presets);
    expect(opts.map((o) => o.id)).toEqual(['rei', 'custom_soft', 'custom_deep']);
    expect(resolveVoicePresets(null).length).toBeGreaterThan(0);
  });

  it('3. renders server avatar_style_presets (including unknown & prototype-named slugs) and server PROMPT_HINT_MAX', () => {
    actions.setEngineConfig({ ...CUSTOM_CONFIG, avatar_style_presets: ['anime_clean', 'oil_painting', 'constructor'] });
    expect(resolveAvatarStylePresets(CUSTOM_CONFIG)).toEqual(['anime_clean', 'oil_painting']);
    expect(formatPresetSlug('oil_painting')).toBe('Oil Painting');

    render(
      <AvatarSheet
        target={{ type: 'role', id: 'rei', name: 'Rei' }}
        source={null}
        onSource={() => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.getByRole('radio', { name: 'Oil Painting' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Constructor' })).toBeTruthy();
    expect(screen.queryByRole('radio', { name: /像素/ })).toBeNull();
    expect(screen.getByText('0/40')).toBeTruthy();
  });

  it('4. prioritizes server default_role in sortRoles and fallbackRoleId', () => {
    const list: PersonaSummary[] = [
      { role_id: 'asuka', display_name: 'Asuka', tagline: '', builtin: true, avatar_rev: 0 },
      { role_id: 'default', display_name: 'Default', tagline: '', builtin: true, avatar_rev: 0 },
      { role_id: 'rei', display_name: 'Rei', tagline: '', builtin: false, avatar_rev: 0 },
    ];
    const defRole = resolveDefaultRole(CUSTOM_CONFIG);
    expect(defRole).toBe('rei');
    expect(sortRoles(list, defRole).map((r) => r.role_id)).toEqual(['rei', 'asuka', 'default']);
    expect(fallbackRoleId(list, defRole)).toBe('rei');
  });

  it('5. renders server-configured mode order, custom modes, and reads prefs_schema enums', () => {
    actions.setEngineConfig(CUSTOM_CONFIG);
    const modes = resolveEnabledModeList(CUSTOM_CONFIG, 'zh-CN');
    expect(modes.map((m) => m.id)).toEqual(['trpg', 'chat', 'english_coach']);
    expect(modes[2]!.title).toBe('English Coach');
    expect(resolveModePrefEnum(CUSTOM_CONFIG, 'english_coach', 'accent')).toEqual(['us', 'uk']);

    const { container } = render(<Launchpad />);
    const tiles = [...container.querySelectorAll('.k-mode-tile .k-mode-title')].map((el) => el.textContent);
    expect(tiles).toEqual(['桌面跑团', '日常聊天', 'English Coach']);

    cleanup();
    const { container: policyContainer } = render(<MemoryPolicyCard />);
    const policyModes = [...policyContainer.querySelectorAll('.k-policy-row')].map((el) => el.getAttribute('data-mode'));
    expect(policyModes).toEqual(['trpg', 'chat', 'english_coach']);
  });

  it('6. applies server limits in resolveLimit and HouseRulesModal', () => {
    actions.setEngineConfig(CUSTOM_CONFIG);
    expect(resolveLimit(CUSTOM_CONFIG, 'RULE_TEXT_MAX_BYTES')).toBe(900);
    expect(resolveLimit(CUSTOM_CONFIG, 'TAGLINE_MAX')).toBe(80); // fallback when omitted

    useStore.setState({
      sessions: {
        s1: { session_id: 's1', title: 'Test', role: 'rei', updated_at: 1, head_seq: 0, origin_channel: 'app', chatbot_id: 'app' },
      },
      stateFiles: { s1: {} },
      ui: { ...useStore.getState().ui, houseRulesModal: { sessionId: 's1' } },
    });
    render(<HouseRulesModal sessionId="s1" modeId="chat" open onClose={() => {}} />);
    expect(screen.getByText(/0 \/ 900/)).toBeTruthy();
  });
});
