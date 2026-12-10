import { expect, test } from '@playwright/test';

// DOS/Rate#2302: opening the phone filter drawer moves focus into it.
// DOS/Rate#2307: price handles speak a unit; the result count is announced.
test('the phone filter drawer takes focus when it opens', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/smartphones');
  await page.waitForLoadState('networkidle');
  const trigger = page.getByTestId('filter-drawer-trigger');
  await trigger.focus();
  await page.keyboard.press('Enter');
  const drawer = page.locator('#filterSlider');
  await expect(drawer).toHaveAttribute('data-open', 'true');
  expect(
    await page.evaluate(() =>
      document.getElementById('filterSlider')?.contains(document.activeElement)
    )
  ).toBe(true);
  // Escape closes it and returns focus to the trigger.
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveAttribute('data-open', 'false');
  await expect(trigger).toBeFocused();
});

test('price slider handles have a spoken value with a unit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/smartphones');
  await page.waitForLoadState('networkidle');
  const handles = page.locator('[role="slider"]');
  expect(await handles.count()).toBeGreaterThan(0);
  for (let i = 0; i < (await handles.count()); i++) {
    const text = await handles.nth(i).getAttribute('aria-valuetext');
    expect(text ?? '').toMatch(/\d+\s+\S+/);
  }
});

test('the result count is a polite live region', async ({ page }) => {
  await page.goto('/smartphones');
  const status = page.getByTestId('catalog-results-status');
  await expect(status).toHaveAttribute('role', 'status');
  await expect(status).toHaveAttribute('aria-live', 'polite');
  await expect(status.getByRole('heading', { level: 2 })).toContainText(/\d/);
});
