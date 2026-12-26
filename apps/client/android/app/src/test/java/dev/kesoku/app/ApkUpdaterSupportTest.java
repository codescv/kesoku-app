package dev.kesoku.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class ApkUpdaterSupportTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    /**
     * Minimal zero-dependency loopback HTTP/1.1 test server built solely on {@link ServerSocket}
     * (compatible with Android's {@code android.jar} unit-test bootclasspath).
     */
    private static final class LoopbackHttpServer implements AutoCloseable {
        static final class StubResponse {
            final int status;
            final Map<String, String> headers;
            final byte[] body;
            final long declaredContentLength;

            StubResponse(int status, Map<String, String> headers, byte[] body, long declaredContentLength) {
                this.status = status;
                this.headers = headers;
                this.body = body;
                this.declaredContentLength = declaredContentLength;
            }

            static StubResponse ok(String contentType, byte[] body) {
                Map<String, String> h = new LinkedHashMap<>();
                if (contentType != null) h.put("Content-Type", contentType);
                return new StubResponse(200, h, body, body.length);
            }

            static StubResponse truncated(String contentType, byte[] partialBody, long declaredLen) {
                Map<String, String> h = new LinkedHashMap<>();
                if (contentType != null) h.put("Content-Type", contentType);
                return new StubResponse(200, h, partialBody, declaredLen);
            }

            static StubResponse redirect(int status, String location) {
                Map<String, String> h = new LinkedHashMap<>();
                h.put("Location", location);
                return new StubResponse(status, h, new byte[0], 0);
            }
        }

        private final ServerSocket serverSocket;
        private final Map<String, StubResponse> routes = new ConcurrentHashMap<>();
        private final Thread acceptThread;
        private volatile boolean running = true;

        LoopbackHttpServer() throws IOException {
            this.serverSocket = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
            this.acceptThread = new Thread(this::serveLoop, "apk-test-http");
            this.acceptThread.setDaemon(true);
            this.acceptThread.start();
        }

        void route(String path, StubResponse response) {
            routes.put(path, response);
        }

        String url(String path) {
            return "http://127.0.0.1:" + serverSocket.getLocalPort() + path;
        }

        private void serveLoop() {
            while (running) {
                try (Socket client = serverSocket.accept()) {
                    client.setSoTimeout(5_000);
                    BufferedReader reader = new BufferedReader(
                        new InputStreamReader(client.getInputStream(), StandardCharsets.US_ASCII)
                    );
                    String reqLine = reader.readLine();
                    if (reqLine == null) continue;
                    String line;
                    while ((line = reader.readLine()) != null && !line.isEmpty()) {
                        // Drain request headers
                    }
                    String[] parts = reqLine.split(" ");
                    String path = parts.length >= 2 ? parts[1] : "/";
                    StubResponse resp = routes.get(path);
                    OutputStream out = client.getOutputStream();
                    if (resp == null) {
                        byte[] notFound = "Not Found".getBytes(StandardCharsets.UTF_8);
                        String head = "HTTP/1.1 404 Not Found\r\n"
                            + "Content-Length: " + notFound.length + "\r\n"
                            + "Connection: close\r\n\r\n";
                        out.write(head.getBytes(StandardCharsets.US_ASCII));
                        out.write(notFound);
                        out.flush();
                        continue;
                    }
                    StringBuilder sb = new StringBuilder();
                    sb.append("HTTP/1.1 ").append(resp.status).append(" OK\r\n");
                    for (Map.Entry<String, String> e : resp.headers.entrySet()) {
                        sb.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
                    }
                    sb.append("Content-Length: ").append(resp.declaredContentLength).append("\r\n");
                    sb.append("Connection: close\r\n\r\n");
                    out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
                    if (resp.body.length > 0) {
                        out.write(resp.body);
                    }
                    out.flush();
                } catch (IOException ignored) {
                    if (!running) break;
                }
            }
        }

        @Override
        public void close() throws IOException {
            running = false;
            serverSocket.close();
        }
    }

    private static byte[] buildMinimalApkBytes(boolean includeManifest) throws Exception {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        try (ZipOutputStream zos = new ZipOutputStream(baos)) {
            if (includeManifest) {
                zos.putNextEntry(new ZipEntry("AndroidManifest.xml"));
                zos.write("manifest-placeholder".getBytes(StandardCharsets.UTF_8));
                zos.closeEntry();
            }
            zos.putNextEntry(new ZipEntry("classes.dex"));
            byte[] pad = new byte[4096];
            int state = 0x12345678;
            for (int i = 0; i < pad.length; i++) {
                state = state * 1664525 + 1013904223;
                pad[i] = (byte) ((state >>> 24) & 0xFF);
            }
            zos.write(pad);
            zos.closeEntry();
        }
        return baos.toByteArray();
    }

    private static String sha256Hex(byte[] bytes) throws Exception {
        return ApkUpdaterSupport.bytesToHexLower(
            MessageDigest.getInstance("SHA-256").digest(bytes)
        );
    }

    @Test
    public void enforcesHttpsAndGithubHostAllowlist() throws Exception {
        ApkUpdaterSupport strict = new ApkUpdaterSupport();
        strict.validateAllowedUrl(
            new URL("https://github.com/codescv/kesoku-app/releases/download/v0.1.90/kesoku-v0.1.90.apk")
        );
        strict.validateAllowedUrl(
            new URL("https://release-assets.githubusercontent.com/github-production-release-asset/foo.apk")
        );
        strict.validateAllowedUrl(
            new URL("https://objects.githubusercontent.com/foo.apk")
        );

        try {
            strict.validateAllowedUrl(new URL("http://github.com/codescv/kesoku-app/a.apk"));
            fail("Expected HTTP rejection");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("non-HTTPS"));
        }

        try {
            strict.validateAllowedUrl(new URL("https://evil.example.com/kesoku.apk"));
            fail("Expected untrusted host rejection");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("untrusted host"));
        }

        try {
            strict.validateAllowedUrl(new URL("https://user:pass@github.com/codescv/kesoku-app/a.apk"));
            fail("Expected userInfo rejection");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("userInfo"));
        }

        try {
            strict.validateAllowedUrl(new URL("https://github.com:8443/codescv/kesoku-app/a.apk"));
            fail("Expected non-443 port rejection");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("non-443"));
        }
    }

    @Test
    public void parsesSha256SumsAndSanitizesVersionStrings() {
        String sums = "# comment\n"
            + "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90  dist/kesoku-v0.1.90.apk\n"
            + "1111111111111111111111111111111111111111111111111111111111111111 *other.apk\n"
            + "not-a-valid-hash  bad.apk\n";
        Map<String, String> parsed = ApkUpdaterSupport.parseSha256Sums(sums);
        assertEquals(2, parsed.size());
        assertEquals(
            "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
            parsed.get("kesoku-v0.1.90.apk")
        );
        assertEquals(
            "1111111111111111111111111111111111111111111111111111111111111111",
            parsed.get("other.apk")
        );
        assertEquals("0.1.90", ApkUpdaterSupport.sanitizeVersion("..0.1.90"));
        assertEquals("0.1.90_beta", ApkUpdaterSupport.sanitizeVersion("0.1.90/beta"));
    }

    @Test
    public void downloadsThroughRedirectVerifiesOptionalSha256AndManifestAndCleansStaleCache() throws Exception {
        byte[] apkBytes = buildMinimalApkBytes(true);
        String expectedSha = sha256Hex(apkBytes);

        File updatesDir = tmp.newFolder("updates");
        File staleApk = new File(updatesDir, "kesoku-0.1.80.apk");
        try (FileOutputStream fos = new FileOutputStream(staleApk)) {
            fos.write(new byte[] { 1, 2, 3 });
        }

        try (LoopbackHttpServer server = new LoopbackHttpServer()) {
            server.route(
                "/download/SHA256SUMS.txt",
                LoopbackHttpServer.StubResponse.ok(
                    "text/plain",
                    (expectedSha + "  kesoku-v0.1.90.apk\n").getBytes(StandardCharsets.UTF_8)
                )
            );
            server.route(
                "/download/kesoku-v0.1.90.apk",
                LoopbackHttpServer.StubResponse.redirect(302, server.url("/assets/kesoku-v0.1.90.apk"))
            );
            server.route(
                "/assets/kesoku-v0.1.90.apk",
                LoopbackHttpServer.StubResponse.ok("application/vnd.android.package-archive", apkBytes)
            );

            ApkUpdaterSupport support = new ApkUpdaterSupport(true);
            AtomicBoolean validatorCalled = new AtomicBoolean(false);
            List<Integer> percents = new ArrayList<>();

            ApkUpdaterSupport.DownloadResult res = support.downloadAndVerifyApk(
                updatesDir,
                server.url("/download/kesoku-v0.1.90.apk"),
                "0.1.90",
                apkBytes.length,
                null,
                server.url("/download/SHA256SUMS.txt"),
                "kesoku-v0.1.90.apk",
                f -> {
                    assertTrue(f.getName().endsWith(".apk.tmp"));
                    validatorCalled.set(true);
                },
                (done, total, pct) -> percents.add(pct)
            );

            assertTrue(validatorCalled.get());
            assertEquals("kesoku-0.1.90.apk", res.apkFile.getName());
            assertTrue(res.apkFile.isFile());
            assertEquals(apkBytes.length, res.sizeBytes);
            assertEquals(expectedSha, res.sha256Hex);
            assertFalse("Stale cached APK should be cleaned up", staleApk.exists());
            assertTrue(percents.contains(100));
        }
    }

    @Test
    public void downloadsSuccessfullyWhenSha256SumsIsAbsent() throws Exception {
        byte[] apkBytes = buildMinimalApkBytes(true);
        String expectedSha = sha256Hex(apkBytes);
        File updatesDir = tmp.newFolder("updates_no_sums");

        try (LoopbackHttpServer server = new LoopbackHttpServer()) {
            server.route(
                "/kesoku-v0.1.90.apk",
                LoopbackHttpServer.StubResponse.ok("application/vnd.android.package-archive", apkBytes)
            );

            ApkUpdaterSupport support = new ApkUpdaterSupport(true);
            ApkUpdaterSupport.DownloadResult res = support.downloadAndVerifyApk(
                updatesDir,
                server.url("/kesoku-v0.1.90.apk"),
                "0.1.90",
                apkBytes.length,
                null,
                null,
                "kesoku-v0.1.90.apk",
                null,
                null
            );

            assertEquals("kesoku-0.1.90.apk", res.apkFile.getName());
            assertEquals(apkBytes.length, res.sizeBytes);
            assertEquals(expectedSha, res.sha256Hex);
        }
    }

    @Test
    public void rejectsSha256MismatchAndDeletesTempFile() throws Exception {
        byte[] apkBytes = buildMinimalApkBytes(true);
        File updatesDir = tmp.newFolder("updates_bad_sha");

        try (LoopbackHttpServer server = new LoopbackHttpServer()) {
            server.route(
                "/kesoku-v0.1.90.apk",
                LoopbackHttpServer.StubResponse.ok("application/vnd.android.package-archive", apkBytes)
            );

            ApkUpdaterSupport support = new ApkUpdaterSupport(true);
            try {
                support.downloadAndVerifyApk(
                    updatesDir,
                    server.url("/kesoku-v0.1.90.apk"),
                    "0.1.90",
                    apkBytes.length,
                    "0000000000000000000000000000000000000000000000000000000000000000",
                    null,
                    null,
                    null,
                    null
                );
                fail("Expected SHA-256 mismatch rejection");
            } catch (SecurityException expected) {
                assertTrue(expected.getMessage().contains("SHA-256 mismatch"));
            }

            assertFalse(new File(updatesDir, "kesoku-0.1.90.apk").exists());
            File[] leftover = updatesDir.listFiles();
            assertEquals(0, leftover == null ? 0 : leftover.length);
        }
    }

    @Test
    public void rejectsHtmlTruncationSizeMismatchZipWithoutManifestAndExcessiveRedirects() throws Exception {
        File updatesDir = tmp.newFolder("updates_reject");
        ApkUpdaterSupport support = new ApkUpdaterSupport(true);
        byte[] validApk = buildMinimalApkBytes(true);
        byte[] noManifestZip = buildMinimalApkBytes(false);
        byte[] truncatedBody = new byte[1500];
        System.arraycopy(validApk, 0, truncatedBody, 0, truncatedBody.length);

        try (LoopbackHttpServer server = new LoopbackHttpServer()) {
            server.route(
                "/html",
                LoopbackHttpServer.StubResponse.ok(
                    "text/html; charset=utf-8",
                    "<html>Not found</html>".getBytes(StandardCharsets.UTF_8)
                )
            );
            server.route(
                "/nomanifest",
                LoopbackHttpServer.StubResponse.ok("application/octet-stream", noManifestZip)
            );
            server.route(
                "/sizemismatch",
                LoopbackHttpServer.StubResponse.ok("application/vnd.android.package-archive", validApk)
            );
            server.route(
                "/truncated",
                LoopbackHttpServer.StubResponse.truncated(
                    "application/vnd.android.package-archive",
                    truncatedBody,
                    validApk.length
                )
            );
            server.route("/loop", LoopbackHttpServer.StubResponse.redirect(302, server.url("/hop0")));
            for (int i = 0; i < 6; i++) {
                server.route(
                    "/hop" + i,
                    LoopbackHttpServer.StubResponse.redirect(302, server.url("/hop" + (i + 1)))
                );
            }

            try {
                support.downloadAndVerifyApk(
                    updatesDir, server.url("/html"), "0.1.90", -1L, null, null, null, null, null
                );
                fail("Expected text/html rejection");
            } catch (Exception expected) {
                assertTrue(expected.getMessage().contains("text/html"));
            }

            try {
                support.downloadAndVerifyApk(
                    updatesDir, server.url("/nomanifest"), "0.1.90", -1L, null, null, null, null, null
                );
                fail("Expected missing AndroidManifest.xml rejection");
            } catch (SecurityException expected) {
                assertTrue(expected.getMessage().contains("AndroidManifest.xml"));
            }

            try {
                support.downloadAndVerifyApk(
                    updatesDir,
                    server.url("/sizemismatch"),
                    "0.1.90",
                    validApk.length + 123L,
                    null,
                    null,
                    null,
                    null,
                    null
                );
                fail("Expected Content-Length mismatch rejection");
            } catch (IOException expected) {
                assertTrue(expected.getMessage().contains("Content-Length"));
            }

            try {
                support.downloadAndVerifyApk(
                    updatesDir,
                    server.url("/truncated"),
                    "0.1.90",
                    -1L,
                    null,
                    null,
                    null,
                    null,
                    null
                );
                fail("Expected truncated stream rejection");
            } catch (IOException expected) {
                assertTrue(expected.getMessage().contains("Truncated"));
            }

            try {
                support.downloadAndVerifyApk(
                    updatesDir, server.url("/loop"), "0.1.90", -1L, null, null, null, null, null
                );
                fail("Expected redirect cap rejection");
            } catch (IOException expected) {
                assertTrue(expected.getMessage().contains("Too many redirects"));
            }

            File[] leftover = updatesDir.listFiles();
            assertEquals(0, leftover == null ? 0 : leftover.length);
        }
    }

    @Test
    public void resolveSafeCachedApkEnforcesCanonicalDirectoryBoundary() throws Exception {
        File root = tmp.newFolder("cache_root");
        File updatesDir = new File(root, "updates");
        File siblingEvil = new File(root, "updates-evil");
        assertTrue(updatesDir.mkdirs());
        assertTrue(siblingEvil.mkdirs());

        File goodApk = new File(updatesDir, "kesoku-0.1.90.apk");
        File evilApk = new File(siblingEvil, "kesoku-0.1.90.apk");
        File notApk = new File(updatesDir, "notes.txt");
        try (FileOutputStream f1 = new FileOutputStream(goodApk);
             FileOutputStream f2 = new FileOutputStream(evilApk);
             FileOutputStream f3 = new FileOutputStream(notApk)) {
            f1.write(1);
            f2.write(2);
            f3.write(3);
        }

        assertNotNull(ApkUpdaterSupport.resolveSafeCachedApk(updatesDir, goodApk.getAbsolutePath()));
        assertNull(
            "Partial prefix sibling directory must be rejected",
            ApkUpdaterSupport.resolveSafeCachedApk(updatesDir, evilApk.getAbsolutePath())
        );
        assertNull(
            "Path traversal outside updatesDir must be rejected",
            ApkUpdaterSupport.resolveSafeCachedApk(
                updatesDir,
                updatesDir.getAbsolutePath() + "/../updates-evil/kesoku-0.1.90.apk"
            )
        );
        assertNull(
            "Non-.apk file must be rejected",
            ApkUpdaterSupport.resolveSafeCachedApk(updatesDir, notApk.getAbsolutePath())
        );
    }
}
