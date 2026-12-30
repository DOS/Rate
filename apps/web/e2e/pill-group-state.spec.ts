import { expect, test, type Page } from '@playwright/test';

type GroupCheck =
  | string
  | RegExp
  | { readonly name: string | RegExp; readonly lazySection: string }
  | {
      readonly name: string | RegExp;
      readonly openTrigger: string;
      readonly readySelector: string;
    };

// Single-select pill groups across the site are named groups that expose the
// pressed choice, not only its colour (DOS/Rate#1069).
const PAGES: { path: string; groups: GroupCheck[] }[] = [
  {
    path: '/smartphones/iphone-16-pro-max-256gb',
    groups: [
      // Viewport-lazy below-the-fold price history (DOS/Rate#3948).
      { name: 'Gian hàng:', lazySection: 'price-history' },
      { name: 'Khoảng thời gian', lazySection: 'price-history' },
      // Viewport-lazy below-the-fold calculator (DOS/Rate#3937).
      { name: 'Chu kỳ sử dụng', lazySection: 'value-calculator' },
    ],
  },
  {
    path: '/deals',
    groups: [
      {
        name: /Ngành hàng/,
        openTrigger: '[data-testid="deals-filter-sheet-trigger"]',
        readySelector: '[data-testid="deals-filter-sheet"]',
      },
    ],
  },
  {
    path: '/merchants',
    groups: ['Lọc theo sàn', 'Lọc theo rủi ro đánh giá'],
  },
  {
    path: '/developers',
    groups: [
      // Viewport-lazy below-the-fold API playground (DOS/Rate#3959).
      { name: /Chọn nhanh một truy vấn mẫu/, lazySection: 'api-playground' },
      { name: /Mã/, lazySection: 'api-playground' },
    ],
  },
];

async function revealLazySectionIfPresent(page: Page, section: string) {
  const placeholder = page.locator(`[data-lazy-section="${section}"]`).first();
  if ((await placeholder.count()) === 0) return;
  await placeholder.scrollIntoViewIfNeeded().catch(() => {
    // Placeholder detaches once the lazy chunk mounts between count() and scroll.
  });
}

async function revealSecondaryFiltersIfPresent(
  page: Page,
  name: string | RegExp
) {
  if (name !== 'Lọc theo rủi ro đánh giá') return;
  const details = page.getByTestId('merchant-secondary-filters').first();
  if ((await details.count()) === 0) return;
  const isOpen = await details.evaluate((el) => (el as HTMLDetailsElement).open);
  if (!isOpen) {
    await details.locator('summary').first().click();
  }
}

async function pressedIn(page: Page, name: string | RegExp) {
  await revealSecondaryFiltersIfPresent(page, name);
  const group = page.getByRole('group', { name }).first();
  await expect(group).toBeVisible();
  return group.getByRole('button', { pressed: true });
}

for (const { path, groups } of PAGES) {
  test(`${path} pill groups expose the pressed choice`, async ({ page }) => {
    expect((await page.goto(path))?.status()).toBe(200);
    for (const check of groups) {
      const name =
        typeof check === 'string' || check instanceof RegExp
          ? check
          : check.name;
      if (typeof check === 'object' && !(check instanceof RegExp)) {
        if ('lazySection' in check) {
          await revealLazySectionIfPresent(page, check.lazySection);
        } else if ('openTrigger' in check) {
          await page.locator(check.openTrigger).click();
          await expect(page.locator(check.readySelector)).toBeVisible();
        }
      }
      await expect(await pressedIn(page, name)).toHaveCount(1);
    }
  });
}

test('choosing another pill moves the pressed state', async ({ page }) => {
  expect((await page.goto('/developers'))?.status()).toBe(200);
  await revealLazySectionIfPresent(page, 'api-playground');
  const group = page.getByRole('group', { name: /Mã/ }).first();
  await expect(group).toBeVisible();
  const python = group.getByRole('button', { name: 'Python' });
  await expect(python).toHaveAttribute('aria-pressed', 'false');
  // A click before hydration does nothing; retry until React handles it.
  await expect(async () => {
    if ((await python.getAttribute('aria-pressed')) !== 'true') {
      await python.click();
    }
    await expect(python).toHaveAttribute('aria-pressed', 'true', {
      timeout: 500,
    });
  }).toPass();
  await expect(group.getByRole('button', { pressed: true })).toHaveCount(1);
});

// No seeded product has a criterion score, as on rate.vn today: a persona
// or custom weights would rank exactly like the default, so versus and deals
// do not offer them (DOS/Rate#1556).
test('versus and deals offer no persona without criterion scores', async ({
  page,
}) => {
  expect(
    (
      await page.goto(
        '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb'
      )
    )?.status()
  ).toBe(200);
  await expect(page.locator('.rate-scoreboard-dark')).toBeVisible();
  await expect(
    page.getByRole('group', { name: /Chấm theo nhu cầu/ })
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: /Tùy chỉnh trọng số/ })
  ).toHaveCount(0);

  expect((await page.goto('/deals'))?.status()).toBe(200);
  await expect(page.locator('#rate-ranked-deals > div').first()).toBeVisible();
  await expect(page.locator('#rate-deal-personas')).toHaveCount(0);
});
