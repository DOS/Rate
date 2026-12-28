import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import * as realServerRate from '@/server/rate';
import { DATA_FRESHNESS_HEADER } from '@/server/rate/agent-telemetry';
import type * as MerchantsByIdRouteModule from '../merchants/[id]/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/merchants';
const MERCHANT_ID = '11111111-1111-4111-8111-111111116213';
const MASTER_ID = '22222222-2222-4222-8222-222222226213';
const LISTING_ID = '33333333-3333-4333-8333-333333336213';
const MASTER_ID_INVALID = '22222222-2222-4222-8222-222222226214';
const LISTING_ID_INVALID = '33333333-3333-4333-8333-333333336214';
const MASTER_ID_MISSING = '22222222-2222-4222-8222-222222226215';
const LISTING_ID_MISSING = '33333333-3333-4333-8333-333333336215';

function isoHoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function makeContext(id: string) {
  return { params: Promise.resolve({ id }) };
}

function withPatchedModules<T>(
  routeRelPath: string,
  mocks: Record<string, unknown>,
  fn: (route: T) => Promise<void>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const routePath = require.resolve(routeRelPath);
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];

  modInternals._load = function patchedLoad(
    req: string,
    parent: NodeModule | null,
    isMain: boolean
  ): unknown {
    if (Object.hasOwn(mocks, req)) {
      return mocks[req];
    }
    return origLoad.call(this, req, parent, isMain);
  };

  return (async () => {
    try {
      const isolated = require(routePath) as T;
      await fn(isolated);
    } finally {
      modInternals._load = origLoad;
      if (prevEntry) {
        require.cache[routePath] = prevEntry;
      } else {
        delete require.cache[routePath];
      }
    }
  })();
}

function makeListing(
  index: number,
  observedAt: string,
  masterUpdatedAt: string | null
): Record<string, unknown> {
  return {
    id: `listing-6213-${index}`,
    platform: 'shopee',
    platform_item_id: `item-${index}`,
    title: `Phone 6213 #${index}`,
    price_current: 10_000_000 + index * 100_000,
    price_original: 12_000_000 + index * 100_000,
    currency: 'VND',
    stock: 5,
    rating_star: 4.8,
    rating_count: 10,
    url: `https://shopee.vn/product/1/${index}`,
    availability: 'in_stock',
    observed_at: observedAt,
    master_product: {
      id: `master-6213-${index}`,
      slug: `phone-6213-${index}`,
      name: `Phone 6213 #${index}`,
      brand: 'TestBrand',
      category_slug: 'smartphones',
      market_min_price: 10_000_000,
      market_max_price: 12_000_000,
      merchant_count: 2,
      updated_at: masterUpdatedAt,
    },
  };
}

function makeProfile(
  updatedAt: string,
  listings: unknown[]
): Record<string, unknown> {
  return {
    id: MERCHANT_ID,
    platform: 'shopee',
    platform_shop_id: 'shop-6213',
    name: 'Merchant 6213',
    slug: 'merchant-6213',
    is_official: true,
    risk_score: 5,
    review_risk_score: 4,
    trust_score: 95,
    updated_at: updatedAt,
    listings,
    recent_reviews: [],
  };
}

describe('merchants/[id] master_product.updated_at freshness (DOS/Rate#6213)', () => {
  it('selects and preserves master_product.updated_at in getMerchantProfileBase and normalizes invalid values to null', async () => {
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const origFetch = globalThis.fetch;

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'stub-anon-key';

    const masterUpdatedIso = isoHoursAgo(2);
    const listingObservedIso = isoDaysAgo(10);
    const masterSelects: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const table = url.pathname.replace('/rest/v1/', '');
      const offset = Number(url.searchParams.get('offset') ?? 0);

      let body: unknown = [];
      if (table === 'merchants') {
        body = [
          {
            id: MERCHANT_ID,
            platform: 'shopee',
            platform_shop_id: '6213',
            name: 'Merchant 6213',
            slug: 'merchant-6213',
            is_official: true,
            risk_score: 5,
            review_risk_score: 4,
            metadata: {},
            updated_at: isoDaysAgo(20),
          },
        ];
      } else if (table === 'products') {
        body =
          offset > 0
            ? []
            : [
                {
                  id: LISTING_ID,
                  merchant_id: MERCHANT_ID,
                  platform: 'shopee',
                  platform_item_id: 'item-1',
                  title: 'Valid Timestamp Phone',
                  price_current: 10_000_000,
                  price_original: 12_000_000,
                  stock: 5,
                  historical_sold: 10,
                  rating_star: 5,
                  rating_count: 10,
                  images: [],
                  url: 'https://shopee.vn/product/6213/1',
                  cluster_id: MASTER_ID,
                  last_crawled_at: listingObservedIso,
                },
                {
                  id: LISTING_ID_INVALID,
                  merchant_id: MERCHANT_ID,
                  platform: 'shopee',
                  platform_item_id: 'item-2',
                  title: 'Invalid Timestamp Phone',
                  price_current: 10_000_000,
                  price_original: 12_000_000,
                  stock: 5,
                  historical_sold: 10,
                  rating_star: 5,
                  rating_count: 10,
                  images: [],
                  url: 'https://shopee.vn/product/6213/2',
                  cluster_id: MASTER_ID_INVALID,
                  last_crawled_at: listingObservedIso,
                },
                {
                  id: LISTING_ID_MISSING,
                  merchant_id: MERCHANT_ID,
                  platform: 'shopee',
                  platform_item_id: 'item-3',
                  title: 'Missing Timestamp Phone',
                  price_current: 10_000_000,
                  price_original: 12_000_000,
                  stock: 5,
                  historical_sold: 10,
                  rating_star: 5,
                  rating_count: 10,
                  images: [],
                  url: 'https://shopee.vn/product/6213/3',
                  cluster_id: MASTER_ID_MISSING,
                  last_crawled_at: listingObservedIso,
                },
              ];
      } else if (table === 'master_products') {
        masterSelects.push(url.searchParams.get('select') ?? '');
        body = [
          {
            id: MASTER_ID,
            slug: 'valid-phone-6213',
            name: 'Valid Phone 6213',
            brand: 'TestBrand',
            category_id: null,
            metadata: { category_slug: 'smartphones' },
            min_price: 10_000_000,
            max_price: 12_000_000,
            merchant_count: 2,
            updated_at: masterUpdatedIso,
          },
          {
            id: MASTER_ID_INVALID,
            slug: 'invalid-phone-6213',
            name: 'Invalid Phone 6213',
            brand: 'TestBrand',
            category_id: null,
            metadata: { category_slug: 'smartphones' },
            min_price: 10_000_000,
            max_price: 12_000_000,
            merchant_count: 2,
            updated_at: 'not-a-timestamp',
          },
          {
            id: MASTER_ID_MISSING,
            slug: 'missing-phone-6213',
            name: 'Missing Phone 6213',
            brand: 'TestBrand',
            category_id: null,
            metadata: { category_slug: 'smartphones' },
            min_price: 10_000_000,
            max_price: 12_000_000,
            merchant_count: 2,
          },
        ];
      }

      return new Response(JSON.stringify(body), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-range': '0-0/*',
        },
      });
    }) as typeof fetch;

    try {
      const { getMerchantProfileBase } = await import('@/lib/rate-api');
      const base = await getMerchantProfileBase(MERCHANT_ID);
      assert.ok(base, 'expected merchant profile base');
      assert.ok(
        masterSelects.length > 0 &&
          masterSelects.every((sel) => sel.split(',').includes('updated_at')),
        `expected master_products select to include updated_at, got: ${JSON.stringify(masterSelects)}`
      );

      const byListingId = new Map(
        base.profile.listings.map((item) => [item.id, item])
      );
      assert.equal(
        byListingId.get(LISTING_ID)?.master_product?.updated_at,
        masterUpdatedIso
      );
      assert.equal(
        byListingId.get(LISTING_ID_INVALID)?.master_product?.updated_at,
        null
      );
      assert.equal(
        byListingId.get(LISTING_ID_MISSING)?.master_product?.updated_at,
        null
      );

      await withPatchedModules<typeof MerchantsByIdRouteModule>(
        '../merchants/[id]/route',
        {
          '@/server/rate': {
            ...realServerRate,
            getCachedMerchantProfileById: async () => base.profile,
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}/${MERCHANT_ID}?locale=en`),
            makeContext(MERCHANT_ID)
          );
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            masterUpdatedIso
          );
          const payload = (await res.json()) as {
            ok: boolean;
            data: {
              listings: Array<{
                id: string;
                master_product: { updated_at: string | null } | null;
              }>;
            };
          };
          assert.equal(payload.ok, true);
          const respById = new Map(
            payload.data.listings.map((item) => [item.id, item])
          );
          assert.equal(
            respById.get(LISTING_ID)?.master_product?.updated_at,
            masterUpdatedIso
          );
        }
      );
    } finally {
      globalThis.fetch = origFetch;
      if (prevUrl === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      }
      if (prevKey === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
      }
    }
  });

  it('reflects a newer master_product.updated_at in X-Rate-Data-Freshness across chunks past 200 listings', async () => {
    const profileUpdatedIso = isoDaysAgo(30);
    const oldListingIso = isoDaysAgo(10);
    const oldMasterIso = isoDaysAgo(12);
    const newestLateMasterIso = isoHoursAgo(1);
    const newerListingIso = isoHoursAgo(0.5);

    let listings: unknown[] = Array.from({ length: 240 }, (_, i) =>
      makeListing(
        i,
        oldListingIso,
        i === 239 ? newestLateMasterIso : oldMasterIso
      )
    );
    let profileUpdated = profileUpdatedIso;

    await withPatchedModules<typeof MerchantsByIdRouteModule>(
      '../merchants/[id]/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantProfileById: async () =>
            makeProfile(profileUpdated, listings),
        },
      },
      async (route) => {
        const resMaster = await route.GET(
          new NextRequest(`${BASE_URL}/${MERCHANT_ID}?locale=en`),
          makeContext(MERCHANT_ID)
        );
        assert.equal(resMaster.status, 200);
        assert.equal(
          resMaster.headers.get(DATA_FRESHNESS_HEADER),
          newestLateMasterIso
        );

        listings = Array.from({ length: 240 }, (_, i) =>
          makeListing(
            i,
            i === 235 ? newerListingIso : oldListingIso,
            i === 239 ? newestLateMasterIso : oldMasterIso
          )
        );
        const resListing = await route.GET(
          new NextRequest(`${BASE_URL}/${MERCHANT_ID}?locale=en`),
          makeContext(MERCHANT_ID)
        );
        assert.equal(resListing.status, 200);
        assert.equal(
          resListing.headers.get(DATA_FRESHNESS_HEADER),
          newerListingIso
        );

        profileUpdated = isoHoursAgo(0.25);
        const resProfile = await route.GET(
          new NextRequest(`${BASE_URL}/${MERCHANT_ID}?locale=en`),
          makeContext(MERCHANT_ID)
        );
        assert.equal(resProfile.status, 200);
        assert.equal(
          resProfile.headers.get(DATA_FRESHNESS_HEADER),
          profileUpdated
        );
      }
    );
  });

  it('skips sparse holes and throwing master_product getters without losing later timestamps', async () => {
    const profileUpdatedIso = isoDaysAgo(30);
    const oldListingIso = isoDaysAgo(10);
    const oldMasterIso = isoDaysAgo(12);
    const newestMasterAfterGapIso = isoHoursAgo(3);

    const listings: unknown[] = [makeListing(0, oldListingIso, oldMasterIso)];
    // Index 1 is intentionally a sparse hole.
    listings.length = 3;
    const throwingMpListing = makeListing(2, oldListingIso, oldMasterIso);
    Object.defineProperty(throwingMpListing, 'master_product', {
      enumerable: true,
      get() {
        throw new Error('broken master_product getter');
      },
    });
    listings[2] = throwingMpListing;
    listings[3] = makeListing(3, oldListingIso, newestMasterAfterGapIso);
    Object.defineProperty(listings, 4, {
      enumerable: true,
      get() {
        throw new Error('broken listing getter');
      },
    });

    await withPatchedModules<typeof MerchantsByIdRouteModule>(
      '../merchants/[id]/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantProfileById: async () =>
            makeProfile(profileUpdatedIso, listings),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}/${MERCHANT_ID}?locale=en`),
          makeContext(MERCHANT_ID)
        );
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get(DATA_FRESHNESS_HEADER),
          newestMasterAfterGapIso
        );
      }
    );
  });
});
