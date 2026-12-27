package dev.kesoku.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Comprehensive pure-JVM regression tests for {@link KesokuFileAccessGuard}:
 * <ul>
 *   <li>Blocks {@code /_capacitor_content_} unconditionally (neutralizing both
 *       {@code dev.kesoku.app.fileprovider} and transitive {@code ioncamera-android}'s
 *       {@code dev.kesoku.app.camera.provider}).</li>
 *   <li>Blocks {@code ..}, {@code \}, NUL, CR/LF across raw, decoded, and double-encoded paths
 *       (closing VibeOTA {@code BASE_PATH + url.getPath()} {@code %2e%2e} escapes) as well as
 *       {@code native-bridge.js} and symlinks inside {@code activeOtaDir}.</li>
 *   <li>Enforces the strict 3-root {@code /_capacitor_file_} camera/gallery allowlist:
 *       allows direct top-level {@code cacheDir/*.jpg} + {@code .dat},
 *       {@code externalFilesDir/Pictures/*.jpg}, {@code externalCacheDir/*.png},
 *       {@code /storage/emulated/0/DCIM/a.jpg}, and Photo Picker FUSE
 *       {@code /sdcard/.transforms/synthetic/picker/.../img.jpg} (preserving OS mount symlinks),
 *       while unconditionally denying {@code filesDir} (incl. {@code vibe_ota}),
 *       {@code shared_prefs}, {@code databases}, {@code app_webview}, {@code cacheDir/feedback},
 *       {@code cacheDir/updates}, {@code cacheDir/WebView}, {@code Android/data/...},
 *       {@code Android/obb/...}, system paths, hidden cache files, and symlinks inside app-private
 *       directories.</li>
 * </ul>
 */
public class KesokuFileAccessGuardTest {
    private static final String PKG = "dev.kesoku.app";

    @Rule
    public final TemporaryFolder tmp = new TemporaryFolder();

    private File dataDir;
    private File filesDir;
    private File vibeOtaDir;
    private File activeOtaDir;
    private File otaAssetsDir;
    private File cacheDir;
    private File feedbackDir;
    private File updatesDir;
    private File webViewCacheDir;
    private File sharedPrefsDir;
    private File databasesDir;
    private File appWebViewDir;

    private File extStorageReal;
    private Path sdcardMountLink;
    private File extAppFilesDir;
    private File extPicturesDir;
    private File extCacheDir;
    private File otherAppExtDataDir;
    private File otherAppObbDir;
    private File dcimDir;
    private File pickerDir;

    private KesokuFileAccessGuard.StorageRoots roots;

    @Before
    public void setUp() throws IOException {
        File userRoot = tmp.newFolder("data_user_0");
        dataDir = new File(userRoot, PKG);
        filesDir = new File(dataDir, "files");
        vibeOtaDir = new File(filesDir, "vibe_ota");
        activeOtaDir = new File(vibeOtaDir, "bundles/0.1.92");
        otaAssetsDir = new File(activeOtaDir, "assets");
        cacheDir = new File(dataDir, "cache");
        feedbackDir = new File(cacheDir, "feedback");
        updatesDir = new File(cacheDir, "updates");
        webViewCacheDir = new File(cacheDir, "WebView");
        sharedPrefsDir = new File(dataDir, "shared_prefs");
        databasesDir = new File(dataDir, "databases");
        appWebViewDir = new File(dataDir, "app_webview");

        assertTrue(otaAssetsDir.mkdirs());
        assertTrue(feedbackDir.mkdirs());
        assertTrue(updatesDir.mkdirs());
        assertTrue(webViewCacheDir.mkdirs());
        assertTrue(sharedPrefsDir.mkdirs());
        assertTrue(databasesDir.mkdirs());
        assertTrue(appWebViewDir.mkdirs());

        extStorageReal = tmp.newFolder("storage_emulated_0");
        sdcardMountLink = tmp.getRoot().toPath().resolve("sdcard");
        Files.createSymbolicLink(sdcardMountLink, extStorageReal.toPath());

        extAppFilesDir = new File(extStorageReal, "Android/data/" + PKG + "/files");
        extPicturesDir = new File(extAppFilesDir, "Pictures");
        extCacheDir = new File(extStorageReal, "Android/data/" + PKG + "/cache");
        otherAppExtDataDir = new File(extStorageReal, "Android/data/com.other.app/files");
        otherAppObbDir = new File(extStorageReal, "Android/obb/com.other.game");
        dcimDir = new File(extStorageReal, "DCIM/Camera");
        pickerDir = new File(
            extStorageReal,
            ".transforms/synthetic/picker/0/com.android.providers.media.photopicker/media"
        );

        assertTrue(extPicturesDir.mkdirs());
        assertTrue(extCacheDir.mkdirs());
        assertTrue(otherAppExtDataDir.mkdirs());
        assertTrue(otherAppObbDir.mkdirs());
        assertTrue(dcimDir.mkdirs());
        assertTrue(pickerDir.mkdirs());

        roots = new KesokuFileAccessGuard.StorageRoots(
            dataDir,
            filesDir,
            cacheDir,
            extAppFilesDir,
            extPicturesDir,
            extCacheDir,
            extStorageReal,
            activeOtaDir
        );
    }

    private static File writeFile(File file, String content) throws IOException {
        File parent = file.getParentFile();
        if (parent != null && !parent.exists()) {
            assertTrue(parent.mkdirs());
        }
        Files.write(file.toPath(), content.getBytes(StandardCharsets.UTF_8));
        return file;
    }

    @Test
    public void rejectsAllCapacitorContentRequestsUnconditionally() {
        String[] contentPaths = new String[] {
            "/_capacitor_content_/dev.kesoku.app.fileprovider/apk_updates/kesoku.apk",
            "/_capacitor_content_/dev.kesoku.app.fileprovider/feedback_attachments/log.txt",
            "/_capacitor_content_/dev.kesoku.app.camera.provider/files/vibe_ota/ota-state.json",
            "/_capacitor_content_/dev.kesoku.app.camera.provider/cache/updates/kesoku.apk",
            "/_capacitor_content_/0@dev.kesoku.app.camera.provider/files/vibe_ota/ota-state.json",
            "/_capacitor_content_/com.android.externalstorage.documents/document/primary:DCIM/a.jpg",
            "/_capacitor_content_/media/external/images/media/123",
            "/%5fcapacitor_content_/dev.kesoku.app.camera.provider/files/vibe_ota/ota-state.json",
            "/_CAPACITOR_CONTENT_/dev.kesoku.app.camera.provider/files/vibe_ota/ota-state.json",
            "/prefix/_capacitor_content_/media/1",
        };
        for (String p : contentPaths) {
            assertFalse(
                "All /_capacitor_content_ requests must be rejected: " + p,
                KesokuFileAccessGuard.isAllowedWebViewLocalPath(p, p, roots)
            );
        }
    }

    @Test
    public void blocksOtaTraversalBackslashNulNativeBridgeAndOtaSymlinks() throws IOException {
        File otaIndex = writeFile(new File(activeOtaDir, "index.html"), "<html>ota</html>");
        File otaAsset = writeFile(new File(otaAssetsDir, "app-123.js"), "console.log(1);");
        File otaState = writeFile(new File(vibeOtaDir, "ota-state.json"), "{\"schema\":1}");
        Path otaEscapeLink = otaAssetsDir.toPath().resolve("leak.json");
        Files.createSymbolicLink(otaEscapeLink, otaState.toPath());
        Path otaInternalLink = otaAssetsDir.toPath().resolve("alias.html");
        Files.createSymbolicLink(otaInternalLink, otaIndex.toPath());

        // Normal local app routes & OTA assets remain allowed.
        assertTrue(KesokuFileAccessGuard.isAllowedWebViewLocalPath("", "", roots));
        assertTrue(KesokuFileAccessGuard.isAllowedWebViewLocalPath("/", "/", roots));
        assertTrue(KesokuFileAccessGuard.isAllowedWebViewLocalPath("/index.html", "/index.html", roots));
        assertTrue(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/" + otaAsset.getName(), "/assets/" + otaAsset.getName(), roots
        ));
        // SPA client-side route without file extension works cleanly.
        assertTrue(KesokuFileAccessGuard.isAllowedWebViewLocalPath("/session/abc123", "/session/abc123", roots));

        // Traversal across raw, decoded, and double-encoded paths.
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/%2e%2e/%2e%2e/ota-state.json", "/../../ota-state.json", roots
        ));
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/%252e%252e/ota-state.json", "/%2e%2e/ota-state.json", roots
        ));
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/..%2f..%2fota-state.json", "/assets/../../ota-state.json", roots
        ));
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/a%5cb.js", "/assets/a\\b.js", roots
        ));
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/a%255cb.js", "/assets/a%5cb.js", roots
        ));
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/a%00.js", "/assets/a\0.js", roots
        ));
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/a%0d%0a.js", "/assets/a\r\n.js", roots
        ));

        // Symlink inside activeOtaDir (escaping or internal) is blocked.
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/leak.json", "/assets/leak.json", roots
        ));
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/alias.html", "/assets/alias.html", roots
        ));

        // native-bridge.js blocked by basename across case & encoding variants.
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/native-bridge.js", "/native-bridge.js", roots
        ));
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/Native-Bridge.JS", "/assets/Native-Bridge.JS", roots
        ));
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/%6eative-bridge.js", "/native-bridge.js", roots
        ));
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(
            "/native-bridge.js/", "/native-bridge.js/", roots
        ));
    }

    @Test
    public void capacitorFileAllowsCameraAndGallerySafeRootsIncludingOsMountSymlinks() throws IOException {
        // Root 1: direct top-level cacheDir image files + .dat fallback.
        File cacheJpg = writeFile(new File(cacheDir, "IMG_20261226_120000.jpg"), "jpg");
        File cachePng = writeFile(new File(cacheDir, "edit_1234.PNG"), "png");
        File cacheWebp = writeFile(new File(cacheDir, "shot.webp"), "webp");
        File cacheHeic = writeFile(new File(cacheDir, "shot.heic"), "heic");
        File cacheAvif = writeFile(new File(cacheDir, "shot.avif"), "avif");
        File cacheBmp = writeFile(new File(cacheDir, "shot.bmp"), "bmp");
        File cacheDat = writeFile(new File(cacheDir, "550e8400-e29b-41d4-a716-446655440000.dat"), "raw");

        // Root 2: externalFilesDir(DIRECTORY_PICTURES) and externalCacheDir image files.
        File extPicJpg = writeFile(new File(extPicturesDir, "JPEG_20261226_120000_123.jpg"), "jpg");
        File extPicNested = writeFile(new File(extPicturesDir, "sub/crop.heif"), "heif");
        File extCachePng = writeFile(new File(extCacheDir, "thumb.png"), "png");

        // Root 3: externalStorageDir direct gallery & Android 13+ Photo Picker FUSE via /sdcard symlink.
        File dcimPhoto = writeFile(new File(dcimDir, "a.jpg"), "jpg");
        File unicodePhoto = writeFile(new File(dcimDir, "My Photo 日本.jpeg"), "jpeg");
        File pickerPhoto = writeFile(new File(pickerDir, "1000000123.jpg"), "jpg");
        File whatsappPhoto = writeFile(
            new File(extStorageReal, "Android/media/com.whatsapp/Media/IMG-01.gif"),
            "gif"
        );

        File[] allowedFiles = new File[] {
            cacheJpg,
            cachePng,
            cacheWebp,
            cacheHeic,
            cacheAvif,
            cacheBmp,
            cacheDat,
            extPicJpg,
            extPicNested,
            extCachePng,
            dcimPhoto,
            unicodePhoto,
            pickerPhoto,
            whatsappPhoto,
        };
        for (File f : allowedFiles) {
            String path = "/_capacitor_file_" + f.getAbsolutePath();
            assertTrue("Expected allowed: " + path,
                KesokuFileAccessGuard.isAllowedWebViewLocalPath(path, path, roots));
        }

        // Percent-encoded space + CJK gallery path.
        String encodedUnicode =
            "/_capacitor_file_" + dcimDir.getAbsolutePath() + "/My%20Photo%20%E6%97%A5%E6%9C%AC.jpeg";
        String decodedUnicode = "/_capacitor_file_" + unicodePhoto.getAbsolutePath();
        assertTrue(KesokuFileAccessGuard.isAllowedWebViewLocalPath(encodedUnicode, decodedUnicode, roots));

        // Access through OS mount symlink (/sdcard -> /storage/emulated/0) must stay allowed!
        String sdcardDcim =
            "/_capacitor_file_" + sdcardMountLink.resolve("DCIM/Camera/a.jpg").toString();
        assertTrue("OS mount symlink /sdcard -> /storage/emulated/0 must work for DCIM",
            KesokuFileAccessGuard.isAllowedWebViewLocalPath(sdcardDcim, sdcardDcim, roots));

        String sdcardPicker =
            "/_capacitor_file_"
                + sdcardMountLink.resolve(
                    ".transforms/synthetic/picker/0/com.android.providers.media.photopicker/media/1000000123.jpg"
                ).toString();
        assertTrue("OS mount symlink /sdcard must work for Android 13+ Photo Picker FUSE paths",
            KesokuFileAccessGuard.isAllowedWebViewLocalPath(sdcardPicker, sdcardPicker, roots));

        String sdcardExtPictures =
            "/_capacitor_file_"
                + sdcardMountLink.resolve(
                    "Android/data/" + PKG + "/files/Pictures/JPEG_20261226_120000_123.jpg"
                ).toString();
        assertTrue("OS mount symlink /sdcard must work for externalFilesDir/Pictures",
            KesokuFileAccessGuard.isAllowedWebViewLocalPath(sdcardExtPictures, sdcardExtPictures, roots));
    }

    @Test
    public void capacitorFileUnconditionallyDeniesPrivateDirsSubdirsAndroidDataObbAndWrongExtensions()
        throws IOException {
        File otaState = writeFile(new File(vibeOtaDir, "ota-state.json"), "{}");
        File otaImage = writeFile(new File(activeOtaDir, "icon.png"), "png");
        File filesRootImg = writeFile(new File(filesDir, "avatar.jpg"), "jpg");
        File securePrefs = writeFile(new File(sharedPrefsDir, "kesoku_secure_store.xml"), "<map/>");
        File prefsDisguisedImg = writeFile(new File(sharedPrefsDir, "fake.jpg"), "jpg");
        File dbFile = writeFile(new File(databasesDir, "app.db"), "sqlite");
        File webViewCookies = writeFile(new File(appWebViewDir, "Default/Cookies"), "cookies");
        File feedbackScreenshot = writeFile(new File(feedbackDir, "screenshot.png"), "png");
        File feedbackLog = writeFile(new File(feedbackDir, "diag.txt"), "log");
        File apkUpdate = writeFile(new File(updatesDir, "kesoku-0.1.92.apk"), "apk");
        File updatesDisguisedImg = writeFile(new File(updatesDir, "evil.jpg"), "jpg");
        File webViewCacheImg = writeFile(new File(webViewCacheDir, "cached.jpg"), "jpg");
        File randomCacheSubdirImg = writeFile(new File(cacheDir, "other_sub/pic.jpg"), "jpg");
        File hiddenCacheImg = writeFile(new File(cacheDir, ".hidden.jpg"), "jpg");
        File cacheNonImageTxt = writeFile(new File(cacheDir, "secret.txt"), "txt");
        File cacheNonImageXml = writeFile(new File(cacheDir, "leak.xml"), "xml");

        // External storage restricted paths and disallowed extensions.
        File otherAppImg = writeFile(new File(otherAppExtDataDir, "x.jpg"), "jpg");
        File ownExtFilesNonPictures = writeFile(new File(extAppFilesDir, "secret.jpg"), "jpg");
        File obbImg = writeFile(new File(otherAppObbDir, "cover.jpg"), "jpg");
        File dcimDat = writeFile(new File(dcimDir, "not_allowed_in_dcim.dat"), "dat");
        File extPicDat = writeFile(new File(extPicturesDir, "not_allowed_in_pictures.dat"), "dat");
        File dcimTxt = writeFile(new File(dcimDir, "notes.txt"), "txt");
        File dcimHidden = writeFile(new File(dcimDir, ".secret.jpg"), "jpg");
        File systemOutsideImg = writeFile(tmp.newFile("outside.jpg"), "jpg");

        File[] deniedFiles = new File[] {
            otaState,
            otaImage,
            filesRootImg,
            securePrefs,
            prefsDisguisedImg,
            dbFile,
            webViewCookies,
            feedbackScreenshot,
            feedbackLog,
            apkUpdate,
            updatesDisguisedImg,
            webViewCacheImg,
            randomCacheSubdirImg,
            hiddenCacheImg,
            cacheNonImageTxt,
            cacheNonImageXml,
            otherAppImg,
            ownExtFilesNonPictures,
            obbImg,
            dcimDat,
            extPicDat,
            dcimTxt,
            dcimHidden,
            systemOutsideImg,
            // Directories themselves must never be allowed.
            cacheDir,
            dcimDir,
            extPicturesDir,
        };

        for (File f : deniedFiles) {
            String path = "/_capacitor_file_" + f.getAbsolutePath();
            assertFalse("Expected DENIED: " + path,
                KesokuFileAccessGuard.isAllowedWebViewLocalPath(path, path, roots));
        }

        // Android/data accessed via /sdcard mount symlink is still denied!
        String sdcardAndroidData =
            "/_capacitor_file_" + sdcardMountLink.resolve("Android/data/com.other.app/files/x.jpg").toString();
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewLocalPath(sdcardAndroidData, sdcardAndroidData, roots));

        // Non-existent files, system paths, prefix smuggling, and double prefix tricks are denied.
        String[] deniedRawPaths = new String[] {
            "/_capacitor_file_/etc/hosts",
            "/_capacitor_file_/proc/self/environ",
            "/_capacitor_file_" + new File(cacheDir, "does_not_exist.jpg").getAbsolutePath(),
            "/%5fcapacitor_file_" + new File(dcimDir, "a.jpg").getAbsolutePath(),
            "/foo/_capacitor_file_" + new File(dcimDir, "a.jpg").getAbsolutePath(),
            "/_capacitor_file_" + cacheDir.getAbsolutePath() + "/_capacitor_file_/etc/hosts",
            "/_capacitor_file_" + cacheDir.getAbsolutePath() + "/../files/vibe_ota/ota-state.json",
            "/_capacitor_file_" + cacheDir.getAbsolutePath() + "/%2e%2e/shared_prefs/kesoku_secure_store.xml",
        };
        for (String p : deniedRawPaths) {
            assertFalse("Expected DENIED raw path: " + p,
                KesokuFileAccessGuard.isAllowedWebViewLocalPath(p, p, roots));
        }
    }

    @Test
    public void rejectsSymlinksInsideAppPrivateDirsEvenWhenTargetingValidGalleryImages() throws IOException {
        File validDcimPhoto = writeFile(new File(dcimDir, "real.jpg"), "jpg");
        File otaState = writeFile(new File(vibeOtaDir, "ota-state.json"), "{}");

        // File symlink in cacheDir -> valid DCIM image: MUST be rejected.
        Path cacheFileLink = cacheDir.toPath().resolve("link_to_dcim.jpg");
        Files.createSymbolicLink(cacheFileLink, validDcimPhoto.toPath());
        String p1 = "/_capacitor_file_" + cacheFileLink.toString();
        assertFalse("File symlink inside cacheDir must be rejected",
            KesokuFileAccessGuard.isAllowedWebViewLocalPath(p1, p1, roots));

        // File symlink in cacheDir -> vibe_ota/ota-state.json disguised as .dat: MUST be rejected.
        Path cacheOtaLink = cacheDir.toPath().resolve("sneaky.dat");
        Files.createSymbolicLink(cacheOtaLink, otaState.toPath());
        String p2 = "/_capacitor_file_" + cacheOtaLink.toString();
        assertFalse("Symlink inside cacheDir to vibe_ota must be rejected",
            KesokuFileAccessGuard.isAllowedWebViewLocalPath(p2, p2, roots));

        // Directory symlink inside cacheDir -> DCIM: MUST be rejected.
        Path cacheDirLink = cacheDir.toPath().resolve("dcim_dir_link");
        Files.createSymbolicLink(cacheDirLink, dcimDir.toPath());
        String p3 = "/_capacitor_file_" + cacheDirLink.resolve("real.jpg").toString();
        assertFalse("Directory symlink inside cacheDir must be rejected",
            KesokuFileAccessGuard.isAllowedWebViewLocalPath(p3, p3, roots));

        // Directory symlink inside externalFilesDir/Pictures -> DCIM: MUST be rejected.
        Path extPicDirLink = extPicturesDir.toPath().resolve("ext_link");
        Files.createSymbolicLink(extPicDirLink, dcimDir.toPath());
        String p4 = "/_capacitor_file_" + extPicDirLink.resolve("real.jpg").toString();
        assertFalse("Directory symlink inside externalFilesDir/Pictures must be rejected",
            KesokuFileAccessGuard.isAllowedWebViewLocalPath(p4, p4, roots));

        // Same directory symlink accessed via /sdcard mount symlink: MUST STILL be rejected.
        String p5 = "/_capacitor_file_"
            + sdcardMountLink.resolve("Android/data/" + PKG + "/files/Pictures/ext_link/real.jpg").toString();
        assertFalse("App-private symlink reached via /sdcard mount must still be rejected",
            KesokuFileAccessGuard.isAllowedWebViewLocalPath(p5, p5, roots));

        // File symlink inside DCIM pointing to vibe_ota/ota-state.json: MUST be rejected.
        Path dcimToOta = dcimDir.toPath().resolve("sneaky.jpg");
        Files.createSymbolicLink(dcimToOta, otaState.toPath());
        String p6 = "/_capacitor_file_" + dcimToOta.toString();
        assertFalse("Leaf symlink in DCIM targeting vibe_ota must be rejected",
            KesokuFileAccessGuard.isAllowedWebViewLocalPath(p6, p6, roots));
    }

    @Test
    public void requestLevelGuardBlocksDirectFileAndOwnContentSchemesWhileAllowingExternalHttps()
        throws IOException {
        File cacheJpg = writeFile(new File(cacheDir, "photo.jpg"), "jpg");

        // External HTTPS requests (e.g. relay/API) pass through untouched.
        assertTrue(KesokuFileAccessGuard.isAllowedWebViewRequest(
            "https", "relay.kesoku.dev", "relay.kesoku.dev", "/api/v1/chat", "/api/v1/chat",
            "localhost", PKG, roots
        ));

        // Localhost allowed asset and camera photo pass through.
        assertTrue(KesokuFileAccessGuard.isAllowedWebViewRequest(
            "https", "localhost", "localhost", "/index.html", "/index.html",
            "localhost", PKG, roots
        ));
        assertTrue(KesokuFileAccessGuard.isAllowedWebViewRequest(
            "https", "localhost", "localhost",
            "/_capacitor_file_" + cacheJpg.getAbsolutePath(),
            "/_capacitor_file_" + cacheJpg.getAbsolutePath(),
            "localhost", PKG, roots
        ));

        // Localhost blocked /_capacitor_content_ rejected.
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewRequest(
            "https", "localhost", "localhost",
            "/_capacitor_content_/dev.kesoku.app.camera.provider/files/vibe_ota/ota-state.json",
            "/_capacitor_content_/dev.kesoku.app.camera.provider/files/vibe_ota/ota-state.json",
            "localhost", PKG, roots
        ));

        // Direct file:// and own content:// FileProvider authorities are blocked.
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewRequest(
            "file", "", "", "/data/user/0/dev.kesoku.app/files/vibe_ota/ota-state.json",
            "/data/user/0/dev.kesoku.app/files/vibe_ota/ota-state.json",
            "localhost", PKG, roots
        ));
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewRequest(
            "content", "dev.kesoku.app.fileprovider", "dev.kesoku.app.fileprovider",
            "/apk_updates/kesoku.apk", "/apk_updates/kesoku.apk",
            "localhost", PKG, roots
        ));
        assertFalse(KesokuFileAccessGuard.isAllowedWebViewRequest(
            "content", "dev.kesoku.app.camera.provider", "0@dev.kesoku.app.camera.provider",
            "/files/vibe_ota/ota-state.json", "/files/vibe_ota/ota-state.json",
            "localhost", PKG, roots
        ));
    }
}
