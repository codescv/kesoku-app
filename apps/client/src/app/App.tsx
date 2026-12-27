import { useEffect, useState } from 'react';
import { getUiLocale, refreshSystemLanguage, setUiLanguage, t } from '@kesoku/ui';
import { kesoku } from '../lib/client';
import { actions, DEFAULT_SETTINGS, normalizeFontSize, useStore, type Screen, type Settings } from '../lib/store';
import { getAuthInfo, hasCredentials } from '../lib/auth';
import { getHostBridge } from '../lib/hostBridge';
import { db, kvGet, kvSet, loadMessages, purgeSessionFromDb, reconcileSessionsInDb } from '../lib/db';
import { deleteSessionScroll, hydrateSessionScrolls } from '../lib/scrollMemory';
import { AuthScreen } from '../features/auth/AuthScreen';
import { workoutActions } from '../features/workout/store';
import { workoutSync } from '../features/workout/sync';
import { onDeepLink } from '../native/deeplinks';
import { notifyOtaAppReady, OTA_BOOT_SYNC_DELAY_MS, syncOtaInBackground } from '../native/ota';
import { getPlatform, isNative } from '../native/platform';
import { Shell } from './Shell';

export const THEME_COLORS = { light: '#FAF8F5', dark: '#15171C' } as const;

export function resolveTheme(theme: Settings['theme']): 'light' | 'dark' {
  if (theme === 'light' || theme === 'dark') return theme;
  try {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

/** Keep the browser / PWA / native status bar in step with the resolved chat theme. */
export function applyThemeChrome(theme: Settings['theme']): 'light' | 'dark' {
  const resolved = resolveTheme(theme);
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.resolvedTheme = resolved;
  root.style.colorScheme = resolved;
  const metas = Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  if (!metas.length) {
    const m = document.createElement('meta');
    m.name = 'theme-color';
    document.head.appendChild(m);
    metas.push(m);
  }
  for (const m of metas) {
    // A user-chosen theme overrides any media-scoped tags from index.html.
    m.removeAttribute('media');
    m.content = THEME_COLORS[resolved];
  }
  return resolved;
}

function useTheme() {
  const theme = useStore((s) => s.settings.theme);
  const fontSize = useStore((s) => s.settings.fontSize);
  useEffect(() => {
    document.documentElement.dataset.platform = getPlatform();
  }, []);
  useEffect(() => {
    document.documentElement.dataset.fontsize = normalizeFontSize(fontSize);
  }, [fontSize]);
  useEffect(() => {
    applyThemeChrome(theme);
    if (theme !== 'system' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyThemeChrome('system');
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [theme]);
}

/** Mirror the resolved UI locale to native (iOS dialogs / QR scanner read Preferences `kesoku_ui_lang`). */
function syncNativeUiLanguage(): void {
  if (!isNative()) return;
  const prefs = (window as unknown as { Capacitor?: { Plugins?: { Preferences?: { set?: (o: { key: string; value: string }) => Promise<unknown> } } } }).Capacitor?.Plugins?.Preferences;
  void prefs?.set?.({ key: 'kesoku_ui_lang', value: getUiLocale() })?.catch?.(() => {});
}

function useLanguage() {
  const language = useStore((s) => s.settings.language);
  useEffect(() => {
    setUiLanguage(language);
    syncNativeUiLanguage();
    if (language !== 'system' || typeof window === 'undefined') return;
    const onChange = () => {
      refreshSystemLanguage();
      syncNativeUiLanguage();
    };
    window.addEventListener('languagechange', onChange);
    return () => window.removeEventListener('languagechange', onChange);
  }, [language]);
}

const RESTORABLE_SCREENS = new Set<Screen>(['chat', 'tools', 'workout', 'diary', 'notes', 'files', 'memory', 'studio', 'settings']);

async function restoreLocal() {
  const settings = await kvGet<Settings>('settings', DEFAULT_SETTINGS);
  const hostSettings = await Promise.resolve(getHostBridge()?.loadSettings?.()).catch(() => null);
  const mergedHost = hostSettings && typeof hostSettings === 'object' && !Array.isArray(hostSettings) ? (hostSettings as Partial<Settings>) : {};
  actions.setSettings({ ...DEFAULT_SETTINGS, ...settings, ...mergedHost });
  const rows = await db.sessions.toArray().catch(() => []);
  if (rows.length) actions.setSessions(rows.map((r) => r.data));
  await hydrateSessionScrolls().catch(() => {});
  const last = await kvGet<string | null>('last_session', null);
  if (last) {
    const items = await loadMessages(last).catch(() => []);
    useStore.setState((s) => ({ currentSessionId: last, items: { ...s.items, [last]: items } }));
    actions.setUi({ launchpad: false });
  }
  await workoutActions.hydrate().catch(() => {});
  const lastScreen = await kvGet<Screen>('last_screen', 'chat').catch(() => 'chat' as Screen);
  if (RESTORABLE_SCREENS.has(lastScreen) && lastScreen !== 'chat') {
    const fallbackReturn = lastScreen === 'workout' || lastScreen === 'diary' || lastScreen === 'notes' || lastScreen === 'files' ? 'tools' : 'chat';
    const savedReturn = await kvGet<'chat' | 'tools'>('last_tool_return_screen', fallbackReturn).catch(() => fallbackReturn);
    const toolReturnScreen = savedReturn === 'tools' || savedReturn === 'chat' ? savedReturn : fallbackReturn;
    actions.setUi({ screen: lastScreen, toolReturnScreen });
  }
  const info = await getAuthInfo();
  if (info) useStore.setState({ authKind: info.kind, email: info.email ?? null });
}

export function App() {
  useTheme();
  useLanguage();
  const auth = useStore((s) => s.auth);
  const [pairCode, setPairCode] = useState<string | undefined>();
  const [pairRelay, setPairRelay] = useState<string | undefined>();
  const [booted, setBooted] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      await restoreLocal().catch(() => {});
      const ok = await hasCredentials().catch(() => false);
      if (!alive) return;
      setBooted(true);
      if (ok) {
        useStore.setState({ auth: 'ok' });
        void kesoku.start();
      } else if (!isNative() && !getHostBridge()?.preferPairing) {
        // Web: the HttpOnly session cookie may still be valid even without the local marker — probe it.
        void kesoku.start();
        setTimeout(() => {
          if (useStore.getState().auth === 'unknown') {
            kesoku.stop();
            useStore.setState({ auth: 'needed' });
          }
        }, 5000);
      } else useStore.setState({ auth: 'needed' });
    })();
    return () => {
      alive = false;
    };
  }, []);

  // Silent next-launch OTA: confirm healthy mount to cancel native rollback watchdog, then check
  // for newer signed web bundles in the background after first paint.
  useEffect(() => {
    if (!booted || !isNative()) return;
    void notifyOtaAppReady();
    const timer = setTimeout(() => {
      void syncOtaInBackground({ force: true });
    }, OTA_BOOT_SYNC_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [booted]);

  // Persist session list snapshot & last screen for offline start and purge removed sessions.
  useEffect(
    () =>
      useStore.subscribe((s, prev) => {
        if (s.sessions !== prev.sessions) {
          for (const id of Object.keys(prev.sessions)) {
            if (!(id in s.sessions) && !s.ui.roleFilter) {
              deleteSessionScroll(id);
              void purgeSessionFromDb(id).catch(() => {});
            }
          }
          void reconcileSessionsInDb(s.sessions, s.ui.roleFilter).catch(() => {});
        }
        if (s.ui.screen !== prev.ui.screen) {
          void kvSet('last_screen', s.ui.screen).catch(() => {});
        }
        if (s.ui.toolReturnScreen !== prev.ui.toolReturnScreen) {
          void kvSet('last_tool_return_screen', s.ui.toolReturnScreen).catch(() => {});
        }
      }),
    [],
  );

  // Deep links: kesoku://mode/* and kesoku://pair?code=...&relay=...
  useEffect(
    () =>
      onDeepLink((link) => {
        if (link.kind === 'pair') {
          setPairCode(link.code);
          if (link.relay) setPairRelay(link.relay);
          actions.setUi({ screen: 'chat', toolReturnScreen: 'chat' });
          void kvSet('last_screen', 'chat').catch(() => {});
          if (useStore.getState().auth !== 'ok') useStore.setState({ auth: 'needed' });
        } else if (link.kind === 'mode') {
          useStore.setState({ currentSessionId: null });
          actions.setUi({ screen: 'chat', toolReturnScreen: 'chat' });
          void kvSet('last_screen', 'chat').catch(() => {});
          if (useStore.getState().auth === 'ok') void kesoku.createSession({ mode: link.mode_id as never }).catch(() => actions.toast(t('app.createSessionFailed'), 'error'));
        }
      }),
    [],
  );

  // Background: disconnect 30 s after hide (native), resume + sync on foreground (never switch screens).
  useEffect(() => {
    let suspendTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    let lastForegroundAt = 0;
    let appStateHandle: { remove?: () => void | Promise<void> } | null = null;

    const scheduleSuspend = () => {
      if (!isNative() || suspendTimer) return;
      suspendTimer = setTimeout(() => {
        suspendTimer = null;
        kesoku.suspend();
      }, 30_000);
    };
    const onForeground = () => {
      if (suspendTimer) {
        clearTimeout(suspendTimer);
        suspendTimer = null;
      }
      kesoku.resume();
      const now = Date.now();
      if (now - lastForegroundAt >= 500) {
        lastForegroundAt = now;
        void workoutSync.onForeground();
        if (isNative()) void syncOtaInBackground();
      }
    };
    const onVis = () => {
      if (document.visibilityState === 'hidden') scheduleSuspend();
      else onForeground();
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted && document.visibilityState !== 'hidden') onForeground();
    };
    const onOnline = () => {
      if (document.visibilityState !== 'hidden') {
        kesoku.resume();
        if (isNative()) void syncOtaInBackground();
      }
    };

    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);

    if (isNative()) {
      const capApp = (
        window as unknown as {
          Capacitor?: {
            Plugins?: {
              App?: {
                addListener?: (
                  event: 'appStateChange',
                  cb: (state: { isActive: boolean }) => void,
                ) => Promise<{ remove?: () => void | Promise<void> }> | { remove?: () => void | Promise<void> };
              };
            };
          };
        }
      ).Capacitor?.Plugins?.App;
      if (typeof capApp?.addListener === 'function') {
        void Promise.resolve(
          capApp.addListener('appStateChange', ({ isActive }) => {
            if (isActive) onForeground();
            else scheduleSuspend();
          }),
        )
          .then((handle) => {
            if (disposed) void handle?.remove?.();
            else appStateHandle = handle;
          })
          .catch(() => {});
      }
    }

    return () => {
      disposed = true;
      if (suspendTimer) clearTimeout(suspendTimer);
      suspendTimer = null;
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
      void appStateHandle?.remove?.();
    };
  }, []);

  if (!booted || auth === 'unknown') return <div className="k-boot" aria-busy="true" />;
  if (auth === 'needed')
    return (
      <AuthScreen
        key={`${pairCode ?? ''}|${pairRelay ?? ''}`}
        initialCode={pairCode}
        initialRelay={pairRelay}
        onDone={() => {
          useStore.setState({ auth: 'ok' });
          void getAuthInfo().then((i) => i && useStore.setState({ authKind: i.kind, email: i.email ?? null }));
          kesoku.stop();
          void kesoku.start();
        }}
      />
    );
  return <Shell />;
}
