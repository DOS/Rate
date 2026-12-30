import { expect, test } from '@playwright/test';

// DOS/Rate#2303: focused controls are never hidden under the fixed tray.
// DOS/Rate#2304: the tray is a named region, announces changes and has a
// skip link.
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

test.describe('with items in the tray', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript((value) => {
      window.localStorage.setItem('rate_compare_tray_v1', value);
    }, JSON.stringify(items));
  });

  test('the tray is a named region', async ({ page }) => {
    await page.goto('/deals');
    const region = page.getByRole('region', {
      name: /khay so sánh|comparison tray/i,
    });
    await expect(region).toBeVisible();
    await expect(region).toHaveAttribute('id', 'rate-compare-tray');
  });

  test('a skip link reaches the tray from the top of the page', async ({
    page,
  }) => {
    await page.goto('/deals');
    const skip = page.getByTestId('compare-tray-skip-link');
    await expect(skip).toHaveCount(1);
    // Tab 1 is the content skip link, tab 2 the tray skip link.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(skip).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#rate-compare-tray')).toBeFocused();
  });

  test('the page pads its scroll area by the tray height', async ({ page }) => {
    await page.goto('/deals');
    await expect(page.getByTestId('compare-tray-bar')).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() =>
          parseFloat(
            getComputedStyle(document.documentElement).scrollPaddingBottom
          )
        )
      )
      .toBeGreaterThan(40);
  });

  test('removing the last item clears the padding', async ({ page }) => {
    await page.goto('/deals');
    await page.getByRole('button', { name: /xóa tất cả|clear all/i }).click();
    await expect(page.getByTestId('compare-tray-bar')).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(() =>
          document.documentElement.style.getPropertyValue(
            '--rate-compare-tray-offset'
          )
        )
      )
      .toBe('');
  });
});

test('adding an item is announced and the skip link appears', async ({
  page,
}) => {
  await page.goto('/smartphones');
  await page.waitForLoadState('networkidle');
  const status = page.getByTestId('compare-tray-status');
  await expect(status).toHaveCount(1);
  await expect(status).toHaveText('');
  await expect(page.getByTestId('compare-tray-skip-link')).toHaveCount(0);
  const toggle = page
    .getByRole('button', { name: /^(So sánh|Compare|Porovnat): / })
    .first();
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(status).not.toHaveText('');
  await expect(page.getByTestId('compare-tray-skip-link')).toHaveCount(1);
});
