import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextResponse } from 'next/server';
import type { MerchantOffer } from '@/lib/rate-api';
import type { ItemSizePanelData } from '@/lib/item-size-panel';
import * as itemSizeRoute from '../item-size/[slug]/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/item-size';
const VARIANT_SLUG = 'iphone-16-256gb';

function makeOffer(index: number): MerchantOffer {
  const padded = String(index).padStart(4, '0');
  return {
    id: `offer-${padded}`,
    platform: 'shopee',
    title: `iPhone 16 256GB Offer ${padded}`,
    price_current: 21_000_000 + index * 1_000,
    price_original: 24_990_000,
    stock: 5,
    rating_star: 4.9,
    rating_count: 20,
    url: `https://shopee.vn/iphone-16-256gb-${padded}`,
    availability: 'in_stock',
    observed_at: '2026-12-01T00:00:00.000Z',
    merchant: {
      id: `merchant-${padded}`,
      name: `Shop ${padded}`,
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      follower_count: 1_000,
      location: 'Ho Chi Minh',
      risk_score: 5,
      dosafe_risk_score: 0,
      review_risk_score: 14,
      review_risk_breakdown: { total_reviews: index % 2 === 0 ? 0 : 12 },
    },
  } as unknown as MerchantOffer;
}

function makeBasePanelData(
  overrides: Record<string, unknown> = {}
): ItemSizePanelData {
  return {
    product: {
      id: '11111111-1111-4111-8111-111111115768',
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
    offers: [makeOffer(0)],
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
      lowestEverMerchant: 'Shop 0000',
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

describe('Wave 178: /api/v1/rate/item-size/[slug] 500-offer & 512-byOffer caps and non-object context guard (DOS/Rate#5768)', () => {
  it('keeps GET and OPTIONS as the only route exports', () => {
    assert.deepEqual(Object.keys(itemSizeRoute).sort(), ['GET', 'OPTIONS']);
  });

  describe('1. MAX_ITEM_SIZE_OFFERS raised to 500', () => {
    it('preserves all 500 offers intact and truncates the 501st offer', async () => {
      const offers500 = Array.from({ length: 500 }, (_, i) => makeOffer(i));
      await withStubbedItemSizeRoute(
        {
          itemPage: {
            loadItemSizePanel: async () =>
              makeBasePanelData({ offers: offers500 }),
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
          assert.equal(body.data.offers.length, 500);
          assert.equal(body.data.offers[0]?.id, 'offer-0000');
          assert.equal(body.data.offers[499]?.id, 'offer-0499');
          assert.equal(body.data.offers[0]?.merchant.review_risk_score, null);
          assert.equal(body.data.offers[499]?.merchant.review_risk_score, 14);
        }
      );

      const offers501 = Array.from({ length: 501 }, (_, i) => makeOffer(i));
      await withStubbedItemSizeRoute(
        {
          itemPage: {
            loadItemSizePanel: async () =>
              makeBasePanelData({ offers: offers501 }),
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
            data: { offers: Array<{ id: string }> };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.offers.length, 500);
          assert.equal(body.data.offers[499]?.id, 'offer-0499');
          assert.equal(
            body.data.offers.some((offer) => offer.id === 'offer-0500'),
            false
          );
        }
      );
    });
  });

  describe('2. priceHistory.byOffer 512-key cap vs generic 256-key cap', () => {
    it('preserves 500 offers and all 500 priceHistory.byOffer entries intact with null-prototype sanitization', async () => {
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

      const offers500 = Array.from({ length: 500 }, (_, i) => makeOffer(i));
      const byOffer500: Record<string, unknown> = {};
      for (let i = 0; i < 500; i += 1) {
        const id = `offer-${String(i).padStart(4, '0')}`;
        byOffer500[id] = {
          product_id: id,
          verdict: i === 499 ? 'genuine\uD800_deal' : 'normal_price',
          delta: i === 0 ? -0 : i,
        };
      }

      await withStubbedItemSizeRoute(
        {
          itemPage: {
            loadItemSizePanel: async () =>
              makeBasePanelData({
                offers: offers500,
                priceHistory: {
                  ...makeBasePanelData().priceHistory,
                  byOffer: byOffer500,
                },
              }),
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const res = await route.GET(
            new Request(`${BASE_URL}/${VARIANT_SLUG}`),
            makeContext(VARIANT_SLUG)
          );
          assert.equal(res.status, 200);
          assert.equal(capturedBodies.length, 1);

          const capturedData = (capturedBodies[0] as Record<string, unknown>)
            .data as Record<string, unknown>;
          const capturedHistory = capturedData.priceHistory as Record<
            string,
            unknown
          >;
          const capturedByOffer = capturedHistory.byOffer as Record<
            string,
            Record<string, unknown>
          >;
          assert.equal(Object.getPrototypeOf(capturedByOffer), null);
          assert.equal(Object.keys(capturedByOffer).length, 500);
          assert.equal(
            Object.is(capturedByOffer['offer-0000']?.delta, 0),
            true
          );
          assert.equal(capturedByOffer['offer-0499']?.verdict, 'genuine_deal');

          const body = (await res.json()) as {
            ok: boolean;
            data: {
              offers: Array<{ id: string }>;
              priceHistory: {
                byOffer: Record<
                  string,
                  { product_id: string; verdict: string }
                >;
              };
            };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.offers.length, 500);
          assert.equal(Object.keys(body.data.priceHistory.byOffer).length, 500);
          assert.equal(
            body.data.priceHistory.byOffer['offer-0499']?.product_id,
            'offer-0499'
          );
        }
      );
    });

    it('caps priceHistory.byOffer at 512 keys while keeping generic records and nested byOffer objects capped at 256', async () => {
      const byOfferOverCap: Record<string, unknown> = {};
      Object.defineProperty(byOfferOverCap, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });
      byOfferOverCap.Constructor = { shouldDrop: true };

      const nestedOverCap: Record<string, number> = {};
      for (let i = 0; i < 300; i += 1) {
        nestedOverCap[`nk${i}`] = i;
      }

      for (let i = 0; i < 520; i += 1) {
        const id = `offer-${String(i).padStart(4, '0')}`;
        byOfferOverCap[id] =
          i === 0
            ? { product_id: id, extra: nestedOverCap }
            : { product_id: id };
      }

      const genericOverCap: Record<string, number> = {};
      const nonPriceHistoryByOffer: Record<string, number> = {};
      for (let i = 0; i < 300; i += 1) {
        genericOverCap[`gk${i}`] = i;
        nonPriceHistoryByOffer[`bo${i}`] = i;
      }

      const base = makeBasePanelData();
      const panel = makeBasePanelData({
        product: {
          ...base.product,
          genericOverCap,
          byOffer: nonPriceHistoryByOffer,
        },
        priceHistory: {
          ...base.priceHistory,
          byOffer: byOfferOverCap,
        },
        radarSignal: {
          ...base.radarSignal,
          priceHistory: {
            byOffer: nonPriceHistoryByOffer,
          },
        },
      });

      await withStubbedItemSizeRoute(
        { itemPage: { loadItemSizePanel: async () => panel } },
        async (route) => {
          const res = await route.GET(
            new Request(`${BASE_URL}/${VARIANT_SLUG}`),
            makeContext(VARIANT_SLUG)
          );
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              product: {
                genericOverCap: Record<string, number>;
                byOffer: Record<string, number>;
              };
              priceHistory: {
                byOffer: Record<
                  string,
                  { product_id: string; extra?: Record<string, number> }
                >;
              };
              radarSignal: {
                priceHistory: {
                  byOffer: Record<string, number>;
                };
              };
            };
          };
          assert.equal(body.ok, true);

          // Top-level priceHistory.byOffer preserves exactly 512 safe entries and drops unsafe keys
          const byOfferKeys = Object.keys(body.data.priceHistory.byOffer);
          assert.equal(byOfferKeys.length, 512);
          assert.equal(
            Object.hasOwn(body.data.priceHistory.byOffer, '__proto__'),
            false
          );
          assert.equal(
            Object.hasOwn(body.data.priceHistory.byOffer, 'Constructor'),
            false
          );
          assert.equal(
            body.data.priceHistory.byOffer['offer-0511']?.product_id,
            'offer-0511'
          );
          assert.equal(
            Object.hasOwn(body.data.priceHistory.byOffer, 'offer-0512'),
            false
          );

          // Children inside priceHistory.byOffer[offerId] stay capped at 256
          assert.equal(
            Object.keys(
              body.data.priceHistory.byOffer['offer-0000']?.extra ?? {}
            ).length,
            256
          );

          // Generic records and non-root byOffer maps stay capped at 256
          assert.equal(
            Object.keys(body.data.product.genericOverCap).length,
            256
          );
          assert.equal(Object.keys(body.data.product.byOffer).length, 256);
          assert.equal(
            Object.keys(body.data.radarSignal.priceHistory.byOffer).length,
            256
          );
        }
      );
    });
  });

  describe('3. Non-object context guard (400) vs rejected params and revoked Proxy context (500)', () => {
    it('returns 400 Invalid product slug with no-store and nosniff for undefined, null, primitives, and arrays', async () => {
      let loaderCalls = 0;
      const arrayWithParams = [] as unknown as {
        params?: Promise<{ slug: string }>;
      };
      arrayWithParams.params = Promise.resolve({ slug: VARIANT_SLUG });

      const nonObjectContexts: Array<[string, unknown]> = [
        ['undefined context', undefined],
        ['null context', null],
        ['string primitive context', VARIANT_SLUG],
        ['number primitive context', 42],
        ['boolean primitive context', true],
        ['bigint primitive context', BigInt(1)],
        ['symbol primitive context', Symbol('ctx')],
        ['empty array context', []],
        ['array with slug object context', [{ slug: VARIANT_SLUG }]],
        ['array with own params property', arrayWithParams],
      ];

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
          type RouteCtx = Parameters<typeof route.GET>[1];
          for (const [label, ctx] of nonObjectContexts) {
            const res = await route.GET(
              new Request(`${BASE_URL}/${VARIANT_SLUG}`),
              ctx as RouteCtx
            );
            assertErrorResponseInvariants(res, 400, label);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid product slug',
            });
          }

          await withPollutedObjectProto(
            {
              params: {
                value: Promise.resolve({ slug: VARIANT_SLUG }),
                writable: true,
                enumerable: true,
                configurable: true,
              },
            },
            async () => {
              for (const [label, ctx] of nonObjectContexts) {
                const res = await route.GET(
                  new Request(`${BASE_URL}/${VARIANT_SLUG}`),
                  ctx as RouteCtx
                );
                assertErrorResponseInvariants(
                  res,
                  400,
                  `${label} (with polluted Object.prototype.params)`
                );
                assert.deepEqual(await res.json(), {
                  ok: false,
                  error: 'Invalid product slug',
                });
              }
            }
          );

          assert.equal(loaderCalls, 0);
        }
      );
    });

    it('keeps rejected context.params and revoked Proxy context returning 500 with no-store and nosniff', async () => {
      const origError = console.error;
      console.error = () => undefined;
      try {
        await withStubbedItemSizeRoute({}, async (route) => {
          const rejectedRes = await route.GET(
            new Request(`${BASE_URL}/${VARIANT_SLUG}`),
            { params: Promise.reject(new Error('params rejected')) }
          );
          assertErrorResponseInvariants(
            rejectedRes,
            500,
            'rejected context.params'
          );
          assert.deepEqual(await rejectedRes.json(), {
            ok: false,
            error: 'Failed to load the size',
          });

          const revokedCtx = makeRevokedProxy({
            params: Promise.resolve({ slug: VARIANT_SLUG }),
          });
          const revokedRes = await route.GET(
            new Request(`${BASE_URL}/${VARIANT_SLUG}`),
            revokedCtx
          );
          assertErrorResponseInvariants(
            revokedRes,
            500,
            'revoked Proxy context'
          );
          assert.deepEqual(await revokedRes.json(), {
            ok: false,
            error: 'Failed to load the size',
          });
        });
      } finally {
        console.error = origError;
      }
    });
  });
});
