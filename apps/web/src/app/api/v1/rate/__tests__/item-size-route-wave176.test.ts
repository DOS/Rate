import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { RateDataUnavailableError, type MerchantOffer } from '@/lib/rate-api';
import type { ItemSizePanelData } from '@/lib/item-size-panel';
import * as itemSizeRoute from '../item-size/[slug]/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/item-size';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=300, stale-while-revalidate=600';
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const VARIANT_SLUG = 'iphone-16-256gb';

const OFFER_UNANALYSED = {
  id: '22222222-2222-4222-8222-222222225738',
  platform: 'shopee',
  title: 'iPhone 16 256GB Official',
  price_current: 21_990_000,
  price_original: 24_990_000,
  stock: 5,
  rating_star: 4.9,
  rating_count: 20,
  url: 'https://shopee.vn/iphone-16-256gb',
  availability: 'in_stock',
  observed_at: '2026-12-01T00:00:00.000Z',
  merchant: {
    id: '33333333-3333-4333-8333-333333335738',
    name: 'Shopee Mall',
    platform: 'shopee',
    is_official: true,
    rating_star: 4.9,
    follower_count: 1000,
    location: 'Ho Chi Minh',
    risk_score: 5,
    dosafe_risk_score: 0,
    review_risk_score: 14,
    review_risk_breakdown: { total_reviews: 0 },
  },
} as unknown as MerchantOffer;

const OFFER_ANALYSED = {
  ...OFFER_UNANALYSED,
  id: '22222222-2222-4222-8222-222222225739',
  platform: 'lazada',
  url: 'https://lazada.vn/iphone-16-256gb',
  merchant: {
    id: '33333333-3333-4333-8333-333333335739',
    name: 'Lazada Mall',
    platform: 'lazada',
    is_official: true,
    rating_star: 4.8,
    follower_count: 800,
    location: 'Ha Noi',
    risk_score: 8,
    dosafe_risk_score: 5,
    review_risk_score: 18,
    review_risk_breakdown: { total_reviews: 25 },
  },
} as unknown as MerchantOffer;

function makeBasePanelData(
  overrides: Record<string, unknown> = {}
): ItemSizePanelData {
  return {
    product: {
      id: '11111111-1111-4111-8111-111111115738',
      slug: VARIANT_SLUG,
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
    offers: [OFFER_UNANALYSED, OFFER_ANALYSED],
    priceHistory: {
      points: [
        {
          date: '2026-12-01',
          min_price: 21_990_000,
          avg_price: 22_500_000,
          max_price: 23_000_000,
        },
      ] as unknown as ItemSizePanelData['priceHistory']['points'],
      byOffer: {},
      lowestEverPrice: 21_990_000,
      lowestEverDate: '2026-12-01',
      lowestEverMerchant: 'Shopee Mall',
      highestEverPrice: 24_990_000,
      currentMinPrice: 21_990_000,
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
      minPrice: 21_990_000,
      maxPrice: 24_990_000,
      sellerCount: 2,
    },
    saleState: 'on_sale',
    saleStateKey: null,
    ...overrides,
  } as ItemSizePanelData;
}

function makeContext(slug: string) {
  return { params: Promise.resolve({ slug }) };
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function assertErrorResponseInvariants(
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
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
}

interface ItemSizeRouteStubs {
  itemPage?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedItemSizeRoute(
  stubs: ItemSizeRouteStubs,
  fn: (route: typeof itemSizeRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../item-size/[slug]/route');
  const realItemPage = require('@/server/rate/item-page') as Record<
    string,
    unknown
  >;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultItemPage = {
    loadItemSizePanel: async () => makeBasePanelData(),
  };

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
    if (req === '@/server/rate/item-page') {
      return { ...realItemPage, ...defaultItemPage, ...stubs.itemPage };
    }
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
    }
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof itemSizeRoute;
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

describe('Wave 176: /api/v1/rate/item-size/[slug] 503 outages, slug/URL bounds, nosniff, and offer/payload hardening (DOS/Rate#5738)', () => {
  it('preserves strict Next.js App Router export surface (GET and OPTIONS only)', () => {
    assert.deepEqual(Object.keys(itemSizeRoute).sort(), ['GET', 'OPTIONS']);
  });

  describe('1. X-Content-Type-Options: nosniff and Cache-Control across OPTIONS, 200, 400, 404, 500, and 503', () => {
    it('enforces nosniff on OPTIONS 204 without Cache-Control, even if headers.set throws or CORS overrides casing', async () => {
      const res = await itemSizeRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), null);

      class ImmutableOptionsResponse extends NextResponse {
        override get headers(): Headers {
          const base = super.headers;
          return new Proxy(base, {
            get(target, prop) {
              if (prop === 'set') {
                return () => {
                  throw new TypeError('Headers are immutable');
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }
      }

      await withStubbedItemSizeRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const immutableRes = await route.OPTIONS();
          assert.equal(immutableRes.status, 204);
          assert.equal(
            immutableRes.headers.get('x-content-type-options'),
            'nosniff'
          );
        }
      );

      await withStubbedItemSizeRoute(
        {
          apiHandler: {
            PUBLIC_API_CORS_HEADERS: {
              'Access-Control-Allow-Origin': '*',
              'x-content-type-options': 'sniff',
            },
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS();
          assert.equal(optRes.status, 204);
          assert.equal(optRes.headers.get('x-content-type-options'), 'nosniff');
        }
      );
    });

    it('emits public Cache-Control and nosniff on 200, and no-store plus nosniff on 404 NOT_FOUND', async () => {
      await withStubbedItemSizeRoute({}, async (route) => {
        const res200 = await route.GET(
          new Request(`${BASE_URL}/${VARIANT_SLUG}?locale=en`),
          makeContext(VARIANT_SLUG)
        );
        assert.equal(res200.status, 200);
        assert.equal(res200.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
        assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res200.headers.get('access-control-allow-origin'), '*');
        const rawText = await res200.text();
        assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
        assert.equal(/\b\d+(?:\.\d+)?\/10\b/.test(rawText), false);
        const body = JSON.parse(rawText) as {
          ok: boolean;
          data: {
            product: { slug: string; display_name: string };
            offers: Array<{
              id: string;
              merchant: { review_risk_score: number | null };
            }>;
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.product.slug, VARIANT_SLUG);
        assert.equal(
          body.data.product.display_name,
          'Apple iPhone 16 256GB Smartphone'
        );
        assert.equal(body.data.offers[0]?.merchant.review_risk_score, null);
        assert.equal(body.data.offers[1]?.merchant.review_risk_score, 18);
      });

      await withStubbedItemSizeRoute(
        { itemPage: { loadItemSizePanel: async () => null } },
        async (route) => {
          const res404 = await route.GET(
            new Request(`${BASE_URL}/missing-wave176`),
            makeContext('missing-wave176')
          );
          assertErrorResponseInvariants(res404, 404, '404 not found');
          assert.deepEqual(await res404.json(), {
            ok: false,
            error: 'Product not found',
            code: 'NOT_FOUND',
          });
        }
      );
    });
  });

  describe('2. Upstream RateDataUnavailableError outage handling (HTTP 503) and 500 contracts', () => {
    it('maps RateDataUnavailableError and cross-realm outage errors to 503 SERVICE_UNAVAILABLE', async () => {
      const outageCases: Array<[string, () => Promise<never>]> = [
        [
          'RateDataUnavailableError instance',
          async () => {
            throw new RateDataUnavailableError('item_size_panel', {
              message: 'PGRST002 schema cache unavailable',
            });
          },
        ],
        [
          'cross-realm plain RateDataUnavailableError object',
          async () => {
            throw {
              name: 'RateDataUnavailableError',
              message: 'relation "rate.items" unavailable',
            };
          },
        ],
      ];

      for (const [label, loader] of outageCases) {
        await withStubbedItemSizeRoute(
          { itemPage: { loadItemSizePanel: loader } },
          async (route) => {
            const res = await route.GET(
              new Request(`${BASE_URL}/${VARIANT_SLUG}`),
              makeContext(VARIANT_SLUG)
            );
            assertErrorResponseInvariants(res, 503, label);
            const body = (await res.json()) as {
              ok: boolean;
              error: string;
              code: string;
            };
            assert.deepEqual(body, {
              ok: false,
              error: 'Item size detail is temporarily unavailable',
              code: 'SERVICE_UNAVAILABLE',
            });
            assert.equal(/PGRST|relation|schema/i.test(body.error), false);
          }
        );
      }
    });

    it('keeps non-outage errors, throwing outage guards, rejected params, and revoked context at 500 with no-store and nosniff', async () => {
      const origError = console.error;
      console.error = () => undefined;
      try {
        await withStubbedItemSizeRoute(
          {
            itemPage: {
              loadItemSizePanel: async () => {
                throw new Error('PGRST999 internal syntax error');
              },
            },
          },
          async (route) => {
            const res = await route.GET(
              new Request(`${BASE_URL}/${VARIANT_SLUG}`),
              makeContext(VARIANT_SLUG)
            );
            assertErrorResponseInvariants(res, 500, 'generic 500');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to load the size',
            });
          }
        );

        await withStubbedItemSizeRoute(
          {
            itemPage: {
              loadItemSizePanel: async () => {
                throw new RateDataUnavailableError('db', { message: 'boom' });
              },
            },
            isrGuards: {
              isRateDataUnavailableError: () => {
                throw new Error('guard exploded');
              },
            },
          },
          async (route) => {
            const res = await route.GET(
              new Request(`${BASE_URL}/${VARIANT_SLUG}`),
              makeContext(VARIANT_SLUG)
            );
            assertErrorResponseInvariants(res, 500, 'throwing outage guard');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to load the size',
            });
          }
        );

        await withStubbedItemSizeRoute({}, async (route) => {
          const rejectedParamsRes = await route.GET(
            new Request(`${BASE_URL}/${VARIANT_SLUG}`),
            { params: Promise.reject(new Error('synthetic params rejection')) }
          );
          assertErrorResponseInvariants(
            rejectedParamsRes,
            500,
            'rejected context.params'
          );

          const revokedCtx = makeRevokedProxy({
            params: Promise.resolve({ slug: VARIANT_SLUG }),
          });
          const revokedCtxRes = await route.GET(
            new Request(`${BASE_URL}/${VARIANT_SLUG}`),
            revokedCtx
          );
          assertErrorResponseInvariants(
            revokedCtxRes,
            500,
            'revoked Proxy context'
          );
        });
      } finally {
        console.error = origError;
      }
    });
  });

  describe('3. Tightened slug validation (.., trailing dot, control chars, case-insensitive UNSAFE_KEYS)', () => {
    it('rejects traversal, trailing dot, control chars, lone surrogates, and case-variants of UNSAFE_KEYS with 400', async () => {
      const badSlugs: Array<[string, string]> = [
        ['empty', ''],
        ['whitespace only', '   '],
        ['double dot exact', '..'],
        ['double dot embedded', 'iphone..16'],
        ['parent traversal', '../etc/passwd'],
        ['single dot', '.'],
        ['trailing dot', 'iphone-16.'],
        ['lowercase __proto__', '__proto__'],
        ['uppercase __PROTO__', '__PROTO__'],
        ['mixed case __Proto__', '__Proto__'],
        ['lowercase constructor', 'constructor'],
        ['title case Constructor', 'Constructor'],
        ['uppercase CONSTRUCTOR', 'CONSTRUCTOR'],
        ['lowercase prototype', 'prototype'],
        ['uppercase PROTOTYPE', 'PROTOTYPE'],
        ['NUL control char', 'iphone\u000016'],
        ['trailing newline', 'iphone-16\n'],
        ['leading carriage return', '\riphone-16'],
        ['embedded tab', 'iphone\t16'],
        ['lone high surrogate', 'iphone\uD80016'],
        ['lone low surrogate', 'iphone\uDC0016'],
        ['slash', 'bad/slug'],
        ['over 120 chars', 'a'.repeat(121)],
      ];

      let loaderCalls = 0;
      await withStubbedItemSizeRoute(
        {
          itemPage: {
            loadItemSizePanel: async () => {
              loaderCalls += 1;
              return makeBasePanelData();
            },
          },
        },
        async (route) => {
          for (const [label, badSlug] of badSlugs) {
            const res = await route.GET(
              new Request(`${BASE_URL}/safe-path`),
              makeContext(badSlug)
            );
            assertErrorResponseInvariants(res, 400, `bad slug (${label})`);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid product slug',
            });
          }
          assert.equal(loaderCalls, 0);

          // Internal single dot remains valid (e.g. screen size or version).
          const dottedRes = await route.GET(
            new Request(`${BASE_URL}/iphone-16-6.1-inch`),
            makeContext('iphone-16-6.1-inch')
          );
          assert.equal(dottedRes.status, 200);
          assert.equal(
            dottedRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(loaderCalls, 1);
        }
      );
    });
  });

  describe('4. Bounded URL and query parsing (400 INVALID_QUERY) and prototype isolation', () => {
    it('resolves relative /api/... request.url and derives locale from validated URLSearchParams', async () => {
      await withStubbedItemSizeRoute({}, async (route) => {
        const reqEn = {
          url: `/api/v1/rate/item-size/${VARIANT_SLUG}?locale=en-US`,
        } as unknown as Request;
        const resEn = await route.GET(reqEn, makeContext(VARIANT_SLUG));
        assert.equal(resEn.status, 200);
        assert.equal(resEn.headers.get('x-content-type-options'), 'nosniff');
        const bodyEn = (await resEn.json()) as {
          ok: boolean;
          data: { product: { display_name: string } };
        };
        assert.equal(bodyEn.ok, true);
        assert.equal(
          bodyEn.data.product.display_name,
          'Apple iPhone 16 256GB Smartphone'
        );

        const reqUnsupported = {
          url: `/api/v1/rate/item-size/${VARIANT_SLUG}?locale=fr-FR`,
        } as unknown as Request;
        const resUnsupported = await route.GET(
          reqUnsupported,
          makeContext(VARIANT_SLUG)
        );
        assert.equal(resUnsupported.status, 200);
        const bodyUnsupported = (await resUnsupported.json()) as {
          ok: boolean;
          data: { product: { display_name: string } };
        };
        assert.equal(
          bodyUnsupported.data.product.display_name,
          'Dien thoai Apple iPhone 16 256GB'
        );
      });
    });

    it('accepts exact 64 query params and 8192-char URL, and rejects 65 params or 8193-char URL with 400 INVALID_QUERY', async () => {
      await withStubbedItemSizeRoute({}, async (route) => {
        const params64 = Array.from({ length: 64 }, (_, i) => `k${i}=1`).join(
          '&'
        );
        const res64 = await route.GET(
          new NextRequest(`${BASE_URL}/${VARIANT_SLUG}?${params64}`),
          makeContext(VARIANT_SLUG)
        );
        assert.equal(res64.status, 200);

        const params65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join(
          '&'
        );
        const res65Next = await route.GET(
          new NextRequest(`${BASE_URL}/${VARIANT_SLUG}?${params65}`),
          makeContext(VARIANT_SLUG)
        );
        assertErrorResponseInvariants(
          res65Next,
          400,
          '65 query params on NextRequest'
        );
        assert.deepEqual(await res65Next.json(), {
          ok: false,
          error: 'Invalid request query',
          code: 'INVALID_QUERY',
        });

        const res65Url = await route.GET(
          {
            url: `${BASE_URL}/${VARIANT_SLUG}?${params65}`,
          } as unknown as Request,
          makeContext(VARIANT_SLUG)
        );
        assertErrorResponseInvariants(
          res65Url,
          400,
          '65 query params on request.url'
        );
        assert.equal(
          ((await res65Url.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const prefix = `${BASE_URL}/${VARIANT_SLUG}?p=`;
        const exactUrl = prefix + 'a'.repeat(8192 - prefix.length);
        assert.equal(exactUrl.length, 8192);
        const res8192 = await route.GET(
          { url: exactUrl } as unknown as Request,
          makeContext(VARIANT_SLUG)
        );
        assert.equal(res8192.status, 200);

        const overUrl = exactUrl + 'a';
        assert.equal(overUrl.length, 8193);
        const res8193 = await route.GET(
          { url: overUrl } as unknown as Request,
          makeContext(VARIANT_SLUG)
        );
        assertErrorResponseInvariants(res8193, 400, '8193-char request.url');
        assert.equal(
          ((await res8193.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const res8193NextReq = await route.GET(
          new NextRequest(overUrl),
          makeContext(VARIANT_SLUG)
        );
        assertErrorResponseInvariants(
          res8193NextReq,
          400,
          '8193-char NextRequest'
        );
        assert.equal(
          ((await res8193NextReq.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const res8193NextUrl = await route.GET(
          {
            nextUrl: {
              href: overUrl,
              searchParams: new URLSearchParams('locale=en'),
            },
          } as unknown as Request,
          makeContext(VARIANT_SLUG)
        );
        assertErrorResponseInvariants(
          res8193NextUrl,
          400,
          '8193-char nextUrl.href'
        );
        assert.equal(
          ((await res8193NextUrl.json()) as { code: string }).code,
          'INVALID_QUERY'
        );
      });
    });

    it('rejects protocol-relative, malformed, non-HTTP, control-char, and lone-surrogate URLs with 400 INVALID_QUERY', async () => {
      const badUrls: Array<[string, unknown]> = [
        ['protocol-relative //', '//evil.example/api/v1/rate/item-size/x'],
        ['leading space protocol-relative', ' //evil.example/item-size/x'],
        ['backslash protocol-relative /\\', '/\\evil.example/item-size/x'],
        ['leading backslash \\', '\\evil.example/item-size/x'],
        ['malformed bare string', 'not-a-valid-url'],
        ['empty string', ''],
        ['whitespace only', '   '],
        ['non-string url', 12345],
        ['javascript scheme', 'javascript:alert(1)'],
        ['file scheme', 'file:///etc/passwd'],
        [
          'control char CR/LF',
          `${BASE_URL}/${VARIANT_SLUG}?locale=en\r\nX-Inject: 1`,
        ],
        ['NUL byte', `${BASE_URL}/${VARIANT_SLUG}?locale=en\u0000`],
        ['lone high surrogate', `${BASE_URL}/${VARIANT_SLUG}?locale=en\uD800`],
        ['lone low surrogate', `${BASE_URL}/${VARIANT_SLUG}?locale=en\uDC00`],
      ];

      await withStubbedItemSizeRoute({}, async (route) => {
        for (const [label, badUrl] of badUrls) {
          const res = await route.GET(
            { url: badUrl } as unknown as Request,
            makeContext(VARIANT_SLUG)
          );
          assertErrorResponseInvariants(res, 400, label);
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Invalid request query',
            code: 'INVALID_QUERY',
          });
        }
      });
    });

    it('ignores polluted Object.prototype properties on request and nextUrl and survives revoked Proxy request', async () => {
      await withStubbedItemSizeRoute({}, async (route) => {
        await withPollutedObjectProto(
          {
            nextUrl: {
              value: {
                href: '//evil.example/polluted',
                searchParams: new URLSearchParams('locale=en'),
              },
              writable: true,
              enumerable: true,
              configurable: true,
            },
            url: {
              value: '//evil.example/polluted-url',
              writable: true,
              enumerable: true,
              configurable: true,
            },
            searchParams: {
              value: new URLSearchParams('locale=en'),
              writable: true,
              enumerable: true,
              configurable: true,
            },
            href: {
              value: '//evil.example/polluted-href',
              writable: true,
              enumerable: true,
              configurable: true,
            },
            params: {
              value: Promise.resolve({ slug: VARIANT_SLUG }),
              writable: true,
              enumerable: true,
              configurable: true,
            },
          },
          async () => {
            // Empty context ignores polluted Object.prototype.params and returns 400
            const emptyCtxRes = await route.GET(
              new Request(`${BASE_URL}/${VARIANT_SLUG}`),
              {} as unknown as { params: Promise<{ slug: string }> }
            );
            assertErrorResponseInvariants(
              emptyCtxRes,
              400,
              'empty context with polluted Object.prototype.params'
            );

            // Empty request ignores polluted Object.prototype.nextUrl and url, defaults to vi
            const emptyReqRes = await route.GET(
              {} as unknown as Request,
              makeContext(VARIANT_SLUG)
            );
            assert.equal(emptyReqRes.status, 200);
            const emptyBody = (await emptyReqRes.json()) as {
              data: { product: { display_name: string } };
            };
            assert.equal(
              emptyBody.data.product.display_name,
              'Dien thoai Apple iPhone 16 256GB'
            );

            // Request with own nextUrl: {} ignores polluted searchParams/href and reads request.url
            const emptyNextUrlRes = await route.GET(
              {
                nextUrl: {},
                url: `/api/v1/rate/item-size/${VARIANT_SLUG}?locale=en`,
              } as unknown as Request,
              makeContext(VARIANT_SLUG)
            );
            assert.equal(emptyNextUrlRes.status, 200);
            const nextUrlBody = (await emptyNextUrlRes.json()) as {
              data: { product: { display_name: string } };
            };
            assert.equal(
              nextUrlBody.data.product.display_name,
              'Apple iPhone 16 256GB Smartphone'
            );
          }
        );

        const revokedReq = makeRevokedProxy(
          new NextRequest(`${BASE_URL}/${VARIANT_SLUG}?locale=en`)
        );
        const revokedRes = await route.GET(
          revokedReq,
          makeContext(VARIANT_SLUG)
        );
        assert.equal(revokedRes.status, 200);
        assert.equal(
          revokedRes.headers.get('x-content-type-options'),
          'nosniff'
        );
      });
    });
  });

  describe('5. Per-offer isolation and deep payload sanitization', () => {
    it('isolates throwing offer getters and per-offer withPublicOfferReviewRisk failures without 500ing', async () => {
      const realApiHandler =
        require('@/server/rate/api-handler') as typeof import('@/server/rate/api-handler');

      const throwingOffer: Record<string, unknown> = {
        id: 'bad-offer-getter',
        platform: 'shopee',
      };
      Object.defineProperty(throwingOffer, 'merchant', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('merchant getter boom');
        },
      });

      const poisonOffer = {
        ...OFFER_UNANALYSED,
        id: 'poison-offer-id',
      } as unknown as MerchantOffer;

      const nonPlainReturnOffer = {
        ...OFFER_UNANALYSED,
        id: 'non-plain-return-offer',
      } as unknown as MerchantOffer;

      await withStubbedItemSizeRoute(
        {
          itemPage: {
            loadItemSizePanel: async () =>
              makeBasePanelData({
                offers: [
                  OFFER_UNANALYSED,
                  throwingOffer,
                  poisonOffer,
                  nonPlainReturnOffer,
                  'not-an-object',
                  OFFER_ANALYSED,
                ],
              }),
          },
          apiHandler: {
            withPublicOfferReviewRisk: <T extends { id?: string }>(
              offer: T
            ) => {
              if (offer.id === 'poison-offer-id') {
                throw new Error('withPublicOfferReviewRisk boom');
              }
              if (offer.id === 'non-plain-return-offer') {
                return null as unknown as T;
              }
              return realApiHandler.withPublicOfferReviewRisk(offer as never);
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new Request(`${BASE_URL}/${VARIANT_SLUG}`),
            makeContext(VARIANT_SLUG)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              offers: Array<{
                id: string;
                merchant: { review_risk_score: number | null };
              }>;
            };
          };
          assert.equal(body.ok, true);
          assert.deepEqual(
            body.data.offers.map((o) => o.id),
            [OFFER_UNANALYSED.id, OFFER_ANALYSED.id]
          );
          assert.equal(body.data.offers[0]?.merchant.review_risk_score, null);
          assert.equal(body.data.offers[1]?.merchant.review_risk_score, 18);
        }
      );
    });

    it('deeply sanitizes lone surrogates, -0, non-finite numbers, unsafe keys, depth/key caps, cycles, sparse arrays, and emits null-prototype objects', async () => {
      const capturedBodies: unknown[] = [];

      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      // Build nested > 8 depth object
      let deepNode: Record<string, unknown> = { leaf: 'too-deep' };
      for (let i = 0; i < 12; i += 1) {
        deepNode = { nested: deepNode };
      }

      // Build cyclic object
      const cyclic: Record<string, unknown> = { label: 'cycle\uD800root' };
      cyclic.self = cyclic;

      // Build over-cap keys object (300 keys, cap is 256)
      const manyKeys: Record<string, unknown> = {};
      for (let i = 0; i < 300; i += 1) {
        manyKeys[`k${i}`] = i;
      }

      // Build sparse array with hole watch
      const watch = createHoleWatch();
      const sparsePoints = new Array<unknown>(1_000_000);
      sparsePoints[999_999] = {
        date: '2026-12-01\uDC00',
        min_price: -0,
        max_price: Number.NaN,
        avg_price: Number.POSITIVE_INFINITY,
      };
      const trackedPoints = watch.track(sparsePoints);

      const hostileProduct: Record<string, unknown> = {
        id: '11111111-1111-4111-8111-111111115738',
        slug: VARIANT_SLUG,
        name: 'Apple\uD800 iPhone 16\uDC00 256GB',
        display_names: {
          vi: 'iPhone\uD800 16 VI\uDC00',
          en: 'iPhone\uD800 16 EN\uDC00',
        },
        brand: 'Apple\uD800',
        model_key: 'iphone-16',
        image: null,
        zeroVal: -0,
        nanVal: Number.NaN,
        infVal: Number.NEGATIVE_INFINITY,
        Constructor: 'polluted-upper',
        PROTOTYPE: 'polluted-proto',
        'bad\uD800Key': 'val\uDC00',
        deep: deepNode,
        cyclic,
        manyKeys,
      };
      Object.defineProperty(hostileProduct, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });

      const hostileOffer = {
        ...OFFER_UNANALYSED,
        title: 'Offer\uD800 Title\uDC00',
        price_current: -0,
        price_original: Number.POSITIVE_INFINITY,
        Constructor: 'drop-me',
        merchant: {
          ...OFFER_UNANALYSED.merchant,
          name: 'Shopee\uD800 Mall',
          follower_count: -0,
          rating_star: Number.NaN,
        },
      };

      const hostilePanel = makeBasePanelData({
        product: hostileProduct,
        offers: [hostileOffer],
        priceHistory: {
          points: trackedPoints,
          byOffer: {
            offer1: { verdict: 'ok\uD800', delta: -0, bad: Number.NaN },
          },
          lowestEverPrice: -0,
          highestEverPrice: Number.POSITIVE_INFINITY,
          currentMinPrice: Number.NEGATIVE_INFINITY,
          fakeDiscountCount: -0,
          genuineDealCount: 1,
        },
        stats: {
          minPrice: -0,
          maxPrice: Number.NaN,
          sellerCount: 1,
        },
      });
      Object.defineProperty(hostilePanel, 'PROTOTYPE', {
        value: 'should-be-dropped',
        enumerable: true,
        configurable: true,
        writable: true,
      });
      (hostilePanel as unknown as Record<string, unknown>).self = hostilePanel;

      await withStubbedItemSizeRoute(
        {
          itemPage: { loadItemSizePanel: async () => hostilePanel },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const res = await route.GET(
            new Request(`${BASE_URL}/${VARIANT_SLUG}?locale=en`),
            makeContext(VARIANT_SLUG)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          watch.assertNoHoleScan();

          const rawText = await res.text();
          assert.equal(
            HAS_LONE_SURROGATE_RE.test(rawText),
            false,
            'serialized response must contain zero lone UTF-16 surrogates'
          );

          // Verify null-prototype objects and -0 normalization in captured body before JSON serialization
          assert.equal(capturedBodies.length, 1);
          const captured = capturedBodies[0] as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(captured), null);
          const capturedData = captured.data as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(capturedData), null);
          const capturedProduct = capturedData.product as Record<
            string,
            unknown
          >;
          assert.equal(Object.getPrototypeOf(capturedProduct), null);
          assert.equal(Object.is(capturedProduct.zeroVal, 0), true);
          assert.equal(capturedProduct.nanVal, null);
          assert.equal(capturedProduct.infVal, null);
          assert.equal(Object.hasOwn(capturedProduct, '__proto__'), false);
          assert.equal(Object.hasOwn(capturedProduct, 'Constructor'), false);
          assert.equal(Object.hasOwn(capturedProduct, 'PROTOTYPE'), false);
          assert.equal(Object.hasOwn(capturedData, 'PROTOTYPE'), false);
          assert.equal(Object.hasOwn(capturedData, 'self'), false);
          assert.equal(capturedProduct.badKey, 'val');
          assert.equal(capturedProduct.display_name, 'iPhone 16 EN');

          // Key count cap enforced (<= 256)
          const capturedManyKeys = capturedProduct.manyKeys as Record<
            string,
            unknown
          >;
          assert.equal(Object.getPrototypeOf(capturedManyKeys), null);
          assert.ok(Object.keys(capturedManyKeys).length <= 256);

          // Cyclic reference broken safely
          const capturedCyclic = capturedProduct.cyclic as Record<
            string,
            unknown
          >;
          assert.equal(capturedCyclic.label, 'cycleroot');
          assert.equal(Object.hasOwn(capturedCyclic, 'self'), false);

          // Depth cap enforced: leaf at depth > 8 is pruned
          let cur: unknown = capturedProduct.deep;
          let depthReached = 0;
          while (
            cur &&
            typeof cur === 'object' &&
            Object.hasOwn(cur, 'nested')
          ) {
            cur = (cur as Record<string, unknown>).nested;
            depthReached += 1;
          }
          assert.ok(depthReached <= 8, `depth cap exceeded: ${depthReached}`);

          // Stats and priceHistory sanitized (-0 -> 0, NaN/Infinity -> null, lone surrogates stripped)
          const capturedStats = capturedData.stats as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(capturedStats), null);
          assert.equal(Object.is(capturedStats.minPrice, 0), true);
          assert.equal(capturedStats.maxPrice, null);

          const capturedHistory = capturedData.priceHistory as Record<
            string,
            unknown
          >;
          const capturedPoints = capturedHistory.points as Array<
            Record<string, unknown>
          >;
          assert.equal(capturedPoints.length, 1);
          assert.equal(capturedPoints[0]?.date, '2026-12-01');
          assert.equal(Object.is(capturedPoints[0]?.min_price, 0), true);
          assert.equal(capturedPoints[0]?.max_price, null);
          assert.equal(capturedPoints[0]?.avg_price, null);

          // Offer sanitized (-0 -> 0, NaN/Infinity -> null, lone surrogates stripped, unsafe key dropped)
          const capturedOffers = capturedData.offers as Array<
            Record<string, unknown>
          >;
          assert.equal(capturedOffers.length, 1);
          assert.equal(Object.getPrototypeOf(capturedOffers[0]), null);
          assert.equal(capturedOffers[0]?.title, 'Offer Title');
          assert.equal(Object.is(capturedOffers[0]?.price_current, 0), true);
          assert.equal(capturedOffers[0]?.price_original, null);
          assert.equal(Object.hasOwn(capturedOffers[0]!, 'Constructor'), false);
          const capturedMerchant = capturedOffers[0]?.merchant as Record<
            string,
            unknown
          >;
          assert.equal(capturedMerchant.name, 'Shopee Mall');
          assert.equal(Object.is(capturedMerchant.follower_count, 0), true);
          assert.equal(capturedMerchant.rating_star, null);
          assert.equal(capturedMerchant.review_risk_score, null);
        }
      );
    });

    it('preserves the full 1,000-point chronological priceHistory window without dropping newest observations', async () => {
      const points1000 = Array.from({ length: 1_000 }, (_, i) => ({
        date: `2026-01-${String(i + 1).padStart(4, '0')}`,
        min_price: 20_000_000 + i,
      }));
      await withStubbedItemSizeRoute(
        {
          itemPage: {
            loadItemSizePanel: async () =>
              makeBasePanelData({
                priceHistory: {
                  ...makeBasePanelData().priceHistory,
                  points: points1000,
                },
              }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new Request(`${BASE_URL}/${VARIANT_SLUG}`),
            makeContext(VARIANT_SLUG)
          );
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              priceHistory: {
                points: Array<{ date: string; min_price: number }>;
              };
            };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.priceHistory.points.length, 1_000);
          assert.equal(
            body.data.priceHistory.points[999]?.date,
            '2026-01-1000'
          );
          assert.equal(
            body.data.priceHistory.points[999]?.min_price,
            20_000_999
          );
        }
      );
    });
  });
});
