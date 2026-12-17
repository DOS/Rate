import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import {
  RateDataUnavailableError,
  type MasterItemLink,
  type MasterProduct,
  type MerchantOffer,
} from '../../../lib/rate-api';
import type {
  SavedShoppingIntent,
  ShoppingIntentCriteria,
  ShoppingIntentMatchItem,
  ShoppingIntentMatchPayload,
} from '@/lib/shopping-intent-types';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { proxy } from '../../../proxy';
import {
  INTENT_CHECK_INGRESS_LIMIT_PER_MIN,
  MAX_INTENT_CHECK_BODY_BYTES,
  OPTIONS as intentCheckOptions,
  POST as intentCheckPost,
} from '../../../app/api/v1/rate/watchlist/intent-check/route';
import { POST as intentMatchPost } from '../../../app/api/v1/rate/watchlist/intent-match/route';
import { DATA_FRESHNESS_HEADER } from '../../../server/rate/agent-telemetry';
import {
  BoundedSlidingWindowRateLimiter,
  PublicApiError,
} from '../../../server/rate/api-handler';
import {
  MAX_SHOPPING_INTENT_CHECK_BATCH,
  buildShoppingIntentDealSignature,
  buildShoppingIntentSummary,
  checkIntentMatchDeploymentQuota,
  checkShoppingIntents,
  parseShoppingIntent,
  validateIntentCheckRequest,
  type IntentQuotaCacheStore,
} from '../../../server/rate/shopping-intent';
import ShoppingIntentPanel, {
  executeShoppingIntentBatchCheck,
  executeShoppingIntentMultiBatchCheck,
  promoteShoppingIntentMatchToWatchlist,
  reconcileSavedIntentSingleRefresh,
  scheduleShoppingIntentAutoCheck,
} from '../ShoppingIntentPanel';
import {
  SHOPPING_INTENT_AUTO_CHECK_COOLDOWN_MS,
  SHOPPING_INTENT_STORAGE_KEY,
  buildShoppingIntentPricesSnapshot,
  diffShoppingIntentMatches,
  getSavedShoppingIntents,
  isShoppingIntentCheckStale,
  recordShoppingIntentCheckSnapshots,
  removeShoppingIntent,
  sanitizeLastSeenPricesMap,
  saveShoppingIntent,
  selectAllIntentsForManualCheck,
  selectIntentsForBackgroundCheck,
  setShoppingIntentAlertsEnabled,
} from '../shopping-intent-store';
import { getWatchlist } from '../watchlist-store';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const here = dirname(fileURLToPath(import.meta.url));
const panelPath = join(here, '..', 'ShoppingIntentPanel.tsx');
const storePath = join(here, '..', 'shopping-intent-store.ts');
const routePath = join(
  here,
  '..',
  '..',
  '..',
  'app/api/v1/rate/watchlist/intent-check/route.ts'
);

const FIXED_NOW_MS = Date.parse('2026-12-17T01:30:00.000Z');

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-shopping-intent-phase2',
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
} as const;

function makeMasterProduct(
  overrides: Partial<MasterProduct> & {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly categorySlug?: string;
  }
): MasterProduct {
  const categorySlug = overrides.categorySlug ?? 'laptops';
  return {
    brand: 'ASUS',
    model: overrides.name,
    category_id: `cat-${categorySlug}`,
    status: 'published',
    min_price: 21_990_000,
    max_price: 25_990_000,
    avg_rating: 4.8,
    user_rating_weighted: 4.8,
    authentic_review_count: 44,
    total_reviews: 44,
    review_count: 44,
    expert_rating: 9.0,
    merchant_count: 4,
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-12-10T08:00:00.000Z',
    specifications: {
      ram_gb: 32,
      storage_gb: 1024,
    },
    metadata: {
      category_slug: categorySlug,
    },
    ...overrides,
  } as unknown as MasterProduct;
}

function makeOffer(
  overrides: Record<string, unknown> & {
    readonly id: string;
    readonly price_current: number;
  }
): MerchantOffer {
  return {
    master_product_id: 'mp-1',
    platform: 'tiki',
    title: 'ASUS Zenbook 14 OLED 32GB 1TB',
    price_original: 24_990_000,
    availability: 'in_stock',
    url: 'https://tiki.vn/asus-zenbook-14-p123.html',
    observed_at: '2026-12-17T01:15:00.000Z',
    merchant: {
      id: 'm-tiki',
      name: 'Tiki Trading',
      platform: 'tiki',
      is_official: true,
      risk_score: 6,
      fake_sale_rate: 0,
      audited_offer_count: 40,
    },
    ...overrides,
  } as unknown as MerchantOffer;
}

function makeMatchItem(
  overrides: Partial<ShoppingIntentMatchItem> & {
    readonly masterProductId: string;
    readonly slug: string;
    readonly lowestVerifiedPriceVnd: number;
  }
): ShoppingIntentMatchItem {
  return {
    name: 'ASUS Zenbook 14 OLED 32GB',
    displayName: 'ASUS Zenbook 14 OLED 32GB',
    brand: 'ASUS',
    categorySlug: 'laptops',
    productHref: `/laptops/${overrides.slug}`,
    imageUrl: null,
    currency: 'VND',
    maxPriceVnd: overrides.lowestVerifiedPriceVnd + 2_000_000,
    ramGb: 32,
    storageGb: 1024,
    ratingStars5: 4.8,
    buyerStars5: 4.8,
    reviewCount: 32,
    expertStars5: 4.5,
    merchantCount: 4,
    platformCount: 3,
    bestOffer: {
      id: `off-${overrides.masterProductId}`,
      platform: 'tiki',
      merchantName: 'Tiki Trading',
      priceVnd: overrides.lowestVerifiedPriceVnd,
      originalPriceVnd: overrides.lowestVerifiedPriceVnd + 2_000_000,
      isOfficialMall: true,
      isTrustedMerchant: true,
      verifiedSafe: true,
      trustScore: 95,
      url: 'https://tiki.vn/product-p1.html',
    },
    dealVerdict: 'genuine_deal',
    savingsVsMedianPct: 10.5,
    savingsVsMedianVnd: 2_000_000,
    matchedTags: ['RAM 32GB', '1TB'],
    matchScore: 92,
    observedAt: '2026-12-17T01:15:00.000Z',
    ...overrides,
  };
}

function createMockWindowStorage() {
  const backing = new Map<string, string>();
  const mockWindow = {
    localStorage: {
      getItem(key: string) {
        return backing.get(key) ?? null;
      },
      setItem(key: string, val: string) {
        backing.set(key, val);
      },
      removeItem(key: string) {
        backing.delete(key);
      },
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  return { backing, mockWindow };
}

describe('Shopping Intent Watch Phase 2 - batch check API, diff store, and watchlist promotion (DOS/Rate#4196)', () => {
  it('validates batch intent-check requests strictly (1..5 intents, unique safe IDs, bounded limit)', () => {
    const laptopCriteria = parseShoppingIntent(
      'Laptop dưới 25 triệu, RAM 32GB',
      'vi'
    ).criteria;
    const phoneCriteria = parseShoppingIntent(
      'Smartphone under 18M, 256GB',
      'en'
    ).criteria;

    const valid = validateIntentCheckRequest({
      intents: [
        { id: 'intent-laptop-1', criteria: laptopCriteria },
        phoneCriteria,
      ],
      locale: 'cs-CZ',
      limit: 4,
    });
    assert.equal(valid.locale, 'cs');
    assert.equal(valid.limit, 4);
    assert.equal(valid.intents.length, 2);
    assert.equal(valid.intents[0]?.id, 'intent-laptop-1');
    assert.equal(valid.intents[1]?.id, 'intent-2');

    // Reject 0 intents and > 5 intents
    assert.throws(
      () => validateIntentCheckRequest({ intents: [] }),
      PublicApiError
    );
    assert.throws(
      () =>
        validateIntentCheckRequest({
          intents: Array.from(
            { length: MAX_SHOPPING_INTENT_CHECK_BATCH + 1 },
            (_, idx) => ({
              id: `intent-${idx + 1}`,
              criteria: laptopCriteria,
            })
          ),
        }),
      PublicApiError
    );

    // Reject duplicate intent IDs, unsafe prototype keys, sparse arrays, and out-of-range limits
    assert.throws(
      () =>
        validateIntentCheckRequest({
          intents: [
            { id: 'dup-1', criteria: laptopCriteria },
            { id: 'dup-1', criteria: phoneCriteria },
          ],
        }),
      PublicApiError
    );
    for (const unsafeId of [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
    ]) {
      assert.throws(
        () =>
          validateIntentCheckRequest({
            intents: [{ id: unsafeId, criteria: laptopCriteria }],
          }),
        PublicApiError
      );
    }

    const sparseIntents = new Array(2);
    sparseIntents[1] = { id: 'intent-2', criteria: laptopCriteria };
    assert.throws(
      () => validateIntentCheckRequest({ intents: sparseIntents }),
      PublicApiError
    );
    assert.throws(
      () =>
        validateIntentCheckRequest({
          intents: [{ id: 'i-1', criteria: laptopCriteria }],
          limit: 9,
        }),
      PublicApiError
    );
  });

  it('batch-checks up to 5 intents with shared per-request memoized catalog reads and deterministic deal signatures', async () => {
    const zenbook = makeMasterProduct({
      id: 'mp-zenbook',
      slug: 'asus-zenbook-14-oled',
      name: 'ASUS Zenbook 14 OLED 32GB',
      brand: 'ASUS',
      min_price: 21_490_000,
    });
    const thinkpad = makeMasterProduct({
      id: 'mp-thinkpad',
      slug: 'lenovo-thinkpad-t14-32gb',
      name: 'Lenovo ThinkPad T14 Gen 5 32GB',
      brand: 'Lenovo',
      min_price: 23_990_000,
    });
    const earbuds = makeMasterProduct({
      id: 'mp-wf1000xm5',
      slug: 'sony-wf-1000xm5',
      name: 'Sony WF-1000XM5 ANC',
      brand: 'Sony',
      categorySlug: 'earbuds',
      min_price: 4_490_000,
      specifications: {},
    });

    let masterProductsCalls = 0;
    let categoryMapCalls = 0;
    const requestedOfferMasterBatches: string[][] = [];

    const payload = await checkShoppingIntents(
      {
        locale: 'en',
        limit: 5,
        intents: [
          {
            id: 'intent-asus-laptop',
            criteria: parseShoppingIntent(
              'ASUS laptop under 25M, 32GB RAM, trusted merchant',
              'en'
            ).criteria,
          },
          {
            id: 'intent-any-32gb-laptop',
            criteria: parseShoppingIntent('Laptop under 25M, 32GB RAM', 'en')
              .criteria,
          },
          {
            id: 'intent-sony-earbuds',
            criteria: parseShoppingIntent(
              'Sony earbuds under 5M, trusted seller',
              'en'
            ).criteria,
          },
        ],
      },
      {
        nowMs: FIXED_NOW_MS,
        getCategorySlugById: async () => {
          categoryMapCalls += 1;
          return new Map([
            ['cat-laptops', 'laptops'],
            ['cat-earbuds', 'earbuds'],
          ]);
        },
        getMasterProducts: async (params) => {
          masterProductsCalls += 1;
          if (params?.categorySlug === 'laptops') return [zenbook, thinkpad];
          if (params?.categorySlug === 'earbuds') return [earbuds];
          return [zenbook, thinkpad, earbuds];
        },
        getItemLinksForMasters: async () => new Map<string, MasterItemLink>(),
        getMasterProductOffersBatch: async (masterIds) => {
          requestedOfferMasterBatches.push([...masterIds]);
          const map = new Map<string, MerchantOffer[]>();
          for (const id of masterIds) {
            if (id === 'mp-zenbook') {
              map.set(id, [
                makeOffer({
                  id: 'off-z-1',
                  master_product_id: id,
                  price_current: 21_490_000,
                  observed_at: '2026-12-17T01:10:00.000Z',
                }),
                makeOffer({
                  id: 'off-z-2',
                  master_product_id: id,
                  platform: 'shopee',
                  price_current: 24_200_000,
                  observed_at: '2026-12-17T01:05:00.000Z',
                }),
                makeOffer({
                  id: 'off-z-3',
                  master_product_id: id,
                  platform: 'lazada',
                  price_current: 24_500_000,
                  observed_at: '2026-12-17T01:04:00.000Z',
                }),
              ]);
            } else if (id === 'mp-thinkpad') {
              map.set(id, [
                makeOffer({
                  id: 'off-tp-1',
                  master_product_id: id,
                  price_current: 23_990_000,
                  observed_at: '2026-12-17T01:12:00.000Z',
                }),
              ]);
            } else if (id === 'mp-wf1000xm5') {
              map.set(id, [
                makeOffer({
                  id: 'off-s-1',
                  master_product_id: id,
                  price_current: 4_490_000,
                  observed_at: '2026-12-17T01:20:00.000Z',
                }),
              ]);
            }
          }
          return map;
        },
      }
    );

    assert.equal(payload.count, 3);
    assert.equal(payload.checkedAt, '2026-12-17T01:30:00.000Z');
    assert.equal(payload.freshness, '2026-12-17T01:20:00.000Z');
    // Both laptop intents share one memoized laptops catalog read + 1 earbuds read = 2 total, and 1 category map read!
    assert.equal(categoryMapCalls, 1);
    assert.equal(masterProductsCalls, 2);

    assert.equal(payload.results[0]?.id, 'intent-asus-laptop');
    assert.equal(payload.results[0]?.count, 1);
    assert.equal(payload.results[1]?.id, 'intent-any-32gb-laptop');
    assert.equal(payload.results[1]?.count, 2);
    assert.equal(payload.results[2]?.id, 'intent-sony-earbuds');
    assert.equal(payload.results[2]?.count, 1);

    for (const res of payload.results) {
      assert.match(res.dealSignature, /^v1:[0-9a-f]{24}$/);
    }
    assert.notEqual(
      payload.results[0]!.dealSignature,
      payload.results[1]!.dealSignature
    );

    // Signature changes deterministically when price drops or new match enters
    const baseMatch = makeMatchItem({
      masterProductId: 'mp-zenbook',
      slug: 'asus-zenbook-14-oled',
      lowestVerifiedPriceVnd: 21_490_000,
    });
    const sigBefore = buildShoppingIntentDealSignature([baseMatch]);
    const sigSame = buildShoppingIntentDealSignature([{ ...baseMatch }]);
    const sigDropped = buildShoppingIntentDealSignature([
      { ...baseMatch, lowestVerifiedPriceVnd: 19_990_000 },
    ]);
    assert.equal(sigBefore, sigSame);
    assert.notEqual(sigBefore, sigDropped);

    // Fails closed with RateDataUnavailableError when offer store fails
    await assert.rejects(
      () =>
        checkShoppingIntents(
          {
            intents: [
              {
                id: 'i-fail',
                criteria: parseShoppingIntent('Laptop under 25M', 'en')
                  .criteria,
              },
            ],
          },
          {
            nowMs: FIXED_NOW_MS,
            getCategorySlugById: async () =>
              new Map([['cat-laptops', 'laptops']]),
            getMasterProducts: async () => [zenbook],
            getItemLinksForMasters: async () => new Map(),
            getMasterProductOffersBatch: async () => {
              throw new RateDataUnavailableError('Offer DB timeout', {
                message: 'Offer DB timeout',
              });
            },
          }
        ),
      RateDataUnavailableError
    );
  });

  it('enforces Origin allowlist, 32 KB body guard, no-store headers, shared per-intent quota, and api.rate.vn proxy allowlist on /api/v1/rate/watchlist/intent-check', async () => {
    // 1. Proxy subdomain allowlist permits api.rate.vn/v1/watchlist/intent-check
    const allowedSubdomainReq = new NextRequest(
      'https://api.rate.vn/v1/watchlist/intent-check',
      {
        method: 'POST',
        headers: { host: 'api.rate.vn' },
      }
    );
    const proxyRes = await proxy(allowedSubdomainReq);
    assert.notEqual(
      proxyRes.status,
      404,
      'api.rate.vn/v1/watchlist/intent-check must be allowed by EXACT_RATE_API_SUBPATHS'
    );

    // 2. OPTIONS allowed vs untrusted Origin
    const optOk = await intentCheckOptions(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
        method: 'OPTIONS',
        headers: { Origin: 'https://rate.vn' },
      })
    );
    assert.equal(optOk.status, 204);
    assert.equal(optOk.headers.get('cache-control'), 'no-store');
    assert.equal(
      optOk.headers.get('access-control-allow-origin'),
      'https://rate.vn'
    );

    const optBlocked = await intentCheckOptions(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
        method: 'OPTIONS',
        headers: { Origin: 'https://attacker.example' },
      })
    );
    assert.equal(optBlocked.status, 403);
    assert.equal(optBlocked.headers.get('cache-control'), 'no-store');
    assert.equal(optBlocked.headers.get(DATA_FRESHNESS_HEADER), 'unknown');

    // 3. POST untrusted Origin -> 403
    const postBlocked = await intentCheckPost(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
          'x-forwarded-for': '203.0.113.41',
        },
        body: JSON.stringify({ intents: [] }),
      })
    );
    assert.equal(postBlocked.status, 403);
    assert.equal(postBlocked.headers.get('cache-control'), 'no-store');
    assert.equal(postBlocked.headers.get(DATA_FRESHNESS_HEADER), 'unknown');

    // 4. POST > 32 KB body -> 413 PAYLOAD_TOO_LARGE
    const oversizedBody = JSON.stringify({
      intents: [
        {
          id: 'i-big',
          criteria: {
            categorySlug: 'laptops',
            keywords: ['x'],
          },
          pad: 'a'.repeat(MAX_INTENT_CHECK_BODY_BYTES + 512),
        },
      ],
    });
    const tooLargeRes = await intentCheckPost(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '203.0.113.42',
        },
        body: oversizedBody,
      })
    );
    assert.equal(tooLargeRes.status, 413);
    assert.equal(tooLargeRes.headers.get('cache-control'), 'no-store');
    assert.equal(tooLargeRes.headers.get(DATA_FRESHNESS_HEADER), 'unknown');

    // 5. POST malformed JSON & > 5 intents -> 400
    const badJsonRes = await intentCheckPost(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '203.0.113.43',
        },
        body: '{bad-json',
      })
    );
    assert.equal(badJsonRes.status, 400);
    assert.equal(badJsonRes.headers.get('cache-control'), 'no-store');

    const baseCriteria: ShoppingIntentCriteria = {
      categorySlug: 'laptops',
      minPriceVnd: null,
      maxPriceVnd: 25_000_000,
      minRamGb: 16,
      minStorageGb: null,
      brands: [],
      trustedMerchantsOnly: true,
      genuineDealsOnly: false,
      minStars5: null,
      keywords: [],
    };
    const overBatchRes = await intentCheckPost(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '203.0.113.44',
        },
        body: JSON.stringify({
          intents: Array.from({ length: 6 }, (_, i) => ({
            id: `i-${i + 1}`,
            criteria: baseCriteria,
          })),
        }),
      })
    );
    assert.equal(overBatchRes.status, 400);
    assert.equal(overBatchRes.headers.get('cache-control'), 'no-store');

    // 6. Shared quota accounting across batch cost (1..5 units) & intent-match
    const clientLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 6,
      maxBuckets: 10,
    });
    const deploymentLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 240,
      maxBuckets: 4,
    });
    const storeCounts = new Map<string, unknown>();
    const sharedStore: IntentQuotaCacheStore = {
      async get(k) {
        return storeCounts.get(k);
      },
      async set(k, v) {
        storeCounts.set(k, v);
      },
    };
    const q1 = await checkIntentMatchDeploymentQuota('203.0.113.90', {
      nowMs: FIXED_NOW_MS,
      cost: 5,
      clientLimiter,
      deploymentLimiter,
      sharedStore,
    });
    assert.equal(q1.allowed, true);
    assert.equal(q1.remaining, 1);

    // Next batch of 2 exceeds 6/min cap -> denied!
    const q2 = await checkIntentMatchDeploymentQuota('203.0.113.90', {
      nowMs: FIXED_NOW_MS + 100,
      cost: 2,
      clientLimiter,
      deploymentLimiter,
      sharedStore,
    });
    assert.equal(q2.allowed, false);
    assert.equal(q2.remaining, 0);

    // Route-level shared quota check between intent-match and intent-check:
    // Exhaust 18 of 20 units for IP 203.0.113.91 via intent-match malformed bodies,
    // then send a 5-intent batch to intent-check -> must be rejected with 429 BEFORE catalog execution!
    const sharedIp = '203.0.113.91';
    for (let i = 0; i < 18; i += 1) {
      const r = await intentMatchPost(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-match', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-for': sharedIp,
          },
          body: '{}',
        })
      );
      assert.equal(r.status, 400);
    }
    const batchExceedingRemaining = await intentCheckPost(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': sharedIp,
        },
        body: JSON.stringify({
          intents: Array.from({ length: 5 }, (_, idx) => ({
            id: `intent-${idx + 1}`,
            criteria: baseCriteria,
          })),
        }),
      })
    );
    assert.equal(batchExceedingRemaining.status, 429);
    assert.equal(
      batchExceedingRemaining.headers.get('cache-control'),
      'no-store'
    );
    assert.equal(
      batchExceedingRemaining.headers.get(DATA_FRESHNESS_HEADER),
      'unknown'
    );
    // Single-step weighted quota admission after validation:
    // the rejected cost=5 batch MUST NOT consume 1 unit, leaving all 2 remaining units intact!
    const retryExceedingRemaining = await intentCheckPost(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': sharedIp,
        },
        body: JSON.stringify({
          intents: Array.from({ length: 5 }, (_, idx) => ({
            id: `intent-retry-${idx + 1}`,
            criteria: baseCriteria,
          })),
        }),
      })
    );
    assert.equal(retryExceedingRemaining.status, 429);

    const remainingTwoUnitsCheck = await checkIntentMatchDeploymentQuota(
      sharedIp,
      { cost: 2 }
    );
    assert.equal(
      remainingTwoUnitsCheck.allowed,
      true,
      'Rejected multi-intent 429s must not burn partial 1-unit quota from remaining 2 units'
    );
    assert.equal(remainingTwoUnitsCheck.remaining, 0);

    // Malformed 400 requests on intent-check (invalid JSON, empty intents, >5 intents, empty criteria)
    // run validation BEFORE quota consumption and burn 0 units even across 25 consecutive 400s!
    const malformedIp = '203.0.113.92';
    const malformedPayloads = [
      '{bad-json',
      JSON.stringify({ intents: [] }),
      JSON.stringify({
        intents: Array.from({ length: 6 }, (_, idx) => ({
          id: `over-${idx + 1}`,
          criteria: baseCriteria,
        })),
      }),
      JSON.stringify({
        intents: [{ id: 'empty-crit', criteria: {} }],
      }),
    ];
    for (let i = 0; i < 25; i += 1) {
      const badRes = await intentCheckPost(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-for': malformedIp,
          },
          body: malformedPayloads[i % malformedPayloads.length]!,
        })
      );
      assert.equal(
        badRes.status,
        400,
        `Malformed request #${i + 1} must return 400 without draining quota into 429`
      );
      assert.equal(badRes.headers.get('ratelimit-limit'), '20');
    }
    const postMalformedQuota = await checkIntentMatchDeploymentQuota(
      malformedIp,
      { cost: 5 }
    );
    assert.equal(postMalformedQuota.allowed, true);
    assert.equal(
      postMalformedQuota.remaining,
      15,
      '25 malformed 400 requests on intent-check must consume 0 quota units'
    );

    // Pre-body per-IP ingress guard still caps abusive malformed floods (>60/min) with 429
    const floodIp = '203.0.113.93';
    for (let i = 0; i < INTENT_CHECK_INGRESS_LIMIT_PER_MIN; i += 1) {
      const r = await intentCheckPost(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-for': floodIp,
          },
          body: '{bad-json',
        })
      );
      assert.equal(r.status, 400);
    }
    const floodBlockedRes = await intentCheckPost(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': floodIp,
        },
        body: '{bad-json',
      })
    );
    assert.equal(
      floodBlockedRes.status,
      429,
      'Pre-body ingress limiter must block >60/min malformed floods'
    );
  });

  it('sanitizes alert state, computes prototype-pollution-safe diffs, and rotates >15m stale enabled intents', () => {
    const originalWindow = globalThis.window;
    const { backing, mockWindow } = createMockWindowStorage();

    try {
      (globalThis as unknown as { window: typeof mockWindow }).window =
        mockWindow;

      // Pollute Object.prototype temporarily to prove complete diff & sanitization immunity
      const pollutedKey = 'mp-polluted-proto';
      Object.defineProperty(Object.prototype, pollutedKey, {
        value: 99_000_000,
        configurable: true,
        writable: true,
      });

      try {
        const sanitizedMap = sanitizeLastSeenPricesMap(
          JSON.parse(
            '{"__proto__":10000,"constructor":20000,"prototype":30000,"toString":40000,"mp-valid":22000000,"mp-neg":-5,"mp-huge":999999999999}'
          )
        );
        assert.deepEqual(sanitizedMap, { 'mp-valid': 22_000_000 });

        const snap = buildShoppingIntentPricesSnapshot([
          makeMatchItem({
            masterProductId: 'mp-snap-1',
            slug: 'snap-1',
            lowestVerifiedPriceVnd: 18_500_000,
          }),
          makeMatchItem({
            masterProductId: '__proto__',
            slug: 'snap-proto',
            lowestVerifiedPriceVnd: 10_000_000,
          }),
        ]);
        assert.deepEqual(snap, { 'mp-snap-1': 18_500_000 });
        assert.equal(Object.hasOwn(snap, '__proto__'), false);

        const diff = diffShoppingIntentMatches(
          {
            'mp-dropped': 24_000_000,
            'mp-same': 18_000_000,
            'mp-higher': 15_000_000,
          },
          [
            makeMatchItem({
              masterProductId: 'mp-dropped',
              slug: 'dropped-laptop',
              lowestVerifiedPriceVnd: 21_500_000,
            }),
            makeMatchItem({
              masterProductId: 'mp-same',
              slug: 'same-laptop',
              lowestVerifiedPriceVnd: 18_000_000,
            }),
            makeMatchItem({
              masterProductId: 'mp-higher',
              slug: 'higher-laptop',
              lowestVerifiedPriceVnd: 16_000_000,
            }),
            makeMatchItem({
              masterProductId: 'mp-brand-new',
              slug: 'brand-new-laptop',
              lowestVerifiedPriceVnd: 19_990_000,
            }),
            // Inherited Object.prototype key must still count as a brand-new match, never reading 99M from Object.prototype!
            makeMatchItem({
              masterProductId: pollutedKey,
              slug: 'polluted-key-test',
              lowestVerifiedPriceVnd: 12_000_000,
            }),
            // Unsafe masterProductId must be dropped completely
            makeMatchItem({
              masterProductId: '__proto__',
              slug: 'unsafe-proto',
              lowestVerifiedPriceVnd: 10_000_000,
            }),
          ]
        );

        assert.equal(diff.newMatchesCount, 2);
        assert.deepEqual(diff.newMatchProductIds, [
          'mp-brand-new',
          pollutedKey,
        ]);
        assert.equal(diff.newPriceDropsCount, 1);
        assert.deepEqual(diff.priceDropsByProductId, {
          'mp-dropped': 2_500_000,
        });
        assert.equal(
          Object.hasOwn(diff.nextPricesByProductId, '__proto__'),
          false
        );
      } finally {
        Reflect.deleteProperty(Object.prototype, pollutedKey);
      }

      // Persist 6 saved intents with varying lastCheckedAt and alertsEnabled states
      const baseCriteria = parseShoppingIntent(
        'Laptop dưới 25 triệu, RAM 32GB',
        'vi'
      ).criteria;
      for (let i = 1; i <= 6; i += 1) {
        const checkedOffsetMs =
          i === 1
            ? null // Never checked -> highest priority
            : i === 2
              ? FIXED_NOW_MS - SHOPPING_INTENT_AUTO_CHECK_COOLDOWN_MS // Exact 15m00s -> NOT stale yet (> 15m required)
              : FIXED_NOW_MS -
                SHOPPING_INTENT_AUTO_CHECK_COOLDOWN_MS -
                i * 60_000; // > 15m -> stale
        saveShoppingIntent({
          id: `intent-${i}`,
          query: `Laptop goal #${i}`,
          criteria: {
            ...baseCriteria,
            maxPriceVnd: 20_000_000 + i * 1_000_000,
          },
          alertsEnabled: i !== 3,
          lastCheckedAt:
            checkedOffsetMs !== null
              ? new Date(checkedOffsetMs).toISOString()
              : null,
          lastSeenPricesByProductId: { [`mp-${i}`]: 21_000_000 },
        });
      }

      const stored = getSavedShoppingIntents();
      assert.equal(stored.length, 6);

      const exact15m = stored.find((s) => s.id === 'intent-2')!;
      assert.equal(isShoppingIntentCheckStale(exact15m, FIXED_NOW_MS), false);
      assert.equal(
        isShoppingIntentCheckStale(exact15m, FIXED_NOW_MS + 1),
        true
      );

      // Auto-check skips intent-2 (exact 15m, not >15m) and intent-3 (alertsEnabled=false),
      // and orders never-checked intent-1 first, then oldest-checked intent-6, 5, 4!
      const autoSelected = selectIntentsForBackgroundCheck(stored, {
        nowMs: FIXED_NOW_MS,
        forceAll: false,
      });
      assert.deepEqual(
        autoSelected.map((s) => s.id),
        ['intent-1', 'intent-6', 'intent-5', 'intent-4']
      );

      // Manual forceAll sorts strictly by oldest lastCheckedAt across ALL intents (never starving paused intent-3)
      const manualSelected = selectIntentsForBackgroundCheck(stored, {
        nowMs: FIXED_NOW_MS,
        forceAll: true,
      });
      assert.deepEqual(
        manualSelected.map((s) => s.id),
        ['intent-1', 'intent-6', 'intent-5', 'intent-4', 'intent-3']
      );
      // After those 5 update their lastCheckedAt, the next manual Check all rotates to intent-2 first
      const rotatedAfterFirstManual = stored.map((s) =>
        manualSelected.some((m) => m.id === s.id)
          ? { ...s, lastCheckedAt: new Date(FIXED_NOW_MS).toISOString() }
          : s
      );
      const secondManualSelected = selectIntentsForBackgroundCheck(
        rotatedAfterFirstManual,
        {
          nowMs: FIXED_NOW_MS + 1000,
          forceAll: true,
        }
      );
      assert.equal(secondManualSelected[0]?.id, 'intent-2');

      // Toggle alerts off and back on
      const toggled = setShoppingIntentAlertsEnabled('intent-1', false);
      assert.equal(toggled.persisted, true);
      assert.equal(
        toggled.items.find((s) => s.id === 'intent-1')?.alertsEnabled,
        false
      );

      // Record batch check snapshots updates lastCheckedAt & lastSeenPricesByProductId
      const snapRes = recordShoppingIntentCheckSnapshots([
        {
          id: 'intent-1',
          checkedAt: '2026-12-17T01:30:00.000Z',
          matches: [
            makeMatchItem({
              masterProductId: 'mp-zenbook',
              slug: 'asus-zenbook-14',
              lowestVerifiedPriceVnd: 19_990_000,
            }),
          ],
        },
      ]);
      assert.equal(snapRes.persisted, true);
      const updatedIntent1 = snapRes.items.find((s) => s.id === 'intent-1')!;
      assert.equal(updatedIntent1.lastCheckedAt, '2026-12-17T01:30:00.000Z');
      assert.deepEqual(updatedIntent1.lastSeenPricesByProductId, {
        'mp-zenbook': 19_990_000,
        'mp-1': 21_000_000,
      });

      // Raw polluted JSON in localStorage strips unsafe keys cleanly
      backing.set(
        SHOPPING_INTENT_STORAGE_KEY,
        JSON.stringify([
          {
            id: 'intent-clean',
            query: 'Laptop 32GB',
            criteria: baseCriteria,
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:00:00.000Z',
            alertsEnabled: 'invalid',
            lastCheckedAt: 'not-a-date',
            lastSeenPricesByProductId: {
              'mp-ok': 18_500_000,
              constructor: 123,
            },
          },
        ])
      );
      const reloaded = getSavedShoppingIntents();
      assert.equal(reloaded.length, 1);
      assert.equal(reloaded[0]?.alertsEnabled, true);
      assert.equal(reloaded[0]?.lastCheckedAt, null);
      assert.deepEqual(reloaded[0]?.lastSeenPricesByProductId, {
        'mp-ok': 18_500_000,
      });
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('executes client batch check + diff persistence and one-click guest/signed-in watchlist promotion safely', async () => {
    const originalWindow = globalThis.window;
    const { mockWindow } = createMockWindowStorage();

    try {
      (globalThis as unknown as { window: typeof mockWindow }).window =
        mockWindow;

      const criteria = parseShoppingIntent(
        'Find laptop under 25M, 32GB RAM',
        'en'
      ).criteria;
      const saved = saveShoppingIntent({
        id: 'intent-watch-1',
        query: 'Find laptop under 25M, 32GB RAM',
        criteria,
        lastCheckedAt: '2026-12-17T00:00:00.000Z',
        lastSeenPricesByProductId: {
          'mp-existing': 23_000_000,
        },
      }).items;

      const freshDroppedMatch = makeMatchItem({
        masterProductId: 'mp-existing',
        slug: 'existing-laptop-32gb',
        lowestVerifiedPriceVnd: 21_500_000,
      });
      const brandNewMatch = makeMatchItem({
        masterProductId: 'mp-new',
        slug: 'new-laptop-32gb',
        lowestVerifiedPriceVnd: 20_990_000,
      });

      const seenBatchCalls: Array<{ url: string; init?: RequestInit }> = [];
      const controller = new AbortController();
      const batchOutcome = await executeShoppingIntentBatchCheck({
        intents: saved,
        locale: 'en',
        signal: controller.signal,
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          seenBatchCalls.push({ url: String(input), init });
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                locale: 'en',
                count: 1,
                checkedAt: '2026-12-17T01:30:00.000Z',
                freshness: '2026-12-17T01:25:00.000Z',
                results: [
                  {
                    id: 'intent-watch-1',
                    criteria,
                    summaryChips: buildShoppingIntentSummary(criteria, 'en'),
                    totalCandidatesScanned: 12,
                    count: 2,
                    matches: [freshDroppedMatch, brandNewMatch],
                    dealSignature: buildShoppingIntentDealSignature([
                      freshDroppedMatch,
                      brandNewMatch,
                    ]),
                    freshness: '2026-12-17T01:25:00.000Z',
                  },
                ],
              },
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }) as typeof fetch,
      });

      assert.equal(seenBatchCalls.length, 1);
      assert.equal(seenBatchCalls[0]?.init?.redirect, 'error');
      assert.equal(batchOutcome.ok, true);
      if (batchOutcome.ok) {
        const d = batchOutcome.diffsById['intent-watch-1']!;
        assert.equal(d.newMatchesCount, 1);
        assert.equal(d.newPriceDropsCount, 1);
        assert.deepEqual(d.newMatchProductIds, ['mp-new']);
        assert.deepEqual(d.priceDropsByProductId, {
          'mp-existing': 1_500_000,
        });
      }
      // Snapshot persisted in localStorage after computing diff
      const persistedAfterCheck = getSavedShoppingIntents()[0]!;
      assert.equal(
        persistedAfterCheck.lastCheckedAt,
        '2026-12-17T01:30:00.000Z'
      );
      assert.deepEqual(persistedAfterCheck.lastSeenPricesByProductId, {
        'mp-existing': 21_500_000,
        'mp-new': 20_990_000,
      });

      // Guest promotion: persists to local watchlist and makes 0 cloud POST calls
      let guestFetchCalls = 0;
      let syncCallbackFired = false;
      const guestPromo = await promoteShoppingIntentMatchToWatchlist({
        match: brandNewMatch,
        locale: 'en',
        onLocalPersisted: (slugs) => {
          syncCallbackFired = slugs.has('new-laptop-32gb');
        },
        getAuthHeaders: async () => null,
        fetchImpl: (async () => {
          guestFetchCalls += 1;
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      });
      assert.equal(syncCallbackFired, true);
      assert.equal(guestPromo.promoted, true);
      assert.equal(guestPromo.syncedCloud, false);
      assert.equal(guestFetchCalls, 0);
      assert.equal(
        getWatchlist().some((item) => item.slug === 'new-laptop-32gb'),
        true
      );

      // Signed-in promotion: persists locally AND syncs to POST /api/v1/rate/watchlist with redirect: 'error'
      const cloudSyncCalls: Array<{
        url: string;
        init?: RequestInit;
        cancelled: number;
      }> = [];
      const signedInPromo = await promoteShoppingIntentMatchToWatchlist({
        match: freshDroppedMatch,
        locale: 'vi',
        getAuthHeaders: async () => ({
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-jwt-token',
        }),
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const record = { url: String(input), init, cancelled: 0 };
          cloudSyncCalls.push(record);
          return {
            ok: true,
            status: 200,
            body: {
              cancel: () => {
                record.cancelled += 1;
                return Promise.resolve();
              },
            },
          } as unknown as Response;
        }) as typeof fetch,
      });
      assert.equal(signedInPromo.promoted, true);
      assert.equal(signedInPromo.syncedCloud, true);
      assert.equal(cloudSyncCalls.length, 1);
      assert.equal(cloudSyncCalls[0]?.url, '/api/v1/rate/watchlist');
      assert.equal(cloudSyncCalls[0]?.init?.redirect, 'error');
      assert.equal(cloudSyncCalls[0]?.cancelled, 1);
      const postedBody = JSON.parse(
        String(cloudSyncCalls[0]?.init?.body ?? '{}')
      ) as { slug?: string; targetPrice?: number; locale?: string };
      assert.equal(postedBody.slug, 'existing-laptop-32gb');
      assert.equal(postedBody.locale, 'vi');
      assert.equal(typeof postedBody.targetPrice, 'number');
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('preserves all 6+ saved intents on storage failures, respects in-flight deletions, retains historical baseline prices across top-N churn, and avoids partial rate-limit drain', async () => {
    // 1. Atomic multi-cost BoundedSlidingWindowRateLimiter check (no partial drain on rejection)
    const atomicLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 5,
    });
    const first3 = atomicLimiter.check('ip-atomic', FIXED_NOW_MS, 3);
    assert.equal(first3.allowed, true);
    assert.equal(first3.remaining, 2);
    // Cost 4 exceeds remaining 2 -> rejected WITHOUT consuming the remaining 2 slots
    const rejected4 = atomicLimiter.check('ip-atomic', FIXED_NOW_MS, 4);
    assert.equal(rejected4.allowed, false);
    const remaining2 = atomicLimiter.check('ip-atomic', FIXED_NOW_MS, 2);
    assert.equal(remaining2.allowed, true);
    assert.equal(remaining2.remaining, 0);

    // 2. Historical baseline retention across top-N churn
    const churnDiff1 = diffShoppingIntentMatches(
      { 'mp-comeback': 24_000_000, 'mp-steady': 19_000_000 },
      [
        makeMatchItem({
          masterProductId: 'mp-steady',
          slug: 'steady-laptop',
          lowestVerifiedPriceVnd: 19_000_000,
        }),
      ]
    );
    // mp-comeback temporarily fell outside top-6, yet remains in nextPricesByProductId!
    assert.equal(churnDiff1.nextPricesByProductId['mp-comeback'], 24_000_000);
    const churnDiff2 = diffShoppingIntentMatches(
      churnDiff1.nextPricesByProductId,
      [
        makeMatchItem({
          masterProductId: 'mp-comeback',
          slug: 'comeback-laptop',
          lowestVerifiedPriceVnd: 22_500_000,
        }),
      ]
    );
    assert.equal(
      churnDiff2.newMatchesCount,
      0,
      'Returning product must not be falsely flagged as a brand-new match'
    );
    assert.equal(churnDiff2.newPriceDropsCount, 1);
    assert.equal(churnDiff2.priceDropsByProductId['mp-comeback'], 1_500_000);

    // 3. Storage failure with 6 saved intents (check 5) preserves all 6 intents
    const originalWindow = globalThis.window;
    const { backing } = createMockWindowStorage();
    let throwOnSetItem = false;
    let throwOnGetItem = false;
    const faultWindow = {
      localStorage: {
        getItem(key: string) {
          if (throwOnGetItem) {
            throw new Error('SecurityError: storage blocked');
          }
          return backing.get(key) ?? null;
        },
        setItem(key: string, val: string) {
          if (throwOnSetItem) {
            throw new Error('QuotaExceededError');
          }
          backing.set(key, val);
        },
        removeItem(key: string) {
          backing.delete(key);
        },
      },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return true;
      },
    };

    try {
      (globalThis as unknown as { window: typeof faultWindow }).window =
        faultWindow;

      const baseCriteria = parseShoppingIntent(
        'Laptop under 25M, 32GB RAM',
        'en'
      ).criteria;
      for (let i = 1; i <= 6; i += 1) {
        saveShoppingIntent({
          id: `intent-six-${i}`,
          query: `Laptop goal ${i}`,
          criteria: {
            ...baseCriteria,
            maxPriceVnd: 20_000_000 + i * 1_000_000,
          },
          lastCheckedAt: null,
        });
      }
      const allSix = getSavedShoppingIntents();
      assert.equal(allSix.length, 6);
      const batchFive = selectIntentsForBackgroundCheck(allSix, {
        forceAll: true,
      });
      assert.equal(batchFive.length, 5);

      const buildMockBatchFetch = (
        items: readonly SavedShoppingIntent[],
        onInFlight?: () => void
      ): typeof fetch =>
        (async () => {
          onInFlight?.();
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                locale: 'en',
                count: items.length,
                checkedAt: '2026-12-17T02:00:00.000Z',
                freshness: '2026-12-17T01:55:00.000Z',
                results: items.map((it) => ({
                  id: it.id,
                  criteria: it.criteria,
                  summaryChips: buildShoppingIntentSummary(it.criteria, 'en'),
                  totalCandidatesScanned: 5,
                  count: 1,
                  matches: [
                    makeMatchItem({
                      masterProductId: 'mp-zenbook',
                      slug: 'asus-zenbook-14',
                      lowestVerifiedPriceVnd: 19_990_000,
                    }),
                  ],
                  dealSignature: 'v1:0123456789abcdef01234567',
                  freshness: '2026-12-17T01:55:00.000Z',
                })),
              },
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }) as typeof fetch;

      // 3a. setItem throws (QuotaExceededError): all 6 intents remain in updatedSavedIntents
      throwOnSetItem = true;
      const quotaOutcome = await executeShoppingIntentBatchCheck({
        intents: batchFive,
        currentSavedIntents: allSix,
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: buildMockBatchFetch(batchFive),
      });
      assert.equal(quotaOutcome.ok, true);
      if (quotaOutcome.ok) {
        assert.equal(
          quotaOutcome.updatedSavedIntents.length,
          6,
          'setItem failure must preserve all 6 saved intents instead of truncating to batch of 5'
        );
      }

      // 3b. Both getItem and setItem throw: currentSavedIntents fallback still preserves all 6 intents
      throwOnGetItem = true;
      const blockedOutcome = await executeShoppingIntentBatchCheck({
        intents: batchFive,
        currentSavedIntents: allSix,
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: buildMockBatchFetch(batchFive),
      });
      assert.equal(blockedOutcome.ok, true);
      if (blockedOutcome.ok) {
        assert.equal(
          blockedOutcome.updatedSavedIntents.length,
          6,
          'Full storage block must preserve all 6 saved intents from currentSavedIntents'
        );
      }

      // 4. In-flight deletion: user removes intent-six-6 while batch check is running -> must NOT reappear
      throwOnGetItem = false;
      throwOnSetItem = false;
      const targetId = batchFive[0]!.id;
      const deleteInFlightOutcome = await executeShoppingIntentBatchCheck({
        intents: [batchFive[0]!],
        currentSavedIntents: allSix,
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: buildMockBatchFetch([batchFive[0]!], () => {
          removeShoppingIntent(targetId);
        }),
      });
      assert.equal(deleteInFlightOutcome.ok, true);
      if (deleteInFlightOutcome.ok) {
        assert.equal(deleteInFlightOutcome.updatedSavedIntents.length, 5);
        assert.equal(
          deleteInFlightOutcome.updatedSavedIntents.some(
            (it) => it.id === targetId
          ),
          false,
          'Intent deleted while batch check was in flight must never reappear'
        );
        assert.equal(
          Object.hasOwn(deleteInFlightOutcome.diffsById, targetId),
          false
        );
      }

      // 5. Concurrent multi-cost store.increment burst never over-admits past client or deployment quota
      const incrMap = new Map<string, number>();
      const asyncIncrementStore: IntentQuotaCacheStore = {
        async get(k) {
          await Promise.resolve();
          return incrMap.get(k) ?? null;
        },
        async set(k, v) {
          await Promise.resolve();
          if (typeof v === 'object' && v !== null && 'count' in v) {
            incrMap.set(k, Number((v as { count: number }).count));
          }
        },
        async increment(k) {
          await Promise.resolve();
          const next = (incrMap.get(k) ?? 0) + 1;
          await Promise.resolve();
          incrMap.set(k, next);
          return next;
        },
      };
      const mkLimiters = () => ({
        clientLimiter: new BoundedSlidingWindowRateLimiter({
          windowMs: 60_000,
          maxRequests: 20,
          maxBuckets: 100,
        }),
        deploymentLimiter: new BoundedSlidingWindowRateLimiter({
          windowMs: 60_000,
          maxRequests: 240,
          maxBuckets: 4,
        }),
      });
      // Seed global counter at 235/240 and fire two concurrent cost=5 requests across two separate instances:
      // exactly ONE must be admitted (235 + 5 = 240) and the second MUST be rejected!
      const slot = Math.floor((FIXED_NOW_MS + 600_000) / 60_000);
      incrMap.set(`global:${slot}`, 235);
      const [concurrentGlobalA, concurrentGlobalB] = await Promise.all([
        checkIntentMatchDeploymentQuota('198.51.100.201', {
          nowMs: FIXED_NOW_MS + 600_000,
          cost: 5,
          sharedStore: asyncIncrementStore,
          ...mkLimiters(),
        }),
        checkIntentMatchDeploymentQuota('198.51.100.202', {
          nowMs: FIXED_NOW_MS + 600_000,
          cost: 5,
          sharedStore: asyncIncrementStore,
          ...mkLimiters(),
        }),
      ]);
      const admittedGlobal = [concurrentGlobalA, concurrentGlobalB].filter(
        (r) => r.allowed
      );
      assert.equal(
        admittedGlobal.length,
        1,
        'Concurrent multi-cost store.increment burst at 235/240 must admit exactly 1 cost=5 request, never both'
      );

      // 6. React StrictMode double-mount: aborting mount #1 auto-check in cleanup resets triggeredRef so mount #2 runs
      const strictTriggeredRef = { current: false };
      let autoCheckStarts = 0;
      let settleMount2: (() => void) | null = null;
      const staleCandidates = [
        {
          ...allSix[0]!,
          alertsEnabled: true,
          lastCheckedAt: null,
        },
      ];
      const cleanupMount1 = scheduleShoppingIntentAutoCheck({
        triggeredRef: strictTriggeredRef,
        sourceIntents: staleCandidates,
        startCheck: (_batch, _onSettled) => {
          autoCheckStarts += 1;
          return new AbortController();
        },
      });
      assert.equal(autoCheckStarts, 1);
      assert.equal(strictTriggeredRef.current, true);
      // StrictMode simulates unmount before mount #1 settles
      cleanupMount1();
      assert.equal(
        strictTriggeredRef.current,
        false,
        'StrictMode cleanup of unsettled auto-check must reset triggeredRef so remount runs'
      );
      const cleanupMount2 = scheduleShoppingIntentAutoCheck({
        triggeredRef: strictTriggeredRef,
        sourceIntents: staleCandidates,
        startCheck: (_batch, onSettled) => {
          autoCheckStarts += 1;
          settleMount2 = onSettled;
          return new AbortController();
        },
      });
      assert.equal(autoCheckStarts, 2);
      assert.ok(settleMount2);
      (settleMount2 as () => void)();
      cleanupMount2();
      assert.equal(
        strictTriggeredRef.current,
        true,
        'Settled auto-check must keep triggeredRef=true across subsequent cleanups'
      );

      // 7. Refreshing a saved intent recomputes/clears obsolete price-drop diff badges when price rebounds
      const refreshIntent = saveShoppingIntent({
        id: 'intent-refresh-rebound',
        query: 'Laptop 32GB rebound test',
        criteria: baseCriteria,
        lastCheckedAt: '2026-12-17T01:00:00.000Z',
        lastSeenPricesByProductId: {
          'mp-rebound': 19_000_000,
        },
      }).items[0]!;
      // Earlier batch check saw 20M -> 19M (1M drop) and persisted 19M; now user clicks Refresh and live price rose to 21M!
      const reboundPayload: ShoppingIntentMatchPayload = {
        locale: 'en',
        criteria: baseCriteria,
        summaryChips: buildShoppingIntentSummary(baseCriteria, 'en'),
        totalCandidatesScanned: 8,
        count: 1,
        matches: [
          makeMatchItem({
            masterProductId: 'mp-rebound',
            slug: 'rebound-laptop',
            lowestVerifiedPriceVnd: 21_000_000,
          }),
        ],
        freshness: '2026-12-17T02:10:00.000Z',
      };
      const reconciled = reconcileSavedIntentSingleRefresh({
        savedIntent: refreshIntent,
        currentSavedIntents: getSavedShoppingIntents(),
        payload: reboundPayload,
        checkedAt: '2026-12-17T02:15:00.000Z',
      });
      assert.equal(reconciled.surviving, true);
      assert.ok(reconciled.diff);
      assert.equal(reconciled.diff.newPriceDropsCount, 0);
      assert.deepEqual(
        reconciled.diff.priceDropsByProductId,
        {},
        'Obsolete price-drop badge must clear when live price rises on individual refresh'
      );
      assert.equal(
        reconciled.updatedSavedIntents.find(
          (it) => it.id === 'intent-refresh-rebound'
        )?.lastSeenPricesByProductId?.['mp-rebound'],
        21_000_000
      );

      // 8. Multi-batch Check all (> 5 saved intents, e.g. 7 intents) sequentially processes chunks of [5, 2]
      // with incremental progress, in-flight deletion reconciliation, and mid-run AbortController cancel support.
      backing.clear();
      for (let i = 1; i <= 7; i += 1) {
        saveShoppingIntent({
          id: `intent-multi-${i}`,
          query: `Multi-batch laptop goal #${i}`,
          criteria: {
            ...baseCriteria,
            maxPriceVnd: 18_000_000 + i * 1_000_000,
          },
          alertsEnabled: i % 2 === 1,
          lastCheckedAt:
            i === 7 ? null : new Date(FIXED_NOW_MS - i * 120_000).toISOString(),
          lastSeenPricesByProductId: { [`mp-multi-${i}`]: 24_000_000 },
        });
      }
      const sevenSaved = getSavedShoppingIntents();
      assert.equal(sevenSaved.length, 7);

      const orderedAllSeven = selectAllIntentsForManualCheck(sevenSaved);
      assert.equal(orderedAllSeven.length, 7);
      assert.equal(
        orderedAllSeven[0]?.id,
        'intent-multi-7',
        'Never-checked intent #7 must be prioritized first in full manual Check all queue'
      );
      assert.equal(orderedAllSeven[1]?.id, 'intent-multi-6');

      const postedBatches: string[][] = [];
      const progressEvents: Array<{ checked: number; total: number }> = [];
      const multiBatchFetch: typeof fetch = (async (_url, init) => {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
          intents: Array<{ id: string; criteria: ShoppingIntentCriteria }>;
        };
        const batchIds = parsedBody.intents.map((it) => it.id);
        postedBatches.push(batchIds);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              locale: 'en',
              count: parsedBody.intents.length,
              checkedAt: '2026-12-17T03:00:00.000Z',
              freshness: '2026-12-17T02:58:00.000Z',
              results: parsedBody.intents.map((it, idx) => ({
                id: it.id,
                criteria: it.criteria,
                summaryChips: buildShoppingIntentSummary(it.criteria, 'en'),
                totalCandidatesScanned: 6,
                count: 1,
                matches: [
                  makeMatchItem({
                    masterProductId: `mp-${it.id}`,
                    slug: `slug-${it.id}`,
                    lowestVerifiedPriceVnd: 19_000_000 + idx * 100_000,
                  }),
                ],
                dealSignature: 'v1:fedcba9876543210fedcba98',
                freshness: '2026-12-17T02:58:00.000Z',
              })),
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }) as typeof fetch;

      const fullMultiOutcome = await executeShoppingIntentMultiBatchCheck({
        intents: orderedAllSeven,
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: multiBatchFetch,
        onChunkSuccess: (p) => {
          progressEvents.push({ checked: p.checked, total: p.total });
        },
      });
      assert.equal(fullMultiOutcome.ok, true);
      assert.deepEqual(
        postedBatches.map((b) => b.length),
        [5, 2],
        '7 saved intents must be checked sequentially in chunks of 5 and 2 without dropping intents 6+'
      );
      assert.deepEqual(progressEvents, [
        { checked: 5, total: 7 },
        { checked: 7, total: 7 },
      ]);
      assert.equal(Object.keys(fullMultiOutcome.diffsById).length, 7);
      assert.equal(Object.keys(fullMultiOutcome.resultsById).length, 7);
      for (let i = 1; i <= 7; i += 1) {
        const persisted: SavedShoppingIntent | undefined =
          fullMultiOutcome.updatedSavedIntents.find(
            (savedItem: SavedShoppingIntent) =>
              savedItem.id === `intent-multi-${i}`
          );
        assert.equal(persisted?.lastCheckedAt, '2026-12-17T03:00:00.000Z');
      }

      // Mid-run cancel after chunk 1 aborts before chunk 2 while preserving chunk 1 snapshots & diffs!
      const cancelController = new AbortController();
      const cancelledBatches: string[][] = [];
      const cancelOutcome = await executeShoppingIntentMultiBatchCheck({
        intents: orderedAllSeven,
        locale: 'en',
        signal: cancelController.signal,
        fetchImpl: (async (url, init) => {
          const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
            intents: Array<{ id: string }>;
          };
          cancelledBatches.push(parsedBody.intents.map((it) => it.id));
          return multiBatchFetch(url, init);
        }) as typeof fetch,
        onChunkSuccess: () => {
          cancelController.abort();
        },
      });
      assert.equal(cancelOutcome.ok, false);
      if (!cancelOutcome.ok) {
        assert.equal(cancelOutcome.aborted, true);
      }
      assert.equal(
        cancelledBatches.length,
        1,
        'Aborting after chunk 1 must prevent chunk 2 from issuing a network request'
      );
      assert.equal(cancelOutcome.checkedCount, 5);
      assert.equal(Object.keys(cancelOutcome.diffsById).length, 5);

      // Inter-chunk newer individual refresh is preserved when later chunks complete!
      const chunk1TargetId = orderedAllSeven[0]!.id;
      let chunkIdx = 0;
      const newerRefreshOutcome = await executeShoppingIntentMultiBatchCheck({
        intents: orderedAllSeven,
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: (async (url, init) => {
          chunkIdx += 1;
          if (chunkIdx === 2) {
            recordShoppingIntentCheckSnapshots([
              {
                id: chunk1TargetId,
                checkedAt: '2026-12-17T03:10:00.000Z',
                matches: [
                  makeMatchItem({
                    masterProductId: `mp-${chunk1TargetId}`,
                    slug: `slug-${chunk1TargetId}`,
                    lowestVerifiedPriceVnd: 17_500_000,
                  }),
                ],
              },
            ]);
          }
          return multiBatchFetch(url, init);
        }) as typeof fetch,
      });
      assert.equal(newerRefreshOutcome.ok, true);
      const refreshedTarget: SavedShoppingIntent | undefined =
        newerRefreshOutcome.updatedSavedIntents.find(
          (savedItem: SavedShoppingIntent) => savedItem.id === chunk1TargetId
        );
      assert.equal(
        refreshedTarget?.lastCheckedAt,
        '2026-12-17T03:10:00.000Z',
        'Later chunk reconciliation must preserve a newer inter-chunk refresh snapshot'
      );
      assert.equal(
        refreshedTarget?.lastSeenPricesByProductId?.[`mp-${chunk1TargetId}`],
        17_500_000
      );

      // Cancel mid-await on run #1 then immediately restart run #2: delayed run #1 completion never clobbers run #2!
      let activeControllerRef: AbortController | null = new AbortController();
      const run1Controller = activeControllerRef;
      let releaseRun1Fetch: (() => void) | null = null;
      const run1FetchBarrier = new Promise<void>((resolve) => {
        releaseRun1Fetch = resolve;
      });
      const committedRuns: string[] = [];

      const run1Promise = executeShoppingIntentMultiBatchCheck({
        intents: orderedAllSeven,
        locale: 'en',
        signal: run1Controller.signal,
        fetchImpl: (async (url, init) => {
          await run1FetchBarrier;
          return multiBatchFetch(url, init);
        }) as typeof fetch,
        onChunkSuccess: () => {
          if (
            activeControllerRef !== run1Controller ||
            run1Controller.signal.aborted
          ) {
            return;
          }
          committedRuns.push('run1');
        },
      });

      // User clicks Cancel on run #1 and immediately restarts Check all (run #2)
      activeControllerRef = null;
      run1Controller.abort();
      const run2Controller = new AbortController();
      activeControllerRef = run2Controller;

      const run2Promise = executeShoppingIntentMultiBatchCheck({
        intents: orderedAllSeven,
        locale: 'en',
        signal: run2Controller.signal,
        fetchImpl: multiBatchFetch,
        onChunkSuccess: (p) => {
          if (
            activeControllerRef !== run2Controller ||
            run2Controller.signal.aborted
          ) {
            return;
          }
          committedRuns.push(`run2:${p.checked}/${p.total}`);
        },
      });

      (releaseRun1Fetch as unknown as () => void)();
      const [run1Result, run2Result] = await Promise.all([
        run1Promise,
        run2Promise,
      ]);
      assert.equal(run1Result.ok, false);
      if (!run1Result.ok) {
        assert.equal(run1Result.aborted, true);
      }
      assert.equal(run2Result.ok, true);
      assert.deepEqual(committedRuns, ['run2:5/7', 'run2:7/7']);
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('renders localized Phase 2 badges, Check all button, alert toggle, and 5-star ratings across vi, en, and cs with strict source hygiene', () => {
    const criteria = parseShoppingIntent(
      'Tìm laptop dưới 25 triệu, RAM 32GB',
      'vi'
    ).criteria;
    const savedIntents: SavedShoppingIntent[] = [
      {
        id: 'intent-p2-1',
        query: 'Laptop 32GB OLED',
        criteria,
        createdAt: '2026-12-16T00:00:00.000Z',
        updatedAt: '2026-12-17T01:00:00.000Z',
        syncState: 'local_only',
        alertsEnabled: true,
        lastCheckedAt: '2026-12-17T01:00:00.000Z',
        lastSeenPricesByProductId: { 'mp-drop': 23_990_000 },
      },
      {
        id: 'intent-p2-2',
        query: 'Sony ANC earbuds',
        criteria,
        createdAt: '2026-12-16T00:00:00.000Z',
        updatedAt: '2026-12-17T01:00:00.000Z',
        syncState: 'local_only',
        alertsEnabled: false,
        lastCheckedAt: '2026-12-17T01:00:00.000Z',
        lastSeenPricesByProductId: {},
      },
    ];

    const droppedCard = makeMatchItem({
      masterProductId: 'mp-drop',
      slug: 'asus-zenbook-drop',
      lowestVerifiedPriceVnd: 21_990_000,
    });
    const newCard = makeMatchItem({
      masterProductId: 'mp-new-card',
      slug: 'lenovo-yoga-new',
      lowestVerifiedPriceVnd: 20_490_000,
    });

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const chips = buildShoppingIntentSummary(criteria, locale);
      const matchPayload: ShoppingIntentMatchPayload = {
        locale,
        criteria,
        summaryChips: chips,
        totalCandidatesScanned: 16,
        count: 2,
        freshness: '2026-12-17T01:15:00.000Z',
        matches: [droppedCard, newCard],
      };
      const wsMessages = pickClientMessages(
        localeCatalogs[locale],
        'watchlist'
      );

      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: wsMessages },
            React.createElement(ShoppingIntentPanel, {
              locale,
              initialQuery: savedIntents[0]!.query,
              initialSavedIntents: savedIntents,
              initialCriteria: criteria,
              initialSummaryChips: chips,
              initialMatchResult: matchPayload,
              initialWatchedSlugs: [],
              initialActiveSavedIntentId: 'intent-p2-1',
              initialIntentDiffsById: {
                'intent-p2-1': {
                  newMatchesCount: 1,
                  newPriceDropsCount: 1,
                  newMatchProductIds: ['mp-new-card'],
                  priceDropsByProductId: { 'mp-drop': 2_000_000 },
                  nextPricesByProductId: {
                    'mp-drop': 21_990_000,
                    'mp-new-card': 20_490_000,
                  },
                },
                'intent-p2-2': {
                  newMatchesCount: 0,
                  newPriceDropsCount: 0,
                  newMatchProductIds: [],
                  priceDropsByProductId: {},
                  nextPricesByProductId: {},
                },
              },
            })
          )
        )
      );

      assert.ok(html.includes('data-testid="shopping-intent-check-all-btn"'));
      assert.ok(
        html.includes('data-testid="shopping-intent-toggle-alerts-btn"')
      );
      assert.ok(
        html.includes('data-testid="shopping-intent-new-matches-badge"')
      );
      assert.ok(
        html.includes('data-testid="shopping-intent-price-drops-badge"')
      );
      assert.ok(
        html.includes('data-testid="shopping-intent-no-new-deals-badge"')
      );
      assert.ok(
        html.includes('data-testid="shopping-intent-card-new-match-badge"')
      );
      assert.ok(
        html.includes('data-testid="shopping-intent-card-price-drop-badge"')
      );

      const buyerIdx = html.indexOf('class="rate-stars');
      const expertIdx = html.indexOf('class="rate-expert-stars');
      assert.ok(buyerIdx > 0 && expertIdx > buyerIdx);
      assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/);
      assert.doesNotMatch(html, /[\u2013\u2014]/);

      const checkingHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: wsMessages },
            React.createElement(ShoppingIntentPanel, {
              locale,
              initialSavedIntents: savedIntents,
              initialWatchedSlugs: [],
              initialIsBatchChecking: true,
              initialBatchCheckProgress: { checked: 5, total: 7 },
            })
          )
        )
      );
      assert.ok(checkingHtml.includes('(5/7)'));
      assert.ok(
        checkingHtml.includes('data-testid="shopping-intent-cancel-check-btn"')
      );
      assert.doesNotMatch(checkingHtml, /[\u2013\u2014]/);
    }

    // Static fetch & dash hygiene audit on ShoppingIntentPanel.tsx, shopping-intent-store.ts, and intent-check/route.ts
    const panelSrc = readFileSync(panelPath, 'utf8');
    const skipQuoted = (src: string, start: number, quote: string): number => {
      let idx = start + 1;
      while (idx < src.length) {
        const ch = src[idx];
        if (ch === '\\') {
          idx += 2;
          continue;
        }
        if (ch === quote) return idx + 1;
        idx += 1;
      }
      return src.length;
    };
    const collectPanelFetchArgs = (src: string): string[] => {
      const calls: string[] = [];
      let i = 0;
      while (i < src.length) {
        const ch = src[i];
        if (ch === '/' && src[i + 1] === '/') {
          const nl = src.indexOf('\n', i + 2);
          i = nl === -1 ? src.length : nl + 1;
          continue;
        }
        if (ch === '/' && src[i + 1] === '*') {
          const end = src.indexOf('*/', i + 2);
          i = end === -1 ? src.length : end + 2;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
          i = skipQuoted(src, i, ch);
          continue;
        }
        const callee = src.startsWith('doFetch(', i)
          ? 'doFetch'
          : src.startsWith('fetch(', i)
            ? 'fetch'
            : null;
        if (
          callee !== null &&
          (i === 0 || !/[A-Za-z0-9_$.]/.test(src[i - 1] ?? ''))
        ) {
          const openIdx = i + callee.length;
          let depth = 0;
          let j = openIdx;
          while (j < src.length) {
            const c = src[j];
            if (c === '/' && src[j + 1] === '/') {
              const nl = src.indexOf('\n', j + 2);
              j = nl === -1 ? src.length : nl + 1;
              continue;
            }
            if (c === '/' && src[j + 1] === '*') {
              const end = src.indexOf('*/', j + 2);
              j = end === -1 ? src.length : end + 2;
              continue;
            }
            if (c === "'" || c === '"' || c === '`') {
              j = skipQuoted(src, j, c);
              continue;
            }
            if (c === '(') depth += 1;
            else if (c === ')') {
              depth -= 1;
              if (depth === 0) {
                calls.push(src.slice(openIdx + 1, j));
                i = j + 1;
                break;
              }
            }
            j += 1;
          }
          if (depth !== 0) break;
          continue;
        }
        i += 1;
      }
      return calls;
    };

    const fetchArgs = collectPanelFetchArgs(panelSrc);
    assert.equal(
      fetchArgs.length,
      4,
      `Expected 4 fetch calls in ShoppingIntentPanel.tsx, found ${fetchArgs.length}`
    );
    for (const args of fetchArgs) {
      assert.match(
        args,
        /\bredirect\s*:\s*['"]error['"]/,
        'Every fetch call in ShoppingIntentPanel.tsx must pass redirect: "error"'
      );
    }

    for (const [label, filePath] of [
      ['ShoppingIntentPanel.tsx', panelPath],
      ['shopping-intent-store.ts', storePath],
      ['intent-check/route.ts', routePath],
    ] as const) {
      const src = readFileSync(filePath, 'utf8');
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em/en-dashes`
      );
      assert.doesNotMatch(
        src,
        /(?<![\w/.,-])\d+(?:[.,]\d+)?\s*\/\s*10(?:\.0)?(?![\w/])|\bout of 10\b|thang 10/i,
        `${label} must keep 5-star ratings only`
      );
    }
  });
});
