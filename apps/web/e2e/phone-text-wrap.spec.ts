import { expect, test } from '@playwright/test';

// DOS/Rate#2346: at 375px no spec value or product name on the listing page
// is cut with an ellipsis; from md up the one-line ellipsis stays.
const clipped = () =>
  [...document.querySelectorAll<HTMLElement>('span,a,div,p')]
    .filter((el) => {
      if (el.childElementCount || !el.textContent?.trim()) return false;
      const cs = getComputedStyle(el);
      return (
        cs.textOverflow === 'ellipsis' &&
        cs.whiteSpace === 'nowrap' &&
        el.scrollWidth > el.clientWidth + 1
      );
    })
    .map((el) => el.textContent!.trim().slice(0, 60));

// Product cards omit short description paragraphs (DOS/Rate#4339); card titles
// wrap cleanly and radar rows wrap on phones while staying one line on desktop.
for (const path of ['/smartphones']) {
  test(`no ellipsis-clipped text on ${path} at 375px`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await expect(
      page.locator('.rate-product-card-title').first()
    ).toBeVisible();
    await expect(page.locator('.rate-product-card-desc')).toHaveCount(0);
    expect(await page.evaluate(clipped)).toEqual([]);
  });
}

test('card titles wrap cleanly without short descriptions and radar rows wrap on phones while staying one line on desktop', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/smartphones');
  await page.waitForLoadState('networkidle');
  const title = page.locator('.rate-product-card-title');
  await expect(title.first()).toBeVisible();
  await expect(page.locator('.rate-product-card-desc')).toHaveCount(0);
  expect(
    await title.first().evaluate((el) => getComputedStyle(el).whiteSpace)
  ).toBe('normal');

  await page.goto('/');
  await page.waitForLoadState('networkidle');
  const radarRow = page.locator(
    '[data-testid="homepage-deal-radar"] .rate-wrap-phone'
  );
  await expect(radarRow.first()).toBeVisible();
  expect(
    await radarRow.first().evaluate((el) => getComputedStyle(el).whiteSpace)
  ).toBe('normal');
  await page.setViewportSize({ width: 1280, height: 800 });
  expect(
    await radarRow.first().evaluate((el) => getComputedStyle(el).whiteSpace)
  ).toBe('nowrap');
});
