/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setUiLocale } from '../i18n.js';
import {
  AI_DEAL_DIGEST_MAX_RESPONSE_BYTES,
  createAiDealDigestRequestTracker,
  fetchAiDealDigest,
  getAiDealDigestCopy,
  parseAiDealDigestPayload,
  renderAiDealDigestStripHtml,
  resolveAiDealDigestLocale,
  shouldFetchAiDealDigest,
  type AiDealDigestPayload,
} from './ai-deal-digest-view.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeDealItem(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'g-1',
    verdict: 'lowest_current_price',
    comparisonScope: 'current_market_offers',
    productSlug: 'iphone-16-256gb',
    productName: 'iPhone 16 256GB',
    brand: 'Apple',
    categorySlug: 'smartphones',
    canonicalUrl: 'https://rate.vn/smartphones/iphone-16-256gb',
    platform: 'cellphones',
    merchantName: 'CellphoneS',
    isOfficialMall: true,
    merchantRiskScore: 10,
    offerUrl: 'https://cellphones.com.vn/iphone-16-256gb',
    currency: 'VND',
    priceCurrent: 19_500_000,
    priceOriginal: 22_990_000,
    marketMedianPrice: 22_000_000,
    savingsVsMedianVnd: 2_500_000,
    savingsVsMedianPct: 11.4,
    marketOfferCount: 4,
    claimedDiscountPct: 15.2,
    fakeMarkupPct: 0,
    ratingSource: 'expert',
    ratingStars5: 4.2,
    ratingStarsText: '\u2605 4.2',
    expertRatingStars5: 4.2,
    expertRatingStarsText: '\u2605 4.2',
    summary: 'Lowest current price.',
    observedAt: '2026-12-28T01:55:00.000Z',
    ...overrides,
  };
}

function makeTrapItem(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return makeDealItem({
    id: 't-1',
    verdict: 'inflated_fake_sale',
    productSlug: 'galaxy-s25-256gb',
    productName: 'Galaxy S25 256GB',
    platform: 'shopee',
    merchantName: 'Trap Shop',
    isOfficialMall: false,
    canonicalUrl: 'https://rate.vn/smartphones/galaxy-s25-256gb',
    priceCurrent: 24_500_000,
    priceOriginal: 32_000_000,
    marketMedianPrice: 22_000_000,
    savingsVsMedianPct: 0,
    claimedDiscountPct: 23.4,
    fakeMarkupPct: 45.5,
    ratingSource: 'buyer',
    ratingStars5: 3.8,
    expertRatingStars5: null,
    ...overrides,
  });
}

function makeValidDigestResponse(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    data: {
      schemaVersion: '1.0',
      generatedAt: '2026-12-28T02:00:00.000Z',
      comparisonScope: 'current_market_offers',
      locale: 'en',
      category: 'smartphones',
      limit: 3,
      ratingScale: '5-star',
      canonicalUrl: 'https://rate.vn/deals?cat=smartphones',
      genuineDeals: [
        makeDealItem(),
        makeDealItem({
          id: 'g-2',
          verdict: 'best_market_deal',
          productSlug: 'xiaomi-15-512gb',
          productName: 'Xiaomi 15 512GB',
          canonicalUrl: 'https://rate.vn/smartphones/xiaomi-15-512gb',
          platform: 'hoangha',
          merchantName: 'HoangHa',
          priceCurrent: 16_990_000,
          savingsVsMedianPct: 8.2,
          ratingSource: 'none',
          ratingStars5: null,
          expertRatingStars5: null,
        }),
        makeDealItem({
          id: 'g-3',
          productSlug: 'pixel-9-256gb',
          productName: 'Pixel 9 256GB',
          canonicalUrl: 'https://rate.vn/smartphones/pixel-9-256gb',
        }),
      ],
      fakeSaleTraps: [
        makeTrapItem(),
        makeTrapItem({
          id: 't-2',
          productSlug: 'oppo-reno-13',
          productName: 'OPPO Reno 13',
          canonicalUrl: 'https://rate.vn/smartphones/oppo-reno-13',
        }),
      ],
      ...overrides,
    },
  };
}

function testEligibilityAndLocale(): void {
  assert.equal(
    shouldFetchAiDealDigest({
      entityType: 'product',
      categorySlug: 'smartphones',
      currency: 'VND',
    }),
    'smartphones'
  );
  assert.equal(
    shouldFetchAiDealDigest({
      entityType: 'product',
      categorySlug: 'laptops',
      currency: 'VND',
    }),
    'laptops'
  );

  // Exclude non-retail categories (org, place, bank-savings), unknown slugs, and PCT
  for (const excluded of [
    { entityType: 'service', categorySlug: 'bank-savings', currency: 'VND' },
    { entityType: 'organization', categorySlug: 'banks', currency: 'VND' },
    { entityType: 'place', categorySlug: 'restaurants', currency: 'VND' },
    { categorySlug: 'hotels', currency: 'VND' },
    { categorySlug: 'cafes', currency: 'VND' },
    { categorySlug: 'chains', currency: 'VND' },
    { categorySlug: 'real-estate-projects', currency: 'VND' },
    { categorySlug: 'smartphones', currency: 'PCT' },
    { categorySlug: 'unknown-category', currency: 'VND' },
    { categorySlug: '../admin', currency: 'VND' },
    { categorySlug: '__proto__', currency: 'VND' },
  ]) {
    assert.equal(
      shouldFetchAiDealDigest(excluded),
      null,
      `must exclude: ${JSON.stringify(excluded)}`
    );
  }

  // Prototype-poisoned input rejected
  const protoInput = Object.create({
    entityType: 'product',
    categorySlug: 'smartphones',
    currency: 'VND',
  }) as Record<string, unknown>;
  assert.equal(shouldFetchAiDealDigest(protoInput), null);

  assert.equal(resolveAiDealDigestLocale('en-US'), 'en');
  assert.equal(resolveAiDealDigestLocale('vi_VN'), 'vi');
  assert.equal(resolveAiDealDigestLocale(undefined), 'vi');
}

function testStrictParser(): void {
  const parsed = parseAiDealDigestPayload(makeValidDigestResponse());
  assert.ok(parsed);
  assert.equal(parsed.category, 'smartphones');
  assert.equal(parsed.canonicalUrl, 'https://rate.vn/deals?cat=smartphones');
  assert.equal(parsed.genuineDeals.length, 3);
  assert.equal(parsed.fakeSaleTraps.length, 2);
  assert.equal(parsed.genuineDeals[0]?.expertRatingStars5, 4.2);
  assert.equal(parsed.fakeSaleTraps[0]?.ratingStars5, 3.8);

  // Reject malformed envelopes, wrong schemaVersion, or non-5-star ratingScale
  assert.equal(parseAiDealDigestPayload(null), null);
  assert.equal(parseAiDealDigestPayload({ ok: false, data: {} }), null);
  assert.equal(
    parseAiDealDigestPayload(makeValidDigestResponse({ schemaVersion: '2.0' })),
    null
  );
  assert.equal(
    parseAiDealDigestPayload(
      makeValidDigestResponse({ ratingScale: '10-point' })
    ),
    null
  );
  assert.equal(
    parseAiDealDigestPayload(makeValidDigestResponse({ category: 'banks' })),
    null
  );
  assert.equal(
    parseAiDealDigestPayload(
      makeValidDigestResponse({ category: 'restaurants' })
    ),
    null
  );
  assert.equal(
    parseAiDealDigestPayload(
      makeValidDigestResponse({ category: 'bank-savings' })
    ),
    null
  );

  // Reject non-canonical top-level URLs
  for (const badUrl of [
    'https://evil.example/deals?cat=smartphones',
    'https://www.rate.vn/deals?cat=smartphones',
    'http://rate.vn/deals?cat=smartphones',
    'https://user:pass@rate.vn/deals?cat=smartphones',
    'https://rate.vn:8443/deals?cat=smartphones',
    'https://rate.vn/deals#frag',
    'https://rate.vn/../admin',
    'https://rate.vn/%2e%2e/admin',
    'https://rate.vn//evil.example',
    'javascript:alert(1)',
    '',
  ]) {
    assert.equal(
      parseAiDealDigestPayload(
        makeValidDigestResponse({ canonicalUrl: badUrl })
      ),
      null,
      `must reject non-canonical top-level URL: ${badUrl}`
    );
  }

  // Reject prototype-injected keys and inherited properties
  const protoTop = JSON.parse(
    '{"ok":true,"__proto__":{"polluted":1},"data":{"schemaVersion":"1.0","ratingScale":"5-star","category":"smartphones","canonicalUrl":"https://rate.vn/deals?cat=smartphones","genuineDeals":[],"fakeSaleTraps":[]}}'
  ) as unknown;
  assert.equal(parseAiDealDigestPayload(protoTop), null);

  const protoData = JSON.parse(
    '{"ok":true,"data":{"__proto__":{"polluted":1},"schemaVersion":"1.0","ratingScale":"5-star","category":"smartphones","canonicalUrl":"https://rate.vn/deals?cat=smartphones","genuineDeals":[],"fakeSaleTraps":[]}}'
  ) as unknown;
  assert.equal(parseAiDealDigestPayload(protoData), null);

  const inherited = Object.create(makeValidDigestResponse()) as unknown;
  assert.equal(parseAiDealDigestPayload(inherited), null);

  // Filter out individual items with bad URLs, PCT currency, wrong verdict, or prototype keys
  const protoItem = JSON.parse(
    '{"__proto__":{"bad":1},"productSlug":"bad-proto","categorySlug":"smartphones","currency":"VND","verdict":"lowest_current_price","canonicalUrl":"https://rate.vn/smartphones/bad-proto","merchantName":"Bad","priceCurrent":1000000}'
  ) as Record<string, unknown>;
  const filtered = parseAiDealDigestPayload(
    makeValidDigestResponse({
      genuineDeals: [
        makeDealItem({ canonicalUrl: 'https://evil.example/phish' }),
        makeDealItem({ currency: 'PCT' }),
        makeDealItem({ verdict: 'inflated_fake_sale' }),
        makeDealItem({ categorySlug: 'banks' }),
        makeDealItem({ priceCurrent: -500 }),
        protoItem,
        makeDealItem({
          id: 'valid-one',
          productName: 'Valid \u2014 Phone 9/10\u0000\uD800',
          savingsVsMedianPct: -12.5,
          expertRatingStars5: 8.5,
        }),
      ],
      fakeSaleTraps: [
        makeTrapItem({ verdict: 'lowest_current_price' }),
        makeTrapItem({
          id: 'valid-trap',
          canonicalUrl: 'https://rate.vn/smartphones/valid-trap',
        }),
      ],
    })
  );
  assert.ok(filtered);
  assert.equal(filtered.genuineDeals.length, 1);
  assert.equal(filtered.genuineDeals[0]?.id, 'valid-one');
  assert.equal(filtered.genuineDeals[0]?.productName, 'Valid - Phone');
  assert.equal(filtered.genuineDeals[0]?.savingsVsMedianPct, 0);
  assert.equal(filtered.genuineDeals[0]?.expertRatingStars5, null);
  assert.equal(filtered.genuineDeals[0]?.ratingStars5, null);
  assert.equal(filtered.fakeSaleTraps.length, 1);
  assert.equal(filtered.fakeSaleTraps[0]?.id, 'valid-trap');
}

async function testFetchAndCancellation(): Promise<void> {
  const seenUrls: string[] = [];
  const seenInits: Array<RequestInit | undefined> = [];
  const okPayload = await fetchAiDealDigest({
    apiBaseUrl: 'https://evil.example',
    category: 'smartphones',
    locale: 'en-US',
    fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrls.push(String(url));
      seenInits.push(init);
      return new Response(JSON.stringify(makeValidDigestResponse()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });
  assert.ok(okPayload);
  assert.equal(
    seenUrls[0],
    'https://rate.vn/api/v1/rate/ai-digest?category=smartphones&limit=3&format=json&locale=en'
  );
  assert.equal(seenInits[0]?.redirect, 'error');
  assert.ok(seenInits[0]?.signal instanceof AbortSignal);

  // Localhost API base allowed for development fetches
  const localUrls: string[] = [];
  await fetchAiDealDigest({
    apiBaseUrl: 'http://localhost:3000/',
    category: 'laptops',
    locale: 'vi',
    fetchFn: (async (url: string | URL | Request) => {
      localUrls.push(String(url));
      return new Response(
        JSON.stringify(
          makeValidDigestResponse({
            category: 'laptops',
            canonicalUrl: 'https://rate.vn/deals?cat=laptops',
          })
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch,
  });
  assert.equal(
    localUrls[0],
    'http://localhost:3000/api/v1/rate/ai-digest?category=laptops&limit=3&format=json&locale=vi'
  );

  // Reject oversized bodies (>128 KB default limit) and cancel stream
  assert.equal(AI_DEAL_DIGEST_MAX_RESPONSE_BYTES, 128 * 1024);
  let cancelledOversized = false;
  const oversizedBytes = new TextEncoder().encode(
    JSON.stringify(
      makeValidDigestResponse({
        genuineDeals: [makeDealItem({ productName: 'a'.repeat(140_000) })],
      })
    )
  );
  const oversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(oversizedBytes);
    },
    cancel() {
      cancelledOversized = true;
    },
  });
  const oversized = await fetchAiDealDigest({
    apiBaseUrl: 'https://rate.vn',
    category: 'smartphones',
    locale: 'en',
    fetchFn: (async () =>
      new Response(oversizedStream, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch,
  });
  assert.equal(oversized, null);
  assert.equal(cancelledOversized, true);

  // Non-OK status releases response body
  let cancelledNonOk = false;
  const nonOkRes = {
    ok: false,
    status: 503,
    body: {
      cancel: async () => {
        cancelledNonOk = true;
      },
    },
  } as unknown as Response;
  const failed = await fetchAiDealDigest({
    apiBaseUrl: 'https://rate.vn',
    category: 'smartphones',
    fetchFn: (async () => nonOkRes) as typeof fetch,
  });
  assert.equal(failed, null);
  assert.equal(cancelledNonOk, true);

  // Pre-aborted signal skips fetch
  const preAborted = new AbortController();
  preAborted.abort();
  let called = false;
  const skipped = await fetchAiDealDigest({
    apiBaseUrl: 'https://rate.vn',
    category: 'smartphones',
    signal: preAborted.signal,
    fetchFn: (async () => {
      called = true;
      return new Response(JSON.stringify(makeValidDigestResponse()), {
        status: 200,
      });
    }) as typeof fetch,
  });
  assert.equal(skipped, null);
  assert.equal(called, false);

  // Timeout aborts hanging request
  const keepAlive = setTimeout(() => {}, 250);
  let sawAbort = false;
  try {
    const timedOut = await fetchAiDealDigest({
      apiBaseUrl: 'https://rate.vn',
      category: 'smartphones',
      timeoutMs: 25,
      fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            sawAbort = true;
            reject(new DOMException('Timed out', 'AbortError'));
          });
        });
      }) as typeof fetch,
    });
    assert.equal(timedOut, null);
    assert.equal(sawAbort, true);
  } finally {
    clearTimeout(keepAlive);
  }

  // Request tracker aborts superseded requests
  const tracker = createAiDealDigestRequestTracker();
  const h1 = tracker.start();
  assert.equal(h1.isCurrent(), true);
  assert.equal(h1.signal?.aborted, false);
  const h2 = tracker.start();
  assert.equal(h1.isCurrent(), false);
  assert.equal(h1.signal?.aborted, true);
  assert.equal(h2.isCurrent(), true);
  tracker.cancel();
  assert.equal(h2.isCurrent(), false);
  assert.equal(h2.signal?.aborted, true);

  // Reject mismatched response envelopes in fetchAiDealDigest
  for (const mismatched of [
    makeValidDigestResponse({
      category: 'air-purifiers',
      canonicalUrl: 'https://rate.vn/deals?cat=air-purifiers',
    }),
    makeValidDigestResponse({
      category: 'all',
      canonicalUrl: 'https://rate.vn/deals',
    }),
    makeValidDigestResponse({
      category: 'smartphones',
      canonicalUrl: 'https://rate.vn/deals?cat=air-purifiers',
    }),
  ]) {
    const res = await fetchAiDealDigest({
      apiBaseUrl: 'https://rate.vn',
      category: 'smartphones',
      locale: 'en',
      fetchFn: (async () =>
        new Response(JSON.stringify(mismatched), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    assert.equal(res, null);
  }

  // Exclude mixed-category rows and mismatched product URL paths during fetch
  const mixedFetch = await fetchAiDealDigest({
    apiBaseUrl: 'https://rate.vn',
    category: 'smartphones',
    locale: 'en',
    fetchFn: (async () =>
      new Response(
        JSON.stringify(
          makeValidDigestResponse({
            genuineDeals: [
              makeDealItem({
                id: 'wrong-cat',
                categorySlug: 'air-purifiers',
                productSlug: 'philips-ac0650-10',
                productName: 'Philips AC0650/10',
                canonicalUrl: 'https://rate.vn/air-purifiers/philips-ac0650-10',
              }),
              makeDealItem({
                id: 'wrong-url-path',
                categorySlug: 'smartphones',
                productSlug: 'philips-ac0650-10',
                productName: 'Philips AC0650/10',
                canonicalUrl: 'https://rate.vn/air-purifiers/philips-ac0650-10',
              }),
              makeDealItem({
                id: 'right-phone',
                categorySlug: 'smartphones',
                productSlug: 'iphone-16-256gb',
                canonicalUrl: 'https://rate.vn/smartphones/iphone-16-256gb',
              }),
            ],
            fakeSaleTraps: [
              makeTrapItem({
                id: 'wrong-trap-path',
                categorySlug: 'smartphones',
                canonicalUrl: 'https://rate.vn/laptops/wrong-laptop',
              }),
              makeTrapItem({
                id: 'right-trap',
                categorySlug: 'smartphones',
                canonicalUrl: 'https://rate.vn/smartphones/galaxy-s25-256gb',
              }),
            ],
          })
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch,
  });
  assert.ok(mixedFetch);
  assert.deepEqual(
    mixedFetch.genuineDeals.map((d) => d.id),
    ['right-phone']
  );
  assert.deepEqual(
    mixedFetch.fakeSaleTraps.map((d) => d.id),
    ['right-trap']
  );
}

function testRenderHtml(): void {
  const digest = parseAiDealDigestPayload(
    makeValidDigestResponse()
  ) as AiDealDigestPayload;
  assert.ok(digest);

  try {
    for (const locale of ['vi', 'en'] as const) {
      setUiLocale(locale);
      const copy = getAiDealDigestCopy(locale);
      const html = renderAiDealDigestStripHtml(digest, {
        categorySlug: 'smartphones',
        locale,
      });
      assert.ok(html.includes('data-ai-deal-digest-card="true"'));
      assert.ok(html.includes(copy.heading));
      assert.ok(html.includes(copy.genuineSectionTitle));
      assert.ok(html.includes(copy.trapSectionTitle));
      assert.ok(html.includes(copy.viewAllLabel));
      assert.ok(html.includes('href="https://rate.vn/deals?cat=smartphones"'));
      // Strictly at most 2 genuine deals and 1 fake-sale trap
      assert.equal(
        (html.match(/data-ai-deal-digest-item="genuine"/g) ?? []).length,
        2
      );
      assert.equal(
        (html.match(/data-ai-deal-digest-item="trap"/g) ?? []).length,
        1
      );
      assert.equal(html.includes('Pixel 9 256GB'), false);
      assert.equal(html.includes('OPPO Reno 13'), false);
      // Canonical https://rate.vn links with safe target/rel
      assert.ok(
        html.includes('href="https://rate.vn/smartphones/iphone-16-256gb"')
      );
      assert.ok(html.includes('target="_blank"'));
      assert.ok(html.includes('rel="noopener noreferrer"'));
      // 5-star ratings only, ASCII hyphens only
      assert.ok(html.includes(locale === 'vi' ? '\u2605 4,2' : '\u2605 4.2'));
      assert.ok(html.includes(locale === 'vi' ? '\u2605 3,8' : '\u2605 3.8'));
      assert.equal(/\/10\b|thang 10/i.test(html), false);
      assert.equal(/[\u2013\u2014]/.test(html), false);
      assert.equal(/\bonclick=/i.test(html), false);
    }

    // Empty digest fails silently with empty string
    const emptyDigest = parseAiDealDigestPayload(
      makeValidDigestResponse({ genuineDeals: [], fakeSaleTraps: [] })
    );
    assert.ok(emptyDigest);
    assert.equal(
      renderAiDealDigestStripHtml(emptyDigest, {
        categorySlug: 'smartphones',
        locale: 'en',
      }),
      ''
    );

    // XSS escaping on product and merchant names
    const xssDigest = parseAiDealDigestPayload(
      makeValidDigestResponse({
        genuineDeals: [
          makeDealItem({
            productName: '<img src=x onerror=alert(1)>',
            merchantName: '"><script>alert(1)</script>',
          }),
        ],
        fakeSaleTraps: [],
      })
    );
    assert.ok(xssDigest);
    const xssHtml = renderAiDealDigestStripHtml(xssDigest, {
      categorySlug: 'smartphones',
      locale: 'en',
    });
    assert.equal(xssHtml.includes('<img src=x'), false);
    assert.equal(xssHtml.includes('<script>'), false);
    assert.ok(xssHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
  } finally {
    setUiLocale(null);
  }
}

function testModelSuffixPreservationAndCategoryEnforcement(): void {
  // Parser preserves legitimate model identifiers and non-rating fractions
  // while stripping actual /10 rating expressions.
  const preservedCases: ReadonlyArray<[string, string]> = [
    ['Philips AC0650/10', 'Philips AC0650/10'],
    ['Philips AC0650/10 12W', 'Philips AC0650/10 12W'],
    ['Philips AC0650/10 (rating: 6.2/10)', 'Philips AC0650/10'],
    ['Philips AC0650/10 9/10', 'Philips AC0650/10'],
    ['Model A-5/10', 'Model A-5/10'],
    ['Promo 20/10', 'Promo 20/10'],
    ['Updated 31/10/2026', 'Updated 31/10/2026'],
    ['Router 10/100 Mbps', 'Router 10/100 Mbps'],
    ['iPhone 16 8.5/10', 'iPhone 16'],
    ['Pixel 9 9/10', 'Pixel 9'],
    ['Galaxy S25 score 7/10', 'Galaxy S25'],
    ['Xiaomi 15 rating: 6.2/10', 'Xiaomi 15'],
    ['OnePlus 13 (score: 8,5/10)', 'OnePlus 13'],
    ['Sony WH-1000XM5 10/10', 'Sony WH-1000XM5'],
    ['Redmi Note 14 6.2 / 10', 'Redmi Note 14'],
    ['Rated Phone 8.5/10.0', 'Rated Phone'],
  ];

  for (const [input, expected] of preservedCases) {
    const parsed = parseAiDealDigestPayload(
      makeValidDigestResponse({
        category: 'air-purifiers',
        canonicalUrl: 'https://rate.vn/deals?cat=air-purifiers',
        genuineDeals: [
          makeDealItem({
            id: 'case-item',
            categorySlug: 'air-purifiers',
            productSlug: 'philips-ac0650-10',
            productName: input,
            canonicalUrl: 'https://rate.vn/air-purifiers/philips-ac0650-10',
          }),
        ],
        fakeSaleTraps: [],
      }),
      'air-purifiers'
    );
    assert.ok(parsed, `failed to parse case: ${input}`);
    assert.equal(
      parsed.genuineDeals[0]?.productName,
      expected,
      `parser mismatch for "${input}"`
    );
  }

  // Renderer preserves Philips AC0650/10 and strips rating expressions even
  // when handed a directly constructed payload (bypassing parse).
  const directPayload: AiDealDigestPayload = {
    schemaVersion: '1.0',
    generatedAt: '2026-12-28T02:00:00.000Z',
    locale: 'en',
    category: 'air-purifiers',
    ratingScale: '5-star',
    canonicalUrl: 'https://rate.vn/deals?cat=air-purifiers',
    genuineDeals: [
      {
        id: 'ap-1',
        verdict: 'lowest_current_price',
        productSlug: 'philips-ac0650-10',
        productName: 'Philips AC0650/10',
        categorySlug: 'air-purifiers',
        canonicalUrl: 'https://rate.vn/air-purifiers/philips-ac0650-10',
        platform: 'shopee',
        merchantName: 'Philips Mall score 7/10',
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
      },
      {
        id: 'ap-2',
        verdict: 'best_market_deal',
        productSlug: 'philips-ac0650-10-b',
        productName: 'Philips AC0650/10 (rating: 6.2/10)',
        categorySlug: 'air-purifiers',
        canonicalUrl: 'https://rate.vn/air-purifiers/philips-ac0650-10-b',
        platform: 'tiki',
        merchantName: 'Tiki Trading 8.5/10',
        isOfficialMall: true,
        currency: 'VND',
        priceCurrent: 2_590_000,
        priceOriginal: 3_290_000,
        marketMedianPrice: 2_890_000,
        savingsVsMedianPct: 10.4,
        claimedDiscountPct: 21.3,
        fakeMarkupPct: 0,
        ratingSource: 'buyer',
        ratingStars5: 4.1,
        expertRatingStars5: null,
      },
    ],
    fakeSaleTraps: [],
  };
  const apHtml = renderAiDealDigestStripHtml(directPayload, {
    categorySlug: 'air-purifiers',
    locale: 'en',
  });
  assert.ok(apHtml.includes('>Philips AC0650/10</a>'));
  assert.equal(apHtml.includes('6.2/10'), false);
  assert.equal(apHtml.includes('rating:'), false);
  assert.equal(apHtml.includes('score 7/10'), false);
  assert.equal(apHtml.includes('8.5/10'), false);
  assert.ok(apHtml.includes('Philips Mall'));
  assert.ok(apHtml.includes('Tiki Trading'));
  assert.ok(apHtml.includes('\u2605 4.3'));
  assert.ok(apHtml.includes('\u2605 4.1'));

  // Parser rejects mismatched envelope categories and URLs.
  assert.equal(
    parseAiDealDigestPayload(
      makeValidDigestResponse({
        category: 'air-purifiers',
        canonicalUrl: 'https://rate.vn/deals?cat=air-purifiers',
      }),
      'smartphones'
    ),
    null
  );
  assert.equal(
    parseAiDealDigestPayload(
      makeValidDigestResponse({
        category: 'all',
        canonicalUrl: 'https://rate.vn/deals',
      }),
      'smartphones'
    ),
    null
  );
  assert.equal(
    parseAiDealDigestPayload(
      makeValidDigestResponse({
        category: 'smartphones',
        canonicalUrl: 'https://rate.vn/deals?cat=air-purifiers',
      })
    ),
    null
  );
  assert.equal(
    parseAiDealDigestPayload(
      makeValidDigestResponse({
        category: 'smartphones',
        canonicalUrl: 'https://rate.vn/deals?cat=smartphones&cat=air-purifiers',
      })
    ),
    null
  );
  assert.equal(
    parseAiDealDigestPayload(makeValidDigestResponse(), 'banks'),
    null
  );

  // Renderer rejects mismatched envelope categories.
  assert.equal(
    renderAiDealDigestStripHtml(directPayload, {
      categorySlug: 'smartphones',
      locale: 'en',
    }),
    ''
  );
  assert.equal(
    renderAiDealDigestStripHtml(
      {
        ...directPayload,
        category: 'all',
        canonicalUrl: 'https://rate.vn/deals',
      },
      { categorySlug: 'smartphones', locale: 'en' }
    ),
    ''
  );
  assert.equal(
    renderAiDealDigestStripHtml(
      {
        ...directPayload,
        canonicalUrl: 'https://rate.vn/deals?cat=smartphones',
      },
      { categorySlug: 'air-purifiers', locale: 'en' }
    ),
    ''
  );
  assert.equal(
    renderAiDealDigestStripHtml(directPayload, {
      categorySlug: 'banks',
      locale: 'en',
    }),
    ''
  );

  // Renderer excludes mixed-category rows before applying the 2/1 render cap.
  const phone1 = {
    id: 'p-1',
    verdict: 'lowest_current_price' as const,
    productSlug: 'iphone-16-256gb',
    productName: 'iPhone 16 256GB',
    categorySlug: 'smartphones' as const,
    canonicalUrl: 'https://rate.vn/smartphones/iphone-16-256gb',
    platform: 'cellphones',
    merchantName: 'CellphoneS',
    isOfficialMall: true,
    currency: 'VND' as const,
    priceCurrent: 19_500_000,
    priceOriginal: 22_990_000,
    marketMedianPrice: 22_000_000,
    savingsVsMedianPct: 11.4,
    claimedDiscountPct: 15.2,
    fakeMarkupPct: 0,
    ratingSource: 'expert' as const,
    ratingStars5: 4.2,
    expertRatingStars5: 4.2,
  };
  const phone2 = {
    ...phone1,
    id: 'p-2',
    productSlug: 'galaxy-s25-256gb',
    productName: 'Galaxy S25 256GB',
    canonicalUrl: 'https://rate.vn/smartphones/galaxy-s25-256gb',
  };
  const mixedRenderDigest: AiDealDigestPayload = {
    schemaVersion: '1.0',
    generatedAt: '2026-12-28T02:00:00.000Z',
    locale: 'en',
    category: 'smartphones',
    ratingScale: '5-star',
    canonicalUrl: 'https://rate.vn/deals?cat=smartphones',
    genuineDeals: [
      {
        ...phone1,
        id: 'wrong-row-cat',
        productName: 'Philips AC0650/10',
        productSlug: 'philips-ac0650-10',
        categorySlug: 'air-purifiers',
        canonicalUrl: 'https://rate.vn/air-purifiers/philips-ac0650-10',
      },
      {
        ...phone1,
        id: 'wrong-row-url',
        productName: 'Disguised Air Purifier',
        productSlug: 'disguised-ap',
        categorySlug: 'smartphones',
        canonicalUrl: 'https://rate.vn/air-purifiers/disguised-ap',
      },
      {
        ...phone1,
        id: 'deals-url-row',
        productName: 'Not A Product Path',
        productSlug: 'not-product',
        categorySlug: 'smartphones',
        canonicalUrl: 'https://rate.vn/deals?cat=smartphones',
      },
      phone1,
      phone2,
    ],
    fakeSaleTraps: [
      {
        ...phone1,
        id: 'wrong-trap-row',
        verdict: 'inflated_fake_sale',
        productName: 'Wrong Trap Purifier',
        categorySlug: 'air-purifiers',
        canonicalUrl: 'https://rate.vn/air-purifiers/wrong-trap',
        fakeMarkupPct: 30,
      },
      {
        ...phone1,
        id: 'right-trap-row',
        verdict: 'inflated_fake_sale',
        productName: 'Trap Phone',
        productSlug: 'trap-phone',
        canonicalUrl: 'https://rate.vn/smartphones/trap-phone',
        fakeMarkupPct: 35,
      },
    ],
  };
  const mixedHtml = renderAiDealDigestStripHtml(mixedRenderDigest, {
    categorySlug: 'smartphones',
    locale: 'en',
  });
  assert.equal(mixedHtml.includes('Philips AC0650/10'), false);
  assert.equal(mixedHtml.includes('Disguised Air Purifier'), false);
  assert.equal(mixedHtml.includes('Not A Product Path'), false);
  assert.equal(mixedHtml.includes('Wrong Trap Purifier'), false);
  assert.ok(mixedHtml.includes('iPhone 16 256GB'));
  assert.ok(mixedHtml.includes('Galaxy S25 256GB'));
  assert.ok(mixedHtml.includes('Trap Phone'));
  assert.equal(
    (mixedHtml.match(/data-ai-deal-digest-item="genuine"/g) ?? []).length,
    2
  );
  assert.equal(
    (mixedHtml.match(/data-ai-deal-digest-item="trap"/g) ?? []).length,
    1
  );
}

function testSourceHygieneAndWiring(): void {
  const viewSrc = fs.readFileSync(
    path.resolve(__dirname, 'ai-deal-digest-view.ts'),
    'utf8'
  );
  const sidepanelSrc = fs.readFileSync(
    path.resolve(__dirname, 'sidepanel.ts'),
    'utf8'
  );
  const sidepanelHtml = fs.readFileSync(
    path.resolve(__dirname, 'sidepanel.html'),
    'utf8'
  );
  const ownSrc = fs.readFileSync(
    path.resolve(__dirname, 'ai-deal-digest-view.test.ts'),
    'utf8'
  );

  const vietnameseLetter =
    /[\u00e0\u00e1\u00e2\u00e3\u00e8\u00e9\u00ea\u00ec\u00ed\u00f2\u00f3\u00f4\u00f5\u00f9\u00fa\u00fd\u0103\u0111\u0129\u0169\u01a1\u01b0\u00c0\u00c1\u00c2\u00c3\u00c8\u00c9\u00ca\u00cc\u00cd\u00d2\u00d3\u00d4\u00d5\u00d9\u00da\u00dd\u0102\u0110\u0128\u0168\u01a0\u01af\u1ea0-\u1ef9]/;
  assert.equal(
    vietnameseLetter.test(viewSrc),
    false,
    'ai-deal-digest-view.ts must use \\uXXXX escapes instead of raw Vietnamese letters'
  );
  for (const [label, src] of [
    ['ai-deal-digest-view.ts', viewSrc],
    ['sidepanel.ts', sidepanelSrc],
    ['sidepanel.html', sidepanelHtml],
    ['ai-deal-digest-view.test.ts', ownSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${label} must not contain Unicode en/em dashes`
    );
  }
  assert.equal(/\/10\b|thang 10/i.test(viewSrc), false);
  assert.equal(/^\s*export\s/m.test(sidepanelSrc), false);
  assert.ok(sidepanelHtml.includes('id="ai-deal-digest-slot"'));
  assert.ok(sidepanelSrc.includes("from './ai-deal-digest-view.js'"));
  assert.ok(sidepanelSrc.includes('createAiDealDigestRequestTracker()'));
  assert.ok(sidepanelSrc.includes('clearAiDealDigestSlot()'));
  assert.ok(sidepanelSrc.includes('categorySlug: rawCategorySlugVal'));
}

async function main(): Promise<void> {
  testEligibilityAndLocale();
  testStrictParser();
  await testFetchAndCancellation();
  testRenderHtml();
  testModelSuffixPreservationAndCategoryEnforcement();
  testSourceHygieneAndWiring();
  process.stdout.write('All ai-deal-digest-view tests passed (6 groups).\n');
}

void main();
