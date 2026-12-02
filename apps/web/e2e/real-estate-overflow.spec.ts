import { expect, test } from '@playwright/test';

// A real-estate project shows its official website as plain text in a spec row. A URL has no
// place to break before its first hyphen, so at 375px it widened the page by 25 to 29 px
// (DOS/Rate#2233). The host here is long enough to be wider than the row on its own.
const WEBSITE = 'https://www.vinhomescentralparkofficialwebsite.vn/du-an/e2e';

test.use({ viewport: { width: 375, height: 812 } });

test('a long unbroken website wraps in its spec row and the page does not scroll sideways', async ({
  page,
}) => {
  await page.goto('/real-estate-projects/e2e-long-website-project');
  await expect(page.locator('h1')).toHaveCount(1);
  const value = page.locator('dd', { hasText: WEBSITE });
  await expect(value).toBeVisible();

  const overflow = () =>
    page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth
    );
  expect(await overflow()).toBeLessThanOrEqual(0);
  // The row itself stays inside the viewport.
  const box = await value.boundingBox();
  expect(box!.x + box!.width).toBeLessThanOrEqual(375);

  // Not vacuous: without the wrapping rule this same URL does widen the page.
  await value.evaluate((el) => {
    (el as HTMLElement).style.setProperty('overflow-wrap', 'normal');
  });
  expect(await overflow()).toBeGreaterThan(0);
});
