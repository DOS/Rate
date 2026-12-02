import { expect, test } from '@playwright/test';

// The compare table's header is clipped to 1px on phones, so its controls
// must not stay focusable (DOS/Rate#2300), and the empty state sits one
// heading level under the page title (DOS/Rate#2310).
const PAIR =
  '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb';

const visibleHeaderControls = (page: import('@playwright/test').Page) =>
  page.evaluate(
    () =>
      [
        ...document.querySelectorAll('table thead a, table thead button'),
      ].filter((el) => getComputedStyle(el).visibility !== 'hidden').length
  );

test('compare header controls leave the tab order on a phone', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(PAIR);
  await page.waitForLoadState('networkidle');
  expect(
    await page.locator('table thead a, table thead button').count()
  ).toBeGreaterThan(0);
  expect(await visibleHeaderControls(page)).toBe(0);
});

test('compare header controls stay usable on desktop', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(PAIR);
  await page.waitForLoadState('networkidle');
  expect(await visibleHeaderControls(page)).toBeGreaterThan(0);
});

test('the empty compare page never skips a heading level', async ({ page }) => {
  await page.goto('/compare');
  await page.waitForLoadState('networkidle');
  const levels = await page.evaluate(() =>
    [
      ...document.querySelectorAll(
        'main h1, main h2, main h3, main h4, main h5, main h6'
      ),
    ].map((h) => Number(h.tagName[1]))
  );
  expect(levels.length).toBeGreaterThan(0);
  for (let i = 1; i < levels.length; i++) {
    expect(levels[i]! - levels[i - 1]!).toBeLessThanOrEqual(1);
  }
});
