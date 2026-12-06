import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ModeId } from '@kesoku/protocol';
import { setUiLanguage } from '@kesoku/ui';

const m = vi.hoisted(() => ({
  sendMessage: vi.fn(async (_sid: string, _text: string) => true as boolean),
  upload: vi.fn(),
  ensureSession: vi.fn(async () => 's1'),
  loadOlder: vi.fn(async () => undefined),
  resolveMedia: vi.fn(async () => null),
  retry: vi.fn(async () => undefined),
  pick: vi.fn(async () => true),
}));
vi.mock('../src/lib/client', () => ({ kesoku: m }));

import { actions, initialState, useStore } from '../src/lib/store';
import { MessageList } from '../src/features/session/MessageList';
import { Composer } from '../src/features/session/Composer';

function seedSession(sid: string, modeId: ModeId, displayName = '美绪', status: 'online' | 'offline' = 'online') {
  useStore.setState({
    conn: { status, engineOnline: status === 'online', latencyMs: 10, deviceId: 'dev1' } as never,
    personas: [{ role_id: 'mio', display_name: displayName, tagline: '', builtin: false, avatar_rev: 0 } as never],
    sessions: {
      [sid]: { session_id: sid, title: '', role: 'mio', mode_id: modeId, chatbot_id: 'app', updated_at: Date.now() / 1000 } as never,
    },
    currentSessionId: sid,
    items: { [sid]: [] },
  });
}

function renderPair(modeId: ModeId, sid = 's1') {
  return render(
    <>
      <MessageList sessionId={sid} modeId={modeId} />
      <Composer sessionId={sid} modeId={modeId} roleName="美绪" />
    </>,
  );
}

beforeAll(() => setUiLanguage('zh-CN'));
afterAll(() => setUiLanguage('system'));
beforeEach(() => {
  setUiLanguage('zh-CN');
  useStore.setState(initialState());
  m.sendMessage.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ModeEmpty adversarial edge cases', () => {
  it('rapid double-click on a prefill card fills once without sending, keeps grid mounted, and preserves mid-text caret', () => {
    seedSession('s1', 'trpg');
    renderPair('trpg');
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    const card = screen.getByTestId('starter-card-0');
    fireEvent.click(card);
    fireEvent.click(card);
    expect(m.sendMessage).not.toHaveBeenCalled();
    expect(ta.value).toBe('开始新团，先给我 6 个不同题材的世界观挑选');
    expect(screen.getByTestId('mode-empty-grid')).toBeTruthy();

    const next = `${ta.value.slice(0, 3)}X${ta.value.slice(3)}`;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(ta, next);
      ta.setSelectionRange(4, 4);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(ta.selectionStart).toBe(4);
  });

  it('uses the short persona name (same as Shell roleName) for bilingual display_name in card copy and prefill', () => {
    seedSession('s1', 'galgame', '斋藤飞鸟 Asuka');
    renderPair('galgame');
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    const card0 = screen.getByTestId('starter-card-0');
    expect(card0.textContent).toContain('开始和斋藤飞鸟约会');
    expect(card0.textContent).not.toContain('Asuka');
    fireEvent.click(card0);
    expect(m.sendMessage).not.toHaveBeenCalled();
    expect(ta.value).toBe('开始和斋藤飞鸟约会');

    const edited = `${ta.value}，去镰仓看海`;
    fireEvent.change(ta, { target: { value: edited } });
    fireEvent.click(card0);
    expect(ta.value).toBe(edited);
    expect(m.sendMessage).not.toHaveBeenCalled();
  });

  it('offline: all prefill cards stay usable while voice stays disabled and Composer send remains disabled', () => {
    seedSession('s1', 'chat', '美绪', 'offline');
    renderPair('chat');
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    const prefill0 = screen.getByTestId('starter-card-0') as HTMLButtonElement; // chat.0 = prefill (formerly send)
    const prefill2 = screen.getByTestId('starter-card-2') as HTMLButtonElement; // chat.2 = prefill
    const voice = screen.getByTestId('starter-card-5') as HTMLButtonElement; // chat.5 = voice
    const sendBtn = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;

    expect(prefill0.disabled).toBe(false);
    expect(prefill2.disabled).toBe(false);
    expect(voice.disabled).toBe(true);

    fireEvent.click(prefill0);
    expect(m.sendMessage).not.toHaveBeenCalled();
    expect(ta.value).toBe('随便聊点什么，你来起个话题吧');
    expect(sendBtn.disabled).toBe(true);
  });

  it('prefill places caret at end and keeps focus after switching to a second prefill card', () => {
    seedSession('s1', 'story_theater');
    renderPair('story_theater');
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    fireEvent.click(screen.getByTestId('starter-card-0'));
    fireEvent.click(screen.getByTestId('starter-card-1'));
    expect(ta.value).toBe('想看作品剧情小剧场，作品和章节是：');
    expect(document.activeElement).toBe(ta);
    expect(ta.selectionStart).toBe(ta.value.length);
    expect(ta.selectionEnd).toBe(ta.value.length);
  });

  it('re-clicking the same prefill card after the user typed past it keeps the user edit (no silent data loss)', () => {
    seedSession('s1', 'story_theater');
    renderPair('story_theater');
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    fireEvent.click(screen.getByTestId('starter-card-0'));
    const edited = `${ta.value}红楼梦 第三回`;
    fireEvent.change(ta, { target: { value: edited } });
    fireEvent.click(screen.getByTestId('starter-card-0'));
    expect(ta.value).toBe(edited);
    expect(document.activeElement).toBe(ta);
  });

  it('after re-clicking an unchanged prefill card, a later mid-text edit does not yank the caret to the end', () => {
    seedSession('s1', 'story_theater');
    renderPair('story_theater');
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    fireEvent.click(screen.getByTestId('starter-card-0'));
    fireEvent.click(screen.getByTestId('starter-card-0')); // same text -> no state change
    // Simulate the user tapping mid-text and typing one char at index 3.
    const next = `${ta.value.slice(0, 3)}X${ta.value.slice(3)}`;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(ta, next);
      ta.setSelectionRange(4, 4);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(ta.value).toBe(next);
    expect(ta.selectionStart).toBe(4);
  });

  it('control: after a single prefill click, a later mid-text edit keeps the caret where the user typed', () => {
    seedSession('s1', 'story_theater');
    renderPair('story_theater');
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    fireEvent.click(screen.getByTestId('starter-card-0'));
    const next = `${ta.value.slice(0, 3)}X${ta.value.slice(3)}`;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(ta, next);
      ta.setSelectionRange(4, 4);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(ta.selectionStart).toBe(4);
  });

  it('drops a composerInsert tagged for another session, and WorkoutPanel-style prevN+1 inserts still append after a starter', () => {
    seedSession('s1', 'story_theater');
    renderPair('story_theater');
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    act(() => {
      actions.setUi({ composerInsert: { text: 'leak', replace: true, sessionId: 's2', n: 1 } });
    });
    expect(ta.value).toBe('');
    expect(useStore.getState().ui.composerInsert).toBeNull();

    fireEvent.click(screen.getByTestId('starter-card-0'));
    const base = ta.value;
    act(() => {
      const prevN = useStore.getState().ui.composerInsert?.n ?? 0;
      actions.setUi({ composerInsert: { text: '加料', n: prevN + 1 } });
    });
    expect(ta.value).toBe(`${base} 加料`);
  });
});
