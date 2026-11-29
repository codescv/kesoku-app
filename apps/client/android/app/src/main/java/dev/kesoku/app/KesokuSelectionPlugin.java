package dev.kesoku.app;

import android.app.Activity;
import android.app.SearchManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.os.Build;
import android.os.Parcelable;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.List;

/**
 * Native bridge for chat text-selection actions and OS edit-menu suppression.
 *
 * <p>JS API:
 * <ul>
 *   <li>{@code setSystemMenuSuppressed({ suppressed: boolean })}</li>
 *   <li>{@code copyText({ text: string })}</li>
 *   <li>{@code shareText({ text: string, title?: string, rect?: ... }) -> { shared: boolean }}</li>
 *   <li>{@code lookupTerm({ text: string }) -> { presented: boolean }}</li>
 * </ul>
 */
@CapacitorPlugin(name = "KesokuSelection")
public class KesokuSelectionPlugin extends Plugin {

    @PluginMethod
    public void setSystemMenuSuppressed(PluginCall call) {
        boolean suppressed = Boolean.TRUE.equals(call.getBoolean("suppressed", false));
        Activity activity = getActivity();
        if (activity instanceof MainActivity) {
            ((MainActivity) activity).setSystemMenuSuppressed(suppressed);
        }
        call.resolve();
    }

    @PluginMethod
    public void copyText(PluginCall call) {
        String text = call.getString("text");
        if (text == null || text.isEmpty()) {
            call.reject("Missing text", "INVALID_TEXT");
            return;
        }
        Activity activity = getActivity();
        Context ctx = activity != null ? activity : getContext();
        if (ctx == null) {
            call.reject("Context unavailable", "UNAVAILABLE");
            return;
        }
        Runnable task = () -> {
            try {
                ClipboardManager clipboard =
                    (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
                if (clipboard == null) {
                    call.reject("Clipboard unavailable", "UNAVAILABLE");
                    return;
                }
                clipboard.setPrimaryClip(ClipData.newPlainText("Kesoku", text));
                call.resolve();
            } catch (Exception e) {
                call.reject("Copy failed: " + e.getMessage(), "COPY_FAILED");
            }
        };
        if (activity != null) {
            activity.runOnUiThread(task);
        } else {
            task.run();
        }
    }

    @PluginMethod
    public void shareText(PluginCall call) {
        String text = call.getString("text");
        if (text == null || text.trim().isEmpty()) {
            call.reject("Missing text", "INVALID_TEXT");
            return;
        }
        String rawTitle = call.getString("title");
        String title = rawTitle != null && !rawTitle.trim().isEmpty() ? rawTitle.trim() : null;
        Activity activity = getActivity();
        if (activity == null) {
            JSObject ret = new JSObject();
            ret.put("shared", false);
            call.resolve(ret);
            return;
        }

        activity.runOnUiThread(() -> {
            JSObject ret = new JSObject();
            try {
                Intent sendIntent = new Intent(Intent.ACTION_SEND);
                sendIntent.setType("text/plain");
                sendIntent.putExtra(Intent.EXTRA_TEXT, text);
                if (title != null) {
                    sendIntent.putExtra(Intent.EXTRA_SUBJECT, title);
                }
                Intent chooser = Intent.createChooser(sendIntent, title);
                activity.startActivity(chooser);
                ret.put("shared", true);
            } catch (ActivityNotFoundException | SecurityException e) {
                ret.put("shared", false);
            }
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void lookupTerm(PluginCall call) {
        String raw = call.getString("text");
        String text = raw == null ? "" : raw.trim();
        if (text.isEmpty()) {
            resolvePresented(call, false);
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            resolvePresented(call, false);
            return;
        }

        activity.runOnUiThread(() -> {
            // 1. Android 10+ system dictionary define action.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                Intent defineIntent = new Intent(Intent.ACTION_DEFINE);
                defineIntent.setType("text/plain");
                defineIntent.putExtra(Intent.EXTRA_TEXT, text);
                if (tryStartActivity(activity, defineIntent)) {
                    resolvePresented(call, true);
                    return;
                }
            }

            // 2. Installed text-processing apps (dictionaries / translators), excluding self.
            if (tryStartProcessTextExcludingSelf(activity, text)) {
                resolvePresented(call, true);
                return;
            }

            // 3. System web search handler.
            Intent searchIntent = new Intent(Intent.ACTION_WEB_SEARCH);
            searchIntent.putExtra(SearchManager.QUERY, text);
            if (tryStartActivity(activity, searchIntent)) {
                resolvePresented(call, true);
                return;
            }

            // 4. Signal web layer to open the Wiktionary fallback.
            resolvePresented(call, false);
        });
    }

    private static void resolvePresented(PluginCall call, boolean presented) {
        JSObject ret = new JSObject();
        ret.put("presented", presented);
        call.resolve(ret);
    }

    private static List<ResolveInfo> queryActivities(PackageManager pm, Intent intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return pm.queryIntentActivities(
                intent,
                PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY)
            );
        }
        return pm.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY);
    }

    private static boolean tryStartActivity(Activity activity, Intent intent) {
        PackageManager pm = activity.getPackageManager();
        if (pm == null || intent.resolveActivity(pm) == null) {
            return false;
        }
        try {
            activity.startActivity(intent);
            return true;
        } catch (ActivityNotFoundException | SecurityException e) {
            return false;
        }
    }

    private static boolean tryStartProcessTextExcludingSelf(Activity activity, String text) {
        PackageManager pm = activity.getPackageManager();
        if (pm == null) return false;
        String selfPackage = activity.getPackageName();

        Intent baseIntent = new Intent(Intent.ACTION_PROCESS_TEXT);
        baseIntent.setType("text/plain");
        baseIntent.putExtra(Intent.EXTRA_PROCESS_TEXT, text);
        baseIntent.putExtra(Intent.EXTRA_PROCESS_TEXT_READONLY, true);

        List<ResolveInfo> resolved = queryActivities(pm, baseIntent);
        if (resolved == null || resolved.isEmpty()) return false;

        List<Intent> targets = new ArrayList<>();
        for (ResolveInfo info : resolved) {
            if (info.activityInfo == null || !info.activityInfo.exported) continue;
            if (selfPackage.equals(info.activityInfo.packageName)) continue;
            Intent targeted = new Intent(baseIntent);
            targeted.setComponent(new ComponentName(info.activityInfo.packageName, info.activityInfo.name));
            targets.add(targeted);
        }
        if (targets.isEmpty()) return false;

        try {
            if (targets.size() == 1) {
                activity.startActivity(targets.get(0));
            } else {
                Intent first = targets.remove(0);
                Intent chooser = Intent.createChooser(first, null);
                chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, targets.toArray(new Parcelable[0]));
                activity.startActivity(chooser);
            }
            return true;
        } catch (ActivityNotFoundException | SecurityException e) {
            return false;
        }
    }
}
