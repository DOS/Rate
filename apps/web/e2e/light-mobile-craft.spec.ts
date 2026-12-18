import { expect, test, type Locator, type Page } from '@playwright/test';
import { contrastOf, expectReadable, settled } from './contrast-helpers';

// Visual craft, composited WCAG 2.1 AA contrast (>= 4.5:1), and responsive
// geometry guards for Desktop 1440x900 and Mobile 390x844 across /, /deals,
// and /watchlist (DOS/Rate#4292).

type TouchTargetMetric = {
  text: string;
  height: number;
};

async function measureTouchHeights(
  controls: Locator
): Promise<TouchTargetMetric[]> {
  return controls.evaluateAll((els) =>
    els
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          text: (
            el.textContent?.trim() ||
            el.getAttribute('aria-label')?.trim() ||
            ''
          ).slice(0, 40),
          width: r.width,
          height: r.height,
        };
      })
      .filter((item) => item.width > 0 && item.height > 0)
      .map(({ text, height }) => ({ text, height }))
  );
}

function expectMinTouchHeight(
  metrics: TouchTargetMetric[],
  minHeight: number,
  where: string
) {
  const small = metrics.filter((m) => m.height < minHeight);
  expect(
    small.map((m) => `${m.text}: ${m.height.toFixed(1)}px`),
    `${where}: controls shorter than ${minHeight}px`
  ).toEqual([]);
}

async function assertZeroHorizontalOverflow(
  page: Page,
  viewportWidth: number,
  where: string
) {
  await page.evaluate(() => document.fonts.ready);
  const scrollWidth = await page.evaluate(
    () => document.documentElement.scrollWidth
  );
  expect(scrollWidth, `${where}: horizontal overflow`).toBeLessThanOrEqual(
    viewportWidth
  );
}

async function assertUnobstructedQuickActionStrip(page: Page, where: string) {
  const violations = await page
    .locator('.rate-product-card')
    .evaluateAll((cards) => {
      const issues: string[] = [];
      for (const card of cards) {
        const cardRect = card.getBoundingClientRect();
        if (cardRect.width <= 0 || cardRect.height <= 0) continue;
        const actions = card.querySelector('.rate-product-card-actions');
        const mediaLink = card.querySelector('.rate-product-card-media-link');
        if (!actions || !mediaLink) continue;
        const actionsRect = actions.getBoundingClientRect();
        const mediaRect = mediaLink.getBoundingClientRect();
        const title = (
          card.querySelector('.rate-product-card-title')?.textContent ?? 'card'
        )
          .trim()
          .slice(0, 32);
        if (actionsRect.bottom > mediaRect.top + 1) {
          issues.push(
            `${title}: quick actions bottom (${actionsRect.bottom.toFixed(1)}) overlaps media container top (${mediaRect.top.toFixed(1)})`
          );
        }
        const graphic = mediaLink.querySelector('img, .rate-image-placeholder');
        if (graphic) {
          const graphicRect = graphic.getBoundingClientRect();
          if (
            graphicRect.width > 0 &&
            graphicRect.height > 0 &&
            actionsRect.bottom > graphicRect.top + 1
          ) {
            issues.push(
              `${title}: quick actions bottom (${actionsRect.bottom.toFixed(1)}) overlaps thumbnail top (${graphicRect.top.toFixed(1)})`
            );
          }
        }
      }
      return issues;
    });
  expect(violations, `${where}: quick-action strip clearance`).toEqual([]);
}

async function assertSameLinePriceAndCompactDelta(
  page: Page,
  where: string
): Promise<void> {
  const issues = await page
    .locator('.rate-product-card')
    .evaluateAll((cards) => {
      const list: string[] = [];
      for (const card of cards) {
        const cardRect = card.getBoundingClientRect();
        if (cardRect.width <= 0 || cardRect.height <= 0) continue;
        const delta = card.querySelector(
          '[data-testid="radar-badge"][data-radar-compact="true"]'
        );
        const priceEl = card.querySelector('.rate-product-card-price');
        if (!delta || !priceEl) continue;
        const deltaRect = delta.getBoundingClientRect();
        if (deltaRect.width <= 0 || deltaRect.height <= 0) continue;

        let priceRect = priceEl.getBoundingClientRect();
        for (const node of Array.from(priceEl.childNodes)) {
          if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
            const range = document.createRange();
            range.selectNodeContents(node);
            const textRect = range.getBoundingClientRect();
            if (textRect.width > 0 && textRect.height > 0) {
              priceRect = textRect;
              break;
            }
          }
        }

        const priceCenterY = priceRect.top + priceRect.height / 2;
        const deltaCenterY = deltaRect.top + deltaRect.height / 2;
        const deltaY = Math.abs(priceCenterY - deltaCenterY);
        const title = (
          card.querySelector('.rate-product-card-title')?.textContent ?? 'card'
        )
          .trim()
          .slice(0, 32);

        if (deltaY > 6) {
          list.push(
            `${title}: price and compact delta misaligned (|deltaY|=${deltaY.toFixed(1)}px > 6px)`
          );
        }
        if (deltaRect.left < priceRect.right - 1) {
          list.push(
            `${title}: compact delta left (${deltaRect.left.toFixed(1)}) did not sit inline to the right of price (${priceRect.right.toFixed(1)})`
          );
        }
        if (deltaRect.right > cardRect.right + 1) {
          list.push(
            `${title}: compact delta right (${deltaRect.right.toFixed(1)}) overflowed card right (${cardRect.right.toFixed(1)})`
          );
        }
      }
      return list;
    });
  expect(issues, `${where}: price + compact delta baseline`).toEqual([]);
}

async function assertProductCardControlsContrast(page: Page, where: string) {
  const quickActionMeasures = await contrastOf(
    page.locator('.rate-product-card-actions button')
  );
  expect(
    quickActionMeasures.length,
    `${where}: quick-action buttons measured`
  ).toBeGreaterThanOrEqual(2);
  expectReadable(quickActionMeasures, `${where} quick-action buttons`);

  const ctaMeasures = await contrastOf(
    page.locator('.rate-product-card-cta :is(a, button)')
  );
  expect(
    ctaMeasures.length,
    `${where}: product card CTA controls measured`
  ).toBeGreaterThanOrEqual(2);
  expectReadable(ctaMeasures, `${where} card CTAs`);

  const compactBadges = page.locator(
    '.rate-product-card [data-testid="radar-badge"][data-radar-compact="true"]'
  );
  if ((await compactBadges.count()) > 0) {
    const deltaMeasures = await contrastOf(compactBadges);
    expectReadable(deltaMeasures, `${where} compact price-delta pills`);
  }
}

async function mountWatchlistShoppingIntent(page: Page) {
  await page.waitForLoadState('networkidle');
  const section = page.locator('[data-testid="watchlist-shopping-intent"]');
  const input = page.locator('[data-testid="shopping-intent-input"]');
  await expect(section).toBeVisible();
  await expect(async () => {
    await section.scrollIntoViewIfNeeded();
    await expect(input).toBeVisible({ timeout: 1_500 });
  }).toPass({ timeout: 15_000 });
  await settled(page);
}

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`desktop 1440x900 (${colorScheme} theme)`, () => {
    test.use({ colorScheme, viewport: { width: 1440, height: 900 } });

    test('home layout, sticky navbar, 4-column ProductCard grid, and contrast', async ({
      page,
    }) => {
      const res = await page.goto('/');
      expect(res?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute(
        'data-bs-theme',
        colorScheme
      );
      await settled(page);

      await assertZeroHorizontalOverflow(
        page,
        1440,
        `/ 1440px (${colorScheme})`
      );

      const header = page.locator('header.header').first();
      await expect(header).toBeVisible();
      const headerBox = await header.boundingBox();
      expect(headerBox).not.toBeNull();
      expect(
        Math.round(headerBox!.height),
        `navbar single-row height (${colorScheme})`
      ).toBeLessThanOrEqual(80);

      const cards = page.locator('.rate-product-card');
      await expect(cards.first()).toBeVisible();
      const cardBoxes = await cards.evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        })
      );
      expect(
        cardBoxes.length,
        'featured ProductCards rendered'
      ).toBeGreaterThan(0);

      if (cardBoxes.length >= 4) {
        const rowTop = cardBoxes[0]!.y;
        for (let i = 1; i < 4; i += 1) {
          expect(
            Math.abs(cardBoxes[i]!.y - rowTop),
            `card ${i + 1} aligns on row 1 (${colorScheme})`
          ).toBeLessThanOrEqual(2);
          expect(
            cardBoxes[i]!.x,
            `card ${i + 1} sits to the right of card ${i} (${colorScheme})`
          ).toBeGreaterThan(cardBoxes[i - 1]!.x);
        }
        if (cardBoxes.length >= 5) {
          expect(
            cardBoxes[4]!.y,
            `card 5 wraps to row 2 in 4-column grid (${colorScheme})`
          ).toBeGreaterThan(rowTop + 20);
        }
      }

      await assertUnobstructedQuickActionStrip(
        page,
        `/ 1440px (${colorScheme})`
      );
      await assertSameLinePriceAndCompactDelta(
        page,
        `/ 1440px (${colorScheme})`
      );
      await assertProductCardControlsContrast(
        page,
        `/ 1440px (${colorScheme})`
      );

      // Scroll down to verify sticky navbar stays pinned and single-row.
      await page.evaluate(() => window.scrollTo(0, 400));
      await expect(header).toHaveClass(/header-fixed/);
      const stickyBox = await header.boundingBox();
      expect(stickyBox).not.toBeNull();
      expect(Math.abs(stickyBox!.y)).toBeLessThanOrEqual(1);
      expect(Math.round(stickyBox!.height)).toBeLessThanOrEqual(80);
    });

    test('/deals Shopping Intent strip contrast', async ({ page }) => {
      const res = await page.goto('/deals');
      expect(res?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute(
        'data-bs-theme',
        colorScheme
      );
      await settled(page);

      const strip = page.locator('[data-testid="deals-shopping-intent-strip"]');
      await expect(strip).toBeVisible();
      const measures = await contrastOf(
        strip.locator(':is(a, button, [data-slot="badge"])')
      );
      expect(
        measures.length,
        `/deals Shopping Intent controls (${colorScheme})`
      ).toBeGreaterThanOrEqual(4);
      expectReadable(measures, `/deals Shopping Intent strip (${colorScheme})`);
    });

    test('/watchlist Shopping Intent submit CTA and presets contrast', async ({
      page,
    }) => {
      const res = await page.goto('/watchlist');
      expect(res?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute(
        'data-bs-theme',
        colorScheme
      );

      await mountWatchlistShoppingIntent(page);

      const input = page.locator('[data-testid="shopping-intent-input"]');
      const submitBtn = page.locator(
        '[data-testid="shopping-intent-submit-btn"]'
      );
      await input.fill('laptop 16gb duoi 20 trieu');
      await expect(submitBtn).toBeEnabled();
      await settled(page);

      const measures = await contrastOf(
        page.locator(
          '[data-testid="shopping-intent-submit-btn"], [data-testid="shopping-intent-presets"] button'
        )
      );
      expect(
        measures.length,
        `/watchlist Shopping Intent CTA and presets (${colorScheme})`
      ).toBeGreaterThanOrEqual(4);
      expectReadable(
        measures,
        `/watchlist Shopping Intent controls (${colorScheme})`
      );
    });
  });

  test.describe(`mobile 390x844 (${colorScheme} theme)`, () => {
    test.use({ colorScheme, viewport: { width: 390, height: 844 } });

    test('home zero overflow, quick-action clearance, touch targets, baseline, and contrast', async ({
      page,
    }) => {
      const res = await page.goto('/');
      expect(res?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute(
        'data-bs-theme',
        colorScheme
      );
      await settled(page);

      await assertZeroHorizontalOverflow(
        page,
        390,
        `/ mobile 390px (${colorScheme})`
      );
      await expect(page.locator('.rate-product-card').first()).toBeVisible();

      await assertUnobstructedQuickActionStrip(
        page,
        `/ mobile 390px (${colorScheme})`
      );
      await assertSameLinePriceAndCompactDelta(
        page,
        `/ mobile 390px (${colorScheme})`
      );

      const ctaHeights = await measureTouchHeights(
        page.locator('.rate-product-card-cta :is(a, button)')
      );
      expect(
        ctaHeights.length,
        `mobile ProductCard CTAs (${colorScheme})`
      ).toBeGreaterThanOrEqual(2);
      expectMinTouchHeight(
        ctaHeights,
        36,
        `/ mobile 390px ProductCard CTAs (${colorScheme})`
      );

      await assertProductCardControlsContrast(
        page,
        `/ mobile 390px (${colorScheme})`
      );
    });

    test('/deals zero overflow, Shopping Intent touch targets >= 44px, and contrast', async ({
      page,
    }) => {
      const res = await page.goto('/deals');
      expect(res?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute(
        'data-bs-theme',
        colorScheme
      );
      await settled(page);

      await assertZeroHorizontalOverflow(
        page,
        390,
        `/deals mobile 390px (${colorScheme})`
      );

      const strip = page.locator('[data-testid="deals-shopping-intent-strip"]');
      await expect(strip).toBeVisible();

      const interactiveControls = strip.locator(':is(a, button)');
      const touchHeights = await measureTouchHeights(interactiveControls);
      expect(
        touchHeights.length,
        `/deals mobile Shopping Intent interactive controls (${colorScheme})`
      ).toBeGreaterThanOrEqual(4);
      expectMinTouchHeight(
        touchHeights,
        44,
        `/deals mobile 390px Shopping Intent controls (${colorScheme})`
      );

      const contrastMeasures = await contrastOf(
        strip.locator(':is(a, button, [data-slot="badge"])')
      );
      expect(
        contrastMeasures.length,
        `/deals mobile Shopping Intent contrast controls (${colorScheme})`
      ).toBeGreaterThanOrEqual(4);
      expectReadable(
        contrastMeasures,
        `/deals mobile 390px Shopping Intent strip (${colorScheme})`
      );
    });

    test('/watchlist zero overflow, Shopping Intent touch targets >= 44px, and contrast', async ({
      page,
    }) => {
      const res = await page.goto('/watchlist');
      expect(res?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute(
        'data-bs-theme',
        colorScheme
      );

      await mountWatchlistShoppingIntent(page);
      await assertZeroHorizontalOverflow(
        page,
        390,
        `/watchlist mobile 390px (${colorScheme})`
      );

      const input = page.locator('[data-testid="shopping-intent-input"]');
      const submitBtn = page.locator(
        '[data-testid="shopping-intent-submit-btn"]'
      );
      await input.fill('laptop 16gb duoi 20 trieu');
      await expect(submitBtn).toBeEnabled();
      await settled(page);

      const intentControls = page.locator(
        '[data-testid="shopping-intent-submit-btn"], [data-testid="shopping-intent-presets"] button'
      );
      const touchHeights = await measureTouchHeights(intentControls);
      expect(
        touchHeights.length,
        `/watchlist mobile Shopping Intent controls (${colorScheme})`
      ).toBeGreaterThanOrEqual(4);
      expectMinTouchHeight(
        touchHeights,
        44,
        `/watchlist mobile 390px Shopping Intent controls (${colorScheme})`
      );

      const contrastMeasures = await contrastOf(intentControls);
      expect(
        contrastMeasures.length,
        `/watchlist mobile Shopping Intent contrast controls (${colorScheme})`
      ).toBeGreaterThanOrEqual(4);
      expectReadable(
        contrastMeasures,
        `/watchlist mobile 390px Shopping Intent controls (${colorScheme})`
      );
    });
  });
}
