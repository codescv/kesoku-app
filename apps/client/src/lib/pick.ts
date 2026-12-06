/** Canonical wire prefix & separator for multi-choice replies across all UI locales. */
export const CANONICAL_PICK_PREFIX = '选择：';
export const CANONICAL_PICK_SEP = '；';
/** Maximum characters per choice string enforced by the engine's `_validate_choices_list`. */
export const MAX_WIRE_CHOICE_CHARS = 500;

const PICK_PREFIX_RE = /^(?:选择：|Selected:\s*|選択：)/;

export interface PickChoiceInput {
  value: string;
  label?: string;
  subtitle?: string;
}

/**
 * Format one picked option into the user-visible choice text.
 * - Uses `value` unchanged when `subtitle` is empty or already contained in `value`.
 * - Appends `（${subtitle}）` when `subtitle` is non-empty and not already present in `value`
 *   (collapsing internal line breaks so multi-choice lines stay single-paragraph).
 */
export function formatChoiceText(item: string | PickChoiceInput): string {
  if (typeof item === 'string') return item.trim();
  const value = item.value.trim();
  const rawSub = (item.subtitle ?? '').trim();
  if (!rawSub) return value;
  const sub = rawSub.replace(/\s+/g, ' ').trim();
  if (!value) return sub;
  const normValue = value.replace(/\s+/g, ' ');
  if (value.includes(rawSub) || (sub && (value.includes(sub) || normValue.includes(sub)))) return value;
  return sub ? `${value}（${sub}）` : value;
}

/**
 * Clamp a formatted choice string to the engine's per-choice wire limit (`500` chars).
 * Leaves strings within the limit untouched and avoids splitting UTF-16 surrogate pairs.
 */
export function clampChoiceForWire(choice: string, maxChars = MAX_WIRE_CHOICE_CHARS): string {
  const trimmed = choice.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 1) return trimmed.slice(0, Math.max(0, maxChars));
  let head = trimmed.slice(0, maxChars - 1);
  const lastCode = head.charCodeAt(head.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    head = head.slice(0, -1);
  }
  return head.trimEnd() + '…';
}

/**
 * Format staged choice items/values plus an optional user note into the wire message text.
 * - Single choice: `choice`
 * - Multiple choices: `${prefix}${choices.join(sep)}`
 * - Non-empty note: appended after a blank line (`\n\n`).
 */
export function formatPickedMessage(
  choices: ReadonlyArray<string | PickChoiceInput>,
  note = '',
  prefix = CANONICAL_PICK_PREFIX,
  sep = CANONICAL_PICK_SEP,
): string {
  const cleaned = choices.map(formatChoiceText).filter(Boolean);
  const pickLine =
    cleaned.length === 0 ? '' : cleaned.length === 1 ? cleaned[0]! : prefix + cleaned.join(sep);
  const trimmedNote = note.trim();
  if (!pickLine) return trimmedNote;
  return trimmedNote ? `${pickLine}\n\n${trimmedNote}` : pickLine;
}

function splitChoicesRespectingParens(body: string): string[] {
  const asciiStack: number[] = [];
  const fullStack: number[] = [];
  const openers = new Set<number>();
  const closers = new Set<number>();
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '(') {
      asciiStack.push(i);
    } else if (ch === ')' && asciiStack.length > 0) {
      openers.add(asciiStack.pop()!);
      closers.add(i);
    } else if (ch === '（') {
      fullStack.push(i);
    } else if (ch === '）' && fullStack.length > 0) {
      openers.add(fullStack.pop()!);
      closers.add(i);
    }
  }
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (openers.has(i)) {
      depth += 1;
      continue;
    }
    if (closers.has(i)) {
      if (depth > 0) depth -= 1;
      continue;
    }
    const ch = body[i]!;
    if ((ch === '；' || ch === ';') && depth === 0) {
      const part = body.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Extract multi-choice picks from the first paragraph of a legacy/plain-text user message.
 * Only inspects the first paragraph (before `\n\n`) so an appended note is never mixed into choices,
 * and ignores `；`/`;` inside balanced `(...)` / `（...）` subtitle parentheses.
 */
export function extractPickedFromText(text: string): string[] | null {
  const firstPara = text.trim().split(/\r?\n\r?\n/, 1)[0] ?? '';
  if (!firstPara) return null;
  const match = PICK_PREFIX_RE.exec(firstPara);
  if (!match) return null;
  const choices = splitChoicesRespectingParens(firstPara.slice(match[0].length));
  return choices.length ? choices : null;
}

/** True only for desktop pointer-fine mouse clicks (never touch or keyboard activation). */
export function isFinePointerClick(e?: { detail?: number } | null): boolean {
  if (!e || typeof e.detail !== 'number' || e.detail <= 0) return false;
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(pointer: fine)').matches;
}

let pickFocusSeq = 0;

/** Monotonic focus tick emitted only on desktop fine-pointer mouse clicks. */
export function nextPickFocusTick(e?: { detail?: number } | null): number | undefined {
  if (!isFinePointerClick(e)) return undefined;
  pickFocusSeq += 1;
  return pickFocusSeq;
}
