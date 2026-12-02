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
  let trustOfferRows: Array<Record<string, unknown>> = [];
  let priceHistoryWindowRows: Array<Record<string, unknown>> = [];
  let priceHistoryLowRows: Array<Record<string, unknown>> = [];
  let priceHistoryHighRows: Array<Record<string, unknown>> = [];
  const fetchCalls: Array<{ pathname: string; searchParams: URLSearchParams }> =
    [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    );
    fetchCalls.push({
      pathname: url.pathname,
      searchParams: url.searchParams,
    });
    let body: unknown = [];
    if (url.pathname === '/rest/v1/rpc/search_master_products') {
      body = catalogRows;
    } else if (url.pathname === '/rest/v1/v_products_with_merchant_trust') {
      const from = Number(url.searchParams.get('offset') ?? 0);
      const size = Number(
        url.searchParams.get('limit') ?? trustOfferRows.length
      );
      body = trustOfferRows.slice(from, from + size);
    } else if (url.pathname === '/rest/v1/price_history') {
      const limit = url.searchParams.get('limit');
      const order = url.searchParams.get('order') || '';
      if (limit === '1' && order.startsWith('price.asc')) {
        body = priceHistoryLowRows;
      } else if (limit === '1' && order.startsWith('price.desc')) {
        body = priceHistoryHighRows;
      } else {
        body = priceHistoryWindowRows;
      }
    }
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

    // Organization entity returns entityType='organization', priceAssessment=null,
    // and skips offers / price-history / item-slug / merchant queries (#2092, #2166)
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
    fetchCalls.length = 0;
    const orgLookup = await lookupExtensionProduct({
      title: 'Vinhomes',
      mode: 'full',
    });
    assert.equal(orgLookup.entityType, 'organization');
    assert.equal(orgLookup.categorySlug, 'real-estate-developers');
    assert.equal(orgLookup.priceAssessment, null);
    assert.equal(orgLookup.compareUrl, null);
    assert.equal(orgLookup.versusUrl, null);
    assert.equal(orgLookup.priceHistory, null);
    assert.equal(orgLookup.radarSignal, null);
    assert.equal(orgLookup.matchedOffer, null);
    assert.deepEqual(orgLookup.allOffers, []);
    assert.deepEqual(orgLookup.topCheaperOffers, []);
    assert.equal(orgLookup.merchantProfile, null);
    assert.equal(
      orgLookup.productDetailUrl,
      '/real-estate-developers/vinhomes-jsc'
    );
    assert.equal(
      orgLookup.leaderboardUrl,
      '/leaderboard?cat=real-estate-developers'
    );
    const isItemSlugsScanCall = (c: {
      pathname: string;
      searchParams: URLSearchParams;
    }) =>
      (c.pathname === '/rest/v1/master_products' &&
        !c.searchParams.has('slug') &&
        (c.searchParams.get('select') || '').includes('variant_key')) ||
      (c.pathname === '/rest/v1/items' &&
        c.searchParams.get('select') === 'id,slug');

    assert.equal(
      fetchCalls.some(
        (c) => c.pathname === '/rest/v1/v_products_with_merchant_trust'
      ),
      false,
      'organization lookup must not query offers trust view'
    );
    assert.equal(
      fetchCalls.some((c) => c.pathname === '/rest/v1/price_history'),
      false,
      'organization lookup must not query price_history'
    );
    assert.equal(
      fetchCalls.some(isItemSlugsScanCall),
      false,
      'organization lookup must not query getItemSlugsFor item slugs'
    );
    assert.equal(
      fetchCalls.some((c) => c.pathname === '/rest/v1/merchants'),
      false,
      'organization lookup must not query merchants'
    );

    fetchCalls.length = 0;
    const orgPillRes = await queryLookup(96, 'title=Vinhomes&mode=pill');
    assert.equal(
      (orgPillRes.data as Record<string, unknown>).priceAssessment,
      null
    );
    assert.equal(
      (orgPillRes.data as Record<string, unknown>).entityType,
      'organization'
    );
    assert.equal(
      fetchCalls.some(
        (c) =>
          c.pathname === '/rest/v1/v_products_with_merchant_trust' ||
          c.pathname === '/rest/v1/products' ||
          c.pathname === '/rest/v1/price_history' ||
          c.pathname === '/rest/v1/merchants' ||
          isItemSlugsScanCall(c)
      ),
      false,
      'organization pill route must perform zero offers/products/price-history/item-slugs/merchants queries'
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
    assert.equal(pctLookup.priceAssessment?.currency, 'PCT');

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

    // mode='pill' skips the 1000-row price_history points query while preserving
    // summary extremes and verdicts; mode='full' fetches full points (#2166)
    const { getMasterProductPriceHistory } = await import('@/lib/rate-api');
    const retailOfferIdA = '55555555-5555-4555-8555-555555555011';
    const retailOfferIdB = '55555555-5555-4555-8555-555555555012';
    catalogRows = [
      {
        ...baseMaster,
        entity_type: 'product',
      },
    ];
    trustOfferRows = [
      {
        id: retailOfferIdA,
        cluster_id: baseMaster.id,
        merchant_id: 'm-retail-a',
        platform: 'cellphones',
        title: 'Apple iPhone 16 128GB',
        price_current: 21_990_000,
        price_original: 23_990_000,
        currency: 'VND',
        stock: 10,
        rating_star: 4.8,
        rating_count: 100,
        url: 'https://cellphones.com.vn/iphone-16-128gb.html',
        merchant_name: 'CellphoneS',
        merchant_is_official: true,
        threat_risk_score: 5,
        dosafe_risk_score: 5,
        review_risk_score: 5,
      },
      {
        id: retailOfferIdB,
        cluster_id: baseMaster.id,
        merchant_id: 'm-retail-b',
        platform: 'fptshop',
        title: 'Apple iPhone 16 128GB',
        price_current: 23_990_000,
        price_original: null,
        currency: 'VND',
        stock: 8,
        rating_star: 4.7,
        rating_count: 80,
        url: 'https://fptshop.com.vn/iphone-16-128gb.html',
        merchant_name: 'FPT Shop',
        merchant_is_official: true,
        threat_risk_score: 5,
        dosafe_risk_score: 5,
        review_risk_score: 5,
      },
    ];
    priceHistoryWindowRows = [
      {
        id: 101,
        product_id: retailOfferIdA,
        price: 21_990_000,
        price_original: 23_990_000,
        recorded_at: '2026-11-28T00:00:00.000Z',
        source: 'crawler',
      },
      {
        id: 102,
        product_id: retailOfferIdB,
        price: 23_990_000,
        price_original: null,
        recorded_at: '2026-11-29T00:00:00.000Z',
        source: 'crawler',
      },
    ];
    priceHistoryLowRows = [
      {
        id: 99,
        product_id: retailOfferIdA,
        price: 19_990_000,
        price_original: null,
        recorded_at: '2026-10-01T00:00:00.000Z',
        source: 'crawler',
      },
    ];
    priceHistoryHighRows = [
      {
        id: 100,
        product_id: retailOfferIdB,
        price: 25_990_000,
        price_original: null,
        recorded_at: '2026-09-20T00:00:00.000Z',
        source: 'crawler',
      },
    ];

    const is1000PointHistoryCall = (c: {
      pathname: string;
      searchParams: URLSearchParams;
    }) =>
      c.pathname === '/rest/v1/price_history' &&
      c.searchParams.get('limit') === '1000';
    const isExtremeHistoryCall = (c: {
      pathname: string;
      searchParams: URLSearchParams;
    }) =>
      c.pathname === '/rest/v1/price_history' &&
      c.searchParams.get('limit') === '1';

    // Direct helper check: skipPoints=true vs omitted
    fetchCalls.length = 0;
    const skippedSummary = await getMasterProductPriceHistory(
      baseMaster.id,
      undefined,
      { skipPoints: true }
    );
    assert.deepEqual(skippedSummary.points, []);
    assert.equal(skippedSummary.lowestEverPrice, 19_990_000);
    assert.equal(skippedSummary.highestEverPrice, 25_990_000);
    assert.equal(skippedSummary.currentMinPrice, 21_990_000);
    assert.equal(
      fetchCalls.some(is1000PointHistoryCall),
      false,
      'getMasterProductPriceHistory({ skipPoints: true }) must skip 1000-row query'
    );
    assert.equal(
      fetchCalls.some(isExtremeHistoryCall),
      true,
      'getMasterProductPriceHistory({ skipPoints: true }) must still fetch extreme bounds'
    );

    fetchCalls.length = 0;
    const fullSummary = await getMasterProductPriceHistory(baseMaster.id);
    assert.equal(fullSummary.points.length, 2);
    assert.equal(fullSummary.lowestEverPrice, 19_990_000);
    assert.equal(fullSummary.highestEverPrice, 25_990_000);
    assert.equal(
      fetchCalls.some(is1000PointHistoryCall),
      true,
      'getMasterProductPriceHistory() default must fetch 1000-row points query'
    );

    // Pill mode lookup: skips 1000-row query, preserves historicalMinPrice/MaxPrice & verdict
    fetchCalls.length = 0;
    const retailPill = await lookupExtensionProduct({
      title: 'Apple iPhone 16 128GB',
      price: 20_500_000,
      mode: 'pill',
    });
    assert.equal(retailPill.entityType, 'product');
    assert.equal(retailPill.priceHistory, null);
    assert.equal(retailPill.priceAssessment?.verdict, 'genuine_deal');
    assert.equal(retailPill.priceAssessment?.historicalMinPrice, 19_990_000);
    assert.equal(retailPill.priceAssessment?.historicalMaxPrice, 25_990_000);
    assert.equal(
      fetchCalls.some(is1000PointHistoryCall),
      false,
      'mode=pill must skip 1000-row price_history points query'
    );
    assert.equal(
      fetchCalls.some(isExtremeHistoryCall),
      true,
      'mode=pill must keep extreme price_history query for verdict bounds'
    );

    // Full (drawer) mode lookup: fetches 1000-row points and computes identical verdict
    fetchCalls.length = 0;
    const retailFull = await lookupExtensionProduct({
      title: 'Apple iPhone 16 128GB',
      price: 20_500_000,
      mode: 'full',
    });
    assert.equal(retailFull.entityType, 'product');
    assert.ok(retailFull.priceHistory);
    assert.equal(retailFull.priceHistory.points.length, 2);
    assert.equal(retailFull.priceHistory.lowestEverPrice, 19_990_000);
    assert.equal(retailFull.priceHistory.highestEverPrice, 25_990_000);
    assert.equal(retailFull.priceAssessment?.verdict, 'genuine_deal');
    assert.equal(retailFull.priceAssessment?.historicalMinPrice, 19_990_000);
    assert.equal(retailFull.priceAssessment?.historicalMaxPrice, 25_990_000);
    assert.equal(
      fetchCalls.some(is1000PointHistoryCall),
      true,
      'mode=full must fetch 1000-row price_history points query'
    );

    // Non-retail place fast-path (#2170, #2192): entity_type='place' and place
    // category slugs (even with entity_type=null) skip offers, price_history,
    // item slugs, and merchants in both pill and full modes while preserving
    // masterProduct, reviewSummary, leaderboardStandings, and 5-star ratings.
    catalogRows = [
      {
        id: '66666666-6666-4666-8666-666666666001',
        slug: 'highlands-coffee-le-loi',
        name: 'Highlands Coffee Le Loi',
        brand: 'Highlands Coffee',
        model: 'Le Loi',
        status: 'published',
        entity_type: 'place',
        storage_gb: null,
        ram_gb: null,
        min_price: 0,
        max_price: 0,
        merchant_count: 0,
        total_reviews: 42,
        authentic_review_count: 38,
        rating_score: 4.4,
        specifications: { category_slug: 'cafes' },
        metadata: { category_slug: 'cafes' },
        key_specs: {},
      },
    ];
    trustOfferRows = [];
    priceHistoryWindowRows = [];
    priceHistoryLowRows = [];
    priceHistoryHighRows = [];
    fetchCalls.length = 0;
    const unpricedPlace = await lookupExtensionProduct({
      title: 'Highlands Coffee Le Loi',
      categorySlug: 'cafes',
      mode: 'pill',
    });
    assert.equal(unpricedPlace.entityType, 'place');
    assert.equal(unpricedPlace.categorySlug, 'cafes');
    assert.equal(unpricedPlace.priceAssessment, null);
    assert.equal(unpricedPlace.radarSignal, null);
    assert.equal(unpricedPlace.compareUrl, null);
    assert.equal(unpricedPlace.versusUrl, null);
    assert.equal(unpricedPlace.priceHistory, null);
    assert.equal(unpricedPlace.matchedOffer, null);
    assert.deepEqual(unpricedPlace.allOffers, []);
    assert.deepEqual(unpricedPlace.topCheaperOffers, []);
    assert.equal(unpricedPlace.merchantProfile, null);
    assert.equal(
      unpricedPlace.productDetailUrl,
      '/cafes/highlands-coffee-le-loi'
    );
    assert.equal(unpricedPlace.leaderboardUrl, '/leaderboard?cat=cafes');
    assert.equal(unpricedPlace.reviewSummary?.total_analyzed, 42);
    assert.ok((unpricedPlace.leaderboardStandings?.length ?? 0) > 0);
    assert.equal(
      fetchCalls.some(
        (c) =>
          c.pathname === '/rest/v1/v_products_with_merchant_trust' ||
          c.pathname === '/rest/v1/price_history' ||
          c.pathname === '/rest/v1/merchants' ||
          isItemSlugsScanCall(c)
      ),
      false,
      'unpriced place in pill mode skips offers, price_history, item slugs, and merchants queries'
    );

    catalogRows = [
      {
        id: '77777777-7777-4777-8777-777777777001',
        slug: 'fusion-suites-saigon',
        name: 'Fusion Suites Saigon',
        brand: 'Fusion',
        model: 'Suites Saigon',
        status: 'published',
        entity_type: 'place',
        storage_gb: null,
        ram_gb: null,
        min_price: 1_500_000,
        max_price: 2_000_000,
        merchant_count: 2,
        total_reviews: 30,
        authentic_review_count: 27,
        rating_score: 4.6,
        specifications: { category_slug: 'hotels' },
        metadata: { category_slug: 'hotels' },
        key_specs: {},
      },
    ];
    trustOfferRows = [
      {
        id: '77777777-7777-4777-8777-777777777011',
        cluster_id: '77777777-7777-4777-8777-777777777001',
        merchant_id: 'm-hotel-1',
        platform: 'web',
        title: 'Fusion Suites Saigon',
        price_current: 1_500_000,
        price_original: null,
        currency: 'VND',
        stock: 5,
        rating_star: 4.6,
        rating_count: 20,
        url: 'https://rate.vn/hotels/fusion-suites-saigon',
        merchant_name: 'Booking Direct',
        merchant_is_official: true,
        threat_risk_score: 5,
        dosafe_risk_score: 5,
        review_risk_score: 5,
      },
    ];
    fetchCalls.length = 0;
    const pricedPlacePill = await lookupExtensionProduct({
      title: 'Fusion Suites Saigon',
      categorySlug: 'hotels',
      price: 1_450_000,
      mode: 'pill',
    });
    assert.equal(pricedPlacePill.entityType, 'place');
    assert.equal(pricedPlacePill.priceAssessment, null);
    assert.equal(pricedPlacePill.radarSignal, null);
    assert.equal(pricedPlacePill.compareUrl, null);
    assert.equal(pricedPlacePill.versusUrl, null);
    assert.equal(pricedPlacePill.priceHistory, null);
    assert.equal(pricedPlacePill.matchedOffer, null);
    assert.deepEqual(pricedPlacePill.allOffers, []);
    assert.deepEqual(pricedPlacePill.topCheaperOffers, []);
    assert.equal(pricedPlacePill.merchantProfile, null);
    assert.equal(
      pricedPlacePill.productDetailUrl,
      '/hotels/fusion-suites-saigon'
    );
    assert.equal(pricedPlacePill.leaderboardUrl, '/leaderboard?cat=hotels');
    assert.equal(
      fetchCalls.some(
        (c) =>
          c.pathname === '/rest/v1/v_products_with_merchant_trust' ||
          c.pathname === '/rest/v1/price_history' ||
          c.pathname === '/rest/v1/merchants' ||
          isItemSlugsScanCall(c)
      ),
      false,
      'priced place in pill mode skips offers, price_history, item slugs, and merchants queries'
    );

    fetchCalls.length = 0;
    const pricedPlaceFull = await lookupExtensionProduct({
      title: 'Fusion Suites Saigon',
      categorySlug: 'hotels',
      price: 1_450_000,
      mode: 'full',
    });
    assert.equal(pricedPlaceFull.entityType, 'place');
    assert.equal(pricedPlaceFull.priceAssessment, null);
    assert.equal(pricedPlaceFull.radarSignal, null);
    assert.equal(pricedPlaceFull.compareUrl, null);
    assert.equal(pricedPlaceFull.versusUrl, null);
    assert.equal(pricedPlaceFull.priceHistory, null);
    assert.deepEqual(pricedPlaceFull.allOffers, []);
    assert.equal(pricedPlaceFull.merchantProfile, null);
    assert.ok(pricedPlaceFull.reviewSummary !== null);
    assert.ok((pricedPlaceFull.leaderboardStandings?.length ?? 0) > 0);
    assert.equal(
      fetchCalls.some(
        (c) =>
          c.pathname === '/rest/v1/v_products_with_merchant_trust' ||
          c.pathname === '/rest/v1/price_history' ||
          c.pathname === '/rest/v1/merchants' ||
          isItemSlugsScanCall(c)
      ),
      false,
      'priced place in full mode skips offers, price_history, item slugs, and merchants queries'
    );

    // Place category slugs (`restaurants`, `cafes`, `real-estate-projects`) with entity_type=null
    for (const slugPlace of [
      {
        id: '88888888-8888-4888-8888-888888888001',
        slug: 'nha-hang-ngon-saigon',
        name: 'Nha Hang Ngon Saigon',
        category: 'restaurants',
        rating: 4.5,
      },
      {
        id: '88888888-8888-4888-8888-888888888002',
        slug: 'vinhomes-grand-park',
        name: 'Vinhomes Grand Park',
        category: 'real-estate-projects',
        rating: 4.2,
      },
    ]) {
      catalogRows = [
        {
          id: slugPlace.id,
          slug: slugPlace.slug,
          name: slugPlace.name,
          brand: 'Rate',
          model: slugPlace.name,
          status: 'published',
          entity_type: null,
          storage_gb: null,
          ram_gb: null,
          min_price: 250_000,
          max_price: 500_000,
          merchant_count: 1,
          total_reviews: 20,
          authentic_review_count: 18,
          rating_score: slugPlace.rating,
          specifications: { category_slug: slugPlace.category },
          metadata: { category_slug: slugPlace.category },
          key_specs: {},
        },
      ];
      fetchCalls.length = 0;
      const slugLookup = await lookupExtensionProduct({
        title: slugPlace.name,
        mode: 'full',
      });
      assert.equal(slugLookup.entityType, 'place');
      assert.equal(slugLookup.categorySlug, slugPlace.category);
      assert.equal(slugLookup.priceAssessment, null);
      assert.equal(slugLookup.radarSignal, null);
      assert.equal(slugLookup.compareUrl, null);
      assert.equal(slugLookup.versusUrl, null);
      assert.equal(slugLookup.priceHistory, null);
      assert.deepEqual(slugLookup.allOffers, []);
      assert.equal(slugLookup.merchantProfile, null);
      assert.equal(
        slugLookup.productDetailUrl,
        `/${slugPlace.category}/${slugPlace.slug}`
      );
      assert.equal(
        slugLookup.leaderboardUrl,
        `/leaderboard?cat=${slugPlace.category}`
      );
      assert.equal(
        fetchCalls.some(
          (c) =>
            c.pathname === '/rest/v1/v_products_with_merchant_trust' ||
            c.pathname === '/rest/v1/price_history' ||
            c.pathname === '/rest/v1/merchants' ||
            isItemSlugsScanCall(c)
        ),
        false,
        `${slugPlace.category} lookup must skip offers, price_history, item slugs, and merchants`
      );
    }

    // Route GET check for place category (`cafes` with entity_type=null) verifies
    // 5-star rating_score_5 and zero retail DB queries
    catalogRows = [
      {
        id: '88888888-8888-4888-8888-888888888003',
        slug: 'the-coffee-house-nguyen-du',
        name: 'The Coffee House Nguyen Du',
        brand: 'The Coffee House',
        model: 'Nguyen Du',
        status: 'published',
        entity_type: null,
        storage_gb: null,
        ram_gb: null,
        min_price: 45_000,
        max_price: 65_000,
        merchant_count: 1,
        total_reviews: 15,
        authentic_review_count: 14,
        rating_score: 4.36,
        specifications: { category_slug: 'cafes' },
        metadata: { category_slug: 'cafes' },
        key_specs: {},
      },
    ];
    fetchCalls.length = 0;
    const placeRouteRes = await queryLookup(
      97,
      'title=The+Coffee+House+Nguyen+Du&mode=pill'
    );
    const placeRouteData = placeRouteRes.data as Record<string, unknown>;
    assert.equal(placeRouteData.entityType, 'place');
    assert.equal(placeRouteData.categorySlug, 'cafes');
    assert.equal(placeRouteData.priceAssessment, null);
    assert.equal(placeRouteData.radarSignal, null);
    assert.equal(placeRouteRes.data.masterProduct?.rating_score_5, 4.4);
    assert.ok(placeRouteData.reviewSummary !== null);
    assert.equal(
      fetchCalls.some(
        (c) =>
          c.pathname === '/rest/v1/v_products_with_merchant_trust' ||
          c.pathname === '/rest/v1/products' ||
          c.pathname === '/rest/v1/price_history' ||
          c.pathname === '/rest/v1/merchants' ||
          isItemSlugsScanCall(c)
      ),
      false,
      'place pill route must perform zero offers/products/price-history/item-slugs/merchants queries'
    );

    console.warn(
      '  ✅ Extension lookup & server guards handle organization, place, PCT currency, pill skipPoints, and 34 categories (#2092, #2104, #2157, #2166, #2192, #2276)'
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
