import { expect, test } from '@playwright/test';

// Merchant V5 profile checks: 2-column sticky sidebar, star distribution meter,
// keyboard-accessible review filter tabs, fail-open verified business link, and
// honest 0-review empty state (DOS/Rate#3725).
const FLAGSHIP_ID = '11111111-1111-4111-8111-111111111111';
const NO_DATA_ID = '11111111-1111-4111-8111-111111111484';

test('desktop merchant profile renders 2-column sticky sidebar, verified business link, similar merchants, star meter, and interactive filter tabs', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const res = await page.goto(`/merchants/${FLAGSHIP_ID}`);
  expect(res?.status()).toBe(200);

  // 1. 2-column desktop layout with sticky right sidebar
  const sidebar = page.locator('aside');
  await expect(sidebar).toBeVisible();
  const layoutCheck = await page.evaluate(() => {
    const revSection = document.getElementById('mer-reviews');
    const aside = document.querySelector('aside');
    if (!revSection || !aside) return null;
    const mainRect = revSection.getBoundingClientRect();
    const asideRect = aside.getBoundingClientRect();
    const position = getComputedStyle(aside).position;
    return {
      asideRightOfMain: asideRect.left >= mainRect.right - 2,
      position,
    };
  });
  expect(layoutCheck).toBeTruthy();
  expect(layoutCheck!.asideRightOfMain).toBe(true);
  expect(layoutCheck!.position).toBe('sticky');

  // 2. Sticky sidebar trust shield, verified business link, and safe similar merchants
  await expect(page.getByTestId('merchant-sidebar-trust-shield')).toBeVisible();

  const bizLink = page.getByTestId('merchant-verified-business-link');
  await expect(bizLink).toBeVisible();
  const bizHref = await bizLink.getAttribute('href');
  expect(bizHref).toContain('/businesses/e2e-verified-retail-vn');
  const bizRes = await request.get(bizHref!);
  expect(bizRes.status()).toBe(200);

  const similarCard = page.getByTestId('merchant-sidebar-similar');
  await expect(similarCard).toBeVisible();
  const similarLinks = similarCard.locator('a[href^="/merchants/"]');
  expect(await similarLinks.count()).toBeGreaterThan(0);
  // High-risk and zero-data stores must never be recommended as similar peers
  const similarText = await similarCard.innerText();
  expect(similarText).not.toContain('High Risk Store');
  expect(similarText).not.toContain('No Data Store');

  // 3. 5-star to 1-star review distribution meter (seeded: one 5-star, one 4-star)
  const dist = page.getByTestId('merchant-star-distribution');
  await expect(dist).toBeVisible();
  for (const star of [5, 4, 3, 2, 1]) {
    await expect(
      page.getByTestId(`merchant-star-dist-row-${star}`)
    ).toBeVisible();
  }
  await expect(
    page
      .getByTestId('merchant-star-dist-row-5')
      .locator('[role="progressbar"]')
  ).toHaveAttribute('aria-valuenow', '50');
  await expect(
    page
      .getByTestId('merchant-star-dist-row-4')
      .locator('[role="progressbar"]')
  ).toHaveAttribute('aria-valuenow', '50');
  await expect(
    page
      .getByTestId('merchant-star-dist-row-1')
      .locator('[role="progressbar"]')
  ).toHaveAttribute('aria-valuenow', '0');

  // 4. Interactive review filter tabs + empty state + reset with focus restoration
  const tablist = page.getByTestId('merchant-review-filter-tabs');
  await expect(tablist).toBeVisible();
  const panel = page.getByTestId('merchant-review-tabpanel');
  const visibleArticles = panel.locator('article:visible');
  await expect(visibleArticles).toHaveCount(2);

  await page.getByTestId('merchant-review-tab-5').click();
  await expect(page.getByTestId('merchant-review-tab-5')).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(visibleArticles).toHaveCount(1);
  await expect(visibleArticles.first()).toContainText('Minh');

  await page.getByTestId('merchant-review-tab-4').click();
  await expect(visibleArticles).toHaveCount(1);
  await expect(visibleArticles.first()).toContainText('Lan Phương');

  // Empty bucket points aria-controls to the empty tabpanel and Reset restores focus to All
  const oneStarTab = page.getByTestId('merchant-review-tab-1');
  await oneStarTab.click();
  await expect(oneStarTab).toHaveAttribute(
    'aria-controls',
    'mer-rev-list-empty'
  );
  await expect(page.getByTestId('merchant-review-filter-empty')).toBeVisible();
  await expect(panel).toBeHidden();
  await page.getByTestId('merchant-review-filter-reset').click();
  const allTab = page.getByTestId('merchant-review-tab-all');
  await expect(allTab).toHaveAttribute('aria-selected', 'true');
  await expect(allTab).toBeFocused();
  await expect(visibleArticles).toHaveCount(2);

  // 5. Keyboard navigation across tabs (ArrowRight, End, Home, ArrowLeft)
  await allTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('merchant-review-tab-5')).toBeFocused();
  await expect(page.getByTestId('merchant-review-tab-5')).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.keyboard.press('End');
  await expect(page.getByTestId('merchant-review-tab-reply')).toBeFocused();
  await page.keyboard.press('Home');
  await expect(allTab).toBeFocused();
  await expect(allTab).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('merchant-review-tab-reply')).toBeFocused();

  // Ratings are always stars (no 10-point denominator anywhere)
  const bodyText = await page.locator('main').innerText();
  expect(bodyText).not.toMatch(/\d+(?:[.,]\d+)?\s?\/\s?10\b/);
});

test('mobile merchant profile stacks cleanly into 1 column with no horizontal overflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const res = await page.goto(`/merchants/${FLAGSHIP_ID}`);
  expect(res?.status()).toBe(200);

  const mobileLayout = await page.evaluate(() => {
    const revSection = document.getElementById('mer-reviews');
    const aside = document.querySelector('aside');
    if (!revSection || !aside) return null;
    const mainRect = revSection.getBoundingClientRect();
    const asideRect = aside.getBoundingClientRect();
    return {
      stackedBelow: asideRect.top >= mainRect.bottom - 2,
      overflowPx: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(mobileLayout).toBeTruthy();
  expect(mobileLayout!.stackedBelow).toBe(true);
  expect(mobileLayout!.overflowPx).toBeLessThanOrEqual(1);
});

test('no-data merchant shows honest 0-review empty state and fail-open unclaimed sidebar', async ({
  page,
}) => {
  const res = await page.goto(`/merchants/${NO_DATA_ID}`);
  expect(res?.status()).toBe(200);

  const emptyDist = page.getByTestId('merchant-star-distribution-empty');
  await expect(emptyDist).toBeVisible();
  await expect(emptyDist.locator('svg')).toHaveCount(0);
  await expect(page.getByTestId('merchant-star-distribution')).toHaveCount(0);
  await expect(page.getByTestId('merchant-review-filter-tabs')).toHaveCount(0);
  await expect(page.getByTestId('merchant-verified-business-link')).toHaveCount(
    0
  );
  await expect(page.getByTestId('merchant-claim-business-card')).toBeVisible();
});
