import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import {
  RateDataUnavailableError,
  resetRateClientForTests,
  setRateClientForTests,
} from '@/lib/rate-api';
import { createMarkdownNegotiationProof } from '@/lib/markdown-view';
import type { ComboCartOrchestrationResult } from '@/server/rate/combo-cart';
import * as markdownRoute from '../markdown/route';

Object.assign(globalThis, { AsyncLocalStorage });

const BASE_URL = 'https://rate.vn/api/v1/rate/markdown';
const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  const octet3 = Math.floor(ipSeq / 200) % 250;
  const octet4 = (ipSeq % 200) + 10;
  return `198.51.${187 + (octet3 % 40)}.${octet4}`;
}

function assertErrorInvariants(
  res: Response,
  expectedStatus: number,
  label: string
): void {
  assert.equal(res.status, expectedStatus, `${label}: unexpected status`);
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  assert.equal(
    res.headers.get('x-robots-tag'),
    'noindex',
    `${label}: expected X-Robots-Tag: noindex`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    res.headers.get('access-control-allow-methods'),
    'GET, OPTIONS',
    `${label}: expected Access-Control-Allow-Methods`
  );
}

function makeComboSuccessResult(
  degraded: boolean
): ComboCartOrchestrationResult {
  const trustBadge = {
    storeKey: 'id:merchant-1',
    merchantId: 'merchant-1',
    merchantName: 'CellphoneS Official',
    platform: 'cellphones',
    auditScope: 'merchant_wide' as const,
    cartOfferCount: 2,
    cartFakeDiscountCount: 0,
    pricingRiskScore: 5,
    verifiedSafe: true,
    badgeCode: 'verified_safe' as const,
    reasons: [
      'dosafe_low_risk' as const,
      'review_risk_clean' as const,
      'official_store' as const,
      'combined_trust_high' as const,
      'active_offers_present' as const,
      'no_active_fake_discounts' as const,
    ],
    failedReasons: [],
    signals: {
      dosafeRiskScore: 5,
      reviewRiskScore: 5,
      combinedTrustScore: 95,
      isOfficial: true,
      offerCount: 120,
      activeFakeDiscountCount: 0,
    },
  };
  const phoneAllocation = {
    itemSlug: 'wave187-phone',
    itemName: 'Wave187 Phone',
    display_name: 'Wave187 Phone',
    storeKey: 'id:merchant-1',
    merchantId: 'merchant-1',
    merchantName: 'CellphoneS Official',
    platform: 'cellphones',
    offerId: 'offer-phone-1',
    offerTitle: 'Wave187 Phone 128GB',
    offerUrl: 'https://cellphones.com.vn/wave187-phone',
    priceVnd: 20_000_000,
    isOfficial: true,
    trustScore: 95,
    riskScore: 5,
  };
  const budsAllocation = {
    itemSlug: 'wave187-buds',
    itemName: 'Wave187 Buds',
    display_name: 'Wave187 Buds',
    storeKey: 'id:merchant-1',
    merchantId: 'merchant-1',
    merchantName: 'CellphoneS Official',
    platform: 'cellphones',
    offerId: 'offer-buds-1',
    offerTitle: 'Wave187 Buds USB-C',
    offerUrl: 'https://cellphones.com.vn/wave187-buds',
    priceVnd: 5_000_000,
    isOfficial: true,
    trustScore: 95,
    riskScore: 5,
  };
  const plan = {
    kind: 'single_store' as const,
    distinctStoreCount: 1,
    itemsSubtotalVnd: 25_000_000,
    shippingVnd: 30_000,
    totalVnd: 25_030_000,
    allOfficial: true,
    avgTrustScore: 95,
    allocations: [phoneAllocation, budsAllocation],
    storeGroups: [
      {
        storeKey: 'id:merchant-1',
        merchantId: 'merchant-1',
        merchantName: 'CellphoneS Official',
        platform: 'cellphones',
        isOfficial: true,
        riskScore: 5,
        trustScore: 95,
        itemCount: 2,
        itemsSubtotalVnd: 25_000_000,
        shippingVnd: 30_000,
        storeTotalVnd: 25_030_000,
        items: [phoneAllocation, budsAllocation],
        trustBadge,
      },
    ],
  };

  return {
    ok: true,
    ...(degraded ? { degraded: true } : {}),
    masterUpdatedAtById: {
      'master-phone-1': '2026-12-27T00:00:00.000Z',
      'master-buds-1': '2026-12-27T00:00:00.000Z',
    },
    data: {
      query: {
        items: ['wave187-phone', 'wave187-buds'],
        officialOnly: false,
        minTrust: 80,
        maxStores: 3,
        shippingVnd: 30_000,
        locale: 'en',
      },
      items: [
        {
          requestedSlug: 'wave187-phone',
          resolvedSlug: 'wave187-phone',
          itemSlug: null,
          masterProductId: 'master-phone-1',
          name: 'Wave187 Phone',
          display_name: 'Wave187 Phone',
          brand: 'Apple',
          categorySlug: 'smartphones',
          productHref: '/smartphones/wave187-phone',
          sizeRequired: false,
          retiredVariant: false,
          found: true,
          offerCount: 1,
          dealRadar: null,
        },
        {
          requestedSlug: 'wave187-buds',
          resolvedSlug: 'wave187-buds',
          itemSlug: null,
          masterProductId: 'master-buds-1',
          name: 'Wave187 Buds',
          display_name: 'Wave187 Buds',
          brand: 'Apple',
          categorySlug: 'earbuds',
          productHref: '/earbuds/wave187-buds',
          sizeRequired: false,
          retiredVariant: false,
          found: true,
          offerCount: 1,
          dealRadar: null,
        },
      ],
      missingSlugs: [],
      singleStoreBest: plan,
      multiStoreOptimal: { ...plan, kind: 'multi_store' },
      savingsVsSingleStoreVnd: 0,
      savingsVsSingleStorePct: 0,
      cheapestPerItemSubtotalVnd: 25_000_000,
      uncoveredSlugs: [],
      merchantBadges: [trustBadge],
      diagnostics: {
        itemCount: 2,
        maxStores: 3,
        minTrust: 80,
        officialOnly: false,
        shippingVndPerOrder: 30_000,
        searchNodesVisited: 1,
        maxSearchNodes: 50_000,
        nodeCapReached: false,
        candidateCapPerItem: 14,
        candidateTrimmed: false,
        searchComplete: true,
        itemDiagnostics: [
          {
            slug: 'wave187-phone',
            name: 'Wave187 Phone',
            totalOffers: 1,
            inStockValidOffers: 1,
            baitExcludedCount: 0,
            qualifyingOfferCount: 1,
            candidateStoreCount: 1,
            covered: true,
          },
          {
            slug: 'wave187-buds',
            name: 'Wave187 Buds',
            totalOffers: 1,
            inStockValidOffers: 1,
            baitExcludedCount: 0,
            qualifyingOfferCount: 1,
            candidateStoreCount: 1,
            covered: true,
          },
        ],
      },
    },
  };
}

interface MarkdownRouteStubs {
  comboCart?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedMarkdownRoute(
  stubs: MarkdownRouteStubs,
  fn: (route: typeof markdownRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../markdown/route');
  const realComboCart = require('@/server/rate/combo-cart') as Record<
    string,
    unknown
  >;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const previousEntry = require.cache[routePath];
  delete require.cache[routePath];

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (req === '@/server/rate/combo-cart' && stubs.comboCart) {
      return { ...realComboCart, ...stubs.comboCart };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof markdownRoute;
    await fn(isolated);
  } finally {
    modInternals._load = origLoad;
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

async function withPollutedObjectProto(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<void>
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = Object.keys(entries);
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
    Object.defineProperty(proto, key, entries[key]!);
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(proto, key, prev);
      } else {
        delete proto[key];
      }
    }
  }
}

afterEach(() => {
  setRateClientForTests(null);
  resetRateClientForTests();
});

describe('Wave 187: GET /api/v1/rate/markdown control-char query guards and combo-cart CDN rate-limit headers (DOS/Rate#5884)', () => {
  it('preserves exact Next.js App Router export surface (GET and OPTIONS only)', () => {
    assert.deepEqual(Object.keys(markdownRoute).sort(), ['GET', 'OPTIONS']);
    assert.equal(typeof markdownRoute.GET, 'function');
    assert.equal(typeof markdownRoute.OPTIONS, 'function');
  });

  describe('1. Control-character rejection in copyBoundedSearchParams before rate limiting', () => {
    it('fails fast with 400 INVALID_QUERY (no-store, nosniff, null-proto) on percent-encoded control chars and raw control chars in nextUrl.searchParams without consuming rate-limit budget', async () => {
      const capturedBodies: unknown[] = [];
      const capturedInits: Array<ResponseInit | undefined> = [];
      let comboOptimizerCalled = false;

      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          capturedInits.push(init);
          return NextResponse.json(body, init);
        }
      }

      const sharedIp = nextIp();
      const mkHeaders = () => new Headers({ 'x-forwarded-for': sharedIp });

      const controlCharRequests: Array<[string, NextRequest | Request]> = [
        [
          'percent-encoded NUL (%00) in locale value via NextRequest',
          new NextRequest(`${BASE_URL}?path=/compare&locale=en%00`, {
            headers: mkHeaders(),
          }),
        ],
        [
          'percent-encoded LF (%0A) in cat value via NextRequest',
          new NextRequest(`${BASE_URL}?path=/deals&cat=smartphones%0A`, {
            headers: mkHeaders(),
          }),
        ],
        [
          'percent-encoded CRLF (%0D%0A) in platform value via NextRequest',
          new NextRequest(`${BASE_URL}?path=/deals&platform=shopee%0D%0A`, {
            headers: mkHeaders(),
          }),
        ],
        [
          'percent-encoded DEL (%7F) in query value via NextRequest',
          new NextRequest(`${BASE_URL}?path=/compare&pad=abc%7F`, {
            headers: mkHeaders(),
          }),
        ],
        [
          'percent-encoded TAB (%09) in path value via NextRequest',
          new NextRequest(`${BASE_URL}?path=/compare%09&locale=en`, {
            headers: mkHeaders(),
          }),
        ],
        [
          'percent-encoded US (%1F) in query value via standard Request',
          new Request(`${BASE_URL}?path=/compare&pad=%1F`, {
            headers: mkHeaders(),
          }),
        ],
        [
          'percent-encoded C1 control (%C2%80) in query value via NextRequest',
          new NextRequest(`${BASE_URL}?path=/compare&pad=%C2%80`, {
            headers: mkHeaders(),
          }),
        ],
        [
          'percent-encoded NUL (%00) in query key via NextRequest',
          new NextRequest(`${BASE_URL}?path=/compare&k%00=1`, {
            headers: mkHeaders(),
          }),
        ],
        [
          'percent-encoded LF (%0A) in query key via standard Request',
          new Request(`${BASE_URL}?path=/compare&k%0A=1`, {
            headers: mkHeaders(),
          }),
        ],
        [
          'percent-encoded DEL (%7F) in unsafe __proto__ value',
          new NextRequest(`${BASE_URL}?path=/compare&__proto__=x%7F`, {
            headers: mkHeaders(),
          }),
        ],
        [
          'percent-encoded NUL (%00) in empty-key query value',
          new NextRequest(`${BASE_URL}?path=/compare&=%00`, {
            headers: mkHeaders(),
          }),
        ],
        [
          'percent-encoded NUL (%00) in /combo-cart items query',
          new NextRequest(
            `${BASE_URL}?path=/combo-cart&items=wave187-phone,wave187-buds%00`,
            { headers: mkHeaders() }
          ),
        ],
        [
          'raw NUL in nextUrl.searchParams value with clean href/url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?path=/compare`,
              searchParams: new URLSearchParams([
                ['path', '/compare'],
                ['locale', 'en\u0000'],
              ]),
            },
            url: `${BASE_URL}?path=/compare`,
          } as unknown as NextRequest,
        ],
        [
          'raw LF in nextUrl.searchParams key with clean href/url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?path=/compare`,
              searchParams: new URLSearchParams([
                ['path', '/compare'],
                ['bad\nkey', '1'],
              ]),
            },
            url: `${BASE_URL}?path=/compare`,
          } as unknown as NextRequest,
        ],
        [
          'raw DEL (\\u007f) in custom nextUrl.searchParams entries',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?path=/compare`,
              searchParams: {
                entries: () => [
                  ['path', '/compare'],
                  ['locale', 'en\u007f'],
                ],
              },
            },
            url: `${BASE_URL}?path=/compare`,
          } as unknown as NextRequest,
        ],
        [
          'percent-encoded control char in nextUrl.href with clean searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?path=/compare&pad=%0A`,
              searchParams: new URLSearchParams('path=/compare'),
            },
            url: `${BASE_URL}?path=/compare`,
          } as unknown as NextRequest,
        ],
        [
          'percent-encoded control char in request.url with clean nextUrl',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?path=/compare`,
              searchParams: new URLSearchParams('path=/compare'),
            },
            url: `${BASE_URL}?path=/compare&pad=%7F`,
          } as unknown as NextRequest,
        ],
      ];

      await withStubbedMarkdownRoute(
        {
          comboCart: {
            executeComboCartOptimization: async () => {
              comboOptimizerCalled = true;
              return makeComboSuccessResult(false);
            },
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          // Run > 120 rejected requests from the same IP to prove neither the 120/min
          // direct limiter nor the 60/min combo-cart limiter is charged.
          for (let i = 0; i < 125; i += 1) {
            const [label, req] =
              controlCharRequests[i % controlCharRequests.length]!;
            const res = await route.GET(req);
            assertErrorInvariants(res, 400, `${label} (run ${i})`);
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            assert.equal(Object.getPrototypeOf(capturedInits.at(-1)), null);
            assert.equal(
              Object.getPrototypeOf(capturedInits.at(-1)?.headers),
              null
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              code: 'INVALID_QUERY',
              error: 'Invalid request query',
            });
          }

          assert.equal(
            comboOptimizerCalled,
            false,
            'downstream combo optimizer must never run on control-char query rejection'
          );

          // Same IP still has full direct + combo-cart quota untouched
          const validDirectRes = await route.GET(
            new NextRequest(`${BASE_URL}?path=/compare&locale=en&note=%C3%A9`, {
              headers: mkHeaders(),
            })
          );
          assert.equal(validDirectRes.status, 200);
          assert.equal(
            validDirectRes.headers.get('x-content-type-options'),
            'nosniff'
          );

          // First valid combo-cart request (invalid items -> 400 with per-caller headers)
          // proves combo-cart remaining quota is 59/60 (untouched by earlier 125 rejected calls).
          const firstComboRes = await route.GET(
            new NextRequest(
              `${BASE_URL}?path=/combo-cart&items=single-slug&locale=en`,
              { headers: mkHeaders() }
            )
          );
          assertErrorInvariants(firstComboRes, 400, 'first combo 400');
          assert.equal(firstComboRes.headers.get('ratelimit-limit'), '60');
          assert.equal(firstComboRes.headers.get('ratelimit-remaining'), '59');
          assert.equal(
            firstComboRes.headers.get('ratelimit-policy'),
            '60;w=60'
          );
        }
      );
    });
  });

  describe('2. Combo-cart CDN rate-limit header hygiene (healthy 200 vs degraded 200 / 400 / 429 / 503 / 500)', () => {
    it('emits ONLY RateLimit-Policy: 60;w=60 (zero RateLimit-Limit/Remaining/Reset) on healthy cacheable /combo-cart 200 while still enforcing 60/min quota', async () => {
      const capturedRawInits: Array<ResponseInit | undefined> = [];
      class CapturingNextResponse extends NextResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          capturedRawInits.push(init);
          super(body, init);
        }
      }

      const clientIp = nextIp();
      const origNow = Date.now;
      const pinnedNow = origNow();
      Date.now = () => pinnedNow;

      try {
        await withStubbedMarkdownRoute(
          {
            comboCart: {
              executeComboCartOptimization: async () =>
                makeComboSuccessResult(false),
            },
            nextServer: { NextResponse: CapturingNextResponse },
          },
          async (route) => {
            const forgedProof = createMarkdownNegotiationProof(
              '/combo-cart',
              'en',
              false
            );

            // First two healthy requests must emit identical CDN-safe headers
            for (let call = 1; call <= 2; call += 1) {
              const res = await route.GET(
                new NextRequest(
                  `${BASE_URL}?path=/combo-cart&items=wave187-phone,wave187-buds&locale=en`,
                  {
                    headers: {
                      'x-forwarded-for': clientIp,
                      'x-rate-markdown-negotiated': forgedProof,
                    },
                  }
                )
              );
              assert.equal(res.status, 200, `healthy combo call ${call}`);
              assert.equal(
                res.headers.get('content-type'),
                'text/markdown; charset=utf-8'
              );
              assert.equal(
                res.headers.get('cache-control'),
                'public, s-maxage=60, stale-while-revalidate=300'
              );
              assert.equal(
                res.headers.get('x-content-type-options'),
                'nosniff'
              );
              assert.equal(res.headers.get('x-robots-tag'), 'noindex');
              assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
              assert.equal(
                res.headers.get('ratelimit-limit'),
                null,
                'healthy cacheable /combo-cart 200 must not emit RateLimit-Limit'
              );
              assert.equal(
                res.headers.get('ratelimit-remaining'),
                null,
                'healthy cacheable /combo-cart 200 must not emit RateLimit-Remaining'
              );
              assert.equal(
                res.headers.get('ratelimit-reset'),
                null,
                'healthy cacheable /combo-cart 200 must not emit RateLimit-Reset'
              );

              const init = capturedRawInits.at(-1);
              assert.ok(init);
              assert.equal(Object.getPrototypeOf(init), null);
              assert.equal(Object.getPrototypeOf(init.headers), null);

              const md = await res.text();
              assert.ok(md.includes('# Rate - Multi-Platform Combo Cart Plan'));
              assert.equal(EM_EN_DASH_RE.test(md), false);
              assert.equal(TEN_POINT_RE.test(md), false);
              assert.equal(HAS_LONE_SURROGATE_RE.test(md), false);
            }

            // Call #3 (400 no-store) proves the 2 healthy calls consumed quota (57 remaining)
            const checkQuotaRes = await route.GET(
              new NextRequest(
                `${BASE_URL}?path=/combo-cart&items=only-one&locale=en`,
                { headers: { 'x-forwarded-for': clientIp } }
              )
            );
            assertErrorInvariants(checkQuotaRes, 400, 'combo 400 quota check');
            assert.equal(
              checkQuotaRes.headers.get('ratelimit-policy'),
              '60;w=60'
            );
            assert.equal(checkQuotaRes.headers.get('ratelimit-limit'), '60');
            assert.equal(
              checkQuotaRes.headers.get('ratelimit-remaining'),
              '57'
            );
            assert.ok(
              Number(checkQuotaRes.headers.get('ratelimit-reset')) >= 1
            );

            // Exhaust remaining 57 requests -> request #61 returns 429 with full per-caller headers
            for (let i = 0; i < 57; i += 1) {
              const r = await route.GET(
                new NextRequest(
                  `${BASE_URL}?path=/combo-cart&items=wave187-phone,wave187-buds&locale=en`,
                  { headers: { 'x-forwarded-for': clientIp } }
                )
              );
              assert.equal(r.status, 200);
              assert.equal(r.headers.get('ratelimit-policy'), '60;w=60');
              assert.equal(r.headers.get('ratelimit-limit'), null);
              assert.equal(r.headers.get('ratelimit-remaining'), null);
              assert.equal(r.headers.get('ratelimit-reset'), null);
            }

            const res429 = await route.GET(
              new NextRequest(
                `${BASE_URL}?path=/combo-cart&items=wave187-phone,wave187-buds&locale=en`,
                { headers: { 'x-forwarded-for': clientIp } }
              )
            );
            assertErrorInvariants(res429, 429, 'combo 429 after 60 healthy');
            assert.equal(res429.headers.get('ratelimit-policy'), '60;w=60');
            assert.equal(res429.headers.get('ratelimit-limit'), '60');
            assert.equal(res429.headers.get('ratelimit-remaining'), '0');
            assert.ok(Number(res429.headers.get('ratelimit-reset')) >= 1);
            assert.ok(Number(res429.headers.get('retry-after')) >= 1);
            assert.deepEqual(await res429.json(), {
              ok: false,
              code: 'RATE_LIMIT_EXCEEDED',
              error:
                'Too many combo-cart optimization requests. Please retry shortly.',
            });
          }
        );
      } finally {
        Date.now = origNow;
      }
    });

    it('preserves full per-caller comboRateLimitHeaders on non-cacheable no-store responses (degraded 200, 400 optimizer failure, 503, 500)', async () => {
      const clientIp = nextIp();
      const origNow = Date.now;
      const pinnedNow = origNow();
      Date.now = () => pinnedNow;

      let mode: 'degraded' | 'opt_error' | 'outage_503' | 'crash_500' =
        'degraded';

      try {
        await withStubbedMarkdownRoute(
          {
            comboCart: {
              executeComboCartOptimization: async () => {
                if (mode === 'degraded') {
                  return makeComboSuccessResult(true);
                }
                if (mode === 'opt_error') {
                  return {
                    ok: false,
                    code: 'INVALID_QUERY',
                    error: 'Requested items are unavailable',
                  };
                }
                if (mode === 'outage_503') {
                  throw new RateDataUnavailableError('combo-cart', {
                    message: 'PGRST002 schema cache unavailable',
                  });
                }
                throw new Error('Unexpected combo optimizer crash');
              },
            },
          },
          async (route) => {
            const url = `${BASE_URL}?path=/combo-cart&items=wave187-phone,wave187-buds&locale=en`;

            // 1. Degraded 200 (no-store) -> keeps full per-caller headers
            mode = 'degraded';
            const resDegraded = await route.GET(
              new NextRequest(url, { headers: { 'x-forwarded-for': clientIp } })
            );
            assert.equal(resDegraded.status, 200);
            assert.equal(resDegraded.headers.get('cache-control'), 'no-store');
            assert.equal(
              resDegraded.headers.get('x-content-type-options'),
              'nosniff'
            );
            assert.equal(
              resDegraded.headers.get('ratelimit-policy'),
              '60;w=60'
            );
            assert.equal(resDegraded.headers.get('ratelimit-limit'), '60');
            assert.equal(resDegraded.headers.get('ratelimit-remaining'), '59');
            assert.ok(Number(resDegraded.headers.get('ratelimit-reset')) >= 1);

            // 2. Optimizer 400 (no-store) -> keeps full per-caller headers
            mode = 'opt_error';
            const resOpt400 = await route.GET(
              new NextRequest(url, { headers: { 'x-forwarded-for': clientIp } })
            );
            assertErrorInvariants(resOpt400, 400, 'combo optimizer 400');
            assert.equal(resOpt400.headers.get('ratelimit-policy'), '60;w=60');
            assert.equal(resOpt400.headers.get('ratelimit-limit'), '60');
            assert.equal(resOpt400.headers.get('ratelimit-remaining'), '58');
            assert.ok(Number(resOpt400.headers.get('ratelimit-reset')) >= 1);

            // 3. Upstream outage 503 (no-store) -> keeps full per-caller headers
            mode = 'outage_503';
            const res503 = await route.GET(
              new NextRequest(url, { headers: { 'x-forwarded-for': clientIp } })
            );
            assertErrorInvariants(res503, 503, 'combo outage 503');
            assert.equal(res503.headers.get('ratelimit-policy'), '60;w=60');
            assert.equal(res503.headers.get('ratelimit-limit'), '60');
            assert.equal(res503.headers.get('ratelimit-remaining'), '57');
            assert.ok(Number(res503.headers.get('ratelimit-reset')) >= 1);
            assert.deepEqual(await res503.json(), {
              ok: false,
              code: 'SERVICE_UNAVAILABLE',
              error: 'Markdown view is temporarily unavailable',
            });

            // 4. Unexpected 500 (no-store) -> keeps full per-caller headers
            mode = 'crash_500';
            const res500 = await route.GET(
              new NextRequest(url, { headers: { 'x-forwarded-for': clientIp } })
            );
            assertErrorInvariants(res500, 500, 'combo unexpected 500');
            assert.equal(res500.headers.get('ratelimit-policy'), '60;w=60');
            assert.equal(res500.headers.get('ratelimit-limit'), '60');
            assert.equal(res500.headers.get('ratelimit-remaining'), '56');
            assert.ok(Number(res500.headers.get('ratelimit-reset')) >= 1);
            assert.deepEqual(await res500.json(), {
              ok: false,
              code: 'INTERNAL_ERROR',
              error: 'Failed to render Markdown view',
            });
          }
        );
      } finally {
        Date.now = origNow;
      }
    });

    it('isolates healthy /combo-cart policy headers and non-combo routes from Object.prototype pollution', async () => {
      await withStubbedMarkdownRoute(
        {
          comboCart: {
            executeComboCartOptimization: async () =>
              makeComboSuccessResult(false),
          },
        },
        async (route) => {
          await withPollutedObjectProto(
            {
              omitQuotaRateLimitHeaders: {
                value: true,
                writable: true,
                enumerable: true,
                configurable: true,
              },
              degraded: {
                value: true,
                writable: true,
                enumerable: true,
                configurable: true,
              },
              'RateLimit-Limit': {
                value: '999',
                writable: true,
                enumerable: true,
                configurable: true,
              },
              'RateLimit-Remaining': {
                value: '999',
                writable: true,
                enumerable: true,
                configurable: true,
              },
              'RateLimit-Reset': {
                value: '999',
                writable: true,
                enumerable: true,
                configurable: true,
              },
            },
            async () => {
              // Healthy /combo-cart?items=... still emits ONLY RateLimit-Policy: 60;w=60 and public cache
              const comboRes = await route.GET(
                new NextRequest(
                  `${BASE_URL}?path=/combo-cart&items=wave187-phone,wave187-buds&locale=en`,
                  { headers: { 'x-forwarded-for': nextIp() } }
                )
              );
              assert.equal(comboRes.status, 200);
              assert.equal(
                comboRes.headers.get('cache-control'),
                'public, s-maxage=60, stale-while-revalidate=300'
              );
              assert.equal(comboRes.headers.get('ratelimit-policy'), '60;w=60');
              assert.equal(comboRes.headers.get('ratelimit-limit'), null);
              assert.equal(comboRes.headers.get('ratelimit-remaining'), null);
              assert.equal(comboRes.headers.get('ratelimit-reset'), null);

              // Non-combo routes are NOT affected by polluted Object.prototype.omitQuotaRateLimitHeaders
              const compareRes = await route.GET(
                new NextRequest(`${BASE_URL}?path=/compare&locale=en`, {
                  headers: { 'x-forwarded-for': nextIp() },
                })
              );
              assert.equal(compareRes.status, 200);
              assert.equal(
                compareRes.headers.get('ratelimit-policy'),
                '120;w=60'
              );
              assert.equal(compareRes.headers.get('ratelimit-limit'), '120');
            }
          );
        }
      );
    });
  });
});
