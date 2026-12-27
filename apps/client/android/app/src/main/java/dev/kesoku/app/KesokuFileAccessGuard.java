package dev.kesoku.app;

import androidx.annotation.Nullable;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Pure-JVM WebView / ServiceWorker / OTA local request confinement guard for Kesoku Android.
 *
 * <p>Enforces defense-in-depth confinement before any request reaches Capacitor's
 * {@code WebViewLocalServer}:
 * <ul>
 *   <li>Rejects traversal ({@code ..}), backslash ({@code \}), NUL ({@code \0}), and CR/LF across
 *       raw, percent-decoded, and leniently percent-decoded paths (blocking VibeOTA
 *       {@code BASE_PATH + url.getPath()} {@code %2e%2e} escapes).</li>
 *   <li>Rejects {@code native-bridge.js} by basename (case-insensitive).</li>
 *   <li>Unconditionally rejects all {@code /_capacitor_content_} requests ({@code 403}),
 *       neutralizing both {@code dev.kesoku.app.fileprovider} and transitive
 *       {@code ioncamera-android}'s {@code dev.kesoku.app.camera.provider}
 *       ({@code ioncamera_paths.xml} exposes {@code files-path="."} including {@code vibe_ota/}).</li>
 *   <li>Restricts {@code /_capacitor_file_} requests strictly to canonical regular files inside
 *       camera/gallery-safe roots while unconditionally denying {@code filesDir} (incl.
 *       {@code vibe_ota/}), {@code shared_prefs/}, {@code databases/}, {@code app_webview/},
 *       {@code cacheDir/feedback/}, {@code cacheDir/updates/}, {@code cacheDir/WebView/},
 *       {@code Android/data/}, {@code Android/obb/}, system paths, and symlinks inside
 *       app-private directories (without breaking OS mount symlinks such as
 *       {@code /sdcard -> /storage/emulated/0}).</li>
 *   <li>When an OTA bundle root ({@code activeOtaDir}) is active, verifies non-prefixed local
 *       asset paths canonicalize within {@code activeOtaDir} with no symlink escape.</li>
 * </ul>
 */
final class KesokuFileAccessGuard {
    static final String SCHEME_FILE = "file";
    static final String SCHEME_CONTENT = "content";
    static final String CAPACITOR_FILE_PREFIX = "/_capacitor_file_";
    static final String CAPACITOR_CONTENT_PREFIX = "/_capacitor_content_";
    private static final String NATIVE_BRIDGE_ASSET = "native-bridge.js";
    private static final String CACHE_FALLBACK_EXTENSION = ".dat";
    private static final int MAX_SYMLINK_HOPS = 40;

    private static final Set<String> IMAGE_EXTENSIONS = Collections.unmodifiableSet(
        new HashSet<>(
            Arrays.asList(
                ".jpg",
                ".jpeg",
                ".png",
                ".gif",
                ".webp",
                ".heic",
                ".heif",
                ".avif",
                ".bmp"
            )
        )
    );

    /**
     * Immutable directory snapshot passed to {@link KesokuFileAccessGuard} so both Android runtime
     * code and pure-JVM unit tests use identical canonicalization and confinement logic.
     */
    static final class StorageRoots {
        @Nullable final File dataDir;
        @Nullable final File filesDir;
        @Nullable final File cacheDir;
        @Nullable final File externalFilesDir;
        @Nullable final File externalPicturesDir;
        @Nullable final File externalCacheDir;
        @Nullable final File externalStorageDir;
        @Nullable final File activeOtaDir;

        StorageRoots(
            @Nullable File dataDir,
            @Nullable File filesDir,
            @Nullable File cacheDir,
            @Nullable File externalFilesDir,
            @Nullable File externalPicturesDir,
            @Nullable File externalCacheDir,
            @Nullable File externalStorageDir,
            @Nullable File activeOtaDir
        ) {
            File inferredDataDir = dataDir;
            if (inferredDataDir == null && filesDir != null) {
                inferredDataDir = filesDir.getParentFile();
            }
            this.dataDir = inferredDataDir;
            this.filesDir = filesDir;
            this.cacheDir = cacheDir;
            this.externalFilesDir = externalFilesDir;
            this.externalPicturesDir = externalPicturesDir;
            this.externalCacheDir = externalCacheDir;
            this.externalStorageDir = externalStorageDir;
            this.activeOtaDir = activeOtaDir;
        }

        StorageRoots withActiveOtaDir(@Nullable File otaDir) {
            return new StorageRoots(
                dataDir,
                filesDir,
                cacheDir,
                externalFilesDir,
                externalPicturesDir,
                externalCacheDir,
                externalStorageDir,
                otaDir
            );
        }
    }

    private KesokuFileAccessGuard() {}

    /**
     * Validates a WebView or ServiceWorker request before Capacitor's {@code WebViewLocalServer}
     * handles it. Returns {@code false} if the request must be blocked with HTTP 403.
     */
    static boolean isAllowedWebViewRequest(
        @Nullable String scheme,
        @Nullable String host,
        @Nullable String authority,
        @Nullable String encodedPath,
        @Nullable String decodedPath,
        @Nullable String bridgeHost,
        @Nullable String packageName,
        @Nullable StorageRoots roots
    ) {
        if (scheme != null) {
            String schemeTrimmed = scheme.trim();
            if (SCHEME_FILE.equalsIgnoreCase(schemeTrimmed)) {
                return false;
            }
            if (SCHEME_CONTENT.equalsIgnoreCase(schemeTrimmed)) {
                return !isOwnPackageContentAuthority(authority, packageName);
            }
        }
        if (!isLocalBridgeHost(host, bridgeHost)) {
            return true;
        }
        return isAllowedWebViewLocalPath(encodedPath, decodedPath, roots);
    }

    static boolean isLocalBridgeHost(@Nullable String host, @Nullable String bridgeHost) {
        if (host == null) return false;
        String trimmed = host.trim();
        if (trimmed.isEmpty()) return false;
        if (bridgeHost != null && !bridgeHost.trim().isEmpty()
            && trimmed.equalsIgnoreCase(bridgeHost.trim())) {
            return true;
        }
        return "localhost".equalsIgnoreCase(trimmed) || "127.0.0.1".equals(trimmed);
    }

    /**
     * Returns {@code true} if {@code rawAuthority} targets any ContentProvider owned by this
     * application (e.g. {@code <pkg>.fileprovider}, {@code <pkg>.camera.provider}, including
     * multi-user {@code <userId>@<authority>}, {@code :port}, case, backslash, or percent-encoded
     * variants), or if authority/packageName is malformed.
     */
    static boolean isOwnPackageContentAuthority(
        @Nullable String rawAuthority,
        @Nullable String packageName
    ) {
        if (rawAuthority == null || containsControlOrNul(rawAuthority)) {
            return true;
        }
        if (rawAuthority.indexOf('\\') >= 0 || rawAuthority.indexOf('%') >= 0) {
            return true;
        }
        String normalizedHost = normalizeAuthorityHost(rawAuthority);
        if (normalizedHost.isEmpty()) {
            return true;
        }
        if (packageName == null || packageName.trim().isEmpty()) {
            return true;
        }
        String pkgLower = packageName.trim().toLowerCase(Locale.ROOT);
        return normalizedHost.equals(pkgLower) || normalizedHost.startsWith(pkgLower + ".");
    }

    static String normalizeAuthorityHost(@Nullable String rawAuthority) {
        if (rawAuthority == null) return "";
        String s = rawAuthority.trim();
        int at = s.lastIndexOf('@');
        if (at >= 0) {
            s = s.substring(at + 1);
        }
        int colon = s.indexOf(':');
        if (colon >= 0) {
            s = s.substring(0, colon);
        }
        return s.trim().toLowerCase(Locale.ROOT);
    }

    /**
     * Validates a local bridge request path ({@code https://localhost/...}) before it reaches
     * Capacitor's {@code WebViewLocalServer}.
     */
    static boolean isAllowedWebViewLocalPath(
        @Nullable String encodedPath,
        @Nullable String decodedPath,
        @Nullable StorageRoots roots
    ) {
        if ((encodedPath == null || encodedPath.isEmpty())
            && (decodedPath == null || decodedPath.isEmpty())) {
            return true;
        }
        String raw = encodedPath != null ? encodedPath : decodedPath;
        String decoded = decodedPath != null ? decodedPath : lenientPercentDecode(raw);
        String lenientRaw = lenientPercentDecode(raw);
        String lenientDecoded = lenientPercentDecode(decoded);

        if (hasUnsafePathSyntax(raw)
            || hasUnsafePathSyntax(decoded)
            || hasUnsafePathSyntax(lenientRaw)
            || hasUnsafePathSyntax(lenientDecoded)) {
            return false;
        }

        if (isNativeBridgeAssetPath(raw)
            || isNativeBridgeAssetPath(decoded)
            || isNativeBridgeAssetPath(lenientRaw)
            || isNativeBridgeAssetPath(lenientDecoded)) {
            return false;
        }

        String rawLower = raw.toLowerCase(Locale.ROOT);
        String decodedLower = decoded.toLowerCase(Locale.ROOT);
        String lenientRawLower = lenientRaw.toLowerCase(Locale.ROOT);
        String lenientDecodedLower = lenientDecoded.toLowerCase(Locale.ROOT);

        // Unconditionally block ALL /_capacitor_content_ requests (0 callers in Kesoku App;
        // neutralizes both dev.kesoku.app.fileprovider and ioncamera's dev.kesoku.app.camera.provider).
        if (rawLower.contains(CAPACITOR_CONTENT_PREFIX)
            || decodedLower.contains(CAPACITOR_CONTENT_PREFIX)
            || lenientRawLower.contains(CAPACITOR_CONTENT_PREFIX)
            || lenientDecodedLower.contains(CAPACITOR_CONTENT_PREFIX)) {
            return false;
        }

        boolean mentionsFilePrefix =
            rawLower.contains(CAPACITOR_FILE_PREFIX)
                || decodedLower.contains(CAPACITOR_FILE_PREFIX)
                || lenientRawLower.contains(CAPACITOR_FILE_PREFIX)
                || lenientDecodedLower.contains(CAPACITOR_FILE_PREFIX);
        if (mentionsFilePrefix) {
            if (!raw.startsWith(CAPACITOR_FILE_PREFIX)
                || !decoded.startsWith(CAPACITOR_FILE_PREFIX)) {
                return false;
            }
            // AndroidProtocolHandler.openFile uses String.replace(CAPACITOR_FILE_START, ""),
            // so reject any secondary occurrence of /_capacitor_file_ in the path.
            if (rawLower.indexOf(CAPACITOR_FILE_PREFIX, 1) >= 0
                || decodedLower.indexOf(CAPACITOR_FILE_PREFIX, 1) >= 0
                || lenientRawLower.indexOf(CAPACITOR_FILE_PREFIX, 1) >= 0
                || lenientDecodedLower.indexOf(CAPACITOR_FILE_PREFIX, 1) >= 0) {
                return false;
            }
            String rawSubPath = raw.substring(CAPACITOR_FILE_PREFIX.length());
            String subPath = decoded.substring(CAPACITOR_FILE_PREFIX.length());
            if (!rawSubPath.startsWith("/") || !subPath.startsWith("/")) {
                return false;
            }
            return isAllowedCapacitorFilePath(subPath, roots);
        }

        if (roots != null && roots.activeOtaDir != null) {
            File canonicalOta = canonicalizeFile(roots.activeOtaDir);
            if (canonicalOta == null) {
                return false;
            }
            String rel = stripLeadingSlashes(decoded);
            if (!rel.isEmpty()) {
                File rawCandidate = new File(canonicalOta, rel);
                File canonicalCandidate = canonicalizeFile(rawCandidate);
                if (canonicalCandidate == null
                    || !isEqualOrDescendant(canonicalCandidate, canonicalOta, false)
                    || containsSymlinkBeneath(rawCandidate, roots.activeOtaDir, canonicalOta)) {
                    return false;
                }
            }
        }

        return true;
    }

    /**
     * Strictly allows {@code /_capacitor_file_<path>} ONLY for canonical regular files inside one
     * of three camera/gallery-safe roots:
     * <ol>
     *   <li>Direct top-level non-hidden files of {@code cacheDir} with image extensions or
     *       {@code .dat} (never subdirectories such as {@code feedback/} or {@code updates/}).</li>
     *   <li>Image files under canonical {@code externalFilesDir(Environment.DIRECTORY_PICTURES)} or
     *       {@code externalCacheDir}.</li>
     *   <li>Image files under canonical {@code Environment.getExternalStorageDirectory()},
     *       explicitly excluding {@code Android/data/} and {@code Android/obb/}.</li>
     * </ol>
     */
    static boolean isAllowedCapacitorFilePath(
        @Nullable String rawFilePath,
        @Nullable StorageRoots roots
    ) {
        if (rawFilePath == null || roots == null) {
            return false;
        }
        if (!rawFilePath.startsWith("/")
            || rawFilePath.endsWith("/")
            || rawFilePath.contains("://")) {
            return false;
        }
        if (hasUnsafePathSyntax(rawFilePath)
            || hasUnsafePathSyntax(lenientPercentDecode(rawFilePath))) {
            return false;
        }

        File rawCandidate = new File(rawFilePath);
        // Never allow a leaf symlink anywhere (ancestor OS mount symlinks like /sdcard ->
        // /storage/emulated/0 do not mark the leaf file as a symlink).
        if (isSymbolicLink(rawCandidate)) {
            return false;
        }

        File canonicalDataDir = canonicalizeFile(roots.dataDir);
        File canonicalFilesDir = canonicalizeFile(roots.filesDir);
        File canonicalCacheDir = canonicalizeFile(roots.cacheDir);
        File canonicalExtFilesDir = canonicalizeFile(roots.externalFilesDir);
        File canonicalExtPicturesDir = canonicalizeFile(roots.externalPicturesDir);
        File canonicalExtCacheDir = canonicalizeFile(roots.externalCacheDir);
        File canonicalExtStorageDir = canonicalizeFile(roots.externalStorageDir);

        List<File> appPrivateRoots = new ArrayList<>(6);
        addIfNonNull(appPrivateRoots, canonicalDataDir);
        addIfNonNull(appPrivateRoots, canonicalFilesDir);
        addIfNonNull(appPrivateRoots, canonicalCacheDir);
        addIfNonNull(appPrivateRoots, canonicalExtFilesDir);
        addIfNonNull(appPrivateRoots, canonicalExtPicturesDir);
        addIfNonNull(appPrivateRoots, canonicalExtCacheDir);

        // Reject any symlink residing inside app-private directories (cacheDir, filesDir,
        // dataDir, externalFilesDir, externalPicturesDir, externalCacheDir), while allowing OS
        // mount symlinks outside them (e.g. /sdcard -> /storage/emulated/0, /data/data -> /data/user/0).
        if (hasSymlinkInsideAnyRoot(rawCandidate, appPrivateRoots)) {
            return false;
        }

        File canonicalTarget = canonicalizeFile(rawCandidate);
        if (canonicalTarget == null || !isRegularFile(canonicalTarget)) {
            return false;
        }

        // Unconditional deny list (defense in depth over the allowlist below).
        if (canonicalFilesDir != null
            && isEqualOrDescendant(canonicalTarget, canonicalFilesDir, false)) {
            return false;
        }
        if (canonicalDataDir != null) {
            if (isEqualOrDescendant(canonicalTarget, new File(canonicalDataDir, "shared_prefs"), true)
                || isEqualOrDescendant(canonicalTarget, new File(canonicalDataDir, "databases"), true)
                || isEqualOrDescendant(canonicalTarget, new File(canonicalDataDir, "app_webview"), true)
                || isEqualOrDescendant(canonicalTarget, new File(canonicalDataDir, "code_cache"), true)
                || isEqualOrDescendant(canonicalTarget, new File(canonicalDataDir, "no_backup"), true)) {
                return false;
            }
        }
        if (canonicalCacheDir != null) {
            if (isEqualOrDescendant(canonicalTarget, new File(canonicalCacheDir, "feedback"), true)
                || isEqualOrDescendant(canonicalTarget, new File(canonicalCacheDir, "updates"), true)
                || isEqualOrDescendant(canonicalTarget, new File(canonicalCacheDir, "WebView"), true)) {
                return false;
            }
        }

        String fileName = canonicalTarget.getName();
        if (fileName.isEmpty() || fileName.startsWith(".")) {
            return false;
        }
        String ext = lowercaseExtension(fileName);
        if (ext == null) {
            return false;
        }

        // Root 1: direct top-level non-hidden files of cacheDir (image extensions + .dat for
        // IONCAMRFileHelper.downloadCacheFileFromInputStream fallback; NEVER subdirectories).
        if (canonicalCacheDir != null) {
            File canonicalParent = canonicalTarget.getParentFile();
            if (canonicalParent != null && canonicalParent.equals(canonicalCacheDir)) {
                return IMAGE_EXTENSIONS.contains(ext) || CACHE_FALLBACK_EXTENSION.equals(ext);
            }
        }

        if (!IMAGE_EXTENSIONS.contains(ext)) {
            return false;
        }

        // Root 2: image files under canonical externalFilesDir(DIRECTORY_PICTURES) or externalCacheDir.
        if (canonicalExtPicturesDir != null
            && isStrictDescendant(canonicalTarget, canonicalExtPicturesDir)) {
            return true;
        }
        if (canonicalExtCacheDir != null
            && isStrictDescendant(canonicalTarget, canonicalExtCacheDir)) {
            return true;
        }

        // Root 3: image files under canonical Environment.getExternalStorageDirectory()
        // (covers IONCAMRGalleryManager direct gallery paths & Android 13+ Photo Picker FUSE
        // .transforms/synthetic/picker/...), explicitly excluding Android/data/ and Android/obb/.
        if (canonicalExtStorageDir != null
            && isStrictDescendant(canonicalTarget, canonicalExtStorageDir)) {
            return !isUnderAndroidDataOrObb(canonicalExtStorageDir, canonicalTarget);
        }

        return false;
    }

    private static boolean isUnderAndroidDataOrObb(File canonicalExtStorageDir, File canonicalTarget) {
        String rootPath = stripTrailingSeparator(canonicalExtStorageDir.getPath());
        String targetPath = stripTrailingSeparator(canonicalTarget.getPath());
        if (!targetPath.startsWith(rootPath + File.separator)) {
            return true;
        }
        String rel = targetPath.substring(rootPath.length() + 1);
        String[] segments = rel.split("/");
        if (segments.length >= 2 && "android".equalsIgnoreCase(segments[0])) {
            String second = segments[1];
            if ("data".equalsIgnoreCase(second) || "obb".equalsIgnoreCase(second)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Walks every lexical ancestor of {@code rawCandidate} and returns {@code true} if any
     * symbolic link resides inside one of {@code canonicalRoots} (determined by canonicalizing
     * the symlink's parent directory). OS mount symlinks above those roots (e.g.
     * {@code /sdcard -> /storage/emulated/0}) have parents outside {@code canonicalRoots} and are
     * permitted.
     */
    static boolean hasSymlinkInsideAnyRoot(File rawCandidate, List<File> canonicalRoots) {
        if (canonicalRoots.isEmpty()) return false;
        File current = normalizeLexical(rawCandidate.getAbsoluteFile());
        while (current != null) {
            if (isSymbolicLink(current)) {
                File parent = current.getParentFile();
                File canonicalParent = canonicalizeFile(parent);
                if (canonicalParent == null) {
                    return true;
                }
                for (File root : canonicalRoots) {
                    if (isEqualOrDescendant(canonicalParent, root, false)) {
                        return true;
                    }
                }
            }
            File parent = current.getParentFile();
            if (parent == null || parent.equals(current)) {
                break;
            }
            current = parent;
        }
        return false;
    }

    /**
     * Returns {@code true} if {@code rawCandidate} or any component strictly beneath
     * {@code baseDir} / {@code baseCanonical} is a symbolic link, or if walking up never reaches
     * the base directory.
     */
    static boolean containsSymlinkBeneath(File rawCandidate, File baseDir, File baseCanonical) {
        File baseRawNorm = normalizeLexical(baseDir.getAbsoluteFile());
        File current = normalizeLexical(rawCandidate.getAbsoluteFile());
        while (true) {
            if (current.equals(baseRawNorm) || current.equals(baseCanonical)) {
                return false;
            }
            if (isSymbolicLink(current)) {
                return true;
            }
            if (current.exists()) {
                try {
                    if (current.getCanonicalFile().equals(baseCanonical)) {
                        return false;
                    }
                } catch (IOException ignored) {
                    return true;
                }
            }
            File parent = current.getParentFile();
            if (parent == null || parent.equals(current)) {
                return true;
            }
            current = parent;
        }
    }

    /**
     * Resolves symlinks from the nearest existing ancestor (also following dangling symlinks up
     * to {@value #MAX_SYMLINK_HOPS} hops) and re-appends non-existent trailing components.
     */
    @Nullable
    static File canonicalizeFile(@Nullable File input) {
        if (input == null) return null;
        File current = normalizeLexical(input.getAbsoluteFile());
        List<String> trailing = new ArrayList<>();
        int hops = 0;

        while (true) {
            if (isSymbolicLink(current)) {
                hops++;
                if (hops > MAX_SYMLINK_HOPS) {
                    return null;
                }
                String linkDest = readSymbolicLink(current);
                if (linkDest == null) {
                    return null;
                }
                File parent = current.getParentFile();
                File resolvedParent = parent;
                if (parent != null && parent.exists() && !isSymbolicLink(parent)) {
                    try {
                        resolvedParent = parent.getCanonicalFile();
                    } catch (IOException ignored) {
                        resolvedParent = parent;
                    }
                }
                File target = linkDest.startsWith(File.separator) || resolvedParent == null
                    ? new File(linkDest)
                    : new File(resolvedParent, linkDest);
                for (int i = trailing.size() - 1; i >= 0; i--) {
                    target = new File(target, trailing.get(i));
                }
                current = normalizeLexical(target.getAbsoluteFile());
                trailing.clear();
                continue;
            }
            if (current.exists()) {
                try {
                    File result = current.getCanonicalFile();
                    for (int i = trailing.size() - 1; i >= 0; i--) {
                        result = new File(result, trailing.get(i));
                    }
                    return normalizeLexical(result);
                } catch (IOException e) {
                    return null;
                }
            }
            File parent = current.getParentFile();
            String name = current.getName();
            if (parent == null || name.isEmpty() || parent.equals(current)) {
                File result = current;
                for (int i = trailing.size() - 1; i >= 0; i--) {
                    result = new File(result, trailing.get(i));
                }
                return normalizeLexical(result);
            }
            trailing.add(name);
            current = parent;
        }
    }

    static boolean isSymbolicLink(@Nullable File file) {
        if (file == null) return false;
        try {
            return Files.isSymbolicLink(file.toPath());
        } catch (Exception e) {
            return true;
        }
    }

    @Nullable
    static String readSymbolicLink(@Nullable File file) {
        if (file == null) return null;
        try {
            Path target = Files.readSymbolicLink(file.toPath());
            return target != null ? target.toString() : null;
        } catch (Exception e) {
            return null;
        }
    }

    static boolean isRegularFile(@Nullable File file) {
        if (file == null) return false;
        try {
            return Files.isRegularFile(file.toPath(), LinkOption.NOFOLLOW_LINKS);
        } catch (Exception e) {
            return false;
        }
    }

    @Nullable
    private static String lowercaseExtension(String fileName) {
        int dot = fileName.lastIndexOf('.');
        if (dot <= 0 || dot >= fileName.length() - 1) {
            return null;
        }
        return fileName.substring(dot).toLowerCase(Locale.ROOT);
    }

    private static boolean isNativeBridgeAssetPath(String path) {
        String trimmed = stripTrailingSeparator(path);
        int slash = trimmed.lastIndexOf('/');
        String lastSegment = slash >= 0 ? trimmed.substring(slash + 1) : trimmed;
        return NATIVE_BRIDGE_ASSET.equalsIgnoreCase(lastSegment);
    }

    static String lenientPercentDecode(@Nullable String value) {
        if (value == null || value.indexOf('%') < 0) return value != null ? value : "";
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        ByteArrayOutputStream out = new ByteArrayOutputStream(bytes.length);
        int i = 0;
        while (i < bytes.length) {
            if (bytes[i] == '%' && i + 2 < bytes.length) {
                int hi = hexDigit(bytes[i + 1]);
                int lo = hexDigit(bytes[i + 2]);
                if (hi >= 0 && lo >= 0) {
                    out.write((hi << 4) | lo);
                    i += 3;
                    continue;
                }
            }
            out.write(bytes[i]);
            i++;
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static int hexDigit(byte b) {
        if (b >= '0' && b <= '9') return b - '0';
        if (b >= 'a' && b <= 'f') return b - 'a' + 10;
        if (b >= 'A' && b <= 'F') return b - 'A' + 10;
        return -1;
    }

    static boolean hasUnsafePathSyntax(String value) {
        if (containsControlOrNul(value) || value.indexOf('\\') >= 0) {
            return true;
        }
        String[] parts = value.split("/");
        for (String part : parts) {
            if ("..".equals(part)) {
                return true;
            }
        }
        return false;
    }

    private static boolean containsControlOrNul(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '\0' || c == '\r' || c == '\n') {
                return true;
            }
        }
        return false;
    }

    static boolean isStrictDescendant(File target, File root) {
        return !target.equals(root) && isEqualOrDescendant(target, root, false);
    }

    static boolean isEqualOrDescendant(File target, File root, boolean caseInsensitive) {
        String p = stripTrailingSeparator(target.getPath());
        String r = stripTrailingSeparator(root.getPath());
        if (caseInsensitive) {
            p = p.toLowerCase(Locale.ROOT);
            r = r.toLowerCase(Locale.ROOT);
        }
        if (p.equals(r)) return true;
        if (r.equals(File.separator)) return p.startsWith(File.separator);
        return p.startsWith(r + File.separator);
    }

    private static File normalizeLexical(File file) {
        String path = file.getPath();
        boolean abs = path.startsWith("/");
        String[] rawParts = path.split("/");
        List<String> stack = new ArrayList<>(rawParts.length);
        for (String part : rawParts) {
            if (part.isEmpty() || ".".equals(part)) {
                continue;
            }
            if ("..".equals(part)) {
                if (!stack.isEmpty() && !"..".equals(stack.get(stack.size() - 1))) {
                    stack.remove(stack.size() - 1);
                } else if (!abs) {
                    stack.add("..");
                }
            } else {
                stack.add(part);
            }
        }
        StringBuilder sb = new StringBuilder();
        if (abs) sb.append('/');
        for (int i = 0; i < stack.size(); i++) {
            if (i > 0) sb.append('/');
            sb.append(stack.get(i));
        }
        return new File(sb.length() == 0 ? (abs ? "/" : ".") : sb.toString());
    }

    private static String stripLeadingSlashes(String value) {
        int i = 0;
        while (i < value.length() && value.charAt(i) == '/') {
            i++;
        }
        return value.substring(i);
    }

    private static String stripTrailingSeparator(String path) {
        String s = path;
        while (s.length() > 1 && s.endsWith(File.separator)) {
            s = s.substring(0, s.length() - 1);
        }
        return s;
    }

    private static void addIfNonNull(List<File> list, @Nullable File file) {
        if (file != null) {
            list.add(file);
        }
    }
}
