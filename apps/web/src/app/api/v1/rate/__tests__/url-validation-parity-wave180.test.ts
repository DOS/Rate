import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import type { ItemSizePanelData } from '@/lib/item-size-panel';
import type { MerchantOffer } from '@/lib/rate-api';
import type { MerchantSummary } from '@/lib/rate-domain';
import * as comboCartRoute from '../combo-cart/route';
import * as itemSizeRoute from '../item-size/[slug]/route';
import * as merchantsDirectoryRoute from '../merchants/directory/route';

const ITEM_SIZE_BASE_URL = 'https://rate.vn/api/v1/rate/item-size';
const ITEM_SIZE_SLUG = 'iphone-16-256gb';
const COMBO_CART_BASE_URL = 'https://rate.vn/api/v1/rate/combo-cart';
const MERCHANTS_DIR_BASE_URL =
  'https://rate.vn/api/v1/rate/merchants/directory';

const PARAMS_65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join('&');

function makeOversizedUrl(baseUrl: string): string {
  const prefix = `${baseUrl}?pad=`;
  const url = `${prefix}${'a'.repeat(8_193 - prefix.length)}`;
  assert.equal(url.length, 8_193);
  return url;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function assertInvalidQueryResponse(res: Response, label: string): void {
  assert.equal(res.status, 400, `${label}: expected HTTP 400`);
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
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
}

function assertServerErrorResponse(res: Response, label: string): void {
  assert.equal(res.status, 500, `${label}: expected HTTP 500`);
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
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
}

function makeItemSizePanelData(): ItemSizePanelData {
  const offer = {
    id: 'offer-0001',
    platform: 'shopee',
    title: 'iPhone 16 256GB',
    price_current: 21_000_000,
    price_original: 24_990_000,
    stock: 5,
    rating_star: 4.9,
    rating_count: 20,
    url: 'https://shopee.vn/iphone-16-256gb',
    availability: 'in_stock',
    observed_at: '2026-12-01T00:00:00.000Z',
    merchant: {
      id: 'merchant-0001',
      name: 'Official Store',
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      follower_count: 1_000,
      location: 'Ho Chi Minh',
      risk_score: 5,
      dosafe_risk_score: 0,
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 20 },
    },
  } as unknown as MerchantOffer;

  return {
    product: {
      id: '11111111-1111-4111-8111-111111115794',
      slug: ITEM_SIZE_SLUG,
      name: 'Apple iPhone 16 256GB',
      display_names: {
        vi: 'Dien thoai Apple iPhone 16 256GB',
        en: 'Apple iPhone 16 256GB Smartphone',
        cs: 'Telefon Apple iPhone 16 256GB',
      },
      brand: 'Apple',
      model_key: 'iphone-16',
      image: 'https://cdn.rate.vn/iphone-16.jpg',
    },
    offers: [offer],
    priceHistory: {
      points: [
        {
          date: '2026-12-01',
          min_price: 21_000_000,
          avg_price: 22_000_000,
          max_price: 23_000_000,
        },
      ] as unknown as ItemSizePanelData['priceHistory']['points'],
      byOffer: {},
      lowestEverPrice: 21_000_000,
      lowestEverDate: '2026-12-01',
      lowestEverMerchant: 'Official Store',
      highestEverPrice: 24_990_000,
      currentMinPrice: 21_000_000,
      fakeDiscountCount: 0,
      genuineDealCount: 1,
    },
    radarSignal: {
      verdict: 'genuine_deal',
      savingsPct: 12,
      fakeMarkupPct: 0,
      spreadPct: 4,
      genuineDeal: null,
      fakeSaleTrap: null,
      priceSpread: null,
    },
    stats: {
      minPrice: 21_000_000,
      maxPrice: 24_990_000,
      sellerCount: 1,
    },
    saleState: 'on_sale',
    saleStateKey: null,
  } as ItemSizePanelData;
}

function makeComboSuccessResult(): Record<string, unknown> {
  return {
    ok: true,
    degraded: false,
    data: {
      items: [
        {
          requestedSlug: 'alpha-phone',
          resolvedSlug: 'alpha-phone-128gb',
          itemSlug: 'alpha-phone',
          productHref: '/smartphones/alpha-phone',
          found: true,
        },
        {
          requestedSlug: 'beta-buds',
          resolvedSlug: 'beta-buds-pro',
          itemSlug: 'beta-buds',
          productHref: '/earbuds/beta-buds',
          found: true,
        },
      ],
      missingSlugs: [],
      uncoveredSlugs: [],
      singleStoreBest: null,
      multiStoreOptimal: null,
      savingsVsSingleStoreVnd: 0,
      merchantBadges: [],
    },
  };
}

function makeMerchant(index: number, platform: 'shopee' | 'lazada') {
  return {
    id: `11111111-1111-4111-8111-${String(5794000 + index).padStart(12, '0')}`,
    name: `Wave180 Store ${index}`,
    slug: `wave180-store-${index}`,
    platform,
    shop_url: `https://${platform}.vn/wave180-store-${index}`,
    is_official: index === 0,
    trust_score: 90 - index,
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
    review_risk_score: 8,
    review_risk_breakdown: { total_reviews: 25 },
    seeding_risk_score: 4,
    review_count: 25,
    rating_star: 4.8,
    follower_count: 5_000,
    product_count: 18,
  } as unknown as MerchantSummary;
}

async function withStubbedRoute<TModule>(
  relativeRoutePath: string,
  mockMap: Record<string, Record<string, unknown>>,
  fn: (route: TModule) => Promise<void>
): Promise<void> {
  const routePath = require.resolve(relativeRoutePath);
  const realModules = new Map<string, Record<string, unknown>>();
  for (const key of Object.keys(mockMap)) {
    realModules.set(key, require(key) as Record<string, unknown>);
  }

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
    const override = mockMap[req];
    if (override) {
      return { ...realModules.get(req), ...override };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as TModule;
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

const NON_STRING_HREF_CASES: Array<[string, unknown]> = [
  ['number nextUrl.href', 123],
  ['null nextUrl.href', null],
  ['object nextUrl.href', {}],
  ['boolean nextUrl.href', true],
  ['array nextUrl.href', ['https://rate.vn/']],
];

function makeMalformedRequestUrls(baseUrl: string): Array<[string, unknown]> {
  return [
    ['malformed bare string', 'not-a-valid-url'],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['protocol-relative //', '//evil.example/api/v1/rate/x'],
    ['trimmed protocol-relative //', '  //evil.example/api/v1/rate/x'],
    ['backslash protocol-relative /\\', '/\\evil.example/api/v1/rate/x'],
    ['leading backslash \\', '\\evil.example/api/v1/rate/x'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['ftp scheme', 'ftp://rate.vn/api/v1/rate/x'],
    ['file scheme', 'file:///etc/passwd'],
    ['oversized (> 8192 chars)', makeOversizedUrl(baseUrl)],
    ['> 64 query params', `${baseUrl}?${PARAMS_65}`],
    ['CRLF control char', `${baseUrl}?a=1\r\nX-Inject: 1`],
    ['NUL control char', `${baseUrl}?a=1\u0000`],
    ['TAB control char', `${baseUrl}?a=1\t2`],
    ['lone high surrogate', `${baseUrl}?a=1\uD800`],
    ['lone low surrogate', `${baseUrl}?a=1\uDC00`],
    ['non-string number', 12345],
    ['non-string null', null],
    ['non-string object', {}],
  ];
}

describe('Wave 180: URL validation parity across item-size/[slug], combo-cart, and merchants/directory (DOS/Rate#5794)', () => {
  it('preserves strict GET and OPTIONS export surfaces on all three routes', () => {
    assert.deepEqual(Object.keys(itemSizeRoute).sort(), ['GET', 'OPTIONS']);
    assert.deepEqual(Object.keys(comboCartRoute).sort(), ['GET', 'OPTIONS']);
    assert.deepEqual(Object.keys(merchantsDirectoryRoute).sort(), [
      'GET',
      'OPTIONS',
    ]);
  });

  describe('1. GET /api/v1/rate/item-size/[slug]', () => {
    const routeUrl = `${ITEM_SIZE_BASE_URL}/${ITEM_SIZE_SLUG}`;
    const makeCtx = () => ({
      params: Promise.resolve({ slug: ITEM_SIZE_SLUG }),
    });

    it('rejects non-string non-undefined nextUrl.href paired with valid nextUrl.searchParams', async () => {
      let loaderCalls = 0;
      await withStubbedRoute<typeof itemSizeRoute>(
        '../item-size/[slug]/route',
        {
          '@/server/rate/item-page': {
            loadItemSizePanel: async () => {
              loaderCalls += 1;
              return makeItemSizePanelData();
            },
          },
        },
        async (route) => {
          for (const [label, href] of NON_STRING_HREF_CASES) {
            const res = await route.GET(
              {
                nextUrl: {
                  href,
                  searchParams: new URLSearchParams('locale=en'),
                },
                url: `${routeUrl}?locale=en`,
              } as unknown as Request,
              makeCtx()
            );
            assertInvalidQueryResponse(res, `item-size ${label}`);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid request query',
              code: 'INVALID_QUERY',
            });
          }
          assert.equal(loaderCalls, 0);

          // Explicit undefined nextUrl.href stays valid.
          const undefRes = await route.GET(
            {
              nextUrl: {
                href: undefined,
                searchParams: new URLSearchParams('locale=en'),
              },
              url: `${routeUrl}?locale=vi`,
            } as unknown as Request,
            makeCtx()
          );
          assert.equal(undefRes.status, 200);
          assert.equal(loaderCalls, 1);
        }
      );
    });

    it('rejects valid nextUrl.searchParams paired with malformed, oversized, >64-param, control-char, lone-surrogate, or non-string request.url', async () => {
      let loaderCalls = 0;
      await withStubbedRoute<typeof itemSizeRoute>(
        '../item-size/[slug]/route',
        {
          '@/server/rate/item-page': {
            loadItemSizePanel: async () => {
              loaderCalls += 1;
              return makeItemSizePanelData();
            },
          },
        },
        async (route) => {
          for (const [label, badUrl] of makeMalformedRequestUrls(routeUrl)) {
            const res = await route.GET(
              {
                nextUrl: {
                  href: `${routeUrl}?locale=en`,
                  searchParams: new URLSearchParams('locale=en'),
                },
                url: badUrl,
              } as unknown as Request,
              makeCtx()
            );
            assertInvalidQueryResponse(
              res,
              `item-size valid nextUrl + bad request.url (${label})`
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid request query',
              code: 'INVALID_QUERY',
            });
          }
          assert.equal(loaderCalls, 0);
        }
      );
    });

    it('rejects >64-param or oversized nextUrl.href paired with empty nextUrl.searchParams', async () => {
      let loaderCalls = 0;
      await withStubbedRoute<typeof itemSizeRoute>(
        '../item-size/[slug]/route',
        {
          '@/server/rate/item-page': {
            loadItemSizePanel: async () => {
              loaderCalls += 1;
              return makeItemSizePanelData();
            },
          },
        },
        async (route) => {
          const tooManyHrefRes = await route.GET(
            {
              nextUrl: {
                href: `${routeUrl}?${PARAMS_65}`,
                searchParams: new URLSearchParams(),
              },
            } as unknown as Request,
            makeCtx()
          );
          assertInvalidQueryResponse(
            tooManyHrefRes,
            'item-size >64-param nextUrl.href + empty searchParams'
          );
          assert.deepEqual(await tooManyHrefRes.json(), {
            ok: false,
            error: 'Invalid request query',
            code: 'INVALID_QUERY',
          });

          const oversizedHrefRes = await route.GET(
            {
              nextUrl: {
                href: makeOversizedUrl(routeUrl),
                searchParams: new URLSearchParams(),
              },
            } as unknown as Request,
            makeCtx()
          );
          assertInvalidQueryResponse(
            oversizedHrefRes,
            'item-size oversized nextUrl.href + empty searchParams'
          );
          assert.equal(loaderCalls, 0);
        }
      );
    });

    it('honors validated nextUrl.searchParams overrides and parsedHref fallback alongside valid request.url', async () => {
      await withStubbedRoute<typeof itemSizeRoute>(
        '../item-size/[slug]/route',
        {
          '@/server/rate/item-page': {
            loadItemSizePanel: async () => makeItemSizePanelData(),
          },
        },
        async (route) => {
          // Different valid request.url + nextUrl.searchParams override
          const overrideRes = await route.GET(
            {
              nextUrl: {
                href: `${routeUrl}?locale=vi`,
                searchParams: new URLSearchParams('locale=en'),
              },
              url: `${routeUrl}?locale=vi&ref=override`,
            } as unknown as Request,
            makeCtx()
          );
          assert.equal(overrideRes.status, 200);
          assert.equal(
            overrideRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          const overrideBody = (await overrideRes.json()) as {
            ok: boolean;
            data: { product: { display_name: string } };
          };
          assert.equal(overrideBody.ok, true);
          assert.equal(
            overrideBody.data.product.display_name,
            'Apple iPhone 16 256GB Smartphone'
          );

          // Matching validatedHref fast-path still honors nextUrl.searchParams override
          const fastPathRes = await route.GET(
            {
              nextUrl: {
                href: `${routeUrl}?locale=en`,
                searchParams: new URLSearchParams('locale=vi'),
              },
              url: `${routeUrl}?locale=en`,
            } as unknown as Request,
            makeCtx()
          );
          assert.equal(fastPathRes.status, 200);
          const fastPathBody = (await fastPathRes.json()) as {
            data: { product: { display_name: string } };
          };
          assert.equal(
            fastPathBody.data.product.display_name,
            'Dien thoai Apple iPhone 16 256GB'
          );

          // Valid nextUrl.href without searchParams falls back to parsedHref params
          const hrefOnlyRes = await route.GET(
            {
              nextUrl: {
                href: `${routeUrl}?locale=en`,
              },
            } as unknown as Request,
            makeCtx()
          );
          assert.equal(hrefOnlyRes.status, 200);
          const hrefOnlyBody = (await hrefOnlyRes.json()) as {
            data: { product: { display_name: string } };
          };
          assert.equal(
            hrefOnlyBody.data.product.display_name,
            'Apple iPhone 16 256GB Smartphone'
          );

          // Preserves graceful fallback when request.url getter throws after valid nextUrl.searchParams
          const throwingUrlReq = {
            nextUrl: {
              searchParams: new URLSearchParams('locale=en'),
            },
            get url() {
              throw new Error('throwing request.url getter');
            },
          } as unknown as Request;
          const throwingUrlRes = await route.GET(throwingUrlReq, makeCtx());
          assert.equal(throwingUrlRes.status, 200);
          const throwingUrlBody = (await throwingUrlRes.json()) as {
            data: { product: { display_name: string } };
          };
          assert.equal(
            throwingUrlBody.data.product.display_name,
            'Apple iPhone 16 256GB Smartphone'
          );
        }
      );
    });
  });

  describe('2. GET /api/v1/rate/combo-cart', () => {
    it('rejects non-string non-undefined nextUrl.href paired with valid nextUrl.searchParams', async () => {
      let optimizerCalls = 0;
      await withStubbedRoute<typeof comboCartRoute>(
        '../combo-cart/route',
        {
          '@/server/rate/combo-cart': {
            executeComboCartOptimization: async () => {
              optimizerCalls += 1;
              return makeComboSuccessResult();
            },
          },
        },
        async (route) => {
          for (let i = 0; i < NON_STRING_HREF_CASES.length; i += 1) {
            const [label, href] = NON_STRING_HREF_CASES[i]!;
            const res = await route.GET({
              nextUrl: {
                href,
                searchParams: new URLSearchParams(
                  'items=alpha-phone,beta-buds'
                ),
              },
              url: `${COMBO_CART_BASE_URL}?items=alpha-phone,beta-buds`,
              headers: new Headers({
                'x-forwarded-for': `198.51.180.${10 + i}`,
              }),
            } as unknown as NextRequest);
            assertInvalidQueryResponse(res, `combo-cart ${label}`);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid combo-cart query',
              code: 'INVALID_QUERY',
            });
          }
          assert.equal(optimizerCalls, 0);

          // Explicit undefined nextUrl.href stays valid.
          const undefRes = await route.GET({
            nextUrl: {
              href: undefined,
              searchParams: new URLSearchParams('items=alpha-phone,beta-buds'),
            },
            url: `${COMBO_CART_BASE_URL}?items=alpha-phone,beta-buds`,
            headers: new Headers({ 'x-forwarded-for': '198.51.180.25' }),
          } as unknown as NextRequest);
          assert.equal(undefRes.status, 200);
          assert.equal(optimizerCalls, 1);
        }
      );
    });

    it('rejects valid nextUrl.searchParams paired with malformed, oversized, >64-param, control-char, lone-surrogate, or non-string request.url', async () => {
      let optimizerCalls = 0;
      await withStubbedRoute<typeof comboCartRoute>(
        '../combo-cart/route',
        {
          '@/server/rate/combo-cart': {
            executeComboCartOptimization: async () => {
              optimizerCalls += 1;
              return makeComboSuccessResult();
            },
          },
        },
        async (route) => {
          const badUrls = makeMalformedRequestUrls(COMBO_CART_BASE_URL);
          for (let i = 0; i < badUrls.length; i += 1) {
            const [label, badUrl] = badUrls[i]!;
            const res = await route.GET({
              nextUrl: {
                href: `${COMBO_CART_BASE_URL}?items=alpha-phone,beta-buds`,
                searchParams: new URLSearchParams(
                  'items=alpha-phone,beta-buds'
                ),
              },
              url: badUrl,
              headers: new Headers({
                'x-forwarded-for': `198.51.181.${10 + i}`,
              }),
            } as unknown as NextRequest);
            assertInvalidQueryResponse(
              res,
              `combo-cart valid nextUrl + bad request.url (${label})`
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid combo-cart query',
              code: 'INVALID_QUERY',
            });
          }
          assert.equal(optimizerCalls, 0);
        }
      );
    });

    it('rejects >64-param or oversized nextUrl.href paired with empty nextUrl.searchParams', async () => {
      let optimizerCalls = 0;
      await withStubbedRoute<typeof comboCartRoute>(
        '../combo-cart/route',
        {
          '@/server/rate/combo-cart': {
            executeComboCartOptimization: async () => {
              optimizerCalls += 1;
              return makeComboSuccessResult();
            },
          },
        },
        async (route) => {
          const tooManyHrefRes = await route.GET({
            nextUrl: {
              href: `${COMBO_CART_BASE_URL}?${PARAMS_65}`,
              searchParams: new URLSearchParams(),
            },
            headers: new Headers({ 'x-forwarded-for': '198.51.182.10' }),
          } as unknown as NextRequest);
          assertInvalidQueryResponse(
            tooManyHrefRes,
            'combo-cart >64-param nextUrl.href + empty searchParams'
          );
          assert.deepEqual(await tooManyHrefRes.json(), {
            ok: false,
            error: 'Invalid combo-cart query',
            code: 'INVALID_QUERY',
          });

          const oversizedHrefRes = await route.GET({
            nextUrl: {
              href: makeOversizedUrl(COMBO_CART_BASE_URL),
              searchParams: new URLSearchParams(),
            },
            headers: new Headers({ 'x-forwarded-for': '198.51.182.11' }),
          } as unknown as NextRequest);
          assertInvalidQueryResponse(
            oversizedHrefRes,
            'combo-cart oversized nextUrl.href + empty searchParams'
          );
          assert.equal(optimizerCalls, 0);
        }
      );
    });

    it('honors validated nextUrl.searchParams overrides and preserves throwing-getter / revoked-Proxy 500 behavior', async () => {
      const seenItemSets: string[][] = [];
      const origError = console.error;
      console.error = () => undefined;
      try {
        await withStubbedRoute<typeof comboCartRoute>(
          '../combo-cart/route',
          {
            '@/server/rate/combo-cart': {
              executeComboCartOptimization: async (query: {
                items: string[];
              }) => {
                seenItemSets.push(query.items);
                return makeComboSuccessResult();
              },
            },
          },
          async (route) => {
            // Different valid request.url + nextUrl.searchParams override
            const overrideRes = await route.GET({
              nextUrl: {
                href: `${COMBO_CART_BASE_URL}?items=alpha-phone,beta-buds`,
                searchParams: new URLSearchParams(
                  'items=gamma-watch,delta-pad'
                ),
              },
              url: `${COMBO_CART_BASE_URL}?items=one-item,two-item`,
              headers: new Headers({ 'x-forwarded-for': '198.51.183.10' }),
            } as unknown as NextRequest);
            assert.equal(overrideRes.status, 200);
            assert.deepEqual(seenItemSets[0], ['gamma-watch', 'delta-pad']);

            // Matching validatedHref fast-path still honors nextUrl.searchParams override
            const fastPathRes = await route.GET({
              nextUrl: {
                href: `${COMBO_CART_BASE_URL}?items=alpha-phone,beta-buds`,
                searchParams: new URLSearchParams(
                  'items=epsilon-mouse,zeta-kb'
                ),
              },
              url: `${COMBO_CART_BASE_URL}?items=alpha-phone,beta-buds`,
              headers: new Headers({ 'x-forwarded-for': '198.51.183.11' }),
            } as unknown as NextRequest);
            assert.equal(fastPathRes.status, 200);
            assert.deepEqual(seenItemSets[1], ['epsilon-mouse', 'zeta-kb']);

            // Valid nextUrl.href without searchParams falls back to parsedHref params
            const hrefOnlyRes = await route.GET({
              nextUrl: {
                href: `${COMBO_CART_BASE_URL}?items=eta-cam,theta-lens`,
              },
              headers: new Headers({ 'x-forwarded-for': '198.51.183.12' }),
            } as unknown as NextRequest);
            assert.equal(hrefOnlyRes.status, 200);
            assert.deepEqual(seenItemSets[2], ['eta-cam', 'theta-lens']);

            // Throwing request.url getter paired with valid nextUrl.searchParams returns 500
            const throwingUrlReq = {
              nextUrl: {
                searchParams: new URLSearchParams(
                  'items=alpha-phone,beta-buds'
                ),
              },
              get url() {
                throw new Error('throwing request.url getter');
              },
              headers: new Headers({ 'x-forwarded-for': '198.51.183.13' }),
            } as unknown as NextRequest;
            const throwingUrlRes = await route.GET(throwingUrlReq);
            assertServerErrorResponse(
              throwingUrlRes,
              'combo-cart throwing request.url getter'
            );

            // Revoked Proxy request still returns 500
            const revokedReq = makeRevokedProxy(
              new NextRequest(
                `${COMBO_CART_BASE_URL}?items=alpha-phone,beta-buds`
              )
            );
            const revokedRes = await route.GET(revokedReq);
            assertServerErrorResponse(revokedRes, 'combo-cart revoked Proxy');
          }
        );
      } finally {
        console.error = origError;
      }
    });
  });

  describe('3. GET /api/v1/rate/merchants/directory', () => {
    const sampleMerchants = [
      makeMerchant(0, 'shopee'),
      makeMerchant(1, 'lazada'),
      makeMerchant(2, 'shopee'),
    ];

    it('rejects non-string non-undefined nextUrl.href paired with valid nextUrl.searchParams', async () => {
      let listCalls = 0;
      await withStubbedRoute<typeof merchantsDirectoryRoute>(
        '../merchants/directory/route',
        {
          '@/server/rate': {
            getCachedMerchantsList: async () => {
              listCalls += 1;
              return sampleMerchants;
            },
          },
        },
        async (route) => {
          for (const [label, href] of NON_STRING_HREF_CASES) {
            const res = await route.GET({
              nextUrl: {
                href,
                searchParams: new URLSearchParams('platform=lazada'),
              },
              url: `${MERCHANTS_DIR_BASE_URL}?platform=lazada`,
              headers: new Headers(),
            } as unknown as NextRequest);
            assertInvalidQueryResponse(res, `merchants/directory ${label}`);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid request URL',
              code: 'INVALID_QUERY',
            });
          }
          assert.equal(listCalls, 0);

          // Explicit undefined nextUrl.href stays valid.
          const undefRes = await route.GET({
            nextUrl: {
              href: undefined,
              searchParams: new URLSearchParams('platform=lazada'),
            },
            url: `${MERCHANTS_DIR_BASE_URL}?platform=shopee`,
            headers: new Headers(),
          } as unknown as NextRequest);
          assert.equal(undefRes.status, 200);
          assert.equal(listCalls, 1);
        }
      );
    });

    it('rejects valid nextUrl.searchParams paired with malformed, oversized, >64-param, control-char, lone-surrogate, or non-string request.url', async () => {
      let listCalls = 0;
      await withStubbedRoute<typeof merchantsDirectoryRoute>(
        '../merchants/directory/route',
        {
          '@/server/rate': {
            getCachedMerchantsList: async () => {
              listCalls += 1;
              return sampleMerchants;
            },
          },
        },
        async (route) => {
          for (const [label, badUrl] of makeMalformedRequestUrls(
            MERCHANTS_DIR_BASE_URL
          )) {
            const res = await route.GET({
              nextUrl: {
                href: `${MERCHANTS_DIR_BASE_URL}?platform=lazada`,
                searchParams: new URLSearchParams('platform=lazada'),
              },
              url: badUrl,
              headers: new Headers(),
            } as unknown as NextRequest);
            assertInvalidQueryResponse(
              res,
              `merchants/directory valid nextUrl + bad request.url (${label})`
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid request URL',
              code: 'INVALID_QUERY',
            });
          }
          assert.equal(listCalls, 0);
        }
      );
    });

    it('rejects >64-param or oversized nextUrl.href paired with empty nextUrl.searchParams', async () => {
      let listCalls = 0;
      await withStubbedRoute<typeof merchantsDirectoryRoute>(
        '../merchants/directory/route',
        {
          '@/server/rate': {
            getCachedMerchantsList: async () => {
              listCalls += 1;
              return sampleMerchants;
            },
          },
        },
        async (route) => {
          const tooManyHrefRes = await route.GET({
            nextUrl: {
              href: `${MERCHANTS_DIR_BASE_URL}?${PARAMS_65}`,
              searchParams: new URLSearchParams(),
            },
            headers: new Headers(),
          } as unknown as NextRequest);
          assertInvalidQueryResponse(
            tooManyHrefRes,
            'merchants/directory >64-param nextUrl.href + empty searchParams'
          );
          assert.deepEqual(await tooManyHrefRes.json(), {
            ok: false,
            error: 'Invalid request URL',
            code: 'INVALID_QUERY',
          });

          const oversizedHrefRes = await route.GET({
            nextUrl: {
              href: makeOversizedUrl(MERCHANTS_DIR_BASE_URL),
              searchParams: new URLSearchParams(),
            },
            headers: new Headers(),
          } as unknown as NextRequest);
          assertInvalidQueryResponse(
            oversizedHrefRes,
            'merchants/directory oversized nextUrl.href + empty searchParams'
          );
          assert.equal(listCalls, 0);
        }
      );
    });

    it('honors validated nextUrl.searchParams overrides and preserves throwing-getter / revoked-Proxy 500 behavior', async () => {
      await withStubbedRoute<typeof merchantsDirectoryRoute>(
        '../merchants/directory/route',
        {
          '@/server/rate': {
            getCachedMerchantsList: async () => sampleMerchants,
          },
        },
        async (route) => {
          // Different valid request.url + nextUrl.searchParams override
          const overrideRes = await route.GET({
            nextUrl: {
              href: `${MERCHANTS_DIR_BASE_URL}?platform=shopee`,
              searchParams: new URLSearchParams('platform=lazada'),
            },
            url: `${MERCHANTS_DIR_BASE_URL}?platform=shopee&limit=5`,
            headers: new Headers(),
          } as unknown as NextRequest);
          assert.equal(overrideRes.status, 200);
          assert.equal(
            overrideRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          const overrideBody = (await overrideRes.json()) as {
            ok: boolean;
            data: { matched: number; items: Array<{ platform: string }> };
          };
          assert.equal(overrideBody.ok, true);
          assert.equal(overrideBody.data.matched, 1);
          assert.equal(overrideBody.data.items[0]?.platform, 'lazada');

          // Matching validatedHref fast-path still honors nextUrl.searchParams override
          const fastPathRes = await route.GET({
            nextUrl: {
              href: `${MERCHANTS_DIR_BASE_URL}?platform=shopee`,
              searchParams: new URLSearchParams('platform=lazada&limit=1'),
            },
            url: `${MERCHANTS_DIR_BASE_URL}?platform=shopee`,
            headers: new Headers(),
          } as unknown as NextRequest);
          assert.equal(fastPathRes.status, 200);
          const fastPathBody = (await fastPathRes.json()) as {
            data: { matched: number; items: Array<{ platform: string }> };
          };
          assert.equal(fastPathBody.data.matched, 1);
          assert.equal(fastPathBody.data.items[0]?.platform, 'lazada');

          // Valid nextUrl.href without searchParams falls back to parsedHref params
          const hrefOnlyRes = await route.GET({
            nextUrl: {
              href: `${MERCHANTS_DIR_BASE_URL}?platform=lazada`,
            },
            headers: new Headers(),
          } as unknown as NextRequest);
          assert.equal(hrefOnlyRes.status, 200);
          const hrefOnlyBody = (await hrefOnlyRes.json()) as {
            data: { matched: number; items: Array<{ platform: string }> };
          };
          assert.equal(hrefOnlyBody.data.matched, 1);
          assert.equal(hrefOnlyBody.data.items[0]?.platform, 'lazada');

          // Throwing request.url getter paired with valid nextUrl.searchParams returns 500
          const throwingUrlReq = {
            nextUrl: {
              searchParams: new URLSearchParams('platform=lazada'),
            },
            get url() {
              throw new Error('throwing request.url getter');
            },
            headers: new Headers(),
          } as unknown as NextRequest;
          const throwingUrlRes = await route.GET(throwingUrlReq);
          assertServerErrorResponse(
            throwingUrlRes,
            'merchants/directory throwing request.url getter'
          );

          // Revoked Proxy request still returns 500
          const revokedReq = makeRevokedProxy(
            new NextRequest(`${MERCHANTS_DIR_BASE_URL}?platform=lazada`)
          );
          const revokedRes = await route.GET(revokedReq);
          assertServerErrorResponse(
            revokedRes,
            'merchants/directory revoked Proxy'
          );
        }
      );
    });
  });
});
