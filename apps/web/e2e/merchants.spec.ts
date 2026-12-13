import { expect, test } from '@playwright/test';

// The /merchants Shop Trust Lookup page is filtered and paged on the server;
// default view shows curated highlights with an on-demand "Browse all" action
// and only real multi-seller marketplaces in the platform rail (DOS/Rate#452, #3783).
test.describe.configure({ timeout: 120_000 });

test('merchant directory pages on the server', async ({ page, request }) => {
  const res = await page.goto('/merchants');
  expect(res?.status()).toBe(200);
  const html = await res!.text();
  // A low-ranked store is not in the first page's payload.
  expect(html).not.toContain('last_ranked_shop');
  expect(html.length).toBeLessThan(800_000);

  const cards = page.locator('a[href^="/merchants/"]', {
    hasText: /./,
  });
  await expect(cards.first()).toBeVisible();

  // Search reaches a store that was not shipped with the page.
  await page.getByRole('searchbox').first().fill('Last Ranked');
  await expect(page.getByText('Last Ranked Shop').first()).toBeVisible();

  // The API pages consistently: two pages of the default order are disjoint.
  const first = await (
    await request.get('/api/v1/rate/merchants/directory?offset=0&limit=48')
  ).json();
  const second = await (
    await request.get('/api/v1/rate/merchants/directory?offset=48&limit=48')
  ).json();
  expect(first.data.items).toHaveLength(48);
  expect(second.data.items).toHaveLength(48);
  expect(first.data.matched).toBeGreaterThan(1100);
  const firstIds = new Set(first.data.items.map((m: { id: string }) => m.id));
  for (const m of second.data.items) expect(firstIds.has(m.id)).toBe(false);
});

test('shop lookup renders curated highlights, real marketplaces only, and expands via Browse all', async ({
  page,
}) => {
  await page.goto('/merchants');
  await page.waitForLoadState('networkidle');

  // Default unfiltered view shows curated highlights instead of a 48-card dump.
  const cards = page.locator('[data-testid="merchant-directory-trust-badge"]');
  await expect(cards.first()).toBeVisible();
  const initialCount = await cards.count();
  expect(initialCount).toBeGreaterThan(0);
  expect(initialCount).toBeLessThanOrEqual(8);

  // Export toolbar buttons are removed from the rendered lookup UI.
  await expect(page.getByTestId('copy-merchants-md-btn')).toHaveCount(0);
  await expect(page.getByTestId('download-merchants-csv-btn')).toHaveCount(0);
  await expect(page.getByTestId('download-merchants-json-btn')).toHaveCount(0);

  // Platform filter rail lists only populated real multi-seller marketplaces
  // (no 1P retail chain chips like TGDD, CellphoneS, or FPT Shop).
  const platformRail = page.getByRole('group', { name: 'Lọc theo sàn' });
  await expect(platformRail).toBeVisible();
  const railText = (await platformRail.innerText()).toLowerCase();
  expect(railText).not.toContain('tgdd');
  expect(railText).not.toContain('cellphones');
  expect(railText).not.toContain('fptshop');
  expect(railText).not.toContain('hoangha');
  expect(railText).not.toContain('(0)');

  // Clicking "Browse all" expands beyond the curated highlight preview.
  const browseAllBtn = page.getByTestId('merchant-browse-all-btn');
  await expect(browseAllBtn).toBeVisible();
  await browseAllBtn.click();
  await expect
    .poll(() => cards.count(), { timeout: 30_000 })
    .toBeGreaterThan(initialCount);
});

test('pasting a marketplace URL surfaces the direct /inspect CTA', async ({
  page,
}) => {
  await page.goto('/merchants');
  await page.waitForLoadState('networkidle');
  const pastedUrl = 'https://shopee.vn/official-flagship-shop';
  await page.getByRole('searchbox').first().fill(pastedUrl);
  const banner = page.getByTestId('merchant-lookup-url-banner');
  await expect(banner).toBeVisible();
  const inspectLink = banner.locator('a[href*="/inspect?url="]');
  await expect(inspectLink).toHaveAttribute(
    'href',
    `/inspect?url=${encodeURIComponent(pastedUrl)}`
  );
});

// /merchants is cached unfiltered; a link's filters are applied in the
// browser through the directory API (DOS/Rate#560).
test('the merchant directory is served from the page cache', async ({
  request,
}) => {
  expect((await request.get('/merchants')).status()).toBe(200);
  const res = await request.get('/merchants?q=last');
  expect(res.status()).toBe(200);
  expect(res.headers()['x-nextjs-cache']).toMatch(/^(HIT|STALE)$/);
});

test('a merchant directory link applies its search', async ({ page }) => {
  await page.goto('/merchants?q=Last%20Ranked');
  await expect(page.getByRole('searchbox').first()).toHaveValue('Last Ranked');
  await expect(page.getByText('Last Ranked Shop').first()).toBeVisible();
});
