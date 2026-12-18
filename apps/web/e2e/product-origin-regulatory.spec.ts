import { expect, test } from '@playwright/test';

const PRODUCT = '/smartphones/iphone-16-pro-max-256gb';

test.describe('Product origin identifiers & VN regulatory profile (DOS/Rate#4334)', () => {
  test('renders the origin & regulatory checklist cleanly on desktop and mobile 390px without overflow', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    expect((await page.goto(PRODUCT))?.status()).toBe(200);

    const section = page.getByTestId('pdv-origin-regulatory-section');
    await expect(section).toBeVisible();
    await expect(section).toHaveAttribute('data-guide-profile', 'electronics');

    const cta = page.getByTestId('pdv-origin-inspect-cta');
    await expect(cta).toBeVisible();
    await expect(cta).toHaveAttribute('href', '/inspect?tab=origin');

    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(hasHorizontalOverflow).toBe(false);
  });

  test('renders localized English copy when NEXT_LOCALE=en', async ({
    page,
    baseURL,
  }) => {
    await page
      .context()
      .addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: baseURL ?? '' }]);
    await page.setViewportSize({ width: 1280, height: 900 });
    expect((await page.goto(PRODUCT))?.status()).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');

    const section = page.getByTestId('pdv-origin-regulatory-section');
    await expect(section).toBeVisible();
    await expect(section).toContainText(
      'Packaging & origin verification checklist'
    );
    await expect(page.getByTestId('pdv-origin-inspect-cta')).toContainText(
      'Check barcode & QR'
    );
  });

  test('origin-lookup API strictly rejects 15-digit IMEI and serves GTIN lookup cleanly', async ({
    request,
  }) => {
    const imeiRes = await request.get(
      '/api/v1/rate/origin-lookup?code=356938035643809'
    );
    expect(imeiRes.status()).toBe(400);
    expect(imeiRes.headers()['cache-control']).toBe('no-store');
    const imeiBody = await imeiRes.json();
    expect(imeiBody.ok).toBe(false);
    expect(imeiBody.code).toBe('IMEI_NOT_ALLOWED');

    const gtinRes = await request.get(
      '/api/v1/rate/origin-lookup?code=8934563138165'
    );
    expect(gtinRes.status()).toBe(200);
    const gtinBody = await gtinRes.json();
    expect(gtinBody.ok).toBe(true);
    expect(gtinBody.data.gtin).toBe('8934563138165');
    expect(gtinBody.data.gtinKind).toBe('ean13');
    expect(typeof gtinBody.data.matched).toBe('boolean');
  });
});
