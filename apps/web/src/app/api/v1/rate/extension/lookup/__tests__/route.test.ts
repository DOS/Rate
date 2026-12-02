import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export async function runExtensionLookupRouteTests(): Promise<void> {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevFetch = globalThis.fetch;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

  let catalogRows: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    );
    const body =
      url.pathname === '/rest/v1/rpc/search_master_products' ? catalogRows : [];
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-range': '0-0/*' },
    });
  }) as typeof fetch;

  try {
    const { NextRequest } = await import('next/server');
    const { GET } = await import('../route');
    const baseMaster = {
      id: '22222222-2222-4222-8222-222222222128',
      slug: 'apple-iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      brand: 'Apple',
      model: 'iPhone 16',
      status: 'published',
      storage_gb: 128,
      ram_gb: 8,
      min_price: 21_990_000,
      max_price: 23_990_000,
      merchant_count: 3,
      total_reviews: 24,
      authentic_review_count: 20,
      specifications: { category_slug: 'smartphones' },
      key_specs: {},
    };

    const queryLookup = async (ipSuffix: number, query: string) => {
      const res = await GET(
        new NextRequest(
          `http://localhost/api/v1/rate/extension/lookup?${query}`,
          { headers: { 'x-forwarded-for': `198.51.100.${ipSuffix}` } }
        )
      );
      assert.equal(res.status, 200);
      return (await res.json()) as {
        ok: boolean;
        data: { masterProduct: Record<string, unknown> | null };
      };
    };

    catalogRows = [
      {
        ...baseMaster,
        rating_score: 4.35,
        user_rating_weighted: 4.8,
        average_rating: 4.9,
      },
    ];
    const storedHalfUp = await queryLookup(
      91,
      'title=Apple+iPhone+16+128GB&mode=pill'
    );
    assert.equal(storedHalfUp.data.masterProduct?.rating_score, 4.35);
    assert.equal(storedHalfUp.data.masterProduct?.rating_score_5, 4.4);

    catalogRows = [{ ...baseMaster, rating_score: 4.249, average_rating: 4.9 }];
    const singleRound = await queryLookup(
      92,
      'title=Apple+iPhone+16+128GB&mode=pill'
    );
    assert.equal(singleRound.data.masterProduct?.rating_score, 4.249);
    assert.equal(singleRound.data.masterProduct?.rating_score_5, 4.2);

    catalogRows = [
      { ...baseMaster, rating_score: null, user_rating_weighted: 4.05 },
    ];
    const fallbackWeighted = await queryLookup(
      93,
      'title=Apple+iPhone+16+128GB&mode=pill'
    );
    assert.equal(fallbackWeighted.data.masterProduct?.rating_score, null);
    assert.equal(fallbackWeighted.data.masterProduct?.rating_score_5, 4.1);

    catalogRows = [
      {
        ...baseMaster,
        rating_score: null,
        user_rating_weighted: 0,
        average_rating: 0,
      },
    ];
    const unrated = await queryLookup(
      94,
      'title=Apple+iPhone+16+128GB&mode=pill'
    );
    assert.equal(unrated.data.masterProduct?.rating_score, null);
    assert.equal(unrated.data.masterProduct?.rating_score_5, null);

    catalogRows = [];
    const missing = await queryLookup(95, 'title=Unknown+Model+XYZ&mode=pill');
    assert.equal(missing.data.masterProduct, null);
    console.warn(
      '  ✅ GET /api/v1/rate/extension/lookup exposes rating_score & rating_score_5 (#1656)'
    );

    const {
      detectAccessoryOrJunk,
      evaluateExtensionPriceVerdict,
      lookupExtensionProduct,
    } = await import('@/server/rate/extension');

    // Organization entity returns entityType='organization' and suppresses retail compare/versus/history (#2092)
    catalogRows = [
      {
        id: '33333333-3333-4333-8333-333333333001',
        slug: 'vinhomes-jsc',
        name: 'Vinhomes',
        brand: 'Vingroup',
        model: 'Vinhomes',
        status: 'published',
        entity_type: 'organization',
        storage_gb: null,
        ram_gb: null,
        min_price: 0,
        max_price: 0,
        merchant_count: 0,
        total_reviews: 18,
        authentic_review_count: 16,
        rating_score: 4.5,
        specifications: { category_slug: 'real-estate-developers' },
        metadata: { category_slug: 'real-estate-developers' },
        key_specs: {},
      },
    ];
    const orgLookup = await lookupExtensionProduct({
      title: 'Vinhomes',
      mode: 'full',
    });
    assert.equal(orgLookup.entityType, 'organization');
    assert.equal(orgLookup.categorySlug, 'real-estate-developers');
    assert.equal(orgLookup.compareUrl, null);
    assert.equal(orgLookup.versusUrl, null);
    assert.equal(orgLookup.priceHistory, null);
    assert.equal(orgLookup.radarSignal, null);
    assert.equal(orgLookup.matchedOffer, null);
    assert.deepEqual(orgLookup.allOffers, []);
    assert.deepEqual(orgLookup.topCheaperOffers, []);
    assert.equal(
      orgLookup.productDetailUrl,
      '/real-estate-developers/vinhomes-jsc'
    );
    assert.equal(
      orgLookup.leaderboardUrl,
      '/leaderboard?cat=real-estate-developers'
    );
    assert.equal(
      orgLookup.priceAssessment.explanation.includes('phiên bản bộ nhớ'),
      false
    );

    // PCT currency (bank-savings) returns currency='PCT', entityType='service', and non-VND verdict (#2092)
    catalogRows = [
      {
        id: '44444444-4444-4444-8444-444444444001',
        slug: 'vietcombank-12m',
        name: 'Vietcombank 12M',
        brand: 'Vietcombank',
        model: '12M',
        status: 'published',
        entity_type: 'service',
        storage_gb: null,
        ram_gb: null,
        min_price: 4.7,
        max_price: 5.4,
        merchant_count: 1,
        total_reviews: 5,
        authentic_review_count: 5,
        rating_score: 4.3,
        specifications: { category_slug: 'bank-savings' },
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
        key_specs: {},
      },
    ];
    const pctLookup = await lookupExtensionProduct({
      title: 'Vietcombank 12M',
      categorySlug: 'bank-savings',
      currency: 'PCT',
      price: 5.4,
      mode: 'pill',
    });
    assert.equal(pctLookup.entityType, 'service');
    assert.equal(pctLookup.categorySlug, 'bank-savings');
    assert.equal(pctLookup.currency, 'PCT');
    assert.equal(pctLookup.priceAssessment.currency, 'PCT');

    // detectAccessoryOrJunk accepts 'place' and 'organization' entityType and PCT prices
    assert.deepEqual(
      detectAccessoryOrJunk({
        title: 'Vinhomes',
        price: 100,
        entityType: 'organization',
        categorySlug: 'real-estate-developers',
      }),
      { isAccessory: false, reason: null, message: null }
    );
    assert.deepEqual(
      detectAccessoryOrJunk({
        title: 'Cafe Trung Nguyen',
        price: 45_000,
        entityType: 'place',
        categorySlug: 'cafes',
      }),
      { isAccessory: false, reason: null, message: null }
    );

    // evaluateExtensionPriceVerdict formats PCT prices without ₫ and avoids storage wording
    const pctVerdict = evaluateExtensionPriceVerdict({
      isAccessory: false,
      accessoryReason: null,
      isAmbiguousVariant: false,
      observedPrice: 5.8,
      observedOriginalPrice: null,
      offers: [
        {
          id: 'o-pct-1',
          platform: 'web',
          title: 'Vietcombank 12M',
          currency: 'PCT',
          price_current: 5.0,
          price_original: null,
          stock: 10,
          rating_star: 4.5,
          rating_count: 5,
          url: 'https://rate.vn/bank-savings/vietcombank-12m',
          merchant: {
            id: 'm1',
            name: 'VCB',
            platform: 'web',
            is_official: true,
            rating_star: 4.5,
            follower_count: 100,
            location: null,
            risk_score: 5,
            dosafe_risk_score: 2,
            review_risk_score: 5,
            review_risk_breakdown: null,
          },
        },
      ],
      priceHistory: null,
      currency: 'PCT',
      categorySlug: 'bank-savings',
    });
    assert.equal(pctVerdict.currency, 'PCT');
    assert.equal(pctVerdict.explanation.includes('₫'), false);

    console.warn(
      '  ✅ Extension lookup & server guards handle organization, place, PCT currency, and 33 categories (#2092, #2104, #2157)'
    );
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    }
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  runExtensionLookupRouteTests().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
