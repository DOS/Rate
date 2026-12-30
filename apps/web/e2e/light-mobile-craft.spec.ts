import { expect, test, type Locator, type Page } from '@playwright/test';
import { contrastOf, expectReadable, settled } from './contrast-helpers';

// Visual craft, composited WCAG 2.1 AA contrast (>= 4.5:1), and responsive
// geometry guards for Desktop 1440x900 and Mobile 390x844 across /, /deals,
// /watchlist, and the Compare Tray -> /compare flow (DOS/Rate#4292, #4308, #4315).

async function waitForFullyOpaque(locator: Locator, where: string) {
  await expect
    .poll(
      async () =>
        locator.evaluateAll((els) => {
          const visible = els.filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          if (visible.length === 0) return 'no visible elements';
          for (const el of visible) {
            for (let n: Element | null = el; n; n = n.parentElement) {
              const opacity = Number(getComputedStyle(n).opacity);
              if (!Number.isFinite(opacity) || opacity < 0.999) {
                const tag = n.tagName.toLowerCase();
                const testId = n.getAttribute('data-testid');
                return `opacity=${opacity} on ${tag}${testId ? `[data-testid="${testId}"]` : ''}`;
              }
              if (typeof n.getAnimations === 'function') {
                const active = n.getAnimations().find((anim) => {
                  // Ignore scroll-driven animations (e.g. .scrollFadeX ScrollTimeline)
                  // whose playState remains "running" indefinitely while idle.
                  if (anim.timeline !== document.timeline) return false;
                  if (anim.playState !== 'running' && !anim.pending) {
                    return false;
                  }
                  const iterations = anim.effect?.getTiming().iterations;
                  return iterations !== Infinity;
                });
                if (active) {
                  const tag = n.tagName.toLowerCase();
                  const testId = n.getAttribute('data-testid');
                  const animName =
                    'animationName' in active &&
                    typeof active.animationName === 'string'
                      ? active.animationName
                      : active.id || 'transition';
                  return `anim=${animName} on ${tag}${testId ? `[data-testid="${testId}"]` : ''}`;
                }
              }
            }
          }
          return 'ready';
        }),
      {
        message: `${where}: wait for computed opacity === 1 and finite animations to finish`,
        timeout: 3_000,
      }
    )
    .toBe('ready');
}

const COMPARE_TRAY_SEED_ITEMS = [
  {
    slug: 'iphone-16-pro-max-256gb',
    name: 'iPhone 16 Pro Max 256GB',
    brand: 'Apple',
    min_price: 28990000,
    thumbnail: null,
    categorySlug: 'smartphones',
  },
  {
    slug: 'samsung-galaxy-s25-ultra-256gb',
    name: 'Samsung Galaxy S25 Ultra 256GB',
    brand: 'Samsung',
    min_price: 26490000,
    thumbnail: null,
    categorySlug: 'smartphones',
  },
];

async function seedCompareTrayOnce(page: Page) {
  await page.addInitScript((serialized) => {
    try {
      if (window.sessionStorage.getItem('__e2e_compare_tray_seeded') === '1') {
        return;
      }
      window.localStorage.setItem('rate_compare_tray_v1', serialized);
      window.sessionStorage.setItem('__e2e_compare_tray_seeded', '1');
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  }, JSON.stringify(COMPARE_TRAY_SEED_ITEMS));
}

async function revealBackToTop(page: Page) {
  const scrollable = await page.evaluate(
    () => document.documentElement.scrollHeight - window.innerHeight
  );
  if (scrollable <= 900) return false;
  await page.evaluate(() => {
    window.scrollTo({
      top: Math.min(
        document.documentElement.scrollHeight - window.innerHeight,
        Math.max(window.innerHeight * 1.5, 1400)
      ),
      behavior: 'instant',
    });
  });
  await page.waitForTimeout(150);
  await page.evaluate(() => {
    window.scrollBy({ top: -180, behavior: 'instant' });
  });
  await page.waitForTimeout(250);
  return true;
}

async function assertBoxesDisjoint(
  first: Locator,
  second: Locator,
  where: string
) {
  const a = await first.boundingBox();
  const b = await second.boundingBox();
  if (
    !a ||
    !b ||
    a.width < 20 ||
    a.height < 20 ||
    b.width < 20 ||
    b.height < 20
  ) {
    return;
  }
  const overlapsX = a.x < b.x + b.width - 1 && a.x + a.width > b.x + 1;
  const overlapsY = a.y < b.y + b.height - 1 && a.y + a.height > b.y + 1;
  expect(
    overlapsX && overlapsY,
    `${where}: boxes overlapped (tray=${JSON.stringify(a)}, ft-top=${JSON.stringify(b)})`
  ).toBe(false);
}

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
        if (delta.getAttribute('data-radar-verdict') === 'fake_sale_trap') {
          const text = (delta.textContent ?? '').trim();
          if (/^\+\d/.test(text)) {
            list.push(
              `${title}: compact fake_sale_trap badge must include a visible label, not bare "${text}" (#4469)`
            );
          }
          if (/[\p{Extended_Pictographic}]/u.test(text)) {
            list.push(
              `${title}: compact fake_sale_trap badge must omit emojis ("${text}") (#4469)`
            );
          }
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

  const titleLinkMeasures = await contrastOf(
    page.locator('.rate-product-card-title a')
  );
  expect(
    titleLinkMeasures.length,
    `${where}: product card title links measured`
  ).toBeGreaterThanOrEqual(1);
  expectReadable(titleLinkMeasures, `${where} card title links`);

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

    test('Compare Tray to /compare flow, sticky header, winner contrast, and Clear All', async ({
      page,
    }) => {
      await seedCompareTrayOnce(page);
      const dealsRes = await page.goto('/deals');
      expect(dealsRes?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute(
        'data-bs-theme',
        colorScheme
      );
      await settled(page);

      const trayBar = page.getByTestId('compare-tray-bar');
      await expect(trayBar).toBeVisible();
      const trayCard = trayBar.locator('[data-slot="card"]').first();
      await expect(trayCard).toBeVisible();
      await waitForFullyOpaque(
        trayCard,
        `desktop CompareTray (${colorScheme})`
      );

      const trayBox = await trayCard.boundingBox();
      expect(trayBox).not.toBeNull();
      expect(trayBox!.x).toBeGreaterThanOrEqual(0);
      expect(trayBox!.x + trayBox!.width).toBeLessThanOrEqual(1440.5);

      const trayMeasures = await contrastOf(
        trayBar.locator(
          ':is(a[data-slot="button"], button, [data-slot="badge"])'
        )
      );
      expect(
        trayMeasures.length,
        `desktop CompareTray controls (${colorScheme})`
      ).toBeGreaterThanOrEqual(3);
      expectReadable(trayMeasures, `desktop CompareTray (${colorScheme})`);

      if (await revealBackToTop(page)) {
        const backToTop = page.locator('.ft-top').first();
        if (await backToTop.isVisible()) {
          await assertBoxesDisjoint(
            trayCard,
            backToTop,
            `desktop 1440px CompareTray vs .ft-top (${colorScheme})`
          );
        }
      }

      // Handoff from CompareTray CTA -> /compare
      const compareCta = trayBar
        .locator('a[data-slot="button"][href^="/compare"]')
        .first();
      await expect(compareCta).toBeVisible();
      await compareCta.click();
      await expect(page).toHaveURL(/\/compare\?/);
      await expect(page).toHaveURL(/iphone-16-pro-max-256gb/);
      await expect(page).toHaveURL(/samsung-galaxy-s25-ultra-256gb/);
      await expect(
        page.locator('[data-lazy-section="compare-hub"]')
      ).toHaveAttribute('data-compare-hub-hydrated', 'true');
      await settled(page);

      await assertZeroHorizontalOverflow(
        page,
        1440,
        `/compare 1440px (${colorScheme})`
      );

      // Exact 2 items handed off (no stale extras) and strict 5-star UI only.
      await expect(page.locator('table thead .rate-remove-target')).toHaveCount(
        2
      );
      await expect(page.locator('main')).not.toContainText(
        /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/
      );

      const clearAllBtn = page.getByTestId('compare-clear-all-btn');
      await expect(clearAllBtn).toBeVisible();

      const compareMeasures = await contrastOf(
        page.locator(
          '[data-testid="compare-clear-all-btn"], table thead a[data-slot="link"], table thead .rate-remove-dot, table thead [data-compare-slot-trigger="replace"], table tbody td[data-compare-winner="true"], table tbody td[data-compare-winner="true"] [data-slot="badge"]'
        )
      );
      expect(
        compareMeasures.length,
        `/compare desktop contrast targets (${colorScheme})`
      ).toBeGreaterThanOrEqual(6);
      expectReadable(
        compareMeasures,
        `/compare desktop 1440px (${colorScheme})`
      );

      // Scroll past thead to verify sticky header craft & contrast.
      const expandBtn = page.getByTestId('compare-spec-collapse-btn');
      if (await expandBtn.isVisible()) {
        await expandBtn.click();
        await expect(expandBtn).toHaveAttribute('aria-expanded', 'true');
      }
      await page.evaluate(() => {
        const thead = document.querySelector('table thead');
        if (!thead) return;
        const rect = thead.getBoundingClientRect();
        window.scrollTo({
          top: Math.max(0, window.scrollY + rect.bottom + 140),
          behavior: 'instant',
        });
      });

      const stickyHeader = page.getByTestId('compare-sticky-header');
      await expect(stickyHeader).toBeVisible();
      await expect(stickyHeader.getByTestId('compare-sticky-col')).toHaveCount(
        2
      );
      await expect(stickyHeader).not.toContainText(
        /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/
      );
      await assertZeroHorizontalOverflow(
        page,
        1440,
        `/compare sticky header 1440px (${colorScheme})`
      );

      const stickyControls = stickyHeader.locator(
        'a[data-slot="link"], button[aria-label], [data-testid="compare-sticky-discount-delta"]'
      );
      await waitForFullyOpaque(
        stickyControls,
        `/compare sticky header 1440px (${colorScheme})`
      );
      const stickyMeasures = await contrastOf(stickyControls);
      expect(
        stickyMeasures.length,
        `/compare sticky header controls (${colorScheme})`
      ).toBeGreaterThanOrEqual(4);
      expectReadable(
        stickyMeasures,
        `/compare sticky header 1440px (${colorScheme})`
      );

      // One-click Clear All resets /compare to empty=1 and clears tray storage.
      await page.evaluate(() =>
        window.scrollTo({ top: 0, behavior: 'instant' })
      );
      await clearAllBtn.click();
      await expect(page).toHaveURL(/empty=1/);
      await expect(
        page.getByTestId('compare-empty-seed-top3-btn')
      ).toBeVisible();
      await expect(page.locator('table thead .rate-remove-target')).toHaveCount(
        0
      );
      const remainingTray = await page.evaluate(() => {
        const raw = window.localStorage.getItem('rate_compare_tray_v1');
        if (!raw) return [];
        try {
          const parsed = JSON.parse(raw);
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      });
      expect(remainingTray).toEqual([]);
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

      const overlayHeights = await measureTouchHeights(
        page.locator('.rate-product-card-overlay-link')
      );
      expect(
        overlayHeights.length,
        `mobile ProductCard overlay links (${colorScheme})`
      ).toBeGreaterThanOrEqual(1);
      expectMinTouchHeight(
        overlayHeights,
        44,
        `/ mobile 390px ProductCard overlay links (${colorScheme})`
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

    test('Compare Tray to /compare mobile flow, back-to-top clearance, zero overflow, and contrast', async ({
      page,
    }) => {
      await seedCompareTrayOnce(page);
      const dealsRes = await page.goto('/deals');
      expect(dealsRes?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute(
        'data-bs-theme',
        colorScheme
      );
      await settled(page);

      await assertZeroHorizontalOverflow(
        page,
        390,
        `/deals mobile 390px with tray (${colorScheme})`
      );

      const trayBar = page.getByTestId('compare-tray-bar');
      await expect(trayBar).toBeVisible();
      const trayCard = trayBar.locator('[data-slot="card"]').first();
      await expect(trayCard).toBeVisible();
      await waitForFullyOpaque(
        trayCard,
        `mobile 390px CompareTray (${colorScheme})`
      );

      const trayBox = await trayCard.boundingBox();
      expect(trayBox).not.toBeNull();
      expect(trayBox!.x).toBeGreaterThanOrEqual(0);
      expect(trayBox!.x + trayBox!.width).toBeLessThanOrEqual(390.5);
      expect(trayBox!.height).toBeLessThanOrEqual(72);

      const trayTouchHeights = await measureTouchHeights(
        trayBar.locator(':is(a[data-slot="button"], button)')
      );
      expect(trayTouchHeights.length).toBeGreaterThanOrEqual(2);
      expectMinTouchHeight(
        trayTouchHeights,
        44,
        `mobile 390px CompareTray controls (${colorScheme})`
      );

      const trayMeasures = await contrastOf(
        trayBar.locator(
          ':is(a[data-slot="button"], button, [data-slot="badge"])'
        )
      );
      expect(trayMeasures.length).toBeGreaterThanOrEqual(3);
      expectReadable(trayMeasures, `mobile 390px CompareTray (${colorScheme})`);

      // Scroll down + back up so .ft-top appears; tray must lift cleanly above it.
      if (await revealBackToTop(page)) {
        const backToTop = page.locator('.ft-top').first();
        if (await backToTop.isVisible()) {
          await expect(async () => {
            await assertBoxesDisjoint(
              trayCard,
              backToTop,
              `mobile 390px CompareTray vs .ft-top (${colorScheme})`
            );
          }).toPass({ timeout: 3_000 });
        }
      }

      // Handoff from CompareTray CTA -> /compare
      const compareCta = trayBar
        .locator('a[data-slot="button"][href^="/compare"]')
        .first();
      await compareCta.click();
      await expect(page).toHaveURL(/\/compare\?/);
      await expect(page).toHaveURL(/iphone-16-pro-max-256gb/);
      await expect(page).toHaveURL(/samsung-galaxy-s25-ultra-256gb/);
      await expect(
        page.locator('[data-lazy-section="compare-hub"]')
      ).toHaveAttribute('data-compare-hub-hydrated', 'true');
      await settled(page);

      await assertZeroHorizontalOverflow(
        page,
        390,
        `/compare mobile 390px (${colorScheme})`
      );

      const phoneCards = page.getByTestId('compare-phone-card');
      await expect(phoneCards).toHaveCount(2);
      await expect(page.getByTestId('compare-phone-price')).toHaveCount(2);
      await expect(page.locator('main')).not.toContainText(
        /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/
      );

      const clearAllBtn = page.getByTestId('compare-clear-all-btn');
      await expect(clearAllBtn).toBeVisible();

      const mobileControlHeights = await measureTouchHeights(
        page.locator(
          '[data-testid="compare-clear-all-btn"], [data-testid="compare-phone-card"] button'
        )
      );
      expect(mobileControlHeights.length).toBeGreaterThanOrEqual(5);
      expectMinTouchHeight(
        mobileControlHeights,
        44,
        `/compare mobile 390px controls (${colorScheme})`
      );

      // Stacked mobile table cells carry non-empty product data-label attributes.
      const labeledCells = page.locator('table tbody td[data-label]');
      expect(await labeledCells.count()).toBeGreaterThanOrEqual(4);
      const firstDataLabel = await labeledCells
        .first()
        .getAttribute('data-label');
      expect((firstDataLabel ?? '').trim().length).toBeGreaterThan(0);

      const mobileCompareMeasures = await contrastOf(
        page.locator(
          '[data-testid="compare-clear-all-btn"], [data-testid="compare-phone-card"] a[data-slot="link"], [data-testid="compare-phone-price"], [data-testid="compare-phone-card"] .rate-remove-dot, table tbody td[data-compare-winner="true"], table tbody td[data-compare-winner="true"] [data-slot="badge"]'
        )
      );
      expect(
        mobileCompareMeasures.length,
        `/compare mobile contrast targets (${colorScheme})`
      ).toBeGreaterThanOrEqual(6);
      expectReadable(
        mobileCompareMeasures,
        `/compare mobile 390px (${colorScheme})`
      );

      // Expand full spec matrix and scroll down to spec rows on mobile 390px
      // (DOS/Rate#4321): document scrollWidth, sticky header dock, and table
      // scroll container must all remain strictly <= 390px.
      const expandBtn = page.getByTestId('compare-spec-collapse-btn');
      if (await expandBtn.isVisible()) {
        await expandBtn.click();
        await expect(expandBtn).toHaveAttribute('aria-expanded', 'true');
      }
      await page.evaluate(() => {
        const tbody = document.querySelector('table tbody');
        if (!tbody) return;
        const rect = tbody.getBoundingClientRect();
        const offset = Math.min(
          180,
          Math.max(80, Math.floor(rect.height * 0.25))
        );
        window.scrollTo({
          top: Math.max(0, window.scrollY + rect.top + offset),
          behavior: 'instant',
        });
      });

      const stickyHeader = page.getByTestId('compare-sticky-header');
      await expect(stickyHeader).toBeVisible();
      await waitForFullyOpaque(
        stickyHeader,
        `/compare mobile 390px sticky header (${colorScheme})`
      );
      await settled(page);

      await assertZeroHorizontalOverflow(
        page,
        390,
        `/compare mobile 390px scrolled spec rows (${colorScheme})`
      );

      const mobileScrolledWidths = await page.evaluate(() => ({
        innerWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
      }));
      expect(
        mobileScrolledWidths.docScrollWidth,
        `/compare mobile 390px scrolled docScrollWidth <= innerWidth (${colorScheme})`
      ).toBeLessThanOrEqual(mobileScrolledWidths.innerWidth);

      const stickyBox = await stickyHeader.boundingBox();
      expect(stickyBox).not.toBeNull();
      expect(stickyBox!.x).toBeGreaterThanOrEqual(0);
      expect(stickyBox!.x + stickyBox!.width).toBeLessThanOrEqual(390.5);

      const stickyScroll = page.getByTestId('compare-sticky-scroll');
      await expect(stickyScroll).toBeVisible();
      const stickyScrollBox = await stickyScroll.boundingBox();
      expect(stickyScrollBox).not.toBeNull();
      expect(stickyScrollBox!.x).toBeGreaterThanOrEqual(0);
      expect(stickyScrollBox!.x + stickyScrollBox!.width).toBeLessThanOrEqual(
        390.5
      );

      const tableContainer = page
        .locator('[data-slot="table-container"]')
        .first();
      await expect(tableContainer).toBeVisible();
      const tableContainerBox = await tableContainer.boundingBox();
      expect(tableContainerBox).not.toBeNull();
      expect(tableContainerBox!.x).toBeGreaterThanOrEqual(0);
      expect(
        tableContainerBox!.x + tableContainerBox!.width
      ).toBeLessThanOrEqual(390.5);

      // Scroll back to top before clicking Clear All so the fixed sticky header
      // never intercepts the action button.
      await page.evaluate(() =>
        window.scrollTo({ top: 0, behavior: 'instant' })
      );
      await expect(stickyHeader).toBeHidden();

      // Clear All resets /compare cleanly on mobile without overflow.
      await clearAllBtn.click();
      await expect(page).toHaveURL(/empty=1/);
      await expect(
        page.getByTestId('compare-empty-seed-top3-btn')
      ).toBeVisible();
      await expect(phoneCards).toHaveCount(0);
      await assertZeroHorizontalOverflow(
        page,
        390,
        `/compare mobile 390px empty state (${colorScheme})`
      );
    });
  });
}
