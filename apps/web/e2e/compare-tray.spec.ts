import { expect, test } from '@playwright/test';

// The compare tray starts collapsed on phones so it does not cover the page,
// and expanded on wider screens (DOS/Rate#607).
const items = [
  ['iphone-16-pro-max-256gb', 'iPhone 16 Pro Max 256GB', 28990000],
  ['samsung-galaxy-s25-ultra-256gb', 'Galaxy S25 Ultra 256GB', 26490000],
].map(([slug, name, min_price]) => ({
  slug,
  name,
  min_price,
  thumbnail: null,
  brand: '',
}));

test.beforeEach(async ({ page }) => {
  await page.addInitScript((value) => {
    window.localStorage.setItem('rate_compare_tray_v1', value);
  }, JSON.stringify(items));
});

const tray = (page: import('@playwright/test').Page) =>
  page
    .locator(
      ':is(div.position-fixed.bottom-0, [data-testid="compare-tray-bar"]) :is([data-slot="card"], .card)'
    )
    .first();

test('compare tray starts collapsed on a phone and expands on tap', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/deals');
  const card = tray(page);
  await expect(card).toBeVisible();
  await expect(card.locator('#rate-compare-tray-items')).toHaveCount(0);
  expect((await card.boundingBox())?.height ?? 999).toBeLessThanOrEqual(72);
  await expect(
    card.locator('a[data-slot="button"][href^="/compare"]')
  ).toBeVisible();

  const toggle = card.locator(
    'button[aria-controls="rate-compare-tray-items"]'
  );
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(card.locator('#rate-compare-tray-items')).toBeVisible();
});

test('compare tray starts expanded on desktop', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/deals');
  const card = tray(page);
  await expect(card.locator('#rate-compare-tray-items')).toBeVisible();
});

test('/compare uses unified 8px button radius and fits 320px', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  expect((await page.goto('/compare'))?.status()).toBe(200);
  await expect(
    page.locator('[data-lazy-section="compare-hub"]')
  ).toHaveAttribute('data-compare-hub-hydrated', 'true');
  await page.evaluate(() => document.fonts.ready);
  const scrollWidth = await page.evaluate(
    () => document.documentElement.scrollWidth
  );
  expect(scrollWidth).toBeLessThanOrEqual(320);

  const buttons = page.locator('main [data-slot="button"]');
  expect(await buttons.count()).toBeGreaterThan(3);
  const radii = await page.evaluate(() =>
    Array.from(document.querySelectorAll('main [data-slot="button"]'))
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
