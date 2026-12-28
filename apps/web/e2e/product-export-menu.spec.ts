import { expect, test, type Page } from '@playwright/test';

// All consumer CSV/JSON/MD export menus on the product page were removed:
// hero, specs, and offers in #5982; reviews and price history in #5981.
const PRODUCT = '/smartphones/iphone-16-pro-max-256gb';
const REMOVED_EXPORT_TEST_IDS = [
  'product-export-csv-btn',
  'download-reviews-csv-btn',
  'download-specs-csv-btn',
  'download-price-history-csv-btn',
  'download-offers-csv-btn',
];

async function revealLazyPriceHistory(page: Page) {
  await page.locator('#pdv-price-history').scrollIntoViewIfNeeded();
  await expect(page.locator('#price-history-section')).toBeVisible();
}

async function revealLazyOffersExplorer(page: Page) {
  const offersTable = page.locator('#offers-table');
  await offersTable.scrollIntoViewIfNeeded();
  await expect(
    offersTable.locator('[data-lazy-section="offers-explorer"]')
  ).toHaveCount(0);
}

for (const width of [390, 1280]) {
  test(`consumer export menus are absent from product page at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(PRODUCT);
    await revealLazyPriceHistory(page);
    await revealLazyOffersExplorer(page);
    await expect(page.locator('details.rate-export-menu')).toHaveCount(0);
    for (const removedId of REMOVED_EXPORT_TEST_IDS) {
      await expect(page.getByTestId(removedId)).toHaveCount(0);
    }
  });
}
