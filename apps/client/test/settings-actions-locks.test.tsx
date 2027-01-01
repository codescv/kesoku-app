import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { makeEnvelope, type Device, type EngineConfig, type LlmOverride } from '@kesoku/protocol';
import { setUiLanguage } from '@kesoku/ui';
import { actions, useStore } from '../src/lib/store';
import { __test, kesoku } from '../src/lib/client';
import type { KesokuSocket } from '../src/lib/ws';
import * as authMod from '../src/lib/auth';
import { db } from '../src/lib/db';
import { useWorkoutStore, workoutActions } from '../src/features/workout/store';
import { workoutSync } from '../src/features/workout/sync';
import { MemoryPolicyCard, SettingsScreen } from '../src/features/settings/SettingsScreen';

const ENGINE_CONFIG: EngineConfig = {
  models: [
    {
      model_name: 'gemini-4-hydrogen',
      llm: 'gemini',
      label: 'Hydrogen',
      short_label: 'Hydrogen',
      thinking_levels: ['low', 'medium', 'high'],
      supports_explicit_cache: false,
    },
    {
      model_name: 'gemini-4-neon',
      llm: 'gemini',
      label: 'Neon',
      short_label: 'Neon',
      thinking_levels: ['low', 'medium', 'high'],
      supports_explicit_cache: false,
    },
  ],
  default_role: 'guide',
  avatar_style_presets: ['anime_clean'],
  voice_presets: [{ id: 'guide', label: 'Guide' }],
  modes: [
    { id: 'chat', title: '日常聊天', prefs_schema: {} },
    { id: 'trpg', title: '桌面跑团', prefs_schema: {} },
  ],
  limits: {},
};

const FACTORY_DEFAULT: LlmOverride = {
  llm: 'gemini',
  model_name: 'gemini-4-neon',
  thinking_level: 'low',
  stream: true,
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SettingsScreen & ModelSettingsPage synchronous action locks', () => {
  beforeEach(() => {
    actions.reset();
    setUiLanguage('zh-CN');
    actions.setEngineConfig(ENGINE_CONFIG);
    actions.setEngineModelDefaults(
      FACTORY_DEFAULT,
      { trpg: { llm: 'gemini', model_name: 'gemini-4-hydrogen', thinking_level: 'low', stream: true } },
      {
        lexicalModel: 'gemini-3.5-flash-lite',
        configDefaultModel: FACTORY_DEFAULT,
        configLexicalModel: 'gemini-3.5-flash-lite',
        configModeDefaultLlms: {},
      },
    );
    useStore.setState({
      conn: { status: 'online', engineOnline: true, latencyMs: 12, deviceId: 'dev-1' },
    });
  });

  afterEach(() => {
    cleanup();
    __test.setSocket(null);
    authMod.resetAuthCaches();
    workoutActions.reset();
    setUiLanguage('system');
    vi.restoreAllMocks();
  });

  it('prevents same-frame double-submit on device confirm revoke, disables button during flight, and unlocks on error for retry', async () => {
    let devices: Device[] = [
      { device_id: 'dev-1', name: 'Current Browser', platform: 'web', kind: 'pair', current: true, created_at: 1_760_000_000 },
      { device_id: 'dev-2', name: 'Old Phone', platform: 'android', kind: 'pair', current: false, created_at: 1_760_000_000 },
    ];
    const firstRevoke = deferred<ReturnType<typeof makeEnvelope>>();
    const secondRevoke = deferred<ReturnType<typeof makeEnvelope>>();
    let revokeCalls = 0;

    const rpc = vi.fn((type: string, payload?: Record<string, unknown>) => {
      if (type === 'device.list') {
        return Promise.resolve(makeEnvelope('device.list.result', { devices: devices.map((d) => ({ ...d })) }));
      }
      if (type === 'device.revoke') {
        revokeCalls += 1;
        if (revokeCalls === 1) return firstRevoke.promise;
        devices = devices.map((d) =>
          d.device_id === payload?.device_id ? { ...d, revoked_at: 1_760_000_100 } : d,
        );
        return secondRevoke.promise;
      }
      return Promise.resolve(makeEnvelope(`${type}.result`, { ok: true }));
    });
    __test.setSocket({ send: vi.fn(() => 'req'), rpc } as unknown as KesokuSocket);

    render(<SettingsScreen onClose={() => {}} />);
    const revokeBtn = await screen.findByTestId('device-revoke-btn-dev-2');
    fireEvent.click(revokeBtn);

    const confirmBtn = screen.getByTestId('device-confirm-revoke-btn-dev-2') as HTMLButtonElement;
    // Same-frame rapid double-click before React re-renders disabled
    act(() => {
      confirmBtn.click();
      expect(confirmBtn.disabled).toBe(false);
      confirmBtn.click();
    });
    expect(revokeCalls).toBe(1);
    expect(confirmBtn.disabled).toBe(true);
    expect(confirmBtn.getAttribute('aria-busy')).toBe('true');

    // Failure re-enables button and shows error toast
    await act(async () => {
      firstRevoke.reject(new Error('network error'));
    });
    expect(confirmBtn.disabled).toBe(false);
    expect(confirmBtn.getAttribute('aria-busy')).toBeNull();
    expect(useStore.getState().toasts.some((t) => t.tone === 'error' && t.text === '撤销失败')).toBe(true);

    // Retry with same-frame double-click fires strictly 1 additional revoke RPC
    act(() => {
      confirmBtn.click();
      confirmBtn.click();
    });
    expect(revokeCalls).toBe(2);
    expect(confirmBtn.disabled).toBe(true);

    await act(async () => {
      secondRevoke.resolve(makeEnvelope('device.revoke.result', { ok: true }));
    });
    await waitFor(() => {
      expect(screen.queryByTestId('device-confirm-revoke-btn-dev-2')).toBeNull();
      expect(screen.queryByTestId('device-revoke-btn-dev-2')).toBeNull();
    });
    expect(useStore.getState().toasts.some((t) => t.text === '已撤销')).toBe(true);
  });

  it('prevents same-frame double-submit on confirm logout, disables button in flight, and toasts on failure', async () => {
    const rpc = vi.fn(async (type: string) =>
      makeEnvelope(`${type}.result`, type === 'device.list' ? { devices: [] } : { ok: true }),
    );
    __test.setSocket({ send: vi.fn(() => 'req'), rpc } as unknown as KesokuSocket);
    vi.spyOn(workoutSync, 'countAllDirtyDocs').mockResolvedValue(0);
    const stopSpy = vi.spyOn(kesoku, 'stop').mockImplementation(() => {});

    const firstLogout = deferred<void>();
    const secondLogout = deferred<void>();
    let logoutCalls = 0;
    const logoutSpy = vi.spyOn(authMod, 'logout').mockImplementation(() => {
      logoutCalls += 1;
      return logoutCalls === 1 ? firstLogout.promise : secondLogout.promise;
    });

    render(<SettingsScreen onClose={() => {}} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-logout-btn'));
    });

    const confirmBtn = screen.getByTestId('settings-confirm-logout-btn') as HTMLButtonElement;
    act(() => {
      confirmBtn.click();
      expect(confirmBtn.disabled).toBe(false);
      confirmBtn.click();
    });
    expect(logoutSpy).toHaveBeenCalledTimes(1);
    expect(confirmBtn.disabled).toBe(true);
    expect(confirmBtn.getAttribute('aria-busy')).toBe('true');

    // Failure surfaces error toast and re-enables button
    await act(async () => {
      firstLogout.reject(new Error('storage fail'));
    });
    expect(confirmBtn.disabled).toBe(false);
    expect(useStore.getState().toasts.some((t) => t.tone === 'error' && t.text === '退出登录失败，请重试')).toBe(true);
    expect(stopSpy).not.toHaveBeenCalled();

    // Retry with same-frame double-click fires strictly 1 logout and transitions to auth='needed'
    act(() => {
      confirmBtn.click();
      confirmBtn.click();
    });
    expect(logoutSpy).toHaveBeenCalledTimes(2);
    expect(confirmBtn.disabled).toBe(true);

    await act(async () => {
      secondLogout.resolve();
    });
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(useStore.getState().auth).toBe('needed');
  });

  it('guards dirty-workout logout actions (sync, export, proceed anyway) against same-frame double clicks and failures', async () => {
    const rpc = vi.fn(async (type: string) =>
      makeEnvelope(`${type}.result`, type === 'device.list' ? { devices: [] } : { ok: true }),
    );
    __test.setSocket({ send: vi.fn(() => 'req'), rpc } as unknown as KesokuSocket);
    vi.spyOn(workoutSync, 'countAllDirtyDocs').mockResolvedValue(2);

    const syncDef = deferred<void>();
    const syncSpy = vi.spyOn(workoutSync, 'probeAndSync').mockImplementation(() => syncDef.promise);
    const exportDef = deferred<string>();
    const exportSpy = vi.spyOn(workoutSync, 'exportBackupJson').mockImplementation(() => exportDef.promise);
    const logoutDef = deferred<void>();
    const logoutSpy = vi.spyOn(authMod, 'logout').mockImplementation(() => logoutDef.promise);
    vi.spyOn(kesoku, 'stop').mockImplementation(() => {});

    render(<SettingsScreen onClose={() => {}} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-logout-btn'));
    });
    await screen.findByTestId('logout-dirty-workout-warn');

    // Sync button same-frame double-click & error toast
    const syncBtn = screen.getByTestId('logout-sync-now-btn') as HTMLButtonElement;
    act(() => {
      syncBtn.click();
      syncBtn.click();
    });
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(syncBtn.disabled).toBe(true);
    await act(async () => {
      syncDef.reject(new Error('sync fail'));
    });
    expect(syncBtn.disabled).toBe(false);
    expect(useStore.getState().toasts.some((t) => t.tone === 'error' && t.text === '同步训练记录失败，请重试')).toBe(true);

    // Export backup same-frame double-click & error toast
    const exportBtn = screen.getByTestId('logout-export-backup-btn') as HTMLButtonElement;
    act(() => {
      exportBtn.click();
      exportBtn.click();
    });
    expect(exportSpy).toHaveBeenCalledTimes(1);
    expect(exportBtn.disabled).toBe(true);
    await act(async () => {
      exportDef.reject(new Error('export fail'));
    });
    expect(exportBtn.disabled).toBe(false);
    expect(useStore.getState().toasts.some((t) => t.tone === 'error' && t.text === '导出备份失败，请重试')).toBe(true);

    // Proceed anyway same-frame double-click fires strictly 1 logout and disables sibling buttons
    const proceedBtn = screen.getByTestId('logout-proceed-anyway-btn') as HTMLButtonElement;
    act(() => {
      proceedBtn.click();
      proceedBtn.click();
    });
    expect(logoutSpy).toHaveBeenCalledTimes(1);
    expect(proceedBtn.disabled).toBe(true);
    expect(syncBtn.disabled).toBe(true);
    expect(exportBtn.disabled).toBe(true);
    await act(async () => {
      logoutDef.resolve();
    });
    expect(useStore.getState().auth).toBe('needed');
  });

  it('prevents same-frame double-submit on ModelSettingsPage thinking segmented (default, per-mode, and reset) and ignores active-value clicks', async () => {
    const firstSave = deferred<ReturnType<typeof makeEnvelope>>();
    const modeSave = deferred<ReturnType<typeof makeEnvelope>>();
    const resetSave = deferred<ReturnType<typeof makeEnvelope>>();
    let saveCalls = 0;

    const rpc = vi.fn((type: string) => {
      if (type === 'device.list') return Promise.resolve(makeEnvelope('device.list.result', { devices: [] }));
      if (type === 'llm.defaults.set') {
        saveCalls += 1;
        if (saveCalls === 1) return firstSave.promise;
        if (saveCalls === 2) return modeSave.promise;
        return resetSave.promise;
      }
      return Promise.resolve(makeEnvelope(`${type}.result`, { ok: true }));
    });
    __test.setSocket({ send: vi.fn(() => 'req'), rpc } as unknown as KesokuSocket);

    render(<SettingsScreen onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('settings-open-models'));

    const defaultThinking = screen.getByTestId('settings-default-model-thinking');
    const radios = defaultThinking.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    expect(radios).toHaveLength(3);

    // Clicking already-selected 'low' (index 0) is a no-op
    act(() => {
      radios[0]!.click();
    });
    expect(saveCalls).toBe(0);

    // Same-frame rapid clicks on 'high' twice + 'medium' trigger strictly 1 llm.defaults.set RPC
    act(() => {
      radios[2]!.click();
      expect(radios[2]!.disabled).toBe(false);
      radios[2]!.click();
      radios[1]!.click();
    });
    expect(saveCalls).toBe(1);
    expect(radios[2]!.disabled).toBe(true);
    expect(defaultThinking.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      firstSave.resolve(
        makeEnvelope('llm.defaults.set.result', {
          default_llm: { ...FACTORY_DEFAULT, thinking_level: 'high' },
          lexical_model: 'gemini-3.5-flash-lite',
          mode_default_llms: { trpg: { llm: 'gemini', model_name: 'gemini-4-hydrogen', thinking_level: 'low', stream: true } },
          config_default_llm: FACTORY_DEFAULT,
          config_lexical_model: 'gemini-3.5-flash-lite',
          config_mode_default_llms: {},
        }),
      );
    });
    expect(radios[2]!.disabled).toBe(false);
    expect(defaultThinking.getAttribute('aria-busy')).toBeNull();

    // Per-mode thinking segmented same-frame double-click triggers strictly 1 RPC
    const trpgThinking = screen.getByTestId('mode-model-thinking-trpg');
    const trpgRadios = trpgThinking.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    act(() => {
      trpgRadios[1]!.click();
      trpgRadios[1]!.click();
    });
    expect(saveCalls).toBe(2);
    expect(trpgRadios[1]!.disabled).toBe(true);
    await act(async () => {
      modeSave.resolve(
        makeEnvelope('llm.defaults.set.result', {
          default_llm: { ...FACTORY_DEFAULT, thinking_level: 'high' },
          lexical_model: 'gemini-3.5-flash-lite',
          mode_default_llms: { trpg: { llm: 'gemini', model_name: 'gemini-4-hydrogen', thinking_level: 'medium', stream: true } },
          config_default_llm: FACTORY_DEFAULT,
          config_lexical_model: 'gemini-3.5-flash-lite',
          config_mode_default_llms: {},
        }),
      );
    });

    // Reset button same-frame double-click triggers strictly 1 RPC
    const resetBtn = screen.getByTestId('model-settings-reset-btn') as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);
    act(() => {
      resetBtn.click();
      resetBtn.click();
    });
    expect(saveCalls).toBe(3);
    expect(resetBtn.disabled).toBe(true);
    expect(resetBtn.getAttribute('aria-busy')).toBe('true');
    await act(async () => {
      resetSave.resolve(
        makeEnvelope('llm.defaults.set.result', {
          default_llm: FACTORY_DEFAULT,
          lexical_model: 'gemini-3.5-flash-lite',
          mode_default_llms: {},
          config_default_llm: FACTORY_DEFAULT,
          config_lexical_model: 'gemini-3.5-flash-lite',
          config_mode_default_llms: {},
        }),
      );
    });
    expect(resetBtn.disabled).toBe(true);
  });

  it('prevents same-frame double-submit on MemoryPolicyCard reset defaults button', async () => {
    const resetDef = deferred<void>();
    const resetSpy = vi.spyOn(kesoku, 'resetPolicies').mockImplementation(() => resetDef.promise);
    useStore.setState((s) => ({
      policies: {
        ...s.policies,
        policies: { ...s.policies.policies, trpg: 'isolated' },
      },
    }));

    render(<MemoryPolicyCard />);
    const resetBtn = screen.getByRole('button', { name: '恢复默认' }) as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);

    act(() => {
      resetBtn.click();
      expect(resetBtn.disabled).toBe(false);
      resetBtn.click();
    });
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(resetBtn.disabled).toBe(true);
    expect(resetBtn.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      resetDef.resolve();
    });
    expect(resetBtn.disabled).toBe(false);
    expect(resetBtn.getAttribute('aria-busy')).toBeNull();
  });

  it('retains optimistic revoked state if device.list refresh fails, keeps dev-2 locked when expanding dev-3, and suppresses revoke error toast after auth loss', async () => {
    const devices: Device[] = [
      { device_id: 'dev-1', name: 'This Browser', platform: 'web', kind: 'pair', current: true, created_at: 1_760_000_000 },
      { device_id: 'dev-2', name: 'Old Phone', platform: 'android', kind: 'pair', current: false, created_at: 1_760_000_000 },
      { device_id: 'dev-3', name: 'Tablet', platform: 'ios', kind: 'pair', current: false, created_at: 1_760_000_000 },
    ];
    let listCalls = 0;
    const revoke2 = deferred<ReturnType<typeof makeEnvelope>>();
    const revoke1 = deferred<ReturnType<typeof makeEnvelope>>();

    const rpc = vi.fn((type: string, payload?: Record<string, unknown>) => {
      if (type === 'device.list') {
        listCalls += 1;
        if (listCalls === 1) return Promise.resolve(makeEnvelope('device.list.result', { devices }));
        return Promise.reject(new Error('transient refresh error'));
      }
      if (type === 'device.revoke') {
        if (payload?.device_id === 'dev-2') return revoke2.promise;
        if (payload?.device_id === 'dev-1') return revoke1.promise;
      }
      return Promise.resolve(makeEnvelope(`${type}.result`, { ok: true }));
    });
    __test.setSocket({ send: vi.fn(() => 'req'), rpc } as unknown as KesokuSocket);

    render(<SettingsScreen onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId('device-revoke-btn-dev-2'));
    const confirm2 = screen.getByTestId('device-confirm-revoke-btn-dev-2') as HTMLButtonElement;
    act(() => {
      confirm2.click();
    });
    // Expanding dev-3 while dev-2 is revoking keeps dev-2's confirm button visible & disabled
    fireEvent.click(screen.getByTestId('device-revoke-btn-dev-3'));
    expect((screen.getByTestId('device-confirm-revoke-btn-dev-2') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('device-confirm-revoke-btn-dev-3')).toBeTruthy();

    // Resolving dev-2 revoke succeeds even though subsequent device.list fails; optimistic revoked_at stays
    await act(async () => {
      revoke2.resolve(makeEnvelope('device.revoke.result', { ok: true }));
    });
    expect(screen.queryByTestId('device-revoke-btn-dev-2')).toBeNull();
    expect(screen.queryByTestId('device-confirm-revoke-btn-dev-2')).toBeNull();
    expect(screen.getByTestId('device-confirm-revoke-btn-dev-3')).toBeTruthy();

    // Revoking current device when auth drops to 'needed' before RPC resolves does not enqueue spurious error toast
    useStore.setState({ auth: 'ok', toasts: [] });
    fireEvent.click(screen.getByTestId('device-revoke-btn-dev-1'));
    act(() => {
      screen.getByTestId('device-confirm-revoke-btn-dev-1').click();
    });
    await act(async () => {
      useStore.setState({ auth: 'needed' });
      revoke1.reject(new Error('socket closed 4401'));
    });
    expect(useStore.getState().toasts.some((t) => t.tone === 'error' && t.text === '撤销失败')).toBe(false);
  });

  it('guards settings-logout-btn double-click, ignores same-frame Cancel during logout, and surfaces real workoutSync error/export failures', async () => {
    const rpc = vi.fn(async (type: string) =>
      makeEnvelope(`${type}.result`, type === 'device.list' ? { devices: [] } : { ok: true }),
    );
    __test.setSocket({ send: vi.fn(() => 'req'), rpc } as unknown as KesokuSocket);

    const countDef = deferred<number>();
    const countSpy = vi.spyOn(workoutSync, 'countAllDirtyDocs').mockImplementationOnce(() => countDef.promise);
    const logoutDef = deferred<void>();
    const logoutSpy = vi.spyOn(authMod, 'logout').mockImplementation(() => logoutDef.promise);
    vi.spyOn(kesoku, 'stop').mockImplementation(() => {});

    render(<SettingsScreen onClose={() => {}} />);
    const startBtn = screen.getByTestId('settings-logout-btn') as HTMLButtonElement;
    act(() => {
      startBtn.click();
      startBtn.click();
    });
    expect(countSpy).toHaveBeenCalledTimes(1);
    expect(startBtn.disabled).toBe(true);

    await act(async () => {
      countDef.resolve(1);
    });
    await screen.findByTestId('logout-dirty-workout-warn');

    // Real probeAndSync resolves without throwing while setting workoutStore.syncStatus='error' -> must toast error!
    countSpy.mockResolvedValue(1);
    vi.spyOn(workoutSync, 'probeAndSync').mockImplementationOnce(async () => {
      useWorkoutStore.setState({ syncStatus: 'error' });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('logout-sync-now-btn'));
    });
    expect(useStore.getState().toasts.some((t) => t.tone === 'error' && t.text === '同步训练记录失败，请重试')).toBe(true);

    // Real exportBackupJson with IDB failure throws when called with throwOnError -> must toast error!
    vi.spyOn(db.workout_docs, 'toArray').mockRejectedValueOnce(new Error('IDB_READ_FAIL'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('logout-export-backup-btn'));
    });
    expect(useStore.getState().toasts.some((t) => t.tone === 'error' && t.text === '导出备份失败，请重试')).toBe(true);

    // Same-frame Proceed Anyway + Cancel must NOT dismiss the locked confirmation UI or re-expose logout trigger
    const proceedBtn = screen.getByTestId('logout-proceed-anyway-btn') as HTMLButtonElement;
    const cancelBtn = screen.getByRole('button', { name: '取消' }) as HTMLButtonElement;
    act(() => {
      proceedBtn.click();
      cancelBtn.click();
    });
    expect(logoutSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('logout-dirty-workout-warn')).toBeTruthy();
    expect(proceedBtn.disabled).toBe(true);

    await act(async () => {
      logoutDef.resolve();
    });
    expect(useStore.getState().auth).toBe('needed');
  });

  it('deduplicates concurrent real auth.logout() calls and unlocks after rejection', async () => {
    const fetchDef = deferred<Response>();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => fetchDef.promise);
    const deleteSpy = vi.spyOn(db.kv, 'delete').mockRejectedValueOnce(new Error('kv delete fail'));

    const p1 = authMod.logout();
    const p2 = authMod.logout();
    expect(p1).toBe(p2);

    fetchDef.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await expect(p1).rejects.toThrow('kv delete fail');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Unlocked after rejection: subsequent logout initiates a fresh request and succeeds
    deleteSpy.mockResolvedValueOnce(undefined);
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await authMod.logout();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('unlocks ModelSettingsPage on save failure and allows explicitly saving when thinking_level is undefined', async () => {
    actions.setEngineModelDefaults(
      { llm: 'gemini', model_name: 'gemini-4-neon', stream: true },
      {},
      {
        lexicalModel: 'gemini-3.5-flash-lite',
        configDefaultModel: FACTORY_DEFAULT,
        configLexicalModel: 'gemini-3.5-flash-lite',
        configModeDefaultLlms: {},
      },
    );
    const failSave = deferred<ReturnType<typeof makeEnvelope>>();
    let calls = 0;
    const rpc = vi.fn((type: string) => {
      if (type === 'device.list') return Promise.resolve(makeEnvelope('device.list.result', { devices: [] }));
      if (type === 'llm.defaults.set') {
        calls += 1;
        return calls === 1
          ? failSave.promise
          : Promise.resolve(
              makeEnvelope('llm.defaults.set.result', {
                default_llm: FACTORY_DEFAULT,
                lexical_model: 'gemini-3.5-flash-lite',
                mode_default_llms: {},
                config_default_llm: FACTORY_DEFAULT,
                config_lexical_model: 'gemini-3.5-flash-lite',
                config_mode_default_llms: {},
              }),
            );
      }
      return Promise.resolve(makeEnvelope(`${type}.result`, { ok: true }));
    });
    __test.setSocket({ send: vi.fn(() => 'req'), rpc } as unknown as KesokuSocket);

    render(<SettingsScreen onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('settings-open-models'));

    const radios = screen.getByTestId('settings-default-model-thinking').querySelectorAll<HTMLButtonElement>('[role="radio"]');
    // Clicking 'low' when persisted thinking_level is undefined is NOT blocked by clamped display value
    act(() => {
      radios[0]!.click();
      radios[0]!.click();
    });
    expect(calls).toBe(1);
    expect(radios[0]!.disabled).toBe(true);

    // Rejection shows error toast and unlocks savingRef for retry
    await act(async () => {
      failSave.reject(new Error('save failed'));
    });
    expect(radios[0]!.disabled).toBe(false);
    expect(useStore.getState().toasts.some((t) => t.tone === 'error' && t.text === '保存模型设置失败')).toBe(true);

    await act(async () => {
      radios[0]!.click();
    });
    expect(calls).toBe(2);
    expect(useStore.getState().engineDefaultModel?.thinking_level).toBe('low');
  });
});
