import { devices, expect, test } from '@playwright/test';
import {
  KB,
  recordHeadroom,
  recordTransfers,
  summary,
  type Budget,
} from './perf-budget-lib';

// What a visitor really loads on a phone from https://rate.vn (DOS/Rate#3071).
// The CI budgets in perf-budget.spec.ts are measured on the e2e seed (two
// smartphones, placeholder keys) and say nothing about the real catalogue: on
// 2026-12-06 /smartphones was 43 KB of HTML and 303 KB of JS in CI and 73.4 KB
// and 407 KB on Production, with the same method. This spec measures the live
// site, read only, once a week (.github/workflows/perf-production.yml) and on
// demand; it is skipped everywhere else, so it never runs in the PR jobs.
//
// Measured 2026-12-06 on Production with this method (KB, brotli on the wire):
// /smartphones 37 cards: html 73.4, js 405 to 408, css 29, prefetch 74 to 80;
// /laptops 11 cards: html 45.9, js 407. An iPhone product page: html 79.7,
// js 416.8, css 26.
test.skip(
  process.env.PERF_PRODUCTION !== '1',
  'Production budget: set PERF_PRODUCTION=1 and E2E_BASE_URL=https://rate.vn'
);
const { defaultBrowserType: _, ...phone } = devices['Pixel 7'];
test.use(phone);

// The HTML of a category grows with its cards. Fitted on /smartphones (37
// cards, 73.4 KB) and /laptops (11 cards, 45.9 KB): about 34 KB plus 1.06 KB a
// card; the budget takes 34 KB plus 1.2 KB a card, so a heavier card shows up.
const CATEGORY_HTML_BASE = 34 * KB;
const CATEGORY_HTML_PER_CARD = 1.2 * KB;

async function load(page: import('@playwright/test').Page, path: string) {
  const { transfers, inFlight } = await recordTransfers(page);
  expect((await page.goto(path))?.status()).toBe(200);
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1500);
  await expect.poll(inFlight, { timeout: 10_000 }).toBe(0);
  return transfers;
}

function check(
  name: string,
  budget: Budget,
  transfers: Parameters<typeof summary>[0]
) {
  const totals = { html: 0, js: 0, css: 0, prefetch: 0 };
  for (const kind of ['html', 'js', 'css', 'prefetch'] as const) {
    const { total, largest } = summary(transfers, kind);
    totals[kind] = total;
    expect
      .soft(
        total,
        `${name} ${kind}: ${(total / KB).toFixed(1)} KB against a budget of ${(budget[kind] / KB).toFixed(1)} KB. Largest:\n  ${largest || '(none)'}`
      )
      .toBeLessThanOrEqual(budget[kind]);
  }
  recordHeadroom(name, budget, totals);
}

test('category /smartphones stays within its Production budget', async ({
  page,
}) => {
  const transfers = await load(page, '/smartphones');
  const cards = await page.locator('article.rate-product-card').count();
  expect(cards, 'the category lists no product card').toBeGreaterThan(0);
  check(
    'category (production)',
    {
      html: Math.round(CATEGORY_HTML_BASE + CATEGORY_HTML_PER_CARD * cards),
      // Measured 404.9 to 407.6 KB; 425 leaves 4%.
      js: 425 * KB,
      css: 50 * KB,
      // A page prefetches the links it shows, on idle: 74 to 80 KB measured.
      prefetch: 100 * KB,
    },
    transfers
  );
});

test('the first product of /smartphones stays within its Production budget', async ({
  page,
  request,
}) => {
  // The link comes from a plain request, so the page under test starts with
  // an empty cache: a product opened after the category would reuse its chunks.
  const html = await (await request.get('/smartphones')).text();
  const href = /href="(\/smartphones\/[a-z0-9-]+)"/.exec(html)?.[1];
  expect(href, 'no product link on the category').toBeTruthy();
  const transfers = await load(page, href as string);
  check(
    'product (production)',
    {
      // Measured 79.7 KB / 416.8 KB for one iPhone page; other products differ
      // by their reviews and offers, so this is 10% above.
      html: 88 * KB,
      js: 460 * KB,
      css: 40 * KB,
      prefetch: 100 * KB,
    },
    transfers
  );
});
