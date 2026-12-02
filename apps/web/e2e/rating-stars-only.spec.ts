import { expect, test } from '@playwright/test';

// DOS/Rate#2188 (AGENTS.md 0.8): every rating users see is stars on a 5-star
// scale, never a bare number like "6.2" or "6.2/10". The seed stores expert
// scores on 0-5 (3.1, 4.2, 4.3) that the API resolves to 6.2, 8.4 and 8.6 on
// 0-10, so a stored 10-point number printed on a page shows up here.
test.use({
  storageState: {
    cookies: [
      {
        name: 'NEXT_LOCALE',
        value: 'en',
        domain: 'localhost',
        path: '/',
        expires: -1,
        httpOnly: false,
        secure: false,
        sameSite: 'Lax',
      },
    ],
    origins: [],
  },
});

// A score before "/10", not a date like 31/10/2026.
const TEN_POINT_TEXT =
  /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])|out of 10\b|10-point/i;
const TEN_POINT_VALUES = ['6.2', '8.4', '8.6'];

/** True when the text holds `value` as a number of its own ("6.2", not "26.25" or "6.2%"). */
const printsNumber = (text: string, value: string) =>
  new RegExp(`(?<![\\d.])${value.replace('.', '\\.')}(?![\\d%])`).test(text);

const TABLET_A = 'e2e-rated-tablet-a';
const TABLET_B = 'e2e-rated-tablet-b';

const PAGES: ReadonlyArray<{ name: string; path: string }> = [
  { name: 'product', path: `/tablets/${TABLET_A}` },
  { name: 'phone product', path: '/smartphones/iphone-16-pro-max-256gb' },
  { name: 'leaderboard', path: '/leaderboard?cat=tablets' },
  { name: 'default leaderboard', path: '/leaderboard' },
  { name: 'versus', path: `/compare/${TABLET_A}-vs-${TABLET_B}` },
  { name: 'compare', path: `/compare?slugs=${TABLET_A},${TABLET_B}` },
  { name: 'category catalog', path: '/tablets' },
  { name: 'phone catalog', path: '/smartphones' },
  { name: 'service', path: '/vps-hosting/e2e-rated-vps' },
  { name: 'place', path: '/restaurants/e2e-rated-restaurant' },
];

for (const { name, path } of PAGES) {
  test(`${name} page shows no rating on the 10-point scale`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    expect((await page.goto(path))?.status(), path).toBe(200);
    await page.waitForLoadState('networkidle');

    const text = await page.locator('body').innerText();
    expect(text).not.toMatch(TEN_POINT_TEXT);

    // The stars' accessible names are what screen readers read.
    const labels = await page
      .locator('[aria-label]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
    for (const label of labels) {
      expect(label ?? '').not.toMatch(TEN_POINT_TEXT);
    }

    // A rating value printed next to stars is on the 5-star scale.
    const printed = await page
      .locator('.rate-stars-value')
      .evaluateAll((els) => els.map((el) => el.textContent?.trim() ?? ''));
    for (const value of printed) {
      expect(
        Number(value.replace(',', '.')),
        `${name}: ${value}`
      ).toBeLessThanOrEqual(5);
    }
  });
}

test('the expert score is stars under the Expert label, not 6.2', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  expect((await page.goto(`/tablets/${TABLET_A}`))?.status()).toBe(200);
  const expert = page.getByTestId('pdv-expert-score');
  await expect(expert).toBeVisible();
  await expect(page.locator('.rate-pdv-score-label.is-expert')).toContainText(
    'Expert'
  );
  await expect(expert.locator('.rate-stars-fill')).toHaveCount(1);
  await expect(expert).toHaveAttribute('data-rating', '3.1');
  await expect(expert).toHaveAttribute('aria-label', /^3\.1 out of 5 stars/);
  const text = await page.locator('body').innerText();
  for (const value of TEN_POINT_VALUES) {
    expect(printsNumber(text, value), value).toBe(false);
  }
});

test('the leaderboard, versus and service pages print the stars, not 8.4 or 8.6', async ({
  page,
}) => {
  for (const path of [
    '/leaderboard?cat=tablets',
    `/compare/${TABLET_A}-vs-${TABLET_B}`,
    '/vps-hosting/e2e-rated-vps',
  ]) {
    expect((await page.goto(path))?.status(), path).toBe(200);
    await page.waitForLoadState('networkidle');
    const text = await page.locator('body').innerText();
    for (const value of ['8.4', '8.6']) {
      expect(printsNumber(text, value), `${path}: ${value}`).toBe(false);
    }
  }
});

test('versus verdict and banner name stars, not bare scores or 10-point words', async ({
  page,
}) => {
  expect(
    (await page.goto(`/compare/${TABLET_A}-vs-${TABLET_B}`))?.status()
  ).toBe(200);
  const verdict = page.getByTestId('versus-verdict');
  await expect(verdict).toBeVisible();
  await expect(verdict).toContainText('★');
  const text = await page.locator('body').innerText();
  expect(text).not.toMatch(/10-point|thang 10|per point|\/ pt\b/i);
});
