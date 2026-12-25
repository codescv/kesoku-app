import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isImeEvent, t as tGlobal, useT } from '@kesoku/ui';
import { actions } from '../../lib/store';
import { hapticTap } from '../../native/haptics';
import { isNative } from '../../native/platform';
import {
  copyText,
  lookupTerm,
  setSystemMenuSuppressed,
  shareText,
  type SelectionAnchorRect,
} from '../../native/selection';
import { isTtsAvailable, speak } from '../../native/tts';

export const MAX_QUOTE_CHARS = 2000;
export const DEFAULT_TOOLBAR_WIDTH = 304;

const QUOTE_CONTAINER_SELECTOR = '.k-row-assistant, .k-row-user, .k-row-system, .gg-box-body';
const EDITABLE_SELECTOR = 'input, textarea, [contenteditable="true"]';
const CONTEXT_PASSTHROUGH_SELECTOR = 'input, textarea, [contenteditable="true"], a, img';
const SKIP_SELECTOR = 'rt, rp, annotation, script, style, [aria-hidden="true"], [data-quote-ignore], .k-msg-time, .k-think-pill, .k-voice, .k-sending, .k-retry, .k-user-imgs';
const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE', 'TR', 'SECTION', 'ARTICLE']);

function elementFromNode(node: Node | null): HTMLElement | null {
  if (!node) return null;
  if (node.nodeType === 1) return node as HTMLElement;
  return node.parentElement;
}

function isEditableNode(node: Node | null): boolean {
  const el = elementFromNode(node);
  return Boolean(el?.closest(EDITABLE_SELECTOR));
}

/** Return the chat message container if `node` is inside selectable message content (and not an input/editor). */
export function findQuoteContainer(node: Node | null): HTMLElement | null {
  const el = elementFromNode(node);
  if (!el) return null;
  if (el.closest('input, textarea, [contenteditable="true"], .k-composer, .k-sel-quote')) return null;
  return el.closest<HTMLElement>(QUOTE_CONTAINER_SELECTOR);
}

/** Resolve the primary selectable content element inside a message container for Select All. */
export function findSelectableBody(container: HTMLElement): HTMLElement {
  const direct =
    container.querySelector<HTMLElement>(
      ':scope > .k-bubble, :scope > .k-assistant-body, :scope > .k-segs, :scope > .k-md, :scope > .gg-box-text',
    ) ?? container.querySelector<HTMLElement>('.k-bubble, .k-assistant-body, .gg-box-text');
  return direct ?? container;
}

/** Detect a short speaker label for the message container (used in the composer quote header). */
export function detectSpeaker(container: HTMLElement): string | undefined {
  if (container.classList.contains('k-row-user')) return tGlobal('common.me');
  const nameEl =
    container.querySelector<HTMLElement>('.k-assistant-name') ??
    container.closest<HTMLElement>('.gg-box')?.querySelector<HTMLElement>('.gg-speaker');
  const label = nameEl?.textContent?.trim();
  return label || undefined;
}

function collectText(node: Node, out: string[]): void {
  if (node.nodeType === 3) {
    out.push(node.textContent ?? '');
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as HTMLElement;
  if (el.matches(SKIP_SELECTOR)) return;
  if (el.tagName === 'BR') {
    out.push('\n');
    return;
  }
  const mathSrc = el.getAttribute('data-math-src');
  if (mathSrc !== null) {
    const isMathBlock = BLOCK_TAGS.has(el.tagName) || el.classList.contains('k-math-block');
    if (isMathBlock && out.length > 0 && !out[out.length - 1]!.endsWith('\n')) {
      out.push('\n');
    }
    out.push(mathSrc);
    if (isMathBlock && out.length > 0 && !out[out.length - 1]!.endsWith('\n')) {
      out.push('\n');
    }
    return;
  }
  const isBlock = BLOCK_TAGS.has(el.tagName);
  if (isBlock && out.length > 0 && !out[out.length - 1]!.endsWith('\n')) {
    out.push('\n');
  }
  for (let child = el.firstChild; child; child = child.nextSibling) {
    collectText(child, out);
  }
  if (isBlock && out.length > 0 && !out[out.length - 1]!.endsWith('\n')) {
    out.push('\n');
  }
}

function extractCleanText(range: Range): string {
  const frag = range.cloneContents();
  const parts: string[] = [];
  for (let child = frag.firstChild; child; child = child.nextSibling) {
    collectText(child, parts);
  }
  return parts
    .join('')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function truncateQuote(cleaned: string): string {
  if (cleaned.length <= MAX_QUOTE_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_QUOTE_CHARS).trimEnd()}…`;
}

/** Extract clean text from a DOM Range, stripping `<ruby>` furigana (`<rt>`/`<rp>`) and decorative chrome. */
export function extractRangeText(range: Range): string {
  return truncateQuote(extractCleanText(range));
}

function isFullBodySelected(body: HTMLElement, rawSelectedText: string): boolean {
  const fullRange = document.createRange();
  fullRange.selectNodeContents(body);
  const fullText = extractCleanText(fullRange);
  return !fullText || rawSelectedText === fullText;
}

/** Format a quoted excerpt + user reply into a Markdown blockquote message understood natively by the engine. */
export function formatQuotedMessage(quote: string, reply: string): string {
  const q = quote.replace(/\r\n?/g, '\n').trim();
  const r = reply.replace(/\r\n?/g, '\n').trim();
  if (!q) return r;
  const quoted = q
    .split('\n')
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n');
  return r ? `${quoted}\n\n${r}` : quoted;
}

/** Split a leading Markdown quote block (`> ...\n\nreply`) off a sent user message for visual rendering. */
export function splitUserQuote(text: string | undefined): { quote?: string; reply: string } {
  if (!text) return { reply: '' };
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('>')) return { reply: text };
  const lines = normalized.split('\n');
  let i = 0;
  while (i < lines.length && /^>(?:\s|$)/.test(lines[i]!)) i++;
  if (i === 0) return { reply: text };
  // Require either a blank-line separator followed by reply text, or an all-quote message.
  let j = i;
  while (j < lines.length && lines[j]!.trim() === '') j++;
  if (j === i && j < lines.length) return { reply: text };
  const quoteLines = lines.slice(0, i).map((l) => l.replace(/^> ?/, ''));
  const quote = quoteLines.join('\n').trim();
  const reply = lines.slice(j).join('\n').trim();
  if (!quote) return { reply: text };
  return { quote, reply };
}

export interface PopoverPosition {
  left: number;
  top: number;
  placement: 'above' | 'below';
}

/** Compute viewport-clamped coordinates for the floating selection toolbar around a selection bounding box. */
export function computePopoverPosition(
  rect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>,
  viewport: { width: number; height: number },
  preferBelow: boolean,
  toolbarWidth: number = DEFAULT_TOOLBAR_WIDTH,
): PopoverPosition {
  const padX = Math.min(viewport.width / 2, toolbarWidth / 2 + 8);
  const centerX = rect.left + rect.width / 2;
  const left = Math.round(Math.max(padX, Math.min(viewport.width - padX, centerX)));

  if (preferBelow) {
    const gap = 12;
    if (rect.bottom + gap + 56 <= viewport.height - 80) {
      return { left, top: Math.round(rect.bottom + gap), placement: 'below' };
    }
    return { left, top: Math.round(Math.max(64, rect.top - gap)), placement: 'above' };
  }

  const aboveGap = 12;
  const flipBelowGap = 20;
  if (rect.top >= 108) {
    return { left, top: Math.round(rect.top - aboveGap), placement: 'above' };
  }
  return { left, top: Math.round(Math.min(viewport.height - 96, rect.bottom + flipBelowGap)), placement: 'below' };
}

interface ActiveSelection {
  text: string;
  speaker?: string;
  rect: SelectionAnchorRect;
  pos: PopoverPosition;
  selectAllTarget: HTMLElement | null;
}

function toAnchorRect(rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>): SelectionAnchorRect {
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

function isCoarsePointer(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
}

function shouldPreferBelow(): boolean {
  // On native shells the OS edit menu is suppressed so we can position cleanly above the selection.
  // On mobile web browsers the OS menu cannot be suppressed, so place below to avoid collision.
  return !isNative() && isCoarsePointer();
}

/**
 * Floating selection action toolbar triggered when the user selects text inside chat messages.
 * Suppresses the native Android/iOS edit menu on chat messages so only one floating menu appears,
 * while leaving editable inputs untouched.
 */
export function SelectionQuote({ sessionId, disabled }: { sessionId: string | null; disabled?: boolean }) {
  const t = useT();
  const [sel, setSel] = useState<ActiveSelection | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const toolbarWidthRef = useRef<number>(DEFAULT_TOOLBAR_WIDTH);
  const scheduleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelScheduledRead = useCallback(() => {
    if (scheduleTimerRef.current !== null) {
      clearTimeout(scheduleTimerRef.current);
      scheduleTimerRef.current = null;
    }
  }, []);

  const syncSelectionSuppression = useCallback(() => {
    if (disabled || typeof window === 'undefined') {
      void setSystemMenuSuppressed(false);
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      void setSystemMenuSuppressed(false);
      return;
    }
    const range = selection.getRangeAt(0);
    if (isEditableNode(range.startContainer) || isEditableNode(range.endContainer)) {
      void setSystemMenuSuppressed(false);
      return;
    }
    const startBox = findQuoteContainer(range.startContainer);
    const endBox = findQuoteContainer(range.endContainer);
    void setSystemMenuSuppressed(Boolean(startBox && endBox));
  }, [disabled]);

  const readSelection = useCallback(() => {
    if (disabled || typeof window === 'undefined') {
      setSel(null);
      void setSystemMenuSuppressed(false);
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      setSel(null);
      void setSystemMenuSuppressed(false);
      return;
    }
    const range = selection.getRangeAt(0);
    if (isEditableNode(range.startContainer) || isEditableNode(range.endContainer)) {
      setSel(null);
      void setSystemMenuSuppressed(false);
      return;
    }
    const startBox = findQuoteContainer(range.startContainer);
    const endBox = findQuoteContainer(range.endContainer);
    if (!startBox || !endBox) {
      setSel(null);
      void setSystemMenuSuppressed(false);
      return;
    }
    const rawText = extractCleanText(range);
    const text = truncateQuote(rawText);
    if (!text) {
      setSel(null);
      void setSystemMenuSuppressed(false);
      return;
    }
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      setSel(null);
      void setSystemMenuSuppressed(false);
      return;
    }
    void setSystemMenuSuppressed(true);
    const speaker = startBox === endBox ? detectSpeaker(startBox) : undefined;
    let selectAllTarget: HTMLElement | null = null;
    if (startBox === endBox) {
      const body = findSelectableBody(startBox);
      if (!isFullBodySelected(body, rawText)) {
        selectAllTarget = body;
      }
    }
    const pos = computePopoverPosition(
      rect,
      { width: window.innerWidth, height: window.innerHeight },
      shouldPreferBelow(),
      toolbarWidthRef.current,
    );
    setSel({ text, speaker, rect: toAnchorRect(rect), pos, selectAllTarget });
  }, [disabled]);

  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!el || !sel || typeof window === 'undefined') return;
    const measured = el.getBoundingClientRect().width;
    if (!measured || Math.abs(measured - toolbarWidthRef.current) < 1) return;
    toolbarWidthRef.current = measured;
    const nextPos = computePopoverPosition(
      {
        left: sel.rect.x,
        right: sel.rect.x + sel.rect.width,
        top: sel.rect.y,
        bottom: sel.rect.y + sel.rect.height,
        width: sel.rect.width,
        height: sel.rect.height,
      },
      { width: window.innerWidth, height: window.innerHeight },
      shouldPreferBelow(),
      measured,
    );
    if (nextPos.left !== sel.pos.left || nextPos.top !== sel.pos.top || nextPos.placement !== sel.pos.placement) {
      setSel((prev) => (prev ? { ...prev, pos: nextPos } : prev));
    }
  }, [sel]);

  useEffect(() => {
    if (disabled) {
      cancelScheduledRead();
      setSel(null);
      void setSystemMenuSuppressed(false);
      return;
    }
    const schedule = (delayMs: number) => {
      cancelScheduledRead();
      scheduleTimerRef.current = setTimeout(() => {
        scheduleTimerRef.current = null;
        readSelection();
      }, delayMs);
    };

    const onPressStart = (e: Event) => {
      const target = e.target as Node | null;
      const el = elementFromNode(target);
      if (el?.closest('.k-sel-quote')) return;
      if (isEditableNode(target)) {
        void setSystemMenuSuppressed(false);
        return;
      }
      void setSystemMenuSuppressed(Boolean(findQuoteContainer(target)));
    };

    const onFocusIn = (e: FocusEvent) => {
      if (isEditableNode(e.target as Node | null)) {
        void setSystemMenuSuppressed(false);
      }
    };

    const onContextMenu = (e: Event) => {
      if (!(isNative() || isCoarsePointer())) return;
      const el = elementFromNode(e.target as Node | null);
      if (!el) return;
      if (el.closest(CONTEXT_PASSTHROUGH_SELECTOR)) return;
      if (el.closest(QUOTE_CONTAINER_SELECTOR)) {
        e.preventDefault();
      }
    };

    const onSelectionChange = () => {
      syncSelectionSuppression();
      schedule(70);
    };
    const onPointerEnd = (e: Event) => {
      const el = elementFromNode(e.target as Node | null);
      if (el?.closest('.k-sel-quote')) return;
      schedule(20);
    };
    const onScroll = (e: Event) => {
      const el = elementFromNode(e.target as Node | null);
      if (el?.closest('.k-sel-quote')) return;
      setSel(null);
    };
    const onResize = () => setSel(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeEvent(e)) setSel(null);
    };

    document.addEventListener('touchstart', onPressStart, { capture: true, passive: true });
    document.addEventListener('pointerdown', onPressStart, { capture: true, passive: true });
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('contextmenu', onContextMenu, true);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('mouseup', onPointerEnd);
    document.addEventListener('touchend', onPointerEnd);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelScheduledRead();
      document.removeEventListener('touchstart', onPressStart, true);
      document.removeEventListener('pointerdown', onPressStart, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('contextmenu', onContextMenu, true);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('mouseup', onPointerEnd);
      document.removeEventListener('touchend', onPointerEnd);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('keydown', onKeyDown);
      void setSystemMenuSuppressed(false);
    };
  }, [cancelScheduledRead, disabled, readSelection, syncSelectionSuppression]);

  useEffect(() => {
    setSel(null);
  }, [sessionId]);

  if (!sel || typeof document === 'undefined') return null;

  const canSpeak = isTtsAvailable();
  const preventFocusLoss = (e: React.MouseEvent) => e.preventDefault();

  const dismissAndClear = () => {
    cancelScheduledRead();
    window.getSelection()?.removeAllRanges();
    setSel(null);
    void setSystemMenuSuppressed(false);
  };

  const applyQuote = () => {
    void hapticTap();
    actions.setUi({
      composerQuote: {
        text: sel.text,
        speaker: sel.speaker,
        sessionId,
        n: Date.now(),
      },
    });
    dismissAndClear();
  };

  const applyCopy = () => {
    const text = sel.text;
    void hapticTap();
    dismissAndClear();
    void copyText(text).then(
      () => actions.toast(t('common.copiedClipboard')),
      () => actions.toast(t('common.copyFailed'), 'error'),
    );
  };

  const applyLookup = () => {
    const text = sel.text;
    void hapticTap();
    dismissAndClear();
    void lookupTerm(text);
  };

  const applySpeak = () => {
    const text = sel.text;
    void hapticTap();
    dismissAndClear();
    void speak({ text }).catch(() => actions.toast(t('tts.speakFailed'), 'error'));
  };

  const applySelectAll = () => {
    const body = sel.selectAllTarget;
    if (!body) return;
    const selection = window.getSelection();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(body);
    selection.removeAllRanges();
    selection.addRange(range);
    void hapticTap();

    const fullText = extractRangeText(range);
    if (!fullText) {
      setSel(null);
      void setSystemMenuSuppressed(false);
      return;
    }
    const rawRect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
    const fallbackRect = body.getBoundingClientRect();
    const chosenRect =
      rawRect && (rawRect.width > 0 || rawRect.height > 0)
        ? rawRect
        : fallbackRect && (fallbackRect.width > 0 || fallbackRect.height > 0)
          ? fallbackRect
          : {
              left: sel.rect.x,
              right: sel.rect.x + sel.rect.width,
              top: sel.rect.y,
              bottom: sel.rect.y + sel.rect.height,
              width: sel.rect.width,
              height: sel.rect.height,
            };
    const pos = computePopoverPosition(
      chosenRect,
      { width: window.innerWidth, height: window.innerHeight },
      shouldPreferBelow(),
      toolbarWidthRef.current,
    );
    setSel({
      text: fullText,
      speaker: sel.speaker,
      rect: toAnchorRect(chosenRect),
      pos,
      selectAllTarget: null,
    });
  };

  const applyShare = () => {
    const { text, speaker, rect } = sel;
    void hapticTap();
    dismissAndClear();
    void shareText({ text, title: speaker, rect }).then(
      (res) => {
        if (res.copiedFallback) {
          actions.toast(t('common.copiedClipboard'));
        }
      },
      () => actions.toast(t('common.copyFailed'), 'error'),
    );
  };

  return createPortal(
    <div
      ref={toolbarRef}
      className={`k-sel-quote is-${sel.pos.placement}`}
      style={{ left: `${sel.pos.left}px`, top: `${sel.pos.top}px` }}
      role="toolbar"
      aria-label={t('quote.toolbarAria')}
      data-testid="selection-quote-popover"
    >
      <button
        type="button"
        className="k-sel-quote-btn is-accent"
        aria-label={t('composer.quoteReply')}
        onMouseDown={preventFocusLoss}
        onClick={applyQuote}
      >
        <svg className="k-sel-quote-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v6a4 4 0 0 1-4 4" />
          <path d="M21 17h-4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v6a4 4 0 0 1-4 4" />
        </svg>
        <span>{t('quote.quote')}</span>
      </button>

      <button
        type="button"
        className="k-sel-quote-btn"
        onMouseDown={preventFocusLoss}
        onClick={applyCopy}
      >
        <svg className="k-sel-quote-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
        <span>{t('quote.copy')}</span>
      </button>

      <button
        type="button"
        className="k-sel-quote-btn"
        onMouseDown={preventFocusLoss}
        onClick={applyLookup}
      >
        <svg className="k-sel-quote-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
          <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
          <line x1="9" y1="8" x2="15" y2="8" />
          <line x1="9" y1="12" x2="13" y2="12" />
        </svg>
        <span>{t('quote.lookup')}</span>
      </button>

      {canSpeak && (
        <button
          type="button"
          className="k-sel-quote-btn"
          onMouseDown={preventFocusLoss}
          onClick={applySpeak}
        >
          <svg className="k-sel-quote-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
            <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
            <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
          </svg>
          <span>{t('quote.speak')}</span>
        </button>
      )}

      {sel.selectAllTarget && (
        <button
          type="button"
          className="k-sel-quote-btn"
          onMouseDown={preventFocusLoss}
          onClick={applySelectAll}
        >
          <svg className="k-sel-quote-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 3a2 2 0 0 0-2 2" />
            <path d="M19 3a2 2 0 0 1 2 2" />
            <path d="M21 19a2 2 0 0 1-2 2" />
            <path d="M5 21a2 2 0 0 1-2-2" />
            <path d="M9 3h6" />
            <path d="M9 21h6" />
            <path d="M3 9v6" />
            <path d="M21 9v6" />
            <rect x="7" y="7" width="10" height="10" rx="1.5" />
          </svg>
          <span>{t('quote.selectAll')}</span>
        </button>
      )}

      <button
        type="button"
        className="k-sel-quote-btn"
        onMouseDown={preventFocusLoss}
        onClick={applyShare}
      >
        <svg className="k-sel-quote-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
          <polyline points="16 6 12 2 8 6" />
          <line x1="12" y1="2" x2="12" y2="15" />
        </svg>
        <span>{t('quote.share')}</span>
      </button>
    </div>,
    document.body,
  );
}
