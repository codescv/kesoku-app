import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { setUiLanguage } from '@kesoku/ui';

const otaUiMock = vi.hoisted(() => ({
  platform: 'ios' as 'web' | 'ios' | 'android',
  getStatus: vi.fn(),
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
        return { getStatus: otaUiMock.getStatus };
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
import { actions } from '../src/lib/store';

beforeEach(() => {
  actions.reset();
  otaUiMock.platform = 'ios';
  otaUiMock.getStatus.mockReset();
  setUiLanguage('zh-CN');
});

afterEach(() => {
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
    expect(screen.getByTestId('android-update-section')).toBeTruthy();
  });
});
