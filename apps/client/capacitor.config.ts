import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'dev.kesoku.app',
  appName: 'Kesoku',
  // Output of `vite build` (see vite.config.ts).
  webDir: 'dist',
  server: {
    // Secure origin https://localhost on Android (IndexedDB, crypto.subtle, ES modules).
    // Note: the native iOS host lives in apps/ios and uses its own Capacitor-compatible bridge.
    androidScheme: 'https',
    cleartext: false,
  },
  android: {
    allowMixedContent: false,
    // Disable Capacitor's unguarded ServiceWorkerController local-server bridge so
    // Service Workers cannot bypass MainActivity's BridgeWebViewClient path guard.
    resolveServiceWorkerRequests: false,
    webContentsDebuggingEnabled: false,
    captureInput: false,
  },
  plugins: {
    Keyboard: {
      resize: 'body',
      resizeOnFullScreen: true,
    },
    // Disable Capacitor's default SystemBars DecorView padding so MainActivity can keep the
    // WebView fully edge-to-edge and expose the insets as --safe-* CSS variables.
    SystemBars: {
      insetsHandling: 'disable',
    },
  },
};

export default config;
