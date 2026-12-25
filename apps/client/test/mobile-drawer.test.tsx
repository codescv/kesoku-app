import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { Shell } from '../src/app/Shell';
import { MobileDrawer } from '../src/app/MobileDrawer';
import { overlays } from '../src/features/session/overlays';
import { actions, initialState, useStore } from '../src/lib/store';

const DRAWER_WIDTH = 320;
const ORIGINAL_MATCH_MEDIA = window.matchMedia;
const ORIGINAL_GET_SELECTION = window.getSelection;
const ORIGINAL_RAF = window.requestAnimationFrame;
const ORIGINAL_CAF = window.cancelAnimationFrame;

function mockMatchMedia(reducedMotion = false) {
  window.matchMedia = vi.fn((query: string) => ({
    matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

function makeTouch(target: EventTarget, clientX: number, clientY: number, identifier = 0) {
  return { identifier, target, clientX, clientY, pageX: clientX, pageY: clientY, screenX: clientX, screenY: clientY };
}

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  touches: Array<{ x: number; y: number }>,
  changedTouches?: Array<{ x: number; y: number }>,
): Event {
  const evt = new Event(type, { bubbles: true, cancelable: true });
  const activeList = touches.map((p, i) => makeTouch(target, p.x, p.y, i));
  const changedList = (changedTouches ?? touches).map((p, i) => makeTouch(target, p.x, p.y, i));
  Object.defineProperty(evt, 'touches', { value: activeList, configurable: true });
  Object.defineProperty(evt, 'targetTouches', { value: activeList, configurable: true });
  Object.defineProperty(evt, 'changedTouches', { value: changedList, configurable: true });
  act(() => {
    target.dispatchEvent(evt);
  });
  return evt;
}

function mockDrawerRect(leftGetter: () => number = () => 0, width = DRAWER_WIDTH) {
  return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.classList?.contains('k-drawer')) {
      const left = leftGetter();
      return {
        x: left,
        y: 0,
        left,
        top: 0,
        right: left + width,
        bottom: 800,
        width,
        height: 800,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return { x: 0, y: 0, left: 0, top: 0, right: 375, bottom: 800, width: 375, height: 800, toJSON: () => ({}) } as DOMRect;
  });
}

function DrawerHarness({
  initialOpen = false,
  canSwipeOpen = true,
  canSwipeClose = true,
  stageContent,
  drawerContent,
  onStageClick,
}: {
  initialOpen?: boolean;
  canSwipeOpen?: boolean;
  canSwipeClose?: boolean;
  stageContent?: React.ReactNode;
  drawerContent?: React.ReactNode;
  onStageClick?: () => void;
}) {
  const [open, setOpen] = useState(initialOpen);
  const shellRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={shellRef} className="k-shell is-mobile" data-testid="harness-shell">
      <button type="button" data-testid="harness-open-btn" onClick={() => setOpen(true)}>
        Open
      </button>
      <button type="button" data-testid="harness-close-btn" onClick={() => setOpen(false)}>
        Close
      </button>
      <div data-testid="harness-stage" onClick={onStageClick}>
        {stageContent ?? 'Stage'}
      </div>
      <span data-testid="harness-state">{open ? 'open' : 'closed'}</span>
      <MobileDrawer
        open={open}
        onOpen={() => setOpen(true)}
        onClose={() => setOpen(false)}
        containerRef={shellRef}
        canSwipeOpen={canSwipeOpen}
        canSwipeClose={canSwipeClose}
        ariaLabel="Sessions"
      >
        {drawerContent ?? <div data-testid="harness-drawer-body">Drawer Body</div>}
      </MobileDrawer>
    </div>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  mockMatchMedia(false);
  let rafId = 0;
  const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
  window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
    const id = ++rafId;
    const t = setTimeout(() => {
      rafTimers.delete(id);
      cb(performance.now());
    }, 16);
    rafTimers.set(id, t);
    return id;
  });
  window.cancelAnimationFrame = vi.fn((id: number) => {
    const t = rafTimers.get(id);
    if (t) {
      clearTimeout(t);
      rafTimers.delete(id);
    }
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
  window.getSelection = ORIGINAL_GET_SELECTION;
  window.requestAnimationFrame = ORIGINAL_RAF;
  window.cancelAnimationFrame = ORIGINAL_CAF;
});

describe('MobileDrawer · programmatic open & animated close', () => {
  it('mounts closed then slides to .is-open on next animation frame with dialog ARIA', () => {
    render(<Shell />);
    expect(document.querySelector('.k-drawer-root')).toBeNull();

    const menuBtn = screen.getByRole('button', { name: '打开会话抽屉' });
    fireEvent.click(menuBtn);

    const root = document.querySelector('.k-drawer-root') as HTMLDivElement;
    expect(root).toBeTruthy();
    expect(root.classList.contains('is-open')).toBe(false);
    expect(root.classList.contains('is-closing')).toBe(false);
    expect(root.getAttribute('aria-hidden')).toBeNull();

    const drawer = root.querySelector('.k-drawer') as HTMLDivElement;
    expect(drawer.getAttribute('role')).toBe('dialog');
    expect(drawer.getAttribute('aria-modal')).toBe('true');

    act(() => {
      vi.advanceTimersByTime(16);
    });
    expect(root.classList.contains('is-open')).toBe(true);
  });

  it('keeps drawer mounted with .is-closing & aria-hidden until transitionend, then unmounts', () => {
    render(<Shell />);
    fireEvent.click(screen.getByRole('button', { name: '打开会话抽屉' }));
    act(() => {
      vi.advanceTimersByTime(20);
    });

    const scrim = document.querySelector('.k-drawer-root .k-scrim') as HTMLDivElement;
    fireEvent.click(scrim);

    // Must NOT vanish immediately; stays mounted with .is-closing & aria-hidden="true"
    const root = document.querySelector('.k-drawer-root') as HTMLDivElement;
    expect(root).toBeTruthy();
    expect(root.classList.contains('is-closing')).toBe(true);
    expect(root.classList.contains('is-open')).toBe(false);
    expect(root.getAttribute('aria-hidden')).toBe('true');
    expect(screen.queryByRole('dialog')).toBeNull();

    const drawer = root.querySelector('.k-drawer') as HTMLDivElement;
    // Non-transform transitionend does not unmount prematurely
    const opacityEnd = new Event('transitionend', { bubbles: true });
    Object.defineProperty(opacityEnd, 'propertyName', { value: 'opacity' });
    act(() => {
      drawer.dispatchEvent(opacityEnd);
    });
    expect(document.querySelector('.k-drawer-root')).toBeTruthy();

    // Transform transitionend unmounts cleanly
    const transformEnd = new Event('transitionend', { bubbles: true });
    Object.defineProperty(transformEnd, 'propertyName', { value: 'transform' });
    act(() => {
      drawer.dispatchEvent(transformEnd);
    });
    expect(document.querySelector('.k-drawer-root')).toBeNull();
  });

  it('unmounts closing drawer via fallback timer (~280ms) if transitionend never fires', () => {
    render(<DrawerHarness initialOpen />);
    fireEvent.click(screen.getByTestId('harness-close-btn'));

    expect(document.querySelector('.k-drawer-root.is-closing')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(document.querySelector('.k-drawer-root.is-closing')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(document.querySelector('.k-drawer-root')).toBeNull();
  });

  it('handles rapid close -> reopen interruption without unmounting', () => {
    render(<DrawerHarness initialOpen />);
    fireEvent.click(screen.getByTestId('harness-close-btn'));
    expect(document.querySelector('.k-drawer-root.is-closing')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.click(screen.getByTestId('harness-open-btn'));

    const root = document.querySelector('.k-drawer-root') as HTMLDivElement;
    expect(root).toBeTruthy();
    expect(root.classList.contains('is-open')).toBe(true);
    expect(root.classList.contains('is-closing')).toBe(false);
    expect(root.getAttribute('aria-hidden')).toBeNull();

    // Advancing past the original fallback timer must NOT unmount the reopened drawer
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(document.querySelector('.k-drawer-root.is-open')).toBeTruthy();
  });

  it('unmounts immediately on close under prefers-reduced-motion: reduce', () => {
    mockMatchMedia(true);
    render(<DrawerHarness initialOpen />);
    expect(document.querySelector('.k-drawer-root.is-open')).toBeTruthy();

    fireEvent.click(screen.getByTestId('harness-close-btn'));
    expect(document.querySelector('.k-drawer-root')).toBeNull();
  });
});

describe('MobileDrawer · swipe right to open (1:1 finger tracking)', () => {
  it('tracks transform and scrim opacity 1:1 from anywhere on screen and commits open past 0.35 threshold', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    render(<DrawerHarness />);
    const stage = screen.getByTestId('harness-stage');

    // Start in the middle of the screen (not restricted to 20px edge)
    dispatchTouch(stage, 'touchstart', [{ x: 120, y: 300 }]);
    // Move +14px right -> locks at lockX = 134, baseTx = -320, progress = 0
    const lockEv = dispatchTouch(stage, 'touchmove', [{ x: 134, y: 302 }]);
    expect(lockEv.defaultPrevented).toBe(true);

    const root = document.querySelector('.k-drawer-root') as HTMLDivElement;
    const drawer = root.querySelector('.k-drawer') as HTMLDivElement;
    const scrim = root.querySelector('.k-scrim') as HTMLDivElement;
    expect(root.classList.contains('is-dragging')).toBe(true);
    expect(drawer.style.transform).toBe('translate3d(-320px, 0, 0)');
    expect(scrim.style.opacity).toBe('0');

    // Slow drag +160px from lockX (progress = 160 / 320 = 0.5 >= 0.35)
    vi.advanceTimersByTime(400);
    dispatchTouch(stage, 'touchmove', [{ x: 294, y: 304 }]);
    expect(drawer.style.transform).toBe('translate3d(-160px, 0, 0)');
    expect(scrim.style.opacity).toBe('0.5');

    // Pause > 100ms so velocity = 0, testing pure progress threshold
    vi.advanceTimersByTime(150);
    dispatchTouch(stage, 'touchend', [], [{ x: 294, y: 304 }]);

    expect(screen.getByTestId('harness-state').textContent).toBe('open');
    expect(root.classList.contains('is-dragging')).toBe(false);
    expect(root.classList.contains('is-open')).toBe(true);
    expect(drawer.style.transform).toBe('');
    expect(scrim.style.opacity).toBe('');
    const dur = Number.parseInt(root.style.getPropertyValue('--drawer-dur'), 10);
    expect(dur).toBeGreaterThanOrEqual(140);
    expect(dur).toBeLessThanOrEqual(260);
  });

  it('commits open on fast right flick (vx > 0.35 px/ms) even below progress threshold', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    render(<DrawerHarness />);
    const stage = screen.getByTestId('harness-stage');

    dispatchTouch(stage, 'touchstart', [{ x: 80, y: 200 }]);
    dispatchTouch(stage, 'touchmove', [{ x: 92, y: 200 }]); // locks at 92
    vi.advanceTimersByTime(30);
    // +45px in 30ms => vx = 1.5 px/ms > 0.35, progress = 45/320 = 0.14 < 0.35
    dispatchTouch(stage, 'touchmove', [{ x: 137, y: 200 }]);
    vi.advanceTimersByTime(10);
    dispatchTouch(stage, 'touchend', [], [{ x: 137, y: 200 }]);

    expect(screen.getByTestId('harness-state').textContent).toBe('open');
    expect(document.querySelector('.k-drawer-root.is-open')).toBeTruthy();
  });

  it('snaps back closed on short slow drag and suppresses trailing synthetic click', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    const onStageClick = vi.fn();
    render(<DrawerHarness onStageClick={onStageClick} />);
    const stage = screen.getByTestId('harness-stage');

    dispatchTouch(stage, 'touchstart', [{ x: 60, y: 200 }]);
    dispatchTouch(stage, 'touchmove', [{ x: 75, y: 200 }]); // locks at 75
    vi.advanceTimersByTime(300);
    // +64px => progress = 0.2 < 0.35, vx ~ 0.21 < 0.35
    dispatchTouch(stage, 'touchmove', [{ x: 139, y: 200 }]);
    vi.advanceTimersByTime(120);
    dispatchTouch(stage, 'touchend', [], [{ x: 139, y: 200 }]);

    // Trailing synthetic click right after drag is suppressed
    fireEvent.click(stage);
    expect(onStageClick).not.toHaveBeenCalled();

    expect(screen.getByTestId('harness-state').textContent).toBe('closed');
    expect(document.querySelector('.k-drawer-root.is-closing')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('.k-drawer-root')).toBeNull();
  });

  it('animates back to closed on touchcancel during drag-to-open', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    render(<DrawerHarness />);
    const stage = screen.getByTestId('harness-stage');

    dispatchTouch(stage, 'touchstart', [{ x: 50, y: 200 }]);
    dispatchTouch(stage, 'touchmove', [{ x: 65, y: 200 }]);
    dispatchTouch(stage, 'touchmove', [{ x: 265, y: 200 }]); // 62.5% open
    dispatchTouch(stage, 'touchcancel', []);

    expect(screen.getByTestId('harness-state').textContent).toBe('closed');
    expect(document.querySelector('.k-drawer-root.is-closing')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(document.querySelector('.k-drawer-root')).toBeNull();
  });
});

describe('MobileDrawer · swipe left to close & mid-transition grab', () => {
  it('tracks drawer & scrim 1:1 on swipe left and commits close past 0.65 progress threshold', () => {
    mockDrawerRect(() => 0);
    render(<DrawerHarness initialOpen />);
    const drawer = document.querySelector('.k-drawer') as HTMLDivElement;
    const scrim = document.querySelector('.k-scrim') as HTMLDivElement;

    dispatchTouch(drawer, 'touchstart', [{ x: 260, y: 250 }]);
    dispatchTouch(drawer, 'touchmove', [{ x: 246, y: 250 }]); // locks at 246, baseTx = 0
    expect(document.querySelector('.k-drawer-root.is-dragging')).toBeTruthy();
    expect(drawer.style.transform).toBe('translate3d(0px, 0, 0)');

    vi.advanceTimersByTime(350);
    // Drag -160px from lockX => tx = -160, progress = 0.5 <= 0.65
    dispatchTouch(drawer, 'touchmove', [{ x: 86, y: 250 }]);
    expect(drawer.style.transform).toBe('translate3d(-160px, 0, 0)');
    expect(scrim.style.opacity).toBe('0.5');

    vi.advanceTimersByTime(150);
    dispatchTouch(drawer, 'touchend', [], [{ x: 86, y: 250 }]);

    expect(screen.getByTestId('harness-state').textContent).toBe('closed');
    expect(document.querySelector('.k-drawer-root.is-closing')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('.k-drawer-root')).toBeNull();
  });

  it('commits close on fast left flick on scrim (vx < -0.35 px/ms)', () => {
    mockDrawerRect(() => 0);
    render(<DrawerHarness initialOpen />);
    const scrim = document.querySelector('.k-scrim') as HTMLDivElement;

    dispatchTouch(scrim, 'touchstart', [{ x: 350, y: 200 }]);
    dispatchTouch(scrim, 'touchmove', [{ x: 336, y: 200 }]); // locks at 336
    vi.advanceTimersByTime(25);
    // -50px in 25ms => vx = -2.0 px/ms < -0.35 (even though progress = 0.84 > 0.65)
    dispatchTouch(scrim, 'touchmove', [{ x: 286, y: 200 }]);
    vi.advanceTimersByTime(10);
    dispatchTouch(scrim, 'touchend', [], [{ x: 286, y: 200 }]);

    expect(screen.getByTestId('harness-state').textContent).toBe('closed');
    expect(document.querySelector('.k-drawer-root.is-closing')).toBeTruthy();
  });

  it('snaps back open on short slow drag left or touchcancel', () => {
    mockDrawerRect(() => 0);
    render(<DrawerHarness initialOpen />);
    const drawer = document.querySelector('.k-drawer') as HTMLDivElement;

    // Short slow drag (-64px => progress = 0.8 > 0.65)
    dispatchTouch(drawer, 'touchstart', [{ x: 260, y: 200 }]);
    dispatchTouch(drawer, 'touchmove', [{ x: 248, y: 200 }]);
    vi.advanceTimersByTime(300);
    dispatchTouch(drawer, 'touchmove', [{ x: 184, y: 200 }]);
    vi.advanceTimersByTime(140);
    dispatchTouch(drawer, 'touchend', [], [{ x: 184, y: 200 }]);

    expect(screen.getByTestId('harness-state').textContent).toBe('open');
    expect(document.querySelector('.k-drawer-root.is-open')).toBeTruthy();

    // Large drag interrupted by touchcancel snaps back open
    dispatchTouch(drawer, 'touchstart', [{ x: 260, y: 200 }]);
    dispatchTouch(drawer, 'touchmove', [{ x: 248, y: 200 }]);
    dispatchTouch(drawer, 'touchmove', [{ x: 20, y: 200 }]);
    dispatchTouch(drawer, 'touchcancel', []);

    expect(screen.getByTestId('harness-state').textContent).toBe('open');
    expect(document.querySelector('.k-drawer-root.is-open')).toBeTruthy();
  });

  it('grabs mid-close transition from exact getBoundingClientRect().left with zero jump', () => {
    let visualLeft = 0;
    mockDrawerRect(() => visualLeft);
    render(<DrawerHarness initialOpen />);

    // Begin programmatic close
    fireEvent.click(screen.getByTestId('harness-close-btn'));
    expect(document.querySelector('.k-drawer-root.is-closing')).toBeTruthy();

    // Drawer is halfway closed at left = -120px
    visualLeft = -120;
    const stage = screen.getByTestId('harness-stage');
    dispatchTouch(stage, 'touchstart', [{ x: 100, y: 200 }]);
    // Even if time passes past original 280ms close timer while finger moves, drawer stays alive
    act(() => {
      vi.advanceTimersByTime(100);
    });
    // Lock right at x = 115 -> starts from exact -120px (zero jump!)
    dispatchTouch(stage, 'touchmove', [{ x: 115, y: 200 }]);
    const drawer = document.querySelector('.k-drawer') as HTMLDivElement;
    const scrim = document.querySelector('.k-scrim') as HTMLDivElement;
    expect(document.querySelector('.k-drawer-root.is-dragging')).toBeTruthy();
    expect(drawer.style.transform).toBe('translate3d(-120px, 0, 0)');
    expect(scrim.style.opacity).toBe('0.625');

    // Drag +60px right -> -60px
    dispatchTouch(stage, 'touchmove', [{ x: 175, y: 200 }]);
    expect(drawer.style.transform).toBe('translate3d(-60px, 0, 0)');
    expect(scrim.style.opacity).toBe('0.813');

    // Release -> commits open cleanly
    dispatchTouch(stage, 'touchend', [], [{ x: 175, y: 200 }]);
    expect(screen.getByTestId('harness-state').textContent).toBe('open');
    expect(document.querySelector('.k-drawer-root.is-open')).toBeTruthy();
  });
});

describe('MobileDrawer · gesture conflict avoidance', () => {
  it('rejects vertical scroll for the rest of the touch so scrolling never opens the drawer', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    render(<DrawerHarness />);
    const stage = screen.getByTestId('harness-stage');

    dispatchTouch(stage, 'touchstart', [{ x: 100, y: 200 }]);
    // Move vertically >= 10px first
    dispatchTouch(stage, 'touchmove', [{ x: 102, y: 214 }]);
    // Then scrub far horizontally in the same touch -> still rejected!
    dispatchTouch(stage, 'touchmove', [{ x: 280, y: 214 }]);
    dispatchTouch(stage, 'touchend', [], [{ x: 280, y: 214 }]);

    expect(document.querySelector('.k-drawer-root')).toBeNull();
    expect(screen.getByTestId('harness-state').textContent).toBe('closed');
  });

  it('respects horizontally scrollable ancestors in both directions', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    render(
      <DrawerHarness
        stageContent={
          <div data-testid="hscroll" style={{ overflowX: 'auto' }}>
            Wide Table
          </div>
        }
      />,
    );
    const hscroll = screen.getByTestId('hscroll');
    Object.defineProperty(hscroll, 'scrollWidth', { value: 600, configurable: true });
    Object.defineProperty(hscroll, 'clientWidth', { value: 300, configurable: true });
    Object.defineProperty(hscroll, 'scrollLeft', { value: 100, writable: true, configurable: true });

    // Scrolled right (scrollLeft > 1): swipe right yields to horizontal scroller
    dispatchTouch(hscroll, 'touchstart', [{ x: 80, y: 200 }]);
    dispatchTouch(hscroll, 'touchmove', [{ x: 100, y: 200 }]);
    dispatchTouch(hscroll, 'touchmove', [{ x: 260, y: 200 }]);
    dispatchTouch(hscroll, 'touchend', [], [{ x: 260, y: 200 }]);
    expect(document.querySelector('.k-drawer-root')).toBeNull();

    // At left edge (scrollLeft === 0): swipe right opens drawer
    hscroll.scrollLeft = 0;
    dispatchTouch(hscroll, 'touchstart', [{ x: 80, y: 200 }]);
    dispatchTouch(hscroll, 'touchmove', [{ x: 100, y: 200 }]);
    dispatchTouch(hscroll, 'touchmove', [{ x: 260, y: 200 }]);
    dispatchTouch(hscroll, 'touchend', [], [{ x: 260, y: 200 }]);
    expect(screen.getByTestId('harness-state').textContent).toBe('open');
  });

  it('yields swipe-left-to-close when inside a horizontally scrollable drawer child not at its right edge', () => {
    mockDrawerRect(() => 0);
    render(
      <DrawerHarness
        initialOpen
        drawerContent={
          <div data-testid="drawer-hscroll" style={{ overflowX: 'auto' }}>
            Wide Chips
          </div>
        }
      />,
    );
    const dh = screen.getByTestId('drawer-hscroll');
    Object.defineProperty(dh, 'scrollWidth', { value: 500, configurable: true });
    Object.defineProperty(dh, 'clientWidth', { value: 250, configurable: true });
    Object.defineProperty(dh, 'scrollLeft', { value: 50, writable: true, configurable: true });

    // Not at right edge (50 + 250 < 499): swipe left yields
    dispatchTouch(dh, 'touchstart', [{ x: 240, y: 200 }]);
    dispatchTouch(dh, 'touchmove', [{ x: 220, y: 200 }]);
    dispatchTouch(dh, 'touchmove', [{ x: 60, y: 200 }]);
    dispatchTouch(dh, 'touchend', [], [{ x: 60, y: 200 }]);
    expect(screen.getByTestId('harness-state').textContent).toBe('open');

    // At right edge (250 + 250 >= 499): swipe left closes drawer
    dh.scrollLeft = 250;
    dispatchTouch(dh, 'touchstart', [{ x: 240, y: 200 }]);
    dispatchTouch(dh, 'touchmove', [{ x: 220, y: 200 }]);
    dispatchTouch(dh, 'touchmove', [{ x: 60, y: 200 }]);
    dispatchTouch(dh, 'touchend', [], [{ x: 60, y: 200 }]);
    expect(screen.getByTestId('harness-state').textContent).toBe('closed');
  });

  it('ignores .k-composer, form inputs, sliders, [data-drawer-no-swipe], multi-touch, and non-collapsed text selection', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    render(
      <DrawerHarness
        stageContent={
          <>
            <div className="k-composer" data-testid="composer-area">
              <textarea data-testid="composer-ta" />
            </div>
            <input data-testid="plain-input" />
            <div role="slider" data-testid="slider-el" />
            <div data-drawer-no-swipe data-testid="no-swipe-el" />
          </>
        }
      />,
    );

    for (const id of ['composer-area', 'composer-ta', 'plain-input', 'slider-el', 'no-swipe-el']) {
      const el = screen.getByTestId(id);
      dispatchTouch(el, 'touchstart', [{ x: 40, y: 200 }]);
      dispatchTouch(el, 'touchmove', [{ x: 60, y: 200 }]);
      dispatchTouch(el, 'touchmove', [{ x: 240, y: 200 }]);
      dispatchTouch(el, 'touchend', [], [{ x: 240, y: 200 }]);
      expect(document.querySelector('.k-drawer-root')).toBeNull();
    }

    const stage = screen.getByTestId('harness-stage');

    // Multi-touch ignored
    dispatchTouch(stage, 'touchstart', [
      { x: 40, y: 200 },
      { x: 80, y: 200 },
    ]);
    dispatchTouch(stage, 'touchmove', [
      { x: 200, y: 200 },
      { x: 240, y: 200 },
    ]);
    dispatchTouch(stage, 'touchend', []);
    expect(document.querySelector('.k-drawer-root')).toBeNull();

    // Non-collapsed text selection blocks gesture
    window.getSelection = vi.fn(() => ({ isCollapsed: false } as Selection));
    dispatchTouch(stage, 'touchstart', [{ x: 40, y: 200 }]);
    dispatchTouch(stage, 'touchmove', [{ x: 60, y: 200 }]);
    dispatchTouch(stage, 'touchmove', [{ x: 240, y: 200 }]);
    dispatchTouch(stage, 'touchend', [], [{ x: 240, y: 200 }]);
    expect(document.querySelector('.k-drawer-root')).toBeNull();
  });

  it('blocks swipe-to-open and swipe-to-close when blocking modals/sheets/popovers are present', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    const { unmount } = render(<DrawerHarness />);
    const stage = screen.getByTestId('harness-stage');

    for (const cls of ['k-sheet-root', 'k-sedit-root', 'k-modal-backdrop', 'k-imgview', 'k-fullscreen', 'k-sel-quote']) {
      const blocker = document.createElement('div');
      blocker.className = cls;
      document.body.appendChild(blocker);
      try {
        dispatchTouch(stage, 'touchstart', [{ x: 40, y: 200 }]);
        dispatchTouch(stage, 'touchmove', [{ x: 60, y: 200 }]);
        dispatchTouch(stage, 'touchmove', [{ x: 240, y: 200 }]);
        dispatchTouch(stage, 'touchend', [], [{ x: 240, y: 200 }]);
        expect(document.querySelector('.k-drawer-root')).toBeNull();
      } finally {
        blocker.remove();
      }
    }

    // Closing sheet (.k-sheet-root.is-closing) does NOT block swipe-to-open
    const closingSheet = document.createElement('div');
    closingSheet.className = 'k-sheet-root is-closing';
    document.body.appendChild(closingSheet);
    try {
      dispatchTouch(stage, 'touchstart', [{ x: 40, y: 200 }]);
      dispatchTouch(stage, 'touchmove', [{ x: 60, y: 200 }]);
      dispatchTouch(stage, 'touchmove', [{ x: 240, y: 200 }]);
      dispatchTouch(stage, 'touchend', [], [{ x: 240, y: 200 }]);
      expect(screen.getByTestId('harness-state').textContent).toBe('open');
    } finally {
      closingSheet.remove();
    }
    unmount();

    // Swipe-to-close blocked when .k-sedit-root is open on top of drawer
    mockDrawerRect(() => 0);
    render(<DrawerHarness initialOpen />);
    const sedit = document.createElement('div');
    sedit.className = 'k-sedit-root';
    document.body.appendChild(sedit);
    try {
      const drawer = document.querySelector('.k-drawer') as HTMLDivElement;
      dispatchTouch(drawer, 'touchstart', [{ x: 240, y: 200 }]);
      dispatchTouch(drawer, 'touchmove', [{ x: 220, y: 200 }]);
      dispatchTouch(drawer, 'touchmove', [{ x: 40, y: 200 }]);
      dispatchTouch(drawer, 'touchend', [], [{ x: 40, y: 200 }]);
      expect(screen.getByTestId('harness-state').textContent).toBe('open');
    } finally {
      sedit.remove();
    }
  });

  it('blocks swipe-to-open on non-chat screens in Shell', () => {
    mockDrawerRect(() => -DRAWER_WIDTH);
    useStore.setState((s) => ({ ui: { ...s.ui, screen: 'settings', drawerOpen: false } }));
    render(<Shell />);
    const shell = document.querySelector('.k-shell') as HTMLDivElement;

    dispatchTouch(shell, 'touchstart', [{ x: 40, y: 200 }]);
    dispatchTouch(shell, 'touchmove', [{ x: 60, y: 200 }]);
    dispatchTouch(shell, 'touchmove', [{ x: 260, y: 200 }]);
    dispatchTouch(shell, 'touchend', [], [{ x: 260, y: 200 }]);

    expect(useStore.getState().ui.drawerOpen).toBe(false);
    expect(document.querySelector('.k-drawer-root')).toBeNull();
  });

  it('does not close the mobile drawer on Escape in Shell while .k-sedit-root is open on top', () => {
    useStore.setState((s) => ({ ui: { ...s.ui, screen: 'chat', drawerOpen: true } }));
    render(<Shell />);
    expect(document.querySelector('.k-drawer-root.is-open')).toBeTruthy();

    const sedit = document.createElement('div');
    sedit.className = 'k-sedit-root';
    document.body.appendChild(sedit);
    try {
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(useStore.getState().ui.drawerOpen).toBe(true);
      expect(document.querySelector('.k-drawer-root.is-open')).toBeTruthy();
    } finally {
      sedit.remove();
    }

    // Once .k-sedit-root is closed, Escape closes the drawer cleanly
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useStore.getState().ui.drawerOpen).toBe(false);
    expect(document.querySelector('.k-drawer-root.is-closing')).toBeTruthy();
  });

  it('sets inert and blurs focused descendants when entering .is-closing', () => {
    render(
      <DrawerHarness
        initialOpen
        drawerContent={
          <button type="button" data-testid="drawer-focus-btn">
            Session Row
          </button>
        }
      />,
    );
    const btn = screen.getByTestId('drawer-focus-btn');
    btn.focus();
    expect(document.activeElement).toBe(btn);

    fireEvent.click(screen.getByTestId('harness-close-btn'));
    const root = document.querySelector('.k-drawer-root.is-closing') as HTMLDivElement;
    expect(root).toBeTruthy();
    expect(root.hasAttribute('inert')).toBe(true);
    expect(root.getAttribute('aria-hidden')).toBe('true');
    expect(document.activeElement).not.toBe(btn);
  });

  it('ignores Escape during IME composition and closes only on clean Escape', () => {
    render(<DrawerHarness initialOpen />);
    expect(screen.getByTestId('harness-state').textContent).toBe('open');

    const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(imeEsc, 'isComposing', { value: true });
    window.dispatchEvent(imeEsc);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }));
    expect(screen.getByTestId('harness-state').textContent).toBe('open');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('harness-state').textContent).toBe('closed');
  });
});
