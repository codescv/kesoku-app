import { expect, test } from '@playwright/test';
import {
  assertNoHorizontalOverflow,
  captureVibeScoutScreenshot,
  openKesokuPage,
} from './helpers/kesoku';

test.describe('Settings, Theme, i18n & Auth/Connection Diagnostics', () => {
  test('@settings-theme-and-auth toggles theme, i18n locale, font size, and connection diagnostics card', async ({
    browser,
  }) => {
    const { context, page, errors } = await openKesokuPage(browser, {
      viewport: 'desktop',
      colorScheme: 'light',
    });

    try {
      await page.getByTestId('sidebar-settings-btn').click();
      await expect(page.locator('.k-settings')).toBeVisible();

      // Expand connection diagnostics card
      await page.locator('.k-conn-card').click();
      await expect(page.locator('.k-conn-detail')).toBeVisible();
      await expect(page.locator('.k-conn-detail')).toContainText('dev-e2e-1');

      // Switch Theme -> Dark
      const themeGroup = page.getByTestId('settings-theme-row').locator('[role="radiogroup"]');
      await themeGroup.locator('[role="radio"]').nth(2).click();
      await expect
        .poll(async () => page.evaluate(() => document.documentElement.dataset.resolvedTheme))
        .toBe('dark');

      // Switch Language -> English
      const langGroup = page.getByTestId('settings-language-row').locator('[role="radiogroup"]');
      await langGroup.getByRole('radio', { name: 'English' }).click();
      await expect.poll(async () => page.evaluate(() => document.documentElement.lang)).toBe('en');
      await expect(page.locator('.k-settings .k-screen-head h1')).toHaveText('Settings');

      // Switch Font Size -> Large (112%)
      await page.getByTestId('settings-fontsize-row').locator('[role="radio"]').nth(3).click();
      await expect(page.getByTestId('settings-fontsize-pct')).toHaveText('112%');
      await expect.poll(async () => page.evaluate(() => document.documentElement.dataset.fontsize)).toBe('large');

      // Verify all Appearance card rows share identical stacked layout (label above full-width segmented bar)
      const appearanceLayout = await page.evaluate(() => {
        const ids = [
          'settings-language-row',
          'settings-theme-row',
          'settings-fontsize-row',
          'settings-galgame-height-row',
        ];
        return ids.map((id) => {
          const row = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
          const label = row?.firstElementChild as HTMLElement | null;
          const seg = row?.querySelector<HTMLElement>('[role="radiogroup"]') ?? null;
          if (!row || !label || !seg) return null;
          const rRect = row.getBoundingClientRect();
          const lRect = label.getBoundingClientRect();
          const sRect = seg.getBoundingClientRect();
          return {
            id,
            stacked: sRect.top >= lRect.bottom - 1,
            leftDelta: Math.abs(sRect.left - rRect.left),
            rightDelta: Math.abs(sRect.right - rRect.right),
            width: sRect.width,
          };
        });
      });
      for (const row of appearanceLayout) {
        expect(row).not.toBeNull();
        expect(row!.stacked, `${row!.id} should stack control below label`).toBe(true);
        expect(row!.leftDelta, `${row!.id} segmented left edge`).toBeLessThanOrEqual(1.5);
        expect(row!.rightDelta, `${row!.id} segmented right edge`).toBeLessThanOrEqual(1.5);
      }
      expect(Math.abs(appearanceLayout[0]!.width - appearanceLayout[1]!.width)).toBeLessThanOrEqual(1.5);
      expect(Math.abs(appearanceLayout[1]!.width - appearanceLayout[2]!.width)).toBeLessThanOrEqual(1.5);
      expect(Math.abs(appearanceLayout[2]!.width - appearanceLayout[3]!.width)).toBeLessThanOrEqual(1.5);

      await assertNoHorizontalOverflow(page, 'settings-en-dark');
      await captureVibeScoutScreenshot(page, 'kesoku-settings-en-dark');

      // Switch Language -> Japanese
      await langGroup.getByRole('radio', { name: '日本語' }).click();
      await expect.poll(async () => page.evaluate(() => document.documentElement.lang)).toBe('ja');

      await assertNoHorizontalOverflow(page, 'settings-ja-dark');
      errors.assertZeroErrors('settings-theme-i18n');
    } finally {
      await context.close();
    }
  });

  test('@settings-theme-and-auth surfaces engine-offline connection diagnostics cleanly', async ({ browser }) => {
    const { context, page, errors } = await openKesokuPage(browser, {
      viewport: 'desktop',
      colorScheme: 'light',
      engineOffline: true,
    });

    try {
      await expect(page.locator('.k-connbar.is-offline')).toBeVisible();
      await page.getByTestId('sidebar-settings-btn').click();
      await expect(page.locator('.k-conn-dot.is-bad').first()).toBeVisible();
      await assertNoHorizontalOverflow(page, 'engine-offline-desktop');
      errors.assertZeroErrors('engine-offline');
    } finally {
      await context.close();
    }
  });

  test('@settings-theme-and-auth shows AuthScreen pairing error states and recovers on valid 6-digit code', async ({
    browser,
  }) => {
    const { context, page, errors } = await openKesokuPage(browser, {
      viewport: 'desktop',
      authenticated: false,
      allowHttpAuthStatus: true,
    });

    try {
      const codeInput = page.locator('.k-code-input');
      const submitBtn = page.locator('.k-auth-form button[type="submit"]');
      await expect(codeInput).toBeVisible();
      await expect(submitBtn).toBeDisabled();

      // Invalid 6-digit code -> 401 alert error
      await codeInput.fill('111111');
      await expect(submitBtn).toBeEnabled();
      await submitBtn.click();
      const alert = page.locator('.k-auth-err[role="alert"]');
      await expect(alert).toBeVisible();

      await assertNoHorizontalOverflow(page, 'auth-error-desktop');
      await captureVibeScoutScreenshot(page, 'kesoku-auth-error');

      // Rate-limited code -> 429 alert error
      await codeInput.fill('999999');
      await submitBtn.click();
      await expect(alert).toBeVisible();

      // Valid pairing code -> authenticates and enters Shell
      await codeInput.fill('483920');
      await submitBtn.click();
      await expect(page.locator('.k-shell')).toBeVisible();
      await expect(page.locator('.k-conn-dot.is-ok')).toBeVisible();

      await assertNoHorizontalOverflow(page, 'auth-recovered-desktop');
      errors.assertZeroErrors('auth-pairing');
    } finally {
      await context.close();
    }
  });
});
