import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { Shell } from '../src/app/Shell';
import { MobileDrawer } from '../src/app/MobileDrawer';
import { overlays } from '../src/features/session/overlays';
import { initialState, useStore } from '../src/lib/store';

// Adversarial race / state-machine coverage for MobileDrawer that complements mobile-drawer.test.tsx.

const DRAWER_WIDTH = 320;
const ORIGINAL_MATCH_MEDIA = window.matchMedia;
const ORIGINAL_RAF = window.requestAnimationFrame;
const ORIGINAL_CAF = window.cancelAnimationFrame;

function mockMatchMedia() {
  window.matchMedia = vi.fn((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  touches: Array<{ x: number; y: number }>,
  changedTouches?: Array<{ x: number; y: number }>,
): Event {
  const evt = new Event(type, { bubbles: true, cancelable: true });
  const mk = (p: { x: number; y: number }, i: number) => ({ identifier: i, target, clientX: p.x, clientY: p.y, pageX: p.x, pageY: p.y, screenX: p.x, screenY: p.y });
  Object.defineProperty(evt, 'touches', { value: touches.map(mk), configurable: true });
  Object.defineProperty(evt, 'targetTouches', { value: touches.map(mk), configurable: true });
  Object.defineProperty(evt, 'changedTouches', { value: (changedTouches ?? touches).map(mk), configurable: true });
  act(() => {
    target.dispatchEvent(evt);
  });
  return evt;
}

function transitionEnd(el: Element, propertyName: string) {
  const ev = new Event('transitionend', { bubbles: true });
  Object.defineProperty(ev, 'propertyName', { value: propertyName });
  act(() => {
    el.dispatchEvent(ev);
  });
}

function mockDrawerRect(leftGetter: () => number) {
  return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const isDrawer = this.classList?.contains('k-drawer');
    const left = isDrawer ? leftGetter() : 0;
    const width = isDrawer ? DRAWER_WIDTH : 375;
    return { x: left, y: 0, left, top: 0, right: left + width, bottom: 800, width, height: 800, toJSON: () => ({}) } as DOMRect;
  });
}

function Harness({ initialOpen = false, drawerContent }: { initialOpen?: boolean; drawerContent?: React.ReactNode }) {
  const [open, setOpen] = useState(initialOpen);
  const shellRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={shellRef} data-testid="shell">
      <button type="button" data-testid="open-btn" onClick={() => setOpen(true)}>
        Open
      </button>
      <button type="button" data-testid="close-btn" onClick={() => setOpen(false)}>
        Close
      </button>
      <div data-testid="stage">Stage</div>
      <span data-testid="state">{open ? 'open' : 'closed'}</span>
      <MobileDrawer open={open} onOpen={() => setOpen(true)} onClose={() => setOpen(false)} containerRef={shellRef} canSwipeOpen ariaLabel="Sessions">
        {drawerContent ?? <div data-testid="drawer-body">Body</div>}
      </MobileDrawer>
    </div>
  );
}

const root = () => document.querySelector('.k-drawer-root') as HTMLDivElement | null;
const drawerEl = () => document.querySelector('.k-drawer') as HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  mockMatchMedia();
  let rafId = 0;
  const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
  window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
    const id = ++rafId;
    rafTimers.set(
      id,
      setTimeout(() => {
        rafTimers.delete(id);
        cb(performance.now());
      }, 16),
    );
    return id;
  });
  window.cancelAnimationFrame = vi.fn((id: number) => {
    const t = rafTimers.get(id);
    if (t) clearTimeout(t);
    rafTimers.delete(id);
  });
  useStore.setState(initialState());
  useStore.setState({
    personas: [{ role_id: 'asuka', display_name: '飞鸟 Asuka', tagline: '日语老师', builtin: true, avatar_rev: 0 }] as never,
    conn: { ...useStore.getState().conn, status: 'online', engineOnline: true },
    ui: { ...useStore.getState().ui, screen: 'chat', drawerOpen: false, launchpad: false },
  });
  overlays.fullscreen(null);
  overlays.image(null);
  overlays.peek(null);
  Object.defineProperty(window, 'innerWidth', { value: 375, configurable: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.matchMedia = ORIGINAL_MATCH_MEDIA;
  window.requestAnimationFrame = ORIGINAL_RAF;
  window.cancelAnimationFrame = ORIGINAL_CAF;
});

describe('MobileDrawer races · commit continuity', () => {
  it('drag-to-open commit settles from release px without replaying -100% opening animation', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    render(<Harness />);
    const stage = screen.getByTestId('stage');
    dispatchTouch(stage, 'touchstart', [{ x: 100, y: 300 }]);
    dispatchTouch(stage, 'touchmove', [{ x: 112, y: 300 }]);
    vi.advanceTimersByTime(300);
    dispatchTouch(stage, 'touchmove', [{ x: 272, y: 300 }]); // 50%
    vi.advanceTimersByTime(150);
    const r = root()!;
    const classLog: string[] = [];
    const obs = new MutationObserver(() => classLog.push(r.className));
    obs.observe(r, { attributes: true, attributeFilter: ['class'] });
    dispatchTouch(stage, 'touchend', [], [{ x: 272, y: 300 }]);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    obs.disconnect();

    expect(screen.getByTestId('state').textContent).toBe('open');
    expect(root()).toBe(r); // never remounted
    expect(r.className).toBe('k-drawer-root is-open');
    // Never went back to a bare (closed-position) class list after release.
    expect(classLog.every((c) => c.includes('is-open'))).toBe(true);
    expect(drawerEl().style.transform).toBe('');
    expect(drawerEl().getAttribute('role')).toBe('dialog');
    // Settle duration custom var cleared after settle window.
    expect(r.style.getPropertyValue('--drawer-dur')).toBe('');
  });

  it('drag-to-close commit stays mounted with .is-closing (never .is-open) until transform transitionend', () => {
    mockDrawerRect(() => 0);
    render(<Harness initialOpen />);
    const d = drawerEl();
    dispatchTouch(d, 'touchstart', [{ x: 260, y: 200 }]);
    dispatchTouch(d, 'touchmove', [{ x: 248, y: 200 }]);
    vi.advanceTimersByTime(300);
    dispatchTouch(d, 'touchmove', [{ x: 88, y: 200 }]);
    vi.advanceTimersByTime(150);
    const r = root()!;
    const classLog: string[] = [];
    const obs = new MutationObserver(() => classLog.push(r.className));
    obs.observe(r, { attributes: true, attributeFilter: ['class'] });
    dispatchTouch(d, 'touchend', [], [{ x: 88, y: 200 }]);
    obs.disconnect();

    expect(screen.getByTestId('state').textContent).toBe('closed');
    expect(r.className).toBe('k-drawer-root is-closing');
    expect(classLog.some((c) => c.includes('is-open'))).toBe(false);
    expect(r.getAttribute('aria-hidden')).toBe('true');
    const dur = Number.parseInt(r.style.getPropertyValue('--drawer-dur'), 10);
    expect(dur).toBeGreaterThanOrEqual(140);
    expect(dur).toBeLessThanOrEqual(260);

    transitionEnd(d, 'transform');
    expect(root()).toBeNull();
  });

  it('transitionend bubbling from a child element (even propertyName=transform) never unmounts a closing drawer', () => {
    render(<Harness initialOpen drawerContent={<button data-testid="child-btn">x</button>} />);
    fireEvent.click(screen.getByTestId('close-btn'));
    expect(root()?.classList.contains('is-closing')).toBe(true);
    transitionEnd(screen.getByTestId('child-btn'), 'transform');
    transitionEnd(document.querySelector('.k-drawer-root .k-scrim')!, 'opacity');
    expect(root()).toBeTruthy();
    transitionEnd(drawerEl(), 'transform');
    expect(root()).toBeNull();
  });

  it('snap-back to open clears inline styles and keeps the drawer fully interactive (taps work)', () => {
    mockDrawerRect(() => 0);
    const onTap = vi.fn();
    render(<Harness initialOpen drawerContent={<button data-testid="row" onClick={onTap}>row</button>} />);
    const row = screen.getByTestId('row');
    dispatchTouch(row, 'touchstart', [{ x: 260, y: 200 }]);
    dispatchTouch(row, 'touchmove', [{ x: 248, y: 200 }]);
    vi.advanceTimersByTime(300);
    dispatchTouch(row, 'touchmove', [{ x: 200, y: 200 }]);
    vi.advanceTimersByTime(150);
    dispatchTouch(row, 'touchend', [], [{ x: 200, y: 200 }]);
    expect(root()!.className).toBe('k-drawer-root is-open');
    expect(drawerEl().style.transform).toBe('');
    expect((document.querySelector('.k-drawer-root .k-scrim') as HTMLElement).style.opacity).toBe('');
    act(() => {
      vi.advanceTimersByTime(400);
    });
    // A subsequent genuine tap (touchstart -> touchend -> click) is NOT swallowed.
    dispatchTouch(row, 'touchstart', [{ x: 100, y: 200 }]);
    dispatchTouch(row, 'touchend', [], [{ x: 100, y: 200 }]);
    fireEvent.click(row);
    expect(onTap).toHaveBeenCalledTimes(1);
  });
});

describe('MobileDrawer races · mid-transition grabs & rapid toggles', () => {
  it('grabbing mid programmatic-open continues from the live pixel position (no snap to 0 or -100%)', () => {
    let left = -DRAWER_WIDTH;
    mockDrawerRect(() => left);
    render(<Harness />);
    fireEvent.click(screen.getByTestId('open-btn'));
    act(() => {
      vi.advanceTimersByTime(16); // rAF -> .is-open, transition running
    });
    expect(root()!.classList.contains('is-open')).toBe(true);
    left = -200; // visually mid-slide
    const stage = drawerEl();
    dispatchTouch(stage, 'touchstart', [{ x: 100, y: 200 }]);
    dispatchTouch(stage, 'touchmove', [{ x: 88, y: 200 }]);
    expect(root()!.classList.contains('is-dragging')).toBe(true);
    expect(root()!.classList.contains('is-open')).toBe(false);
    expect(drawerEl().style.transform).toBe('translate3d(-200px, 0, 0)');
    // Mid-grab allows either direction: pull it the rest of the way open.
    dispatchTouch(stage, 'touchmove', [{ x: 288, y: 200 }]);
    expect(drawerEl().style.transform).toBe('translate3d(0px, 0, 0)');
    dispatchTouch(stage, 'touchend', [], [{ x: 288, y: 200 }]);
    expect(screen.getByTestId('state').textContent).toBe('open');
    expect(root()!.classList.contains('is-open')).toBe(true);
  });

  it('menu re-open during a drag-initiated close cancels the close: no stale fallback/transitionend unmount', () => {
    mockDrawerRect(() => 0);
    render(<Harness initialOpen />);
    const d = drawerEl();
    dispatchTouch(d, 'touchstart', [{ x: 260, y: 200 }]);
    dispatchTouch(d, 'touchmove', [{ x: 248, y: 200 }]);
    vi.advanceTimersByTime(300);
    dispatchTouch(d, 'touchmove', [{ x: 60, y: 200 }]);
    vi.advanceTimersByTime(150);
    dispatchTouch(d, 'touchend', [], [{ x: 60, y: 200 }]);
    expect(root()!.classList.contains('is-closing')).toBe(true);
    act(() => {
      vi.advanceTimersByTime(60);
    });
    // Real taps are preceded by pointerdown, which lifts the post-drag click suppression.
    const openBtn = screen.getByTestId('open-btn');
    fireEvent.pointerDown(openBtn);
    fireEvent.click(openBtn);
    expect(root()!.className).toBe('k-drawer-root is-open');
    expect(root()!.getAttribute('aria-hidden')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    // A late transitionend (e.g. from the cancelled close) must not unmount the re-opened drawer.
    transitionEnd(drawerEl(), 'transform');
    expect(root()?.classList.contains('is-open')).toBe(true);
  });

  it('closing grab rejected by vertical movement resumes the paused close fallback and unmounts', () => {
    render(<Harness initialOpen />);
    fireEvent.click(screen.getByTestId('close-btn'));
    const stage = screen.getByTestId('stage');
    dispatchTouch(stage, 'touchstart', [{ x: 100, y: 200 }]);
    act(() => {
      vi.advanceTimersByTime(400); // original fallback paused while finger is down
    });
    expect(root()).toBeTruthy();
    dispatchTouch(stage, 'touchmove', [{ x: 101, y: 230 }]); // vertical -> rejected
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(root()).toBeNull();
    dispatchTouch(stage, 'touchend', [], [{ x: 101, y: 230 }]);
    expect(root()).toBeNull();
  });

  it('tap (no move) while closing resumes the close and unmounts', () => {
    render(<Harness initialOpen />);
    fireEvent.click(screen.getByTestId('close-btn'));
    const stage = screen.getByTestId('stage');
    dispatchTouch(stage, 'touchstart', [{ x: 100, y: 200 }]);
    dispatchTouch(stage, 'touchend', [], [{ x: 100, y: 200 }]);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(root()).toBeNull();
  });

  it('second finger during drag-to-open reverts to closed and cleans up', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    render(<Harness />);
    const stage = screen.getByTestId('stage');
    dispatchTouch(stage, 'touchstart', [{ x: 50, y: 200 }]);
    dispatchTouch(stage, 'touchmove', [{ x: 62, y: 200 }]);
    dispatchTouch(stage, 'touchmove', [{ x: 262, y: 200 }]);
    dispatchTouch(stage, 'touchstart', [
      { x: 262, y: 200 },
      { x: 300, y: 300 },
    ]);
    expect(screen.getByTestId('state').textContent).toBe('closed');
    expect(root()!.classList.contains('is-closing')).toBe(true);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(root()).toBeNull();
  });
});

describe('MobileDrawer races · lifecycle cleanup', () => {
  it('unmounting mid-drag / mid-close leaves no pending timers and detaches touch listeners', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    const { unmount } = render(<Harness />);
    const shell = screen.getByTestId('shell');
    dispatchTouch(shell, 'touchstart', [{ x: 50, y: 200 }]);
    dispatchTouch(shell, 'touchmove', [{ x: 62, y: 200 }]);
    dispatchTouch(shell, 'touchmove', [{ x: 120, y: 200 }]);
    dispatchTouch(shell, 'touchend', [], [{ x: 120, y: 200 }]); // snap-back close + click suppression timers armed
    expect(root()?.classList.contains('is-closing')).toBe(true);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    const removeSpy = vi.spyOn(shell, 'removeEventListener');
    // Detached node: further gestures are inert and throw nothing.
    expect(() => {
      dispatchTouch(shell, 'touchstart', [{ x: 50, y: 200 }]);
      dispatchTouch(shell, 'touchmove', [{ x: 200, y: 200 }]);
      dispatchTouch(shell, 'touchend', [], [{ x: 200, y: 200 }]);
    }).not.toThrow();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(document.querySelector('.k-drawer-root')).toBeNull();
  });
});

describe('MobileDrawer races · Shell integration', () => {
  it('swipe-open in Shell commits ui.drawerOpen=true; swipe-close commits false and unmounts on transitionend', () => {
    let left = -DRAWER_WIDTH;
    mockDrawerRect(() => left);
    render(<Shell />);
    const shell = document.querySelector('.k-shell') as HTMLDivElement;
    dispatchTouch(shell, 'touchstart', [{ x: 60, y: 300 }]);
    dispatchTouch(shell, 'touchmove', [{ x: 72, y: 300 }]);
    vi.advanceTimersByTime(300);
    dispatchTouch(shell, 'touchmove', [{ x: 252, y: 300 }]);
    vi.advanceTimersByTime(150);
    dispatchTouch(shell, 'touchend', [], [{ x: 252, y: 300 }]);
    expect(useStore.getState().ui.drawerOpen).toBe(true);
    const r = root()!;
    expect(r.className).toBe('k-drawer-root is-open');
    expect(screen.getByRole('dialog')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(400);
    });

    left = 0;
    const d = drawerEl();
    dispatchTouch(d, 'touchstart', [{ x: 250, y: 300 }]);
    dispatchTouch(d, 'touchmove', [{ x: 238, y: 300 }]);
    vi.advanceTimersByTime(300);
    dispatchTouch(d, 'touchmove', [{ x: 40, y: 300 }]);
    vi.advanceTimersByTime(150);
    dispatchTouch(d, 'touchend', [], [{ x: 40, y: 300 }]);
    expect(useStore.getState().ui.drawerOpen).toBe(false);
    expect(root()!.className).toBe('k-drawer-root is-closing');
    transitionEnd(drawerEl(), 'transform');
    expect(root()).toBeNull();
  });

  it('blocks swipe-open in Shell while an image lightbox overlay is active', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    render(<Shell />);
    act(() => {
      overlays.fullscreen('X');
    });
    const shell = document.querySelector('.k-shell') as HTMLDivElement;
    dispatchTouch(shell, 'touchstart', [{ x: 60, y: 300 }]);
    dispatchTouch(shell, 'touchmove', [{ x: 72, y: 300 }]);
    dispatchTouch(shell, 'touchmove', [{ x: 300, y: 300 }]);
    dispatchTouch(shell, 'touchend', [], [{ x: 300, y: 300 }]);
    expect(useStore.getState().ui.drawerOpen).toBe(false);
    expect(root()).toBeNull();
  });
});
