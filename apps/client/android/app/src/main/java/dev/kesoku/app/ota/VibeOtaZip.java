package dev.kesoku.app.ota;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Hardened ZIP extractor for OTA web bundles:
 * <ul>
 *   <li>Verifies ZIP local header magic ({@code PK\x03\x04}).</li>
 *   <li>Rejects Zip Slip ({@code ..}, leading {@code /}, backslashes, NUL/control characters) and
 *       enforces canonical destination directory prefix containment.</li>
 *   <li>Rejects {@code native-bridge.js} so OTA payloads cannot replace host bridge code.</li>
 *   <li>Enforces entry count, per-entry byte, and total uncompressed byte caps (zip-bomb guard).</li>
 *   <li>Verifies non-empty {@code index.html} (&lt;= 1 MiB) at bundle root.</li>
 * </ul>
 */
public final class VibeOtaZip {
    public static final long MAX_INDEX_HTML_BYTES = 1024L * 1024L;

    private VibeOtaZip() {}

    public static void extractSafe(File zipFile, File destDir, VibeOtaConfig config)
        throws IOException {
        if (!zipFile.isFile() || zipFile.length() < 4) {
            throw new IOException("OTA archive missing or truncated");
        }
        verifyZipMagic(zipFile);

        if (!destDir.exists() && !destDir.mkdirs()) {
            throw new IOException("Cannot create OTA staging directory");
        }
        File destCanonical = destDir.getCanonicalFile();
        String allowedPrefix = destCanonical.getPath() + File.separator;

        int entryCount = 0;
        long totalBytes = 0L;
        Set<String> seenFiles = new HashSet<>();
        byte[] buf = new byte[32_768];

        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(new FileInputStream(zipFile)))) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                entryCount++;
                if (entryCount > config.maxEntryCount) {
                    throw new SecurityException("OTA archive exceeds max entry count");
                }
                String relPath = sanitizeEntryPath(entry.getName(), entry.isDirectory());
                if (entry.isDirectory()) {
                    if (!relPath.isEmpty()) {
                        File dir = resolveContained(destCanonical, allowedPrefix, relPath);
                        if (dir.exists() && !dir.isDirectory()) {
                            throw new SecurityException("OTA directory collides with file: " + relPath);
                        }
                        if (!dir.exists() && !dir.mkdirs()) {
                            throw new IOException("Failed to create OTA subdir: " + relPath);
                        }
                    }
                    zis.closeEntry();
                    continue;
                }

                if ("native-bridge.js".equalsIgnoreCase(relPath)) {
                    throw new SecurityException("OTA archive must not contain native-bridge.js");
                }
                if (!seenFiles.add(relPath.toLowerCase(Locale.ROOT))) {
                    throw new SecurityException("Duplicate entry in OTA archive: " + relPath);
                }

                File outFile = resolveContained(destCanonical, allowedPrefix, relPath);
                File parent = outFile.getParentFile();
                if (parent != null && !parent.exists() && !parent.mkdirs()) {
                    throw new IOException("Failed to create parent dir for " + relPath);
                }
                if (parent != null) {
                    String parentCanonical = parent.getCanonicalPath();
                    if (!parentCanonical.equals(destCanonical.getPath())
                        && !parentCanonical.startsWith(allowedPrefix)) {
                        throw new SecurityException("OTA parent escapes destination: " + relPath);
                    }
                }

                long entryBytes = 0L;
                try (FileOutputStream fos = new FileOutputStream(outFile)) {
                    int n;
                    while ((n = zis.read(buf)) >= 0) {
                        if (n == 0) continue;
                        entryBytes += n;
                        totalBytes += n;
                        if (entryBytes > config.maxEntryBytes) {
                            throw new SecurityException("OTA entry exceeds size cap: " + relPath);
                        }
                        if (totalBytes > config.maxUncompressedBytes) {
                            throw new SecurityException("OTA archive exceeds uncompressed size cap");
                        }
                        fos.write(buf, 0, n);
                    }
                    fos.flush();
                }
                zis.closeEntry();
            }
        }

        File indexHtml = new File(destCanonical, "index.html");
        if (!indexHtml.isFile() || indexHtml.length() <= 0 || indexHtml.length() > MAX_INDEX_HTML_BYTES) {
            throw new IOException("OTA bundle missing valid index.html");
        }
    }

    private static void verifyZipMagic(File zipFile) throws IOException {
        byte[] magic = new byte[4];
        try (FileInputStream in = new FileInputStream(zipFile)) {
            int n = in.read(magic);
            if (n < 4
                || magic[0] != 0x50
                || magic[1] != 0x4B
                || magic[2] != 0x03
                || magic[3] != 0x04) {
                throw new IOException("OTA archive does not start with ZIP magic");
            }
        }
    }

    static String sanitizeEntryPath(String rawName, boolean isDirectory) {
        if (rawName == null || rawName.isEmpty()) {
            throw new SecurityException("Empty ZIP entry name");
        }
        if (rawName.indexOf('\0') >= 0 || rawName.indexOf('\\') >= 0) {
            throw new SecurityException("Illegal character in ZIP entry: " + rawName);
        }
        for (int i = 0; i < rawName.length(); i++) {
            if (rawName.charAt(i) < 0x20) {
                throw new SecurityException("Control character in ZIP entry");
            }
        }
        if (rawName.startsWith("/")) {
            throw new SecurityException("Absolute path in ZIP entry: " + rawName);
        }
        String trimmed = isDirectory && rawName.endsWith("/")
            ? rawName.substring(0, rawName.length() - 1)
            : rawName;
        if (trimmed.isEmpty() && isDirectory) {
            return "";
        }
        String[] parts = trimmed.split("/", -1);
        for (String part : parts) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part)) {
                throw new SecurityException("Path traversal or invalid segment in ZIP entry: " + rawName);
            }
        }
        return trimmed;
    }

    private static File resolveContained(File destCanonical, String allowedPrefix, String relPath)
        throws IOException {
        File candidate = new File(destCanonical, relPath).getCanonicalFile();
        if (!candidate.getPath().startsWith(allowedPrefix)) {
            throw new SecurityException("ZIP entry escapes destination directory: " + relPath);
        }
        return candidate;
    }
}
