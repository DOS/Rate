import assert from 'node:assert/strict';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 98 to 106 of the former core-rate-architecture.test.ts, from "Server Rate Deals Radar & Cached Query Key Bounds (#858)" to "Issue #898: Deal Radar & Leaderboard Engine Numeric, Criterion & Input".
async function runPart09() {
  console.log('🧪 Rate Core Architecture suite: sections 98 to 106');
  await installCssStub();

  // /api/health reads the database (#829): stub PostgREST and the public env.
  const healthMod = require('../../health') as typeof import('../../health');

  const rateApiMod829 =
    require('../../../lib/rate-api') as typeof import('../../../lib/rate-api');

  const withHealthDatabase = async <T>(
    respond: (url: string, init?: RequestInit) => Promise<Response>,
    run: () => Promise<T>
  ): Promise<T> => {
    const urlEnv = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');
    const anonEnv = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');
    const prevUrl = process.env[urlEnv];
    const prevAnon = process.env[anonEnv];
    const prevFetch = globalThis.fetch;
    process.env[urlEnv] = prevUrl || 'https://stub.supabase.test';
    process.env[anonEnv] = prevAnon || 'stub-public-token';
    healthMod.resetHealthCacheForTests();
    // The client is cached; it must not outlive the stub env and point later
    // guards at the stub host.
    rateApiMod829.resetRateClientForTests();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      respond(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
        init
      )) as typeof fetch;
    try {
      return await run();
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) delete process.env[urlEnv];
      else process.env[urlEnv] = prevUrl;
      if (prevAnon === undefined) delete process.env[anonEnv];
      else process.env[anonEnv] = prevAnon;
      healthMod.resetHealthCacheForTests();
      rateApiMod829.resetRateClientForTests();
    }
  };

  const supaUrlEnvKey = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');

  const supaAnonEnvKey = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');

  process.env[supaUrlEnvKey] =
    process.env[supaUrlEnvKey] || 'https://stub.supabase.test';

  process.env[supaAnonEnvKey] =
    process.env[supaAnonEnvKey] || 'stub-public-token';

  // =========================================================================
  // 98. Server Rate Deals Radar & Cached Query Key Bounds (#858)
  // =========================================================================
  {
    const {
      MAX_DEAL_RADAR_CLUSTERS,
      getCachedMasterProductOffers,
      getCachedMasterProductReviews,
      getCachedMerchantProfileById,
      normalizeCachedFacetCategory,
      normalizeDealRadarOptions,
      sanitizeCachedCompareSlugsCsv,
      sanitizeCachedEntityId,
      sanitizeCachedInspectQuery,
      sanitizeCachedProductSlug,
    } = await import('../index');

    assert.equal(normalizeCachedFacetCategory(undefined), 'smartphones');
    assert.equal(normalizeCachedFacetCategory('  '), 'smartphones');
    assert.equal(
      normalizeCachedFacetCategory('  SMARTPHONES\u0000 '),
      'smartphones'
    );
    assert.equal(normalizeCachedFacetCategory('tablets'), 'tablets');
    assert.equal(normalizeCachedFacetCategory('arbitrary-category'), 'all');

    assert.equal(await getCachedMerchantProfileById('  \u0000 '), null);
    assert.deepEqual(await getCachedMasterProductOffers('  \u0000 '), []);
    assert.deepEqual(await getCachedMasterProductReviews('  \u0000 '), []);

    assert.deepEqual(
      normalizeDealRadarOptions({
        categorySlug: '  SMARTPHONES\u0000 ',
        platform: '  Shopee\u0007 ',
        limit: 999,
      }),
      {
        categoryFilter: 'smartphones',
        platformFilter: 'shopee',
        limit: 50,
        officialOnly: false,
        minTrust: 0,
      }
    );
    assert.deepEqual(
      normalizeDealRadarOptions({
        categorySlug: 'arbitrary-invalid-category',
        platform: 'bad/platform!@#',
        limit: -5,
      }),
      {
        categoryFilter: 'all',
        platformFilter: 'all',
        limit: 12,
        officialOnly: false,
        minTrust: 0,
      }
    );
    assert.equal(MAX_DEAL_RADAR_CLUSTERS, 500);

    // Every offer of a cluster counts: with the priciest of 250 offers last,
    // the spread still reaches it (DOS/Rate#867; a 200-offer slice made it 0).
    {
      const { computeCrossPlatformDealRadarFromData: radar867 } =
        await import('../index');
      const offers867 = Array.from({ length: 250 }, (_, i) => ({
        id: 'o867-' + i,
        platform: i % 2 ? 'shopee' : 'lazada',
        url: 'https://example.test/867/' + i,
        price_current: i < 249 ? 10_000_000 : 12_000_000,
        price_original: null,
        merchant: {
          id: 'm867-' + i,
          name: 'Shop ' + i,
          risk_score: 5,
          is_official: true,
        },
      }));
      const feed867 = radar867(
        [
          {
            master: {
              id: 'id-867',
              slug: 'phone-867',
              name: 'Phone 867',
              brand: 'Brand',
              category: 'smartphones',
              min_price: 10_000_000,
              max_price: 12_000_000,
            },
            offers: offers867,
          },
        ] as never,
        { categorySlug: 'all', limit: 10 }
      );
      assert.equal(feed867.totalOffersAnalyzed, 250);
      const spread867 = feed867.priceSpreadLeaders.find(
        (s) => s.productSlug === 'phone-867'
      );
      assert.ok(spread867, 'a 20% spread across 250 offers is reported');
      assert.equal(spread867.maxPrice, 12_000_000);
    }

    assert.equal(sanitizeCachedEntityId('  m-123\u0000\u0007  '), 'm-123');
    assert.equal(
      sanitizeCachedProductSlug('  iPhone-16-Pro\u0000 '),
      'iphone-16-pro'
    );
    assert.equal(sanitizeCachedProductSlug('bad/slug/../../etc'), '');
    assert.equal(
      sanitizeCachedCompareSlugsCsv(
        ' iPhone-16\u0000 , bad/slug , GALAXY-S24 , iphone-16 , pixel-9 , xiaomi-15 , extra-6 '
      ),
      'iphone-16,galaxy-s24,pixel-9,xiaomi-15'
    );
    assert.equal(
      sanitizeCachedInspectQuery('  https://shopee.vn/item\u0000\n123  '),
      'https://shopee.vn/item 123'
    );
    console.log(
      '  ✅ [98/99] Server Rate Deals Radar & Cached Query Key Bounds (#858) passed'
    );
  }

  // =========================================================================
  // 99. Review Vote Eligibility, Community Review Mapper & OpenAPI Origin Bounds (#860)
  // =========================================================================
  {
    const { evaluateVoterEligibility } =
      await import('../../../app/api/reviews/[id]/vote/route');
    const { toReviewItem } =
      await import('../../../app/api/v1/rate/reviews/route');
    const { normalizeOpenApiServerOrigin } = await import('../openapi');

    assert.equal(evaluateVoterEligibility(null).eligible, false);
    assert.equal(evaluateVoterEligibility(undefined).eligible, false);
    assert.equal(
      evaluateVoterEligibility({
        created_at: '2026-01-01T00:00:00Z',
        email_confirmed_at: '   ',
        phone_confirmed_at: 'not-a-timestamp',
      }).eligible,
      false
    );
    assert.equal(
      evaluateVoterEligibility({
        created_at: '1970-01-01T00:00:00Z',
        email_confirmed_at: '2026-01-01T00:00:00Z',
      }).eligible,
      false
    );
    assert.equal(
      evaluateVoterEligibility({
        created_at: new Date(Date.now() - 8 * 86_400_000).toISOString(),
        email_confirmed_at: '2026-01-01T00:00:00Z',
      }).eligible,
      true
    );

    const mappedNullStar = toReviewItem(
      {
        id: '  rev-1  ',
        author_name: '  Nguyen Van A  ',
        rating_star: null,
        comment: '  Đánh giá chi tiết sản phẩm  ',
        variation: '   ',
        created_at: 'invalid-date',
        upvotes: '12',
        downvotes: -3,
        report_count: '2',
        helpfulness_weight: null,
        fake_probability: '',
        reason: '   ',
      },
      { screen: 4.56, battery: 99 }
    );
    assert.equal(mappedNullStar.id, 'rev-1');
    assert.equal(mappedNullStar.author_name, 'Nguyen Van A');
    assert.equal(
      mappedNullStar.rating_star,
      5,
      'null rating_star must fall back to default 5 instead of coercing to 0'
    );
    assert.equal(mappedNullStar.variation, null);
    assert.ok(Number.isFinite(Date.parse(mappedNullStar.created_at)));
    assert.equal(mappedNullStar.upvotes, 12);
    assert.equal(mappedNullStar.downvotes, 0);
    assert.equal(mappedNullStar.report_count, 2);
    assert.equal(mappedNullStar.fake_probability, null);
    assert.equal(mappedNullStar.reason, null);
    assert.deepEqual(mappedNullStar.criteria_ratings, { screen: 4.6 });

    assert.equal(
      normalizeOpenApiServerOrigin(123 as unknown as string),
      'https://rate.vn'
    );
    assert.equal(
      normalizeOpenApiServerOrigin('https://user:pass@rate.vn/api'),
      'https://rate.vn'
    );
    assert.equal(
      normalizeOpenApiServerOrigin('https://staging.rate.vn/path'),
      'https://staging.rate.vn'
    );
    console.log(
      '  ✅ [99/99] Review Vote Eligibility, Community Review Mapper & OpenAPI Origin Bounds (#860) passed'
    );
  }

  // 100. Issue #864: API Handler Price/IP Bounds, Watchlist Offer Selection, and Crowd Ingest URL Checks
  {
    const {
      extractClientRateLimitKey,
      isSafeCrowdIngestHttpUrl,
      parseOptionalVndPriceParam,
      resolveWatchlistMasterPriceBounds,
      selectBestOfferFromListings,
      withPlausibleMinPrice,
    } = await import('../api-handler');

    assert.equal(
      parseOptionalVndPriceParam('15000000', Number.NaN),
      15_000_000,
      'parseOptionalVndPriceParam must fall back to 500M cap when maxVnd is NaN'
    );
    assert.deepEqual(
      resolveWatchlistMasterPriceBounds(null, 24_990_000, Number.NaN),
      {
        currentMinPrice: 24_990_000,
        currentMaxPrice: 24_990_000,
      },
      'null master must fall back to bestOfferPrice without throwing'
    );
    assert.deepEqual(
      resolveWatchlistMasterPriceBounds(
        { min_price: true, max_price: true },
        24_990_000
      ),
      {
        currentMinPrice: 24_990_000,
        currentMaxPrice: 24_990_000,
      },
      'boolean min_price/max_price must not coerce to 1 VND'
    );

    assert.equal(extractClientRateLimitKey(null), 'anon');
    const spoofedHeaders = {
      get(name: string) {
        return name.toLowerCase() === 'x-forwarded-for'
          ? ' 203.0.113.10\r\n\u0000 , 10.0.0.1 '
          : null;
      },
    } as unknown as Headers;
    assert.equal(extractClientRateLimitKey(spoofedHeaders), '203.0.113.10');
    const wsHeaders = new Headers({
      'x-forwarded-for': ' 203.0.113.10\t99 , 10.0.0.1 ',
    });
    assert.equal(extractClientRateLimitKey(wsHeaders), '203.0.113.1099');
    // On Vercel the platform-set IP wins over a client-supplied forwarded
    // chain; elsewhere that header is client input and ignored (#1307).
    const vercelHeaders = new Headers({
      'x-vercel-forwarded-for': '198.51.100.7',
      'x-forwarded-for': '203.0.113.10, 10.0.0.1',
    });
    const previousVercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    assert.equal(extractClientRateLimitKey(vercelHeaders), '198.51.100.7');
    delete process.env.VERCEL;
    assert.equal(extractClientRateLimitKey(vercelHeaders), '203.0.113.10');
    if (previousVercel !== undefined) process.env.VERCEL = previousVercel;

    const plausibleBoolMaster = withPlausibleMinPrice(
      { min_price: true as unknown as number },
      [{ price_current: 28_990_000 }]
    );
    assert.equal(
      plausibleBoolMaster.min_price,
      28_990_000,
      'withPlausibleMinPrice must ignore boolean min_price and use plausible offer price'
    );

    const bestOfferRes = selectBestOfferFromListings([
      {
        id: 'off-bool',
        title: 'Boolean Price Offer',
        price_current: true as unknown as number,
        price_original: 0,
        stock: 10,
        url: 'https://shopee.vn/product/1/2',
        platform: 'shopee',
        merchant: { name: 'Bad Shop', platform: 'shopee', is_official: true },
      },
      {
        id: '  off-valid  ',
        title: '  Apple\u0000 iPhone 16 128GB  ',
        price_current: 21_990_000,
        price_original: 22_990_000,
        stock: 5,
        url: '  https://shopee.vn/product/88201679/27110898667  ',
        platform: 'shopee',
        merchant: {
          name: '  Apple\u0007 Flagship Store  ',
          platform: 'Shopee\u0000',
          is_official: true,
        },
      },
    ] as unknown as Parameters<typeof selectBestOfferFromListings>[0]);
    assert.equal(bestOfferRes.bestOffer?.id, 'off-valid');
    assert.equal(bestOfferRes.bestOffer?.title, 'Apple  iPhone 16 128GB');
    assert.equal(
      bestOfferRes.bestOffer?.merchant_name,
      'Apple  Flagship Store'
    );
    assert.equal(bestOfferRes.bestOffer?.platform, 'shopee');
    assert.deepEqual(bestOfferRes.offerPlatforms, ['shopee']);

    assert.equal(
      isSafeCrowdIngestHttpUrl(
        'https://shopee.vn/product-i.88201679.27110898667'
      ),
      true
    );
    assert.equal(
      isSafeCrowdIngestHttpUrl(
        'https://user:pass@shopee.vn/product-i.88201679.27110898667'
      ),
      false,
      'isSafeCrowdIngestHttpUrl must reject embedded URL credentials'
    );
    assert.equal(
      isSafeCrowdIngestHttpUrl('ftp://shopee.vn/product-i.1.2'),
      false
    );

    console.log(
      '  ✅ [100/100] API Handler Price/IP Bounds, Watchlist Offer Selection & Crowd Ingest URL Checks (#864) passed'
    );
  }

  // 101. Issue #868: Inspect Observed Price Bounds, Health TTL Clock Guard & Revalidate Token Checks
  {
    const { NextRequest } = await import('next/server');
    const { resolveInspectObservedPrices } = await import('../api-handler');
    const { extractProvidedToken, verifyRevalidateSecret } =
      await import('../../../app/api/v1/rate/revalidate/route');

    assert.deepEqual(
      resolveInspectObservedPrices({
        queryPrice: null,
        queryOriginalPrice: null,
        matchedOfferPriceCurrent: true,
        matchedOfferPriceOriginal: true,
        masterMinPrice: 18_990_000,
      }),
      {
        observedPrice: 18_990_000,
        observedOriginalPrice: 0,
      },
      'resolveInspectObservedPrices must reject boolean price_current/price_original and fall back to masterMinPrice'
    );
    assert.deepEqual(
      resolveInspectObservedPrices({
        queryPrice: null,
        queryOriginalPrice: null,
        matchedOfferPriceCurrent: 22_990_000.4,
        matchedOfferPriceOriginal: 25_990_000.4,
        masterMinPrice: 20_000_000,
      }),
      {
        observedPrice: 22_990_000,
        observedOriginalPrice: 25_990_000,
      }
    );
    assert.deepEqual(
      resolveInspectObservedPrices({
        queryPrice: 24_990_000,
        queryOriginalPrice: null,
        matchedOfferPriceCurrent: 22_990_000,
        matchedOfferPriceOriginal: 25_990_000,
        masterMinPrice: 20_000_000,
      }),
      {
        observedPrice: 24_990_000,
        observedOriginalPrice: 0,
      },
      'when queryPrice is provided without queryOriginalPrice, matchedOfferPriceOriginal must not be attached'
    );

    assert.equal(
      verifyRevalidateSecret('secret\u0000123', 'secret\u0000123'),
      false
    );
    assert.equal(verifyRevalidateSecret('secret 123', 'secret 123'), false);
    assert.equal(
      verifyRevalidateSecret('aaaa-aaaa-aaaa', 'aaaa-aaaa-aaaa'),
      true
    );
    assert.equal(
      extractProvidedToken(
        new NextRequest('https://rate.vn/api/v1/rate/revalidate', {
          headers: { 'x-rate-revalidate-token': 'tok\u0007en' },
        })
      ),
      null
    );

    let probes868 = 0;
    await withHealthDatabase(
      async () => {
        probes868++;
        return new Response(JSON.stringify([{ id: 'cat-1' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      async () => {
        assert.equal(await healthMod.checkDatabase(100_000), 'ok');
        assert.equal(probes868, 1);
        // Same window: cached
        assert.equal(await healthMod.checkDatabase(105_000), 'ok');
        assert.equal(probes868, 1);
        // Backward clock jump (now < cached.at): must not blindly trust a future-stamped cache
        assert.equal(await healthMod.checkDatabase(50_000), 'ok');
        assert.equal(probes868, 2);
      }
    );

    console.log(
      '  ✅ [101/101] Inspect Observed Price Bounds, Health TTL Clock Guard & Revalidate Token Checks (#868) passed'
    );
  }

  // 102. Cache-Tags Revalidation/BigInt Guards & Api-Handler Parameter Bounds (#890)
  {
    const cacheTagsMod =
      require('../cache-tags') as typeof import('../cache-tags');
    const apiHandlerMod =
      require('../api-handler') as typeof import('../api-handler');

    assert.equal(
      cacheTagsMod.productCacheTag('  Apple-iPhone-18\u0000 '),
      'rate:product:apple-iphone-18'
    );
    assert.equal(
      cacheTagsMod.categoryCacheTag('  Smartphones\u0085 '),
      'rate:category:smartphones'
    );
    assert.equal(
      cacheTagsMod.merchantCacheTag('  Shopee:123\u0007 '),
      'rate:merchant:shopee:123'
    );
    assert.equal(
      cacheTagsMod.isSafeRevalidationPath('/smartphones\u0085/iphone'),
      false,
      'isSafeRevalidationPath must reject C1 control characters'
    );
    assert.equal(
      cacheTagsMod.isSafeRevalidationPath('/smartphones/iphone 18'),
      false,
      'isSafeRevalidationPath must reject internal whitespace'
    );
    assert.equal(
      cacheTagsMod.canonicalizeCacheParams({
        big: BigInt('9007199254740993'),
        arr: [1, () => {}, Symbol('x')],
      }),
      '{"arr":[1,null,null],"big":"9007199254740993"}'
    );
    assert.equal(
      apiHandlerMod.sanitizePublicApiError(
        new apiHandlerMod.PublicApiError('Invalid\u0000\r\nquery param')
      ),
      'Invalid query param'
    );
    assert.equal(
      apiHandlerMod.parseBoundedIntParam(true as unknown as string, 25, 1, 100),
      25
    );
    assert.equal(
      apiHandlerMod.parseBoundedNumberParam(123 as unknown as string, 1, 100),
      undefined
    );
    assert.equal(
      apiHandlerMod.parseBoundedStringParam({} as unknown as string, 50),
      null
    );

    console.log(
      '  ✅ [102/103] Cache-Tags Revalidation/BigInt Guards & Api-Handler Parameter Bounds (#890) passed'
    );
  }

  // 103. Deals, Extension & Server Rate Cache Input Bounds (#892)
  {
    const dealsMod = require('../deals') as typeof import('../deals');
    const extMod = require('../extension') as typeof import('../extension');

    const normOpts = dealsMod.normalizeDealRadarOptions({
      limit: true as unknown as number,
    });
    assert.equal(
      normOpts.limit,
      12,
      'normalizeDealRadarOptions must reject boolean limit: true and fall back to default 12'
    );

    const radarRes = dealsMod.computeCrossPlatformDealRadarFromData([
      {
        master: {
          id: 'mp-892',
          slug: 'iphone-18-pro',
          name: 'iPhone 18 Pro',
          brand: 'Apple',
          model: 'iPhone 18 Pro',
          category_id: null,
          min_price: 25_000_000,
          max_price: 28_000_000,
          expert_rating: true as unknown as number,
          user_rating_weighted: '4.8' as unknown as number,
          average_rating: 4.5,
          total_reviews: 12,
        } as unknown as import('../../../lib/rate-api').MasterProduct,
        offers: [
          {
            id: 'off-1',
            platform: 'shopee',
            price_current: 25_000_000,
            price_original: 27_000_000,
            url: 'https://shopee.vn/iPhone-18-Pro-i.1.2',
            merchant: {
              id: 'm-1',
              name: 'Shopee Mall',
              is_official: true,
              // A real score: junk is no score, so no low-risk deal (#1484).
              risk_score: 5,
              dosafe_risk_score: '90' as unknown as number,
              review_risk_score: false as unknown as number,
            },
          },
          {
            id: 'off-2',
            platform: 'lazada',
            price_current: 28_000_000,
            price_original: 28_000_000,
            url: 'https://www.lazada.vn/products/iphone-18-pro-i123.html',
            merchant: {
              id: 'm-2',
              name: 'Lazada Mall',
              is_official: true,
              risk_score: 10,
            },
          },
        ] as unknown as import('../../../lib/rate-api').MerchantOffer[],
      },
    ]);
    assert.equal(radarRes.genuineDeals.length, 1);
    assert.equal(
      radarRes.genuineDeals[0]?.jreviewsScore10,
      9.0,
      'computeCrossPlatformDealRadarFromData must ignore non-numeric expert_rating/user_rating_weighted'
    );
    assert.equal(
      radarRes.genuineDeals[0]?.merchantRiskScore,
      5,
      'resolveEffectiveMerchantRisk must ignore non-numeric risk scores and use fallback'
    );

    assert.equal(
      extMod.canonicalizeProductUrl(
        'https://shopee.vn/iPhone-18-i.111.222\u0000'
      ),
      null,
      'canonicalizeProductUrl must reject URLs containing control characters'
    );
    assert.equal(
      extMod.canonicalizeProductUrl('https://shopee.vn/iPhone 18-i.111.222'),
      null,
      'canonicalizeProductUrl must reject URLs containing internal whitespace'
    );
    assert.equal(
      extMod.detectPlatformFromInput(
        123 as unknown as string,
        'https://shopee.vn/iPhone-18-i.111.222\u0085'
      ),
      null,
      'detectPlatformFromInput must guard non-string platform and reject C1 control chars in URL'
    );
    assert.doesNotThrow(() =>
      extMod.detectAccessoryOrJunk({
        title: 123 as unknown as string,
        url: {} as unknown as string,
      })
    );
    assert.doesNotThrow(() =>
      extMod.extractStorageAndAmbiguity({
        title: 123 as unknown as string,
        selectedVariant: true as unknown as string,
      })
    );

    console.log(
      '  ✅ [103/104] Deals, Extension & Server Rate Cache Input Bounds (#892) passed'
    );
  }

  // 104. Rate Domain Core Image URL, Vote Count & Parser Bounds (#894)
  {
    const domainCoreMod =
      require('../../../lib/rate-domain-core') as typeof import('../../../lib/rate-domain-core');

    assert.equal(
      domainCoreMod.toSafeNonNegativeVoteCount(true),
      0,
      'toSafeNonNegativeVoteCount must reject boolean true'
    );
    assert.equal(
      domainCoreMod.toSafeNonNegativeVoteCount('15'),
      15,
      'toSafeNonNegativeVoteCount must accept numeric strings'
    );

    const bayesian = domainCoreMod.computeBayesianRatingSummary([
      {
        rating_star: true as unknown as number,
        helpfulness_weight: true as unknown as number,
        include_in_rating: true,
      },
    ]);
    assert.equal(
      bayesian.effectiveWeightSum,
      0,
      'computeBayesianRatingSummary must ignore non-numeric rating_star / helpfulness_weight'
    );

    assert.equal(
      domainCoreMod.isImageUrl('https://user:pass@evil.example/img.jpg'),
      false,
      'isImageUrl must reject URLs with embedded credentials'
    );
    assert.equal(
      domainCoreMod.isImageUrl('https://cdn.example.com/img\u0000.jpg'),
      false,
      'isImageUrl must reject URLs with control characters'
    );
    assert.equal(
      domainCoreMod.isImageUrl('//cdn.example.com/valid.jpg'),
      true,
      'isImageUrl must accept valid protocol-relative URLs'
    );

    assert.equal(
      domainCoreMod.sanitizePostgrestFilterToken(123 as unknown as string),
      '',
      'sanitizePostgrestFilterToken must guard non-string inputs'
    );
    assert.equal(
      domainCoreMod.parseEcommerceUrlOrQuery(null as unknown as string).isUrl,
      false,
      'parseEcommerceUrlOrQuery must guard non-string inputs'
    );
    assert.equal(
      domainCoreMod.stripEcommerceNoiseTokens(123 as unknown as string),
      '',
      'stripEcommerceNoiseTokens must guard non-string inputs'
    );
    assert.equal(
      domainCoreMod.extractProductKeywordFromUrl(
        'https://shopee.vn/iPhone-18-Pro-i.111.222\u0000'
      ),
      'iPhone 18 Pro',
      'extractProductKeywordFromUrl must strip control characters before parsing'
    );

    console.log(
      '  ✅ [104/105] Rate Domain Core Image URL, Vote Count & Parser Bounds (#894) passed'
    );
  }

  // 105. Rate API Offer Mapping, Risk Score & Master Row Bounds (#896)
  {
    const rateApiMod =
      require('../../../lib/rate-api') as typeof import('../../../lib/rate-api');

    assert.equal(
      rateApiMod.normalizeOfferOriginalPrice(10_000_000, true),
      null,
      'normalizeOfferOriginalPrice must reject boolean true'
    );
    assert.equal(
      rateApiMod.normalizeOfferOriginalPrice(10_000_000, '   '),
      null,
      'normalizeOfferOriginalPrice must reject whitespace-only strings'
    );
    assert.equal(
      rateApiMod.normalizeOfferOriginalPrice(10_000_000, 12_345_678.6),
      12_345_679,
      'normalizeOfferOriginalPrice must round fractional VND prices'
    );

    const trustOffer = rateApiMod.mapTrustViewRowToMerchantOffer(
      {
        id: 'off-1\u0000',
        merchant_id: 'm-1\u0000',
        platform: 'SHOPEE\u0000',
        title: 'iPhone 16 Pro\u0007',
        price_current: '25990000',
        price_original: true as unknown as number,
        stock: -10,
        rating_star: true as unknown as number,
        rating_count: '20' as unknown as number,
        url: 'https://shopee.vn/item\u0000',
        merchant_name: 'Apple Flagship\u0000',
        merchant_is_official: true,
        merchant_location: '\u0000',
        review_risk_breakdown: [] as unknown as Record<string, unknown>,
      },
      -500
    );
    assert.equal(trustOffer.id, 'off-1');
    assert.equal(trustOffer.platform, 'shopee');
    assert.equal(trustOffer.title, 'iPhone 16 Pro');
    assert.equal(trustOffer.rating_star, 0);
    assert.equal(trustOffer.merchant.follower_count, 0);
    assert.equal(trustOffer.merchant.location, null);
    // A never-scored seller (no score, malformed breakdown) carries a
    // breakdown counting no review, so its baseline reads as no data
    // (DOS/Rate#1258).
    assert.equal(
      (trustOffer.merchant.review_risk_breakdown as { total_reviews?: number })
        ?.total_reviews,
      0
    );

    const mappedOffer = rateApiMod.mapOfferRowToMerchantOffer({
      id: 'off-2\u0000',
      platform: 'LAZADA\u0000',
      title: 'Galaxy S24\u0000',
      price_current: 20_000_000,
      price_original: null,
      stock: 5,
      rating_star: 4.8,
      rating_count: 10,
      url: 'https://www.lazada.vn/products/s24.html\u0000',
      merchants: {
        id: 'm-2\u0000',
        name: 'Samsung Official\u0000',
        platform: 'LAZADA',
        is_official: true,
        rating_star: true as unknown as number,
        follower_count: 1000,
      },
    });
    assert.equal(
      mappedOffer.merchant.rating_star,
      null,
      'mapOfferRowToMerchantOffer must reject boolean merchant rating_star'
    );
    assert.equal(mappedOffer.platform, 'lazada');

    assert.equal(
      rateApiMod.hasStoredReviewRisk({
        metadata: { review_risk_score: NaN },
      }),
      false,
      'hasStoredReviewRisk must reject NaN metadata.review_risk_score'
    );
    assert.equal(
      rateApiMod.hasStoredReviewRisk({
        metadata: { review_risk_score: -5 },
      }),
      false,
      'hasStoredReviewRisk must reject negative metadata.review_risk_score'
    );

    const dynRisk = rateApiMod.computeDynamicReviewRisk(
      [
        {
          id: 'r-1',
          author_name: 'Buyer',
          rating_star: 0,
          comment: 'Missing rating star',
          variation: null,
          created_at: '2026-01-01T00:00:00Z',
          reviewer_type: 'user',
          upvotes: 0,
          downvotes: 0,
          report_count: 0,
          helpfulness_weight: 1,
          include_in_rating: true,
          criteria_ratings: {},
          verdict: 'authentic',
          fake_probability: 0,
          flag_category: 'authentic',
          reason: null,
          signals: null,
        },
      ],
      { platform: '  FACEBOOK  ' }
    );
    assert.equal(
      dynRisk.reviewRiskScore,
      25,
      'computeDynamicReviewRisk must ignore 0-star rows in 1-2 star complaint calculation and normalize platform case'
    );

    const normMaster = rateApiMod.normalizeMasterProductRow(
      {
        id: 'mp-1',
        slug: 'apple-iphone-16-pro-max-256gb\u0000',
        metadata: [] as unknown as Record<string, unknown>,
      } as unknown as import('@repo/shared-data').MasterProduct,
      'invalid-cat' as unknown as import('../../../lib/rate-api').CanonicalCategorySlug
    );
    assert.equal(normMaster.slug, 'apple-iphone-16-pro-max-256gb');
    assert.equal(
      normMaster.thumbnail,
      '/img/devices/apple-iphone-16-pro-max-256gb.jpg'
    );

    console.log(
      '  \u2705 [105/106] Rate API Offer Mapping, Risk Score & Master Row Bounds (#896) passed'
    );
  }

  // 106. Issue #898: Deal Radar & Leaderboard Engine Numeric, Criterion & Input Bounds
  {
    const dealRadarMod =
      require('../../../lib/deal-radar') as typeof import('../../../lib/deal-radar');
    const lbMod =
      require('../../../lib/leaderboard-engine') as typeof import('../../../lib/leaderboard-engine');

    assert.equal(
      dealRadarMod.unwrapRadarPayload([]),
      null,
      'unwrapRadarPayload must reject top-level arrays'
    );
    assert.equal(
      dealRadarMod.unwrapRadarPayload({ data: [] }),
      null,
      'unwrapRadarPayload must reject array data envelopes'
    );

    const radarIdx898 = dealRadarMod.buildRadarIndex({
      generatedAt: '2026-01-01T00:00:00Z',
      genuineDeals: [
        {
          productSlug: 'iphone-16-pro\u0000',
          productName: 'iPhone 16 Pro',
          platform: 'shopee',
          merchantId: 'm-1',
          merchantName: 'Shop 1',
          priceCurrent: true as unknown as number,
          savingsVsMedianPct: true as unknown as number,
          claimedDiscountPct: 0,
          fakeMarkupPct: 0,
          verdict: 'best_market_deal',
        } as unknown as import('../../../lib/deal-radar').CrossPlatformDealRadarItem,
      ],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    } as unknown as import('../../../lib/deal-radar').CrossPlatformDealRadarResponse);
    const sig898 = dealRadarMod.getRadarSignal(radarIdx898, 'iphone-16-pro');
    assert.equal(
      sig898.savingsPct,
      0,
      'buildRadarIndex must not coerce boolean savingsVsMedianPct to 1'
    );

    assert.equal(
      dealRadarMod.radarLabel(
        {
          ...dealRadarMod.EMPTY_RADAR_SIGNAL,
          verdict:
            'invalid' as unknown as import('../../../lib/deal-radar').RadarVerdict,
          spreadPct: 12.5,
        },
        NaN,
        'en'
      ),
      '\u{1F4CA} +12.5% cross-platform spread',
      'radarLabel must normalize invalid verdict and sanitize NaN minSpreadPct to 0'
    );
    assert.equal(
      dealRadarMod.radarExportFields({
        ...dealRadarMod.EMPTY_RADAR_SIGNAL,
        verdict:
          'invalid' as unknown as import('../../../lib/deal-radar').RadarVerdict,
      }).verdict,
      'none',
      'radarExportFields must normalize invalid verdict to none'
    );

    assert.equal(
      lbMod.normalizeLeaderboardCategory('  LAPTOPS\u0000 '),
      'laptops',
      'normalizeLeaderboardCategory must strip control chars'
    );
    assert.equal(
      lbMod.normalizeLeaderboardCriterion('  BATTERY\u0007 '),
      'battery',
      'normalizeLeaderboardCriterion must strip control chars'
    );
    assert.equal(
      lbMod.normalizeLeaderboardPriceSegment('  UNDER15M\u0000 '),
      'under15m',
      'normalizeLeaderboardPriceSegment must strip control chars'
    );

    const scored898 = lbMod.scoreMasterProductForLeaderboard(
      {
        id: 'mp-898',
        slug: 'galaxy-s24-ultra\u0000',
        name: 'Samsung Galaxy S24 Ultra',
        brand: 'Samsung',
        model: 'S24 Ultra',
        average_rating: 4.8,
        total_reviews: 25,
        authentic_review_count: 0,
        min_price: 24_990_000,
      } as unknown as import('@repo/shared-data').MasterProduct,
      'invalid-crit' as unknown as import('../../../lib/leaderboard-engine').LeaderboardCriterionKey
    );
    assert.equal(
      scored898.authenticReviewCount,
      0,
      'scoreMasterProductForLeaderboard must preserve explicit authentic_review_count: 0'
    );
    // total_reviews is the marketplaces' rating count, not reviews Rate
    // stored and filtered, so it never becomes a blocked count (#1139).
    assert.equal(
      scored898.filteredNoiseReviewCount,
      0,
      'scoreMasterProductForLeaderboard must not derive a blocked count from total_reviews (#1139)'
    );
    const iphone15 = {
      id: 'mp-iphone-15',
      slug: 'apple-iphone-15-128gb',
      name: 'Apple iPhone 15 128GB',
      brand: 'Apple',
      user_rating_weighted: 4.6,
      total_reviews: 6833,
      authentic_review_count: 15,
    } as unknown as import('@repo/shared-data').MasterProduct;
    const lb1139 = lbMod.scoreMasterProductForLeaderboard(iphone15, 'combined');
    assert.equal(lb1139.authenticReviewCount, 15);
    assert.equal(
      lb1139.filteredNoiseReviewCount,
      0,
      'iPhone 15 (6833 marketplace ratings, 15 stored authentic) must not claim 6818 blocked reviews (#1139)'
    );
    assert.equal(
      lbMod.scoreMasterProductForLeaderboard(iphone15, 'combined', {
        'mp-iphone-15': 3,
        'mp-other': 99,
      }).filteredNoiseReviewCount,
      3,
      'the blocked count must be the stored filtered reviews of that product only (#1139)'
    );
    for (const bad of [-4, Number.NaN, '7' as unknown as number]) {
      assert.equal(
        lbMod.scoreMasterProductForLeaderboard(iphone15, 'combined', {
          'mp-iphone-15': bad,
        }).filteredNoiseReviewCount,
        bad === ('7' as unknown as number) ? 7 : 0,
        'filtered review counts must be non-negative integers (#1139)'
      );
    }
    const ranked1139 = lbMod.rankMasterProductsForLeaderboard([iphone15], {
      category: 'all',
      filteredReviewCounts: { 'mp-iphone-15': 2 },
    });
    assert.equal(
      ranked1139[0]?.filteredNoiseReviewCount,
      2,
      'rankMasterProductsForLeaderboard must pass filteredReviewCounts through (#1139)'
    );
    assert.ok(
      Number.isFinite(scored898.activeScore5) &&
        Number.isFinite(scored898.activeScore10),
      'scoreMasterProductForLeaderboard must normalize invalid criterion so activeScore5/10 stay finite'
    );

    assert.deepEqual(
      lbMod.computeProductStandingInCategory(
        null as unknown as import('@repo/shared-data').MasterProduct,
        []
      ),
      [],
      'computeProductStandingInCategory must guard null targetProduct'
    );
    assert.equal(
      lbMod.comparePositiveMinPrices(true as unknown as number, 10_000_000),
      'B',
      'comparePositiveMinPrices must reject boolean minPriceA'
    );

    console.log(
      '  ✅ [106/107] Deal Radar & Leaderboard Engine Numeric, Criterion & Input Bounds (#898) passed'
    );
  }

  console.log('🎉 Core Architecture suite passed: sections 98 to 106');
}

runPart09();
