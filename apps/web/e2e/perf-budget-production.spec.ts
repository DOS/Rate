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
//
// Measured 2026-12-09 on Production after DOS/Rate#3147 and DOS/Rate#3158
// (KB, brotli on the wire): /smartphones 46 cards: html 61.1, js 316, css 32,
// prefetch 0; /laptops 11 cards: html 39.6, js 312; an iPhone product page:
// html 69.0, js 395, css 32, prefetch 0; /leaderboard 46 rows: html 96.7,
// js 310, css 30.5, prefetch 2.8; /deals 152 rows: html 108.2, js 327, css 29,
// prefetch 0. Each budget is about 8 to 10% above that (DOS/Rate#3474).
test.skip(
  process.env.PERF_PRODUCTION !== '1',
  'Production budget: set PERF_PRODUCTION=1 and E2E_BASE_URL=https://rate.vn'
);
const { defaultBrowserType: _, ...phone } = devices['Pixel 7'];
test.use(phone);
// Leave headroom above the bounded networkidle (10s), settle (1.5s) and
// tracked inFlight poll (10s) waits for cold US->VN navigation.
test.setTimeout(60_000);

// The HTML of a category grows with its cards. Fitted on /smartphones (46
// cards, 61.1 KB) and /laptops (11 cards, 39.6 KB): about 33 KB plus 0.61 KB a
// card; the budget takes 36 KB plus 0.7 KB a card, so a heavier card shows up.
const CATEGORY_HTML_BASE = 36 * KB;
const CATEGORY_HTML_PER_CARD = 0.7 * KB;

// /deals sends one slim product row per product in its HTML, so its budget
// grows with the catalogue instead of failing as it grows: 152 rows, 108.2 KB
// (about 0.31 KB a row, DOS/Rate#3158); the budget takes 66 KB plus 0.4 KB a row.
// /leaderboard renders the Hub-first view with compact Top-5 hub items per
// category and no eager full catalog rows (DOS/Rate#3868, #3918); its HTML
// budget scales by SSR-rendered Hub product rows (45 KB + 0.25 KB per item).
const DEALS_HTML_BASE = 66 * KB;
const DEALS_HTML_PER_ROW = 0.4 * KB;
const LEADERBOARD_HTML_BASE = 45 * KB;
const LEADERBOARD_HTML_PER_HUB_ITEM = 0.25 * KB;

// The rows a page sends: every product row carries its model_key once. A page
// with none fails, so a changed row shape cannot turn the per-row budget off.
async function countRows(
  request: import('@playwright/test').APIRequestContext,
  path: string
) {
  const html = await (await request.get(path)).text();
  const rows = html.match(/\\"model_key\\"/g)?.length ?? 0;
  expect(rows, `${path} sends no product row`).toBeGreaterThan(0);
  return rows;
}

// /leaderboard renders compact Hub category cards and Top-5 item rows in SSR
// HTML without serializing full ItemCatalogRow payloads (DOS/Rate#3918).
async function countLeaderboardHubItems(
  request: import('@playwright/test').APIRequestContext,
  path: string
) {
  const html = await (await request.get(path)).text();
  const cards = html.match(/data-testid="hub-card-[a-z0-9-]+"/g)?.length ?? 0;
  const items = html.match(/data-testid="hub-item-row"/g)?.length ?? 0;
  const eagerCatalogRows = html.match(/\\"model_key\\"/g)?.length ?? 0;
  expect(cards, `${path} renders no Hub category card`).toBeGreaterThan(0);
  expect(items, `${path} renders no Hub product row`).toBeGreaterThan(0);
  expect(
    eagerCatalogRows,
    `${path} must not serialize eager full catalog rows in default Hub HTML`
  ).toBe(0);
  return items;
}

async function load(page: import('@playwright/test').Page, path: string) {
  const { transfers, inFlight } = await recordTransfers(page);
  const pendingRequests = new Set<import('@playwright/test').Request>();
  const onRequest = (req: import('@playwright/test').Request) => {
    pendingRequests.add(req);
  };
  const onDone = (req: import('@playwright/test').Request) => {
    pendingRequests.delete(req);
  };
  page.on('request', onRequest);
  page.on('requestfinished', onDone);
  page.on('requestfailed', onDone);
  try {
    expect((await page.goto(path, { waitUntil: 'domcontentloaded' }))?.status()).toBe(200);
    // Untracked third-party assets (e.g. external images or analytics) can stall
    // networkidle from US CI runners even after all budgeted resources finish.
    // Still fail via expect.poll(inFlight) if any tracked html/js/css/prefetch
    // request remains open, and surface stalled URLs as a warning annotation.
    try {
      await page.waitForLoadState('networkidle', { timeout: 10_000 });
    } catch (err) {
      if (!(err instanceof Error) || err.name !== 'TimeoutError') throw err;
      const stuck = [...pendingRequests]
        .map((req) => `${req.resourceType()} ${req.url()}`)
        .slice(0, 10);
      const description = `${path}: networkidle timed out after 10s (inFlight tracked=${inFlight()}); pending=${JSON.stringify(stuck)}`;
      console.warn(description);
      test.info().annotations.push({ type: 'warning', description });
    }
    await page.waitForTimeout(1500);
    await expect.poll(inFlight, { timeout: 10_000 }).toBe(0);
    return transfers;
  } finally {
    page.off('request', onRequest);
    page.off('requestfinished', onDone);
    page.off('requestfailed', onDone);
  }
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
      // Measured 316 KB on 2026-12-09 (405 to 408 before DOS/Rate#3147).
      js: 340 * KB,
      css: 36 * KB,
      // The cards prefetch on intent only, so a page prefetches nothing on
      // load (74 to 80 KB before DOS/Rate#3147); 25 KB fails an eager one.
      prefetch: 25 * KB,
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
      // Measured 69.0 KB / 395 KB for one iPhone page on 2026-12-09; other
      // products differ by their reviews and offers, so this is 10% above.
      html: 76 * KB,
      js: 430 * KB,
      css: 36 * KB,
      prefetch: 25 * KB,
    },
    transfers
  );
});

test('/leaderboard stays within its Production budget', async ({
  page,
  request,
}) => {
  const hubItems = await countLeaderboardHubItems(request, '/leaderboard');
  const transfers = await load(page, '/leaderboard');
  check(
    'leaderboard (production)',
    {
      html: Math.round(
        LEADERBOARD_HTML_BASE + LEADERBOARD_HTML_PER_HUB_ITEM * hubItems
      ),
      // Measured 310 KB.
      js: 340 * KB,
      css: 34 * KB,
      // Its Home, Compare and Inspect links prefetch on intent only: 72 KB
      // before DOS/Rate#3158, 2.8 KB now.
      prefetch: 15 * KB,
    },
    transfers
  );
});

test('/deals stays within its Production budget', async ({ page, request }) => {
  const rows = await countRows(request, '/deals');
  const transfers = await load(page, '/deals');
  check(
    'deals (production)',
    {
      html: Math.round(DEALS_HTML_BASE + DEALS_HTML_PER_ROW * rows),
      // Measured 327 KB.
      js: 355 * KB,
      css: 32 * KB,
      // 74 KB before DOS/Rate#3158 (the Leaderboard button), 0 now.
      prefetch: 15 * KB,
    },
    transfers
  );
});
