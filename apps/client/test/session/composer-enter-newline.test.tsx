import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { setUiLanguage } from '@kesoku/ui';

const m = vi.hoisted(() => ({
  sendMessage: vi.fn(async () => undefined),
  pick: vi.fn(async () => true),
  upload: vi.fn(),
  retry: vi.fn(),
  ensureSession: vi.fn(async () => 's1'),
  resolveMedia: vi.fn(async () => null),
}));
vi.mock('../../src/lib/client', () => ({ kesoku: m }));

import { actions, initialState, useStore } from '../../src/lib/store';
import { Composer } from '../../src/features/session/Composer';
import { MessageList } from '../../src/features/session/MessageList';

function seed(status: 'online' | 'reconnecting' = 'online') {
  useStore.setState((s) => ({
    conn: { ...s.conn, status },
    sessions: { s1: { session_id: 's1', title: 't', updated_at: 1 } as never },
    currentSessionId: 's1',
    items: { s1: [{ key: 'q1', message_id: 'q1', kind: 'assistant', ts: 1 }] },
  }));
}

const textarea = () => screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
const sendBtn = () => screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;

/** Fires keydown and returns true when the default action was NOT prevented. */
function keyDown(el: Element, init: Record<string, unknown>): boolean {
  let notPrevented = true;
  act(() => {
    notPrevented = fireEvent.keyDown(el, init);
  });
  return notPrevented;
}

beforeAll(() => setUiLanguage('zh-CN'));
afterAll(() => setUiLanguage('system'));
beforeEach(() => {
  setUiLanguage('zh-CN');
  useStore.setState(initialState(), true);
  m.sendMessage.mockReset().mockResolvedValue(undefined);
  m.pick.mockReset().mockResolvedValue(true);
  m.ensureSession.mockReset().mockResolvedValue('s1');
});
afterEach(() => cleanup());

describe('Composer Enter key inserts a newline instead of sending', () => {
  it('textarea advertises a newline/return key to soft keyboards', () => {
    seed();
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    expect(textarea().getAttribute('enterkeyhint')).toBe('enter');
    expect(sendBtn().getAttribute('aria-keyshortcuts')).toBe('Control+Enter Meta+Enter');
  });

  it('plain Enter does not send and does not prevent the native newline', async () => {
    seed();
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    fireEvent.change(textarea(), { target: { value: 'line1' } });
    expect(sendBtn().disabled).toBe(false);
    expect(keyDown(textarea(), { key: 'Enter' })).toBe(true);
    await act(async () => {});
    expect(m.sendMessage).not.toHaveBeenCalled();
    expect(textarea().value).toBe('line1');
  });

  it('Shift+Enter does not send and does not prevent the native newline', async () => {
    seed();
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    fireEvent.change(textarea(), { target: { value: 'line1' } });
    expect(keyDown(textarea(), { key: 'Enter', shiftKey: true })).toBe(true);
    await act(async () => {});
    expect(m.sendMessage).not.toHaveBeenCalled();
  });

  it('plain Enter with a staged pick still does not send the pick', async () => {
    seed();
    actions.setUi({ composerPick: { sessionId: 's1', questionMessageId: 'q1', items: [{ value: 'A', label: 'A' }], multi: false } });
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    expect(keyDown(textarea(), { key: 'Enter' })).toBe(true);
    await act(async () => {});
    expect(m.pick).not.toHaveBeenCalled();
    expect(useStore.getState().ui.composerPick).not.toBeNull();
  });

  it.each([
    ['Ctrl+Enter', { ctrlKey: true }],
    ['Meta+Enter', { metaKey: true }],
  ])('%s sends the multi-line draft intact and prevents the newline', async (_label, mods) => {
    seed();
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    fireEvent.change(textarea(), { target: { value: 'line1\nline2' } });
    let notPrevented = true;
    await act(async () => {
      notPrevented = fireEvent.keyDown(textarea(), { key: 'Enter', ...mods });
    });
    expect(notPrevented).toBe(false);
    expect(m.sendMessage).toHaveBeenCalledTimes(1);
    expect(m.sendMessage).toHaveBeenCalledWith('s1', 'line1\nline2', []);
    expect(textarea().value).toBe('');
  });

  it.each([
    ['Ctrl+Enter', { ctrlKey: true }],
    ['Meta+Enter', { metaKey: true }],
  ])('%s does not send while an IME composition is active', async (_label, mods) => {
    seed();
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    fireEvent.change(textarea(), { target: { value: 'nihao' } });
    expect(keyDown(textarea(), { key: 'Enter', isComposing: true, ...mods })).toBe(true);
    await act(async () => {});
    expect(m.sendMessage).not.toHaveBeenCalled();
    expect(textarea().value).toBe('nihao');
  });

  it('Ctrl+Enter does not send when there is nothing to send', async () => {
    seed();
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    fireEvent.change(textarea(), { target: { value: '  \n  ' } });
    expect(sendBtn().disabled).toBe(true);
    keyDown(textarea(), { key: 'Enter', ctrlKey: true });
    keyDown(textarea(), { key: 'Enter', metaKey: true });
    await act(async () => {});
    expect(m.sendMessage).not.toHaveBeenCalled();
  });

  it('Ctrl/Meta+Enter does not send while offline', async () => {
    seed('reconnecting');
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    fireEvent.change(textarea(), { target: { value: 'hello' } });
    expect(sendBtn().disabled).toBe(true);
    keyDown(textarea(), { key: 'Enter', ctrlKey: true });
    keyDown(textarea(), { key: 'Enter', metaKey: true });
    await act(async () => {});
    expect(m.sendMessage).not.toHaveBeenCalled();
    expect(textarea().value).toBe('hello');
  });

  it('clicking Send sends multi-line text with internal newlines preserved', async () => {
    seed();
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    fireEvent.change(textarea(), { target: { value: '\nline1\nline2\n\nline4\n' } });
    await act(async () => {
      fireEvent.click(sendBtn());
    });
    expect(m.sendMessage).toHaveBeenCalledWith('s1', 'line1\nline2\n\nline4', []);
    expect(textarea().value).toBe('');
  });

  it('Escape still clears an active quote, then an active pick', () => {
    seed();
    actions.setUi({
      composerQuote: { text: 'quoted', sessionId: 's1', n: 1 },
      composerPick: { sessionId: 's1', questionMessageId: 'q1', items: [{ value: 'A', label: 'A' }], multi: false },
    });
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    expect(screen.getByTestId('composer-quote')).toBeTruthy();
    expect(screen.getByTestId('composer-pick')).toBeTruthy();

    expect(keyDown(textarea(), { key: 'Escape' })).toBe(false);
    expect(useStore.getState().ui.composerQuote).toBeNull();
    expect(useStore.getState().ui.composerPick).not.toBeNull();

    expect(keyDown(textarea(), { key: 'Escape' })).toBe(false);
    expect(useStore.getState().ui.composerPick).toBeNull();
    expect(m.sendMessage).not.toHaveBeenCalled();
  });

  it('auto-grows for multi-line drafts (capped at 160px) and resets after sending', async () => {
    seed();
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    const ta = textarea();
    let scrollHeight = 100;
    Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: () => scrollHeight });
    Object.defineProperty(ta, 'clientHeight', { configurable: true, get: () => 49 });
    Object.defineProperty(ta, 'offsetHeight', { configurable: true, get: () => 52 });

    fireEvent.change(ta, { target: { value: 'a\nb\nc' } });
    expect(ta.style.height).toBe('103px');

    scrollHeight = 400;
    fireEvent.change(ta, { target: { value: 'a\nb\nc\nd\ne\nf\ng\nh' } });
    expect(ta.style.height).toBe('160px');

    await act(async () => {
      fireEvent.keyDown(ta, { key: 'Enter', ctrlKey: true });
    });
    expect(m.sendMessage).toHaveBeenCalledWith('s1', 'a\nb\nc\nd\ne\nf\ng\nh', []);
    expect(ta.value).toBe('');
    expect(ta.style.height).toBe('');
  });
});

describe('multi-line user messages render cleanly', () => {
  it('keeps newlines in the user bubble text and the bubble preserves whitespace', () => {
    useStore.setState({
      sessions: { s1: { session_id: 's1', title: 't', updated_at: 1 } as never },
      items: { s1: [{ key: 'u1', message_id: 'u1', kind: 'user', text: 'line1\nline2\n\nline4', ts: 1 }] },
    });
    render(<MessageList sessionId="s1" modeId="chat" />);
    const text = document.querySelector('.k-row-user .k-bubble-user .k-user-text')!;
    expect(text.textContent).toBe('line1\nline2\n\nline4');

    const css = readFileSync(resolve(__dirname, '../../src/app/global.css'), 'utf8');
    const rule = css.match(/^\.k-bubble-user\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(rule).toMatch(/white-space:\s*pre-wrap/);
  });
});
