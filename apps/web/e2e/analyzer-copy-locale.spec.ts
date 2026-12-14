import { expect, test } from '@playwright/test';

// The review analyzer stores Vietnamese template texts (review reasons, plus
// legacy count-only summaries and the generic fallback pro). On the product
// page, review reasons read in the active locale (DOS/Rate#647), while
// count-only summary boilerplate and the generic fallback pro are suppressed
// (DOS/Rate#3866). Seeded on the phone used by review-labels-locale.spec.ts.
const PRODUCT = '/smartphones/e2e-review-labels-phone';
const COPY = {
  vi: {
    summary:
      'Lần phân tích gần nhất (một nơi bán) đã xét 6 đánh giá: giữ lại 6 đánh giá thực chất',
    pro: 'Nhận phản hồi tích cực từ người dùng thực tế',
    reason: 'Đánh giá chi tiết, hợp lệ từ người dùng thực tế.',
  },
  en: {
    summary:
      'The latest analysis (one store) checked 6 reviews: kept 6 genuine reviews',
    pro: 'Positive feedback from real users',
    reason: 'Detailed, valid review from a real user.',
  },
  cs: {
    summary:
      'Poslední analýza (jeden obchod) prověřila 6 recenzí: ponecháno 6 skutečných recenzí',
    pro: 'Pozitivní zpětná vazba od skutečných uživatelů',
    reason: 'Podrobná, platná recenze od skutečného uživatele.',
  },
};

for (const [locale, copy] of Object.entries(COPY)) {
  test(`analyzer texts on the product page read in ${locale}`, async ({
    page,
    baseURL,
  }) => {
    await page
      .context()
      .addCookies([{ name: 'NEXT_LOCALE', value: locale, url: baseURL ?? '' }]);
    expect((await page.goto(PRODUCT))?.status()).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    const body = page.locator('body');
    // Count-only boilerplate summaries and generic fallback pros are suppressed
    // (DOS/Rate#3866), while per-review reasons remain localized (#647).
    await expect(body).not.toContainText(copy.summary);
    await expect(body).not.toContainText(copy.pro);
    await expect(page.getByTestId('review-ai-verdict')).toHaveCount(0);
    await expect(body).toContainText(copy.reason);
    // The seeded legacy summary mentions "seeding"; suppressing it also ensures
    // raw DB jargon never leaks into the review section (#656, #3866).
    await expect(page.locator('#jreviews-section')).not.toContainText(
      /seeding/i
    );
    if (locale !== 'vi') {
      const text = await body.innerText();
      for (const vi of Object.values(COPY.vi)) expect(text).not.toContain(vi);
    }

    // The review search matches the reason as shown, in the active locale.
    const reasonWord = copy.reason.split(' ')[1]!.replace(/[,.]$/, '');
    await page.locator('input[type="search"]').first().fill(reasonWord);
    await expect(
      page.getByText(copy.reason, { exact: false }).first()
    ).toBeVisible();
  });
}
