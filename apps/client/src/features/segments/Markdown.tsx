import { Fragment, useState, type ReactNode } from 'react';
import { parseRubyNotation, RubyText, useT } from '@kesoku/ui';
import { MathFormula } from './MathFormula';

/**
 * Minimal SAFE Markdown → React elements renderer. Never produces HTML strings: every text run is a
 * JSX child (auto-escaped) and LaTeX math renders via KaTeX's pure-DOM `katex.render()` with `trust: false`.
 * Supports headings, paragraphs, lists, block quotes, fenced code, inline code, LaTeX math
 * (`$$...$$`, `\[...\]`, ```` ```math ````, `$...$`, `\(...\)`), **bold**, *italic*, ~~strike~~,
 * <spoiler>/||spoiler||, GFM tables, links (http/https/kesoku only) and inline ruby `漢字(かな)` / `漢字（かな）`.
 */

const SAFE_URL = /^(https?:\/\/|kesoku:\/\/)/i;
// Negative lookbehind prevents O(n²) backtracking across long space/tab runs while still allowing
// consecutive `<br>  <br>` (where the second `<br>` skips the optional leading whitespace group).
const HTML_BR_NORMALIZE_RE = /(?:(?<![ \t])[ \t]+)?<br\s*\/?>[ \t]*\n?/gi;
const LEADING_BR_TEST_RE = /^(?:[ \t]*\r?\n)*[ \t]*<br\s*\/?>/i;
const LEADING_BR_STRIP_RE = /^(?:[ \t]*\r?\n)*[ \t]*<br\s*\/?>[ \t]*(?:\r?\n)?/i;
const TRAILING_BR_TEST_RE = /<br\s*\/?>[ \t]*(?:\r?\n[ \t]*)*$/i;

/** True when `str[idx]` is preceded by an odd number of backslashes. */
function isEscaped(str: string, idx: number): boolean {
  let bs = 0;
  for (let i = idx - 1; i >= 0 && str[i] === '\\'; i--) bs++;
  return (bs & 1) === 1;
}

function findUnescaped(str: string, needle: string, from: number): number {
  let pos = from;
  while (pos < str.length) {
    const hit = str.indexOf(needle, pos);
    if (hit < 0) return -1;
    if (!isEscaped(str, hit)) return hit;
    pos = hit + 1;
  }
  return -1;
}

/** Find closing inline `$` for an opening `$` at `openIdx` (single-line, Pandoc/GFM currency-safe). */
function findInlineDollarEnd(text: string, openIdx: number): number {
  const next = text[openIdx + 1];
  if (next === undefined || next === ' ' || next === '\t' || next === '\n' || next === '\r') return -1;
  // Don't start inline math right after an ASCII digit (e.g. `5$ and 10$`).
  if (openIdx > 0 && text[openIdx - 1]! >= '0' && text[openIdx - 1]! <= '9') return -1;
  for (let j = openIdx + 1; j < text.length; j++) {
    const ch = text[j]!;
    if (ch === '\n' || ch === '\r') return -1;
    // Never swallow an inline code span (`$5 and `$x$``).
    if (ch === '`' && !isEscaped(text, j)) return -1;
    if (ch === '$' && !isEscaped(text, j)) {
      if (j === openIdx + 1) return -1;
      const prev = text[j - 1]!;
      if (prev === ' ' || prev === '\t') return -1;
      if (text[j + 1] === '$') return -1;
      const after = text[j + 1];
      // Currency guard: `$5-$10` or `从$5到$10` has a digit right after the second `$`.
      if (after !== undefined && after >= '0' && after <= '9') return -1;
      return j + 1;
    }
  }
  return -1;
}

/** Match a closing backtick run of exact length `ticks` on the same line, or -1 if unclosed. */
function findClosingTicks(text: string, from: number, ticks: number): number {
  if (ticks > 4) return -1;
  let j = from;
  while (j < text.length) {
    const ch = text[j]!;
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '`') {
      let run = 1;
      while (j + run < text.length && text[j + run] === '`') run++;
      if (run === ticks) return j + run;
      j += run;
      continue;
    }
    j++;
  }
  return -1;
}

export interface MathSpan {
  start: number;
  end: number;
  tex: string;
  raw: string;
  display: boolean;
}

/**
 * Find all inline/embedded math spans (`$$...$$`, `\[...\]`, `\(...\)`, `$...$`) outside inline
 * backtick code and safe link URLs, in linear O(n) time. Shared by `Markdown`, `splitTableRow`,
 * and `galgame/paginate`.
 */
export function scanInlineMathSpans(text: string): MathSpan[] {
  if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[')) return [];
  const spans: MathSpan[] = [];
  let noDoubleDollar = false;
  let noBracketMath = false;
  let noParenMath = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++;
      const close = findClosingTicks(text, i + ticks, ticks);
      i = close >= 0 ? close : i + ticks;
      continue;
    }
    if (ch === ']' && text[i + 1] === '(') {
      let j = i + 2;
      while (j < text.length && !/[\s)]/.test(text[j]!)) j++;
      if (j < text.length && text[j] === ')' && SAFE_URL.test(text.slice(i + 2, j))) {
        i = j + 1;
        continue;
      }
    }
    if (ch === '\\' && text[i + 1] === '$' && !isEscaped(text, i)) {
      i += 2;
      continue;
    }
    if (ch === '$' && text[i + 1] === '$' && !isEscaped(text, i)) {
      if (!noDoubleDollar) {
        const close = findUnescaped(text, '$$', i + 2);
        if (close < 0) {
          noDoubleDollar = true;
        } else {
          const tex = text.slice(i + 2, close).trim();
          if (tex) spans.push({ start: i, end: close + 2, tex, raw: text.slice(i, close + 2), display: true });
          i = close + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }
    if (ch === '\\' && text[i + 1] === '[' && !isEscaped(text, i)) {
      if (!noBracketMath) {
        const close = findUnescaped(text, '\\]', i + 2);
        if (close < 0) {
          noBracketMath = true;
        } else {
          const tex = text.slice(i + 2, close).trim();
          if (tex) spans.push({ start: i, end: close + 2, tex, raw: text.slice(i, close + 2), display: true });
          i = close + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }
    if (ch === '\\' && text[i + 1] === '(' && !isEscaped(text, i)) {
      if (!noParenMath) {
        const close = findUnescaped(text, '\\)', i + 2);
        if (close < 0) {
          noParenMath = true;
        } else {
          const inner = text.slice(i + 2, close);
          if (!/\r?\n[ \t]*\r?\n/.test(inner)) {
            const tex = inner.trim();
            if (tex) spans.push({ start: i, end: close + 2, tex, raw: text.slice(i, close + 2), display: false });
            i = close + 2;
            continue;
          }
        }
      }
      i += 2;
      continue;
    }
    if (ch === '$' && text[i + 1] !== '$' && !isEscaped(text, i)) {
      const end = findInlineDollarEnd(text, i);
      if (end > i + 1) {
        const tex = text.slice(i + 1, end - 1).trim();
        if (tex) {
          spans.push({ start: i, end, tex, raw: text.slice(i, end), display: false });
          i = end;
          continue;
        }
      }
    }
    i++;
  }
  return spans;
}

type InlineToken =
  | { kind: 'math'; tex: string; raw: string; display: boolean }
  | { kind: 'literal'; text: string };

interface MaskedInline {
  masked: string;
  prefix: string;
  tokens: InlineToken[];
}

const TOKEN_SUFFIX = '\uE001';

/**
 * Replace inline math spans and escaped `\$` with collision-free sentinel tokens BEFORE markdown
 * inline emphasis/spoiler/ruby runs, so `*`, `_`, `||`, `<br>`, and `漢字(かな)` inside formulas
 * are never corrupted while outer `**$x^*$**` / `<spoiler>$x$</spoiler>` still wrap cleanly.
 */
function maskInlineMath(text: string): MaskedInline | null {
  if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[')) return null;
  let nonce = 0;
  let prefix = '\uE000m0:';
  while (text.includes(prefix)) {
    nonce++;
    prefix = `\uE000m${nonce}:`;
  }
  const tokens: InlineToken[] = [];
  const out: string[] = [];
  let noDoubleDollar = false;
  let noBracketMath = false;
  let noParenMath = false;
  let last = 0;
  let i = 0;

  const emitToken = (from: number, to: number, tok: InlineToken) => {
    if (from > last) out.push(text.slice(last, from));
    const idx = tokens.length;
    tokens.push(tok);
    out.push(`${prefix}${idx}${TOKEN_SUFFIX}`);
    last = to;
  };

  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++;
      const close = findClosingTicks(text, i + ticks, ticks);
      i = close >= 0 ? close : i + ticks;
      continue;
    }
    if (ch === ']' && text[i + 1] === '(') {
      let j = i + 2;
      while (j < text.length && !/[\s)]/.test(text[j]!)) j++;
      if (j < text.length && text[j] === ')' && SAFE_URL.test(text.slice(i + 2, j))) {
        i = j + 1;
        continue;
      }
    }
    if (ch === '\\' && text[i + 1] === '$' && !isEscaped(text, i)) {
      emitToken(i, i + 2, { kind: 'literal', text: '$' });
      i += 2;
      continue;
    }
    if (ch === '$' && text[i + 1] === '$' && !isEscaped(text, i)) {
      if (!noDoubleDollar) {
        const close = findUnescaped(text, '$$', i + 2);
        if (close < 0) {
          noDoubleDollar = true;
        } else {
          const tex = text.slice(i + 2, close).trim();
          if (tex) emitToken(i, close + 2, { kind: 'math', tex, raw: text.slice(i, close + 2), display: true });
          i = close + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }
    if (ch === '\\' && text[i + 1] === '[' && !isEscaped(text, i)) {
      if (!noBracketMath) {
        const close = findUnescaped(text, '\\]', i + 2);
        if (close < 0) {
          noBracketMath = true;
        } else {
          const tex = text.slice(i + 2, close).trim();
          if (tex) emitToken(i, close + 2, { kind: 'math', tex, raw: text.slice(i, close + 2), display: true });
          i = close + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }
    if (ch === '\\' && text[i + 1] === '(' && !isEscaped(text, i)) {
      if (!noParenMath) {
        const close = findUnescaped(text, '\\)', i + 2);
        if (close < 0) {
          noParenMath = true;
        } else {
          const inner = text.slice(i + 2, close);
          if (!/\r?\n[ \t]*\r?\n/.test(inner)) {
            const tex = inner.trim();
            if (tex) emitToken(i, close + 2, { kind: 'math', tex, raw: text.slice(i, close + 2), display: false });
            i = close + 2;
            continue;
          }
        }
      }
      i += 2;
      continue;
    }
    if (ch === '$' && text[i + 1] !== '$' && !isEscaped(text, i)) {
      const end = findInlineDollarEnd(text, i);
      if (end > i + 1) {
        const tex = text.slice(i + 1, end - 1).trim();
        if (tex) {
          emitToken(i, end, { kind: 'math', tex, raw: text.slice(i, end), display: false });
          i = end;
          continue;
        }
      }
    }
    i++;
  }

  if (!tokens.length) return null;
  if (last < text.length) out.push(text.slice(last));
  return { masked: out.join(''), prefix, tokens };
}

/** Strip stray leading/trailing `<br>` tags right against a boundary without touching backticked `` `<br>` ``. */
function stripBoundaryHtmlBreaks(text: string): string {
  let s = text;
  while (LEADING_BR_TEST_RE.test(s)) s = s.replace(LEADING_BR_STRIP_RE, '');
  for (let m = TRAILING_BR_TEST_RE.exec(s); m; m = TRAILING_BR_TEST_RE.exec(s)) {
    let end = m.index;
    while (end > 0 && (s[end - 1] === ' ' || s[end - 1] === '\t' || s[end - 1] === '\r' || s[end - 1] === '\n')) {
      end--;
    }
    s = s.slice(0, end);
  }
  return s;
}

function trimEdgeEmptyLines(s: string): string {
  if (!s.includes('\n')) return s;
  const lines = s.split('\n');
  let start = 0;
  let end = lines.length;
  while (start < end && /^[ \t]*$/.test(lines[start])) start++;
  while (end > start && /^[ \t]*$/.test(lines[end - 1])) end--;
  return lines.slice(start, end).join('\n');
}

/**
 * Normalize line endings and HTML `<br>` / `<br/>` / `<br />` tags in plain non-Markdown strings
 * (e.g. `zh` translations), trimming stray leading/trailing empty breaks.
 */
export function normalizeHtmlBreaks(text: string): string {
  return trimEdgeEmptyLines(text.replace(/\r\n?/g, '\n').replace(HTML_BR_NORMALIZE_RE, '\n'));
}

/** Render a plain non-Markdown string (e.g. multi-line `zh`) with normalized `<br>` / `\n` → React `<br />`. */
export function renderLinesWithBreaks(text: string): ReactNode {
  const normalized = normalizeHtmlBreaks(text);
  if (!normalized.includes('\n')) return normalized;
  return normalized.split('\n').map((line, i) => (
    <Fragment key={i}>
      {i ? <br /> : null}
      {line}
    </Fragment>
  ));
}

function renderRubyLine(text: string, key: string): ReactNode {
  const parts = parseRubyNotation(text);
  if (!parts.some((p) => p.rt)) return text;
  return <RubyText key={key} parts={parts} />;
}

/** Plain text run → ruby-aware nodes; embedded `\n` become `<br />` (multi-line paragraphs / spoilers). */
function renderRuby(text: string, key: string): ReactNode {
  if (!/[\r\n]/.test(text)) return renderRubyLine(text, key);
  const out: ReactNode[] = [];
  text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .forEach((line, idx) => {
      if (idx) out.push(<br key={`${key}-br${idx}`} />);
      if (line) out.push(<Fragment key={`${key}-l${idx}`}>{renderRubyLine(line, `${key}-r${idx}`)}</Fragment>);
    });
  return <Fragment key={key}>{out}</Fragment>;
}

/** Expand masked math/literal tokens inside a plain text run while running ruby only on plain text chunks. */
function renderTextRun(text: string, masked: MaskedInline | null, key: string): ReactNode {
  if (!masked || !text.includes(masked.prefix)) return renderRuby(text, key);
  const out: ReactNode[] = [];
  const { prefix, tokens } = masked;
  let pos = 0;
  let part = 0;
  while (pos < text.length) {
    const hit = text.indexOf(prefix, pos);
    if (hit < 0) {
      out.push(renderRuby(text.slice(pos), `${key}-p${part++}`));
      break;
    }
    if (hit > pos) out.push(renderRuby(text.slice(pos, hit), `${key}-p${part++}`));
    const end = text.indexOf(TOKEN_SUFFIX, hit + prefix.length);
    if (end < 0) {
      out.push(renderRuby(text.slice(hit), `${key}-p${part++}`));
      break;
    }
    const idx = Number(text.slice(hit + prefix.length, end));
    const tok = tokens[idx];
    if (tok) {
      if (tok.kind === 'literal') {
        out.push(tok.text);
      } else {
        out.push(
          <MathFormula
            key={`${key}-math${part++}`}
            tex={tok.tex}
            raw={tok.raw}
            display={tok.display}
            inlineContainer
          />,
        );
      }
    }
    pos = end + 1;
  }
  return <Fragment key={key}>{out}</Fragment>;
}

function Spoiler({ children, block }: { children: ReactNode; block?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <span
      role="button"
      tabIndex={0}
      aria-expanded={open}
      className={['k-spoiler', block && 'is-block', open && 'is-open'].filter(Boolean).join(' ')}
      onClick={(e) => {
        e.stopPropagation();
        setOpen((x) => !x);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          setOpen((x) => !x);
        }
      }}
      title={open ? t('common.clickToHide') : t('common.clickToReveal')}
    >
      <span className="k-spoiler-inner">{children}</span>
    </span>
  );
}

const INLINE_SRC =
  /(`[^`\n]+`)|(<spoiler>[\s\S]*?<\/spoiler>)|(\|\|[^|]+?\|\|)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(~~[^~\n]+~~)|(\*[^*\n]+\*)|(\[[^[\]\n]+\]\([^)\s]+\))|((?:(?<![ \t])[ \t]+)?<br\s*\/?>[ \t]*(?:\r?\n)?)/gi;

function renderInlineMasked(text: string, masked: MaskedInline | null, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let cursor = 0;
  let n = 0;
  // Fresh regex per call: renderInlineMasked recurses, so a shared global lastIndex would loop forever.
  const re = new RegExp(INLINE_SRC.source, 'gi');
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > cursor) out.push(renderTextRun(text.slice(cursor, m.index), masked, `${keyPrefix}-t${n++}`));
    const tok = m[0];
    const k = `${keyPrefix}-m${n++}`;
    if (m[1]) out.push(<code key={k}>{tok.slice(1, -1)}</code>);
    else if (m[2]) {
      const inner = tok.replace(/^<spoiler>/i, '').replace(/<\/spoiler>$/i, '');
      out.push(<Spoiler key={k}>{renderInlineMasked(stripBoundaryHtmlBreaks(inner).trim(), masked, k)}</Spoiler>);
    } else if (m[3]) {
      out.push(<Spoiler key={k}>{renderInlineMasked(stripBoundaryHtmlBreaks(tok.slice(2, -2)).trim(), masked, k)}</Spoiler>);
    } else if (m[4] || m[5]) out.push(<strong key={k}>{renderInlineMasked(tok.slice(2, -2), masked, k)}</strong>);
    else if (m[6]) out.push(<s key={k}>{renderInlineMasked(tok.slice(2, -2), masked, k)}</s>);
    else if (m[7]) out.push(<em key={k}>{renderInlineMasked(tok.slice(1, -1), masked, k)}</em>);
    else if (m[8]) {
      const lm = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok);
      const label = lm?.[1] ?? tok;
      const href = lm?.[2] ?? '';
      const labelNode = renderTextRun(label, masked, `${k}-lbl`);
      if (SAFE_URL.test(href)) {
        out.push(
          <a key={k} href={href} target="_blank" rel="noopener noreferrer nofollow">
            {labelNode}
          </a>,
        );
      } else out.push(<Fragment key={k}>{labelNode}</Fragment>);
    } else if (m[9]) {
      out.push(<br key={k} />);
    }
    cursor = m.index + tok.length;
  }
  if (cursor < text.length) out.push(renderTextRun(text.slice(cursor), masked, `${keyPrefix}-t${n++}`));
  return out;
}

export function renderInline(text: string, keyPrefix = 'i'): ReactNode[] {
  const masked = maskInlineMath(text);
  return renderInlineMasked(masked ? masked.masked : text, masked, keyPrefix);
}

type Block =
  | { t: 'p'; lines: string[] }
  | { t: 'h'; level: number; text: string }
  | { t: 'ul'; items: string[] }
  | { t: 'ol'; items: string[]; start?: number; subLists?: Record<number, string[]> }
  | { t: 'quote'; lines: string[] }
  | { t: 'code'; lang: string; text: string }
  | { t: 'math'; tex: string; raw: string }
  | { t: 'table'; headers: string[]; rows: string[][] }
  | { t: 'spoiler'; lines: string[]; body: string }
  | { t: 'hr' };

const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*(?::?-{2,}:?\s*)?$/;

/** Split a GFM table row on unescaped `|` outside inline code spans and inline math formulas. */
function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !isEscaped(trimmed, trimmed.length - 1)) trimmed = trimmed.slice(0, -1);

  const mathSpans = scanInlineMathSpans(trimmed);
  let spanIdx = 0;
  const cells: string[] = [];
  let start = 0;
  let i = 0;
  while (i < trimmed.length) {
    while (spanIdx < mathSpans.length && mathSpans[spanIdx]!.end <= i) spanIdx++;
    if (spanIdx < mathSpans.length && i >= mathSpans[spanIdx]!.start && i < mathSpans[spanIdx]!.end) {
      i = mathSpans[spanIdx]!.end;
      continue;
    }
    const ch = trimmed[i]!;
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < trimmed.length && trimmed[i + ticks] === '`') ticks++;
      const close = findClosingTicks(trimmed, i + ticks, ticks);
      i = close >= 0 ? close : i + ticks;
      continue;
    }
    if (ch === '|' && !isEscaped(trimmed, i)) {
      cells.push(trimmed.slice(start, i).trim());
      start = i + 1;
    }
    i++;
  }
  cells.push(trimmed.slice(start).trim());
  return cells;
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  const head = lines[idx].trim();
  if (!head.includes('|')) return false;
  return TABLE_SEP_RE.test(lines[idx + 1]);
}

const SPOILER_OPEN_ALONE_RE = /^\s*<spoiler>\s*$/i;
const SPOILER_OPEN_RE = /^\s*<spoiler>/i;
const SPOILER_CLOSE_RE = /<\/spoiler>\s*$/i;

/**
 * Block-level spoiler starting at `lines[idx]`:
 *  - `<spoiler>` alone on a line … `</spoiler>` alone on a later line (legacy form), or
 *  - `<spoiler>text…` opening a line that does not close on the same line, closed by `…</spoiler>` at the end
 *    of a later line (text may hug either tag; blank lines in between are kept).
 * Returns the inner lines (outer tags stripped) and the index after the closing line, or null.
 */
function spoilerBlockAt(lines: string[], idx: number): { body: string[]; next: number } | null {
  const first = lines[idx];
  if (!SPOILER_OPEN_RE.test(first)) return null;
  const alone = SPOILER_OPEN_ALONE_RE.test(first);
  if (!alone && /<\/spoiler>/i.test(first)) return null; // single-line inline spoiler → paragraph
  for (let j = idx + 1; j < lines.length; j++) {
    if (/^\s*```/.test(lines[j])) return null; // never swallow a code fence
    if (!SPOILER_CLOSE_RE.test(lines[j])) continue;
    if (/<\/spoiler>/i.test(lines[j].replace(SPOILER_CLOSE_RE, ''))) return null; // ambiguous nesting
    const body = lines.slice(idx, j + 1);
    body[0] = body[0].replace(SPOILER_OPEN_RE, '');
    body[body.length - 1] = body[body.length - 1].replace(SPOILER_CLOSE_RE, '');
    if (alone) body.shift();
    if (body.length && /^\s*$/.test(body[body.length - 1])) body.pop();
    const cleaned = stripBoundaryHtmlBreaks(body.join('\n'));
    return { body: cleaned ? cleaned.split('\n') : [], next: j + 1 };
  }
  // Unclosed: keep legacy behaviour for a lone `<spoiler>` (swallow to EOF), otherwise not a block.
  if (!alone) return null;
  const cleaned = stripBoundaryHtmlBreaks(lines.slice(idx + 1).join('\n'));
  return { body: cleaned ? cleaned.split('\n') : [], next: lines.length };
}

interface MathBlockState {
  noDollarBefore: number;
  noBracketBefore: number;
}

/**
 * Block-level display math starting at `lines[idx]`:
 *  - `$$...$$` (single-line or multi-line, including `$$\begin{aligned}...\end{aligned}$$`)
 *  - `\[...\]` (single-line or multi-line)
 * Unclosed openers return `null` so streaming text stays readable without swallowing later lines.
 * High-water failure markers guarantee linear O(n) worst-case time across all lines.
 */
function mathBlockAt(lines: string[], idx: number, state: MathBlockState): { tex: string; raw: string; next: number } | null {
  const first = lines[idx];
  const trimmed = first.trim();

  // 1. `$$ ... $$`
  const dm = /^[ \t]*\$\$(.*)$/.exec(first);
  if (dm) {
    if (trimmed.length > 4 && trimmed.startsWith('$$') && trimmed.endsWith('$$') && !isEscaped(trimmed, trimmed.length - 2)) {
      const inner = trimmed.slice(2, -2);
      if (findUnescaped(inner, '$$', 0) < 0) {
        const tex = inner.trim();
        return tex ? { tex, raw: trimmed, next: idx + 1 } : null;
      }
      return null; // multiple `$$...$$` segments on one line → handle inline
    }
    const rest = dm[1];
    if (findUnescaped(rest, '$$', 0) >= 0) return null; // closed mid-line with trailing prose → inline
    if (idx < state.noDollarBefore) return null;
    for (let j = idx + 1; j < lines.length; j++) {
      if (/^\s*```/.test(lines[j])) {
        state.noDollarBefore = Math.max(state.noDollarBefore, j);
        return null;
      }
      const cm = /^(.*)\$\$[ \t]*$/.exec(lines[j]);
      if (cm && !isEscaped(lines[j], cm[1].length)) {
        const tex = [rest, ...lines.slice(idx + 1, j), cm[1]].join('\n').trim();
        if (!tex) return null;
        return { tex, raw: lines.slice(idx, j + 1).join('\n'), next: j + 1 };
      }
    }
    state.noDollarBefore = lines.length;
    return null;
  }

  // 2. `\[ ... \]`
  const bm = /^[ \t]*\\\[(.*)$/.exec(first);
  if (bm) {
    if (trimmed.length > 4 && trimmed.startsWith('\\[') && trimmed.endsWith('\\]') && !isEscaped(trimmed, trimmed.length - 2)) {
      const inner = trimmed.slice(2, -2);
      if (findUnescaped(inner, '\\]', 0) < 0) {
        const tex = inner.trim();
        return tex ? { tex, raw: trimmed, next: idx + 1 } : null;
      }
      return null;
    }
    const rest = bm[1];
    if (findUnescaped(rest, '\\]', 0) >= 0) return null;
    if (idx < state.noBracketBefore) return null;
    for (let j = idx + 1; j < lines.length; j++) {
      if (/^\s*```/.test(lines[j])) {
        state.noBracketBefore = Math.max(state.noBracketBefore, j);
        return null;
      }
      const cm = /^(.*)\\\][ \t]*$/.exec(lines[j]);
      if (cm && !isEscaped(lines[j], cm[1].length)) {
        const tex = [rest, ...lines.slice(idx + 1, j), cm[1]].join('\n').trim();
        if (!tex) return null;
        return { tex, raw: lines.slice(idx, j + 1).join('\n'), next: j + 1 };
      }
    }
    state.noBracketBefore = lines.length;
    return null;
  }

  return null;
}

export function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  const mathState: MathBlockState = { noDollarBefore: -1, noBracketBefore: -1 };
  let i = 0;
  let nextOlNum = 1;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }
    const fence = /^\s*```\s*([\w-]*)\s*$/.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
      const closed = i < lines.length;
      i++;
      const lang = fence[1];
      const text = body.join('\n');
      if (lang.toLowerCase() === 'math' && closed && text.trim()) {
        const tex = text.trim();
        blocks.push({ t: 'math', tex, raw: `$$\n${tex}\n$$` });
      } else {
        blocks.push({ t: 'code', lang, text });
      }
      continue;
    }
    const mb = mathBlockAt(lines, i, mathState);
    if (mb) {
      i = mb.next;
      blocks.push({ t: 'math', tex: mb.tex, raw: mb.raw });
      continue;
    }
    const sp = spoilerBlockAt(lines, i);
    if (sp) {
      i = sp.next;
      blocks.push({ t: 'spoiler', lines: sp.body, body: sp.body.join('\n') });
      continue;
    }
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]);
      i += 2; // skip header + separator
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && !/^\s*$/.test(lines[i])) {
        if (!TABLE_SEP_RE.test(lines[i])) rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push({ t: 'table', headers, rows });
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      nextOlNum = 1;
      blocks.push({ t: 'h', level: h[1].length, text: h[2] });
      i++;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      nextOlNum = 1;
      blocks.push({ t: 'hr' });
      i++;
      continue;
    }
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*[-*•]\s+/, ''));
      blocks.push({ t: 'ul', items });
      continue;
    }
    const olFirst = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (olFirst) {
      const firstParsed = parseInt(olFirst[1], 10) || 1;
      const start = firstParsed > 1 ? firstParsed : nextOlNum;
      const items: string[] = [];
      const subLists: Record<number, string[]> = {};
      while (i < lines.length) {
        const m = /^\s*\d+[.)]\s+(.*)$/.exec(lines[i]);
        if (!m) break;
        const idx = items.length;
        items.push(m[1]);
        i++;
        // Skip blank lines immediately after an ordered list item if bullet sub-items or the next ordered item follow
        let look = i;
        while (look < lines.length && /^\s*$/.test(lines[look])) look++;
        if (look < lines.length && /^\s*[-*•]\s+/.test(lines[look])) {
          i = look;
          const bullets: string[] = [];
          while (i < lines.length) {
            if (/^\s*[-*•]\s+/.test(lines[i])) {
              bullets.push(lines[i++].replace(/^\s*[-*•]\s+/, ''));
            } else if (/^\s*$/.test(lines[i])) {
              let k = i;
              while (k < lines.length && /^\s*$/.test(lines[k])) k++;
              if (k < lines.length && /^\s*[-*•]\s+/.test(lines[k])) {
                i = k;
              } else {
                break;
              }
            } else {
              break;
            }
          }
          if (bullets.length) subLists[idx] = bullets;
        }
        let nextLook = i;
        while (nextLook < lines.length && /^\s*$/.test(lines[nextLook])) nextLook++;
        if (nextLook < lines.length && /^\s*\d+[.)]\s+/.test(lines[nextLook])) {
          i = nextLook;
        }
      }
      nextOlNum = start + items.length;
      const block: Extract<Block, { t: 'ol' }> = { t: 'ol', items };
      if (start > 1) block.start = start;
      if (Object.keys(subLists).length > 0) block.subLists = subLists;
      blocks.push(block);
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
      blocks.push({ t: 'quote', lines: q });
      continue;
    }
    const p: string[] = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i]) &&
      !/^\s*```/.test(lines[i]) &&
      !mathBlockAt(lines, i, mathState) &&
      !spoilerBlockAt(lines, i) &&
      !isTableStart(lines, i) &&
      !/^#{1,4}\s/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^\s*>/.test(lines[i])
    ) {
      p.push(lines[i++]);
    }
    if (!p.length) p.push(lines[i++]); // never stall on an unclassified line
    nextOlNum = 1;
    blocks.push({ t: 'p', lines: p });
  }
  return blocks;
}

/** Render a multi-line block as ONE inline run so `<spoiler>`/`||` spanning lines still match; `\n` → `<br />`. */
function linesWithBreaks(lines: string[], key: string): ReactNode[] {
  return renderInline(lines.join('\n'), key);
}

export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = parseBlocks(text);
  return (
    <div className={['k-md', className].filter(Boolean).join(' ')}>
      {blocks.map((b, i) => {
        const k = `b${i}`;
        switch (b.t) {
          case 'p':
            return <p key={k}>{linesWithBreaks(b.lines, k)}</p>;
          case 'h': {
            const Tag = (`h${Math.min(4, b.level + 1)}` as 'h2' | 'h3' | 'h4');
            return <Tag key={k}>{renderInline(b.text, k)}</Tag>;
          }
          case 'ul':
            return (
              <ul key={k}>
                {b.items.map((it, j) => (
                  <li key={j}>{renderInline(it, `${k}-${j}`)}</li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={k} start={b.start && b.start > 1 ? b.start : undefined}>
                {b.items.map((it, j) => (
                  <li key={j}>
                    {renderInline(it, `${k}-${j}`)}
                    {b.subLists?.[j]?.length ? (
                      <ul>
                        {b.subLists[j].map((sub, sj) => (
                          <li key={sj}>{renderInline(sub, `${k}-${j}-s${sj}`)}</li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ol>
            );
          case 'quote':
            return <blockquote key={k}>{linesWithBreaks(b.lines, k)}</blockquote>;
          case 'code':
            return (
              <pre key={k} className="k-code" data-lang={b.lang || undefined}>
                <code>{b.text}</code>
              </pre>
            );
          case 'math':
            return <MathFormula key={k} tex={b.tex} raw={b.raw} display />;
          case 'spoiler':
            return (
              <div key={k} className="k-spoiler-block">
                <Spoiler block>{linesWithBreaks(b.lines, k)}</Spoiler>
              </div>
            );
          case 'table':
            return (
              <div key={k} className="k-table-wrap">
                <table className="k-table">
                  <thead>
                    <tr>
                      {b.headers.map((h, cIdx) => (
                        <th key={cIdx}>{renderInline(h, `${k}-th${cIdx}`)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        {b.headers.map((_, cIdx) => (
                          <td key={cIdx}>{renderInline(row[cIdx] ?? '', `${k}-td${rIdx}-${cIdx}`)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'hr':
            return <hr key={k} />;
        }
      })}
    </div>
  );
}
