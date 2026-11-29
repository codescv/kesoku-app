import { registerPlugin } from '@capacitor/core';
import { getUiLocale } from '@kesoku/ui';
import { isNative } from './platform';

export interface SelectionAnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ShareTextOptions {
  text: string;
  title?: string;
  rect?: SelectionAnchorRect;
}

export interface ShareTextResult {
  shared: boolean;
  copiedFallback?: boolean;
}

export interface LookupTermResult {
  presented: boolean;
}

export interface KesokuSelectionPlugin {
  setSystemMenuSuppressed(options: { suppressed: boolean }): Promise<void>;
  copyText(options: { text: string }): Promise<void>;
  shareText(options: ShareTextOptions): Promise<{ shared: boolean; copiedFallback?: boolean }>;
  lookupTerm(options: { text: string }): Promise<LookupTermResult>;
}

const NativeSelection = registerPlugin<KesokuSelectionPlugin>('KesokuSelection');

const KANA_RE = /[\u3040-\u30ff\uff66-\uff9f]/;
const HAN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;
const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff]/;

let lastSuppressed: boolean | null = null;

/** Reset cached suppression state (for unit tests). */
export function resetSelectionBridgeState(): void {
  lastSuppressed = null;
}

/**
 * Ask the native shell (Android ActionMode / iOS UIEditMenu) to suppress or restore the
 * OS floating text-selection menu. Deduplicates consecutive calls with identical state and
 * is a no-op on plain web browsers.
 */
export async function setSystemMenuSuppressed(suppressed: boolean): Promise<void> {
  if (!isNative()) return;
  if (lastSuppressed === suppressed) return;
  lastSuppressed = suppressed;
  try {
    await NativeSelection.setSystemMenuSuppressed({ suppressed });
  } catch {
    // Allow subsequent retries if the native bridge call failed.
    if (lastSuppressed === suppressed) lastSuppressed = null;
  }
}

function copyTextWithExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);

  const prevFocus = document.activeElement as HTMLElement | null;
  let ok = false;
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    ok = typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    textarea.remove();
    if (prevFocus && prevFocus !== textarea && typeof prevFocus.focus === 'function') {
      try {
        prevFocus.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors.
      }
    }
  }
  return ok;
}

/**
 * Copy text to the system clipboard.
 * Uses the native `KesokuSelection.copyText` plugin on Android/iOS, falling back to
 * `navigator.clipboard.writeText` and a hidden textarea `execCommand('copy')`.
 */
export async function copyText(text: string): Promise<void> {
  if (!text) return;
  if (isNative()) {
    try {
      await NativeSelection.copyText({ text });
      return;
    } catch {
      // Fall through to web clipboard APIs.
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to execCommand fallback.
    }
  }
  if (!copyTextWithExecCommand(text)) {
    throw new Error('selection: clipboard copy failed');
  }
}

/**
 * Share text through the OS share sheet (`KesokuSelection.shareText` on native,
 * `navigator.share` on web). Cancelling the web share sheet (`AbortError`) returns
 * `{ shared: false }` without copying. When sharing is unavailable, copies the text to
 * the clipboard and returns `{ shared: false, copiedFallback: true }`.
 */
export async function shareText(options: ShareTextOptions): Promise<ShareTextResult> {
  const text = options.text;
  if (!text) return { shared: false };

  if (isNative()) {
    try {
      const res = await NativeSelection.shareText({
        text,
        ...(options.title ? { title: options.title } : {}),
        ...(options.rect ? { rect: options.rect } : {}),
      });
      return {
        shared: Boolean(res?.shared),
        ...(res?.copiedFallback ? { copiedFallback: true } : {}),
      };
    } catch {
      await copyText(text);
      return { shared: false, copiedFallback: true };
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({
        text,
        ...(options.title ? { title: options.title } : {}),
      });
      return { shared: true };
    } catch (err) {
      if ((err as { name?: string } | null)?.name === 'AbortError') {
        return { shared: false };
      }
      // Fall through to clipboard fallback for NotAllowedError / unsupported environments.
    }
  }

  await copyText(text);
  return { shared: false, copiedFallback: true };
}

/** Build a vendor-neutral Wiktionary search URL matching the selected text script and UI locale. */
export function buildLookupUrl(text: string, locale: string = getUiLocale()): string {
  const query = text.trim().replace(/\s+/g, ' ').slice(0, 120);
  const normLocale = (locale || '').toLowerCase();
  let lang = 'en';
  if (KANA_RE.test(query)) {
    lang = 'ja';
  } else if (HANGUL_RE.test(query)) {
    lang = 'ko';
  } else if (HAN_RE.test(query)) {
    lang = normLocale.startsWith('ja') ? 'ja' : 'zh';
  } else if (normLocale.startsWith('ja')) {
    lang = 'ja';
  } else if (normLocale.startsWith('zh')) {
    lang = 'zh';
  }
  return `https://${lang}.wiktionary.org/wiki/Special:Search?search=${encodeURIComponent(query)}`;
}

/**
 * Present a dictionary / definition lookup for the selected text.
 * On native, calls `KesokuSelection.lookupTerm`; on web (or if native returns
 * `{ presented: false }`), opens a vendor-neutral Wiktionary search in a new tab.
 */
export async function lookupTerm(text: string): Promise<LookupTermResult> {
  const trimmed = text.trim();
  if (!trimmed) return { presented: false };

  if (isNative()) {
    try {
      const res = await NativeSelection.lookupTerm({ text: trimmed });
      if (res?.presented) return { presented: true };
    } catch {
      // Fall through to Wiktionary web lookup.
    }
  }

  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    try {
      const url = buildLookupUrl(trimmed);
      window.open(url, '_blank', 'noopener,noreferrer');
      return { presented: true };
    } catch {
      return { presented: false };
    }
  }
  return { presented: false };
}
