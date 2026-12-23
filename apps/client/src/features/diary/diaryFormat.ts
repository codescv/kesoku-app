import { t as tGlobal } from '@kesoku/ui';

export interface DiaryEntry {
  id: string;
  timestamp: string;
  body: string;
}

export interface ParsedDiaryDocument {
  /** Preserved leading `# YYYY-MM-DD ...` heading text (without `# `), or null if absent. */
  dayTitle: string | null;
  entries: DiaryEntry[];
}

export interface CalendarCell {
  dateKey: string;
  day: number;
  inMonth: boolean;
}

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_KEY_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/i;
// CommonMark §4.5: backtick fence info strings may not contain backticks (prevents `` ```code``` `` opening a fence).
const FENCE_OPEN_RE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const HR_LINE_RE = /^ {0,3}---+\s*$/;
const DAY_TITLE_RE = /^#\s+(\d{4}-\d{2}-\d{2}(?:\s+.*)?)$/;
const ENTRY_HEADER_RE =
  /^###\s+((?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s]+\d{1,2}:\d{2}(?::\d{2})?)?|\d{1,2}:\d{2}(?::\d{2})?)(?:\s+.*)?|日记|Diary|日記)\s*$/u;

export const DIARY_DRAFT_STORAGE_PREFIX = 'kesoku.diary.draft:';
const MAX_DRAFT_AGE_MS = 30 * 24 * 60 * 60 * 1000;

interface StoredDiaryDraft {
  text: string;
  updatedAt: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Local calendar date key (`YYYY-MM-DD`) in the user's current timezone (never UTC-shifted). */
export function formatLocalDateKey(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Local `HH:mm` timestamp for a diary entry. */
export function formatDiaryTime(d = new Date()): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Parse a strict `YYYY-MM-DD` key into a local Date (noon to avoid DST edge cases), or null if invalid. */
export function parseDateKey(key: string): Date | null {
  const m = DATE_KEY_RE.exec(key);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
  return d;
}

export function isValidDateKey(key: string): boolean {
  return parseDateKey(key) !== null;
}

export function isValidMonthKey(key: string): boolean {
  return MONTH_KEY_RE.test(key);
}

export function monthKeyOf(dateKey: string): string {
  return dateKey.slice(0, 7);
}

/** Shift a `YYYY-MM-DD` date key by `deltaDays` in local calendar arithmetic. */
export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const d = parseDateKey(dateKey);
  if (!d) return dateKey;
  const shifted = new Date(d.getFullYear(), d.getMonth(), d.getDate() + deltaDays, 12, 0, 0, 0);
  return formatLocalDateKey(shifted);
}

/** Shift a `YYYY-MM` month key by `deltaMonths`. */
export function shiftMonthKey(monthKey: string, deltaMonths: number): string {
  const m = MONTH_KEY_RE.exec(monthKey);
  if (!m) return monthKey;
  const d = new Date(Number(m[1]), Number(m[2]) - 1 + deltaMonths, 1, 12, 0, 0, 0);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

/** Canonical workspace-relative path for a diary day: `diary/YYYY-MM/YYYY-MM-DD.md`. */
export function diaryRelPath(dateKey: string): string {
  return `diary/${monthKeyOf(dateKey)}/${dateKey}.md`;
}

/** Extract a valid `YYYY-MM-DD` date key from a diary filename like `2026-12-22.md`. */
export function extractDateKeyFromFileName(name: string): string | null {
  const m = DATE_FILE_RE.exec(name.trim());
  if (!m) return null;
  return isValidDateKey(m[1]!) ? m[1]! : null;
}

/** Monday-first weekday index (`0 = Mon ... 6 = Sun`) for a valid `YYYY-MM-DD` key. */
export function weekdayIndexMonFirst(dateKey: string): 0 | 1 | 2 | 3 | 4 | 5 | 6 {
  const d = parseDateKey(dateKey);
  if (!d) return 0;
  return ((d.getDay() + 6) % 7) as 0 | 1 | 2 | 3 | 4 | 5 | 6;
}

/** Build Monday-first calendar cells for `YYYY-MM` (complete weeks, 28–42 cells). */
export function buildMonthGrid(monthKey: string): CalendarCell[] {
  const m = MONTH_KEY_RE.exec(monthKey);
  if (!m) return [];
  const year = Number(m[1]);
  const monthIdx = Number(m[2]) - 1;
  const firstOfMonth = new Date(year, monthIdx, 1, 12, 0, 0, 0);
  const leading = (firstOfMonth.getDay() + 6) % 7; // Mon=0 .. Sun=6
  const daysInMonth = new Date(year, monthIdx + 1, 0, 12, 0, 0, 0).getDate();
  const totalCells = Math.ceil((leading + daysInMonth) / 7) * 7;

  const cells: CalendarCell[] = [];
  for (let i = 0; i < totalCells; i += 1) {
    const dayOffset = i - leading;
    const d = new Date(year, monthIdx, 1 + dayOffset, 12, 0, 0, 0);
    cells.push({
      dateKey: formatLocalDateKey(d),
      day: d.getDate(),
      inMonth: d.getMonth() === monthIdx && d.getFullYear() === year,
    });
  }
  return cells;
}

function parseStoredDraft(raw: string): StoredDiaryDraft | null {
  if (!raw.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as { text?: unknown }).text === 'string' &&
      typeof (parsed as { updatedAt?: unknown }).updatedAt === 'number' &&
      Number.isFinite((parsed as { updatedAt: number }).updatedAt)
    ) {
      return {
        text: (parsed as { text: string }).text,
        updatedAt: (parsed as { updatedAt: number }).updatedAt,
      };
    }
  } catch {
    // Legacy plain-text draft that happened to begin with '{'.
  }
  return null;
}

/** Read a locally cached unsent diary draft for `dateKey` (supports JSON and legacy plain strings). */
export function readDiaryDraft(dateKey: string): string {
  try {
    const raw = globalThis.localStorage?.getItem(`${DIARY_DRAFT_STORAGE_PREFIX}${dateKey}`);
    if (raw === null || raw === undefined) return '';
    const structured = parseStoredDraft(raw);
    return structured ? structured.text : raw;
  } catch {
    return '';
  }
}

/**
 * Persist or clear a local unsent diary draft as `{ text, updatedAt }` and prune stale drafts
 * whose `updatedAt` (or legacy dateKey fallback) is older than 30 days. Never prunes `dateKey`.
 */
export function writeDiaryDraft(
  dateKey: string,
  text: string,
  today = formatLocalDateKey(),
  nowMs = Date.now(),
): void {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return;
    const key = `${DIARY_DRAFT_STORAGE_PREFIX}${dateKey}`;
    if (text) {
      const payload: StoredDiaryDraft = { text, updatedAt: nowMs };
      storage.setItem(key, JSON.stringify(payload));
    } else {
      storage.removeItem(key);
    }

    const legacyCutoffDate = shiftDateKey(today, -30);
    const toRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (!k || !k.startsWith(DIARY_DRAFT_STORAGE_PREFIX)) continue;
      if (k === key) continue;
      const dk = k.slice(DIARY_DRAFT_STORAGE_PREFIX.length);
      if (!isValidDateKey(dk)) {
        toRemove.push(k);
        continue;
      }
      const raw = storage.getItem(k);
      if (raw === null) continue;
      const structured = parseStoredDraft(raw);
      if (structured) {
        if (nowMs - structured.updatedAt > MAX_DRAFT_AGE_MS) toRemove.push(k);
      } else if (dk < legacyCutoffDate) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) storage.removeItem(k);
  } catch {
    /* localStorage unavailable */
  }
}

/** Clear all locally cached diary drafts (called on logout / account switch). */
export function clearDiaryDrafts(): void {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return;
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.startsWith(DIARY_DRAFT_STORAGE_PREFIX)) keys.push(k);
    }
    for (const k of keys) storage.removeItem(k);
  } catch {
    /* localStorage unavailable */
  }
}

function parseEntryHeader(line: string): string | null {
  // CommonMark §4.2: ATX headings may have at most 0–3 leading spaces (4+ spaces or a leading tab is an indented code block).
  const m = ENTRY_HEADER_RE.exec(line.replace(/^ {0,3}/, '').trimEnd());
  if (!m) return null;
  return (m[1] ?? '').trim() || tGlobal('diary.defaultLabel');
}

function closeUnbalancedFence(body: string): string {
  let fence: { char: string; len: number } | null = null;
  for (const line of body.split('\n')) {
    if (fence) {
      const closeRe = new RegExp(`^ {0,3}${fence.char}{${fence.len},}\\s*$`);
      if (closeRe.test(line)) fence = null;
      continue;
    }
    const fm = FENCE_OPEN_RE.exec(line);
    if (fm) {
      const marker = fm[1]!;
      fence = { char: marker[0]!, len: marker.length };
    }
  }
  if (!fence) return body;
  return `${body}\n${fence.char.repeat(fence.len)}`;
}

function trimBlankLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && /^\s*$/.test(lines[start]!)) start += 1;
  while (end > start && /^\s*$/.test(lines[end - 1]!)) end -= 1;
  return lines.slice(start, end);
}

/** True only when the entire string consists exclusively of whitespace and HTML comments. */
function isHtmlCommentsOnly(s: string): boolean {
  return s.replace(/<!--[\s\S]*?-->/g, '').trim() === '';
}

function nextNonBlankLine(lines: string[], fromIdx: number): string | null {
  for (let i = fromIdx; i < lines.length; i += 1) {
    if (!/^\s*$/.test(lines[i]!)) return lines[i]!;
  }
  return null;
}

/**
 * Parse a day's diary Markdown (`$AWD/diary/YYYY-MM/YYYY-MM-DD.md`) into its optional day title
 * (`# YYYY-MM-DD ...`) and structured entry cards.
 * - Preserves custom `# YYYY-MM-DD <subtitle>` titles across round-trips.
 * - Preserves Markdown inside cards (including Setext H2 `Title\n---`, horizontal rules `---`
 *   between paragraphs of a timestamped card, HTML comments bounding real prose, and fenced code blocks).
 */
export function parseDiaryDocument(raw: string): ParsedDiaryDocument {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return { dayTitle: null, entries: [] };

  let lines = normalized.split('\n');
  // Strip optional leading blank lines and preserve a leading `# YYYY-MM-DD ...` date title line.
  let firstIdx = 0;
  while (firstIdx < lines.length && /^\s*$/.test(lines[firstIdx]!)) firstIdx += 1;
  let dayTitle: string | null = null;
  if (firstIdx < lines.length) {
    const tm = DAY_TITLE_RE.exec(lines[firstIdx]!.trim());
    if (tm) {
      dayTitle = tm[1]!.trim();
      lines = lines.slice(firstIdx + 1);
    }
  }

  const rawBlocks: string[][] = [];
  let current: string[] = [];
  let currentHasHeader = false;
  let fence: { char: string; len: number } | null = null;

  const flush = () => {
    const trimmed = trimBlankLines(current);
    current = [];
    currentHasHeader = false;
    if (!trimmed.length) return;
    const joined = trimmed.join('\n').trim();
    if (!joined || isHtmlCommentsOnly(joined)) return;
    rawBlocks.push(trimmed);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fence) {
      current.push(line);
      const closeRe = new RegExp(`^ {0,3}${fence.char}{${fence.len},}\\s*$`);
      if (closeRe.test(line)) fence = null;
      continue;
    }

    const fm = FENCE_OPEN_RE.exec(line);
    if (fm) {
      const marker = fm[1]!;
      fence = { char: marker[0]!, len: marker.length };
      current.push(line);
      continue;
    }

    if (HR_LINE_RE.test(line)) {
      const prevLine = current.length > 0 ? current[current.length - 1]! : '';
      const prevIsBlank = current.length === 0 || /^\s*$/.test(prevLine);
      if (prevIsBlank) {
        const nextLine = nextNonBlankLine(lines, i + 1);
        const nextIsEntryHeader = nextLine !== null && parseEntryHeader(nextLine) !== null;
        // For timestamped cards, only split on `---` when followed by another entry header (or EOF)
        // so internal horizontal rules inside an entry survive round-tripping.
        // For headerless prose blocks, split on blank-line-preceded `---` (preserving Setext H2).
        if (!currentHasHeader || nextLine === null || nextIsEntryHeader) {
          flush();
          continue;
        }
      }
    }

    if (parseEntryHeader(line) !== null) {
      const hasContent = current.some((l) => !/^\s*$/.test(l));
      if (hasContent) {
        flush();
      }
      currentHasHeader = true;
    }

    current.push(line);
  }
  flush();

  const fallback = tGlobal('diary.defaultLabel');
  const entries = rawBlocks.map((blockLines, idx) => {
    const hdr = parseEntryHeader(blockLines[0]!);
    if (hdr !== null) {
      const body = trimBlankLines(blockLines.slice(1)).join('\n');
      return {
        id: `diary-${idx}`,
        timestamp: hdr,
        body,
      };
    }
    return {
      id: `diary-${idx}`,
      timestamp: fallback,
      body: blockLines.join('\n'),
    };
  });

  return { dayTitle, entries };
}

/** Convenience wrapper returning only the parsed diary entries for a day file. */
export function parseDiaryDay(raw: string): DiaryEntry[] {
  return parseDiaryDocument(raw).entries;
}

/**
 * Serialize a day's diary entries back into clean, human- & Agent-readable Markdown
 * for `$AWD/diary/YYYY-MM/YYYY-MM-DD.md`. Returns `''` when there are no entries.
 */
export function serializeDiaryDay(items: DiaryEntry[], dateKey: string, dayTitle?: string | null): string {
  if (!items.length) return '';
  const fallback = tGlobal('diary.defaultLabel');
  const heading = (dayTitle ?? '').trim() || dateKey;
  const blocks = items.map((item) => {
    const ts = (item.timestamp || fallback).trim() || fallback;
    const rawBody = item.body.replace(/\r\n?/g, '\n').trim();
    const body = rawBody ? closeUnbalancedFence(rawBody) : '';
    return body ? `### ${ts}\n${body}` : `### ${ts}`;
  });
  return `# ${heading}\n\n${blocks.join('\n\n---\n\n')}\n`;
}
