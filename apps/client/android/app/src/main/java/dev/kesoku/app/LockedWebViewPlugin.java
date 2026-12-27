package dev.kesoku.app;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Locked replacement for Capacitor's built-in {@code WebView} plugin.
 *
 * <p>Registered via {@code registerPlugin(LockedWebViewPlugin.class)} before
 * {@code super.onCreate(savedInstanceState)} in {@link MainActivity} so {@code Bridge} overwrites
 * the core {@code com.getcapacitor.plugin.WebView} registration before {@code JSExport}. This
 * prevents JavaScript from retargeting or persisting arbitrary {@code serverBasePath} /
 * {@code serverAssetPath} values outside Kesoku's signed OTA lifecycle.
 */
@CapacitorPlugin(name = "WebView")
public class LockedWebViewPlugin extends Plugin {
    static final String ERROR_CODE_DISABLED = "DISABLED";

    @PluginMethod
    public void setServerAssetPath(PluginCall call) {
        call.reject("WebView server path mutation is disabled", ERROR_CODE_DISABLED);
    }

    @PluginMethod
    public void setServerBasePath(PluginCall call) {
        call.reject("WebView server path mutation is disabled", ERROR_CODE_DISABLED);
    }

    @PluginMethod
    public void getServerBasePath(PluginCall call) {
        call.reject("WebView server path inspection is disabled", ERROR_CODE_DISABLED);
    }

    @PluginMethod
    public void persistServerBasePath(PluginCall call) {
        call.reject("WebView server path persistence is disabled", ERROR_CODE_DISABLED);
    }
}
