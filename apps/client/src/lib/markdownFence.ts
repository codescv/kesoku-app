/**
 * Shared CommonMark §4.5 fenced code block helpers used by both Diary and Notes
 * Markdown parsers/serializers.
 *
 * - Opening fence: 0–3 leading spaces, followed by either:
 *   - 3+ backticks whose info string contains NO backticks (prevents inline
 *     triple-backtick code spans like `` ```code``` `` from opening a multiline fence), or
 *   - 3+ tildes (info strings on tilde fences may contain backticks).
 * - Closing fence: 0–3 leading spaces, at least as many of the same fence character,
 *   and only optional trailing whitespace.
 */
export const FENCE_OPEN_RE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;

export interface MarkdownFenceState {
  char: '`' | '~';
  len: number;
}

/** Match an opening CommonMark code fence line, or return `null` if the line does not open one. */
export function matchFenceOpen(line: string): MarkdownFenceState | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const marker = m[1]!;
  return { char: marker[0] as '`' | '~', len: marker.length };
}

/** True when `line` closes an active CommonMark code fence. */
export function isFenceClose(line: string, fence: MarkdownFenceState): boolean {
  let i = 0;
  while (i < 3 && i < line.length && line[i] === ' ') i += 1;
  let count = 0;
  while (i < line.length && line[i] === fence.char) {
    count += 1;
    i += 1;
  }
  if (count < fence.len) return false;
  return /^\s*$/.test(line.slice(i));
}

/**
 * Advance a line-by-line CommonMark code-fence state machine.
 * `inFence` is true whenever `line` belongs to a fenced block (opening, interior, or closing line).
 */
export function stepFenceLine(
  line: string,
  fence: MarkdownFenceState | null,
): { inFence: boolean; nextFence: MarkdownFenceState | null } {
  if (fence) {
    return {
      inFence: true,
      nextFence: isFenceClose(line, fence) ? null : fence,
    };
  }
  const opened = matchFenceOpen(line);
  if (opened) {
    return { inFence: true, nextFence: opened };
  }
  return { inFence: false, nextFence: null };
}

/**
 * Append a matching closing fence if `body` leaves a CommonMark fenced code block open.
 * Already-balanced text (including inline triple-backtick code spans) is returned unchanged.
 */
export function closeUnbalancedFence(body: string): string {
  let fence: MarkdownFenceState | null = null;
  for (const line of body.split('\n')) {
    fence = stepFenceLine(line, fence).nextFence;
  }
  if (!fence) return body;
  return `${body}\n${fence.char.repeat(fence.len)}`;
}
