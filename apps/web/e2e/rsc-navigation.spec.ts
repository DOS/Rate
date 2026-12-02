import { expect, test } from '@playwright/test';

// DOS/Rate#2234: the RSC payload of the home page, the category catalogues and the
// leaderboard answered 404 on Vercel (next.config.mjs rewrote the dotted
// /vi/<page>.rsc path to /vi/__not-found), so every in-app link to them fell back to a full
// page load. Whatever the host, an RSC request for these routes must be a 200 payload.
const ROUTES = [
  '/',
  '/smartphones',
  '/cafes',
  '/leaderboard',
  '/deals',
  '/compare',
  '/merchants',
];

for (const route of ROUTES) {
  test(`${route} serves its RSC payload`, async ({ request }) => {
    // `_rsc` is Next's cache-busting hash; a wrong one is answered with a redirect to
    // the right one, which the request context follows.
    for (const prefetch of [false, true]) {
      const res = await request.get(`${route}?_rsc=x`, {
        headers: {
          RSC: '1',
          ...(prefetch ? { 'Next-Router-Prefetch': '1' } : {}),
        },
      });
      expect(res.status(), `${route} prefetch=${prefetch}`).toBe(200);
      expect(res.headers()['content-type'], route).toContain(
        'text/x-component'
      );
    }
  });
}

test('an in-app link to a category navigates without a document load', async ({
  page,
}) => {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => {
    (window as unknown as { __marker: string }).__marker = 'kept';
  });
  // The category card, not the first matching link: that one is in the nav menu, which is
  // collapsed (not clickable) on a phone and a closed dropdown on desktop.
  await page
    .locator('a.rate-category-card[href="/smartphones"]')
    .first()
    .click();
  await expect(page).toHaveURL(/\/smartphones$/);
  const marker = await page.evaluate(
    () => (window as unknown as { __marker?: string }).__marker
  );
  expect(marker, 'the document was not reloaded').toBe('kept');
});
