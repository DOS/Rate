import { expect, test } from '@playwright/test';

const TEN_POINT_TEXT =
  /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])|out of 10\b|10-point|thang (?:điểm )?10/i;

for (const colorScheme of ['light', 'dark'] as const) {
  test(`manual EAN-13 and IMEI verification on /inspect in ${colorScheme} mode with zero overflow (#4320)`, async ({
    page,
  }) => {
    const apiUrlsWithImei: string[] = [];
    const TEST_IMEI = '490154203237518';
    const TEST_EAN13 = '8934588012112';

    page.on('request', (req) => {
      if (req.url().includes(TEST_IMEI)) {
        apiUrlsWithImei.push(req.url());
      }
    });

    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width: 1440, height: 900 });
    expect((await page.goto('/inspect'))?.status()).toBe(200);

    const workspace = page.locator(
      '#main-content [data-lazy-section="deep-inspect-workspace"]'
    );
    await workspace.getByTestId('inspect-mode-origin').click();
    await expect(workspace).toHaveAttribute('data-inspect-hydrated', 'true');

    const codeInput = workspace.getByTestId('origin-code-input');
    await expect(codeInput).toBeVisible();

    // 1. Verify valid Vietnamese EAN-13 barcode.
    await codeInput.fill(TEST_EAN13);
    await workspace.getByTestId('origin-verify-submit').click();

    await expect(workspace.getByTestId('origin-result-card')).toBeVisible();
    await expect(workspace.getByTestId('origin-formatted-code')).toContainText(
      '893 4588 01211 2'
    );
    await expect(workspace.getByTestId('origin-gs1-country')).toContainText(
      '893'
    );
    await expect(
      workspace.getByTestId('origin-honest-disclaimer')
    ).toBeVisible();
    await expect(
      workspace.getByTestId('origin-brand-portals-card')
    ).toBeVisible();
    await expect(
      workspace.getByTestId('origin-vn-checklist-card')
    ).toBeVisible();

    // Verify 0 horizontal overflow on Desktop 1440x900.
    const desktopOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth
    );
    expect(
      desktopOverflow,
      `desktop overflow (${colorScheme})`
    ).toBeLessThanOrEqual(0);

    // Verify strictly 5-star UI (no /10 anywhere) and zero em/en-dashes in main.
    const mainText = await page.locator('main').first().innerText();
    expect(mainText).not.toMatch(TEN_POINT_TEXT);
    expect(mainText).not.toMatch(/[\u2013\u2014]/);

    // 2. Verify valid 15-digit IMEI locally (never sent to backend or URL).
    await codeInput.fill(TEST_IMEI);
    await workspace.getByTestId('origin-verify-submit').click();

    await expect(workspace.getByTestId('origin-formatted-code')).toContainText(
      '49-015420-323751-8'
    );
    await expect(
      workspace.getByTestId('origin-imei-privacy-badge')
    ).toBeVisible();
    await expect(
      workspace.getByTestId('origin-imei-valid-detail')
    ).toBeVisible();
    expect(page.url()).not.toContain(TEST_IMEI);
    expect(apiUrlsWithImei).toEqual([]);

    // 3. Verify Mobile 390x844 has 0 horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.fonts.ready);
    const mobileOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth
    );
    expect(
      mobileOverflow,
      `mobile overflow (${colorScheme})`
    ).toBeLessThanOrEqual(0);

    // 4. Verify QR URL payload blocks auto-redirect and shows safe handoff CTA.
    const qrSampleUrl = 'https://shopee.vn/item-i.88201679.27110898667';
    await codeInput.fill(qrSampleUrl);
    await workspace.getByTestId('origin-verify-submit').click();
    await expect(workspace.getByTestId('origin-qr-url-preview')).toContainText(
      'shopee.vn'
    );
    await expect(workspace.getByTestId('origin-qr-handoff-btn')).toBeVisible();
    expect(page.url()).toContain('/inspect');

    // 5. Verify Back-navigation onto a ?q=<IMEI> history entry strips the URL
    // and never leaks the IMEI to backend inspect APIs.
    await page.evaluate((imei) => {
      window.history.pushState(null, '', `/inspect?q=${imei}`);
      window.history.pushState(null, '', '/inspect?q=iPhone%2016');
      window.history.back();
    }, TEST_IMEI);
    await expect.poll(() => page.url()).not.toContain(TEST_IMEI);
    await expect(workspace.getByTestId('origin-formatted-code')).toContainText(
      '49-015420-323751-8'
    );
    expect(apiUrlsWithImei).toEqual([]);
  });
}
