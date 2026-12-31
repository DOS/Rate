import { expect, test } from '@playwright/test';

// The footer call to action and the catalogue category switcher follow the
// active locale (DOS/Rate#646). /deals, /leaderboard and /merchants rendered
// the footer without a locale, which used to fall back to Vietnamese, and the
// switcher showed the Vietnamese category names from the database.
const TITLE = {
  vi: 'Tra cứu giá thật và đánh giá đã lọc trước khi đặt mua',
  en: 'Check the real price and filtered reviews before you buy',
};

// The 404 of a missing versus page is the locale not-found, painted by the
// client inside the locale layout (Next serves the server HTML as an empty
// shell, DOS/Rate#1625). An unknown path gets the static Vietnamese root 404,
// which has no site footer (DOS/Rate#1463).
const NOT_FOUND = '/compare/a-vs-b';

for (const path of ['/deals', '/leaderboard', '/merchants', NOT_FOUND]) {
  test(`the footer of ${path} reads in English`, async ({ page, baseURL }) => {
    await page
      .context()
      .addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: baseURL ?? '' }]);
    await page.goto(path);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    const footer = page.locator('.rate-footer-cta');
    if (path !== NOT_FOUND) {
      await expect(footer).toContainText(TITLE.en);
      await expect(footer).not.toContainText(TITLE.vi);
    }
    // The site footer (rendered on every page, the 404 included).
    const body = await page.locator('body').innerText();
    expect(body).toContain('part of the DOS ecosystem');
    expect(body).not.toContain('thuộc hệ sinh thái DOS');
  });
}

test('catalogue category names follow the locale', async ({
  page,
  baseURL,
}) => {
  await page
    .context()
    .addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: baseURL ?? '' }]);
  await page.goto('/smartphones');
  await expect(page.locator('label[for="cat-smartphones"]')).toHaveText(
    'Smartphones'
  );
  await expect(page.locator('label[for="cat-earbuds"]')).toHaveText('Earbuds');

  await page
    .context()
    .addCookies([{ name: 'NEXT_LOCALE', value: 'vi', url: baseURL ?? '' }]);
  await page.goto('/smartphones');
  // Vietnamese keeps the database names.
  await expect(page.locator('label[for="cat-smartphones"]')).toHaveText(
    'Điện thoại'
  );
});
