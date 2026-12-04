import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DependencyList, type RefObject } from 'react';

/** Distance from the end (px) within which the dialogue body counts as "at the end" and keeps following. */
export const FOLLOW_SLACK = 24;

function distanceToEnd(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}


/**
 * Scroll rules of the dock's story body (spec §5.3):
 * 1. `follow` is recomputed on every `scroll` event: true within {@link FOLLOW_SLACK}px of the end; it only turns
 *    false on a scroll *up* (a user gesture), so the scroll event of our own pin can never cancel following even
 *    when the typewriter grew the content in between.
 * 2. The first streamed text of a turn sets `follow = true`; every stream update pins to the end while following.
 * 3. Settle (turn key changes, or the stream ends): if this mount streamed that turn and is still following, pin
 *    to the end and keep following; otherwise start at the top and stop following.
 * 4. A `ResizeObserver` on the body and its children re-pins while following (ruby, stickers, voice pills and the
 *    choices bar change the layout after settle). The first user scroll away from the end turns `follow` off.
 */
export function useDockScroll(ref: RefObject<HTMLElement | null>, o: { streamText: string; turnKey?: string; active?: boolean }): void {
  const follow = useRef(false);
  const streamed = useRef(false);
  const lastTop = useRef(0);
  const streaming = !!o.streamText;
  const active = o.active !== false;
  const pin = useCallback((el: HTMLElement) => {
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  }, []);

  // Rule 1: track the user's position.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      const top = el.scrollTop;
      if (distanceToEnd(el) <= FOLLOW_SLACK) follow.current = true;
      else if (top < lastTop.current - 1) follow.current = false;
      lastTop.current = top;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [ref, active]);

  // Rule 2: the first streamed text of a turn starts following; pin on every stream update while following.
  useLayoutEffect(() => {
    if (!streaming) return;
    if (!streamed.current) {
      streamed.current = true;
      follow.current = true;
    }
    const el = ref.current;
    if (el && follow.current) pin(el);
  }, [o.streamText, streaming, ref, pin]);

  // Rule 3: settle once the streamed children were replaced by the final segments (or a new turn arrives).
  useLayoutEffect(() => {
    if (streaming) return;
    const el = ref.current;
    if (streamed.current && follow.current) {
      if (el) pin(el);
    } else {
      follow.current = false;
      if (el) el.scrollTop = 0;
      lastTop.current = 0;
    }
    streamed.current = false;
  }, [o.turnKey, streaming, ref, pin]);

  // Rule 4: re-pin on layout changes while following.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (follow.current) pin(el);
    });
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    return () => ro.disconnect();
    // Children change with the turn and with every stream update; re-observe exactly then.
  }, [ref, active, o.turnKey, o.streamText, pin]);
}

/** Whether a scroll container is at its start / end (drives the edge fades and the "more below" chevron). */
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
