package dev.kesoku.app;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Pure-Java (JVM unit-testable) planning for launching an email app with an Agent Feedback
 * message and optional image attachment.
 *
 * <p>Never combines {@code Intent#setType} with an {@code ACTION_SENDTO mailto:} selector on the
 * same {@code Intent}, because Android resolves the selector with the outer Intent's MIME type and
 * drops {@code mailto:} handlers. Instead, tries:
 * <ol>
 *   <li>{@link Strategy#DIRECT_PACKAGE}: typed {@code ACTION_SEND} pinned to concrete email apps
 *       resolved from a {@code mailto:} probe;</li>
 *   <li>{@link Strategy#MAILTO_SELECTOR}: untyped {@code ACTION_SEND} with a {@code mailto:}
 *       selector;</li>
 *   <li>{@link Strategy#CHOOSER}: typed {@code ACTION_SEND} chooser fallback.</li>
 * </ol>
 */
final class FeedbackEmailIntentBuilder {

    static final String GMAIL_PACKAGE = "com.google.android.gm";
    static final String DEFAULT_IMAGE_MIME = "image/*";

    private static final Set<String> SYSTEM_RESOLVER_PACKAGES = new LinkedHashSet<>();

    static {
        SYSTEM_RESOLVER_PACKAGES.add("android");
        SYSTEM_RESOLVER_PACKAGES.add("com.android.intentresolver");
        SYSTEM_RESOLVER_PACKAGES.add("com.android.internal.app");
        SYSTEM_RESOLVER_PACKAGES.add("com.google.android.intentresolver");
        SYSTEM_RESOLVER_PACKAGES.add("com.oplus.resolver");
        SYSTEM_RESOLVER_PACKAGES.add("com.coloros.resolver");
        SYSTEM_RESOLVER_PACKAGES.add("com.huawei.android.internal.app");
        SYSTEM_RESOLVER_PACKAGES.add("com.miui.intentresolver");
    }

    enum Strategy {
        DIRECT_PACKAGE,
        MAILTO_SELECTOR,
        CHOOSER
    }

    static final class Spec {
        final Strategy strategy;
        final String type;
        final String packageName;
        final String className;
        final String selectorMailto;

        Spec(Strategy strategy, String type, String packageName, String className, String selectorMailto) {
            if (type != null && selectorMailto != null) {
                throw new IllegalStateException(
                    "ACTION_SEND must not combine setType(" + type + ") with a mailto: selector"
                );
            }
            if (className != null && packageName == null) {
                throw new IllegalStateException("className requires packageName");
            }
            this.strategy = strategy;
            this.type = type;
            this.packageName = packageName;
            this.className = className;
            this.selectorMailto = selectorMailto;
        }

        boolean hasType() {
            return type != null;
        }

        boolean hasSelector() {
            return selectorMailto != null;
        }

        String mode() {
            return strategy == Strategy.CHOOSER ? "chooser" : "email";
        }
    }

    static final class SendTarget {
        final String packageName;
        final String className;
        final String type;

        SendTarget(String packageName, String className, String type) {
            this.packageName = packageName;
            this.className = className;
            this.type = type;
        }
    }

    private FeedbackEmailIntentBuilder() {}

    static String normalizeMime(String mimeType) {
        if (mimeType == null) return DEFAULT_IMAGE_MIME;
        String m = mimeType.trim().toLowerCase(Locale.ROOT);
        if (!m.startsWith("image/") || m.length() <= "image/".length()) return DEFAULT_IMAGE_MIME;
        return m;
    }

    static String mailtoUri(String to) {
        String recipient = to == null ? "" : to.trim();
        return "mailto:" + encodeRecipient(recipient);
    }

    static String sanitizeSingleLine(String value) {
        if (value == null) return "";
        return value.replaceAll("[\\r\\n\\u0000]+", " ").trim();
    }

    static boolean isValidEmail(String email) {
        if (email == null) return false;
        String trimmed = email.trim();
        if (trimmed.isEmpty() || trimmed.length() > 254) return false;
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (c <= 0x20 || c == '<' || c == '>') return false;
        }
        int at = trimmed.indexOf('@');
        return at > 0 && at == trimmed.lastIndexOf('@') && trimmed.indexOf('.', at) > at + 1 && !trimmed.endsWith(".");
    }

    static boolean isConcreteEmailApp(String packageName, String activityName, String selfPackage) {
        if (packageName == null || packageName.trim().isEmpty()) return false;
        String pkg = packageName.trim();
        if (SYSTEM_RESOLVER_PACKAGES.contains(pkg)) return false;
        String lowerPkg = pkg.toLowerCase(Locale.ROOT);
        if (lowerPkg.endsWith(".intentresolver") || lowerPkg.endsWith(".resolver")) return false;
        if (selfPackage != null && selfPackage.equals(pkg)) return false;
        if (activityName != null) {
            String lower = activityName.toLowerCase(Locale.ROOT);
            if (lower.endsWith("resolveractivity") || lower.endsWith("chooseractivity")) return false;
        }
        return true;
    }

    static List<String> orderEmailPackages(
        String defaultPackage,
        String defaultActivity,
        List<String> candidatePackages,
        String selfPackage
    ) {
        LinkedHashSet<String> ordered = new LinkedHashSet<>();
        if (isConcreteEmailApp(defaultPackage, defaultActivity, selfPackage)) {
            ordered.add(defaultPackage.trim());
        }
        List<String> candidates = candidatePackages == null ? Collections.emptyList() : candidatePackages;
        for (String pkg : candidates) {
            if (GMAIL_PACKAGE.equals(pkg) && isConcreteEmailApp(pkg, null, selfPackage)) {
                ordered.add(pkg);
            }
        }
        for (String pkg : candidates) {
            if (isConcreteEmailApp(pkg, null, selfPackage)) ordered.add(pkg.trim());
        }
        return new ArrayList<>(ordered);
    }

    static List<String> sendTypeCandidates(String mimeType) {
        LinkedHashSet<String> types = new LinkedHashSet<>();
        String normalized = normalizeMime(mimeType);
        types.add(normalized);
        int slash = normalized.indexOf('/');
        if (slash > 0) types.add(normalized.substring(0, slash) + "/*");
        types.add("*/*");
        types.add("message/rfc822");
        return new ArrayList<>(types);
    }

    static Spec directSpec(SendTarget target) {
        return new Spec(Strategy.DIRECT_PACKAGE, target.type, target.packageName, target.className, null);
    }

    static Spec selectorSpec(String to) {
        return new Spec(Strategy.MAILTO_SELECTOR, null, null, null, mailtoUri(to));
    }

    static Spec chooserSpec(String mimeType) {
        return new Spec(Strategy.CHOOSER, normalizeMime(mimeType), null, null, null);
    }

    static List<Spec> plan(List<SendTarget> directTargets, String to, String mimeType) {
        List<Spec> specs = new ArrayList<>();
        if (directTargets != null) {
            for (SendTarget target : directTargets) {
                if (target != null && target.packageName != null) specs.add(directSpec(target));
            }
        }
        specs.add(selectorSpec(to));
        specs.add(chooserSpec(mimeType));
        return specs;
    }

    private static String encodeRecipient(String value) {
        StringBuilder sb = new StringBuilder();
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        for (byte b : bytes) {
            int c = b & 0xff;
            boolean unreserved = (c >= 'A' && c <= 'Z')
                || (c >= 'a' && c <= 'z')
                || (c >= '0' && c <= '9')
                || c == '-' || c == '_' || c == '.' || c == '~' || c == '@' || c == '+';
            if (unreserved) {
                sb.append((char) c);
            } else {
                sb.append('%').append(String.format(Locale.ROOT, "%02X", c));
            }
        }
        return sb.toString();
    }
}
