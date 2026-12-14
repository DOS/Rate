import { expect, test, type Page } from '@playwright/test';

// DOS/Rate#2337: at phone width the compare page shows visible Replace, Remove
// and Add controls in a card strip; the clipped header copies are hidden.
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

test.describe('phone width (375px)', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(PAIR);
    await page.waitForLoadState('networkidle');
    await mountLazyCompareWorkspace(page);
  });

  test('every product has a visible card with remove and replace controls', async ({
    page,
  }) => {
    const cards = page.getByTestId('compare-phone-card');
    await expect(cards).toHaveCount(2);
    for (let i = 0; i < 2; i++) {
      const card = cards.nth(i);
      await expect(card).toBeVisible();
      const remove = card.getByRole('button', { name: /^(Xóa|Remove) / });
      const replace = card.getByRole('button', {
        name: /^(Thay|Replace)/,
      });
      for (const control of [remove, replace]) {
        await expect(control).toBeVisible();
        const box = await control.boundingBox();
        expect(box!.width).toBeGreaterThanOrEqual(24);
        expect(box!.height).toBeGreaterThanOrEqual(24);
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(375 + 1);
      }
      // Ratings are stars, never a bare 10-point number.
      await expect(card).not.toContainText(/\/\s*10\b/);
    }
  });

  test('an add card shows while fewer than 4 products are compared', async ({
    page,
  }) => {
    const add = page.getByTestId('compare-phone-add-card').getByRole('button');
    await expect(add).toBeVisible();
    const box = await add.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(24);
  });

  test('removing a card drops that product', async ({ page }) => {
    const cards = page.getByTestId('compare-phone-card');
    await cards
      .first()
      .getByRole('button', { name: /^(Xóa|Remove) / })
      .click();
    await expect(cards).toHaveCount(1);
  });

  test('the clipped header copies leave the accessibility tree', async ({
    page,
  }) => {
    // One remove button per product, not two.
    await expect(
      page.getByRole('button', { name: /^(Xóa|Remove) .*Galaxy S25 Ultra/ })
    ).toHaveCount(1);
  });

  test('the page does not scroll sideways', async ({ page }) => {
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });
});

test('desktop keeps the table header and hides the phone cards', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(PAIR);
  await page.waitForLoadState('networkidle');
  await mountLazyCompareWorkspace(page);
  await expect(page.getByTestId('compare-phone-cards')).toBeHidden();
  const thead = page.locator('table thead').first();
  expect((await thead.boundingBox())?.width ?? 0).toBeGreaterThan(300);
  await expect(
    thead.getByRole('button', { name: /^(Xóa|Remove) .*Galaxy S25 Ultra/ })
  ).toBeVisible();
});
