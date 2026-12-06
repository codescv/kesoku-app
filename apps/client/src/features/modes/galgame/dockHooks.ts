import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DependencyList, type RefObject } from 'react';

/** Distance from the end (px) within which the dialogue body counts as "at the end" and keeps following while streaming. */
export const FOLLOW_SLACK = 24;

function distanceToEnd(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

/**
 * Scroll rules of the dock's story body:
 * 1. While following the active streaming tail page (or expanded full-scene stream): `follow` starts true on
 *    the first text (or when flipping onto the tail page), pins to the end on every stream update and on
 *    `ResizeObserver` layout changes, and only turns false on an explicit user scroll up.
 * 2. When settled, on an earlier page during streaming, or switching turns/pages: reset cleanly to `scrollTop = 0`
 *    so each Galgame page starts at the top with unclipped first-line furigana.
 */
export function useDockScroll(
  ref: RefObject<HTMLElement | null>,
  o: { streamText: string; turnKey?: string; pageKey?: string; active?: boolean; followStream?: boolean },
): void {
  const follow = useRef(false);
  const streamStarted = useRef(false);
  const lastTop = useRef(0);
  const prevPageKey = useRef(o.pageKey);
  const prevTurnKey = useRef(o.turnKey);
  const followEnabled = !!o.streamText && o.followStream !== false;
  const active = o.active !== false;
  const pin = useCallback((el: HTMLElement) => {
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  }, []);

  // Track user scroll position while following the live tail so scrolling up pauses auto-follow.
  useEffect(() => {
    const el = ref.current;
    if (!el || !active) return;
    const onScroll = () => {
      const top = el.scrollTop;
      if (distanceToEnd(el) <= FOLLOW_SLACK) follow.current = true;
      else if (top < lastTop.current - 1) follow.current = false;
      lastTop.current = top;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [ref, active]);

  // Pin to end on every stream delta while following; reset cleanly to top when not following.
  useLayoutEffect(() => {
    if (!active) return;
    const pageChanged = prevPageKey.current !== o.pageKey || prevTurnKey.current !== o.turnKey;
    prevPageKey.current = o.pageKey;
    prevTurnKey.current = o.turnKey;
    if (!followEnabled) {
      streamStarted.current = false;
      follow.current = false;
      const el = ref.current;
      if (el) el.scrollTop = 0;
      lastTop.current = 0;
      return;
    }
    if (!streamStarted.current || pageChanged) {
      streamStarted.current = true;
      follow.current = true;
    }
    const el = ref.current;
    if (el && follow.current) pin(el);
  }, [o.streamText, o.turnKey, o.pageKey, followEnabled, active, ref, pin]);

  // Re-pin on layout changes while streaming & following.
  useEffect(() => {
    const el = ref.current;
    if (!el || !active || !followEnabled || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (follow.current) pin(el);
    });
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    return () => ro.disconnect();
  }, [ref, active, followEnabled, o.turnKey, o.pageKey, o.streamText, pin]);
}

/**
 * Measure `.gg-box-body` inner content dimensions & active font size for pagination (frozen while expanded).
 * When `autoHeight` is enabled, uses computed `maxHeight` on `wrapRef` (if bounded) instead of the live box height
 * so page breaks stay deterministic across page flips without oscillation.
 *
 * The box is measured from its border box (`offsetWidth` / `offsetHeight` minus borders), never `clientWidth` /
 * `clientHeight`: those shrink when the *active page* overflows and a classic scrollbar appears. Feeding that back
 * into the budget re-splits the turn, the same page index then holds a short page, the scrollbar disappears, the
 * budget grows back, and the textbox flip-flops forever (e.g. `8/9` tall <-> `8/10` short).
 */
export function useBodyBudget(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  opts?: { autoHeight?: boolean; wrapRef?: RefObject<HTMLElement | null> },
): { w: number; h: number; fontSize: number } {
  const [dims, setDims] = useState({ w: 0, h: 0, fontSize: 16 });
  const autoHeight = !!opts?.autoHeight;
  const wrapRef = opts?.wrapRef;

  useEffect(() => {
    const el = ref.current;
    if (!el || !active) return;
    const wrap = wrapRef?.current;
    const measure = () => {
      const cs = getComputedStyle(el);
      const borderX = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0);
      const borderY = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
      // Scrollbar-agnostic: content-independent box size (a scrollbar only eats into client*, not offset*).
      const w = el.offsetWidth - borderX;
      if (w <= 0) return;
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      let outerH = el.offsetHeight - borderY;
      if (autoHeight) {
        const maxH = parseFloat(getComputedStyle(wrap ?? el).maxHeight);
        if (Number.isFinite(maxH) && maxH > 0) outerH = maxH;
      }
      const innerW = Math.max(0, w - padX);
      const innerH = Math.max(0, outerH - padY);
      if (innerW <= 0 || innerH <= 0) return;
      const fs = parseFloat(cs.fontSize) || 16;
      setDims((prev) =>
        Math.abs(prev.w - innerW) < 4 && Math.abs(prev.h - innerH) < 4 && Math.abs(prev.fontSize - fs) < 0.5
          ? prev
          : { w: innerW, h: innerH, fontSize: fs },
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (wrap && wrap !== el) ro.observe(wrap);
    return () => ro.disconnect();
  }, [ref, wrapRef, active, autoHeight]);

  return dims;
}

/** Whether a scroll container is at its start / end (drives the edge fades and overflow chevrons). */
export function useScrollEdges(
  ref: RefObject<HTMLElement | null>,
  deps: DependencyList,
  axis: 'x' | 'y' = 'y',
): { atStart: boolean; atEnd: boolean } {
  const [edges, setEdges] = useState({ atStart: true, atEnd: true });
  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const atStart = (axis === 'x' ? el.scrollLeft : el.scrollTop) <= 1;
    const atEnd = (axis === 'x' ? el.scrollWidth - el.scrollLeft - el.clientWidth : distanceToEnd(el)) <= 2;
    setEdges((prev) => (prev.atStart === atStart && prev.atEnd === atEnd ? prev : { atStart, atEnd }));
  }, [ref, axis]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    update();
    el.addEventListener('scroll', update, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(update);
      ro.observe(el);
      for (const child of Array.from(el.children)) ro.observe(child);
    }
    return () => {
      el.removeEventListener('scroll', update);
      ro?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [update, ...deps]);

  return edges;
}
