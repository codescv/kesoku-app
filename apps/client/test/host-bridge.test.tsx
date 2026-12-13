import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthScreen } from '../src/features/auth/AuthScreen';
import { getAuthConfig, getAuthInfo, getDeviceToken, hasCredentials, logout, pair, resetAuthCaches, wsUrl } from '../src/lib/auth';
import { db, kvSet } from '../src/lib/db';
import { getHostBridge, isSameOriginUrl, rewriteHostMediaUrl, type EmbeddedHostBridge } from '../src/lib/hostBridge';
import { clearMediaCache, fetchAndCacheImage } from '../src/lib/mediaCache';
import { actions, useStore } from '../src/lib/store';

function installHost(bridge: EmbeddedHostBridge | undefined) {
  if (bridge === undefined) {
    delete window.__KESOKU_HOST__;
  } else {
    window.__KESOKU_HOST__ = bridge;
  }
}

describe('EmbeddedHostBridge', () => {
  beforeEach(async () => {
    installHost(undefined);
    resetAuthCaches();
    await db.kv.clear();
    await clearMediaCache();
    actions.reset();
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    installHost(undefined);
    resetAuthCaches();
    await db.kv.clear();
    await clearMediaCache();
  });

  it('is a safe no-op when window.__KESOKU_HOST__ is absent', () => {
    expect(getHostBridge()).toBeNull();
    expect(rewriteHostMediaUrl('https://storage.example/a.png', 'get')).toBe('https://storage.example/a.png');
    expect(rewriteHostMediaUrl('blob:https://example/1', 'get')).toBe('blob:https://example/1');
    expect(isSameOriginUrl('/proxy?url=1')).toBe(true);
    expect(isSameOriginUrl('https://other.example/x')).toBe(false);
  });

  it('delegates wsUrl, token, auth info, pairing, and logout to the host bridge', async () => {
    const logoutSpy = vi.fn();
    const pairSpy = vi.fn().mockResolvedValue({ device_id: 'dev_host_1', kind: 'pair' as const });
    installHost({
      getWsUrl: () => 'wss://relay.example.test/ws',
      getDeviceToken: () => 'kdt1.body.sig',
      getAuthInfo: () => ({ device_id: 'dev_host_1', kind: 'pair' }),
      pair: pairSpy,
      logout: logoutSpy,
      preferPairing: true,
    });

    expect(await wsUrl()).toBe('wss://relay.example.test/ws');
    expect(await getDeviceToken()).toBe('kdt1.body.sig');
    expect(await getAuthInfo()).toEqual({ device_id: 'dev_host_1', kind: 'pair' });
    expect(await hasCredentials()).toBe(true);
    expect(await getAuthConfig()).toEqual({ firebase: null, google_login: false });

    const info = await pair('123 456', 'Shell', 'https://relay.example.test');
    expect(info).toEqual({ device_id: 'dev_host_1', kind: 'pair' });
    expect(pairSpy).toHaveBeenCalledWith('123456', 'https://relay.example.test', 'Shell');

    await logout();
    expect(logoutSpy).toHaveBeenCalledTimes(1);
  });

  it('returns false from hasCredentials when host has no device token yet', async () => {
    installHost({
      getDeviceToken: () => null,
      preferPairing: true,
    });
    expect(await hasCredentials()).toBe(false);
  });

  it('rewrites media.ready URLs in store and uses same-origin credentials for proxied image fetches', async () => {
    installHost({
      rewriteMediaUrl: (url, op) => `/_host/media?op=${op}&url=${encodeURIComponent(url)}`,
    });

    const remoteUrl = 'https://storage.googleapis.com/bucket/media/s1/abc.webp?sig=1';
    actions.applySessionEvent('s1', 'media.ready', {
      placeholder_id: 'ph_1',
      object: 'media/s1/abc.webp',
      url: remoteUrl,
      mime: 'image/webp',
      kind: 'image',
    });

    const entry = useStore.getState().media.ph_1;
    expect(entry?.url).toBe(`/_host/media?op=get&url=${encodeURIComponent(remoteUrl)}`);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
        status: 200,
        headers: { 'content-type': 'image/webp' },
      }),
    );

    await fetchAndCacheImage(remoteUrl, ['obj:media/s1/abc.webp'], { mime: 'image/webp' });
    expect(fetchSpy).toHaveBeenCalledWith(
      `/_host/media?op=get&url=${encodeURIComponent(remoteUrl)}`,
      expect.objectContaining({ mode: 'same-origin', credentials: 'same-origin' }),
    );
  });

  it('persists settings via host.saveSettings when kvSet writes settings', async () => {
    const saveSettings = vi.fn();
    installHost({ saveSettings });

    await kvSet('other_key', { foo: 'bar' });
    expect(saveSettings).not.toHaveBeenCalled();

    const settings = { theme: 'dark', fontSize: 'large' };
    await kvSet('settings', settings);
    expect(saveSettings).toHaveBeenCalledWith(settings);
  });

  it('renders pairing screen with defaultRelayUrl and hidden QR button when host prefers pairing', async () => {
    const pairSpy = vi.fn().mockResolvedValue({ device_id: 'dev_paired', kind: 'pair' as const });
    const onDone = vi.fn();
    installHost({
      preferPairing: true,
      hideQrScanner: true,
      defaultRelayUrl: 'https://relay.example.test',
      pair: pairSpy,
    });

    render(<AuthScreen onDone={onDone} />);

    const relayInput = screen.getByPlaceholderText('https://relay.example.com') as HTMLInputElement;
    expect(relayInput.value).toBe('https://relay.example.test');
    expect(document.querySelector('.k-qr-scan-btn')).toBeNull();

    const codeInput = screen.getByPlaceholderText('483 920');
    fireEvent.change(codeInput, { target: { value: '654321' } });
    fireEvent.submit(codeInput.closest('form')!);

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(pairSpy).toHaveBeenCalledWith('654321', 'https://relay.example.test', 'Web');
  });
});
