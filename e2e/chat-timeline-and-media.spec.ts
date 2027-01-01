import { expect, test } from '@playwright/test';
import {
  assertNoHorizontalOverflow,
  captureVibeScoutScreenshot,
  openKesokuPage,
} from './helpers/kesoku';

test.describe('Chat Timeline, KaTeX, Media & Composer IME Guard', () => {
  test('@chat-timeline-and-media renders Markdown, KaTeX math, ready & pending media, lightbox, IME-safe composer, and zero protocol jargon on desktop light', async ({
    browser,
  }) => {
    const { context, page, errors } = await openKesokuPage(browser, {
      viewport: 'desktop',
      colorScheme: 'light',
    });

    try {
      await page.locator('[data-session-id="sess-math-media"] .k-srow-main').click();
      const finalRow = page.locator('[data-msg-key="m_math_a_final"]');
      await expect(finalRow).toBeVisible();

      // Markdown structure (heading, table, code block; Markdown.tsx shifts ## -> h3)
      await expect(finalRow.locator('h3')).toContainText('高斯积分与质能关系');
      await expect(finalRow.locator('table')).toBeVisible();
      await expect(finalRow.locator('pre code')).toContainText('gaussianHalf');

      // KaTeX inline & display formulas render cleanly with zero fallback errors
      await expect(finalRow.locator('.k-math-inline .katex')).toBeVisible();
      await expect(finalRow.locator('.k-math-block .katex')).toBeVisible();
      await expect(finalRow.locator('.k-math-fallback')).toHaveCount(0);

      // Ready image loads from isolated 127.0.0.1 /local-media endpoint
      const img = finalRow.locator('.k-media-img img');
      await expect(img).toBeVisible();
      await expect.poll(async () => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);

      // Pending media placeholder renders pending indicator (never failed state)
      await expect(finalRow.locator('.k-media-failed')).toHaveCount(0);

      // Zero raw protocol envelope or template jargon leaks in visible timeline text
      const visibleText = await page.locator('.k-stage').innerText();
      expect(visibleText).not.toMatch(/"reply_to"|"session_id"|"client_msg_id"|\[object Object\]|\bundefined\b|\bNaN\b/);

      await assertNoHorizontalOverflow(page, 'chat-desktop-light');
      await captureVibeScoutScreenshot(page, 'kesoku-chat-desktop-light');

      // Lightbox open & close
      await finalRow.locator('.k-media-img').click();
      await expect(page.getByTestId('imgview-frame')).toBeVisible();
      await page.getByTestId('imgview-close-btn').click();
      await expect(page.getByTestId('imgview-frame')).toHaveCount(0);

      // Composer IME composition Enter guard: Ctrl+Enter while isComposing=true MUST NOT send
      const composer = page.locator('.k-composer-input');
      await composer.fill('验证输入法合成回车守卫');
      const countBeforeIme = await page.locator('.k-row-user').count();
      await composer.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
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
      await page.waitForTimeout(120);
      expect(await page.locator('.k-row-user').count()).toBe(countBeforeIme);
      await expect(composer).toHaveValue('验证输入法合成回车守卫');

      // Real send works cleanly after composition ends
      await composer.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      });
      await page.locator('.k-composer-send').click();
      await expect(page.locator('.k-row-assistant').last()).toContainText('验证输入法合成回车守卫');
      await expect(composer).toHaveValue('');

      await assertNoHorizontalOverflow(page, 'chat-desktop-after-send');

      // Restricted embedded iframe clipboard fallback: when navigator.clipboard.writeText rejects,
      // NotesPanel copy must fall back to document.execCommand('copy') and show inline button copied state
      // without floating an overlay toast over the chat timeline.
      await page.getByTestId('inspector-tab-notes').click();
      await expect(page.getByTestId('notes-panel')).toBeVisible();
      await page.locator('.k-notes-input').fill('受限环境剪贴板兜底验证');
      await page.getByTestId('notes-add-btn').click();
      await expect(page.getByTestId('note-card')).toHaveCount(1);
      await page.evaluate(() => {
        (window as unknown as { __execCopyCalls?: string[] }).__execCopyCalls = [];
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: () => Promise.reject(new DOMException('Clipboard blocked in iframe', 'NotAllowedError')),
          },
        });
        const orig = document.execCommand?.bind(document);
        document.execCommand = ((cmd: string) => {
          (window as unknown as { __execCopyCalls?: string[] }).__execCopyCalls?.push(cmd);
          if (cmd === 'copy') return true;
          return orig ? orig(cmd) : false;
        }) as typeof document.execCommand;
      });
      const noteCopyBtn = page.locator('[data-testid="note-card"]').getByTestId('note-copy-btn');
      await noteCopyBtn.click();
      await expect(noteCopyBtn).toHaveAttribute('data-copied', 'true');
      await expect(noteCopyBtn.locator('[data-ui-icon="check"]')).toBeVisible();
      await expect(page.locator('.k-toast', { hasText: '已复制到剪贴板' })).toHaveCount(0);
      await expect(page.locator('.k-toast.is-error', { hasText: '复制失败' })).toHaveCount(0);
      const copyFallbackCalls = await page.evaluate(
        () => (window as unknown as { __execCopyCalls?: string[] }).__execCopyCalls ?? [],
      );
      expect(copyFallbackCalls).toContain('copy');
      await assertNoHorizontalOverflow(page, 'notes-clipboard-desktop-light');

      // Verify structured cards (MenuReview, DirectionCard, Translation, Breakdown, TypeChart, Bilingual LexCard)
      // render flat monochrome vector icons with zero chrome emojis and zero overflow on desktop light.
      await page.locator('[data-session-id="sess-travel"] .k-srow-main').click();
      await expect(page.locator('[data-card-kind="menu_review"]')).toBeVisible();
      await expect(page.locator('[data-card-kind="menu_review"] [data-ui-icon="utensils"]')).toBeVisible();
      await expect(page.locator('[data-card-kind="menu_review"] [data-ui-icon="alert"]')).toBeVisible();
      await expect(page.locator('[data-card-kind="menu_review"] [data-ui-icon="receipt"]')).toBeVisible();
      await expect(page.locator('[data-card-kind="direction_card"] [data-ui-icon="location"]')).toBeVisible();
      await expect(page.locator('[data-card-kind="direction_card"] [data-ui-icon="maximize"]')).toBeVisible();
      await expect(page.locator('[data-card-kind="translation"] [data-ui-icon="copy"]')).toBeVisible();
      await expect(page.locator('[data-card-kind="translation"] [data-ui-icon="volume"]')).toBeVisible();
      await expect(page.locator('[data-card-kind="breakdown"] [data-ui-icon="search"]')).toBeVisible();
      await expect(page.locator('[data-card-kind="breakdown"] [data-ui-icon="book"]')).toBeVisible();
      await expect(page.locator('[data-card-kind="breakdown"] [data-ui-icon="spark"]')).toBeVisible();
      await expect(page.locator('[data-card-kind="pkmn_type_chart"] [data-ui-icon="shield"]')).toBeVisible();
      await expect(page.locator('[data-card-kind="pkmn_type_chart"] [data-ui-icon="swords"]').first()).toBeVisible();
      await expect(page.locator('[data-card-kind="pkmn_type_chart"] [data-ui-icon="alert"]')).toBeVisible();
      // Tap word in bilingual card -> desktop inspector LexCard renders book/spark vector icons without emojis,
      // and the active ruby word selection box fully encloses its <rt> furigana with clear breathing room.
      const firstRubyWord = page.locator('.k-bi .k-word.has-ruby').first();
      await firstRubyWord.click();
      await expect(firstRubyWord).toHaveClass(/is-active/);
      await expect(page.locator('.k-col-right .k-lex [data-ui-icon="book"]')).toBeVisible();
      await expect(page.locator('.k-col-right .k-lex [data-ui-icon="spark"]')).toBeVisible();
      const furiganaMetrics = await firstRubyWord.evaluate((word) => {
        const rt = word.querySelector('rt');
        const ruby = word.querySelector('ruby');
        const bi = word.closest('.k-bi');
        if (!rt || !ruby || !bi) return null;
        const w = word.getBoundingClientRect();
        const r = rt.getBoundingClientRect();
        const c = bi.getBoundingClientRect();
        const baseRange = document.createRange();
        const baseText = Array.from(ruby.childNodes).find((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim());
        let baseBottomGap = 0;
        if (baseText) {
          baseRange.selectNodeContents(baseText);
          baseBottomGap = w.bottom - baseRange.getBoundingClientRect().bottom;
        }
        return {
          topGap: r.top - w.top,
          baseBottomGap,
          insideCardTop: w.top - c.top,
          wordHeight: w.height,
          rtHeight: r.height,
        };
      });
      expect(furiganaMetrics).not.toBeNull();
      expect(furiganaMetrics!.topGap).toBeGreaterThanOrEqual(2);
      expect(furiganaMetrics!.baseBottomGap).toBeGreaterThanOrEqual(2);
      expect(furiganaMetrics!.insideCardTop).toBeGreaterThanOrEqual(0);

      const travelStageText = await page.locator('.k-stage').innerText();
      expect(travelStageText).not.toMatch(/\p{Extended_Pictographic}/u);
      const rightLexText = await page.locator('.k-col-right .k-lex').innerText();
      expect(rightLexText).not.toMatch(/\p{Extended_Pictographic}/u);
      await assertNoHorizontalOverflow(page, 'cards-desktop-light');
      await captureVibeScoutScreenshot(page, 'kesoku-cards-desktop-light');

      // Copy button on Translation card uses inline copied state without floating a toast over DirectionCard,
      // and keeps green copied styling even while hovered on desktop.
      const trCopyBtn = page.locator('[data-card-kind="translation"]').getByTestId('tr-copy-btn');
      await trCopyBtn.click();
      await expect(trCopyBtn).toHaveAttribute('data-copied', 'true');
      await expect(trCopyBtn.locator('[data-ui-icon="check"]')).toBeVisible();
      await expect(page.locator('.k-toast')).toHaveCount(0);

      // Ruby word inside Translation card also encloses <rt> with clear breathing room.
      const trRubyWord = page.locator('[data-card-kind="translation"] .k-word.has-ruby').first();
      await trRubyWord.click();
      await expect(trRubyWord).toHaveClass(/is-active/);
      const trRubyGap = await trRubyWord.evaluate((word) => {
        const rt = word.querySelector('rt');
        return rt ? rt.getBoundingClientRect().top - word.getBoundingClientRect().top : -1;
      });
      expect(trRubyGap).toBeGreaterThanOrEqual(2);

      // Even when a global floating toast IS active (e.g. model change), it stays in the desktop bottom-right
      // corner and never overlaps DirectionCard main text or the center chat column.
      await page.locator('.k-model-capsule').click();
      await page.locator('.k-sheet .k-model-cell:not(:disabled)').last().click();
      await expect(page.locator('.k-toast').first()).toBeVisible();
      const toastOverlap = await page.evaluate(() => {
        const toast = document.querySelector<HTMLElement>('.k-toast');
        const dir = document.querySelector<HTMLElement>('[data-card-kind="direction_card"]');
        const stage = document.querySelector<HTMLElement>('.k-col-center');
        if (!toast || !dir || !stage) return null;
        const t = toast.getBoundingClientRect();
        const d = dir.getBoundingClientRect();
        const s = stage.getBoundingClientRect();
        const intersects = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        return {
          overlapsDirectionCard: intersects(t, d),
          overlapsCenterCol: intersects(t, s),
        };
      });
      expect(toastOverlap).not.toBeNull();
      expect(toastOverlap!.overlapsDirectionCard).toBe(false);
      expect(toastOverlap!.overlapsCenterCol).toBe(false);

      errors.assertZeroErrors('chat-timeline-desktop');
    } finally {
      await context.close();
    }
  });

  test('@chat-timeline-and-media renders cleanly on mobile dark (390x844) with zero horizontal overflow', async ({
    browser,
  }) => {
    const { context, page, errors } = await openKesokuPage(browser, {
      viewport: 'mobile',
      colorScheme: 'dark',
    });

    try {
      // Open math/media session directly from Launchpad resume row
      await page.locator('.k-resume-row', { hasText: '高斯积分与公式笔记' }).click();
      const finalRow = page.locator('[data-msg-key="m_math_a_final"]');
      await expect(finalRow).toBeVisible();
      await expect(finalRow.locator('.k-math-block .katex')).toBeVisible();

      const resolvedTheme = await page.evaluate(() => document.documentElement.dataset.resolvedTheme);
      expect(resolvedTheme).toBe('dark');

      // Mobile user bubble keeps comfortable right margin aligned with timeline content gutter
      const mobileLayout = await page.evaluate(() => {
        const bubble = document.querySelector<HTMLElement>('[data-msg-key="m_math_u_final"] .k-bubble-user');
        const tableWrap = document.querySelector<HTMLElement>('[data-msg-key="m_math_a_final"] .k-table-wrap');
        const pre = document.querySelector<HTMLElement>('[data-msg-key="m_math_a_final"] pre.k-code');
        const code = pre?.querySelector<HTMLElement>('code') ?? null;
        if (!bubble || !tableWrap || !pre || !code) return null;
        const bRect = bubble.getBoundingClientRect();
        const tRect = tableWrap.getBoundingClientRect();
        const codeStyle = getComputedStyle(code);
        const padLeft = parseFloat(codeStyle.paddingLeft);
        const padRight = parseFloat(codeStyle.paddingRight);
        // Measure trailing buffer when scrolled to the far right edge
        pre.scrollLeft = pre.scrollWidth;
        const preRect = pre.getBoundingClientRect();
        const codeRect = code.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(code);
        const textRect = range.getBoundingClientRect();
        const scrolledTrailingGap = preRect.right - parseFloat(getComputedStyle(pre).borderRightWidth) - textRect.right;
        pre.scrollLeft = 0;
        return {
          vw: window.innerWidth,
          bubbleRightGap: window.innerWidth - bRect.right,
          tableRightGap: window.innerWidth - tRect.right,
          padLeft,
          padRight,
          codeWidth: codeRect.width,
          textWidth: textRect.width,
          scrolledTrailingGap,
        };
      });
      expect(mobileLayout).not.toBeNull();
      expect(mobileLayout!.bubbleRightGap).toBeGreaterThanOrEqual(13);
      expect(Math.abs(mobileLayout!.bubbleRightGap - mobileLayout!.tableRightGap)).toBeLessThanOrEqual(1.5);
      expect(mobileLayout!.padLeft).toBeGreaterThanOrEqual(12);
      expect(mobileLayout!.padRight).toBeGreaterThanOrEqual(12);
      expect(mobileLayout!.codeWidth).toBeGreaterThanOrEqual(mobileLayout!.textWidth + 22);
      expect(mobileLayout!.scrolledTrailingGap).toBeGreaterThanOrEqual(11);

      await assertNoHorizontalOverflow(page, 'chat-mobile-dark');
      await captureVibeScoutScreenshot(page, 'kesoku-chat-mobile-dark');

      // Verify structured cards & inline bilingual LexCard on mobile dark (390x844) have zero emojis and zero overflow
      await page.locator('.k-topbar .k-icon-btn').first().click();
      const drawer = page.locator('.k-drawer[role="dialog"]');
      await expect(drawer).toBeVisible();
      await drawer.locator('[data-session-id="sess-travel"] .k-srow-main').click();
      await expect(drawer).toHaveCount(0);
      await expect(page.locator('[data-card-kind="menu_review"]')).toBeVisible();
      const mobileRubyWord = page.locator('.k-bi .k-word.has-ruby').first();
      await mobileRubyWord.click();
      await expect(mobileRubyWord).toHaveClass(/is-active/);
      const mobileFurigana = await mobileRubyWord.evaluate((word) => {
        const rt = word.querySelector('rt');
        if (!rt) return null;
        return { topGap: rt.getBoundingClientRect().top - word.getBoundingClientRect().top };
      });
      expect(mobileFurigana).not.toBeNull();
      expect(mobileFurigana!.topGap).toBeGreaterThanOrEqual(2);
      await expect(page.locator('.k-lex [data-ui-icon="book"]')).toBeVisible();
      await expect(page.locator('.k-lex [data-ui-icon="spark"]')).toBeVisible();
      expect(await page.locator('.k-stage').innerText()).not.toMatch(/\p{Extended_Pictographic}/u);
      await assertNoHorizontalOverflow(page, 'cards-mobile-dark');
      await captureVibeScoutScreenshot(page, 'kesoku-cards-mobile-dark');

      // Mobile toast anchors below TopBar/ModeHud and never overlaps a DirectionCard positioned at the bottom.
      await page.locator('[data-card-kind="direction_card"]').scrollIntoViewIfNeeded();
      await page.locator('.k-model-capsule').click();
      await page.locator('.k-sheet .k-model-cell:not(:disabled)').last().click();
      await expect(page.locator('.k-toast').first()).toBeVisible();
      const mobileToastMetrics = await page.evaluate(() => {
        const toast = document.querySelector<HTMLElement>('.k-toast');
        const topbar = document.querySelector<HTMLElement>('.k-topbar');
        const hud = document.querySelector<HTMLElement>('[data-testid="mode-hud-wrap"]');
        const dir = document.querySelector<HTMLElement>('[data-card-kind="direction_card"] .kc-show-headline');
        if (!toast || !topbar || !dir) return null;
        const t = toast.getBoundingClientRect();
        const tb = topbar.getBoundingClientRect();
        const d = dir.getBoundingClientRect();
        const hudVisible = hud && !hud.classList.contains('is-collapsed') ? hud.getBoundingClientRect() : null;
        const intersects = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        return {
          belowTopBar: t.top >= tb.bottom,
          overlapsVisibleHud: hudVisible ? intersects(t, hudVisible) : false,
          overlapsDirectionHeadline: intersects(t, d),
        };
      });
      expect(mobileToastMetrics).not.toBeNull();
      expect(mobileToastMetrics!.belowTopBar).toBe(true);
      expect(mobileToastMetrics!.overlapsVisibleHud).toBe(false);
      expect(mobileToastMetrics!.overlapsDirectionHeadline).toBe(false);

      // Chat media picker ("添加图片") auto-dismisses immediately after choosing an image and stages it in Composer.
      await page.locator('.k-composer-cam').click();
      await expect(page.getByTestId('media-picker-sheet')).toBeVisible();
      const [fileChooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        page.getByTestId('media-tile-gallery').click(),
      ]);
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      );
      await fileChooser.setFiles({ name: 'picked.png', mimeType: 'image/png', buffer: tinyPng });
      await expect(page.getByTestId('media-picker-sheet')).toHaveCount(0);
      await expect(page.locator('.k-composer-files .k-thumb')).toHaveCount(1);
      errors.assertZeroErrors('chat-timeline-mobile-dark');
    } finally {
      await context.close();
    }
  });
});
