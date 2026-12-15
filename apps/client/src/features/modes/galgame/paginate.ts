import type { BilingualSegment, FileSegment, Segment } from '@kesoku/protocol';
import { stripRubyNotation } from '@kesoku/ui';
import type { ChatItem } from '../../../lib/types';
import { scanInlineMathSpans } from '../../segments/Markdown';
import { parseStreaming } from '../../stream/streamParser';

export type StoryPage =
  | { id: string; segIndex: number; kind: 'narration'; markdown: string; speaker: string; streaming?: boolean }
  | { id: string; segIndex: number; kind: 'speech'; seg: BilingualSegment; speaker: string; speechIndex: number; showSpeaker: boolean; showVoice: boolean }
  | {
      id: string;
      segIndex: number;
      kind: 'streaming-speech';
      jaSource: string;
      jaPlain: string;
      zh?: string;
      closed: boolean;
      speaker: string;
      speechIndex: number;
      showSpeaker: boolean;
    }
  | { id: string; segIndex: number; kind: 'sticker'; seg: FileSegment; speaker: string };

/** Default weight when container geometry is not yet measured (initial mount / jsdom). */
export const DEFAULT_PAGE_WEIGHT = 72;

const FULL_WIDTH_RE = /[\u2e80-\u9fff\uf900-\ufaff\u3000-\u30ff\uff00-\uffef]/;
const ATOMIC_BLOCK_RE = /(```|^\s*\$\$|^\s*\\\[|^\s*(?:[-*+]|\d+[.)])\s|^\s*>|^\s*#{1,6}\s|^\|.*\|)/m;

/** Strip non-content markdown delimiters so emphasis markers do not skew length estimates. */
function stripFormattingForWeight(text: string): string {
  return text.replace(/(\*\*|__|~~|`|\|\|)/g, '').replace(/<br\s*\/?>/gi, '\n');
}

/**
 * Visual width estimate of prose text measured in full-width CJK character units.
 * Full-width CJK / Japanese / full-width punctuation count as 1.0; ASCII/half-width count as 0.55; newlines add line cost.
 */
export function visualWeight(text: string): number {
  const clean = stripFormattingForWeight(text).trim();
  if (!clean) return 0;
  let w = 0;
  for (const ch of clean) {
    if (ch === '\n') w += 6;
    else w += FULL_WIDTH_RE.test(ch) ? 1 : 0.55;
  }
  return w;
}

/**
 * Compute target visual weight per page from the measured `.gg-box-body` dimensions and active narration font size.
 * Falls back to {@link DEFAULT_PAGE_WEIGHT} when layout dimensions are 0 (initial mount or jsdom).
 */
export function computePageBudget(bodyW: number, bodyH: number, fontSizePx: number): number {
  if (!Number.isFinite(bodyW) || !Number.isFinite(bodyH) || bodyW <= 0 || bodyH <= 0) return DEFAULT_PAGE_WEIGHT;
  const fs = Number.isFinite(fontSizePx) && fontSizePx > 0 ? fontSizePx : 16;
  const lineH = fs * 1.6;
  const maxLines = Math.max(2, Math.floor((bodyH - 6) / lineH));
  const charsPerLine = Math.max(12, Math.floor((bodyW - 12) / fs));
  return Math.max(28, Math.floor(maxLines * charsPerLine * 0.8) - 2);
}

/** Build a boolean mask where `protectedMask[i]` is true inside inline markdown spans or HTML break tags. */
function buildProtectedMask(s: string): Uint8Array {
  const mask = new Uint8Array(s.length);
  const mark = (start: number, end: number) => {
    for (let i = start; i < end && i < mask.length; i++) mask[i] = 1;
  };
  const patterns = [/`[^`\n]+`/g, /\*\*[^*\n]+\*\*/g, /__[^_\n]+__/g, /\|\|[\s\S]*?\|\|/g, /\[[^\]\n]+\]\([^)\n]+\)/g, /<br\s*\/?>/gi];
  for (const re of patterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s)) !== null) {
      mark(m.index, m.index + m[0].length);
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  for (const span of scanInlineMathSpans(s)) {
    mark(span.start, span.end);
  }
  return mask;
}

const CLOSING_QUOTES_RE = /^[」』"'）)】》〉〕]+/;
const SENTENCE_END_CHARS = new Set(['。', '！', '？', '!', '?', '…']);
const CLAUSE_END_CHARS = new Set(['，', '、', '；', ',', ';']);

function splitAtUnprotectedBoundaries(text: string, endChars: Set<string>): string[] {
  const mask = buildProtectedMask(text);
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    if (!mask[i] && endChars.has(text[i]!)) {
      let j = i + 1;
      while (j < text.length && !mask[j] && endChars.has(text[j]!)) j++;
      const rest = text.slice(j);
      const quoteMatch = CLOSING_QUOTES_RE.exec(rest);
      if (quoteMatch) j += quoteMatch[0].length;
      const chunk = text.slice(start, j).trim();
      if (chunk) parts.push(chunk);
      while (j < text.length && /\s/.test(text[j]!)) j++;
      start = j;
      i = j;
      continue;
    }
    i++;
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts.length ? parts : [text];
}

function splitLongClause(clause: string, maxWeight: number): string[] {
  if (visualWeight(clause) <= maxWeight) return [clause];
  const mask = buildProtectedMask(clause);
  const out: string[] = [];
  let start = 0;
  while (start < clause.length) {
    if (visualWeight(clause.slice(start)) <= maxWeight) {
      const tail = clause.slice(start).trim();
      if (tail) out.push(tail);
      break;
    }
    let w = 0;
    let lastCut = -1;
    let lastSpaceCut = -1;
    let i = start;
    while (i < clause.length) {
      const ch = clause[i]!;
      w += ch === '\n' ? 6 : FULL_WIDTH_RE.test(ch) ? 1 : 0.55;
      if (!mask[i]) {
        if (/\s/.test(ch)) lastSpaceCut = i + 1;
        else lastCut = i + 1;
      }
      if (w >= maxWeight && (lastCut > start || lastSpaceCut > start)) break;
      i++;
    }
    const cut = lastSpaceCut > start ? lastSpaceCut : lastCut > start ? lastCut : i;
    if (cut <= start) {
      // Single giant protected span that exceeds budget: emit unbroken rather than corrupting markdown syntax.
      const tail = clause.slice(start).trim();
      if (tail) out.push(tail);
      break;
    }
    const piece = clause.slice(start, cut).trim();
    if (piece) out.push(piece);
    start = cut;
    while (start < clause.length && /\s/.test(clause[start]!)) start++;
  }
  return out.length ? out : [clause];
}

function splitParagraphToUnits(para: string, maxWeight: number): string[] {
  if (visualWeight(para) <= maxWeight) return [para];
  const sentences = splitAtUnprotectedBoundaries(para, SENTENCE_END_CHARS);
  const units: string[] = [];
  for (const s of sentences) {
    if (visualWeight(s) <= maxWeight) {
      units.push(s);
    } else {
      const clauses = splitAtUnprotectedBoundaries(s, CLAUSE_END_CHARS);
      for (const c of clauses) {
        if (visualWeight(c) <= maxWeight) units.push(c);
        else units.push(...splitLongClause(c, maxWeight));
      }
    }
  }
  return units;
}

function greedyPack(units: string[], sep: string, maxWeight: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const u of units) {
    if (!cur) {
      cur = u;
      continue;
    }
    const candidate = `${cur}${sep}${u}`;
    if (visualWeight(candidate) <= maxWeight) {
      cur = candidate;
    } else {
      out.push(cur);
      cur = u;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Split markdown into blank-line-separated blocks while keeping fenced code and display math blocks intact. */
function splitBlocks(markdown: string): string[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  let inDollarMath = false;
  let inBracketMath = false;
  const flush = () => {
    const joined = buf.join('\n').trim();
    if (joined) blocks.push(joined);
    buf = [];
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inDollarMath && !inBracketMath && trimmed.startsWith('```')) {
      inFence = !inFence;
    } else if (!inFence) {
      if (inDollarMath) {
        if (/(?<!\\)\$\$[ \t]*$/.test(line)) inDollarMath = false;
      } else if (inBracketMath) {
        if (/(?<!\\)\\\][ \t]*$/.test(line)) inBracketMath = false;
      } else if (/^\s*\$\$/.test(line) && !/^\s*\$\$.*\$\$\s*$/.test(line)) {
        inDollarMath = true;
      } else if (/^\s*\\\[/.test(line) && !/^\s*\\\[.*\\\]\s*$/.test(line)) {
        inBracketMath = true;
      }
    }
    if (!inFence && !inDollarMath && !inBracketMath && !trimmed) {
      flush();
    } else {
      buf.push(line);
    }
  }
  flush();
  return blocks;
}

function isAtomicBlock(block: string): boolean {
  return ATOMIC_BLOCK_RE.test(block) || block.includes('||');
}

/**
 * Split narration markdown into visual-novel pages sized to fit comfortably in a fixed-height textbox.
 * Code fences, lists, tables, blockquotes, headings, and spoilers are never broken mid-block.
 */
export function splitNarrationMarkdown(markdown: string, maxWeight: number): string[] {
  const trimmed = markdown.trim();
  if (!trimmed) return [];
  const budget = Math.max(24, maxWeight);
  const blocks = splitBlocks(trimmed);
  const pages: string[] = [];
  let proseCarry = '';

  const flushCarry = () => {
    if (proseCarry) {
      pages.push(proseCarry);
      proseCarry = '';
    }
  };

  for (const block of blocks) {
    if (isAtomicBlock(block)) {
      flushCarry();
      pages.push(block);
      continue;
    }
    const units = splitParagraphToUnits(block, budget);
    const packed = greedyPack(units, '', budget);
    for (let i = 0; i < packed.length; i++) {
      const chunk = packed[i]!;
      // Pack small consecutive prose blocks together (separated by \n\n) if they easily share a page.
      if (i === 0 && packed.length === 1 && proseCarry) {
        const joined = `${proseCarry}\n\n${chunk}`;
        if (visualWeight(joined) + 6 <= budget) {
          proseCarry = joined;
          continue;
        }
      }
      flushCarry();
      if (i === packed.length - 1) proseCarry = chunk;
      else pages.push(chunk);
    }
  }
  flushCarry();
  return pages;
}

export interface BuildStoryPagesOpts {
  turnItem: ChatItem | undefined;
  personaName?: string;
  defaultSpeaker: string;
  headerVoiceSeg: BilingualSegment | null;
  maxWeight: number;
  resolveSpeaker: (segSpeaker: unknown, item: ChatItem | undefined, personaName?: string) => string;
  hasVoice: (seg: BilingualSegment) => boolean;
}

/** Flatten a turn's story segments (`text`, `bilingual`, `file` stickers) into ordered visual-novel pages. */
export function buildStoryPages(
  segs: Array<Extract<Segment, { type: 'text' | 'bilingual' | 'file' }>>,
  opts: BuildStoryPagesOpts,
): StoryPage[] {
  const pages: StoryPage[] = [];
  const speeches = segs.filter((s): s is BilingualSegment => s.type === 'bilingual');
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    if (s.type === 'text') {
      const chunks = splitNarrationMarkdown(s.markdown, opts.maxWeight);
      chunks.forEach((markdown, ci) => {
        pages.push({
          id: `t-${i}-${ci}`,
          segIndex: i,
          kind: 'narration',
          markdown,
          speaker: opts.defaultSpeaker,
        });
      });
    } else if (s.type === 'bilingual') {
      const spIdx = speeches.indexOf(s);
      const segSpeaker = opts.resolveSpeaker(s.speaker, opts.turnItem, opts.personaName);
      const prevSpeaker = spIdx > 0 ? opts.resolveSpeaker(speeches[spIdx - 1]!.speaker, opts.turnItem, opts.personaName) : opts.defaultSpeaker;
      pages.push({
        id: `b-${i}`,
        segIndex: i,
        kind: 'speech',
        seg: s,
        speaker: segSpeaker,
        speechIndex: spIdx,
        showSpeaker: spIdx > 0 && segSpeaker !== prevSpeaker,
        showVoice: opts.hasVoice(s) && s !== opts.headerVoiceSeg,
      });
    } else {
      pages.push({
        id: `f-${i}`,
        segIndex: i,
        kind: 'sticker',
        seg: s,
        speaker: opts.defaultSpeaker,
      });
    }
  }
  return pages;
}

export function stripQuotes(s: string): string {
  return s.replace(/^[「『"']+/, '').replace(/[」』"']+$/, '');
}

/** Strip an incomplete trailing `<ruby>` / `<rt>` / HTML tag so raw markup never flashes mid-stream. */
export function sanitizeStreamingRuby(s: string): string {
  const cleaned = s.replace(/<[^>]*$/, '');
  const lastOpen = cleaned.toLowerCase().lastIndexOf('<ruby>');
  if (lastOpen >= 0 && !cleaned.slice(lastOpen).toLowerCase().includes('</ruby>')) {
    const tail = cleaned
      .slice(lastOpen + 6)
      .replace(/<rp>[^<]*<\/rp>/gi, '')
      .replace(/<rt>[\s\S]*$/i, '');
    return cleaned.slice(0, lastOpen) + tail.replace(/<[^>]*$/, '');
  }
  return cleaned;
}

export interface BuildStreamingPagesOpts {
  personaName?: string;
  defaultSpeaker: string;
  maxWeight: number;
  resolveSpeaker: (segSpeaker: unknown, item: ChatItem | undefined, personaName?: string) => string;
  isSticker?: (ref: string) => boolean;
}

/** Flatten an in-progress stream directly into ordered visual-novel pages without waiting for `message.final`. */
export function buildStreamingStoryPages(streamText: string, opts: BuildStreamingPagesOpts): StoryPage[] {
  if (!streamText) return [];
  const blocks = parseStreaming(streamText);
  const pages: StoryPage[] = [];
  let speechIdx = 0;
  let prevSpeaker = opts.defaultSpeaker;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (b.kind === 'text') {
      if (!b.text.trim()) continue;
      const chunks = splitNarrationMarkdown(b.text, opts.maxWeight);
      chunks.forEach((markdown, ci) => {
        pages.push({
          id: `st-${i}-${ci}`,
          segIndex: i,
          kind: 'narration',
          markdown,
          speaker: opts.defaultSpeaker,
          streaming: true,
        });
      });
    } else if (b.kind === 'bilingual') {
      const rawJa = stripQuotes((b.ruby && b.ruby.trim()) || b.ja || '');
      const safeJa = b.closed ? rawJa : sanitizeStreamingRuby(rawJa);
      if (!safeJa.trim()) continue;
      const spIdx = speechIdx;
      const segSpeaker = opts.resolveSpeaker(b.speaker, undefined, opts.personaName);
      const showSpeaker = spIdx > 0 && segSpeaker !== prevSpeaker;
      prevSpeaker = segSpeaker;
      speechIdx++;
      pages.push({
        id: `sb-${i}`,
        segIndex: i,
        kind: 'streaming-speech',
        jaSource: safeJa,
        jaPlain: stripRubyNotation(safeJa),
        ...(b.zh && b.zh.trim() ? { zh: b.zh } : {}),
        closed: b.closed,
        speaker: segSpeaker,
        speechIndex: spIdx,
        showSpeaker,
      });
    } else if (b.kind === 'media' && b.media === 'file' && opts.isSticker?.(b.ref)) {
      pages.push({
        id: `sf-${i}`,
        segIndex: i,
        kind: 'sticker',
        seg: { type: 'file', ref: b.ref },
        speaker: opts.defaultSpeaker,
      });
    }
  }
  return pages;
}
