import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
} from 'react';

export interface CgZoomState {
  scale: number;
  tx: number;
  ty: number;
}

export interface UseCgZoomOptions {
  containerRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  active: boolean;
  resetKey: string | null;
  onEnterFullscreen: () => void;
  onSingleTapExit: () => void;
}

const MIN_CG_SCALE = 1;
const MAX_CG_SCALE = 5;
const DOUBLE_TAP_SCALE = 2.5;
const DOUBLE_TAP_MAX_MS = 280;
const DOUBLE_TAP_MAX_DIST = 36;
const PAN_SLOP_PX = 8;
const ZERO_ZOOM: CgZoomState = { scale: 1, tx: 0, ty: 0 };

function clampScale(v: number): number {
  return Math.min(MAX_CG_SCALE, Math.max(MIN_CG_SCALE, v));
}

function isControlTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && typeof el.closest === 'function' && !!el.closest('button, .gg-top, .gg-bottom, .gg-cg-reset');
}

/**
 * Pinch-to-zoom, single-finger/pointer pan, double-tap zoom, and wheel/trackpad zoom for Pure-CG
 * fullscreen mode in `GalgameStage`. Also supports starting a two-finger pinch directly on `.gg-cg-wrap`
 * to enter Pure-CG fullscreen seamlessly while preventing native mobile browser viewport zoom.
 */
export function useCgZoom({
  containerRef,
  enabled,
  active,
  resetKey,
  onEnterFullscreen,
  onSingleTapExit,
}: UseCgZoomOptions) {
  const [zoom, setZoom] = useState<CgZoomState>(ZERO_ZOOM);
  const [animating, setAnimating] = useState(false);

  const zoomRef = useRef<CgZoomState>(ZERO_ZOOM);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const activeRef = useRef(active);
  activeRef.current = active;
  const onEnterFullscreenRef = useRef(onEnterFullscreen);
  onEnterFullscreenRef.current = onEnterFullscreen;
  const onSingleTapExitRef = useRef(onSingleTapExit);
  onSingleTapExitRef.current = onSingleTapExit;

  const wasActiveRef = useRef(active);
  const prevResetKeyRef = useRef(resetKey);
  const lastTouchTimeRef = useRef(0);
  const suppressClickUntilRef = useRef(0);
  const lastTapRef = useRef<{ time: number; x: number; y: number }>({ time: 0, x: 0, y: 0 });
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const touchGestureRef = useRef<{
    mode: 'none' | 'single' | 'pinch';
    moved: boolean;
    hadPinch: boolean;
    startedOnControl: boolean;
    startScale: number;
    startX: number;
    startY: number;
    baseTx: number;
    baseTy: number;
    pinchDist: number;
    pinchMidX: number;
    pinchMidY: number;
    pinchScale: number;
    pinchTx: number;
    pinchTy: number;
  }>({
    mode: 'none',
    moved: false,
    hadPinch: false,
    startedOnControl: false,
    startScale: 1,
    startX: 0,
    startY: 0,
    baseTx: 0,
    baseTy: 0,
    pinchDist: 1,
    pinchMidX: 0,
    pinchMidY: 0,
    pinchScale: 1,
    pinchTx: 0,
    pinchTy: 0,
  });

  const dragRef = useRef<{
    active: boolean;
    source: 'pointer' | 'mouse' | null;
    pointerId: number | null;
    moved: boolean;
    startX: number;
    startY: number;
    baseTx: number;
    baseTy: number;
  }>({
    active: false,
    source: null,
    pointerId: null,
    moved: false,
    startX: 0,
    startY: 0,
    baseTx: 0,
    baseTy: 0,
  });

  const clearSingleTapTimer = useCallback(() => {
    if (singleTapTimerRef.current) {
      clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
  }, []);

  const applyZoom = useCallback((next: CgZoomState, animate: boolean) => {
    zoomRef.current = next;
    setAnimating(animate);
    setZoom(next);
  }, []);

  const resetZoom = useCallback(
    (animate = false) => {
      clearSingleTapTimer();
      applyZoom(ZERO_ZOOM, animate);
    },
    [applyZoom, clearSingleTapTimer],
  );

  // Reset zoom when leaving Pure-CG or when the underlying CG changes.
  useEffect(() => {
    const exitedFullscreen = !active && wasActiveRef.current;
    const keyChanged = resetKey !== prevResetKeyRef.current;
    wasActiveRef.current = active;
    prevResetKeyRef.current = resetKey;
    if (exitedFullscreen || keyChanged || !enabled) {
      clearSingleTapTimer();
      lastTapRef.current = { time: 0, x: 0, y: 0 };
      touchGestureRef.current.mode = 'none';
      touchGestureRef.current.hadPinch = false;
      touchGestureRef.current.moved = false;
      dragRef.current.active = false;
      dragRef.current.source = null;
      dragRef.current.pointerId = null;
      if (zoomRef.current.scale !== 1 || zoomRef.current.tx !== 0 || zoomRef.current.ty !== 0) {
        applyZoom(ZERO_ZOOM, false);
      }
    }
  }, [active, enabled, resetKey, applyZoom, clearSingleTapTimer]);

  useEffect(() => () => clearSingleTapTimer(), [clearSingleTapTimer]);

  const getViewport = useCallback(() => {
    const rect = containerRef.current?.getBoundingClientRect();
    const vw = rect && rect.width > 0 ? rect.width : typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 400;
    const vh = rect && rect.height > 0 ? rect.height : typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
    const cx = rect && rect.width > 0 ? rect.left + rect.width / 2 : vw / 2;
    const cy = rect && rect.height > 0 ? rect.top + rect.height / 2 : vh / 2;
    return { vw, vh, cx, cy };
  }, [containerRef]);

  const clampPan = useCallback(
    (tx: number, ty: number, scale: number) => {
      if (scale <= 1.01) return { tx: 0, ty: 0 };
      const { vw, vh } = getViewport();
      let paintedW = vw;
      let paintedH = vh;
      const imgs = containerRef.current?.querySelectorAll<HTMLImageElement>('img.gg-cg');
      const topImg = imgs && imgs.length ? imgs[imgs.length - 1] : null;
      if (topImg && topImg.naturalWidth > 0 && topImg.naturalHeight > 0) {
        const contained =
          topImg.classList.contains('is-landscape') ||
          topImg.classList.contains('is-square') ||
          vw >= vh;
        if (contained) {
          const imgAspect = topImg.naturalWidth / topImg.naturalHeight;
          const boxAspect = vw / vh;
          if (imgAspect > boxAspect) {
            paintedW = vw;
            paintedH = vw / imgAspect;
          } else {
            paintedH = vh;
            paintedW = vh * imgAspect;
          }
        }
      }
      const maxX = Math.max(0, (paintedW * scale - vw) / 2) + 24;
      const maxY = Math.max(0, (paintedH * scale - vh) / 2) + 24;
      return {
        tx: Math.min(maxX, Math.max(-maxX, tx)),
        ty: Math.min(maxY, Math.max(-maxY, ty)),
      };
    },
    [containerRef, getViewport],
  );

  const zoomAtPoint = useCallback(
    (targetScale: number, clientX: number, clientY: number, animate: boolean) => {
      const nextScale = clampScale(targetScale);
      if (nextScale <= 1.01) {
        applyZoom(ZERO_ZOOM, animate);
        return;
      }
      const { cx, cy } = getViewport();
      const cur = zoomRef.current;
      const ox = clientX - cx;
      const oy = clientY - cy;
      const ratio = nextScale / cur.scale;
      const rawTx = ox - (ox - cur.tx) * ratio;
      const rawTy = oy - (oy - cur.ty) * ratio;
      const { tx, ty } = clampPan(rawTx, rawTy, nextScale);
      applyZoom({ scale: nextScale, tx, ty }, animate);
    },
    [applyZoom, clampPan, getViewport],
  );

  // Non-passive wheel/trackpad pinch, two-finger touchmove, and Safari gesture listeners so mobile
  // browsers/PWAs never hijack pinch-to-zoom or scroll the page while zooming the CG.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!enabledRef.current || !activeRef.current) return;
      if (isControlTarget(e.target)) return;
      e.preventDefault();
      clearSingleTapTimer();
      const factor = e.ctrlKey
        ? Math.min(1.5, Math.max(0.65, Math.exp(-e.deltaY * 0.01)))
        : e.deltaY < 0
          ? 1.18
          : 1 / 1.18;
      zoomAtPoint(clampScale(zoomRef.current.scale * factor), e.clientX, e.clientY, false);
    };
    const onTouchMoveNative = (e: TouchEvent) => {
      if (!enabledRef.current) return;
      if (isControlTarget(e.target)) return;
      if (e.touches.length >= 2 || (activeRef.current && zoomRef.current.scale > 1.02)) {
        e.preventDefault();
      }
    };
    const onGesture = (e: Event) => {
      if (!enabledRef.current) return;
      e.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('touchmove', onTouchMoveNative, { passive: false });
    el.addEventListener('gesturestart', onGesture, { passive: false });
    el.addEventListener('gesturechange', onGesture, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchmove', onTouchMoveNative);
      el.removeEventListener('gesturestart', onGesture);
      el.removeEventListener('gesturechange', onGesture);
    };
  }, [containerRef, clearSingleTapTimer, zoomAtPoint]);

  const seedPinch = (t0: { clientX: number; clientY: number }, t1: { clientX: number; clientY: number }) => {
    const g = touchGestureRef.current;
    g.mode = 'pinch';
    g.hadPinch = true;
    g.moved = true;
    g.pinchDist = Math.max(1, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
    g.pinchMidX = (t0.clientX + t1.clientX) / 2;
    g.pinchMidY = (t0.clientY + t1.clientY) / 2;
    g.pinchScale = zoomRef.current.scale;
    g.pinchTx = zoomRef.current.tx;
    g.pinchTy = zoomRef.current.ty;
  };

  const onTouchStart = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (!enabledRef.current) return;
    lastTouchTimeRef.current = Date.now();
    const g = touchGestureRef.current;
    if (isControlTarget(e.target)) {
      g.startedOnControl = true;
      return;
    }
    g.startedOnControl = false;

    if (e.touches.length >= 2) {
      clearSingleTapTimer();
      if (!activeRef.current) onEnterFullscreenRef.current();
      seedPinch(e.touches[0]!, e.touches[1]!);
    } else if (e.touches.length === 1) {
      if (!activeRef.current) {
        g.mode = 'none';
        g.moved = false;
        g.hadPinch = false;
        return;
      }
      const t0 = e.touches[0]!;
      g.mode = 'single';
      g.moved = false;
      g.hadPinch = false;
      g.startScale = zoomRef.current.scale;
      g.startX = t0.clientX;
      g.startY = t0.clientY;
      g.baseTx = zoomRef.current.tx;
      g.baseTy = zoomRef.current.ty;
    }
  };

  const onTouchMove = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (!enabledRef.current) return;
    lastTouchTimeRef.current = Date.now();
    const g = touchGestureRef.current;
    if (g.startedOnControl) return;

    if (e.touches.length >= 2) {
      clearSingleTapTimer();
      if (!activeRef.current) onEnterFullscreenRef.current();
      const t0 = e.touches[0]!;
      const t1 = e.touches[1]!;
      if (g.mode !== 'pinch') {
        seedPinch(t0, t1);
        return;
      }
      g.moved = true;
      g.hadPinch = true;
      const dist = Math.max(1, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
      const midX = (t0.clientX + t1.clientX) / 2;
      const midY = (t0.clientY + t1.clientY) / 2;
      const nextScale = clampScale(g.pinchScale * (dist / g.pinchDist));
      if (nextScale <= 1.01) {
        applyZoom(ZERO_ZOOM, false);
        return;
      }
      const { cx, cy } = getViewport();
      const ox0 = g.pinchMidX - cx;
      const oy0 = g.pinchMidY - cy;
      const ox1 = midX - cx;
      const oy1 = midY - cy;
      const ratio = nextScale / g.pinchScale;
      const rawTx = ox1 - (ox0 - g.pinchTx) * ratio;
      const rawTy = oy1 - (oy0 - g.pinchTy) * ratio;
      const { tx, ty } = clampPan(rawTx, rawTy, nextScale);
      applyZoom({ scale: nextScale, tx, ty }, false);
    } else if (e.touches.length === 1 && g.mode === 'single') {
      const t0 = e.touches[0]!;
      const dx = t0.clientX - g.startX;
      const dy = t0.clientY - g.startY;
      if (Math.hypot(dx, dy) > PAN_SLOP_PX) {
        g.moved = true;
        clearSingleTapTimer();
      }
      if (zoomRef.current.scale > 1.02) {
        const { tx, ty } = clampPan(g.baseTx + dx, g.baseTy + dy, zoomRef.current.scale);
        applyZoom({ scale: zoomRef.current.scale, tx, ty }, false);
      }
    }
  };

  const onTouchEnd = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (!enabledRef.current) return;
    const now = Date.now();
    lastTouchTimeRef.current = now;
    const g = touchGestureRef.current;
    if (g.startedOnControl) {
      if (e.touches.length === 0) g.startedOnControl = false;
      return;
    }

    if (e.touches.length >= 2) {
      seedPinch(e.touches[0]!, e.touches[1]!);
      return;
    }
    if (e.touches.length === 1) {
      if (g.mode === 'pinch') {
        const rem = e.touches[0]!;
        g.mode = 'single';
        g.hadPinch = true;
        g.moved = true;
        g.startX = rem.clientX;
        g.startY = rem.clientY;
        g.baseTx = zoomRef.current.tx;
        g.baseTy = zoomRef.current.ty;
      }
      return;
    }

    const prevMode = g.mode;
    g.mode = 'none';
    if (g.hadPinch || g.moved) {
      suppressClickUntilRef.current = now + 450;
      g.hadPinch = false;
      g.moved = false;
      if (zoomRef.current.scale <= 1.02) {
        applyZoom(ZERO_ZOOM, true);
      }
      return;
    }

    // Outside Pure-CG, let the standard click handler enter Pure-CG immediately.
    if (prevMode !== 'single' || !activeRef.current) return;

    const p = e.changedTouches[0];
    const x = p?.clientX ?? g.startX;
    const y = p?.clientY ?? g.startY;
    suppressClickUntilRef.current = now + 450;
    if (e.cancelable) e.preventDefault();

    const dt = now - lastTapRef.current.time;
    const tapDist = Math.hypot(x - lastTapRef.current.x, y - lastTapRef.current.y);
    if (lastTapRef.current.time > 0 && dt >= 0 && dt <= DOUBLE_TAP_MAX_MS && tapDist < DOUBLE_TAP_MAX_DIST) {
      clearSingleTapTimer();
      lastTapRef.current = { time: 0, x: 0, y: 0 };
      if (zoomRef.current.scale > 1.05) {
        applyZoom(ZERO_ZOOM, true);
      } else {
        zoomAtPoint(DOUBLE_TAP_SCALE, x, y, true);
      }
      return;
    }

    lastTapRef.current = { time: now, x, y };
    if (zoomRef.current.scale <= 1.02 && g.startScale <= 1.02) {
      clearSingleTapTimer();
      singleTapTimerRef.current = setTimeout(() => {
        singleTapTimerRef.current = null;
        if (activeRef.current && zoomRef.current.scale <= 1.02) {
          onSingleTapExitRef.current();
        }
      }, DOUBLE_TAP_MAX_MS);
    }
  };

  const onTouchCancel = () => {
    const g = touchGestureRef.current;
    g.mode = 'none';
    g.startedOnControl = false;
    g.hadPinch = false;
    g.moved = false;
    suppressClickUntilRef.current = Date.now() + 350;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') return;
    if (!enabledRef.current || !activeRef.current) return;
    if (isControlTarget(e.target)) return;
    if (zoomRef.current.scale <= 1.02) return;
    dragRef.current = {
      active: true,
      source: 'pointer',
      pointerId: e.pointerId,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      baseTx: zoomRef.current.tx,
      baseTy: zoomRef.current.ty,
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active || d.source !== 'pointer' || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (Math.hypot(dx, dy) > PAN_SLOP_PX) d.moved = true;
    if (zoomRef.current.scale > 1.02) {
      const { tx, ty } = clampPan(d.baseTx + dx, d.baseTy + dy, zoomRef.current.scale);
      applyZoom({ scale: zoomRef.current.scale, tx, ty }, false);
    }
  };

  const onPointerUpOrCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active || d.source !== 'pointer' || d.pointerId !== e.pointerId) return;
    if (d.moved) suppressClickUntilRef.current = Date.now() + 350;
    dragRef.current.active = false;
    dragRef.current.source = null;
    dragRef.current.pointerId = null;
  };

  const onMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (Date.now() - lastTouchTimeRef.current < 500) return;
    if (dragRef.current.active) return;
    if (!enabledRef.current || !activeRef.current) return;
    if (isControlTarget(e.target)) return;
    if (zoomRef.current.scale <= 1.02) return;
    dragRef.current = {
      active: true,
      source: 'mouse',
      pointerId: null,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      baseTx: zoomRef.current.tx,
      baseTy: zoomRef.current.ty,
    };
  };

  const onMouseMove = (e: ReactMouseEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active || d.source !== 'mouse') return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (Math.hypot(dx, dy) > PAN_SLOP_PX) d.moved = true;
    if (zoomRef.current.scale > 1.02) {
      const { tx, ty } = clampPan(d.baseTx + dx, d.baseTy + dy, zoomRef.current.scale);
      applyZoom({ scale: zoomRef.current.scale, tx, ty }, false);
    }
  };

  const onMouseUp = () => {
    const d = dragRef.current;
    if (!d.active || d.source !== 'mouse') return;
    if (d.moved) suppressClickUntilRef.current = Date.now() + 350;
    dragRef.current.active = false;
    dragRef.current.source = null;
  };

  const onDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!enabledRef.current || !activeRef.current) return;
    if (isControlTarget(e.target)) return;
    if (Date.now() - lastTouchTimeRef.current < 500) return;
    clearSingleTapTimer();
    if (zoomRef.current.scale > 1.05) {
      applyZoom(ZERO_ZOOM, true);
    } else {
      zoomAtPoint(DOUBLE_TAP_SCALE, e.clientX, e.clientY, true);
    }
  };

  const shouldSuppressClick = useCallback(() => Date.now() < suppressClickUntilRef.current, []);

  return {
    zoom,
    isZoomed: zoom.scale > 1.05,
    animating,
    resetZoom,
    shouldSuppressClick,
    handlers: {
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onTouchCancel,
      onPointerDown,
      onPointerMove,
      onPointerUp: onPointerUpOrCancel,
      onPointerCancel: onPointerUpOrCancel,
      onMouseDown,
      onMouseMove,
      onMouseUp,
      onDoubleClick,
    },
  };
}
