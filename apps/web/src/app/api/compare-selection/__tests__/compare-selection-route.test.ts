import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import type { MasterProduct } from '@repo/shared-data';

describe('/api/compare-selection route (DOS/Rate#7080)', () => {
  it('validates slugs, forwards variant hints, caches healthy responses, and fails closed on degraded lookups', async () => {
    const sampleProduct = {
      id: 'id-acme-1tb',
      slug: 'acme-retail-1tb',
      name: 'Acme Phone 1TB',
      brand: 'Acme',
      model: 'Phone 1TB',
      category_id: 'cat-smartphones',
      entity_type: 'product',
      min_price: 20_000_000,
      max_price: 22_000_000,
      rating_score: 4.8,
      average_rating: 4.8,
      user_rating_weighted: 4.8,
      status: 'published',
      metadata: { category_slug: 'smartphones' },
      specifications: {},
      images: [],
    } as unknown as MasterProduct;

    let capturedTokens: readonly string[] = [];
    let capturedParams: Record<string, string | string[] | undefined> = {};
    let getRequestedComparisonImpl: () => Promise<{
      products: MasterProduct[];
      resolvedSelection: readonly string[] | null | undefined;
    }> = async () => ({
      products: [sampleProduct],
      resolvedSelection: ['acme-retail-1tb'],
    });
    let resolveCompareTargetsResultImpl: () => Promise<{
      targets: Array<{ variantSlug: string; itemId: string | null }> | null;
      degraded: boolean;
    }> = async () => ({ targets: null, degraded: false });
    let useRealStrictResolver = false;
    let getItemSlugsImpl: () => Promise<{
      slugs: Record<string, string> | null;
      degraded: boolean;
    }> = async () => ({
      slugs: { 'acme-retail-1tb': 'acme-phone' },
      degraded: false,
    });

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === '@/server/rate/compare-selection') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          getRequestedComparisonStrict: async (
            tokens: readonly string[],
            params: Record<string, string | string[] | undefined>
          ) => {
            capturedTokens = tokens;
            capturedParams = params;
            if (useRealStrictResolver) {
              return (
                real.getRequestedComparisonStrict as (
                  t: readonly string[],
                  p: Record<string, string | string[] | undefined>
                ) => Promise<unknown>
              )(tokens, params);
            }
            return getRequestedComparisonImpl();
          },
        };
      }
      if (req === './item-compare' || req === '@/server/rate/item-compare') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          resolveCompareTargetsResult: () => resolveCompareTargetsResultImpl(),
        };
      }
      if (req === '@/server/rate/item-directory') {
        return {
          getItemSlugsForResult: () => getItemSlugsImpl(),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const { GET } = await import('../route');

      // Missing slugs -> 400 no-store
      const badRes = await GET(
        new NextRequest('https://rate.vn/api/compare-selection')
      );
      assert.equal(badRes.status, 400);
      assert.equal(badRes.headers.get('cache-control'), 'no-store');

      // Valid request with variant.<token> hint -> 200 edge-cached
      const okRes = await GET(
        new NextRequest(
          'https://rate.vn/api/compare-selection?slugs=acme@1024gb,e2e-solo-phone&variant.acme@1024gb=acme-retail-1tb&locale=en'
        )
      );
      assert.equal(okRes.status, 200);
      assert.equal(
        okRes.headers.get('cache-control'),
        'public, s-maxage=300, stale-while-revalidate=600'
      );
      assert.deepEqual(capturedTokens, ['acme@1024gb', 'e2e-solo-phone']);
      assert.equal(capturedParams['variant.acme@1024gb'], 'acme-retail-1tb');
      const okBody = (await okRes.json()) as {
        ok: boolean;
        products: Array<{ slug: string }>;
        itemSlugBySlug: Record<string, string> | null;
      };
      assert.equal(okBody.ok, true);
      assert.equal(okBody.products.length, 1);
      assert.equal(okBody.products[0]!.slug, 'acme-retail-1tb');
      assert.deepEqual(okBody.itemSlugBySlug, {
        'acme-retail-1tb': 'acme-phone',
      });

      // Unresolved slugs -> 200 empty array (caller clears matrix)
      getRequestedComparisonImpl = async () => ({
        products: [],
        resolvedSelection: [],
      });
      const emptyRes = await GET(
        new NextRequest(
          'https://rate.vn/api/compare-selection?slugs=e2e-does-not-exist'
        )
      );
      assert.equal(emptyRes.status, 200);
      const emptyBody = (await emptyRes.json()) as {
        ok: boolean;
        products: unknown[];
      };
      assert.equal(emptyBody.ok, true);
      assert.deepEqual(emptyBody.products, []);

      // Degraded item slug lookup -> 503 no-store
      getRequestedComparisonImpl = async () => ({
        products: [sampleProduct],
        resolvedSelection: ['acme-retail-1tb'],
      });
      getItemSlugsImpl = async () => ({
        slugs: null,
        degraded: true,
      });
      const degradedRes = await GET(
        new NextRequest(
          'https://rate.vn/api/compare-selection?slugs=acme-retail-1tb'
        )
      );
      assert.equal(degradedRes.status, 503);
      assert.equal(degradedRes.headers.get('cache-control'), 'no-store');

      // Runtime throw -> 503 no-store
      getRequestedComparisonImpl = async () => {
        throw new Error('statement timeout');
      };
      const errRes = await GET(
        new NextRequest(
          'https://rate.vn/api/compare-selection?slugs=acme-retail-1tb'
        )
      );
      assert.equal(errRes.status, 503);
      assert.equal(errRes.headers.get('cache-control'), 'no-store');

      // Real getRequestedComparisonStrict with degraded resolveCompareTargetsResult -> 503 no-store
      const { getRequestedComparisonStrict } =
        await import('@/server/rate/compare-selection');
      resolveCompareTargetsResultImpl = async () => ({
        targets: null,
        degraded: true,
      });
      await assert.rejects(
        () => getRequestedComparisonStrict(['acme-phone'], {}),
        (err: unknown) =>
          err instanceof Error && err.name === 'RateDataUnavailableError'
      );
      useRealStrictResolver = true;
      const degradedTargetRes = await GET(
        new NextRequest(
          'https://rate.vn/api/compare-selection?slugs=acme-phone'
        )
      );
      assert.equal(degradedTargetRes.status, 503);
      assert.equal(degradedTargetRes.headers.get('cache-control'), 'no-store');
    } finally {
      mod._load = origLoad;
    }
  });
});
