import { expect, test } from '@playwright/test';
import { waitForLeaderboardReady } from './leaderboard-ready';

// DOS/Rate#2301: the expert verdict label reads on the light card.
// DOS/Rate#2305: the rank 3 badge reaches 4.5:1 across its gradient.
// DOS/Rate#2309: the chain sort control never widens the page at 360px.
function parse(rgb: string): [number, number, number] {
  const m = rgb
    .match(/[\d.]+/g)!
    .slice(0, 3)
    .map(Number);
  return [m[0]!, m[1]!, m[2]!];
}
function lum([r, g, b]: [number, number, number]): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function ratio(a: [number, number, number], b: [number, number, number]) {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

test('the expert verdict label has 4.5:1 on the light card', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/smartphones/iphone-16-pro-max-256gb');
  await page.waitForLoadState('networkidle');
  const verdict = page.locator('.rate-pdv-verdict').first();
  test.skip((await verdict.count()) === 0, 'seed has no expert summary');
  const { fg, bg } = await verdict.evaluate((el) => ({
    fg: getComputedStyle(el.querySelector('strong')!).color,
    bg: getComputedStyle(el).backgroundColor,
  }));
  // The card sits on the page background; the verdict tint is near-transparent.
  const page_bg = await page.evaluate(
    () => getComputedStyle(document.body).backgroundColor
  );
  const base = parse(/rgba\(.*,\s*0(\.\d+)?\)$/.test(bg) ? page_bg : bg);
  expect(ratio(parse(fg), base)).toBeGreaterThanOrEqual(4.5);
});

test('the rank 3 badge gradient keeps white text at 4.5:1', async ({
  page,
}) => {
  const path = '/leaderboard?cat=smartphones';
  await page.goto(path);
  await waitForLeaderboardReady(page, path);
  // Wait for the Top 3 podium dark surface (.rate-scoreboard-dark) that
  // renders after /api/leaderboard-rows resolves.
  await expect(page.locator('.rate-scoreboard-dark').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const badge = page
    .getByTestId('leaderboard-podium-rank-3')
    .locator('[data-slot="badge"]', { hasText: /#3/ })
    .first();
  await expect(badge).toBeVisible();
  const image = await badge.evaluate(
    (el) => getComputedStyle(el).backgroundImage
  );
  const stops = [...image.matchAll(/rgb\([^)]+\)/g)].map((m) => parse(m[0]));
  expect(stops.length).toBeGreaterThanOrEqual(2);
  for (const stop of stops) {
    expect(ratio([255, 255, 255], stop)).toBeGreaterThanOrEqual(4.5);
  }
});

test('the chain page does not scroll sideways at 360px', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/chains');
  await page.waitForLoadState('networkidle');
  const first = page.locator('a[href^="/chains/"]').first();
  test.skip((await first.count()) === 0, 'seed has no chains');
  await first.click();
  await page.waitForLoadState('networkidle');
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
