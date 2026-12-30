import assert from 'node:assert/strict';
import {
  isMarkdownNegotiablePath,
  normalizeDirectMarkdownApiPath,
  renderComboCartMarkdown,
  renderDealsMarkdown,
  safeRateCanonicalUrl,
  sanitizeMarkdownCell,
} from '@/lib/markdown-view';
import { createHoleWatch } from './sparse-guard';
import type { CrossPlatformDealRadarResponse } from '@/server/rate/deals';
import type { ComboCartOrchestrationResult } from '@/server/rate/combo-cart';

const FIXED_OBSERVED_AT = '2026-12-14T12:00:00.000Z';
const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function assertCleanMarkdown(md: string, label: string): void {
  assert.ok(md.length > 0, `${label}: markdown must be non-empty`);
  assert.equal(
    EM_EN_DASH_RE.test(md),
    false,
    `${label}: must not contain em/en-dashes`
  );
  assert.equal(
    TEN_POINT_RE.test(md),
    false,
    `${label}: must not contain /10 or thang 10 ratings`
  );
  assert.equal(
    LONE_SURROGATE_RE.test(md),
    false,
    `${label}: must not contain lone UTF-16 surrogates`
  );
}

function testSanitizeMarkdownCellAndDirectPaths(): void {
  const escaped = sanitizeMarkdownCell(
    'Shop | [Evil](javascript:alert(1)) <script>\r\n\u2014\uD800',
    120
  );
  assert.equal(escaped.includes('\n'), false);
  assert.equal(escaped.includes('\r'), false);
  assert.equal(EM_EN_DASH_RE.test(escaped), false);
  assert.equal(LONE_SURROGATE_RE.test(escaped), false);
  assert.ok(escaped.includes('\\|'));
  assert.ok(escaped.includes('\\[Evil\\]'));
  assert.ok(escaped.includes('\\<script\\>'));

  assert.equal(normalizeDirectMarkdownApiPath('/combo-cart'), '/combo-cart');
  assert.equal(normalizeDirectMarkdownApiPath('/combo-cart/'), '/combo-cart');
  assert.equal(normalizeDirectMarkdownApiPath('/deals'), '/deals');
  assert.equal(normalizeDirectMarkdownApiPath('/watchlist'), null);
  assert.equal(normalizeDirectMarkdownApiPath('/combo-cart?items=a,b'), null);
  assert.equal(normalizeDirectMarkdownApiPath('/combo-cart/../login'), null);
  assert.equal(
    isMarkdownNegotiablePath('/combo-cart'),
    false,
    '/combo-cart must stay direct-API only and not rewrite HTML routes in proxy'
  );
  assert.equal(
    isMarkdownNegotiablePath('/watchlist'),
    false,
    '/watchlist must stay non-negotiable per robots.ts'
  );
  assert.equal(
    safeRateCanonicalUrl('/smartphones/phone_pro'),
    'https://rate.vn/smartphones/phone_pro',
    'safeRateCanonicalUrl must preserve underscores in canonical URLs'
  );
  assert.equal(
    safeRateCanonicalUrl('/smartphones/bad|pipe').includes('|'),
    false,
    'safeRateCanonicalUrl must strip pipe characters'
  );
}

function testRenderDealsMarkdownFullParity(): void {
  const radar: CrossPlatformDealRadarResponse = {
    generatedAt: FIXED_OBSERVED_AT,
    categoryFilter: 'smartphones',
    // Intentionally omit platformFilter to verify safe fallback to "all".
    totalClustersAnalyzed: 24,
    totalOffersAnalyzed: 96,
    totalMerchantsAnalyzed: 14,
    genuineDeals: [
      {
        id: 'deal-1',
        verdict: 'genuine_all_time_low',
        verdictBadgeVi: 'All-Time Floor',
        productSlug: 'apple-iphone-16-pro-max-256gb',
        productName: 'Apple [iPhone] | 16 Pro Max \u2014 256GB',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/apple-iphone-16-pro-max-256gb',
        imageUrl: null,
        platform: 'cellphones',
        merchantId: 'm-1',
        merchantName: 'CellphoneS | Official',
        isOfficialMall: true,
        merchantRiskScore: 6,
        offerUrl: 'https://cellphones.com.vn/iphone-16-pro-max.html',
        currency: 'VND',
        priceCurrent: 28_990_000,
        priceOriginal: 34_990_000,
        marketMedianPrice: 31_200_000,
        marketMinPrice: 28_990_000,
        marketMaxPrice: 33_500_000,
        savingsVsMedianVnd: 2_210_000,
        savingsVsMedianPct: 7.1,
        marketOfferCount: 6,
        claimedDiscountPct: 17,
        fakeMarkupPct: 0,
        jreviewsScore10: 9.2,
        ratingSource: 'expert',
        explanationVi: 'Below market median.',
      },
      {
        id: 'deal-pct',
        verdict: 'best_market_deal',
        verdictBadgeVi: 'Best Market Deal',
        productSlug: 'vietcombank-12m-term-deposit',
        productName: 'Vietcombank 12M Term Deposit',
        brand: 'Vietcombank',
        categorySlug: 'bank-savings',
        productHref: 'javascript:alert(1)',
        imageUrl: null,
        platform: 'vietcombank',
        merchantId: 'm-bank',
        merchantName: 'Vietcombank',
        isOfficialMall: true,
        merchantRiskScore: 2,
        offerUrl: 'https://vietcombank.com.vn',
        currency: 'PCT',
        priceCurrent: 5.4,
        priceOriginal: null,
        marketMedianPrice: 5.0,
        marketMinPrice: 4.7,
        marketMaxPrice: 5.4,
        savingsVsMedianVnd: 0,
        savingsVsMedianPct: 8.0,
        marketOfferCount: 4,
        claimedDiscountPct: 0,
        fakeMarkupPct: 0,
        jreviewsScore10: 8.4,
        ratingSource: 'expert',
        explanationVi: 'Competitive rate.',
      },
    ],
    fakeSaleTraps: [
      {
        id: 'trap-1',
        verdict: 'inflated_fake_sale',
        verdictBadgeVi: 'Fake Sale',
        productSlug: 'galaxy-s25-ultra-256gb',
        productName: 'Samsung Galaxy S25 Ultra <img src=x>',
        brand: 'Samsung',
        categorySlug: 'smartphones',
        productHref: '/smartphones/galaxy-s25-ultra-256gb',
        imageUrl: null,
        platform: 'shopee',
        merchantId: 'm-trap',
        merchantName: 'Inflated | Shop',
        isOfficialMall: false,
        merchantRiskScore: 45,
        offerUrl: 'https://shopee.vn/item/123',
        currency: 'VND',
        priceCurrent: 33_990_000,
        priceOriginal: 49_990_000,
        marketMedianPrice: 29_500_000,
        marketMinPrice: 28_000_000,
        marketMaxPrice: 33_990_000,
        savingsVsMedianVnd: -4_490_000,
        savingsVsMedianPct: 0,
        marketOfferCount: 5,
        claimedDiscountPct: 32,
        fakeMarkupPct: 15.2,
        jreviewsScore10: 9.0,
        explanationVi: 'Inflated original price.',
      },
    ],
    priceSpreadLeaders: [
      {
        id: 'spread-1',
        productSlug: 'apple-iphone-16-pro-max-256gb',
        productName: 'Apple iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/apple-iphone-16-pro-max-256gb',
        imageUrl: null,
        currency: 'VND',
        platformCount: 4,
        offerCount: 8,
        minPrice: 28_990_000,
        maxPrice: 34_490_000,
        medianPrice: 31_200_000,
        spreadVnd: 5_500_000,
        spreadPct: 19.0,
        cheapestPlatform: 'cellphones',
        cheapestMerchantName: 'CellphoneS Official',
        cheapestOfferUrl: 'https://cellphones.com.vn/iphone-16-pro-max.html',
        priciestPlatform: 'shopee',
        priciestMerchantName: 'HighMarkup Store',
        explanationVi: 'Large cross-platform spread.',
      },
    ],
  };

  const md = renderDealsMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    radar,
    userRatingsBySlug: {
      'apple-iphone-16-pro-max-256gb': 4.8,
    },
  });

  assertCleanMarkdown(md, 'renderDealsMarkdown full parity');
  assert.ok(md.includes('- Platform Filter: all'));
  assert.ok(md.includes('- Cross-Platform Price Spreads: 1'));
  assert.ok(
    md.includes(
      '| Product | Verdict | Platform | Seller | Current Price | Market Median | Savings | User Rating | Expert Rating |'
    ),
    'Genuine Deals table must put User Rating before Expert Rating'
  );
  const iphoneLine = md
    .split('\n')
    .find(
      (line) =>
        line.includes('apple-iphone-16-pro-max-256gb') &&
        line.includes('All-Time Floor')
    );
  assert.ok(
    iphoneLine,
    'Genuine Deals row for iPhone must include All-Time Floor verdict'
  );
  assert.ok(
    iphoneLine.indexOf('★ 4.8/5') < iphoneLine.indexOf('★ 4.6/5'),
    'User Rating (★ 4.8/5) must render strictly before Expert Rating (★ 4.6/5)'
  );
  assert.ok(
    iphoneLine.includes('CellphoneS \\| Official (Official)'),
    'Pipe characters inside merchantName must be escaped'
  );
  assert.equal(
    md.includes('javascript:alert(1)'),
    false,
    'Unsafe javascript: href must be neutralized to https://rate.vn/'
  );
  assert.ok(
    md.includes('5.4%'),
    'PCT currency deals must format as percentage rather than VND'
  );
  assert.ok(
    md.includes('## Fake Sale Traps Flagged') &&
      md.includes('claimed 32% off, +15% above median')
  );
  assert.ok(
    md.includes('## Cross-Platform Price Spread Leaders') &&
      md.includes('4 (8 offers)') &&
      md.includes('19%')
  );
  assert.ok(
    md.includes('https://api.rate.vn/v1/combo-cart') &&
      !md.includes('https://rate.vn/api/v1/rate/combo-cart') &&
      md.includes('/api/v1/rate/markdown?path=/combo-cart')
  );
}

function testRenderDealsMarkdownHostileAndSparseInputs(): void {
  const watch = createHoleWatch();
  const sparseDeals = new Array(500_000);
  sparseDeals[499_999] = {
    id: 'sparse-deal',
    verdict: 'best_market_deal',
    productSlug: 'sparse-phone',
    productName: 'Sparse Phone',
    categorySlug: 'smartphones',
    productHref: '/smartphones/sparse-phone',
    platform: 'tiki',
    merchantName: 'Tiki Trading',
    isOfficialMall: true,
    priceCurrent: Number.NaN,
    marketMedianPrice: Number.POSITIVE_INFINITY,
    savingsVsMedianPct: -0,
    jreviewsScore10: Number.NaN,
  };
  const trackedDeals = watch.track(sparseDeals);

  const md = renderDealsMarkdown({
    locale: 'vi',
    observedAt: FIXED_OBSERVED_AT,
    radar: {
      generatedAt: FIXED_OBSERVED_AT,
      categoryFilter: 'all',
      totalClustersAnalyzed: -0,
      totalOffersAnalyzed: Number.NaN,
      totalMerchantsAnalyzed: Number.POSITIVE_INFINITY,
      genuineDeals:
        trackedDeals as unknown as CrossPlatformDealRadarResponse['genuineDeals'],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    },
  });
  watch.assertNoHoleScan();
  assertCleanMarkdown(md, 'renderDealsMarkdown sparse/non-finite');
  assert.equal(md.includes('NaN'), false);
  assert.equal(md.includes('Infinity'), false);
}

function testRenderComboCartMarkdownGuideAndResult(): void {
  const guideMd = renderComboCartMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
  });
  assertCleanMarkdown(guideMd, 'renderComboCartMarkdown guide');
  assert.ok(guideMd.includes('# Rate - Multi-Platform Combo Cart Optimizer'));
  assert.ok(guideMd.includes('`items`'));
  assert.ok(
    guideMd.includes('JSON API: https://api.rate.vn/v1/combo-cart') &&
      guideMd.includes('https://api.rate.vn/v1/combo-cart?items=') &&
      !guideMd.includes('https://rate.vn/api/v1/rate/combo-cart')
  );
  assert.ok(guideMd.includes('/api/v1/rate/markdown?path=/combo-cart&items='));

  const result: Extract<ComboCartOrchestrationResult, { ok: true }> = {
    ok: true,
    masterUpdatedAtById: {},
    data: {
      query: {
        items: ['apple-iphone-16-128gb', 'apple-airpods-pro-2-usb-c'],
        officialOnly: true,
        minTrust: 85,
        maxStores: 2,
        shippingVnd: 30_000,
        locale: 'en',
      },
      items: [
        {
          requestedSlug: 'apple-iphone-16-128gb',
          resolvedSlug: 'apple-iphone-16-128gb',
          itemSlug: 'apple-iphone-16',
          masterProductId: '11111111-1111-4111-8111-000000000001',
          name: 'Apple iPhone 16 128GB',
          display_name: 'Apple iPhone 16 128GB',
          brand: 'Apple',
          categorySlug: 'smartphones',
          productHref: '/smartphones/apple-iphone-16-128gb',
          sizeRequired: true,
          retiredVariant: false,
          found: true,
          offerCount: 4,
          dealRadar: {
            verdict: 'genuine_deal',
            savingsPct: 6.2,
            fakeMarkupPct: 0,
            spreadPct: 12.5,
          },
        },
        {
          requestedSlug: 'apple-airpods-pro-2-usb-c',
          resolvedSlug: 'apple-airpods-pro-2-usb-c',
          itemSlug: 'apple-airpods-pro-2',
          masterProductId: '11111111-1111-4111-8111-000000000002',
          name: 'Apple AirPods Pro 2 USB-C',
          display_name: 'Apple AirPods Pro 2 USB-C',
          brand: 'Apple',
          categorySlug: 'earbuds',
          productHref: '/earbuds/bad|pipe-slug',
          sizeRequired: false,
          retiredVariant: false,
          found: true,
          offerCount: 3,
          dealRadar: {
            verdict: 'fake_sale_trap',
            savingsPct: 0,
            fakeMarkupPct: 24.5,
            spreadPct: 0,
          },
        },
        {
          requestedSlug: 'retired-phone-variant',
          resolvedSlug: null,
          itemSlug: 'retired-phone',
          masterProductId: null,
          name: 'Retired Phone',
          display_name: 'Retired Phone',
          brand: 'Brand',
          categorySlug: 'smartphones',
          productHref: '/smartphones/retired-phone',
          sizeRequired: true,
          retiredVariant: true,
          found: false,
          offerCount: 0,
          dealRadar: {
            verdict: 'none',
            savingsPct: 0,
            fakeMarkupPct: 0,
            spreadPct: 18.0,
          },
        },
      ],
      missingSlugs: [],
      uncoveredSlugs: [],
      savingsVsSingleStoreVnd: 570_000,
      savingsVsSingleStorePct: 2.1,
      cheapestPerItemSubtotalVnd: 26_500_000,
      singleStoreBest: {
        kind: 'single_store',
        distinctStoreCount: 1,
        itemsSubtotalVnd: 27_100_000,
        shippingVnd: 30_000,
        totalVnd: 27_130_000,
        allOfficial: true,
        avgTrustScore: 95,
        allocations: [
          {
            itemSlug: 'apple-iphone-16-128gb',
            itemName: 'Apple iPhone 16 128GB',
            display_name: 'Apple iPhone 16 128GB',
            offerId: 'o1',
            offerTitle: 'iPhone 16',
            offerUrl: 'https://cellphones.com.vn/iphone-16.html',
            platform: 'cellphones',
            storeKey: 'cellphones:m1',
            merchantId: 'm1',
            merchantName: 'CellphoneS | Official',
            isOfficial: true,
            riskScore: 5,
            trustScore: 95,
            priceVnd: 21_500_000,
          },
          {
            itemSlug: 'apple-airpods-pro-2-usb-c',
            itemName: 'Apple AirPods Pro 2 USB-C',
            display_name: 'Apple AirPods Pro 2 USB-C',
            offerId: 'o2',
            offerTitle: 'AirPods Pro 2',
            offerUrl: 'javascript:alert(1)',
            platform: 'cellphones',
            storeKey: 'cellphones:m1',
            merchantId: 'm1',
            merchantName: 'CellphoneS | Official',
            isOfficial: true,
            riskScore: 5,
            trustScore: 95,
            priceVnd: 5_600_000,
          },
        ],
        storeGroups: [
          {
            storeKey: 'cellphones:m1',
            merchantId: 'm1',
            merchantName: 'CellphoneS | Official',
            platform: 'cellphones',
            isOfficial: true,
            riskScore: 5,
            trustScore: 95,
            itemCount: 2,
            itemsSubtotalVnd: 27_100_000,
            shippingVnd: 30_000,
            storeTotalVnd: 27_130_000,
            items: [],
            trustBadge: {
              verifiedSafe: true,
              badgeCode: 'verified_safe',
              reasons: [
                'dosafe_low_risk',
                'review_risk_clean',
                'official_store',
                'combined_trust_high',
                'active_offers_present',
                'no_active_fake_discounts',
              ],
              failedReasons: [],
              signals: {
                dosafeRiskScore: 5,
                reviewRiskScore: 5,
                combinedTrustScore: 95,
                isOfficial: true,
                offerCount: 20,
                activeFakeDiscountCount: 0,
              },
              storeKey: 'cellphones:m1',
              merchantId: 'm1',
              merchantName: 'CellphoneS | Official',
              platform: 'cellphones',
              auditScope: 'merchant_wide',
              cartOfferCount: 2,
              cartFakeDiscountCount: 0,
            },
          },
        ],
      },
      multiStoreOptimal: {
        kind: 'multi_store',
        distinctStoreCount: 2,
        itemsSubtotalVnd: 26_500_000,
        shippingVnd: 60_000,
        totalVnd: 26_560_000,
        allOfficial: true,
        avgTrustScore: 94,
        allocations: [
          {
            itemSlug: 'apple-iphone-16-128gb',
            itemName: 'Apple iPhone 16 128GB',
            display_name: 'Apple iPhone 16 128GB',
            offerId: 'o1',
            offerTitle: 'iPhone 16',
            offerUrl: 'https://cellphones.com.vn/iphone-16.html',
            platform: 'cellphones',
            storeKey: 'cellphones:m1',
            merchantId: 'm1',
            merchantName: 'CellphoneS Official',
            isOfficial: true,
            riskScore: 5,
            trustScore: 95,
            priceVnd: 21_500_000,
          },
          {
            itemSlug: 'apple-airpods-pro-2-usb-c',
            itemName: 'Apple AirPods Pro 2 USB-C',
            display_name: 'Apple AirPods Pro 2 USB-C',
            offerId: 'o3',
            offerTitle: 'AirPods Pro 2',
            offerUrl: 'http://example.com/plaintext-offer',
            platform: 'shopdunk',
            storeKey: 'shopdunk:m2',
            merchantId: 'm2',
            merchantName: 'ShopDunk Official',
            isOfficial: true,
            riskScore: 7,
            trustScore: 93,
            priceVnd: 5_000_000,
          },
          {
            itemSlug: 'loopback-item',
            itemName: 'Loopback Test Item',
            display_name: 'Loopback Test Item',
            offerId: 'o4',
            offerTitle: 'Loopback',
            offerUrl: 'http://127.0.0.1/private-offer',
            platform: 'shopdunk',
            storeKey: 'shopdunk:m2',
            merchantId: 'm2',
            merchantName: 'ShopDunk Official',
            isOfficial: true,
            riskScore: 7,
            trustScore: 93,
            priceVnd: 1_000_000,
          },
        ],
        storeGroups: [],
      },
      merchantBadges: [
        {
          verifiedSafe: true,
          badgeCode: 'verified_safe',
          reasons: [
            'dosafe_low_risk',
            'review_risk_clean',
            'official_store',
            'combined_trust_high',
            'active_offers_present',
            'no_active_fake_discounts',
          ],
          failedReasons: [],
          signals: {
            dosafeRiskScore: 5,
            reviewRiskScore: 5,
            combinedTrustScore: 95,
            isOfficial: true,
            offerCount: 20,
            activeFakeDiscountCount: 0,
          },
          storeKey: 'cellphones:m1',
          merchantId: 'm1',
          merchantName: 'CellphoneS Official',
          platform: 'cellphones',
          auditScope: 'merchant_wide',
          cartOfferCount: 2,
          cartFakeDiscountCount: 0,
        },
        {
          verifiedSafe: false,
          badgeCode: null,
          reasons: [],
          failedReasons: ['active_fake_discounts_detected'],
          signals: {
            dosafeRiskScore: 45,
            reviewRiskScore: 30,
            combinedTrustScore: 55,
            isOfficial: false,
            offerCount: 10,
            activeFakeDiscountCount: 2,
          },
          storeKey: 'shopee:m3',
          merchantId: 'm3',
          merchantName: 'Risky Mall',
          platform: 'shopee',
          auditScope: 'cart_only_unverified',
          cartOfferCount: 1,
          cartFakeDiscountCount: 1,
        },
      ],
      diagnostics: {
        itemCount: 2,
        maxStores: 2,
        minTrust: 85,
        officialOnly: true,
        shippingVndPerOrder: 30_000,
        searchNodesVisited: 4,
        maxSearchNodes: 50_000,
        nodeCapReached: false,
        candidateCapPerItem: 14,
        candidateTrimmed: false,
        searchComplete: true,
        itemDiagnostics: [],
      },
    },
  };

  const md = renderComboCartMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    result,
  });
  assertCleanMarkdown(md, 'renderComboCartMarkdown result');
  assert.ok(md.includes('# Rate - Multi-Platform Combo Cart Plan'));
  assert.ok(
    md.includes('JSON API: https://api.rate.vn/v1/combo-cart') &&
      !md.includes('https://rate.vn/api/v1/rate/combo-cart')
  );
  assert.ok(md.includes('## Plan A - Single-Store Best'));
  assert.ok(md.includes('## Plan B - Multi-Store Optimal'));
  assert.ok(md.includes('## Merchant Trust Audits'));
  assert.ok(md.includes('Verified Safe'));
  assert.ok(md.includes('High Risk'));
  assert.ok(md.includes('Merchant-Wide'));
  assert.ok(md.includes('[Offer](https://cellphones.com.vn/iphone-16.html)'));
  assert.ok(
    md.includes('Genuine Deal (-6.2%)'),
    'dealRadar genuine_deal must format human-readably without escaped underscores'
  );
  assert.ok(md.includes('Fake Sale Trap (+24.5%)'));
  assert.ok(md.includes('Price Spread (+18%)'));
  assert.equal(md.includes('genuine\\_deal'), false);
  const iphoneAuditRow = md
    .split('\n')
    .find(
      (line) =>
        line.includes('apple-iphone-16-128gb') && line.includes('Genuine Deal')
    );
  assert.ok(
    iphoneAuditRow && iphoneAuditRow.includes('| Resolved |'),
    `Multi-variant resolved item must show Resolved status: ${iphoneAuditRow}`
  );
  const retiredAuditRow = md
    .split('\n')
    .find((line) => line.includes('Retired Phone'));
  assert.ok(
    retiredAuditRow && retiredAuditRow.includes('| Size Required |'),
    `Retired variant must show Size Required status: ${retiredAuditRow}`
  );
  assert.equal(
    md.includes('bad|pipe'),
    false,
    'Pipe in productHref must be stripped so Markdown tables never break'
  );
  assert.equal(
    md.includes('javascript:alert(1)'),
    false,
    'javascript: offer URL must be stripped'
  );
  assert.equal(
    md.includes('[Offer](http://'),
    false,
    'Plaintext http:// offer URL must be stripped (https:// only)'
  );
  assert.equal(
    md.includes('plaintext-offer'),
    false,
    'Plaintext offer path must be omitted when link is rejected'
  );
  assert.equal(
    md.includes('127.0.0.1'),
    false,
    'non-global IPv4 offer URL must be stripped'
  );

  // Clamping hostile out-of-range trust scores and tiny fractional claimedDiscountPct
  const clampedResult: Extract<ComboCartOrchestrationResult, { ok: true }> = {
    ...result,
    data: {
      ...result.data,
      query: { ...result.data.query, minTrust: 999 },
      singleStoreBest: result.data.singleStoreBest
        ? { ...result.data.singleStoreBest, avgTrustScore: -50 }
        : null,
    },
  };
  const clampedMd = renderComboCartMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    result: clampedResult,
  });
  assert.ok(clampedMd.includes('- Minimum Merchant Trust: 100/100'));
  assert.ok(clampedMd.includes('- Average Merchant Trust: 0/100'));

  const fractionalTrustMd = renderComboCartMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    result: {
      ...result,
      data: {
        ...result.data,
        query: { ...result.data.query, minTrust: 0.4 },
      },
    },
  });
  assert.ok(
    fractionalTrustMd.includes('- Minimum Merchant Trust: 0.4/100'),
    'Fractional positive minTrust must be preserved rather than rounded to 0/100'
  );

  const fractionalTrapMd = renderDealsMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    radar: {
      categoryFilter: 'all',
      platformFilter: 'all',
      generatedAt: FIXED_OBSERVED_AT,
      totalClustersAnalyzed: 1,
      totalOffersAnalyzed: 1,
      totalMerchantsAnalyzed: 1,
      genuineDeals: [],
      fakeSaleTraps: [
        {
          id: 'trap-frac',
          verdict: 'inflated_fake_sale',
          verdictBadgeVi: 'Fake Sale',
          productSlug: 'frac-item',
          productName: 'Fractional Trap Item',
          brand: 'Brand',
          categorySlug: 'smartphones',
          productHref: '/smartphones/frac|pipe',
          imageUrl: null,
          platform: 'shopee',
          merchantId: 'm-frac',
          merchantName: 'Seller',
          isOfficialMall: false,
          merchantRiskScore: 30,
          offerUrl: 'https://shopee.vn/item/frac',
          currency: 'VND',
          priceCurrent: 1_000_000,
          priceOriginal: 1_002_000,
          marketMedianPrice: 999_000,
          marketMinPrice: 999_000,
          marketMaxPrice: 1_000_000,
          savingsVsMedianVnd: -1_000,
          savingsVsMedianPct: 0,
          marketOfferCount: 2,
          claimedDiscountPct: 0.2,
          fakeMarkupPct: 0.1,
          jreviewsScore10: null,
          explanationVi: 'Minor markup.',
        },
      ],
      priceSpreadLeaders: [],
    },
  });
  assert.equal(fractionalTrapMd.includes('claimed 0% off'), false);
  assert.equal(fractionalTrapMd.includes('+0% above median'), false);
  assert.equal(fractionalTrapMd.includes('frac|pipe'), false);
}

testSanitizeMarkdownCellAndDirectPaths();
testRenderDealsMarkdownFullParity();
testRenderDealsMarkdownHostileAndSparseInputs();
testRenderComboCartMarkdownGuideAndResult();
console.warn('✅ markdown-deals-combo-parity.test.ts passed');
