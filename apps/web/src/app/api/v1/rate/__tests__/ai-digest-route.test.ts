import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import type {
  CrossPlatformDealRadarResponse,
  CrossPlatformDealRadarWithStatusResult,
} from '@/server/rate/deals';
import * as realApiHandler from '@/server/rate/api-handler';
import { PUBLIC_API_MARKDOWN_EXPOSE_HEADERS } from '@/server/rate/api-handler';
import type * as AiDigestRouteModule from '../ai-digest/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/ai-digest';
const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+(?:điểm\s+)?10/i;

const MOCK_RADAR: CrossPlatformDealRadarResponse = {
  generatedAt: '2026-12-28T02:00:00.000Z',
  categoryFilter: 'all',
  platformFilter: 'all',
  totalClustersAnalyzed: 24,
  totalOffersAnalyzed: 96,
  totalMerchantsAnalyzed: 9,
  genuineDeals: [
    {
      id: 'g-1',
      verdict: 'genuine_all_time_low',
      verdictBadgeVi: 'Gia tot',
      productSlug: 'iphone-16-256gb',
      productName: 'iPhone 16 \u2014 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      productHref: '/smartphones/iphone-16-256gb',
      imageUrl: null,
      platform: 'cellphones',
      merchantId: 'm-1',
      merchantName: 'CellphoneS',
      isOfficialMall: true,
      merchantRiskScore: 10,
      offerUrl: 'https://cellphones.com.vn/iphone-16-256gb',
      currency: 'VND',
      priceCurrent: 19_500_000,
      priceOriginal: 22_990_000,
      marketMedianPrice: 22_000_000,
      marketMinPrice: 19_500_000,
      marketMaxPrice: 23_000_000,
      savingsVsMedianVnd: 2_500_000,
      savingsVsMedianPct: 11.4,
      marketOfferCount: 4,
      claimedDiscountPct: 15.2,
      fakeMarkupPct: 0,
      jreviewsScore10: 8.4,
      ratingSource: 'expert',
      explanationVi: 'Deal',
      observed_at: '2026-12-28T01:55:00.000Z',
    },
  ],
  fakeSaleTraps: [
    {
      id: 'f-1',
      verdict: 'inflated_fake_sale',
      verdictBadgeVi: 'Gia ao',
      productSlug: 'airpods-pro-2',
      productName: 'AirPods Pro 2',
      brand: 'Apple',
      categorySlug: 'earbuds',
      productHref: '/earbuds/airpods-pro-2',
      imageUrl: null,
      platform: 'shopee',
      merchantId: 'm-2',
      merchantName: 'Trap Shop',
      isOfficialMall: false,
      merchantRiskScore: 72,
      offerUrl: 'https://shopee.vn/airpods-pro-2',
      currency: 'VND',
      priceCurrent: 7_200_000,
      priceOriginal: 9_900_000,
      marketMedianPrice: 5_800_000,
      marketMinPrice: 5_500_000,
      marketMaxPrice: 7_200_000,
      savingsVsMedianVnd: -1_400_000,
      savingsVsMedianPct: -24.1,
      marketOfferCount: 3,
      claimedDiscountPct: 27.3,
      fakeMarkupPct: 24.1,
      jreviewsScore10: 8.8,
      ratingSource: 'buyer',
      explanationVi: 'Trap',
      observed_at: '2026-12-28T01:50:00.000Z',
    },
  ],
  priceSpreadLeaders: [
    {
      id: 's-1',
      productSlug: 'iphone-16-256gb',
      productName: 'iPhone 16 \u2014 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      productHref: '/smartphones/iphone-16-256gb',
      imageUrl: null,
      currency: 'VND',
      platformCount: 3,
      offerCount: 4,
      minPrice: 19_500_000,
      maxPrice: 23_000_000,
      medianPrice: 22_000_000,
      spreadVnd: 3_500_000,
      spreadPct: 17.9,
      cheapestPlatform: 'cellphones',
      cheapestMerchantName: 'CellphoneS',
      cheapestOfferUrl: 'https://cellphones.com.vn/iphone-16-256gb',
      priciestPlatform: 'fptshop',
      priciestMerchantName: 'FPT Shop',
      explanationVi: 'Spread',
      observed_at: '2026-12-28T01:55:00.000Z',
    },
  ],
};

const HEALTHY_RESULT: CrossPlatformDealRadarWithStatusResult = {
  radar: MOCK_RADAR,
  categoryMapDegraded: false,
  itemLinksDegraded: false,
  degraded: false,
};

async function withStubbedRoute(
  radarStub: (options?: {
    categorySlug?: string;
    platform?: string;
    limit?: number;
  }) => Promise<CrossPlatformDealRadarWithStatusResult>,
  fn: (route: typeof AiDigestRouteModule) => Promise<void>,
  apiHandlerOverrides?: Partial<typeof realApiHandler>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const routePath = require.resolve('../ai-digest/route');
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];

  modInternals._load = function patchedLoad(
    req: string,
    parent: NodeModule | null,
    isMain: boolean
  ): unknown {
    if (req === '@/server/rate/deals') {
      return {
        getCrossPlatformDealRadarWithStatus: radarStub,
      };
    }
    if (apiHandlerOverrides && req === '@/server/rate/api-handler') {
      return {
        ...realApiHandler,
        ...apiHandlerOverrides,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof AiDigestRouteModule;
    await fn(isolated);
  } finally {
    modInternals._load = origLoad;
    if (prevEntry) {
      require.cache[routePath] = prevEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

describe('GET /api/v1/rate/ai-digest route + proxy + OpenAPI parity (DOS/Rate#5967)', () => {
  it('answers OPTIONS 204 with CORS, Content-Signal, markdown expose headers, nosniff, and RateLimit-Policy headers', async () => {
    await withStubbedRoute(
      async () => HEALTHY_RESULT,
      async (route) => {
        const res = await route.OPTIONS();
        assert.equal(res.status, 204);
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        assert.equal(
          res.headers.get('access-control-expose-headers'),
          PUBLIC_API_MARKDOWN_EXPOSE_HEADERS
        );
        assert.equal(
          res.headers.get('content-signal'),
          'ai-train=yes, search=yes, ai-input=yes'
        );
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('ratelimit-limit'), '60');
        assert.equal(res.headers.get('ratelimit-remaining'), '60');
        assert.equal(res.headers.get('ratelimit-reset'), '60');
        assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
      }
    );
  });

  it('answers 200 JSON by default with freshness, CORS, static policy rate-limit, and cache headers', async () => {
    let seenOpts:
      { categorySlug?: string; platform?: string; limit?: number } | undefined;
    await withStubbedRoute(
      async (opts) => {
        seenOpts = opts;
        return HEALTHY_RESULT;
      },
      async (route) => {
        const req = new NextRequest(
          `${BASE_URL}?category=smartphones&limit=5&locale=en`,
          {
            headers: { 'x-forwarded-for': '203.0.113.50' },
          }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        assert.equal(
          res.headers.get('access-control-expose-headers'),
          PUBLIC_API_MARKDOWN_EXPOSE_HEADERS
        );
        assert.equal(
          res.headers.get('content-signal'),
          'ai-train=yes, search=yes, ai-input=yes'
        );
        assert.equal(res.headers.get('vary'), 'Accept');
        assert.equal(res.headers.get('x-robots-tag'), null);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=300, stale-while-revalidate=600'
        );
        // Cacheable responses MUST emit static policy headers, never per-client counters.
        assert.equal(res.headers.get('ratelimit-limit'), '60');
        assert.equal(res.headers.get('ratelimit-remaining'), '60');
        assert.equal(res.headers.get('ratelimit-reset'), '60');
        assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
        assert.ok(res.headers.get('x-rate-data-freshness'));
        assert.deepEqual(seenOpts, {
          categorySlug: 'smartphones',
          platform: 'all',
          limit: 5,
          officialOnly: false,
          minTrust: 0,
        });

        const text = await res.text();
        assert.equal(EM_EN_DASH_RE.test(text), false);
        assert.equal(TEN_POINT_RE.test(text), false);
        assert.equal(text.includes('genuine_all_time_low'), false);
        const body = JSON.parse(text) as {
          ok: boolean;
          data: {
            ratingScale: string;
            comparisonScope: string;
            canonicalUrl: string;
            genuineDeals: Array<{
              verdict: string;
              comparisonScope: string;
              ratingSource: string;
              expertRatingStars5: number | null;
              expertRatingStarsText: string | null;
            }>;
            fakeSaleTraps: Array<{
              ratingSource: string;
              ratingStars5: number | null;
              expertRatingStars5: number | null;
            }>;
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.ratingScale, '5-star');
        assert.equal(body.data.comparisonScope, 'current_market_offers');
        assert.equal(
          body.data.canonicalUrl,
          'https://rate.vn/deals?cat=smartphones'
        );
        assert.equal(
          body.data.genuineDeals[0]?.verdict,
          'lowest_current_price'
        );
        assert.equal(
          body.data.genuineDeals[0]?.comparisonScope,
          'current_market_offers'
        );
        assert.equal(body.data.genuineDeals[0]?.ratingSource, 'expert');
        assert.equal(body.data.genuineDeals[0]?.expertRatingStars5, 4.2);
        assert.equal(body.data.genuineDeals[0]?.expertRatingStarsText, '★ 4.2');
        assert.equal(body.data.fakeSaleTraps[0]?.ratingSource, 'buyer');
        assert.equal(body.data.fakeSaleTraps[0]?.ratingStars5, 4.4);
        assert.equal(body.data.fakeSaleTraps[0]?.expertRatingStars5, null);

        // Second request from same IP still returns static policy counters when cacheable
        const res2 = await route.GET(
          new NextRequest(`${BASE_URL}?locale=en`, {
            headers: { 'x-forwarded-for': '203.0.113.50' },
          })
        );
        assert.equal(res2.status, 200);
        assert.equal(res2.headers.get('vary'), 'Accept');
        assert.equal(res2.headers.get('ratelimit-remaining'), '60');
        assert.equal(res2.headers.get('ratelimit-reset'), '60');
      }
    );
  });

  it('answers 200 Markdown when format=markdown', async () => {
    await withStubbedRoute(
      async () => HEALTHY_RESULT,
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?format=markdown&locale=en`, {
            headers: { 'x-forwarded-for': '203.0.113.51' },
          })
        );
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type') ?? '', /^text\/markdown/i);
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=300, stale-while-revalidate=600'
        );
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(
          res.headers.get('content-signal'),
          'ai-train=yes, search=yes, ai-input=yes'
        );
        assert.equal(res.headers.get('vary'), 'Accept');
        assert.equal(
          res.headers.get('access-control-expose-headers'),
          'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness, Content-Signal, X-Markdown-Tokens'
        );
        assert.equal(res.headers.get('x-robots-tag'), 'noindex');
        assert.ok(res.headers.get('x-rate-data-freshness'));

        const md = await res.text();
        assert.equal(
          res.headers.get('x-markdown-tokens'),
          String(Math.max(1, Math.ceil(md.length / 4)))
        );
        assert.match(md, /^# Rate AI Deal Digest/m);
        assert.match(md, /https:\/\/rate\.vn\/smartphones\/iphone-16-256gb/);
        assert.match(md, /★ 4\.2/);
        assert.equal(EM_EN_DASH_RE.test(md), false);
        assert.equal(TEN_POINT_RE.test(md), false);
      }
    );
  });

  it('answers 200 JSON shorts pack when format=shorts in vi and en (DOS/Rate#7121)', async () => {
    await withStubbedRoute(
      async () => HEALTHY_RESULT,
      async (route) => {
        for (const locale of ['vi', 'en'] as const) {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?format=shorts&locale=${locale}`, {
              headers: {
                accept: 'text/markdown',
                'x-forwarded-for': '203.0.113.80',
              },
            })
          );
          assert.equal(res.status, 200);
          assert.match(
            res.headers.get('content-type') ?? '',
            /^application\/json;\s*charset=utf-8$/i
          );
          assert.equal(
            res.headers.get('cache-control'),
            'public, s-maxage=300, stale-while-revalidate=600'
          );
          assert.equal(res.headers.get('vary'), 'Accept');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
          assert.equal(res.headers.get('ratelimit-limit'), '60');
          assert.equal(res.headers.get('ratelimit-remaining'), '60');
          assert.equal(res.headers.get('x-markdown-tokens'), null);
          assert.ok(res.headers.get('x-rate-data-freshness'));

          const text = await res.text();
          assert.equal(EM_EN_DASH_RE.test(text), false);
          assert.equal(TEN_POINT_RE.test(text), false);

          const body = JSON.parse(text) as {
            schemaVersion: string;
            format: string;
            locale: string;
            generatedAt: string | null;
            ratingScale: string;
            scripts: Array<{
              id: string;
              verdictType: string;
              durationSec: number;
              title: string;
              hook: string;
              beats: Array<{ timeRange: string; text: string }>;
              cta: string;
              hashtags: string[];
              productSlug: string;
              canonicalUrl: string;
              observedAt: string | null;
            }>;
          };
          assert.equal(body.schemaVersion, '1.0');
          assert.equal(body.format, 'shorts');
          assert.equal(body.locale, locale);
          assert.equal(body.generatedAt, '2026-12-28T02:00:00.000Z');
          assert.equal(body.ratingScale, '5-star');
          assert.equal(body.scripts.length, 3);
          assert.deepEqual(
            body.scripts.map((s) => s.verdictType),
            ['fake_sale_alert', 'real_deal', 'price_check']
          );
          for (const script of body.scripts) {
            assert.ok(script.durationSec >= 30 && script.durationSec <= 45);
            assert.ok(script.beats.length >= 3 && script.beats.length <= 4);
            assert.ok(script.canonicalUrl.startsWith('https://rate.vn/'));
            assert.equal(/rate\.vn/i.test(script.hook), false);
            assert.equal(/rate\.vn/i.test(script.cta), false);
          }
        }
      }
    );
  });

  it('negotiates 200 Markdown via Accept: text/markdown when format query param is omitted (DOS/Rate#7005)', async () => {
    await withStubbedRoute(
      async () => HEALTHY_RESULT,
      async (route) => {
        for (const acceptHeader of [
          'text/markdown',
          'text/markdown;q=0.9, application/json;q=0.5',
          'text/markdown;q=0.1, application/json;q=0',
          'text/markdown;q=0.2, application/json;q=0.5, text/markdown;q=0.8',
        ]) {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?locale=en`, {
              headers: {
                accept: acceptHeader,
                'x-forwarded-for': '203.0.113.70',
              },
            })
          );
          assert.equal(res.status, 200, `Expected 200 for ${acceptHeader}`);
          assert.match(
            res.headers.get('content-type') ?? '',
            /^text\/markdown/i
          );
          assert.equal(res.headers.get('vary'), 'Accept');
          assert.equal(
            res.headers.get('content-signal'),
            'ai-train=yes, search=yes, ai-input=yes'
          );
          assert.equal(
            res.headers.get('access-control-expose-headers'),
            PUBLIC_API_MARKDOWN_EXPOSE_HEADERS
          );
          assert.equal(res.headers.get('x-robots-tag'), 'noindex');
          const md = await res.text();
          assert.equal(
            res.headers.get('x-markdown-tokens'),
            String(Math.max(1, Math.ceil(md.length / 4)))
          );
          assert.match(md, /^# Rate AI Deal Digest/m);
          assert.equal(EM_EN_DASH_RE.test(md), false);
        }

        for (const acceptHeader of [
          'application/json, text/markdown;q=0.1',
          'application/json, text/markdown',
          'text/markdown;q=0.5, application/json;q=0.9',
          'text/markdown;q=0.5, text/html;q=0.9',
          'text/markdown;q=0',
          '*/*',
        ]) {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?locale=en`, {
              headers: {
                accept: acceptHeader,
                'x-forwarded-for': '203.0.113.71',
              },
            })
          );
          assert.equal(res.status, 200, `Expected 200 for ${acceptHeader}`);
          assert.match(
            res.headers.get('content-type') ?? '',
            /application\/json/i
          );
          assert.equal(res.headers.get('vary'), 'Accept');
          assert.equal(res.headers.get('x-markdown-tokens'), null);
          const body = (await res.json()) as { ok: boolean };
          assert.equal(body.ok, true);
        }
      }
    );
  });

  it('keeps explicit format query parameter authoritative over Accept header and preserves 400 validation (DOS/Rate#7005)', async () => {
    await withStubbedRoute(
      async () => HEALTHY_RESULT,
      async (route) => {
        const jsonRes = await route.GET(
          new NextRequest(`${BASE_URL}?format=json&locale=en`, {
            headers: {
              accept: 'text/markdown',
              'x-forwarded-for': '203.0.113.72',
            },
          })
        );
        assert.equal(jsonRes.status, 200);
        assert.match(
          jsonRes.headers.get('content-type') ?? '',
          /application\/json/i
        );
        assert.equal(jsonRes.headers.get('vary'), 'Accept');
        assert.equal(
          jsonRes.headers.get('content-signal'),
          'ai-train=yes, search=yes, ai-input=yes'
        );
        assert.equal(jsonRes.headers.get('x-markdown-tokens'), null);
        const body = (await jsonRes.json()) as { ok: boolean };
        assert.equal(body.ok, true);

        const mdRes = await route.GET(
          new NextRequest(`${BASE_URL}?format=markdown&locale=en`, {
            headers: {
              accept: 'application/json',
              'x-forwarded-for': '203.0.113.73',
            },
          })
        );
        assert.equal(mdRes.status, 200);
        assert.match(
          mdRes.headers.get('content-type') ?? '',
          /^text\/markdown/i
        );
        assert.equal(mdRes.headers.get('vary'), 'Accept');
        assert.ok(mdRes.headers.get('x-markdown-tokens'));

        for (const badUrl of [
          `${BASE_URL}?format=`,
          `${BASE_URL}?format=xml`,
          `${BASE_URL}?format=json&format=markdown`,
        ]) {
          const badRes = await route.GET(
            new NextRequest(badUrl, {
              headers: {
                accept: 'text/markdown',
                'x-forwarded-for': '203.0.113.74',
              },
            })
          );
          assert.equal(badRes.status, 400, `Expected 400 for ${badUrl}`);
          const errBody = (await badRes.json()) as {
            ok: boolean;
            code: string;
          };
          assert.equal(errBody.ok, false);
          assert.equal(errBody.code, 'INVALID_FORMAT');
        }
      }
    );
  });

  it('emits Cache-Control: no-store and active per-client rate-limit headers when deal radar is degraded', async () => {
    await withStubbedRoute(
      async () => ({
        ...HEALTHY_RESULT,
        categoryMapDegraded: true,
        degraded: true,
      }),
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}`, {
            headers: { 'x-forwarded-for': '203.0.113.52' },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('vary'), 'Accept');
        assert.equal(res.headers.get('ratelimit-remaining'), '59');
        assert.equal(
          res.headers.get('access-control-expose-headers'),
          PUBLIC_API_MARKDOWN_EXPOSE_HEADERS
        );
        assert.equal(
          res.headers.get('content-signal'),
          'ai-train=yes, search=yes, ai-input=yes'
        );
      }
    );
  });

  it('answers 400 on invalid or duplicate query parameters', async () => {
    await withStubbedRoute(
      async () => HEALTHY_RESULT,
      async (route) => {
        const cases = [
          `${BASE_URL}?format=xml`,
          `${BASE_URL}?format=json&format=markdown`,
          `${BASE_URL}?locale=fr`,
          `${BASE_URL}?locale=vi&locale=en`,
          `${BASE_URL}?category=unknown-slug`,
          `${BASE_URL}?category=smartphones&category=laptops`,
          `${BASE_URL}?limit=0`,
          `${BASE_URL}?limit=21`,
          `${BASE_URL}?limit=5.5`,
          `${BASE_URL}?limit=2&limit=3`,
        ];
        for (const url of cases) {
          const res = await route.GET(
            new NextRequest(url, {
              headers: { 'x-forwarded-for': '203.0.113.53' },
            })
          );
          assert.equal(res.status, 400, `Expected 400 for ${url}`);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.ok(res.headers.get('x-rate-data-freshness'));
        }

        const filterErrorCases: Array<{ url: string; code: string }> = [
          { url: `${BASE_URL}?officialOnly=1`, code: 'INVALID_OFFICIAL_ONLY' },
          {
            url: `${BASE_URL}?officialOnly=true&officialOnly=false`,
            code: 'INVALID_OFFICIAL_ONLY',
          },
          { url: `${BASE_URL}?platform=unknown`, code: 'INVALID_PLATFORM' },
          {
            url: `${BASE_URL}?platform=shopee&platform=tiki`,
            code: 'INVALID_PLATFORM',
          },
          { url: `${BASE_URL}?minTrust=-5`, code: 'INVALID_MIN_TRUST' },
          { url: `${BASE_URL}?minTrust=101`, code: 'INVALID_MIN_TRUST' },
          { url: `${BASE_URL}?minTrust=80.01`, code: 'INVALID_MIN_TRUST' },
          { url: `${BASE_URL}?minTrust=80.000001`, code: 'INVALID_MIN_TRUST' },
          { url: `${BASE_URL}?minTrust=NaN`, code: 'INVALID_MIN_TRUST' },
          {
            url: `${BASE_URL}?minTrust=80&minTrust=90`,
            code: 'INVALID_MIN_TRUST',
          },
        ];
        for (const tc of filterErrorCases) {
          const res = await route.GET(
            new NextRequest(tc.url, {
              headers: { 'x-forwarded-for': '203.0.113.53' },
            })
          );
          assert.equal(res.status, 400, `Expected 400 for ${tc.url}`);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.ok(res.headers.get('x-rate-data-freshness'));
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, tc.code);
        }
      }
    );
  });

  it('supports optional officialOnly, platform, and minTrust filters across JSON and Markdown (DOS/Rate#6560)', async () => {
    let seenOpts:
      { categorySlug?: string; platform?: string; limit?: number } | undefined;
    await withStubbedRoute(
      async (opts) => {
        seenOpts = opts;
        return HEALTHY_RESULT;
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(
            `${BASE_URL}?officialOnly=true&platform=CELLPHONES&minTrust=85&limit=5&locale=en`,
            { headers: { 'x-forwarded-for': '203.0.113.60' } }
          )
        );
        assert.equal(res.status, 200);
        assert.deepEqual(seenOpts, {
          categorySlug: 'all',
          platform: 'cellphones',
          limit: 5,
          officialOnly: true,
          minTrust: 85,
        });
        const json = (await res.json()) as {
          ok: boolean;
          data: {
            officialOnly: boolean;
            platform: string;
            minTrust: number;
            genuineDeals: Array<{ id: string }>;
            fakeSaleTraps: Array<{ id: string }>;
            priceSpreadLeaders: Array<{ id: string }>;
          };
        };
        assert.equal(json.ok, true);
        assert.equal(json.data.officialOnly, true);
        assert.equal(json.data.platform, 'cellphones');
        assert.equal(json.data.minTrust, 85);
        assert.deepEqual(
          json.data.genuineDeals.map((d) => d.id),
          ['g-1']
        );
        assert.equal(json.data.fakeSaleTraps.length, 0);
        assert.equal(json.data.priceSpreadLeaders.length, 0);

        const mdRes = await route.GET(
          new NextRequest(
            `${BASE_URL}?format=markdown&officialOnly=true&platform=cellphones&minTrust=85&locale=en`,
            { headers: { 'x-forwarded-for': '203.0.113.61' } }
          )
        );
        assert.equal(mdRes.status, 200);
        const md = await mdRes.text();
        assert.match(md, /- Platform: cellphones/);
        assert.match(md, /- Official Mall only: yes/);
        assert.match(
          md,
          /- Minimum trust: 85\/100 \(merchantRiskScore <= 15\)/
        );
        assert.equal(EM_EN_DASH_RE.test(md), false);
      }
    );
  });

  it('enforces the 60 req/min rate limit with 429 and no-store', async () => {
    await withStubbedRoute(
      async () => HEALTHY_RESULT,
      async (route) => {
        let lastStatus = 0;
        let lastRes: Response | null = null;
        for (let i = 0; i < 61; i += 1) {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}`, {
              headers: { 'x-forwarded-for': '203.0.113.99' },
            })
          );
          lastStatus = res.status;
          lastRes = res;
        }
        assert.equal(lastStatus, 429);
        assert.equal(lastRes?.headers.get('cache-control'), 'no-store');
        assert.ok(lastRes?.headers.get('retry-after'));
        assert.equal(lastRes?.headers.get('ratelimit-remaining'), '0');
        assert.equal(lastRes?.headers.get('ratelimit-policy'), '60;w=60');
        assert.match(
          lastRes?.headers.get('access-control-expose-headers') ?? '',
          /(?:^|,)\s*RateLimit-Policy\s*(?:,|$)/
        );
      }
    );
  });

  it('answers 503 with no-store on transient outages including nested causes, 57P0x, socket errors, and gateway statuses', async () => {
    const cyclicError: { message: string; cause?: unknown } = {
      message: 'non-transient cyclic',
    };
    cyclicError.cause = cyclicError;

    const errors: unknown[] = [
      new RateDataUnavailableError('outage', null),
      Object.assign(new Error('pgrst002'), { code: 'PGRST002' }),
      Object.assign(new Error('admin shutdown'), { code: '57P01' }),
      Object.assign(new Error('crash shutdown'), { code: '57P02' }),
      Object.assign(new Error('cannot connect now'), { code: '57P03' }),
      new Error('outer', {
        cause: new Error('mid', {
          cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
        }),
      }),
      new Error('outer', {
        cause: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
      }),
      Object.assign(new Error('bad gateway'), { status: 502 }),
      Object.assign(new Error('service unavailable'), { statusCode: 503 }),
      Object.assign(new Error('gateway timeout'), { status: 504 }),
    ];
    for (const err of errors) {
      await withStubbedRoute(
        async () => {
          throw err;
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}`, {
              headers: { 'x-forwarded-for': '203.0.113.54' },
            })
          );
          assert.equal(res.status, 503);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('x-rate-data-freshness'), 'unknown');
          assert.equal(res.headers.get('ratelimit-remaining'), '59');
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'SERVICE_UNAVAILABLE');
        }
      );
    }

    const nonTransientErrors: unknown[] = [
      Object.assign(new Error('bad request'), {
        status: 400,
        code: 'ECONNRESET',
      }),
      cyclicError,
    ];
    for (const err of nonTransientErrors) {
      await withStubbedRoute(
        async () => {
          throw err;
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}`, {
              headers: { 'x-forwarded-for': '203.0.113.55' },
            })
          );
          assert.equal(res.status, 500);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code?: string;
          };
          assert.deepEqual(body, {
            ok: false,
            error: 'Failed to load AI deal digest',
            code: 'INTERNAL_ERROR',
          });
        }
      );
    }
  });

  it('answers 500 with 60/60/60/60;w=60 policy headers on outer GET catch (DOS/Rate#6779)', async () => {
    let rlCalls = 0;
    await withStubbedRoute(
      async () => {
        throw new Error('trigger inner catch');
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}`, {
            headers: { 'x-forwarded-for': '203.0.113.199' },
          })
        );
        assert.equal(
          rlCalls,
          1,
          'must escape inner catch into outer GET catch'
        );
        assert.equal(res.status, 500);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('x-rate-data-freshness'), 'unknown');
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        assert.equal(res.headers.get('ratelimit-limit'), '60');
        assert.equal(res.headers.get('ratelimit-remaining'), '60');
        assert.equal(res.headers.get('ratelimit-reset'), '60');
        assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
        assert.equal(res.headers.get('retry-after'), null);
        const body = (await res.json()) as {
          ok: boolean;
          error: string;
          code?: string;
        };
        assert.deepEqual(body, {
          ok: false,
          error: 'Failed to load AI deal digest',
          code: 'INTERNAL_ERROR',
        });
      },
      {
        buildRateLimitHeaders: () => {
          rlCalls += 1;
          throw new Error('escape inner catch');
        },
      }
    );
  });

  it('allowlists ai-digest in proxy.ts and documents it in OpenAPI 3.1.0', () => {
    const proxyPath = path.resolve(__dirname, '../../../../../proxy.ts');
    const proxySource = fs.readFileSync(proxyPath, 'utf8');
    assert.match(proxySource, /'ai-digest'/);

    const spec = buildRateOpenApiSpec('https://rate.vn');
    assert.equal(spec.openapi, '3.1.0');
    const op = spec.paths['/api/v1/rate/ai-digest']?.get;
    assert.ok(op, 'OpenAPI must register GET /api/v1/rate/ai-digest');
    assert.equal(op.operationId, 'getAiDealDigest');
    for (const status of ['200', '400', '429', '500', '503']) {
      assert.ok(op.responses[status], `Missing OpenAPI response ${status}`);
    }
    assert.ok(op.responses['200']?.content?.['application/json']);
    assert.ok(op.responses['200']?.content?.['text/markdown']);
    assert.ok(op.responses['200']?.headers?.['X-Rate-Data-Freshness']);
    assert.ok(op.responses['200']?.headers?.['X-Content-Type-Options']);
    assert.equal(
      op.responses['200']?.headers?.['RateLimit-Limit']?.schema?.example,
      60
    );
    assert.equal(
      op.responses['200']?.headers?.['RateLimit-Remaining']?.schema?.example,
      60
    );
    assert.equal(
      op.responses['200']?.headers?.['RateLimit-Reset']?.schema?.example,
      60
    );
    assert.equal(
      op.responses['200']?.headers?.['RateLimit-Policy']?.schema?.example,
      '60;w=60'
    );
    assert.equal(
      op.responses['200']?.headers?.['Content-Signal']?.schema?.example,
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(
      op.responses['200']?.headers?.['Vary']?.schema?.example,
      'Accept'
    );
    assert.ok(op.responses['200']?.headers?.['X-Markdown-Tokens']);
    const paramNames = new Set((op.parameters ?? []).map((p) => p.name));
    for (const p of ['officialOnly', 'platform', 'minTrust']) {
      assert.ok(paramNames.has(p), `Missing OpenAPI query param ${p}`);
    }

    const dealSchema = spec.components.schemas.AiDigestDealItem as {
      properties: {
        verdict: { enum: string[] };
        comparisonScope: { enum: string[] };
        ratingSource: { enum: string[] };
      };
    };
    assert.deepEqual(dealSchema.properties.verdict.enum, [
      'lowest_current_price',
      'best_market_deal',
      'inflated_fake_sale',
    ]);
    assert.deepEqual(dealSchema.properties.comparisonScope.enum, [
      'current_market_offers',
    ]);
    assert.deepEqual(dealSchema.properties.ratingSource.enum, [
      'expert',
      'buyer',
      'marketplace',
      'none',
    ]);

    const serialized = JSON.stringify({
      op,
      schemas: {
        payload: spec.components.schemas.AiDigestPayload,
        deal: spec.components.schemas.AiDigestDealItem,
        spread: spec.components.schemas.AiDigestSpreadItem,
        cat: spec.components.schemas.AiDigestCategoryCount,
      },
    });
    assert.equal(EM_EN_DASH_RE.test(serialized), false);
    assert.equal(TEN_POINT_RE.test(serialized), false);
    assert.equal(serialized.includes('genuine_all_time_low'), false);
  });
});
