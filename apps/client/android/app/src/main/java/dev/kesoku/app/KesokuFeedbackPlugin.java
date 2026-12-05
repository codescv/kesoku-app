package dev.kesoku.app;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native Android bridge for Settings "Feedback to Agent".
 *
 * <p>Opens a pre-addressed email composer via {@code mailto:} when plain text, or attaches a
 * temporary image inside {@code cacheDir/feedback/} via {@link FileProvider} using
 * {@link FeedbackEmailIntentBuilder}.
 */
@CapacitorPlugin(name = "KesokuFeedback")
public class KesokuFeedbackPlugin extends Plugin {

    private static final int FEEDBACK_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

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
        final String base64 = call.getString("base64", "");

        if (base64 == null || base64.isEmpty()) {
            mainHandler.post(() -> launchPlainEmailIntent(call, email, subject, body));
            return;
        }

        executor.execute(() -> {
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                if (bytes.length == 0) {
                    call.reject("Image payload is empty", "EMPTY_IMAGE");
                    return;
                }
                if (bytes.length > FEEDBACK_IMAGE_MAX_BYTES) {
                    call.reject("Image is too large", "IMAGE_TOO_LARGE");
                    return;
                }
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
                File[] stale = dir.listFiles();
                if (stale != null) {
                    for (File old : stale) {
                        //noinspection ResultOfMethodCallIgnored
                        old.delete();
                    }
                }
                String safeName = sanitizeFeedbackFileName(fileName, mimeTypeArg);
                File imageFile = new File(dir, safeName);
                String canonicalDir = dir.getCanonicalPath() + File.separator;
                if (!imageFile.getCanonicalPath().startsWith(canonicalDir)) {
                    call.reject("Invalid attachment path", "INVALID_PATH");
                    return;
                }
                try (FileOutputStream out = new FileOutputStream(imageFile)) {
                    out.write(bytes);
                }
                Uri contentUri = FileProvider.getUriForFile(
                    ctx,
                    ctx.getPackageName() + ".fileprovider",
                    imageFile
                );
                String mimeType = (mimeTypeArg != null && mimeTypeArg.startsWith("image/") && !mimeTypeArg.equals("image/*"))
                    ? mimeTypeArg
                    : "image/*";
                mainHandler.post(() -> launchAttachmentEmailIntent(call, email, subject, body, mimeType, contentUri));
            } catch (IllegalArgumentException e) {
                call.reject("Invalid image payload: " + e.getMessage(), "INVALID_IMAGE", e);
            } catch (Exception e) {
                call.reject("Failed to prepare feedback email: " + e.getMessage(), "PREPARE_FAILED", e);
            }
        });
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
            send.setType("text/plain");
            send.putExtra(Intent.EXTRA_EMAIL, new String[] { email });
            send.putExtra(Intent.EXTRA_SUBJECT, safeSubject);
            send.putExtra(Intent.EXTRA_TEXT, safeBody);
            Intent chooser = Intent.createChooser(send, safeSubject.isEmpty() ? localizedSendFeedbackTitle(context) : safeSubject);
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

    private void launchAttachmentEmailIntent(
        PluginCall call,
        String email,
        String subject,
        String body,
        String mimeType,
        Uri contentUri
    ) {
        Context context = getContext();
        if (context == null) {
            call.reject("Context unavailable", "UNAVAILABLE");
            return;
        }
        String safeSubject = subject == null ? "" : subject;
        String safeBody = body == null ? "" : body;
        List<FeedbackEmailIntentBuilder.SendTarget> targets;
        try {
            targets = resolveFeedbackEmailTargets(context, email, mimeType);
        } catch (Exception e) {
            targets = new ArrayList<>();
        }
        List<FeedbackEmailIntentBuilder.Spec> plan = FeedbackEmailIntentBuilder.plan(targets, email, mimeType);
        Exception lastError = null;
        for (FeedbackEmailIntentBuilder.Spec spec : plan) {
            try {
                Intent send = buildFeedbackSendIntent(context, spec, email, safeSubject, safeBody, contentUri);
                Intent toStart = send;
                if (spec.strategy == FeedbackEmailIntentBuilder.Strategy.CHOOSER) {
                    toStart = Intent.createChooser(send, safeSubject.isEmpty() ? localizedSendFeedbackTitle(context) : safeSubject);
                    toStart.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                }
                if (spec.packageName != null) {
                    context.grantUriPermission(spec.packageName, contentUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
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
        String mimeType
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

        List<String> candidates = new ArrayList<>();
        addResolvedPackages(candidates, pm.queryIntentActivities(mailtoProbe, PackageManager.MATCH_DEFAULT_ONLY));
        addResolvedPackages(candidates, pm.queryIntentActivities(mailtoProbe, 0));

        List<String> packages = FeedbackEmailIntentBuilder.orderEmailPackages(
            defaultPackage,
            defaultActivity,
            candidates,
            context.getPackageName()
        );

        List<FeedbackEmailIntentBuilder.SendTarget> targets = new ArrayList<>();
        for (String pkg : packages) {
            for (String type : FeedbackEmailIntentBuilder.sendTypeCandidates(mimeType)) {
                Intent sendProbe = new Intent(Intent.ACTION_SEND);
                sendProbe.setType(type);
                sendProbe.setPackage(pkg);
                List<ResolveInfo> sendActivities = pm.queryIntentActivities(sendProbe, PackageManager.MATCH_DEFAULT_ONLY);
                if (sendActivities == null || sendActivities.isEmpty()) continue;
                String className = null;
                if (sendActivities.size() == 1 && sendActivities.get(0).activityInfo != null) {
                    className = sendActivities.get(0).activityInfo.name;
                }
                targets.add(new FeedbackEmailIntentBuilder.SendTarget(pkg, className, type));
                break;
            }
        }
        return targets;
    }

    private static void addResolvedPackages(List<String> out, List<ResolveInfo> infos) {
        if (infos == null) return;
        for (ResolveInfo info : infos) {
            if (info != null && info.activityInfo != null && info.activityInfo.packageName != null) {
                if (!out.contains(info.activityInfo.packageName)) out.add(info.activityInfo.packageName);
            }
        }
    }

    private static Intent buildFeedbackSendIntent(
        Context context,
        FeedbackEmailIntentBuilder.Spec spec,
        String to,
        String subject,
        String body,
        Uri contentUri
    ) {
        Intent send = new Intent(Intent.ACTION_SEND);
        if (spec.type != null) send.setType(spec.type);
        if (!to.isEmpty()) send.putExtra(Intent.EXTRA_EMAIL, new String[] { to });
        send.putExtra(Intent.EXTRA_SUBJECT, subject);
        send.putExtra(Intent.EXTRA_TEXT, body);
        send.putExtra(Intent.EXTRA_STREAM, contentUri);
        send.setClipData(ClipData.newUri(context.getContentResolver(), "feedback_image", contentUri));
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        if (spec.className != null) {
            send.setClassName(spec.packageName, spec.className);
        } else if (spec.packageName != null) {
            send.setPackage(spec.packageName);
        }
        if (spec.selectorMailto != null) {
            send.setSelector(new Intent(Intent.ACTION_SENDTO, Uri.parse(spec.selectorMailto)));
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
            if (mimeType != null && mimeType.startsWith("image/")) {
                String sub = mimeType.substring(6).toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]", "");
                if (sub.equals("jpeg")) sub = "jpg";
                if (!sub.isEmpty()) ext = sub;
            }
            name = (name.isEmpty() ? "feedback_image" : name) + "." + ext;
        }
        return name;
    }
}
