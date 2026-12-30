import { expect, test } from '@playwright/test';

// The ranked deals list shows 12 at a time instead of the whole catalogue in
// one very long column (DOS/Rate#633).
test('deals load 12 at a time and filters restart paging', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/deals');
  const cards = page.locator('#rate-ranked-deals > div');
  await expect(cards).toHaveCount(12);
  const more = page.locator('button[aria-controls="rate-ranked-deals"]');
  await expect(more).toBeVisible();

  // A click before hydration does nothing; retry until the next page shows.
  await expect(async () => {
    if ((await cards.count()) === 12) await more.click();
    await expect(cards).toHaveCount(24, { timeout: 500 });
  }).toPass();

  // Keyboard focus moves to the first newly shown card.
  await expect(cards.nth(12).locator('a[href]').first()).toBeFocused();

  // Any filter change starts again from the first page: open filter drawer and adjust budget...
  await page.locator('[data-testid="deals-filter-sheet-trigger"]').click();
  const budget = page.locator('[data-testid="deals-budget-slider"]').first();
  await expect(budget).toBeVisible();
  await budget.focus();
  await page.keyboard.press('ArrowLeft');
  await page.locator('[data-testid="deals-filter-sheet-apply"]').click();
  await expect(cards).toHaveCount(12);

  // ...or a search.
  await expect(async () => {
    if ((await cards.count()) === 12) await more.click();
    await expect(cards).toHaveCount(24, { timeout: 500 });
  }).toPass();
  await page.locator('input[type="search"]').first().fill('a');
  await expect(cards).toHaveCount(12);

  // Going back to the earlier search starts at the first page again.
  await page.locator('input[type="search"]').first().fill('');
  await expect(cards).toHaveCount(12);
});

test('/deals uses unified 8px button radius and fits 320px', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  expect((await page.goto('/deals'))?.status()).toBe(200);
  await page.evaluate(() => document.fonts.ready);
  const scrollWidth = await page.evaluate(
    () => document.documentElement.scrollWidth
  );
  expect(scrollWidth).toBeLessThanOrEqual(320);

  const buttons = page.locator('main [data-slot="button"]');
  expect(await buttons.count()).toBeGreaterThan(3);
  const radii = await buttons.evaluateAll((els) =>
    els
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })
      .map((el) => getComputedStyle(el).borderTopLeftRadius)
  );
  expect(radii.length).toBeGreaterThan(3);
  for (const radius of radii) {
    expect(radius).toBe('8px');
  }
});
