package dev.kesoku.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;

import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.List;
import org.junit.Test;

/**
 * Pure-JVM contract tests verifying {@link LockedWebViewPlugin} overrides Capacitor's built-in
 * {@code WebView} plugin name and declares every server-path plugin method.
 */
public class LockedWebViewPluginTest {

    @Test
    public void registersUnderCoreWebViewNameAndCoversAllCoreMethods() throws Exception {
        CapacitorPlugin annotation = LockedWebViewPlugin.class.getAnnotation(CapacitorPlugin.class);
        assertNotNull("@CapacitorPlugin annotation must be present", annotation);
        assertEquals("WebView", annotation.name());

        List<String> coreMethods = Arrays.asList(
            "setServerAssetPath",
            "setServerBasePath",
            "getServerBasePath",
            "persistServerBasePath"
        );
        for (String name : coreMethods) {
            Method m = LockedWebViewPlugin.class.getDeclaredMethod(name, PluginCall.class);
            assertNotNull(
                "@PluginMethod must be present on " + name,
                m.getAnnotation(PluginMethod.class)
            );
        }
    }
}
