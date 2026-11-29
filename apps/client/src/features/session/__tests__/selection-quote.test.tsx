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

import {
  DEFAULT_TOOLBAR_WIDTH,
  SelectionQuote,
  computePopoverPosition,
  extractRangeText,
  findQuoteContainer,
  findSelectableBody,
  formatQuotedMessage,
  splitUserQuote,
} from '../SelectionQuote';
import {
  buildLookupUrl,
  copyText,
  lookupTerm,
  resetSelectionBridgeState,
  setSystemMenuSuppressed,
  shareText,
} from '../../../native/selection';
import { Composer } from '../Composer';
import { MessageList } from '../MessageList';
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

describe('SelectionQuote helpers', () => {
  it('formats single-line and multi-line quotes into Markdown blockquotes', () => {
    expect(formatQuotedMessage('第一句', '回复内容')).toBe('> 第一句\n\n回复内容');
    expect(formatQuotedMessage('第一行\n\n第二行', '请问这是什么意思？')).toBe('> 第一行\n>\n> 第二行\n\n请问这是什么意思？');
    expect(formatQuotedMessage('   ', '纯回复')).toBe('纯回复');
  });

  it('splits leading Markdown quotes off user messages and leaves plain messages untouched', () => {
    expect(splitUserQuote('> 第一行\n> 第二行\n\n我的回复')).toEqual({
      quote: '第一行\n第二行',
      reply: '我的回复',
    });
    expect(splitUserQuote('普通消息')).toEqual({ reply: '普通消息' });
    expect(splitUserQuote('> 没有空行直接换行\n下一行')).toEqual({ reply: '> 没有空行直接换行\n下一行' });
    expect(splitUserQuote('')).toEqual({ reply: '' });
  });

  it('strips ruby furigana (<rt>/<rp>) and decorative chrome when extracting range text', () => {
    const host = document.createElement('div');
    host.innerHTML =
      '<p>今日は<ruby>漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby>を<span class="k-msg-time">12:00</span>勉強する</p>';
    document.body.appendChild(host);
    const range = document.createRange();
    range.selectNodeContents(host);
    expect(extractRangeText(range)).toBe('今日は漢字を勉強する');
    host.remove();
  });

  it('computes viewport-clamped popover placement for desktop, native, wide toolbars, and mobile web', () => {
    const rect = { left: 10, right: 50, top: 200, bottom: 224, width: 40, height: 24 };
    const desktop = computePopoverPosition(rect, { width: 800, height: 600 }, false);
    expect(desktop.placement).toBe('above');
    expect(desktop.left).toBe(DEFAULT_TOOLBAR_WIDTH / 2 + 8); // 160
    expect(desktop.top).toBe(188); // 200 - 12

    // Near top (< 108px) flips below with gap = 20
    const nearTop = computePopoverPosition(
      { left: 300, right: 420, top: 80, bottom: 104, width: 120, height: 24 },
      { width: 800, height: 600 },
      false,
    );
    expect(nearTop.placement).toBe('below');
    expect(nearTop.top).toBe(124); // 104 + 20

    // Wide toolbar clamping near right edge and on narrow viewports
    const rightClamped = computePopoverPosition(
      { left: 360, right: 385, top: 200, bottom: 224, width: 25, height: 24 },
      { width: 390, height: 844 },
      false,
      340,
    );
    expect(rightClamped.left).toBe(212); // 390 - (170 + 8)

    const veryNarrow = computePopoverPosition(
      { left: 10, right: 30, top: 200, bottom: 224, width: 20, height: 24 },
      { width: 320, height: 700 },
      false,
      360,
    );
    expect(veryNarrow.left).toBe(160); // Math.min(160, 188) = 160 (centered)

    // Mobile web coarse pointer keeps preferBelow = true
    const mobileWeb = computePopoverPosition(
      { left: 100, right: 260, top: 200, bottom: 224, width: 160, height: 24 },
      { width: 390, height: 844 },
      true,
    );
    expect(mobileWeb.placement).toBe('below');
    expect(mobileWeb.top).toBe(236); // 224 + 12
  });

  it('ignores selections outside chat rows or inside editable inputs and resolves selectable bodies', () => {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = `
      <div class="k-row k-row-assistant"><div class="k-assistant-meta">小鸟</div><div class="k-md"><p id="msg">Hello</p></div></div>
      <div class="k-row k-row-user"><div class="k-bubble k-bubble-user"><div id="umsg">Hi</div></div><time class="k-msg-time">12:00</time></div>
      <div class="k-composer"><textarea id="ta">draft</textarea></div>
      <div id="other">Sidebar</div>
    `;
    document.body.appendChild(wrapper);
    const assistantRow = wrapper.querySelector<HTMLElement>('.k-row-assistant')!;
    const userRow = wrapper.querySelector<HTMLElement>('.k-row-user')!;
    expect(findQuoteContainer(wrapper.querySelector('#msg')!.firstChild)).toBe(assistantRow);
    expect(findQuoteContainer(wrapper.querySelector('#ta'))).toBeNull();
    expect(findQuoteContainer(wrapper.querySelector('#other')!.firstChild)).toBeNull();
    expect(findSelectableBody(assistantRow).classList.contains('k-md')).toBe(true);
    expect(findSelectableBody(userRow).classList.contains('k-bubble')).toBe(true);
    wrapper.remove();
  });
});

describe('KesokuSelection native bridge & web fallbacks', () => {
  it('deduplicates setSystemMenuSuppressed on native and is a no-op on web', async () => {
    await setSystemMenuSuppressed(true);
    expect(m.nativeSelection.setSystemMenuSuppressed).not.toHaveBeenCalled();

    m.isNative = true;
    m.platform = 'android';
    await setSystemMenuSuppressed(true);
    await setSystemMenuSuppressed(true);
    await setSystemMenuSuppressed(false);
    await setSystemMenuSuppressed(false);
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenCalledTimes(2);
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenNthCalledWith(1, { suppressed: true });
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenNthCalledWith(2, { suppressed: false });

    resetSelectionBridgeState();
    await setSystemMenuSuppressed(false);
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenCalledTimes(3);
  });

  it('copies via native plugin on native, clipboard API on web, and textarea execCommand fallback', async () => {
    m.isNative = true;
    await copyText('原生复制');
    expect(m.nativeSelection.copyText).toHaveBeenCalledWith({ text: '原生复制' });

    m.isNative = false;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await copyText('网页复制');
    expect(writeText).toHaveBeenCalledWith('网页复制');

    // Fall back to execCommand('copy') when clipboard.writeText rejects
    writeText.mockRejectedValueOnce(new Error('denied'));
    const execMock = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', { configurable: true, writable: true, value: execMock });
    await copyText('回退复制');
    expect(execMock).toHaveBeenCalledWith('copy');
  });

  it('shares via native plugin, navigator.share (handling AbortError), and clipboard fallback', async () => {
    m.isNative = true;
    const nativeRes = await shareText({
      text: '分享文本',
      title: '小鸟',
      rect: { x: 10, y: 20, width: 100, height: 24 },
    });
    expect(nativeRes).toEqual({ shared: true });
    expect(m.nativeSelection.shareText).toHaveBeenCalledWith({
      text: '分享文本',
      title: '小鸟',
      rect: { x: 10, y: 20, width: 100, height: 24 },
    });

    m.isNative = false;
    const navShare = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, writable: true, value: navShare });
    expect(await shareText({ text: 'web share', title: '小鸟' })).toEqual({ shared: true });
    expect(navShare).toHaveBeenCalledWith({ text: 'web share', title: '小鸟' });

    // User cancels share sheet -> AbortError -> { shared: false } without copying
    const abortErr = Object.assign(new Error('cancelled'), { name: 'AbortError' });
    navShare.mockRejectedValueOnce(abortErr);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    expect(await shareText({ text: 'cancelled share' })).toEqual({ shared: false });
    expect(writeText).not.toHaveBeenCalled();

    // No navigator.share -> copies to clipboard and sets copiedFallback
    Object.defineProperty(navigator, 'share', { configurable: true, writable: true, value: undefined });
    expect(await shareText({ text: 'fallback share' })).toEqual({ shared: false, copiedFallback: true });
    expect(writeText).toHaveBeenCalledWith('fallback share');
  });

  it('looks up terms via native plugin or vendor-neutral Wiktionary fallback matching script/locale', async () => {
    expect(buildLookupUrl('勉強する', 'zh-CN')).toBe(
      `https://ja.wiktionary.org/wiki/Special:Search?search=${encodeURIComponent('勉強する')}`,
    );
    expect(buildLookupUrl('漢字', 'ja')).toBe(
      `https://ja.wiktionary.org/wiki/Special:Search?search=${encodeURIComponent('漢字')}`,
    );
    expect(buildLookupUrl('汉字', 'zh-CN')).toBe(
      `https://zh.wiktionary.org/wiki/Special:Search?search=${encodeURIComponent('汉字')}`,
    );
    expect(buildLookupUrl('ephemeral', 'en')).toBe(
      `https://en.wiktionary.org/wiki/Special:Search?search=${encodeURIComponent('ephemeral')}`,
    );
    expect(buildLookupUrl('안녕하세요', 'en')).toBe(
      `https://ko.wiktionary.org/wiki/Special:Search?search=${encodeURIComponent('안녕하세요')}`,
    );

    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    // Web calls Wiktionary directly with noopener,noreferrer
    expect(await lookupTerm('勉強')).toEqual({ presented: true });
    expect(openSpy).toHaveBeenCalledWith(
      `https://zh.wiktionary.org/wiki/Special:Search?search=${encodeURIComponent('勉強')}`,
      '_blank',
      'noopener,noreferrer',
    );

    // Native presented = true -> does not open browser tab
    openSpy.mockClear();
    m.isNative = true;
    m.nativeSelection.lookupTerm.mockResolvedValueOnce({ presented: true });
    expect(await lookupTerm('hello')).toEqual({ presented: true });
    expect(m.nativeSelection.lookupTerm).toHaveBeenCalledWith({ text: 'hello' });
    expect(openSpy).not.toHaveBeenCalled();

    // Native presented = false -> falls back to Wiktionary
    m.nativeSelection.lookupTerm.mockResolvedValueOnce({ presented: false });
    expect(await lookupTerm('食べる')).toEqual({ presented: true });
    expect(openSpy).toHaveBeenCalledWith(
      `https://ja.wiktionary.org/wiki/Special:Search?search=${encodeURIComponent('食べる')}`,
      '_blank',
      'noopener,noreferrer',
    );
  });
});

describe('SelectionQuote actions, suppression sync & Composer integration', () => {
  it('shows floating toolbar on message text selection, attaches quote to Composer, and sends formatted blockquote', async () => {
    const { container } = render(
      <div>
        <div className="k-row k-row-assistant">
          <div className="k-assistant-head">
            <span className="k-assistant-name">小鸟</span>
          </div>
          <div className="k-md">
            <p data-testid="assistant-p">这是需要被引用的关键句子。</p>
          </div>
        </div>
        <SelectionQuote sessionId="s1" />
        <Composer sessionId="s1" modeId="chat" roleName="小鸟" />
      </div>,
    );

    const p = screen.getByTestId('assistant-p');
    const range = document.createRange();
    range.selectNodeContents(p);
    selectRange(range);

    const popover = screen.getByTestId('selection-quote-popover');
    expect(popover).toBeTruthy();
    // Full body already selected -> Select All button hidden
    expect(screen.queryByRole('button', { name: '全选' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '引用回复' }));

    const quoteChip = screen.getByTestId('composer-quote');
    expect(quoteChip.textContent).toContain('引用 · 小鸟');
    expect(quoteChip.textContent).toContain('这是需要被引用的关键句子。');
    expect(screen.queryByTestId('selection-quote-popover')).toBeNull();

    const ta = container.querySelector<HTMLTextAreaElement>('textarea.k-composer-input')!;
    fireEvent.change(ta, { target: { value: '请展开讲讲这句' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });

    expect(m.sendMessage).toHaveBeenCalledWith('s1', '> 这是需要被引用的关键句子。\n\n请展开讲讲这句', []);
    expect(screen.queryByTestId('composer-quote')).toBeNull();
  });

  it('supports Copy, Look Up, Speak, Select All (keeping toolbar open), and Share actions', async () => {
    m.isNative = true;
    m.platform = 'ios';
    setCoarsePointer(true);

    const { rerender } = render(
      <div>
        <div className="k-row k-row-assistant">
          <div className="k-assistant-meta">
            <span className="k-assistant-name">小鸟</span>
          </div>
          <div className="k-md" data-testid="msg-body">
            <p data-testid="msg-p">前半句，后半句完整内容。</p>
          </div>
        </div>
        <SelectionQuote sessionId="s1" />
      </div>,
    );

    const textNode = screen.getByTestId('msg-p').firstChild!;
    const selectPartial = () => {
      const r = document.createRange();
      r.setStart(textNode, 0);
      r.setEnd(textNode, 3); // "前半句"
      selectRange(r, makeRect({ left: 100, top: 200, width: 60, height: 22 }));
    };

    // 1. Native + coarse pointer still places toolbar ABOVE selection
    selectPartial();
    const popover = screen.getByTestId('selection-quote-popover');
    expect(popover.className).toContain('is-above');

    // 2. Select All expands range to full message body WITHOUT dismissing toolbar
    const selectAllBtn = screen.getByRole('button', { name: '全选' });
    fireEvent.click(selectAllBtn);
    expect(screen.getByTestId('selection-quote-popover')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '全选' })).toBeNull();
    expect(m.hapticImpact).toHaveBeenCalled();

    // Immediately click Copy -> copies the FULL message text & toasts
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '复制' }));
    });
    expect(m.nativeSelection.copyText).toHaveBeenCalledWith({ text: '前半句，后半句完整内容。' });
    expect(useStore.getState().toasts.some((t) => t.text === '已复制到剪贴板')).toBe(true);
    expect(screen.queryByTestId('selection-quote-popover')).toBeNull();

    // 3. Look Up calls native lookupTerm and closes toolbar
    selectPartial();
    fireEvent.click(screen.getByRole('button', { name: '查字典' }));
    expect(m.nativeSelection.lookupTerm).toHaveBeenCalledWith({ text: '前半句' });
    expect(screen.queryByTestId('selection-quote-popover')).toBeNull();

    // 4. Speak calls tts.speak({ text }) and closes toolbar; hidden when TTS unavailable
    selectPartial();
    fireEvent.click(screen.getByRole('button', { name: '朗读' }));
    expect(m.speak).toHaveBeenCalledWith({ text: '前半句' });
    expect(screen.queryByTestId('selection-quote-popover')).toBeNull();

    m.ttsAvailable = false;
    rerender(
      <div>
        <div className="k-row k-row-assistant">
          <div className="k-assistant-meta">
            <span className="k-assistant-name">小鸟</span>
          </div>
          <div className="k-md" data-testid="msg-body">
            <p data-testid="msg-p">前半句，后半句完整内容。</p>
          </div>
        </div>
        <SelectionQuote sessionId="s1" />
      </div>,
    );
    selectPartial();
    expect(screen.queryByRole('button', { name: '朗读' })).toBeNull();

    // 5. Share passes speaker as title & bounding rect for iPad popover anchor
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '分享' }));
    });
    expect(m.nativeSelection.shareText).toHaveBeenCalledWith({
      text: '前半句',
      title: '小鸟',
      rect: { x: 100, y: 200, width: 60, height: 22 },
    });
    expect(screen.queryByTestId('selection-quote-popover')).toBeNull();

    // 6. Web share fallback shows clipboard toast when copiedFallback is true
    m.isNative = false;
    m.platform = 'web';
    useStore.setState(initialState());
    Object.defineProperty(navigator, 'share', { configurable: true, writable: true, value: undefined });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    selectPartial();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '分享' }));
    });
    expect(writeText).toHaveBeenCalledWith('前半句');
    expect(useStore.getState().toasts.some((t) => t.text === '已复制到剪贴板')).toBe(true);
  });

  it('syncs native OS edit-menu suppression across touchstart, pointerdown, focusin, contextmenu, selectionchange, and unmount', () => {
    m.isNative = true;
    m.platform = 'android';

    const { unmount } = render(
      <div>
        <div className="k-row k-row-assistant">
          <div className="k-md">
            <p data-testid="chat-p">
              普通文本 <a data-testid="chat-link" href="https://example.com">链接</a>
              <img data-testid="chat-img" alt="pic" src="x.png" />
            </p>
          </div>
        </div>
        <textarea data-testid="input-ta" />
        <div data-testid="outside">侧边栏</div>
        <SelectionQuote sessionId="s1" />
      </div>,
    );

    const chatP = screen.getByTestId('chat-p');
    const chatLink = screen.getByTestId('chat-link');
    const chatImg = screen.getByTestId('chat-img');
    const inputTa = screen.getByTestId('input-ta');
    const outside = screen.getByTestId('outside');

    // Touchstart inside chat -> suppress = true immediately (zero-race)
    fireEvent.touchStart(chatP);
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenLastCalledWith({ suppressed: true });

    // Select text so toolbar renders, then touchstart inside toolbar -> leaves suppression untouched
    const range = document.createRange();
    range.selectNodeContents(chatP);
    selectRange(range);
    const callCountBeforeToolbarTouch = m.nativeSelection.setSystemMenuSuppressed.mock.calls.length;
    fireEvent.touchStart(screen.getByTestId('selection-quote-popover'));
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenCalledTimes(callCountBeforeToolbarTouch);

    // Touchstart / pointerdown inside input -> suppress = false
    fireEvent.pointerDown(inputTa);
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenLastCalledWith({ suppressed: false });

    // Back to chat -> true, then focusin on input -> false
    fireEvent.touchStart(chatP);
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenLastCalledWith({ suppressed: true });
    fireEvent.focusIn(inputTa);
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenLastCalledWith({ suppressed: false });

    // Touchstart outside chat -> false
    fireEvent.touchStart(chatP);
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenLastCalledWith({ suppressed: true });
    fireEvent.touchStart(outside);
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenLastCalledWith({ suppressed: false });

    // contextmenu prevented on chat text, allowed on links/images/inputs
    const chatCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    chatP.dispatchEvent(chatCtx);
    expect(chatCtx.defaultPrevented).toBe(true);

    const linkCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    chatLink.dispatchEvent(linkCtx);
    expect(linkCtx.defaultPrevented).toBe(false);

    const imgCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    chatImg.dispatchEvent(imgCtx);
    expect(imgCtx.defaultPrevented).toBe(false);

    const inputCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    inputTa.dispatchEvent(inputCtx);
    expect(inputCtx.defaultPrevented).toBe(false);

    // Re-suppress then unmount -> resets to false
    fireEvent.touchStart(chatP);
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenLastCalledWith({ suppressed: true });
    unmount();
    expect(m.nativeSelection.setSystemMenuSuppressed).toHaveBeenLastCalledWith({ suppressed: false });
  });

  it('re-clamps toolbar horizontal position after measuring rendered width', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 844 });

    // Simulate a wide rendered toolbar (360px)
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.testid === 'selection-quote-popover') {
        return makeRect({ left: 0, top: 0, width: 360, height: 54 });
      }
      return origGetRect.call(this);
    });

    render(
      <div>
        <div className="k-row k-row-assistant">
          <div className="k-md">
            <p data-testid="edge-p">贴边文本测试</p>
          </div>
        </div>
        <SelectionQuote sessionId="s1" />
      </div>,
    );

    const p = screen.getByTestId('edge-p');
    const range = document.createRange();
    range.selectNodeContents(p);
    selectRange(range, makeRect({ left: 10, top: 260, width: 30, height: 22 }));

    const popover = screen.getByTestId('selection-quote-popover');
    // padX = Math.min(390/2, 360/2 + 8) = 188
    expect(popover.style.left).toBe('188px');
  });

  it('dismisses composer quote on close button or Escape key', () => {
    actions.setUi({ composerQuote: { text: '引用的文本', speaker: '小鸟', sessionId: 's1', n: 1 } });
    const { container } = render(<Composer sessionId="s1" modeId="chat" roleName="小鸟" />);
    expect(screen.getByTestId('composer-quote')).toBeTruthy();

    const ta = container.querySelector<HTMLTextAreaElement>('textarea.k-composer-input')!;
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(screen.queryByTestId('composer-quote')).toBeNull();

    act(() => {
      actions.setUi({ composerQuote: { text: '另一段引用', sessionId: 's1', n: 2 } });
    });
    expect(screen.getByTestId('composer-quote')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消引用' }));
    expect(screen.queryByTestId('composer-quote')).toBeNull();
  });

  it('renders quoted user messages with a dedicated quote block in MessageList', () => {
    useStore.setState((s) => ({
      ...s,
      items: {
        s1: [
          {
            key: 'u1',
            kind: 'user',
            message_id: 'u1',
            text: '> 被引用的原话\n\n这是我的追问',
            ts: 1_700_000_000,
            status: 'sent',
          },
        ],
      },
    }));

    render(<MessageList sessionId="s1" modeId="chat" />);
    const q = screen.getByTestId('user-quote');
    expect(q.textContent).toBe('被引用的原话');
    expect(screen.getByText('这是我的追问')).toBeTruthy();
  });
});
