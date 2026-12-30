import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
import type * as markdownRouteType from '../markdown/route';

Object.assign(globalThis, { AsyncLocalStorage });

const BASE_URL = 'https://rate.vn/api/v1/rate/markdown';

let ipSeq = 1;
function nextIp(): string {
  ipSeq += 1;
  return `198.51.202.${(ipSeq % 200) + 10}`;
}

function makeCategoriesReq(query = 'locale=en'): NextRequest {
  return new NextRequest(`${BASE_URL}?path=/categories&${query}`, {
    headers: { 'x-forwarded-for': nextIp() },
  });
}

function makeBaseStats(overrides: Record<string, unknown> = {}) {
  return {
    masterProductsCount: 10,
    listingsCount: 20,
    merchantsCount: 5,
    priceObservationsCount: 100,
    totalReviewsCount: 50,
    authenticReviewsCount: 45,
    filteredSeedingCount: 5,
    authenticRatioPct: 90,
    categoriesWithCounts: [
      {
        id: 'cat-1',
        parent_id: null,
        slug: 'smartphones',
        name: 'Smartphones',
        icon: null,
        display_order: 1,
        productCount: 10,
        routeHref: '/smartphones',
      },
    ],
    recentReviewsSample: [],
    ...overrides,
  };
}

async function withStubbedPlatformStats(
  statsLoader: () => Promise<unknown>,
  fn: (route: typeof markdownRouteType) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../markdown/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;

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
      return {
        ...realServerRate,
        getCachedRatePlatformStats: () => statsLoader(),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof markdownRouteType;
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

describe('GET /api/v1/rate/markdown /categories X-Rate-Data-Freshness (#6860)', () => {
  it('emits normalized UTC ISO freshness from stats.recentReviewsSample timestamps', async () => {
    const olderIso = '2026-12-20T08:00:00.000Z';
    const newestLocalOffset = '2026-12-28T17:30:00+07:00';
    const expectedNewestUtc = '2026-12-28T10:30:00.000Z';

    await withStubbedPlatformStats(
      async () =>
        makeBaseStats({
          recentReviewsSample: [
            { id: 'rev-1', created_at: olderIso },
            { id: 'rev-2', created_at: newestLocalOffset },
          ],
        }),
      async (route) => {
        const res = await route.GET(makeCategoriesReq());
        assert.equal(res.status, 200);
        assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), expectedNewestUtc);
      }
    );
  });

  it('picks the newest normalized UTC timestamp across root stats, categoriesWithCounts, and recentReviewsSample', async () => {
    const rootUpdated = '2026-12-27T12:00:00.000Z';
    const categoryUpdated = '2026-12-29T09:15:00+07:00';
    const expectedCategoryUtc = '2026-12-29T02:15:00.000Z';
    const reviewCreated = '2026-12-28T06:00:00.000Z';

    await withStubbedPlatformStats(
      async () =>
        makeBaseStats({
          updated_at: rootUpdated,
          categoriesWithCounts: [
            {
              id: 'cat-1',
              parent_id: null,
              slug: 'smartphones',
              name: 'Smartphones',
              icon: null,
              display_order: 1,
              productCount: 10,
              routeHref: '/smartphones',
              updated_at: categoryUpdated,
            },
          ],
          recentReviewsSample: [{ id: 'rev-1', created_at: reviewCreated }],
        }),
      async (route) => {
        const res = await route.GET(makeCategoriesReq());
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get(DATA_FRESHNESS_HEADER),
          expectedCategoryUtc
        );
      }
    );
  });

  it('prefers root stats freshness when it is newer than recentReviewsSample', async () => {
    const rootObserved = '2026-12-29T18:45:00+07:00';
    const expectedRootUtc = '2026-12-29T11:45:00.000Z';
    const reviewCreated = '2026-12-28T11:45:00.000Z';

    await withStubbedPlatformStats(
      async () =>
        makeBaseStats({
          observed_at: rootObserved,
          recentReviewsSample: [{ id: 'rev-1', created_at: reviewCreated }],
        }),
      async (route) => {
        const res = await route.GET(makeCategoriesReq());
        assert.equal(res.status, 200);
        assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), expectedRootUtc);
      }
    );
  });

  it('picks up newer edited_at and seller_reply_at timestamps on recentReviewsSample', async () => {
    const reviewCreated = '2026-12-25T10:00:00.000Z';
    const sellerReplyAt = '2026-12-29T04:20:00.000Z';

    await withStubbedPlatformStats(
      async () =>
        makeBaseStats({
          recentReviewsSample: [
            {
              id: 'rev-1',
              created_at: reviewCreated,
              seller_reply_at: sellerReplyAt,
            },
          ],
        }),
      async (route) => {
        const res = await route.GET(makeCategoriesReq());
        assert.equal(res.status, 200);
        assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), sellerReplyAt);
      }
    );
  });

  it('emits unknown and no-store when stats is null or loader rejects', async () => {
    let loader: () => Promise<unknown> = async () => null;
    await withStubbedPlatformStats(
      () => loader(),
      async (route) => {
        const nullRes = await route.GET(makeCategoriesReq());
        assert.equal(nullRes.status, 200);
        assert.equal(
          nullRes.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assert.equal(nullRes.headers.get('cache-control'), 'no-store');

        loader = async () => {
          throw new Error('stats backend down');
        };
        const errRes = await route.GET(makeCategoriesReq());
        assert.equal(errRes.status, 200);
        assert.equal(
          errRes.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assert.equal(errRes.headers.get('cache-control'), 'no-store');
      }
    );
  });

  it('emits unknown when stats has no valid timestamps and ignores inherited or throwing getters', async () => {
    const inherited = Object.create({
      updated_at: '2026-12-29T00:00:00.000Z',
    }) as Record<string, unknown>;
    inherited.categoriesWithCounts = [];
    inherited.recentReviewsSample = [
      { id: 'rev-bad', created_at: 'not-a-timestamp' },
    ];

    const hostile = makeBaseStats({
      updated_at: 'invalid-iso',
      recentReviewsSample: [],
    });
    Object.defineProperty(hostile, 'observed_at', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    Object.defineProperty(hostile, 'recentReviewsSample', {
      enumerable: true,
      get() {
        throw new Error('hostile reviews getter');
      },
    });

    let currentStats: unknown = makeBaseStats();
    await withStubbedPlatformStats(
      async () => currentStats,
      async (route) => {
        const emptyRes = await route.GET(makeCategoriesReq());
        assert.equal(emptyRes.status, 200);
        assert.equal(
          emptyRes.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );

        currentStats = inherited;
        const inheritedRes = await route.GET(makeCategoriesReq());
        assert.equal(inheritedRes.status, 200);
        assert.equal(
          inheritedRes.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );

        currentStats = hostile;
        const hostileRes = await route.GET(makeCategoriesReq());
        assert.equal(hostileRes.status, 200);
        assert.equal(
          hostileRes.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
      }
    );
  });
});
