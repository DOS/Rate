import assert from 'node:assert/strict';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 124 to 126i of the former core-rate-architecture.test.ts, from "ProductSpecsExportToolbar, CategoryCatalogToolbar & VersusMatchupSwitc" to "Missing offer risk scores stay missing; token caps & code span (#1099)".
async function runPart13() {
  console.log('🧪 Rate Core Architecture suite: sections 124 to 126i');
  await installCssStub();

  const supaUrlEnvKey = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');

  const supaAnonEnvKey = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');

  process.env[supaUrlEnvKey] =
    process.env[supaUrlEnvKey] || 'https://stub.supabase.test';

  process.env[supaAnonEnvKey] =
    process.env[supaAnonEnvKey] || 'stub-public-token';

  // -------------------------------------------------------------------------
  // 124. ProductSpecsExportToolbar, CategoryCatalogToolbar & VersusMatchupSwitcher Bounds (#1026)
  // -------------------------------------------------------------------------
  {
    const {
      sanitizeSpecExportText,
      formatPositiveSpecMetric,
      sanitizeSpecDownloadSlug,
      buildProductSpecExportRows,
    } =
      await import('../../../components/leaderboard/ProductSpecsExportToolbar');
    const {
      sanitizeCatalogToolbarText,
      sanitizeCatalogPriceVnd,
      sanitizeCatalogCount,
      sanitizeCatalogDownloadSlug,
    } = await import('../../../components/leaderboard/CategoryCatalogToolbar');
    const nodeModule = await import('node:module');
    const extMap = (
      nodeModule.default as unknown as {
        _extensions?: Record<string, (mod: { exports: unknown }) => void>;
      }
    )._extensions;
    if (extMap && !extMap['.css']) {
      extMap['.css'] = (mod) => {
        mod.exports = { bar: 'bar' };
      };
    }
    const { leavesCurrentPage } =
      await import('../../../components/elementary/NavigationProgress');
    const { formatVersusPeerPriceBadge, resolveEffectivePeerSlugs } =
      await import('../../../components/compare/VersusMatchupSwitcher');

    assert.equal(
      leavesCurrentPage('/compare/a-vs-b', 'https://rate.vn/smartphones'),
      true
    );
    assert.equal(
      leavesCurrentPage('#specs', 'https://rate.vn/smartphones'),
      false
    );
    assert.equal(
      leavesCurrentPage('http://[::1', 'https://rate.vn/smartphones'),
      false
    );
    assert.equal(
      leavesCurrentPage(
        'https://shopee.vn/item',
        'https://rate.vn/smartphones'
      ),
      false
    );

    assert.equal(
      sanitizeSpecExportText('  LTPO\r\nOLED\u0000 120Hz  ', '-'),
      'LTPO OLED 120Hz'
    );
    assert.equal(sanitizeSpecExportText('   ', '-'), '-');
    assert.equal(formatPositiveSpecMetric(6.86, '"', 100), '6.86"');
    assert.equal(formatPositiveSpecMetric(-120, 'Hz', 1000), null);
    assert.equal(formatPositiveSpecMetric(9999, 'Hz', 1000), null);
    assert.equal(formatPositiveSpecMetric(Number.NaN, 'g', 50_000), null);
    assert.equal(
      sanitizeSpecDownloadSlug('iPhone 16 Pro / 256GB!'),
      'iphone-16-pro-256gb'
    );

    const specRows = buildProductSpecExportRows(
      {
        display: {
          size_inch: 6.7,
          type: 'Super Retina\nXDR',
          refresh_rate_hz: -120,
        },
        battery: {
          capacity_mah: 5000,
          fast_charging_w: 45,
        },
      } as never,
      { chip: 'Apple A18 Pro' }
    );
    assert.equal(specRows.length, 13);
    assert.equal(specRows[0]?.[2], '6.7" | Super Retina XDR');
    assert.equal(specRows[2]?.[2], 'Apple A18 Pro');
    assert.equal(specRows[6]?.[2], '5000 mAh | 45W');

    assert.equal(
      sanitizeCatalogToolbarText('  Galaxy\nS24 | Ultra  ', 'Unknown'),
      'Galaxy S24 - Ultra'
    );
    assert.equal(sanitizeCatalogPriceVnd(19_990_000.6), 19_990_001);
    assert.equal(sanitizeCatalogPriceVnd(-500_000), 0);
    assert.equal(sanitizeCatalogPriceVnd(9_000_000_000), 0);
    assert.equal(sanitizeCatalogCount(145.2), 145);
    assert.equal(sanitizeCatalogCount(-10), 0);
    assert.equal(
      sanitizeCatalogDownloadSlug('Smartphones & Tablets!'),
      'smartphones-tablets'
    );

    assert.equal(formatVersusPeerPriceBadge(28_990_000), '29M');
    assert.equal(formatVersusPeerPriceBadge(450_000), '450K');
    assert.equal(formatVersusPeerPriceBadge(0), 'N/A');
    assert.equal(formatVersusPeerPriceBadge(-1_000_000), 'N/A');
    assert.equal(formatVersusPeerPriceBadge(9_000_000_000), 'N/A');

    const resolvedSlugs = resolveEffectivePeerSlugs(
      [{ slug: 'iphone-16' } as never, { slug: 'galaxy-s24' } as never],
      'invalid-slug',
      'iphone-16'
    );
    assert.deepEqual(resolvedSlugs, {
      effectiveSlugA: 'iphone-16',
      effectiveSlugB: 'galaxy-s24',
    });

    console.log(
      '  ✅ [124/124] ProductSpecsExportToolbar, CategoryCatalogToolbar & VersusMatchupSwitcher Bounds (#1026) passed'
    );
  }

  // 123. API Handler & Request Auth Numeric/Slug/Brand/Token Bounds (#1025)
  {
    const {
      parseBoundedIntParam,
      parseBoundedNumberParam,
      parseOptionalVndPriceParam,
      parseBoundedPositiveIntArrayParam,
      resolveWatchlistMasterPriceBounds,
      withPlausibleMinPrice,
      selectBestOfferFromListings,
      resolveInspectObservedPrices,
      parseCompareSlugsParam,
      parseWatchlistSlugsParam,
      parseReviewsQueryParams,
      parseProductsFilterBounds,
    } = await import('../api-handler');
    const {
      readBearerToken,
      readCookieAccessToken,
      mapRpcRejection,
      isMissingRpcError,
    } = await import('../request-auth');

    assert.equal(parseBoundedIntParam('0x10', 24, 1, 100), 24);
    assert.equal(parseBoundedIntParam('\u000036', 24, 1, 100), 36);
    assert.equal(parseBoundedNumberParam('0x4', 0, 5), undefined);
    assert.equal(parseBoundedNumberParam('\u00004.5', 0, 5), 4.5);
    assert.equal(parseOptionalVndPriceParam('0x1000000'), null);
    assert.equal(parseOptionalVndPriceParam('\u000025000000'), 25_000_000);
    assert.deepEqual(
      parseBoundedPositiveIntArrayParam('0x8,\u000012,0b100,16', 128),
      [12, 16]
    );
    assert.deepEqual(
      resolveWatchlistMasterPriceBounds(
        { min_price: '0x1000000', max_price: '0x2000000' },
        28_000_000
      ),
      { currentMinPrice: 28_000_000, currentMaxPrice: 28_000_000 }
    );
    assert.equal(
      withPlausibleMinPrice({ min_price: '0x1000000' }, [
        { price_current: 26_000_000 },
      ]).min_price,
      26_000_000
    );
    const bestRes = selectBestOfferFromListings([
      {
        id: 'hex-offer',
        price_current: '0x1000000' as unknown as number,
        stock: 5,
      },
      {
        id: 'valid-offer',
        price_current: '\u000025000000' as unknown as number,
        price_original: '0x3000000' as unknown as number,
        stock: '\u00003',
      },
    ]);
    assert.equal(bestRes.bestOffer?.id, 'valid-offer');
    assert.equal(bestRes.bestOffer?.price, 25_000_000);
    assert.equal(bestRes.bestOffer?.original_price, 25_000_000);
    assert.deepEqual(
      resolveInspectObservedPrices({
        matchedOfferPriceCurrent: '0x1000000',
        masterMinPrice: '\u000024000000',
      }),
      { observedPrice: 24_000_000, observedOriginalPrice: 0 }
    );
    assert.deepEqual(
      parseCompareSlugsParam('000,null,undefined,__proto__,iphone-16-pro'),
      ['iphone-16-pro']
    );
    assert.deepEqual(
      parseWatchlistSlugsParam('0000,constructor,prototype,galaxy-s25-ultra'),
      ['galaxy-s25-ultra']
    );
    assert.equal(
      parseReviewsQueryParams(
        new URLSearchParams({ slug: 'iphone-16-pro', limit: '0x10' })
      ),
      null
    );
    assert.equal(
      parseReviewsQueryParams(
        new URLSearchParams({ slug: '000', limit: '20' })
      ),
      null
    );
    assert.equal(
      parseReviewsQueryParams(
        new URLSearchParams({ slug: '\u0000iphone-16-pro', limit: '\u000025' })
      )?.limit,
      25
    );
    const filterBounds = parseProductsFilterBounds(
      new URLSearchParams({
        category: '\u0000smartphones',
        brands: '000,null,undefined,__proto__,Apple,Samsung',
      })
    );
    assert.deepEqual(filterBounds?.brands, ['Apple', 'Samsung']);

    const zeroBearerReq = new Request('https://rate.vn/api/reviews/1/vote', {
      headers: { Authorization: 'Bearer 0000' },
    });
    assert.equal(readBearerToken(zeroBearerReq), '');
    assert.equal(
      await readCookieAccessToken([
        {
          name: 'sb-test-auth-token',
          value: JSON.stringify({ access_token: '0000' }),
        },
      ]),
      null
    );
    const rpcTable = {
      P0001: { status: 400, code: 'BAD_INPUT', error: 'Bad input' },
    };
    assert.equal(
      mapRpcRejection({ code: '\u0000p0001 ' }, rpcTable)?.code,
      'BAD_INPUT'
    );
    assert.equal(isMissingRpcError({ code: '\u0000pgrst202 ' }), true);

    console.log(
      '  ✅ [125/127] API Handler & Request Auth Numeric/Slug/Brand/Token Bounds (#1025) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 126. compare-tray, CompareTrayBar & ProductLeaderboardBadges Bounds (#1030)
  // -------------------------------------------------------------------------
  {
    const {
      sanitizeTrayText,
      sanitizeTraySlug,
      sanitizeTrayPriceVnd,
      isCanonicalTrayCategorySlug,
      normalizeTrayItem: normalizeTrayItem1030,
    } = await import('../../../components/compare/compare-tray');
    const { formatCompareTrayPriceVnd } =
      await import('../../../components/compare/CompareTrayBar');
    const { sanitizeLeaderboardBadgeEntry } =
      await import('../../../components/leaderboard/ProductLeaderboardBadges');

    assert.equal(
      sanitizeTrayText('  iPhone\r\n16\u0000 Pro  '),
      'iPhone 16 Pro'
    );
    assert.equal(sanitizeTrayText(null), '');
    assert.equal(
      sanitizeTraySlug('  Apple\u0000 iPhone 16 Pro  '),
      'apple-iphone-16-pro'
    );
    assert.equal(sanitizeTrayPriceVnd(18_990_000.4), 18_990_000);
    assert.equal(sanitizeTrayPriceVnd(-100), 0);
    assert.equal(sanitizeTrayPriceVnd(9_000_000_000), 0);
    assert.equal(isCanonicalTrayCategorySlug('smartphones'), true);
    assert.equal(isCanonicalTrayCategorySlug('invalid-cat'), false);

    const normalizedTray1030 = normalizeTrayItem1030({
      slug: '  sony-wf-1000xm5\u0000 ',
      name: '  Sony\nWF-1000XM5  ',
      brand: '  Sony\r\n  ',
      thumbnail: null,
      min_price: -50_000,
      categorySlug: 'invalid-cat' as never,
    });
    assert.equal(normalizedTray1030.slug, 'sony-wf-1000xm5');
    assert.equal(normalizedTray1030.name, 'Sony WF-1000XM5');
    assert.equal(normalizedTray1030.brand, 'Sony');
    assert.equal(normalizedTray1030.min_price, 0);
    assert.equal(normalizedTray1030.categorySlug, 'earbuds');

    assert.equal(formatCompareTrayPriceVnd(25_990_000), '25.990.000 ₫');
    assert.equal(formatCompareTrayPriceVnd(-50_000), '0 ₫');
    assert.equal(formatCompareTrayPriceVnd(9_000_000_000), '0 ₫');

    const validBadge = sanitizeLeaderboardBadgeEntry({
      categorySlug: 'smartphones',
      criterion: 'combined',
      rank: 1.2,
      totalInCategory: 28.4,
      score5: 6.5,
    });
    assert.deepEqual(validBadge, {
      categorySlug: 'smartphones',
      criterion: 'combined',
      rank: 1,
      totalInCategory: 28,
      score5: 5,
      score10: 10,
    });
    assert.equal(
      sanitizeLeaderboardBadgeEntry({
        categorySlug: 'invalid',
        criterion: 'combined',
        rank: 1,
        totalInCategory: 10,
        score5: 4.5,
      }),
      null
    );
    assert.equal(
      sanitizeLeaderboardBadgeEntry({
        categorySlug: 'smartphones',
        criterion: 'combined',
        rank: 0,
        totalInCategory: 10,
        score5: 4.5,
      }),
      null
    );

    console.log(
      '  ✅ [126/129] compare-tray, CompareTrayBar & ProductLeaderboardBadges Bounds (#1030) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 126b. ProductCard, PriceWatchButton & WatchlistQuickToggle Bounds (#1034)
  // -------------------------------------------------------------------------
  {
    const {
      sanitizeProductCardPriceVnd,
      formatProductCardVnd,
      sanitizeProductCardScore,
      sanitizeProductCardCount,
      sanitizeProductCardSlug,
    } = await import('../../../components/product/ProductCard');
    const { resolvePriceWatchStep, sanitizePriceWatchInput } =
      await import('../../../components/watchlist/PriceWatchButton');
    const { normalizeQuickWatchlistSlug } =
      await import('../../../components/watchlist/WatchlistQuickToggle');

    assert.equal(sanitizeProductCardPriceVnd(18_990_000.4), 18_990_000);
    assert.equal(sanitizeProductCardPriceVnd(-100), 0);
    assert.equal(sanitizeProductCardPriceVnd(9_000_000_000), 0);
    assert.equal(formatProductCardVnd(25_990_000), '25.990.000 ₫');
    assert.equal(formatProductCardVnd(-100), '0 ₫');

    assert.equal(sanitizeProductCardScore(4.64, 5), 4.64);
    assert.equal(sanitizeProductCardScore(7.8, 5), 5);
    assert.equal(sanitizeProductCardScore(-1, 5), null);
    assert.equal(sanitizeProductCardScore(Number.NaN, 10), null);

    assert.equal(sanitizeProductCardCount(42.8), 43);
    assert.equal(sanitizeProductCardCount(-5), 0);
    assert.equal(sanitizeProductCardCount(99_999_999), 10_000_000);
    assert.equal(
      sanitizeProductCardSlug('  iphone-16-pro\u0000  '),
      'iphone-16-pro'
    );

    assert.equal(resolvePriceWatchStep(450_000), 10_000);
    assert.equal(resolvePriceWatchStep(3_500_000), 100_000);
    assert.equal(resolvePriceWatchStep(25_000_000), 100_000);
    assert.equal(resolvePriceWatchStep(-100), 100_000);

    assert.equal(sanitizePriceWatchInput(18_500_000.6, 20_000_000), 18_500_001);
    assert.equal(sanitizePriceWatchInput(0, 20_000_000), 0);
    assert.equal(sanitizePriceWatchInput(-500, 20_000_000), 19_000_000);
    assert.equal(
      sanitizePriceWatchInput(9_000_000_000, 20_000_000),
      1_000_000_000
    );

    assert.equal(
      normalizeQuickWatchlistSlug('  sony-wf-1000xm5\u0000  '),
      'sony-wf-1000xm5'
    );
    assert.equal(normalizeQuickWatchlistSlug('   '), '');

    console.log(
      '  ✅ [126b/129] ProductCard, PriceWatchButton & WatchlistQuickToggle Bounds (#1034) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 126c. LeaderboardExplorer, CompareQuickToggle & JReviewsSection Bounds (#1036)
  // -------------------------------------------------------------------------
  {
    const {
      sanitizeLeaderboardWeight,
      sanitizeLeaderboardPriceVnd,
      formatLeaderboardPriceVnd,
      sanitizeLeaderboardMarkdownCell,
      sanitizeLeaderboardBarPercentage,
    } = await import('../../../components/leaderboard/LeaderboardExplorer');
    const { normalizeQuickCompareSlug } =
      await import('../../../components/compare/CompareQuickToggle');
    const {
      sanitizeJReviewsExportSlug,
      sanitizeJReviewsMarkdownCell,
      sanitizeJReviewsPercentage,
    } = await import('../../../components/reviews/JReviewsSection');

    assert.equal(sanitizeLeaderboardWeight(45.6, 20), 46);
    assert.equal(sanitizeLeaderboardWeight(-15, 20), 0);
    assert.equal(sanitizeLeaderboardWeight(180, 20), 100);
    assert.equal(sanitizeLeaderboardWeight(Number.NaN, 25), 25);

    assert.equal(sanitizeLeaderboardPriceVnd(18_990_000.4), 18_990_000);
    assert.equal(sanitizeLeaderboardPriceVnd(-100), 0);
    assert.equal(sanitizeLeaderboardPriceVnd(9_000_000_000), 0);
    assert.equal(formatLeaderboardPriceVnd(25_990_000), '25.990.000 ₫');
    assert.equal(formatLeaderboardPriceVnd(-100), '0 ₫');

    assert.equal(
      sanitizeLeaderboardMarkdownCell('  Galaxy\r\nS25 | Ultra\u0000  '),
      'Galaxy S25 - Ultra'
    );
    assert.equal(sanitizeLeaderboardMarkdownCell('   '), '-');

    assert.equal(sanitizeLeaderboardBarPercentage(4.5), 90);
    assert.equal(sanitizeLeaderboardBarPercentage(7.5), 100);
    assert.equal(sanitizeLeaderboardBarPercentage(-2), 0);

    assert.equal(
      normalizeQuickCompareSlug('  Apple\u0000 iPhone 16 Pro  '),
      'apple-iphone-16-pro'
    );
    assert.equal(normalizeQuickCompareSlug('   '), '');

    assert.equal(
      sanitizeJReviewsExportSlug('  ../iPhone 16 Pro\u0000!!  '),
      'iphone-16-pro'
    );
    assert.equal(sanitizeJReviewsExportSlug('   '), 'audit');
    assert.equal(
      sanitizeJReviewsMarkdownCell('  Great\r\nphone | 10/10\u0000  '),
      'Great phone - 10/10'
    );
    assert.equal(sanitizeJReviewsMarkdownCell(''), '-');
    assert.equal(sanitizeJReviewsPercentage(84.6), 85);
    assert.equal(sanitizeJReviewsPercentage(150), 100);
    assert.equal(sanitizeJReviewsPercentage(-10), 0);

    console.log(
      '  ✅ [126c/130] LeaderboardExplorer, CompareQuickToggle & JReviewsSection Bounds (#1036) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 126d. PriceHistorySection, CompareWorkspace & HeroSearchInspector Bounds (#1043)
  // -------------------------------------------------------------------------
  {
    const {
      formatPriceHistoryVnd,
      formatCompactPriceHistoryVnd,
      sanitizePriceHistoryCount,
      sanitizePriceHistoryMarkdownCell,
    } = await import('../../../components/price-history/PriceHistorySection');
    const {
      sanitizeComparePriceVnd,
      formatComparePriceVnd,
      sanitizeCompareMerchantCount,
      sanitizeCompareMarkdownCell,
    } = await import('../../../components/compare/CompareWorkspace');
    const {
      isLikelyEcommerceUrl,
      sanitizeHeroInspectorPriceVnd,
      sanitizeHeroInspectorRating,
    } = await import('../../../components/home/HeroSearchInspector');

    assert.equal(formatPriceHistoryVnd(18_990_000.4), '18.990.000 ₫');
    assert.equal(formatPriceHistoryVnd(-500), '-');
    assert.equal(formatPriceHistoryVnd(9_000_000_000), '-');
    assert.equal(formatCompactPriceHistoryVnd(18_500_000), '18,5tr');
    assert.equal(formatCompactPriceHistoryVnd(450_000), '450k');
    assert.equal(formatCompactPriceHistoryVnd(-100), '0');
    assert.equal(sanitizePriceHistoryCount(14.8), 15);
    assert.equal(sanitizePriceHistoryCount(-5), 0);
    assert.equal(
      sanitizePriceHistoryMarkdownCell('  Apple\r\nFlagship | Store\u0000  '),
      'Apple Flagship - Store'
    );

    assert.equal(sanitizeComparePriceVnd(25_990_000.4), 25_990_000);
    assert.equal(sanitizeComparePriceVnd(-100), 0);
    assert.equal(sanitizeComparePriceVnd(9_000_000_000), 0);
    assert.equal(formatComparePriceVnd(25_990_000), '25.990.000 ₫');
    assert.equal(formatComparePriceVnd(-100), '-');
    assert.equal(sanitizeCompareMerchantCount(8.4), 8);
    assert.equal(sanitizeCompareMerchantCount(-3), 0);
    assert.equal(
      sanitizeCompareMarkdownCell('  iPhone\r\n16 | Pro\u0000  '),
      'iPhone 16 - Pro'
    );

    assert.equal(
      isLikelyEcommerceUrl('  \u0000https://shopee.vn/item-i.123.456  '),
      true
    );
    assert.equal(isLikelyEcommerceUrl('iphone 16 pro max'), false);
    assert.equal(isLikelyEcommerceUrl(null), false);
    assert.equal(sanitizeHeroInspectorPriceVnd(18_990_000.4), 18_990_000);
    assert.equal(sanitizeHeroInspectorPriceVnd(-100), 0);
    assert.equal(sanitizeHeroInspectorRating(4.8, 4.2), 4.8);
    // No review count, no marketplace star (DOS/Rate#2872).
    assert.equal(sanitizeHeroInspectorRating(0, 6.4), 0);
    assert.equal(sanitizeHeroInspectorRating(-1, Number.NaN), 0);

    console.log(
      '  ✅ [126d/131] PriceHistorySection, CompareWorkspace & HeroSearchInspector Bounds (#1043) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 126e. RateAuthPortal, CommunityQuarantineSubmitForm & ApiPlaygroundClient Bounds (#1047)
  // -------------------------------------------------------------------------
  {
    const { sanitizeAuthRedirectTarget } =
      await import('../../../components/auth/RateAuthPortal');
    const {
      outcomeFromJobState,
      sanitizeQuarantinePriceVnd,
      sanitizeQuarantineTextField,
    } =
      await import('../../../components/contact/CommunityQuarantineSubmitForm');
    const {
      sanitizePlaygroundApiPath,
      sanitizePlaygroundDownloadId,
      sanitizePlaygroundMarkdownCell,
    } = await import('../../../components/developers/ApiPlaygroundClient');

    assert.equal(
      sanitizeAuthRedirectTarget('/vi/watchlist?tab=alerts#top'),
      '/vi/watchlist?tab=alerts#top'
    );
    assert.equal(sanitizeAuthRedirectTarget('https://evil.example/phish'), '/');
    assert.equal(sanitizeAuthRedirectTarget('//evil.example/phish'), '/');
    assert.equal(sanitizeAuthRedirectTarget('/\\evil.example/phish'), '/');
    assert.equal(sanitizeAuthRedirectTarget('javascript:alert(1)'), '/');
    assert.equal(sanitizeAuthRedirectTarget(null), '/');
    assert.equal(sanitizeAuthRedirectTarget(`/${'a'.repeat(600)}`), '/');
    // Dot segments that normalize to a protocol-relative path.
    for (const target of [
      '/.//evil.example/phish',
      '/%2e//evil.example/phish',
      '/%2E//evil.example',
      '/a/..//evil.example/phish',
      '/././/evil.example',
    ]) {
      assert.equal(sanitizeAuthRedirectTarget(target), '/', target);
    }
    assert.equal(sanitizeAuthRedirectTarget('/a/../watchlist'), '/watchlist');

    assert.equal(outcomeFromJobState('skipped_no_consent'), 'noConsent');
    assert.equal(outcomeFromJobState('rejected_invalid_url'), 'invalidUrl');
    assert.equal(
      outcomeFromJobState('platform_worker_pending_phase_5_1'),
      'platformPending'
    );
    assert.equal(outcomeFromJobState('rejected_invalid_price'), 'invalidPrice');
    assert.equal(outcomeFromJobState('skipped_accessory'), 'accessory');
    assert.equal(outcomeFromJobState('unknown_state'), 'failed');

    assert.equal(sanitizeQuarantinePriceVnd('18990000.4', 50_000), 18_990_000);
    assert.equal(sanitizeQuarantinePriceVnd('10000', 50_000), null);
    assert.equal(sanitizeQuarantinePriceVnd('9000000000', 50_000), null);
    assert.equal(sanitizeQuarantinePriceVnd('NaN', 50_000), null);
    assert.equal(sanitizeQuarantinePriceVnd('', 1000), null);
    assert.equal(sanitizeQuarantinePriceVnd(true, 1000), null);
    assert.equal(
      sanitizeQuarantineTextField('  iPhone\u0000 16 Pro Max  ', 320),
      'iPhone 16 Pro Max'
    );

    assert.equal(
      sanitizePlaygroundApiPath(
        '/api/v1/rate/products?limit=3&sort=rating_desc'
      ),
      '/api/v1/rate/products?limit=3&sort=rating_desc'
    );
    assert.equal(
      sanitizePlaygroundApiPath("/api/v1/rate/products?q=$HOME'test"),
      '/api/v1/rate/products?q=%24HOME%27test'
    );
    assert.equal(sanitizePlaygroundApiPath('/api//evil.example'), null);
    assert.equal(sanitizePlaygroundApiPath('/api/../secret'), null);
    assert.equal(
      sanitizePlaygroundApiPath('https://evil.example/api/v1'),
      null
    );
    assert.equal(
      sanitizePlaygroundDownloadId('  ../List Products\u0000!! '),
      'list-products'
    );
    assert.equal(sanitizePlaygroundDownloadId('   '), 'endpoint');
    assert.equal(
      sanitizePlaygroundMarkdownCell('  GET\r\n`/api/v1` | Title\u0000  '),
      "GET '/api/v1' - Title"
    );

    console.log(
      '  ✅ [126e/132] RateAuthPortal, CommunityQuarantineSubmitForm & ApiPlaygroundClient Bounds (#1047) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 126f. VersusInteractiveScoreboard, DealFinderWorkspace & WatchlistWorkspace Bounds (#1049)
  // -------------------------------------------------------------------------
  {
    const {
      sanitizeVersusScore5,
      sanitizeVersusExportSlug,
      sanitizeVersusMarkdownCell,
    } = await import('../../../components/compare/VersusInteractiveScoreboard');
    const {
      sanitizeDealFinderBudgetVnd,
      sanitizeDealFinderSearchQuery,
      sanitizeDealFinderMarkdownCell,
    } = await import('../../../components/deals/DealFinderWorkspace');
    const {
      sanitizeWatchlistBestOfferUrl,
      sanitizeWatchlistMarkdownCell,
      sanitizeWatchlistCount,
    } = await import('../../../components/watchlist/WatchlistWorkspace');

    // Unrounded: the page rounds once, to 1 decimal (DOS/Rate#1545).
    assert.equal(sanitizeVersusScore5(4.856), 4.856);
    assert.equal(sanitizeVersusScore5(8.2), 5);
    assert.equal(sanitizeVersusScore5(-1), 0);
    assert.equal(sanitizeVersusScore5(Number.NaN), 0);
    assert.equal(
      sanitizeVersusExportSlug('  ../iPhone 16 Pro\u0000!!  '),
      'iphone-16-pro'
    );
    assert.equal(sanitizeVersusExportSlug('   '), 'device');
    assert.equal(
      sanitizeVersusMarkdownCell('  Galaxy\r\nS25 | Ultra\u0000  '),
      'Galaxy S25 - Ultra'
    );

    assert.equal(sanitizeDealFinderBudgetVnd(35_990_000.4), 35_990_000);
    assert.equal(sanitizeDealFinderBudgetVnd(-500), 1_000_000_000);
    assert.equal(sanitizeDealFinderBudgetVnd(9_000_000_000), 1_000_000_000);
    assert.equal(
      sanitizeDealFinderSearchQuery('  \u0000iPhone 16 Pro  '),
      'iphone 16 pro'
    );
    assert.equal(
      sanitizeDealFinderMarkdownCell('  Apple\r\nStore | Mall\u0000  '),
      'Apple Store - Mall'
    );

    assert.equal(
      sanitizeWatchlistBestOfferUrl('  \u0000https://shopee.vn/item-i.1.2  '),
      'https://shopee.vn/item-i.1.2'
    );
    assert.equal(
      sanitizeWatchlistBestOfferUrl('https://user:pass@evil.example/item'),
      null
    );
    assert.equal(sanitizeWatchlistBestOfferUrl('javascript:alert(1)'), null);
    assert.equal(
      sanitizeWatchlistMarkdownCell('  Shop\r\nOfficial | VN\u0000  '),
      'Shop Official - VN'
    );
    assert.equal(sanitizeWatchlistCount(12.6), 13);
    assert.equal(sanitizeWatchlistCount(-4), 0);

    console.log(
      '  ✅ [126f/133] VersusInteractiveScoreboard, DealFinderWorkspace & WatchlistWorkspace Bounds (#1049) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 126g. ListSidebarOne, RangeSlider & LocaleSwitcher Bounds (#1052)
  // -------------------------------------------------------------------------
  {
    const {
      sanitizeSidebarRating,
      sanitizeSidebarPositiveInts,
      sanitizeSidebarBrands,
      sanitizeSidebarPriceMillion,
      sanitizeSidebarKeyword,
    } = await import('../../../app/[locale]/components/list-sidebar-one');
    const { sanitizeSliderBounds, sanitizeSliderTuple } =
      await import('../../../app/[locale]/components/range-slider');
    const { sanitizeSwitcherLocale, sanitizeSwitcherQueryString } =
      await import('../../../components/elementary/LocaleSwitcher');

    assert.equal(sanitizeSidebarRating('4.5'), 4.5);
    assert.equal(sanitizeSidebarRating('9.9'), 5);
    assert.equal(sanitizeSidebarRating('-2'), 0);
    assert.equal(sanitizeSidebarRating('NaN'), 0);
    assert.deepEqual(
      sanitizeSidebarPositiveInts(' 8, 12, 8, -4, Infinity, 999999 ', 1024),
      [8, 12]
    );
    assert.deepEqual(
      sanitizeSidebarBrands('  Apple\u0000 , Samsung , apple ,   '),
      ['Apple', 'Samsung']
    );
    assert.equal(sanitizeSidebarPriceMillion('15000000', 1, 80, 1), 15);
    assert.equal(sanitizeSidebarPriceMillion('Infinity', 1, 80, 1), 1);
    assert.equal(sanitizeSidebarPriceMillion('-5000000', 1, 80, 80), 80);
    assert.equal(
      sanitizeSidebarKeyword('  iPhone\r\n16\u0000   Pro  '),
      'iPhone 16 Pro'
    );

    assert.deepEqual(sanitizeSliderBounds(5, 60, 2), {
      min: 5,
      max: 60,
      step: 2,
    });
    assert.deepEqual(sanitizeSliderBounds(50, 10, -1), {
      min: 50,
      max: 150,
      step: 1,
    });
    assert.deepEqual(sanitizeSliderTuple([45, 15], 10, 60), [15, 45]);
    assert.deepEqual(sanitizeSliderTuple([-10, 999], 10, 60), [10, 60]);
    assert.deepEqual(sanitizeSliderTuple(null, 10, 60), [10, 60]);

    assert.equal(sanitizeSwitcherLocale('  EN\u0000 '), 'en');
    assert.equal(sanitizeSwitcherLocale('fr', 'vi'), 'vi');
    assert.equal(sanitizeSwitcherLocale('cs', 'vi'), 'vi');
    assert.equal(sanitizeSwitcherLocale(null, 'en'), 'en');
    assert.equal(
      sanitizeSwitcherQueryString('?brand=Apple\u0000&sort=price_asc'),
      'brand=Apple&sort=price_asc'
    );
    assert.equal(sanitizeSwitcherQueryString('   '), '');

    console.log(
      '  ✅ [126g/134] ListSidebarOne, RangeSlider & LocaleSwitcher Bounds (#1052) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 126h. ProductOffersExplorer, ProductShareAuditButton & ProductValueCalculator Bounds (#1055)
  // -------------------------------------------------------------------------
  {
    const {
      isSafeExternalOfferUrl,
      sanitizeOfferRiskScore100,
      sanitizeOffersMarkdownCell,
      sanitizeOffersFileToken,
      formatOfferRiskScore100,
    } = await import('../../../components/leaderboard/ProductOffersExplorer');
    const { normalizeShareAuditFields, sanitizeShareAuditText } =
      await import('../../../components/leaderboard/ProductShareAuditButton');
    const { sanitizeValueCalcFileToken, sanitizeValueCriterionScore5 } =
      await import('../../../components/leaderboard/ProductValueCalculator');

    assert.equal(isSafeExternalOfferUrl('https://shopee.vn/item-i.1.2'), true);
    assert.equal(
      isSafeExternalOfferUrl('https://user:pass@evil.example/item'),
      false
    );
    assert.equal(isSafeExternalOfferUrl('https://shopee.vn/item\u0000'), false);
    assert.equal(isSafeExternalOfferUrl('javascript:alert(1)'), false);
    assert.equal(isSafeExternalOfferUrl(' https://shopee.vn/x\n'), true);
    assert.equal(isSafeExternalOfferUrl('https://shopee.vn/x\ny'), false);
    assert.equal(
      isSafeExternalOfferUrl(`https://shopee.vn/${'a'.repeat(2030)}`),
      true
    );
    assert.equal(
      isSafeExternalOfferUrl(`https://shopee.vn/${'a'.repeat(2031)}`),
      false
    );
    assert.equal(formatOfferRiskScore100(null), '-');
    assert.equal(formatOfferRiskScore100(undefined), '-');
    assert.equal(formatOfferRiskScore100('  '), '-');
    assert.equal(formatOfferRiskScore100(true), '-');
    assert.equal(formatOfferRiskScore100('37'), '37');
    assert.equal(formatOfferRiskScore100(0), '0');
    assert.equal(formatOfferRiskScore100(42.5), '43');
    assert.equal(formatOfferRiskScore100(250), '100');
    assert.equal(sanitizeOfferRiskScore100(145.6), 100);
    assert.equal(sanitizeOfferRiskScore100(-12), 0);
    assert.equal(sanitizeOfferRiskScore100('42.4'), 42);
    assert.equal(sanitizeOfferRiskScore100(Number.NaN), 0);
    assert.equal(sanitizeOffersMarkdownCell(null), '-');
    assert.equal(sanitizeOffersMarkdownCell('x'.repeat(500)).length, 180);
    assert.equal(sanitizeOffersFileToken('a'.repeat(500)).length, 120);
    assert.equal(
      sanitizeOffersFileToken(`${'a'.repeat(119)}-b`),
      'a'.repeat(119)
    );
    assert.equal(sanitizeOffersFileToken('iphone\n16'), 'iphone-16');
    assert.equal(
      sanitizeOffersMarkdownCell('  Shop\r\nMall | Official\u0000  '),
      'Shop Mall - Official'
    );
    assert.equal(
      sanitizeOffersFileToken('  ../iPhone 16 Pro\u0000!!  '),
      'iphone-16-pro'
    );
    assert.equal(sanitizeOffersFileToken('   '), 'audit');

    const auditFields = normalizeShareAuditFields({
      modelKey: '  ../apple:iphone-16\u0000!!  ',
      userScore5: 7.5,
      expertScore10: 14,
      authenticReviews: 50_000_000,
      minPriceVnd: 9_000_000_000,
      offerCount: -5,
    });
    assert.equal(auditFields.safeModelKeyToken, 'apple-iphone-16');
    assert.equal(auditFields.safeUserScore5, 5);
    assert.equal(auditFields.safeExpertScore10, 10);
    assert.equal(auditFields.safeAuthenticReviews, 10_000_000);
    assert.equal(auditFields.safeMinPriceVnd, 0);
    assert.equal(auditFields.safeOfferCount, 0);
    assert.equal(
      sanitizeShareAuditText('  iPhone\r\n16 | Pro\u0000  ', 160),
      'iPhone 16 | Pro'
    );

    assert.equal(sanitizeValueCriterionScore5(4.84), 4.8);
    assert.equal(sanitizeValueCriterionScore5(9.2), 5);
    assert.equal(sanitizeValueCriterionScore5(-2), 0);
    assert.equal(
      sanitizeValueCalcFileToken('  ../Smartphones\u0000!!  '),
      'smartphones'
    );
    assert.equal(sanitizeValueCalcFileToken('   '), 'devices');
    assert.equal(sanitizeValueCalcFileToken('a'.repeat(500)).length, 80);
    assert.equal(
      normalizeShareAuditFields({
        modelKey: 'k'.repeat(500),
        userScore5: 4,
        expertScore10: null,
        authenticReviews: 3,
        minPriceVnd: 1_000_000,
        offerCount: 2,
      }).safeModelKeyToken.length,
      80
    );
    assert.equal(sanitizeShareAuditText('y'.repeat(500), 80).length, 80);

    console.log(
      '  ✅ [126h/135] ProductOffersExplorer, ProductShareAuditButton & ProductValueCalculator Bounds (#1055) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 126i. Missing offer risk scores stay missing; token caps & code span (#1099)
  // -------------------------------------------------------------------------
  {
    const { mapTrustViewRowToMerchantOffer, mapOfferRowToMerchantOffer } =
      await import('@/lib/rate-api');
    const {
      formatOfferRiskScore100,
      offerRiskScoreCsvCell,
      sanitizeOffersFileToken,
    } = await import('../../../components/leaderboard/ProductOffersExplorer');
    const { normalizeShareAuditFields, sanitizeShareAuditCodeSpan } =
      await import('../../../components/leaderboard/ProductShareAuditButton');
    const { sanitizeValueCalcFileToken } =
      await import('../../../components/leaderboard/ProductValueCalculator');

    const viewMerchant = (extra: Record<string, unknown>) =>
      mapTrustViewRowToMerchantOffer({
        id: 'o',
        merchant_id: 'm',
        platform: 'shopee',
        title: 't',
        price_current: 1_000_000,
        url: 'https://shopee.vn/p',
        ...extra,
      } as never).merchant;
    // The view's COALESCE(t.risk_score, m.risk_score, 0) reads 0 for a seller
    // with no threat_intel row: missing, not 0. A threat_intel 0 is a score.
    const realView = { review_risk_score: 0, review_risk_breakdown: {} };
    assert.equal(
      viewMerchant({ ...realView, dosafe_risk_score: 0, threat_risk_score: 0 })
        .dosafe_risk_score,
      null
    );
    assert.equal(
      viewMerchant({
        ...realView,
        dosafe_risk_score: 0,
        threat_risk_score: 0,
        threat_source: 'chongluadao',
      }).dosafe_risk_score,
      0
    );
    // Strict DOSafe provenance gate (#4817): without threat_source, a stale
    // merchants.risk_score in the view must NOT be treated as DOSafe scam risk.
    assert.equal(
      viewMerchant({
        ...realView,
        dosafe_risk_score: 35,
        threat_risk_score: 35,
      }).dosafe_risk_score,
      null
    );
    assert.equal(
      viewMerchant({
        ...realView,
        dosafe_risk_score: 35,
        threat_risk_score: 35,
        threat_source: 'dosafe',
      }).dosafe_risk_score,
      35
    );
    // The combined score includes review risk, so it never stands in for DOSafe.
    assert.equal(
      viewMerchant({ review_risk_score: 40, threat_risk_score: 40 })
        .dosafe_risk_score,
      null
    );
    assert.equal(viewMerchant({}).dosafe_risk_score, null);
    assert.equal(
      viewMerchant({ dosafe_risk_score: '  ' }).dosafe_risk_score,
      null
    );
    // No DOSafe score and no stored review score: no combined risk, so no
    // offer reads "trust 100%" from a 0 baseline (DOS/Rate#1484; was #685's 15).
    assert.equal(viewMerchant({}).risk_score, null);
    // A stored review risk still wins over the baseline (#685).
    assert.equal(viewMerchant({ review_risk_score: 42 }).review_risk_score, 42);
    // A view row with no seller has no review baseline to show, but its trust
    // is never better than the baseline's.
    assert.equal(viewMerchant({ merchant_id: '' }).review_risk_score, null);
    // No DOSafe score and no stored review score: no combined risk, so no
    // offer reads "trust 100%" from a 0 baseline (DOS/Rate#1484; was #685's 15).
    assert.equal(viewMerchant({ merchant_id: '' }).risk_score, null);

    const rawMerchant = (merchants: unknown) =>
      mapOfferRowToMerchantOffer({
        id: 'o',
        platform: 'lazada',
        title: 't',
        price_current: 1_000_000,
        url: 'https://www.lazada.vn/p',
        merchants,
      } as never).merchant;
    assert.equal(rawMerchant({ id: 'm' }).dosafe_risk_score, null);
    // Strict DOSafe provenance gate (#4817): bare merchants.risk_score and
    // metadata.dosafe_risk_score without threat_source never become DOSafe risk.
    assert.equal(
      rawMerchant({ id: 'm', risk_score: 0 }).dosafe_risk_score,
      null
    );
    assert.equal(
      rawMerchant({ id: 'm', risk_score: 12 }).dosafe_risk_score,
      null
    );
    assert.equal(
      rawMerchant({ id: 'm', metadata: { dosafe_risk_score: 7 } })
        .dosafe_risk_score,
      null
    );
    // With verified threat_source, dosafe_risk_score beats risk_score and
    // never falls back to metadata.dosafe_risk_score.
    assert.equal(
      rawMerchant({
        id: 'm',
        threat_source: 'dosafe',
        dosafe_risk_score: 3,
        risk_score: 50,
        metadata: { dosafe_risk_score: 7 },
      }).dosafe_risk_score,
      3
    );
    assert.equal(
      rawMerchant({
        id: 'm',
        threat_source: 'dosafe',
        risk_score: 50,
        metadata: { dosafe_risk_score: 7 },
      }).dosafe_risk_score,
      50
    );
    assert.equal(
      rawMerchant({
        id: 'm',
        threat_source: 'dosafe',
        dosafe_risk_score: 'x',
        risk_score: 9,
      }).dosafe_risk_score,
      9
    );
    // The baseline still applies to a known seller with no stored score (#685).
    assert.equal(rawMerchant({ id: 'm' }).review_risk_score, 15);
    // No merchant row at all: both scores are missing.
    assert.equal(rawMerchant(null).dosafe_risk_score, null);
    assert.equal(rawMerchant(null).review_risk_score, null);
    // ...yet an unknown seller never ranks as more trusted than the baseline.
    // No DOSafe score and no stored review score: no combined risk, so no
    // offer reads "trust 100%" from a 0 baseline (DOS/Rate#1484; was #685's 15).
    assert.equal(rawMerchant(null).risk_score, null);

    // The UI shows "-" and the CSV an empty cell for the same missing score.
    for (const v of [null, undefined, '', Number.NaN]) {
      assert.equal(formatOfferRiskScore100(v), '-');
      assert.equal(offerRiskScoreCsvCell(v), '');
    }
    assert.equal(offerRiskScoreCsvCell(0), '0');
    assert.equal(offerRiskScoreCsvCell(42.5), '43');
    assert.equal(offerRiskScoreCsvCell(250), '100');

    // Leading dashes do not eat into the length cap.
    const noisy = `!!!${'a'.repeat(500)}`;
    assert.equal(sanitizeOffersFileToken(noisy), 'a'.repeat(120));
    assert.equal(sanitizeValueCalcFileToken(noisy), 'a'.repeat(80));
    assert.equal(
      normalizeShareAuditFields({
        modelKey: noisy,
        userScore5: 4,
        expertScore10: null,
        authenticReviews: 3,
        minPriceVnd: 1_000_000,
        offerCount: 2,
      }).safeModelKeyToken,
      'a'.repeat(80)
    );
    assert.equal(sanitizeOffersFileToken('!!!'), 'audit');

    // A backtick cannot close the Markdown code span early.
    assert.equal(
      sanitizeShareAuditCodeSpan(' apple`iphone``16\u0000 ', 120),
      "apple'iphone''16"
    );
    assert.equal(sanitizeShareAuditCodeSpan('k'.repeat(500), 120).length, 120);

    console.log(
      '  ✅ [126i/135] Missing offer risk scores, token caps & Markdown code span (#1099) passed'
    );
  }

  console.log('🎉 Core Architecture suite passed: sections 124 to 126i');
}

runPart13();
