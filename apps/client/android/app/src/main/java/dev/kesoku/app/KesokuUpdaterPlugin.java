package dev.kesoku.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import androidx.annotation.Nullable;
import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Native in-app APK updater (`KesokuUpdater`):
 * <ul>
 *   <li>{@link #downloadAndInstallApk(PluginCall)}: streams a GitHub Release APK into
 *       {@code <cacheDir>/updates/kesoku-<version>.apk} via atomic unique-{@code .tmp} rename
 *       under a single-flight guard, enforcing HTTPS + GitHub host allowlist across up to 5
 *       redirects, emitting thread-safe {@code apkDownloadProgress} events, verifying ZIP/APK
 *       structure + optional {@code SHA256SUMS.txt} + {@code dev.kesoku.app} packageName /
 *       non-downgrade {@code versionCode} + installed signing certificate match, and launching the
 *       system package installer on the main thread (or persisting pending resume across
 *       backgrounding / Android 11+ permission-toggle process death).</li>
 *   <li>{@link #installApkFile(PluginCall)}: re-verifies canonical cache confinement and signing
 *       certificates before launching the system package installer for an already-downloaded
 *       cached APK.</li>
 *   <li>{@link #resumePendingApkInstall(Activity)}: called from {@code MainActivity.onResume()} so
 *       returning from {@link Settings#ACTION_MANAGE_UNKNOWN_APP_SOURCES} or returning to the
 *       foreground after a backgrounded download re-verifies the cached APK on a background thread,
 *       launches the installer, and notifies JS ({@code apkInstallResumed}).</li>
 * </ul>
 */
@CapacitorPlugin(name = "KesokuUpdater")
public class KesokuUpdaterPlugin extends Plugin {
    private static final String UPDATER_PREFS = "kesoku_updater";
    private static final String KEY_PENDING_APK_PATH = "pending_apk_path";
    private static final String KEY_PENDING_APK_SAVED_AT = "pending_apk_saved_at";
    private static final long PENDING_APK_TTL_MS = 30L * 60L * 1000L;

    private static final ExecutorService STATIC_IO = Executors.newCachedThreadPool();
    private static final DirectInstallCoordinator DIRECT_INSTALL = new DirectInstallCoordinator();
    private static final AtomicBoolean APK_DOWNLOAD_IN_FLIGHT = new AtomicBoolean(false);
    @Nullable private static volatile KesokuUpdaterPlugin activeInstance;

    private final ExecutorService ioPool = Executors.newCachedThreadPool();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    @Override
    public void load() {
        super.load();
        activeInstance = this;
    }

    @Override
    protected void handleOnDestroy() {
        if (activeInstance == this) {
            activeInstance = null;
        }
        ioPool.shutdownNow();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void downloadAndInstallApk(PluginCall call) {
        final String rawUrl = call.getString("url", "");
        final String version = call.getString("version", "latest");
        final long expectedSize = safeLong(call, "expectedSize", -1L);
        final String sha256SumsUrl = call.getString("sha256SumsUrl");
        final String apkName = call.getString("apkName");
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            call.reject("Missing APK download URL", "invalid-argument");
            return;
        }
        if (!APK_DOWNLOAD_IN_FLIGHT.compareAndSet(false, true)) {
            call.reject("An APK update download is already in progress", "in-progress");
            return;
        }

        final Context appCtx = getContext().getApplicationContext();
        ioPool.execute(() -> {
            try {
                KesokuDiagLog.shared().log("UPDATE", "downloading APK v=" + version);
                File updatesDir = new File(appCtx.getCacheDir(), "updates");
                ApkUpdaterSupport support = new ApkUpdaterSupport();
                ApkUpdaterSupport.DownloadResult res = support.downloadAndVerifyApk(
                    updatesDir,
                    rawUrl.trim(),
                    version,
                    expectedSize,
                    null,
                    sha256SumsUrl,
                    apkName,
                    tmpFile -> ApkSignatureValidator.validate(appCtx, tmpFile),
                    (downloadedBytes, totalBytes, percent) -> {
                        JSObject progress = new JSObject();
                        progress.put("downloadedBytes", downloadedBytes);
                        progress.put("totalBytes", totalBytes);
                        progress.put("percent", percent);
                        notifyListenersSafe("apkDownloadProgress", progress);
                    }
                );

                mainHandler.post(() -> {
                    try {
                        InstallLaunchOutcome outcome =
                            launchApkInstallerOnMainThread(appCtx, getActivity(), res.apkFile);
                        KesokuDiagLog.shared().log(
                            "UPDATE",
                            "verified APK bytes=" + res.sizeBytes
                                + " launched=" + outcome.installerLaunched
                                + " needsPermission=" + outcome.needsPermission
                                + " pendingResume=" + outcome.pendingResume
                        );
                        JSObject ret = new JSObject();
                        ret.put("filePath", res.apkFile.getAbsolutePath());
                        ret.put("sizeBytes", res.sizeBytes);
                        ret.put("sha256", res.sha256Hex);
                        ret.put("installerLaunched", outcome.installerLaunched);
                        ret.put("installed", outcome.installerLaunched);
                        ret.put("needsPermission", outcome.needsPermission);
                        ret.put("pendingResume", outcome.pendingResume);
                        call.resolve(ret);
                    } catch (Exception e) {
                        KesokuDiagLog.shared().log("UPDATE", "installer launch failed: " + e.getMessage());
                        call.reject("Failed to launch APK installer: " + e.getMessage(), "update-failed", e);
                    }
                });
            } catch (Exception e) {
                KesokuDiagLog.shared().log("UPDATE", "downloadAndInstallApk failed: " + e.getMessage());
                call.reject("APK download failed: " + e.getMessage(), "update-failed", e);
            } finally {
                APK_DOWNLOAD_IN_FLIGHT.set(false);
            }
        });
    }

    @PluginMethod
    public void installApkFile(PluginCall call) {
        final String filePath = call.getString("filePath", "");
        if (filePath == null || filePath.trim().isEmpty()) {
            call.reject("Missing filePath", "invalid-argument");
            return;
        }
        final Context appCtx = getContext().getApplicationContext();
        ioPool.execute(() -> {
            try {
                File updatesDir = new File(appCtx.getCacheDir(), "updates");
                File apkFile = ApkUpdaterSupport.resolveSafeCachedApk(updatesDir, filePath);
                if (apkFile == null) {
                    call.reject("APK file not found in updates cache", "not-found");
                    return;
                }
                ApkSignatureValidator.validate(appCtx, apkFile);
                mainHandler.post(() -> {
                    try {
                        InstallLaunchOutcome outcome =
                            launchApkInstallerOnMainThread(appCtx, getActivity(), apkFile);
                        JSObject ret = new JSObject();
                        ret.put("filePath", apkFile.getAbsolutePath());
                        ret.put("sizeBytes", apkFile.length());
                        ret.put("installerLaunched", outcome.installerLaunched);
                        ret.put("installed", outcome.installerLaunched);
                        ret.put("needsPermission", outcome.needsPermission);
                        ret.put("pendingResume", outcome.pendingResume);
                        call.resolve(ret);
                    } catch (Exception e) {
                        KesokuDiagLog.shared().log("UPDATE", "installApkFile launch failed: " + e.getMessage());
                        call.reject("Failed to launch APK installer: " + e.getMessage(), "update-failed", e);
                    }
                });
            } catch (Exception e) {
                KesokuDiagLog.shared().log("UPDATE", "installApkFile failed: " + e.getMessage());
                call.reject("Failed to launch APK installer: " + e.getMessage(), "update-failed", e);
            }
        });
    }

    public static void resumePendingApkInstall(Activity activity) {
        final Context appCtx = activity.getApplicationContext();
        if (!DIRECT_INSTALL.hasPending()) {
            String persisted = readFreshPersistedPendingApk(appCtx);
            if (persisted != null) {
                DIRECT_INSTALL.restorePendingIfEmpty(persisted);
            }
        }
        if (!DIRECT_INSTALL.hasPending()) {
            return;
        }
        boolean canInstall = canRequestPackageInstallsCompat(appCtx);
        final String consumedPath = DIRECT_INSTALL.consumePendingIfReady(
            canInstall,
            path -> new File(path).isFile()
        );
        if (consumedPath == null) {
            if (canInstall) {
                clearPersistedPendingApk(appCtx);
            }
            return;
        }
        clearPersistedPendingApk(appCtx);

        STATIC_IO.execute(() -> {
            try {
                File updatesDir = new File(appCtx.getCacheDir(), "updates");
                File safeFile = ApkUpdaterSupport.resolveSafeCachedApk(updatesDir, consumedPath);
                if (safeFile == null) {
                    emitApkInstallResumed(consumedPath, false);
                    return;
                }
                ApkSignatureValidator.validate(appCtx, safeFile);
                new Handler(Looper.getMainLooper()).post(() -> {
                    if (activity.isFinishing() || activity.isDestroyed()
                        || (activity instanceof MainActivity && !((MainActivity) activity).isActivityResumed())) {
                        // Activity backgrounded again before validation finished: re-queue cleanly
                        DIRECT_INSTALL.queuePending(safeFile.getAbsolutePath());
                        persistPendingApk(appCtx, safeFile.getAbsolutePath());
                        return;
                    }
                    try {
                        startPackageInstallViewIntent(activity, safeFile);
                        KesokuDiagLog.shared().log("UPDATE", "auto-resumed APK installer on foreground");
                        emitApkInstallResumed(safeFile.getAbsolutePath(), true);
                    } catch (Exception e) {
                        KesokuDiagLog.shared().log(
                            "UPDATE",
                            "resumePendingApkInstall start failed: " + e.getMessage()
                        );
                        emitApkInstallResumed(safeFile.getAbsolutePath(), false);
                    }
                });
            } catch (Exception e) {
                KesokuDiagLog.shared().log(
                    "UPDATE",
                    "resumePendingApkInstall verify failed: " + e.getMessage()
                );
                emitApkInstallResumed(consumedPath, false);
            }
        });
    }

    /**
     * Background startup cleanup of orphaned {@code .apk.tmp} files and already-installed cached
     * APKs ({@code versionCode <= installedVersionCode}) while preserving any active pending APK.
     */
    public static void cleanupStaleUpdateFiles(Context context) {
        final Context appCtx = context.getApplicationContext();
        STATIC_IO.execute(() -> {
            if (APK_DOWNLOAD_IN_FLIGHT.get()) {
                return;
            }
            File updatesDir = new File(appCtx.getCacheDir(), "updates");
            if (!updatesDir.isDirectory()) {
                return;
            }
            String pendingInMem = DIRECT_INSTALL.getPendingApkPath();
            String pendingOnDisk = readFreshPersistedPendingApk(appCtx);
            long installedVersionCode = -1L;
            try {
                PackageInfo pi = appCtx.getPackageManager().getPackageInfo(appCtx.getPackageName(), 0);
                installedVersionCode = PackageInfoCompat.getLongVersionCode(pi);
            } catch (Exception ignored) {}

            synchronized (ApkUpdaterSupport.UPDATES_DIR_LOCK) {
                if (APK_DOWNLOAD_IN_FLIGHT.get()) {
                    return;
                }
                File[] files = updatesDir.listFiles();
                if (files == null) return;
                for (File f : files) {
                    if (f == null || !f.isFile()) continue;
                    String path = f.getAbsolutePath();
                    if (path.equals(pendingInMem) || path.equals(pendingOnDisk)) {
                        continue;
                    }
                    String name = f.getName().toLowerCase(Locale.ROOT);
                    if (name.endsWith(".apk.tmp")) {
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                        continue;
                    }
                    if (name.endsWith(".apk") && installedVersionCode > 0) {
                        try {
                            PackageInfo arch = appCtx.getPackageManager().getPackageArchiveInfo(path, 0);
                            if (arch == null
                                || PackageInfoCompat.getLongVersionCode(arch) <= installedVersionCode) {
                                //noinspection ResultOfMethodCallIgnored
                                f.delete();
                            }
                        } catch (Exception ignored) {}
                    }
                }
            }
        });
    }

    private static final class InstallLaunchOutcome {
        final boolean installerLaunched;
        final boolean needsPermission;
        final boolean pendingResume;

        InstallLaunchOutcome(boolean installerLaunched, boolean needsPermission, boolean pendingResume) {
            this.installerLaunched = installerLaunched;
            this.needsPermission = needsPermission;
            this.pendingResume = pendingResume;
        }
    }

    private static InstallLaunchOutcome launchApkInstallerOnMainThread(
        Context appCtx,
        @Nullable Activity activity,
        File apkFile
    ) {
        boolean foregrounded = activity != null
            && !activity.isFinishing()
            && !activity.isDestroyed()
            && (!(activity instanceof MainActivity) || ((MainActivity) activity).isActivityResumed());

        boolean canInstall = canRequestPackageInstallsCompat(appCtx);
        if (!foregrounded) {
            // Avoid silent Android 10+ Background Activity Launch (BAL) drops: queue for onResume.
            DIRECT_INSTALL.queuePending(apkFile.getAbsolutePath());
            persistPendingApk(appCtx, apkFile.getAbsolutePath());
            return new InstallLaunchOutcome(false, !canInstall, true);
        }

        DirectInstallCoordinator.Action action =
            DIRECT_INSTALL.onApkReady(apkFile.getAbsolutePath(), canInstall);
        if (action == DirectInstallCoordinator.Action.REQUEST_PERMISSION) {
            persistPendingApk(appCtx, apkFile.getAbsolutePath());
            try {
                Intent permIntent = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + appCtx.getPackageName())
                );
                try {
                    activity.startActivity(permIntent);
                } catch (ActivityNotFoundException fallbackErr) {
                    Intent fallback = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                    activity.startActivity(fallback);
                }
            } catch (RuntimeException e) {
                DIRECT_INSTALL.clearPending();
                clearPersistedPendingApk(appCtx);
                throw e;
            }
            return new InstallLaunchOutcome(false, true, false);
        }
        clearPersistedPendingApk(appCtx);
        startPackageInstallViewIntent(activity, apkFile);
        return new InstallLaunchOutcome(true, false, false);
    }

    private static boolean canRequestPackageInstallsCompat(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return true;
        }
        return context.getPackageManager().canRequestPackageInstalls();
    }

    private static void startPackageInstallViewIntent(Context launchContext, File apkFile) {
        Uri apkUri = FileProvider.getUriForFile(
            launchContext,
            launchContext.getPackageName() + ".fileprovider",
            apkFile
        );
        Intent installIntent = new Intent(Intent.ACTION_VIEW);
        installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
        int flags = Intent.FLAG_GRANT_READ_URI_PERMISSION;
        if (!(launchContext instanceof Activity)) {
            flags |= Intent.FLAG_ACTIVITY_NEW_TASK;
        }
        installIntent.addFlags(flags);
        launchContext.startActivity(installIntent);
    }

    private void notifyListenersSafe(String eventName, JSObject payload) {
        if (getBridge() != null) {
            getBridge().execute(() -> {
                try {
                    notifyListeners(eventName, payload);
                } catch (Throwable ignored) {}
            });
        }
    }

    private static void emitApkInstallResumed(String filePath, boolean installerLaunched) {
        KesokuUpdaterPlugin plugin = activeInstance;
        if (plugin == null) return;
        JSObject ev = new JSObject();
        ev.put("filePath", filePath);
        ev.put("installerLaunched", installerLaunched);
        ev.put("installed", installerLaunched);
        plugin.notifyListenersSafe("apkInstallResumed", ev);
    }

    private static void persistPendingApk(Context appCtx, String apkPath) {
        appCtx.getSharedPreferences(UPDATER_PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_PENDING_APK_PATH, apkPath)
            .putLong(KEY_PENDING_APK_SAVED_AT, System.currentTimeMillis())
            .apply();
    }

    @Nullable
    private static String readFreshPersistedPendingApk(Context appCtx) {
        SharedPreferences prefs = appCtx.getSharedPreferences(UPDATER_PREFS, Context.MODE_PRIVATE);
        String path = prefs.getString(KEY_PENDING_APK_PATH, null);
        long savedAt = prefs.getLong(KEY_PENDING_APK_SAVED_AT, 0L);
        if (path == null || path.trim().isEmpty()) {
            return null;
        }
        long age = System.currentTimeMillis() - savedAt;
        if (age < 0L || age > PENDING_APK_TTL_MS) {
            clearPersistedPendingApk(appCtx);
            return null;
        }
        return path;
    }

    private static void clearPersistedPendingApk(Context appCtx) {
        appCtx.getSharedPreferences(UPDATER_PREFS, Context.MODE_PRIVATE)
            .edit()
            .remove(KEY_PENDING_APK_PATH)
            .remove(KEY_PENDING_APK_SAVED_AT)
            .apply();
    }

    private static long safeLong(PluginCall call, String key, long fallback) {
        JSONObject data = call.getData();
        if (data == null || !data.has(key) || data.isNull(key)) return fallback;
        Object raw = data.opt(key);
        if (raw instanceof Number) {
            return ((Number) raw).longValue();
        }
        if (raw instanceof String) {
            try {
                return Math.round(Double.parseDouble(((String) raw).trim()));
            } catch (NumberFormatException ignored) {
                return fallback;
            }
        }
        try {
            return data.getLong(key);
        } catch (JSONException e) {
            return fallback;
        }
    }
}
