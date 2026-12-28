/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  fetchAiDealDigest,
  parseAiDealDigestPayload,
  renderAiDealDigestStripHtml,
  shouldFetchAiDealDigest,
  type AiDealDigestPayload,
} from './ai-deal-digest-view.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeDealItem(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'w199-1',
    verdict: 'lowest_current_price',
    productSlug: 'philips-ac0650-10',
    productName: 'Philips AC0650/10',
    categorySlug: 'air-purifiers',
    canonicalUrl: 'https://rate.vn/air-purifiers/philips-ac0650-10',
    platform: 'shopee',
    merchantName: 'Philips Official',
    isOfficialMall: true,
    currency: 'VND',
    priceCurrent: 2_490_000,
    priceOriginal: 3_290_000,
    marketMedianPrice: 2_890_000,
    savingsVsMedianPct: 13.8,
    claimedDiscountPct: 24.3,
    fakeMarkupPct: 0,
    ratingSource: 'expert',
    ratingStars5: 4.3,
    expertRatingStars5: 4.3,
    ...overrides,
  };
}

function makeDigestResponse(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    data: {
      schemaVersion: '1.0',
      generatedAt: '2026-12-28T11:00:00.000Z',
      locale: 'en',
      category: 'air-purifiers',
      limit: 3,
      ratingScale: '5-star',
      canonicalUrl: 'https://rate.vn/deals?cat=air-purifiers',
      genuineDeals: [makeDealItem()],
      fakeSaleTraps: [],
      ...overrides,
    },
  };
}

function parseProductName(input: string): string {
  const parsed = parseAiDealDigestPayload(
    makeDigestResponse({
      genuineDeals: [makeDealItem({ productName: input })],
    }),
    'air-purifiers'
  );
  assert.ok(
    parsed,
    `expected payload to parse for productName=${JSON.stringify(input)}`
  );
  assert.equal(parsed.genuineDeals.length, 1);
  return parsed.genuineDeals[0]!.productName;
}

test('strips labeled and unlabeled /10 ratings including hyphen/equals/10.00 forms', () => {
  const cases: ReadonlyArray<[string, string]> = [
    ['Air Purifier rating-8/10', 'Air Purifier'],
    ['Air Purifier rating - 8/10', 'Air Purifier'],
    ['Air Purifier score: 8.5/10', 'Air Purifier'],
    ['Air Purifier score:8.5/10', 'Air Purifier'],
    ['Air Purifier 10.00/10', 'Air Purifier'],
    ['Air Purifier rating-10.00/10.00', 'Air Purifier'],
    ['Air Purifier 10,00/10', 'Air Purifier'],
    ['Air Purifier diem=9/10', 'Air Purifier'],
    ['Air Purifier \u0111i\u1ec3m-7.5/10', 'Air Purifier'],
    ['Air Purifier \u0110I\u1ec2M: 8/10', 'Air Purifier'],
    ['Air Purifier rated-9.2/10', 'Air Purifier'],
    ['Air Purifier (rating-8/10)', 'Air Purifier'],
    ['Air Purifier [score: 8.5/10]', 'Air Purifier'],
    ['Air Purifier 8/10', 'Air Purifier'],
    ['Philips AC0650/10 (rating-8/10)', 'Philips AC0650/10'],
    ['Philips AC0650/10 diem=9/10', 'Philips AC0650/10'],
    ['Philips AC0650/10 \u0111i\u1ec3m-7.5/10', 'Philips AC0650/10'],
    ['Philips AC0650/10 10.00/10', 'Philips AC0650/10'],
  ];

  for (const [input, expected] of cases) {
    assert.equal(
      parseProductName(input),
      expected,
      `mismatch for ${JSON.stringify(input)}`
    );
  }

  // Direct standalone rating expressions fall back cleanly to slug or merchant
  const standalone = parseAiDealDigestPayload(
    makeDigestResponse({
      genuineDeals: [
        makeDealItem({
          productName: 'rating-8/10',
          merchantName: 'score: 8.5/10',
        }),
      ],
    }),
    'air-purifiers'
  );
  assert.ok(standalone);
  assert.equal(standalone.genuineDeals[0]?.productName, 'philips-ac0650-10');
  assert.equal(standalone.genuineDeals[0]?.merchantName, 'shopee');
});

test('preserves legitimate model suffixes, dates, speeds, and identifier prefixes', () => {
  const preserved: ReadonlyArray<[string, string]> = [
    ['Philips AC0650/10', 'Philips AC0650/10'],
    ['Philips AC0650/10 12W', 'Philips AC0650/10 12W'],
    ['Model A-5/10', 'Model A-5/10'],
    ['Promo 20/10', 'Promo 20/10'],
    ['Updated 31/10/2026', 'Updated 31/10/2026'],
    ['Sale 5/10/2026', 'Sale 5/10/2026'],
    ['Router 10/100 Mbps', 'Router 10/100 Mbps'],
    ['Score: Philips AC0650/10', 'Score: Philips AC0650/10'],
    ['unrated-8/10', 'unrated-8/10'],
    ['rating-20/10', 'rating-20/10'],
    ['score: 10.5/10', 'score: 10.5/10'],
  ];

  for (const [input, expected] of preserved) {
    assert.equal(
      parseProductName(input),
      expected,
      `must preserve ${JSON.stringify(input)}`
    );
  }
});

test('strips /10 ratings in linear time on 50k whitespace inputs (< 50ms)', () => {
  const inputs: ReadonlyArray<string> = [
    `rating${' '.repeat(50_000)}`,
    `rating${' '.repeat(50_000)}x`,
    `score${' '.repeat(25_000)}:${' '.repeat(25_000)}x`,
    `score:${' '.repeat(50_000)}x`,
    `rating${'\t'.repeat(50_000)}8/10`,
    `diem${' '.repeat(50_000)}9/10`,
    `8${' '.repeat(50_000)}x`,
    `10.${'0'.repeat(50_000)}x`,
  ];

  for (const input of inputs) {
    const start = performance.now();
    const parsed = parseAiDealDigestPayload(
      makeDigestResponse({
        genuineDeals: [makeDealItem({ productName: input })],
      }),
      'air-purifiers'
    );
    const elapsedMs = performance.now() - start;
    assert.ok(parsed);
    assert.ok(
      elapsedMs < 50,
      `expected < 50ms for ${input.length}-char input starting with ${JSON.stringify(input.slice(0, 12))}, got ${elapsedMs.toFixed(2)}ms`
    );
  }
});

test('validates raw category slug strictly without cleanText or /10 stripping', async () => {
  const malformedCategories: ReadonlyArray<unknown> = [
    '',
    ' ',
    ' smartphones',
    'smartphones ',
    'smartphones+9%2F10',
    'smartphones 9/10',
    'smartphones+rating-8/10',
    'smartphones%20',
    'smartphones/extra',
    'smartphones+deals',
    'smartphones%2F10',
    'smartphones\u0000',
    'smartphones\n',
    'smartphones\u200B',
    'smartphones\u202E',
    'smartphones\uFEFF',
    'smartphones\uD800',
    'smartphones\uDFFF',
    'smartphones--pro',
    '-smartphones',
    'smartphones-',
    '__proto__',
    'constructor',
    'prototype',
    'banks',
    'restaurants',
    'bank-savings',
    'unknown-category',
    'smartphones'.repeat(10),
    null,
    undefined,
    123,
  ];

  for (const bad of malformedCategories) {
    assert.equal(
      shouldFetchAiDealDigest({
        entityType: 'product',
        categorySlug: bad,
        currency: 'VND',
      }),
      null,
      `shouldFetchAiDealDigest must reject ${JSON.stringify(bad)}`
    );
    assert.equal(
      parseAiDealDigestPayload(
        makeDigestResponse({ category: bad }),
        'air-purifiers'
      ),
      null,
      `parseAiDealDigestPayload must reject item category ${JSON.stringify(bad)}`
    );
    if (bad !== undefined) {
      assert.equal(
        parseAiDealDigestPayload(makeDigestResponse(), bad),
        null,
        `parseAiDealDigestPayload must reject expectedCategory ${JSON.stringify(bad)}`
      );
    }
    if (typeof bad === 'string') {
      const res = await fetchAiDealDigest({
        apiBaseUrl: 'https://rate.vn',
        category: bad,
        fetchFn: (async () => {
          throw new Error(
            `fetch must not be called for ${JSON.stringify(bad)}`
          );
        }) as typeof fetch,
      });
      assert.equal(res, null);
    }
  }

  // Malformed query strings in canonicalUrl must never pass via /10 stripping.
  for (const badUrl of [
    'https://rate.vn/deals?cat=smartphones+9%2F10',
    'https://rate.vn/deals?cat=smartphones%209%2F10',
    'https://rate.vn/deals?cat=smartphones%2B9%252F10',
    'https://rate.vn/deals?cat=smartphones+',
    'https://rate.vn/deals?cat=smartphones%20',
    'https://rate.vn/deals?cat=smartphones%00',
    'https://rate.vn/deals?cat=smartphones%E2%80%8B',
    'https://rate.vn/deals?cat=smartphones+rating-8%2F10',
    'https://rate.vn/deals?cat=air-purifiers+10.00%2F10',
  ]) {
    assert.equal(
      parseAiDealDigestPayload(
        makeDigestResponse({
          category: 'smartphones',
          canonicalUrl: badUrl,
          genuineDeals: [
            makeDealItem({
              categorySlug: 'smartphones',
              canonicalUrl: 'https://rate.vn/smartphones/iphone-16',
            }),
          ],
        }),
        'smartphones'
      ),
      null,
      `parseAiDealDigestPayload must reject malformed canonicalUrl ${badUrl}`
    );

    const directPayload: AiDealDigestPayload = {
      schemaVersion: '1.0',
      generatedAt: '2026-12-28T11:00:00.000Z',
      locale: 'en',
      category: 'smartphones',
      ratingScale: '5-star',
      canonicalUrl: badUrl,
      genuineDeals: [
        {
          id: 'p-1',
          verdict: 'lowest_current_price',
          productSlug: 'iphone-16',
          productName: 'iPhone 16',
          categorySlug: 'smartphones',
          canonicalUrl: 'https://rate.vn/smartphones/iphone-16',
          platform: 'cellphones',
          merchantName: 'CellphoneS',
          isOfficialMall: true,
          currency: 'VND',
          priceCurrent: 19_500_000,
          priceOriginal: 22_990_000,
          marketMedianPrice: 22_000_000,
          savingsVsMedianPct: 11.4,
          claimedDiscountPct: 15.2,
          fakeMarkupPct: 0,
          ratingSource: 'expert',
          ratingStars5: 4.2,
          expertRatingStars5: 4.2,
        },
      ],
      fakeSaleTraps: [],
    };
    assert.equal(
      renderAiDealDigestStripHtml(directPayload, {
        categorySlug: 'smartphones',
        locale: 'en',
      }),
      '',
      `renderAiDealDigestStripHtml must reject malformed canonicalUrl ${badUrl}`
    );
  }

  // Valid retail categories still pass.
  assert.equal(
    shouldFetchAiDealDigest({
      entityType: 'product',
      categorySlug: 'air-purifiers',
      currency: 'VND',
    }),
    'air-purifiers'
  );
  assert.equal(
    shouldFetchAiDealDigest({
      entityType: 'product',
      categorySlug: 'smartphones',
      currency: 'VND',
    }),
    'smartphones'
  );
});

test('source hygiene: linear regexes, no raw Vietnamese, no en/em dashes', () => {
  const viewSrc = fs.readFileSync(
    path.resolve(__dirname, 'ai-deal-digest-view.ts'),
    'utf8'
  );
  const testSrc = fs.readFileSync(
    path.resolve(__dirname, 'ai-deal-digest-view-wave199.test.ts'),
    'utf8'
  );

  assert.equal(viewSrc.includes('LABELED_RATING_OUT_OF_10_RE'), true);
  assert.equal(viewSrc.includes('UNLABELED_RATING_OUT_OF_10_RE'), true);
  assert.equal(viewSrc.includes('\\s*[:=-]?\\s*'), false);
  assert.equal(viewSrc.includes('VALID_CATEGORY_SLUG_RE'), true);

  // sanitizeRetailCategorySlug must not call cleanText or stripOutOfTenRatings
  const fnStart = viewSrc.indexOf('function sanitizeRetailCategorySlug(');
  const fnEnd = viewSrc.indexOf('\nfunction ', fnStart + 1);
  assert.ok(fnStart !== -1 && fnEnd > fnStart);
  const fnBody = viewSrc.slice(fnStart, fnEnd);
  assert.equal(fnBody.includes('cleanText('), false);
  assert.equal(fnBody.includes('stripOutOfTenRatings('), false);

  const vietnameseLetter =
    /[\u00e0\u00e1\u00e2\u00e3\u00e8\u00e9\u00ea\u00ec\u00ed\u00f2\u00f3\u00f4\u00f5\u00f9\u00fa\u00fd\u0103\u0111\u0129\u0169\u01a1\u01b0\u00c0\u00c1\u00c2\u00c3\u00c8\u00c9\u00ca\u00cc\u00cd\u00d2\u00d3\u00d4\u00d5\u00d9\u00da\u00dd\u0102\u0110\u0128\u0168\u01a0\u01af\u1ea0-\u1ef9]/;

  for (const [label, src] of [
    ['ai-deal-digest-view.ts', viewSrc],
    ['ai-deal-digest-view-wave199.test.ts', testSrc],
  ] as const) {
    assert.equal(
      vietnameseLetter.test(src),
      false,
      `${label} must use \\uXXXX escapes instead of raw Vietnamese letters`
    );
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${label} must not contain Unicode en/em dashes`
    );
  }
});
