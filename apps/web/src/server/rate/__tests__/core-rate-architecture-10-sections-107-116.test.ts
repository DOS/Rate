import assert from 'node:assert/strict';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 107 to 116 of the former core-rate-architecture.test.ts, from "Issue #900: Offer-Plausibility, Product-Competitors & Copy/SEO/Sitemap" to "Deals Radar, Extension Price Verdict & Crowd Ingest Bounds (#948)".
async function runPart10() {
  console.log('🧪 Rate Core Architecture suite: sections 107 to 116');
  await installCssStub();

  // 8. DESIGN.md v2.0 & Unprefixed Locale Routing (localePrefix: "never") + Live Middleware Regression Suite
  const fs = require('node:fs') as typeof import('node:fs');

  const path = require('node:path') as typeof import('node:path');

  const repoRoot = path.resolve(__dirname, '../../../../../..');

  // No component may re-implement radar fetch or slug lookup.
  const webSrcRoot = path.join(repoRoot, 'apps/web/src');

  const supaUrlEnvKey = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');

  const supaAnonEnvKey = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');

  process.env[supaUrlEnvKey] =
    process.env[supaUrlEnvKey] || 'https://stub.supabase.test';

  process.env[supaAnonEnvKey] =
    process.env[supaAnonEnvKey] || 'stub-public-token';

  // 107. Issue #900: Offer-Plausibility, Product-Competitors & Copy/SEO/Sitemap Helpers Bounds
  {
    const plausMod =
      require('@repo/shared-data/rules') as typeof import('@repo/shared-data/rules');
    const compMod =
      require('../../../lib/product-competitors') as typeof import('../../../lib/product-competitors');
    const verdictCopyMod =
      require('../../../lib/discount-verdict-copy') as typeof import('../../../lib/discount-verdict-copy');
    const detailCopyMod =
      require('../../../lib/product-detail-copy') as typeof import('../../../lib/product-detail-copy');
    const revDisplayMod =
      require('../../../lib/review-display') as typeof import('../../../lib/review-display');
    const seoMod =
      require('../../../lib/seo') as typeof import('../../../lib/seo');
    const sitemapMod =
      require('../../../lib/sitemap-lastmod') as typeof import('../../../lib/sitemap-lastmod');

    assert.equal(
      plausMod.implausiblyLowIndexes([
        true as unknown as number,
        20_000_000,
        21_000_000,
      ]).size,
      0,
      'implausiblyLowIndexes must ignore boolean true instead of coercing to 1 VND'
    );
    assert.equal(
      plausMod.isImplausiblyLowPrice(true as unknown as number, [
        { price_current: 20_000_000 },
        { price_current: 21_000_000 },
      ]),
      false,
      'isImplausiblyLowPrice must reject boolean price'
    );
    const lowIds900 = plausMod.implausiblyLowOfferIds([
      { id: 'bait-1\u0000', price_current: 1_000_000 },
      { id: 'real-1', price_current: 20_000_000 },
      { id: 'real-2', price_current: 21_000_000 },
    ]);
    assert.equal(
      lowIds900.has('bait-1'),
      true,
      'implausiblyLowOfferIds must strip control chars from id'
    );

    const rankedPeers900 = compMod.rankRelatedCompetitors(
      [
        { slug: 'iphone-16\u0000', min_price: 20_000_000 },
        { slug: 'galaxy-s24', min_price: true as unknown as number },
        { slug: 'xiaomi-14', min_price: 19_000_000 },
      ],
      '  iphone-16  ',
      20_000_000,
      true as unknown as number
    );
    assert.equal(
      rankedPeers900.length,
      2,
      'rankRelatedCompetitors must exclude currentSlug after stripping control chars'
    );
    assert.equal(
      rankedPeers900[0]?.slug,
      'xiaomi-14',
      'rankRelatedCompetitors must rank priced peer ahead of boolean min_price peer'
    );
    assert.equal(
      compMod.buildKeySpecLine(
        null as unknown as import('@repo/shared-data').MasterProduct
      ),
      ''
    );

    const vCopy900 = verdictCopyMod.discountVerdictCopy(
      (k, v) => `${k}:${JSON.stringify(v)}`,
      {
        verdict: 'fake_discount',
        price_current: true as unknown as number,
        price_original: true as unknown as number,
        historical_median_price: 20_000_000,
        historical_max_price: 22_000_000,
        claimed_discount_pct: true as unknown as number,
        real_discount_vs_median_pct: 0,
      } as unknown as import('../../../lib/rate-api').OfferDiscountAnalysis
    );
    assert.match(
      vCopy900.explanation,
      /"claimed":"0"/,
      'discountVerdictCopy must not coerce boolean claimed_discount_pct to 1'
    );

    const rExp900 = detailCopyMod.radarExplanation({
      verdict: 'genuine_deal',
      genuineDeal: {
        savingsVsMedianVnd: true as unknown as number,
        savingsVsMedianPct: true as unknown as number,
        marketOfferCount: 3,
        merchantName: 'Shop\u0000A',
        platform: 'shopee\u0000',
      } as unknown as import('../../../lib/deal-radar').CrossPlatformDealRadarItem,
      fakeSaleTrap: null,
    });
    assert.equal(
      rExp900?.key === 'radarExplanationGenuineDeal'
        ? rExp900.values.pct
        : null,
      '0',
      'radarExplanation must not coerce boolean savingsVsMedianPct to 1'
    );

    assert.equal(
      revDisplayMod.isFilteredOutReview({
        verdict: 'authentic',
        include_in_rating: true,
        helpfulness_weight: true as unknown as number,
      }),
      true,
      'isFilteredOutReview must treat boolean helpfulness_weight as invalid'
    );

    assert.equal(seoMod.fitTitle(null as unknown as string[]), '');
    const jsonLd900 = seoMod.siteJsonLd('evil-locale', 'Hello\u0000World');
    assert.equal(jsonLd900['@graph'][1]?.inLanguage, 'vi');
    assert.equal(jsonLd900['@graph'][1]?.description, 'Hello World');

    const invalidDate900 = new Date('invalid');
    const validDate900 = new Date('2026-01-15T00:00:00Z');
    assert.equal(
      sitemapMod.newestOf(invalidDate900, validDate900),
      validDate900,
      'newestOf must ignore Invalid Date instances'
    );

    console.log(
      '  ✅ [107/107] Offer-Plausibility, Product-Competitors & Copy/SEO/Sitemap Helpers Bounds (#900) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 108. Merchant-Directory, Rate-Domain Compare Specs & Catalog/Copy/Nav Helpers Bounds (#902)
  // -------------------------------------------------------------------------
  {
    const dirMod = await import('../../../lib/merchant-directory');
    const domMod = await import('../../../lib/rate-domain');
    const catListMod = await import('../../../lib/catalog-listing');
    const catFilterMod = await import('../../../lib/category-filters');
    const soldMod = await import('../../../lib/sold-count');
    const langMod = await import('../../../lib/content-lang');
    const analyzerMod = await import('../../../lib/analyzer-copy');
    const navMod = await import('../../../lib/navigation');

    assert.deepEqual(
      dirMod.parseMerchantDirectoryFilters(
        null as unknown as (key: string) => string
      ),
      dirMod.DEFAULT_MERCHANT_DIRECTORY_FILTERS,
      'parseMerchantDirectoryFilters must guard non-function getter'
    );
    const dirSummary902 = dirMod.summarizeMerchantDirectory([
      {
        id: 'm1',
        name: 'Shop 1',
        platform: 'shopee',
        platform_shop_id: '111',
        is_official: true,
        rating_star: 4.9,
        follower_count: true as unknown as number,
        product_count: true as unknown as number,
        risk_score: 0,
        review_risk_score: false as unknown as number,
        trust_score: null as unknown as number,
      } as unknown as import('../../../lib/rate-domain').MerchantSummary,
    ]);
    assert.equal(
      dirSummary902.safe,
      0,
      'summarizeMerchantDirectory must not coerce null trust_score to 80+'
    );
    assert.deepEqual(
      dirMod.filterMerchantDirectory(
        null as unknown as import('../../../lib/rate-domain').MerchantSummary[],
        null as unknown as import('../../../lib/merchant-directory').MerchantDirectoryFilters
      ),
      [],
      'filterMerchantDirectory must guard non-array merchants and nullish filters'
    );

    assert.equal(
      domMod.resolveCompareDisplaySizeInch({
        screen_size_inch: true as unknown as number,
        specifications: { display: { size_inch: true as unknown as number } },
        key_specs: { screen: '6.78 inch' },
      } as unknown as import('@repo/shared-data').MasterProduct),
      6.78,
      'resolveCompareDisplaySizeInch must reject boolean size_inch and fall back to key_specs.screen'
    );
    assert.equal(
      domMod.resolveCompareRamGb({
        ram_gb: true as unknown as number,
        specifications: { hardware: { ram_gb: true as unknown as number } },
        key_specs: { ram: '12 GB' },
      } as unknown as import('@repo/shared-data').MasterProduct),
      12,
      'resolveCompareRamGb must reject boolean ram_gb and fall back to key_specs.ram'
    );
    assert.equal(
      domMod.resolveCompareStorageGb({
        storage_gb: true as unknown as number,
        specifications: { hardware: { storage_gb: true as unknown as number } },
        key_specs: { storage: '512 GB' },
      } as unknown as import('@repo/shared-data').MasterProduct),
      512,
      'resolveCompareStorageGb must reject boolean storage_gb and fall back to key_specs.storage'
    );
    assert.equal(
      domMod.resolveCompareBatteryMah({
        battery_mah: true as unknown as number,
        specifications: {
          battery: { capacity_mah: true as unknown as number },
        },
        key_specs: { battery: '5000 mAh' },
      } as unknown as import('@repo/shared-data').MasterProduct),
      5000,
      'resolveCompareBatteryMah must reject boolean battery_mah and fall back to key_specs.battery'
    );

    assert.equal(
      catListMod.isPlainListing({
        categorySlug: 'smartphones',
        sort: 'sql_injection' as unknown as import('../../../lib/rate-api').MasterProductFilterParams['sort'],
      }),
      false,
      'isPlainListing must reject non-canonical sort options'
    );
    assert.equal(
      catListMod.isPlainListing({
        categorySlug: 'smartphones',
        limit: 12.5,
      }),
      false,
      'isPlainListing must reject fractional limit values'
    );
    assert.equal(
      catListMod.isPlainListing({
        categorySlug: 'smartphones',
        sort: 'price_asc',
        limit: 24,
        offset: 0,
      }),
      true
    );

    assert.equal(
      catFilterMod.formatStorageLabel(true as unknown as number),
      '0GB',
      'formatStorageLabel must reject boolean true'
    );
    assert.equal(
      catFilterMod.formatStorageLabel('1024' as unknown as number),
      '1TB'
    );

    assert.equal(
      soldMod.formatSoldCount('1500' as unknown as number, '1,5k+', 'en'),
      '1.5K+',
      'formatSoldCount must accept numeric string historicalSold'
    );
    assert.equal(
      langMod.contentLang('Điện thoại chính hãng', 'vi-VN'),
      undefined,
      'contentLang must treat vi-VN as Vietnamese locale without override'
    );
    assert.equal(
      langMod.contentLang('Điện thoại chính hãng', 'en-US'),
      'vi',
      'contentLang must return vi for Vietnamese text on non-vi locale'
    );

    const aCopy902 = analyzerMod.analyzerCopy(
      '  Đánh giá chi tiết,\u0000hợp lệ từ người dùng thực tế.  '
    );
    assert.deepEqual(
      aCopy902,
      { key: 'reasonAuthentic', values: {} },
      'analyzerCopy must strip control characters and collapse whitespace before template matching'
    );

    const baseAppUrl902 = navMod.getAppPublicUrl();
    const parsedBase902 = new URL(baseAppUrl902);
    const diffPortUrl902 = `${parsedBase902.protocol}//${parsedBase902.hostname}:65432/smartphones`;
    assert.equal(
      navMod.isAppLink(diffPortUrl902),
      false,
      'isAppLink must reject different port on the same hostname'
    );
    assert.equal(navMod.isAppLink('/smartphones'), true);

    console.log(
      '  ✅ [108/109] Merchant-Directory, Rate-Domain Compare Specs & Catalog/Copy/Nav Helpers Bounds (#902) passed'
    );
  }

  // 109. RPC Error Lookup, Sliding-Window Rate Limiter & Cache Parameter Canonicalization (#934)
  {
    const reqAuthMod =
      require('../request-auth') as typeof import('../request-auth');
    const apiHandlerMod =
      require('../api-handler') as typeof import('../api-handler');
    const cacheTagsMod =
      require('../cache-tags') as typeof import('../cache-tags');

    const rpcTable = {
      P0001: { status: 400, code: 'BAD_INPUT', error: 'Invalid input' },
    };
    assert.equal(
      reqAuthMod.mapRpcRejection({ code: 'toString' }, rpcTable),
      null,
      'mapRpcRejection must ignore Object.prototype keys like toString'
    );
    assert.equal(
      reqAuthMod.mapRpcRejection({ code: 'constructor' }, rpcTable),
      null,
      'mapRpcRejection must ignore Object.prototype keys like constructor'
    );
    assert.deepEqual(
      reqAuthMod.mapRpcRejection({ code: ' P0001 ' }, rpcTable),
      rpcTable.P0001
    );

    const limiter = new apiHandlerMod.BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1,
    });
    assert.equal(limiter.allow('  client\u0007-1  ', Number.NaN), true);
    assert.equal(limiter.allow('client-1', Number.POSITIVE_INFINITY), false);
    assert.equal(
      limiter.allow(null as unknown as string, 1000),
      true,
      'allow must guard non-string clientKey as anon'
    );

    const bestOfferRes = apiHandlerMod.selectBestOfferFromListings([
      {
        id: `  offer\u0000-${'x'.repeat(200)}  `,
        title: 'iPhone 16',
        price_current: 20_000_000,
        url: '  https://shopee.vn/item\u0007-1  ',
        platform: '  SHOPEE\u0000  ',
      },
    ]);
    assert.equal(bestOfferRes.bestOffer?.id.length, 128);
    assert.ok(!bestOfferRes.bestOffer?.id.includes('\u0000'));
    assert.equal(bestOfferRes.bestOffer?.url, 'https://shopee.vn/item-1');
    assert.equal(bestOfferRes.bestOffer?.platform, 'shopee');

    assert.deepEqual(
      apiHandlerMod.resolveReviewVoteInput({
        voteType: '  UP\u0000 ',
        reportReason: ' FAKE\u0007 ',
      }),
      { voteType: 'up', reportReason: 'fake' }
    );

    const canonJson = cacheTagsMod.canonicalizeCacheParams({
      q: `iphone\u0000${'x'.repeat(600)}`,
      ['__proto__']: { polluted: true },
      constructor: 'bad',
    });
    const parsedCanon = JSON.parse(canonJson) as Record<string, unknown>;
    assert.equal(typeof parsedCanon.q, 'string');
    assert.equal((parsedCanon.q as string).length, 500);
    assert.equal(Object.hasOwn(parsedCanon, 'constructor'), false);
    assert.equal(
      cacheTagsMod.productCacheTag(`slug-${'a'.repeat(200)}`).length,
      'rate:product:'.length + 120
    );

    console.log(
      '  ✅ [109/110] RPC Error Lookup, Sliding-Window Rate Limiter & Cache Parameter Canonicalization (#934) passed'
    );
  }

  // ---------------------------------------------------------------------------
  // 110. Supabase Cookie Env, Browser Access Token, Logger & Hero Bounds (#936)
  // ---------------------------------------------------------------------------
  {
    const cookiesMod = await import('../../../lib/supabase/cookies');
    const tokenMod = await import('../../../lib/auth/access-token');
    const heroMerchantsMod = await import('../../../lib/hero-merchants');
    const heroProductsMod = await import('../../../lib/hero-products');

    assert.equal(
      cookiesMod.hasSupabaseAuthCookie(
        null as unknown as import('../../../lib/supabase/cookies').CookieRecord[]
      ),
      false,
      'hasSupabaseAuthCookie must guard non-array inputs'
    );
    assert.equal(
      cookiesMod.hasSupabaseAuthCookie([
        { name: 'sb-proj-auth-token', value: '  \u0000  ' },
      ]),
      false,
      'hasSupabaseAuthCookie must reject empty/whitespace/control-char cookie values'
    );
    assert.equal(
      cookiesMod.hasSupabaseAuthCookie([
        { name: 'sb-proj-auth-token.0', value: 'eyJhbGciOiJIUzI1NiJ9' },
      ]),
      true
    );

    assert.equal(
      tokenMod.sanitizeBrowserAccessToken(
        '  \u0007eyJhbGciOiJIUzI1NiJ9.payload.sig  '
      ),
      'eyJhbGciOiJIUzI1NiJ9.payload.sig'
    );
    assert.equal(
      tokenMod.sanitizeBrowserAccessToken('token with spaces'),
      null,
      'sanitizeBrowserAccessToken must reject whitespace-containing tokens'
    );
    assert.equal(
      tokenMod.sanitizeBrowserAccessToken('a'.repeat(17_000)),
      null,
      'sanitizeBrowserAccessToken must reject oversized tokens'
    );

    const merchants936 = heroMerchantsMod.toHeroMerchantSuggestions([
      null as unknown as import('../../../lib/hero-merchants').HeroMerchantSuggestion,
      {
        id: 'm-1',
        name: 'Shop 1',
        platform: 'shopee',
        platform_shop_id: 's-1',
        is_official: true,
        trust_score: true as unknown as number,
        dosafe_risk_score: '   ' as unknown as number,
      },
    ]);
    assert.equal(merchants936.length, 1);
    assert.equal(
      merchants936[0]?.trust_score,
      0,
      'clampScore100 must reject boolean true instead of coercing to 1'
    );
    assert.equal(merchants936[0]?.dosafe_risk_score, 0);

    const products936 = heroProductsMod.toHeroProductSuggestions([
      undefined as unknown as import('../../../lib/hero-products').HeroProductSuggestion,
    ]);
    assert.equal(products936.length, 0);

    console.log(
      '  ✅ [110/111] Supabase Cookie Env, Browser Access Token, Logger & Hero Bounds (#936) passed'
    );
  }

  // ---------------------------------------------------------------------------
  // 111. Review Item Sanitization, Voter Timestamp Guards & API Route Query Bounds (#938)
  // ---------------------------------------------------------------------------
  {
    const reviewsRouteMod =
      await import('../../../app/api/v1/rate/reviews/route');
    const voteRouteMod =
      await import('../../../app/api/reviews/[id]/vote/route');
    const productsRouteMod =
      await import('../../../app/api/v1/rate/products/route');
    const watchlistRouteMod =
      await import('../../../app/api/v1/rate/watchlist/route');

    const sanitizedReview938 = reviewsRouteMod.toReviewItem(
      {
        id: Number.NaN,
        author_name: '  Alice\u0000 ',
        comment: 'Line 1\r\nLine 2\u0007',
        variation: '  256GB\u0000 ',
        reason: '  Valid\u0007 reason ',
        created_at: '  2026-01-01T00:00:00.000Z\u0000 ',
      },
      {}
    );
    assert.equal(
      sanitizedReview938.id,
      '',
      'toReviewItem must reject NaN numeric id'
    );
    assert.equal(sanitizedReview938.author_name, 'Alice');
    assert.equal(sanitizedReview938.comment, 'Line 1\nLine 2');
    assert.equal(sanitizedReview938.variation, '256GB');
    assert.equal(sanitizedReview938.reason, 'Valid reason');
    assert.equal(sanitizedReview938.created_at, '2026-01-01T00:00:00.000Z');

    const elig938 = voteRouteMod.evaluateVoterEligibility({
      is_anonymous: false,
      email_confirmed_at: '  2025-01-01T00:00:00.000Z\u0000 ',
      created_at: '  2025-01-01T00:00:00.000Z\u0007 ',
    });
    assert.equal(elig938.eligible, true);

    assert.equal(productsRouteMod.parseBooleanFlag('  TRUE\u0000 '), true);
    assert.equal(productsRouteMod.parseBooleanFlag(' 1\u0007 '), true);
    assert.equal(productsRouteMod.parseBooleanFlag('false'), undefined);

    assert.equal(
      watchlistRouteMod.resolveWatchlistMerchantCount(-5, 3),
      3,
      'resolveWatchlistMerchantCount must fall back to offersCount when rawMerchantCount is negative'
    );
    assert.equal(
      watchlistRouteMod.resolveWatchlistMerchantCount(true, 4),
      4,
      'resolveWatchlistMerchantCount must reject boolean rawMerchantCount'
    );
    assert.equal(watchlistRouteMod.resolveWatchlistMerchantCount(12, 4), 12);

    console.log(
      '  ✅ [111/112] Review Item Sanitization, Voter Timestamp Guards & API Route Query Bounds (#938) passed'
    );
  }

  // ---------------------------------------------------------------------------
  // 112. Merchant Directory Filters, CSV Coercion, SEO Locale & OpenAPI Route (#940)
  // ---------------------------------------------------------------------------
  {
    const merchantDirMod = await import('../../../lib/merchant-directory');
    const csvSafeMod = await import('../../../lib/csv-safe');
    const seoMod = await import('../../../lib/seo');
    const openApiJsonRouteMod =
      await import('../../../app/api/v1/rate/openapi.json/route');
    const { NextRequest } = await import('next/server');

    const parsedFilters940 = merchantDirMod.parseMerchantDirectoryFilters(
      (key) => {
        if (key === 'official') return '  TRUE\u0000 ';
        if (key === 'risk') return '  SAFE\u0007 ';
        if (key === 'seeding') return '  LOW\u0000 ';
        if (key === 'sort') return '  FOLLOWERS_DESC\u0007 ';
        return null;
      }
    );
    assert.equal(parsedFilters940.officialOnly, true);
    assert.equal(parsedFilters940.riskTier, 'safe');
    assert.equal(parsedFilters940.seedingTier, 'low');
    assert.equal(parsedFilters940.sortBy, 'followers_desc');

    const filteredMerchants940 = merchantDirMod.filterMerchantDirectory(
      [
        {
          id: 'm1',
          name: 12345 as unknown as string,
          platform: 'shopee',
          platform_shop_id: 'shop\u0000123',
          slug: 'apple-store',
          is_official: true,
          rating_star: 4.9,
          follower_count: 1000,
          product_count: 10,
          location: 'VN',
          trust_score: 95,
          risk_score: 5,
          review_risk_score: 5,
        } as unknown as import('../../../lib/rate-domain').MerchantSummary,
      ],
      {
        ...merchantDirMod.DEFAULT_MERCHANT_DIRECTORY_FILTERS,
        query: 'shop 123',
      }
    );
    assert.equal(filteredMerchants940.length, 1);

    assert.equal(
      csvSafeMod.escapeCsvCell(Object.create(null)),
      '',
      'escapeCsvCell must not throw TypeError on Object.create(null)'
    );
    assert.equal(
      csvSafeMod.escapeCsvCell({ arbitrary: true }),
      '',
      'escapeCsvCell must not serialize plain objects as [object Object]'
    );
    assert.equal(
      csvSafeMod.escapeCsvCell('Hello\u0085World\u009F'),
      'HelloWorld',
      'escapeCsvCell must strip Unicode C1 control characters'
    );
    assert.equal(
      csvSafeMod.buildSafeCsvContent(
        ['Col'],
        [['Val']],
        'INVALID' as unknown as '\r\n'
      ),
      '\uFEFFCol\r\nVal'
    );

    assert.equal(
      seoMod.defaultOpenGraph('__proto__').locale,
      'vi_VN',
      'defaultOpenGraph must guard OG_LOCALES with Object.hasOwn'
    );
    assert.equal(seoMod.defaultOpenGraph('  EN\u0000 ').locale, 'en_US');

    const openApiRes940 = await openApiJsonRouteMod.GET(
      new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
    );
    assert.equal(openApiRes940.status, 200);

    console.log(
      '  ✅ [112/113] Merchant Directory Filters, CSV Coercion, SEO Locale & OpenAPI Route (#940) passed'
    );
  }

  // ---------------------------------------------------------------------------
  // 113. rate-domain-core Route Hrefs, Merchant Filter/Sort & URL ID Parsing (#942)
  // ---------------------------------------------------------------------------
  {
    const domCoreMod = await import('../../../lib/rate-domain-core');

    assert.equal(
      domCoreMod.getCategoryRouteHref('  TABLETS\u0000 '),
      '/tablets',
      'getCategoryRouteHref must strip control chars and lowercase canonical category slugs'
    );
    assert.equal(
      domCoreMod.getCategoryRouteHref('  \u0000  '),
      '/smartphones',
      'getCategoryRouteHref must default empty/whitespace slugs to /smartphones'
    );
    assert.equal(
      domCoreMod.resolveProductImageUrl('  APPLE-IPHONE-16-128GB\u0000 '),
      '/img/devices/apple-iphone-16-128gb.jpg',
      'resolveProductImageUrl must normalize string slug before KNOWN_LOCAL_DEVICE_IMAGES lookup'
    );
    assert.equal(
      domCoreMod.resolveProductImageUrl({
        slug: '  SAMSUNG-GALAXY-S24-ULTRA-256GB\u0007 ',
      }),
      '/img/devices/samsung-galaxy-s24-ultra-256gb.jpg',
      'resolveProductImageUrl must normalize object slug before KNOWN_LOCAL_DEVICE_IMAGES lookup'
    );
    assert.equal(
      domCoreMod.getMasterProductHref({
        slug: '  /apple-iphone-16-128gb\u0000/ ',
        name: 'iPhone 16',
      }),
      '/smartphones/apple-iphone-16-128gb',
      'getMasterProductHref must strip control characters and leading/trailing slashes from product.slug'
    );

    assert.deepEqual(
      domCoreMod.filterAndSortMerchants(
        null as unknown as import('../../../lib/rate-domain-core').MerchantSummary[]
      ),
      [],
      'filterAndSortMerchants must guard non-array merchants input'
    );
    const merchants942 = domCoreMod.filterAndSortMerchants(
      [
        {
          id: 'm1',
          name: 'Apple\u0000Flagship',
          platform: 'shopee',
          platform_shop_id: '88201679',
          slug: null,
          url: null,
          is_official: true,
          rating_star: 4.9,
          follower_count: 1000,
          location: 'VN',
          dosafe_risk_score: 5,
          review_risk_score: Number.NaN,
          risk_score: 5,
          trust_score: 90,
          product_count: 10,
          min_price: null,
          max_price: null,
          review_risk_breakdown: {
            total_reviews: 0,
            authentic_count: 0,
            coin_spam_count: 0,
            seeding_fake_count: 0,
            sabotage_or_bombing_count: 0,
            suspicious_ratio_pct: 0,
          },
          updated_at: null,
        },
      ],
      {
        q: '  apple\u0007flagship  ',
        minTrust: Number.POSITIVE_INFINITY,
        sort: 'seeding_asc',
      }
    );
    assert.equal(
      merchants942.length,
      1,
      'filterAndSortMerchants must ignore non-finite minTrust and match control-char stripped q'
    );

    assert.equal(
      domCoreMod.parseEcommerceUrlOrQuery(
        'https://user:pass@shopee.vn/item-i.88201679.18093055535'
      ).isUrl,
      false,
      'parseEcommerceUrlOrQuery must reject credentialed URLs'
    );
    assert.equal(
      domCoreMod.parseEcommerceUrlOrQuery(
        'https://shopee.vn/item-i.0.18093055535'
      ).platformItemId,
      null,
      'parseEcommerceUrlOrQuery must reject zero shopId on Shopee URLs'
    );
    assert.equal(
      domCoreMod.parseEcommerceUrlOrQuery(
        'https://www.lazada.vn/products/item-i0.html'
      ).platformItemId,
      null,
      'parseEcommerceUrlOrQuery must reject zero itemId on Lazada URLs'
    );
    assert.equal(
      domCoreMod.parseEcommerceUrlOrQuery('https://tiki.vn/item-p00123.html')
        .platformItemId,
      null,
      'parseEcommerceUrlOrQuery must reject leading-zero itemId on Tiki URLs'
    );
    assert.equal(
      domCoreMod.parseEcommerceUrlOrQuery(
        'https://shop.tiktok.com/view/product/00000000'
      ).platformItemId,
      null,
      'parseEcommerceUrlOrQuery must reject zero/leading-zero product IDs on TikTok URLs'
    );

    console.log(
      '  ✅ [113/113] rate-domain-core Route Hrefs, Merchant Filter/Sort & URL ID Parsing (#942) passed'
    );
  }

  // [114/114] rate-api Filter Sanitization, Batch Offer IDs & Compare Slug Guards (#944)
  {
    const rateApiMod = await import('../../../lib/rate-api');
    const emptyBatch = await rateApiMod.getMasterProductOffersBatch(
      null as unknown as readonly string[]
    );
    assert.equal(
      emptyBatch.size,
      0,
      'getMasterProductOffersBatch must return empty Map for non-array input'
    );
    const blankBatch = await rateApiMod.getMasterProductOffersBatch([
      '   \u0000  ',
      null as unknown as string,
    ]);
    assert.equal(
      blankBatch.size,
      0,
      'getMasterProductOffersBatch must ignore control-char-only or non-string IDs'
    );

    const nonArrayCompare = await rateApiMod.compareMasterProducts(
      null as unknown as string[]
    );
    assert.deepEqual(
      nonArrayCompare,
      [],
      'compareMasterProducts must return [] for non-array input'
    );
    const invalidSlugsCompare = await rateApiMod.compareMasterProducts([
      null as unknown as string,
      '../evil-slug',
      '   \u0007   ',
    ]);
    assert.deepEqual(
      invalidSlugsCompare,
      [],
      'compareMasterProducts must safely filter out non-string and invalid slugs without calling Supabase'
    );

    const invalidBySlug = await rateApiMod.getMasterProductBySlug(
      null as unknown as string
    );
    assert.equal(
      invalidBySlug,
      null,
      'getMasterProductBySlug must return null for non-string input without calling Supabase'
    );

    const rateApiSrc = fs.readFileSync(
      path.join(webSrcRoot, 'lib/rate-api.ts'),
      'utf8'
    );
    assert.equal(
      rateApiSrc.includes(
        'const safeSingleBrandIlike = sanitizePostgrestFilterToken(cleanedSingleBrand);'
      ),
      true,
      'getMasterProducts must sanitize single-brand fallback ILIKE token via sanitizePostgrestFilterToken'
    );

    console.log(
      '  ✅ [114/115] rate-api Filter Sanitization, Batch Offer IDs & Compare Slug Guards (#944) passed'
    );
  }

  // 115. getMerchantsList, getMerchantProfileById, and inspectProductOrShopUrl Bounds (#946)
  {
    const rateApiMod = await import('../../../lib/rate-api');

    const emptyByIds = await rateApiMod.getMerchantsList({
      ids: ['   \u0000  ', null as unknown as string],
    });
    assert.deepEqual(
      emptyByIds,
      [],
      'getMerchantsList must return [] without querying DB when all ids sanitize to empty'
    );

    const emptyByShopIds = await rateApiMod.getMerchantsList({
      platformShopIds: ['   \u0007  ', undefined as unknown as string],
    });
    assert.deepEqual(
      emptyByShopIds,
      [],
      'getMerchantsList must return [] without querying DB when all platformShopIds sanitize to empty'
    );

    const nullProfile = await rateApiMod.getMerchantProfileById(
      null as unknown as string
    );
    assert.equal(
      nullProfile,
      null,
      'getMerchantProfileById must return null for non-string input'
    );
    const ctrlProfile =
      await rateApiMod.getMerchantProfileById('   \u0000\u0007   ');
    assert.equal(
      ctrlProfile,
      null,
      'getMerchantProfileById must return null for control-char-only input'
    );

    const nonStringInspect = await rateApiMod.inspectProductOrShopUrl(
      null as unknown as string
    );
    assert.equal(
      nonStringInspect.matchedType,
      'not_found',
      'inspectProductOrShopUrl must safely return not_found for non-string input'
    );
    assert.equal(nonStringInspect.query, '');

    const ctrlInspect =
      await rateApiMod.inspectProductOrShopUrl('   \u0000\u001f   ');
    assert.equal(
      ctrlInspect.matchedType,
      'not_found',
      'inspectProductOrShopUrl must safely return not_found for control-char-only input'
    );

    const rateApiSrc = fs.readFileSync(
      path.join(webSrcRoot, 'lib/rate-api.ts'),
      'utf8'
    );
    assert.equal(
      rateApiSrc.includes('toOptionalRiskScore100(m.risk_score)') &&
        rateApiSrc.includes('hasDosafeProvenance'),
      true,
      'getMerchantsList must gate and clamp m.risk_score via hasDosafeProvenance + toOptionalRiskScore100 (#946, #4817)'
    );
    assert.equal(
      rateApiSrc.includes('toOptionalRiskScore100(merchantRow.risk_score)') &&
        rateApiSrc.includes('fetchDosafeProvenanceByMerchantIds([merchantId])'),
      true,
      'getMerchantProfileById must gate and clamp merchantRow.risk_score via DOSafe provenance + toOptionalRiskScore100 (#946, #4817)'
    );

    console.log(
      '  ✅ [115/115] getMerchantsList, getMerchantProfileById & inspectProductOrShopUrl Bounds (#946) passed'
    );
  }

  // 116. Deals Radar, Extension Price Verdict & Crowd Ingest Bounds (#948)
  {
    const dealsMod = await import('../deals');
    const extMod = await import('../extension');

    // 116.1 computeCrossPlatformDealRadarFromData & computeProductRadarSignal guard null/malformed entries
    const radarFromMalformed = dealsMod.computeCrossPlatformDealRadarFromData([
      null as unknown as never,
      { master: null as unknown as never, offers: [] },
      {
        master: {
          id: 'master-948',
          slug: 'iphone-16-pro-948',
          name: 'iPhone 16 Pro',
          brand: 'Apple',
          category_slug: 'smartphones',
        } as unknown as never,
        offers: [
          null as unknown as never,
          {
            id: 'off-1',
            platform: '  SHOPEE\u0000 ',
            price_current: 24_990_000,
            price_original: 27_990_000,
            url: 'https://shopee.vn/item-1\u0000',
            merchant: null as unknown as never,
          } as unknown as never,
          {
            id: 'off-2',
            platform: 'tiki',
            price_current: 26_990_000,
            price_original: 27_990_000,
            url: 'https://tiki.vn/item-2',
            merchant: {
              id: 'm-2\u0000',
              name: 'Tiki Trading\u0007',
              platform: 'tiki',
              is_official: true,
              risk_score: 5,
            } as unknown as never,
          } as unknown as never,
        ],
      },
    ]);
    assert.equal(radarFromMalformed.totalClustersAnalyzed, 1);
    // An offer with no seller has no score, so it is no low-risk deal
    // (DOS/Rate#1484); the scored Tiki offer sits above the median.
    assert.equal(radarFromMalformed.genuineDeals.length, 0);

    const emptySignal = dealsMod.computeProductRadarSignal(
      null as unknown as never,
      []
    );
    assert.equal(emptySignal.verdict, 'none');
    assert.equal(emptySignal.genuineDeal, null);
    assert.equal(emptySignal.fakeSaleTrap, null);
    assert.equal(emptySignal.priceSpread, null);

    // 116.2 evaluateExtensionPriceVerdict bounds priceHistory lowest/highest and guards non-array offers
    const verdictBoundedHist = extMod.evaluateExtensionPriceVerdict({
      isAccessory: false,
      accessoryReason: null,
      isAmbiguousVariant: false,
      observedPrice: 25_000_000,
      observedOriginalPrice: null,
      offers: [
        {
          id: 'o1',
          platform: 'shopee',
          price_current: 24_500_000,
          price_original: null,
          url: 'https://shopee.vn/1',
          merchant: {
            id: 'm1',
            name: 'M1',
            platform: 'shopee',
            is_official: true,
          },
        } as unknown as never,
        {
          id: 'o2',
          platform: 'tiki',
          price_current: 25_500_000,
          price_original: null,
          url: 'https://tiki.vn/2',
          merchant: {
            id: 'm2',
            name: 'M2',
            platform: 'tiki',
            is_official: true,
          },
        } as unknown as never,
      ],
      observedOfferId: 'o1',
      priceHistory: {
        lowestEverPrice: -500,
        highestEverPrice: 999_999_999_999,
      } as unknown as never,
    });
    assert.equal(
      verdictBoundedHist.historicalMinPrice,
      24_500_000,
      'evaluateExtensionPriceVerdict must ignore non-positive lowestEverPrice and fall back to marketMinPrice'
    );
    assert.equal(
      verdictBoundedHist.historicalMaxPrice,
      25_500_000,
      'evaluateExtensionPriceVerdict must ignore out-of-range highestEverPrice and fall back to marketMaxPrice'
    );

    // 116.3 ingestExtensionCrowdSignal guards non-object input and rejects malformed externalItemId / externalShopId
    const nullInputRes = await extMod.ingestExtensionCrowdSignal(
      null as unknown as never
    );
    assert.equal(nullInputRes.accepted, false);
    assert.equal(nullInputRes.jobState, 'skipped_no_consent');

    const badItemIdRes = await extMod.ingestExtensionCrowdSignal({
      platform: 'shopee',
      externalItemId: 'bad item id with spaces',
      externalShopId: '88201679',
      url: 'https://shopee.vn/Dien-thoai-Apple-iPhone-16-Pro-Max-256GB-i.88201679.2918273645',
      title: 'Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
      price: 29_990_000,
      userConsentOptIn: true,
      rateClient: {
        rpc: async () => ({
          data: [{ state: 'enqueued', job_id: 'j1' }],
          error: null,
        }),
      },
    });
    assert.equal(badItemIdRes.accepted, false);
    assert.equal(badItemIdRes.jobState, 'rejected_invalid_url');

    const badShopIdRes = await extMod.ingestExtensionCrowdSignal({
      platform: 'shopee',
      externalItemId: '2918273645',
      externalShopId: '../bad/shop',
      url: 'https://shopee.vn/Dien-thoai-Apple-iPhone-16-Pro-Max-256GB-i.88201679.2918273645',
      title: 'Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
      price: 29_990_000,
      userConsentOptIn: true,
      rateClient: {
        rpc: async () => ({
          data: [{ state: 'enqueued', job_id: 'j1' }],
          error: null,
        }),
      },
    });
    assert.equal(badShopIdRes.accepted, false);
    assert.equal(badShopIdRes.jobState, 'rejected_invalid_url');

    console.log(
      '  ✅ [116/117] Deals Radar, Extension Price Verdict & Crowd Ingest Bounds (#948) passed'
    );
  }

  console.log('🎉 Core Architecture suite passed: sections 107 to 116');
}

runPart10();
