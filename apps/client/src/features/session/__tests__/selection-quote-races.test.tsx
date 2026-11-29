import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { setUiLanguage } from '@kesoku/ui';

const m = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  ensureSession: vi.fn(),
  upload: vi.fn(),
  isNative: false,
  platform: 'web' as 'web' | 'android' | 'ios',
  nativeSelection: {
    setSystemMenuSuppressed: vi.fn(),
    copyText: vi.fn(),
    shareText: vi.fn(),
    lookupTerm: vi.fn(),
  },
  hapticImpact: vi.fn(),
  ttsAvailable: true,
  speak: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => m.isNative,
    getPlatform: () => m.platform,
  },
  registerPlugin: (name: string) => {
    if (name === 'KesokuSelection') return m.nativeSelection;
    return {};
  },
}));

vi.mock('@capacitor/haptics', () => ({
  Haptics: {
    impact: (...args: unknown[]) => m.hapticImpact(...args),
    notification: vi.fn(),
  },
  ImpactStyle: { Light: 'LIGHT' },
  NotificationType: { Success: 'SUCCESS' },
}));

vi.mock('../../../native/tts', () => ({
  isTtsAvailable: () => m.ttsAvailable,
  speak: (...args: unknown[]) => m.speak(...args),
  stop: vi.fn(),
}));

vi.mock('../../../lib/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/client')>();
  return {
    ...actual,
    kesoku: {
      ...actual.kesoku,
      sendMessage: m.sendMessage,
      ensureSession: m.ensureSession,
      upload: m.upload,
    },
  };
});

import { SelectionQuote } from '../SelectionQuote';
import { lookupTerm, resetSelectionBridgeState } from '../../../native/selection';
import { actions, initialState, useStore } from '../../../lib/store';

function makeRect(partial: Partial<DOMRect> = {}): DOMRect {
  const left = partial.left ?? 120;
  const top = partial.top ?? 180;
  const width = partial.width ?? 200;
  const height = partial.height ?? 24;
  return {
    left,
    top,
    right: partial.right ?? left + width,
    bottom: partial.bottom ?? top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function selectRange(range: Range, rect: DOMRect = makeRect()) {
  range.getBoundingClientRect = vi.fn().mockReturnValue(rect);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  act(() => {
    fireEvent(document, new Event('selectionchange'));
    vi.advanceTimersByTime(100);
  });
}

function setCoarsePointer(coarse: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === '(pointer: coarse)' ? coarse : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  setUiLanguage('zh-CN');
  useStore.setState(initialState());
  actions.setConn({ status: 'online', engineOnline: true });
  m.isNative = false;
  m.platform = 'web';
  m.ttsAvailable = true;
  m.sendMessage.mockReset().mockResolvedValue(undefined);
  m.ensureSession.mockReset().mockResolvedValue('s1');
  m.upload.mockReset();
  m.nativeSelection.setSystemMenuSuppressed.mockReset().mockResolvedValue(undefined);
  m.nativeSelection.copyText.mockReset().mockResolvedValue(undefined);
  m.nativeSelection.shareText.mockReset().mockResolvedValue({ shared: true });
  m.nativeSelection.lookupTerm.mockReset().mockResolvedValue({ presented: true });
  m.hapticImpact.mockReset().mockResolvedValue(undefined);
  m.speak.mockReset().mockResolvedValue({ interrupted: false });
  resetSelectionBridgeState();
  setCoarsePointer(false);
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 800 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 600 });
});

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function renderChat(extra?: React.ReactNode) {
  return render(
    <div>
      <div className="k-row k-row-assistant">
        <div className="k-assistant-meta">
          <span className="k-assistant-name">小鸟</span>
        </div>
        <div className="k-md">
          <p data-testid="msg-p">前半句，后半句完整内容。</p>
        </div>
      </div>
      <textarea data-testid="composer-ta" />
      {extra}
      <SelectionQuote sessionId="s1" />
    </div>,
  );
}

function selectPartial() {
  const textNode = screen.getByTestId('msg-p').firstChild!;
  const r = document.createRange();
  r.setStart(textNode, 0);
  r.setEnd(textNode, 3);
  selectRange(r, makeRect({ left: 100, top: 200, width: 60, height: 22 }));
}

/** Full mobile tap lifecycle on a toolbar button: touchstart -> touchend -> compat mousedown/mouseup -> click. */
function tapLikeFinger(el: HTMLElement) {
  act(() => {
    fireEvent.touchStart(el);
    fireEvent.pointerDown(el);
    fireEvent.touchEnd(el);
    fireEvent.mouseDown(el);
    fireEvent.mouseUp(el);
    fireEvent.click(el);
  });
}

/** Desktop mouse click lifecycle: mousedown (prevented) -> mouseup -> click. */
function clickLikeMouse(el: HTMLElement) {
  act(() => {
    fireEvent.pointerDown(el);
    fireEvent.mouseDown(el);
    fireEvent.mouseUp(el);
    fireEvent.click(el);
  });
}

describe('ADVERSARIAL: toolbar must not resurrect after action tap (touchend/mouseup -> 20ms readSelection)', () => {
  for (const label of ['查字典', '朗读', '复制', '分享']) {
    it(`finger tap on ${label} keeps toolbar closed after pending timers flush`, async () => {
      m.isNative = true;
      m.platform = 'ios';
      setCoarsePointer(true);
      vi.spyOn(window, 'open').mockImplementation(() => null);
      renderChat();
      selectPartial();
      tapLikeFinger(screen.getByRole('button', { name: label }));
      await act(async () => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.queryByTestId('selection-quote-popover')).toBeNull();
    });

    it(`desktop mouse click on ${label} keeps toolbar closed after pending timers flush`, async () => {
      vi.spyOn(window, 'open').mockImplementation(() => null);
      renderChat();
      selectPartial();
      clickLikeMouse(screen.getByRole('button', { name: label }));
      await act(async () => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.queryByTestId('selection-quote-popover')).toBeNull();
    });
  }
});

describe('ADVERSARIAL: Select All via real finger lifecycle', () => {
  it('finger tap on 全选 keeps toolbar open, hides 全选, and Copy then copies the full body', async () => {
    m.isNative = true;
    m.platform = 'android';
    setCoarsePointer(true);
    // jsdom lacks Range#getBoundingClientRect; the Select-All range is created inside the component.
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      writable: true,
      value: () => makeRect({ left: 40, top: 200, width: 280, height: 44 }),
    });
    renderChat();
    selectPartial();
    tapLikeFinger(screen.getByRole('button', { name: '全选' }));
    await act(async () => {
      fireEvent(document, new Event('selectionchange'));
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByTestId('selection-quote-popover')).not.toBeNull();
    expect(screen.queryByRole('button', { name: '全选' })).toBeNull();
    expect(m.nativeSelection.setSystemMenuSuppressed.mock.calls.at(-1)?.[0]).toEqual({ suppressed: true });
    tapLikeFinger(screen.getByRole('button', { name: '复制' }));
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(m.nativeSelection.copyText).toHaveBeenCalledWith({ text: '前半句，后半句完整内容。' });
    expect(screen.queryByTestId('selection-quote-popover')).toBeNull();
    expect(m.nativeSelection.setSystemMenuSuppressed.mock.calls.at(-1)?.[0]).toEqual({ suppressed: false });
    delete (Range.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
  });
});

describe('ADVERSARIAL: overflow-x scroll inside toolbar', () => {
  it('scrolling the page/message list (outside toolbar) still dismisses it', () => {
    renderChat();
    selectPartial();
    act(() => {
      fireEvent.scroll(screen.getByTestId('msg-p'));
    });
    expect(screen.queryByTestId('selection-quote-popover')).toBeNull();
  });

  it('horizontally scrolling the toolbar itself (narrow viewport / large font) does not dismiss it', () => {
    renderChat();
    selectPartial();
    const pop = screen.getByTestId('selection-quote-popover');
    act(() => {
      fireEvent.scroll(pop);
    });
    expect(screen.queryByTestId('selection-quote-popover')).not.toBeNull();
  });
});

describe('ADVERSARIAL: suppression never stuck true on editable focus', () => {
  it('chat select -> toolbar tap -> composer textarea -> modal input -> disabled -> unmount', () => {
    m.isNative = true;
    m.platform = 'android';
    const modalInput = <input data-testid="modal-input" />;
    const { rerender, unmount } = renderChat(modalInput);
    const last = () => m.nativeSelection.setSystemMenuSuppressed.mock.calls.at(-1)?.[0];

    fireEvent.touchStart(screen.getByTestId('msg-p'));
    selectPartial();
    expect(last()).toEqual({ suppressed: true });
    fireEvent.touchStart(screen.getByTestId('selection-quote-popover'));
    expect(last()).toEqual({ suppressed: true });

    fireEvent.touchStart(screen.getByTestId('composer-ta'));
    expect(last()).toEqual({ suppressed: false });

    // Back to chat, then programmatic focus (no touch) on modal input
    fireEvent.touchStart(screen.getByTestId('msg-p'));
    selectPartial();
    expect(last()).toEqual({ suppressed: true });
    fireEvent.focusIn(screen.getByTestId('modal-input'));
    expect(last()).toEqual({ suppressed: false });

    // Disabled while suppressed -> false
    fireEvent.touchStart(screen.getByTestId('msg-p'));
    expect(last()).toEqual({ suppressed: true });
    rerender(
      <div>
        <div className="k-row k-row-assistant"><div className="k-md"><p data-testid="msg-p">x</p></div></div>
        <SelectionQuote sessionId="s1" disabled />
      </div>,
    );
    expect(last()).toEqual({ suppressed: false });
    unmount();
    expect(last()).toEqual({ suppressed: false });
  });

  it('after Look Up the native selection is gone and suppression is released', async () => {
    m.isNative = true;
    m.platform = 'android';
    renderChat();
    fireEvent.touchStart(screen.getByTestId('msg-p'));
    selectPartial();
    tapLikeFinger(screen.getByRole('button', { name: '查字典' }));
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(window.getSelection()?.isCollapsed ?? true).toBe(true);
    expect(m.nativeSelection.setSystemMenuSuppressed.mock.calls.at(-1)?.[0]).toEqual({ suppressed: false });
  });
});

describe('ADVERSARIAL: Select All across containers', () => {
  it('galgame .gg-box-body with multiple speech lines selects the whole body text', () => {
    render(
      <div>
        <div className="gg-box">
          <div className="gg-box-body" data-testid="gg-body">
            <div className="gg-speech"><div className="gg-line" data-testid="line1">第一句台词</div></div>
            <div className="gg-speech"><div className="gg-line">第二句台词</div></div>
          </div>
        </div>
        <SelectionQuote sessionId="s1" />
      </div>,
    );
    const t = screen.getByTestId('line1').firstChild!;
    const r = document.createRange();
    r.setStart(t, 0);
    r.setEnd(t, 2);
    selectRange(r);
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(window.getSelection()!.toString()).toContain('第二句台词');
    expect(screen.queryByRole('button', { name: '全选' })).toBeNull();
  });

  it('user bubble Select All skips .k-msg-time and .k-sending chrome', async () => {
    m.isNative = true;
    render(
      <div>
        <div className="k-row k-row-user">
          <div className="k-bubble k-bubble-user">
            <div className="k-user-text" data-testid="ut">你好世界再见</div>
            <span className="k-sending">···</span>
          </div>
          <time className="k-msg-time">12:00</time>
        </div>
        <SelectionQuote sessionId="s1" />
      </div>,
    );
    const t = screen.getByTestId('ut').firstChild!;
    const r = document.createRange();
    r.setStart(t, 0);
    r.setEnd(t, 2);
    selectRange(r);
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '复制' }));
    });
    expect(m.nativeSelection.copyText).toHaveBeenCalledWith({ text: '你好世界再见' });
  });
});

describe('ADVERSARIAL: unhandled rejections', () => {
  it('lookupTerm never rejects even if window.open throws (popup blocked / sandbox)', async () => {
    vi.spyOn(window, 'open').mockImplementation(() => {
      throw new Error('blocked');
    });
    await expect(lookupTerm('hello')).resolves.toEqual({ presented: false });
  });
});
