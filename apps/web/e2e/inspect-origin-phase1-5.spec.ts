import { expect, test } from '@playwright/test';

const TEN_POINT_TEXT =
  /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])|out of 10\b|10-point|thang (?:điểm )?10/i;

// Minimal valid 1x1 transparent PNG bytes.
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

for (const colorScheme of ['light', 'dark'] as const) {
  test(`origin Phase 1.5: GS1 Digital Link, image upload decode, and privacy-safe history in ${colorScheme} mode (#4332)`, async ({
    page,
  }) => {
    const SERIAL_RAW = 'SN998877';
    const TEST_IMEI = '490154203237518';
    const TEST_EAN13 = '8934588012112';
    const GS1_WITH_SERIAL = `https://example.com/01/08934588012112/10/LOT2026A/11/250601/17/290630/21/${SERIAL_RAW}`;
    const GS1_EXPIRED_PUBLIC =
      'https://example.com/01/08934588012112?10=BATCH01&17=200101';

    const leakedRequests: string[] = [];
    const uploadRequests: string[] = [];

    page.on('request', (req) => {
      const url = req.url();
      if (url.includes(SERIAL_RAW) || url.includes(TEST_IMEI)) {
        leakedRequests.push(url);
      }
      if (req.method() !== 'GET' && req.method() !== 'HEAD') {
        uploadRequests.push(`${req.method()} ${url}`);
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

    // Start from clean localStorage.
    await page.evaluate(() => {
      window.localStorage.removeItem('rate:origin-verify-history:v1');
    });

    const codeInput = workspace.getByTestId('origin-code-input');
    const submitBtn = workspace.getByTestId('origin-verify-submit');

    // 1. GS1 Digital Link with AI 01, 10, 11, 17, and sensitive AI 21 serial.
    await codeInput.fill(GS1_WITH_SERIAL);
    await submitBtn.click();

    await expect(
      workspace.getByTestId('origin-gs1-digital-link-card')
    ).toBeVisible();
    await expect(workspace.getByTestId('origin-gs1-dl-gtin')).toContainText(
      '893 4588 01211 2'
    );
    await expect(workspace.getByTestId('origin-gs1-dl-country')).toContainText(
      '893'
    );
    await expect(workspace.getByTestId('origin-gs1-dl-lot')).toContainText(
      'LOT2026A'
    );
    await expect(workspace.getByTestId('origin-gs1-dl-mfg')).toBeVisible();
    await expect(
      workspace.getByTestId('origin-gs1-dl-exp-status')
    ).toBeVisible();
    await expect(workspace.getByTestId('origin-gs1-dl-serial')).toContainText(
      'SN****77'
    );
    await expect(
      workspace.getByTestId('origin-gs1-dl-serial-privacy')
    ).toBeVisible();

    // Raw serial must NEVER appear in the result card, URL preview, page URL, or localStorage.
    const resultCardText = await workspace
      .getByTestId('origin-result-card')
      .innerText();
    expect(resultCardText).not.toContain(SERIAL_RAW);
    await expect(workspace.getByTestId('origin-qr-url-preview')).toContainText(
      '/21/****'
    );
    expect(page.url()).not.toContain(SERIAL_RAW);

    const historyAfterSerial = await page.evaluate(() =>
      window.localStorage.getItem('rate:origin-verify-history:v1')
    );
    expect(historyAfterSerial).toBeNull();

    // DOSafe handoff CTA remains available.
    await expect(workspace.getByTestId('origin-qr-handoff-btn')).toBeVisible();

    // 1b. Malformed GTIN + AI 21 and /21/-before-/01/ also mask serial in UI & never hit localStorage.
    await codeInput.fill(`https://example.com/01/badgtin/21/${SERIAL_RAW}`);
    await submitBtn.click();
    await expect(workspace.getByTestId('origin-qr-url-preview')).toContainText(
      '/21/****'
    );
    expect(
      await workspace.getByTestId('origin-result-card').innerText()
    ).not.toContain(SERIAL_RAW);
    expect(
      await page.evaluate(() =>
        window.localStorage.getItem('rate:origin-verify-history:v1')
      )
    ).toBeNull();

    // 2. Public GS1 Digital Link (no AI 21) with expired date IS recorded in history.
    await codeInput.fill(GS1_EXPIRED_PUBLIC);
    await submitBtn.click();
    await expect(workspace.getByTestId('origin-gs1-dl-lot')).toContainText(
      'BATCH01'
    );
    await expect(
      workspace.getByTestId('origin-gs1-dl-exp-status')
    ).toBeVisible();
    await expect(workspace.getByTestId('origin-history-section')).toBeVisible();
    await expect(workspace.getByTestId('origin-history-chip')).toHaveCount(1);

    // 3. Submit IMEI + raw serial text -> must NEVER be persisted into localStorage.
    await codeInput.fill(TEST_IMEI);
    await submitBtn.click();
    await expect(
      workspace.getByTestId('origin-imei-privacy-badge')
    ).toBeVisible();

    await codeInput.fill('SN:ABC987654321');
    await submitBtn.click();
    await expect(workspace.getByTestId('origin-qr-text-preview')).toBeVisible();

    const storedAfterSensitive = await page.evaluate(() =>
      window.localStorage.getItem('rate:origin-verify-history:v1')
    );
    expect(storedAfterSensitive).not.toContain(TEST_IMEI);
    expect(storedAfterSensitive).not.toContain('ABC987654321');
    expect(storedAfterSensitive).not.toContain(SERIAL_RAW);

    // 4. Client-side image upload decode with stubbed BarcodeDetector + createImageBitmap.
    await page.evaluate((ean) => {
      const win = window as unknown as {
        BarcodeDetector?: unknown;
        createImageBitmap?: unknown;
      };
      win.createImageBitmap = async () => ({ close: () => {} });
      win.BarcodeDetector = class MockBarcodeDetector {
        static async getSupportedFormats() {
          return ['ean_13', 'qr_code'];
        }
        async detect() {
          return [{ rawValue: ean, format: 'ean_13' }];
        }
      };
    }, TEST_EAN13);

    // Reset non-GET request tracker immediately before image upload so unrelated
    // page-load requests cannot trigger false positives.
    uploadRequests.length = 0;

    await workspace.getByTestId('origin-image-file-input').setInputFiles({
      name: 'product-barcode.png',
      mimeType: 'image/png',
      buffer: TINY_PNG_BYTES,
    });

    await expect(
      workspace.getByTestId('origin-image-decode-status')
    ).toBeVisible();
    await expect(workspace.getByTestId('origin-formatted-code')).toContainText(
      '893 4588 01211 2'
    );
    // Zero upload POST/PUT requests sent to any server.
    expect(uploadRequests).toEqual([]);

    // 5. History now has 2 non-sensitive entries; clicking a chip re-verifies locally.
    await expect(workspace.getByTestId('origin-history-chip')).toHaveCount(2);
    await workspace.getByTestId('origin-history-chip').nth(1).click();
    await expect(
      workspace.getByTestId('origin-gs1-digital-link-card')
    ).toBeVisible();

    // 6. Desktop 1440px and Mobile 390px zero horizontal overflow + 5-star/no-em-dash guards.
    const desktopOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth
    );
    expect(
      desktopOverflow,
      `desktop overflow (${colorScheme})`
    ).toBeLessThanOrEqual(0);

    const mainText = await page.locator('main').first().innerText();
    expect(mainText).not.toMatch(TEN_POINT_TEXT);
    expect(mainText).not.toMatch(/[\u2013\u2014]/);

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

    // 7. Unsupported browser image decode shows honest fallback guidance.
    await page.evaluate(() => {
      const win = window as unknown as { BarcodeDetector?: unknown };
      win.BarcodeDetector = undefined;
    });
    // Reset non-GET request tracker immediately before image upload so unrelated
    // page-load requests cannot trigger false positives.
    uploadRequests.length = 0;

    await workspace.getByTestId('origin-image-file-input').setInputFiles({
      name: 'fallback-check.png',
      mimeType: 'image/png',
      buffer: TINY_PNG_BYTES,
    });
    await expect(
      workspace.getByTestId('origin-image-decode-status')
    ).toHaveAttribute('role', 'alert');

    // 8. Clear history removes localStorage key and hides history section.
    await workspace.getByTestId('origin-history-clear-btn').click();
    await expect(workspace.getByTestId('origin-history-section')).toHaveCount(
      0
    );
    const afterClear = await page.evaluate(() =>
      window.localStorage.getItem('rate:origin-verify-history:v1')
    );
    expect(afterClear).toBeNull();
    expect(leakedRequests).toEqual([]);
  });
}
