import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { setUiLanguage } from '@kesoku/ui';

type StatusListener = (status: unknown) => void;

const otaUiMock = vi.hoisted(() => ({
  platform: 'ios' as 'web' | 'ios' | 'android',
  getStatus: vi.fn(),
  sync: vi.fn(),
  addListener: vi.fn(),
  removeListener: vi.fn(),
  listeners: new Set<StatusListener>(),
}));

vi.mock('@capacitor/core', async () => {
  const actual = await vi.importActual<typeof import('@capacitor/core')>('@capacitor/core');
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      getPlatform: () => otaUiMock.platform,
      isNativePlatform: () => otaUiMock.platform !== 'web',
    },
    registerPlugin: (name: string) => {
      if (name === 'KesokuOta') {
        return {
          getStatus: otaUiMock.getStatus,
          sync: otaUiMock.sync,
          addListener: otaUiMock.addListener,
        };
      }
      return actual.registerPlugin(name);
    },
  };
});

vi.mock('../src/lib/client', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/client')>('../src/lib/client');
  return {
    ...actual,
    kesoku: {
      ...actual.kesoku,
      rpc: vi.fn().mockResolvedValue({ devices: [] }),
    },
  };
});

import { SettingsScreen } from '../src/features/settings/SettingsScreen';
import { resetOtaClientState, syncOtaInBackground, type OtaSyncResult } from '../src/native/ota';
import { actions } from '../src/lib/store';

beforeEach(() => {
  actions.reset();
  resetOtaClientState();
  otaUiMock.platform = 'ios';
  otaUiMock.getStatus.mockReset();
  otaUiMock.sync.mockReset();
  otaUiMock.addListener.mockReset();
  otaUiMock.removeListener.mockReset();
  otaUiMock.listeners.clear();
  otaUiMock.addListener.mockImplementation(async (_event: string, cb: StatusListener) => {
    otaUiMock.listeners.add(cb);
    return {
      remove: () => {
        otaUiMock.listeners.delete(cb);
        otaUiMock.removeListener();
      },
    };
  });
  setUiLanguage('zh-CN');
});

afterEach(() => {
  resetOtaClientState();
  setUiLanguage('system');
  vi.restoreAllMocks();
});

describe('SettingsScreen silent OTA pending indicator', () => {
  it('shows a quiet next-launch note on iOS when an OTA bundle is staged without rendering any check-update button', async () => {
    otaUiMock.platform = 'ios';
    otaUiMock.getStatus.mockResolvedValue({
      bundledVersion: '0.1.84',
      activeVersion: '0.1.84',
      isOtaActive: false,
      pendingVersion: '0.1.85',
      nativeBridgeVersion: 1,
    });

    render(<SettingsScreen onClose={() => {}} />);

    await waitFor(() => {
      expect(screen.getByTestId('ota-pending-note').textContent).toContain('v0.1.85 已就绪，下次启动生效');
    });
    expect(screen.queryByTestId('android-update-section')).toBeNull();
    expect(screen.queryByTestId('check-update-btn')).toBeNull();
  });

  it('hides the OTA pending note when nothing is staged on Android while keeping Android update section', async () => {
    otaUiMock.platform = 'android';
    otaUiMock.getStatus.mockResolvedValue({
      bundledVersion: '0.1.84',
      activeVersion: '0.1.84',
      isOtaActive: false,
      pendingVersion: null,
      nativeBridgeVersion: 1,
    });

    render(<SettingsScreen onClose={() => {}} />);

    await waitFor(() => {
      expect(otaUiMock.getStatus).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId('ota-pending-note')).toBeNull();
    expect(screen.queryByTestId('ota-updating-note')).toBeNull();
    expect(screen.getByTestId('android-update-section')).toBeTruthy();
  });

  it('shows live checking, downloading progress, installing, and ready states from native statusChange events on iOS', async () => {
    otaUiMock.platform = 'ios';
    otaUiMock.getStatus.mockResolvedValue({
      bundledVersion: '0.1.85',
      activeVersion: '0.1.95',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 1,
      isSyncing: false,
      syncPhase: 'idle',
    });

    const { unmount } = render(<SettingsScreen onClose={() => {}} />);
    await waitFor(() => {
      expect(otaUiMock.listeners.size).toBe(1);
    });
    const emit = (payload: unknown) => {
      act(() => {
        for (const cb of otaUiMock.listeners) cb(payload);
      });
    };

    emit({
      bundledVersion: '0.1.85',
      activeVersion: '0.1.95',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 1,
      isSyncing: true,
      syncPhase: 'checking',
    });
    expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在检查更新…');

    emit({
      bundledVersion: '0.1.85',
      activeVersion: '0.1.95',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 1,
      isSyncing: true,
      syncPhase: 'downloading',
      syncTargetVersion: '0.1.96',
      syncDownloadedBytes: 420,
      syncTotalBytes: 1000,
    });
    expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在更新 v0.1.96… 42%');

    emit({
      bundledVersion: '0.1.85',
      activeVersion: '0.1.95',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 1,
      isSyncing: true,
      syncPhase: 'installing',
      syncTargetVersion: '0.1.96',
      syncDownloadedBytes: 1000,
      syncTotalBytes: 1000,
    });
    expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在更新 v0.1.96…');

    emit({
      bundledVersion: '0.1.85',
      activeVersion: '0.1.95',
      isOtaActive: true,
      pendingVersion: '0.1.96',
      nativeBridgeVersion: 1,
      isSyncing: false,
      syncPhase: 'idle',
    });
    expect(screen.queryByTestId('ota-updating-note')).toBeNull();
    expect(screen.getByTestId('ota-pending-note').textContent).toBe('v0.1.96 已就绪，下次启动生效');
    expect(screen.queryByTestId('check-update-btn')).toBeNull();

    unmount();
    await waitFor(() => {
      expect(otaUiMock.removeListener).toHaveBeenCalledTimes(1);
    });
  });

  it('tracks in-flight syncOtaInBackground and transitions to pending on legacy native binaries without statusChange', async () => {
    otaUiMock.platform = 'ios';
    let resolveSync!: (res: OtaSyncResult) => void;
    otaUiMock.sync.mockReturnValue(
      new Promise<OtaSyncResult>((resolve) => {
        resolveSync = resolve;
      }),
    );
    otaUiMock.getStatus.mockResolvedValue({
      bundledVersion: '0.1.85',
      activeVersion: '0.1.95',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 1,
    });

    const p1 = syncOtaInBackground({ force: true, now: 1_000 });
    const p2 = syncOtaInBackground({ now: 1_001 });
    expect(otaUiMock.sync).toHaveBeenCalledTimes(1);

    render(<SettingsScreen onClose={() => {}} />);
    await waitFor(() => {
      expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在更新…');
    });

    const stagedResult: OtaSyncResult = {
      status: 'staged',
      bundledVersion: '0.1.85',
      activeVersion: '0.1.95',
      pendingVersion: '0.1.96',
      nativeBridgeVersion: 1,
    };
    let r1: OtaSyncResult | null = null;
    let r2: OtaSyncResult | null = null;
    await act(async () => {
      resolveSync(stagedResult);
      [r1, r2] = await Promise.all([p1, p2]);
    });
    expect(r1).toBe(stagedResult);
    expect(r2).toBe(stagedResult);
    expect(screen.queryByTestId('ota-updating-note')).toBeNull();
    expect(screen.getByTestId('ota-pending-note').textContent).toBe('v0.1.96 已就绪，下次启动生效');
  });
});
