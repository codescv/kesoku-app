package dev.kesoku.app.ota;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

public class VibeOtaZipTest {
    private File tempDir;
    private VibeOtaConfig config;

    @Before
    public void setUp() throws Exception {
        tempDir = Files.createTempDirectory("vibe-ota-zip-test").toFile();
        config = new VibeOtaConfig(
            "dev.kesoku.app",
            "0.1.87",
            1,
            "https://github.com/test/ota-manifest.json",
            "synthetic-test-pubkey",
            Collections.singletonList("github.com"),
            new File(tempDir, "ota")
        );
    }

    @After
    public void tearDown() {
        VibeOtaManager.deleteRecursively(tempDir);
    }

    @Test
    public void rejectsUnixAndMacOsSymlinkEntriesBeforeExtraction() throws Exception {
        for (int hostOs : new int[] { 3, 19 }) {
            File zipFile = writeTempFile(
                "symlink-os-" + hostOs + ".zip",
                makeRawSingleEntryZip("index.html", "/etc/passwd", hostOs, 0x0800, 0xA1FF0000L)
            );
            File outDir = new File(tempDir, "out-symlink-" + hostOs);
            try {
                VibeOtaZip.extractSafe(zipFile, outDir, config);
                fail("Expected SecurityException for symlink entry with hostOs=" + hostOs);
            } catch (SecurityException expected) {
                assertTrue(
                    "Unexpected message: " + expected.getMessage(),
                    expected.getMessage().toLowerCase(Locale.ROOT).contains("symlink")
                );
            }
            assertFalse("Destination must not be created on central-directory rejection", outDir.exists());
        }
    }

    @Test
    public void allowsRegularUnixFileModeEntries() throws Exception {
        File zipFile = writeTempFile(
            "regular-unix.zip",
            makeRawSingleEntryZip("index.html", "<html>ok</html>", 3, 0x0800, 0x81A40000L)
        );
        File outDir = new File(tempDir, "out-regular");
        VibeOtaZip.extractSafe(zipFile, outDir, config);

        File extracted = new File(outDir, "index.html");
        assertTrue(extracted.isFile());
        assertEquals(
            "<html>ok</html>",
            new String(Files.readAllBytes(extracted.toPath()), StandardCharsets.UTF_8)
        );
    }

    @Test
    public void rejectsEncryptedZipEntriesBeforeExtraction() throws Exception {
        for (int gpFlags : new int[] { 0x0801, 0x0840 }) {
            File zipFile = writeTempFile(
                "encrypted-" + gpFlags + ".zip",
                makeRawSingleEntryZip("index.html", "<html>secret</html>", 3, gpFlags, 0x81A40000L)
            );
            File outDir = new File(tempDir, "out-encrypted-" + gpFlags);
            try {
                VibeOtaZip.extractSafe(zipFile, outDir, config);
                fail("Expected SecurityException for encrypted entry gpFlags=" + gpFlags);
            } catch (SecurityException expected) {
                assertTrue(
                    "Unexpected message: " + expected.getMessage(),
                    expected.getMessage().toLowerCase(Locale.ROOT).contains("encrypted")
                );
            }
            assertFalse("Destination must not be created on encrypted rejection", outDir.exists());
        }
    }

    @Test
    public void rejectsNestedNativeBridgeJsWhileAllowingBenignSimilarNames() throws Exception {
        for (String forbiddenPath : new String[] {
            "native-bridge.js",
            "assets/native-bridge.js",
            "assets/sub/Native-Bridge.JS"
        }) {
            Map<String, String> entries = new LinkedHashMap<>();
            entries.put("index.html", "<html>hi</html>");
            entries.put(forbiddenPath, "/* synthetic */");
            File zipFile = writeTempFile(
                "bridge-" + forbiddenPath.replace('/', '_') + ".zip",
                makeZip(entries)
            );
            File outDir = new File(tempDir, "out-" + forbiddenPath.replace('/', '_'));
            try {
                VibeOtaZip.extractSafe(zipFile, outDir, config);
                fail("Expected SecurityException for " + forbiddenPath);
            } catch (SecurityException expected) {
                assertTrue(expected.getMessage().contains("native-bridge.js"));
            }
        }

        // A file whose basename merely ends with "native-bridge.js" without a path boundary is allowed.
        Map<String, String> safeEntries = new LinkedHashMap<>();
        safeEntries.put("index.html", "<html>ok</html>");
        safeEntries.put("assets/my-native-bridge.js", "console.log('ok');");
        File safeZip = writeTempFile("safe-bridge-name.zip", makeZip(safeEntries));
        File safeOut = new File(tempDir, "out-safe");
        VibeOtaZip.extractSafe(safeZip, safeOut, config);
        assertTrue(new File(safeOut, "assets/my-native-bridge.js").isFile());
    }

    @Test
    public void rejectsTruncatedOrMissingEocdArchive() throws Exception {
        File shortFile = writeTempFile("short.zip", new byte[] { 0x50, 0x4B, 0x03, 0x04, 0x00 });
        try {
            VibeOtaZip.extractSafe(shortFile, new File(tempDir, "out-short"), config);
            fail("Expected IOException for truncated archive");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().toLowerCase(Locale.ROOT).contains("truncated"));
        }

        byte[] noEocd = new byte[32];
        noEocd[0] = 0x50;
        noEocd[1] = 0x4B;
        noEocd[2] = 0x03;
        noEocd[3] = 0x04;
        File noEocdFile = writeTempFile("no-eocd.zip", noEocd);
        try {
            VibeOtaZip.extractSafe(noEocdFile, new File(tempDir, "out-no-eocd"), config);
            fail("Expected IOException for missing EOCD");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().toLowerCase(Locale.ROOT).contains("end-of-central-directory"));
        }
    }

    /** Builds a minimal stored ZIP with configurable Central Directory host OS, flags, and attrs. */
    private static byte[] makeRawSingleEntryZip(
        String name,
        String content,
        int hostOs,
        int gpFlags,
        long externalAttrs
    ) throws IOException {
        byte[] nameBytes = name.getBytes(StandardCharsets.UTF_8);
        byte[] dataBytes = content.getBytes(StandardCharsets.UTF_8);
        CRC32 crc = new CRC32();
        crc.update(dataBytes);
        long crcVal = crc.getValue();

        ByteArrayOutputStream out = new ByteArrayOutputStream();
        // Local file header
        writeLe32(out, 0x04034B50L);
        writeLe16(out, 20);
        writeLe16(out, gpFlags);
        writeLe16(out, 0); // stored
        writeLe16(out, 0);
        writeLe16(out, 0x21);
        writeLe32(out, crcVal);
        writeLe32(out, dataBytes.length);
        writeLe32(out, dataBytes.length);
        writeLe16(out, nameBytes.length);
        writeLe16(out, 0);
        out.write(nameBytes);
        out.write(dataBytes);

        int cdOffset = out.size();
        // Central directory header
        writeLe32(out, 0x02014B50L);
        writeLe16(out, (hostOs << 8) | 20);
        writeLe16(out, 20);
        writeLe16(out, gpFlags);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 0x21);
        writeLe32(out, crcVal);
        writeLe32(out, dataBytes.length);
        writeLe32(out, dataBytes.length);
        writeLe16(out, nameBytes.length);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe32(out, externalAttrs);
        writeLe32(out, 0);
        out.write(nameBytes);

        int cdSize = out.size() - cdOffset;
        // End of central directory
        writeLe32(out, 0x06054B50L);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 1);
        writeLe16(out, 1);
        writeLe32(out, cdSize);
        writeLe32(out, cdOffset);
        writeLe16(out, 0);
        return out.toByteArray();
    }

    private static byte[] makeZip(Map<String, String> entries) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        try (ZipOutputStream zos = new ZipOutputStream(baos)) {
            for (Map.Entry<String, String> e : entries.entrySet()) {
                zos.putNextEntry(new ZipEntry(e.getKey()));
                zos.write(e.getValue().getBytes(StandardCharsets.UTF_8));
                zos.closeEntry();
            }
        }
        return baos.toByteArray();
    }

    private static void writeLe16(ByteArrayOutputStream out, int v) {
        out.write(v & 0xFF);
        out.write((v >>> 8) & 0xFF);
    }

    private static void writeLe32(ByteArrayOutputStream out, long v) {
        out.write((int) (v & 0xFF));
        out.write((int) ((v >>> 8) & 0xFF));
        out.write((int) ((v >>> 16) & 0xFF));
        out.write((int) ((v >>> 24) & 0xFF));
    }

    private File writeTempFile(String name, byte[] bytes) throws IOException {
        File f = new File(tempDir, name);
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(bytes);
        }
        return f;
    }
}
