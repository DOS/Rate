import { expect, type Locator, type Page, test } from '@playwright/test';

// On phones, small standalone controls answer taps across at least 44x44px
// (DOS/Rate#717).
const hitsAround = async (page: Page, target: Locator, reach = 21) => {
  const box = await target.boundingBox();
  expect(box).not.toBeNull();
  const cx = box!.x + box!.width / 2;
  const cy = box!.y + box!.height / 2;
  const handle = await target.elementHandle();
  return page.evaluate(
    ([points, el]) =>
      points.every(([x, y]) => {
        const hit = document.elementFromPoint(x!, y!);
        return hit === el || (el as Element).contains(hit);
      }),
    [
      [
        [cx - reach, cy],
        [cx + reach, cy],
        [cx, cy - reach],
        [cx, cy + reach],
      ],
      handle,
    ] as const
  );
};

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
});

test('the menu toggle answers taps across 44x44px', async ({ page }) => {
  await page.goto('/faq');
  expect(await hitsAround(page, page.locator('.nav-toggle'))).toBe(true);
});

test('the compare remove button answers taps across 44x44px', async ({
  page,
}) => {
  await page.goto(
    '/compare?slugs=iphone-16-pro-max-256gb,samsung-galaxy-s25-ultra-256gb'
  );
  // Deep-link /compare?slugs=... upgrades from SSR facade to CompareWorkspace (DOS/Rate#4072).
  await expect(
    page.locator('[data-lazy-section="compare-hub"]')
  ).toHaveAttribute('data-compare-hub-hydrated', 'true');
  const remove = page
    .getByRole('button', { name: /^(Xóa|Remove) .*Galaxy S25 Ultra/ })
    .first();
  await remove.scrollIntoViewIfNeeded();
  const box = await remove.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(44);
  expect(box!.height).toBeGreaterThanOrEqual(44);
  // The visible circle stays 24px.
  const dot = await remove.locator('.rate-remove-dot').boundingBox();
  expect(Math.round(dot!.width)).toBe(24);

  // The compare tray's remove buttons too (the tray starts collapsed on a
  // phone, so expand it first).
  await page.evaluate(() =>
    window.localStorage.setItem(
      'rate_compare_tray_v1',
      JSON.stringify([
        {
          slug: 'iphone-16-pro-max-256gb',
          name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          thumbnail: null,
          min_price: 28990000,
        },
      ])
    )
  );
  await page.goto('/deals');
  const toggle = page.locator(
    'button[aria-controls="rate-compare-tray-items"]'
  );
  await toggle.click();
  const trayRemove = page.locator('#rate-compare-tray-items button').first();
  const trayBox = await trayRemove.boundingBox();
  expect(trayBox!.width).toBeGreaterThanOrEqual(44);
  expect(trayBox!.height).toBeGreaterThanOrEqual(44);
});

test('footer links are at least 44px tall on a phone', async ({ page }) => {
  await page.goto('/faq');
  const links = page.locator('.footer-widget .footer-menu li a');
  expect(await links.count()).toBeGreaterThan(3);
  for (const box of await links.evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect().height)
  )) {
    expect(box).toBeGreaterThanOrEqual(44);
  }
});

// WCAG 2.2 target size (24px minimum): the catalog deal-radar link was 21px
// tall next to other targets (DOS/Rate#1075).
test('the catalog deal-radar link is at least 24px tall', async ({ page }) => {
  await page.goto('/smartphones');
  const link = page.locator(
    '[data-testid="category-deal-radar"] .rate-radar-spread-head > a'
  );
  await expect(link).toBeVisible();
  const box = await link.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(24);
});

// WCAG 2.2 target size (24px minimum) for the inline links of a detail page on a phone: the
// breadcrumb was 21px tall, the source link of a review 20px and a store name 17px
// (DOS/Rate#2235).
test('breadcrumb and store-name links are at least 24px tall on a detail page', async ({
  page,
}) => {
  await page.goto('/smartphones/iphone-16-pro-max-256gb');
  const crumbs = page.locator('nav[data-testid="breadcrumb"] a');
  expect(await crumbs.count()).toBeGreaterThanOrEqual(2);
  // Viewport-lazy ProductOffersExplorer mounts when scrolled into view (DOS/Rate#3956).
  const offersTable = page.locator('#offers-table');
  await offersTable.scrollIntoViewIfNeeded();
  await expect(
    offersTable.locator('[data-lazy-section="offers-explorer"]')
  ).toHaveCount(0);
  const stores = page.locator('main a[href^="/merchants/"].rate-tap-link');
  await expect(stores.first()).toBeVisible();
  expect(await stores.count()).toBeGreaterThan(0);
  for (const links of [crumbs, stores]) {
    for (const height of await links.evaluateAll((els) =>
      els.map((el) => el.getBoundingClientRect().height)
    )) {
      expect(height).toBeGreaterThanOrEqual(24);
    }
  }
});

test('the breadcrumb links of a compare page are at least 24px tall', async ({
  page,
}) => {
  await page.goto(
    '/compare?slugs=iphone-16-pro-max-256gb,samsung-galaxy-s25-ultra-256gb'
  );
  const crumbs = page.locator('nav[data-testid="breadcrumb"] a');
  expect(await crumbs.count()).toBeGreaterThanOrEqual(2);
  for (const height of await crumbs.evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect().height)
  )) {
    expect(height).toBeGreaterThanOrEqual(24);
  }
});

// WCAG 2.2 target size (24px minimum) on the two pages of the #2232 audit that had 28 and 20
// links under it: every visible link in the page content of the home page and the leaderboard
// is at least 24px tall on a phone (DOS/Rate#2244).
for (const path of ['/', '/leaderboard']) {
  test(`every link in the content of ${path} is at least 24px tall`, async ({
    page,
  }) => {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    const links = await page.locator('main a:visible').evaluateAll((els) =>
      els
        .map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            text: (el.textContent ?? '').trim().slice(0, 30),
            href: el.getAttribute('href'),
            cls: String(el.className).slice(0, 50),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          };
        })
        .filter((l) => l.width > 0 && l.height > 0 && l.text.length > 0)
    );
    expect(links.length, `${path} has content links`).toBeGreaterThan(3);
    expect(
      links.filter((l) => l.height < 24),
      `${path}: links under 24px tall`
    ).toEqual([]);
  });
}
