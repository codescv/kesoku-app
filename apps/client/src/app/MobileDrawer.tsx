import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { isImeEvent } from '@kesoku/ui';

const LOCK_SLOP_PX = 10;
const HORIZ_RATIO = 1.25;
const VELOCITY_WINDOW_MS = 100;
const VELOCITY_THRESHOLD = 0.35; // px/ms
const OPEN_PROGRESS_THRESHOLD = 0.35;
const STAY_OPEN_PROGRESS_THRESHOLD = 0.65;
const MIN_SETTLE_MS = 140;
const MAX_SETTLE_MS = 260;
const DEFAULT_DURATION_MS = 240;
const CLOSE_FALLBACK_EXTRA_MS = 40;
const CLOSE_FALLBACK_MS = DEFAULT_DURATION_MS + CLOSE_FALLBACK_EXTRA_MS;
const CLICK_SUPPRESS_MS = 100;

const NO_SWIPE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [role="slider"], [data-drawer-no-swipe]';
const OPEN_BLOCK_SELECTOR = '.k-sheet-root:not(.is-closing), .k-sedit-root, .k-modal-backdrop, .k-imgview, .k-fullscreen, .k-sel-quote';
const CLOSE_BLOCK_SELECTOR = '.k-sheet-root:not(.is-closing), .k-sedit-root, .k-modal-backdrop, .k-imgview, .k-fullscreen';

type DrawerPhase = 'closed' | 'opening' | 'open' | 'dragging' | 'closing';

interface MoveSample {
  x: number;
  t: number;
}

interface GestureState {
  status: 'idle' | 'pending' | 'dragging' | 'rejected';
  mode: 'open' | 'close' | 'mid';
  startedOpen: boolean;
  pausedClose: boolean;
  startX: number;
  startY: number;
  lockX: number;
  lastX: number;
  width: number;
  baseTx: number;
  currentTx: number;
  progress: number;
  target: EventTarget | null;
  samples: MoveSample[];
}

export interface MobileDrawerProps {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  /** Container element where touch listeners attach (typically the mobile shell). Falls back to window. */
  containerRef?: RefObject<HTMLElement | null>;
  /** Whether swipe-right-to-open is allowed by current screen/overlay state. */
  canSwipeOpen: boolean;
  /** Whether swipe-left-to-close is allowed by current overlay state. Defaults to true. */
  canSwipeClose?: boolean;
  /** Accessible dialog label when open. */
  ariaLabel?: string;
  children: ReactNode;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function estimateDrawerWidth(): number {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 375;
  return Math.min(380, Math.round(vw * 0.86));
}

function readDrawerMetrics(
  drawerEl: HTMLDivElement | null,
  rootEl: HTMLDivElement | null,
): { width: number; left: number; hasLayout: boolean } {
  if (!drawerEl) {
    const w = estimateDrawerWidth();
    return { width: w, left: -w, hasLayout: false };
  }
  const rect = drawerEl.getBoundingClientRect();
  const rootLeft = rootEl ? rootEl.getBoundingClientRect().left : 0;
  if (rect.width > 0) {
    return { width: rect.width, left: rect.left - rootLeft, hasLayout: true };
  }
  return { width: estimateDrawerWidth(), left: rect.left - rootLeft, hasLayout: false };
}

function hasDomOverlay(selector: string): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector(selector));
}

function hasActiveTextSelection(): boolean {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false;
  const sel = window.getSelection();
  return Boolean(sel && sel.isCollapsed === false);
}

function hasHorizontalScrollableAncestor(
  target: EventTarget | null,
  boundary: HTMLElement | null,
  drawerEl: HTMLElement | null,
  dir: 'left' | 'right',
): boolean {
  let cur = target instanceof Element ? target : null;
  while (cur && cur !== boundary && cur !== drawerEl && cur !== document.body && cur !== document.documentElement) {
    if (cur instanceof HTMLElement && cur.scrollWidth > cur.clientWidth + 1) {
      const computed = typeof window !== 'undefined' ? window.getComputedStyle(cur).overflowX : '';
      const ox = computed && computed !== 'visible' ? computed : cur.style.overflowX;
      if (ox === 'auto' || ox === 'scroll' || ox === 'overlay') {
        if (dir === 'right' && cur.scrollLeft > 1) return true;
        if (dir === 'left' && cur.scrollLeft + cur.clientWidth < cur.scrollWidth - 1) return true;
      }
    }
    cur = cur.parentElement;
  }
  return false;
}

function computeVelocity(samples: MoveSample[], now: number): number {
  if (samples.length < 2) return 0;
  const last = samples[samples.length - 1]!;
  if (now - last.t > VELOCITY_WINDOW_MS) return 0;
  const cutoff = last.t - VELOCITY_WINDOW_MS;
  let first = samples[0]!;
  for (let i = samples.length - 2; i >= 0; i--) {
    if (samples[i]!.t >= cutoff) {
      first = samples[i]!;
    } else {
      break;
    }
  }
  const dt = last.t - first.t;
  if (dt <= 0) return 0;
  return (last.x - first.x) / dt;
}

function computeSettleDurationMs(remRatio: number, absVx: number): number {
  if (prefersReducedMotion()) return 0;
  const speedFactor = 1 - Math.min(0.4, absVx * 0.15);
  const raw = Math.round((MIN_SETTLE_MS + (MAX_SETTLE_MS - MIN_SETTLE_MS) * clamp(remRatio, 0, 1)) * speedFactor);
  return clamp(raw, MIN_SETTLE_MS, MAX_SETTLE_MS);
}

function applyDragVisuals(
  drawerEl: HTMLDivElement | null,
  scrimEl: HTMLDivElement | null,
  tx: number,
  progress: number,
): void {
  if (drawerEl) {
    drawerEl.style.transform = `translate3d(${Math.round(tx * 100) / 100}px, 0, 0)`;
  }
  if (scrimEl) {
    scrimEl.style.opacity = String(Math.round(clamp(progress, 0, 1) * 1000) / 1000);
  }
}

function idleGesture(): GestureState {
  return {
    status: 'idle',
    mode: 'open',
    startedOpen: false,
    pausedClose: false,
    startX: 0,
    startY: 0,
    lockX: 0,
    lastX: 0,
    width: estimateDrawerWidth(),
    baseTx: -estimateDrawerWidth(),
    currentTx: -estimateDrawerWidth(),
    progress: 0,
    target: null,
    samples: [],
  };
}

export function MobileDrawer({
  open,
  onOpen,
  onClose,
  containerRef,
  canSwipeOpen,
  canSwipeClose = true,
  ariaLabel,
  children,
}: MobileDrawerProps) {
  const [mounted, setMounted] = useState(open);
  const [phase, setPhase] = useState<DrawerPhase>(open ? 'open' : 'closed');
  const [prevOpen, setPrevOpen] = useState(open);

  const rootRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);

  const openRef = useRef(open);
  openRef.current = open;
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const canSwipeOpenRef = useRef(canSwipeOpen);
  canSwipeOpenRef.current = canSwipeOpen;
  const canSwipeCloseRef = useRef(canSwipeClose);
  canSwipeCloseRef.current = canSwipeClose;

  const openRafRef = useRef<number | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clickSuppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClickRef = useRef(false);
  const isSettlingRef = useRef(false);
  const closeDurationRef = useRef<number | null>(null);
  const gestureRef = useRef<GestureState>(idleGesture());

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      if (!mounted) {
        setMounted(true);
        setPhase(prefersReducedMotion() ? 'open' : 'opening');
      } else if (phase === 'closing' || phase === 'closed') {
        setPhase('open');
      }
    } else if (mounted) {
      if (prefersReducedMotion()) {
        setPhase('closed');
        setMounted(false);
      } else if (phase !== 'closing' && phase !== 'dragging') {
        setPhase('closing');
      }
    }
  }

  const phaseRef = useRef<DrawerPhase>(phase);
  phaseRef.current = phase;

  const clearOpenRaf = useCallback(() => {
    if (openRafRef.current !== null) {
      cancelAnimationFrame(openRafRef.current);
      openRafRef.current = null;
    }
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const clearSettleTimer = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }, []);

  const clearClickSuppression = useCallback(() => {
    suppressClickRef.current = false;
    if (clickSuppressTimerRef.current !== null) {
      clearTimeout(clickSuppressTimerRef.current);
      clickSuppressTimerRef.current = null;
    }
  }, []);

  const armClickSuppression = useCallback(() => {
    clearClickSuppression();
    suppressClickRef.current = true;
    clickSuppressTimerRef.current = setTimeout(() => {
      suppressClickRef.current = false;
      clickSuppressTimerRef.current = null;
    }, CLICK_SUPPRESS_MS);
  }, [clearClickSuppression]);

  const finishClose = useCallback(() => {
    clearCloseTimer();
    isSettlingRef.current = false;
    closeDurationRef.current = null;
    if (rootRef.current) {
      rootRef.current.style.removeProperty('--drawer-dur');
    }
    if (drawerRef.current) drawerRef.current.style.transform = '';
    if (scrimRef.current) scrimRef.current.style.opacity = '';
    phaseRef.current = 'closed';
    setPhase('closed');
    setMounted(false);
  }, [clearCloseTimer]);

  const scheduleCloseCleanup = useCallback(
    (ms: number) => {
      clearCloseTimer();
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        if (phaseRef.current === 'closing') {
          finishClose();
        }
      }, ms);
    },
    [clearCloseTimer, finishClose],
  );

  // Clean up all timers/rAFs on unmount.
  useEffect(
    () => () => {
      clearOpenRaf();
      clearCloseTimer();
      clearSettleTimer();
      clearClickSuppression();
    },
    [clearOpenRaf, clearCloseTimer, clearSettleTimer, clearClickSuppression],
  );

  // Sync newly mounted drawer DOM with active drag state before first paint.
  useLayoutEffect(() => {
    if (!mounted) return;
    const g = gestureRef.current;
    if (g.status === 'dragging' && phaseRef.current === 'dragging') {
      const { width, hasLayout } = readDrawerMetrics(drawerRef.current, rootRef.current);
      if (hasLayout && width !== g.width && g.mode === 'open') {
        g.width = width;
        g.baseTx = -width;
        g.currentTx = clamp(g.baseTx + (g.lastX - g.lockX), -width, 0);
        g.progress = clamp((width + g.currentTx) / width, 0, 1);
      }
      applyDragVisuals(drawerRef.current, scrimRef.current, g.currentTx, g.progress);
    }
  }, [mounted, phase]);

  // Drive programmatic opening animation (mount at -100% -> next frame slide to 0) and closing fallback cleanup.
  useEffect(() => {
    if (phase === 'opening') {
      clearCloseTimer();
      if (rootRef.current) {
        rootRef.current.style.removeProperty('--drawer-dur');
      }
      if (prefersReducedMotion()) {
        phaseRef.current = 'open';
        setPhase('open');
        return;
      }
      isSettlingRef.current = true;
      openRafRef.current = requestAnimationFrame(() => {
        openRafRef.current = null;
        if (phaseRef.current !== 'opening') return;
        // Ensure browser commits initial translate3d(-100%, 0, 0) before adding .is-open.
        void drawerRef.current?.getBoundingClientRect();
        phaseRef.current = 'open';
        setPhase('open');
        clearSettleTimer();
        settleTimerRef.current = setTimeout(() => {
          settleTimerRef.current = null;
          isSettlingRef.current = false;
        }, DEFAULT_DURATION_MS + CLOSE_FALLBACK_EXTRA_MS);
      });
      return () => {
        clearOpenRaf();
      };
    }

    if (phase === 'closing') {
      clearOpenRaf();
      clearSettleTimer();
      isSettlingRef.current = false;
      if (
        typeof document !== 'undefined' &&
        document.activeElement instanceof HTMLElement &&
        rootRef.current?.contains(document.activeElement)
      ) {
        document.activeElement.blur();
      }
      const customDur = closeDurationRef.current;
      closeDurationRef.current = null;
      if (customDur === null && rootRef.current) {
        rootRef.current.style.removeProperty('--drawer-dur');
      }
      if (prefersReducedMotion()) {
        finishClose();
        return;
      }
      const fallbackMs = customDur !== null ? customDur + CLOSE_FALLBACK_EXTRA_MS : CLOSE_FALLBACK_MS;
      scheduleCloseCleanup(fallbackMs);
      return () => {
        clearCloseTimer();
      };
    }

    if (phase === 'open') {
      clearOpenRaf();
      clearCloseTimer();
    }
  }, [phase, clearOpenRaf, clearCloseTimer, clearSettleTimer, finishClose, scheduleCloseCleanup]);

  // Escape closes drawer when no higher overlay is above it.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== 'Escape' || isImeEvent(e)) return;
      if (hasDomOverlay(CLOSE_BLOCK_SELECTOR)) return;
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  // Native 1:1 finger-tracking touch gesture handling.
  useEffect(() => {
    const containerEl = containerRef?.current ?? null;
    const eventTarget: EventTarget = containerEl ?? window;

    const settleDrag = (shouldOpen: boolean, progress: number, absVx: number) => {
      const rootEl = rootRef.current;
      const drawerEl = drawerRef.current;
      const scrimEl = scrimRef.current;
      const remRatio = shouldOpen ? 1 - progress : progress;
      const dur = computeSettleDurationMs(remRatio, absVx);

      if (dur === 0 || (!shouldOpen && progress <= 0.001)) {
        clearSettleTimer();
        isSettlingRef.current = false;
        if (rootEl) {
          rootEl.style.removeProperty('--drawer-dur');
          rootEl.classList.remove('is-dragging', 'is-closing');
        }
        if (drawerEl) drawerEl.style.transform = '';
        if (scrimEl) scrimEl.style.opacity = '';
        if (shouldOpen) {
          if (rootEl) rootEl.classList.add('is-open');
          phaseRef.current = 'open';
          setPhase('open');
          if (!openRef.current) onOpenRef.current();
        } else {
          phaseRef.current = 'closed';
          setPhase('closed');
          setMounted(false);
          if (openRef.current) onCloseRef.current();
        }
        return;
      }

      if (rootEl && drawerEl && scrimEl) {
        rootEl.style.setProperty('--drawer-dur', `${dur}ms`);
        rootEl.classList.remove('is-dragging');
        // Force synchronous reflow between removing .is-dragging and clearing inline transform
        // so WebKit / iOS WKWebView animates from the exact release pixel without snapping.
        void drawerEl.getBoundingClientRect();
        if (shouldOpen) {
          rootEl.classList.remove('is-closing');
          rootEl.classList.add('is-open');
        } else {
          rootEl.classList.remove('is-open');
          rootEl.classList.add('is-closing');
        }
        drawerEl.style.transform = '';
        scrimEl.style.opacity = '';
      }

      if (shouldOpen) {
        isSettlingRef.current = true;
        clearSettleTimer();
        settleTimerRef.current = setTimeout(() => {
          settleTimerRef.current = null;
          isSettlingRef.current = false;
          rootRef.current?.style.removeProperty('--drawer-dur');
        }, dur + CLOSE_FALLBACK_EXTRA_MS);
        phaseRef.current = 'open';
        setPhase('open');
        if (!openRef.current) onOpenRef.current();
      } else {
        isSettlingRef.current = false;
        closeDurationRef.current = dur;
        phaseRef.current = 'closing';
        setPhase('closing');
        if (openRef.current) onCloseRef.current();
      }
    };

    const resumePausedCloseIfNeeded = (g: GestureState) => {
      if (g.pausedClose && phaseRef.current === 'closing') {
        g.pausedClose = false;
        scheduleCloseCleanup(CLOSE_FALLBACK_MS);
      }
    };

    const cancelActiveGesture = () => {
      const g = gestureRef.current;
      if (g.status === 'dragging') {
        const revertOpen = g.startedOpen;
        const progress = g.progress;
        gestureRef.current = idleGesture();
        armClickSuppression();
        settleDrag(revertOpen, progress, 0);
        return;
      }
      resumePausedCloseIfNeeded(g);
      gestureRef.current = idleGesture();
    };

    const onTouchStart = (e: TouchEvent) => {
      clearClickSuppression();
      if (e.touches.length !== 1) {
        cancelActiveGesture();
        return;
      }

      const touch = e.touches[0]!;
      const targetEl = e.target instanceof Element ? e.target : null;
      if (targetEl?.closest(NO_SWIPE_SELECTOR)) {
        gestureRef.current = idleGesture();
        return;
      }
      if (hasActiveTextSelection()) {
        gestureRef.current = idleGesture();
        return;
      }

      const curPhase = phaseRef.current;
      const isOpenState = openRef.current;

      if (curPhase === 'closing') {
        if (!canSwipeOpenRef.current || hasDomOverlay(OPEN_BLOCK_SELECTOR) || targetEl?.closest('.k-composer')) {
          gestureRef.current = idleGesture();
          return;
        }
        clearCloseTimer();
        gestureRef.current = {
          ...idleGesture(),
          status: 'pending',
          mode: 'mid',
          startedOpen: false,
          pausedClose: true,
          startX: touch.clientX,
          startY: touch.clientY,
          lastX: touch.clientX,
          target: e.target,
        };
        return;
      }

      if (isOpenState) {
        if (!canSwipeCloseRef.current || hasDomOverlay(CLOSE_BLOCK_SELECTOR)) {
          gestureRef.current = idleGesture();
          return;
        }
        const midOpen = curPhase === 'opening' || isSettlingRef.current;
        gestureRef.current = {
          ...idleGesture(),
          status: 'pending',
          mode: midOpen ? 'mid' : 'close',
          startedOpen: true,
          pausedClose: false,
          startX: touch.clientX,
          startY: touch.clientY,
          lastX: touch.clientX,
          target: e.target,
        };
        return;
      }

      // Closed state: swipe right to open.
      if (!canSwipeOpenRef.current || hasDomOverlay(OPEN_BLOCK_SELECTOR) || targetEl?.closest('.k-composer')) {
        gestureRef.current = idleGesture();
        return;
      }
      gestureRef.current = {
        ...idleGesture(),
        status: 'pending',
        mode: 'open',
        startedOpen: false,
        pausedClose: false,
        startX: touch.clientX,
        startY: touch.clientY,
        lastX: touch.clientX,
        target: e.target,
      };
    };

    const onTouchMove = (e: TouchEvent) => {
      const g = gestureRef.current;
      if (g.status === 'idle' || g.status === 'rejected') return;

      if (e.touches.length !== 1) {
        cancelActiveGesture();
        return;
      }

      const touch = e.touches[0]!;
      const clientX = touch.clientX;
      const clientY = touch.clientY;
      const now = performance.now();

      if (g.status === 'pending') {
        const dx = clientX - g.startX;
        const dy = clientY - g.startY;
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);

        if (absDx < LOCK_SLOP_PX && absDy < LOCK_SLOP_PX) return;

        // Vertical scroll wins: reject for the rest of this touch.
        if (absDy >= LOCK_SLOP_PX && absDy >= absDx) {
          g.status = 'rejected';
          resumePausedCloseIfNeeded(g);
          return;
        }

        const dirMatches = g.mode === 'mid' ? true : g.mode === 'open' ? dx > 0 : dx < 0;
        if (!dirMatches || absDx <= absDy * HORIZ_RATIO) {
          g.status = 'rejected';
          resumePausedCloseIfNeeded(g);
          return;
        }

        const dir: 'left' | 'right' = dx > 0 ? 'right' : 'left';
        if (hasHorizontalScrollableAncestor(g.target, containerEl, drawerRef.current, dir)) {
          g.status = 'rejected';
          resumePausedCloseIfNeeded(g);
          return;
        }

        // Lock horizontal drag at current finger position with zero jump.
        clearOpenRaf();
        clearCloseTimer();
        clearSettleTimer();
        isSettlingRef.current = false;
        g.pausedClose = false;

        const { width, left, hasLayout } = readDrawerMetrics(drawerRef.current, rootRef.current);
        let baseTx: number;
        if (g.mode === 'open') {
          baseTx = -width;
        } else if (g.mode === 'close') {
          baseTx = hasLayout ? clamp(left, -width, 0) : 0;
        } else {
          // Mid-open or mid-close grab: continue from exact live pixel position.
          baseTx = hasLayout || left < 0 ? clamp(left, -width, 0) : g.startedOpen ? 0 : -width;
        }

        g.status = 'dragging';
        g.lockX = clientX;
        g.lastX = clientX;
        g.width = width;
        g.baseTx = baseTx;
        g.currentTx = baseTx;
        g.progress = clamp((width + baseTx) / width, 0, 1);
        g.samples = [{ x: clientX, t: now }];

        if (e.cancelable) e.preventDefault();

        if (rootRef.current && drawerRef.current && scrimRef.current) {
          rootRef.current.style.removeProperty('--drawer-dur');
          rootRef.current.classList.remove('is-open', 'is-closing');
          rootRef.current.classList.add('is-dragging');
          applyDragVisuals(drawerRef.current, scrimRef.current, baseTx, g.progress);
        }
        phaseRef.current = 'dragging';
        setMounted(true);
        setPhase('dragging');
        return;
      }

      // Active 1:1 finger tracking.
      if (e.cancelable) e.preventDefault();
      const tx = clamp(g.baseTx + (clientX - g.lockX), -g.width, 0);
      const progress = clamp((g.width + tx) / g.width, 0, 1);
      g.lastX = clientX;
      g.currentTx = tx;
      g.progress = progress;
      g.samples.push({ x: clientX, t: now });
      const pruneBefore = now - VELOCITY_WINDOW_MS * 2;
      while (g.samples.length > 2 && g.samples[0]!.t < pruneBefore) {
        g.samples.shift();
      }
      applyDragVisuals(drawerRef.current, scrimRef.current, tx, progress);
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length > 0) return;
      const g = gestureRef.current;
      if (g.status !== 'dragging') {
        resumePausedCloseIfNeeded(g);
        gestureRef.current = idleGesture();
        return;
      }

      const now = performance.now();
      const endTouch = e.changedTouches[0];
      if (endTouch) {
        const endX = endTouch.clientX;
        const tx = clamp(g.baseTx + (endX - g.lockX), -g.width, 0);
        g.currentTx = tx;
        g.progress = clamp((g.width + tx) / g.width, 0, 1);
        const last = g.samples[g.samples.length - 1];
        if (!last || (endX !== last.x && now >= last.t)) {
          g.samples.push({ x: endX, t: now });
        }
      }

      const vx = computeVelocity(g.samples, now);
      const progress = g.progress;
      let shouldOpen: boolean;
      if (vx > VELOCITY_THRESHOLD) {
        shouldOpen = true;
      } else if (vx < -VELOCITY_THRESHOLD) {
        shouldOpen = false;
      } else if (g.startedOpen) {
        shouldOpen = progress > STAY_OPEN_PROGRESS_THRESHOLD;
      } else {
        shouldOpen = progress >= OPEN_PROGRESS_THRESHOLD;
      }

      gestureRef.current = idleGesture();
      armClickSuppression();
      settleDrag(shouldOpen, progress, Math.abs(vx));
    };

    const onTouchCancel = () => {
      cancelActiveGesture();
    };

    const onClickCapture = (e: MouseEvent) => {
      if (!suppressClickRef.current) return;
      clearClickSuppression();
      e.preventDefault();
      e.stopPropagation();
    };

    eventTarget.addEventListener('touchstart', onTouchStart as EventListener, { passive: true });
    eventTarget.addEventListener('touchmove', onTouchMove as EventListener, { passive: false });
    eventTarget.addEventListener('touchend', onTouchEnd as EventListener, { passive: true });
    eventTarget.addEventListener('touchcancel', onTouchCancel as EventListener, { passive: true });
    eventTarget.addEventListener('click', onClickCapture as EventListener, true);
    eventTarget.addEventListener('pointerdown', clearClickSuppression as EventListener, true);

    return () => {
      eventTarget.removeEventListener('touchstart', onTouchStart as EventListener);
      eventTarget.removeEventListener('touchmove', onTouchMove as EventListener);
      eventTarget.removeEventListener('touchend', onTouchEnd as EventListener);
      eventTarget.removeEventListener('touchcancel', onTouchCancel as EventListener);
      eventTarget.removeEventListener('click', onClickCapture as EventListener, true);
      eventTarget.removeEventListener('pointerdown', clearClickSuppression as EventListener, true);
    };
  }, [
    containerRef,
    armClickSuppression,
    clearClickSuppression,
    clearCloseTimer,
    clearOpenRaf,
    clearSettleTimer,
    scheduleCloseCleanup,
  ]);

  if (!mounted) return null;

  const isClosing = phase === 'closing';
  const isDragging = phase === 'dragging';
  const isDialogOpen = open && !isClosing;

  const rootClass = [
    'k-drawer-root',
    phase === 'open' ? 'is-open' : '',
    isClosing ? 'is-closing' : '',
    isDragging ? 'is-dragging' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={rootRef}
      className={rootClass}
      aria-hidden={isClosing ? 'true' : undefined}
      inert={isClosing || undefined}
    >
      <div
        ref={scrimRef}
        className="k-scrim"
        onClick={() => {
          if (isClosing || isDragging) return;
          onCloseRef.current();
        }}
      />
      <div
        ref={drawerRef}
        className="k-drawer"
        role={isDialogOpen ? 'dialog' : undefined}
        aria-modal={isDialogOpen ? 'true' : undefined}
        aria-label={isDialogOpen ? ariaLabel : undefined}
        onTransitionEnd={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.propertyName && e.propertyName !== 'transform') return;
          if (phaseRef.current === 'closing') {
            finishClose();
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}
