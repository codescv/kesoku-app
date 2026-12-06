import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { setUiLanguage } from '@kesoku/ui';

const m = vi.hoisted(() => ({
  sendMessage: vi.fn(async () => undefined),
  upload: vi.fn(),
  ensureSession: vi.fn(async () => 's1'),
  resolveMedia: vi.fn(async () => null),
}));
vi.mock('../../src/lib/client', () => ({ kesoku: m }));

import { actions, appendDraftSnippets, draftHasSnippet, initialState, useStore } from '../../src/lib/store';
import { Composer } from '../../src/features/session/Composer';
import { makeCardContext } from '../../src/features/session/cardContext';

function seed(sid = 's1') {
  useStore.setState({
    conn: { status: 'online', engineOnline: true, latencyMs: 10, deviceId: 'dev1' },
    sessions: { [sid]: { session_id: sid, title: '', role: 'mio', mode_id: 'trpg', chatbot_id: 'app', updated_at: 1 } as never },
    currentSessionId: sid,
    items: { [sid]: [] },
  });
}

const textarea = () => screen.getByLabelText('消息输入框') as HTMLTextAreaElement;

beforeAll(() => setUiLanguage('zh-CN'));
afterAll(() => setUiLanguage('system'));
beforeEach(() => {
  setUiLanguage('zh-CN');
  useStore.setState(initialState());
});
afterEach(() => cleanup());

describe('draft snippet helpers', () => {
  it('draftHasSnippet matches whole whitespace-delimited runs only', () => {
    expect(draftHasSnippet('甲使用【突刺】。', '甲使用【突刺】。')).toBe(true);
    expect(draftHasSnippet('先观察 甲使用【突刺】。 再说', '甲使用【突刺】。')).toBe(true);
    expect(draftHasSnippet('A uses Slash. B uses Heal.', 'B uses Heal.')).toBe(true);
    expect(draftHasSnippet('攻击力', '攻击')).toBe(false);
    expect(draftHasSnippet('xSlash', 'Slash')).toBe(false);
    expect(draftHasSnippet('Slash Slashx', 'Slashx')).toBe(true);
    expect(draftHasSnippet('anything', '   ')).toBe(true);
  });

  it('appendDraftSnippets skips blanks / duplicates and never doubles whitespace', () => {
    expect(appendDraftSnippets('', ['a', 'b', 'a'])).toBe('a b');
    expect(appendDraftSnippets('draft ', ['a'])).toBe('draft a');
    expect(appendDraftSnippets('a', ['a', '  ', 'b'])).toBe('a b');
    expect(appendDraftSnippets('攻击力', ['攻击'])).toBe('攻击力 攻击');
  });
});

describe('Composer deduplicated panel inserts', () => {
  it('rapid consecutive panel taps before Composer consumes the insert are coalesced, not lost', () => {
    seed();
    render(<Composer sessionId="s1" modeId="trpg" roleName="美绪" />);
    act(() => {
      actions.appendComposer('甲使用【突刺】。', 's1');
      actions.appendComposer('使用道具【药水】。', 's1');
      actions.appendComposer('甲使用【突刺】。', 's1');
    });
    expect(textarea().value).toBe('甲使用【突刺】。 使用道具【药水】。');
    expect(useStore.getState().ui.composerInsert).toBeNull();
  });

  it('tapping the same chip twice does not insert the snippet twice; a new chip still appends', () => {
    seed();
    render(<Composer sessionId="s1" modeId="trpg" roleName="美绪" />);
    const ctx = makeCardContext('s1', '', 'trpg');
    act(() => ctx.insertComposer('发动合体技【双重斩】。'));
    act(() => ctx.insertComposer('发动合体技【双重斩】。'));
    expect(textarea().value).toBe('发动合体技【双重斩】。');
    act(() => ctx.insertComposer('触发场地机关【吊灯】。'));
    expect(textarea().value).toBe('发动合体技【双重斩】。 触发场地机关【吊灯】。');
  });

  it('cardContext inserts are scoped to their session and dropped for another session', () => {
    seed('s2');
    render(<Composer sessionId="s2" modeId="trpg" roleName="美绪" />);
    act(() => makeCardContext('s1', '', 'trpg').insertComposer('leak'));
    expect(textarea().value).toBe('');
    expect(useStore.getState().ui.composerInsert).toBeNull();
  });

  it('a pending replace (prefill) insert is kept when a panel snippet lands before it is consumed', () => {
    actions.setUi({ composerInsert: { text: '想用的战术是：', replace: true, sessionId: 's1', n: 1 } });
    actions.appendComposer('甲使用【突刺】。', 's1');
    const pending = useStore.getState().ui.composerInsert;
    expect(pending).toMatchObject({ replace: true, sessionId: 's1', text: '想用的战术是： 甲使用【突刺】。' });
    expect(pending!.n).toBeGreaterThan(1);
  });

  it('legacy plain composerInsert (no parts) still appends, and skips an exact duplicate of the draft tail', () => {
    seed();
    render(<Composer sessionId="s1" modeId="trpg" roleName="美绪" />);
    act(() => actions.setUi({ composerInsert: { text: '全员反串', n: 1 } }));
    expect(textarea().value).toBe('全员反串');
    act(() => actions.setUi({ composerInsert: { text: '全员反串', n: 2 } }));
    expect(textarea().value).toBe('全员反串');
    act(() => actions.setUi({ composerInsert: { text: '加料', n: 3 } }));
    expect(textarea().value).toBe('全员反串 加料');
  });

  it('panel inserts never clear a staged question pick', () => {
    seed();
    render(<Composer sessionId="s1" modeId="trpg" roleName="美绪" />);
    const pick = { sessionId: 's1', questionMessageId: 'q1', items: [{ value: 'a', label: 'A', key: '0' }], multi: true };
    act(() => actions.setUi({ composerPick: pick }));
    act(() => actions.appendComposer('使用道具【药水】。', 's1'));
    expect(textarea().value).toBe('使用道具【药水】。');
    expect(useStore.getState().ui.composerPick).toMatchObject({ questionMessageId: 'q1', items: [{ value: 'a' }] });
  });
});
