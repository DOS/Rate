import { expect, test } from '@playwright/test';

// DOS/Rate#2306: on phones every control in the home search suggestions sits
// inside the viewport, so tabbing never lands outside the clipped panel.
for (const width of [320, 375, 390]) {
  test(`home search suggestions fit a ${width}px screen`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page
      .getByRole('combobox')
      .or(page.locator('input[type="search"], input[type="text"]').first())
      .first()
      .focus();
    const buttons = page.locator('button[aria-label*="So sánh: "]');
    test.skip((await buttons.count()) === 0, 'seed shows no suggestions');
    const outside = await page.evaluate((vw) => {
      const bad: string[] = [];
      for (const el of document.querySelectorAll(
        '[class*="inset-x-"] a[href], [class*="inset-x-"] button'
      )) {
        const r = el.getBoundingClientRect();
        if (r.width === 0) continue;
        if (r.left < -1 || r.right > vw + 1) {
          bad.push(
            `${el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 30)} ${Math.round(r.left)}-${Math.round(r.right)}`
          );
        }
      }
      return bad;
    }, width);
    expect(outside).toEqual([]);
  });
}
