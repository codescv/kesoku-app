/** Canonical wire prefix & separator for multi-choice replies across all UI locales. */
export const CANONICAL_PICK_PREFIX = '选择：';
export const CANONICAL_PICK_SEP = '；';

const PICK_PREFIX_RE = /^(?:选择：|Selected:\s*|選択：)/;

/**
 * Format staged choice values plus an optional user note into the wire message text.
 * - Single choice: `choice`
 * - Multiple choices: `${prefix}${choices.join(sep)}`
 * - Non-empty note: appended after a blank line (`\n\n`).
 */
export function formatPickedMessage(
  choices: readonly string[],
  note = '',
  prefix = CANONICAL_PICK_PREFIX,
  sep = CANONICAL_PICK_SEP,
): string {
  const cleaned = choices.map((c) => c.trim()).filter(Boolean);
  const pickLine =
    cleaned.length === 0 ? '' : cleaned.length === 1 ? cleaned[0]! : prefix + cleaned.join(sep);
  const trimmedNote = note.trim();
  if (!pickLine) return trimmedNote;
  return trimmedNote ? `${pickLine}\n\n${trimmedNote}` : pickLine;
}

/**
 * Extract multi-choice picks from the first paragraph of a legacy/plain-text user message.
 * Only inspects the first paragraph (before `\n\n`) so an appended note is never mixed into choices.
 */
export function extractPickedFromText(text: string): string[] | null {
  const firstPara = text.trim().split(/\r?\n\r?\n/, 1)[0] ?? '';
  if (!firstPara) return null;
  const match = PICK_PREFIX_RE.exec(firstPara);
  if (!match) return null;
  const choices = firstPara
    .slice(match[0].length)
    .split(/[；;]/)
    .map((s) => s.trim())
    .filter(Boolean);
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
