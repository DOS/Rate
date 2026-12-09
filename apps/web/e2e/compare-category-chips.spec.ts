import { expect, test } from '@playwright/test';

// DOS/Rate#2203: /compare lists every comparable category, and each chip counts
// what is in the basket for that category (0 when empty), not the catalog size.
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

const chipCounts = async (page: import('@playwright/test').Page) => {
  const pickerBtn = page.getByTestId('compare-category-picker-btn');
  await expect(pickerBtn).toBeVisible();
  if ((await pickerBtn.getAttribute('aria-expanded')) !== 'true') {
    await pickerBtn.click();
  }
  const chips = page
    .getByRole('group', { name: 'Select comparison category' })
    .getByRole('button');
  await expect(chips.first()).toBeVisible();
  return chips.evaluateAll((els) =>
    els.map((el) => ({
      text: el.textContent?.replace(/\s+/g, ' ').trim() ?? '',
      pressed: el.getAttribute('aria-pressed') === 'true',
    }))
  );
};

test('a basket of two phones counts 2 on Smartphones and 0 everywhere else', async ({
  page,
}) => {
  expect(
    (
      await page.goto(
        '/compare?slugs=iphone-16-pro-max-256gb,samsung-galaxy-s25-ultra-256gb'
      )
    )?.status()
  ).toBe(200);
  const chips = await chipCounts(page);
  // More than the 6 chips of the old populated-only list, one per category.
  expect(chips.length).toBeGreaterThan(20);
  for (const chip of chips) {
    const expected = chip.text.startsWith('Smartphones') ? '(2)' : '(0)';
    expect(chip.text, chip.text).toMatch(/\(\d+\)$/);
    expect(chip.text.endsWith(expected), chip.text).toBe(true);
  }
  expect(chips.filter((c) => c.pressed).map((c) => c.text)).toEqual([
    expect.stringMatching(/^Smartphones/),
  ]);
});

test('a fresh visit lists every category and the counts never exceed the basket', async ({
  page,
}) => {
  expect((await page.goto('/compare'))?.status()).toBe(200);
  const chips = await chipCounts(page);
  expect(chips.length).toBeGreaterThan(20);
  const counts = chips.map((c) => Number(/\((\d+)\)$/.exec(c.text)?.[1]));
  // The basket holds at most 4 items (MAX_COMPARE_ITEMS); a catalog-size count
  // such as "Bank savings (4)" on an empty basket is the bug of #2203.
  expect(counts.every((n) => Number.isInteger(n))).toBe(true);
  expect(counts.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(4);
});
