import { StrictMode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MODE_IDS, type ModeId } from '@kesoku/protocol';
import { modeMeta, setUiLanguage } from '@kesoku/ui';

const m = vi.hoisted(() => ({
  sendMessage: vi.fn(async () => undefined),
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
import { MODE_STARTERS, ModeEmpty } from '../src/features/session/ModeEmpty';

const EMOJI_RE = /\p{Extended_Pictographic}/u;

const track = { stop: vi.fn() };
const recorders: FakeRecorder[] = [];

class FakeRecorder {
  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  static isTypeSupported(mime: string) {
    return mime === 'audio/webm';
  }
  constructor() {
    recorders.push(this);
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['voice'], { type: 'audio/webm' }) });
    this.onstop?.();
  }
}

function seedSession(sid: string, modeId: ModeId, roleId = 'mio', displayName = '美绪') {
  useStore.setState({
    conn: { status: 'online', engineOnline: true, latencyMs: 10, deviceId: 'dev1' },
    personas: [{ role_id: roleId, display_name: displayName, tagline: '', builtin: false, avatar_rev: 0 } as never],
    sessions: {
      [sid]: {
        session_id: sid,
        title: '',
        role: roleId,
        mode_id: modeId,
        chatbot_id: 'app',
        updated_at: Date.now() / 1000,
      } as never,
    },
    currentSessionId: sid,
    items: { [sid]: [] },
  });
}

beforeAll(() => setUiLanguage('zh-CN'));
afterAll(() => setUiLanguage('system'));

beforeEach(() => {
  setUiLanguage('zh-CN');
  useStore.setState(initialState());
  recorders.length = 0;
  track.stop.mockReset();
  m.sendMessage.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ModeEmpty · 8 modes × 6 open-ended starter cards', () => {
  it.each(MODE_IDS)('renders 6 flat-SVG starter cards with zero emojis for mode %s', (modeId) => {
    expect(MODE_STARTERS[modeId]).toHaveLength(6);
    seedSession('s1', modeId, 'mio', '美绪');
    const { container } = render(<MessageList sessionId="s1" modeId={modeId} />);
    const grid = screen.getByTestId('mode-empty-grid');
    const cards = within(grid).getAllByRole('button');
    expect(cards).toHaveLength(6);

    for (const item of MODE_STARTERS[modeId]) {
      expect(item.kind).not.toBe('send');
    }

    for (const card of cards) {
      expect(card.textContent ?? '').not.toMatch(EMOJI_RE);
      // Leading icon + trailing action cue icon both come from <UiIcon /> SVG.
      expect(card.querySelectorAll('svg[data-ui-icon]').length).toBe(2);
      expect(card.querySelector('.k-starter-cue svg[data-ui-icon="send"]')).toBeNull();
      if (card.dataset.starterKind === 'prefill') {
        expect(card.querySelector('.k-starter-cue svg[data-ui-icon="edit"]')).toBeTruthy();
      }
      expect(card.querySelector('.k-starter-title')?.textContent?.trim().length).toBeGreaterThan(0);
      expect(card.querySelector('.k-starter-sub')?.textContent?.trim().length).toBeGreaterThan(0);
    }

    // Header uses compact 44px ModeIcon
    const modeSvg = container.querySelector('.k-mode-empty-icon svg[data-mode-icon]');
    expect(modeSvg?.getAttribute('width')).toBe('44');
  });

  it('interpolates active persona {role} dynamically in galgame cards without hardcoded character names', () => {
    seedSession('s1', 'galgame', 'custom_hana', '花音');
    render(
      <>
        <MessageList sessionId="s1" modeId="galgame" />
        <Composer sessionId="s1" modeId="galgame" roleName="花音" />
      </>,
    );

    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    const card0 = screen.getByTestId('starter-card-0');
    expect(card0.textContent).toContain('开始和花音约会');
    fireEvent.click(card0);
    expect(m.sendMessage).not.toHaveBeenCalled();
    expect(ta.value).toBe('开始和花音约会');
    expect(document.activeElement).toBe(ta);
    expect(ta.selectionStart).toBe(ta.value.length);
    expect(ta.selectionEnd).toBe(ta.value.length);

    const card4 = screen.getByTestId('starter-card-4');
    fireEvent.click(card4);
    expect(ta.value).toBe('想和花音来一场换装约会，风格是：');
    expect(document.activeElement).toBe(ta);
    expect(m.sendMessage).not.toHaveBeenCalled();
  });

  it('formerly-send cards prefill Composer so users can tweak before sending', async () => {
    seedSession('s1', 'trpg');
    render(
      <>
        <MessageList sessionId="s1" modeId="trpg" />
        <Composer sessionId="s1" modeId="trpg" roleName="美绪" />
      </>,
    );
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;

    fireEvent.click(screen.getByTestId('starter-card-0'));
    expect(m.sendMessage).not.toHaveBeenCalled();
    expect(ta.value).toBe('开始新团，先给我 6 个不同题材的世界观挑选');

    fireEvent.click(screen.getByTestId('starter-card-1'));
    expect(m.sendMessage).not.toHaveBeenCalled();
    expect(ta.value).toBe('开一局荒诞整活喜剧基调的新团，先给我 6 个世界观挑选');

    const tweaked = '开一局荒诞整活喜剧基调的新团，人数 3 人';
    fireEvent.change(ta, { target: { value: tweaked } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });
    expect(m.sendMessage).toHaveBeenCalledWith('s1', tweaked, []);
  });

  it.each(MODE_IDS)('prefills Composer on every prefill starter without auto-sending for mode %s', (modeId) => {
    seedSession('s1', modeId, 'mio', '美绪');
    render(
      <>
        <MessageList sessionId="s1" modeId={modeId} />
        <Composer sessionId="s1" modeId={modeId} roleName="美绪" />
      </>,
    );
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    for (const [idx, item] of MODE_STARTERS[modeId].entries()) {
      if (item.kind !== 'prefill') continue;
      fireEvent.click(screen.getByTestId(`starter-card-${idx}`));
      expect(m.sendMessage).not.toHaveBeenCalled();
      expect(ta.value.trim().length).toBeGreaterThan(0);
      expect(document.activeElement).toBe(ta);
    }
  });

  it('prefill cards replace prior draft cleanly and focus Composer, while default composerInsert keeps append behavior', () => {
    seedSession('s1', 'story_theater');
    render(
      <>
        <MessageList sessionId="s1" modeId="story_theater" />
        <Composer sessionId="s1" modeId="story_theater" roleName="美绪" />
      </>,
    );

    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    // Empty session placeholder reads naturally
    expect(ta.placeholder).toBe('输入作品名与章节，或继续剧情指令...');

    // Click prefill card 0
    fireEvent.click(screen.getByTestId('starter-card-0'));
    expect(ta.value).toBe('想看小说小剧场，书名和章回是：');
    expect(document.activeElement).toBe(ta);

    // Clicking another prefill card replaces instead of concatenating
    fireEvent.click(screen.getByTestId('starter-card-3'));
    expect(ta.value).toBe('这局小剧场的选角规则我想定为：');

    // Legacy append behavior (replace omitted / false, e.g. WorkoutPanel / cardContext) still appends
    act(() => {
      actions.setUi({ composerInsert: { text: '全员反串', n: 9999999999999 } });
    });
    expect(ta.value).toBe('这局小剧场的选角规则我想定为： 全员反串');
  });

  it('media starter without caption opens MediaPickerSheet directly without altering draft text', () => {
    seedSession('s1', 'pokemon_assistant');
    render(
      <StrictMode>
        <MessageList sessionId="s1" modeId="pokemon_assistant" />
        <Composer sessionId="s1" modeId="pokemon_assistant" roleName="美绪" />
      </StrictMode>,
    );

    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    expect(ta.value).toBe('');
    expect(screen.queryByTestId('media-picker-sheet')).toBeNull();

    fireEvent.click(screen.getByTestId('starter-card-0'));
    expect(screen.getByTestId('media-picker-sheet')).toBeTruthy();
    expect(ta.value).toBe('');
    expect(useStore.getState().ui.composerAction).toBeNull();
  });

  it('media starter with caption populates caption via replace and opens MediaPickerSheet', () => {
    seedSession('s1', 'travel_companion');
    render(
      <StrictMode>
        <MessageList sessionId="s1" modeId="travel_companion" />
        <Composer sessionId="s1" modeId="travel_companion" roleName="美绪" />
      </StrictMode>,
    );

    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: '旧草稿' } });

    fireEvent.click(screen.getByTestId('starter-card-0'));
    expect(ta.value).toBe('帮我看看这张菜单，按我的忌口排雷并推荐招牌菜');
    expect(screen.getByTestId('media-picker-sheet')).toBeTruthy();

    // Close picker and trigger card 4 (second media starter with caption)
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByTestId('starter-card-4'));
    expect(ta.value).toBe('帮我识别这张图里的文字，并提醒需要注意的成分或规则');
    expect(screen.getByTestId('media-picker-sheet')).toBeTruthy();
  });

  it('voice starter triggers recording under StrictMode and guards against re-triggering while already recording', async () => {
    seedSession('s1', 'translator');
    render(
      <StrictMode>
        <MessageList sessionId="s1" modeId="translator" />
        <Composer sessionId="s1" modeId="translator" roleName="美绪" />
      </StrictMode>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('starter-card-1'));
    });

    expect(screen.getByTestId('composer-recording-bar')).toBeTruthy();
    expect(recorders).toHaveLength(1);
    expect(useStore.getState().ui.composerAction).toBeNull();

    // Triggering another voice action while already recording is safely ignored
    await act(async () => {
      actions.setUi({ composerAction: { kind: 'voice', sessionId: 's1', n: Date.now() + 100 } });
    });
    expect(recorders).toHaveLength(1);
    expect(useStore.getState().ui.composerAction).toBeNull();
  });

  it('readOnly omits actionable starter cards and blocks Composer actions/inserts', () => {
    seedSession('s1', 'chat');
    render(
      <>
        <MessageList sessionId="s1" modeId="chat" readOnly />
        <Composer sessionId="s1" modeId="chat" roleName="美绪" readOnly />
      </>,
    );

    expect(screen.queryByTestId('mode-empty-grid')).toBeNull();
    expect(screen.queryByTestId('starter-card-0')).toBeNull();

    // Even if store receives an action/insert while readOnly, Composer drops it without side effects
    act(() => {
      actions.setUi({
        composerAction: { kind: 'voice', sessionId: 's1', n: 1 },
        composerInsert: { text: 'should drop', replace: true, sessionId: 's1', n: 1 },
      });
    });
    expect(recorders).toHaveLength(0);
    expect(useStore.getState().ui.composerAction).toBeNull();
    expect(useStore.getState().ui.composerInsert).toBeNull();
  });

  it('clears stale composerAction and closes MediaPickerSheet when switching sessions', async () => {
    seedSession('s1', 'travel_companion');
    const { rerender } = render(
      <>
        <ModeEmpty modeId="travel_companion" sessionId="s1" roleName="美绪" />
        <Composer sessionId="s1" modeId="travel_companion" roleName="美绪" />
      </>,
    );

    const camBtn = screen.getByRole('button', { name: '拍照或选图' });
    // Open media picker on s1
    fireEvent.click(screen.getByTestId('starter-card-0'));
    expect(screen.getByTestId('media-picker-sheet')).toBeTruthy();
    expect(camBtn.getAttribute('aria-expanded')).toBe('true');

    // Switch to s2 -> picker begins closing immediately and unmounts after Sheet exit transition
    rerender(
      <>
        <ModeEmpty modeId="travel_companion" sessionId="s2" roleName="美绪" />
        <Composer sessionId="s2" modeId="travel_companion" roleName="美绪" />
      </>,
    );
    expect(camBtn.getAttribute('aria-expanded')).toBe('false');
    await waitFor(() => expect(screen.queryByTestId('media-picker-sheet')).toBeNull());

    // Stale action tagged for s1 arriving while on s2 is ignored and cleared
    act(() => {
      actions.setUi({ composerAction: { kind: 'media', caption: 'stale', sessionId: 's1', n: 500 } });
    });
    expect(camBtn.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('media-picker-sheet')).toBeNull();
    expect(useStore.getState().ui.composerAction).toBeNull();
  });

  it('renders English and Japanese locales with matching {role} interpolation and updated story_theater placeholder', () => {
    setUiLanguage('en');
    expect(modeMeta('story_theater', 'en').placeholder).toContain('title');
    const { rerender } = render(<ModeEmpty modeId="galgame" sessionId="s1" roleName="Mio" />);
    expect(screen.getByTestId('starter-card-0').textContent).toContain('Date with Mio');

    setUiLanguage('ja');
    expect(modeMeta('story_theater', 'ja').placeholder).toContain('作品名');
    rerender(<ModeEmpty modeId="galgame" sessionId="s1" roleName="ミオ" />);
    expect(screen.getByTestId('starter-card-0').textContent).toContain('ミオとデートを始める');
  });
});
