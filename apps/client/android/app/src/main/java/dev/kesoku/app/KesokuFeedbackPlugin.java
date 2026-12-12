package dev.kesoku.app;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;
import android.util.Base64;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native Android bridge for Settings "Feedback to Agent".
 *
 * <p>Opens a pre-addressed email composer via {@code mailto:} when plain text, or attaches an
 * optional screenshot and/or recent (~10 min) diagnostic log staged under
 * {@code cacheDir/feedback/} via {@link FileProvider} using {@link FeedbackEmailIntentBuilder}.
 */
@CapacitorPlugin(name = "KesokuFeedback")
public class KesokuFeedbackPlugin extends Plugin {

    private static final int FEEDBACK_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
    private static final long FEEDBACK_CACHE_TTL_MS = 24L * 60L * 60L * 1000L;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private static final class StagedAttachment {
        final Uri uri;
        final String mimeType;

        StagedAttachment(Uri uri, String mimeType) {
            this.uri = uri;
            this.mimeType = mimeType;
        }
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void sendFeedbackEmail(PluginCall call) {
        final String email = FeedbackEmailIntentBuilder.sanitizeSingleLine(call.getString("email", ""));
        if (!FeedbackEmailIntentBuilder.isValidEmail(email)) {
            call.reject("Invalid email address", "INVALID_EMAIL");
            return;
        }
        final String subject = FeedbackEmailIntentBuilder.sanitizeSingleLine(call.getString("subject", ""));
        final String body = call.getString("body", "");
        final String fileName = call.getString("fileName", "");
        final String mimeTypeArg = call.getString("mimeType", "");
        final String rawBase64 = stripDataUrlPrefix(call.getString("base64", ""));
        final boolean includeLogs = Boolean.TRUE.equals(call.getBoolean("includeLogs", true));
        final String webLogText = call.getString("webLogText", "");

        final boolean hasImage = !rawBase64.isEmpty();
        if (!hasImage && !includeLogs) {
            mainHandler.post(() -> launchPlainEmailIntent(call, email, subject, body));
            return;
        }

        executor.execute(() -> {
            try {
                Context ctx = getContext();
                if (ctx == null) {
                    call.reject("Context unavailable", "UNAVAILABLE");
                    return;
                }
                File dir = new File(ctx.getCacheDir(), "feedback");
                if (!dir.exists() && !dir.mkdirs()) {
                    call.reject("Failed to create feedback cache directory", "CACHE_ERROR");
                    return;
                }
                long nowMs = System.currentTimeMillis();
                // Purge ONLY files older than 24h; preserve sibling files staged in the same batch.
                purgeExpiredFeedbackCache(dir, nowMs, FEEDBACK_CACHE_TTL_MS);

                List<StagedAttachment> staged = new ArrayList<>(2);
                String authority = ctx.getPackageName() + ".fileprovider";
                String canonicalDir = dir.getCanonicalPath() + File.separator;

                if (hasImage) {
                    byte[] bytes = Base64.decode(rawBase64, Base64.DEFAULT);
                    if (bytes.length == 0) {
                        call.reject("Image payload is empty", "EMPTY_IMAGE");
                        return;
                    }
                    if (bytes.length > FEEDBACK_IMAGE_MAX_BYTES) {
                        call.reject("Image is too large", "IMAGE_TOO_LARGE");
                        return;
                    }
                    String normalizedMime = FeedbackEmailIntentBuilder.normalizeMime(
                        mimeTypeArg != null && !mimeTypeArg.trim().isEmpty() ? mimeTypeArg : "image/*"
                    );
                    String safeName = sanitizeFeedbackFileName(fileName, normalizedMime);
                    File imageFile = uniqueFeedbackFile(dir, safeName);
                    if (!imageFile.getCanonicalPath().startsWith(canonicalDir)) {
                        call.reject("Invalid attachment path", "INVALID_PATH");
                        return;
                    }
                    try (FileOutputStream out = new FileOutputStream(imageFile)) {
                        out.write(bytes);
                    }
                    Uri contentUri = FileProvider.getUriForFile(ctx, authority, imageFile);
                    staged.add(new StagedAttachment(contentUri, normalizedMime));
                }

                if (includeLogs) {
                    String report = buildDiagnosticReport(ctx, subject, body, webLogText, nowMs);
                    String logName = KesokuDiagLog.formatAttachmentFileName(nowMs, TimeZone.getDefault());
                    File logFile = uniqueFeedbackFile(dir, logName);
                    if (!logFile.getCanonicalPath().startsWith(canonicalDir)) {
                        call.reject("Invalid log attachment path", "INVALID_PATH");
                        return;
                    }
                    try (FileOutputStream out = new FileOutputStream(logFile)) {
                        out.write(report.getBytes(StandardCharsets.UTF_8));
                    }
                    Uri logUri = FileProvider.getUriForFile(ctx, authority, logFile);
                    staged.add(new StagedAttachment(logUri, "text/plain"));
                }

                KesokuDiagLog.shared().log(
                    "FEEDBACK",
                    "dispatch attachments=" + staged.size() + " includeLogs=" + includeLogs
                );
                mainHandler.post(() -> launchMultiAttachmentEmailIntent(call, email, subject, body, staged));
            } catch (IllegalArgumentException e) {
                KesokuDiagLog.shared().log("FEEDBACK", "invalid image payload: " + e.getMessage());
                call.reject("Invalid image payload: " + e.getMessage(), "INVALID_IMAGE", e);
            } catch (Exception e) {
                KesokuDiagLog.shared().log("FEEDBACK", "prepare failed: " + e.getMessage());
                call.reject("Failed to prepare feedback email: " + e.getMessage(), "PREPARE_FAILED", e);
            }
        });
    }

    private String buildDiagnosticReport(
        Context ctx,
        String subject,
        String body,
        String webLogText,
        long nowMs
    ) {
        KesokuDiagLog.ReportInput in = new KesokuDiagLog.ReportInput();
        in.subject = subject != null ? subject : "";
        in.userDescription = body != null ? body : "";
        in.webLogText = webLogText != null ? webLogText : "";
        in.crashFile = CrashLogRecorder.crashFileFor(ctx.getApplicationContext());
        in.logcatReader = new AndroidLogcatReader();
        in.pid = Process.myPid();
        in.nowMs = nowMs;
        in.osInfo = "Android " + Build.VERSION.RELEASE + " (API " + Build.VERSION.SDK_INT + ")";
        in.deviceInfo = (Build.MANUFACTURER != null ? Build.MANUFACTURER : "") + " "
            + (Build.MODEL != null ? Build.MODEL : "");
        in.locale = Locale.getDefault().toLanguageTag();
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            in.appVersion = pi.versionName != null ? pi.versionName : "";
            in.appVersionCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? (int) pi.getLongVersionCode()
                : pi.versionCode;
        } catch (Exception ignored) {
            in.appVersion = "0.1.67";
            in.appVersionCode = 68;
        }
        return KesokuDiagLog.shared().buildFeedbackReport(in);
    }

    private static void purgeExpiredFeedbackCache(File dir, long nowMs, long ttlMs) {
        File[] stale = dir.listFiles();
        if (stale == null) return;
        for (File old : stale) {
            if (old != null && old.isFile() && nowMs - old.lastModified() > ttlMs) {
                //noinspection ResultOfMethodCallIgnored
                old.delete();
            }
        }
    }

    private static File uniqueFeedbackFile(File dir, String baseName) {
        File candidate = new File(dir, baseName);
        if (!candidate.exists()) return candidate;
        int dot = baseName.lastIndexOf('.');
        String stem = dot > 0 ? baseName.substring(0, dot) : baseName;
        String ext = dot > 0 ? baseName.substring(dot) : "";
        for (int i = 1; i <= 50; i++) {
            File next = new File(dir, stem + "_" + i + ext);
            if (!next.exists()) return next;
        }
        return new File(dir, stem + "_" + System.currentTimeMillis() + ext);
    }

    private static String stripDataUrlPrefix(String base64) {
        if (base64 == null) return "";
        String trimmed = base64.trim();
        if (trimmed.startsWith("data:")) {
            int comma = trimmed.indexOf(',');
            if (comma >= 0) return trimmed.substring(comma + 1);
        }
        return trimmed;
    }

    private void launchPlainEmailIntent(PluginCall call, String email, String subject, String body) {
        Context context = getContext();
        if (context == null) {
            call.reject("Context unavailable", "UNAVAILABLE");
            return;
        }
        String safeSubject = subject == null ? "" : subject;
        String safeBody = body == null ? "" : body;
        String mailtoUrl =
            FeedbackEmailIntentBuilder.mailtoUri(email)
                + "?subject="
                + Uri.encode(safeSubject)
                + "&body="
                + Uri.encode(safeBody);

        Intent sendTo = new Intent(Intent.ACTION_SENDTO, Uri.parse(mailtoUrl));
        sendTo.putExtra(Intent.EXTRA_EMAIL, new String[] { email });
        sendTo.putExtra(Intent.EXTRA_SUBJECT, safeSubject);
        sendTo.putExtra(Intent.EXTRA_TEXT, safeBody);
        sendTo.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

        try {
            context.startActivity(sendTo);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("mode", "email");
            call.resolve(ret);
            return;
        } catch (ActivityNotFoundException | SecurityException ignored) {
            // Fall through to generic plain-text send chooser.
        }

        try {
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("message/rfc822");
            send.putExtra(Intent.EXTRA_EMAIL, new String[] { email });
            send.putExtra(Intent.EXTRA_SUBJECT, safeSubject);
            send.putExtra(Intent.EXTRA_TEXT, safeBody);
            Intent chooser = Intent.createChooser(
                send,
                safeSubject.isEmpty() ? localizedSendFeedbackTitle(context) : safeSubject
            );
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(chooser);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("mode", "chooser");
            call.resolve(ret);
        } catch (ActivityNotFoundException | SecurityException e) {
            call.reject("No installed app can send email", "NO_EMAIL_APP", e);
        }
    }

    private void launchMultiAttachmentEmailIntent(
        PluginCall call,
        String email,
        String subject,
        String body,
        List<StagedAttachment> attachments
    ) {
        Context context = getContext();
        if (context == null) {
            call.reject("Context unavailable", "UNAVAILABLE");
            return;
        }
        if (attachments.isEmpty()) {
            launchPlainEmailIntent(call, email, subject, body);
            return;
        }

        String safeSubject = subject == null ? "" : subject;
        String safeBody = body == null ? "" : body;
        List<Uri> uris = new ArrayList<>(attachments.size());
        List<String> mimes = new ArrayList<>(attachments.size());
        for (StagedAttachment a : attachments) {
            uris.add(a.uri);
            mimes.add(a.mimeType);
        }

        List<FeedbackEmailIntentBuilder.SendTarget> targets;
        try {
            targets = resolveFeedbackEmailTargets(context, email, mimes);
        } catch (Exception e) {
            targets = Collections.emptyList();
        }
        List<FeedbackEmailIntentBuilder.Spec> plan = FeedbackEmailIntentBuilder.plan(targets, mimes);
        Exception lastError = null;
        for (FeedbackEmailIntentBuilder.Spec spec : plan) {
            try {
                Intent send = buildFeedbackSendIntent(spec, email, safeSubject, safeBody, uris);
                Intent toStart = send;
                if (spec.strategy == FeedbackEmailIntentBuilder.Strategy.CHOOSER) {
                    toStart = Intent.createChooser(
                        send,
                        safeSubject.isEmpty() ? localizedSendFeedbackTitle(context) : safeSubject
                    );
                    toStart.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                }
                if (spec.packageName != null) {
                    for (Uri uri : uris) {
                        context.grantUriPermission(spec.packageName, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    }
                }
                context.startActivity(toStart);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("mode", spec.mode());
                ret.put("strategy", spec.strategy.name());
                if (spec.packageName != null) ret.put("packageName", spec.packageName);
                call.resolve(ret);
                return;
            } catch (ActivityNotFoundException | SecurityException e) {
                lastError = e;
            } catch (Exception e) {
                lastError = e;
            }
        }
        if (lastError == null || lastError instanceof ActivityNotFoundException) {
            call.reject("No installed app can send email", "NO_EMAIL_APP", lastError);
        } else {
            call.reject("Failed to launch email app: " + lastError.getMessage(), "LAUNCH_FAILED", lastError);
        }
    }

    private String localizedSendFeedbackTitle(Context context) {
        try {
            int id = context.getResources().getIdentifier("send_feedback_chooser_title", "string", context.getPackageName());
            if (id != 0) return context.getString(id);
        } catch (Exception ignored) {
            // Fall back below.
        }
        return "Send Feedback";
    }

    private static List<FeedbackEmailIntentBuilder.SendTarget> resolveFeedbackEmailTargets(
        Context context,
        String to,
        List<String> mimes
    ) {
        PackageManager pm = context.getPackageManager();
        Intent mailtoProbe = new Intent(Intent.ACTION_SENDTO, Uri.parse(FeedbackEmailIntentBuilder.mailtoUri(to)));

        String defaultPackage = null;
        String defaultActivity = null;
        ResolveInfo defaultInfo = pm.resolveActivity(mailtoProbe, PackageManager.MATCH_DEFAULT_ONLY);
        if (defaultInfo != null && defaultInfo.activityInfo != null) {
            defaultPackage = defaultInfo.activityInfo.packageName;
            defaultActivity = defaultInfo.activityInfo.name;
        }

        List<FeedbackEmailIntentBuilder.ResolvedActivity> mailtoActivities = new ArrayList<>();
        collectResolvedActivities(mailtoActivities, pm.queryIntentActivities(mailtoProbe, PackageManager.MATCH_DEFAULT_ONLY));
        collectResolvedActivities(mailtoActivities, pm.queryIntentActivities(mailtoProbe, 0));

        return FeedbackEmailIntentBuilder.resolveTargets(
            defaultPackage,
            defaultActivity,
            mailtoActivities,
            context.getPackageName(),
            mimes,
            (pkg, action, mimeType) -> {
                Intent probe = new Intent(action);
                probe.setType(mimeType);
                probe.setPackage(pkg);
                List<FeedbackEmailIntentBuilder.ResolvedActivity> out = new ArrayList<>();
                collectResolvedActivities(out, pm.queryIntentActivities(probe, PackageManager.MATCH_DEFAULT_ONLY));
                return out;
            }
        );
    }

    private static void collectResolvedActivities(
        List<FeedbackEmailIntentBuilder.ResolvedActivity> out,
        List<ResolveInfo> infos
    ) {
        if (infos == null) return;
        for (ResolveInfo info : infos) {
            if (info != null && info.activityInfo != null && info.activityInfo.packageName != null) {
                out.add(new FeedbackEmailIntentBuilder.ResolvedActivity(
                    info.activityInfo.packageName,
                    info.activityInfo.name
                ));
            }
        }
    }

    private static Intent buildFeedbackSendIntent(
        FeedbackEmailIntentBuilder.Spec spec,
        String to,
        String subject,
        String body,
        List<Uri> uris
    ) {
        boolean multiple = uris.size() > 1;
        Intent send = new Intent(multiple ? Intent.ACTION_SEND_MULTIPLE : Intent.ACTION_SEND);
        if (spec.type != null) send.setType(spec.type);
        if (!to.isEmpty()) send.putExtra(Intent.EXTRA_EMAIL, new String[] { to });
        send.putExtra(Intent.EXTRA_SUBJECT, subject);
        send.putExtra(Intent.EXTRA_TEXT, body);
        if (multiple) {
            send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, new ArrayList<>(uris));
        } else {
            send.putExtra(Intent.EXTRA_STREAM, uris.get(0));
        }
        ClipData clip = ClipData.newRawUri("feedback_attachments", uris.get(0));
        for (int i = 1; i < uris.size(); i++) {
            clip.addItem(new ClipData.Item(uris.get(i)));
        }
        send.setClipData(clip);
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        if (spec.className != null) {
            send.setClassName(spec.packageName, spec.className);
        } else if (spec.packageName != null) {
            send.setPackage(spec.packageName);
        }
        return send;
    }

    static String sanitizeFeedbackFileName(String rawName, String mimeType) {
        String name = rawName == null ? "" : rawName;
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        name = name.replaceAll("[^A-Za-z0-9._-]", "_").replaceAll("^[._]+", "");
        if (name.length() > 80) name = name.substring(name.length() - 80);
        if (name.isEmpty() || !name.contains(".")) {
            String ext = "png";
            if (mimeType != null && mimeType.trim().toLowerCase(Locale.ROOT).startsWith("text/")) {
                ext = "txt";
            } else if (mimeType != null && mimeType.startsWith("image/")) {
                String sub = mimeType.substring(6).toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]", "");
                if (sub.equals("jpeg")) sub = "jpg";
                if (!sub.isEmpty()) ext = sub;
            }
            String fallbackStem = "txt".equals(ext) ? "feedback_log" : "feedback_image";
            name = (name.isEmpty() ? fallbackStem : name) + "." + ext;
        }
        return name;
    }
}
