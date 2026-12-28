import { expect, test } from '@playwright/test';
import { assertNoHorizontalOverflow, captureVibeScoutScreenshot, openKesokuPage } from './helpers/kesoku';

test.describe('Session Navigation & Isolation', () => {
  test('@session-navigation switches sessions with independent scroll restoration, zero cross-session staged-pick leak, search, and popover rename', async ({
    browser,
  }) => {
    const { context, page, errors } = await openKesokuPage(browser, {
      viewport: 'desktop',
      colorScheme: 'light',
    });

    try {
      // 1. Open math/media session and verify it starts pinned near the bottom tail
      await page.locator('[data-session-id="sess-math-media"] .k-srow-main').click();
      await expect(page.locator('[data-msg-key="m_math_a_final"]')).toBeVisible();

      const scroller = page.locator('.k-stage-scroll');
      const mathMetrics = await scroller.evaluate((el) => ({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }));
      expect(mathMetrics.scrollHeight).toBeGreaterThan(mathMetrics.clientHeight + 200);

      // Stage a question choice at the bottom FIRST, then scroll up to an upper position
      // (clicking .k-choice afterwards would auto-scroll the container back to the bottom).
      await page.locator('.k-choice').first().click();
      await expect(page.getByTestId('composer-pick')).toBeVisible();
      await expect(page.getByTestId('composer-pick-chip')).toHaveCount(1);

      const targetMathTop = 180;
      await scroller.evaluate((el, y) => {
        el.scrollTop = y;
        el.dispatchEvent(new Event('scroll'));
      }, targetMathTop);
      await page.waitForTimeout(80);
      const savedMathTop = await scroller.evaluate((el) => el.scrollTop);
      expect(savedMathTop).toBeLessThan(mathMetrics.scrollHeight - mathMetrics.clientHeight - 100);

      // 2. Switch to JP Classroom session -> staged pick MUST clear & scroll MUST start at bottom tail
      await page.locator('[data-session-id="sess-jp-classroom"] .k-srow-main').click();
      await expect(page.locator('[data-msg-key="m_jp_a_9"]')).toBeVisible();
      await expect(page.getByTestId('composer-pick')).toHaveCount(0);

      const jpAtBottom = await scroller.evaluate(
        (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 90,
      );
      expect(jpAtBottom).toBe(true);

      // Scroll JP Classroom to a distinct offset
      await scroller.evaluate((el) => {
        el.scrollTop = 60;
        el.dispatchEvent(new Event('scroll'));
      });
      await page.waitForTimeout(80);

      // 3. Switch back to math/media session -> exact scroll position restored (not leaked from JP Classroom!)
      await page.locator('[data-session-id="sess-math-media"] .k-srow-main').click();
      await expect(page.locator('[data-msg-key="m_math_a_final"]')).toBeVisible();
      await expect.poll(async () => scroller.evaluate((el) => Math.round(el.scrollTop))).toBeGreaterThanOrEqual(
        targetMathTop - 30,
      );
      const restoredMathTop = await scroller.evaluate((el) => el.scrollTop);
      expect(Math.abs(restoredMathTop - targetMathTop)).toBeLessThan(40);

      // 4. All Sessions subview + live search filter
      await page.getByTestId('all-sessions-btn').click();
      await expect(page.getByTestId('all-sessions-view')).toBeVisible();
      await page.locator('#k-search').fill('京都');
      await expect(page.locator('.k-hit')).toHaveCount(1);
      await expect(page.locator('.k-hit-title')).toContainText('京都晚间出行清单');
      await page.getByTestId('all-sessions-back').click();
      await expect(page.getByTestId('all-sessions-view')).toHaveCount(0);

      // 5. Right-click session popover rename
      await page.locator('[data-session-id="sess-travel"] .k-srow-main').click({ button: 'right' });
      const menu = page.getByTestId('session-edit-menu');
      await expect(menu).toBeVisible();
      await expect(menu).toHaveAttribute('data-popover', 'true');
      await page.getByTestId('session-action-rename').click();
      await page.getByTestId('session-rename-input').fill('京都晚间精选');
      await page.getByTestId('session-rename-save').click();
      await expect(page.locator('[data-session-id="sess-travel"] .k-srow-title')).toContainText('京都晚间精选');

      await assertNoHorizontalOverflow(page, 'session-navigation-desktop');
      errors.assertZeroErrors('session-navigation');
    } finally {
      await context.close();
    }
  });

  test('@session-navigation renders unclipped sidebar Memory & Tools labels with pending badge across zh-CN, en, ja on desktop and mobile', async ({
    browser,
  }) => {
    const cases = [
      { locale: 'zh-CN', viewport: 'desktop' as const, colorScheme: 'light' as const, memory: '记忆库', tools: '工具' },
      { locale: 'en', viewport: 'desktop' as const, colorScheme: 'dark' as const, memory: 'Memory', tools: 'Tools' },
      { locale: 'ja', viewport: 'desktop' as const, colorScheme: 'dark' as const, memory: '記憶ライブラリ', tools: 'ツール' },
      { locale: 'ja', viewport: 'mobile' as const, colorScheme: 'light' as const, memory: '記憶ライブラリ', tools: 'ツール' },
    ];

    for (const c of cases) {
      const label = `sidebar-footer-${c.locale}-${c.viewport}-${c.colorScheme}`;
      const { context, page, errors } = await openKesokuPage(browser, {
        viewport: c.viewport,
        colorScheme: c.colorScheme,
        locale: c.locale,
      });

      try {
        if (c.viewport === 'mobile') {
          await page.locator('.k-topbar .k-icon-btn').first().click();
          await expect(page.locator('.k-drawer[role="dialog"]')).toBeVisible();
        }

        const memBtn = page.getByTestId('sidebar-memory-btn');
        const toolsBtn = page.getByTestId('sidebar-tools-btn');
        await expect(memBtn).toBeVisible();
        await expect(toolsBtn).toBeVisible();
        await expect(memBtn.locator('.k-foot-btn-label')).toHaveText(c.memory);
        await expect(toolsBtn.locator('.k-foot-btn-label')).toHaveText(c.tools);
        await expect(memBtn.locator('.k-badge-dot')).toHaveText('1');

        const metrics = await page.evaluate(() => {
          const readBtn = (testId: string) => {
            const btn = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
            const lbl = btn?.querySelector<HTMLElement>('.k-foot-btn-label') ?? null;
            const badge = btn?.querySelector<HTMLElement>('.k-badge-dot') ?? null;
            if (!btn || !lbl) return null;
            const bRect = btn.getBoundingClientRect();
            const lRect = lbl.getBoundingClientRect();
            const dRect = badge?.getBoundingClientRect() ?? null;
            return {
              btnWidth: bRect.width,
              labelScrollW: lbl.scrollWidth,
              labelClientW: lbl.clientWidth,
              labelClipped: lbl.scrollWidth > lbl.clientWidth + 1,
              labelInsideBtn: lRect.left >= bRect.left && lRect.right <= bRect.right + 1,
              badgeOverlapLabel: dRect ? dRect.left < lRect.right - 0.5 : false,
              badgeInsideBtn: dRect ? dRect.right <= bRect.right + 1 : true,
            };
          };
          return {
            memory: readBtn('sidebar-memory-btn'),
            tools: readBtn('sidebar-tools-btn'),
          };
        });

        expect(metrics.memory, `[${label}] memory button`).not.toBeNull();
        expect(metrics.tools, `[${label}] tools button`).not.toBeNull();
        expect(metrics.memory!.labelClipped, `[${label}] memory label clipped (${metrics.memory!.labelScrollW} vs ${metrics.memory!.labelClientW})`).toBe(false);
        expect(metrics.memory!.labelInsideBtn, `[${label}] memory label inside button`).toBe(true);
        expect(metrics.memory!.badgeOverlapLabel, `[${label}] badge overlaps memory label`).toBe(false);
        expect(metrics.memory!.badgeInsideBtn, `[${label}] badge inside memory button`).toBe(true);
        expect(metrics.tools!.labelClipped, `[${label}] tools label clipped (${metrics.tools!.labelScrollW} vs ${metrics.tools!.labelClientW})`).toBe(false);
        expect(metrics.tools!.labelInsideBtn, `[${label}] tools label inside button`).toBe(true);

        await assertNoHorizontalOverflow(page, label);
        await captureVibeScoutScreenshot(page, `kesoku-${label}`);
        errors.assertZeroErrors(label);
      } finally {
        await context.close();
      }
    }
  });
});
