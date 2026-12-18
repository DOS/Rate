import AxeBuilder from '@axe-core/playwright';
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
  const firstOpenBtn = page.locator('[data-testid^="hub-open-"]').first();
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

test('leaderboard uses unified 8px button radius and fits 320px in en', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  expect((await page.goto('/en/leaderboard'))?.status()).toBe(200);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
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

test('V5 Hub renders compact hero above the fold, 2-column desktop grid, 1-column mobile grid, and Compare Top CTA', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/leaderboard');
  await expect(page.getByTestId('leaderboard-hub-view')).toBeVisible();

  // Compact hero stays sleek and keeps hub cards above the fold on 1280x720 (DOS/Rate#3782)
  await page.evaluate(() => document.fonts.ready);
  const hero = page.getByTestId('leaderboard-hero');
  await expect(hero).toBeVisible();
  await expect(hero.getByTestId('leaderboard-hero-stats')).toBeVisible();
  await expect(hero.locator('.rate-hero-kicker')).toHaveCount(0);
  await expect(hero.locator('p')).toHaveCount(0);
  const heroBox = await hero.boundingBox();
  expect(heroBox).not.toBeNull();
  expect(heroBox!.height).toBeLessThanOrEqual(160);

  const hubGridBox = await page
    .getByTestId('leaderboard-hub-grid')
    .boundingBox();
  expect(hubGridBox).not.toBeNull();
  expect(hubGridBox!.y).toBeLessThan(500);

  // Desktop 2-column hub grid
  const desktopCols = await page
    .getByTestId('leaderboard-hub-grid')
    .evaluate(
      (el) =>
        getComputedStyle(el)
          .gridTemplateColumns.trim()
          .split(/\s+/)
          .filter(Boolean).length
    );
  expect(desktopCols).toBe(2);

  // Hub header Compare Top CTA navigates to /compare with valid slugs
  const hubCompareCta = page.getByTestId('leaderboard-hub-compare-top-cta');
  await expect(hubCompareCta).toBeVisible();
  const hubHref = await hubCompareCta.getAttribute('href');
  expect(hubHref).toMatch(/^\/compare\?cat=[^&]+&slugs=[^,]+,[^,]+/);

  // Mobile 1-column hub grid
  await page.setViewportSize({ width: 375, height: 812 });
  const mobileCols = await page
    .getByTestId('leaderboard-hub-grid')
    .evaluate(
      (el) =>
        getComputedStyle(el)
          .gridTemplateColumns.trim()
          .split(/\s+/)
          .filter(Boolean).length
    );
  expect(mobileCols).toBe(1);
});

test('CategoryPickerPopover stays opaque in both light and dark themes', async ({
  page,
}) => {
  const expectedSurfaceByTheme: Record<'light' | 'dark', string> = {
    light: 'rgb(255, 255, 255)',
    dark: 'rgb(18, 22, 31)',
  };
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/leaderboard');
    await expect(page.locator('html')).toHaveAttribute('data-bs-theme', theme);
    await page.getByTestId('category-picker-trigger').click();
    const popover = page.getByTestId('category-picker-popover');
    await expect(popover).toBeVisible();

    const bg = await popover.evaluate(
      (el) => getComputedStyle(el).backgroundColor
    );
    expect(bg, `${theme} popover bg`).toBe(expectedSurfaceByTheme[theme]);
  }
});

test('V5 detail podium highlights Rank 1, renders dual 5-star badges, Compare Top CTA, and passes axe AA in light and dark themes', async ({
  page,
}) => {
  test.setTimeout(120_000);
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/leaderboard?cat=smartphones');
    await expect(page.locator('html')).toHaveAttribute('data-bs-theme', theme);

    const rank1 = page.getByTestId('leaderboard-podium-rank-1');
    await expect(rank1).toBeVisible();
    await expect(rank1).toHaveClass(/\bis-rank-1\b/);
    const rank1Styles = await rank1.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        backgroundImage: cs.backgroundImage,
        borderTopWidth: cs.borderTopWidth,
      };
    });
    expect(rank1Styles.backgroundImage, `${theme} rank 1 gradient`).toContain(
      'linear-gradient'
    );
    expect(rank1Styles.borderTopWidth, `${theme} rank 1 border`).not.toBe(
      '0px'
    );

    // Dual 5-star badges inside Rank 1 podium (never /10)
    const dualBadges = rank1.getByTestId('leaderboard-dual-badges');
    await expect(dualBadges).toBeVisible();
    const dualText = await dualBadges.innerText();
    expect(dualText).not.toMatch(/\/\s*10|thang 10/i);

    // Detail Compare Top CTA links to /compare with slugs
    const compareCta = page.getByTestId('leaderboard-compare-top-cta');
    await expect(compareCta).toBeVisible();
    const compareHref = await compareCta.getAttribute('href');
    expect(compareHref).toMatch(
      /^\/compare\?cat=smartphones&slugs=[^,]+,[^,]+/
    );

    // WCAG 2.2 AA scan
    const { violations } = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    const summary = violations.map(
      (v) =>
        `${v.impact} ${v.id}: ${v.nodes
          .slice(0, 3)
          .map((n) => n.target.join(' '))
          .join(' | ')}`
    );
    expect(summary, `${theme} axe violations`).toEqual([]);
  }
});

test('price segment and brand filters hydrate from URL, sync on selection, clear on all, and reset brand on category switch', async ({
  page,
}) => {
  await page.goto('/leaderboard?cat=smartphones&segment=budget&brand=samsung');
  await expect(page.getByTestId('leaderboard-detail-view')).toBeVisible();
  await expect(
    page.getByTestId('leaderboard-segment-under15m')
  ).toHaveAttribute('aria-pressed', 'true');
  const brandSelect = page.getByTestId('leaderboard-brand-select');
  await expect(brandSelect).toHaveValue('Samsung');

  // Selecting another brand updates ?brand= immediately while preserving ?segment=
  await brandSelect.selectOption('Apple');
  await expect(page).toHaveURL(/[?&]segment=budget\b/);
  await expect(page).toHaveURL(/[?&]brand=apple\b/);

  // Selecting flagship segment updates ?segment=flagship while keeping ?brand=apple
  await page.getByTestId('leaderboard-segment-over25m').click();
  await expect(page.getByTestId('leaderboard-segment-over25m')).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await expect(page).toHaveURL(/[?&]segment=flagship\b/);
  await expect(page).toHaveURL(/[?&]brand=apple\b/);

  // Switching segment back to all omits ?segment= while preserving ?brand=apple
  await page.getByTestId('leaderboard-segment-all').click();
  await expect(page.getByTestId('leaderboard-segment-all')).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await expect(page).not.toHaveURL(/[?&]segment=/);
  await expect(page).toHaveURL(/[?&]brand=apple\b/);

  // Switching category resets brand filter cleanly and removes ?brand= from URL
  await page.getByTestId('category-picker-trigger').click();
  await expect(page.getByTestId('category-picker-popover')).toBeVisible();
  await page.getByTestId('category-picker-search').fill('Laptop');
  await page.getByTestId('category-picker-opt-laptops').click();
  await expect(selectedTab(page)).toContainText('Laptop & MacBook');
  await expect(page).toHaveURL(/[?&]cat=laptops\b/);
  await expect(page).not.toHaveURL(/[?&]brand=/);
  await expect(brandSelect).toHaveValue('all');
});

test('invalid segment and brand URL params fall back safely to all', async ({
  page,
}) => {
  await page.goto(
    '/leaderboard?cat=smartphones&segment=bogus&brand=not-a-real-brand-xyz'
  );
  await expect(page.getByTestId('leaderboard-detail-view')).toBeVisible();
  await expect(page.getByTestId('leaderboard-segment-all')).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await expect(page.getByTestId('leaderboard-brand-select')).toHaveValue('all');
  const bodyText = await page.locator('main').innerText();
  expect(bodyText).not.toMatch(/\/\s*10|thang 10/i);
});
