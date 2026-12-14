import { expect, test, type Page } from '@playwright/test';

// The compare table's header is clipped to 1px on phones; a control inside it
// must show while it has focus (DOS/Rate#2300), and the empty state sits one
// heading level under the page title (DOS/Rate#2310).
const PAIR =
  '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb';

// DOS/Rate#3955: CompareWorkspace on /compare/[versus] is viewport-lazy, so
// scroll its sentinel into the lower half of the viewport (above the sticky
// header threshold) and wait for the matrix to mount before asserting.
async function mountLazyCompareWorkspace(page: Page) {
  await page.evaluate(() => {
    const sentinel = document.querySelector<HTMLElement>(
      '[data-lazy-section="compare-workspace"]'
    );
    if (!sentinel) return;
    const rect = sentinel.getBoundingClientRect();
    const targetY = Math.max(
      0,
      window.scrollY + rect.top - Math.round(window.innerHeight * 0.5)
    );
    window.scrollTo({ top: targetY, behavior: 'instant' });
  });
  await expect(page.locator('table thead').first()).toBeAttached({
    timeout: 15_000,
  });
  await expect(
    page.locator('[data-lazy-section="compare-workspace"]')
  ).toHaveCount(0);
}

test('the clipped compare header shows while a control in it has focus', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(PAIR);
  await page.waitForLoadState('networkidle');
  await mountLazyCompareWorkspace(page);
  const thead = page.locator('table thead').first();
  // The header's own buttons are hidden on phones (the card strip carries
  // them, DOS/Rate#2337), so a link stands for "a control in the header".
  const control = thead.locator('a').first();
  expect(await thead.locator('a').count()).toBeGreaterThan(0);
  expect((await thead.boundingBox())?.width ?? 0).toBeLessThanOrEqual(2);
  await control.focus();
  // The header opens up and the focused control is inside the screen.
  await expect
    .poll(async () => (await thead.boundingBox())?.width ?? 0)
    .toBeGreaterThan(50);
  const box = await control.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  // The link starts inside the screen; the revealed header may scroll
  // sideways inside its table wrapper, so only its left edge must show.
  expect(box!.x).toBeLessThan(390);
  await expect(control).toBeFocused();
});

test('the compare header stays visible on desktop', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(PAIR);
  await page.waitForLoadState('networkidle');
  await mountLazyCompareWorkspace(page);
  const thead = page.locator('table thead').first();
  expect((await thead.boundingBox())?.width ?? 0).toBeGreaterThan(300);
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
