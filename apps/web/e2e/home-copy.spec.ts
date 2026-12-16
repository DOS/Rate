import { expect, test } from '@playwright/test';

// The home page headings are sentence case and the deal block says "price
// signals" instead of "radar" in every locale (DOS/Rate#666).
const HERO = {
  vi: 'Tra cứu giá thật và độ tin cậy gian hàng trước khi mua',
  en: 'Check real prices and seller trust before you buy',
  cs: 'Ověřte skutečnou cenu a důvěryhodnost prodejce před nákupem',
};

for (const [locale, hero] of Object.entries(HERO)) {
  test(`home page copy is plain in ${locale}`, async ({ page, baseURL }) => {
    await page
      .context()
      .addCookies([{ name: 'NEXT_LOCALE', value: locale, url: baseURL ?? '' }]);
    expect((await page.goto('/'))?.status()).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(page.locator('h1')).toHaveText(hero);
    // The deal block is seeded, so the jargon check below covers it.
    await expect(page.getByTestId('homepage-deal-radar')).toBeVisible();
    // CSS uppercases some eyebrows, so compare in lower case.
    const text = (await page.locator('body').innerText()).toLowerCase();
    for (const jargon of [
      'radar',
      'audit',
      'kiểm định',
      'kèo',
      'gsmarena',
      'phonearena',
      '10 nhóm thông số',
      '10 spec groups',
      '10 skupin parametrů',
    ]) {
      expect(text).not.toContain(jargon);
    }
  });
}

test('home category grid renders 4 columns on desktop with inline icon and title', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  expect((await page.goto('/'))?.status()).toBe(200);

  const grid = page.locator('.rate-category-grid');
  await expect(grid).toBeVisible();
  const columnCount = await grid.evaluate(
    (el) => getComputedStyle(el).gridTemplateColumns.split(' ').length
  );
  expect(columnCount).toBe(4);

  const directoryCards = grid.locator('.rate-category-card');
  const dirCount = await directoryCards.count();
  expect(dirCount).toBeGreaterThanOrEqual(2);

  // Confirm each card occupies one 4-column track (not full width, not 9 skinny strips).
  const trackCheck = await grid.evaluate((el) => {
    const gridWidth = el.getBoundingClientRect().width;
    const card = el.querySelector('.rate-category-card');
    const cardWidth = card ? card.getBoundingClientRect().width : 0;
    return { gridWidth, cardWidth };
  });
  expect(trackCheck.cardWidth).toBeGreaterThan(trackCheck.gridWidth * 0.2);
  expect(trackCheck.cardWidth).toBeLessThan(trackCheck.gridWidth * 0.28);

  if (dirCount >= 4) {
    const firstFourLefts = await directoryCards.evaluateAll((els) =>
      els.slice(0, 4).map((el) => Math.round(el.getBoundingClientRect().left))
    );
    expect(new Set(firstFourLefts).size).toBe(4);
  }

  // Both Featured Photo Category cards and Why Rate cards place media/icon + title horizontally.
  const allCategoryCards = page.locator('.rate-category-card');
  expect(await allCategoryCards.count()).toBeGreaterThanOrEqual(4);
  const inlineChecks = await allCategoryCards.evaluateAll((cards) =>
    cards.map((card) => {
      const icon = card.querySelector(
        '.rate-home-photo-cat-media, .rate-category-card-icon'
      );
      const title = card.querySelector('.rate-category-card-title');
      if (!icon || !title)
        return { ok: false, reason: 'missing icon or title' };
      const ir = icon.getBoundingClientRect();
      const tr = title.getBoundingClientRect();
      const iconCenterY = ir.top + ir.height / 2;
      const titleCenterY = tr.top + tr.height / 2;
      return {
        ok:
          ir.right <= tr.left + 1 && Math.abs(iconCenterY - titleCenterY) < 28,
        iconRight: ir.right,
        titleLeft: tr.left,
        dy: Math.abs(iconCenterY - titleCenterY),
      };
    })
  );
  for (const check of inlineChecks) {
    expect(check.ok, JSON.stringify(check)).toBe(true);
  }
});
