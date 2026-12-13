const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const EXPIRY_MARGIN_MS = 60_000;
const METADATA_TIMEOUT_MS = 3_000;
const ADC_CACHE_TTL_MS = 5 * 60_000;

export type AccessTokenProvider = (signal?: AbortSignal) => Promise<string>;

export interface GcpTokenProviderOptions {
  /** When true (Cloud Run), fetch exclusively from the GCE/Cloud Run metadata server. */
  cloudRun?: boolean;
  /** Injectable fetch implementation for unit tests. */
  fetchImpl?: typeof fetch;
  /** Injectable ADC fallback for unit tests. */
  adcToken?: () => Promise<string>;
  /** Injectable clock for unit tests. */
  now?: () => number;
}

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

async function fetchMetadataToken(fetchImpl: typeof fetch, now: () => number): Promise<CachedToken> {
  const timeoutSignal = AbortSignal.timeout(METADATA_TIMEOUT_MS);
  const res = await fetchImpl(METADATA_TOKEN_URL, {
    method: 'GET',
    headers: { 'Metadata-Flavor': 'Google' },
    signal: timeoutSignal,
  });
  if (!res.ok) {
    throw new Error(`metadata token request failed with status ${res.status}`);
  }
  const body = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
  if (typeof body.access_token !== 'string' || !body.access_token) {
    throw new Error('metadata token response missing access_token');
  }
  const expiresInSec = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : 300;
  return {
    token: body.access_token,
    expiresAtMs: now() + Math.max(0, expiresInSec * 1000),
  };
}

/**
 * Zero-dependency GCP OAuth2 access token provider with single-flight caching:
 * 1. On Cloud Run (`K_SERVICE`), uses the instance metadata server (`Metadata-Flavor: Google`).
 * 2. In local dev, falls back to `@google-cloud/storage`'s existing ADC `authClient`.
 * Static token environment variables are intentionally not supported.
 */
export function createGcpTokenProvider(opts: GcpTokenProviderOptions = {}): AccessTokenProvider {
  const cloudRun = Boolean(opts.cloudRun);
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const now = opts.now ?? Date.now;

  let cached: CachedToken | null = null;
  let inflight: Promise<string> | null = null;
  let adcClientPromise: Promise<{ getAccessToken(): Promise<string | null | undefined> }> | null = null;

  const getAdcToken = async (): Promise<CachedToken> => {
    if (opts.adcToken) {
      const token = await opts.adcToken();
      if (!token) throw new Error('ADC token provider returned empty token');
      return { token, expiresAtMs: now() + ADC_CACHE_TTL_MS };
    }
    adcClientPromise ??= import('@google-cloud/storage').then(({ Storage }) => {
      const storage = new Storage();
      return storage.authClient;
    });
    const client = await adcClientPromise;
    const token = await client.getAccessToken();
    if (typeof token !== 'string' || !token) {
      throw new Error('ADC authClient returned empty access token');
    }
    return { token, expiresAtMs: now() + ADC_CACHE_TTL_MS };
  };

  const refresh = async (): Promise<string> => {
    let next: CachedToken;
    if (cloudRun) {
      next = await fetchMetadataToken(fetchImpl, now);
    } else {
      try {
        next = await getAdcToken();
      } catch (adcErr) {
        // If running on a GCE VM without K_SERVICE, try metadata server as fallback.
        try {
          next = await fetchMetadataToken(fetchImpl, now);
        } catch {
          throw adcErr;
        }
      }
    }
    cached = next;
    return next.token;
  };

  return async (signal?: AbortSignal): Promise<string> => {
    if (signal?.aborted) throw new Error('token fetch aborted');
    if (cached && now() + EXPIRY_MARGIN_MS < cached.expiresAtMs) {
      return cached.token;
    }
    if (!inflight) {
      // Single-flight fetch uses its own timeout only so one caller's abort never breaks concurrent callers.
      inflight = refresh().finally(() => {
        inflight = null;
      });
      // Prevent unhandled rejection if every caller aborts before a failing fetch settles.
      inflight.catch(() => undefined);
    }
    if (!signal) return inflight;
    return new Promise<string>((resolve, reject) => {
      const onAbort = () => reject(new Error('token fetch aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      inflight!.then(
        (tok) => {
          signal.removeEventListener('abort', onAbort);
          resolve(tok);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  };
}
