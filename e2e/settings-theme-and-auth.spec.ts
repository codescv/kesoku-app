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

      // Verify AgentFeedbackCard same-frame double-submit launches mailto strictly once
      await page.evaluate(() => {
        const w = window as unknown as { __e2eMailtoCalls?: string[] };
        w.__e2eMailtoCalls = [];
        const origClick = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
          const href = this.getAttribute('href') || '';
          if (href.startsWith('mailto:')) {
            w.__e2eMailtoCalls!.push(href);
            return;
          }
          return origClick.call(this);
        };
      });
      await page.getByTestId('open-agent-feedback-btn').click();
      await expect(page.getByTestId('agent-feedback-dialog')).toBeVisible();
      await page.getByTestId('agent-feedback-email-input').fill('agent@example.com');
      await page.getByTestId('agent-feedback-summary-input').fill('Double submit E2E check');
      await page.getByTestId('send-agent-feedback-btn').evaluate((btn: HTMLButtonElement) => {
        btn.click();
        btn.click();
      });
      await expect(page.getByTestId('agent-feedback-dialog')).toHaveCount(0);
      const mailtoCalls = await page.evaluate(
        () => ((window as unknown as { __e2eMailtoCalls?: string[] }).__e2eMailtoCalls ?? []).length,
      );
      expect(mailtoCalls).toBe(1);

      // Verify ModelSettingsPage selects all use unified custom chevron carets with ample right padding
      await page.getByTestId('settings-open-models').click();
      await expect(page.getByTestId('settings-models-subpage')).toBeVisible();
      const modelSelectMetrics = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="settings-models-subpage"]');
        if (!root) return [];
        return Array.from(root.querySelectorAll<HTMLSelectElement>('select')).map((sel) => {
          const caret = sel.parentElement?.querySelector<HTMLElement>('.k-select-caret') ?? null;
          const sRect = sel.getBoundingClientRect();
          const cRect = caret?.getBoundingClientRect() ?? null;
          const cs = getComputedStyle(sel);
          return {
            visible: sRect.width > 0 && sRect.height > 0,
            appearance: cs.appearance,
            padLeft: parseFloat(cs.paddingLeft),
            padRight: parseFloat(cs.paddingRight),
            hasCaret: Boolean(caret && cRect),
            caretRightGap: cRect ? sRect.right - parseFloat(cs.borderRightWidth) - cRect.right : -1,
            caretInsideSelect: cRect ? cRect.left > sRect.left && cRect.right < sRect.right : false,
          };
        });
      });
      const visibleModelSelects = modelSelectMetrics.filter((m) => m.visible);
      expect(visibleModelSelects.length).toBeGreaterThanOrEqual(3);
      for (const m of visibleModelSelects) {
        expect(m.appearance).toBe('none');
        expect(m.padLeft).toBeGreaterThanOrEqual(10);
        expect(m.padRight).toBeGreaterThanOrEqual(30);
        expect(m.hasCaret).toBe(true);
        expect(m.caretRightGap).toBeGreaterThanOrEqual(8);
        expect(m.caretInsideSelect).toBe(true);
      }
      await assertNoHorizontalOverflow(page, 'model-settings-en-dark');
      await page.locator('[data-testid="settings-models-subpage"] .k-screen-head .k-icon-btn').click();
      await expect(page.locator('.k-settings')).toBeVisible();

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

  test('@settings-theme-and-auth enforces single-flight locks on device revoke, thinking segmented, and logout confirm', async ({
    browser,
    request,
  }) => {
    const relayBase = (process.env.KESOKU_RELAY_DEV || 'http://127.0.0.1:4178').replace(/\/$/, '');
    await request.post(`${relayBase}/e2e/stats/reset`);

    const { context, page, errors } = await openKesokuPage(browser, {
      viewport: 'desktop',
      colorScheme: 'light',
    });

    try {
      await page.getByTestId('sidebar-settings-btn').click();
      await expect(page.locator('.k-settings')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'settings-locks-light');

      // 1. Paired device confirm revoke: true same-frame double-click fires strictly 1 RPC & disables button
      const revokeTrigger = page.getByTestId('device-revoke-btn-dev-e2e-2');
      await expect(revokeTrigger).toBeVisible();
      await revokeTrigger.click();
      const confirmRevokeBtn = page.getByTestId('device-confirm-revoke-btn-dev-e2e-2');
      await expect(confirmRevokeBtn).toBeVisible();
      await confirmRevokeBtn.evaluate((btn: HTMLButtonElement) => {
        btn.click();
        btn.click();
      });
      await expect(confirmRevokeBtn).toHaveCount(0);
      await expect(page.locator('.k-device.is-revoked')).toHaveCount(1);
      await expect(page.locator('.k-toast.is-error')).toHaveCount(0);

      // 2. Model settings thinking segmented: same-frame double-click & cross-segment click fire strictly 1 RPC
      await page.getByTestId('settings-open-models').click();
      await expect(page.getByTestId('settings-models-subpage')).toBeVisible();
      const thinkingGroup = page.getByTestId('settings-default-model-thinking');
      const thinkingRadios = thinkingGroup.locator('[role="radio"]');
      await expect(thinkingRadios).toHaveCount(3);
      // Initial thinking level is 'low' (index 0); click 'high' (index 2) twice + 'medium' (index 1) in same frame
      await thinkingGroup.evaluate((el: HTMLElement) => {
        const radios = el.querySelectorAll<HTMLButtonElement>('[role="radio"]');
        radios[2]?.click();
        radios[2]?.click();
        radios[1]?.click();
      });
      await expect(thinkingRadios.nth(2)).toHaveAttribute('aria-checked', 'true');
      await expect(thinkingGroup).not.toHaveAttribute('aria-busy', 'true');

      // Re-clicking the already-selected thinking level ('high') is a no-op
      await thinkingRadios.nth(2).click();
      await page.waitForTimeout(100);
      await assertNoHorizontalOverflow(page, 'model-settings-locks-light');

      const midStats = await (await request.get(`${relayBase}/e2e/stats`)).json();
      expect(midStats.deviceRevoke).toBe(1);
      expect(midStats.llmDefaultsSet).toBe(1);

      // 3. Confirm logout: true same-frame double-click fires strictly 1 /auth/logout and enters AuthScreen
      await page.getByTestId('settings-subpage-back').click();
      await expect(page.getByTestId('settings-models-subpage')).toHaveCount(0);
      await expect(page.getByTestId('settings-logout-btn')).toBeVisible();
      await page.getByTestId('settings-logout-btn').click();
      const confirmLogoutBtn = page.getByTestId('settings-confirm-logout-btn');
      await expect(confirmLogoutBtn).toBeVisible();
      await confirmLogoutBtn.evaluate((btn: HTMLButtonElement) => {
        btn.click();
        btn.click();
      });
      await expect(page.locator('.k-auth')).toBeVisible();
      await page.waitForTimeout(100);

      const finalStats = await (await request.get(`${relayBase}/e2e/stats`)).json();
      expect(finalStats.deviceRevoke).toBe(1);
      expect(finalStats.llmDefaultsSet).toBe(1);
      expect(finalStats.authLogout).toBe(1);

      await assertNoHorizontalOverflow(page, 'post-logout-auth-light');
      errors.assertZeroErrors('settings-action-locks');
    } finally {
      await context.close();
    }
  });
});
