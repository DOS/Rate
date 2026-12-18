import { expect, test } from '@playwright/test';

// Category pages and the watchlist read in plain words in every locale: no
// "radar", "audit", "kiểm toán", "kiểm định" or "seeding" (DOS/Rate#664).
const JARGON = ['radar', 'audit', 'kiểm toán', 'kiểm định', 'seeding'];

for (const locale of ['vi', 'en']) {
  for (const route of ['/smartphones', '/earbuds', '/watchlist']) {
    test(`${route} copy is plain in ${locale}`, async ({ page, baseURL }) => {
      await page
        .context()
        .addCookies([
          { name: 'NEXT_LOCALE', value: locale, url: baseURL ?? '' },
        ]);
      expect((await page.goto(route))?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expect(page.locator('h1').first()).toBeVisible();
      // CSS uppercases some eyebrows, so compare in lower case.
      const text = (await page.locator('body').innerText()).toLowerCase();
      for (const jargon of JARGON) expect(text).not.toContain(jargon);
      // Tooltips are not in innerText; check title attributes too.
      const titles = (
        await page
          .locator('[title]')
          .evaluateAll((els) => els.map((el) => el.getAttribute('title')))
      )
        .join(' ')
        .toLowerCase();
      for (const jargon of JARGON) expect(titles).not.toContain(jargon);
      expect((await page.title()).toLowerCase()).not.toMatch(
        /audit|kiểm định|radar/
      );
    });
  }
}

const TEN_POINT_TEXT =
  /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])|out of 10\b|10-point/i;

test('watchlist shows 5-star buyer/expert ratings and filter/sort controls with legacy storage compatibility', async ({
  page,
  baseURL,
}) => {
  await page
    .context()
    .addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: baseURL ?? '' }]);

  // Empty state quick-add cards render buyer & expert 5-star ratings and zero /10.
  expect((await page.goto('/watchlist'))?.status()).toBe(200);
  await expect(page.locator('h1').first()).toBeVisible();
  const quickRatings = page.getByTestId('watchlist-quick-card-ratings');
  if ((await quickRatings.count()) > 0) {
    await expect(
      quickRatings.first().locator('.rate-stars').first()
    ).toBeVisible();
    await expect(
      quickRatings.first().locator('.rate-expert-stars').first()
    ).toBeVisible();
  }
  expect(await page.locator('body').innerText()).not.toMatch(TEN_POINT_TEXT);

  // Seed legacy localStorage items (without rating fields) and a cached-rating item.
  await page.evaluate(() => {
    window.localStorage.setItem(
      'rate_price_watchlist_v1',
      JSON.stringify([
        {
          slug: 'e2e-legacy-unrated-item',
          name: 'E2E Legacy Unrated Item',
          brand: 'Acme',
          categoryPath: '/smartphones',
          thumbnail: null,
          priceWhenAdded: 20_000_000,
          targetPrice: 15_000_000,
          addedAt: '2026-11-12T10:00:00.000Z',
        },
        {
          slug: 'e2e-cached-reached-item',
          name: 'E2E Cached Reached Item',
          brand: 'Acme',
          categoryPath: '/smartphones',
          thumbnail: null,
          priceWhenAdded: 18_000_000,
          targetPrice: 19_000_000,
          addedAt: '2026-11-01T10:00:00.000Z',
          buyerRating: 4.6,
          reviewCount: 24,
          expertScore10: 8.4,
        },
      ])
    );
  });

  // Intercept live watchlist lookup so E2E verifies deterministic price-drop sorting too.
  await page.route('**/api/v1/rate/watchlist*', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        items: {
          'e2e-legacy-unrated-item': {
            slug: 'e2e-legacy-unrated-item',
            current_min_price: 20_000_000,
            current_max_price: 20_500_000,
            merchant_count: 2,
            platform_count: 2,
            offer_platforms: ['tiki', 'shopee'],
            best_offer: null,
          },
          'e2e-cached-reached-item': {
            slug: 'e2e-cached-reached-item',
            current_min_price: 13_500_000,
            current_max_price: 15_000_000,
            merchant_count: 3,
            platform_count: 2,
            offer_platforms: ['tiki', 'cellphones'],
            best_offer: null,
          },
        },
      }),
    });
  });

  expect((await page.reload())?.status()).toBe(200);
  await expect(page.getByTestId('watchlist-controls-bar')).toBeVisible();
  await expect(page.getByTestId('watchlist-item-ratings')).toHaveCount(2);
  await expect(
    page.locator(
      '[data-testid="watchlist-item-ratings"] .rate-expert-stars.is-empty'
    )
  ).toHaveCount(1);
  await expect(
    page.locator('[data-testid="watchlist-item-ratings"] [data-rating="4.2"]')
  ).toHaveCount(1);

  const bodyText = (await page.locator('body').innerText()).toLowerCase();
  expect(bodyText).not.toMatch(TEN_POINT_TEXT);
  for (const jargon of JARGON) expect(bodyText).not.toContain(jargon);

  // Default "newest" order puts E2E Legacy Unrated Item (Nov 12) before E2E Cached Reached Item (Nov 1).
  const watchedGrid = page.getByTestId('watchlist-items-grid');
  await expect(watchedGrid.locator('h2').nth(0)).toContainText(
    'E2E Legacy Unrated Item'
  );
  await expect(watchedGrid.locator('h2').nth(1)).toContainText(
    'E2E Cached Reached Item'
  );

  // Filter to Target reached shows only the reached item inside the watched grid.
  await page.getByTestId('watchlist-filter-reached').click();
  await expect(watchedGrid.getByTestId('watchlist-item-ratings')).toHaveCount(
    1
  );
  await expect(watchedGrid.getByText('E2E Cached Reached Item')).toBeVisible();
  await expect(watchedGrid.getByText('E2E Legacy Unrated Item')).toHaveCount(0);

  // Switch back to All and verify Biggest price drop reorders DOM (25% drop before 0% drop).
  await page.getByTestId('watchlist-filter-all').click();
  await expect(watchedGrid.getByTestId('watchlist-item-ratings')).toHaveCount(
    2
  );
  await page.getByTestId('watchlist-sort-select').selectOption('biggest_drop');
  await expect(page.getByTestId('watchlist-sort-select')).toHaveValue(
    'biggest_drop'
  );
  await expect(watchedGrid.locator('h2').nth(0)).toContainText(
    'E2E Cached Reached Item'
  );
  await expect(watchedGrid.locator('h2').nth(1)).toContainText(
    'E2E Legacy Unrated Item'
  );
});
