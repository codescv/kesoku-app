package dev.kesoku.app.ota;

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
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

public class VibeOtaManagerTest {
    private File tempDir;
    private KeyPair keyPair;
    private String pubKeySpkiB64;

    @Before
    public void setUp() throws Exception {
        tempDir = Files.createTempDirectory("vibe-ota-test").toFile();
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
        kpg.initialize(new ECGenParameterSpec("secp256r1"));
        keyPair = kpg.generateKeyPair();
        pubKeySpkiB64 = Base64.getEncoder().encodeToString(keyPair.getPublic().getEncoded());
    }

    @After
    public void tearDown() {
        VibeOtaManager.deleteRecursively(tempDir);
    }

    @Test
    public void semverValidationAndComparison() {
        assertTrue(VibeOtaSemver.isValid("0.1.84"));
        assertTrue(VibeOtaSemver.isValid("1.2.3-rc.1"));
        assertFalse(VibeOtaSemver.isValid("../0.1.84"));
        assertFalse(VibeOtaSemver.isValid("0.1.84/evil"));
        assertFalse(VibeOtaSemver.isValid("0.1"));
        assertFalse(VibeOtaSemver.isValid(""));

        assertTrue(VibeOtaSemver.compare("0.1.85", "0.1.84") > 0);
        assertTrue(VibeOtaSemver.compare("0.1.85", "0.1.85-rc.1") > 0);
        assertTrue(VibeOtaSemver.compare("0.1.85-rc.1", "0.1.84") > 0);
        assertTrue(VibeOtaSemver.compare("0.1.85-rc.10", "0.1.85-rc.2") > 0);
        assertEquals(0, VibeOtaSemver.compare("v0.1.84", "0.1.84"));
    }

    @Test
    public void manifestRejectsTamperedSignatureWrongAppAndDisallowedHost() throws Exception {
        byte[] zip = makeZip(Collections.singletonMap("index.html", "<html>ok</html>"));
        String sha = VibeOtaCrypto.sha256Hex(zip);
        String goodUrl = "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.1.85.zip";
        VibeOtaConfig cfg = makeConfig("0.1.84", 1, "https://github.com/codescv/kesoku-app/releases/download/ota-latest/ota-manifest.json", false);

        String validJson = signManifestJson("dev.kesoku.app", "0.1.85", 1, goodUrl, sha, zip.length);
        VibeOtaManifest parsed = VibeOtaManifest.parseAndVerify(validJson, cfg);
        assertEquals("0.1.85", parsed.webVersion);

        // Tamper with webVersion after signing.
        String tampered = validJson.replace("\"0.1.85\"", "\"0.1.99\"");
        try {
            VibeOtaManifest.parseAndVerify(tampered, cfg);
            fail("Expected SecurityException for tampered manifest");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("signature"));
        }

        // Wrong appId signed with same key must be rejected.
        String wrongApp = signManifestJson("dev.other.app", "0.1.85", 1, goodUrl, sha, zip.length);
        try {
            VibeOtaManifest.parseAndVerify(wrongApp, cfg);
            fail("Expected SecurityException for wrong appId");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("appId"));
        }

        // Disallowed host must be rejected.
        String evilHost = signManifestJson("dev.kesoku.app", "0.1.85", 1, "https://evil.example.com/bundle.zip", sha, zip.length);
        try {
            VibeOtaManifest.parseAndVerify(evilHost, cfg);
            fail("Expected SecurityException for disallowed host");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("host"));
        }

        // Plain HTTP in production mode must be rejected.
        String plainHttp = signManifestJson("dev.kesoku.app", "0.1.85", 1, "http://github.com/bundle.zip", sha, zip.length);
        try {
            VibeOtaManifest.parseAndVerify(plainHttp, cfg);
            fail("Expected SecurityException for plain HTTP");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("non-HTTPS"));
        }
    }

    @Test
    public void zipExtractorRejectsTraversalNativeBridgeMissingIndexAndZipBomb() throws Exception {
        VibeOtaConfig cfg = makeConfig("0.1.84", 1, "https://github.com/test/ota-manifest.json", false);

        // 1. Zip Slip ../
        File slipZip = writeTempFile("slip.zip", makeZip(Collections.singletonMap("../escape.txt", "pwn")));
        try {
            VibeOtaZip.extractSafe(slipZip, new File(tempDir, "out-slip"), cfg);
            fail("Expected SecurityException for Zip Slip");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("traversal"));
        }

        // 2. native-bridge.js forbidden
        Map<String, String> withBridge = new LinkedHashMap<>();
        withBridge.put("index.html", "<html>hi</html>");
        withBridge.put("native-bridge.js", "evil()");
        File bridgeZip = writeTempFile("bridge.zip", makeZip(withBridge));
        try {
            VibeOtaZip.extractSafe(bridgeZip, new File(tempDir, "out-bridge"), cfg);
            fail("Expected SecurityException for native-bridge.js");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("native-bridge.js"));
        }

        // 3. Missing index.html
        File noIndexZip = writeTempFile("noindex.zip", makeZip(Collections.singletonMap("assets/app.js", "console.log(1)")));
        try {
            VibeOtaZip.extractSafe(noIndexZip, new File(tempDir, "out-noindex"), cfg);
            fail("Expected IOException for missing index.html");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().contains("index.html"));
        }

        // 4. Uncompressed byte cap
        VibeOtaConfig tinyCfg = new VibeOtaConfig(
            "dev.kesoku.app",
            "0.1.84",
            1,
            "https://github.com/test/ota-manifest.json",
            pubKeySpkiB64,
            Arrays.asList("github.com"),
            new File(tempDir, "tiny-ota"),
            1024L * 1024L,
            64L,
            64L,
            10,
            10_000L,
            false
        );
        String bigBody = new String(new char[200]).replace('\0', 'a');
        File bombZip = writeTempFile("bomb.zip", makeZip(Collections.singletonMap("index.html", bigBody)));
        try {
            VibeOtaZip.extractSafe(bombZip, new File(tempDir, "out-bomb"), tinyCfg);
            fail("Expected SecurityException for size cap");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("cap"));
        }
    }

    @Test
    public void fullSilentNextLaunchLifecycleOverLoopbackHttp() throws Exception {
        Map<String, String> v85Files = new LinkedHashMap<>();
        v85Files.put("index.html", "<!doctype html><title>v0.1.85</title>");
        v85Files.put("assets/index-abc.js", "/* clang-format off */\nconsole.log('0.1.85');");
        byte[] v85Zip = makeZip(v85Files);
        String v85Sha = VibeOtaCrypto.sha256Hex(v85Zip);

        Map<String, byte[]> routes = new LinkedHashMap<>();
        ServerSocket server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        int port = server.getLocalPort();
        String baseUrl = "http://127.0.0.1:" + port;
        String manifestJson = signManifestJson(
            "dev.kesoku.app", "0.1.85", 1, baseUrl + "/kesoku-web-0.1.85.zip", v85Sha, v85Zip.length
        );
        routes.put("/ota-manifest.json", manifestJson.getBytes(StandardCharsets.UTF_8));
        routes.put("/kesoku-web-0.1.85.zip", v85Zip);

        Thread serverThread = new Thread(() -> {
            while (!server.isClosed()) {
                try (Socket sock = server.accept()) {
                    BufferedReader br = new BufferedReader(
                        new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8)
                    );
                    String reqLine = br.readLine();
                    if (reqLine == null) continue;
                    String line;
                    while ((line = br.readLine()) != null && !line.isEmpty()) {
                        // drain request headers
                    }
                    String[] parts = reqLine.split(" ");
                    String reqPath = parts.length >= 2 ? parts[1] : "/";
                    byte[] body = routes.get(reqPath);
                    OutputStream out = sock.getOutputStream();
                    if (body == null) {
                        out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .getBytes(StandardCharsets.US_ASCII));
                    } else {
                        String hdr = "HTTP/1.1 200 OK\r\nContent-Length: " + body.length
                            + "\r\nConnection: close\r\n\r\n";
                        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
                        out.write(body);
                    }
                    out.flush();
                } catch (IOException ignored) {
                    if (server.isClosed()) break;
                }
            }
        });
        serverThread.setDaemon(true);
        serverThread.start();

        try {
            VibeOtaConfig cfg = makeConfig("0.1.84", 1, baseUrl + "/ota-manifest.json", true);
            VibeOtaManager launch1 = new VibeOtaManager(cfg, new VibeOtaHttp.UrlConnectionClient(), null);

            // Launch 1: boots bundled 0.1.84, syncs silently, stages 0.1.85 for next launch.
            VibeOtaManager.LaunchDecision d1 = launch1.prepareLaunch();
            assertFalse(d1.isOtaActive());
            assertEquals("0.1.84", d1.activeVersion);
            assertFalse(d1.needsConfirmation);

            VibeOtaManager.SyncResult sync1 = launch1.sync();
            assertEquals("staged", sync1.status);
            assertEquals("0.1.84", sync1.activeVersion); // still running 0.1.84 silently!
            assertEquals("0.1.85", sync1.pendingVersion);

            // Repeat sync sees already_staged without re-downloading.
            VibeOtaManager.SyncResult sync2 = launch1.sync();
            assertEquals("already_staged", sync2.status);

            // Launch 2: promotes 0.1.85 silently and requires confirmation.
            VibeOtaManager launch2 = new VibeOtaManager(cfg, new VibeOtaHttp.UrlConnectionClient(), null);
            VibeOtaManager.LaunchDecision d2 = launch2.prepareLaunch();
            assertTrue(d2.isOtaActive());
            assertEquals("0.1.85", d2.activeVersion);
            assertTrue(d2.needsConfirmation);
            assertTrue(new File(d2.otaDirectory, "index.html").isFile());
            assertTrue(new File(d2.otaDirectory, "assets/index-abc.js").isFile());

            VibeOtaManager.Status readyStatus = launch2.notifyAppReady();
            assertEquals("0.1.85", readyStatus.activeVersion);
            assertTrue(readyStatus.isOtaActive);
            assertNull(readyStatus.pendingVersion);

            // Launch 3: confirmed OTA boots with needsConfirmation == false.
            VibeOtaManager launch3 = new VibeOtaManager(cfg, new VibeOtaHttp.UrlConnectionClient(), null);
            VibeOtaManager.LaunchDecision d3 = launch3.prepareLaunch();
            assertTrue(d3.isOtaActive());
            assertEquals("0.1.85", d3.activeVersion);
            assertFalse(d3.needsConfirmation);

            // Launch 4: user upgrades native APK to 0.1.86 -> older OTA 0.1.85 is automatically superseded!
            VibeOtaConfig upgradedCfg = makeConfig("0.1.86", 2, baseUrl + "/ota-manifest.json", true);
            VibeOtaManager launch4 = new VibeOtaManager(upgradedCfg, new VibeOtaHttp.UrlConnectionClient(), null);
            VibeOtaManager.LaunchDecision d4 = launch4.prepareLaunch();
            assertFalse(d4.isOtaActive());
            assertEquals("0.1.86", d4.activeVersion);
            assertFalse(new File(cfg.otaRootDir, "bundles/0.1.85").exists());
        } finally {
            server.close();
        }
    }

    @Test
    public void watchdogRollbackAndCrashLoopRollbackBlockBadVersion() throws Exception {
        byte[] v85Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.85-good</html>"));
        byte[] v86Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.86-broken</html>"));
        String v85Sha = VibeOtaCrypto.sha256Hex(v85Zip);
        String v86Sha = VibeOtaCrypto.sha256Hex(v86Zip);

        final String[] currentManifest = new String[1];
        final byte[][] currentZip = new byte[1][];

        VibeOtaHttp mockHttp = new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return currentManifest[0];
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes)
                throws IOException {
                try (FileOutputStream out = new FileOutputStream(targetFile)) {
                    out.write(currentZip[0]);
                }
                return currentZip[0].length;
            }
        };

        VibeOtaConfig cfg = makeConfig("0.1.84", 1, "https://github.com/codescv/kesoku-app/releases/download/ota-latest/ota-manifest.json", false);

        // Stage & confirm 0.1.85 first.
        currentManifest[0] = signManifestJson("dev.kesoku.app", "0.1.85", 1, "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.1.85.zip", v85Sha, v85Zip.length);
        currentZip[0] = v85Zip;
        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.1.85", m2.prepareLaunch().activeVersion);
        m2.notifyAppReady();

        // Stage broken 0.1.86.
        currentManifest[0] = signManifestJson("dev.kesoku.app", "0.1.86", 1, "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.1.86.zip", v86Sha, v86Zip.length);
        currentZip[0] = v86Zip;
        assertEquals("staged", m2.sync().status);

        // Launch 0.1.86, do NOT call notifyAppReady -> watchdog triggers rollback to 0.1.85!
        VibeOtaManager m3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision d3 = m3.prepareLaunch();
        assertEquals("0.1.86", d3.activeVersion);
        assertTrue(d3.needsConfirmation);

        VibeOtaManager.RollbackResult rb = m3.rollbackUnconfirmedLaunch("watchdog-timeout");
        assertTrue(rb.rolledBack);
        assertEquals("0.1.86", rb.failedVersion);
        assertEquals("0.1.85", rb.targetVersion);
        assertNotNull(rb.targetDirectory);
        assertTrue(rb.needsConfirmation);
        assertFalse(new File(cfg.otaRootDir, "bundles/0.1.86").exists());
        // Confirm fallback 0.1.85 booted cleanly before continuing.
        m3.notifyAppReady();

        // Subsequent sync must refuse blocked 0.1.86.
        assertEquals("blocked_version", m3.sync().status);

        // Now test crash-loop rollback on 2 consecutive unconfirmed launches (without watchdog firing).
        byte[] v87Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.87-crash</html>"));
        currentManifest[0] = signManifestJson("dev.kesoku.app", "0.1.87", 1, "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.1.87.zip", VibeOtaCrypto.sha256Hex(v87Zip), v87Zip.length);
        currentZip[0] = v87Zip;
        assertEquals("staged", m3.sync().status);

        // Boot #1 of 0.1.87 crashes before notifyAppReady.
        VibeOtaManager crash1 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.1.87", crash1.prepareLaunch().activeVersion);
        // Boot #2 of 0.1.87 still tries once more (attempts -> 2) and crashes before notifyAppReady.
        VibeOtaManager crash2 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.1.87", crash2.prepareLaunch().activeVersion);
        // Boot #3 detects attempts >= 2 and rolls back to 0.1.85 (guarded with needsConfirmation=true).
        VibeOtaManager crash3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision recovered = crash3.prepareLaunch();
        assertEquals("0.1.87", recovered.rolledBackFromVersion);
        assertEquals("0.1.85", recovered.activeVersion);
        assertTrue(recovered.needsConfirmation);
        assertEquals("blocked_version", crash3.sync().status);

        // If fallback 0.1.85 ALSO fails watchdog, it falls all the way back to immutable bundled 0.1.84.
        VibeOtaManager.RollbackResult toBundled = crash3.rollbackUnconfirmedLaunch("fallback-timeout");
        assertTrue(toBundled.rolledBack);
        assertEquals("0.1.85", toBundled.failedVersion);
        assertEquals("0.1.84", toBundled.targetVersion);
        assertNull(toBundled.targetDirectory);
        assertFalse(toBundled.needsConfirmation);
    }

    @Test
    public void preventsStagedDowngradeDeepJsonCrashAndUnsafeUrlFeatures() throws Exception {
        // 1. Deeply nested JSON must throw IllegalArgumentException (not StackOverflowError).
        StringBuilder deep = new StringBuilder();
        for (int i = 0; i < 200; i++) deep.append("{\"a\":");
        deep.append("1");
        for (int i = 0; i < 200; i++) deep.append("}");
        try {
            VibeOtaJson.parseObject(deep.toString());
            fail("Expected IllegalArgumentException for deeply nested JSON");
        } catch (IllegalArgumentException expected) {
            assertTrue(expected.getMessage().contains("nesting"));
        }

        // 2. Empty allowedBundleHosts fails closed; userinfo & non-443 port rejected.
        VibeOtaConfig emptyHosts = new VibeOtaConfig(
            "dev.kesoku.app", "0.1.84", 1,
            "https://github.com/test/ota-manifest.json", pubKeySpkiB64,
            Collections.emptyList(), new File(tempDir, "empty-hosts")
        );
        try {
            VibeOtaManifest.validateUrl("https://github.com/bundle.zip", emptyHosts);
            fail("Expected fail-closed rejection on empty allowedBundleHosts");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("host"));
        }

        VibeOtaConfig cfg = makeConfig("0.1.84", 1, "https://github.com/codescv/kesoku-app/releases/download/ota-latest/ota-manifest.json", false);
        for (String badUrl : Arrays.asList(
            "https://user:pass@github.com/bundle.zip",
            "https://github.com:8443/bundle.zip",
            " https://github.com/bundle.zip"
        )) {
            try {
                VibeOtaManifest.validateUrl(badUrl, cfg);
                fail("Expected SecurityException for " + badUrl);
            } catch (SecurityException expected) {
                // expected
            }
        }

        // 3. Staged 0.1.86 cannot be downgraded to validly signed 0.1.85.
        byte[] v86 = makeZip(Collections.singletonMap("index.html", "<html>0.1.86</html>"));
        byte[] v85 = makeZip(Collections.singletonMap("index.html", "<html>0.1.85</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return manifestHolder[0];
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes)
                throws IOException {
                try (FileOutputStream out = new FileOutputStream(targetFile)) {
                    out.write(zipHolder[0]);
                }
                return zipHolder[0].length;
            }
        };

        VibeOtaManager mgr = new VibeOtaManager(cfg, mockHttp, null);
        mgr.prepareLaunch();
        manifestHolder[0] = signManifestJson("dev.kesoku.app", "0.1.86", 1, "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.1.86.zip", VibeOtaCrypto.sha256Hex(v86), v86.length);
        zipHolder[0] = v86;
        assertEquals("staged", mgr.sync().status);
        assertEquals("0.1.86", mgr.getStatus().pendingVersion);

        manifestHolder[0] = signManifestJson("dev.kesoku.app", "0.1.85", 1, "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.1.85.zip", VibeOtaCrypto.sha256Hex(v85), v85.length);
        zipHolder[0] = v85;
        assertEquals("up_to_date", mgr.sync().status);
        assertEquals("0.1.86", mgr.getStatus().pendingVersion);
    }

    @Test
    public void minNativeBridgeVersionBlocksIncompatibleOta() throws Exception {
        byte[] zip = makeZip(Collections.singletonMap("index.html", "<html>v2</html>"));
        String manifest = signManifestJson(
            "dev.kesoku.app",
            "0.2.0",
            2,
            "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.2.0.zip",
            VibeOtaCrypto.sha256Hex(zip),
            zip.length
        );
        VibeOtaHttp mockHttp = new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return manifest;
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes) {
                throw new AssertionError("Should not download incompatible bridge bundle");
            }
        };
        VibeOtaConfig cfg = makeConfig("0.1.84", 1, "https://github.com/codescv/kesoku-app/releases/download/ota-latest/ota-manifest.json", false);
        VibeOtaManager mgr = new VibeOtaManager(cfg, mockHttp, null);
        mgr.prepareLaunch();
        VibeOtaManager.SyncResult res = mgr.sync();
        assertEquals("incompatible_bridge", res.status);
        assertEquals(Integer.valueOf(2), res.minNativeBridgeVersion);
        assertNull(res.pendingVersion);
    }

    @Test
    public void currentLaunchDecisionDoesNotBumpCountersOrPromotePending() throws Exception {
        byte[] v86Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.86</html>"));
        byte[] v87Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.87</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig(
            "0.1.85",
            1,
            "https://github.com/codescv/kesoku-app/releases/download/ota-latest/ota-manifest.json",
            false
        );

        // Stage 0.1.86 on initial bundled launch.
        manifestHolder[0] = signManifestJson(
            "dev.kesoku.app",
            "0.1.86",
            1,
            "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.1.86.zip",
            VibeOtaCrypto.sha256Hex(v86Zip),
            v86Zip.length
        );
        zipHolder[0] = v86Zip;
        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        // Cold launch promotes 0.1.86 as unconfirmed (bootAttempts == 1).
        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision initial = m2.prepareLaunch();
        assertTrue(initial.isOtaActive());
        assertEquals("0.1.86", initial.activeVersion);
        assertTrue(initial.needsConfirmation);

        // Stage newer 0.1.87 while 0.1.86 is running unconfirmed.
        manifestHolder[0] = signManifestJson(
            "dev.kesoku.app",
            "0.1.87",
            1,
            "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.1.87.zip",
            VibeOtaCrypto.sha256Hex(v87Zip),
            v87Zip.length
        );
        zipHolder[0] = v87Zip;
        assertEquals("staged", m2.sync().status);

        // Repeated same-process currentLaunchDecision() calls (e.g. Activity recreations) must keep
        // returning 0.1.86 without incrementing unconfirmedBootAttempts or promoting 0.1.87.
        for (int i = 0; i < 3; i++) {
            VibeOtaManager.LaunchDecision live = m2.currentLaunchDecision();
            assertTrue(live.isOtaActive());
            assertEquals("0.1.85", live.bundledVersion);
            assertEquals("0.1.86", live.activeVersion);
            assertEquals(initial.otaDirectory, live.otaDirectory);
            assertTrue(live.needsConfirmation);
            assertNull(live.rolledBackFromVersion);
        }
        assertEquals("0.1.87", m2.getStatus().pendingVersion);
        VibeOtaState persisted = VibeOtaState.load(new File(cfg.otaRootDir, "ota-state.json"));
        assertEquals(1, persisted.unconfirmedBootAttempts);
        assertEquals("0.1.87", persisted.pendingVersion);

        // Next cold launch sees attempt 2 (still boots 0.1.86, proving counters were not bumped).
        VibeOtaManager m3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision nextCold = m3.prepareLaunch();
        assertEquals("0.1.86", nextCold.activeVersion);
        assertTrue(nextCold.needsConfirmation);
        assertNull(nextCold.rolledBackFromVersion);
    }

    @Test
    public void currentLaunchDecisionAfterRollbackToBundledNeverReturnsDeletedDir() throws Exception {
        byte[] v86Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.86-bad</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig(
            "0.1.85",
            1,
            "https://github.com/codescv/kesoku-app/releases/download/ota-latest/ota-manifest.json",
            false
        );

        manifestHolder[0] = signManifestJson(
            "dev.kesoku.app",
            "0.1.86",
            1,
            "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.1.86.zip",
            VibeOtaCrypto.sha256Hex(v86Zip),
            v86Zip.length
        );
        zipHolder[0] = v86Zip;

        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision launched = m2.prepareLaunch();
        assertEquals("0.1.86", launched.activeVersion);
        assertNotNull(launched.otaDirectory);
        assertTrue(launched.otaDirectory.isDirectory());
        assertTrue(launched.needsConfirmation);

        // Watchdog rolls back to bundled and GC deletes bundles/0.1.86.
        VibeOtaManager.RollbackResult rb = m2.rollbackUnconfirmedLaunch("watchdog-timeout");
        assertTrue(rb.rolledBack);
        assertEquals("0.1.86", rb.failedVersion);
        assertEquals("0.1.85", rb.targetVersion);
        assertNull(rb.targetDirectory);
        assertFalse(rb.needsConfirmation);
        assertFalse(launched.otaDirectory.exists());

        // Same-process Activity recreate must receive bundled assets, never deleted bundles/0.1.86.
        VibeOtaManager.LaunchDecision afterRollback = m2.currentLaunchDecision();
        assertNull(afterRollback.otaDirectory);
        assertFalse(afterRollback.isOtaActive());
        assertEquals("0.1.85", afterRollback.bundledVersion);
        assertEquals("0.1.85", afterRollback.activeVersion);
        assertFalse(afterRollback.needsConfirmation);
        assertEquals("0.1.86", afterRollback.rolledBackFromVersion);
    }

    @Test
    public void currentLaunchDecisionTracksFallbackOtaConfirmationAndResetToBundled() throws Exception {
        byte[] v86Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.86-good</html>"));
        byte[] v87Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.87-bad</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig(
            "0.1.85",
            1,
            "https://github.com/codescv/kesoku-app/releases/download/ota-latest/ota-manifest.json",
            false
        );

        // Stage and confirm 0.1.86 first.
        manifestHolder[0] = signManifestJson(
            "dev.kesoku.app",
            "0.1.86",
            1,
            "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.1.86.zip",
            VibeOtaCrypto.sha256Hex(v86Zip),
            v86Zip.length
        );
        zipHolder[0] = v86Zip;
        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.1.86", m2.prepareLaunch().activeVersion);
        m2.notifyAppReady();

        // Stage broken 0.1.87 and launch it unconfirmed.
        manifestHolder[0] = signManifestJson(
            "dev.kesoku.app",
            "0.1.87",
            1,
            "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.1.87.zip",
            VibeOtaCrypto.sha256Hex(v87Zip),
            v87Zip.length
        );
        zipHolder[0] = v87Zip;
        assertEquals("staged", m2.sync().status);

        VibeOtaManager m3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision badLaunch = m3.prepareLaunch();
        assertEquals("0.1.87", badLaunch.activeVersion);
        assertTrue(badLaunch.needsConfirmation);

        // Rollback from bad 0.1.87 to previous OTA 0.1.86 (unconfirmed).
        VibeOtaManager.RollbackResult rb = m3.rollbackUnconfirmedLaunch("watchdog-timeout");
        assertTrue(rb.rolledBack);
        assertEquals("0.1.86", rb.targetVersion);
        assertTrue(rb.needsConfirmation);
        assertFalse(badLaunch.otaDirectory.exists());

        File dir86 = new File(cfg.otaRootDir, "bundles/0.1.86");
        VibeOtaManager.LaunchDecision onFallback = m3.currentLaunchDecision();
        assertTrue(onFallback.isOtaActive());
        assertEquals("0.1.86", onFallback.activeVersion);
        assertEquals(dir86, onFallback.otaDirectory);
        assertTrue(onFallback.otaDirectory.isDirectory());
        assertTrue(onFallback.needsConfirmation);
        assertEquals("0.1.87", onFallback.rolledBackFromVersion);

        // After notifyAppReady(), needsConfirmation flips to false so recreate will not re-arm watchdog.
        m3.notifyAppReady();
        VibeOtaManager.LaunchDecision confirmed = m3.currentLaunchDecision();
        assertTrue(confirmed.isOtaActive());
        assertEquals("0.1.86", confirmed.activeVersion);
        assertEquals(dir86, confirmed.otaDirectory);
        assertFalse(confirmed.needsConfirmation);

        // resetToBundled() keeps runningOtaDir on disk for this session while next launch uses bundled.
        m3.resetToBundled();
        assertTrue(dir86.isDirectory());
        VibeOtaManager.LaunchDecision afterReset = m3.currentLaunchDecision();
        assertTrue(afterReset.isOtaActive());
        assertEquals("0.1.86", afterReset.activeVersion);
        assertEquals(dir86, afterReset.otaDirectory);
        assertFalse(afterReset.needsConfirmation);

        VibeOtaManager m4 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision nextLaunch = m4.prepareLaunch();
        assertFalse(nextLaunch.isOtaActive());
        assertEquals("0.1.85", nextLaunch.activeVersion);
        assertNull(nextLaunch.otaDirectory);
    }

    @Test
    public void currentLaunchDecisionFallsBackToBundledWhenRunningDirMissingOnDisk() throws Exception {
        byte[] v86Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.86</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig(
            "0.1.85",
            1,
            "https://github.com/codescv/kesoku-app/releases/download/ota-latest/ota-manifest.json",
            false
        );

        manifestHolder[0] = signManifestJson(
            "dev.kesoku.app",
            "0.1.86",
            1,
            "https://github.com/codescv/kesoku-app/releases/download/ota-latest/kesoku-web-0.1.86.zip",
            VibeOtaCrypto.sha256Hex(v86Zip),
            v86Zip.length
        );
        zipHolder[0] = v86Zip;

        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision launched = m2.prepareLaunch();
        assertEquals("0.1.86", launched.activeVersion);
        assertNotNull(launched.otaDirectory);
        assertTrue(launched.otaDirectory.isDirectory());

        // Simulate external deletion of the running OTA bundle directory.
        VibeOtaManager.deleteRecursively(launched.otaDirectory);
        assertFalse(launched.otaDirectory.exists());

        VibeOtaManager.LaunchDecision fallback = m2.currentLaunchDecision();
        assertNull(fallback.otaDirectory);
        assertFalse(fallback.isOtaActive());
        assertEquals("0.1.85", fallback.bundledVersion);
        assertEquals("0.1.85", fallback.activeVersion);
        assertFalse(fallback.needsConfirmation);
        assertFalse(m2.getStatus().isOtaActive);
        assertEquals("0.1.85", m2.getStatus().activeVersion);
    }

    private static VibeOtaHttp makeMockHttp(String[] manifestHolder, byte[][] zipHolder) {
        return new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return manifestHolder[0];
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes)
                throws IOException {
                try (FileOutputStream out = new FileOutputStream(targetFile)) {
                    out.write(zipHolder[0]);
                }
                return zipHolder[0].length;
            }
        };
    }

    private VibeOtaConfig makeConfig(String bundledVersion, int bridgeVersion, String manifestUrl, boolean loopback) {
        return new VibeOtaConfig(
            "dev.kesoku.app",
            bundledVersion,
            bridgeVersion,
            manifestUrl,
            pubKeySpkiB64,
            Arrays.asList("github.com", "objects.githubusercontent.com"),
            new File(tempDir, "ota"),
            VibeOtaConfig.DEFAULT_MAX_BUNDLE_BYTES,
            VibeOtaConfig.DEFAULT_MAX_UNCOMPRESSED_BYTES,
            VibeOtaConfig.DEFAULT_MAX_ENTRY_BYTES,
            VibeOtaConfig.DEFAULT_MAX_ENTRY_COUNT,
            VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS,
            loopback
        );
    }

    private String signManifestJson(
        String appId,
        String webVersion,
        int minBridge,
        String bundleUrl,
        String sha256,
        long sizeBytes
    ) throws Exception {
        String publishedAt = "2026-12-24T09:00:00Z";
        byte[] payload = VibeOtaCrypto.canonicalSigningPayload(
            appId, webVersion, minBridge, bundleUrl, sha256, sizeBytes, publishedAt
        );
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(keyPair.getPrivate());
        signer.update(payload);
        String sigB64 = Base64.getEncoder().encodeToString(signer.sign());

        Map<String, Object> obj = new LinkedHashMap<>();
        obj.put("schema", 1);
        obj.put("appId", appId);
        obj.put("webVersion", webVersion);
        obj.put("minNativeBridgeVersion", minBridge);
        obj.put("bundleUrl", bundleUrl);
        obj.put("sha256", sha256);
        obj.put("sizeBytes", sizeBytes);
        obj.put("publishedAt", publishedAt);
        obj.put("signature", sigB64);
        return VibeOtaJson.stringifyObject(obj);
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

    private File writeTempFile(String name, byte[] bytes) throws IOException {
        File f = new File(tempDir, name);
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(bytes);
        }
        return f;
    }
}
