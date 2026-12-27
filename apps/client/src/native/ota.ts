import { registerPlugin } from '@capacitor/core';
import { isNative } from './platform';

export type OtaSyncState =
  | 'up_to_date'
  | 'staged'
  | 'already_staged'
  | 'in_progress'
  | 'incompatible_bridge'
  | 'blocked_version'
  | 'disabled'
  | 'error';

export type OtaSyncPhase = 'idle' | 'checking' | 'downloading' | 'installing';

export interface OtaReadyResult {
  confirmed: boolean;
  bundledVersion: string;
  activeVersion: string;
  isOtaActive: boolean;
  pendingVersion?: string | null;
  nativeBridgeVersion?: number;
}

export interface OtaSyncResult {
  status: OtaSyncState;
  bundledVersion: string;
  activeVersion: string;
  pendingVersion?: string | null;
  latestVersion?: string | null;
  minNativeBridgeVersion?: number;
  nativeBridgeVersion: number;
  error?: string;
}

export interface OtaStatus {
  bundledVersion: string;
  activeVersion: string;
  isOtaActive: boolean;
  pendingVersion: string | null;
  nativeBridgeVersion: number;
  manifestUrl?: string;
  isSyncing?: boolean;
  syncPhase?: OtaSyncPhase;
  syncTargetVersion?: string | null;
  syncDownloadedBytes?: number | null;
  syncTotalBytes?: number | null;
}

export type OtaSyncDisplay =
  | { readonly kind: 'updating'; readonly version: string | null; readonly percent: number | null }
  | { readonly kind: 'checking' }
  | { readonly kind: 'pending'; readonly version: string };

export interface OtaListenerHandle {
  remove?: () => void | Promise<void>;
}

export interface KesokuOtaPlugin {
  notifyAppReady(): Promise<OtaReadyResult>;
  sync(): Promise<OtaSyncResult>;
  getStatus(): Promise<OtaStatus>;
  resetToBundled(): Promise<{ ok: boolean }>;
  addListener?(
    eventName: 'statusChange',
    listenerFunc: (status: OtaStatus) => void,
  ): Promise<OtaListenerHandle> | OtaListenerHandle;
}

export const NativeOta = registerPlugin<KesokuOtaPlugin>('KesokuOta');

/** Minimum interval between silent foreground OTA checks after a successful check (30 min). */
export const OTA_FOREGROUND_SYNC_COOLDOWN_MS = 30 * 60 * 1000;
/** Short retry backoff after a transient network/offline OTA check failure (60 seconds). */
export const OTA_ERROR_RETRY_BACKOFF_MS = 60 * 1000;
/** Delay after cold boot before firing the silent background OTA check. */
export const OTA_BOOT_SYNC_DELAY_MS = 2_500;

type OtaStatusListener = (status: OtaStatus) => void;

const statusListeners = new Set<OtaStatusListener>();
let lastSuccessfulSyncAt = 0;
let lastFailedSyncAt = 0;
let readyNotified = false;
let cachedStatus: OtaStatus | null = null;
let inFlightSync: Promise<OtaSyncResult | null> | null = null;
let syncRunId = 0;
let statusSeq = 0;
let sawNativeFinishedForRun = false;
let nativeListenerAttached = false;
let nativeListenerHandle: OtaListenerHandle | null = null;
let nativeListenerGeneration = 0;

function emptyStatus(): OtaStatus {
  return {
    bundledVersion: '',
    activeVersion: '',
    isOtaActive: false,
    pendingVersion: null,
    nativeBridgeVersion: 0,
  };
}

function normalizeSyncPhase(raw: unknown): OtaSyncPhase | undefined {
  return raw === 'idle' || raw === 'checking' || raw === 'downloading' || raw === 'installing'
    ? raw
    : undefined;
}

function normalizeByteCount(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function normalizeOtaStatus(raw: unknown): { status: OtaStatus; hasNativeSync: boolean } | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const phase = normalizeSyncPhase(rec.syncPhase);
  const hasNativeSync = typeof rec.isSyncing === 'boolean' || phase !== undefined;
  const base: OtaStatus = {
    bundledVersion: String(rec.bundledVersion ?? ''),
    activeVersion: String(rec.activeVersion ?? ''),
    isOtaActive: Boolean(rec.isOtaActive),
    pendingVersion:
      typeof rec.pendingVersion === 'string' && rec.pendingVersion.trim() ? rec.pendingVersion.trim() : null,
    nativeBridgeVersion: Number(rec.nativeBridgeVersion ?? 0),
    ...(typeof rec.manifestUrl === 'string' ? { manifestUrl: rec.manifestUrl } : {}),
  };
  if (!hasNativeSync) {
    return { status: base, hasNativeSync: false };
  }
  const syncPhase = phase ?? (rec.isSyncing ? 'checking' : 'idle');
  const isSyncing = typeof rec.isSyncing === 'boolean' ? rec.isSyncing : syncPhase !== 'idle';
  const syncTargetVersion =
    typeof rec.syncTargetVersion === 'string' && rec.syncTargetVersion.trim()
      ? rec.syncTargetVersion.trim()
      : null;
  return {
    hasNativeSync: true,
    status: {
      ...base,
      isSyncing,
      syncPhase,
      syncTargetVersion: isSyncing ? syncTargetVersion : null,
      syncDownloadedBytes: isSyncing ? normalizeByteCount(rec.syncDownloadedBytes) : null,
      syncTotalBytes: isSyncing ? normalizeByteCount(rec.syncTotalBytes) : null,
    },
  };
}

function emitStatus(next: OtaStatus): OtaStatus {
  cachedStatus = next;
  for (const listener of statusListeners) {
    try {
      listener(next);
    } catch {
      // ignore subscriber errors
    }
  }
  return next;
}

function mergeNativeStatus(
  parsed: { status: OtaStatus; hasNativeSync: boolean },
  source: 'event' | 'poll',
  pollSeq?: number,
): OtaStatus {
  if (source === 'event') {
    statusSeq += 1;
    if (parsed.hasNativeSync && inFlightSync !== null) {
      sawNativeFinishedForRun = !parsed.status.isSyncing;
    }
    return emitStatus(parsed.status);
  }
  if (pollSeq !== statusSeq && cachedStatus) {
    const merged: OtaStatus = {
      ...cachedStatus,
      bundledVersion: cachedStatus.bundledVersion || parsed.status.bundledVersion,
      activeVersion: cachedStatus.activeVersion || parsed.status.activeVersion,
      isOtaActive: cachedStatus.activeVersion ? cachedStatus.isOtaActive : parsed.status.isOtaActive,
      nativeBridgeVersion: cachedStatus.nativeBridgeVersion || parsed.status.nativeBridgeVersion,
      ...(cachedStatus.manifestUrl !== undefined
        ? { manifestUrl: cachedStatus.manifestUrl }
        : parsed.status.manifestUrl !== undefined
          ? { manifestUrl: parsed.status.manifestUrl }
          : {}),
    };
    return emitStatus(merged);
  }
  if (parsed.hasNativeSync) {
    if (inFlightSync !== null && !sawNativeFinishedForRun && !parsed.status.isSyncing) {
      return emitStatus({
        ...parsed.status,
        isSyncing: true,
        ...(cachedStatus?.syncPhase && cachedStatus.syncPhase !== 'idle'
          ? { syncPhase: cachedStatus.syncPhase }
          : {}),
      });
    }
    return emitStatus(parsed.status);
  }
  if (inFlightSync !== null) {
    return emitStatus({ ...parsed.status, isSyncing: true });
  }
  return emitStatus(parsed.status);
}

function teardownNativeStatusListener(): void {
  if (!nativeListenerAttached && !nativeListenerHandle) return;
  nativeListenerGeneration += 1;
  nativeListenerAttached = false;
  const handle = nativeListenerHandle;
  nativeListenerHandle = null;
  if (handle?.remove) {
    try {
      void Promise.resolve(handle.remove()).catch(() => {});
    } catch {
      // ignore teardown errors
    }
  }
}

function ensureNativeStatusListener(): void {
  if (nativeListenerAttached || !isNative()) return;
  const addListener = NativeOta?.addListener;
  if (typeof addListener !== 'function') return;
  nativeListenerAttached = true;
  const gen = nativeListenerGeneration;
  try {
    const pending = addListener.call(NativeOta, 'statusChange', (raw) => {
      if (gen !== nativeListenerGeneration) return;
      const parsed = normalizeOtaStatus(raw);
      if (parsed) mergeNativeStatus(parsed, 'event');
    });
    void Promise.resolve(pending)
      .then((handle) => {
        if (gen !== nativeListenerGeneration) {
          void Promise.resolve(handle?.remove?.()).catch(() => {});
        } else {
          nativeListenerHandle = handle ?? null;
        }
      })
      .catch(() => {
        if (gen === nativeListenerGeneration) nativeListenerAttached = false;
      });
  } catch {
    if (gen === nativeListenerGeneration) nativeListenerAttached = false;
  }
}

/** Derives the compact Settings status label model for the current OTA snapshot. */
export function getOtaSyncDisplay(status: OtaStatus | null): OtaSyncDisplay | null {
  if (!status) return null;
  const pending = status.pendingVersion?.trim() || null;
  const target = status.syncTargetVersion?.trim() || null;
  const phase = status.syncPhase;
  const syncing = Boolean(status.isSyncing) || (phase !== undefined && phase !== 'idle');
  if (syncing) {
    if (phase === 'downloading' || phase === 'installing') {
      let percent: number | null = null;
      if (
        phase === 'downloading' &&
        typeof status.syncTotalBytes === 'number' &&
        status.syncTotalBytes > 0 &&
        typeof status.syncDownloadedBytes === 'number' &&
        status.syncDownloadedBytes > 0
      ) {
        percent = Math.min(100, Math.max(0, Math.round((status.syncDownloadedBytes / status.syncTotalBytes) * 100)));
      }
      return { kind: 'updating', version: target, percent };
    }
    if (pending) return { kind: 'pending', version: pending };
    if (phase === 'checking') return { kind: 'checking' };
    return { kind: 'updating', version: target, percent: null };
  }
  if (pending) return { kind: 'pending', version: pending };
  return null;
}

/** Subscribes to live OTA status updates (native `statusChange` events + JS sync lifecycle). */
export function subscribeOtaStatus(listener: OtaStatusListener): () => void {
  if (!isNative()) return () => {};
  statusListeners.add(listener);
  ensureNativeStatusListener();
  if (cachedStatus) {
    try {
      listener(cachedStatus);
    } catch {
      // ignore subscriber errors
    }
  }
  return () => {
    statusListeners.delete(listener);
    if (statusListeners.size === 0) {
      teardownNativeStatusListener();
    }
  };
}

/** Reset module-level throttling & subscription state (for unit tests). */
export function resetOtaClientState(): void {
  lastSuccessfulSyncAt = 0;
  lastFailedSyncAt = 0;
  readyNotified = false;
  cachedStatus = null;
  inFlightSync = null;
  syncRunId += 1;
  statusSeq += 1;
  sawNativeFinishedForRun = false;
  statusListeners.clear();
  teardownNativeStatusListener();
}

/**
 * Confirms to the native OTA watchdog that the web app mounted cleanly.
 * Safe no-op on Web / Desktop / older native shells without `KesokuOta`.
 */
export async function notifyOtaAppReady(): Promise<OtaReadyResult | null> {
  if (!isNative() || readyNotified) return null;
  readyNotified = true;
  try {
    return await NativeOta.notifyAppReady();
  } catch {
    readyNotified = false;
    return null;
  }
}

/**
 * Silently checks the signed OTA manifest and downloads any newer compatible bundle to take
 * effect on the next cold launch. Never throws or interrupts active UI.
 */
export async function syncOtaInBackground(options?: { force?: boolean; now?: number }): Promise<OtaSyncResult | null> {
  if (!isNative()) return null;
  if (inFlightSync) return inFlightSync;
  if (typeof NativeOta?.sync !== 'function') return null;
  const now = options?.now ?? Date.now();
  if (!options?.force) {
    if (lastSuccessfulSyncAt > 0 && now - lastSuccessfulSyncAt < OTA_FOREGROUND_SYNC_COOLDOWN_MS) {
      return null;
    }
    if (lastFailedSyncAt > 0 && now - lastFailedSyncAt < OTA_ERROR_RETRY_BACKOFF_MS) {
      return null;
    }
  }
  syncRunId += 1;
  const myRunId = syncRunId;
  sawNativeFinishedForRun = false;
  statusSeq += 1;
  const startingBase = cachedStatus ?? emptyStatus();
  emitStatus({
    bundledVersion: startingBase.bundledVersion,
    activeVersion: startingBase.activeVersion,
    isOtaActive: startingBase.isOtaActive,
    pendingVersion: startingBase.pendingVersion,
    nativeBridgeVersion: startingBase.nativeBridgeVersion,
    ...(startingBase.manifestUrl !== undefined ? { manifestUrl: startingBase.manifestUrl } : {}),
    isSyncing: true,
  });

  const run = (async (): Promise<OtaSyncResult | null> => {
    try {
      const res = await NativeOta.sync();
      if (myRunId !== syncRunId) return res;
      if (res && res.status === 'in_progress') {
        void getOtaStatus();
        return res;
      }
      if (res && res.status !== 'error') {
        lastSuccessfulSyncAt = now;
        lastFailedSyncAt = 0;
        statusSeq += 1;
        const prev = cachedStatus ?? emptyStatus();
        const pending =
          typeof res.pendingVersion === 'string'
            ? res.pendingVersion.trim() || null
            : res.pendingVersion === null
              ? null
              : res.status === 'staged' || res.status === 'already_staged'
                ? (typeof res.latestVersion === 'string' && res.latestVersion.trim()) || prev.pendingVersion
                : null;
        emitStatus({
          bundledVersion: res.bundledVersion || prev.bundledVersion,
          activeVersion: res.activeVersion || prev.activeVersion,
          isOtaActive: prev.isOtaActive,
          pendingVersion: pending,
          nativeBridgeVersion: Number.isFinite(Number(res.nativeBridgeVersion))
            ? Number(res.nativeBridgeVersion)
            : prev.nativeBridgeVersion,
          ...(prev.manifestUrl !== undefined ? { manifestUrl: prev.manifestUrl } : {}),
          isSyncing: false,
          syncPhase: 'idle',
          syncTargetVersion: null,
          syncDownloadedBytes: null,
          syncTotalBytes: null,
        });
      } else {
        lastFailedSyncAt = now;
        statusSeq += 1;
        const prev = cachedStatus ?? emptyStatus();
        emitStatus({
          ...prev,
          isSyncing: false,
          syncPhase: 'idle',
          syncTargetVersion: null,
          syncDownloadedBytes: null,
          syncTotalBytes: null,
        });
      }
      return res;
    } catch {
      if (myRunId === syncRunId) {
        lastFailedSyncAt = now;
        statusSeq += 1;
        const prev = cachedStatus ?? emptyStatus();
        emitStatus({
          ...prev,
          isSyncing: false,
          syncPhase: 'idle',
          syncTargetVersion: null,
          syncDownloadedBytes: null,
          syncTotalBytes: null,
        });
      }
      return null;
    } finally {
      if (myRunId === syncRunId) {
        inFlightSync = null;
      }
    }
  })();

  inFlightSync = run;
  return run;
}

/** Reads the current native OTA state (bundled, active, syncing phase, and staged next-launch version). */
export async function getOtaStatus(): Promise<OtaStatus | null> {
  if (!isNative()) return null;
  const pollSeq = statusSeq;
  try {
    const raw = await NativeOta.getStatus();
    const parsed = normalizeOtaStatus(raw);
    if (!parsed) return null;
    return mergeNativeStatus(parsed, 'poll', pollSeq);
  } catch {
    return null;
  }
}

/** Clears active/staged OTA bundles so the next cold launch falls back to the binary bundle. */
export async function resetOtaToBundled(): Promise<boolean> {
  if (!isNative()) return false;
  try {
    const res = await NativeOta.resetToBundled();
    const ok = Boolean(res?.ok);
    if (ok && cachedStatus) {
      statusSeq += 1;
      emitStatus({ ...cachedStatus, pendingVersion: null });
    }
    return ok;
  } catch {
    return false;
  }
}
