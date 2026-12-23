import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

// The redundant review authenticity bar was removed in favor of the single
// unified trust summary bar (DOS/Rate#4652), and the remaining summary bars
// must stay free of prohibited ARIA attributes (DOS/Rate#1071).
test('the review summary omits redundant authenticity bars and passes aria checks', async ({
  page,
}) => {
  expect(
    (await page.goto('/smartphones/iphone-16-pro-max-256gb'))?.status()
  ).toBe(200);
  await expect(
    page.locator('[data-testid="review-authenticity-bar"]')
  ).toHaveCount(0);
  await expect(page.getByTestId('review-summary-meta-bar')).toBeVisible();

  await page.waitForLoadState('networkidle');
  const results = await new AxeBuilder({ page })
    .withRules(['aria-prohibited-attr'])
    .analyze();
  expect([...results.violations, ...results.incomplete]).toEqual([]);
});
