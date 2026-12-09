import { expect, test, type Page } from '@playwright/test';

// /leaderboard is cached with the default Multi-Leaderboard Hub; the browser
// applies ?cat= / ?criterion= in the URL and keeps it there on a click (DOS/Rate#508, #3464).
test.use({
  storageState: {
    cookies: [
      {
        name: 'NEXT_LOCALE',
        value: 'vi',
        domain: 'localhost',
        path: '/',
        expires: -1,
        httpOnly: false,
        secure: false,
        sameSite: 'Lax',
      },
    ],
    origins: [],
  },
});

// The category picker exposes role="group" with aria-label="Chọn ngành hàng" (DOS/Rate#1067, #3464).
const categories = (page: Page) =>
  page.getByRole('group', { name: 'Chọn ngành hàng' });
const selectedTab = (page: Page) =>
  categories(page).getByRole('button', { pressed: true });
// The active criterion exposes aria-pressed="true" inside the criteria group.
const activeCriterion = (page: Page) =>
  page
    .getByRole('group', { name: /Xếp hạng theo tiêu chí/ })
    .getByRole('button', { pressed: true });

test('/leaderboard is served from the page cache', async ({ request }) => {
  expect((await request.get('/leaderboard')).status()).toBe(200);
  const res = await request.get('/leaderboard?cat=earbuds');
  expect(res.status()).toBe(200);
  expect(res.headers()['x-nextjs-cache']).toMatch(/^(HIT|STALE)$/);
  // Only the URL reader is client-rendered: the category picker group is in the
  // server HTML.
  expect(await res.text()).toContain('aria-label="Chọn ngành hàng"');
});

test('plain /leaderboard renders the Multi-Leaderboard Hub and drills into a category', async ({
  page,
}) => {
  await page.goto('/leaderboard');
  await expect(page.getByTestId('leaderboard-hub-view')).toBeVisible();
  await expect(page.getByTestId('leaderboard-hub-grid')).toBeVisible();
  await expect(selectedTab(page)).toContainText('Tất cả bảng xếp hạng');

  // Drill down from a Hub card into single-category view
  const firstOpenBtn = page
    .locator('[data-testid^="hub-open-"]')
    .first();
  await expect(firstOpenBtn).toBeVisible();
  await firstOpenBtn.click();

  await expect(page.getByTestId('leaderboard-detail-view')).toBeVisible();
  await expect(page).toHaveURL(/\/leaderboard\?cat=/);

  // Return to the Multi-Leaderboard Hub via the compact back button
  await page.getByTestId('leaderboard-back-to-hub').click();
  await expect(page.getByTestId('leaderboard-hub-view')).toBeVisible();
  await expect(page).toHaveURL(/\/leaderboard$/);
});

test('a leaderboard deep link opens its category, and CategoryPickerPopover updates the URL', async ({
  page,
}) => {
  await page.goto('/leaderboard?cat=earbuds&criterion=user');
  await expect(page.getByTestId('leaderboard-detail-view')).toBeVisible();
  await expect(selectedTab(page)).toContainText('Tai nghe ANC');
  await expect(activeCriterion(page)).toContainText('Điểm người dùng');

  // Open the searchable grouped CategoryPickerPopover and select Laptop & MacBook
  await page.getByTestId('category-picker-trigger').click();
  await expect(page.getByTestId('category-picker-popover')).toBeVisible();
  await page.getByTestId('category-picker-search').fill('Laptop');
  await page.getByTestId('category-picker-opt-laptops').click();

  await expect(selectedTab(page)).toContainText('Laptop & MacBook');
  await expect(page).toHaveURL(/\/leaderboard\?cat=laptops&criterion=user$/);
});

test('a same-route link back to /leaderboard resets to the Hub', async ({
  page,
}) => {
  await page.goto('/leaderboard?cat=earbuds');
  await expect(selectedTab(page)).toContainText('Tai nghe ANC');
  await page.evaluate(() => {
    // A client-side navigation to the plain URL, like the navbar link.
    const link = document.querySelector<HTMLAnchorElement>(
      '#navigation a[href="/leaderboard"]'
    );
    link?.click();
  });
  await expect(page).toHaveURL(/\/leaderboard$/);
  await expect(page.getByTestId('leaderboard-hub-view')).toBeVisible();
  await expect(selectedTab(page)).toContainText('Tất cả bảng xếp hạng');
});

test('an unknown leaderboard tab falls back to smartphones with criterion preserved', async ({
  page,
}) => {
  await page.goto('/leaderboard?cat=nope&criterion=user');
  // The effect ran: the criterion from the URL is applied...
  await expect(activeCriterion(page)).toContainText('Điểm người dùng');
  // ...and the unknown category falls back to smartphones.
  await expect(selectedTab(page)).toContainText('Điện thoại');
});

test('a criterion click keeps the chosen brand', async ({ page }) => {
  await page.goto('/leaderboard?cat=smartphones');
  const brand = page.getByLabel('Lọc theo thương hiệu');
  const criterion = page.locator('button', {
    hasText: 'Điểm người dùng',
  });
  // A choice made before hydration is reset to "all" when React takes over;
  // retry until the brand survives the criterion click.
  await expect(async () => {
    if ((await brand.inputValue()) !== 'Apple') {
      await brand.selectOption('Apple');
    }
    await criterion.click();
    await expect(page).toHaveURL(/criterion=user/, { timeout: 1000 });
    await expect(brand).toHaveValue('Apple', { timeout: 1000 });
  }).toPass();
});

test('leaderboard uses unified 8px button radius and fits 320px in cs', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  expect((await page.goto('/cs/leaderboard'))?.status()).toBe(200);
  await expect(page.locator('html')).toHaveAttribute('lang', 'cs');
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
