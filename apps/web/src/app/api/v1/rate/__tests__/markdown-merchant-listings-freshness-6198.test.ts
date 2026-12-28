import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import * as realServerRate from '@/server/rate';
import * as realItemDirectory from '@/server/rate/item-directory';
import { DATA_FRESHNESS_HEADER } from '@/server/rate/agent-telemetry';
import type * as MarkdownRouteModule from '../markdown/route';

let ipSeq = 1;
function nextTestIp(): string {
  ipSeq += 1;
  return `203.0.113.${(ipSeq % 240) + 10}`;
}

function makeMarkdownReq(path: string, extraQuery = ''): NextRequest {
  const query = new URLSearchParams(extraQuery);
  query.set('path', path);
  return new NextRequest(
    `https://rate.vn/api/v1/rate/markdown?${query.toString()}`,
    {
      headers: {
        'x-forwarded-for': nextTestIp(),
      },
    }
  );
}

function isoHoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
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
  masterUpdatedAt: string
): Record<string, unknown> {
  const slug = `listing-product-${index}`;
  return {
    id: `list-${index}`,
    title: `Listing Item ${index}`,
    price_current: 10_000_000 + index * 100_000,
    price_original: 12_000_000 + index * 100_000,
    url: `https://shopee.vn/product/1/${index}`,
    observed_at: observedAt,
    rating_star: 4.5,
    discount_analysis: { verdict: 'genuine' },
    master_product: {
      id: `mp-${index}`,
      slug,
      name: `Master Product ${index}`,
      brand: 'Alpha',
      category_slug: 'smartphones',
      updated_at: masterUpdatedAt,
    },
  };
}

function countRenderedListingRows(markdown: string): number {
  const sectionIdx = markdown.indexOf('## Active Listings');
  assert.ok(sectionIdx >= 0, 'Expected ## Active Listings section');
  const section = markdown.slice(sectionIdx);
  const lines = section.split('\n');
  let rowCount = 0;
  for (const line of lines) {
    if (
      line.startsWith('| ') &&
      !line.startsWith('| Product |') &&
      !line.startsWith('| --- |')
    ) {
      rowCount += 1;
    }
  }
  return rowCount;
}

describe('GET /api/v1/rate/markdown /merchants/<id> full listings freshness (#6198)', () => {
  it('uses newest listing observed_at past index 14 while keeping 15 rendered rows and slug lookups', async () => {
    const profileUpdatedIso = isoDaysAgo(30);
    const oldListingIso = isoDaysAgo(10);
    const oldMasterIso = isoDaysAgo(12);
    const newestListingIso = isoHoursAgo(2);

    const listings = Array.from({ length: 20 }, (_, i) =>
      makeListing(i, i === 19 ? newestListingIso : oldListingIso, oldMasterIso)
    );
    const slugLookupCalls: string[][] = [];

    await withPatchedModules<typeof MarkdownRouteModule>(
      '../markdown/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantProfileById: async () => ({
            id: 'm-6198',
            slug: 'alpha-mall',
            name: 'Alpha Mall',
            platform: 'shopee',
            is_official: true,
            trust_score: 95,
            risk_score: 5,
            total_products: listings.length,
            updated_at: profileUpdatedIso,
            listings,
          }),
        },
        '@/server/rate/item-directory': {
          ...realItemDirectory,
          getItemSlugsForResult: async (slugs: string[]) => {
            slugLookupCalls.push([...slugs]);
            return { slugs: null, degraded: false };
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          makeMarkdownReq('/merchants/m-6198', 'locale=en')
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), newestListingIso);

        const body = await res.text();
        assert.equal(countRenderedListingRows(body), 15);
        assert.ok(body.includes('Master Product 0'));
        assert.ok(body.includes('Master Product 14'));
        assert.ok(!body.includes('Master Product 15'));
        assert.ok(!body.includes('Master Product 19'));

        assert.equal(slugLookupCalls.length, 1);
        assert.equal(slugLookupCalls[0]?.length, 15);
        assert.ok(slugLookupCalls[0]?.includes('listing-product-0'));
        assert.ok(slugLookupCalls[0]?.includes('listing-product-14'));
        assert.ok(!slugLookupCalls[0]?.includes('listing-product-19'));
      }
    );
  });

  it('uses newest paired master_product updated_at past index 14 while keeping 15 rendered rows', async () => {
    const profileUpdatedIso = isoDaysAgo(30);
    const oldListingIso = isoDaysAgo(10);
    const oldMasterIso = isoDaysAgo(12);
    const newestMasterIso = isoHoursAgo(1);

    const listings = Array.from({ length: 22 }, (_, i) =>
      makeListing(i, oldListingIso, i === 18 ? newestMasterIso : oldMasterIso)
    );

    await withPatchedModules<typeof MarkdownRouteModule>(
      '../markdown/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantProfileById: async () => ({
            id: 'm-6198-mp',
            slug: 'alpha-mall-mp',
            name: 'Alpha Mall MP',
            platform: 'shopee',
            is_official: true,
            trust_score: 95,
            risk_score: 5,
            total_products: listings.length,
            updated_at: profileUpdatedIso,
            listings,
          }),
        },
        '@/server/rate/item-directory': {
          ...realItemDirectory,
          getItemSlugsForResult: async () => ({
            slugs: null,
            degraded: false,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          makeMarkdownReq('/merchants/m-6198-mp', 'locale=en')
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), newestMasterIso);

        const body = await res.text();
        assert.equal(countRenderedListingRows(body), 15);
        assert.ok(!body.includes('Master Product 18'));
      }
    );
  });

  it('scans past the 200-record chunk boundary for both listings and paired master_product records', async () => {
    const profileUpdatedIso = isoDaysAgo(30);
    const oldListingIso = isoDaysAgo(10);
    const oldMasterIso = isoDaysAgo(12);
    const newestLateListingIso = isoHoursAgo(3);
    const newestLateMasterIso = isoHoursAgo(1);

    // 240 listings + 240 master_product + 1 profile = 481 freshness records (> 200).
    let listings = Array.from({ length: 240 }, (_, i) =>
      makeListing(
        i,
        i === 235 ? newestLateListingIso : oldListingIso,
        oldMasterIso
      )
    );

    await withPatchedModules<typeof MarkdownRouteModule>(
      '../markdown/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantProfileById: async () => ({
            id: 'm-6198-chunk',
            slug: 'alpha-mall-chunk',
            name: 'Alpha Mall Chunk',
            platform: 'shopee',
            is_official: true,
            trust_score: 95,
            risk_score: 5,
            total_products: listings.length,
            updated_at: profileUpdatedIso,
            listings,
          }),
        },
        '@/server/rate/item-directory': {
          ...realItemDirectory,
          getItemSlugsForResult: async () => ({
            slugs: null,
            degraded: false,
          }),
        },
      },
      async (route) => {
        const resListing = await route.GET(
          makeMarkdownReq('/merchants/m-6198-chunk', 'locale=en')
        );
        assert.equal(resListing.status, 200);
        assert.equal(
          resListing.headers.get(DATA_FRESHNESS_HEADER),
          newestLateListingIso
        );
        assert.equal(countRenderedListingRows(await resListing.text()), 15);

        // Now place an even newer timestamp on master_product of listing 239.
        listings = Array.from({ length: 240 }, (_, i) =>
          makeListing(
            i,
            i === 235 ? newestLateListingIso : oldListingIso,
            i === 239 ? newestLateMasterIso : oldMasterIso
          )
        );

        const resMaster = await route.GET(
          makeMarkdownReq('/merchants/m-6198-chunk', 'locale=en')
        );
        assert.equal(resMaster.status, 200);
        assert.equal(
          resMaster.headers.get(DATA_FRESHNESS_HEADER),
          newestLateMasterIso
        );
        assert.equal(countRenderedListingRows(await resMaster.text()), 15);
      }
    );
  });

  it('skips sparse holes and throwing getters past index 14 without losing later timestamps', async () => {
    const profileUpdatedIso = isoDaysAgo(30);
    const oldListingIso = isoDaysAgo(10);
    const oldMasterIso = isoDaysAgo(12);
    const newestAfterGapIso = isoHoursAgo(4);

    const listings: unknown[] = Array.from({ length: 15 }, (_, i) =>
      makeListing(i, oldListingIso, oldMasterIso)
    );
    // Index 15 is intentionally left as a sparse hole.
    listings.length = 17;
    const throwingMpListing = makeListing(16, oldListingIso, oldMasterIso);
    Object.defineProperty(throwingMpListing, 'master_product', {
      enumerable: true,
      get() {
        throw new Error('broken master_product getter');
      },
    });
    listings[16] = throwingMpListing;
    listings[17] = makeListing(17, newestAfterGapIso, oldMasterIso);
    Object.defineProperty(listings, 18, {
      enumerable: true,
      get() {
        throw new Error('broken listing getter');
      },
    });

    await withPatchedModules<typeof MarkdownRouteModule>(
      '../markdown/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantProfileById: async () => ({
            id: 'm-6198-sparse',
            slug: 'alpha-mall-sparse',
            name: 'Alpha Mall Sparse',
            platform: 'shopee',
            is_official: true,
            trust_score: 95,
            risk_score: 5,
            total_products: 18,
            updated_at: profileUpdatedIso,
            listings,
          }),
        },
        '@/server/rate/item-directory': {
          ...realItemDirectory,
          getItemSlugsForResult: async () => ({
            slugs: null,
            degraded: false,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          makeMarkdownReq('/merchants/m-6198-sparse', 'locale=en')
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), newestAfterGapIso);
        assert.equal(countRenderedListingRows(await res.text()), 15);
      }
    );
  });
});
