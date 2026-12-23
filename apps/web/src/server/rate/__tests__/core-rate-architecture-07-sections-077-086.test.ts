import assert from 'node:assert/strict';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 77 to 86 of the former core-rate-architecture.test.ts, from "Issue #532: URL inspect matched merchant offer pairing, platform-scope" to "Offer cards use the merchant pages' baseline for unscored sellers (#68".
async function runPart07() {
  console.log('🧪 Rate Core Architecture suite: sections 77 to 86');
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

  // 77. Issue #532: URL inspect matched merchant offer pairing, platform-scoped shop lookup, Lazada SKU skip, and earbuds URL price floor
  {
    const rateApi532 =
      require('../../../lib/rate-api') as typeof import('../../../lib/rate-api');
    const extServer532 =
      require('../extension') as typeof import('../extension');

    // 77a. detectAccessoryOrJunk applies the 400k VND earbuds floor when category words were stripped from title but present in URL
    const earbudsGate532 = extServer532.detectAccessoryOrJunk({
      title: 'soundpeats air4',
      url: 'https://tiki.vn/tai-nghe-bluetooth-soundpeats-air4-p123.html',
      price: 800_000,
    });
    assert.equal(
      earbudsGate532.isAccessory,
      false,
      'detectAccessoryOrJunk must apply the 400k VND earbuds floor for tiki.vn/tai-nghe-bluetooth-soundpeats-air4-p123.html at 800k VND (#532)'
    );

    const origFetch532 = globalThis.fetch;
    const merchantLookupUrls532: string[] = [];
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;

        if (
          url.includes('/rest/v1/products') &&
          url.includes('platform_item_id=in.')
        ) {
          return new Response(JSON.stringify(null), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }

        if (url.includes('/rest/v1/merchants')) {
          merchantLookupUrls532.push(url);
          if (
            url.includes('platform_shop_id=in.') &&
            url.includes('platform=eq.shopee')
          ) {
            return new Response(
              JSON.stringify([
                {
                  id: 'merch-532-shop-a',
                  platform: 'shopee',
                  platform_shop_id: '88201679',
                  name: 'Shop A Flagship',
                  slug: 'shop-a-flagship',
                  is_official: true,
                  rating_star: 4.9,
                  follower_count: 500000,
                  location: 'Hà Nội',
                  risk_score: 4,
                  metadata: {},
                  updated_at: '2026-10-19T00:00:00Z',
                },
              ]),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }

        if (
          url.includes('/rest/v1/master_products') &&
          url.includes('slug=eq.apple-iphone-16-pro-max-256gb')
        ) {
          return new Response(
            JSON.stringify({
              id: 'mp-532-ip16pm',
              slug: 'apple-iphone-16-pro-max-256gb',
              name: 'Apple iPhone 16 Pro Max 256GB',
              brand: 'Apple',
              model: 'iPhone 16 Pro Max',
              model_key: 'apple-iphone-16-pro-max-256gb',
              category_id: 'cat-smartphones',
              min_price: 28990000,
              max_price: 31990000,
              merchant_count: 2,
              average_rating: 4.9,
              user_rating_weighted: 4.9,
              expert_rating: 4.9,
              total_reviews: 40,
              has_5g: true,
              colors: ['Black Titanium'],
              status: 'published',
              specifications: { category_slug: 'smartphones' },
              key_specs: {},
              metadata: {},
              thumbnail: null,
              images: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }

        if (
          url.includes('/rest/v1/v_products_with_merchant_trust') &&
          url.includes('cluster_id=eq.mp-532-ip16pm')
        ) {
          const parsedUrl = new URL(url);
          const offset = Number(parsedUrl.searchParams.get('offset') ?? 0);
          if (offset > 0) {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          // Cheapest offer is Shop B (28.99M), second offer is Shop A (29.99M)
          return new Response(
            JSON.stringify([
              {
                id: 'offer-532-shop-b',
                cluster_id: 'mp-532-ip16pm',
                merchant_id: 'merch-532-shop-b',
                platform: 'shopee',
                title: 'iPhone 16 Pro Max 256GB Shop B',
                price_current: 28990000,
                price_original: 29990000,
                stock: 5,
                rating_star: 4.7,
                rating_count: 10,
                url: 'https://shopee.vn/i.999999.111',
                merchant_name: 'Shop B Cheaper',
                merchant_is_official: false,
                merchant_location: 'TP.HCM',
                threat_risk_score: 25,
                dosafe_risk_score: 25,
                review_risk_score: 20,
                review_risk_breakdown: {},
              },
              {
                id: 'offer-532-shop-a',
                cluster_id: 'mp-532-ip16pm',
                merchant_id: 'merch-532-shop-a',
                platform: 'shopee',
                title: 'iPhone 16 Pro Max 256GB Shop A',
                price_current: 29990000,
                price_original: 34990000,
                stock: 10,
                rating_star: 4.9,
                rating_count: 80,
                url: 'https://shopee.vn/i.88201679.222',
                merchant_name: 'Shop A Flagship',
                merchant_is_official: true,
                merchant_location: 'Hà Nội',
                threat_risk_score: 4,
                dosafe_risk_score: 4,
                review_risk_score: 2,
                review_risk_breakdown: {},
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

      // 77b. Shopee URL with Vietnamese diacritics and Shop A's ID picks Shop A's offer (not Shop B's cheaper offer)
      const inspectedShopee532 = await rateApi532.inspectProductOrShopUrl(
        'https://shopee.vn/%C4%90i%E1%BB%87n-tho%E1%BA%A1i-Apple-iPhone-16-Pro-Max-256GB-i.88201679.777777777'
      );
      assert.equal(inspectedShopee532.matchedType, 'master_product');
      assert.equal(
        inspectedShopee532.merchantProfile?.id,
        'merch-532-shop-a',
        'merchantProfile must be Shop A (#532)'
      );
      assert.equal(
        inspectedShopee532.matchedOffer?.id,
        'offer-532-shop-a',
        'matchedOffer must be Shop A offer (offer-532-shop-a), not Shop B cheapest offer (#532)'
      );
      assert.equal(
        inspectedShopee532.matchedOffer?.price_current,
        29990000,
        'matchedOffer price must match Shop A offer (#532)'
      );
      assert.ok(
        merchantLookupUrls532.some(
          (u) =>
            u.includes('platform_shop_id=in.') &&
            u.includes('platform=eq.shopee')
        ),
        'Shop lookup must filter by platform=eq.shopee (#532)'
      );

      // 77c. Lazada product URL with -s<sku> skips shop lookup so SKU number never collides with another platform shop ID
      merchantLookupUrls532.length = 0;
      const inspectedLazada532 = await rateApi532.inspectProductOrShopUrl(
        'https://www.lazada.vn/products/apple-iphone-16-pro-max-256gb-i123456789-s88201679.html'
      );
      assert.equal(inspectedLazada532.matchedType, 'master_product');
      assert.ok(
        !merchantLookupUrls532.some((u) => u.includes('platform_shop_id=in.')),
        'Lazada product URL must skip platform_shop_id lookup because -s<sku> is a SKU ID (#532)'
      );
      assert.equal(
        inspectedLazada532.matchedOffer?.id,
        'offer-532-shop-b',
        'Lazada product URL without shop match must pick cheapest offer (#532)'
      );
    } finally {
      globalThis.fetch = origFetch532;
    }
  }

  console.log(
    '  ✅ [77/78] URL Inspect Merchant-Offer Pairing, Platform Shop Filter, Lazada SKU Skip & Earbuds URL Floor (#532) passed'
  );

  // 78. Issue #542: Normalize CompareWorkspace rating scales, positive spec fallbacks, and head-to-head zero guards
  {
    const domain542 =
      require('../../../lib/rate-domain') as typeof import('../../../lib/rate-domain');

    assert.equal(domain542.normalizeCompareFiveStarRating(4.8), 4.8);
    assert.equal(
      domain542.normalizeCompareFiveStarRating(9.2),
      4.6,
      '10-point Lab/User ratings must scale to 5-point scale (#542)'
    );
    assert.equal(domain542.normalizeCompareFiveStarRating(92), 4.6);
    assert.equal(domain542.normalizeCompareFiveStarRating(0), 0);
    assert.equal(domain542.normalizeCompareFiveStarRating(-5), 0);

    assert.equal(
      domain542.resolveCompareEffectiveUserRating({
        user_rating_weighted: 9.4,
        average_rating: 4.5,
      }),
      4.7,
      'resolveCompareEffectiveUserRating must normalize 10-point user_rating_weighted to 5-point scale (#542)'
    );
    assert.equal(
      domain542.resolveCompareEffectiveUserRating({
        user_rating_weighted: 0,
        average_rating: 9.0,
        total_reviews: 5,
      }),
      4.5,
      'resolveCompareEffectiveUserRating must fall back to normalized average_rating when user_rating_weighted is 0 (#542)'
    );
    assert.equal(
      domain542.resolveCompareExpertRating5({ expert_rating: 9.2 }),
      4.6,
      'resolveCompareExpertRating5 must normalize 10-point Lab scores to 5.0 scale (#542)'
    );
    assert.equal(
      domain542.resolveCompareExpertRating5({ expert_rating: 0 }),
      null
    );

    // Positive spec fallbacks when top-level or nested field is 0
    assert.equal(
      domain542.resolveCompareDisplaySizeInch({
        screen_size_inch: 0,
        specifications: { display: { size_inch: 0 } },
        key_specs: { screen: '6.3" LTPO OLED 120Hz' },
      }),
      6.3,
      'resolveCompareDisplaySizeInch must fall through 0 values to key_specs.screen (#542)'
    );
    // Two decimals parse whole, never as the digits after the point.
    for (const [screen, inch] of [
      ['6.78 inch AMOLED', 6.78],
      ['6.67" OLED', 6.67],
      ['6,9 inch', 6.9],
      ['Màn 13 inch', 13],
    ] as const) {
      assert.equal(
        domain542.resolveCompareDisplaySizeInch({
          screen_size_inch: 0,
          specifications: {},
          key_specs: { screen },
        }),
        inch,
        `key_specs.screen "${screen}" must parse as ${inch}"`
      );
    }
    assert.equal(
      domain542.resolveCompareRamGb({
        ram_gb: 0,
        specifications: { hardware: { ram_gb: 16 } },
        key_specs: { ram: '16GB LPDDR5X' },
      }),
      16,
      'resolveCompareRamGb must fall through ram_gb=0 to specifications.hardware.ram_gb (#542)'
    );
    assert.equal(
      domain542.resolveCompareStorageGb({
        storage_gb: 0,
        specifications: { hardware: { storage_gb: 0 } },
        key_specs: { storage: '1.5TB NVMe' },
      }),
      1536,
      'resolveCompareStorageGb must fall through 0 values and parse TB in key_specs.storage (#542)'
    );
    assert.equal(
      domain542.resolveCompareMemoryScore({
        ram_gb: 0,
        storage_gb: 0,
        specifications: {},
        key_specs: {},
      }),
      0,
      'resolveCompareMemoryScore must return 0 when no RAM or storage is present so headToHeadSummary excludes unspecd earbuds (#542)'
    );
    assert.equal(
      domain542.resolveCompareBatteryMah({
        battery_mah: 0,
        specifications: { battery: { capacity_mah: 0 } },
        key_specs: { battery: '5500 mAh, 80W' },
      }),
      5500,
      'resolveCompareBatteryMah must fall through 0 values to key_specs.battery (#542)'
    );

    const compareWsSrc = fs.readFileSync(
      path.join(webSrcRoot, 'components/compare/CompareWorkspace.tsx'),
      'utf8'
    );
    assert.ok(
      compareWsSrc.includes("from '@/lib/leaderboard-engine'") &&
        !compareWsSrc.includes("from '@/lib/rate-domain'"),
      'CompareWorkspace.tsx must import buildPopular1v1BattlesForCategory from @/lib/leaderboard-engine without pulling @/lib/rate-domain (#542, #4028)'
    );
    assert.ok(
      compareWsSrc.includes('resolveCompareExpertRating5') &&
        compareWsSrc.includes('resolveCompareMemoryScore') &&
        compareWsSrc.includes('resolveCompareBatteryMah'),
      'CompareWorkspace.tsx must use normalized rating and positive spec fallback helpers (#542)'
    );
  }

  console.log(
    '  ✅ [78/79] CompareWorkspace Rating Scale Normalization, Positive Spec Fallbacks & Zero Guards (#542) passed'
  );

  // =========================================================================
  // 79. Watchlist Target Price Presets, Live KPI Sync & PriceHistorySection Guards (#549)
  // =========================================================================
  {
    const wlStore549 =
      await import('../../../components/watchlist/watchlist-store');

    assert.equal(
      wlStore549.computeWatchlistTargetPrice(1_000_000, 5),
      950_000,
      'computeWatchlistTargetPrice must not round 1,000,000 VND -5% back up to 1,000,000 VND (#549)'
    );
    assert.equal(
      wlStore549.computeWatchlistTargetPrice(500_000, 5),
      480_000,
      'computeWatchlistTargetPrice must use 10k VND steps below 2M VND and stay strictly below basePrice (#549)'
    );
    assert.equal(
      wlStore549.computeWatchlistTargetPrice(100_000, 5),
      90_000,
      'computeWatchlistTargetPrice must subtract step when rounding would equal basePrice (#549)'
    );
    assert.equal(
      wlStore549.computeWatchlistTargetPrice(25_000_000, 5),
      23_800_000,
      'computeWatchlistTargetPrice must use 100k VND steps at or above 2M VND (#549)'
    );
    assert.equal(
      wlStore549.computeWatchlistTargetPrice(25_000_000, 10),
      22_500_000
    );
    assert.equal(
      wlStore549.computeWatchlistTargetPrice(0, 5),
      10_000_000,
      'computeWatchlistTargetPrice must fall back to 10,000,000 VND when basePrice is 0 (#549)'
    );

    assert.equal(
      wlStore549.sanitizeWatchlistTargetPrice(420_000, 500_000),
      420_000
    );
    assert.equal(
      wlStore549.sanitizeWatchlistTargetPrice(500, 500_000),
      wlStore549.MIN_WATCHLIST_TARGET_PRICE,
      'sanitizeWatchlistTargetPrice must clamp positive custom target prices to MIN_WATCHLIST_TARGET_PRICE (#549)'
    );
    assert.equal(
      wlStore549.sanitizeWatchlistTargetPrice(0, 1_000_000),
      950_000,
      'sanitizeWatchlistTargetPrice must fall back to computeWatchlistTargetPrice when customTarget <= 0 (#549)'
    );

    const wlWorkspaceSrc = fs.readFileSync(
      path.join(webSrcRoot, 'components/watchlist/WatchlistWorkspace.tsx'),
      'utf8'
    );
    assert.ok(
      wlWorkspaceSrc.includes('resolveCompareEffectiveUserRating(liveProd)') &&
        wlWorkspaceSrc.includes('computeWatchlistTargetPrice(minP, 5)') &&
        wlWorkspaceSrc.includes('currentMin > 0 && item.priceWhenAdded > 0'),
      'WatchlistWorkspace.tsx must use computeWatchlistTargetPrice, resolveCompareEffectiveUserRating, and zero-guarded diffFromAdded (#549)'
    );

    const priceHistorySrc = fs.readFileSync(
      path.join(webSrcRoot, 'components/price-history/PriceHistorySection.tsx'),
      'utf8'
    );
    assert.ok(
      priceHistorySrc.includes('price > MAX_VALID_VND_PRICE') &&
        priceHistorySrc.includes('pt.price_original <= MAX_VALID_VND_PRICE') &&
        priceHistorySrc.includes('if (allValues.length === 0)'),
      'PriceHistorySection.tsx must filter invalid timestamps/prices and bound price_original by MAX_VALID_VND_PRICE (#549)'
    );
  }

  console.log(
    '  ✅ [79/80] Watchlist Target Price Presets, Live KPI Sync & PriceHistorySection Guards (#549) passed'
  );

  // =========================================================================
  // 80. DeepInspectWorkspace, CategoryCatalogToolbar & gen-db-types Hardening (#554)
  // =========================================================================
  {
    const domain554 = await import('../../../lib/rate-domain');

    assert.equal(
      domain554.resolveCompareExpertRating10({ expert_rating: 4.5 }),
      9.0,
      'resolveCompareExpertRating10 must scale 5-star expert_rating (4.5) to 9.0/10 (#554)'
    );
    assert.equal(
      domain554.resolveCompareExpertRating10({ expert_rating: 9.2 }),
      9.2,
      'resolveCompareExpertRating10 must preserve 10-point expert_rating (9.2/10) (#554)'
    );
    assert.equal(
      domain554.resolveCompareExpertRating10({ expert_rating: 0 }),
      null,
      'resolveCompareExpertRating10 must return null when expert_rating <= 0 (#554)'
    );

    const deepInspectSrc = fs.readFileSync(
      path.join(webSrcRoot, 'components/inspect/DeepInspectWorkspace.tsx'),
      'utf8'
    );
    assert.ok(
      deepInspectSrc.includes('resolveInspectDiscountBadgeTone(discount)') &&
        deepInspectSrc.includes("badgeTone === 'warning'") &&
        deepInspectSrc.includes('o.merchant?.platform') &&
        deepInspectSrc.includes('priceHistory?.byOffer?.[o.id]') &&
        deepInspectSrc.includes('resolveCompareExpertRating10'),
      'DeepInspectWorkspace.tsx must handle suspicious_discount verdict, per-offer CSV verdict/platform fallbacks, and normalized ratings (#554)'
    );

    const catalogToolbarSrc = fs.readFileSync(
      path.join(
        webSrcRoot,
        'components/leaderboard/CategoryCatalogToolbar.tsx'
      ),
      'utf8'
    );
    assert.ok(
      catalogToolbarSrc.includes('resolveCompareEffectiveUserRating(p)') &&
        catalogToolbarSrc.includes('resolveCompareExpertRating10(p)'),
      'CategoryCatalogToolbar.tsx must normalize user and expert ratings across Markdown, CSV, and JSON exports (#554)'
    );

    const genDbTypesSrc = fs.readFileSync(
      path.join(repoRoot, 'scripts/gen-db-types.mjs'),
      'utf8'
    );
    assert.ok(
      genDbTypesSrc.includes('fetchTextWithTimeout') &&
        genDbTypesSrc.includes('keepAliveTimer') &&
        !genDbTypesSrc.includes('AbortSignal.timeout'),
      'scripts/gen-db-types.mjs must use ref-d fetchTextWithTimeout and keepAliveTimer instead of unref-d AbortSignal.timeout (#554)'
    );
  }

  console.log(
    '  ✅ [80/80] DeepInspectWorkspace, CategoryCatalogToolbar & gen-db-types Hardening (#554) passed'
  );

  // =========================================================================
  // 81. Competitor sabotage adds no dynamic review risk (#645)
  // =========================================================================
  {
    const { computeDynamicReviewRisk, evaluateReviewTrustAssessment } =
      await import('@/lib/rate-api');
    // The verdicts the importer stores (ai-review-analyzer.ts): 'fake' for
    // seeding, sabotage and bombing, 'suspicious' for coin spam.
    const importerVerdict = (category: string) =>
      ['seeding_fake', 'competitor_sabotage', 'review_bombing'].includes(
        category
      )
        ? 'fake'
        : category === 'low_value_coin_spam'
          ? 'suspicious'
          : 'authentic';
    const review645 = (
      flag_category: string | null,
      include_in_rating: boolean,
      verdict = importerVerdict(flag_category ?? '')
    ) => ({ flag_category, include_in_rating, verdict }) as never;

    const sabotaged = computeDynamicReviewRisk([
      review645('authentic', true),
      review645('authentic', true),
      review645('competitor_sabotage', false),
      review645('review_bombing', false),
    ]);
    assert.equal(
      sabotaged.reviewRiskScore,
      15,
      'a seller whose only flagged reviews are sabotage or review bombing stays at the baseline (#645, #671)'
    );
    assert.equal(sabotaged.breakdown.sabotage_or_bombing_count, 2);
    assert.equal(sabotaged.breakdown.suspicious_ratio_pct, 50);

    const seeded = computeDynamicReviewRisk([
      review645('authentic', true),
      review645('seeding_fake', false),
      review645('low_value_coin_spam', false),
      review645('competitor_sabotage', false),
    ]);
    assert.equal(
      seeded.reviewRiskScore,
      34,
      'baseline 15 + seeding min(45, 25% x 75); coin spam (#654) and sabotage (#645) add nothing'
    );

    // Coin-farming comments are excluded but, as in the importer, do not
    // penalise the seller (#654).
    const coinSpamOnly = computeDynamicReviewRisk([
      review645('authentic', true),
      review645('low_value_coin_spam', false),
      review645('low_value_coin_spam', false),
      review645('authentic', false),
    ]);
    assert.equal(coinSpamOnly.reviewRiskScore, 15);
    assert.equal(coinSpamOnly.breakdown.coin_spam_count, 3);
    assert.equal(coinSpamOnly.breakdown.suspicious_ratio_pct, 75);

    // A missing category still counts a 'fake' verdict as seeding.
    const uncategorised = computeDynamicReviewRisk([
      review645('authentic', true),
      review645(null, false, 'fake'),
    ]);
    assert.equal(uncategorised.reviewRiskScore, 53);
    assert.equal(uncategorised.breakdown.seeding_fake_count, 1);

    // Above the 15 baseline, the seeding contribution matches the importer's
    // (seedingRiskPenalty in @repo/shared-data) for every mix, and is capped
    // at 45 (#671).
    const { seedingRiskPenalty } = await import('@repo/shared-data');
    for (let total = 1; total <= 40; total++) {
      for (let seeding = 0; seeding <= total; seeding++) {
        const mix = [
          ...Array.from({ length: seeding }, () =>
            review645('seeding_fake', false)
          ),
          ...Array.from({ length: total - seeding }, () =>
            review645('authentic', true)
          ),
        ];
        assert.equal(
          computeDynamicReviewRisk(mix).reviewRiskScore,
          15 + seedingRiskPenalty(seeding, total),
          `${seeding}/${total} seeding`
        );
      }
    }
    const allSeeded = computeDynamicReviewRisk([
      review645('seeding_fake', false),
      review645('seeding_fake', false),
    ]);
    assert.equal(
      allSeeded.reviewRiskScore,
      60,
      '100% seeding is capped at baseline 15 + 45'
    );

    const pendingOnly = computeDynamicReviewRisk([
      review645('authentic', false, 'unanalyzed'),
    ]);
    assert.equal(pendingOnly.reviewRiskScore, 15);
    assert.equal(pendingOnly.breakdown.total_reviews, 0);

    // Same formula as the importer's evaluateMerchantRisk (#671).
    const rated = (
      flag_category: string,
      rating_star: number,
      comment: string
    ) =>
      ({
        flag_category,
        include_in_rating: flag_category === 'authentic',
        verdict: importerVerdict(flag_category),
        rating_star,
        comment,
      }) as never;
    const fiveGood = Array.from({ length: 5 }, () =>
      rated('authentic', 5, 'Máy chạy mượt, pin tốt')
    );
    // Seeding is capped at +45.
    assert.equal(
      computeDynamicReviewRisk(
        Array.from({ length: 4 }, () => rated('seeding_fake', 5, 'Tuyệt vời'))
      ).reviewRiskScore,
      60
    );
    // Genuine 1-2 star complaints at 20% or more add min(25, ratio x 45).
    const complaints = [
      ...fiveGood.slice(0, 3),
      rated('authentic', 1, 'Máy lỗi màn hình sau 2 ngày'),
      rated('authentic', 2, 'Pin tụt nhanh, nóng'),
    ];
    assert.equal(computeDynamicReviewRisk(complaints).reviewRiskScore, 33);
    // A star-only low rating counts at a quarter: 0.25 / 5 is under 20%.
    assert.equal(
      computeDynamicReviewRisk([
        ...fiveGood.slice(0, 4),
        rated('authentic', 1, ''),
      ]).reviewRiskScore,
      15
    );
    // Sabotage 1-star reviews are not complaints.
    assert.equal(
      computeDynamicReviewRisk([
        ...fiveGood.slice(0, 3),
        rated('competitor_sabotage', 1, 'Shop lừa đảo'),
        rated('review_bombing', 1, 'Tệ'),
      ]).reviewRiskScore,
      15
    );
    // A platform rating label ("Rất không hài lòng") is star-only too.
    assert.equal(
      computeDynamicReviewRisk([
        ...fiveGood.slice(0, 3),
        rated('authentic', 1, 'Rất không hài lòng'),
        rated('authentic', 1, 'Rất không hài lòng.'),
      ]).reviewRiskScore,
      15
    );
    // A low-star review left out of the rating is no complaint.
    assert.equal(
      computeDynamicReviewRisk([
        ...fiveGood.slice(0, 4),
        {
          ...(rated('authentic', 1, 'Máy lỗi') as object),
          include_in_rating: false,
        } as never,
      ]).reviewRiskScore,
      15
    );
    // Exactly 20% counts: 1 of 5 adds round(0.2 x 45) = 9.
    assert.equal(
      computeDynamicReviewRisk([
        ...fiveGood.slice(0, 4),
        rated('authentic', 2, 'Pin tụt nhanh'),
      ]).reviewRiskScore,
      24
    );
    // The star-only rule is copied from the importer; keep them identical.
    const literal = (file: string, name: string) => {
      const src = fs.readFileSync(path.join(repoRoot, file), 'utf8');
      const match = new RegExp(`const ${name} =\\s*(/.*?/i);`).exec(src);
      assert.ok(match, `${name} literal in ${file}`);
      return match[1];
    };
    assert.equal(
      literal('apps/web/src/lib/rate-api.ts', 'RATING_ONLY_LABEL_RE'),
      literal(
        'apps/importer/src/shopee/ai-review-analyzer.ts',
        'RATING_LABEL_RE'
      ),
      'web and importer star-only labels are identical (#671)'
    );
    // The merchant list reads the stars and text the complaint term needs.
    assert.ok(
      fs
        .readFileSync(
          path.join(repoRoot, 'apps/web/src/lib/rate-api.ts'),
          'utf8'
        )
        .includes("'id, product_id, rating_star, comment, review_flags("),
      'getMerchantsList selects rating_star and comment for review risk (#671)'
    );
    // Official store -15, free channels +10, 50k+ followers -5.
    assert.equal(
      computeDynamicReviewRisk(fiveGood, { isOfficial: true }).reviewRiskScore,
      0
    );
    assert.equal(
      computeDynamicReviewRisk(fiveGood, { platform: 'facebook' })
        .reviewRiskScore,
      25
    );
    assert.equal(
      computeDynamicReviewRisk(fiveGood, { followerCount: 50000 })
        .reviewRiskScore,
      10
    );

    // The trust model labels them by category too, not as fabricated.
    const axis = (flag_category: string) =>
      evaluateReviewTrustAssessment({
        rating_star: 1,
        comment: 'Shop lừa đảo, đừng mua, sang shop khác mua rẻ hơn',
        reviewer_type: 'user',
        upvotes: 0,
        downvotes: 0,
        report_count: 0,
        flag_category,
        verdict: importerVerdict(flag_category),
        include_in_rating: false,
        signals: null,
      } as never).authenticity;
    assert.equal(axis('competitor_sabotage'), 'sabotage');
    assert.equal(axis('review_bombing'), 'bombing');
    assert.equal(axis('seeding_fake'), 'fabricated');
  }

  console.log(
    '  ✅ [81/81] Competitor sabotage adds no dynamic review risk (#645) passed'
  );

  // =========================================================================
  // 82. Plain wording in Markdown/CSV/JSON exports (#661)
  // =========================================================================
  {
    const exportJargon = /audit|seeding|radar|kiểm định|kiểm toán|kèo thơm/i;
    for (const [locale, messages] of Object.entries({
      vi: viMessages,
      en: enMessages,
    })) {
      for (const ns of ['productDetail', 'deals', 'watchlist'] as const) {
        const entries = Object.entries(
          (messages as Record<string, Record<string, unknown>>)[ns] ?? {}
        );
        let checked = 0;
        for (const [key, value] of entries) {
          // Export content only; the export buttons are page labels.
          // shareAuditPriceSources is inserted into the Markdown summary.
          const isExport =
            /^md|Md|Csv|Json/.test(key) || key === 'shareAuditPriceSources';
          if (!isExport || /^(copy|copied|export)/.test(key)) continue;
          checked += 1;
          assert.ok(
            typeof value !== 'string' || !exportJargon.test(value),
            `${locale}.${ns}.${key} export text must use plain words (#661): ${String(value)}`
          );
        }
        assert.ok(checked > 0, `${locale}.${ns}: no export keys checked`);
      }
    }
    // Hardcoded export text in every component, comments left out (#673).
    const componentsDir = path.join(repoRoot, 'apps/web/src/components');
    const tsxFiles = (
      fs.readdirSync(componentsDir, {
        recursive: true,
      }) as string[]
    ).filter((f) => f.endsWith('.tsx'));
    assert.ok(tsxFiles.length >= 30, 'components were scanned');
    for (const file of tsxFiles) {
      const src = fs
        .readFileSync(path.join(componentsDir, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      assert.ok(
        !/Deal Radar|Radar Genuine|Radar Fake|Anomaly Radar|AI Seeding|AI-Audited|\bAudit\b/.test(
          src
        ),
        `components/${file} export text must use plain words (#661, #673)`
      );
    }
  }

  console.log('  ✅ [82/82] Plain wording in exports (#661) passed');

  // =========================================================================
  // 83. No jargon in any shopper-facing message (#673)
  // =========================================================================
  {
    // The developer docs keep their technical terms on purpose.
    const technicalNamespaces = new Set(['developers', 'openapi']);
    const jargon = /radar|kèo|audit|kiểm định|kiểm toán|seeding/i;
    const offenders: string[] = [];
    const walk = (node: unknown, key: string, locale: string) => {
      if (typeof node === 'string') {
        // {seeding} is a placeholder name, not shown text.
        if (jargon.test(node.replace(/\{\w+\}/g, '')))
          offenders.push(`${locale}.${key}`);
      } else if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node))
          walk(v, key ? `${key}.${k}` : k, locale);
      }
    };
    for (const [locale, messages] of Object.entries({
      vi: viMessages,
      en: enMessages,
    })) {
      for (const [ns, node] of Object.entries(messages)) {
        if (!technicalNamespaces.has(ns)) walk(node, ns, locale);
      }
    }
    assert.deepEqual(
      offenders,
      [],
      'shopper-facing messages must use plain words (#673)'
    );
  }

  console.log(
    '  ✅ [83/83] No jargon in shopper-facing messages (#673) passed'
  );

  // =========================================================================
  // 84. English labels are sentence case (#677)
  // =========================================================================
  {
    // Placeholders, names (brands, products, retailers, programs) and acronyms
    // keep their capitals; two or more other capitalised words in a row mean
    // Title Case.
    const names =
      /Rate\.vn|Rate Lab|Rate Cloud|Ask Rate AI|Google Analytics|DOS Chain|DOScan|DOS ID|DOSafe|JReviews|Markdown|OpenAPI|Next\.js|PostgreSQL|Supabase|Authorization: Bearer|TikTok Shop|Official Mall|Apple Watch|Galaxy Watch|Galaxy Buds|Galaxy Tab|Xiaomi Watch|Xiaomi Pad|Huawei Watch|AirPods Pro|Hoang Ha Mobile|Hoang Ha|Di Dong Viet|The Gioi Di Dong|Dien May Xanh|TopZone|GearVN|Nguyen Kim|ShopDunk|HACOM|Clickbuy|Viettel Store|Viettel Fiber|Viettel|Vietcombank|Techcombank|VietinBank|Telecom Sky|Telecom|Home|Pico|MediaMart|MemoryZone|An Phat Computer|An Phat|Phong Vu|Natural Titanium|Alex Nguyen|Wikimedia Commons|Vietnam|English|Dell UltraSharp|Dell|UltraGear|ProArt|Odyssey|Sony Alpha|Canon|Fujifilm|GoPro|Nhan Hoa|Viet Nam|Long Van|Shopee|Lazada|Tiki|Apple|iPhone|Pro|Max|Samsung|Bespoke|EcoBubble|Dual Cool|Bravia|Hisense|Daikin|Panasonic|Casper|Toshiba|Hitachi|Electrolux|Sharp|Coway|Philips|Dyson|Air Purifier|Smart TVs|Smart TV|Galaxy|Xiaomi|Google|Pixel|Huawei|Garmin|Sony|Bose|Sennheiser|MacBook|iPad|Rate\b|Bayesian \w+|Helpful|Report|[A-Z]{2,}\w*|\w+-[A-Z]\w*/g;
    const strip = (s: string) => s.replace(/\{[^}]+\}/g, '').replace(names, '');
    const titleCase =
      /\b[A-Z][a-z]+\b(\s+(&|and|of|to|for|in|the|a|on|with|by|or|from|vs|at)?\s*\b[A-Z][a-z]+\b)+/;
    const allowed = new Set<string>();
    const offenders: string[] = [];
    const walk = (node: unknown, key: string) => {
      if (typeof node === 'string') {
        if (!allowed.has(key) && titleCase.test(strip(node)))
          offenders.push(`${key}: ${node}`);
      } else if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node))
          walk(v, key ? `${key}.${k}` : k);
      }
    };
    for (const [ns, node] of Object.entries(enMessages)) {
      walk(node, ns);
    }
    assert.deepEqual(
      offenders,
      [],
      'English labels must be sentence case (#677)'
    );
  }

  console.log('  ✅ [84/84] English labels are sentence case (#677) passed');

  // =========================================================================
  // 85. Vietnamese labels are sentence case (#679)
  // =========================================================================
  {
    const U =
      'A-ZĐÂĂÊÔƠƯÁÀẢÃẠẤẦẨẪẬẮẰẲẴẶÉÈẺẼẸẾỀỂỄỆÍÌỈĨỊÓÒỎÕỌỐỒỔỖỘỚỜỞỠỢÚÙỦŨỤỨỪỬỮỰÝỲỶỸỴ';
    const L =
      'a-zđâăêôơưáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ';
    // Names keep their capitals: brands, products, retailers, programs,
    // places and people used in examples.
    const names =
      /Rate\.vn|Rate Lab|Rate Cloud|Ask Rate AI|Hỏi Rate AI|Google Analytics|Sentry|AccessTrade|DOS Chain|DOScan|DOS ID|DOSafe|JReviews|Markdown|TikTok Shop|Official Mall|Apple Watch|Galaxy Watch|Galaxy Buds|Galaxy Tab|Xiaomi Watch|Xiaomi Pad|Huawei Watch|AirPods Pro|OpenAPI|Next\.js|PostgreSQL|Supabase|Authorization: Bearer|Hoàng Hà|Di Động Việt|Thế Giới Di Động|Điện Máy Xanh|TopZone|GearVN|Nguyễn Kim|ShopDunk|HACOM|Clickbuy|Viettel Store|Viettel Fiber|Viettel|Vietcombank|Techcombank|VietinBank|Telecom Sky|Telecom|Home|Pico|MediaMart|MemoryZone|An Phát Computer|An Phát|Phong Vũ|Việt Nam|tiếng Việt|Tiếng Việt|tiếng Anh|Tiếng Anh|Dell UltraSharp|Dell|UltraGear|ProArt|Odyssey|Sony Alpha|Canon|Fujifilm|GoPro|Cloud|Nhân Hòa|Long Vân|Wikimedia Commons|Bộ TT&TT|Bộ Công Thương|Bộ Y tế|Cục An toàn thực phẩm|Cục Quản lý Dược|Cục Viễn thông|Cục ATTP|Minh Quân|Hà Nội|Nguyễn Văn A|Pro Max|Pro|Titan Tự Nhiên|AI Review Analyzer|Rate Trust Score|Bayesian|GSMArena|PhoneArena|GitHub|Wi-Fi|Internet|Bluetooth|Hi-Res|Qi|MagSafe|Hz|Bayes|Rate Lab|API Playground|Kiểm tra link|Liên hệ|Hữu ích|Báo cáo|Shopee|Lazada|Tiki|Apple|iPhone|Samsung|Bespoke|EcoBubble|Dual Cool|Bravia|Hisense|Daikin|Panasonic|Casper|Toshiba|Hitachi|Electrolux|Sharp|Coway|Philips|Dyson|Air Purifier|Smart TV|Galaxy|Xiaomi|Google|Pixel|Sony|Bose|Sennheiser|MacBook|iPad|Rate\b|[A-ZĐ]{2,}\w*/g;
    const strip = (s: string) =>
      s
        .normalize('NFC')
        .replace(/\{[^}]+\}/g, '')
        .replace(names, ' ');
    // Vietnamese Title Case often capitalises each compound word ("Màn hình &
    // Hiển thị"), so a capital after a lowercase word or "&" counts too.
    const titleCase = new RegExp(
      `(?:[${L}]|&)\\s+[${U}][${L}]+|(^|[\\s(])[${U}][${L}]+\\s+[${U}][${L}]+`,
      'u'
    );
    const offenders: string[] = [];
    const walk = (node: unknown, key: string) => {
      if (typeof node === 'string') {
        if (titleCase.test(strip(node))) offenders.push(`${key}: ${node}`);
      } else if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node))
          walk(v, key ? `${key}.${k}` : k);
      }
    };
    // analyzerCopy rebuilds the analyzer's stored text, so it stays as stored.
    for (const [ns, node] of Object.entries(viMessages)) {
      if (ns !== 'analyzerCopy') walk(node, ns);
    }
    assert.deepEqual(
      offenders,
      [],
      'Vietnamese labels must be sentence case (#679)'
    );
  }

  console.log('  ✅ [85/85] Vietnamese labels are sentence case (#679) passed');

  // =========================================================================
  // 86. Offer cards use the merchant pages' baseline for unscored sellers (#685)
  // =========================================================================
  {
    const {
      baselineReviewRisk,
      computeDynamicReviewRisk,
      mapTrustViewRowToMerchantOffer,
      mapOfferRowToMerchantOffer,
    } = await import('@/lib/rate-api');
    const sellers = [
      {},
      { isOfficial: true },
      { platform: 'facebook' },
      { platform: 'website', followerCount: 60000 },
      { isOfficial: true, followerCount: 60000 },
    ];
    // With no review signal the merchant pages show exactly the baseline.
    for (const s of sellers) {
      assert.equal(
        computeDynamicReviewRisk([], s).reviewRiskScore,
        baselineReviewRisk(s),
        JSON.stringify(s)
      );
    }
    assert.deepEqual(
      sellers.map((s) => baselineReviewRisk(s)),
      [15, 0, 25, 20, 0]
    );

    const viewRow = (extra: Record<string, unknown>) =>
      mapTrustViewRowToMerchantOffer({
        id: 'o',
        merchant_id: 'm',
        platform: 'shopee',
        title: 't',
        price_current: 1_000_000,
        url: 'https://shopee.vn/p',
        review_risk_score: 0,
        ...extra,
      } as never).merchant.review_risk_score;
    // The view reads 0 for a never-scored seller: baseline instead.
    assert.equal(viewRow({}), 15);
    assert.equal(viewRow({ merchant_is_official: true }), 0);
    // A persisted score or breakdown is kept, even a scored 0.
    assert.equal(viewRow({ review_risk_score: 42 }), 42);
    assert.equal(viewRow({ review_risk_breakdown: { total_reviews: 3 } }), 0);

    const rawRow = (merchants: Record<string, unknown>) =>
      mapOfferRowToMerchantOffer({
        id: 'o',
        platform: 'lazada',
        title: 't',
        price_current: 1_000_000,
        url: 'https://www.lazada.vn/p',
        merchants: { id: 'm', name: 'Shop', platform: 'lazada', ...merchants },
      } as never).merchant.review_risk_score;
    // Follower counts fetched for unscored sellers apply the -5; a scored
    // seller keeps its stored score.
    const viewWithFollowers = (extra: Record<string, unknown>, n: number) =>
      mapTrustViewRowToMerchantOffer(
        {
          id: 'o',
          merchant_id: 'm',
          platform: 'shopee',
          title: 't',
          price_current: 1_000_000,
          url: 'https://shopee.vn/p',
          review_risk_score: 0,
          ...extra,
        } as never,
        n
      ).merchant.review_risk_score;
    assert.equal(viewWithFollowers({}, 60000), 10);
    assert.equal(viewWithFollowers({ review_risk_score: 42 }, 60000), 42);
    assert.equal(rawRow({}), 15);
    // A never-scored 0 / {} from the columns still takes the baseline.
    assert.equal(
      rawRow({ review_risk_score: 0, review_risk_breakdown: {} }),
      15
    );
    assert.equal(rawRow({ follower_count: 80000 }), 10);
    assert.equal(rawRow({ metadata: { review_risk_score: 33 } }), 33);
  }

  console.log(
    '  ✅ [86/86] Offer cards use the baseline for unscored sellers (#685) passed'
  );

  console.log('🎉 Core Architecture suite passed: sections 77 to 86');
}

runPart07();
