import type { IncomingMessage } from 'node:http';
import { WS_CLOSE, type DeviceTokenClaims } from '@kesoku/protocol';
import type { RelayConfig } from '../config';
import type { DeviceAuth } from './device';

export type ClientAuthResult =
  | { ok: true; claims: DeviceTokenClaims }
  | { ok: false; closeCode: number; reason: string };

/**
 * Cookie-based WebSocket auth CSWSH gate shared by `/ws` and `/stt`.
 * Allows cookie extraction only for non-browser clients (no Origin header),
 * exact `publicOrigin`, same-host requests, or explicit `corsOrigins`.
 */
export function originAllowsCookie(
  req: IncomingMessage,
  config: Pick<RelayConfig, 'publicOrigin' | 'corsOrigins'>,
): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser client
  try {
    const o = new URL(origin);
    if (config.publicOrigin && origin === config.publicOrigin) return true;
    if (req.headers.host && o.host === req.headers.host) return true;
    return config.corsOrigins.includes(origin);
  } catch {
    return false;
  }
}

/**
 * Shared client WebSocket authentication & authorization logic for `/ws` and `/stt`.
 * Never reads credentials from URL query parameters.
 */
export function verifyClientAuth(
  auth: DeviceAuth,
  config: Pick<RelayConfig, 'allowedEmails' | 'firebaseWeb'>,
  input: { payloadToken?: string; cookieToken?: string; deviceParam?: string },
): ClientAuthResult {
  const token = input.payloadToken || input.cookieToken;
  const v = auth.verify(token);
  if (!v.ok) {
    return v.reason === 'revoked'
      ? { ok: false, closeCode: WS_CLOSE.REVOKED, reason: 'revoked' }
      : { ok: false, closeCode: WS_CLOSE.UNAUTHORIZED, reason: 'unauthorized' };
  }
  if (input.deviceParam && input.deviceParam !== v.claims.device_id) {
    return { ok: false, closeCode: WS_CLOSE.UNAUTHORIZED, reason: 'device mismatch' };
  }
  const allowed = config.allowedEmails;
  // Browser sessions (cookie) must be allowlisted Google sign-ins whenever Google Sign-In is configured;
  // this retires older pairing cookies and enforces allowlist removals on every reconnect.
  const webGoogleRequired = Boolean(config.firebaseWeb);
  if (!input.payloadToken && input.cookieToken && webGoogleRequired) {
    const email = v.claims.email;
    if (v.claims.kind !== 'google' || typeof email !== 'string' || !allowed.includes(email.toLowerCase())) {
      return { ok: false, closeCode: WS_CLOSE.FORBIDDEN, reason: 'forbidden' };
    }
  }
  if (v.claims.kind === 'google' && v.claims.email && allowed.length > 0 && !allowed.includes(v.claims.email.toLowerCase())) {
    return { ok: false, closeCode: WS_CLOSE.FORBIDDEN, reason: 'forbidden' };
  }
  return { ok: true, claims: v.claims };
}
