import { expect, test } from '@playwright/test';

// Specs use a GSMArena-style table with Best Buy fade-out collapse on both
// desktop and mobile (DOS/Rate#3431), keeping full SSR HTML for SEO while
// preventing specs from burying price history and seller offers.
const PRODUCT = '/smartphones/iphone-16-pro-max-256gb';

test('mobile renders fade-collapsed specs table and expands on click', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(PRODUCT);

  const table = page.locator('#specs-section [data-testid="specs-gsm-table"]');
  await expect(table).toBeVisible();

  const wrap = page.locator('#specs-section [data-collapsible-mode="fade"]');
  await expect(wrap).toHaveClass(/\bis-collapsed\b/);
  const collapsedMaxHeight = await wrap.evaluate(
    (el) => getComputedStyle(el).maxHeight
  );
  expect(collapsedMaxHeight).toBe('460px');

  const toggle = page.locator('#specs-section button[aria-expanded]');
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  // A click before hydration does nothing; retry until it opens.
  await expect(async () => {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
      await toggle.click();
    }
    await expect(toggle).toHaveAttribute('aria-expanded', 'true', {
      timeout: 500,
    });
  }).toPass();

  await expect(wrap).not.toHaveClass(/\bis-collapsed\b/);
  const expandedMaxHeight = await wrap.evaluate(
    (el) => getComputedStyle(el).maxHeight
  );
  expect(expandedMaxHeight).toBe('none');
});

test('desktop renders fade-collapsed specs table with visible toggle and expands on click', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(PRODUCT);

  const table = page.locator('#specs-section [data-testid="specs-gsm-table"]');
  await expect(table).toBeVisible();

  const wrap = page.locator('#specs-section [data-collapsible-mode="fade"]');
  await expect(wrap).toHaveClass(/\bis-collapsed\b/);

  const toggle = page.locator('#specs-section button[aria-expanded]');
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  await expect(async () => {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
      await toggle.click();
    }
    await expect(toggle).toHaveAttribute('aria-expanded', 'true', {
      timeout: 500,
    });
  }).toPass();

  await expect(wrap).not.toHaveClass(/\bis-collapsed\b/);
});

test('hash navigation to #specs-section auto-expands the specs table', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${PRODUCT}#specs-section`);

  const wrap = page.locator('#specs-section [data-collapsible-mode="fade"]');
  const toggle = page.locator('#specs-section button[aria-expanded]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(wrap).not.toHaveClass(/\bis-collapsed\b/);
});
