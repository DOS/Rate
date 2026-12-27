import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import type * as extensionLookupRoute from '../extension/lookup/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/extension/lookup';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=30, stale-while-revalidate=120';
const MASTER_ID = '22222222-2222-4222-8222-222222222182';

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  return `198.51.100.${(ipSeq % 200) + 10}`;
}

function makeOffer(index: number): Record<string, unknown> {
  const id = `offer-${String(index).padStart(4, '0')}`;
  return {
    id,
    platform: index % 2 === 0 ? 'cellphones' : 'fptshop',
    title: `Apple iPhone 16 128GB #${index}`,
    price_current: 20_000_000 + index * 10_000,
    merchant: {
      id: `merchant-${index}`,
      name: `Shop ${index}`,
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 0 },
      dosafe_risk_score: 0,
      dosafe_risk_known: false,
    },
  };
}

function makePricePoint(
  index: number,
  source: 'observation' | 'live_listing'
): Record<string, unknown> {
  return {
    id: `pt-${String(index).padStart(4, '0')}`,
    observed_at: new Date(
      Date.UTC(2026, 0, 1) + index * 3_600_000
    ).toISOString(),
    price: 21_000_000 + index * 1_000,
    source,
  };
}

function makeBaseLookupResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    found: true,
    entityType: 'product',
    categorySlug: 'smartphones',
    currency: 'VND',
    productDetailUrl: '/smartphones/apple-iphone-16-128gb',
    leaderboardUrl: '/leaderboard?cat=smartphones',
    masterProduct: {
      id: MASTER_ID,
      slug: 'apple-iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      brand: 'Apple',
      model: 'iPhone 16',
      status: 'published',
      rating_score: 4.35,
      user_rating_weighted: 4.4,
      authentic_review_count: 18,
      total_reviews: 20,
      specifications: { category_slug: 'smartphones' },
    },
    item: {
      id: MASTER_ID,
      slug: 'apple-iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      brand: 'Apple',
      model: 'iPhone 16',
      category_slug: 'smartphones',
    },
    matchedOffer: makeOffer(0),
    allOffers: [makeOffer(0)],
    topCheaperOffers: [makeOffer(1)],
    merchantProfile: {
      id: 'merchant-0',
      name: 'Shop 0',
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 0 },
      dosafe_risk_score: 0,
      dosafe_risk_known: false,
    },
    priceHistory: {
      lowestEverPrice: 20_000_000,
      highestEverPrice: 24_990_000,
      points: [],
      byOffer: {},
    },
    ...overrides,
  };
}

interface ExtensionLookupRouteStubs {
  serverRate?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedExtensionLookupRoute(
  stubs: ExtensionLookupRouteStubs,
  fn: (route: typeof extensionLookupRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../extension/lookup/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultServerRate = {
    lookupExtensionProduct: async () => makeBaseLookupResult(),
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
    if (req === '@/server/rate') {
      return { ...realServerRate, ...defaultServerRate, ...stubs.serverRate };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof extensionLookupRoute;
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

describe('Wave 182: /api/v1/rate/extension/lookup priceHistory.byOffer (512) and points (1,536 tail) caps (DOS/Rate#5820)', () => {
  it('keeps route source free of Unicode em-dashes and en-dashes', () => {
    const routeFile = join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      'extension',
      'lookup',
      'route.ts'
    );
    const src = readFileSync(routeFile, 'utf8');
    assert.equal(/[\u2013\u2014]/.test(src), false);
  });

  describe('1. priceHistory.byOffer 512-key cap vs generic 256-key cap', () => {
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
          delta: i === 0 ? -0 : i === 1 ? Number.NaN : i,
        };
      }

      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () =>
              makeBaseLookupResult({
                allOffers: offers500,
                priceHistory: {
                  lowestEverPrice: 20_000_000,
                  highestEverPrice: 24_990_000,
                  points: [],
                  byOffer: byOffer500,
                },
              }),
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?title=Apple+iPhone+16+128GB&mode=full`,
              {
                headers: { 'x-forwarded-for': nextIp() },
              }
            )
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(capturedBodies.length, 1);

          const capturedEnvelope = capturedBodies[0] as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(capturedEnvelope), null);
          const capturedData = capturedEnvelope.data as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(capturedData), null);
          const capturedHistory = capturedData.priceHistory as Record<
            string,
            unknown
          >;
          assert.equal(Object.getPrototypeOf(capturedHistory), null);
          const capturedByOffer = capturedHistory.byOffer as Record<
            string,
            Record<string, unknown>
          >;
          assert.equal(Object.getPrototypeOf(capturedByOffer), null);
          assert.equal(Object.keys(capturedByOffer).length, 500);
          assert.equal(
            Object.getPrototypeOf(capturedByOffer['offer-0499']),
            null
          );
          assert.equal(
            Object.is(capturedByOffer['offer-0000']?.delta, 0),
            true
          );
          assert.equal(capturedByOffer['offer-0001']?.delta, null);
          assert.equal(capturedByOffer['offer-0499']?.verdict, 'genuine_deal');

          const rawText = await res.text();
          assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
          const body = JSON.parse(rawText) as {
            ok: boolean;
            data: {
              allOffers: Array<{ id: string }>;
              priceHistory: {
                byOffer: Record<
                  string,
                  { product_id: string; verdict: string }
                >;
              };
            };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.allOffers.length, 500);
          assert.equal(Object.keys(body.data.priceHistory.byOffer).length, 500);
          assert.equal(
            body.data.priceHistory.byOffer['offer-0000']?.product_id,
            'offer-0000'
          );
          assert.equal(
            body.data.priceHistory.byOffer['offer-0499']?.product_id,
            'offer-0499'
          );
          assert.equal(
            body.data.priceHistory.byOffer['offer-0499']?.verdict,
            'genuine_deal'
          );
        }
      );
    });

    it('caps priceHistory.byOffer at 512 safe keys while keeping generic objects and non-root byOffer maps capped at 256', async () => {
      const byOfferOverCap: Record<string, unknown> = {};
      Object.defineProperty(byOfferOverCap, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });
      byOfferOverCap.Constructor = { shouldDrop: true };
      byOfferOverCap.prototype = { shouldDrop: true };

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

      const base = makeBaseLookupResult();
      const payload = makeBaseLookupResult({
        genericOverCap,
        byOffer: nonPriceHistoryByOffer,
        masterProduct: {
          ...(base.masterProduct as Record<string, unknown>),
          genericOverCap,
          byOffer: nonPriceHistoryByOffer,
        },
        priceHistory: {
          lowestEverPrice: 20_000_000,
          highestEverPrice: 24_990_000,
          points: [],
          byOffer: byOfferOverCap,
          extraMap: genericOverCap,
          priceHistory: {
            byOffer: nonPriceHistoryByOffer,
          },
        },
        radarSignal: {
          priceHistory: {
            byOffer: nonPriceHistoryByOffer,
          },
        },
      });

      await withStubbedExtensionLookupRoute(
        { serverRate: { lookupExtensionProduct: async () => payload } },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?title=Apple+iPhone+16+128GB&mode=full`,
              {
                headers: { 'x-forwarded-for': nextIp() },
              }
            )
          );
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              genericOverCap: Record<string, number>;
              byOffer: Record<string, number>;
              masterProduct: {
                genericOverCap: Record<string, number>;
                byOffer: Record<string, number>;
              };
              priceHistory: {
                byOffer: Record<
                  string,
                  { product_id: string; extra?: Record<string, number> }
                >;
                extraMap: Record<string, number>;
                priceHistory: {
                  byOffer: Record<string, number>;
                };
              };
              radarSignal: {
                priceHistory: {
                  byOffer: Record<string, number>;
                };
              };
            };
          };
          assert.equal(body.ok, true);

          // Top-level priceHistory.byOffer keeps exactly 512 safe keys and drops unsafe keys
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
            Object.hasOwn(body.data.priceHistory.byOffer, 'prototype'),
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
          assert.equal(Object.keys(body.data.genericOverCap).length, 256);
          assert.equal(Object.keys(body.data.byOffer).length, 256);
          assert.equal(
            Object.keys(body.data.masterProduct.genericOverCap).length,
            256
          );
          assert.equal(
            Object.keys(body.data.masterProduct.byOffer).length,
            256
          );
          assert.equal(
            Object.keys(body.data.priceHistory.extraMap).length,
            256
          );
          assert.equal(
            Object.keys(body.data.priceHistory.priceHistory.byOffer).length,
            256
          );
          assert.equal(
            Object.keys(body.data.radarSignal.priceHistory.byOffer).length,
            256
          );
        }
      );
    });
  });

  describe('2. priceHistory.points 1,536-item cap with newest-tail preservation vs generic 1,024-item cap', () => {
    it('preserves 1,500 chronological points (1,000 observations + 500 live_listing) intact', async () => {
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

      const points1500 = Array.from({ length: 1_500 }, (_, i) => {
        const pt = makePricePoint(
          i,
          i < 1_000 ? 'observation' : 'live_listing'
        );
        if (i === 0) {
          pt.delta = -0;
        }
        if (i === 1_499) {
          pt.label = 'live\uD800_tail';
          pt.badMetric = Number.POSITIVE_INFINITY;
        }
        return pt;
      });

      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () =>
              makeBaseLookupResult({
                priceHistory: {
                  lowestEverPrice: 20_000_000,
                  highestEverPrice: 24_990_000,
                  points: points1500,
                  byOffer: {},
                },
              }),
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?title=Apple+iPhone+16+128GB&mode=full`,
              {
                headers: { 'x-forwarded-for': nextIp() },
              }
            )
          );
          assert.equal(res.status, 200);
          assert.equal(capturedBodies.length, 1);

          const capturedData = (capturedBodies[0] as Record<string, unknown>)
            .data as Record<string, unknown>;
          const capturedHistory = capturedData.priceHistory as Record<
            string,
            unknown
          >;
          const capturedPoints = capturedHistory.points as Array<
            Record<string, unknown>
          >;
          assert.equal(capturedPoints.length, 1_500);
          assert.equal(Object.getPrototypeOf(capturedPoints[0]), null);
          assert.equal(Object.getPrototypeOf(capturedPoints[1_499]), null);
          assert.equal(Object.is(capturedPoints[0]?.delta, 0), true);
          assert.equal(capturedPoints[1_499]?.label, 'live_tail');
          assert.equal(capturedPoints[1_499]?.badMetric, null);

          const rawText = await res.text();
          assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
          const body = JSON.parse(rawText) as {
            ok: boolean;
            data: {
              priceHistory: {
                points: Array<{ id: string; source: string; label?: string }>;
              };
            };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.priceHistory.points.length, 1_500);
          assert.equal(body.data.priceHistory.points[0]?.id, 'pt-0000');
          assert.equal(body.data.priceHistory.points[0]?.source, 'observation');
          assert.equal(body.data.priceHistory.points[999]?.id, 'pt-0999');
          assert.equal(
            body.data.priceHistory.points[999]?.source,
            'observation'
          );
          assert.equal(body.data.priceHistory.points[1_000]?.id, 'pt-1000');
          assert.equal(
            body.data.priceHistory.points[1_000]?.source,
            'live_listing'
          );
          assert.equal(body.data.priceHistory.points[1_499]?.id, 'pt-1499');
          assert.equal(
            body.data.priceHistory.points[1_499]?.source,
            'live_listing'
          );
          assert.equal(
            body.data.priceHistory.points[1_499]?.label,
            'live_tail'
          );
        }
      );
    });

    it('preserves exact 1,536 points, retains newest 1,536 tail on overflow, and keeps generic arrays head-capped at 1,024', async () => {
      // 1) Exact boundary: 1,536 points
      const exactPoints = Array.from({ length: 1_536 }, (_, i) =>
        makePricePoint(i, i < 1_036 ? 'observation' : 'live_listing')
      );
      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () =>
              makeBaseLookupResult({
                priceHistory: {
                  lowestEverPrice: 20_000_000,
                  highestEverPrice: 24_990_000,
                  points: exactPoints,
                  byOffer: {},
                },
              }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?title=Apple+iPhone+16+128GB&mode=full`,
              {
                headers: { 'x-forwarded-for': nextIp() },
              }
            )
          );
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            ok: boolean;
            data: { priceHistory: { points: Array<{ id: string }> } };
          };
          assert.equal(body.data.priceHistory.points.length, 1_536);
          assert.equal(body.data.priceHistory.points[0]?.id, 'pt-0000');
          assert.equal(body.data.priceHistory.points[1_535]?.id, 'pt-1535');
        }
      );

      // 1b) Exact +1 overflow boundary: 1,537 points -> drops only pt-0000, keeps pt-0001..pt-1536
      const plusOnePoints = Array.from({ length: 1_537 }, (_, i) =>
        makePricePoint(i, i < 1_037 ? 'observation' : 'live_listing')
      );
      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () =>
              makeBaseLookupResult({
                priceHistory: {
                  lowestEverPrice: 20_000_000,
                  highestEverPrice: 24_990_000,
                  points: plusOnePoints,
                  byOffer: {},
                },
              }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?title=Apple+iPhone+16+128GB&mode=full`,
              {
                headers: { 'x-forwarded-for': nextIp() },
              }
            )
          );
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            ok: boolean;
            data: { priceHistory: { points: Array<{ id: string }> } };
          };
          assert.equal(body.data.priceHistory.points.length, 1_536);
          assert.equal(body.data.priceHistory.points[0]?.id, 'pt-0001');
          assert.equal(body.data.priceHistory.points[1_535]?.id, 'pt-1536');
        }
      );

      // 2) Overflow: 1,700 points -> newest 1,536 retained (indices 164..1699)
      const overflowPoints = Array.from({ length: 1_700 }, (_, i) => {
        const pt = makePricePoint(
          i,
          i < 1_200 ? 'observation' : 'live_listing'
        );
        if (i === 164) {
          pt.tags = Array.from({ length: 1_200 }, (_, j) => j);
        }
        return pt;
      });
      const genericArray1200 = Array.from({ length: 1_200 }, (_, i) => i);

      const base = makeBaseLookupResult();
      const overflowPayload = makeBaseLookupResult({
        genericArray: genericArray1200,
        points: genericArray1200,
        masterProduct: {
          ...(base.masterProduct as Record<string, unknown>),
          points: genericArray1200,
        },
        priceHistory: {
          lowestEverPrice: 20_000_000,
          highestEverPrice: 24_990_000,
          points: overflowPoints,
          byOffer: {},
          otherArray: genericArray1200,
          priceHistory: {
            points: genericArray1200,
          },
        },
        radarSignal: {
          priceHistory: {
            points: genericArray1200,
          },
        },
      });

      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () => overflowPayload,
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?title=Apple+iPhone+16+128GB&mode=full`,
              {
                headers: { 'x-forwarded-for': nextIp() },
              }
            )
          );
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              genericArray: number[];
              points: number[];
              masterProduct: { points: number[] };
              priceHistory: {
                points: Array<{ id: string; source: string; tags?: number[] }>;
                otherArray: number[];
                priceHistory: { points: number[] };
              };
              radarSignal: {
                priceHistory: { points: number[] };
              };
            };
          };
          assert.equal(body.ok, true);

          // Top-level priceHistory.points retains newest 1,536 tail slice in chronological order
          const pts = body.data.priceHistory.points;
          assert.equal(pts.length, 1_536);
          assert.equal(pts[0]?.id, 'pt-0164');
          assert.equal(pts[0]?.source, 'observation');
          assert.equal(pts[1_035]?.id, 'pt-1199');
          assert.equal(pts[1_035]?.source, 'observation');
          assert.equal(pts[1_036]?.id, 'pt-1200');
          assert.equal(pts[1_036]?.source, 'live_listing');
          assert.equal(pts[1_535]?.id, 'pt-1699');
          assert.equal(pts[1_535]?.source, 'live_listing');

          // Nested array inside a retained point stays head-capped at 1,024
          assert.equal(pts[0]?.tags?.length, 1_024);
          assert.equal(pts[0]?.tags?.[0], 0);
          assert.equal(pts[0]?.tags?.[1_023], 1_023);

          // Generic and non-root arrays stay head-capped at 1,024 (0..1023)
          for (const [label, arr] of [
            ['data.genericArray', body.data.genericArray],
            ['data.points', body.data.points],
            ['data.masterProduct.points', body.data.masterProduct.points],
            ['data.priceHistory.otherArray', body.data.priceHistory.otherArray],
            [
              'data.priceHistory.priceHistory.points',
              body.data.priceHistory.priceHistory.points,
            ],
            [
              'data.radarSignal.priceHistory.points',
              body.data.radarSignal.priceHistory.points,
            ],
          ] as const) {
            assert.equal(arr.length, 1_024, `${label} length`);
            assert.equal(arr[0], 0, `${label} head[0]`);
            assert.equal(arr[1_023], 1_023, `${label} head[1023]`);
          }
        }
      );
    });

    it('handles sparse priceHistory.points overflow without scanning holes and preserves newest tail', async () => {
      const holeWatch = createHoleWatch();
      const sparsePoints = new Array<unknown>(1_000_000);
      for (let i = 0; i < 1_600; i += 1) {
        const sparseIndex = i * 600;
        sparsePoints[sparseIndex] = makePricePoint(
          i,
          i < 1_100 ? 'observation' : 'live_listing'
        );
      }
      const trackedPoints = holeWatch.track(sparsePoints);

      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () =>
              makeBaseLookupResult({
                priceHistory: {
                  lowestEverPrice: 20_000_000,
                  highestEverPrice: 24_990_000,
                  points: trackedPoints,
                  byOffer: {},
                },
              }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?title=Apple+iPhone+16+128GB&mode=full`,
              {
                headers: { 'x-forwarded-for': nextIp() },
              }
            )
          );
          assert.equal(res.status, 200);
          // 1,536 retained tail entries * 2 reads (Object.hasOwn + index access) = 3,072
          // vs 1,000,000 sparse slots; verifies neither holes nor dropped head entries are read.
          holeWatch.assertNoHoleScan(1_536 * 3);

          const body = (await res.json()) as {
            ok: boolean;
            data: {
              priceHistory: { points: Array<{ id: string; source: string }> };
            };
          };
          assert.equal(body.data.priceHistory.points.length, 1_536);
          assert.equal(body.data.priceHistory.points[0]?.id, 'pt-0064');
          assert.equal(body.data.priceHistory.points[1_535]?.id, 'pt-1599');
          assert.equal(
            body.data.priceHistory.points[1_535]?.source,
            'live_listing'
          );
        }
      );
    });

    it('enforces generic caps when priceHistory.byOffer is an array or priceHistory.points is an object', async () => {
      const arrayByOffer = Array.from({ length: 1_200 }, (_, i) => i);
      const recordPoints: Record<string, number> = {};
      for (let i = 0; i < 300; i += 1) {
        recordPoints[`p${i}`] = i;
      }

      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () =>
              makeBaseLookupResult({
                priceHistory: {
                  byOffer: arrayByOffer,
                  points: recordPoints,
                },
              }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?title=Apple+iPhone+16+128GB&mode=full`,
              {
                headers: { 'x-forwarded-for': nextIp() },
              }
            )
          );
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              priceHistory: {
                byOffer: number[];
                points: Record<string, number>;
              };
            };
          };
          assert.equal(body.data.priceHistory.byOffer.length, 1_024);
          assert.equal(body.data.priceHistory.byOffer[0], 0);
          assert.equal(body.data.priceHistory.byOffer[1_023], 1_023);
          assert.equal(Object.keys(body.data.priceHistory.points).length, 256);
        }
      );
    });

    it('drops undefined, non-JSON values, and throwing getters safely inside an overflow tail window', async () => {
      const mixedPoints: unknown[] = Array.from({ length: 1_550 }, (_, i) =>
        makePricePoint(i, i < 1_050 ? 'observation' : 'live_listing')
      );
      mixedPoints[1_540] = undefined;
      mixedPoints[1_541] = () => 'fn';
      mixedPoints[1_542] = Symbol('sym');
      mixedPoints[1_543] = BigInt(42);
      mixedPoints[1_544] = new Date(Date.UTC(2026, 0, 1));
      Object.defineProperty(mixedPoints, 1_545, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('throwing tail getter');
        },
      });

      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () =>
              makeBaseLookupResult({
                priceHistory: {
                  lowestEverPrice: 20_000_000,
                  highestEverPrice: 24_990_000,
                  points: mixedPoints,
                  byOffer: {},
                },
              }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?title=Apple+iPhone+16+128GB&mode=full`,
              {
                headers: { 'x-forwarded-for': nextIp() },
              }
            )
          );
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            ok: boolean;
            data: { priceHistory: { points: Array<{ id: string }> } };
          };
          // Tail window covers 14..1549 (1,536 indices); 6 invalid tail entries dropped -> 1,530 valid points
          assert.equal(body.data.priceHistory.points.length, 1_530);
          assert.equal(body.data.priceHistory.points[0]?.id, 'pt-0014');
          assert.equal(body.data.priceHistory.points[1_529]?.id, 'pt-1549');
        }
      );
    });

    it('keeps depth-0 sanitizeJsonValue callers (400 capabilities) on generic 256/1,024 head-capped limits', async () => {
      const capByOffer: Record<string, number> = {};
      for (let i = 0; i < 300; i += 1) {
        capByOffer[`k${i}`] = i;
      }
      const capPoints = Array.from({ length: 1_200 }, (_, i) => i);

      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            EXTENSION_CAPABILITY_MATRIX: {
              priceHistory: {
                byOffer: capByOffer,
                points: capPoints,
              },
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(BASE_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 400);
          const body = (await res.json()) as {
            ok: boolean;
            capabilities: {
              priceHistory: {
                byOffer: Record<string, number>;
                points: number[];
              };
            };
          };
          assert.equal(body.ok, false);
          assert.equal(
            Object.keys(body.capabilities.priceHistory.byOffer).length,
            256
          );
          assert.equal(body.capabilities.priceHistory.points.length, 1_024);
          assert.equal(body.capabilities.priceHistory.points[0], 0);
          assert.equal(body.capabilities.priceHistory.points[1_023], 1_023);
        }
      );
    });
  });

  describe('3. Cycle resilience, DAG preservation, throwing getters, and prototype isolation on priceHistory', () => {
    it('breaks cycles, preserves DAG nodes, skips throwing getters, and ignores polluted Object.prototype', async () => {
      const sharedMeta = { currency: 'VND', badge: 'live\uDC00' };
      const byOffer: Record<string, unknown> = {
        'offer-0001': { product_id: 'offer-0001', meta: sharedMeta },
      };
      Object.defineProperty(byOffer, 'badGetter', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('exploding byOffer getter');
        },
      });

      const point0: Record<string, unknown> = {
        id: 'pt-0000',
        price: 21_000_000,
        meta: sharedMeta,
      };
      const points: unknown[] = [point0];
      Object.defineProperty(points, 1, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('exploding points getter');
        },
      });
      points[2] = { id: 'pt-0002', price: 20_500_000, meta: sharedMeta };

      const priceHistory: Record<string, unknown> = {
        lowestEverPrice: 20_500_000,
        points,
        byOffer,
      };
      const result = makeBaseLookupResult({ priceHistory });
      byOffer.selfCycle = byOffer;
      byOffer.historyCycle = priceHistory;
      byOffer.rootCycle = result;
      point0.selfCycle = point0;
      point0.pointsCycle = points;
      point0.rootCycle = result;

      await withStubbedExtensionLookupRoute(
        { serverRate: { lookupExtensionProduct: async () => result } },
        async (route) => {
          await withPollutedObjectProto(
            {
              priceHistory: {
                value: { poisoned: true },
                writable: true,
                enumerable: true,
                configurable: true,
              },
              byOffer: {
                value: { poisoned: true },
                writable: true,
                enumerable: true,
                configurable: true,
              },
              points: {
                value: [{ poisoned: true }],
                writable: true,
                enumerable: true,
                configurable: true,
              },
            },
            async () => {
              const res = await route.GET(
                new NextRequest(
                  `${BASE_URL}?title=Apple+iPhone+16+128GB&mode=full`,
                  { headers: { 'x-forwarded-for': nextIp() } }
                )
              );
              assert.equal(res.status, 200);
              assert.equal(
                res.headers.get('x-content-type-options'),
                'nosniff'
              );
              const body = (await res.json()) as {
                ok: boolean;
                data: {
                  priceHistory: {
                    byOffer: Record<string, Record<string, unknown>>;
                    points: Array<Record<string, unknown>>;
                  };
                };
              };
              assert.equal(body.ok, true);
              assert.deepEqual(Object.keys(body.data.priceHistory.byOffer), [
                'offer-0001',
              ]);
              assert.deepEqual(
                body.data.priceHistory.byOffer['offer-0001']?.meta,
                { currency: 'VND', badge: 'live' }
              );
              assert.equal(body.data.priceHistory.points.length, 2);
              assert.equal(body.data.priceHistory.points[0]?.id, 'pt-0000');
              assert.equal(
                Object.hasOwn(body.data.priceHistory.points[0]!, 'selfCycle'),
                false
              );
              assert.deepEqual(body.data.priceHistory.points[0]?.meta, {
                currency: 'VND',
                badge: 'live',
              });
              assert.equal(body.data.priceHistory.points[1]?.id, 'pt-0002');
              assert.deepEqual(body.data.priceHistory.points[1]?.meta, {
                currency: 'VND',
                badge: 'live',
              });
            }
          );
        }
      );
    });
  });
});
