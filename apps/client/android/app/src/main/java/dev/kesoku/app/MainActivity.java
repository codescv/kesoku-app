package dev.kesoku.app;

import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.ActionMode;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.annotation.Nullable;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.ServerPath;
import com.getcapacitor.WebViewListener;
import dev.kesoku.app.ota.VibeOtaManager;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Edge-to-edge host activity.
 *
 * <p>The WebView always covers the whole window (behind the status bar, navigation bar and
 * display cutout). System bar / cutout insets are forwarded to the page as the CSS custom
 * properties {@code --safe-top/--safe-right/--safe-bottom/--safe-left} (in CSS px), which the
 * client uses as the fallback for {@code env(safe-area-inset-*)}. While the soft keyboard is
 * visible the window is padded at the bottom by the IME height so the page shrinks above it,
 * and {@code --safe-bottom} drops to 0 because the navigation bar is covered by the keyboard.
 */
public class MainActivity extends BridgeActivity {
    static final int WEBVIEW_TEXT_ZOOM_PERCENT = 100;

    private float safeTopDp = 0f;
    private float safeRightDp = 0f;
    private float safeBottomDp = 0f;
    private float safeLeftDp = 0f;
    private float imeDp = 0f;
    private volatile boolean systemMenuSuppressed = false;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean otaReadyConfirmed = new AtomicBoolean(false);
    @Nullable private Runnable otaReadyCallback;
    @Nullable private Runnable otaWatchdogRunnable;
    private long otaWatchdogRemainingMs = 0L;
    private long otaWatchdogArmedAtMs = 0L;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        CrashLogRecorder.install(getApplicationContext(), KesokuDiagLog.shared());
        float initFontScale = getResources().getConfiguration().fontScale;
        KesokuDiagLog.shared().log(
            "APP",
            String.format(
                Locale.US,
                "launch api=%d fontScale=%.2f textZoom=%d",
                Build.VERSION.SDK_INT,
                initFontScale,
                WEBVIEW_TEXT_ZOOM_PERCENT
            )
        );
        // Local plugins must be registered before super.onCreate() builds the bridge.
        registerPlugin(KesokuSecureStorePlugin.class);
        registerPlugin(KesokuSelectionPlugin.class);
        registerPlugin(KesokuTtsPlugin.class);
        registerPlugin(KesokuUpdaterPlugin.class);
        registerPlugin(KesokuFeedbackPlugin.class);
        registerPlugin(KesokuOtaPlugin.class);

        // Evaluate silent next-launch OTA state once per process (and read live state on Activity
        // recreate) before Capacitor mounts web root.
        VibeOtaManager.LaunchDecision otaLaunch =
            KesokuOtaRuntime.prepareLaunchOnce(getApplicationContext());
        if (otaLaunch.otaDirectory != null) {
            bridgeBuilder.setServerPath(
                new ServerPath(ServerPath.PathType.BASE_PATH, otaLaunch.otaDirectory.getAbsolutePath())
            );
        } else {
            bridgeBuilder.setServerPath(
                new ServerPath(ServerPath.PathType.ASSET_PATH, Bridge.DEFAULT_WEB_ASSET_DIR)
            );
        }
        otaReadyConfirmed.set(!otaLaunch.needsConfirmation);
        if (otaLaunch.needsConfirmation) {
            otaWatchdogRemainingMs =
                KesokuOtaRuntime.getManager(getApplicationContext()).getConfig().watchdogTimeoutMs;
            otaReadyCallback = () -> {
                otaReadyConfirmed.set(true);
                mainHandler.post(this::cancelOtaWatchdog);
            };
            KesokuOtaRuntime.setOnAppReadyCallback(otaReadyCallback);
        } else {
            KesokuOtaRuntime.setOnAppReadyCallback(null);
        }

        super.onCreate(savedInstanceState);

        if (otaLaunch.needsConfirmation && !otaReadyConfirmed.get()) {
            armOtaWatchdog();
        }

        Window window = getWindow();
        if (window != null) {
            WindowCompat.setDecorFitsSystemWindows(window, false);
            window.setStatusBarColor(Color.TRANSPARENT);
            window.setNavigationBarColor(Color.TRANSPARENT);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.setStatusBarContrastEnforced(false);
                window.setNavigationBarContrastEnforced(false);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                WindowManager.LayoutParams lp = window.getAttributes();
                lp.layoutInDisplayCutoutMode =
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                        ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                        : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                window.setAttributes(lp);
            }
            applySystemBarAppearance();

            View decorView = window.getDecorView();
            View content = findViewById(android.R.id.content);
            if (content != null) {
                content.setPadding(0, 0, 0, 0);
            }

            float initDensity = getResources().getDisplayMetrics().density;
            if (initDensity <= 0f) initDensity = 1f;
            int statusBarResId = getResources().getIdentifier("status_bar_height", "dimen", "android");
            int fallbackStatusBarPx = statusBarResId > 0 ? getResources().getDimensionPixelSize(statusBarResId) : 0;
            if (fallbackStatusBarPx > 0) {
                safeTopDp = fallbackStatusBarPx / initDensity;
            }

            ViewCompat.setOnApplyWindowInsetsListener(decorView, (v, windowInsets) -> {
                Insets bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                );
                Insets stableBars = windowInsets.getInsetsIgnoringVisibility(
                    WindowInsetsCompat.Type.statusBars() | WindowInsetsCompat.Type.displayCutout()
                );
                Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
                boolean kbVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime());
                float density = getResources().getDisplayMetrics().density;
                if (density <= 0f) density = 1f;

                int topPx = Math.max(bars.top, Math.max(stableBars.top, fallbackStatusBarPx));
                int rightPx = Math.max(bars.right, stableBars.right);
                int leftPx = Math.max(bars.left, stableBars.left);
                safeTopDp = topPx / density;
                safeRightDp = rightPx / density;
                safeBottomDp = (kbVisible ? 0 : bars.bottom) / density;
                safeLeftDp = leftPx / density;

                // Keep the WebView full-screen; only lift it above the keyboard while it is open.
                int imePadBottom = kbVisible && ime.bottom > 0 ? ime.bottom : 0;
                imeDp = imePadBottom / density;
                v.setPadding(0, 0, 0, imePadBottom);
                if (content != null) {
                    content.setPadding(0, 0, 0, 0);
                }
                syncSafeAreaCssVars();

                return new WindowInsetsCompat.Builder(windowInsets)
                    .setInsets(
                        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout(),
                        Insets.of(0, 0, 0, 0)
                    )
                    .build();
            });
            ViewCompat.requestApplyInsets(decorView);
        }

        if (getBridge() != null) {
            getBridge().addWebViewListener(new WebViewListener() {
                @Override
                public void onPageCommitVisible(WebView view, String url) {
                    syncSafeAreaCssVars();
                }

                @Override
                public void onPageLoaded(WebView view) {
                    syncSafeAreaCssVars();
                }
            });
            WebView webView = getBridge().getWebView();
            if (webView != null) {
                applyWebViewTypography(webView);
                if (webView instanceof KesokuWebView) {
                    ((KesokuWebView) webView).setSystemMenuSuppressed(systemMenuSuppressed);
                }
                webView.setBackgroundColor(Color.TRANSPARENT);
                webView.postDelayed(this::syncSafeAreaCssVars, 150);
                webView.postDelayed(this::syncSafeAreaCssVars, 600);
            }
        }
    }

    @Override
    public void onStart() {
        super.onStart();
        if (!otaReadyConfirmed.get() && otaWatchdogRemainingMs > 0L && otaWatchdogRunnable == null) {
            armOtaWatchdog();
        }
    }

    @Override
    public void onStop() {
        pauseOtaWatchdog();
        super.onStop();
    }

    @Override
    public void onDestroy() {
        cancelOtaWatchdog();
        KesokuOtaRuntime.clearOnAppReadyCallback(otaReadyCallback);
        otaReadyCallback = null;
        super.onDestroy();
    }

    private void armOtaWatchdog() {
        if (otaReadyConfirmed.get() || otaWatchdogRemainingMs <= 0L) return;
        cancelOtaWatchdog();
        otaWatchdogArmedAtMs = SystemClock.elapsedRealtime();
        otaWatchdogRunnable = () -> {
            otaWatchdogRunnable = null;
            otaWatchdogArmedAtMs = 0L;
            if (otaReadyConfirmed.get() || isFinishing() || isDestroyed()) return;
            VibeOtaManager mgr = KesokuOtaRuntime.getManager(getApplicationContext());
            VibeOtaManager.RollbackResult rb =
                KesokuOtaRuntime.rollbackUnconfirmedLaunch(getApplicationContext(), "watchdog-timeout");
            if (rb.rolledBack && getBridge() != null) {
                WebView wv = getBridge().getWebView();
                if (wv != null) {
                    wv.clearCache(true);
                }
                if (rb.targetDirectory != null) {
                    getBridge().setServerBasePath(rb.targetDirectory.getAbsolutePath());
                } else {
                    getBridge().setServerAssetPath(Bridge.DEFAULT_WEB_ASSET_DIR);
                }
                if (rb.needsConfirmation) {
                    otaWatchdogRemainingMs = mgr.getConfig().watchdogTimeoutMs;
                    armOtaWatchdog();
                } else {
                    otaReadyConfirmed.set(true);
                    otaWatchdogRemainingMs = 0L;
                    otaReadyCallback = null;
                }
            } else if (!rb.needsConfirmation) {
                otaReadyConfirmed.set(true);
                otaWatchdogRemainingMs = 0L;
                otaReadyCallback = null;
            }
        };
        mainHandler.postDelayed(otaWatchdogRunnable, otaWatchdogRemainingMs);
    }

    private void pauseOtaWatchdog() {
        if (otaWatchdogRunnable != null) {
            mainHandler.removeCallbacks(otaWatchdogRunnable);
            otaWatchdogRunnable = null;
            if (otaWatchdogArmedAtMs > 0L) {
                long elapsed = Math.max(0L, SystemClock.elapsedRealtime() - otaWatchdogArmedAtMs);
                otaWatchdogRemainingMs = Math.max(1_000L, otaWatchdogRemainingMs - elapsed);
                otaWatchdogArmedAtMs = 0L;
            }
        }
    }

    private void cancelOtaWatchdog() {
        if (otaWatchdogRunnable != null) {
            mainHandler.removeCallbacks(otaWatchdogRunnable);
            otaWatchdogRunnable = null;
        }
        otaWatchdogArmedAtMs = 0L;
        otaWatchdogRemainingMs = 0L;
    }

    @Override
    public void onResume() {
        super.onResume();
        if (getWindow() != null) {
            ViewCompat.requestApplyInsets(getWindow().getDecorView());
        }
        syncSafeAreaCssVars();
        KesokuUpdaterPlugin.resumePendingApkInstall(this);
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        applySystemBarAppearance();
        if (getBridge() != null) {
            applyWebViewTypography(getBridge().getWebView());
        }
        if (getWindow() != null) {
            ViewCompat.requestApplyInsets(getWindow().getDecorView());
        }
    }

    /**
     * Lock Chromium WebView's text zoom to 100% so CSS pixel font sizes match iOS WKWebView
     * regardless of Android's system {@code fontScale}. Calling {@code setTextZoom}
     * unconditionally marks text zoom as embedder-controlled in Chromium WebView so later
     * system font scale updates cannot override it.
     */
    private void applyWebViewTypography(WebView webView) {
        if (webView == null) return;
        WebSettings settings = webView.getSettings();
        if (settings != null) {
            settings.setTextZoom(WEBVIEW_TEXT_ZOOM_PERCENT);
        }
    }

    /**
     * Suppress or restore the native floating text-selection ActionMode menu while keeping
     * selection handles active in {@link KesokuWebView}.
     */
    public void setSystemMenuSuppressed(boolean suppressed) {
        this.systemMenuSuppressed = suppressed;
        if (getBridge() != null && getBridge().getWebView() instanceof KesokuWebView) {
            ((KesokuWebView) getBridge().getWebView()).setSystemMenuSuppressed(suppressed);
        }
    }

    @Override
    public void onActionModeStarted(ActionMode mode) {
        super.onActionModeStarted(mode);
        if (getBridge() != null && getBridge().getWebView() instanceof KesokuWebView) {
            ((KesokuWebView) getBridge().getWebView()).onHostActionModeStarted(mode);
        }
    }

    @Override
    public void onActionModeFinished(ActionMode mode) {
        super.onActionModeFinished(mode);
        if (getBridge() != null && getBridge().getWebView() instanceof KesokuWebView) {
            ((KesokuWebView) getBridge().getWebView()).onHostActionModeFinished(mode);
        }
    }

    /** Dark status/navigation icons on the light theme, light icons on the dark theme. */
    private void applySystemBarAppearance() {
        Window window = getWindow();
        if (window == null) return;
        boolean night =
            (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(window, window.getDecorView());
        controller.setAppearanceLightStatusBars(!night);
        controller.setAppearanceLightNavigationBars(!night);
    }

    private void syncSafeAreaCssVars() {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        WebView webView = getBridge().getWebView();
        String js = String.format(
            Locale.US,
            "(function(){var r=document.documentElement.style;"
                + "r.setProperty('--safe-top','%.2fpx');"
                + "r.setProperty('--safe-right','%.2fpx');"
                + "r.setProperty('--safe-bottom','%.2fpx');"
                + "r.setProperty('--safe-left','%.2fpx');"
                + "r.setProperty('--keyboard-height','%.2fpx');"
                + "})();",
            safeTopDp, safeRightDp, safeBottomDp, safeLeftDp, imeDp
        );
        webView.post(() -> webView.evaluateJavascript(js, null));
    }
}
