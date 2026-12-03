/**
 * Format staged choice values plus an optional user note into the wire message text.
 * - Single choice: `choice`
 * - Multiple choices: `${prefix}${choices.join(sep)}`
 * - Non-empty note: appended after a blank line (`\n\n`).
 */
export function formatPickedMessage(choices: readonly string[], note: string, prefix: string, sep: string): string {
  const cleaned = choices.map((c) => c.trim()).filter(Boolean);
  const pickLine =
    cleaned.length === 0 ? '' : cleaned.length === 1 ? cleaned[0]! : prefix + cleaned.join(sep);
  const trimmedNote = note.trim();
  if (!pickLine) return trimmedNote;
  return trimmedNote ? `${pickLine}\n\n${trimmedNote}` : pickLine;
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
