/**
 * Optional runtime bridge (`window.__KESOKU_HOST__`) for embedded desktop / shell wrappers.
 * Absent on Web PWA and native mobile shells; every helper is a safe no-op when undefined.
 */

export interface HostAuthInfo {
  device_id: string;
  kind: 'pair' | 'google';
  email?: string;
}

export interface EmbeddedHostBridge {
  /** Override the WebSocket URL (e.g. `wss://relay.example/ws`) when the SPA is served by a local shell. */
  getWsUrl?: () => string | null | Promise<string | null>;
  /** Supply a host-managed device token for `auth.hello` (kept off localStorage/sessionStorage). */
  getDeviceToken?: () => string | null | Promise<string | null>;
  /** Supply cached auth identity metadata owned by the host. */
  getAuthInfo?: () => HostAuthInfo | null | Promise<HostAuthInfo | null>;
  /** Redeem a 6-digit pairing code through the host (host calls `/pair` and persists the token securely). */
  pair?: (code: string, relayUrl?: string, name?: string) => Promise<HostAuthInfo>;
  /** Clear host-persisted credentials on logout or revocation. */
  logout?: () => void | Promise<void>;
  /** Rewrite remote signed media URLs (`get` or `put`) through a same-origin host proxy. */
  rewriteMediaUrl?: (url: string, op: 'get' | 'put') => string;
  /** Handle file downloads in sandboxed embedded frames where `<a download>` is blocked. */
  downloadUrl?: (url: string, filename: string) => boolean | Promise<boolean>;
  /** Handle in-memory Blob downloads in sandboxed embedded frames. */
  downloadBlob?: (blob: Blob, filename: string) => boolean | Promise<boolean>;
  /** Load persisted UI settings from host storage (survives ephemeral embedded origins). */
  loadSettings?: () => Record<string, unknown> | null | Promise<Record<string, unknown> | null>;
  /** Persist UI settings to host storage. */
  saveSettings?: (settings: Record<string, unknown>) => void | Promise<void>;
  /** Skip PWA Service Worker registration when running inside an embedded shell. */
  disableServiceWorker?: boolean;
  /** Show the 6-digit pairing screen instead of Web Google Sign-In. */
  preferPairing?: boolean;
  /** Hide the camera QR scanner button when the host frame does not delegate camera permission. */
  hideQrScanner?: boolean;
  /** Optional default relay URL pre-filled in the pairing form (provided by host config at runtime). */
  defaultRelayUrl?: string;
}

declare global {
  interface Window {
    __KESOKU_HOST__?: EmbeddedHostBridge;
  }
}

export function getHostBridge(): EmbeddedHostBridge | null {
  if (typeof window === 'undefined') return null;
  const host = window.__KESOKU_HOST__;
  return host && typeof host === 'object' ? host : null;
}

/** Rewrite a remote media URL through the embedded host bridge when present; pass through otherwise. */
export function rewriteHostMediaUrl(url: string, op: 'get' | 'put'): string {
  if (!url || url.startsWith('blob:') || url.startsWith('data:')) return url;
  const fn = getHostBridge()?.rewriteMediaUrl;
  if (typeof fn !== 'function') return url;
  try {
    const next = fn(url, op);
    return typeof next === 'string' && next ? next : url;
  } catch {
    return url;
  }
}

/** True when `url` resolves to `window.location.origin` (relative path or matching origin). */
export function isSameOriginUrl(url: string): boolean {
  if (typeof window === 'undefined' || !window.location?.origin) return false;
  try {
    return new URL(url, window.location.origin).origin === window.location.origin;
  } catch {
    return false;
  }
}
