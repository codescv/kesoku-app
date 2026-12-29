import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { makeEnvelope, type RuleRecord } from '@kesoku/protocol';
import { setUiLanguage } from '@kesoku/ui';
import { Shell } from '../../src/app/Shell';
import { TopBar } from '../../src/app/TopBar';
import { HouseRulesModal, HouseRulesSection } from '../../src/features/rules';
import { __test } from '../../src/lib/client';
import { actions, initialState, useStore } from '../../src/lib/store';
import { RpcError, type KesokuSocket } from '../../src/lib/ws';

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const CJK_RE = /[\u4e00-\u9fff\u3040-\u30ff]/;

function seedSession(
  rules: RuleRecord[] = [],
  opts: {
    modeId?: 'chat' | 'trpg' | 'galgame';
    instances?: unknown;
    streaming?: boolean;
  } = {},
) {
  const modeId = opts.modeId ?? 'trpg';
  const now = Date.now() / 1000;
  useStore.setState({
    ...initialState(),
    conn: { status: 'online', engineOnline: true, latencyMs: 12, deviceId: 'dev_1' },
    personas: [{ role_id: 'asuka', display_name: '飞鸟', tagline: '同伴', builtin: true, avatar_rev: 0 }] as never,
    currentSessionId: 's1',
    sessions: {
      s1: { session_id: 's1', title: '测试团', role: 'asuka', mode_id: modeId, chatbot_id: 'app', updated_at: now } as never,
    },
    stateFiles: {
      s1: {
        ...(modeId !== 'chat' ? { 'game/games.json': { instances: [{ id: 'g1', game: modeId, active: true }] } } : {}),
        ...(opts.instances ? { 'game/instances.json': opts.instances } : {}),
        'game/rules.json': { counter: rules.length, rules },
      },
    },
    previews: opts.streaming
      ? { s1: { turn_id: 't1', round_id: 0, text: '正在输出中…', thought: '', startedAt: Date.now() } }
      : {},
    ui: { ...initialState().ui, launchpad: false, screen: 'chat' },
  });
}

function mockRpc(handler: (type: string, payload: Record<string, unknown>) => unknown | Promise<unknown>) {
  const rpc = vi.fn(async (type: string, payload: Record<string, unknown>) => {
    const out = await handler(type, payload);
    return makeEnvelope(`${type}.result`, (out ?? { ok: true }) as Record<string, unknown>);
  });
  __test.setSocket({ send: vi.fn(), rpc } as unknown as KesokuSocket);
  return rpc;
}

beforeEach(() => {
  useStore.setState(initialState());
  setUiLanguage('zh-CN');
});

afterEach(() => {
  cleanup();
  __test.setSocket(null);
  setUiLanguage('system');
  vi.restoreAllMocks();
});

describe('HouseRulesSection & TopBar / Shell entrypoints', () => {
  it('renders compact active rules sorted pinned-first, zero emojis, and opens modal focused on clicked rule', () => {
    const rules: RuleRecord[] = [
      { id: 'R1', version: 1, scope: 'global', status: 'active', text: '普通规则', pinned: false },
      { id: 'R2', version: 2, scope: 'trpg', status: 'active', text: '置顶跑团规则', pinned: true },
      { id: 'R3', version: 1, scope: 'global', status: 'retired', text: '已废除', retire_reason: '过期' },
    ];
    seedSession(rules);
    const onOpen = vi.fn();
    render(<HouseRulesSection sessionId="s1" onOpen={onOpen} />);

    const sec = screen.getByTestId('house-rules-section');
    expect(sec.textContent).not.toMatch(EMOJI_RE);
    expect(screen.getByTestId('house-rules-section-count').textContent).toBe('2');

    const items = within(screen.getByTestId('house-rules-section-list')).getAllByRole('button');
    expect(items.map((el) => el.getAttribute('data-testid'))).toEqual([
      'house-rules-section-item-R2',
      'house-rules-section-item-R1',
    ]);
    expect(items[0]!.textContent).toContain('R2');
    expect(items[0]!.textContent).toContain('桌面跑团');

    fireEvent.click(items[0]!);
    expect(onOpen).toHaveBeenCalledWith('R2');
  });

  it('shows crisp empty CTA when editable and hides CTA in readOnly mode', () => {
    seedSession([]);
    const onOpen = vi.fn();
    const { rerender } = render(<HouseRulesSection sessionId="s1" onOpen={onOpen} />);
    const cta = screen.getByTestId('house-rules-section-empty-cta');
    expect(cta.textContent).toContain('暂无规则');
    fireEvent.click(cta);
    expect(onOpen).toHaveBeenCalledWith(undefined);

    rerender(<HouseRulesSection sessionId="s1" readOnly onOpen={onOpen} />);
    expect(screen.queryByTestId('house-rules-section-empty-cta')).toBeNull();
    expect(screen.getByTestId('house-rules-section-empty-ro')).toBeTruthy();
  });

  it('TopBar omits standalone topbar-rules-btn and exposes Rules entry with active count inside RoleModeCapsule sheet', () => {
    seedSession(
      [{ id: 'R1', version: 1, scope: 'global', status: 'active', text: '保持悬疑基调' }],
      { modeId: 'chat' },
    );

    render(<TopBar sessionId="s1" modeId="chat" onMenu={() => {}} showMenu={false} />);
    expect(screen.queryByTestId('topbar-rules-btn')).toBeNull();
    expect(screen.queryByTestId('topbar-rules-count')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '角色与模式' }));
    const btn = screen.getByTestId('capsule-rules-btn');
    expect(btn.querySelector('[data-ui-icon="scroll"]')).toBeTruthy();
    expect(btn.textContent).toContain('规则');
    expect(screen.getByTestId('capsule-rules-count').textContent).toBe('1');
    expect(btn.textContent).not.toMatch(EMOJI_RE);

    fireEvent.click(btn);
    expect(useStore.getState().ui.houseRulesModal).toEqual({ sessionId: 's1' });
  });

  it('Shell opens portaled HouseRulesModal from RoleModeCapsule sheet tap', () => {
    seedSession(
      [{ id: 'R1', version: 1, scope: 'global', status: 'active', text: '每次回复两段以内' }],
      { modeId: 'galgame' },
    );
    mockRpc(() => ({ ok: true }));

    render(<Shell />);
    expect(screen.queryByTestId('topbar-rules-btn')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '角色与模式' }));
    fireEvent.click(screen.getByTestId('capsule-rules-btn'));
    const modal = screen.getByTestId('house-rules-modal');
    expect(modal.getAttribute('role')).toBe('dialog');
    expect(modal.getAttribute('aria-modal')).toBe('true');
    expect(modal.textContent).toContain('每次回复两段以内');
  });
});

describe('HouseRulesModal full interactive flows', () => {
  it('adds a rule with scope selection, IME-safe 600B UTF-8 counter (480B warn), Ctrl+Enter shortcut, and similar_tombstone notice', async () => {
    seedSession([], {
      modeId: 'trpg',
      instances: [{ id: 'i1', game: 'trpg', active: true }],
    });
    const added: RuleRecord = { id: 'R1', version: 1, scope: 'trpg', status: 'active', text: '战斗先掷先攻' };
    const rpc = mockRpc((_type, payload) => {
      if (payload.action === 'add') {
        return {
          ok: true,
          session_id: 's1',
          action: 'add',
          rule: added,
          rules: [added],
          counter: 1,
          similar_tombstone: { id: 'R0', text: '先攻固定顺序' },
        };
      }
      return { ok: true };
    });

    render(<HouseRulesModal open sessionId="s1" modeId="trpg" onClose={() => {}} />);

    const textarea = screen.getByTestId('rules-add-textarea') as HTMLTextAreaElement;
    const submit = screen.getByTestId('rules-add-submit') as HTMLButtonElement;
    const bytesEl = screen.getByTestId('rules-add-bytes');
    const scopeSel = screen.getByTestId('rules-add-scope') as HTMLSelectElement;

    expect(submit.disabled).toBe(true);
    expect(bytesEl.textContent).toBe('0 / 600 B');

    // Warning state at 480 UTF-8 bytes (160 CJK chars) -> warns but keeps submit enabled
    fireEvent.change(textarea, { target: { value: '规'.repeat(160) } });
    expect(bytesEl.textContent).toBe('480 / 600 B');
    expect(bytesEl.className).toContain('is-warn');
    expect(bytesEl.className).not.toContain('is-over');
    expect(submit.disabled).toBe(false);

    // Exact 600 UTF-8 bytes (200 CJK chars) -> still valid
    fireEvent.change(textarea, { target: { value: '规'.repeat(200) } });
    expect(bytesEl.textContent).toBe('600 / 600 B');
    expect(bytesEl.className).toContain('is-warn');
    expect(bytesEl.className).not.toContain('is-over');
    expect(submit.disabled).toBe(false);

    // Exceed 600 UTF-8 bytes (200 CJK + '!' = 601 bytes) -> disables submit & marks over-limit
    fireEvent.change(textarea, { target: { value: '规'.repeat(200) + '!' } });
    fireEvent.compositionEnd(textarea);
    expect(bytesEl.className).toContain('is-over');
    expect(submit.disabled).toBe(true);

    // Valid CJK text + scope change
    fireEvent.change(scopeSel, { target: { value: 'trpg' } });
    fireEvent.change(textarea, { target: { value: '战斗先掷先攻' } });
    expect(bytesEl.textContent).toBe('18 / 600 B');
    expect(submit.disabled).toBe(false);

    // IME Enter must be ignored
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true, keyCode: 229 });
    expect(rpc).not.toHaveBeenCalled();

    // Real Ctrl+Enter submits
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });

    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith(
        'rules.update',
        { session_id: 's1', action: 'add', text: '战斗先掷先攻', scope: 'trpg' },
        { session_id: 's1' },
      );
    });

    // Store patched immediately -> active card appears & similar_tombstone notice renders
    expect(await screen.findByTestId('rule-card-R1')).toBeTruthy();
    expect(screen.getByTestId('house-rules-similar-notice').textContent).toContain('R0');
    expect(textarea.value).toBe('');
  });

  it('supports inline editing with scope change, 600B validation, and Escape layering', async () => {
    const r1: RuleRecord = { id: 'R1', version: 1, scope: 'global', status: 'active', text: '旧规则' };
    seedSession([r1], { modeId: 'trpg' });
    const updated: RuleRecord = { id: 'R1', version: 2, scope: 'trpg', status: 'active', text: '新规则' };
    const rpc = mockRpc(() => ({
      ok: true,
      session_id: 's1',
      action: 'update',
      rule: updated,
      rules: [updated],
      counter: 1,
    }));
    const onClose = vi.fn();

    render(<HouseRulesModal open sessionId="s1" modeId="trpg" onClose={onClose} />);

    // Open inline edit
    fireEvent.click(screen.getByTestId('rule-edit-R1'));
    expect(screen.getByTestId('rule-edit-form-R1')).toBeTruthy();

    // First Escape cancels inline edit ONLY (modal stays open)
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('rule-edit-form-R1')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Re-open inline edit, change scope + text, save
    fireEvent.click(screen.getByTestId('rule-edit-R1'));
    const saveBtn = screen.getByTestId('rule-edit-save-R1') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true); // unchanged

    fireEvent.change(screen.getByTestId('rule-edit-scope-R1'), { target: { value: 'trpg' } });
    fireEvent.change(screen.getByTestId('rule-edit-textarea-R1'), { target: { value: '新规则' } });
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith(
        'rules.update',
        { session_id: 's1', action: 'update', rule_id: 'R1', text: '新规则', scope: 'trpg' },
        { session_id: 's1' },
      );
    });

    await waitFor(() => {
      const card = screen.getByTestId('rule-card-R1');
      expect(card.textContent).toContain('v2');
      expect(card.textContent).toContain('新规则');
      expect(card.textContent).toContain('桌面跑团');
    });

    // Escape now closes modal since no inline edit/retire is open
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('pins and unpins a rule and immediately re-sorts pinned rules first', async () => {
    const r1: RuleRecord = { id: 'R1', version: 1, scope: 'global', status: 'active', text: '第一条', pinned: false };
    const r2: RuleRecord = { id: 'R2', version: 1, scope: 'global', status: 'active', text: '第二条', pinned: false };
    seedSession([r1, r2]);
    mockRpc((_t, payload) => {
      const nextR2: RuleRecord = { ...r2, pinned: Boolean(payload.pinned) };
      return { ok: true, session_id: 's1', action: 'pin', rule: nextR2, rules: [r1, nextR2], counter: 2 };
    });

    render(<HouseRulesModal open sessionId="s1" onClose={() => {}} />);

    const list = screen.getByTestId('house-rules-active-list');
    expect(Array.from(list.children).map((el) => el.getAttribute('data-rule-id'))).toEqual(['R1', 'R2']);

    fireEvent.click(screen.getByTestId('rule-pin-R2'));
    await waitFor(() => {
      const reordered = screen.getByTestId('house-rules-active-list');
      expect(Array.from(reordered.children).map((el) => el.getAttribute('data-rule-id'))).toEqual(['R2', 'R1']);
      expect(screen.getByTestId('rule-pin-R2').getAttribute('aria-pressed')).toBe('true');
    });
  });

  it('performs 2-step inline retire with reason, escapes retire bar cleanly, and revives from collapsible retired archive', async () => {
    const r1: RuleRecord = { id: 'R1', version: 1, scope: 'global', status: 'active', text: '禁止私聊' };
    seedSession([r1]);
    const rpc = mockRpc((_t, payload) => {
      if (payload.action === 'retire') {
        const retired: RuleRecord = { ...r1, status: 'retired', retire_reason: String(payload.reason ?? '') };
        return { ok: true, session_id: 's1', action: 'retire', rule: retired, rules: [retired], counter: 1 };
      }
      if (payload.action === 'revive') {
        const revived: RuleRecord = { ...r1, status: 'active' };
        return { ok: true, session_id: 's1', action: 'revive', rule: revived, rules: [revived], counter: 1, revived: true };
      }
      return { ok: true };
    });
    const onClose = vi.fn();

    render(<HouseRulesModal open sessionId="s1" onClose={onClose} />);

    // Step 1: click retire button -> expands confirm box (no RPC yet)
    fireEvent.click(screen.getByTestId('rule-retire-R1'));
    expect(screen.getByTestId('rule-retire-box-R1')).toBeTruthy();
    expect(rpc).not.toHaveBeenCalled();

    // Escape closes inline retire bar only
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('rule-retire-box-R1')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Re-open retire box, enter reason, confirm
    fireEvent.click(screen.getByTestId('rule-retire-R1'));
    fireEvent.change(screen.getByTestId('rule-retire-reason-R1'), { target: { value: '允许自由交流' } });
    fireEvent.click(screen.getByTestId('rule-retire-confirm-R1'));

    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith(
        'rules.update',
        { session_id: 's1', action: 'retire', rule_id: 'R1', reason: '允许自由交流' },
        { session_id: 's1' },
      );
    });

    // Collapsed by default
    const toggle = await screen.findByTestId('house-rules-retired-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('house-rules-retired-list')).toBeNull();

    // Expand retired list -> shows text, reason, and Restore button
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const retiredRow = screen.getByTestId('rule-retired-R1');
    expect(retiredRow.textContent).toContain('禁止私聊');
    expect(retiredRow.textContent).toContain('允许自由交流');

    // Revive with 1 click
    fireEvent.click(screen.getByTestId('rule-revive-R1'));
    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith(
        'rules.update',
        { session_id: 's1', action: 'revive', rule_id: 'R1' },
        { session_id: 's1' },
      );
      expect(screen.getByTestId('rule-card-R1')).toBeTruthy();
    });
  });

  it('recovers from RULE_TOMBSTONE_CONFLICT with 1-click force_revive on add and update', async () => {
    const r2Retired: RuleRecord = { id: 'R2', version: 1, scope: 'global', status: 'retired', text: '禁止剧透' };
    const r1Active: RuleRecord = { id: 'R1', version: 1, scope: 'global', status: 'active', text: '轻度提示' };
    seedSession([r1Active, r2Retired]);

    let addAttempts = 0;
    const rpc = mockRpc((_t, payload) => {
      if (payload.action === 'add') {
        addAttempts += 1;
        if (!payload.force_revive) {
          throw new RpcError('RULE_TOMBSTONE_CONFLICT', 'conflicts with R2', {
            tombstone_id: 'R2',
            tombstone_text: '禁止剧透',
          });
        }
        const revived: RuleRecord = { ...r2Retired, status: 'active', version: 2 };
        return {
          ok: true,
          session_id: 's1',
          action: 'add',
          rule: revived,
          rules: [r1Active, revived],
          counter: 2,
          revived: true,
        };
      }
      if (payload.action === 'update') {
        if (!payload.force_revive) {
          throw new RpcError('RULE_TOMBSTONE_CONFLICT', 'conflicts with R2', {
            tombstone_id: 'R2',
            tombstone_text: '禁止剧透',
          });
        }
        const updated: RuleRecord = { ...r1Active, text: String(payload.text), version: 2 };
        return {
          ok: true,
          session_id: 's1',
          action: 'update',
          rule: updated,
          rules: [updated, { ...r2Retired, status: 'active', version: 2 }],
          counter: 2,
          revived: true,
        };
      }
      return { ok: true };
    });

    render(<HouseRulesModal open sessionId="s1" onClose={() => {}} />);

    // Add conflict -> banner -> click 恢复并启用
    fireEvent.change(screen.getByTestId('rules-add-textarea'), { target: { value: '禁止剧透' } });
    fireEvent.click(screen.getByTestId('rules-add-submit'));

    const banner = await screen.findByTestId('rules-add-conflict');
    expect(banner.textContent).toContain('R2');
    expect(banner.textContent).toContain('禁止剧透');
    expect(addAttempts).toBe(1);

    fireEvent.click(screen.getByTestId('rules-conflict-revive'));
    await waitFor(() => {
      expect(rpc).toHaveBeenLastCalledWith(
        'rules.update',
        { session_id: 's1', action: 'add', text: '禁止剧透', scope: 'global', force_revive: true },
        { session_id: 's1' },
      );
      expect(screen.getByTestId('rule-card-R2')).toBeTruthy();
    });

    // Update conflict -> inline edit banner -> click 恢复并启用
    fireEvent.click(screen.getByTestId('rule-edit-R1'));
    fireEvent.change(screen.getByTestId('rule-edit-textarea-R1'), { target: { value: '绝不剧透' } });
    fireEvent.click(screen.getByTestId('rule-edit-save-R1'));

    const editBanner = await screen.findByTestId('rules-edit-conflict');
    expect(editBanner.textContent).toContain('R2');
    fireEvent.click(screen.getByTestId('rules-edit-conflict-revive'));
    await waitFor(() => {
      expect(rpc).toHaveBeenLastCalledWith(
        'rules.update',
        { session_id: 's1', action: 'update', rule_id: 'R1', text: '绝不剧透', force_revive: true },
        { session_id: 's1' },
      );
    });
  });

  it('shows non-blocking streaming notice while busy and still permits edits', () => {
    seedSession([{ id: 'R1', version: 1, scope: 'global', status: 'active', text: '保持节奏' }], { streaming: true });
    render(<HouseRulesModal open sessionId="s1" onClose={() => {}} />);

    expect(screen.getByTestId('house-rules-streaming-note')).toBeTruthy();
    expect((screen.getByTestId('rules-add-textarea') as HTMLTextAreaElement).disabled).toBe(false);
    expect((screen.getByTestId('rule-pin-R1') as HTMLButtonElement).disabled).toBe(false);
  });

  it('renders cleanly in readOnly mode, hiding add form and all mutation controls while showing retired rules', () => {
    seedSession([
      { id: 'R1', version: 1, scope: 'global', status: 'active', text: '只读生效规则', pinned: true },
      { id: 'R2', version: 1, scope: 'global', status: 'retired', text: '只读已废除规则', retire_reason: '归档' },
    ]);
    render(<HouseRulesModal open sessionId="s1" readOnly onClose={() => {}} />);

    expect(screen.getByTestId('rule-card-R1').textContent).toContain('只读生效规则');
    expect(screen.queryByTestId('house-rules-add-form')).toBeNull();
    expect(screen.queryByTestId('rule-pin-R1')).toBeNull();
    expect(screen.queryByTestId('rule-edit-R1')).toBeNull();
    expect(screen.queryByTestId('rule-retire-R1')).toBeNull();

    fireEvent.click(screen.getByTestId('house-rules-retired-toggle'));
    expect(screen.getByTestId('rule-retired-R2').textContent).toContain('只读已废除规则');
    expect(screen.queryByTestId('rule-revive-R2')).toBeNull();
  });

  it('enforces strict press-and-release backdrop dismiss guard', () => {
    seedSession([{ id: 'R1', version: 1, scope: 'global', status: 'active', text: '拖拽不误关' }]);
    const onClose = vi.fn();
    render(<HouseRulesModal open sessionId="s1" onClose={onClose} />);

    const backdrop = screen.getByTestId('house-rules-backdrop');
    const modal = screen.getByTestId('house-rules-modal');

    // Drag selection starting inside modal and releasing on backdrop must NOT close
    fireEvent.mouseDown(modal);
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();

    // Clean press-and-release directly on backdrop MUST close
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders English locale with zero CJK characters and zero emojis', () => {
    setUiLanguage('en');
    seedSession([
      { id: 'R1', version: 2, scope: 'trpg', status: 'active', text: 'Keep replies concise', pinned: true },
      { id: 'R2', version: 1, scope: 'global', status: 'retired', text: 'Old rule', retire_reason: 'Replaced' },
    ], { streaming: true });

    render(<HouseRulesModal open sessionId="s1" modeId="trpg" onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('house-rules-retired-toggle'));

    const modal = screen.getByTestId('house-rules-modal');
    expect(modal.textContent).not.toMatch(CJK_RE);
    expect(modal.textContent).not.toMatch(EMOJI_RE);
    expect(modal.textContent).toContain('Rules');
    expect(modal.textContent).not.toContain('House Rules');
    expect(modal.textContent).toContain('Tabletop RPG');

    // Switch live to Japanese
    act(() => setUiLanguage('ja'));
    expect(modal.textContent).toContain('ルール');
    expect(modal.textContent).not.toContain('ハウスルール');
  });

  it('P1-1: resets draft/scope/busy on session switch and ignores stale in-flight responses from prior session', async () => {
    const now = Date.now() / 1000;
    useStore.setState({
      ...initialState(),
      conn: { status: 'online', engineOnline: true, latencyMs: 10, deviceId: 'dev_1' },
      currentSessionId: 'sA',
      sessions: {
        sA: { session_id: 'sA', title: 'A', role: 'asuka', mode_id: 'trpg', chatbot_id: 'app', updated_at: now } as never,
        sB: { session_id: 'sB', title: 'B', role: 'asuka', mode_id: 'chat', chatbot_id: 'app', updated_at: now } as never,
      },
      stateFiles: {
        sA: {
          'game/games.json': [{ id: 'g1', game: 'trpg', active: true }],
          'game/rules.json': { counter: 0, rules: [] },
        },
        sB: {
          'game/games.json': [],
          'game/rules.json': { counter: 0, rules: [] },
        },
      },
    });

    let rejectA!: (err: unknown) => void;
    const rpc = vi.fn((_type: string, payload: Record<string, unknown>) => {
      if (payload.session_id === 'sA') {
        return new Promise((_res, rej) => {
          rejectA = rej;
        });
      }
      const added: RuleRecord = {
        id: 'R1',
        version: 1,
        scope: String(payload.scope ?? 'global'),
        status: 'active',
        text: String(payload.text ?? ''),
      };
      return Promise.resolve(
        makeEnvelope('rules.update.result', {
          ok: true,
          session_id: 'sB',
          action: 'add',
          rule: added,
          rules: [added],
          counter: 1,
        }),
      );
    });
    __test.setSocket({ send: vi.fn(), rpc } as unknown as KesokuSocket);

    const { rerender } = render(<HouseRulesModal open sessionId="sA" modeId="trpg" onClose={() => {}} />);

    // Pick trpg scope and start an in-flight add in session A
    fireEvent.change(screen.getByTestId('rules-add-scope'), { target: { value: 'trpg' } });
    expect(screen.getByTestId('rules-add-scope-hint')).toBeTruthy();
    fireEvent.change(screen.getByTestId('rules-add-textarea'), { target: { value: 'A的草稿' } });
    fireEvent.click(screen.getByTestId('rules-add-submit'));

    // Switch modal to session B while A's request is still in flight
    rerender(<HouseRulesModal open sessionId="sB" modeId="chat" onClose={() => {}} />);

    const taB = screen.getByTestId('rules-add-textarea') as HTMLTextAreaElement;
    const scopeB = screen.getByTestId('rules-add-scope') as HTMLSelectElement;
    expect(taB.value).toBe('');
    expect(taB.disabled).toBe(false);
    expect(scopeB.value).toBe('global');

    // Type a draft in B, then settle A's stale request with RULE_TOMBSTONE_CONFLICT
    fireEvent.change(taB, { target: { value: 'B的新规则' } });
    await act(async () => {
      rejectA(
        new RpcError('RULE_TOMBSTONE_CONFLICT', 'stale A conflict', {
          tombstone_id: 'R9',
          tombstone_text: 'A的旧墓碑',
        }),
      );
      await Promise.resolve();
    });

    // B must NOT show A's conflict banner and must keep B's draft intact
    expect(screen.queryByTestId('rules-add-conflict')).toBeNull();
    expect(taB.value).toBe('B的新规则');

    // Submitting in B sends scope:'global', NEVER leaked scope:'trpg'
    fireEvent.click(screen.getByTestId('rules-add-submit'));
    await waitFor(() => {
      expect(rpc).toHaveBeenLastCalledWith(
        'rules.update',
        { session_id: 'sB', action: 'add', text: 'B的新规则', scope: 'global' },
        { session_id: 'sB' },
      );
    });
  });

  it('P1-2: marks inactive-scope rules, excludes them from Capsule/Section/Modal badge counts, and hides stopped game scopes', () => {
    const now = Date.now() / 1000;
    const rules: RuleRecord[] = [
      { id: 'R1', version: 1, scope: 'global', status: 'active', text: '通用规则' },
      { id: 'R2', version: 1, scope: 'trpg', status: 'active', text: '已停止的跑团规则' },
    ];
    useStore.setState({
      ...initialState(),
      conn: { status: 'online', engineOnline: true, latencyMs: 10, deviceId: 'dev_1' },
      currentSessionId: 's1',
      sessions: {
        s1: { session_id: 's1', title: '测试', role: 'asuka', mode_id: 'trpg', chatbot_id: 'app', updated_at: now } as never,
      },
      stateFiles: {
        s1: {
          // trpg instance stopped!
          'game/games.json': [{ id: 'g1', game: 'trpg', active: false }],
          'game/rules.json': { counter: 2, rules },
        },
      },
      ui: { ...initialState().ui, launchpad: false, screen: 'chat' },
    });

    render(
      <>
        <TopBar sessionId="s1" modeId="trpg" onMenu={() => {}} showMenu={false} />
        <HouseRulesSection sessionId="s1" modeId="trpg" />
        <HouseRulesModal open sessionId="s1" modeId="trpg" onClose={() => {}} />
      </>,
    );

    expect(screen.queryByTestId('topbar-rules-btn')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '角色与模式' }));

    // Only R1 (global) is currently visible -> count is 1 across Capsule, Section, and Modal
    expect(screen.getByTestId('capsule-rules-count').textContent).toBe('1');
    expect(screen.getByTestId('house-rules-section-count').textContent).toBe('1');
    expect(screen.getByTestId('house-rules-active-count').textContent).toBe('1 条生效');

    // R2 is clearly marked inactive in both Section and Modal, yet still editable/retirable
    expect(screen.getByTestId('house-rules-section-inactive-R2')).toBeTruthy();
    expect(screen.getByTestId('rule-inactive-scope-R2')).toBeTruthy();
    expect(screen.getByTestId('rule-edit-R2')).toBeTruthy();
    expect(screen.getByTestId('rule-retire-R2')).toBeTruthy();

    // Add scope dropdown must NOT offer stopped 'trpg'
    const options = Array.from((screen.getByTestId('rules-add-scope') as HTMLSelectElement).options).map((o) => o.value);
    expect(options).toEqual(['global']);
  });

  it('P2 #2 & #9: omits unchanged non-ASCII scope on inline edit and renders retire confirm box below rule text', async () => {
    const r1: RuleRecord = { id: 'R1', version: 1, scope: '自定义范围', status: 'active', text: '旧文案' };
    seedSession([r1], { modeId: 'chat' });
    const updated: RuleRecord = { ...r1, version: 2, text: '新文案' };
    const rpc = mockRpc(() => ({
      ok: true,
      session_id: 's1',
      action: 'update',
      rule: updated,
      rules: [updated],
      counter: 1,
    }));

    render(<HouseRulesModal open sessionId="s1" modeId="chat" onClose={() => {}} />);

    // Verify retire confirm box renders AFTER rule text
    fireEvent.click(screen.getByTestId('rule-retire-R1'));
    const card = screen.getByTestId('rule-card-R1');
    const ruleTextEl = card.querySelector('.kr-rule-text')!;
    const retireBoxEl = screen.getByTestId('rule-retire-box-R1');
    expect(Boolean(ruleTextEl.compareDocumentPosition(retireBoxEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    // Edit text only without changing non-ASCII scope -> payload must omit `scope`
    fireEvent.click(screen.getByTestId('rule-edit-R1'));
    fireEvent.change(screen.getByTestId('rule-edit-textarea-R1'), { target: { value: '新文案' } });
    fireEvent.click(screen.getByTestId('rule-edit-save-R1'));

    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith(
        'rules.update',
        { session_id: 's1', action: 'update', rule_id: 'R1', text: '新文案' },
        { session_id: 's1' },
      );
    });
  });

  it('P2 #1: Shell closes HouseRulesModal when currentSessionId switches to another session', () => {
    const now = Date.now() / 1000;
    useStore.setState({
      ...initialState(),
      conn: { status: 'online', engineOnline: true, latencyMs: 10, deviceId: 'dev_1' },
      personas: [{ role_id: 'asuka', display_name: '飞鸟', tagline: '同伴', builtin: true, avatar_rev: 0 }] as never,
      currentSessionId: 's1',
      sessions: {
        s1: { session_id: 's1', title: 'S1', role: 'asuka', mode_id: 'chat', chatbot_id: 'app', updated_at: now } as never,
        s2: { session_id: 's2', title: 'S2', role: 'asuka', mode_id: 'chat', chatbot_id: 'app', updated_at: now } as never,
      },
      stateFiles: {
        s1: { 'game/rules.json': { counter: 0, rules: [] } },
        s2: { 'game/rules.json': { counter: 0, rules: [] } },
      },
      ui: { ...initialState().ui, launchpad: false, screen: 'chat' },
    });

    render(<Shell />);
    fireEvent.click(screen.getByRole('button', { name: '角色与模式' }));
    fireEvent.click(screen.getByTestId('capsule-rules-btn'));
    expect(screen.getByTestId('house-rules-modal')).toBeTruthy();

    act(() => {
      useStore.setState({ currentSessionId: 's2' });
    });
    expect(screen.queryByTestId('house-rules-modal')).toBeNull();
  });

  it('hydrates an unopened non-current session via openSession(keepUi: true), shows session pill, and keeps currentSessionId unchanged', async () => {
    const now = Date.now() / 1000;
    useStore.setState({
      ...initialState(),
      conn: { status: 'online', engineOnline: true, latencyMs: 10, deviceId: 'dev_1' },
      personas: [{ role_id: 'asuka', display_name: '飞鸟', tagline: '同伴', builtin: true, avatar_rev: 0 }] as never,
      currentSessionId: 's1',
      sessions: {
        s1: { session_id: 's1', title: '当前对话', role: 'asuka', mode_id: 'chat', chatbot_id: 'app', updated_at: now } as never,
        s2: { session_id: 's2', title: '未打开的会话', role: 'asuka', mode_id: 'chat', chatbot_id: 'app', updated_at: now - 10 } as never,
      },
      stateFiles: {
        s1: { 'game/rules.json': { counter: 0, rules: [] } },
      },
      ui: { ...initialState().ui, launchpad: false, screen: 'chat' },
    });

    let resolveSnap!: (env: ReturnType<typeof makeEnvelope>) => void;
    const rpc = vi.fn((type: string, payload: Record<string, unknown>) => {
      if (type === 'session.open' && payload.session_id === 's2') {
        return new Promise<ReturnType<typeof makeEnvelope>>((r) => {
          resolveSnap = r;
        });
      }
      return Promise.resolve(makeEnvelope(`${type}.result`, { ok: true }));
    });
    __test.setSocket({ send: vi.fn(), rpc } as unknown as KesokuSocket);

    render(<Shell />);
    act(() => {
      actions.setUi({ houseRulesModal: { sessionId: 's2' } });
    });

    // Shows loading indicator and cross-session title pill while openSession is in flight
    expect(screen.getByTestId('house-rules-session-pill').textContent).toBe('未打开的会话');
    expect(screen.getByTestId('house-rules-loading')).toBeTruthy();
    expect(useStore.getState().currentSessionId).toBe('s1');
    expect(rpc).toHaveBeenCalledWith('session.open', { session_id: 's2' }, { retryOnReconnect: true });

    // Resolve snapshot -> rules appear, loading clears, currentSessionId remains s1
    await act(async () => {
      resolveSnap(
        makeEnvelope('session.snapshot', {
          session: { session_id: 's2', title: '未打开的会话', role: 'asuka', mode_id: 'chat', chatbot_id: 'app', updated_at: now },
          last_messages: [],
          state_files: {
            'game/rules.json': {
              counter: 1,
              rules: [{ id: 'R1', version: 1, scope: 'global', status: 'active', text: '远端加载的规则' }],
            },
          },
          head_seq: 1,
          origin_channel: 'app',
        }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByTestId('house-rules-loading')).toBeNull();
      expect(screen.getByTestId('rule-card-R1').textContent).toContain('远端加载的规则');
    });
    expect(useStore.getState().currentSessionId).toBe('s1');
  });

  it('shows loadFailed error and retry button when unopened-session hydration fails', async () => {
    const now = Date.now() / 1000;
    useStore.setState({
      ...initialState(),
      conn: { status: 'online', engineOnline: true, latencyMs: 10, deviceId: 'dev_1' },
      currentSessionId: 's1',
      sessions: {
        s1: { session_id: 's1', title: 'S1', role: 'asuka', mode_id: 'chat', chatbot_id: 'app', updated_at: now } as never,
        s2: { session_id: 's2', title: 'S2', role: 'asuka', mode_id: 'chat', chatbot_id: 'app', updated_at: now - 5 } as never,
      },
      stateFiles: { s1: {} },
    });

    let attempt = 0;
    const rpc = vi.fn(async (type: string) => {
      if (type === 'session.open') {
        attempt += 1;
        if (attempt === 1) throw new Error('offline');
        return makeEnvelope('session.snapshot', {
          session: { session_id: 's2', title: 'S2', role: 'asuka', mode_id: 'chat', chatbot_id: 'app', updated_at: now },
          last_messages: [],
          state_files: {
            'game/rules.json': {
              counter: 1,
              rules: [{ id: 'R1', version: 1, scope: 'global', status: 'active', text: '重试后加载成功' }],
            },
          },
          head_seq: 1,
          origin_channel: 'app',
        });
      }
      return makeEnvelope(`${type}.result`, { ok: true });
    });
    __test.setSocket({ send: vi.fn(), rpc } as unknown as KesokuSocket);

    render(<HouseRulesModal open sessionId="s2" onClose={() => {}} />);
    const errBanner = await screen.findByTestId('house-rules-error');
    expect(errBanner.textContent).toContain('读取规则失败');

    fireEvent.click(screen.getByTestId('house-rules-retry'));
    expect(await screen.findByTestId('rule-card-R1')).toBeTruthy();
    expect(screen.queryByTestId('house-rules-error')).toBeNull();
  });

  it('derives frame-0 modalReadOnly from SessionSummary for unopened foreign sessions (zero edit flash)', async () => {
    const now = Date.now() / 1000;
    useStore.setState({
      ...initialState(),
      conn: { status: 'online', engineOnline: true, latencyMs: 10, deviceId: 'dev_1' },
      personas: [{ role_id: 'asuka', display_name: '飞鸟', tagline: '同伴', builtin: true, avatar_rev: 0 }] as never,
      currentSessionId: 's1',
      sessions: {
        s1: { session_id: 's1', title: '本地会话', role: 'asuka', mode_id: 'chat', chatbot_id: 'app', updated_at: now } as never,
        sForeign: {
          session_id: 'sForeign',
          title: '外部群聊',
          role: 'asuka',
          mode_id: 'chat',
          chatbot_id: 'discord',
          origin_channel: 'discord',
          app_bound: false,
          updated_at: now - 5,
        } as never,
      },
      stateFiles: { s1: {} },
      // Notice: origin and takenOver have NEVER been populated for sForeign yet!
      origin: {},
      takenOver: {},
      ui: { ...initialState().ui, launchpad: false, screen: 'chat' },
    });

    let resolveSnap!: (env: ReturnType<typeof makeEnvelope>) => void;
    const rpc = vi.fn((type: string) => {
      if (type === 'session.open') {
        return new Promise<ReturnType<typeof makeEnvelope>>((r) => {
          resolveSnap = r;
        });
      }
      return Promise.resolve(makeEnvelope(`${type}.result`, { ok: true }));
    });
    __test.setSocket({ send: vi.fn(), rpc } as unknown as KesokuSocket);

    render(<Shell />);
    act(() => {
      actions.setUi({ houseRulesModal: { sessionId: 'sForeign' } });
    });

    // Frame 0 while session.open is still pending: strictly read-only, zero edit controls
    const modal = screen.getByTestId('house-rules-modal');
    expect(modal.textContent).toContain('只读模式');
    expect(screen.queryByTestId('house-rules-add-form')).toBeNull();
    expect(screen.getByTestId('house-rules-loading')).toBeTruthy();

    await act(async () => {
      resolveSnap(
        makeEnvelope('session.snapshot', {
          session: {
            session_id: 'sForeign',
            title: '外部群聊',
            role: 'asuka',
            mode_id: 'chat',
            chatbot_id: 'discord',
            origin_channel: 'discord',
            app_bound: false,
            updated_at: now,
          },
          last_messages: [],
          state_files: {
            'game/rules.json': {
              counter: 1,
              rules: [{ id: 'R1', version: 1, scope: 'global', status: 'active', text: '外部只读规则' }],
            },
          },
          head_seq: 1,
          origin_channel: 'discord',
        }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByTestId('rule-card-R1').textContent).toContain('外部只读规则');
    });
    expect(screen.queryByTestId('house-rules-add-form')).toBeNull();
    expect(screen.queryByTestId('rule-pin-R1')).toBeNull();
    expect(screen.queryByTestId('rule-edit-R1')).toBeNull();
    expect(screen.queryByTestId('rule-retire-R1')).toBeNull();
  });

  it('guards add, edit, pin, retire, and revive against same-frame double-submit and renders custom select carets', async () => {
    const r1: RuleRecord = { id: 'R1', version: 1, scope: 'global', status: 'active', text: '原有规则', pinned: false };
    const r2: RuleRecord = { id: 'R2', version: 1, scope: 'global', status: 'retired', text: '旧规则', retire_reason: '停用' };
    seedSession([r1, r2], { modeId: 'trpg' });

    const deferreds: Array<(val: Record<string, unknown>) => void> = [];
    const rpc = mockRpc(() => new Promise((resolve) => deferreds.push(resolve)));

    render(<HouseRulesModal open sessionId="s1" modeId="trpg" onClose={() => {}} />);

    // Custom flat chevron caret on add-scope select
    const addScopeSel = screen.getByTestId('rules-add-scope');
    expect(addScopeSel.parentElement?.className).toContain('kr-select-wrap');
    expect(addScopeSel.parentElement?.querySelector('.kr-select-caret[data-ui-icon="chevron-down"]')).toBeTruthy();

    // 1. Same-frame double-click on Add button sends strictly 1 rules.update(add) RPC
    const textarea = screen.getByTestId('rules-add-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '防连点新规则' } });
    const addBtn = screen.getByTestId('rules-add-submit') as HTMLButtonElement;
    act(() => {
      addBtn.click();
      addBtn.click();
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(addBtn.disabled).toBe(true);
    expect(addBtn.getAttribute('aria-busy')).toBe('true');
    const r3: RuleRecord = { id: 'R3', version: 1, scope: 'global', status: 'active', text: '防连点新规则', pinned: false };
    await act(async () => {
      deferreds.shift()?.({ ok: true, session_id: 's1', action: 'add', rule: r3, rules: [r1, r2, r3], counter: 3 });
      await Promise.resolve();
    });
    expect(await screen.findByTestId('rule-card-R3')).toBeTruthy();

    // 2. Same-frame double-click on Pin sends strictly 1 RPC
    const pinBtn = screen.getByTestId('rule-pin-R1') as HTMLButtonElement;
    act(() => {
      pinBtn.click();
      pinBtn.click();
    });
    expect(rpc).toHaveBeenCalledTimes(2);
    await act(async () => {
      const r1Pinned: RuleRecord = { ...r1, pinned: true };
      deferreds.shift()?.({ ok: true, session_id: 's1', action: 'pin', rule: r1Pinned, rules: [r1Pinned, r2, r3], counter: 3 });
      await Promise.resolve();
    });

    // 3. Inline edit has custom caret + same-frame double-click on Save sends strictly 1 RPC
    fireEvent.click(screen.getByTestId('rule-edit-R1'));
    const editScopeSel = screen.getByTestId('rule-edit-scope-R1');
    expect(editScopeSel.parentElement?.className).toContain('kr-select-wrap');
    expect(editScopeSel.parentElement?.querySelector('.kr-select-caret[data-ui-icon="chevron-down"]')).toBeTruthy();
    fireEvent.change(screen.getByTestId('rule-edit-textarea-R1'), { target: { value: '编辑后规则' } });
    const saveBtn = screen.getByTestId('rule-edit-save-R1') as HTMLButtonElement;
    act(() => {
      saveBtn.click();
      saveBtn.click();
    });
    expect(rpc).toHaveBeenCalledTimes(3);
    await act(async () => {
      const r1Updated: RuleRecord = { ...r1, pinned: true, version: 2, text: '编辑后规则' };
      deferreds.shift()?.({ ok: true, session_id: 's1', action: 'update', rule: r1Updated, rules: [r1Updated, r2, r3], counter: 3 });
      await Promise.resolve();
    });

    // 4. Same-frame double-click on Retire confirm sends strictly 1 RPC
    fireEvent.click(screen.getByTestId('rule-retire-R3'));
    const retireConfirm = screen.getByTestId('rule-retire-confirm-R3') as HTMLButtonElement;
    act(() => {
      retireConfirm.click();
      retireConfirm.click();
    });
    expect(rpc).toHaveBeenCalledTimes(4);
    await act(async () => {
      const r3Retired: RuleRecord = { ...r3, status: 'retired' };
      const r1Updated: RuleRecord = { ...r1, pinned: true, version: 2, text: '编辑后规则' };
      deferreds.shift()?.({ ok: true, session_id: 's1', action: 'retire', rule: r3Retired, rules: [r1Updated, r2, r3Retired], counter: 3 });
      await Promise.resolve();
    });

    // 5. Same-frame double-click on Revive sends strictly 1 RPC
    fireEvent.click(screen.getByTestId('house-rules-retired-toggle'));
    const reviveBtn = screen.getByTestId('rule-revive-R2') as HTMLButtonElement;
    act(() => {
      reviveBtn.click();
      reviveBtn.click();
    });
    expect(rpc).toHaveBeenCalledTimes(5);
    await act(async () => {
      const r2Revived: RuleRecord = { ...r2, status: 'active' };
      const r3Retired: RuleRecord = { ...r3, status: 'retired' };
      const r1Updated: RuleRecord = { ...r1, pinned: true, version: 2, text: '编辑后规则' };
      deferreds.shift()?.({ ok: true, session_id: 's1', action: 'revive', rule: r2Revived, rules: [r1Updated, r2Revived, r3Retired], counter: 3 });
      await Promise.resolve();
    });
    expect(useStore.getState().toasts.some((t) => t.tone === 'error')).toBe(false);
  });

  it('preserves in-flight lock across modal close/reopen and clears add draft on settlement while closed', async () => {
    seedSession([], { modeId: 'trpg' });
    let resolveAdd!: (val: Record<string, unknown>) => void;
    const rpc = mockRpc(() => new Promise((resolve) => (resolveAdd = resolve)));

    const { rerender } = render(<HouseRulesModal open sessionId="s1" modeId="trpg" onClose={() => {}} />);
    fireEvent.change(screen.getByTestId('rules-add-textarea'), { target: { value: '关闭期间提交' } });
    act(() => {
      screen.getByTestId('rules-add-submit').click();
    });
    expect(rpc).toHaveBeenCalledTimes(1);

    // Close and immediately reopen while RPC is still in flight -> button stays locked/disabled
    rerender(<HouseRulesModal open={false} sessionId="s1" modeId="trpg" onClose={() => {}} />);
    rerender(<HouseRulesModal open sessionId="s1" modeId="trpg" onClose={() => {}} />);
    const reopenedSubmit = screen.getByTestId('rules-add-submit') as HTMLButtonElement;
    expect(reopenedSubmit.disabled).toBe(true);
    expect(reopenedSubmit.getAttribute('aria-busy')).toBe('true');

    // Close again before RPC settles -> settlement still clears draft & updates store cleanly
    rerender(<HouseRulesModal open={false} sessionId="s1" modeId="trpg" onClose={() => {}} />);
    const r1: RuleRecord = { id: 'R1', version: 1, scope: 'global', status: 'active', text: '关闭期间提交', pinned: false };
    await act(async () => {
      resolveAdd({ ok: true, session_id: 's1', action: 'add', rule: r1, rules: [r1], counter: 1 });
      await Promise.resolve();
    });
    rerender(<HouseRulesModal open sessionId="s1" modeId="trpg" onClose={() => {}} />);
    expect((screen.getByTestId('rules-add-textarea') as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByTestId('rule-card-R1')).toBeTruthy();
  });
});
