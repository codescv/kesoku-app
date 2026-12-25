import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { makeEnvelope } from '@kesoku/protocol';
import { ICON_STYLE_KEY } from '@kesoku/ui';
import { FONT_SIZE_OPTIONS, FONT_SIZE_SCALE_PERCENT, initialState, actions, normalizeFontSize, useStore } from '../src/lib/store';
import { kvGet } from '../src/lib/db';
import { __test, kesoku } from '../src/lib/client';
import type { KesokuSocket } from '../src/lib/ws';
import { App, THEME_COLORS, applyThemeChrome, resolveTheme } from '../src/app/App';
import { Shell } from '../src/app/Shell';
import { RoleModeCapsule, ModelCapsule, TopBar } from '../src/app/TopBar';
import { IconStyleCard, SettingsScreen } from '../src/features/settings/SettingsScreen';
import { SessionPanel } from '../src/features/session/SessionPanel';
import { Launchpad } from '../src/features/session/Launchpad';
import { MemoryPanel } from '../src/features/memory/MemoryPanel';

const EMOJI = /\p{Extended_Pictographic}/u;
const ORIGINAL_MATCH_MEDIA = window.matchMedia;

function fakeSocket(results: Record<string, unknown> = {}) {
  const rpc = vi.fn(async (type: string) => makeEnvelope(`${type}.result`, (results[type] ?? { ok: true }) as Record<string, unknown>));
  __test.setSocket({ send: vi.fn(() => 'req'), rpc } as unknown as KesokuSocket);
  return rpc;
}

function mockMatchMedia(dark: boolean) {
  const listeners = new Set<() => void>();
  const mq = {
    matches: dark,
    media: '(prefers-color-scheme: dark)',
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
  };
  window.matchMedia = vi.fn(() => mq) as unknown as typeof window.matchMedia;
  return {
    set(v: boolean) {
      mq.matches = v;
      listeners.forEach((l) => l());
    },
  };
}

beforeEach(() => {
  useStore.setState(initialState());
  localStorage.clear();
  document.head.innerHTML = '<meta name="theme-color" content="#FAF8F5" media="(prefers-color-scheme: light)" /><meta name="theme-color" content="#15171C" media="(prefers-color-scheme: dark)" />';
});
afterEach(() => {
  cleanup();
  window.matchMedia = ORIGINAL_MATCH_MEDIA;
});

describe('theme chrome sync (Item 5)', () => {
  it('resolves light/dark/system and updates <meta theme-color> + color-scheme', () => {
    const mm = mockMatchMedia(true);
    expect(resolveTheme('light')).toBe('light');
    expect(resolveTheme('system')).toBe('dark');
    expect(applyThemeChrome('light')).toBe('light');
    const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
    expect(metas.every((m) => m.content === THEME_COLORS.light && !m.hasAttribute('media'))).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    applyThemeChrome('dark');
    expect(metas.every((m) => m.content === '#15171C')).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe('dark');
    mm.set(false);
    expect(applyThemeChrome('system')).toBe('light');
    expect(document.documentElement.dataset.resolvedTheme).toBe('light');
  });

  it('creates the meta tag when missing', () => {
    mockMatchMedia(false);
    document.head.innerHTML = '';
    applyThemeChrome('dark');
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content).toBe('#15171C');
  });

  it('App follows settings.theme and the OS while on 跟随系统', async () => {
    const mm = mockMatchMedia(false);
    render(<App />);
    act(() => actions.setSettings({ theme: 'system' }));
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content).toBe('#FAF8F5');
    act(() => mm.set(true));
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content).toBe('#15171C');
    act(() => actions.setSettings({ theme: 'light' }));
    expect(document.documentElement.style.colorScheme).toBe('light');
  });
});

describe('TopBar (Items 1, 8, 10)', () => {
  it('uses vector icons for menu / mode / model, omits standalone topbar-rules-btn, and has no emoji', () => {
    render(<TopBar sessionId="s1" modeId="trpg" onMenu={() => {}} showMenu />);
    const bar = document.querySelector('.k-topbar')!;
    expect(bar.querySelector('[data-ui-icon="menu"]')).toBeTruthy();
    expect(bar.querySelector('[data-ui-icon="spark"]')).toBeTruthy();
    expect(screen.queryByTestId('topbar-rules-btn')).toBeNull();
    expect(screen.queryByTestId('topbar-session-notes-btn')).toBeNull();
    expect(bar.textContent).not.toMatch(EMOJI);
  });

  it('role sheet keeps roles and Rules row (with active count when > 0) and removes 退出当前模式', () => {
    useStore.setState({
      stateFiles: {
        s1: {
          'game/rules.json': {
            counter: 2,
            rules: [
              { id: 'R1', version: 1, scope: 'global', status: 'active', text: '简洁回答' },
              { id: 'R2', version: 1, scope: 'global', status: 'active', text: '禁止剧透' },
            ],
          },
        },
      },
    });
    render(<RoleModeCapsule sessionId="s1" modeId="jp_classroom" />);
    fireEvent.click(screen.getByRole('button', { name: '角色与模式' }));
    const sheet = screen.getByRole('dialog');
    expect(screen.queryByText(/Agent 目录/)).toBeNull();
    expect(screen.queryByText(/band/)).toBeNull();
    for (const gone of ['角色与形象工坊', '记忆库', '简易便签', '置顶便签', '切换模式', '当前模式记忆', '仅改当前模式', '退出当前模式']) {
      expect(sheet.textContent).not.toContain(gone);
    }
    expect(screen.queryByTestId('topbar-notes-btn')).toBeNull();
    expect(screen.queryByTestId('topbar-session-notes-btn')).toBeNull();
    expect(screen.queryByTestId('topbar-mode-section')).toBeNull();
    expect(screen.queryByTestId('topbar-stop-mode')).toBeNull();
    expect(sheet.querySelector('.k-sheet-note')).toBeNull();
    expect(sheet.querySelector('.k-rm-policy')).toBeNull();
    expect(sheet.querySelector('[role="radiogroup"]')).toBeNull(); // no PolicySegmented
    expect(screen.getByText('切换角色')).toBeTruthy();
    expect(sheet.querySelector('.k-rm-roles')).toBeTruthy();
    const rulesRow = screen.getByTestId('capsule-rules-btn');
    expect(rulesRow.textContent).toContain('规则');
    expect(screen.getByTestId('capsule-rules-count').textContent).toBe('2');
    fireEvent.click(rulesRow);
    expect(useStore.getState().ui.houseRulesModal).toEqual({ sessionId: 's1' });
  });

  it('role sheet omits mode exit section across all modes and hides Rules row before a session exists', () => {
    const { unmount } = render(<RoleModeCapsule sessionId="s1" modeId="chat" />);
    fireEvent.click(screen.getByRole('button', { name: '角色与模式' }));
    expect(screen.queryByTestId('topbar-mode-section')).toBeNull();
    expect(screen.queryByText('退出当前模式')).toBeNull();
    expect(screen.getByTestId('capsule-rules-btn')).toBeTruthy();
    expect(screen.queryByTestId('capsule-rules-count')).toBeNull();
    expect(document.querySelectorAll('.k-rm-section')).toHaveLength(1);
    unmount();

    render(<RoleModeCapsule sessionId={null} modeId="trpg" />);
    fireEvent.click(screen.getByRole('button', { name: '角色与模式' }));
    expect(screen.getByText('选择对话角色')).toBeTruthy();
    expect(screen.queryByTestId('topbar-mode-section')).toBeNull();
    expect(screen.queryByTestId('capsule-rules-btn')).toBeNull();
    expect(screen.queryByText('切换模式')).toBeNull();
    expect(document.querySelectorAll('.k-rm-section')).toHaveLength(1);
  });

  it('model sheet drops the Hydrogen caching note and marks the active cell with a check icon', () => {
    render(<ModelCapsule sessionId={null} />);
    fireEvent.click(screen.getByRole('button', { name: '模型与思考档位' }));
    expect(document.body.textContent).not.toMatch(/显式缓存/);
    const on = document.querySelector('.k-model-cell.is-on');
    expect(on?.querySelector('[data-ui-icon="check"]')).toBeTruthy();
  });
});

describe('SessionPanel (Items 1, 6, 7)', () => {
  it('search placeholder is plain, toolbar uses icons and 工具 replaces standalone 文件管理/便签', () => {
    useStore.setState({ sessions: { s1: { session_id: 's1', title: '跑团夜', mode_id: 'trpg', updated_at: Date.now() / 1000, role: 'asuka' } as never } });
    render(<SessionPanel />);
    expect(document.body.textContent).not.toMatch(/FTS5|band|Agent 目录/);
    expect(screen.getByText('工具')).toBeTruthy();
    expect(document.querySelector('.k-srow [data-mode-icon="trpg"]')).toBeTruthy();
    for (const n of ['plus', 'brain', 'apps', 'sliders']) expect(document.querySelector(`[data-ui-icon="${n}"]`)).toBeTruthy();
    expect(document.querySelector('.k-spanel-foot')!.textContent).not.toMatch(EMOJI);
    fireEvent.click(screen.getByTestId('all-sessions-btn'));
    const input = screen.getByRole('searchbox', { name: '搜索历史对话' }) as HTMLInputElement;
    expect(input.placeholder).toBe('搜索历史对话');
    expect(document.querySelector('[data-ui-icon="search"]')).toBeTruthy();
  });

  it('renders a ModeIcon for chat sessions and sessions without mode_id', () => {
    const now = Date.now() / 1000;
    useStore.setState({
      sessions: {
        a: { session_id: 'a', title: '闲聊', mode_id: 'chat', updated_at: now } as never,
        b: { session_id: 'b', title: '无模式', updated_at: now - 1 } as never,
        c: { session_id: 'c', title: '翻译', mode_id: 'translator', updated_at: now - 2 } as never,
      },
    });
    render(<SessionPanel />);
    const rows = Array.from(document.querySelectorAll('.k-srow'));
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r.querySelector('.k-srow-mode [data-mode-icon]')).toBeTruthy();
    expect(document.querySelectorAll('.k-srow-mode [data-mode-icon="chat"]')).toHaveLength(2);
    expect(document.querySelector('.k-srow-mode [data-mode-icon="translator"]')).toBeTruthy();
  });

  it('session context menu exposes Rules action (replacing Pinned Notes) and opens houseRulesModal', () => {
    const now = Date.now() / 1000;
    useStore.setState({
      sessions: {
        s1: { session_id: 's1', title: '当前对话', mode_id: 'chat', updated_at: now } as never,
        s2: { session_id: 's2', title: '目标对话', mode_id: 'trpg', updated_at: now - 5 } as never,
      },
      ui: { ...useStore.getState().ui, drawerOpen: true },
    });
    render(<SessionPanel />);
    const rows = Array.from(document.querySelectorAll<HTMLElement>('.k-srow'));
    const targetRow = rows.find((r) => r.textContent?.includes('目标对话'))!;
    fireEvent.contextMenu(targetRow.querySelector('.k-srow-main')!);
    const menu = screen.getByTestId('session-edit-menu');
    expect(within(menu).queryByTestId('session-action-notes')).toBeNull();
    const rulesBtn = within(menu).getByTestId('session-action-rules');
    expect(rulesBtn.textContent).toContain('规则');
    fireEvent.click(rulesBtn);
    expect(useStore.getState().ui.houseRulesModal).toEqual({ sessionId: 's2' });
    expect(useStore.getState().ui.drawerOpen).toBe(false);
  });
});

describe('Desktop Shell Inspector Rules placement', () => {
  it('mounts HouseRulesSection in memory and ModePanel, and omits it in notes', () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('1024px'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    fakeSocket({
      'memory.list': { files: [] },
      'workspace.read': { content: '', size: 0 },
    });
    const now = Date.now() / 1000;
    useStore.setState({
      ...initialState(),
      conn: { status: 'online', engineOnline: true, latencyMs: 10, deviceId: 'dev_1' },
      personas: [{ role_id: 'asuka', display_name: '飞鸟', tagline: '同伴', builtin: true, avatar_rev: 0 }] as never,
      currentSessionId: 's1',
      sessions: {
        s1: { session_id: 's1', title: '测试', role: 'asuka', mode_id: 'chat', chatbot_id: 'app', updated_at: now } as never,
      },
      stateFiles: {
        s1: { 'game/rules.json': { counter: 1, rules: [{ id: 'R1', version: 1, scope: 'global', status: 'active', text: '测试规则' }] } },
      },
      ui: { ...initialState().ui, launchpad: false, screen: 'chat', inspector: { kind: 'memory' } },
    });

    render(<Shell />);
    const rightCol = document.querySelector<HTMLElement>('.k-col-right')!;
    expect(within(rightCol).getByTestId('house-rules-section')).toBeTruthy();

    // Switch Inspector to Notes -> NotesPanel only, NO HouseRulesSection
    act(() => actions.setUi({ inspector: { kind: 'notes' } }));
    expect(within(rightCol).getByTestId('notes-panel')).toBeTruthy();
    expect(within(rightCol).queryByTestId('house-rules-section')).toBeNull();

    // Switch Inspector to ModePanel (party) -> HouseRulesSection is kept
    act(() => actions.setUi({ inspector: { kind: 'party' } }));
    expect(within(rightCol).getByTestId('house-rules-section')).toBeTruthy();
  });
});

describe('Launchpad (Item 1)', () => {
  it('renders a ModeIcon per tile and policy glyphs instead of emoji', () => {
    render(<Launchpad />);
    expect(document.querySelectorAll('.k-mode-tile [data-mode-icon]')).toHaveLength(8);
    expect(document.querySelectorAll('.k-mode-policy [data-ui-icon^="policy-"]')).toHaveLength(8);
    expect(document.querySelector('.k-mode-grid')!.textContent).not.toMatch(EMOJI);
  });
});

describe('SettingsScreen (Items 1, 9, 10 & v0.1.20 streamline)', () => {
  it('removes duplicate navigation entries, channel sync, icon style, translator language fields, and developer jargon', () => {
    fakeSocket({ 'device.list': { devices: [] } });
    render(<SettingsScreen onClose={() => {}} />);
    const text = document.body.textContent ?? '';
    for (const gone of [
      '语音播放',
      '朗读引擎',
      '非 app 会话发送时',
      'Cloud Relay',
      'asia-east1',
      '6位设备配对码',
      '120s一次性',
      'WKWebView',
      'Keychain',
      '显式缓存',
      '出厂默认',
      '各模式记忆策略',
      '缓存路由',
      'Agent 目录',
      'band',
      '角色与形象工坊',
      '简易便签',
      'notes.md',
      '文件管理',
      '渠道同步',
      '默认显示全部渠道',
      '图标风格',
      '翻译母语',
      '常用外语',
    ]) {
      expect(text).not.toContain(gone);
    }
    expect(screen.queryByTestId('settings-notes-btn')).toBeNull();
    expect(screen.getByText('身份与设备')).toBeTruthy();
    expect(screen.getByText('外观')).toBeTruthy();
    expect(screen.getByText('记忆策略')).toBeTruthy();
    expect(screen.getByText('模型与思考深度')).toBeTruthy();
    expect(screen.getByText(/Kesoku v0\.1\./)).toBeTruthy();
    // Memory policy rows live inside the Memory Policy subpage, keeping the root Settings screen compact.
    expect(document.querySelectorAll('.k-policy-row [data-mode-icon]')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('settings-open-memory'));
    expect(document.querySelectorAll('.k-policy-row [data-mode-icon]')).toHaveLength(8);
    expect(document.querySelector('.k-screen-head')!.textContent).not.toMatch(EMOJI);
    for (const h of document.querySelectorAll('.k-set-card h2')) expect(h.textContent).not.toMatch(EMOJI);
  });

  it('shows a clean connection badge', () => {
    fakeSocket({ 'device.list': { devices: [] } });
    useStore.setState({ conn: { ...useStore.getState().conn, status: 'online', engineOnline: true, latencyMs: 42 } });
    render(<SettingsScreen onClose={() => {}} />);
    expect(document.querySelector('.k-conn-status')!.textContent).toBe('已连接 · 42ms');
    expect(document.querySelector('.k-conn-dot.is-ok')).toBeTruthy();
  });

  it('does not render 图标风格 inside SettingsScreen while IconStyleCard still switches styles app-wide', () => {
    fakeSocket({ 'device.list': { devices: [] } });
    render(
      <>
        <SettingsScreen onClose={() => {}} />
        <IconStyleCard />
      </>,
    );
    // SettingsScreen itself has no 图标风格 card.
    expect(document.querySelector('.k-settings .k-iconstyle-grid')).toBeNull();
    const group = screen.getByRole('radiogroup', { name: '图标风格' });
    const options = group.querySelectorAll('[role="radio"]');
    expect([...options].map((o) => o.querySelector('.k-iconstyle-label')!.textContent)).toEqual(['柔和双色', '极简线性', '立体徽章']);
    expect(group.querySelectorAll('[data-icon-style="badge"]').length).toBe(4);
    expect(options[0]!.getAttribute('aria-checked')).toBe('true');
    act(() => fireEvent.click(options[2]!));
    expect(localStorage.getItem(ICON_STYLE_KEY)).toBe('badge');
    expect(options[2]!.getAttribute('aria-checked')).toBe('true');
    // Non-preview icons in SettingsScreen follow the new style (verify inside the Memory Policy subpage).
    fireEvent.click(screen.getByTestId('settings-open-memory'));
    expect(document.querySelector('.k-policy-row [data-mode-icon]')!.getAttribute('data-icon-style')).toBe('badge');
  });

  it('toggles Date textbox auto-height setting between 固定 and 自适应 and persists to IndexedDB', async () => {
    fakeSocket({ 'device.list': { devices: [] } });
    render(<SettingsScreen onClose={() => {}} />);
    const row = screen.getByTestId('settings-galgame-height-row');
    expect(row.textContent).toContain('约会文字框');
    const radios = row.querySelectorAll('[role="radio"]');
    expect(radios).toHaveLength(2);
    expect(radios[0]!.textContent).toBe('固定');
    expect(radios[1]!.textContent).toBe('自适应');
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true');
    expect(useStore.getState().settings.galgameAutoHeight).toBe(false);

    await act(async () => {
      fireEvent.click(radios[1]!);
    });
    expect(useStore.getState().settings.galgameAutoHeight).toBe(true);
    expect(radios[1]!.getAttribute('aria-checked')).toBe('true');
    const saved = await kvGet<{ galgameAutoHeight?: boolean }>('settings', {});
    expect(saved.galgameAutoHeight).toBe(true);

    await act(async () => {
      fireEvent.click(radios[0]!);
    });
    expect(useStore.getState().settings.galgameAutoHeight).toBe(false);
    const savedAfter = await kvGet<{ galgameAutoHeight?: boolean }>('settings', {});
    expect(savedAfter.galgameAutoHeight).toBe(false);
  });
});

describe('MemoryPanel (Item 10)', () => {
  it('shows 记忆库 / 常驻记忆 instead of $MEMORY_DIR / PINNED', async () => {
    fakeSocket({ 'memory.list': { files: [{ rel_path: 'user/profile.md', pinned: true, tags: [] }] } });
    await act(async () => {
      render(<MemoryPanel />);
    });
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/MEMORY_DIR|PINNED/);
    expect(screen.getByText('记忆库')).toBeTruthy();
    expect(screen.getByText('常驻记忆')).toBeTruthy();
  });
});

describe('Cross-platform mobile font scaling parity', () => {
  const clientRoot = resolve(__dirname, '..');

  it('disables heuristic WebView text inflation via CSS text-size-adjust: 100%', () => {
    const globalCss = readFileSync(resolve(clientRoot, 'src/app/global.css'), 'utf8');
    expect(globalCss).toMatch(/html\s*\{[^}]*-webkit-text-size-adjust:\s*100%;[^}]*text-size-adjust:\s*100%;/s);
  });

  it('locks Android WebView textZoom to 100% and handles fontScale configChanges', () => {
    const mainActivity = readFileSync(
      resolve(clientRoot, 'android/app/src/main/java/dev/kesoku/app/MainActivity.java'),
      'utf8',
    );
    expect(mainActivity).toContain('static final int WEBVIEW_TEXT_ZOOM_PERCENT = 100;');
    expect(mainActivity).toContain('settings.setTextZoom(WEBVIEW_TEXT_ZOOM_PERCENT);');
    expect(mainActivity).not.toContain('getTextZoom() !=');
    // Must be applied both at initial WebView creation and on configuration changes.
    expect(mainActivity.match(/applyWebViewTypography\(/g)?.length ?? 0).toBeGreaterThanOrEqual(3);

    const manifest = readFileSync(resolve(clientRoot, 'android/app/src/main/AndroidManifest.xml'), 'utf8');
    expect(manifest).toMatch(/android:configChanges="[^"]*fontScale[^"]*"/);
  });

  it('defines 5 font size tiers in tokens.css and scales choices + subtitles proportionally in global.css', () => {
    const tokensCss = readFileSync(resolve(clientRoot, '../../packages/ui/src/tokens.css'), 'utf8');
    for (const tier of FONT_SIZE_OPTIONS) {
      expect(tokensCss).toContain(`:root[data-fontsize='${tier}']`);
    }
    expect(tokensCss).toContain('--fs-body: calc(var(--fs-body-base) * var(--fs-scale));');
    expect(tokensCss).toContain('--fs-choice: calc(var(--fs-choice-base) * var(--fs-scale));');
    expect(tokensCss).toContain('--fs-choice-sub: calc(var(--fs-choice-sub-base) * var(--fs-scale));');

    const globalCss = readFileSync(resolve(clientRoot, 'src/app/global.css'), 'utf8');
    expect(globalCss).toMatch(/\.k-choice\s*\{[^}]*font-size:\s*var\(--fs-choice\);/);
    expect(globalCss).toMatch(/\.k-choice-sub\s*\{[^}]*font-size:\s*var\(--fs-choice-sub\);/);
    expect(globalCss).toMatch(/\.k-q-group-label\s*\{[^}]*font-size:\s*var\(--fs-meta\);/);
  });

  it('lets users switch across all 5 font size tiers in SettingsScreen with live scale percentage and preview', async () => {
    fakeSocket({ 'device.list': { devices: [] } });
    render(<SettingsScreen onClose={() => {}} />);
    const row = screen.getByTestId('settings-fontsize-row');
    const radios = within(row).getAllByRole('radio');
    expect(radios).toHaveLength(5);
    expect(screen.getByTestId('settings-fontsize-pct').textContent).toBe('100%');
    expect(screen.getByTestId('settings-fontsize-preview')).toBeTruthy();

    // All Appearance card controls share consistent stacked k-kv-stack layout
    for (const id of ['settings-language-row', 'settings-theme-row', 'settings-fontsize-row', 'settings-galgame-height-row']) {
      expect(screen.getByTestId(id).className).toContain('k-kv-stack');
    }

    for (let i = 0; i < FONT_SIZE_OPTIONS.length; i++) {
      const tier = FONT_SIZE_OPTIONS[i]!;
      fireEvent.click(radios[i]!);
      expect(useStore.getState().settings.fontSize).toBe(tier);
      expect(radios[i]!.getAttribute('aria-checked')).toBe('true');
      expect(screen.getByTestId('settings-fontsize-pct').textContent).toBe(`${FONT_SIZE_SCALE_PERCENT[tier]}%`);
    }
  });

  it('normalizes legacy and invalid fontSize values safely', () => {
    expect(normalizeFontSize('xs')).toBe('xs');
    expect(normalizeFontSize('small')).toBe('small');
    expect(normalizeFontSize('standard')).toBe('standard');
    expect(normalizeFontSize('large')).toBe('large');
    expect(normalizeFontSize('xl')).toBe('xl');
    expect(normalizeFontSize('huge')).toBe('standard');
    expect(normalizeFontSize(undefined)).toBe('standard');

    actions.setSettings({ fontSize: 'bogus' as never });
    expect(useStore.getState().settings.fontSize).toBe('standard');

    actions.setSettings({ fontSize: 'xl' });
    actions.setSettings({ fontSize: undefined });
    expect(useStore.getState().settings.fontSize).toBe('standard');
  });
});
