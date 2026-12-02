import { expect, test } from '@playwright/test';

// Opening /compare shows its defaults or a shared ?slugs= list without
// writing them into the visitor's compare tray; only their own edits do
// (DOS/Rate#714).
const KEY = 'rate_compare_tray_v1';
const SHARED =
  '/compare?slugs=iphone-16-pro-max-256gb,samsung-galaxy-s25-ultra-256gb';
const readTray = (page: import('@playwright/test').Page) =>
  page.evaluate((key) => window.localStorage.getItem(key), KEY);
const tray = (page: import('@playwright/test').Page) =>
  page.locator(
    ':is(div.position-fixed.bottom-0, [data-testid="compare-tray-bar"]) :is([data-slot="card"], .card)'
  );

test('visiting /compare leaves an empty tray empty', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  expect((await page.goto('/compare'))?.status()).toBe(200);
  await expect(page.locator('h1')).toBeVisible();
  // Give the client effects time to run before asserting nothing was saved.
  await page.waitForLoadState('networkidle');
  expect(await readTray(page)).toBeNull();

  await page.goto('/merchants');
  await expect(page.locator('h1')).toBeVisible();
  await expect(tray(page)).toHaveCount(0);
});

test('a shared /compare link does not replace the saved tray', async ({
  page,
}) => {
  await page.goto('/deals');
  const saved = JSON.stringify([
    {
      slug: 'iphone-16-pro-max-256gb',
      name: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      thumbnail: null,
      min_price: 28990000,
      categorySlug: 'smartphones',
    },
  ]);
  await page.evaluate(
    ([key, value]) => window.localStorage.setItem(key!, value!),
    [KEY, saved]
  );

  expect((await page.goto(SHARED))?.status()).toBe(200);
  await page.waitForLoadState('networkidle');
  expect(JSON.parse((await readTray(page)) ?? '[]')).toHaveLength(1);
});

test('a cold shared link renders the pinned size and its single-size peer in order', async ({
  page,
}) => {
  await page.goto('/compare?slugs=e2e-variant-phone@256gb,e2e-solo-phone');
  const columns = page.locator('thead .rate-remove-target');
  await expect(columns).toHaveCount(2);
  await expect(columns.nth(0)).toHaveAttribute(
    'aria-label',
    /E2E Variant Phone 256GB/
  );
  await expect(columns.nth(1)).toHaveAttribute(
    'aria-label',
    /E2E Solo Phone 128GB/
  );
  expect(await readTray(page)).toBeNull();
});

test('going back to an unresolved compare link clears the previous comparison', async ({
  page,
}) => {
  const unresolvedLink = '/compare?slugs=e2e-does-not-exist';
  await page.goto(unresolvedLink);
  const columns = page.locator('thead .rate-remove-target');
  await expect(columns).toHaveCount(0);
  await page.locator('footer a[href="/compare"]').first().click();
  await expect(page).toHaveURL(/\/compare$/);
  await expect(columns.first()).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(unresolvedLink);
  await expect(columns).toHaveCount(0);
});

test('removing a device on /compare still updates the tray', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  expect((await page.goto(SHARED))?.status()).toBe(200);
  const remove = page
    .getByRole('button', { name: /^(Xóa|Remove) .*Galaxy S25 Ultra/ })
    .first();
  // A click that lands before hydration does nothing; retry until the
  // device column is gone, then check the saved tray.
  await expect(async () => {
    if (await remove.count()) await remove.click({ timeout: 1000 });
    await expect(remove).toHaveCount(0, { timeout: 1000 });
  }).toPass({ timeout: 15000 });
  await expect
    .poll(async () =>
      JSON.parse((await readTray(page)) ?? '[]').map(
        (i: { slug: string }) => i.slug
      )
    )
    .toEqual(['iphone-16-pro-max-256gb']);
});
