import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { Shell } from '../../src/app/Shell';
import { MessageList } from '../../src/features/session/MessageList';
import {
  captureScrollPosition,
  clearSessionScrolls,
  computeRestoreScrollTop,
  getSessionScroll,
  hydrateSessionScrolls,
  saveSessionScroll,
} from '../../src/lib/scrollMemory';
import { actions, initialState, useStore } from '../../src/lib/store';
import type { ChatItem } from '../../src/lib/types';

vi.mock('../../src/lib/db', () => {
  const store = new Map<string, unknown>();
  return {
    kvGet: vi.fn(async (key: string, fallback: unknown) => (store.has(key) ? store.get(key) : fallback)),
    kvSet: vi.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    __kvStore: store,
  };
});

import * as dbMod from '../../src/lib/db';

function makeItems(prefix: string, count: number, baseTs = 1_700_000_000): ChatItem[] {
  const list: ChatItem[] = [];
  for (let i = 0; i < count; i++) {
    list.push({
      key: `${prefix}-m${i}`,
      message_id: `${prefix}-m${i}`,
      kind: i % 2 === 0 ? 'user' : 'assistant',
      text: `${prefix} message #${i}`,
      ts: baseTs + i * 10,
      status: i % 2 === 0 ? 'sent' : undefined,
    });
  }
  return list;
}

/**
 * Install realistic browser-like clamping scroll metrics (`scrollTop` clamped to `[0, scrollHeight - clientHeight]`)
 * on `.k-stage-scroll` elements so tests exercise real scroll clamping behavior.
 */
function installScrollerMetrics(heightForEl: (el: HTMLElement) => { scrollHeight: number; clientHeight: number }) {
  const tops = new WeakMap<HTMLElement, number>();
  const isScroller = (el: HTMLElement) => el.classList?.contains('k-stage-scroll');

  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get() {
      return isScroller(this) ? heightForEl(this).scrollHeight : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      return isScroller(this) ? heightForEl(this).clientHeight : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get() {
      return tops.get(this) ?? 0;
    },
    set(v: number) {
      if (!isScroller(this)) {
        tops.set(this, v);
        return;
      }
      const { scrollHeight, clientHeight } = heightForEl(this);
      const max = Math.max(0, scrollHeight - clientHeight);
      tops.set(this, Math.max(0, Math.min(Number(v) || 0, max)));
    },
  });

  return () => {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollHeight;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollTop;
  };
}

function getScroller(): HTMLDivElement {
  const el = document.querySelector('.k-stage-scroll') as HTMLDivElement | null;
  if (!el) throw new Error('Expected .k-stage-scroll in DOM');
  return el;
}

function userScroll(el: HTMLElement, top: number): void {
  act(() => {
    el.scrollTop = top;
    fireEvent.scroll(el);
  });
}

describe('per-session scroll position recording and restoration', () => {
  let restoreMetrics: (() => void) | null = null;

  beforeEach(() => {
    clearSessionScrolls();
    ((dbMod as unknown as { __kvStore: Map<string, unknown> }).__kvStore).clear();
    useStore.setState(initialState(), true);
  });

  afterEach(() => {
    restoreMetrics?.();
    restoreMetrics = null;
    clearSessionScrolls();
    cleanup();
    vi.restoreAllMocks();
  });

  it('isolates scroll positions across sessions in Shell (switching A -> B never inherits A scrollTop)', () => {
    const heights: Record<string, number> = { sA: 3000, sB: 2600 };
    restoreMetrics = installScrollerMetrics(() => {
      const sid = useStore.getState().currentSessionId ?? 'sA';
      return { scrollHeight: heights[sid] ?? 0, clientHeight: 500 };
    });

    const now = Date.now() / 1000;
    useStore.setState({
      currentSessionId: 'sA',
      sessions: {
        sA: { session_id: 'sA', title: 'Session A', role: 'r1', mode_id: 'chat', chatbot_id: 'app', updated_at: now } as never,
        sB: { session_id: 'sB', title: 'Session B', role: 'r1', mode_id: 'chat', chatbot_id: 'app', updated_at: now - 10 } as never,
      },
      items: {
        sA: makeItems('sA', 20),
        sB: makeItems('sB', 18),
      },
      ui: { ...initialState().ui, launchpad: false, screen: 'chat' },
    });

    render(<Shell />);
    // Session A starts at bottom (3000 - 500 = 2500).
    expect(getScroller().scrollTop).toBe(2500);

    // User scrolls up in Session A to 420.
    userScroll(getScroller(), 420);
    expect(getSessionScroll('sA')?.top).toBe(420);
    expect(getSessionScroll('sA')?.atBottom).toBe(false);

    // Switch to unvisited Session B -> MUST start at B's bottom (2600 - 500 = 2100), NOT A's 420!
    act(() => {
      useStore.setState({ currentSessionId: 'sB' });
    });
    expect(getScroller().scrollTop).toBe(2100);
    expect(getSessionScroll('sA')?.top).toBe(420);

    // Scroll Session B up to 900.
    userScroll(getScroller(), 900);
    expect(getSessionScroll('sB')?.top).toBe(900);
    expect(getSessionScroll('sB')?.atBottom).toBe(false);

    // Switch back to Session A -> restores A's 420, NOT B's 900!
    act(() => {
      useStore.setState({ currentSessionId: 'sA' });
    });
    expect(getScroller().scrollTop).toBe(420);

    // Switch back to Session B -> restores B's 900!
    act(() => {
      useStore.setState({ currentSessionId: 'sB' });
    });
    expect(getScroller().scrollTop).toBe(900);
  });

  it('isolates scroll positions even when MessageList rerenders with a new sessionId without remounting', () => {
    let activeSid = 's1';
    const heights: Record<string, number> = { s1: 2400, s2: 3200 };
    restoreMetrics = installScrollerMetrics(() => ({
      scrollHeight: heights[activeSid] ?? 0,
      clientHeight: 400,
    }));

    useStore.setState({
      items: {
        s1: makeItems('s1', 15),
        s2: makeItems('s2', 20),
      },
    });

    const { rerender } = render(<MessageList sessionId="s1" modeId="chat" />);
    const scroller = getScroller();
    expect(scroller.scrollTop).toBe(2000);

    // Scroll s1 up to 300 (stick = false).
    userScroll(scroller, 300);
    expect(scroller.scrollTop).toBe(300);

    // Switch prop to s2 on the SAME mounted MessageList instance.
    activeSid = 's2';
    rerender(<MessageList sessionId="s2" modeId="chat" />);
    // Must jump synchronously to s2's bottom (3200 - 400 = 2800), NOT remain at s1's 300!
    expect(scroller.scrollTop).toBe(2800);

    // Incoming message in s2 still sticks to bottom because s2 is at bottom.
    heights.s2 = 3500;
    act(() => {
      useStore.setState((s) => ({
        items: {
          ...s.items,
          s2: [...(s.items.s2 ?? []), ...makeItems('s2-new', 1, 1_700_005_000)],
        },
      }));
    });
    expect(scroller.scrollTop).toBe(3100);

    // Switch prop back to s1 -> restores s1's 300 and does NOT auto-scroll on new messages.
    activeSid = 's1';
    rerender(<MessageList sessionId="s1" modeId="chat" />);
    expect(scroller.scrollTop).toBe(300);

    heights.s1 = 2700;
    act(() => {
      useStore.setState((s) => ({
        items: {
          ...s.items,
          s1: [...(s.items.s1 ?? []), ...makeItems('s1-new', 1, 1_700_006_000)],
        },
      }));
    });
    expect(scroller.scrollTop).toBe(300);
  });

  it('defers restore while switching to an uncached session until snapshot items arrive without clobbering saved position', () => {
    let activeSid = 'sA';
    const heights: Record<string, number> = { sA: 2400, sB: 0, sC: 0 };
    restoreMetrics = installScrollerMetrics(() => ({
      scrollHeight: heights[activeSid] ?? 0,
      clientHeight: 400,
    }));

    // Pre-populate a saved scroll position for sB (e.g. from earlier in the session or persisted IDB).
    saveSessionScroll('sB', { top: 650, atBottom: false });

    useStore.setState({
      items: {
        sA: makeItems('sA', 12),
      },
    });

    const { rerender } = render(<MessageList sessionId="sA" modeId="chat" />);
    const scroller = getScroller();
    userScroll(scroller, 400);

    // Switch to sB before sB's messages have loaded (items[sB] is empty).
    activeSid = 'sB';
    rerender(<MessageList sessionId="sB" modeId="chat" />);
    // Leftover scrollTop from sA must be cleared immediately.
    expect(scroller.scrollTop).toBe(0);

    // Even if a browser clamp scroll event fires while empty, sB's saved position must NOT be overwritten.
    act(() => {
      fireEvent.scroll(scroller);
    });
    expect(getSessionScroll('sB')).toEqual({ top: 650, atBottom: false });

    // Now sB's snapshot arrives.
    heights.sB = 2200;
    act(() => {
      useStore.setState((s) => ({
        items: { ...s.items, sB: makeItems('sB', 16) },
      }));
    });
    expect(scroller.scrollTop).toBe(650);

    // Switch to brand-new unvisited sC whose snapshot also loads asynchronously -> lands at bottom.
    activeSid = 'sC';
    rerender(<MessageList sessionId="sC" modeId="chat" />);
    expect(scroller.scrollTop).toBe(0);
    heights.sC = 1900;
    act(() => {
      useStore.setState((s) => ({
        items: { ...s.items, sC: makeItems('sC', 14) },
      }));
    });
    expect(scroller.scrollTop).toBe(1500);
  });

  it('opens at the new bottom when returning to a session that was left at bottom and received new messages', () => {
    let activeSid = 's1';
    const heights: Record<string, number> = { s1: 1600, s2: 1800 };
    restoreMetrics = installScrollerMetrics(() => ({
      scrollHeight: heights[activeSid] ?? 0,
      clientHeight: 400,
    }));

    useStore.setState({
      items: { s1: makeItems('s1', 10), s2: makeItems('s2', 10) },
    });

    const { rerender } = render(<MessageList sessionId="s1" modeId="chat" />);
    const scroller = getScroller();
    // Scroll up then back down to the bottom of s1.
    userScroll(scroller, 200);
    userScroll(scroller, 1200);
    expect(getSessionScroll('s1')?.atBottom).toBe(true);

    // Switch to s2.
    activeSid = 's2';
    rerender(<MessageList sessionId="s2" modeId="chat" />);
    expect(scroller.scrollTop).toBe(1400);

    // New messages arrive in s1 while away.
    heights.s1 = 2400;
    act(() => {
      useStore.setState((s) => ({
        items: { ...s.items, s1: [...(s.items.s1 ?? []), ...makeItems('s1-extra', 5, 1_700_009_000)] },
      }));
    });

    // Returning to s1 lands at the NEW bottom (2400 - 400 = 2000), not stale 1200.
    activeSid = 's1';
    rerender(<MessageList sessionId="s1" modeId="chat" />);
    expect(scroller.scrollTop).toBe(2000);
  });

  it('preserves a session scroll position across screen navigation (chat -> settings -> chat)', () => {
    restoreMetrics = installScrollerMetrics(() => ({ scrollHeight: 2500, clientHeight: 500 }));
    const now = Date.now() / 1000;
    useStore.setState({
      currentSessionId: 'sA',
      sessions: {
        sA: { session_id: 'sA', title: 'Session A', role: 'r1', mode_id: 'chat', chatbot_id: 'app', updated_at: now } as never,
      },
      items: { sA: makeItems('sA', 20) },
      ui: { ...initialState().ui, launchpad: false, screen: 'chat' },
    });

    render(<Shell />);
    userScroll(getScroller(), 720);

    // Navigate away to Settings (unmounts MessageList) and back to Chat (remounts MessageList).
    act(() => actions.setUi({ screen: 'settings' }));
    expect(document.querySelector('.k-stage-scroll')).toBeNull();

    act(() => actions.setUi({ screen: 'chat' }));
    expect(getScroller().scrollTop).toBe(720);
  });

  it('programmatic scroll on session switch does not falsely trigger onScrollDirection collapse', () => {
    let activeSid = 's1';
    restoreMetrics = installScrollerMetrics(() => ({ scrollHeight: 2000, clientHeight: 400 }));
    useStore.setState({
      items: { s1: makeItems('s1', 12), s2: makeItems('s2', 12) },
    });
    const onDir = vi.fn();

    const { rerender } = render(<MessageList sessionId="s1" modeId="trpg" onScrollDirection={onDir} />);
    const scroller = getScroller();
    // Simulate browser async scroll event firing at the programmatic scrollTop.
    act(() => {
      fireEvent.scroll(scroller);
    });
    expect(onDir).not.toHaveBeenCalled();

    // Switch session -> programmatic restore -> browser async scroll event should also be ignored.
    activeSid = 's2';
    rerender(<MessageList sessionId="s2" modeId="trpg" onScrollDirection={onDir} />);
    act(() => {
      fireEvent.scroll(scroller);
    });
    expect(onDir).not.toHaveBeenCalled();
    expect(activeSid).toBe('s2');
  });

  it('jumps to bottom when the user sends a new local message while scrolled up', () => {
    let scrollHeight = 2400;
    restoreMetrics = installScrollerMetrics(() => ({ scrollHeight, clientHeight: 400 }));
    useStore.setState({
      items: { s1: makeItems('s1', 15) },
    });

    render(<MessageList sessionId="s1" modeId="chat" />);
    const scroller = getScroller();
    userScroll(scroller, 300);
    expect(scroller.scrollTop).toBe(300);

    scrollHeight = 2520;
    act(() => {
      actions.addLocalUser('s1', {
        key: 'c:new-send',
        kind: 'user',
        client_msg_id: 'new-send',
        text: 'hello again',
        ts: 1_700_010_000,
        status: 'sending',
      });
    });

    expect(scroller.scrollTop).toBe(2120);
    expect(getSessionScroll('s1')?.atBottom).toBe(true);
  });

  it('anchors scroll position when older history is prepended while scrolled up', () => {
    let scrollHeight = 2000;
    restoreMetrics = installScrollerMetrics(() => ({ scrollHeight, clientHeight: 400 }));
    useStore.setState({
      items: { s1: makeItems('s1', 10, 1_700_001_000) },
    });

    render(<MessageList sessionId="s1" modeId="chat" />);
    const scroller = getScroller();
    userScroll(scroller, 120);
    expect(scroller.scrollTop).toBe(120);

    // Prepend 5 older messages adding 600px above current content.
    scrollHeight = 2600;
    act(() => {
      const older = makeItems('s1-old', 5, 1_700_000_000);
      useStore.setState((s) => ({
        items: { ...s.items, s1: [...older, ...(s.items.s1 ?? [])] },
      }));
    });

    expect(scroller.scrollTop).toBe(720);
    expect(getSessionScroll('s1')?.top).toBe(720);
  });

  it('re-pins to bottom on ResizeObserver growth when sticking, and stays put when scrolled up', () => {
    const callbacks: ResizeObserverCallback[] = [];
    const OrigRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockRO {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      let scrollHeight = 2000;
      restoreMetrics = installScrollerMetrics(() => ({ scrollHeight, clientHeight: 400 }));
      useStore.setState({ items: { s1: makeItems('s1', 12) } });

      render(<MessageList sessionId="s1" modeId="chat" />);
      const scroller = getScroller();
      expect(scroller.scrollTop).toBe(1600);

      // Image decodes while pinned at bottom -> ResizeObserver keeps tail pinned.
      scrollHeight = 2350;
      act(() => {
        for (const cb of callbacks) cb([], {} as ResizeObserver);
      });
      expect(scroller.scrollTop).toBe(1950);

      // User scrolls up -> ResizeObserver must NOT yank user back to bottom.
      userScroll(scroller, 500);
      scrollHeight = 2700;
      act(() => {
        for (const cb of callbacks) cb([], {} as ResizeObserver);
      });
      expect(scroller.scrollTop).toBe(500);
    } finally {
      globalThis.ResizeObserver = OrigRO;
    }
  });

  it('uses anchorKey + anchorOffset to compensate for height changes above the viewport', () => {
    const scroller = document.createElement('div');
    const row1 = document.createElement('div');
    row1.dataset.msgKey = 'm1';
    const row2 = document.createElement('div');
    row2.dataset.msgKey = 'm2';
    scroller.append(row1, row2);

    Object.defineProperty(scroller, 'scrollHeight', { value: 3000, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', { value: 600, writable: true, configurable: true });

    let shiftAbove = 0;
    vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 50, bottom: 550, height: 500, left: 0, right: 375, width: 375, x: 0, y: 50, toJSON: () => ({}) }) as DOMRect,
    );
    vi.spyOn(row1, 'getBoundingClientRect').mockImplementation(() => {
      const top = 50 + (200 - scroller.scrollTop);
      return { top, bottom: top + 100, height: 100, left: 0, right: 375, width: 375, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(row2, 'getBoundingClientRect').mockImplementation(() => {
      const top = 50 + (620 + shiftAbove - scroller.scrollTop);
      return { top, bottom: top + 120, height: 120, left: 0, right: 375, width: 375, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });

    const captured = captureScrollPosition(scroller);
    expect(captured).toEqual({ top: 600, atBottom: false, anchorKey: 'm2', anchorOffset: 20 });

    // On return, fresh scroller starts at scrollTop = 0 and an image above m2 grew by +150px.
    scroller.scrollTop = 0;
    shiftAbove = 150;
    const restored = computeRestoreScrollTop(scroller, captured);
    expect(restored).toEqual({ top: 750, stick: false });
  });

  it('cleans up scroll memory on removeSession/reset and safely hydrates persisted entries', async () => {
    saveSessionScroll('s-keep', { top: 200, atBottom: false });
    saveSessionScroll('s-del', { top: 400, atBottom: false });

    actions.removeSession('s-del');
    expect(getSessionScroll('s-del')).toBeUndefined();
    expect(getSessionScroll('s-keep')?.top).toBe(200);

    actions.reset();
    expect(getSessionScroll('s-keep')).toBeUndefined();

    // Hydrate from persisted KV with a mix of valid, invalid, and prototype-pollution keys.
    const raw = JSON.parse(
      '{"__proto__":{"top":10,"atBottom":false},"constructor":{"top":10,"atBottom":false},"bad":{"top":-5,"atBottom":false},"s-persisted":{"top":320,"atBottom":false,"anchorKey":"k5","anchorOffset":-12}}',
    );
    ((dbMod as unknown as { __kvStore: Map<string, unknown> }).__kvStore).set('session_scroll', raw);

    await hydrateSessionScrolls();
    expect(getSessionScroll('s-persisted')).toEqual({ top: 320, atBottom: false, anchorKey: 'k5', anchorOffset: -12 });
    expect(getSessionScroll('bad')).toBeUndefined();
    expect(getSessionScroll('__proto__')).toBeUndefined();
    expect(getSessionScroll('constructor')).toBeUndefined();
  });
});
