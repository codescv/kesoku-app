import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRef } from 'react';
import { act, render, renderHook, screen } from '@testing-library/react';
import type { Segment } from '@kesoku/protocol';
import { GalgameStage } from '../../src/features/modes';
import { useBodyBudget } from '../../src/features/modes/galgame/dockHooks';
import { computePageBudget, splitNarrationMarkdown } from '../../src/features/modes/galgame/paginate';
import type { ChatItem } from '../../src/lib/types';
import { actions, useStore } from '../../src/lib/store';
import { makeCtx } from '../cards/ctx';

// Regression: a page whose content overflows the textbox shows a vertical scrollbar, which narrows the body's
// `clientWidth`. When the page budget was derived from `clientWidth`, the narrower budget re-split the turn into
// more pages, the same page index then held a short page (no scrollbar), the wider budget merged it back, and the
// textbox flip-flopped forever between e.g. `8/9` (tall, scrollbar) and `8/10` (short) with no user input.

// ---- Geometry (generic, deterministic) ----
const FONT = 16;
const PAD_X = 36; // .gg-box-body.is-paged: 18px left + 18px right
const PAD_Y = 11; // 5px top + 6px bottom
const BODY_OUTER_W = 336; // inner 300px → 18 chars/line at 16px
const BODY_OUTER_H = 160; // inner 149px → 5 lines
const SCROLLBAR = 4; // ::-webkit-scrollbar width

// Three 34-weight sentences pack as [s1+s2, s3] at the wide budget (70) but [s1, s2, s3] at the narrow one (66);
// the list block that follows is atomic and always taller than the box.
const SENTENCE = (c: string) => `${c.repeat(33)}。`;
const PROSE = `${SENTENCE('春')}${SENTENCE('夏')}${SENTENCE('秋')}`;
const LIST = '- 第一条要点\n- 第二条要点\n- 第三条要点\n- 第四条要点';
const MARKDOWN = `${PROSE}\n\n${LIST}`;

const WIDE_BUDGET = computePageBudget(BODY_OUTER_W - PAD_X, BODY_OUTER_H - PAD_Y, FONT);
const NARROW_BUDGET = computePageBudget(BODY_OUTER_W - SCROLLBAR - PAD_X, BODY_OUTER_H - PAD_Y, FONT);

function turn(): ChatItem {
  return {
    key: 'osc-1',
    kind: 'assistant',
    message_id: 'osc-1',
    ts: 1,
    segments: [{ type: 'text', markdown: MARKDOWN } as Segment],
    sender: { display_name: '美绪' },
  };
}

type ROEntry = { cb: ResizeObserverCallback; targets: Element[] };
let observers: ROEntry[] = [];
const RealRO = globalThis.ResizeObserver;
const realGetComputedStyle = window.getComputedStyle.bind(window);

/** Auto-height: the box hugs short pages (only the CSS `max-height` of the wrapper is content-independent). */
let autoShrink = false;
const SHORT_BODY_H = 60;
const liveBodyH = (el: Element) => (autoShrink && !bodyOverflows(el) ? SHORT_BODY_H : BODY_OUTER_H);

const isBody = (el: Element) => el.classList?.contains('gg-box-body');
const isWrap = (el: Element) => el.classList?.contains('gg-body-wrap');
/** A classic (layout-taking) scrollbar appears whenever the active page is taller than the box. */
const bodyOverflows = (el: Element) => !!el.querySelector('.gg-page.is-active li');

function installGeometry() {
  observers = [];
  class FakeRO {
    entry: ROEntry;
    constructor(cb: ResizeObserverCallback) {
      this.entry = { cb, targets: [] };
      observers.push(this.entry);
    }
    observe(el: Element) {
      this.entry.targets.push(el);
    }
    unobserve() {}
    disconnect() {
      this.entry.targets = [];
    }
  }
  globalThis.ResizeObserver = FakeRO as unknown as typeof ResizeObserver;
  const def = (prop: string, get: (el: HTMLElement) => number) =>
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get(this: HTMLElement) {
        return get(this);
      },
    });
  def('offsetWidth', (el) => (isBody(el) ? BODY_OUTER_W : 0));
  def('offsetHeight', (el) => (isBody(el) ? liveBodyH(el) : 0));
  def('clientWidth', (el) => (isBody(el) ? BODY_OUTER_W - (bodyOverflows(el) ? SCROLLBAR : 0) : 0));
  def('clientHeight', (el) => (isBody(el) ? liveBodyH(el) : 0));
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
    const real = realGetComputedStyle(el, pseudo);
    const over: Record<string, string> = isBody(el)
      ? { paddingLeft: '18px', paddingRight: '18px', paddingTop: '5px', paddingBottom: '6px', fontSize: `${FONT}px`, borderLeftWidth: '0px', borderRightWidth: '0px', borderTopWidth: '0px', borderBottomWidth: '0px' }
      : isWrap(el)
        ? { maxHeight: `${BODY_OUTER_H}px` }
        : {};
    return new Proxy(real, {
      get(target, p) {
        if (typeof p === 'string' && p in over) return over[p];
        const v = Reflect.get(target, p, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  });
}

function uninstallGeometry() {
  autoShrink = false;
  globalThis.ResizeObserver = RealRO;
  vi.restoreAllMocks();
  for (const p of ['offsetWidth', 'offsetHeight', 'clientWidth', 'clientHeight']) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[p];
}

/** Deliver one layout pass: every observer watching the body or its wrapper is notified (as a browser would after reflow). */
function reflow() {
  const body = screen.getByTestId('gg-box-body');
  const wrap = screen.getByTestId('gg-body-wrap');
  for (const o of [...observers]) if (o.targets.includes(body) || o.targets.includes(wrap)) act(() => o.cb([], {} as ResizeObserver));
}

function key(k: string) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });
}

function snapshot() {
  const active = document.querySelector('.gg-page.is-active');
  return {
    indicator: screen.getByTestId('gg-page-indicator').textContent,
    hasList: !!active?.querySelector('li'),
    pages: document.querySelectorAll('.gg-page').length,
  };
}

function mountStage() {
  render(
    <GalgameStage
      items={[turn()]}
      preview={null}
      stateFiles={{}}
      ctx={makeCtx({ modeId: 'galgame' })}
      policy="confirm_only"
      onPolicyChange={vi.fn()}
      onExit={vi.fn()}
    />,
  );
}

function setAutoHeight(on: boolean) {
  autoShrink = on;
  useStore.setState((s) => ({ settings: { ...s.settings, galgameAutoHeight: on } }));
}

describe('galgame pagination fixture sanity', () => {
  it('the scrollbar width alone flips the page split of the fixture (the precondition of the old oscillation)', () => {
    expect(NARROW_BUDGET).toBeLessThan(WIDE_BUDGET);
    const wide = splitNarrationMarkdown(MARKDOWN, WIDE_BUDGET);
    const narrow = splitNarrationMarkdown(MARKDOWN, NARROW_BUDGET);
    expect(wide).toHaveLength(3);
    expect(narrow).toHaveLength(4);
    // Same page index, different content: tall atomic list (wide) vs. one short prose line (narrow).
    expect(wide[2]).toBe(LIST);
    expect(narrow[2]).toBe(SENTENCE('秋'));
  });
});

describe('GalgameStage · page budget never oscillates with scrollbar / reflow feedback', () => {
  beforeEach(() => {
    actions.setUi({ composerPick: null });
    useStore.setState({ proposals: {}, media: {} });
    installGeometry();
  });
  afterEach(() => {
    uninstallGeometry();
    setAutoHeight(false);
  });

  for (const auto of [false, true]) {
    it(`${auto ? 'auto-height' : 'fixed-height'}: landing on a tall (scrollbar) page keeps page count, index and content stable across reflows`, () => {
      setAutoHeight(auto);
      mountStage();
      expect(screen.getByTestId('gg-box').classList.contains('is-auto-height')).toBe(auto);
      reflow();
      expect(snapshot()).toEqual({ indicator: '1/3', hasList: false, pages: 3 });

      // Flip to the last page: the tall list now overflows and a scrollbar narrows clientWidth.
      key('ArrowRight');
      key('ArrowRight');
      const settled = snapshot();
      expect(settled).toEqual({ indicator: '3/3', hasList: true, pages: 3 });

      const seen = new Set<string>();
      for (let i = 0; i < 12; i++) {
        reflow();
        const s = snapshot();
        seen.add(JSON.stringify(s));
        expect(s).toEqual(settled);
      }
      expect(seen.size).toBe(1);
    });

    it(`${auto ? 'auto-height' : 'fixed-height'}: paging back and forth across tall and short pages never re-splits the turn`, () => {
      setAutoHeight(auto);
      mountStage();
      reflow();
      const counts = new Set<number>();
      const seq = ['ArrowRight', 'ArrowRight', 'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowLeft', 'ArrowRight', 'ArrowRight'];
      for (const k of seq) {
        key(k);
        for (let i = 0; i < 3; i++) {
          reflow();
          counts.add(snapshot().pages);
        }
      }
      expect([...counts]).toEqual([3]);
    });
  }

  it('a genuine width change (rotation / resize) still re-paginates', () => {
    mountStage();
    reflow();
    expect(snapshot().pages).toBe(3);
    // Shrink the body box itself by 40px: a real layout change must update the budget.
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get(this: HTMLElement) { return isBody(this) ? BODY_OUTER_W - 40 : 0; } });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get(this: HTMLElement) { return isBody(this) ? BODY_OUTER_W - 40 - (bodyOverflows(this) ? SCROLLBAR : 0) : 0; } });
    reflow();
    expect(snapshot().pages).toBeGreaterThan(3);
  });
});

describe('useBodyBudget · scrollbar-agnostic measurement', () => {
  beforeEach(() => installGeometry());
  afterEach(() => uninstallGeometry());

  function setup(autoHeight: boolean) {
    const body = document.createElement('div');
    body.className = 'gg-box-body';
    const wrap = document.createElement('div');
    wrap.className = 'gg-body-wrap';
    wrap.appendChild(body);
    const page = document.createElement('div');
    page.className = 'gg-page is-active';
    body.appendChild(page);
    document.body.appendChild(wrap);
    const hook = renderHook(() => {
      const ref = useRef<HTMLElement | null>(body);
      const wrapRef = useRef<HTMLElement | null>(wrap);
      return useBodyBudget(ref, true, { autoHeight, wrapRef });
    });
    const toggleScrollbar = (on: boolean) => {
      page.innerHTML = on ? '<ul><li>x</li></ul>' : '';
      for (const o of [...observers]) if (o.targets.includes(body)) act(() => o.cb([], {} as ResizeObserver));
    };
    return { hook, toggleScrollbar, cleanup: () => wrap.remove() };
  }

  for (const auto of [false, true]) {
    it(`${auto ? 'auto-height' : 'fixed-height'}: dims ignore a classic scrollbar appearing / disappearing${auto ? ' and the box hugging short pages' : ''}`, () => {
      autoShrink = auto;
      const { hook, toggleScrollbar, cleanup } = setup(auto);
      const first = hook.result.current;
      expect(first).toEqual({ w: BODY_OUTER_W - PAD_X, h: BODY_OUTER_H - PAD_Y, fontSize: FONT });
      for (let i = 0; i < 6; i++) {
        toggleScrollbar(i % 2 === 0);
        expect(hook.result.current).toBe(first);
      }
      cleanup();
    });
  }
});
