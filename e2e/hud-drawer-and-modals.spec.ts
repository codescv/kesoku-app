import { expect, test } from '@playwright/test';
import {
  assertNoHorizontalOverflow,
  captureVibeScoutScreenshot,
  openKesokuPage,
} from './helpers/kesoku';

test.describe('HUD, Mobile Drawer, Sheet Panels & Safe Modal Guards', () => {
  test('@hud-drawer-and-modals renders ModeHud, PolicyBadge, and enforces HouseRulesModal safe backdrop drag-dismiss, IME Escape/Enter, custom select chevron & double-submit guards on desktop dark', async ({
    browser,
    request,
  }) => {
    const relayBase = (process.env.KESOKU_RELAY_DEV || 'http://127.0.0.1:4178').replace(/\/$/, '');
    await request.post(`${relayBase}/e2e/stats/reset`);
    const { context, page, errors } = await openKesokuPage(browser, {
      viewport: 'desktop',
      colorScheme: 'dark',
    });

    try {
      await page.locator('[data-session-id="sess-jp-classroom"] .k-srow-main').click();
      await expect(page.getByTestId('mode-hud-wrap')).toBeVisible();
      await expect(page.locator('.k-hud-mistakes')).toBeVisible();

      // Verify LessonPanel & MistakesPanel titles use flat vector icons with zero chrome emoji.
      const lessonTitle = page.locator('.km-lesson .km-panel-title');
      const mistakesTitle = page.locator('.km-mistakes .km-panel-title');
      await expect(lessonTitle).toBeVisible();
      await expect(lessonTitle.locator('[data-ui-icon="book"]')).toBeVisible();
      expect(await lessonTitle.innerText()).not.toMatch(/[📘📕]/u);
      await expect(mistakesTitle).toBeVisible();
      await expect(mistakesTitle.locator('[data-ui-icon="book"]')).toBeVisible();
      expect(await mistakesTitle.innerText()).not.toMatch(/[📘📕]/u);
      await captureVibeScoutScreenshot(page, 'kesoku-jp-classroom-desktop-dark');

      // Toggle PolicyBadge popover and change memory policy
      const policyBtn = page.locator('.k-hud-policy-badge');
      await policyBtn.click();
      await expect(page.locator('.k-hud-policy-pop [role="radiogroup"]')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('.k-hud-policy-pop')).toHaveCount(0);

      // Open HouseRulesModal from TopBar Role/Mode sheet
      await page.locator('.k-role-capsule').click();
      await expect(page.getByTestId('capsule-rules-btn')).toBeVisible();
      await page.getByTestId('capsule-rules-btn').click();

      const modal = page.getByTestId('house-rules-modal');
      const backdrop = page.getByTestId('house-rules-backdrop');
      await expect(modal).toBeVisible();
      await expect(page.getByTestId('rule-card-R1')).toBeVisible();
      await expect(page.getByTestId('rule-card-R2')).toBeVisible();

      // Expand retired archive toggle
      await page.getByTestId('house-rules-retired-toggle').click();
      await expect(page.getByTestId('house-rules-retired-list')).toBeVisible();

      // Safe backdrop drag-dismiss guard: mousedown inside modal -> mouseup outside on backdrop MUST NOT dismiss!
      const modalBox = await modal.boundingBox();
      const backdropBox = await backdrop.boundingBox();
      expect(modalBox).not.toBeNull();
      expect(backdropBox).not.toBeNull();
      if (modalBox && backdropBox) {
        await page.mouse.move(modalBox.x + modalBox.width / 2, modalBox.y + 40);
        await page.mouse.down();
        await page.mouse.move(backdropBox.x + 12, backdropBox.y + 12);
        await page.mouse.up();
      }
      await expect(modal).toBeVisible();

      // IME composition Escape & Ctrl+Enter guard inside HouseRulesModal add textarea
      const addTextarea = page.getByTestId('rules-add-textarea');
      await addTextarea.fill('测试中文输入法候选保护');
      await addTextarea.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        el.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            isComposing: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        el.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            ctrlKey: true,
            isComposing: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await page.waitForTimeout(100);
      await expect(modal).toBeVisible();
      await expect(addTextarea).toHaveValue('测试中文输入法候选保护');
      await expect(page.getByTestId('rule-card-R4')).toHaveCount(0);

      await assertNoHorizontalOverflow(page, 'hud-modal-desktop-dark');
      await captureVibeScoutScreenshot(page, 'kesoku-hud-modal-desktop-dark');

      // Verify HouseRulesModal scope select uses custom chevron caret with ample right padding (add + inline edit)
      const checkRulesSelect = async (selector: string, label: string) => {
        const metrics = await page.evaluate((selStr) => {
          const sel = document.querySelector<HTMLSelectElement>(selStr);
          const caret = sel?.parentElement?.querySelector<HTMLElement>('.kr-select-caret') ?? null;
          if (!sel || !caret) return null;
          const sRect = sel.getBoundingClientRect();
          const cRect = caret.getBoundingClientRect();
          const cs = getComputedStyle(sel);
          return {
            appearance: cs.appearance,
            padLeft: parseFloat(cs.paddingLeft),
            padRight: parseFloat(cs.paddingRight),
            caretRightGap: sRect.right - parseFloat(cs.borderRightWidth) - cRect.right,
            caretInsideSelect: cRect.left > sRect.left && cRect.right < sRect.right,
          };
        }, selector);
        expect(metrics, `${label} select metrics`).not.toBeNull();
        expect(metrics!.appearance, `${label} appearance`).toBe('none');
        expect(metrics!.padLeft, `${label} padLeft`).toBeGreaterThanOrEqual(10);
        expect(metrics!.padRight, `${label} padRight`).toBeGreaterThanOrEqual(30);
        expect(metrics!.caretRightGap, `${label} caretRightGap`).toBeGreaterThanOrEqual(8);
        expect(metrics!.caretInsideSelect, `${label} caretInsideSelect`).toBe(true);
      };
      await checkRulesSelect('[data-testid="rules-add-scope"]', 'rules-add-scope');
      await page.getByTestId('rule-edit-R1').click();
      await expect(page.getByTestId('rule-edit-scope-R1')).toBeVisible();
      await checkRulesSelect('[data-testid="rule-edit-scope-R1"]', 'rule-edit-scope-R1');
      await page.getByTestId('rule-edit-cancel-R1').click();

      // End composition, then same-frame double-click Add & Pin -> strictly 1 RPC each with zero error toast
      await addTextarea.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      });
      await page.getByTestId('rules-add-submit').evaluate((btn: HTMLButtonElement) => {
        btn.click();
        btn.click();
      });
      await expect(page.getByTestId('rule-card-R4')).toBeVisible();
      await expect(page.getByTestId('rule-card-R5')).toHaveCount(0);
      await page.getByTestId('rule-pin-R2').evaluate((btn: HTMLButtonElement) => {
        btn.click();
        btn.click();
      });
      await expect(page.getByTestId('rule-pinned-badge-R2')).toBeVisible();
      await page.waitForTimeout(100);
      await expect(page.locator('.k-toast.is-error')).toHaveCount(0);
      const rulesStats = await (await request.get(`${relayBase}/e2e/stats`)).json();
      expect(rulesStats.rulesAdd).toBe(1);
      expect(rulesStats.rulesPin).toBe(1);

      // Clean Escape closes modal cleanly
      await page.keyboard.press('Escape');
      await expect(modal).toHaveCount(0);

      // Verify TravelPanel uses flat vector icons with zero chrome emojis (🧭 / 🛡️)
      await page.locator('[data-session-id="sess-travel"] .k-srow-main').click();
      const travelPanel = page.locator('.k-col-right .km-travel');
      await expect(travelPanel).toBeVisible();
      await expect(travelPanel.locator('.km-panel-title [data-mode-icon="travel_companion"]')).toBeVisible();
      expect(await travelPanel.innerText()).not.toMatch(/[🧭🛡]/u);

      // Verify desktop right-column Memory role dropdown has balanced chevron spacing
      await page.locator('[data-session-id="sess-math-media"] .k-srow-main').click();
      const roleSelect = page.locator('.k-col-right [data-testid="memory-role-select"]');
      await expect(roleSelect).toBeVisible();
      const selectMetrics = await page.evaluate(() => {
        const sel = document.querySelector<HTMLSelectElement>('.k-col-right [data-testid="memory-role-select"]');
        const caret = document.querySelector<HTMLElement>('.k-col-right .k-memory-role-caret');
        if (!sel || !caret) return null;
        const sRect = sel.getBoundingClientRect();
        const cRect = caret.getBoundingClientRect();
        const cs = getComputedStyle(sel);
        return {
          appearance: cs.appearance,
          padLeft: parseFloat(cs.paddingLeft),
          padRight: parseFloat(cs.paddingRight),
          caretRightGap: sRect.right - parseFloat(cs.borderRightWidth) - cRect.right,
          caretInsideSelect: cRect.left > sRect.left && cRect.right < sRect.right,
        };
      });
      expect(selectMetrics).not.toBeNull();
      expect(selectMetrics!.appearance).toBe('none');
      expect(selectMetrics!.padLeft).toBeGreaterThanOrEqual(10);
      expect(selectMetrics!.padRight).toBeGreaterThanOrEqual(30);
      expect(selectMetrics!.caretRightGap).toBeGreaterThanOrEqual(8);
      expect(selectMetrics!.caretInsideSelect).toBe(true);
      await assertNoHorizontalOverflow(page, 'memory-dropdown-desktop-dark');

      // Verify Tools -> Workspace Files IME Escape guard (composing Escape must not dismiss new-file input).
      await page.getByTestId('sidebar-tools-btn').click();
      await expect(page.getByTestId('tools-panel')).toBeVisible();
      await page.getByTestId('tool-tile-files').click();
      await expect(page.getByTestId('file-browser')).toBeVisible();
      await page.getByRole('button', { name: '新建文件', exact: true }).click();
      const createInput = page.locator('.fb-create-input');
      await expect(createInput).toBeVisible();
      await createInput.fill('输入法组词测试.md');
      await createInput.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        el.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            isComposing: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await page.waitForTimeout(80);
      await expect(createInput).toBeVisible();
      await expect(createInput).toHaveValue('输入法组词测试.md');
      await createInput.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      });
      await createInput.press('Escape');
      await expect(createInput).toHaveCount(0);
      await assertNoHorizontalOverflow(page, 'file-browser-desktop-dark');

      // Verify Tools -> Notes uses flat vector pin icons and plain-Chinese workspace hint (no $AWD or 📌 emoji).
      await page.getByTestId('sidebar-tools-btn').click();
      await page.getByTestId('tool-tile-notes').click();
      await expect(page.getByTestId('notes-panel')).toBeVisible();
      const pinToggle = page.getByTestId('notes-pin-toggle');
      await expect(pinToggle.locator('[data-ui-icon="pin"]')).toBeVisible();
      expect(await pinToggle.innerText()).not.toMatch(/📌/u);
      const notesHint = await page.locator('.k-notes-hint').first().innerText();
      expect(notesHint).not.toContain('$AWD');
      expect(notesHint).toContain('工作区 notes.md');
      await pinToggle.click();
      await page.locator('.k-notes-input').fill('置顶测试便签');
      await page.getByTestId('notes-add-btn').click();
      await expect(page.getByTestId('note-card')).toHaveCount(1);
      await expect(page.locator('.k-note-pin-badge [data-ui-icon="pin"]')).toBeVisible();
      expect(await page.locator('.k-note-pin-badge').innerText()).not.toMatch(/📌/u);
      await assertNoHorizontalOverflow(page, 'notes-desktop-dark');
      await captureVibeScoutScreenshot(page, 'kesoku-notes-desktop-dark');

      // Verify Persona Studio voice <select> uses custom flat chevron caret with ample right padding
      await page.getByTestId('sidebar-studio-btn').click();
      const voiceSelect = page.locator('.ps-select');
      await expect(voiceSelect).toBeVisible();
      const voiceSelectMetrics = await page.evaluate(() => {
        const sel = document.querySelector<HTMLSelectElement>('.ps-select');
        const caret = sel?.parentElement?.querySelector<HTMLElement>('.ps-select-caret') ?? null;
        if (!sel || !caret) return null;
        const sRect = sel.getBoundingClientRect();
        const cRect = caret.getBoundingClientRect();
        const cs = getComputedStyle(sel);
        return {
          appearance: cs.appearance,
          padLeft: parseFloat(cs.paddingLeft),
          padRight: parseFloat(cs.paddingRight),
          caretRightGap: sRect.right - parseFloat(cs.borderRightWidth) - cRect.right,
          caretInsideSelect: cRect.left > sRect.left && cRect.right < sRect.right,
        };
      });
      expect(voiceSelectMetrics).not.toBeNull();
      expect(voiceSelectMetrics!.appearance).toBe('none');
      expect(voiceSelectMetrics!.padLeft).toBeGreaterThanOrEqual(10);
      expect(voiceSelectMetrics!.padRight).toBeGreaterThanOrEqual(32);
      expect(voiceSelectMetrics!.caretRightGap).toBeGreaterThanOrEqual(8);
      expect(voiceSelectMetrics!.caretInsideSelect).toBe(true);
      await assertNoHorizontalOverflow(page, 'persona-select-desktop-dark');

      errors.assertZeroErrors('hud-modal-desktop-dark');
    } finally {
      await context.close();
    }
  });

  test('@hud-drawer-and-modals opens MobileDrawer and ModeHud Sheet panel cleanly on mobile light (390x844)', async ({
    browser,
  }) => {
    const { context, page, errors } = await openKesokuPage(browser, {
      viewport: 'mobile',
      colorScheme: 'light',
    });

    try {
      // Open MobileDrawer via TopBar hamburger button
      await page.locator('.k-topbar .k-icon-btn').first().click();
      const drawer = page.locator('.k-drawer[role="dialog"]');
      await expect(drawer).toBeVisible();
      await expect(drawer.locator('[data-session-id="sess-jp-classroom"]')).toBeVisible();

      await assertNoHorizontalOverflow(page, 'drawer-mobile-light');
      await captureVibeScoutScreenshot(page, 'kesoku-drawer-mobile-light');

      // Select JP Classroom session from drawer -> drawer closes and ModeHud appears
      await drawer.locator('[data-session-id="sess-jp-classroom"] .k-srow-main').click();
      await expect(drawer).toHaveCount(0);
      await expect(page.getByTestId('mode-hud-wrap')).toBeVisible();

      // Open Mistakes mobile Sheet via HUD chip
      await page.locator('.k-hud-mistakes').click();
      await expect(page.getByTestId('sheet-handle')).toBeVisible();
      await expect(page.locator('.km-mistakes')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'sheet-mobile-light');

      // Close sheet via Escape
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('sheet-handle')).toHaveCount(0);

      // Verify HouseRulesModal custom select chevron + zero horizontal overflow on mobile light (390x844)
      await page.locator('.k-role-capsule').click();
      await page.getByTestId('capsule-rules-btn').click();
      await expect(page.getByTestId('house-rules-modal')).toBeVisible();
      const mobileRuleSel = await page.evaluate(() => {
        const sel = document.querySelector<HTMLSelectElement>('[data-testid="rules-add-scope"]');
        const caret = sel?.parentElement?.querySelector<HTMLElement>('.kr-select-caret') ?? null;
        if (!sel || !caret) return null;
        const sRect = sel.getBoundingClientRect();
        const cRect = caret.getBoundingClientRect();
        const cs = getComputedStyle(sel);
        return {
          appearance: cs.appearance,
          padRight: parseFloat(cs.paddingRight),
          caretRightGap: sRect.right - parseFloat(cs.borderRightWidth) - cRect.right,
          caretInsideSelect: cRect.left > sRect.left && cRect.right < sRect.right,
        };
      });
      expect(mobileRuleSel).not.toBeNull();
      expect(mobileRuleSel!.appearance).toBe('none');
      expect(mobileRuleSel!.padRight).toBeGreaterThanOrEqual(30);
      expect(mobileRuleSel!.caretRightGap).toBeGreaterThanOrEqual(8);
      expect(mobileRuleSel!.caretInsideSelect).toBe(true);
      await assertNoHorizontalOverflow(page, 'house-rules-mobile-light');
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('house-rules-modal')).toHaveCount(0);

      errors.assertZeroErrors('hud-drawer-mobile-light');
    } finally {
      await context.close();
    }
  });

  test('@hud-drawer-and-modals guards TRPG ShopSheet buy/restock and ProposalCard confirm against same-frame double-submit on desktop dark & mobile light', async ({
    browser,
    request,
  }) => {
    const relayBase = (process.env.KESOKU_RELAY_DEV || 'http://127.0.0.1:4178').replace(/\/$/, '');
    for (const run of [
      { viewport: 'desktop' as const, colorScheme: 'dark' as const, label: 'shop-proposal-desktop-dark' },
      { viewport: 'mobile' as const, colorScheme: 'light' as const, label: 'shop-proposal-mobile-light' },
    ]) {
      await request.post(`${relayBase}/e2e/stats/reset`);
      const { context, page, errors } = await openKesokuPage(browser, {
        viewport: run.viewport,
        colorScheme: run.colorScheme,
      });

      try {
        if (run.viewport === 'mobile') {
          await page.locator('.k-topbar .k-icon-btn').first().click();
          const drawer = page.locator('.k-drawer[role="dialog"]');
          await expect(drawer).toBeVisible();
          await drawer.locator('[data-session-id="sess-trpg-shop"] .k-srow-main').click();
          await expect(drawer).toHaveCount(0);
        } else {
          await page.locator('[data-session-id="sess-trpg-shop"] .k-srow-main').click();
        }

        // 1. Memory ProposalCard rapid same-frame double-click on "记录到记忆库" sends strictly 1 RPC with zero error toast
        const proposalCard = page.locator('.k-stage .k-proposal').first();
        await expect(proposalCard).toBeVisible();
        await proposalCard.locator('button.k-btn-primary').evaluate((btn: HTMLButtonElement) => {
          btn.click();
          btn.click();
        });
        await expect(page.locator('.k-stage .k-proposal.is-applied').first()).toBeVisible();
        await page.waitForTimeout(100);
        await expect(page.locator('.k-toast.is-err')).toHaveCount(0);
        const afterProposal = await (await request.get(`${relayBase}/e2e/stats`)).json();
        expect(afterProposal.proposalResolve).toBe(1);

        // 2. Open TRPG ShopSheet modal and verify rapid same-frame double-click on Restock sends strictly 1 RPC
        await page.getByTestId('trpg-shop-btn').click();
        const shopSheet = page.getByTestId('trpg-shop-sheet');
        await expect(shopSheet).toBeVisible();
        await expect(page.getByTestId('shop-gold-pill')).toContainText('300');
        await assertNoHorizontalOverflow(page, `${run.label}-open`);

        await page.getByTestId('shop-restock-btn').evaluate((btn: HTMLButtonElement) => {
          btn.click();
          btn.click();
        });
        await expect(shopSheet).toContainText('货架已刷新（第 2 批）');
        await expect(page.getByTestId('shop-restock-btn')).toBeEnabled();
        await expect(shopSheet.locator('.ks-banner.is-err')).toHaveCount(0);
        const afterRestock = await (await request.get(`${relayBase}/e2e/stats`)).json();
        expect(afterRestock.shopRestock).toBe(1);

        // 3. Rapid same-frame double-click on Quick Buy sends strictly 1 checkout RPC and deducts gold once
        await page.getByTestId('shop-buy-sh_w1').evaluate((btn: HTMLButtonElement) => {
          btn.click();
          btn.click();
        });
        await expect(shopSheet).toHaveCount(0);
        await page.waitForTimeout(100);
        await expect(page.locator('.k-toast.is-err')).toHaveCount(0);
        const afterCheckout = await (await request.get(`${relayBase}/e2e/stats`)).json();
        expect(afterCheckout.shopCheckout).toBe(1);

        // Reopen shop to verify item was bought once and gold is 210G (not 120G)
        await page.getByTestId('trpg-shop-btn').click();
        await expect(shopSheet).toBeVisible();
        await expect(page.getByTestId('shop-gold-pill')).toContainText('210');

        const assertCustomSelects = async (rootSelector: string, caretSelector: string, minCount: number, tag: string) => {
          const metrics = await page.evaluate(
            ({ rootSel, caretSel }) => {
              const root = document.querySelector(rootSel);
              if (!root) return [];
              return Array.from(root.querySelectorAll<HTMLSelectElement>('select')).map((sel) => {
                const wrap = sel.parentElement;
                const caret = wrap?.querySelector<HTMLElement>(caretSel) ?? null;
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
            },
            { rootSel: rootSelector, caretSel: caretSelector },
          );
          const visible = metrics.filter((m) => m.visible);
          expect(visible.length, `[${tag}] expected at least ${minCount} visible selects`).toBeGreaterThanOrEqual(minCount);
          for (const m of visible) {
            expect(m.appearance, `[${tag}] native appearance`).toBe('none');
            expect(m.padLeft, `[${tag}] padLeft`).toBeGreaterThanOrEqual(10);
            expect(m.padRight, `[${tag}] padRight`).toBeGreaterThanOrEqual(30);
            expect(m.padRight, `[${tag}] padRight upper`).toBeLessThanOrEqual(36);
            expect(m.hasCaret, `[${tag}] custom caret`).toBe(true);
            expect(m.caretRightGap, `[${tag}] caretRightGap`).toBeGreaterThanOrEqual(8);
            expect(m.caretInsideSelect, `[${tag}] caretInsideSelect`).toBe(true);
          }
        };

        // 4. Verify Shelf, Evolve, and Custom Forge selects use custom chevron with balanced right padding
        await assertCustomSelects('[data-testid="trpg-shop-sheet"]', '.ks-select-caret', 1, `${run.label}-shop-shelf`);
        await shopSheet.getByRole('tab').nth(1).click();
        await expect(page.getByTestId('shop-tab-evolve')).toBeVisible();
        await assertCustomSelects('[data-testid="shop-tab-evolve"]', '.ks-select-caret', 1, `${run.label}-shop-evolve`);

        await shopSheet.getByRole('tab').nth(2).click();
        await expect(page.getByTestId('shop-tab-custom')).toBeVisible();
        // Activate a trigger + damage-share target so all 3 Custom Forge selects are visible and checked
        await page.locator('[data-testid="shop-tab-custom"] .ks-vibes').first().locator('button').nth(1).click();
        await page.locator('[data-testid="shop-custom-share"] .ks-vibes button').nth(1).click();
        await assertCustomSelects('[data-testid="shop-tab-custom"]', '.ks-select-caret', 3, `${run.label}-shop-custom`);
        await assertNoHorizontalOverflow(page, `${run.label}-shop-custom`);
        await captureVibeScoutScreenshot(page, `kesoku-${run.label}`);

        // Close ShopSheet, then open EquipEditSheet from Party panel and verify its custom selects
        await page.keyboard.press('Escape');
        await expect(shopSheet).toHaveCount(0);

        if (run.viewport === 'mobile') {
          await page.getByTestId('mode-hud-wrap').getByRole('button', { name: /小队|Party|パーティ/ }).click();
          await expect(page.getByTestId('equip-edit-accessory')).toBeVisible();
        }
        // Verify TRPG PartyPanel uses monochrome flat vector icons (swords, bag, coins) with zero chrome emojis
        const partyPanel = page.locator('.km-party').first();
        await expect(partyPanel).toBeVisible();
        await expect(partyPanel.locator('[data-ui-icon="swords"]')).toHaveCount(1);
        const partyGold = partyPanel.getByTestId('party-gold-badge');
        await expect(partyGold).toBeVisible();
        await expect(partyGold.locator('[data-ui-icon="coins"]')).toBeVisible();
        expect(await partyPanel.innerText()).not.toMatch(/[💰🎒⚔🔮👹]/u);

        await page.getByTestId('equip-edit-accessory').click();
        const equipSheet = page.getByTestId('equip-edit-sheet');
        await expect(equipSheet).toBeVisible();
        await assertCustomSelects('[data-testid="equip-edit-sheet"]', '.km-eq-select-caret', 3, `${run.label}-equip-edit`);
        await assertNoHorizontalOverflow(page, `${run.label}-equip-edit`);
        await captureVibeScoutScreenshot(page, `kesoku-${run.label}-equip-edit`);
        await page.keyboard.press('Escape');
        await expect(equipSheet).toHaveCount(0);

        errors.assertZeroErrors(run.label);
      } finally {
        await context.close();
      }
    }
  });
});
