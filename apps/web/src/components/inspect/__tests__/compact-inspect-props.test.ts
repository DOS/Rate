import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '@/lib/client-messages';
import {
  evaluateOmnibusPriceAudit,
  resolveOmnibusReferenceAnchorMs,
} from '@/lib/omnibus-price-audit';
import {
  parseEcommerceUrlOrQuery,
  type MasterProduct,
  type MasterProductPriceHistorySummary,
  type MerchantOffer,
  type UrlInspectionResult,
} from '@/lib/rate-domain';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  productImageUrl,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
} from '@/lib/rate-domain-shell';
import { extractMerchantLogoUrl } from '@/lib/merchant-logo';
import { isRecordAutomatedBenchmarkOnly } from '@/lib/expert-citations';
import {
  compactInspectMasterProduct,
  compactInspectMerchantProfile,
  compactInspectOffer,
  compactInspectPriceHistory,
  compactInspectRadarSignal,
  compactInspectReviewSummary,
  compactInspectionForClient,
} from '../compact-inspect-props';
import {
  INSPECT_SERVER_ONLY_KEYS,
  pickInspectClientMessages,
} from '../InspectMessages';
import { mergeInspectMessages } from '../InspectMessagesProvider';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

function buildRealisticInspection(): UrlInspectionResult {
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
  const points = Array.from({ length: 118 }, (_, i) => {
    const dayOffset = Math.floor(i / 2);
    const offerIdx = i % 2;
    const isLive = i === 117;
    return {
      id: `pt-uuid-${i}-0000-0000-0000-000000000000`,
      product_id: offerIdx === 0 ? 'offer-1' : 'offer-2',
      merchant_name:
        offerIdx === 0 ? 'Apple Flagship Store VN' : 'TopZone Official',
      platform: offerIdx === 0 ? 'shopee' : 'topzone',
      price:
        offerIdx === 0 ? 29_990_000 + (dayOffset % 5) * 200_000 : 30_490_000,
      price_original: 34_990_000,
      currency: 'VND',
      is_official: true,
      recorded_at: new Date(nowMs - dayOffset * 86_400_000).toISOString(),
      source: isLive ? 'live_listing' : 'crawler',
    };
  });

  const offer1: MerchantOffer = {
    id: 'offer-1',
    platform: 'shopee',
    title: 'iPhone 16 Pro Max 256GB VN/A',
    price_current: 29_990_000,
    price_original: 34_990_000,
    currency: 'VND',
    stock: 25,
    rating_star: 4.9,
    rating_count: 142,
    url: 'https://shopee.vn/item-i.1.1',
    availability: 'in_stock',
    observed_at: new Date(nowMs).toISOString(),
    merchant: {
      id: 'merchant-1',
      name: 'Apple Flagship Store VN',
      platform: 'shopee',
      platform_shop_id: 'shop-888',
      is_official: true,
      rating_star: 4.9,
      follower_count: 500_000,
      location: 'Ho Chi Minh City',
      risk_score: 6,
      dosafe_risk_score: 6,
      dosafe_risk_known: true,
      review_risk_score: 9,
      review_risk_breakdown: {
        total_reviews: 420,
        authentic_reviews: 390,
        suspicious_reviews: 20,
        fake_reviews: 10,
        extra_debug_blob: 'x'.repeat(2048),
      },
      metadata: {
        logo_url: 'https://cdn.example.com/apple-logo.png',
        unused_crawler_dump: 'y'.repeat(1024),
      },
    },
  } as unknown as MerchantOffer;

  const offer2: MerchantOffer = {
    id: 'offer-2',
    platform: 'topzone',
    title: 'iPhone 16 Pro Max 256GB Bait',
    price_current: 990_000,
    price_original: 34_990_000,
    currency: 'VND',
    url: 'https://topzone.vn/item-2',
    availability: 'in_stock',
    implausiblyLow: true,
    merchant: {
      id: 'merchant-2',
      name: 'Unknown Seller',
      platform: 'topzone',
      is_official: false,
      dosafe_risk_score: 0,
      dosafe_risk_known: false,
      review_risk_score: 0,
      review_risk_breakdown: {
        total_reviews: 0,
        extra_debug_blob: 'z'.repeat(1024),
      },
    },
  } as unknown as MerchantOffer;

  const masterProduct: MasterProduct = {
    id: 'prod-4626',
    slug: 'iphone-16-pro-max-256gb',
    name: 'iPhone 16 Pro Max 256GB',
    brand: 'Apple',
    model: 'iPhone 16 Pro Max',
    model_key: 'apple-iphone-16-pro-max-256gb',
    entity_type: 'product',
    category_id: 'cat-smartphones',
    min_price: 29_990_000,
    max_price: 33_990_000,
    merchant_count: 5,
    total_reviews: 250,
    authentic_review_count: 228,
    rating_score: 4.8,
    average_rating: 4.8,
    user_rating_weighted: 4.8,
    expert_rating: 9.2,
    expert_score_origin: 'automated_benchmark',
    expert_criteria_scores: { display: 9.5, camera: 9.4, battery: 9.0 },
    has_5g: true,
    images: [
      'https://cdn.example.com/img1.jpg',
      'https://cdn.example.com/img2.jpg',
    ],
    colors: ['Natural Titanium', 'Black Titanium'],
    description: 'Long server-only product description '.repeat(60),
    key_specs: {
      chip: 'Apple A18 Pro',
      ram: '8GB',
      storage: '256GB',
      battery: '4685 mAh',
      unused_extra: 'should-be-stripped',
    },
    specifications: {
      category_slug: 'smartphones',
      hardware: {
        chipset: 'Apple A18 Pro',
        ram_gb: 8,
        storage_gb: 256,
        gpu: '6-core GPU',
      },
      battery: {
        capacity_mah: 4685,
        charging: '25W MagSafe',
      },
      display: {
        size: '6.9 inch',
        panel: 'LTPO Super Retina XDR OLED',
      },
      camera: {
        main: '48MP f/1.78',
      },
    },
    metadata: {
      category_slug: 'smartphones',
      currency: 'VND',
      crawler_payload: 'm'.repeat(1024),
    },
  } as unknown as MasterProduct;

  const priceHistory: MasterProductPriceHistorySummary = {
    points: points as unknown as MasterProductPriceHistorySummary['points'],
    byOffer: {
      'offer-1': {
        product_id: 'offer-1',
        merchant_name: 'Apple Flagship Store VN',
        platform: 'shopee',
        currency: 'VND',
        price_current: 29_990_000,
        price_original: 34_990_000,
        claimed_discount_pct: 14.3,
        real_discount_vs_median_pct: 4.5,
        historical_min_price: 29_990_000,
        historical_max_price: 34_990_000,
        historical_median_price: 31_400_000,
        observation_count: 59,
        verdict: 'real_discount',
        explanation:
          'Verbose server explanation that should be stripped from byOffer',
        badge_label: 'Real Deal',
      } as unknown as MasterProductPriceHistorySummary['byOffer'][string],
    },
    lowestEverPrice: 29_990_000,
    lowestEverDate: '2026-12-20T12:00:00.000Z',
    lowestEverMerchant: 'Apple Flagship Store VN',
    highestEverPrice: 34_990_000,
    currentMinPrice: 29_990_000,
    fakeDiscountCount: 0,
    genuineDealCount: 1,
  };

  return {
    query: 'https://shopee.vn/item-i.1.1',
    matchedType: 'product_listing',
    parsedUrl: parseEcommerceUrlOrQuery('https://shopee.vn/item-i.1.1'),
    masterProduct,
    matchedOffer: offer1,
    allOffers: [offer1, offer2],
    discountAnalysis: {
      product_id: 'offer-1',
      merchant_name: 'Apple Flagship Store VN',
      platform: 'shopee',
      currency: 'VND',
      price_current: 29_990_000,
      price_original: 34_990_000,
      claimed_discount_pct: 14.3,
      real_discount_vs_median_pct: 4.5,
      historical_min_price: 29_990_000,
      historical_max_price: 34_990_000,
      historical_median_price: 31_400_000,
      observation_count: 59,
      verdict: 'real_discount',
      explanation: 'Price is 4.5% below the 30-day median.',
      badge_label: 'Real Deal',
    } as unknown as UrlInspectionResult['discountAnalysis'],
    priceHistory,
    reviewSummary: {
      total_analyzed: 250,
      authentic_pct: 91.2,
      suspicious_pct: 5.6,
      fake_pct: 3.2,
      ai_summary: 'Most reviews are verified buyers.',
      recentReviewsSample: Array.from({ length: 6 }, (_, i) => ({
        id: `rev-${i}`,
        comment: 'Sample review body '.repeat(30),
      })),
    } as unknown as UrlInspectionResult['reviewSummary'],
    merchantProfile: {
      id: 'merchant-1',
      name: 'Apple Flagship Store VN',
      platform: 'shopee',
      platform_shop_id: 'shop-888',
      is_official: true,
      trust_score: 94,
      risk_score: 6,
      dosafe_risk_score: 6,
      dosafe_risk_known: true,
      review_risk_score: 9,
      review_risk_breakdown: {
        total_reviews: 420,
        authentic_reviews: 390,
        extra_blob: 'b'.repeat(1024),
      },
      location: 'Ho Chi Minh City',
      follower_count: 500_000,
      metadata: {
        logo_url: 'https://cdn.example.com/apple-logo.png',
        extra_meta: 'e'.repeat(1024),
      },
    } as unknown as UrlInspectionResult['merchantProfile'],
    suggestions: [masterProduct],
    radarSignal: {
      verdict: 'genuine_deal',
      currency: 'VND',
      savingsPct: 4.5,
      fakeMarkupPct: 0,
      spreadPct: 12.1,
      genuineDeal: {
        verdict: 'genuine_all_time_low',
        merchantName: 'Apple Flagship Store VN',
        platform: 'shopee',
        currency: 'VND',
        priceCurrent: 29_990_000,
        savingsVsMedianPct: 4.5,
        productName: 'Should be stripped',
        offerUrl: 'https://shopee.vn/item-i.1.1',
      },
      fakeSaleTrap: {
        platform: 'lazada',
        fakeMarkupPct: 18.5,
        merchantName: 'Should be stripped',
      },
      priceSpread: {
        currency: 'VND',
        spreadVnd: 4_000_000,
        spreadPct: 12.1,
        cheapestPlatform: 'shopee',
        priciestPlatform: 'fptshop',
        cheapestMerchant: 'Should be stripped',
      },
    } as unknown as UrlInspectionResult['radarSignal'],
    canonicalHrefs: {
      'prod-4626': '/smartphones/iphone-16-pro-max-256gb',
    },
  };
}

describe('compact-inspect-props (DOS/Rate#4626)', () => {
  test('returns null for null/undefined/primitive inputs', () => {
    assert.equal(compactInspectionForClient(null), null);
    assert.equal(compactInspectionForClient(undefined), null);
    assert.equal(
      compactInspectionForClient('bad' as unknown as UrlInspectionResult),
      null
    );
  });

  test('strips raw DB bloat from priceHistory.points while keeping EU Omnibus audit identical', () => {
    const raw = buildRealisticInspection();
    const compacted = compactInspectionForClient(raw, 'vi');
    assert.ok(compacted && compacted.priceHistory && raw.priceHistory);

    // All 118 points preserved (including live_listing with source flag)
    assert.equal(compacted.priceHistory.points.length, 118);
    const firstPt = compacted.priceHistory.points[0] as unknown as Record<
      string,
      unknown
    >;
    assert.deepEqual(Object.keys(firstPt).sort(), [
      'price',
      'product_id',
      'recorded_at',
    ]);
    assert.equal('id' in firstPt, false);
    assert.equal('merchant_name' in firstPt, false);
    assert.equal('platform' in firstPt, false);
    assert.equal('currency' in firstPt, false);
    assert.equal('source' in firstPt, false);
    assert.equal('is_official' in firstPt, false);

    const lastPt = compacted.priceHistory.points[117] as unknown as Record<
      string,
      unknown
    >;
    assert.equal(lastPt.source, 'live_listing');

    // byOffer keeps discountVerdictCopy fields and strips explanation/badge_label
    const compactByOffer = compacted.priceHistory.byOffer[
      'offer-1'
    ] as unknown as Record<string, unknown>;
    assert.equal(compactByOffer.verdict, 'real_discount');
    assert.equal(compactByOffer.historical_median_price, 31_400_000);
    assert.equal('explanation' in compactByOffer, false);
    assert.equal('badge_label' in compactByOffer, false);

    // EU Omnibus anchor and audit must match 100% between raw and compacted
    const rawAnchor = resolveOmnibusReferenceAnchorMs({
      points: raw.priceHistory.points,
      referenceOffers: raw.allOffers,
      currency: 'VND',
    });
    const compactAnchor = resolveOmnibusReferenceAnchorMs({
      points: compacted.priceHistory.points,
      referenceOffers: compacted.allOffers,
      currency: 'VND',
    });
    assert.equal(compactAnchor, rawAnchor);

    const rawAudit = evaluateOmnibusPriceAudit({
      points: raw.priceHistory.points,
      currentPriceVnd: 29_990_000,
      claimedOriginalPriceVnd: 34_990_000,
      currentInStockPriceVnd: 29_990_000,
      mode: 'market',
      referenceOffers: raw.allOffers,
      referenceTimestampMs: rawAnchor,
      currency: 'VND',
    });
    const compactAudit = evaluateOmnibusPriceAudit({
      points: compacted.priceHistory.points,
      currentPriceVnd: 29_990_000,
      claimedOriginalPriceVnd: 34_990_000,
      currentInStockPriceVnd: 29_990_000,
      mode: 'market',
      referenceOffers: compacted.allOffers,
      referenceTimestampMs: compactAnchor,
      currency: 'VND',
    });
    assert.deepEqual(compactAudit, rawAudit);
  });

  test('preserves live_listing points when a product has no crawled history yet', () => {
    const raw = buildRealisticInspection();
    const liveOnlyHistory: MasterProductPriceHistorySummary = {
      ...raw.priceHistory!,
      points: [
        {
          id: 'live-1',
          product_id: 'offer-1',
          merchant_name: 'Apple Flagship Store VN',
          platform: 'shopee',
          price: 29_990_000,
          price_original: 34_990_000,
          currency: 'VND',
          is_official: true,
          recorded_at: '2026-12-20T12:00:00.000Z',
          source: 'live_listing',
        } as unknown as MasterProductPriceHistorySummary['points'][number],
      ],
    };
    const compacted = compactInspectPriceHistory(liveOnlyHistory);
    assert.ok(compacted);
    assert.equal(compacted.points.length, 1);
    assert.equal(
      (compacted.points[0] as unknown as Record<string, unknown>).source,
      'live_listing'
    );

    const rawAudit = evaluateOmnibusPriceAudit({
      points: liveOnlyHistory.points,
      currentPriceVnd: 29_990_000,
      claimedOriginalPriceVnd: 34_990_000,
      currentInStockPriceVnd: 29_990_000,
      mode: 'market',
      referenceOffers: raw.allOffers,
      currency: 'VND',
    });
    const compactAudit = evaluateOmnibusPriceAudit({
      points: compacted.points,
      currentPriceVnd: 29_990_000,
      claimedOriginalPriceVnd: 34_990_000,
      currentInStockPriceVnd: 29_990_000,
      mode: 'market',
      referenceOffers: raw.allOffers,
      currency: 'VND',
    });
    assert.equal(compactAudit.windowStatus, 'insufficient_history');
    assert.deepEqual(compactAudit, rawAudit);
  });

  test('compacts allOffers, matchedOffer, and merchantProfile while preserving logo, risk parity, and bait flags', () => {
    const raw = buildRealisticInspection();
    const compacted = compactInspectionForClient(raw, 'en');
    assert.ok(compacted);
    assert.equal(compacted.allOffers.length, 2);

    const [o1, o2] = compacted.allOffers;
    assert.ok(o1 && o2);
    assert.equal(
      extractMerchantLogoUrl(o1.merchant),
      'https://cdn.example.com/apple-logo.png'
    );
    assert.equal(o1.merchant.platform, 'shopee');
    assert.equal(
      hasReviewRiskEvidence(o1.merchant.review_risk_breakdown),
      true
    );
    assert.equal('review_risk_breakdown' in o1.merchant, false);
    assert.equal('metadata' in o1.merchant, false);
    assert.equal('stock' in o1, false);
    assert.equal('rating_star' in o1, false);

    // Offer 2 preserves implausiblyLow, dosafe_risk_known=false, and no-evidence sentinel
    assert.equal(
      (o2 as unknown as Record<string, unknown>).implausiblyLow,
      true
    );
    assert.equal(knownDosafeRiskScore(o2.merchant), null);
    assert.equal(
      hasReviewRiskEvidence(o2.merchant.review_risk_breakdown),
      false
    );

    // merchantProfile preserves logo, scores, and drops metadata/location/blobs
    const mp = compacted.merchantProfile as unknown as Record<string, unknown>;
    assert.ok(mp);
    assert.equal(
      extractMerchantLogoUrl(mp),
      'https://cdn.example.com/apple-logo.png'
    );
    assert.equal(mp.trust_score, 94);
    assert.equal(mp.platform_shop_id, 'shop-888');
    assert.equal('metadata' in mp, false);
    assert.equal('location' in mp, false);
    assert.equal('follower_count' in mp, false);
    assert.equal('review_risk_breakdown' in mp, false);
  });

  test('compacts masterProduct, reviewSummary, discountAnalysis, radarSignal, and shrinks JSON payload >60%', () => {
    const raw = buildRealisticInspection();
    const compacted = compactInspectionForClient(raw, 'vi');
    assert.ok(compacted && compacted.masterProduct);

    const rawBytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
    const compactBytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8');
    assert.ok(
      compactBytes < rawBytes * 0.4,
      `Expected >60% payload reduction, got ${compactBytes} vs ${rawBytes}`
    );

    // Master product rating & spec parity
    assert.equal(
      resolveCompareEffectiveUserRating(compacted.masterProduct),
      resolveCompareEffectiveUserRating(raw.masterProduct!)
    );
    assert.equal(
      resolveCompareExpertRating10(compacted.masterProduct),
      resolveCompareExpertRating10(raw.masterProduct!)
    );
    assert.equal(isRecordAutomatedBenchmarkOnly(compacted.masterProduct), true);
    assert.equal(
      productImageUrl(compacted.masterProduct),
      productImageUrl(raw.masterProduct!)
    );
    assert.equal(
      productImageUrl(compacted.masterProduct),
      'https://cdn.example.com/img1.jpg'
    );
    assert.equal('description' in compacted.masterProduct, false);
    assert.equal('images' in compacted.masterProduct, false);
    assert.equal('colors' in compacted.masterProduct, false);
    assert.equal('expert_criteria_scores' in compacted.masterProduct, false);

    // reviewSummary strips recentReviewsSample
    const rs = compacted.reviewSummary as unknown as Record<string, unknown>;
    assert.equal(rs.total_analyzed, 250);
    assert.equal(rs.ai_summary, 'Most reviews are verified buyers.');
    assert.equal('recentReviewsSample' in rs, false);

    // discountAnalysis preserves explanation for UI card
    assert.equal(
      compacted.discountAnalysis?.explanation,
      'Price is 4.5% below the 30-day median.'
    );

    // radarSignal preserves genuineDeal, fakeSaleTrap, priceSpread subfields for /inspect pills
    assert.equal(compacted.radarSignal?.genuineDeal?.priceCurrent, 29_990_000);
    assert.equal(compacted.radarSignal?.genuineDeal?.savingsVsMedianPct, 4.5);
    assert.equal(compacted.radarSignal?.fakeSaleTrap?.fakeMarkupPct, 18.5);
    assert.equal(compacted.radarSignal?.priceSpread?.spreadVnd, 4_000_000);
    assert.equal(
      compacted.radarSignal?.priceSpread?.cheapestPlatform,
      'shopee'
    );
    assert.equal(
      'productName' in
        (compacted.radarSignal?.genuineDeal as unknown as Record<
          string,
          unknown
        >),
      false
    );
  });

  test('individual helpers safely handle null/invalid inputs', () => {
    assert.equal(compactInspectOffer(null), null);
    assert.equal(compactInspectPriceHistory(null), null);
    assert.equal(compactInspectRadarSignal(null), null);
    assert.equal(compactInspectMasterProduct(null), null);
    assert.equal(compactInspectMerchantProfile(null), null);
    assert.equal(compactInspectReviewSummary(null), null);
  });
});

describe('InspectMessages delta provider (DOS/Rate#4626, #4804)', () => {
  test('never prunes any inspect key referenced by client components on /inspect', () => {
    const inspectClientSources = [
      'components/inspect/DeepInspectWorkspace.tsx',
      'components/inspect/DeepInspectSsrFacade.tsx',
      'components/inspect/OriginCodeVerifierPanel.tsx',
      'components/inspect/OriginCatalogMatchCard.tsx',
      'components/inspect/CameraBarcodeScannerModal.tsx',
      'lib/origin-image-decode.ts',
    ].map((rel) => readFileSync(join(webSrcDir, rel), 'utf8'));

    for (const key of INSPECT_SERVER_ONLY_KEYS) {
      const re = new RegExp(`['"\`]${key}['"\`]`);
      for (const src of inspectClientSources) {
        assert.equal(
          re.test(src),
          false,
          `INSPECT_SERVER_ONLY_KEYS contains ${key} which is referenced by an /inspect client module`
        );
      }
    }
  });

  for (const [locale, messages] of [
    ['vi', viMessages],
    ['en', enMessages],
  ] as const) {
    test(`${locale}: omits shared + server-only inspect keys while keeping EU Omnibus priceVerdict and originCatalog* parity`, () => {
      const fullInspect = pickClientMessages(
        messages as Record<string, unknown>,
        'inspect'
      );
      const shared = pickClientMessages(
        messages as Record<string, unknown>,
        'shared'
      );
      const delta = pickInspectClientMessages(
        messages as Record<string, unknown>
      );

      // Shared-only namespaces must be completely omitted from delta
      assert.equal('rate' in delta, false);
      assert.equal('errors' in delta, false);
      assert.equal('compare' in delta, false);
      assert.equal('deals' in delta, false);
      assert.equal('starRating' in delta, false);

      // Partially overlapping watchlist namespace must omit quickToggle* keys
      const deltaWatchlist = delta.watchlist as Record<string, unknown>;
      assert.ok(deltaWatchlist && typeof deltaWatchlist === 'object');
      for (const key of Object.keys(deltaWatchlist)) {
        assert.equal(
          key.startsWith('quickToggle'),
          false,
          `watchlist.${key} is already in shared and must not be duplicated`
        );
      }
      assert.ok('btnWatch' in deltaWatchlist);

      // Inspect-specific namespaces must be present
      assert.ok('inspect' in delta);
      assert.ok('priceVerdict' in delta);
      assert.ok('analyzerCopy' in delta);
      assert.ok('productDetail' in delta);

      const deltaInspect = delta.inspect as Record<string, unknown>;
      for (const key of INSPECT_SERVER_ONLY_KEYS) {
        assert.equal(
          Object.hasOwn(deltaInspect, key),
          false,
          `${locale}: server-only/unused inspect.${key} must be omitted`
        );
      }
      // Preserve active originCatalogDosChain*, originImageError*, and all 36 priceVerdict keys
      // (including EU Omnibus o* keys used by formatOmnibusAuditCopy on /inspect).
      assert.ok(
        Object.keys(deltaInspect).some((k) =>
          k.startsWith('originCatalogDosChain')
        ),
        `${locale}: originCatalogDosChain* keys must be preserved`
      );
      assert.ok(
        Object.keys(deltaInspect).some((k) => k.startsWith('originImageError')),
        `${locale}: originImageError* keys must be preserved`
      );
      const deltaPv = delta.priceVerdict as Record<string, unknown>;
      assert.equal(
        Object.keys(deltaPv).length,
        Object.keys(fullInspect.priceVerdict as Record<string, unknown>).length,
        `${locale}: all priceVerdict keys (discountVerdictCopy + formatOmnibusAuditCopy) must be preserved on /inspect`
      );

      // Delta must save >5.4 KB over full inspect bundle
      const fullBytes = Buffer.byteLength(JSON.stringify(fullInspect), 'utf8');
      const deltaBytes = Buffer.byteLength(JSON.stringify(delta), 'utf8');
      assert.ok(
        fullBytes - deltaBytes > 5_400,
        `Expected >5.4 KB savings for ${locale}, got ${fullBytes - deltaBytes} B`
      );

      // Client-side merge with LocaleLayout's shared messages must match full inspect scope minus INSPECT_SERVER_ONLY_KEYS
      const merged = mergeInspectMessages(shared, delta);
      const expectedInspect: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(
        fullInspect.inspect as Record<string, unknown>
      )) {
        if (!INSPECT_SERVER_ONLY_KEYS.has(k)) {
          expectedInspect[k] = v;
        }
      }
      assert.deepEqual(merged, {
        ...fullInspect,
        inspect: expectedInspect,
      });
    });
  }

  test('mergeInspectMessages ignores prototype pollution keys', () => {
    const poisoned = JSON.parse(
      '{"__proto__":{"polluted":true},"inspect":{"title":"Safe"}}'
    ) as Record<string, unknown>;
    const merged = mergeInspectMessages(
      { starRating: { label: 'Stars' } },
      poisoned
    );
    assert.equal(
      (Object.prototype as Record<string, unknown>).polluted,
      undefined
    );
    assert.equal((merged.inspect as Record<string, unknown>).title, 'Safe');
  });
});

describe('/inspect/page.tsx wiring (DOS/Rate#4626)', () => {
  test('uses InspectMessages and compactInspectionForClient while preserving skipServerLookup', () => {
    const pageSrc = readFileSync(
      join(webSrcDir, 'app', '[locale]', 'inspect', 'page.tsx'),
      'utf8'
    );
    assert.match(
      pageSrc,
      /import InspectMessages from '@\/components\/inspect\/InspectMessages'/
    );
    assert.match(
      pageSrc,
      /import \{ compactInspectionForClient \} from '@\/components\/inspect\/compact-inspect-props'/
    );
    assert.doesNotMatch(pageSrc, /<ClientMessages\b/);
    assert.match(pageSrc, /<InspectMessages>/);
    assert.match(
      pageSrc,
      /compactInspectionForClient\(\s*initialInspection,\s*locale\s*\)/
    );
    assert.match(pageSrc, /isOriginCodeCandidate\(initialQuery\)/);
  });
});
