import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { setUiLanguage } from '@kesoku/ui';
import '@kesoku/ui/tokens.css';
import '@kesoku/ui/components.css';
import 'katex/dist/katex.min.css';
import './app/global.css';
import { App } from './app/App';
import { installWebDiagLog } from './features/settings/webDiagLog';
import { getHostBridge } from './lib/hostBridge';
import { getPlatform, isNative } from './native/platform';

// Capture recent Web console/runtime diagnostics in memory (zero disk I/O).
installWebDiagLog();

// Apply resolved system locale and runtime platform to <html> before first paint.
document.documentElement.dataset.platform = getPlatform();
setUiLanguage('system');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Service worker only on the Web PWA (Capacitor custom schemes and embedded shells do not run SWs).
if (!isNative() && !getHostBridge()?.disableServiceWorker && 'serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
