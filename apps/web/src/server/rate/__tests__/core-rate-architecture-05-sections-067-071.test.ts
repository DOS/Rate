import assert from 'node:assert/strict';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 67 to 71 of the former core-rate-architecture.test.ts, from "Worst Fake-Sale Trap Selection, Canonical Cache Keys/Tag Cascade & Ope" to "Case-Insensitive Brand Facets, Fractional TB Labels & getMasterProduct".
async function runPart05() {
  console.log('🧪 Rate.vn Core Architecture suite: sections 67 to 71');
  await installCssStub();

  // 8. DESIGN.md v2.0 & Unprefixed Locale Routing (localePrefix: "never") + Live Middleware Regression Suite
  const fs = require('node:fs') as typeof import('node:fs');

  const path = require('node:path') as typeof import('node:path');

  const { NextRequest } =
    require('next/server') as typeof import('next/server');

  const repoRoot = path.resolve(__dirname, '../../../../../..');

  const supaUrlEnvKey = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');

  const supaAnonEnvKey = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');

  process.env[supaUrlEnvKey] =
    process.env[supaUrlEnvKey] || 'https://stub.supabase.test';

  process.env[supaAnonEnvKey] =
    process.env[supaAnonEnvKey] || 'stub-public-token';

  // =========================================================================
  // 67. Worst Fake-Sale Trap Selection, Canonical Cache Keys/Tag Cascade & OpenAPI Parity (#396)
  // =========================================================================
  {
    const {
      RATE_CACHE_TAGS,
      buildRateOpenApiSpec,
      canonicalizeCacheParams,
      computeCrossPlatformDealRadarFromData,
      resolveRevalidationTargets,
    } = await import('@/server/rate');

    // 67.1 computeCrossPlatformDealRadarFromData selects the worst fake-sale trap regardless of offer order
    const radarMaster = {
      id: 'mp-trap-396',
      slug: 'apple-iphone-16-pro-max-256gb',
      name: 'Apple iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      model: 'iPhone 16 Pro Max',
      model_key: 'apple_iphone_16_pro_max_256gb',
      min_price: 28000000,
      max_price: 31000000,
      expert_rating: 9.4,
    } as unknown as Parameters<
      typeof computeCrossPlatformDealRadarFromData
    >[0][number]['master'];

    const makeOffer = (
      id: string,
      platform: string,
      priceCurrent: number,
      priceOriginal: number | null
    ) => ({
      id,
      platform,
      title: `Offer ${id}`,
      price_current: priceCurrent,
      price_original: priceOriginal,
      stock: 5,
      rating_star: 4.9,
      rating_count: 40,
      url: `https://example.com/${id}`,
      merchant: {
        id: `m-${id}`,
        name: `Merchant ${id}`,
        platform,
        is_official: true,
        rating_star: 4.9,
        follower_count: 10000,
        location: 'HN',
        risk_score: 5,
        dosafe_risk_score: 5,
        review_risk_score: 5,
        review_risk_breakdown: null,
      },
    });

    // Median across [28M, 30M, 30.5M] is 30M.
    // Offer 'trap-small' has original 33.6M (+12% markup over 30M median) and appears FIRST.
    // Offer 'trap-worst' has original 45M (+50% markup over 30M median) and appears SECOND.
    const radarResult = computeCrossPlatformDealRadarFromData([
      {
        master: radarMaster,
        offers: [
          makeOffer('fair-floor', 'tiki', 28000000, 29000000),
          makeOffer('trap-small', 'shopee', 30000000, 33600000),
          makeOffer('trap-worst', 'lazada', 30500000, 45000000),
        ],
      },
    ]);

    assert.equal(radarResult.fakeSaleTraps.length, 1);
    assert.equal(
      radarResult.fakeSaleTraps[0]?.fakeMarkupPct,
      50,
      'computeCrossPlatformDealRadarFromData must select the worst fake-sale trap (+50% markup) even when a smaller trap (+12%) appears first (#396)'
    );
    assert.equal(radarResult.fakeSaleTraps[0]?.platform, 'lazada');

    // 67.2 canonicalizeCacheParams produces identical keys regardless of key order or undefined properties
    const keyA = canonicalizeCacheParams({
      categorySlug: 'smartphones',
      limit: 24,
      brand: undefined,
      ramGb: [8, 12],
    });
    const keyB = canonicalizeCacheParams({
      ramGb: [8, 12],
      limit: 24,
      categorySlug: 'smartphones',
    });
    assert.equal(
      keyA,
      keyB,
      'canonicalizeCacheParams must produce key-order-independent JSON strings and strip undefined properties (#396)'
    );

    // 67.3 resolveRevalidationTargets cascades stats, products, and deals tags
    const catTargets = resolveRevalidationTargets({
      categories: ['Smartphones'],
    });
    assert.ok(
      catTargets.tags.includes('rate:category:smartphones') &&
        catTargets.tags.includes(RATE_CACHE_TAGS.CATEGORIES) &&
        catTargets.tags.includes(RATE_CACHE_TAGS.PRODUCTS) &&
        catTargets.tags.includes(RATE_CACHE_TAGS.DEALS) &&
        catTargets.tags.includes(RATE_CACHE_TAGS.STATS),
      'Category revalidation must cascade to rate:category:<slug>, categories, products, deals, and stats (#396)'
    );

    const slugTargets = resolveRevalidationTargets({
      slugs: ['apple-iphone-16-pro-max-256gb'],
    });
    assert.ok(
      slugTargets.tags.includes(RATE_CACHE_TAGS.STATS),
      'Product slug revalidation must also invalidate rate:stats (#396)'
    );

    const merchantTargets = resolveRevalidationTargets({
      merchants: ['shopee-88201679'],
    });
    assert.ok(
      merchantTargets.tags.includes(RATE_CACHE_TAGS.STATS),
      'Merchant revalidation must also invalidate rate:stats (#396)'
    );

    // 67.4 OpenAPI 3.1.0 spec aligns GET /api/v1/rate/products sort enum and documents /api/health
    const openApiDoc = buildRateOpenApiSpec('https://rate.vn');
    const productsSortParam = openApiDoc.paths[
      '/api/v1/rate/products'
    ]?.get?.parameters?.find((p) => p.name === 'sort');
    assert.deepEqual(
      productsSortParam?.schema.enum,
      [
        'default',
        'rating_desc',
        'price_asc',
        'price_desc',
        'merchants_desc',
        'newest',
      ],
      'OpenAPI GET /api/v1/rate/products sort enum must match actual supported sort values (#396)'
    );
    assert.equal(
      openApiDoc.paths['/api/health']?.get?.operationId,
      'getHealthStatus',
      'OpenAPI spec must document /api/health endpoint (#396)'
    );
  }

  console.log(
    '  ✅ [67/68] Worst Fake-Sale Trap selection, Canonical Cache Keys/Tag Cascade & OpenAPI parity (#396) passed'
  );

  // =========================================================================
  // 68. Leaderboard Engine Price Segment Guards, 10-Point User Normalization & Category-Aware Criteria (#399)
  // =========================================================================
  {
    const {
      scoreMasterProductForLeaderboard: scoreFromDomain,
      rankMasterProductsForLeaderboard: rankFromDomain,
      computeJReviewsCriteriaScores: criteriaFromDomain,
    } = await import('@/lib/rate-domain');

    assert.equal(
      typeof scoreFromDomain,
      'function',
      'rate-domain.ts must re-export scoreMasterProductForLeaderboard (#399)'
    );
    assert.equal(
      typeof rankFromDomain,
      'function',
      'rate-domain.ts must re-export rankMasterProductsForLeaderboard (#399)'
    );
    assert.equal(
      typeof criteriaFromDomain,
      'function',
      'rate-domain.ts must re-export computeJReviewsCriteriaScores (#399)'
    );

    // 68.1 10-point scale user rating normalization (9.2 -> 4.60 instead of clamped 5.00)
    const tenPointUserProduct = {
      id: '00000000-0000-0000-0000-000000000399',
      brand: 'Sony',
      model: 'WF-1000XM5',
      model_key: 'sony-wf-1000xm5',
      name: 'Sony WF-1000XM5 Wireless Earbuds',
      slug: 'sony-wf-1000xm5',
      has_5g: false,
      specifications: {
        design: { resistance: 'IPX4', weight_g: 11.8 },
        connectivity: { bluetooth: '5.3' },
        multimedia: { audio_features: 'ANC, LDAC, Hi-Res Audio' },
        battery: { capacity_mah: 500, charging: 'USB-C & Qi Wireless' },
      },
      key_specs: { chip: 'Integrated Processor V2' },
      images: [],
      colors: [],
      min_price: 5_490_000,
      max_price: 5_990_000,
      merchant_count: 6,
      total_reviews: 28,
      average_rating: 4.6,
      user_rating_weighted: 9.2,
      expert_rating: 9.0,
      authentic_review_count: 25,
      status: 'published' as const,
      metadata: { category_slug: 'earbuds' },
    };

    const scoredEarbud = scoreFromDomain(tenPointUserProduct, 'combined');
    assert.equal(
      scoredEarbud.userScore5,
      4.6,
      'scoreMasterProductForLeaderboard must normalize 10-point user_rating_weighted (9.2 -> 4.6) instead of clamping to 5.0 (#399)'
    );
    assert.equal(scoredEarbud.categorySlug, 'earbuds');

    // 68.2 No criterion score is derived from the star rating, specs or
    // price: an earbud without stored criterion scores has none, and its
    // combined score is its user and expert scores alone (DOS/Rate#1143).
    assert.deepEqual(scoredEarbud.criteria, {
      screen: null,
      performance: null,
      camera: null,
      battery: null,
      value: null,
    });
    assert.equal(
      scoredEarbud.combinedScore5,
      Number((4.6 * 0.6 + 4.5 * 0.4).toFixed(2))
    );

    // 68.3 Unpriced (min_price = 0) products excluded from non-'all' priceSegments & sorted after priced ties
    const unpricedClone = {
      ...tenPointUserProduct,
      id: '00000000-0000-0000-0000-000000000400',
      slug: 'aaa-unpriced-earbud',
      name: 'AAA Unpriced Earbud',
      min_price: 0,
      max_price: 0,
      // Give unpriced clone identical criteria via explicit expert_criteria_scores so scores tie
      expert_criteria_scores: { camera: 4.8, battery: 4.7, value: 4.6 },
    };
    const pricedClone = {
      ...tenPointUserProduct,
      id: '00000000-0000-0000-0000-000000000401',
      slug: 'zzz-priced-earbud',
      name: 'ZZZ Priced Earbud',
      min_price: 5_490_000,
      max_price: 5_990_000,
      expert_criteria_scores: { camera: 4.8, battery: 4.7, value: 4.6 },
    };

    const under15mRanked = rankFromDomain([unpricedClone, pricedClone], {
      category: 'earbuds',
      criterion: 'combined',
      priceSegment: 'under15m',
    });
    assert.equal(
      under15mRanked.length,
      1,
      'under15m priceSegment must exclude unpriced (min_price = 0) products (#399)'
    );
    assert.equal(under15mRanked[0]?.slug, 'zzz-priced-earbud');

    const allSegmentTiedRanked = rankFromDomain([unpricedClone, pricedClone], {
      category: 'earbuds',
      criterion: 'combined',
      priceSegment: 'all',
    });
    assert.equal(allSegmentTiedRanked.length, 2);
    assert.equal(
      allSegmentTiedRanked[0]?.slug,
      'zzz-priced-earbud',
      'Priced product must win tie-breaker over unpriced (min_price = 0) product (#399)'
    );
    assert.equal(allSegmentTiedRanked[1]?.slug, 'aaa-unpriced-earbud');

    // 68.4 Search query matches key_specs.chip in rankMasterProductsForLeaderboard & LeaderboardExplorer uses scoreMasterProductForLeaderboard
    const chipSearched = rankFromDomain([pricedClone], {
      category: 'earbuds',
      query: 'processor v2',
    });
    assert.equal(
      chipSearched.length,
      1,
      'rankMasterProductsForLeaderboard query must match key_specs.chip (#399)'
    );

    const lbExplorerSrc399 = fs.readFileSync(
      path.join(
        repoRoot,
        'apps/web/src/components/leaderboard/LeaderboardExplorer.tsx'
      ),
      'utf8'
    );
    assert.ok(
      lbExplorerSrc399.includes('scoreMasterProductForLeaderboard(') &&
        lbExplorerSrc399.includes('if (minPrice <= 0) return false;'),
      'LeaderboardExplorer.tsx must delegate scoring to scoreMasterProductForLeaderboard and guard minPrice <= 0 in price segments (#399)'
    );
  }

  console.log(
    '  ✅ [68/69] Leaderboard Engine price segment guards, 10-point user normalization & category-aware criteria (#399) passed'
  );

  // =========================================================================
  // 69. Public Write Routes Hardening: Voter Eligibility, Malformed Ingest JSON, CORS & Stats Cache Revalidation (#402)
  // =========================================================================
  {
    const voteRoute402 = await import('@/app/api/reviews/[id]/vote/route');
    const ingestRoute402 =
      await import('@/app/api/v1/rate/extension/ingest/route');

    // 69.1 evaluateVoterEligibility rejects is_anonymous: true and single-field email_confirmed_at: null (when phone_confirmed_at is omitted)
    assert.equal(
      voteRoute402.evaluateVoterEligibility({
        created_at: new Date(Date.now() - 30 * 86_400_000).toISOString(),
        email_confirmed_at: new Date().toISOString(),
        is_anonymous: true,
      }).eligible,
      false,
      'Anonymous accounts must be rejected by evaluateVoterEligibility (#402)'
    );
    assert.equal(
      voteRoute402.evaluateVoterEligibility({
        created_at: new Date(Date.now() - 30 * 86_400_000).toISOString(),
        email_confirmed_at: null,
      }).eligible,
      false,
      'Account with email_confirmed_at: null and omitted phone_confirmed_at must be rejected (#402)'
    );

    // 69.2 POST /api/v1/rate/extension/ingest with malformed JSON returns 400 Bad Request + CORS instead of 500
    const badJsonIngestRes = await ingestRoute402.POST(
      new NextRequest('https://rate.vn/api/v1/rate/extension/ingest', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '203.0.113.42',
        },
        body: '{invalid-json-payload',
      })
    );
    assert.equal(
      badJsonIngestRes.status,
      400,
      'POST /api/v1/rate/extension/ingest with malformed JSON must return 400 instead of 500 (#402)'
    );
    assert.equal(
      badJsonIngestRes.headers.get('access-control-allow-origin'),
      '*',
      'POST /api/v1/rate/extension/ingest 400 response must include Access-Control-Allow-Origin: * (#402)'
    );

    // 69.3 POST /api/v1/rate/reviews & POST /api/reviews/[id]/vote flush only their product's caches
    const reviewsRouteSrc402 = fs.readFileSync(
      path.join(repoRoot, 'apps/web/src/app/api/v1/rate/reviews/route.ts'),
      'utf8'
    );
    const voteRouteSrc402 = fs.readFileSync(
      path.join(repoRoot, 'apps/web/src/app/api/reviews/[id]/vote/route.ts'),
      'utf8'
    );
    const revalidationSrc1962 = fs.readFileSync(
      path.join(repoRoot, 'apps/web/src/server/rate/review-revalidation.ts'),
      'utf8'
    );
    // A vote flushes only the review caches and its product's page, not the
    // global stats (DOS/Rate#1306); a new review does the same for its
    // product (DOS/Rate#1962), never the site-wide tags.
    assert.ok(
      reviewsRouteSrc402.includes('revalidateSubmittedReview(') &&
        !reviewsRouteSrc402.includes('RATE_CACHE_TAGS.') &&
        !reviewsRouteSrc402.includes('revalidateTag(') &&
        revalidationSrc1962.includes('masterReviewsCacheTag(') &&
        revalidationSrc1962.includes('productCacheTag(') &&
        !revalidationSrc1962.includes('RATE_CACHE_TAGS.') &&
        voteRouteSrc402.includes('masterReviewsCacheTag(') &&
        !voteRouteSrc402.includes('RATE_CACHE_TAGS.REVIEWS') &&
        voteRouteSrc402.includes('productCacheTag(') &&
        !voteRouteSrc402.includes('RATE_CACHE_TAGS.PRODUCTS') &&
        voteRouteSrc402.includes('authenticateRateRequest('),
      'POST /api/v1/rate/reviews must flush its product tags only; POST /api/reviews/[id]/vote must revalidate the review caches and its product tag only, and use authenticateRateRequest (#402, #1306, #1962)'
    );
  }

  console.log(
    '  ✅ [69/70] Public write routes hardening: cookie-session voting, voter eligibility, malformed ingest JSON & stats cache revalidation (#402) passed'
  );

  // =========================================================================
  // 70. CSV Formula Injection Guard, Deal Radar Index Selection & Client Store Normalization (#406)
  // =========================================================================
  {
    const { escapeCsvCell } = await import('@/lib/csv-safe');
    const { buildRadarIndex, selectMerchantRadar } =
      await import('@/lib/deal-radar');
    const { MAX_WATCHLIST_ITEMS, normalizeWatchlistItem } =
      await import('@/components/watchlist/watchlist-store');
    const { normalizeTrayItem } =
      await import('@/components/compare/compare-tray');

    // 70.1 escapeCsvCell blocks leading-whitespace and pipe (|) formula injection while preserving plain numbers
    assert.equal(
      escapeCsvCell(" =cmd|' /C calc'!A0"),
      "' =cmd|' /C calc'!A0",
      'escapeCsvCell must neutralize leading-whitespace formula payloads (#406)'
    );
    assert.equal(
      escapeCsvCell('\n=SUM(A1:A2)'),
      '"\'\n=SUM(A1:A2)"',
      'escapeCsvCell must neutralize newline-prefixed formula payloads (#406)'
    );
    assert.equal(
      escapeCsvCell('|calc!A0'),
      "'|calc!A0",
      'escapeCsvCell must neutralize pipe-prefixed DDE formula payloads (#406)'
    );
    assert.equal(
      escapeCsvCell('-15.4%'),
      '-15.4%',
      'escapeCsvCell must preserve plain negative numeric literals (#406)'
    );

    // 70.2 buildRadarIndex selects strongest genuine deal, worst fake-sale trap, and widest price spread per slug
    const radarIdx406 = buildRadarIndex({
      genuineDeals: [
        {
          id: 'gd-1',
          verdict: 'best_market_deal',
          verdictBadgeVi: 'Giá tốt',
          productSlug: 'apple-iphone-16-pro-256gb',
          productName: 'iPhone 16 Pro 256GB',
          brand: 'Apple',
          categorySlug: 'smartphones',
          productHref: '/smartphones/apple-iphone-16-pro-256gb',
          imageUrl: null,
          platform: 'shopee',
          merchantId: 'm-1',
          merchantName: 'Shop A',
          isOfficialMall: true,
          merchantRiskScore: 5,
          offerUrl: 'https://shopee.vn/a',
          priceCurrent: 25_500_000,
          priceOriginal: 28_990_000,
          marketMedianPrice: 27_000_000,
          marketMinPrice: 23_900_000,
          marketMaxPrice: 28_990_000,
          savingsVsMedianVnd: 1_500_000,
          savingsVsMedianPct: 5.6,
          marketOfferCount: 3,
          claimedDiscountPct: 12,
          fakeMarkupPct: 0,
          jreviewsScore10: 9.2,
          explanationVi: 'Rẻ hơn trung vị',
        },
        {
          id: 'gd-2',
          verdict: 'genuine_all_time_low',
          verdictBadgeVi: 'Đáy giá',
          productSlug: 'apple-iphone-16-pro-256gb',
          productName: 'iPhone 16 Pro 256GB',
          brand: 'Apple',
          categorySlug: 'smartphones',
          productHref: '/smartphones/apple-iphone-16-pro-256gb',
          imageUrl: null,
          platform: 'lazada',
          merchantId: 'm-2',
          merchantName: 'Shop B',
          isOfficialMall: true,
          merchantRiskScore: 5,
          offerUrl: 'https://lazada.vn/b',
          priceCurrent: 23_900_000,
          priceOriginal: 28_990_000,
          marketMedianPrice: 27_000_000,
          marketMinPrice: 23_900_000,
          marketMaxPrice: 28_990_000,
          savingsVsMedianVnd: 3_100_000,
          savingsVsMedianPct: 11.5,
          marketOfferCount: 3,
          claimedDiscountPct: 17.6,
          fakeMarkupPct: 0,
          jreviewsScore10: 9.2,
          explanationVi: 'Đáy giá lịch sử',
        },
      ],
      fakeSaleTraps: [
        {
          id: 'fst-1',
          verdict: 'inflated_fake_sale',
          verdictBadgeVi: 'Sale ảo',
          productSlug: 'samsung-galaxy-s24-ultra-256gb',
          productName: 'Galaxy S24 Ultra',
          brand: 'Samsung',
          categorySlug: 'smartphones',
          productHref: '/smartphones/samsung-galaxy-s24-ultra-256gb',
          imageUrl: null,
          platform: 'shopee',
          merchantId: 'm-3',
          merchantName: '',
          isOfficialMall: false,
          merchantRiskScore: 45,
          offerUrl: 'https://shopee.vn/c',
          priceCurrent: 26_000_000,
          priceOriginal: 32_000_000,
          marketMedianPrice: 25_500_000,
          marketMinPrice: 24_900_000,
          marketMaxPrice: 27_000_000,
          savingsVsMedianVnd: -500_000,
          savingsVsMedianPct: -2,
          marketOfferCount: 3,
          claimedDiscountPct: 18.8,
          fakeMarkupPct: 25.5,
          jreviewsScore10: 9.1,
          explanationVi: 'Kê giá gốc',
        },
        {
          id: 'fst-2',
          verdict: 'inflated_fake_sale',
          verdictBadgeVi: 'Sale ảo',
          productSlug: 'samsung-galaxy-s24-ultra-256gb',
          productName: 'Galaxy S24 Ultra',
          brand: 'Samsung',
          categorySlug: 'smartphones',
          productHref: '/smartphones/samsung-galaxy-s24-ultra-256gb',
          imageUrl: null,
          platform: 'tiktok',
          merchantId: 'm-4',
          merchantName: 'Trap Shop',
          isOfficialMall: false,
          merchantRiskScore: 60,
          offerUrl: 'https://tiktok.com/d',
          priceCurrent: 26_500_000,
          priceOriginal: 39_990_000,
          marketMedianPrice: 25_500_000,
          marketMinPrice: 24_900_000,
          marketMaxPrice: 27_000_000,
          savingsVsMedianVnd: -1_000_000,
          savingsVsMedianPct: -3.9,
          marketOfferCount: 3,
          claimedDiscountPct: 33.7,
          fakeMarkupPct: 56.8,
          jreviewsScore10: 9.1,
          explanationVi: 'Kê giá gốc nặng',
        },
      ],
      priceSpreadLeaders: [
        {
          id: 'sp-1',
          productSlug: 'apple-iphone-16-pro-256gb',
          productName: 'iPhone 16 Pro 256GB',
          brand: 'Apple',
          categorySlug: 'smartphones',
          productHref: '/smartphones/apple-iphone-16-pro-256gb',
          imageUrl: null,
          platformCount: 2,
          offerCount: 3,
          minPrice: 24_500_000,
          maxPrice: 27_000_000,
          medianPrice: 25_500_000,
          spreadVnd: 2_500_000,
          spreadPct: 10.2,
          cheapestPlatform: 'shopee',
          cheapestMerchantName: 'Shop A',
          cheapestOfferUrl: 'https://shopee.vn/a',
          priciestPlatform: 'lazada',
          priciestMerchantName: 'Shop X',
          explanationVi: 'Lệch 10.2%',
        },
        {
          id: 'sp-2',
          productSlug: 'apple-iphone-16-pro-256gb',
          productName: 'iPhone 16 Pro 256GB',
          brand: 'Apple',
          categorySlug: 'smartphones',
          productHref: '/smartphones/apple-iphone-16-pro-256gb',
          imageUrl: null,
          platformCount: 3,
          offerCount: 5,
          minPrice: 23_900_000,
          maxPrice: 28_500_000,
          medianPrice: 25_500_000,
          spreadVnd: 4_600_000,
          spreadPct: 19.2,
          cheapestPlatform: 'lazada',
          cheapestMerchantName: 'Shop B',
          cheapestOfferUrl: 'https://lazada.vn/b',
          priciestPlatform: 'tiktok',
          priciestMerchantName: 'Shop Y',
          explanationVi: 'Lệch 19.2%',
        },
      ],
      categoryFilter: 'all',
      totalClustersAnalyzed: 2,
      totalOffersAnalyzed: 4,
      totalMerchantsAnalyzed: 3,
      generatedAt: new Date().toISOString(),
    });

    const ip16Sig = radarIdx406.get('apple-iphone-16-pro-256gb');
    assert.equal(
      ip16Sig?.savingsPct,
      11.5,
      'buildRadarIndex must select the strongest genuine deal savingsPct for duplicate slugs (#406)'
    );
    assert.equal(
      ip16Sig?.genuineDeal?.merchantId,
      'm-2',
      'buildRadarIndex must keep the best genuineDeal entry (#406)'
    );
    assert.equal(
      ip16Sig?.spreadPct,
      19.2,
      'buildRadarIndex must keep the widest priceSpread entry for duplicate slugs (#406)'
    );

    const s24Sig = radarIdx406.get('samsung-galaxy-s24-ultra-256gb');
    assert.equal(
      s24Sig?.fakeMarkupPct,
      56.8,
      'buildRadarIndex must select the worst fakeSaleTrap markup for duplicate slugs (#406)'
    );
    assert.equal(
      s24Sig?.fakeSaleTrap?.merchantId,
      'm-4',
      'buildRadarIndex must keep the worst fakeSaleTrap entry (#406)'
    );

    // 70.3 selectMerchantRadar refuses to match empty/whitespace merchant names
    const emptyMerchantRadar = selectMerchantRadar(
      {
        genuineDeals: [],
        fakeSaleTraps: [s24Sig!.fakeSaleTrap!],
        priceSpreadLeaders: [],
        categoryFilter: 'all',
        totalClustersAnalyzed: 1,
        totalOffersAnalyzed: 1,
        totalMerchantsAnalyzed: 1,
        generatedAt: new Date().toISOString(),
      },
      { id: 'non-existent-id', name: '   ' }
    );
    assert.equal(
      emptyMerchantRadar.fakeTrapCount,
      0,
      'selectMerchantRadar must not match empty/whitespace merchant names (#406)'
    );

    // 70.4 normalizeWatchlistItem & normalizeTrayItem sanitize prices and infer category from categoryPath
    assert.equal(MAX_WATCHLIST_ITEMS, 50);
    const normWatch = normalizeWatchlistItem({
      slug: '  custom-tws-model  ',
      name: '  Custom Model X  ',
      brand: '  Sony  ',
      categoryPath: '/earbuds',
      thumbnail: null,
      priceWhenAdded: -50_000,
      targetPrice: 5_000_000_000,
      addedAt: '2026-10-19T00:00:00.000Z',
    });
    assert.equal(normWatch.slug, 'custom-tws-model');
    assert.equal(normWatch.categoryPath, '/earbuds');
    assert.equal(normWatch.priceWhenAdded, 0);
    assert.equal(normWatch.targetPrice, 0);

    const normTray = normalizeTrayItem({
      slug: '  apple-iphone-16-pro-256gb  ',
      name: '  iPhone 16 Pro 256GB  ',
      brand: 'Apple',
      thumbnail: 'https://broken.example.com/img.jpg',
      min_price: 9_999_999_999,
    });
    assert.equal(normTray.slug, 'apple-iphone-16-pro-256gb');
    assert.equal(
      normTray.thumbnail,
      '/img/devices/apple-iphone-16-pro-256gb.jpg'
    );
    assert.equal(normTray.min_price, 0);
  }

  console.log(
    '  ✅ [70/71] CSV formula guard, Deal Radar index selection & client store normalization (#406) passed'
  );

  // =========================================================================
  // 71. Case-Insensitive Brand Facets, Fractional TB Labels & getMasterProducts Fallback Hardening (#510)
  // =========================================================================
  {
    const { formatStorageLabel, getCategoryFilterSchema } =
      await import('@/lib/category-filters');
    const rateApi510 = await import('@/lib/rate-api');

    const laptopSchema = getCategoryFilterSchema('laptops', [
      'Asus',
      '  apple ',
      'Framework',
      'framework',
    ]);
    assert.equal(
      laptopSchema.defaultBrands.filter((b) => b.toLowerCase() === 'asus')
        .length,
      1,
      'getCategoryFilterSchema must deduplicate Asus and ASUS case-insensitively (#510)'
    );
    assert.ok(
      laptopSchema.defaultBrands.includes('ASUS'),
      'getCategoryFilterSchema must preserve canonical ASUS casing from defaultBrands (#510)'
    );
    assert.equal(
      laptopSchema.defaultBrands.filter((b) => b.toLowerCase() === 'framework')
        .length,
      1,
      'getCategoryFilterSchema must deduplicate custom dynamicBrands case-insensitively (#510)'
    );

    assert.equal(formatStorageLabel(512), '512GB');
    assert.equal(formatStorageLabel(1024), '1TB');
    assert.equal(
      formatStorageLabel(1536),
      '1.5TB',
      'formatStorageLabel must format 1536GB as 1.5TB (#510)'
    );
    assert.equal(formatStorageLabel(2048), '2TB');

    const origFetch510 = globalThis.fetch;
    try {
      let masterPageFetched = false;
      const capturedUrls510: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        capturedUrls510.push(url);

        if (url.includes('/rest/v1/rpc/get_category_brand_facets')) {
          return new Response(
            JSON.stringify({ message: 'function not found' }),
            { status: 404, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url.includes('/rest/v1/rpc/search_master_products')) {
          return new Response(
            JSON.stringify({ message: 'function not found' }),
            { status: 404, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url.includes('/rest/v1/categories')) {
          if (url.includes('slug=eq.')) {
            return new Response(JSON.stringify({ id: 'cat-laptops-510' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify([
              {
                id: 'cat-laptops-510',
                name: 'Laptops',
                slug: 'laptops',
                sort_order: 3,
              },
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url.includes('/rest/v1/master_products')) {
          if (url.includes('select=brand%2Ccategory_id')) {
            return new Response(
              JSON.stringify([
                { brand: 'asus', category_id: 'cat-laptops-510' },
                { brand: 'Asus', category_id: 'cat-laptops-510' },
                { brand: 'ASUS ', category_id: 'cat-laptops-510' },
                { brand: 'Apple', category_id: 'cat-laptops-510' },
              ]),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (masterPageFetched) {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          masterPageFetched = true;
          return new Response(
            JSON.stringify([
              {
                id: 'mp-510-1',
                category_id: 'cat-laptops-510',
                brand: 'Asus',
                model: 'ROG Zephyrus G16',
                model_key: 'asus:rog-zephyrus-g16:1024gb',
                name: 'ASUS ROG Zephyrus G16 1TB',
                slug: 'asus-rog-zephyrus-g16-1tb',
                min_price: 45_990_000,
                max_price: 48_990_000,
                merchant_count: 4,
                total_reviews: 12,
                average_rating: 4.35,
                user_rating_weighted: null,
                expert_rating: 4.9,
                status: 'published',
                specifications: {},
                key_specs: { screen: '16" 2.5K OLED 240Hz' },
              },
              {
                id: 'mp-510-2',
                category_id: 'cat-laptops-510',
                brand: 'ASUS',
                model: 'Zenbook S 14',
                model_key: 'asus:zenbook-s-14:1024gb',
                name: 'ASUS Zenbook S 14 1TB',
                slug: 'asus-zenbook-s-14-1tb',
                min_price: 39_990_000,
                max_price: 41_990_000,
                merchant_count: 5,
                total_reviews: 20,
                average_rating: 4.5,
                user_rating_weighted: 4.55,
                expert_rating: 4.5,
                status: 'published',
                specifications: { display: { refresh_rate_hz: 120 } },
                key_specs: { screen: '14" 3K OLED 120Hz' },
              },
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const facets510 = await rateApi510.getCategoryDirectoryFacets('laptops');
      assert.equal(
        facets510.brands.length,
        2,
        'getCategoryDirectoryFacets must merge case-variant Asus/ASUS/asus into a single brand facet (#510)'
      );
      assert.equal(facets510.brands[0]?.count, 3);
      assert.equal(facets510.brands[0]?.name, 'Asus');

      masterPageFetched = false;
      const filtered510 = await rateApi510.getMasterProducts({
        categorySlug: 'laptops',
        brands: ['asus'],
        minRefreshRateHz: 165,
        sort: 'rating_desc',
      });
      assert.ok(
        !capturedUrls510.some(
          (u) =>
            u.includes('/rest/v1/master_products') && u.includes('brand=in.')
        ),
        'getMasterProducts fallback must not apply case-sensitive brand=in. SQL filter (#510)'
      );
      assert.equal(
        filtered510.length,
        1,
        'getMasterProducts fallback must match 240Hz in key_specs.screen when minRefreshRateHz=165 and match brand case-insensitively (#510)'
      );
      assert.equal(filtered510[0]?.id, 'mp-510-1');

      masterPageFetched = false;
      const sorted510 = await rateApi510.getMasterProducts({
        categorySlug: 'laptops',
        brands: ['asus'],
        sort: 'rating_desc',
      });
      assert.equal(sorted510.length, 2);
      // The shown rating orders the list: 4.55 (weighted) above 4.35 (the
      // average); the expert score (4.9) is shown apart (DOS/Rate#1545).
      assert.deepEqual(
        sorted510.map((p) => p.id),
        ['mp-510-2', 'mp-510-1'],
        'rating_desc sorts by the shown rating, not by expert_rating (#1545)'
      );
      masterPageFetched = false;
      const rated510 = await rateApi510.getMasterProducts({
        categorySlug: 'laptops',
        brands: ['asus'],
        minRating: 4.5,
      });
      assert.deepEqual(
        rated510.map((p) => p.id),
        ['mp-510-2'],
        'minRating compares the shown rating; an expert 4.9 does not pass (#1545)'
      );
      // Pinned, not changed (#1631): at x.x5 the filter rounds half up on the
      // decimal value, as the RPC does and as the pages now show it. 4.35
      // shows 4.4 and passes 4.4, 4.55 shows 4.6 and passes 4.6.
      const ratedIds510 = async (minRating: number) => {
        masterPageFetched = false;
        const rows = await rateApi510.getMasterProducts({
          categorySlug: 'laptops',
          brands: ['asus'],
          minRating,
        });
        return rows.map((p) => p.id).sort();
      };
      assert.deepEqual(
        await ratedIds510(4.4),
        ['mp-510-1', 'mp-510-2'],
        'a stored 4.35 shows 4.4 and passes minRating 4.4 (#1631)'
      );
      assert.deepEqual(
        await ratedIds510(4.6),
        ['mp-510-2'],
        'a stored 4.55 shows 4.6 and passes minRating 4.6 (#1631)'
      );
      assert.deepEqual(await ratedIds510(4.7), []);
    } finally {
      globalThis.fetch = origFetch510;
    }
  }

  console.log(
    '  ✅ [71/72] Case-insensitive brand facets, fractional TB storage labels & getMasterProducts fallback hardening (#510) passed'
  );

  console.log('🎉 Core Architecture suite passed: sections 67 to 71');
}

runPart05();
