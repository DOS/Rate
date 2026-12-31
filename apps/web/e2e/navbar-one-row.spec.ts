import { expect, test, type Page } from '@playwright/test';

// The desktop navbar fits on one row: catalogues sit in a "Categories"
// dropdown and Home / Watchlist live in the phone menu only (DOS/Rate#611).
async function headerHeight(page: Page): Promise<number> {
  return page.evaluate(() =>
    Math.round(
      document.querySelector('.header')!.getBoundingClientRect().height
    )
  );
}

for (const locale of ['vi', 'en']) {
  for (const width of [992, 1024, 1280, 1440]) {
    test(`navbar is one row at ${width}px (${locale})`, async ({
      page,
      baseURL,
    }) => {
      await page
        .context()
        .addCookies([
          { name: 'NEXT_LOCALE', value: locale, url: baseURL ?? '' },
        ]);
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/faq');
      // One row is ~74px; a wrapped navbar is ~115px.
      expect(await headerHeight(page)).toBeLessThanOrEqual(90);
      const sw = await page.evaluate(
        () => document.documentElement.scrollWidth
      );
      expect(sw).toBeLessThanOrEqual(width);
    });
  }
}

test('categories mega menu opens, fits viewport, links to /categories and closes on Escape', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/faq');
  const toggle = page.locator('button[aria-controls="rate-nav-categories"]');
  const menu = page.locator('#rate-nav-categories');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(menu).toBeHidden();
  // A click before hydration does nothing; retry until the menu opens.
  await expect(async () => {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
      await toggle.click();
    }
    await expect(toggle).toHaveAttribute('aria-expanded', 'true', {
      timeout: 500,
    });
  }).toPass();
  await expect(menu).toBeVisible();
  await expect(menu.locator('a[href$="/laptops"]').first()).toBeVisible();
  await expect(menu.locator('a[href$="/categories"]')).toBeVisible();

  // Mega menu stays cleanly within the desktop viewport without clipping.
  const box = await menu.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(1280);
  expect(box!.y + box!.height).toBeLessThanOrEqual(800);

  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(toggle).toBeFocused();
});

test('categories mega menu fits 1024x768 viewport on home and /categories search works', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto('/');
  const toggle = page.locator('button[aria-controls="rate-nav-categories"]');
  const menu = page.locator('#rate-nav-categories');
  await expect(async () => {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
      await toggle.click();
    }
    await expect(toggle).toHaveAttribute('aria-expanded', 'true', {
      timeout: 500,
    });
  }).toPass();
  await expect(menu).toBeVisible();
  const box = await menu.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(1024);
  expect(box!.y + box!.height).toBeLessThanOrEqual(768);

  // Navigate to dedicated /categories directory via the mega menu expand CTA.
  await menu.locator('a[href$="/categories"]').click();
  await expect(page).toHaveURL(/\/categories$/);
  await expect(page.locator('#categories-search-input')).toBeVisible();

  // Accent-insensitive search filters categories cleanly, and empty state resets.
  await expect(
    page.locator('a[data-category-slug="smartphones"]')
  ).toBeVisible();
  await page.locator('#categories-search-input').fill('dien thoai');
  await expect(
    page.locator('a[data-category-slug="smartphones"]')
  ).toBeVisible();
  await page.locator('#categories-search-input').fill('zzzz-no-match-category');
  await expect(
    page.locator('[data-testid="categories-empty-state"]')
  ).toBeVisible();
  await page.locator('[data-testid="categories-empty-state"] button').click();
  await expect(
    page.locator('a[data-category-slug="smartphones"]')
  ).toBeVisible();
});

test('phone menu lists core catalogues and /categories link', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/faq');
  const navToggle = page.locator('button.nav-toggle');
  const menu = page.locator('#rate-nav-menu');
  await expect(async () => {
    if ((await navToggle.getAttribute('aria-expanded')) !== 'true') {
      await navToggle.click();
    }
    await expect(menu).toHaveClass(/nav-menus-wrapper-open/, { timeout: 500 });
  }).toPass();
  for (const path of [
    '/smartphones',
    '/laptops',
    '/tablets',
    '/smartwatches',
    '/earbuds',
    '/categories',
    '/watchlist',
  ]) {
    await expect(
      menu.locator(`ul.nav-menu a[href$="${path}"]`).first()
    ).toBeVisible();
  }
  const localeSwitcher = menu.getByTestId('mobile-locale-switcher');
  await expect(localeSwitcher).toBeVisible();
  const localeBox = await localeSwitcher.boundingBox();
  expect(localeBox).not.toBeNull();
  expect(localeBox!.x).toBeGreaterThanOrEqual(0);
  expect(localeBox!.x + localeBox!.width).toBeLessThanOrEqual(390);
});

test('desktop user menu switches locale VI -> EN and persists', async ({
  page,
  baseURL,
}) => {
  await page
    .context()
    .addCookies([{ name: 'NEXT_LOCALE', value: 'vi', url: baseURL ?? '' }]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/faq');
  await expect(page.locator('html')).toHaveAttribute('lang', 'vi');

  const trigger = page.getByTestId('navbar-user-menu-trigger');
  await expect(async () => {
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
      await trigger.click();
    }
    await expect(trigger).toHaveAttribute('aria-expanded', 'true', {
      timeout: 500,
    });
  }).toPass();

  await expect(page.getByTestId('user-menu-locale-vi')).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await expect(page.getByTestId('user-menu-locale-en')).toHaveAttribute(
    'aria-checked',
    'false'
  );

  await page.getByTestId('user-menu-locale-en').click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page).toHaveURL(/\/faq$/);

  const cookies = await page.context().cookies();
  expect(cookies.find((c) => c.name === 'NEXT_LOCALE')?.value).toBe('en');

  await expect(async () => {
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
      await trigger.click();
    }
    await expect(trigger).toHaveAttribute('aria-expanded', 'true', {
      timeout: 500,
    });
  }).toPass();
  await expect(page.getByTestId('user-menu-locale-en')).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await expect(page.getByTestId('user-menu-locale-vi')).toHaveAttribute(
    'aria-checked',
    'false'
  );
});
