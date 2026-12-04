import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DependencyList, type RefObject } from 'react';

/** Distance from the end (px) within which the dialogue body counts as "at the end" and keeps following while streaming. */
export const FOLLOW_SLACK = 24;

function distanceToEnd(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

/**
 * Scroll rules of the dock's story body:
 * 1. During streaming: `follow` starts true on the first text, pins to the end on every stream update and on
 *    `ResizeObserver` layout changes, and only turns false on an explicit user scroll up.
 * 2. When a turn settles (or switches turns / pages while not streaming): reset cleanly to `scrollTop = 0` so
 *    each Galgame page starts at the top with unclipped first-line furigana.
 */
export function useDockScroll(
  ref: RefObject<HTMLElement | null>,
  o: { streamText: string; turnKey?: string; pageKey?: string; active?: boolean },
): void {
  const follow = useRef(false);
  const streamStarted = useRef(false);
  const lastTop = useRef(0);
  const streaming = !!o.streamText;
  const active = o.active !== false;
  const pin = useCallback((el: HTMLElement) => {
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  }, []);

  // Track user scroll position while streaming so scrolling up pauses auto-follow.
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

  // Pin to end on every stream delta while following.
  useLayoutEffect(() => {
    if (!streaming || !active) {
      streamStarted.current = false;
      return;
    }
    if (!streamStarted.current) {
      streamStarted.current = true;
      follow.current = true;
    }
    const el = ref.current;
    if (el && follow.current) pin(el);
  }, [o.streamText, streaming, active, ref, pin]);

  // On settle, turn change, or page flip (when not streaming), reset cleanly to the top of the page.
  useLayoutEffect(() => {
    if (streaming || !active) return;
    follow.current = false;
    const el = ref.current;
    if (el) el.scrollTop = 0;
    lastTop.current = 0;
  }, [o.turnKey, o.pageKey, streaming, active, ref]);

  // Re-pin on layout changes while streaming & following.
  useEffect(() => {
    const el = ref.current;
    if (!el || !active || !streaming || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (follow.current) pin(el);
    });
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    return () => ro.disconnect();
  }, [ref, active, streaming, o.turnKey, o.streamText, pin]);
}

/** Measure `.gg-box-body` dimensions & active font size for fixed-height pagination (frozen while expanded). */
export function useBodyBudget(ref: RefObject<HTMLElement | null>, active: boolean): { w: number; h: number; fontSize: number } {
  const [dims, setDims] = useState({ w: 0, h: 0, fontSize: 16 });

  useEffect(() => {
    const el = ref.current;
    if (!el || !active) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w <= 0 || h <= 0) return;
      const fs = parseFloat(getComputedStyle(el).fontSize) || 16;
      setDims((prev) =>
        Math.abs(prev.w - w) < 4 && Math.abs(prev.h - h) < 4 && Math.abs(prev.fontSize - fs) < 0.5 ? prev : { w, h, fontSize: fs },
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, active]);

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
