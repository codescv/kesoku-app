import { mkdirSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';

export const BASE_URL = 'http://127.0.0.1:4177';
const CITC_PATH_RE = /^\/(?:Volumes\/)?google\/src\//;

export interface ViewportPreset {
  readonly name: 'desktop' | 'mobile';
  readonly width: number;
  readonly height: number;
  readonly hasTouch: boolean;
}

export const VIEWPORTS: Readonly<Record<ViewportPreset['name'], ViewportPreset>> = {
  desktop: { name: 'desktop', width: 1280, height: 800, hasTouch: false },
  mobile: { name: 'mobile', width: 390, height: 844, hasTouch: true },
};

export interface ErrorCollector {
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  assertZeroErrors(label?: string): void;
}

/**
 * Blocks any external origin so E2E runs stay 100% isolated on 127.0.0.1
 * (zero live Firebase, cloud storage, GitHub, or AI API requests).
 */
export async function blockExternalOrigins(page: Page): Promise<void> {
  await page.route('**/*', async (route) => {
    const reqUrl = route.request().url();
    if (
      reqUrl.startsWith('http://127.0.0.1:') ||
      reqUrl.startsWith('ws://127.0.0.1:') ||
      reqUrl.startsWith('data:') ||
      reqUrl.startsWith('blob:')
    ) {
      await route.continue();
      return;
    }
    await route.abort('blockedbyclient');
  });
}

export function attachErrorCollector(page: Page, opts: { allowHttpAuthStatus?: boolean } = {}): ErrorCollector {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const locUrl = msg.location()?.url ?? '';
    if (
      opts.allowHttpAuthStatus &&
      (/status of (?:401|429)/i.test(text) || /\/pair\b/.test(locUrl))
    ) {
      return;
    }
    consoleErrors.push(locUrl ? `${text} (${locUrl})` : text);
  });

  page.on('pageerror', (err) => {
    pageErrors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  });

  return {
    consoleErrors,
    pageErrors,
    assertZeroErrors(label = 'page') {
      expect(pageErrors, `[${label}] uncaught pageerror(s)`).toEqual([]);
      expect(consoleErrors, `[${label}] console.error(s)`).toEqual([]);
    },
  };
}

export interface OpenKesokuOptions {
  readonly viewport: ViewportPreset['name'];
  readonly authenticated?: boolean;
  readonly engineOffline?: boolean;
  readonly colorScheme?: 'light' | 'dark';
  readonly locale?: string;
  readonly allowHttpAuthStatus?: boolean;
}

export async function openKesokuPage(
  browser: Browser,
  opts: OpenKesokuOptions,
): Promise<{ context: BrowserContext; page: Page; errors: ErrorCollector }> {
  const vp = VIEWPORTS[opts.viewport];
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    hasTouch: vp.hasTouch,
    colorScheme: opts.colorScheme ?? 'light',
    locale: opts.locale ?? 'zh-CN',
    baseURL: BASE_URL,
  });

  if (opts.authenticated !== false) {
    const cookies: Array<{ name: string; value: string; url: string }> = [
      { name: 'kesoku_e2e_session', value: 'valid', url: BASE_URL },
    ];
    if (opts.engineOffline) {
      cookies.push({ name: 'kesoku_e2e_offline', value: '1', url: BASE_URL });
    }
    await context.addCookies(cookies);
  }

  const page = await context.newPage();
  const errors = attachErrorCollector(page, { allowHttpAuthStatus: opts.allowHttpAuthStatus });
  await blockExternalOrigins(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  if (opts.authenticated !== false) {
    await page.locator('.k-shell').waitFor({ state: 'visible' });
    if (opts.engineOffline) {
      await page.locator('.k-connbar.is-offline').waitFor({ state: 'visible' });
    } else if (opts.viewport === 'desktop') {
      await page.locator('.k-conn-dot.is-ok').waitFor({ state: 'visible' });
      await page.locator('[data-session-id="sess-math-media"]').waitFor({ state: 'visible' });
    } else {
      await page.locator('.k-resume-row').first().waitFor({ state: 'visible' });
    }
  } else {
    await page.locator('.k-auth').waitFor({ state: 'visible' });
  }

  return { context, page, errors };
}

export async function assertNoHorizontalOverflow(page: Page, label = 'viewport'): Promise<void> {
  const metrics = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  expect(
    metrics.docScrollWidth,
    `[${label}] documentElement.scrollWidth (${metrics.docScrollWidth}) > innerWidth (${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
  expect(
    metrics.bodyScrollWidth,
    `[${label}] body.scrollWidth (${metrics.bodyScrollWidth}) > innerWidth (${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

/**
 * Captures a settled PNG screenshot into `VIBE_SCOUT_MEDIA_DIR` (or `SCREENSHOT_DIR`);
 * strictly a no-op during normal runs and strictly refuses `/google/src/` paths.
 */
export async function captureVibeScoutScreenshot(page: Page, name: string): Promise<string | null> {
  const rawDir = (process.env.VIBE_SCOUT_MEDIA_DIR ?? process.env.SCREENSHOT_DIR ?? '').trim();
  if (!rawDir) return null;

  const resolvedDir = resolve(rawDir);
  if (CITC_PATH_RE.test(resolvedDir)) {
    throw new Error(`Refusing to write Vibe Scout screenshot inside CitC: ${resolvedDir}`);
  }

  const safeBase = basename(name.trim()).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!safeBase || /^\.+$/.test(safeBase)) {
    throw new Error(`Invalid screenshot name: ${JSON.stringify(name)}`);
  }
  const fileName = safeBase.toLowerCase().endsWith('.png') ? safeBase : `${safeBase}.png`;
  const outPath = resolve(resolvedDir, fileName);
  if (!outPath.startsWith(`${resolvedDir}${sep}`)) {
    throw new Error(`Screenshot path escaped target directory: ${outPath}`);
  }

  mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  await page.evaluate(() => document.fonts?.ready).catch(() => undefined);
  await page.screenshot({ path: outPath, fullPage: false, animations: 'disabled' });
  return outPath;
}
