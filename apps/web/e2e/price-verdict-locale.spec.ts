import { expect, test } from '@playwright/test';

// Price verdicts follow the active locale instead of the Vietnamese strings
// rate-api builds (DOS/Rate#559). The API payload still carries those strings,
// so this checks the visible text, not the raw HTML.
const PRODUCT = '/smartphones/iphone-16-pro-max-256gb';
const VI_VERDICT_TEXT = [
  'Cảnh báo giảm giá ảo',
  'Nghi nâng giá gốc',
  'Giảm giá thật',
  'Đáy giá lịch sử',
  'Giá ổn định',
  'trung vị lịch sử',
];
// Historic-low labels are left out: cs "Historické minimum" is also the chart
// legend, so it would match without any verdict on the page.
const LABELS = {
  en: [
    'Fake discount alert',
    'Suspected inflated list price',
    'Real discount',
    'Stable price',
  ],
  cs: [
    'Varování: falešná sleva',
    'Podezření na navýšenou původní cenu',
    'Skutečná sleva',
    'Stabilní cena',
  ],
};

for (const [locale, labels] of Object.entries(LABELS)) {
  test(`price verdicts on the product page read in ${locale}`, async ({
    page,
    baseURL,
  }) => {
    await page
      .context()
      .addCookies([{ name: 'NEXT_LOCALE', value: locale, url: baseURL ?? '' }]);
    await page.goto(PRODUCT);
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    // Viewport-lazy ProductOffersExplorer mounts when scrolled into view (DOS/Rate#3956).
    const offersTable = page.locator('#offers-table');
    await offersTable.scrollIntoViewIfNeeded();
    await expect(
      offersTable.locator('[data-lazy-section="offers-explorer"]')
    ).toHaveCount(0);
    await expect(offersTable.locator('tbody tr').first()).toBeVisible();
    const text = await page.locator('body').innerText();
    for (const vi of VI_VERDICT_TEXT) expect(text).not.toContain(vi);
    expect(labels.some((label) => text.includes(label))).toBe(true);
  });
}
