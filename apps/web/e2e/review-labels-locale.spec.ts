import { expect, test } from '@playwright/test';

// The review disclosure badge and the star-distribution warning follow the
// active locale instead of the Vietnamese strings rate-api builds
// (DOS/Rate#566). The seeded phone has six 5-star reviews, five of them
// star-only and one sponsored. Its review weight badges and the score blend
// note are localized the same way (DOS/Rate#574).
const PRODUCT = '/smartphones/e2e-review-labels-phone';
const LABELS = {
  vi: {
    badge: 'Quảng cáo',
    blendNote: '100% điểm người dùng',
    warning:
      'Cảnh báo phân bố sao bất thường: 100% đánh giá là 5 sao tuyệt đối (83% chỉ chấm sao hoặc thiếu chi tiết trải nghiệm)',
  },
  en: {
    badge: 'Advertising',
    blendNote: '100% user score',
    warning:
      'Unusual star distribution: 100% of reviews are a perfect 5 stars (83% are star-only or lack details about the experience)',
  },
};

for (const [locale, labels] of Object.entries(LABELS)) {
  test(`review labels on the product page read in ${locale}`, async ({
    page,
    baseURL,
  }) => {
    await page
      .context()
      .addCookies([{ name: 'NEXT_LOCALE', value: locale, url: baseURL ?? '' }]);
    expect((await page.goto(PRODUCT))?.status()).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(
      page.getByTestId('star-distribution-anomaly-alert')
    ).toHaveText(labels.warning);
    await expect(
      page
        .locator('.badge, [data-slot="badge"]', { hasText: labels.badge })
        .first()
    ).toBeVisible();
    // AI debug weight pills and 6-factor breakdown details are stripped from
    // review cards (DOS/Rate#4652).
    await expect(page.getByTestId('review-6axis-breakdown')).toHaveCount(0);
    await expect(page.getByTestId('review-rating-weight')).toHaveCount(0);
    // The seeded phone has buyer reviews only, so the note is the user-only one.
    await expect(
      page.getByText(labels.blendNote, { exact: true })
    ).toBeVisible();
    // Plain words in the review section's own labels: no ranking jargon.
    const reviewsText = (
      await page.locator('#jreviews-section').innerText()
    ).toLowerCase();
    for (const jargon of ['wilson', 'audit', 'seeding /', '/ seeding']) {
      expect(reviewsText).not.toContain(jargon);
    }
    if (locale !== 'vi') {
      const text = await page.locator('body').innerText();
      expect(text).not.toContain(LABELS.vi.warning);
      expect(text).not.toContain('Cảnh báo phân bố sao');
      expect(text).not.toContain(LABELS.vi.badge);
      for (const vi of [
        'Trọng số',
        'Tỷ trọng:',
        '100% điểm người dùng',
        'Chưa đủ dữ liệu',
        'Hiển thị riêng (gộp',
      ])
        expect(text).not.toContain(vi);
    }
  });
}
