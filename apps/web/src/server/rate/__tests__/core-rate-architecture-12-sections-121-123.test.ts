import assert from 'node:assert/strict';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 121 to 123 of the former core-rate-architecture.test.ts, from "Issue #978: api-handler URL/slug/vote guards & OpenAPI server origin b" to "Merchant Audit, Deep Inspect Exports & Radar Badge Bounds (#1020)".
async function runPart12() {
  console.log('🧪 Rate.vn Core Architecture suite: sections 121 to 123');
  await installCssStub();

  const supaUrlEnvKey = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');

  const supaAnonEnvKey = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');

  process.env[supaUrlEnvKey] =
    process.env[supaUrlEnvKey] || 'https://stub.supabase.test';

  process.env[supaAnonEnvKey] =
    process.env[supaAnonEnvKey] || 'stub-public-token';

  // 121. Issue #978: api-handler URL/slug/vote guards & OpenAPI server origin bounds
  {
    const {
      isSafeCrowdIngestHttpUrl,
      parseCompareSlugsParam,
      parseProductsFilterBounds,
      parseReviewsQueryParams,
      parseVersusQueryParams,
      parseWatchlistSlugsParam,
      resolveReviewVoteInput,
      selectBestOfferFromListings,
    } = await import('../api-handler');
    const { normalizeOpenApiServerOrigin } = await import('../openapi');

    assert.equal(
      normalizeOpenApiServerOrigin('https://rate.vn:8443/api'),
      'https://rate.vn'
    );
    assert.equal(
      normalizeOpenApiServerOrigin('http://10.0.0.1/api'),
      'https://rate.vn'
    );
    assert.equal(
      normalizeOpenApiServerOrigin('http://169.254.169.254/latest'),
      'https://rate.vn'
    );
    assert.equal(
      normalizeOpenApiServerOrigin('https://.rate.vn'),
      'https://rate.vn'
    );
    assert.equal(
      normalizeOpenApiServerOrigin('http://localhost:3000/api'),
      'http://localhost:3000'
    );

    assert.equal(
      isSafeCrowdIngestHttpUrl('https://shopee.vn:8443/item-i.1.2'),
      false
    );
    assert.equal(
      isSafeCrowdIngestHttpUrl('https://.shopee.vn/item-i.1.2'),
      false
    );
    assert.equal(
      isSafeCrowdIngestHttpUrl('https://shopee.vn/item-i.1.2'),
      true
    );

    const unsafeBest = selectBestOfferFromListings([
      {
        id: 'off-1',
        title: 'iPhone 16',
        price_current: 21_990_000,
        url: 'javascript:alert(1)',
        platform: 'shopee',
      },
    ]);
    assert.equal(unsafeBest.bestOffer?.url, '');

    assert.deepEqual(
      parseCompareSlugsParam('..,iphone-16,.bad,bad.,a..b,galaxy-s24'),
      ['iphone-16', 'galaxy-s24']
    );
    assert.deepEqual(
      parseWatchlistSlugsParam('..,IPHONE-16,.bad,bad.,a..b,Galaxy-S24'),
      ['iphone-16', 'galaxy-s24']
    );
    assert.equal(
      parseVersusQueryParams(new URLSearchParams('pair=..-vs-iphone-16')),
      null
    );
    assert.equal(
      parseVersusQueryParams(new URLSearchParams('slugA=.bad&slugB=iphone-16')),
      null
    );
    assert.deepEqual(
      parseVersusQueryParams(
        new URLSearchParams('pair=iphone-16-vs-galaxy-s24')
      ),
      ['iphone-16', 'galaxy-s24']
    );

    assert.equal(parseReviewsQueryParams(new URLSearchParams('slug=..')), null);
    assert.equal(
      parseReviewsQueryParams(new URLSearchParams('slug=.iphone-16')),
      null
    );
    assert.equal(
      parseReviewsQueryParams(new URLSearchParams('slug=iphone-16'))?.slug,
      'iphone-16'
    );

    assert.equal(resolveReviewVoteInput(['up']), null);
    assert.deepEqual(
      parseProductsFilterBounds(
        new URLSearchParams(
          'category=smartphones&brands=...,--,Apple,A..B,Samsung'
        )
      )?.brands,
      ['Apple', 'Samsung']
    );

    const {
      canonicalizeProductUrl,
      detectPlatformFromInput,
      detectAccessoryOrJunk,
      extractStorageAndAmbiguity,
      ingestExtensionCrowdSignal,
      normalizeDealRadarOptions,
      computeCrossPlatformDealRadarFromData,
    } = await import('@/server/rate');

    assert.equal(canonicalizeProductUrl('https://localhost/p/123'), null);
    assert.equal(canonicalizeProductUrl('https://127.0.0.1/p/123'), null);
    assert.equal(canonicalizeProductUrl('https://[::1]/p/123'), null);
    assert.equal(
      canonicalizeProductUrl('https://shopee.vn:8443/i.123.456'),
      null
    );
    assert.equal(canonicalizeProductUrl('https://shopee..vn/i.123.456'), null);
    assert.equal(
      canonicalizeProductUrl('https://shopee.vn/i.123.456?sp_atk=abc'),
      'https://shopee.vn/i.123.456'
    );

    assert.equal(
      detectPlatformFromInput(null, 'https://shopee.vn:8443/i.123.456'),
      null
    );
    assert.equal(
      detectPlatformFromInput(null, 'https://.shopee.vn/i.123.456'),
      null
    );
    assert.equal(
      detectPlatformFromInput(null, 'https://shopee.vn/i.123.456'),
      'shopee'
    );

    assert.deepEqual(detectAccessoryOrJunk(null as never), {
      isAccessory: false,
      reason: null,
      message: null,
    });
    assert.equal(extractStorageAndAmbiguity([] as never).storageGb, null);

    for (const badId of ['...', '0', 'null', 'NaN', '.123', '123.']) {
      const res = await ingestExtensionCrowdSignal({
        userConsentOptIn: true,
        platform: 'shopee',
        url: 'https://shopee.vn/Apple-iPhone-16-i.88019283.24918273645',
        title: 'Apple iPhone 16 128GB',
        price: 21_990_000,
        externalItemId: badId,
      });
      assert.equal(res.accepted, false);
      assert.equal(res.jobState, 'rejected_invalid_url');
    }

    assert.equal(
      normalizeDealRadarOptions({ platform: '---' }).platformFilter,
      'all'
    );
    assert.equal(normalizeDealRadarOptions([] as never).platformFilter, 'all');

    const radar = computeCrossPlatformDealRadarFromData([
      {
        master: {
          id: 'mp-1',
          slug: 'iphone-16',
          name: 'iPhone 16',
          brand: 'Apple',
          category_slug: 'smartphones',
        } as never,
        offers: [
          {
            id: 'o1',
            platform: 'shopee',
            price_current: 20_000_000,
            price_original: 22_000_000,
            url: 'javascript:alert(1)',
            // A scored seller: no score is no low-risk deal (DOS/Rate#1484).
            merchant: {
              id: 'm1',
              name: 'Shop A',
              is_official: true,
              risk_score: 5,
            },
          } as never,
          {
            id: 'o2',
            platform: 'lazada',
            price_current: 24_000_000,
            price_original: 30_000_000,
            url: 'https://www.lazada.vn:8443/products/i123.html',
            merchant: { id: 'm2', name: 'Shop B', is_official: true },
          } as never,
        ],
      },
    ]);
    assert.equal(radar.genuineDeals[0]?.offerUrl, '');
    assert.equal(radar.priceSpreadLeaders[0]?.cheapestOfferUrl, '');
    assert.equal(radar.fakeSaleTraps[0]?.offerUrl, '');

    const {
      readBearerToken,
      readCookieAccessToken,
      isSameOriginRequest,
      mapRpcRejection,
    } = await import('../request-auth');
    const { hasSupabaseAuthCookie } = await import('@/lib/supabase/cookies');
    const { sanitizeBrowserAccessToken } =
      await import('@/lib/auth/access-token');

    assert.equal(readBearerToken(null as never), '');
    assert.equal(
      readBearerToken(
        new Request('https://rate.vn/api', {
          headers: { Authorization: 'Bearer null' },
        })
      ),
      ''
    );
    assert.equal(
      await readCookieAccessToken([
        {
          name: 'sb-proj-auth-token',
          value: JSON.stringify({ access_token: 'undefined' }),
        },
      ]),
      null
    );
    assert.equal(
      await readCookieAccessToken([
        {
          name: 'sb--auth-token',
          value: JSON.stringify({
            access_token: ['dummy', 'session', '12345678'].join('-'),
          }),
        },
      ]),
      null
    );
    assert.equal(await readCookieAccessToken(null as never), null);

    assert.equal(
      isSameOriginRequest(
        new Request('https://rate.vn/api', {
          headers: { Origin: 'null', Host: 'rate.vn' },
        })
      ),
      false
    );
    assert.equal(
      isSameOriginRequest(
        new Request('https://rate.vn/api', {
          headers: {
            Origin: 'https://user:pass@rate.vn',
            Host: 'rate.vn',
          },
        })
      ),
      false
    );
    assert.equal(
      isSameOriginRequest(
        new Request('https://rate.vn/api', {
          headers: {
            Origin: 'https://rate.vn',
            'x-forwarded-host': 'rate..vn',
          },
        })
      ),
      false
    );
    assert.equal(
      isSameOriginRequest(
        new Request('https://rate.vn/api', {
          headers: { Origin: 'https://rate.vn', Host: 'rate.vn' },
        })
      ),
      true
    );

    assert.equal(mapRpcRejection([] as never, {}), null);
    assert.equal(mapRpcRejection({ code: 'P0001' }, [] as never), null);
    assert.equal(
      hasSupabaseAuthCookie([
        { name: 'sb--auth-token', value: 'eyJhbGciOiJIUzI1NiJ9' },
      ]),
      false
    );
    assert.equal(sanitizeBrowserAccessToken('null'), null);
    assert.equal(sanitizeBrowserAccessToken('undefined'), null);

    const {
      implausiblyLowOfferIds: implausiblyLowOfferIds983,
      plausibleOffers: plausibleOffers983,
    } = await import('@repo/shared-data/rules');
    const {
      buildKeySpecLine: buildKeySpecLine983,
      rankRelatedCompetitors: rankRelatedCompetitors983,
    } = await import('../../../lib/product-competitors');
    const {
      buildPopular1v1BattlesForCategory: buildPopular1v1BattlesForCategory983,
      computeJReviewsCriteriaScores: computeJReviewsCriteriaScores983,
      computeProductStandingInCategory: computeProductStandingInCategory983,
      rankMasterProductsForLeaderboard: rankMasterProductsForLeaderboard983,
      scoreMasterProductForLeaderboard: scoreMasterProductForLeaderboard983,
    } = await import('../../../lib/leaderboard-engine');

    const rawOffers983 = [
      ['array-offer'] as never,
      { id: '0', price_current: 1_000_000 },
      { id: 'null', price_current: 1_000_000 },
      { id: '---', price_current: 1_000_000 },
      { id: 'bait-offer-1', price_current: 1_000_000 },
      { id: 'real-1', price_current: 25_000_000 },
      { id: 'real-2', price_current: 26_000_000 },
      { id: 'real-3', price_current: 27_000_000 },
      { id: 'real-4', price_current: 28_000_000 },
      { id: 'real-5', price_current: 29_000_000 },
      { id: 'real-6', price_current: 30_000_000 },
    ];
    assert.equal(plausibleOffers983(rawOffers983).length, 6);
    assert.deepEqual(
      [...implausiblyLowOfferIds983(rawOffers983)],
      ['bait-offer-1']
    );

    const competitors983 = rankRelatedCompetitors983(
      [
        ['array-peer'] as never,
        { slug: '---', min_price: 20_000_000 },
        { slug: 'null', min_price: 20_000_000 },
        { slug: 'bad..slug', min_price: 20_000_000 },
        { slug: 'IPhone-16-Pro', min_price: 24_000_000 },
        { slug: 'galaxy-s24-ultra', min_price: 25_000_000 },
      ],
      'iphone-16-pro',
      24_000_000
    );
    assert.equal(competitors983.length, 1);
    assert.equal(competitors983[0]?.slug, 'galaxy-s24-ultra');
    assert.equal(buildKeySpecLine983([] as never), '');

    assert.equal(computeJReviewsCriteriaScores983([] as never).screen, null);
    assert.equal(scoreMasterProductForLeaderboard983([] as never).slug, '');

    const sampleProducts983 = [
      ['array-product'] as never,
      {
        id: 'mp-1',
        slug: 'iphone-16-pro-max',
        name: 'iPhone 16 Pro Max',
        brand: 'Apple',
        model: 'iPhone 16 Pro Max',
        category_id: 'smartphones',
        user_rating_weighted: 4.8,
        expert_rating: 9.2,
        min_price: 29_990_000,
        max_price: 32_990_000,
      },
      {
        id: 'mp-2',
        slug: 'galaxy-s24-ultra',
        name: 'Galaxy S24 Ultra',
        brand: 'Samsung',
        model: 'Galaxy S24 Ultra',
        category_id: 'smartphones',
        user_rating_weighted: 4.7,
        expert_rating: 9.0,
        min_price: 26_990_000,
        max_price: 29_990_000,
      },
    ];
    const rankedWithBoolLimit983 = rankMasterProductsForLeaderboard983(
      sampleProducts983 as never,
      { limit: true as never }
    );
    assert.equal(rankedWithBoolLimit983.length, 2);

    assert.deepEqual(
      computeProductStandingInCategory983(
        [] as never,
        sampleProducts983 as never
      ),
      []
    );

    const battlesWithSlugless983 = buildPopular1v1BattlesForCategory983(
      [
        {
          ...(sampleProducts983[1] as Record<string, unknown>),
          slug: '',
        } as never,
        sampleProducts983[2] as never,
      ],
      'smartphones'
    );
    assert.deepEqual(battlesWithSlugless983, []);

    const {
      computeBayesianRatingSummary: computeBayesianRatingSummary986,
      computeCombinedDualScore: computeCombinedDualScore986,
      computeJReviewsWeight: computeJReviewsWeight986,
      detectStarDistributionAnomaly: detectStarDistributionAnomaly986,
      evaluateReviewTrustAssessment: evaluateReviewTrustAssessment986,
      extractPersistedBreakdown: extractPersistedBreakdown986,
      filterAndSortMerchants: filterAndSortMerchants986,
      getMasterProductCategorySlug: getMasterProductCategorySlug986,
      getMasterProductHref: getMasterProductHref986,
      isImageUrl: isImageUrl986,
      parseEcommerceUrlOrQuery: parseEcommerceUrlOrQuery986,
      productImageUrl: productImageUrl986,
      resolveProductImageUrl: resolveProductImageUrl986,
    } = await import('../../../lib/rate-domain-core');
    const {
      resolveCompareBatteryMah: resolveCompareBatteryMah986,
      resolveCompareDisplaySizeInch: resolveCompareDisplaySizeInch986,
      resolveCompareEffectiveUserRating: resolveCompareEffectiveUserRating986,
      resolveCompareExpertRating5: resolveCompareExpertRating5986,
      resolveCompareRamGb: resolveCompareRamGb986,
      resolveCompareStorageGb: resolveCompareStorageGb986,
    } = await import('../../../lib/rate-domain');

    assert.equal(
      evaluateReviewTrustAssessment986([] as never).breakdown.weight,
      0
    );
    assert.equal(computeCombinedDualScore986([] as never).overall, 0);
    assert.equal(computeJReviewsWeight986([] as never), 0);
    assert.equal(
      computeBayesianRatingSummary986(['bad' as never]).effectiveWeightSum,
      0
    );
    const anomaly986 = detectStarDistributionAnomaly986([
      ['array-rev'] as never,
      { rating_star: true as never, comment: '', flag_category: 'authentic' },
      { rating_star: 5, comment: '', flag_category: 'authentic' },
      { rating_star: 5, comment: '', flag_category: 'authentic' },
      { rating_star: 5, comment: '', flag_category: 'authentic' },
      { rating_star: 5, comment: '', flag_category: 'authentic' },
      { rating_star: 5, comment: '', flag_category: 'authentic' },
    ]);
    assert.equal(anomaly986.isAnomalous, true);

    assert.equal(isImageUrl986('/img/../secret.jpg'), false);
    assert.equal(
      isImageUrl986(`/img${String.fromCharCode(92)}secret.jpg`),
      false
    );
    assert.equal(isImageUrl986('https://cdn..example.com/a.jpg'), false);
    assert.equal(isImageUrl986('https://cdn.example.com:8443/a.jpg'), false);
    assert.equal(isImageUrl986('/img/devices/apple-iphone-16-128gb.jpg'), true);
    assert.equal(productImageUrl986([] as never), null);
    assert.equal(resolveProductImageUrl986([] as never), null);
    assert.equal(getMasterProductCategorySlug986([] as never), 'smartphones');
    assert.equal(getMasterProductHref986([] as never), '/smartphones');
    assert.equal(extractPersistedBreakdown986([] as never), null);
    assert.deepEqual(
      filterAndSortMerchants986([['array-merchant'] as never], [] as never),
      []
    );

    assert.equal(
      parseEcommerceUrlOrQuery986('https://shopee..vn/item-i.123.456').platform,
      null
    );
    assert.equal(
      parseEcommerceUrlOrQuery986('https://shopee.vn:8443/item-i.123.456')
        .platform,
      null
    );
    assert.equal(
      parseEcommerceUrlOrQuery986(
        'https://www.tiktok.com/@.../product/12345678'
      ).platformShopId,
      null
    );
    // Brand, series and CellphoneS sub-path listings are not products, as
    // in the extension (DOS/Rate#1246).
    for (const url of [
      'https://cellphones.com.vn/mobile/apple.html',
      'https://cellphones.com.vn/mobile/apple/iphone-16.html',
      'https://fptshop.com.vn/dien-thoai/samsung',
      'https://fptshop.com.vn/dien-thoai/iphone-16-series',
    ]) {
      assert.equal(parseEcommerceUrlOrQuery986(url).platformItemId, null, url);
    }
    assert.equal(
      parseEcommerceUrlOrQuery986(
        'https://cellphones.com.vn/op-lung-magsafe-iphone-16-series.html'
      ).platformItemId,
      'op-lung-magsafe-iphone-16-series'
    );
    assert.equal(
      parseEcommerceUrlOrQuery986(
        'https://cellphones.com.vn/iphone-16-pro-max.html'
      ).platformItemId,
      'iphone-16-pro-max'
    );
    // TikTok Shop's pdp pages carry the id last (DOS/Rate#1245).
    for (const url of [
      'https://www.tiktok.com/shop/vn/pdp/apple-iphone-16-128gb/1729384756',
      'https://www.tiktok.com/shop/pdp/apple-iphone-16-128gb/1729384756',
    ]) {
      assert.equal(
        parseEcommerceUrlOrQuery986(url).platformItemId,
        '1729384756',
        url
      );
    }
    assert.equal(
      parseEcommerceUrlOrQuery986('https://cellphones.com.vn/..')
        .platformItemId,
      null
    );
    assert.equal(
      parseEcommerceUrlOrQuery986('https://rate.vn/smartphones/null')
        .internalSlug,
      null
    );
    assert.equal(
      parseEcommerceUrlOrQuery986('/smartphones/undefined').internalSlug,
      null
    );

    assert.equal(resolveCompareEffectiveUserRating986([] as never), 0);
    assert.equal(resolveCompareExpertRating5986([] as never), null);
    assert.equal(resolveCompareDisplaySizeInch986([] as never), null);
    assert.equal(resolveCompareRamGb986([] as never), null);
    assert.equal(resolveCompareStorageGb986([] as never), null);
    assert.equal(resolveCompareBatteryMah986([] as never), null);

    // #988: merchant-directory, seo & navigation input/URL bounds
    const {
      DEFAULT_MERCHANT_DIRECTORY_FILTERS: defaultMerchFilters988,
      filterMerchantDirectory: filterMerchantDirectory988,
      pageMerchantDirectory: pageMerchantDirectory988,
      parseMerchantDirectoryFilters: parseMerchantDirectoryFilters988,
      summarizeMerchantDirectory: summarizeMerchantDirectory988,
    } = await import('../../../lib/merchant-directory');
    const { SITE_URL: siteUrl988, absoluteUrl: absoluteUrl988 } =
      await import('../../../lib/seo');
    const { formatHref: formatHref988, isAppLink: isAppLink988 } =
      await import('../../../lib/navigation');

    const parsedMerchFilters988 = parseMerchantDirectoryFilters988((k) =>
      k === 'platform' ? '---' : (123 as never)
    );
    assert.equal(parsedMerchFilters988.platform, 'all');
    assert.equal(parsedMerchFilters988.query, '');

    const summary988 = summarizeMerchantDirectory988([
      ['array-merchant'] as never,
      {
        id: 'm1',
        name: 'Store 1',
        platform: '---',
        platform_shop_id: 's1',
        slug: 'store-1',
        is_official: 'false' as never,
        trust_score: 90,
        review_risk_score: 5,
        product_count: 10,
        follower_count: 100,
      } as never,
      {
        id: 'm2',
        name: 'Store 2',
        platform: 'shopee',
        platform_shop_id: 's2',
        slug: 'store-2',
        is_official: 1 as never,
        trust_score: 95,
        review_risk_score: 2,
        product_count: 20,
        follower_count: 200,
      } as never,
    ]);
    assert.equal(summary988.total, 2);
    assert.equal(summary988.official, 1);
    assert.equal(summary988.platformCounts['---'], undefined);
    assert.equal(summary988.platformCounts.shopee, 1);

    const filteredMerch988 = filterMerchantDirectory988(
      [
        ['array-merchant'] as never,
        {
          id: 'm1',
          name: 'Store 1',
          platform: 'shopee',
          platform_shop_id: 's1',
          slug: 'store-1',
          is_official: 'false' as never,
          trust_score: 90,
          review_risk_score: 5,
          product_count: 10,
          follower_count: 100,
        } as never,
      ],
      { ...defaultMerchFilters988, officialOnly: true }
    );
    assert.equal(filteredMerch988.length, 0);

    const pagedMerch988 = pageMerchantDirectory988(
      [],
      defaultMerchFilters988,
      999_999_999,
      20
    );
    assert.equal(pagedMerch988.offset, 100_000);

    assert.equal(absoluteUrl988('/products/../admin'), siteUrl988);
    assert.equal(
      absoluteUrl988(`/products${String.fromCharCode(92)}admin`),
      siteUrl988
    );
    assert.equal(absoluteUrl988('https://rate..vn/smartphones'), siteUrl988);
    assert.equal(
      absoluteUrl988('https://rate.vn:8443/smartphones'),
      siteUrl988
    );
    assert.equal(absoluteUrl988('https://rate.vn/a b'), siteUrl988);

    assert.equal(isAppLink988('/products/../admin'), false);
    assert.equal(
      isAppLink988(`/products${String.fromCharCode(92)}admin`),
      false
    );
    assert.equal(formatHref988('/products/../admin'), '#');
    assert.equal(
      formatHref988(`/products${String.fromCharCode(92)}admin`),
      '#'
    );
    assert.equal(formatHref988('https://rate..vn/smartphones'), '#');
    assert.equal(formatHref988('https://rate.vn:8443/smartphones'), '#');

    // #990: rate-api offer mapping, slug guards & batch ID bounds
    const {
      getMasterProductBySlug: getMasterProductBySlug990,
      getMasterProductOffers: getMasterProductOffers990,
      getMasterProductOffersBatch: getMasterProductOffersBatch990,
      mapOfferRowToMerchantOffer: mapOfferRowToMerchantOffer990,
      mapTrustViewRowToMerchantOffer: mapTrustViewRowToMerchantOffer990,
    } = await import('../../../lib/rate-api');

    assert.equal(mapTrustViewRowToMerchantOffer990([] as never).id, '');
    const trustRow990 = mapTrustViewRowToMerchantOffer990({
      id: 'o1',
      merchant_id: 'm1',
      platform: 'shopee',
      title: 'Phone',
      price_current: 10_000_000,
      price_original: null,
      stock: 5,
      rating_star: 4.8,
      rating_count: 10,
      url: 'https://shopee.vn:8443/item',
      merchant_is_official: 'false' as never,
    });
    assert.equal(trustRow990.url, '');
    assert.equal(trustRow990.merchant.is_official, false);

    assert.equal(mapOfferRowToMerchantOffer990([] as never).id, '');
    const offerRow990 = mapOfferRowToMerchantOffer990({
      id: 'o2',
      platform: 'lazada',
      title: 'Phone 2',
      price_current: 12_000_000,
      price_original: null,
      stock: 3,
      rating_star: 4.9,
      rating_count: 20,
      url: 'javascript:alert(1)',
      merchants: {
        id: 'm2',
        name: 'Store 2',
        platform: 'lazada',
        is_official: 'false' as never,
        metadata: ['array-meta'] as never,
      },
    });
    assert.equal(offerRow990.url, '');
    assert.equal(offerRow990.merchant.is_official, false);

    assert.equal(await getMasterProductBySlug990('..'), null);
    assert.equal(await getMasterProductBySlug990('---'), null);
    assert.equal(await getMasterProductBySlug990('null'), null);
    assert.deepEqual(await getMasterProductOffers990('0'), []);
    assert.deepEqual(await getMasterProductOffers990('---'), []);
    const batchMap990 = await getMasterProductOffersBatch990([
      '0',
      'null',
      'undefined',
      '---',
    ]);
    assert.equal(batchMap990.size, 0);

    const {
      compareMasterProducts: compareMasterProducts992,
      normalizeMasterProductRow: normalizeMasterProductRow992,
      baselineReviewRisk: baselineReviewRisk992,
      persistedReviewRiskOf: persistedReviewRiskOf992,
      hasStoredReviewRisk: hasStoredReviewRisk992,
      computeDynamicReviewRisk: computeDynamicReviewRisk992,
      forEachWithConcurrency: forEachWithConcurrency992,
      getMerchantProfileById: getMerchantProfileById992,
    } = await import('../../../lib/rate-api');

    assert.deepEqual(
      await compareMasterProducts992(['..', 'null', 'undefined', '0', '---']),
      []
    );
    const arrRow992 = [] as never;
    assert.equal(normalizeMasterProductRow992(arrRow992), arrRow992);
    const badSlugRow992 = {
      slug: 'a..b',
      name: 'Test',
    } as never;
    assert.equal(normalizeMasterProductRow992(badSlugRow992), badSlugRow992);

    assert.equal(baselineReviewRisk992([] as never), 15);
    assert.equal(baselineReviewRisk992({ isOfficial: 'false' as never }), 15);
    assert.equal(baselineReviewRisk992({ isOfficial: true }), 0);
    assert.equal(persistedReviewRiskOf992([] as never), 0);
    assert.equal(hasStoredReviewRisk992([] as never), false);
    const dynRisk992 = computeDynamicReviewRisk992(
      [['array-review'] as never],
      { isOfficial: 'false' as never }
    );
    assert.equal(dynRisk992.reviewRiskScore, 15);
    assert.equal(dynRisk992.breakdown.total_reviews, 0);

    const visited992: number[] = [];
    await forEachWithConcurrency992([1, 2, 3], Number.NaN, async (item) => {
      visited992.push(item);
    });
    assert.deepEqual(visited992, [1, 2, 3]);
    await forEachWithConcurrency992(null as never, 2, async () => {});

    assert.equal(await getMerchantProfileById992('null'), null);
    assert.equal(await getMerchantProfileById992('---'), null);
    assert.equal(await getMerchantProfileById992('a..b'), null);

    const {
      getMasterProductReviews: getMasterProductReviews994,
      getMasterProductReviewSummary: getMasterProductReviewSummary994,
      getMasterProductPriceHistory: getMasterProductPriceHistory994,
      getMerchantsList: getMerchantsList994,
    } = await import('../../../lib/rate-api');

    assert.deepEqual(await getMasterProductReviews994('0'), []);
    assert.deepEqual(await getMasterProductReviews994('---'), []);
    const revSummary994 = await getMasterProductReviewSummary994('0', [
      null as never,
      [] as never,
      {
        id: 'r1',
        author_name: 'Buyer',
        rating_star: 5,
        comment: 'Great phone',
        variation: null,
        created_at: '2026-10-01T00:00:00Z',
        reviewer_type: 'user',
        upvotes: 1,
        downvotes: 0,
        report_count: 0,
        helpfulness_weight: 1,
        include_in_rating: true,
        criteria_ratings: {},
        verdict: 'authentic',
        fake_probability: 0.05,
        flag_category: 'authentic',
        reason: null,
        signals: null,
      },
    ]);
    assert.equal(revSummary994.total_analyzed, 1);
    assert.equal(revSummary994.authentic_pct, 100);

    const hist994 = await getMasterProductPriceHistory994(
      '0',
      undefined,
      null as never
    );
    assert.deepEqual(hist994.points, []);
    assert.equal(hist994.currentMinPrice, null);

    assert.deepEqual(
      await getMerchantsList994({ ids: ['0', 'null', 'undefined', '---'] }),
      []
    );
    assert.deepEqual(
      await getMerchantsList994({
        platformShopIds: ['0', 'null', 'undefined', '---'],
      }),
      []
    );

    const { resolveIncludeInRating: resolveIncludeInRating996 } =
      await import('../../../lib/rate-api');
    assert.equal(
      resolveIncludeInRating996(false, 'authentic', 'authentic'),
      false
    );
    assert.equal(
      resolveIncludeInRating996('false', 'authentic', 'authentic'),
      false
    );
    assert.equal(resolveIncludeInRating996(0, 'authentic', 'authentic'), false);
    assert.equal(
      resolveIncludeInRating996('0', 'authentic', 'authentic'),
      false
    );
    assert.equal(
      resolveIncludeInRating996('true', 'low_value_coin_spam', 'suspicious'),
      true
    );
    assert.equal(
      resolveIncludeInRating996(1, 'low_value_coin_spam', 'suspicious'),
      true
    );
    assert.equal(
      resolveIncludeInRating996(null, 'authentic', 'authentic'),
      true
    );
    assert.equal(
      resolveIncludeInRating996(undefined, 'authentic', 'fake'),
      false
    );
    assert.equal(
      resolveIncludeInRating996([] as never, 'seeding_fake', 'authentic'),
      false
    );

    console.log(
      '  ✅ [121/121] API Handler URL/Slug/Vote Guards & OpenAPI Server Origin Bounds (#978) passed'
    );
  }

  // 122. Cache-Tags Revalidation Bounds (#1016)
  {
    const { resolveRevalidationTargets } = await import('../cache-tags');
    const targets = resolveRevalidationTargets({
      tags: [
        'rate:---',
        'rate:000',
        'rate:__proto__',
        'rate:null',
        'rate:product:---',
        'rate:product:__proto__',
        'rate:products',
      ],
      slugs: ['---', '000', '__proto__', 'null', 'iphone-16-pro'],
      categories: ['---', '000', 'constructor', 'smartphones'],
      merchants: [
        '---',
        '000',
        'prototype',
        'shopee:---',
        'shopee:000',
        'shopee:__proto__',
        'shopee:apple-flagship',
      ],
    });
    assert.equal(targets.tags.includes('rate:---'), false);
    assert.equal(targets.tags.includes('rate:000'), false);
    assert.equal(targets.tags.includes('rate:__proto__'), false);
    assert.equal(targets.tags.includes('rate:null'), false);
    assert.equal(targets.tags.includes('rate:product:---'), false);
    assert.equal(targets.tags.includes('rate:product:__proto__'), false);
    assert.equal(targets.tags.includes('rate:merchant:shopee:---'), false);
    assert.equal(targets.tags.includes('rate:merchant:shopee:000'), false);
    assert.equal(
      targets.tags.includes('rate:merchant:shopee:__proto__'),
      false
    );
    assert.equal(targets.tags.includes('rate:products'), true);
    assert.equal(targets.tags.includes('rate:product:iphone-16-pro'), true);
    assert.equal(targets.tags.includes('rate:category:smartphones'), true);
    assert.equal(
      targets.tags.includes('rate:merchant:shopee:apple-flagship'),
      true
    );
    console.log('  ✅ [122/123] Cache-Tags Revalidation Bounds (#1016) passed');
  }

  // -------------------------------------------------------------------------
  // 123. Merchant Audit, Deep Inspect Exports & Radar Badge Bounds (#1020)
  // -------------------------------------------------------------------------
  {
    const {
      sanitizeMerchantAuditText,
      sanitizeMerchantScore100,
      sanitizeMerchantCount,
      computeAuthenticReviewPercentage,
      sanitizeMerchantDownloadSlug,
    } = await import('../../../components/merchants/MerchantShareAuditButton');
    const { MAX_MERCHANT_EXPORT_PAGES } =
      await import('../../../components/merchants/MerchantDirectoryExplorer');
    const {
      sanitizeInspectQuery,
      sanitizeInspectPriceVnd,
      sanitizeInspectDownloadSlug,
    } = await import('../../../components/inspect/DeepInspectWorkspace');
    const { sanitizeRadarPercentage, sanitizeRadarMinSpreadPct } =
      await import('../../../components/radar/RadarBadge');

    assert.equal(
      sanitizeMerchantAuditText(
        '  Shop\r\nName | Official\u0000  ',
        'Fallback'
      ),
      'Shop Name - Official'
    );
    assert.equal(sanitizeMerchantAuditText('   ', 'Fallback'), 'Fallback');
    assert.equal(sanitizeMerchantAuditText(null, 'Fallback'), 'Fallback');

    assert.equal(sanitizeMerchantScore100(92.6), 93);
    assert.equal(sanitizeMerchantScore100(-15), 0);
    assert.equal(sanitizeMerchantScore100(250), 100);
    assert.equal(sanitizeMerchantScore100(Number.NaN), 0);

    assert.equal(sanitizeMerchantCount(42.4), 42);
    assert.equal(sanitizeMerchantCount(-5), 0);
    assert.equal(sanitizeMerchantCount(Number.POSITIVE_INFINITY), 0);
    assert.equal(sanitizeMerchantCount(99_000_000), 10_000_000);

    assert.equal(computeAuthenticReviewPercentage(80, 100), 80);
    assert.equal(computeAuthenticReviewPercentage(150, 100), 100);
    assert.equal(computeAuthenticReviewPercentage(-10, 100), 0);
    assert.equal(computeAuthenticReviewPercentage(0, 0), 100);

    assert.equal(
      sanitizeMerchantDownloadSlug('Shopee Mall / VN #1!'),
      'shopee-mall-vn-1'
    );
    assert.equal(sanitizeMerchantDownloadSlug('   ', 'shop'), 'shop');
    assert.equal(MAX_MERCHANT_EXPORT_PAGES, 20);

    assert.equal(
      sanitizeInspectQuery('  https://shopee.vn/item\n`test`  '),
      "https://shopee.vn/item 'test'"
    );
    assert.equal(sanitizeInspectQuery('a'.repeat(700)).length, 512);
    assert.equal(sanitizeInspectQuery(null), '');

    assert.equal(sanitizeInspectPriceVnd(25_990_000.4), 25_990_000);
    assert.equal(sanitizeInspectPriceVnd(-1000), 0);
    assert.equal(sanitizeInspectPriceVnd(9_000_000_000), 0);
    assert.equal(sanitizeInspectPriceVnd(Number.NaN), 0);

    assert.equal(
      sanitizeInspectDownloadSlug('iPhone 16 Pro Max / 256GB'),
      'iphone-16-pro-max-256gb'
    );
    assert.equal(sanitizeInspectDownloadSlug('', 'audit'), 'audit');

    assert.equal(sanitizeRadarPercentage(18.45, 100), 18.45);
    assert.equal(sanitizeRadarPercentage(150, 100), 100);
    assert.equal(sanitizeRadarPercentage(-5, 100), 0);
    assert.equal(sanitizeRadarPercentage(Number.NaN, 100), 0);
    assert.equal(
      sanitizeRadarMinSpreadPct(Number.POSITIVE_INFINITY),
      Number.POSITIVE_INFINITY
    );
    assert.equal(sanitizeRadarMinSpreadPct(Number.NaN, 10), 10);
    assert.equal(sanitizeRadarMinSpreadPct(-5, 10), 0);
    assert.equal(sanitizeRadarMinSpreadPct(15, 10), 15);

    console.log(
      '  ✅ [123/124] Merchant Audit, Deep Inspect Exports & Radar Badge Bounds (#1020) passed'
    );
  }

  console.log('🎉 Core Architecture suite passed: sections 121 to 123');
}

runPart12();
