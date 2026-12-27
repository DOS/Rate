import assert from 'node:assert/strict';
import { rankMasterProductsForLeaderboard } from '../../../lib/leaderboard-engine';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 117 to 120 of the former core-rate-architecture.test.ts, from "Deal Radar Non-Array Guards & Compare Spec Regex Bounds (#950)" to "Issue #976: cache-tags revalidation targets & cached entity/slug bound".
async function runPart11() {
  console.log('🧪 Rate Core Architecture suite: sections 117 to 120');
  await installCssStub();

  const mockPeers = [
    {
      id: '00000000-0000-0000-0000-000000000001',
      brand: 'Apple',
      model: 'iPhone 18 Pro Max',
      model_key: 'apple-iphone-18-pro-max-256gb',
      name: 'Apple iPhone 18 Pro Max 256GB',
      slug: 'apple-iphone-18-pro-max-256gb',
      has_5g: true,
      specifications: {
        display: { refresh_rate_hz: 120 },
        hardware: { ram_gb: 12 },
        camera: { main_camera: '48MP', second_camera: '48MP' },
      },
      key_specs: {},
      images: [],
      colors: [],
      min_price: 33990000,
      max_price: 35990000,
      merchant_count: 10,
      total_reviews: 42,
      average_rating: 4.9,
      user_rating_weighted: 4.92,
      expert_rating: 9.6,
      authentic_review_count: 39,
      status: 'published' as const,
      metadata: {},
    },
    {
      id: '00000000-0000-0000-0000-000000000002',
      brand: 'Samsung',
      model: 'Galaxy S26 Ultra',
      model_key: 'samsung-galaxy-s26-ultra-256gb', // gitleaks:allow
      name: 'Samsung Galaxy S26 Ultra 256GB',
      slug: 'samsung-galaxy-s26-ultra-256gb',
      has_5g: true,
      specifications: {
        display: { refresh_rate_hz: 120 },
        hardware: { ram_gb: 16 },
        camera: { main_camera: '200MP', second_camera: '50MP' },
      },
      key_specs: {},
      images: [],
      colors: [],
      min_price: 31990000,
      max_price: 34990000,
      merchant_count: 10,
      total_reviews: 38,
      average_rating: 4.85,
      user_rating_weighted: 4.88,
      expert_rating: 9.5,
      authentic_review_count: 35,
      status: 'published' as const,
      metadata: {},
    },
  ];

  const rankedList = rankMasterProductsForLeaderboard(mockPeers, {
    category: 'smartphones',
    criterion: 'combined',
  });

  const supaUrlEnvKey = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');

  const supaAnonEnvKey = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');

  process.env[supaUrlEnvKey] =
    process.env[supaUrlEnvKey] || 'https://stub.supabase.test';

  process.env[supaAnonEnvKey] =
    process.env[supaAnonEnvKey] || 'stub-public-token';

  // 117. Deal Radar Non-Array Guards & Compare Spec Regex Bounds (#950)
  {
    const dealRadarLib = await import('../../../lib/deal-radar');
    const rateDomainLib = await import('../../../lib/rate-domain');

    assert.equal(
      dealRadarLib.unwrapRadarPayload({
        genuineDeals: [],
        fakeSaleTraps: 'not-an-array',
      }),
      null,
      'unwrapRadarPayload must reject non-array fakeSaleTraps'
    );
    assert.equal(
      dealRadarLib.unwrapRadarPayload({
        genuineDeals: [],
        priceSpreadLeaders: { bad: true },
      }),
      null,
      'unwrapRadarPayload must reject non-array priceSpreadLeaders'
    );
    const malformedRadarIdx = dealRadarLib.buildRadarIndex({
      genuineDeals: 'bad' as never,
      fakeSaleTraps: 123 as never,
      priceSpreadLeaders: {} as never,
    } as never);
    assert.equal(malformedRadarIdx.size, 0);
    const malformedMerchantRadar = dealRadarLib.selectMerchantRadar(
      {
        genuineDeals: 'bad' as never,
        fakeSaleTraps: {} as never,
      } as never,
      { id: 'm1', name: 'Shop 1' }
    );
    assert.equal(malformedMerchantRadar.genuineDealCount, 0);
    assert.equal(malformedMerchantRadar.fakeTrapCount, 0);

    assert.equal(
      rateDomainLib.resolveCompareBatteryMah({
        battery_mah: null,
        specifications: null as never,
        key_specs: { battery: '5.000 mAh, Sạc nhanh 45W' } as never,
      }),
      5000,
      'resolveCompareBatteryMah must parse thousand-separated 5.000 mAh'
    );
    assert.equal(
      rateDomainLib.resolveCompareBatteryMah({
        battery_mah: null,
        specifications: null as never,
        key_specs: { battery: '5,500 mAh' } as never,
      }),
      5500,
      'resolveCompareBatteryMah must parse comma thousand-separated 5,500 mAh'
    );
    assert.equal(
      rateDomainLib.resolveCompareBatteryMah({
        battery_mah: null,
        specifications: [] as never,
        key_specs: { battery: '999999 mAh' } as never,
      }),
      null,
      'resolveCompareBatteryMah must reject 6-digit mAh > 100,000 without matching trailing digits'
    );
    assert.equal(
      rateDomainLib.resolveCompareRamGb({
        ram_gb: null,
        specifications: [] as never,
        key_specs: { ram: '99999 GB' } as never,
      }),
      null,
      'resolveCompareRamGb must reject 5-digit GB without matching trailing digits'
    );

    console.log(
      '  ✅ [117/118] Deal Radar Non-Array Guards & Compare Spec Regex Bounds (#950) passed'
    );
  }

  // 118. ProductValueCalculator, DealFinderWorkspace & VersusInteractiveScoreboard Bounds (#960)
  {
    const { computeProductValueMetrics } =
      await import('../../../components/leaderboard/ProductValueCalculator');
    const { rankProductsForDealFinder } =
      await import('../../../components/deals/DealFinderWorkspace');
    const { computeVersusWeightedResult } =
      await import('../../../components/compare/VersusInteractiveScoreboard');

    // 118a. computeProductValueMetrics: expertScore10 === 0 treated as unscored, not 0/10
    const zeroExpertMetrics = computeProductValueMetrics({
      brand: 'Apple',
      categorySlug: 'smartphones',
      minPriceVnd: 25_000_000,
      maxPriceVnd: 27_000_000,
      userScore5: 4.5,
      expertScore10: 0,
      months: 24,
      includeResale: true,
    });
    assert.equal(
      zeroExpertMetrics.combined10,
      9,
      'computeProductValueMetrics must treat expertScore10 === 0 as unscored instead of dragging combined10 down by 40%'
    );
    assert.equal(zeroExpertMetrics.maxSpreadSavingsVnd, 2_000_000);

    // 118b. computeProductValueMetrics: low 10-point expertScore10 stays unscaled and out-of-range prices guarded
    const lowTenPointExpertMetrics = computeProductValueMetrics({
      brand: 'Samsung',
      categorySlug: 'smartphones',
      minPriceVnd: 20_000_000,
      maxPriceVnd: 999_999_999_999,
      userScore5: 4.5,
      expertScore10: 4.5,
      months: 24,
      includeResale: false,
    });
    assert.equal(
      lowTenPointExpertMetrics.combined10,
      7.2,
      'computeProductValueMetrics must keep low 10-point expertScore10 (<= 5) unscaled (4.5 * 2 * 0.6 + 4.5 * 0.4 = 7.2)'
    );
    assert.equal(
      lowTenPointExpertMetrics.safeMaxPrice,
      20_000_000,
      'computeProductValueMetrics must clamp maxPriceVnd > MAX_VALID_VND_PRICE back to safeMinPrice'
    );
    const invalidMinMetrics = computeProductValueMetrics({
      brand: 'Apple',
      categorySlug: 'smartphones',
      minPriceVnd: Number.NaN,
      maxPriceVnd: 30_000_000,
      userScore5: 4.8,
      expertScore10: 9.2,
      months: 24,
      includeResale: true,
    });
    assert.equal(invalidMinMetrics.safeMinPrice, 0);
    assert.equal(invalidMinMetrics.costPerStar, 0);

    // 118c. rankProductsForDealFinder: malformed rows and out-of-range prices are guarded
    const basePeer = mockPeers[0]!;
    const rankedDealsTest = rankProductsForDealFinder(
      [
        {
          ...basePeer,
          id: 'unscored-deal',
          slug: 'unscored-deal',
          name: 'Unscored Phone',
          brand: 'Xiaomi',
          min_price: 10_000_000,
          max_price: 999_999_999_999,
          average_rating: 0,
          user_rating_weighted: 0,
          expert_rating: 0,
          total_reviews: 0,
          specifications: {},
          key_specs: {},
        },
        {
          ...basePeer,
          id: 'nan-price-deal',
          slug: 'nan-price-deal',
          min_price: Number.NaN,
        },
        {
          ...basePeer,
          id: 'non-string-name-deal',
          slug: 'non-string-name-deal',
          name: null as never,
          brand: undefined as never,
          min_price: 15_000_000,
        },
      ],
      {
        categoryFilter: 'all',
        persona: 'default',
        maxBudgetVnd: 50_000_000,
        searchQuery: 'xiaomi',
      }
    );
    assert.equal(rankedDealsTest.length, 1);
    assert.equal(rankedDealsTest[0]?.slug, 'unscored-deal');
    assert.equal(
      rankedDealsTest[0]?.spreadSavingsVnd,
      0,
      'rankProductsForDealFinder must ignore max_price > MAX_VALID_VND_PRICE'
    );

    // 118d. computeVersusWeightedResult: all-zero custom weights fall back to equal criteria average instead of 0
    const scoreItemA = rankedList[0]!;
    const scoreItemB = rankedList[1]!;
    const zeroWeightsRes = computeVersusWeightedResult(
      scoreItemA,
      scoreItemB,
      { screen: 0, performance: 0, camera: 0, battery: 0, value: 0 },
      'custom'
    );
    const equalWeightsRes = computeVersusWeightedResult(
      scoreItemA,
      scoreItemB,
      { screen: 20, performance: 20, camera: 20, battery: 20, value: 20 },
      'custom'
    );
    assert.equal(
      zeroWeightsRes.finalA,
      equalWeightsRes.finalA,
      'computeVersusWeightedResult must fall back to equal criteria average when all custom weights are 0'
    );
    assert.equal(
      zeroWeightsRes.finalB,
      equalWeightsRes.finalB,
      'computeVersusWeightedResult must fall back to equal criteria average for product B when all custom weights are 0'
    );
    // A model against itself is level: a tie, not a lead (DOS/Rate#1209).
    const selfRes = computeVersusWeightedResult(
      scoreItemA,
      { ...scoreItemA, slug: `${scoreItemA.slug}-copy` },
      { screen: 20, performance: 20, camera: 20, battery: 20, value: 20 },
      'custom'
    );
    assert.equal(selfRes.tie, true);
    assert.equal(selfRes.delta, '0.0');
    const { isVersusScoreTie } = await import('../../../lib/versus-verdict');
    // One decimal, as the matrix and every rating show it (DOS/Rate#1470).
    assert.equal(isVersusScoreTie(5, 4.96), true, 'equal at one decimal');
    assert.equal(isVersusScoreTie(4.98, 5), true, '5.0 against 5.0');
    assert.equal(isVersusScoreTie(4.9, 4.8), false);
    // x.x5 rounds half up like the stars: 4.35 shows 4.4, 4.55 shows 4.6
    // (#1631).
    assert.equal(isVersusScoreTie(4.35, 4.4), true, '4.35 shows 4.4');
    assert.equal(isVersusScoreTie(4.55, 4.6), true, '4.55 shows 4.6');
    assert.equal(isVersusScoreTie(4.35, 4.3), false);
    // A model with no buyer rating keeps its composite as the base, and the
    // gap is the one between the scores as shown (DOS/Rate#1470).
    const expertOnly = computeVersusWeightedResult(
      { ...scoreItemA, userScore5: 0, combinedScore5: 4.5 },
      { ...scoreItemB, userScore5: 4.2, combinedScore5: 4.2 },
      { screen: 20, performance: 20, camera: 20, battery: 20, value: 20 },
      'default'
    );
    assert.equal(expertOnly.finalA, 4.5);
    assert.equal(expertOnly.delta, '0.3');
    const shownGap = computeVersusWeightedResult(
      { ...scoreItemA, userScore5: 4.46 },
      { ...scoreItemB, userScore5: 4.34 },
      { screen: 20, performance: 20, camera: 20, battery: 20, value: 20 },
      'default'
    );
    assert.equal(shownGap.delta, '0.2', '4.5 against 4.3');
    assert.equal(isVersusScoreTie(Number.NaN, 5), false);
    // The verdict follows the persona: A leads on the default weights, B on
    // the camera persona, and the verdict names each in turn with its
    // weights (DOS/Rate#1235).
    const { versusVerdictCopy, versusVerdictFor } =
      await import('../../../lib/versus-verdict');
    const camA = {
      ...scoreItemA,
      slug: 'cam-a',
      name: 'Model A',
      combinedScore5: 4.9,
      userScore5: 4.9,
      expertScore10: null,
      criteria: { screen: 5, performance: 5, camera: 3, battery: 5, value: 5 },
      // Weights read the scores past the ranking threshold (D9).
      rankCriteria: {
        screen: 5,
        performance: 5,
        camera: 3,
        battery: 5,
        value: 5,
      },
    };
    const camB = {
      ...scoreItemB,
      slug: 'cam-b',
      name: 'Model B',
      combinedScore5: 4.6,
      userScore5: 4.6,
      expertScore10: null,
      criteria: { screen: 4, performance: 4, camera: 5, battery: 4, value: 4 },
      // Weights read the scores past the ranking threshold (D9).
      rankCriteria: {
        screen: 4,
        performance: 4,
        camera: 5,
        battery: 4,
        value: 4,
      },
    };
    const { PERSONA_WEIGHTS } =
      await import('../../../components/compare/VersusInteractiveScoreboard');
    const labels = {
      photography: 'Chụp ảnh / Âm thanh',
      custom: 'Trọng số tùy chỉnh',
    };
    const verdictFor = (persona: 'default' | 'photography' | 'business') =>
      versusVerdictFor(
        computeVersusWeightedResult(
          camA,
          camB,
          PERSONA_WEIGHTS[persona],
          persona
        ),
        camA.slug,
        persona,
        labels
      );
    const byDefault = verdictFor('default');
    const byCamera = verdictFor('photography');
    assert.equal(byDefault.key, 'versusAutoVerdict');
    assert.equal(byCamera.key, 'versusAutoVerdict');
    if (
      byDefault.key === 'versusAutoVerdict' &&
      byCamera.key === 'versusAutoVerdict'
    ) {
      assert.equal(byDefault.values.winner, 'Model A');
      assert.equal(byDefault.values.score, '★ 4,9');
      assert.equal(byCamera.values.winner, 'Model B');
      assert.equal(byCamera.values.score, '★ 4,5');
    }
    assert.equal(byDefault.weightsLabel, null);
    assert.equal(byCamera.weightsLabel, 'Chụp ảnh / Âm thanh');
    // A persona without its own label reads as custom weights.
    assert.equal(verdictFor('business').weightsLabel, 'Trọng số tùy chỉnh');
    assert.deepEqual(
      versusVerdictCopy({
        tie: true,
        score: 5,
        winnerName: 'x',
        weightsLabel: null,
      }),
      {
        key: 'versusAutoVerdictTie',
        values: { score: '★ 5,0' },
        weightsLabel: null,
      }
    );
    // The score gap reads as points, never as đồng.
    const viCompare = (
      (await import('../../../../locales/vi.json')).default as {
        compare: Record<string, string>;
      }
    ).compare;
    assert.ok(!/ đ$/.test(viCompare.scoreDeltaBadge ?? ''));
    assert.equal(
      viCompare.mdRowTie,
      (viCompare.tie1v1Badge ?? '').replace(' 1v1', '')
    );

    console.log(
      '  ✅ [118/119] ProductValueCalculator, DealFinderWorkspace & VersusInteractiveScoreboard Bounds (#960) passed'
    );
  }

  // 119. WatchlistWorkspace, ProductOffersExplorer & ProductShareAuditButton Bounds (#965)
  {
    const { normalizeWatchlistItem, resolveWatchlistItemCurrentPrices } =
      await import('../../../components/watchlist/watchlist-store');
    const {
      computeMerchantTrustScore,
      computeOffersPriceSpreadAudit,
      isSafeExternalOfferUrl,
    } = await import('../../../components/leaderboard/ProductOffersExplorer');
    const { normalizeShareAuditFields } =
      await import('../../../components/leaderboard/ProductShareAuditButton');

    // 119a. normalizeWatchlistItem strips control chars & normalizes invalid addedAt; resolveWatchlistItemCurrentPrices bounds live/catalog prices
    const normItem = normalizeWatchlistItem({
      slug: '  iphone-16-pro\u0000\n ',
      name: '  iPhone 16 Pro\u0007 ',
      brand: '  Apple\t ',
      categoryPath: '/smartphones',
      thumbnail: null,
      priceWhenAdded: 25_000_000,
      targetPrice: 23_500_000,
      addedAt: 'not-a-valid-date',
    });
    assert.equal(normItem.slug, 'iphone-16-pro');
    assert.equal(normItem.name, 'iPhone 16 Pro');
    assert.equal(normItem.brand, 'Apple');
    assert.ok(
      Number.isFinite(Date.parse(normItem.addedAt)),
      'normalizeWatchlistItem must replace invalid addedAt strings with a valid ISO timestamp'
    );

    const resolvedPrices = resolveWatchlistItemCurrentPrices(
      { priceWhenAdded: 25_000_000 },
      { current_min_price: -100, current_max_price: 999_999_999_999 },
      { min_price: 24_000_000, max_price: 26_500_000 }
    );
    assert.equal(resolvedPrices.currentMin, 24_000_000);
    assert.equal(resolvedPrices.currentMax, 26_500_000);

    // 119b. ProductOffersExplorer helpers: computeMerchantTrustScore clamps to [0, 100], isSafeExternalOfferUrl blocks unsafe protocols, computeOffersPriceSpreadAudit bounds prices
    assert.equal(computeMerchantTrustScore(-25), 100);
    assert.equal(computeMerchantTrustScore(150), 0);
    assert.equal(computeMerchantTrustScore(Number.NaN), 100);
    assert.equal(computeMerchantTrustScore(18), 82);

    assert.equal(
      isSafeExternalOfferUrl('https://shopee.vn/product/123/456'),
      true
    );
    assert.equal(isSafeExternalOfferUrl('javascript:alert(1)'), false);
    assert.equal(isSafeExternalOfferUrl('data:text/html,<h1>hi</h1>'), false);
    assert.equal(isSafeExternalOfferUrl(''), false);

    const mockSpreadAudit = computeOffersPriceSpreadAudit([
      {
        id: 'o1',
        platform: 'shopee',
        title: 'Listing 1',
        price_current: 20_000_000,
        price_original: 22_000_000,
        url: 'https://shopee.vn/i.1.1',
        stock_status: 'in_stock',
        merchant: {
          id: 'm1',
          name: 'Shop 1',
          platform: 'shopee',
          is_official: true,
          risk_score: 10,
          dosafe_risk_score: 5,
          review_risk_score: 15,
        },
      },
      {
        id: 'o2',
        platform: 'lazada',
        title: 'Listing 2',
        price_current: 22_000_000,
        price_original: 22_000_000,
        url: 'https://lazada.vn/products/i2.html',
        stock_status: 'in_stock',
        merchant: {
          id: 'm2',
          name: 'Shop 2',
          platform: 'lazada',
          is_official: true,
          risk_score: 12,
          dosafe_risk_score: 8,
          review_risk_score: 16,
        },
      },
      {
        id: 'o3-corrupt',
        platform: 'tiki',
        title: 'Corrupt Price Listing',
        price_current: 999_999_999_999,
        price_original: null,
        url: 'https://tiki.vn/p3.html',
        stock_status: 'in_stock',
        merchant: {
          id: 'm3',
          name: 'Shop 3',
          platform: 'tiki',
          is_official: false,
          risk_score: 20,
          dosafe_risk_score: 20,
          review_risk_score: 20,
        },
      },
    ] as never);
    assert.ok(mockSpreadAudit);
    assert.equal(mockSpreadAudit.spreadVnd, 2_000_000);
    assert.equal(mockSpreadAudit.spreadPct, 10);
    assert.equal(mockSpreadAudit.platformCount, 2);

    // 119c. normalizeShareAuditFields keeps low 10-point expertScore10 unscaled (<= 0 unscored) and normalizes filename token
    const { expertScore10ToStars5 } =
      await import('../../../lib/rating-display');
    const shareNorm = normalizeShareAuditFields({
      modelKey: 'apple/iphone:18..pro',
      userScore5: 4.85,
      expertScore10: 0,
      authenticReviews: -5,
      minPriceVnd: 999_999_999_999,
      offerCount: 8.9,
    });
    assert.equal(shareNorm.safeUserScore5, 4.85);
    assert.equal(shareNorm.safeExpertScore10, null);
    assert.equal(shareNorm.safeAuthenticReviews, 0);
    assert.equal(shareNorm.safeMinPriceVnd, 0);
    assert.equal(shareNorm.safeOfferCount, 8);
    assert.equal(shareNorm.safeModelKeyToken, 'apple-iphone-18-pro');

    const shareNormLowTenPt = normalizeShareAuditFields({
      modelKey: '',
      userScore5: 9,
      expertScore10: 4.6,
      authenticReviews: 12,
      minPriceVnd: 28_990_000,
      offerCount: 5,
    });
    assert.equal(shareNormLowTenPt.safeUserScore5, 5);
    assert.equal(shareNormLowTenPt.safeExpertScore10, 4.6);
    assert.equal(
      expertScore10ToStars5(shareNormLowTenPt.safeExpertScore10),
      2.3
    );
    assert.equal(shareNormLowTenPt.safeMinPriceVnd, 28_990_000);
    assert.equal(shareNormLowTenPt.safeModelKeyToken, 'audit');

    console.log(
      '  ✅ [119/120] WatchlistWorkspace, ProductOffersExplorer & ProductShareAuditButton Bounds (#965) passed'
    );
  }

  // 120. Issue #976: cache-tags revalidation targets & cached entity/slug bounds
  {
    const {
      isSafeRevalidationPath,
      resolveRevalidationTargets,
      sanitizeCachedEntityId,
      sanitizeCachedProductSlug,
      sanitizeCachedCompareSlugsCsv,
    } = require('../index') as typeof import('../index');

    assert.equal(isSafeRevalidationPath('/smartphones/./iphone-16'), false);
    assert.equal(isSafeRevalidationPath('/.'), false);
    assert.equal(isSafeRevalidationPath('/smartphones/%2e%2e/admin'), false);
    assert.equal(isSafeRevalidationPath('/smartphones/%2fadmin'), false);
    assert.equal(
      isSafeRevalidationPath('/smartphones/iphone-16-pro-max'),
      true
    );

    assert.deepEqual(resolveRevalidationTargets(null as never), {
      tags: [],
      paths: [],
    });
    assert.deepEqual(
      resolveRevalidationTargets({
        tags: ['rate:..', 'rate:products'],
        slugs: ['..', '.bad', 'bad.', 'a..b', 'iphone-16'],
        categories: ['.', 'smartphones'],
        merchants: [':bad', 'bad:', '..', 'shopee:123'],
        paths: ['/smartphones/./x', '/smartphones/iphone-16'],
      }),
      {
        tags: [
          'rate:products',
          'rate:product:iphone-16',
          'rate:offers',
          'rate:price-history',
          'rate:reviews',
          'rate:deals',
          'rate:stats',
          'rate:category:smartphones',
          'rate:categories',
          'rate:merchant:shopee:123',
          'rate:merchants',
        ],
        paths: ['/smartphones/iphone-16'],
      }
    );

    assert.equal(sanitizeCachedEntityId('.'), '');
    assert.equal(sanitizeCachedEntityId('..'), '');
    assert.equal(sanitizeCachedProductSlug('..'), '');
    assert.equal(sanitizeCachedProductSlug('.iphone-16'), '');
    assert.equal(sanitizeCachedProductSlug('iphone-16.'), '');
    assert.equal(sanitizeCachedProductSlug('iphone..16'), '');
    assert.equal(sanitizeCachedProductSlug('iphone-16-pro'), 'iphone-16-pro');
    assert.equal(
      sanitizeCachedCompareSlugsCsv('..,iphone-16,.bad,galaxy-s24'),
      'iphone-16,galaxy-s24'
    );

    console.log(
      '  ✅ [120/120] Cache Tag Revalidation Targets & Cached Entity/Slug Bounds (#976) passed'
    );
  }

  console.log('🎉 Core Architecture suite passed: sections 117 to 120');
}

runPart11();
