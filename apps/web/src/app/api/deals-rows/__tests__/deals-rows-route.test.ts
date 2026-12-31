import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import type { MasterProduct } from '@repo/shared-data';

type ModuleLoader = {
  _load: (req: string, parent: unknown, isMain: boolean) => unknown;
};

describe('/api/deals-rows route & standing-variant max_price guard (DOS/Rate#7075)', () => {
  it('enforces CORS, 400 on invalid category, 503 no-store on degraded grouping/outages, and restores standing-variant max_price on 200', async () => {
    const mod = Module as unknown as ModuleLoader;
    const origLoad = mod._load;

    const rawVariants = [
      {
        id: 'var-128gb',
        slug: 'galaxy-s25-128gb',
        item_slug: 'galaxy-s25',
        name: 'Galaxy S25 128GB',
        brand: 'Samsung',
        model: 'Galaxy S25',
        model_key: 'samsung:galaxy-s25:128gb',
        metadata: { category_slug: 'smartphones' },
        specifications: { category_slug: 'smartphones' },
        min_price: 18_000_000,
        max_price: 19_000_000,
        merchant_count: 5,
        rating_score: 4.5,
        authentic_review_count: 10,
      },
      {
        id: 'var-1tb',
        slug: 'galaxy-s25-1tb',
        item_slug: 'galaxy-s25',
        name: 'Galaxy S25 1TB',
        brand: 'Samsung',
        model: 'Galaxy S25',
        model_key: 'samsung:galaxy-s25:1tb',
        metadata: { category_slug: 'smartphones' },
        specifications: { category_slug: 'smartphones' },
        min_price: 30_000_000,
        max_price: 32_000_000,
        merchant_count: 2,
        rating_score: 4.5,
        authentic_review_count: 4,
      },
    ] as unknown as MasterProduct[];

    let groupingMode: 'ok' | 'degraded' | 'throw' = 'ok';
    let lastCategoryArg: string | undefined;

    mod._load = function patchedLoad(req, parent, isMain) {
      if (req === '@/server/rate') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          getCachedMasterProducts: async (opts?: { categorySlug?: string }) => {
            lastCategoryArg = opts?.categorySlug;
            if (groupingMode === 'throw') {
              throw new Error('db timeout');
            }
            return rawVariants;
          },
          groupCatalogRowsByItemWithStatus: async () => {
            if (groupingMode === 'degraded') {
              return {
                rows: rawVariants,
                itemModelActive: true,
                degraded: true,
              };
            }
            // Simulate groupRowsByItem stretching max_price across all variants (128GB -> 1TB).
            return {
              rows: [
                {
                  ...rawVariants[0]!,
                  min_price: 18_000_000,
                  max_price: 32_000_000,
                },
              ],
              itemModelActive: true,
              degraded: false,
            };
          },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const route = await import('../route?test7075=1' as '../route');

      assert.equal(route.revalidate, 300);

      const optsRes = await route.OPTIONS();
      assert.equal(optsRes.status, 204);
      assert.equal(optsRes.headers.get('access-control-allow-origin'), '*');

      for (const badUrl of [
        'https://rate.vn/api/deals-rows',
        'https://rate.vn/api/deals-rows?category=not-real',
        'https://rate.vn/api/deals-rows?category=__proto__',
      ]) {
        const res = await route.GET(new NextRequest(badUrl));
        assert.equal(res.status, 400);
        assert.equal(res.headers.get('cache-control'), 'no-store');
      }

      groupingMode = 'degraded';
      const degradedRes = await route.GET(
        new NextRequest(
          'https://rate.vn/api/deals-rows?category=smartphones&locale=vi'
        )
      );
      assert.equal(degradedRes.status, 503);
      assert.equal(degradedRes.headers.get('cache-control'), 'no-store');

      groupingMode = 'throw';
      const throwRes = await route.GET(
        new NextRequest(
          'https://rate.vn/api/deals-rows?category=smartphones&locale=vi'
        )
      );
      assert.equal(throwRes.status, 503);
      assert.equal(throwRes.headers.get('cache-control'), 'no-store');

      groupingMode = 'ok';
      const okRes = await route.GET(
        new NextRequest(
          'https://rate.vn/api/deals-rows?category=smartphones&locale=en'
        )
      );
      assert.equal(okRes.status, 200);
      assert.equal(lastCategoryArg, 'smartphones');
      assert.equal(
        okRes.headers.get('cache-control'),
        'public, s-maxage=300, stale-while-revalidate=600'
      );
      const body = (await okRes.json()) as {
        category: string;
        rows: Array<Record<string, unknown>>;
      };
      assert.equal(body.category, 'smartphones');
      assert.equal(body.rows.length, 1);
      // Standing 128GB variant max_price is 19M, NOT the 1TB 32M ceiling.
      assert.equal(body.rows[0]?.min_price, 18_000_000);
      assert.equal(body.rows[0]?.max_price, 19_000_000);
      // Slimmed payload strips id and keeps slug.
      assert.equal(
        Object.prototype.hasOwnProperty.call(body.rows[0]!, 'id'),
        false
      );
      assert.equal(body.rows[0]?.slug, 'galaxy-s25-128gb');
    } finally {
      mod._load = origLoad;
    }
  });
});
