import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  extractMerchantPricingRisk,
  formatMerchantPricingRiskReasons,
  formatMerchantPricingRiskSummaryText,
  hasPricingRiskHeuristicMarker,
  knownPricingRiskScore,
  resolveMerchantPricingRisk,
  sanitizeMerchantPricingRisk,
} from '../merchant-pricing-risk';
import {
  fetchMerchantBaitReportSummaries,
  getItemUnknownVariantOffers,
  getMasterProductOffers,
  getMasterProductOffersBatch,
  getMerchantProfileBase,
  getMerchantsList,
  hasDosafeProvenance,
  mapOfferRowToMerchantOffer,
  mapTrustViewRowToMerchantOffer,
  RateDataUnavailableError,
} from '../rate-api';
import { evaluateMerchantTrustBadge } from '../merchant-trust-badge';
import { renderMerchantMarkdown } from '../markdown-view';
import {
  buildMerchantAuditCsv,
  buildMerchantAuditJson,
  buildMerchantAuditMarkdown,
} from '../../components/merchants/merchant-audit-export';
import { merchantAuditMessages as auditEn } from '../../components/merchants/merchant-audit-locale-en';
import { merchantAuditMessages as auditVi } from '../../components/merchants/merchant-audit-locale-vi';
import { withPublicReviewRisk } from '../../server/rate/api-handler';
import {
  computeCrossPlatformDealRadarFromData,
  getCrossPlatformDealRadar,
} from '../../server/rate/deals';
import { matchShoppingIntent } from '../../server/rate/shopping-intent';
import { optimizeComboCart } from '../combo-cart-optimizer';
import { executeComboCartOptimization } from '../../server/rate/combo-cart';
import { lookupExtensionProduct } from '../../server/rate/extension';
import { extractMerchantBaitSignal } from '../merchant-bait-signals';
import { buildRateOpenApiSpec } from '../../server/rate/openapi';
import { handleMcpHttpPost } from '../../server/rate/mcp';
import { toPublicMerchantDirectoryPage } from '../../app/[locale]/merchants/page';
import {
  evaluateMerchantDirectoryTrustBadge,
  sanitizeMerchantDirectoryItem,
} from '../../components/merchants/MerchantDirectoryExplorer';
import {
  parseMerchantTrustFeedPayload,
  renderMerchantTrustDirectoryCardHtml,
} from '../../../../extension/src/sidepanel/panel-view';

process.env.NEXT_PUBLIC_SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://stub.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'stub-anon-key';

const HUAWEI_MERCHANT_ID = '11111111-1111-4111-8111-111111114817';
const TIKI_MERCHANT_ID = '22222222-2222-4222-8222-222222224817';
const VERIFIED_CLEAN_MERCHANT_ID = '33333333-3333-4333-8333-333333334817';
const VERIFIED_SCAM_MERCHANT_ID = '44444444-4444-4444-8444-444444444817';

const HUAWEI_PRICING_METADATA = {
  dosafe_risk_score: 32,
  algorithm_meta: { algo: 'merchant_dual_risk_v2', version: '2.1' },
  reason_codes: ['OFFICIAL_STORE_VERIFIED', 'ELEVATED_FAKE_SALE_RATIO'],
  fake_sale_ratio_pct: 53.3,
  bait_price_ratio_pct: 0,
  seo_bait_oos_ratio_pct: 0,
};

function makeTranslator(dict: Record<string, string>) {
  return (key: string, values?: Record<string, string | number>): string => {
    const raw = dict[key] ?? key;
    if (!values) return raw;
    return raw.replace(/\{(\w+)\}/g, (_m, k: string) =>
      values[k] !== undefined ? String(values[k]) : `{${k}}`
    );
  };
}

describe('DOS/Rate#4817: Strict DOSafe provenance gate vs separate Rate Pricing Risk', () => {
  it('enforces strict non-empty threat_source provenance for hasDosafeProvenance', () => {
    assert.equal(hasDosafeProvenance('dosafe'), true);
    assert.equal(hasDosafeProvenance('chongluadao'), true);
    assert.equal(hasDosafeProvenance('  dosafe_registry  '), true);
    assert.equal(hasDosafeProvenance(''), false);
    assert.equal(hasDosafeProvenance('   '), false);
    assert.equal(hasDosafeProvenance(null), false);
    assert.equal(hasDosafeProvenance(undefined), false);
    assert.equal(hasDosafeProvenance(123), false);
    assert.equal(hasDosafeProvenance({}), false);
  });

  it('extracts Rate pricing risk cleanly from legacy metadata and future pricing_risk_score while rejecting unmarked legacy dosafe_risk_score', () => {
    assert.equal(hasPricingRiskHeuristicMarker(HUAWEI_PRICING_METADATA), true);
    const huawei = extractMerchantPricingRisk(null, HUAWEI_PRICING_METADATA);
    assert.ok(huawei);
    assert.equal(huawei.score, 32);
    assert.deepEqual(huawei.reason_codes, ['ELEVATED_FAKE_SALE_RATIO']);
    assert.equal(huawei.fake_sale_ratio_pct, 53.3);
    assert.equal(huawei.bait_price_ratio_pct, 0);
    assert.equal(huawei.seo_bait_oos_ratio_pct, 0);

    // Future schema field `pricing_risk_score` works without legacy `dosafe_risk_score`.
    const futurePricing = extractMerchantPricingRisk(null, {
      pricing_risk_score: 41.6,
      reason_codes: ['HIGH_BAIT_PRICE_LISTING_RATIO'],
      bait_price_ratio_pct: 28.5,
    });
    assert.ok(futurePricing);
    assert.equal(futurePricing.score, 42);
    assert.equal(futurePricing.bait_price_ratio_pct, 28.5);

    // Unmarked legacy metadata.dosafe_risk_score without any pricing heuristic
    // marker must return null (neither DOSafe nor pricing risk).
    assert.equal(
      extractMerchantPricingRisk(null, { dosafe_risk_score: 12 }),
      null
    );

    // Hostile inputs (revoked proxy, prototype keys, NaN) fail closed safely.
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    assert.equal(
      extractMerchantPricingRisk(revoked.proxy, revoked.proxy),
      null
    );
    assert.equal(sanitizeMerchantPricingRisk(revoked.proxy), null);
    assert.equal(knownPricingRiskScore(revoked.proxy), null);

    // Formatted reasons are localized, actionable, and free of em/en-dashes.
    const viReasons = formatMerchantPricingRiskReasons(huawei, 'vi');
    const enReasons = formatMerchantPricingRiskReasons(huawei, 'en');
    assert.ok(viReasons.some((r) => r.includes('53.3%')));
    assert.ok(enReasons.some((r) => r.includes('53.3%')));
    const viSummary = formatMerchantPricingRiskSummaryText(huawei, 'vi');
    const enSummary = formatMerchantPricingRiskSummaryText(huawei, 'en');
    assert.ok(viSummary && !/[\u2013\u2014]/.test(viSummary));
    assert.ok(enSummary && !/[\u2013\u2014]/.test(enSummary));
  });

  it('never leaks metadata.dosafe_risk_score or stale merchants.risk_score into DOSafe on offer mappers, while preserving pricing_risk and real threat_source', () => {
    // 1. Trust view row with stale merchants.risk_score=32 and NO threat_source
    const unverifiedViewOffer = mapTrustViewRowToMerchantOffer({
      id: 'off-huawei-view',
      merchant_id: HUAWEI_MERCHANT_ID,
      platform: 'shopee',
      title: 'Huawei Watch Fit 3',
      price_current: 2_590_000,
      price_original: 3_590_000,
      stock: 10,
      rating_star: 4.9,
      rating_count: 100,
      url: 'https://shopee.vn/product/1/2',
      merchant_name: 'Huawei Flagship Store',
      merchant_is_official: true,
      dosafe_risk_score: 32,
      threat_risk_score: 32,
      threat_source: null,
      review_risk_score: 0,
      review_risk_breakdown: HUAWEI_PRICING_METADATA,
    });
    assert.equal(unverifiedViewOffer.merchant.dosafe_risk_score, null);
    assert.equal(unverifiedViewOffer.merchant.risk_score, null);
    assert.equal(unverifiedViewOffer.merchant.pricing_risk_score, 32);
    assert.deepEqual(unverifiedViewOffer.merchant.pricing_risk?.reason_codes, [
      'ELEVATED_FAKE_SALE_RATIO',
    ]);

    // 2. Fallback offer row with Huawei metadata.dosafe_risk_score=32 + stale risk_score=32
    const unverifiedRawOffer = mapOfferRowToMerchantOffer({
      id: 'off-huawei-raw',
      platform: 'shopee',
      title: 'Huawei Watch Fit 3',
      price_current: 2_590_000,
      price_original: 3_590_000,
      stock: 10,
      rating_star: 4.9,
      rating_count: 100,
      url: 'https://shopee.vn/product/1/2',
      merchants: {
        id: HUAWEI_MERCHANT_ID,
        name: 'Huawei Flagship Store',
        platform: 'shopee',
        is_official: true,
        risk_score: 32,
        metadata: HUAWEI_PRICING_METADATA,
      },
    });
    assert.equal(unverifiedRawOffer.merchant.dosafe_risk_score, null);
    assert.equal(unverifiedRawOffer.merchant.risk_score, null);
    assert.equal(unverifiedRawOffer.merchant.pricing_risk_score, 32);
    assert.equal(
      unverifiedRawOffer.merchant.pricing_risk?.fake_sale_ratio_pct,
      53.3
    );

    // 3. Stale Tiki Trading risk_score=7 without threat_source or pricing markers
    const tikiOffer = mapOfferRowToMerchantOffer({
      id: 'off-tiki-raw',
      platform: 'tiki',
      title: 'iPhone 16 Pro',
      price_current: 28_000_000,
      price_original: 30_000_000,
      stock: 5,
      rating_star: 4.9,
      rating_count: 50,
      url: 'https://tiki.vn/p123.html',
      merchants: {
        id: TIKI_MERCHANT_ID,
        name: 'Tiki Trading',
        platform: 'tiki',
        is_official: true,
        risk_score: 7,
        metadata: {},
      },
    });
    assert.equal(tikiOffer.merchant.dosafe_risk_score, null);
    assert.equal(tikiOffer.merchant.pricing_risk_score, null);
    assert.equal(tikiOffer.merchant.risk_score, null);

    // 4. Verified DOSafe threat_source row surfaces DOSafe risk (both 0 and 85) cleanly
    const verifiedCleanOffer = mapTrustViewRowToMerchantOffer({
      id: 'off-clean-view',
      merchant_id: VERIFIED_CLEAN_MERCHANT_ID,
      platform: 'shopee',
      title: 'Clean Store Item',
      price_current: 5_000_000,
      price_original: 5_500_000,
      stock: 12,
      rating_star: 4.8,
      rating_count: 20,
      url: 'https://shopee.vn/product/3/4',
      merchant_name: 'Verified Clean Mall',
      merchant_is_official: true,
      dosafe_risk_score: 0,
      threat_risk_score: 0,
      threat_source: 'dosafe_registry',
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 20 },
    });
    assert.equal(verifiedCleanOffer.merchant.dosafe_risk_score, 0);
    assert.equal(verifiedCleanOffer.merchant.risk_score, 5);

    const verifiedScamOffer = mapTrustViewRowToMerchantOffer({
      id: 'off-scam-view',
      merchant_id: VERIFIED_SCAM_MERCHANT_ID,
      platform: 'lazada',
      title: 'Suspicious Item',
      price_current: 1_200_000,
      price_original: 2_500_000,
      stock: 3,
      rating_star: 3.1,
      rating_count: 5,
      url: 'https://www.lazada.vn/products/p-i999.html',
      merchant_name: 'Flagged Scam Shop',
      merchant_is_official: false,
      dosafe_risk_score: 85,
      threat_risk_score: 85,
      threat_source: 'chongluadao',
      review_risk_score: 20,
      review_risk_breakdown: HUAWEI_PRICING_METADATA,
    });
    assert.equal(verifiedScamOffer.merchant.dosafe_risk_score, 85);
    assert.equal(verifiedScamOffer.merchant.risk_score, 85);
    assert.equal(verifiedScamOffer.merchant.pricing_risk_score, 32);
  });

  it('enforces DOSafe provenance and exposes separate pricing risk in getMerchantsList and getMerchantProfileBase', async () => {
    const originalFetch = globalThis.fetch;
    const merchantRows = [
      {
        id: HUAWEI_MERCHANT_ID,
        platform: 'shopee',
        platform_shop_id: 'huawei-vn',
        name: 'Huawei Flagship Store',
        slug: 'huawei-flagship-store',
        is_official: true,
        rating_star: 4.9,
        follower_count: 500_000,
        location: 'HCM',
        risk_score: 32,
        review_risk_score: 0,
        review_risk_breakdown: {},
        metadata: HUAWEI_PRICING_METADATA,
      },
      {
        id: TIKI_MERCHANT_ID,
        platform: 'tiki',
        platform_shop_id: 'tiki-trading',
        name: 'Tiki Trading',
        slug: 'tiki-trading',
        is_official: true,
        rating_star: 4.9,
        follower_count: 1_000_000,
        location: 'HCM',
        risk_score: 7,
        review_risk_score: 0,
        review_risk_breakdown: {},
        metadata: {},
      },
      {
        id: VERIFIED_SCAM_MERCHANT_ID,
        platform: 'lazada',
        platform_shop_id: 'scam-shop',
        name: 'Flagged Scam Shop',
        slug: 'flagged-scam-shop',
        is_official: false,
        rating_star: 3.1,
        follower_count: 50,
        location: 'HN',
        risk_score: 85,
        review_risk_score: 20,
        review_risk_breakdown: { total_reviews: 5 },
        metadata: {
          pricing_risk_score: 48,
          reason_codes: ['SEO_BAIT_OUT_OF_STOCK_PATTERN'],
          seo_bait_oos_ratio_pct: 62,
        },
      },
    ];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const table = url.pathname.replace('/rest/v1/', '');
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const query = decodeURIComponent(url.search);
      const ok = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-2/*',
          },
        });

      if (table === 'merchants') {
        if (offset > 0) return ok([]);
        if (query.includes(`id=eq.${HUAWEI_MERCHANT_ID}`)) {
          return ok([merchantRows[0]]);
        }
        if (query.includes(`id=eq.${VERIFIED_SCAM_MERCHANT_ID}`)) {
          return ok([merchantRows[2]]);
        }
        return ok(merchantRows);
      }
      if (table === 'v_products_with_merchant_trust') {
        if (offset > 0) return ok([]);
        if (query.includes(`merchant_id=eq.${HUAWEI_MERCHANT_ID}`)) {
          return ok([]);
        }
        return ok([
          {
            merchant_id: VERIFIED_SCAM_MERCHANT_ID,
            threat_source: 'chongluadao',
            dosafe_risk_score: 85,
          },
        ]);
      }
      return ok([]);
    }) as typeof fetch;

    try {
      const list = await getMerchantsList({ limit: 20 });
      const byId = new Map(list.map((m) => [m.id, m]));

      const huawei = byId.get(HUAWEI_MERCHANT_ID);
      assert.ok(huawei);
      assert.equal(huawei.dosafe_risk_score, null);
      assert.equal(huawei.dosafe_risk_known, false);
      assert.equal(huawei.pricing_risk_score, 32);
      assert.equal(huawei.pricing_risk?.fake_sale_ratio_pct, 53.3);
      // Without DOSafe provenance, Verified Safe badge MUST fail closed.
      const huaweiBadge = evaluateMerchantTrustBadge({
        trust_score: huawei.trust_score,
        dosafe_risk_score: huawei.dosafe_risk_score,
        dosafe_risk_known: huawei.dosafe_risk_known,
        review_risk_score: huawei.review_risk_score,
        review_risk_breakdown: { total_reviews: 10 },
        product_count: 15,
        activeFakeDiscountCount: 0,
      });
      assert.equal(huaweiBadge.verifiedSafe, false);
      assert.ok(huaweiBadge.failedReasons.includes('missing_dosafe_score'));

      const tiki = byId.get(TIKI_MERCHANT_ID);
      assert.ok(tiki);
      assert.equal(tiki.dosafe_risk_score, null);
      assert.equal(tiki.dosafe_risk_known, false);
      assert.equal(tiki.pricing_risk_score, null);

      const scam = byId.get(VERIFIED_SCAM_MERCHANT_ID);
      assert.ok(scam);
      assert.equal(scam.dosafe_risk_score, 85);
      assert.equal(scam.dosafe_risk_known, true);
      assert.equal(scam.pricing_risk_score, 48);
      assert.equal(scam.pricing_risk?.seo_bait_oos_ratio_pct, 62);

      // Profile reads match list semantics exactly.
      const huaweiProfile = await getMerchantProfileBase(HUAWEI_MERCHANT_ID);
      assert.ok(huaweiProfile);
      assert.equal(huaweiProfile.profile.dosafe_risk_score, null);
      assert.equal(huaweiProfile.profile.dosafe_risk_known, false);
      assert.equal(huaweiProfile.profile.pricing_risk_score, 32);
      assert.equal(
        huaweiProfile.profile.pricing_risk?.fake_sale_ratio_pct,
        53.3
      );

      const scamProfile = await getMerchantProfileBase(
        VERIFIED_SCAM_MERCHANT_ID
      );
      assert.ok(scamProfile);
      assert.equal(scamProfile.profile.dosafe_risk_score, 85);
      assert.equal(scamProfile.profile.dosafe_risk_known, true);
      assert.equal(scamProfile.profile.pricing_risk_score, 48);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('propagates separate pricing risk and null DOSafe through Public API, OpenAPI, MCP, Markdown/CSV/JSON exports, and Extension sidepanel', async () => {
    const pricingRisk = extractMerchantPricingRisk(
      null,
      HUAWEI_PRICING_METADATA
    );
    assert.ok(pricingRisk);

    // 1. Public API serializer (`withPublicReviewRisk`)
    const pub = withPublicReviewRisk({
      id: HUAWEI_MERCHANT_ID,
      name: 'Huawei Flagship Store',
      dosafe_risk_score: null,
      dosafe_risk_known: false,
      pricing_risk_score: pricingRisk.score,
      pricing_risk: pricingRisk,
      review_risk_score: null,
      review_risk_breakdown: null,
    });
    assert.equal(pub.dosafe_risk_score, null);
    assert.equal(pub.pricing_risk_score, 32);
    assert.deepEqual(pub.pricing_risk?.reason_codes, [
      'ELEVATED_FAKE_SALE_RATIO',
    ]);

    // 2. Merchant audit exports (Markdown, CSV, JSON) in en and vi
    const tEn = makeTranslator(auditEn);
    const tVi = makeTranslator(auditVi);
    const reasonEn = formatMerchantPricingRiskSummaryText(pricingRisk, 'en');
    const reasonVi = formatMerchantPricingRiskSummaryText(pricingRisk, 'vi');
    const profileUrl = 'https://rate.vn/merchants/huawei-flagship-store';
    const auditPropsEn = {
      merchantName: 'Huawei Flagship Store',
      platform: 'shopee',
      platformShopId: 'huawei-vn',
      platformLabel: 'Shopee',
      isOfficial: true,
      trustScore: null,
      trustLevelLabel: 'No data yet',
      dosafeRiskScore: null,
      pricingRiskScore: 32,
      pricingRiskReason: reasonEn,
      reviewSeedingRiskScore: null,
      totalReviews: 0,
      authenticReviews: 0,
      flaggedReviews: 0,
      genuineDealCount: 0,
      fakeSaleTrapCount: 3,
      productCount: 15,
    };
    const mdEn = buildMerchantAuditMarkdown(auditPropsEn, tEn, profileUrl);
    assert.ok(mdEn.includes('Scam risk (DOSafe):** no data yet'));
    assert.ok(mdEn.includes('Pricing risk (Rate):** 32/100'));
    assert.ok(mdEn.includes('53.3%'));
    assert.equal(mdEn.toLowerCase().includes('no scam detected'), false);

    const mdVi = buildMerchantAuditMarkdown(
      { ...auditPropsEn, pricingRiskReason: reasonVi },
      tVi,
      profileUrl
    );
    assert.ok(mdVi.includes('Rủi ro lừa đảo (DOSafe):** chưa có dữ liệu'));
    assert.ok(mdVi.includes('Rủi ro giá ảo (Rate):** 32/100'));
    assert.equal(mdVi.toLowerCase().includes('không phát hiện lừa đảo'), false);

    const csv = buildMerchantAuditCsv(auditPropsEn);
    assert.ok(
      csv.includes('DOSafeRisk(/100),PricingRisk(/100),PricingRiskReason')
    );
    assert.ok(csv.includes(',,32,'));

    const parsedJson = buildMerchantAuditJson(auditPropsEn);
    assert.equal(parsedJson.merchant.dosafeRiskScore, null);
    assert.equal(parsedJson.merchant.pricingRiskScore, 32);
    assert.ok(parsedJson.merchant.pricingRiskReason?.includes('53.3%'));

    // 3. Markdown view (`renderMerchantMarkdown`)
    const mdPage = renderMerchantMarkdown({
      locale: 'en',
      observedAt: '2026-12-25T00:00:00Z',
      profile: {
        id: HUAWEI_MERCHANT_ID,
        platform: 'shopee',
        platform_shop_id: 'huawei-vn',
        name: 'Huawei Flagship Store',
        slug: 'huawei-flagship-store',
        url: 'https://shopee.vn/huawei',
        is_official: true,
        rating_star: 4.9,
        follower_count: 500_000,
        location: 'HCM',
        dosafe_risk_score: null,
        dosafe_risk_known: false,
        pricing_risk_score: 32,
        pricing_risk: pricingRisk,
        review_risk_score: 0,
        risk_score: null,
        trust_score: null,
        product_count: 15,
        min_price: 2_590_000,
        max_price: 15_000_000,
        review_risk_breakdown: {
          total_reviews: 0,
          authentic_count: 0,
          coin_spam_count: 0,
          seeding_fake_count: 0,
          sabotage_or_bombing_count: 0,
          suspicious_ratio_pct: 0,
        },
        updated_at: null,
        listings: [],
        recent_reviews: [],
      },
    });
    assert.ok(mdPage.includes('- DOSafe Scam Risk: Unknown'));
    assert.ok(mdPage.includes('- Rate Pricing Risk: 32/100'));
    assert.equal(/[\u2013\u2014]/.test(mdPage), false);

    // 4. OpenAPI 3.1.0 schema exposes MerchantPricingRisk and strict DOSafe provenance docs
    const spec = buildRateOpenApiSpec('https://rate.vn') as {
      components: {
        schemas: Record<
          string,
          { properties?: Record<string, { description?: string }> }
        >;
      };
    };
    assert.ok(spec.components.schemas.MerchantPricingRisk);
    assert.ok(
      spec.components.schemas.MerchantSummary?.properties?.pricing_risk_score
    );
    assert.ok(
      spec.components.schemas.MerchantSummary?.properties?.pricing_risk
    );
    assert.match(
      spec.components.schemas.MerchantSummary?.properties?.dosafe_risk_score
        ?.description ?? '',
      /threat_intel/i
    );

    // 5. MCP `get_merchant_trust_profile` surfaces null DOSafe + separate pricing_risk
    const mcpReq = new Request('https://rate.vn/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4817,
        method: 'tools/call',
        params: {
          name: 'get_merchant_trust_profile',
          arguments: { id: HUAWEI_MERCHANT_ID },
        },
      }),
    });
    const mcpRes = await handleMcpHttpPost(mcpReq, {
      readers: {
        getCachedMerchantProfileById: async () => ({
          id: HUAWEI_MERCHANT_ID,
          platform: 'shopee',
          platform_shop_id: 'huawei-vn',
          name: 'Huawei Flagship Store',
          slug: 'huawei-flagship-store',
          url: 'https://shopee.vn/huawei',
          is_official: true,
          rating_star: 4.9,
          follower_count: 500_000,
          location: 'HCM',
          dosafe_risk_score: null,
          dosafe_risk_known: false,
          pricing_risk_score: 32,
          pricing_risk: pricingRisk,
          review_risk_score: null,
          risk_score: null,
          trust_score: null,
          product_count: 15,
          min_price: 2_590_000,
          max_price: 15_000_000,
          review_risk_breakdown: {
            total_reviews: 0,
            authentic_count: 0,
            coin_spam_count: 0,
            seeding_fake_count: 0,
            sabotage_or_bombing_count: 0,
            suspicious_ratio_pct: 0,
          },
          updated_at: null,
          listings: [],
          reviews: [],
        }),
      },
    });
    const mcpBody = (await mcpRes.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    const mcpPayload = JSON.parse(
      mcpBody.result?.content?.[0]?.text ?? '{}'
    ) as {
      found?: boolean;
      merchant?: {
        dosafe_risk_score: number | null;
        pricing_risk_score: number | null;
        pricing_risk: { score: number; reason_codes: string[] } | null;
      };
    };
    assert.equal(mcpPayload.found, true);
    assert.equal(mcpPayload.merchant?.dosafe_risk_score, null);
    assert.equal(mcpPayload.merchant?.pricing_risk_score, 32);
    assert.equal(mcpPayload.merchant?.pricing_risk?.score, 32);

    // 6. Browser extension sidepanel parses & renders Pricing Risk separately from DOSafe no-data
    const parsedMerchants = parseMerchantTrustFeedPayload({
      ok: true,
      data: [
        {
          id: HUAWEI_MERCHANT_ID,
          name: 'Huawei Flagship Store',
          platform: 'shopee',
          is_official: true,
          trust_score: null,
          dosafe_risk_score: null,
          pricing_risk_score: 32,
          pricing_risk: pricingRisk,
          review_risk_score: null,
        },
      ],
    });
    assert.equal(parsedMerchants.length, 1);
    assert.equal(parsedMerchants[0]?.dosafe_risk_score, null);
    assert.equal(parsedMerchants[0]?.pricing_risk_score, 32);
    const extHtml = renderMerchantTrustDirectoryCardHtml(parsedMerchants);
    assert.match(extHtml, /(?:Rủi ro giá ảo|Pricing risk):\s*32/);
    assert.equal(
      /(?:Rủi ro lừa đảo|Scam risk):\s*32/.test(extHtml),
      false,
      'extension sidepanel must never display pricing risk under Scam risk'
    );
    assert.equal(extHtml.toLowerCase().includes('no scam detected'), false);
    assert.equal(
      extHtml.toLowerCase().includes('không phát hiện lừa đảo'),
      false
    );

    // 7. Helper source hygiene: zero Unicode em-dashes or en-dashes
    const helperSrc = readFileSync(
      join(__dirname, '../merchant-pricing-risk.ts'),
      'utf8'
    );
    assert.equal(/[\u2013\u2014]/.test(helperSrc), false);
    assert.equal(
      resolveMerchantPricingRisk({ pricing_risk: pricingRisk })?.score,
      32
    );
  });

  it('guards pre-PR review edge cases: clean official ratios, provenance 5xx fail-closed, bait warning preservation, hostile Proxy, and deals unscored null', async () => {
    // 1. Clean official store (score < 20, e.g. TopZone score 5 with 1% ratio and
    // no explicit warning reason_codes) must NOT synthesize a false-positive warning.
    const topZoneClean = extractMerchantPricingRisk(null, {
      dosafe_risk_score: 5,
      algorithm_meta: { algo: 'merchant_dual_risk_v2' },
      reason_codes: ['OFFICIAL_STORE_VERIFIED'],
      fake_sale_ratio_pct: 1,
      bait_price_ratio_pct: 0,
      seo_bait_oos_ratio_pct: 0,
    });
    assert.ok(topZoneClean);
    assert.equal(topZoneClean.score, 5);
    assert.deepEqual(formatMerchantPricingRiskReasons(topZoneClean, 'en'), []);
    assert.equal(
      formatMerchantPricingRiskSummaryText(topZoneClean, 'vi'),
      null
    );

    // Score >= 20 without reason_codes still synthesizes the ratio explanation.
    const elevatedWithoutCodes = extractMerchantPricingRisk(null, {
      pricing_risk_score: 28,
      fake_sale_ratio_pct: 40,
    });
    assert.ok(elevatedWithoutCodes);
    assert.ok(
      formatMerchantPricingRiskReasons(elevatedWithoutCodes, 'en').some((r) =>
        r.includes('40%')
      )
    );

    // 2. mapTrustViewRowToMerchantOffer preserves bait_price_warning on unscored
    // sellers with pricing-only breakdowns AND ignores leaky threat_risk_score.
    const baitUnscoredOffer = mapTrustViewRowToMerchantOffer({
      id: 'off-bait-unscored',
      merchant_id: HUAWEI_MERCHANT_ID,
      platform: 'shopee',
      title: 'Bait Listing',
      price_current: 1_000_000,
      price_original: 2_000_000,
      stock: 5,
      rating_star: 4.5,
      rating_count: 10,
      url: 'https://shopee.vn/product/9/9',
      merchant_name: 'Bait Shop',
      merchant_is_official: false,
      threat_source: null,
      dosafe_risk_score: 45,
      threat_risk_score: 45,
      review_risk_score: 0,
      review_risk_breakdown: {
        dosafe_risk_score: 45,
        algorithm_meta: { algo: 'merchant_dual_risk_v2' },
        reason_codes: ['HIGH_BAIT_PRICE_LISTING_RATIO'],
        bait_price_ratio_pct: 60,
        bait_price_count: 3,
      },
    });
    assert.equal(baitUnscoredOffer.merchant.dosafe_risk_score, null);
    assert.equal(baitUnscoredOffer.merchant.pricing_risk_score, 45);
    assert.equal(baitUnscoredOffer.merchant.bait_price_warning, true);

    const leakyThreatScoreOffer = mapTrustViewRowToMerchantOffer({
      id: 'off-leaky-threat',
      merchant_id: VERIFIED_CLEAN_MERCHANT_ID,
      platform: 'shopee',
      title: 'Clean Official Product',
      price_current: 5_000_000,
      price_original: 5_500_000,
      stock: 8,
      rating_star: 4.9,
      rating_count: 30,
      url: 'https://shopee.vn/product/8/8',
      merchant_name: 'Clean Official',
      merchant_is_official: true,
      threat_source: 'dosafe',
      dosafe_risk_score: 0,
      threat_risk_score: 32,
      review_risk_score: 0,
      review_risk_breakdown: HUAWEI_PRICING_METADATA,
    });
    assert.equal(leakyThreatScoreOffer.merchant.dosafe_risk_score, 0);
    assert.equal(
      leakyThreatScoreOffer.merchant.risk_score,
      0,
      'leaky threat_risk_score carrying stale m.risk_score must never inflate combined risk'
    );

    // 3. withPublicReviewRisk must not crash on a hostile Proxy whose
    // getOwnPropertyDescriptor trap throws.
    const hostileMerchant = new Proxy(
      {
        id: HUAWEI_MERCHANT_ID,
        name: 'Hostile Proxy Shop',
        dosafe_risk_score: null,
      },
      {
        getOwnPropertyDescriptor(_target, prop) {
          if (prop === 'pricing_risk_score' || prop === 'review_risk_score') {
            throw new Error('hostile descriptor trap');
          }
          return Reflect.getOwnPropertyDescriptor(_target, prop);
        },
      }
    );
    const safePub = withPublicReviewRisk(hostileMerchant);
    assert.equal(safePub.id, HUAWEI_MERCHANT_ID);

    // 4. Provenance lookup returning 500 must fail closed (throw
    // RateDataUnavailableError) instead of silently caching dosafe_risk_score: null.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const table = url.pathname.replace('/rest/v1/', '');
      const ok = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-0/*',
          },
        });
      if (table === 'merchants') {
        const offset = Number(url.searchParams.get('offset') ?? 0);
        if (offset > 0) return ok([]);
        return ok([
          {
            id: HUAWEI_MERCHANT_ID,
            platform: 'shopee',
            platform_shop_id: 'huawei-vn',
            name: 'Huawei Flagship Store',
            slug: 'huawei-flagship-store',
            is_official: true,
            rating_star: 4.9,
            follower_count: 500_000,
            location: 'HCM',
            risk_score: 32,
            review_risk_score: 0,
            review_risk_breakdown: {},
            metadata: HUAWEI_PRICING_METADATA,
          },
        ]);
      }
      if (table === 'v_products_with_merchant_trust') {
        return new Response(
          JSON.stringify({ message: 'upstream unavailable' }),
          {
            status: 500,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      return ok([]);
    }) as typeof fetch;

    try {
      await assert.rejects(
        () => getMerchantsList({ limit: 10 }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
      await assert.rejects(
        () => getMerchantProfileBase(HUAWEI_MERCHANT_ID),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
      await assert.rejects(
        () => getMasterProductOffers('11111111-1111-4111-8111-111111110001'),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
      await assert.rejects(
        () =>
          getMasterProductOffersBatch(['11111111-1111-4111-8111-111111110001']),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 4b. Offer reads (`getMasterProductOffers` & `getMasterProductOffersBatch`)
    // hydrate pricing_risk from merchants.metadata when the view's
    // review_risk_breakdown is empty, while keeping dosafe_risk_score === null.
    const masterId = '11111111-1111-4111-8111-111111110002';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const table = url.pathname.replace('/rest/v1/', '');
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const ok = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (offset > 0) return ok([]);
      if (table === 'v_products_with_merchant_trust') {
        return ok([
          {
            id: 'off-huawei-meta-only',
            cluster_id: masterId,
            merchant_id: HUAWEI_MERCHANT_ID,
            platform: 'shopee',
            title: 'Huawei Watch Fit 3',
            price_current: 2_590_000,
            price_original: 3_590_000,
            stock: 10,
            rating_star: 4.9,
            rating_count: 100,
            url: 'https://shopee.vn/product/1/481702',
            merchant_name: 'Huawei Flagship Store',
            merchant_is_official: true,
            threat_source: null,
            dosafe_risk_score: 32,
            threat_risk_score: 32,
            review_risk_score: 12,
            review_risk_breakdown: { total_reviews: 20 },
          },
        ]);
      }
      if (table === 'merchants') {
        return ok([
          {
            id: HUAWEI_MERCHANT_ID,
            follower_count: 500_000,
            metadata: HUAWEI_PRICING_METADATA,
          },
        ]);
      }
      if (table === 'products') {
        return ok([
          {
            id: 'off-huawei-meta-only',
            availability: 'in_stock',
            last_crawled_at: '2026-12-24T00:00:00Z',
          },
        ]);
      }
      return ok([]);
    }) as typeof fetch;

    try {
      const singleOffers = await getMasterProductOffers(masterId);
      const batchOffers =
        (await getMasterProductOffersBatch([masterId])).get(masterId) ?? [];
      for (const list of [singleOffers, batchOffers]) {
        assert.equal(list.length, 1);
        assert.equal(list[0]?.merchant.dosafe_risk_score, null);
        assert.equal(list[0]?.merchant.pricing_risk_score, 32);
        assert.deepEqual(list[0]?.merchant.pricing_risk?.reason_codes, [
          'ELEVATED_FAKE_SALE_RATIO',
        ]);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 5. Deal Radar client-row path must NOT coerce unscored sellers (no
    // threat_source and review_risk_score: 0 with empty breakdown) to risk 0,
    // while the exact same offer WITH verified low DOSafe risk DOES qualify.
    const makeSelectChain = (rows: unknown[]) => {
      const result = { data: rows, error: null };
      const chain: Record<string, unknown> = {
        select: () => chain,
        in: () => chain,
        eq: () => chain,
        gt: () => chain,
        gte: () => chain,
        order: () => chain,
        range: () => chain,
        limit: () => chain,
        then: (
          onFulfilled?: (v: typeof result) => unknown,
          onRejected?: (e: unknown) => unknown
        ) => Promise.resolve(result).then(onFulfilled, onRejected),
      };
      return chain;
    };
    const buildDealClient = (
      leadThreatSource: string | null,
      leadDosafe: number
    ) => ({
      from: (table: string) => {
        if (table === 'v_products_with_merchant_trust') {
          return makeSelectChain([
            {
              id: 'off-unscored-deal',
              cluster_id: 'mp-1',
              merchant_id: HUAWEI_MERCHANT_ID,
              platform: 'shopee',
              title: 'Huawei Watch Fit 3',
              price_current: 1_800_000,
              price_original: 2_500_000,
              stock: 10,
              rating_star: 4.8,
              rating_count: 25,
              url: 'https://shopee.vn/product/1/4817',
              merchant_name: 'Huawei Flagship Store',
              merchant_is_official: true,
              threat_source: leadThreatSource,
              dosafe_risk_score: leadDosafe,
              threat_risk_score: leadDosafe,
              review_risk_score: 0,
              review_risk_breakdown: {},
            },
            {
              id: 'off-peer-1',
              cluster_id: 'mp-1',
              merchant_id: VERIFIED_CLEAN_MERCHANT_ID,
              platform: 'lazada',
              title: 'Peer Offer 1',
              price_current: 2_600_000,
              price_original: 2_700_000,
              stock: 10,
              rating_star: 4.8,
              rating_count: 20,
              url: 'https://www.lazada.vn/products/p-i111.html',
              merchant_name: 'Verified Mall 1',
              merchant_is_official: true,
              threat_source: 'dosafe',
              dosafe_risk_score: 5,
              threat_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 20 },
            },
            {
              id: 'off-peer-2',
              cluster_id: 'mp-1',
              merchant_id: TIKI_MERCHANT_ID,
              platform: 'tiki',
              title: 'Peer Offer 2',
              price_current: 2_700_000,
              price_original: 2_800_000,
              stock: 10,
              rating_star: 4.9,
              rating_count: 30,
              url: 'https://tiki.vn/p-222.html',
              merchant_name: 'Verified Mall 2',
              merchant_is_official: true,
              threat_source: 'dosafe',
              dosafe_risk_score: 5,
              threat_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 30 },
            },
          ]);
        }
        return makeSelectChain([]);
      },
    });
    const dealMaster = {
      id: 'mp-1',
      slug: 'huawei-watch-fit-3',
      name: 'Huawei Watch Fit 3',
      brand: 'Huawei',
      category_id: 'wearables',
      category_slug: 'wearables',
      image_url: null,
      min_price: 1_800_000,
      max_price: 2_700_000,
      merchant_count: 3,
      avg_rating: 4.8,
      total_reviews: 75,
      dosafe_risk_score: null,
      review_risk_score: null,
      risk_score: null,
      trust_score: null,
      is_verified: false,
      updated_at: null,
    } as never;

    const dealRadarUnscored = await getCrossPlatformDealRadar(
      { limit: 10 },
      {
        getMasterProducts: async () => [dealMaster],
        client: buildDealClient(null, 32),
      }
    );
    assert.equal(
      dealRadarUnscored.totalOffersAnalyzed,
      3,
      'Deal Radar fixture must actually load all 3 offers via cluster_id'
    );
    assert.equal(
      dealRadarUnscored.genuineDeals.some(
        (d) => d.merchantName === 'Huawei Flagship Store'
      ),
      false,
      'unscored seller without DOSafe provenance must not be coerced to risk 0 and admitted to genuineDeals'
    );

    const dealRadarVerified = await getCrossPlatformDealRadar(
      { limit: 10 },
      {
        getMasterProducts: async () => [dealMaster],
        client: buildDealClient('dosafe', 5),
      }
    );
    assert.equal(
      dealRadarVerified.genuineDeals.some(
        (d) => d.merchantName === 'Huawei Flagship Store'
      ),
      true,
      'positive control: the exact same offer WITH verified low DOSafe risk must qualify for genuineDeals'
    );

    // 6. High metadata-only pricing risk (> 20 trusted / > 30 genuine deal)
    // must block BOTH official stores (even with dosafe_risk_score: null) and
    // low-review-risk sellers from trusted-merchant and genuine-deal gates,
    // and top-level metadata bait signals must set hasAnyBaitWarning.
    const topMetaBait = extractMerchantBaitSignal(null, {
      dosafe_risk_score: 85,
      reason_codes: ['HIGH_BAIT_PRICE_LISTING_RATIO'],
      bait_price_ratio_pct: 65,
      bait_price_count: 4,
    });
    assert.equal(topMetaBait.hasAnyBaitWarning, true);

    const highPricingLowReviewOffer = mapTrustViewRowToMerchantOffer(
      {
        id: 'off-high-pricing-low-review',
        merchant_id: HUAWEI_MERCHANT_ID,
        platform: 'shopee',
        title: 'Huawei Watch Fit 3',
        price_current: 1_800_000,
        price_original: 2_500_000,
        stock: 10,
        rating_star: 4.9,
        rating_count: 40,
        url: 'https://shopee.vn/product/1/8585',
        merchant_name: 'High Pricing Official',
        merchant_is_official: true,
        threat_source: null,
        dosafe_risk_score: 85,
        threat_risk_score: 85,
        review_risk_score: 5,
        review_risk_breakdown: { total_reviews: 20 },
      },
      undefined,
      {
        dosafe_risk_score: 85,
        algorithm_meta: { algo: 'merchant_dual_risk_v2' },
        reason_codes: ['ELEVATED_FAKE_SALE_RATIO'],
        fake_sale_ratio_pct: 80,
      }
    );
    assert.equal(highPricingLowReviewOffer.merchant.dosafe_risk_score, null);
    assert.equal(highPricingLowReviewOffer.merchant.risk_score, 5);
    assert.equal(highPricingLowReviewOffer.merchant.pricing_risk_score, 85);

    const peerCleanOffer1 = mapTrustViewRowToMerchantOffer({
      id: 'off-peer-clean-1',
      merchant_id: VERIFIED_CLEAN_MERCHANT_ID,
      platform: 'lazada',
      title: 'Huawei Watch Fit 3',
      price_current: 2_600_000,
      price_original: 2_700_000,
      stock: 10,
      rating_star: 4.8,
      rating_count: 20,
      url: 'https://www.lazada.vn/products/p-i701.html',
      merchant_name: 'Clean Mall 1',
      merchant_is_official: true,
      threat_source: 'dosafe',
      dosafe_risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 20 },
    });
    const peerCleanOffer2 = mapTrustViewRowToMerchantOffer({
      id: 'off-peer-clean-2',
      merchant_id: TIKI_MERCHANT_ID,
      platform: 'tiki',
      title: 'Huawei Watch Fit 3',
      price_current: 2_700_000,
      price_original: 2_800_000,
      stock: 10,
      rating_star: 4.9,
      rating_count: 30,
      url: 'https://tiki.vn/p-702.html',
      merchant_name: 'Clean Mall 2',
      merchant_is_official: true,
      threat_source: 'dosafe',
      dosafe_risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 30 },
    });

    const radarBlockedHighPricing = computeCrossPlatformDealRadarFromData(
      [
        {
          master: dealMaster,
          offers: [highPricingLowReviewOffer, peerCleanOffer1, peerCleanOffer2],
        },
      ],
      { limit: 10 }
    );
    assert.equal(
      radarBlockedHighPricing.genuineDeals.some(
        (d) => d.merchantName === 'High Pricing Official'
      ),
      false,
      'seller with low review risk (5) but high pricing risk (85) must not enter genuineDeals'
    );

    const intentDeps = {
      getMasterProducts: async () => [dealMaster],
      getMasterProductOffersBatch: async () =>
        new Map([
          [
            'mp-1',
            [
              {
                ...highPricingLowReviewOffer,
                observed_at: new Date().toISOString(),
              },
              { ...peerCleanOffer1, observed_at: new Date().toISOString() },
              { ...peerCleanOffer2, observed_at: new Date().toISOString() },
            ],
          ],
        ]),
      getItemLinksForMasters: async () => new Map(),
    };
    const baseCriteria = {
      categorySlug: null,
      minPriceVnd: null,
      maxPriceVnd: null,
      minRamGb: null,
      minStorageGb: null,
      brands: [],
      minStars5: null,
      keywords: ['huawei', 'watch', 'fit', '3'],
    };

    const trustedOnlyMatch = await matchShoppingIntent(
      {
        criteria: {
          ...baseCriteria,
          trustedMerchantsOnly: true,
          genuineDealsOnly: false,
        },
        locale: 'en',
        limit: 5,
      },
      intentDeps
    );
    assert.equal(
      trustedOnlyMatch.matches.some(
        (m) => m.bestOffer?.merchantName === 'High Pricing Official'
      ),
      false,
      'official store with pricing_risk_score 85 must be rejected by trustedMerchantsOnly'
    );

    const dealsOnlyMatch = await matchShoppingIntent(
      {
        criteria: {
          ...baseCriteria,
          trustedMerchantsOnly: false,
          genuineDealsOnly: true,
        },
        locale: 'en',
        limit: 5,
      },
      intentDeps
    );
    assert.equal(
      dealsOnlyMatch.matches.some(
        (m) => m.bestOffer?.merchantName === 'High Pricing Official'
      ),
      false,
      'low-review-risk seller with pricing_risk_score 85 must be rejected by genuineDealsOnly'
    );

    // 7. Transient 500 on merchants extras lookup fails closed instead of
    // silently returning pricing_risk: null for cacheable offer reads.
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const table = url.pathname.replace('/rest/v1/', '');
      const offset = Number(url.searchParams.get('offset') ?? 0);
      if (offset > 0) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (table === 'v_products_with_merchant_trust') {
        return new Response(
          JSON.stringify([
            {
              id: 'off-extras-500',
              cluster_id: masterId,
              merchant_id: HUAWEI_MERCHANT_ID,
              platform: 'shopee',
              title: 'Huawei Watch Fit 3',
              price_current: 2_590_000,
              price_original: 3_590_000,
              stock: 10,
              rating_star: 4.9,
              rating_count: 100,
              url: 'https://shopee.vn/product/1/481799',
              merchant_name: 'Huawei Flagship Store',
              merchant_is_official: true,
              threat_source: null,
              dosafe_risk_score: 32,
              review_risk_score: 12,
              review_risk_breakdown: { total_reviews: 20 },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (table === 'merchants') {
        return new Response(
          JSON.stringify({ message: 'merchants read timeout' }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      await assert.rejects(
        () => getMasterProductOffers(masterId),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 8. Combo-cart optimizer and badge aggregator enforce pricing_risk_score
    // (<= 100 - minTrust when known, keeping null unknown-not-rejected) and
    // exclude bait_price_warning sellers even when review_risk_score is low (10).
    const nowIso = new Date().toISOString();
    const comboOpt = optimizeComboCart(
      [
        {
          slug: 'item-a',
          name: 'Item A',
          offers: [
            {
              id: 'o-high-pricing-a',
              platform: 'shopee',
              title: 'Item A',
              price_current: 1_000_000,
              availability: 'in_stock',
              observed_at: nowIso,
              merchant: {
                id: HUAWEI_MERCHANT_ID,
                name: 'High Pricing Shop',
                platform: 'shopee',
                is_official: false,
                risk_score: 10,
                dosafe_risk_score: null,
                pricing_risk_score: 48,
                review_risk_score: 10,
              },
            },
            {
              id: 'o-bait-a',
              platform: 'lazada',
              title: 'Item A',
              price_current: 950_000,
              availability: 'in_stock',
              observed_at: nowIso,
              merchant: {
                id: '55555555-5555-4555-8555-555555554817',
                name: 'Bait Shop',
                platform: 'lazada',
                is_official: false,
                risk_score: 5,
                dosafe_risk_score: 5,
                pricing_risk_score: 10,
                review_risk_score: 5,
                bait_price_warning: true,
              },
            },
            {
              id: 'o-clean-a',
              platform: 'tiki',
              title: 'Item A',
              price_current: 1_200_000,
              availability: 'in_stock',
              observed_at: nowIso,
              merchant: {
                id: VERIFIED_CLEAN_MERCHANT_ID,
                name: 'Clean Store',
                platform: 'tiki',
                is_official: true,
                risk_score: 10,
                dosafe_risk_score: 5,
                pricing_risk_score: null,
                review_risk_score: 10,
              },
            },
          ],
        },
        {
          slug: 'item-b',
          name: 'Item B',
          offers: [
            {
              id: 'o-high-pricing-b',
              platform: 'shopee',
              title: 'Item B',
              price_current: 1_000_000,
              availability: 'in_stock',
              observed_at: nowIso,
              merchant: {
                id: HUAWEI_MERCHANT_ID,
                name: 'High Pricing Shop',
                platform: 'shopee',
                is_official: false,
                risk_score: 10,
                dosafe_risk_score: null,
                pricing_risk_score: 48,
                review_risk_score: 10,
              },
            },
            {
              id: 'o-clean-b',
              platform: 'tiki',
              title: 'Item B',
              price_current: 1_200_000,
              availability: 'in_stock',
              observed_at: nowIso,
              merchant: {
                id: VERIFIED_CLEAN_MERCHANT_ID,
                name: 'Clean Store',
                platform: 'tiki',
                is_official: true,
                risk_score: 10,
                dosafe_risk_score: 5,
                pricing_risk_score: null,
                review_risk_score: 10,
              },
            },
          ],
        },
      ],
      { minTrust: 80 }
    );
    assert.ok(comboOpt.singleStoreBest);
    assert.equal(
      comboOpt.singleStoreBest.allocations.every(
        (a) => a.merchantName === 'Clean Store'
      ),
      true,
      'combo-cart optimizer must reject pricing_risk_score 48 and bait_price_warning while accepting null pricing risk'
    );

    const comboMasters: Record<string, Record<string, unknown>> = {
      'item-a': {
        id: 'mp-a',
        slug: 'item-a',
        name: 'Item A',
        brand: 'Brand',
        category_id: 'smartphones',
        category_slug: 'smartphones',
        min_price: 1_000_000,
        max_price: 1_200_000,
        merchant_count: 2,
      },
      'item-b': {
        id: 'mp-b',
        slug: 'item-b',
        name: 'Item B',
        brand: 'Brand',
        category_id: 'smartphones',
        category_slug: 'smartphones',
        min_price: 1_000_000,
        max_price: 1_200_000,
        merchant_count: 2,
      },
    };
    const comboResponse = await executeComboCartOptimization(
      { items: ['item-a', 'item-b'], minTrust: 80 },
      {
        resolveWatchlistSlug: async () => null,
        getCachedMasterProductBySlug: async (slug) =>
          (comboMasters[slug] ?? null) as never,
        getCachedCategorySlugById: async () =>
          new Map([['smartphones', 'smartphones']]),
        getMasterProductOffersBatch: async () =>
          new Map([
            [
              'mp-a',
              [
                {
                  id: 'o-bait-norev-a',
                  platform: 'shopee',
                  title: 'Item A',
                  price_current: 1_000_000,
                  price_original: 1_200_000,
                  stock: 5,
                  rating_star: 4.5,
                  rating_count: 10,
                  url: 'https://shopee.vn/product/1/1001',
                  availability: 'in_stock',
                  observed_at: nowIso,
                  merchant: {
                    id: HUAWEI_MERCHANT_ID,
                    name: 'Bait No-Review Shop',
                    platform: 'shopee',
                    is_official: false,
                    rating_star: 4.5,
                    follower_count: 500,
                    location: 'HCM',
                    risk_score: 10,
                    dosafe_risk_score: 5,
                    pricing_risk_score: 48,
                    review_risk_score: 0,
                    review_risk_breakdown: {
                      reason_codes: ['HIGH_BAIT_PRICE_LISTING_RATIO'],
                      bait_price_count: 3,
                    },
                    bait_price_warning: true,
                  },
                },
                {
                  id: 'o-ok-a',
                  platform: 'tiki',
                  title: 'Item A',
                  price_current: 1_200_000,
                  price_original: 1_250_000,
                  stock: 5,
                  rating_star: 4.9,
                  rating_count: 20,
                  url: 'https://tiki.vn/p-1002.html',
                  availability: 'in_stock',
                  observed_at: nowIso,
                  merchant: {
                    id: VERIFIED_CLEAN_MERCHANT_ID,
                    name: 'Clean Store',
                    platform: 'tiki',
                    is_official: true,
                    rating_star: 4.9,
                    follower_count: 10_000,
                    location: 'HCM',
                    risk_score: 10,
                    dosafe_risk_score: 5,
                    pricing_risk_score: 8,
                    review_risk_score: 10,
                    review_risk_breakdown: { total_reviews: 20 },
                  },
                },
              ],
            ],
            [
              'mp-b',
              [
                {
                  id: 'o-ok-b',
                  platform: 'tiki',
                  title: 'Item B',
                  price_current: 1_200_000,
                  price_original: 1_250_000,
                  stock: 5,
                  rating_star: 4.9,
                  rating_count: 20,
                  url: 'https://tiki.vn/p-1003.html',
                  availability: 'in_stock',
                  observed_at: nowIso,
                  merchant: {
                    id: VERIFIED_CLEAN_MERCHANT_ID,
                    name: 'Clean Store',
                    platform: 'tiki',
                    is_official: true,
                    rating_star: 4.9,
                    follower_count: 10_000,
                    location: 'HCM',
                    risk_score: 10,
                    dosafe_risk_score: 5,
                    pricing_risk_score: 8,
                    review_risk_score: 10,
                    review_risk_breakdown: { total_reviews: 20 },
                  },
                },
              ],
            ],
          ]),
        getCachedMerchantProfileById: async () => null,
      }
    );
    assert.equal(comboResponse.ok, true);
    if (comboResponse.ok) {
      // Bait/high-pricing shop must be excluded from plans at minTrust=80.
      assert.equal(
        comboResponse.data.merchantBadges.some(
          (b) => b.merchantId === HUAWEI_MERCHANT_ID
        ),
        false
      );
      const cleanBadge = comboResponse.data.merchantBadges.find(
        (b) => b.merchantId === VERIFIED_CLEAN_MERCHANT_ID
      );
      assert.ok(cleanBadge);
      assert.equal(cleanBadge.pricingRiskScore, 8);
    }

    // When a merchant is selected (minTrust=0) and another offer from that
    // same merchant carries bait reason codes with no analysed reviews, its
    // trustBadge MUST still expose pricingRiskScore AND fail with
    // bait_price_pattern_detected.
    const comboRelaxed = await executeComboCartOptimization(
      { items: ['item-a', 'item-b'], minTrust: 0 },
      {
        resolveWatchlistSlug: async () => null,
        getCachedMasterProductBySlug: async (slug) =>
          (comboMasters[slug] ?? null) as never,
        getCachedCategorySlugById: async () =>
          new Map([['smartphones', 'smartphones']]),
        getMasterProductOffersBatch: async () =>
          new Map([
            [
              'mp-a',
              [
                {
                  id: 'o-mixed-a',
                  platform: 'shopee',
                  title: 'Item A',
                  price_current: 1_000_000,
                  price_original: 1_200_000,
                  stock: 5,
                  rating_star: 4.5,
                  rating_count: 10,
                  url: 'https://shopee.vn/product/1/2001',
                  availability: 'in_stock',
                  observed_at: nowIso,
                  merchant: {
                    id: HUAWEI_MERCHANT_ID,
                    name: 'Mixed Signal Shop',
                    platform: 'shopee',
                    is_official: false,
                    rating_star: 4.5,
                    follower_count: 500,
                    location: 'HCM',
                    risk_score: 10,
                    dosafe_risk_score: 5,
                    pricing_risk_score: 48,
                    review_risk_score: 0,
                    review_risk_breakdown: {},
                  },
                },
                {
                  id: 'o-mixed-a-bait-sibling',
                  platform: 'shopee',
                  title: 'Item A Bundle',
                  price_current: 1_050_000,
                  price_original: 1_200_000,
                  stock: 5,
                  rating_star: 4.5,
                  rating_count: 10,
                  url: 'https://shopee.vn/product/1/2002',
                  availability: 'in_stock',
                  observed_at: nowIso,
                  merchant: {
                    id: HUAWEI_MERCHANT_ID,
                    name: 'Mixed Signal Shop',
                    platform: 'shopee',
                    is_official: false,
                    rating_star: 4.5,
                    follower_count: 500,
                    location: 'HCM',
                    risk_score: 10,
                    dosafe_risk_score: 5,
                    pricing_risk_score: 48,
                    review_risk_score: 0,
                    review_risk_breakdown: {
                      reason_codes: ['HIGH_BAIT_PRICE_LISTING_RATIO'],
                      bait_price_count: 3,
                    },
                    bait_price_warning: true,
                  },
                },
              ],
            ],
            [
              'mp-b',
              [
                {
                  id: 'o-mixed-b',
                  platform: 'shopee',
                  title: 'Item B',
                  price_current: 1_100_000,
                  price_original: 1_200_000,
                  stock: 5,
                  rating_star: 4.5,
                  rating_count: 10,
                  url: 'https://shopee.vn/product/1/2003',
                  availability: 'in_stock',
                  observed_at: nowIso,
                  merchant: {
                    id: HUAWEI_MERCHANT_ID,
                    name: 'Mixed Signal Shop',
                    platform: 'shopee',
                    is_official: false,
                    rating_star: 4.5,
                    follower_count: 500,
                    location: 'HCM',
                    risk_score: 10,
                    dosafe_risk_score: 5,
                    pricing_risk_score: 48,
                    review_risk_score: 0,
                    review_risk_breakdown: {},
                  },
                },
              ],
            ],
          ]),
        getCachedMerchantProfileById: async () => null,
      }
    );
    assert.equal(comboRelaxed.ok, true);
    if (comboRelaxed.ok) {
      const mixedBadge = comboRelaxed.data.merchantBadges.find(
        (b) => b.merchantId === HUAWEI_MERCHANT_ID
      );
      assert.ok(mixedBadge);
      assert.equal(mixedBadge.pricingRiskScore, 48);
      assert.equal(mixedBadge.verifiedSafe, false);
      assert.ok(
        mixedBadge.failedReasons.includes('bait_price_pattern_detected'),
        'combo-cart badge must carry bait_price_pattern_detected even when seller has no analysed reviews'
      );
    }

    // 9. Deal Radar must exclude a bait-flagged seller even when pricing risk
    // is <= 30 (25) and review risk is low (5), AND withPublicReviewRisk must
    // strip legacy dosafe_risk_score from public review_risk_breakdown.
    const baitLowScoreOffer = mapTrustViewRowToMerchantOffer({
      id: 'off-bait-low-score',
      merchant_id: HUAWEI_MERCHANT_ID,
      platform: 'shopee',
      title: 'Huawei Watch Fit 3',
      price_current: 1_800_000,
      price_original: 2_500_000,
      stock: 10,
      rating_star: 4.8,
      rating_count: 25,
      url: 'https://shopee.vn/product/1/2525',
      merchant_name: 'Low-Score Bait Shop',
      merchant_is_official: false,
      threat_source: 'dosafe',
      dosafe_risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: {
        total_reviews: 20,
        dosafe_risk_score: 25,
        algorithm_meta: { algo: 'merchant_dual_risk_v2' },
        reason_codes: ['HIGH_BAIT_PRICE_LISTING_RATIO'],
        bait_price_count: 3,
        bait_price_ratio_pct: 40,
      },
    });
    assert.equal(baitLowScoreOffer.merchant.pricing_risk_score, 25);
    assert.equal(baitLowScoreOffer.merchant.risk_score, 5);
    assert.equal(baitLowScoreOffer.merchant.bait_price_warning, true);

    const radarBlocksBaitLowScore = computeCrossPlatformDealRadarFromData(
      [
        {
          master: dealMaster,
          offers: [baitLowScoreOffer, peerCleanOffer1, peerCleanOffer2],
        },
      ],
      { limit: 10 }
    );
    assert.equal(
      radarBlocksBaitLowScore.genuineDeals.some(
        (d) => d.merchantName === 'Low-Score Bait Shop'
      ),
      false,
      'Deal Radar must reject a bait-flagged seller even with pricing_risk_score 25 and review_risk_score 5'
    );

    const sanitizedPublicMerchant = withPublicReviewRisk({
      id: HUAWEI_MERCHANT_ID,
      name: 'Legacy Breakdown Shop',
      dosafe_risk_score: null,
      dosafe_risk_known: false,
      review_risk_score: 12,
      review_risk_breakdown: {
        total_reviews: 15,
        dosafe_risk_score: 32,
        algorithm_meta: { algo: 'merchant_dual_risk_v2' },
        reason_codes: ['ELEVATED_FAKE_SALE_RATIO'],
        fake_sale_ratio_pct: 53.3,
      },
    });
    assert.equal(sanitizedPublicMerchant.dosafe_risk_score, null);
    assert.equal(sanitizedPublicMerchant.pricing_risk_score, 32);
    assert.equal(
      Object.hasOwn(
        (sanitizedPublicMerchant.review_risk_breakdown ?? {}) as Record<
          string,
          unknown
        >,
        'dosafe_risk_score'
      ),
      false,
      'withPublicReviewRisk must strip legacy dosafe_risk_score from review_risk_breakdown'
    );

    // 10. getMasterProductOffersBatch merges community bait summaries (same as
    // getMasterProductOffers).
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const table = url.pathname.replace('/rest/v1/', '');
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const ok = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (offset > 0) return ok([]);
      if (table === 'v_products_with_merchant_trust') {
        return ok([
          {
            id: 'off-batch-bait',
            cluster_id: masterId,
            merchant_id: HUAWEI_MERCHANT_ID,
            platform: 'shopee',
            title: 'Huawei Watch Fit 3',
            price_current: 2_590_000,
            price_original: 3_590_000,
            stock: 10,
            rating_star: 4.9,
            rating_count: 100,
            url: 'https://shopee.vn/product/1/481788',
            merchant_name: 'Community Bait Shop',
            merchant_is_official: false,
            threat_source: 'dosafe',
            dosafe_risk_score: 5,
            review_risk_score: 5,
            review_risk_breakdown: { total_reviews: 20 },
          },
        ]);
      }
      if (table === 'merchants') {
        return ok([
          { id: HUAWEI_MERCHANT_ID, follower_count: 100, metadata: {} },
        ]);
      }
      if (table === 'products') {
        return ok([
          {
            id: 'off-batch-bait',
            availability: 'in_stock',
            last_crawled_at: nowIso,
          },
        ]);
      }
      if (table === 'rpc/get_merchant_bait_report_summary') {
        return ok([
          {
            merchant_id: HUAWEI_MERCHANT_ID,
            unique_reporters_90d: 4,
            messaged_oos_reporters_90d: 2,
            quoted_higher_reporters_90d: 1,
            bait_switch_reporters_90d: 1,
            total_reports_90d: 4,
            last_reported_at: nowIso,
          },
        ]);
      }
      return ok([]);
    }) as typeof fetch;

    try {
      const batchWithBait =
        (await getMasterProductOffersBatch([masterId])).get(masterId) ?? [];
      assert.equal(batchWithBait.length, 1);
      assert.equal(
        batchWithBait[0]?.merchant.bait_price_warning,
        true,
        'getMasterProductOffersBatch must merge community bait report summaries'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 11. Extension lookup (`lookupExtensionProduct`) preserves bait_price_warning
    // through normalizeOfferMerchantRecord for BOTH community-flagged sellers AND
    // unscored sellers (no stored review risk), surfacing merchantProfile.bait_price_warning === true
    // and preventing genuine_all_time_low / best_market_deal in radarSignal.
    const emptySelectChain = () => {
      const res = { data: [], error: null };
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        ilike: () => chain,
        in: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: () => Promise.resolve({ data: null, error: null }),
        then: (
          onFulfilled?: (v: typeof res) => unknown,
          onRejected?: (e: unknown) => unknown
        ) => Promise.resolve(res).then(onFulfilled, onRejected),
      };
      return chain;
    };
    const fakeExtClient = {
      from: () => emptySelectChain(),
      rpc: async () => ({ data: [], error: null }),
    };

    globalThis.fetch = (async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    try {
      for (const variant of ['community_flagged', 'unscored_bait'] as const) {
        const targetOffer =
          variant === 'community_flagged'
            ? {
                ...mapTrustViewRowToMerchantOffer({
                  id: 'off-ext-comm-bait',
                  merchant_id: HUAWEI_MERCHANT_ID,
                  platform: 'shopee',
                  title: 'Huawei Watch Fit 3',
                  price_current: 1_800_000,
                  price_original: 2_500_000,
                  stock: 10,
                  rating_star: 4.8,
                  rating_count: 25,
                  url: 'https://shopee.vn/product/1/9901',
                  merchant_name: 'Community Bait Mall',
                  merchant_is_official: false,
                  threat_source: 'dosafe',
                  dosafe_risk_score: 5,
                  review_risk_score: 5,
                  review_risk_breakdown: { total_reviews: 20 },
                }),
                merchant: {
                  ...mapTrustViewRowToMerchantOffer({
                    id: 'off-ext-comm-bait',
                    merchant_id: HUAWEI_MERCHANT_ID,
                    platform: 'shopee',
                    title: 'Huawei Watch Fit 3',
                    price_current: 1_800_000,
                    price_original: 2_500_000,
                    stock: 10,
                    rating_star: 4.8,
                    rating_count: 25,
                    url: 'https://shopee.vn/product/1/9901',
                    merchant_name: 'Community Bait Mall',
                    merchant_is_official: false,
                    threat_source: 'dosafe',
                    dosafe_risk_score: 5,
                    review_risk_score: 5,
                    review_risk_breakdown: { total_reviews: 20 },
                  }).merchant,
                  bait_price_warning: true,
                },
                observed_at: nowIso,
              }
            : {
                ...mapTrustViewRowToMerchantOffer(
                  {
                    id: 'off-ext-unscored-bait',
                    merchant_id: HUAWEI_MERCHANT_ID,
                    platform: 'shopee',
                    title: 'Huawei Watch Fit 3',
                    price_current: 1_800_000,
                    price_original: 2_500_000,
                    stock: 10,
                    rating_star: 4.8,
                    rating_count: 25,
                    url: 'https://shopee.vn/product/1/9901',
                    merchant_name: 'Unscored Bait Mall',
                    merchant_is_official: false,
                    threat_source: 'dosafe',
                    dosafe_risk_score: 5,
                    review_risk_score: 0,
                    review_risk_breakdown: {},
                  },
                  undefined,
                  {
                    dosafe_risk_score: 25,
                    algorithm_meta: { algo: 'merchant_dual_risk_v2' },
                    reason_codes: ['HIGH_BAIT_PRICE_LISTING_RATIO'],
                    bait_price_count: 3,
                  }
                ),
                observed_at: nowIso,
              };

        const extRes = await lookupExtensionProduct(
          {
            url: 'https://shopee.vn/product/1/9901',
            platform: 'shopee',
            title: 'Huawei Watch Fit 3',
            price: 1_800_000,
            originalPrice: 2_500_000,
          },
          {
            getRateClient: () => fakeExtClient as never,
            getCategorySlugMap: async () =>
              new Map([['wearables', 'wearables']]),
            getMasterProducts: async () => [dealMaster],
            getMasterProductBySlug: async () => dealMaster,
            getMasterProductOffers: async () => [
              targetOffer,
              { ...peerCleanOffer1, observed_at: nowIso },
              { ...peerCleanOffer2, observed_at: nowIso },
            ],
            getMasterProductPriceHistory: async () =>
              ({
                byOffer: [],
                lowestEverPrice: 1_800_000,
                lowestEverDate: nowIso,
                lowestEverMerchant: 'Mall',
                highestEverPrice: 2_700_000,
                medianPrice: 2_600_000,
                totalPoints: 0,
                windowDays: 90,
              }) as never,
            getMasterProductReviews: async () => [],
            getMasterProductReviewSummary: async () =>
              ({
                totalReviews: 0,
                averageRating: 0,
                verifiedPurchasePct: 0,
                seedingRiskPct: 0,
                authenticPct: 100,
                topPros: [],
                topCons: [],
                recentFlags: [],
              }) as never,
            getMerchantsList: async () =>
              [
                {
                  id: HUAWEI_MERCHANT_ID,
                  name:
                    variant === 'community_flagged'
                      ? 'Community Bait Mall'
                      : 'Unscored Bait Mall',
                  platform: 'shopee',
                  is_official: false,
                  rating_star: 4.8,
                  dosafe_risk_score: 5,
                  dosafe_threat_source: 'dosafe',
                  pricing_risk_score: variant === 'unscored_bait' ? 25 : null,
                  pricing_risk_reasons:
                    variant === 'unscored_bait'
                      ? ['HIGH_BAIT_PRICE_LISTING_RATIO']
                      : [],
                  review_risk_score: variant === 'community_flagged' ? 5 : null,
                  review_risk_breakdown: null,
                  product_count: 1,
                  avg_product_rating: 4.8,
                  shop_url: 'https://shopee.vn/bait-mall',
                },
              ] as never,
          }
        );

        assert.equal(
          extRes.matchStatus,
          'exact_listing',
          `${variant}: lookup must match master via exact_listing`
        );
        assert.equal(
          (
            extRes.matchedOffer?.merchant as
              { bait_price_warning?: boolean } | undefined
          )?.bait_price_warning,
          true,
          `${variant}: matchedOffer.merchant must preserve bait_price_warning`
        );
        assert.equal(
          (extRes.merchantProfile as { bait_price_warning?: boolean } | null)
            ?.bait_price_warning,
          true,
          `${variant}: merchantProfile must preserve bait_price_warning`
        );
        assert.equal(
          extRes.radarSignal?.genuineDeal,
          null,
          `${variant}: bait-flagged seller must never be emitted as genuineDeal in radarSignal`
        );
      }
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 12. Regression guards for round-7 critical review findings:
    // (a) extractMerchantBaitSignal merges review_risk_breakdown + merchants.metadata
    //     so non-bait codes in review_risk_breakdown never mask bait flags in metadata.
    const mergedBait = extractMerchantBaitSignal(
      {
        reason_codes: ['ELEVATED_FAKE_SALE_RATIO'],
        fake_sale_ratio_pct: 52,
      },
      {
        dosafe_risk_score: 28,
        algorithm_meta: { algo: 'merchant_dual_risk_v2' },
        reason_codes: ['HIGH_BAIT_PRICE_LISTING_RATIO'],
        bait_price_count: 4,
        bait_price_ratio_pct: 40,
      }
    );
    assert.equal(mergedBait.hasHighBaitPriceRatio, true);
    assert.equal(mergedBait.hasAnyBaitWarning, true);
    assert.equal(mergedBait.baitPriceCount, 4);

    // (b) getItemUnknownVariantOffers merges community bait summaries just like
    //     getMasterProductOffers and getMasterProductOffersBatch.
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes('/rest/v1/products')) {
        if (url.includes('offset=1') || url.includes('offset=2')) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify([
            {
              id: 'off-unk-1',
              availability: 'in_stock',
            },
          ]),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'content-range': '0-0/1',
            },
          }
        );
      }
      if (url.includes('/rest/v1/v_products_with_merchant_trust')) {
        if (url.includes('offset=1') || url.includes('offset=2')) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify([
            {
              id: 'off-unk-1',
              cluster_id: null,
              merchant_id: HUAWEI_MERCHANT_ID,
              platform: 'shopee',
              title: 'Huawei Watch Fit 3 Unknown Size',
              price_current: 2_100_000,
              price_original: 2_800_000,
              stock: 5,
              rating_star: 4.8,
              rating_count: 15,
              url: 'https://shopee.vn/product/1/unk-1',
              merchant_name: 'Unknown Variant Bait Shop',
              merchant_is_official: false,
              threat_source: 'dosafe',
              dosafe_risk_score: 5,
              review_risk_score: 8,
              review_risk_breakdown: { total_reviews: 15 },
            },
          ]),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'content-range': '0-0/1',
            },
          }
        );
      }
      if (url.includes('/rest/v1/merchants')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/rpc/get_merchant_bait_report_summary')) {
        return new Response(
          JSON.stringify([
            {
              merchant_id: HUAWEI_MERCHANT_ID,
              unique_reporters_90d: 4,
              messaged_oos_count: 2,
              quoted_higher_count: 2,
              bait_switch_count: 0,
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

    try {
      const unkOffers = await getItemUnknownVariantOffers(
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa4817'
      );
      assert.equal(unkOffers.length, 1);
      assert.equal(
        unkOffers[0]?.merchant.bait_price_warning,
        true,
        'getItemUnknownVariantOffers must merge community bait summaries'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    // (c) Client-backed Deal Radar (`fetchOffersBatchFromClient`):
    //   - fails closed on missing v_products_with_merchant_trust (never falls back to products)
    //   - hydrates merchants.metadata so metadata pricing risk > 30 / bait flags exclude seller
    //   - never promotes unverified bare risk_score without threat_source provenance
    const dealMasterInfo = dealMaster as unknown as {
      id: string;
      category_id: string;
    };
    const makeDealClient = (opts: {
      missingTrustView?: boolean;
      bareRiskOnly?: boolean;
      highPricingMetadata?: boolean;
    }) => ({
      rpc: async (fn: string) =>
        fn === 'search_master_products'
          ? { data: [dealMaster], error: null }
          : { data: [], error: null },
      from: (table: string) => {
        const resultForTable = () => {
          if (table === 'master_products') {
            return { data: [dealMaster], error: null };
          }
          if (table === 'categories') {
            return {
              data: [{ id: dealMasterInfo.category_id, slug: 'wearables' }],
              error: null,
            };
          }
          if (table === 'v_products_with_merchant_trust') {
            if (opts.missingTrustView) {
              return {
                data: null,
                error: { code: '42P01', message: 'relation does not exist' },
              };
            }
            return {
              data: [
                {
                  id: 'client-cheap',
                  cluster_id: dealMasterInfo.id,
                  merchant_id: HUAWEI_MERCHANT_ID,
                  platform: 'shopee',
                  title: 'Huawei Watch Fit 3',
                  price_current: 1_900_000,
                  price_original: 2_600_000,
                  url: 'https://shopee.vn/product/1/c1',
                  merchant_name: 'Client Risky Shop',
                  merchant_is_official: false,
                  ...(opts.bareRiskOnly
                    ? { risk_score: 5 }
                    : {
                        threat_source: 'dosafe',
                        dosafe_risk_score: 5,
                        review_risk_score: 5,
                        review_risk_breakdown: { total_reviews: 20 },
                      }),
                },
                {
                  id: 'client-peer-1',
                  cluster_id: dealMasterInfo.id,
                  merchant_id: VERIFIED_CLEAN_MERCHANT_ID,
                  platform: 'tiki',
                  title: 'Huawei Watch Fit 3',
                  price_current: 2_600_000,
                  price_original: 2_800_000,
                  url: 'https://tiki.vn/product/c2',
                  merchant_name: 'Clean Tiki',
                  merchant_is_official: true,
                  threat_source: 'dosafe',
                  dosafe_risk_score: 5,
                  review_risk_score: 5,
                  review_risk_breakdown: { total_reviews: 20 },
                },
                {
                  id: 'client-peer-2',
                  cluster_id: dealMasterInfo.id,
                  merchant_id: TIKI_MERCHANT_ID,
                  platform: 'lazada',
                  title: 'Huawei Watch Fit 3',
                  price_current: 2_700_000,
                  price_original: 2_900_000,
                  url: 'https://lazada.vn/product/c3',
                  merchant_name: 'Clean Lazada',
                  merchant_is_official: true,
                  threat_source: 'dosafe',
                  dosafe_risk_score: 5,
                  review_risk_score: 5,
                  review_risk_breakdown: { total_reviews: 20 },
                },
              ],
              error: null,
            };
          }
          if (table === 'merchants' && opts.highPricingMetadata) {
            return {
              data: [
                {
                  id: HUAWEI_MERCHANT_ID,
                  metadata: HUAWEI_PRICING_METADATA,
                },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        };
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          order: () => chain,
          limit: () => chain,
          then: (
            onFulfilled?: (v: unknown) => unknown,
            onRejected?: (e: unknown) => unknown
          ) => Promise.resolve(resultForTable()).then(onFulfilled, onRejected),
        };
        return chain;
      },
    });

    await assert.rejects(
      () =>
        getCrossPlatformDealRadar(
          { limit: 10 },
          { client: makeDealClient({ missingTrustView: true }) as never }
        ),
      RateDataUnavailableError,
      'client-backed Deal Radar must fail closed when v_products_with_merchant_trust is missing'
    );

    const dealWithBareRiskOnly = await getCrossPlatformDealRadar(
      { limit: 10 },
      { client: makeDealClient({ bareRiskOnly: true }) as never }
    );
    assert.equal(
      dealWithBareRiskOnly.genuineDeals.length,
      0,
      'client-backed Deal Radar must not treat unverified bare risk_score without threat_source as low-risk'
    );

    const dealWithCleanClient = await getCrossPlatformDealRadar(
      { limit: 10 },
      { client: makeDealClient({}) as never }
    );
    assert.equal(
      dealWithCleanClient.genuineDeals.length,
      1,
      'client-backed Deal Radar positive control: clean DOSafe-verified seller with clean pricing metadata qualifies as genuineDeal'
    );

    const dealWithHighPricingMeta = await getCrossPlatformDealRadar(
      { limit: 10 },
      { client: makeDealClient({ highPricingMetadata: true }) as never }
    );
    assert.equal(
      dealWithHighPricingMeta.genuineDeals.length,
      0,
      'client-backed Deal Radar must hydrate merchants.metadata and exclude sellers with pricingRisk > 30'
    );

    // (d) Real end-to-end MCP optimize_combo_cart output preserves pricing_risk_score
    // from badge.pricingRiskScore (never null when the seller has a known pricing score).
    const mcpComboReq = new Request('https://rate.vn/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4818,
        method: 'tools/call',
        params: {
          name: 'optimize_combo_cart',
          arguments: {
            items: ['huawei-watch-fit-3', 'apple-airpods-pro-2'],
            minTrust: 40,
          },
        },
      }),
    });
    const mcpComboMasterA = {
      id: 'aaaa1111-1111-4111-8111-111111114818',
      slug: 'huawei-watch-fit-3',
      name: 'Huawei Watch Fit 3',
      brand: 'Huawei',
      model: 'Watch Fit 3',
      category_id: 'cat-wearables',
      category_slug: 'wearables',
      min_price: 2_000_000,
      max_price: 2_500_000,
      merchant_count: 1,
      status: 'published',
    };
    const mcpComboMasterB = {
      id: 'bbbb2222-2222-4222-8222-222222224818',
      slug: 'apple-airpods-pro-2',
      name: 'Apple AirPods Pro 2',
      brand: 'Apple',
      model: 'AirPods Pro 2',
      category_id: 'cat-audio',
      category_slug: 'headphones',
      min_price: 5_000_000,
      max_price: 5_500_000,
      merchant_count: 1,
      status: 'published',
    };
    const mcpComboMerchant = {
      id: HUAWEI_MERCHANT_ID,
      name: 'High Pricing Risk Mall',
      platform: 'shopee',
      is_official: false,
      risk_score: 5,
      dosafe_risk_score: 5,
      pricing_risk_score: 48,
      pricing_risk: {
        score: 48,
        source: 'rate_pricing_heuristics',
        algo: 'merchant_dual_risk_v2',
        reason_codes: ['ELEVATED_FAKE_SALE_RATIO'],
      },
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 25 },
    };
    const mcpComboRes = await handleMcpHttpPost(mcpComboReq, {
      readers: {
        getCachedMasterProductBySlug: async (slug: string) =>
          (slug === 'huawei-watch-fit-3'
            ? mcpComboMasterA
            : slug === 'apple-airpods-pro-2'
              ? mcpComboMasterB
              : null) as never,
        getMasterProductOffersBatch: async () =>
          new Map([
            [
              mcpComboMasterA.id,
              [
                {
                  id: 'mcp-combo-off-a',
                  platform: 'shopee',
                  title: 'Huawei Watch Fit 3',
                  price_current: 2_000_000,
                  price_original: 2_500_000,
                  stock: 5,
                  availability: 'in_stock',
                  url: 'https://shopee.vn/product/1/4818a',
                  observed_at: nowIso,
                  merchant: mcpComboMerchant,
                },
              ],
            ],
            [
              mcpComboMasterB.id,
              [
                {
                  id: 'mcp-combo-off-b',
                  platform: 'shopee',
                  title: 'Apple AirPods Pro 2',
                  price_current: 5_000_000,
                  price_original: 5_500_000,
                  stock: 5,
                  availability: 'in_stock',
                  url: 'https://shopee.vn/product/1/4818b',
                  observed_at: nowIso,
                  merchant: mcpComboMerchant,
                },
              ],
            ],
          ]) as never,
        getCachedMerchantProfileById: async () => null,
        getCachedCategorySlugById: async (id: string) =>
          id === 'cat-audio' ? 'headphones' : 'wearables',
      } as never,
    });
    const mcpComboJson = (await mcpComboRes.json()) as {
      result?: {
        structuredContent?: {
          merchant_badges?: Array<{
            merchant_id?: string | null;
            signals?: {
              dosafe_risk_score?: number | null;
              pricing_risk_score?: number | null;
            };
          }>;
        };
      };
    };
    const mcpBadge =
      mcpComboJson.result?.structuredContent?.merchant_badges?.[0];
    assert.equal(mcpBadge?.merchant_id, HUAWEI_MERCHANT_ID);
    assert.equal(mcpBadge?.signals?.dosafe_risk_score, 5);
    assert.equal(
      mcpBadge?.signals?.pricing_risk_score,
      48,
      'MCP optimize_combo_cart badge must emit pricing_risk_score from badge.pricingRiskScore'
    );

    // (e) Merchant Directory bait gate end-to-end:
    //   getMerchantsList -> toPublicMerchantDirectoryPage -> sanitizeMerchantDirectoryItem
    //   -> evaluateMerchantDirectoryTrustBadge denies verified_safe for a low-DOSafe
    //   bait seller while granting verified_safe to the clean positive control.
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes('/rest/v1/merchants')) {
        if (url.includes('offset=2')) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify([
            {
              id: HUAWEI_MERCHANT_ID,
              platform: 'shopee',
              platform_shop_id: 'bait-shop',
              name: 'Low DOSafe Bait Shop',
              slug: 'low-dosafe-bait-shop',
              url: 'https://shopee.vn/low-dosafe-bait-shop',
              is_official: true,
              rating_star: 4.9,
              follower_count: 50_000,
              location: 'HCM',
              risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: {
                total_reviews: 40,
                authentic_count: 38,
                coin_spam_count: 2,
                seeding_fake_count: 0,
                sabotage_or_bombing_count: 0,
                suspicious_ratio_pct: 5,
              },
              metadata: {
                dosafe_risk_score: 25,
                algorithm_meta: { algo: 'merchant_dual_risk_v2' },
                reason_codes: ['HIGH_BAIT_PRICE_LISTING_RATIO'],
                bait_price_count: 4,
                bait_price_ratio_pct: 40,
              },
              updated_at: nowIso,
            },
            {
              id: VERIFIED_CLEAN_MERCHANT_ID,
              platform: 'shopee',
              platform_shop_id: 'clean-shop',
              name: 'Verified Clean Shop',
              slug: 'verified-clean-shop',
              url: 'https://shopee.vn/verified-clean-shop',
              is_official: true,
              rating_star: 4.9,
              follower_count: 50_000,
              location: 'HCM',
              risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: {
                total_reviews: 40,
                authentic_count: 38,
                coin_spam_count: 2,
                seeding_fake_count: 0,
                sabotage_or_bombing_count: 0,
                suspicious_ratio_pct: 5,
              },
              metadata: {},
              updated_at: nowIso,
            },
          ]),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'content-range': '0-1/2',
            },
          }
        );
      }
      if (url.includes('/rest/v1/products')) {
        if (url.includes('offset=2')) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify([
            {
              id: 'dir-prod-1',
              merchant_id: HUAWEI_MERCHANT_ID,
              price_current: 2_000_000,
              availability: 'in_stock',
            },
            {
              id: 'dir-prod-2',
              merchant_id: VERIFIED_CLEAN_MERCHANT_ID,
              price_current: 2_500_000,
              availability: 'in_stock',
            },
          ]),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'content-range': '0-1/2',
            },
          }
        );
      }
      if (url.includes('/rest/v1/v_products_with_merchant_trust')) {
        if (url.includes('offset=2')) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify([
            {
              merchant_id: HUAWEI_MERCHANT_ID,
              threat_source: 'dosafe',
              dosafe_risk_score: 5,
            },
            {
              merchant_id: VERIFIED_CLEAN_MERCHANT_ID,
              threat_source: 'dosafe',
              dosafe_risk_score: 5,
            },
          ]),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'content-range': '0-1/2',
            },
          }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const dirList = await getMerchantsList();
      const baitMerchant = dirList.find((m) => m.id === HUAWEI_MERCHANT_ID);
      const cleanMerchant = dirList.find(
        (m) => m.id === VERIFIED_CLEAN_MERCHANT_ID
      );
      assert.equal(baitMerchant?.bait_price_warning, true);
      assert.equal(cleanMerchant?.bait_price_warning, undefined);

      const projectedPage = toPublicMerchantDirectoryPage({
        items: dirList.map((m) => ({
          ...m,
          activeFakeDiscountCount: 0,
        })),
        matched: dirList.length,
        offset: 0,
      });
      const projectedBait = sanitizeMerchantDirectoryItem(
        projectedPage.items.find((m) => m.id === HUAWEI_MERCHANT_ID)
      );
      const projectedClean = sanitizeMerchantDirectoryItem(
        projectedPage.items.find((m) => m.id === VERIFIED_CLEAN_MERCHANT_ID)
      );
      assert.equal(projectedBait?.bait_price_warning, true);
      assert.equal(projectedClean?.bait_price_warning, undefined);

      const emptyRadar = {
        generatedAt: nowIso,
        categoryFilter: 'all' as const,
        totalClustersAnalyzed: 0,
        totalOffersAnalyzed: 0,
        totalMerchantsAnalyzed: 0,
        genuineDeals: [],
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      };
      const baitBadge = evaluateMerchantDirectoryTrustBadge(
        projectedBait!,
        emptyRadar
      );
      const cleanBadge = evaluateMerchantDirectoryTrustBadge(
        projectedClean!,
        emptyRadar
      );
      assert.equal(
        baitBadge.verifiedSafe,
        false,
        'Directory must deny verifiedSafe to a bait-flagged seller even with low DOSafe/review risk'
      );
      assert.ok(
        baitBadge.failedReasons.includes('bait_price_pattern_detected'),
        'Directory badge failure reason must explicitly cite bait_price_pattern_detected'
      );
      assert.equal(
        cleanBadge.verifiedSafe,
        true,
        'Directory positive control: clean verified seller passes verifiedSafe'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    // (f) fetchMerchantBaitReportSummaries({ failClosed: true }) throws
    // RateDataUnavailableError on 5xx while tolerating missing-RPC PGRST202.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: '57014', message: 'db timeout' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    try {
      await assert.rejects(
        () =>
          fetchMerchantBaitReportSummaries([HUAWEI_MERCHANT_ID], {
            failClosed: true,
          }),
        RateDataUnavailableError,
        'failClosed bait summary lookup must throw on 5xx RPC errors'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          code: 'PGRST202',
          message: 'Could not find the function',
        }),
        { status: 404, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;
    try {
      const missingRpcMap = await fetchMerchantBaitReportSummaries(
        [HUAWEI_MERCHANT_ID],
        { failClosed: true }
      );
      assert.equal(
        missingRpcMap.size,
        0,
        'failClosed bait summary lookup still tolerates PGRST202 missing RPC'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    // (f2) Multi-chunk (>200 merchant IDs) bait summary lookup short-circuits
    // immediately after the first PGRST202 missing-RPC error instead of firing
    // doomed RPCs for every remaining chunk (DOS/Rate#4842).
    const manyMerchantIds = Array.from(
      { length: 450 },
      (_, idx) => `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`
    );
    let missingRpcCalls = 0;
    globalThis.fetch = (async () => {
      missingRpcCalls += 1;
      return new Response(
        JSON.stringify({
          code: 'PGRST202',
          message: 'Could not find the function',
        }),
        { status: 404, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;
    try {
      const softMap = await fetchMerchantBaitReportSummaries(manyMerchantIds);
      assert.equal(softMap.size, 0);
      assert.equal(
        missingRpcCalls,
        1,
        'multi-chunk fetchMerchantBaitReportSummaries must stop after 1 RPC attempt on PGRST202'
      );

      missingRpcCalls = 0;
      const closedMap = await fetchMerchantBaitReportSummaries(
        manyMerchantIds,
        { failClosed: true }
      );
      assert.equal(closedMap.size, 0);
      assert.equal(
        missingRpcCalls,
        1,
        'failClosed multi-chunk fetchMerchantBaitReportSummaries must also stop after 1 RPC attempt on PGRST202'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Positive control: healthy multi-chunk RPC fetches all 3 chunks (200 + 200 + 50).
    let healthyRpcCalls = 0;
    globalThis.fetch = (async () => {
      healthyRpcCalls += 1;
      const sampleId = manyMerchantIds[(healthyRpcCalls - 1) * 200]!;
      return new Response(
        JSON.stringify([
          {
            merchant_id: sampleId,
            unique_reporters_90d: 3,
            messaged_oos_reporters_90d: 2,
            quoted_higher_reporters_90d: 1,
            bait_switch_reporters_90d: 0,
            total_reports_90d: 4,
            last_reported_at: '2026-12-20T00:00:00.000Z',
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;
    try {
      const mergedMap = await fetchMerchantBaitReportSummaries(manyMerchantIds);
      assert.equal(
        healthyRpcCalls,
        3,
        'healthy 450-ID batch must still issue all 3 chunked RPC calls'
      );
      assert.equal(mergedMap.size, 3);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // (g) getMerchantProfileBase also fails closed when get_merchant_bait_report_summary
    // returns 5xx (so Data Cache never stores a degraded profile missing community bait warnings).
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes('/rest/v1/rpc/get_merchant_bait_report_summary')) {
        return new Response(
          JSON.stringify({ code: '57014', message: 'statement timeout' }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/merchants')) {
        return new Response(
          JSON.stringify({
            id: HUAWEI_MERCHANT_ID,
            platform: 'shopee',
            platform_shop_id: 'huawei-vn',
            name: 'Huawei Flagship Store',
            slug: 'huawei-flagship-store',
            url: 'https://shopee.vn/huawei',
            is_official: true,
            rating_star: 4.9,
            follower_count: 50_000,
            location: 'HCM',
            risk_score: 5,
            review_risk_score: 5,
            review_risk_breakdown: { total_reviews: 20 },
            metadata: {},
            updated_at: nowIso,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await assert.rejects(
        () => getMerchantProfileBase(HUAWEI_MERCHANT_ID),
        RateDataUnavailableError,
        'getMerchantProfileBase must fail closed on 5xx bait summary RPC errors'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    // (h) MCP get_merchant_trust_profile surfaces bait_price_warning and community_bait_reporters_90d.
    const mcpProfileBaitReq = new Request('https://rate.vn/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4819,
        method: 'tools/call',
        params: {
          name: 'get_merchant_trust_profile',
          arguments: { id: HUAWEI_MERCHANT_ID },
        },
      }),
    });
    const mcpProfileBaitRes = await handleMcpHttpPost(mcpProfileBaitReq, {
      readers: {
        getCachedMerchantProfileById: async () =>
          ({
            id: HUAWEI_MERCHANT_ID,
            platform: 'shopee',
            platform_shop_id: 'bait-store',
            name: 'Community Bait Store',
            slug: 'community-bait-store',
            url: 'https://shopee.vn/community-bait-store',
            is_official: false,
            rating_star: 4.8,
            follower_count: 10_000,
            location: 'HCM',
            dosafe_risk_score: 5,
            dosafe_risk_known: true,
            pricing_risk_score: 28,
            pricing_risk: {
              score: 28,
              source: 'rate_pricing_heuristics',
              algo: 'merchant_dual_risk_v2',
              reason_codes: ['HIGH_BAIT_PRICE_LISTING_RATIO'],
            },
            review_risk_score: 5,
            risk_score: 5,
            trust_score: 95,
            product_count: 1,
            min_price: 1_000_000,
            max_price: 2_000_000,
            review_risk_breakdown: { total_reviews: 20 },
            bait_price_signal: {
              hasHighBaitPriceRatio: true,
              hasSeoBaitOutOfStock: false,
              baitPriceCount: 3,
              baitPriceRatioPct: 30,
              seoBaitOosCount: 0,
              seoBaitOosRatioPct: 0,
              communityReporters90d: 4,
              communityMessagedOosCount: 2,
              communityQuotedHigherCount: 2,
              communityBaitSwitchCount: 0,
              hasCommunityBaitWarning: true,
              hasAnyBaitWarning: true,
            },
            updated_at: nowIso,
            listings: [],
            recent_reviews: [],
          }) as never,
      } as never,
    });
    const mcpProfileBaitJson = (await mcpProfileBaitRes.json()) as {
      result?: {
        structuredContent?: {
          merchant?: {
            bait_price_warning?: boolean;
            community_bait_reporters_90d?: number;
          };
        };
      };
    };
    assert.equal(
      mcpProfileBaitJson.result?.structuredContent?.merchant
        ?.bait_price_warning,
      true,
      'MCP get_merchant_trust_profile must expose bait_price_warning'
    );
    assert.equal(
      mcpProfileBaitJson.result?.structuredContent?.merchant
        ?.community_bait_reporters_90d,
      4,
      'MCP get_merchant_trust_profile must expose community_bait_reporters_90d'
    );

    // (i) evaluateMerchantTrustBadge blocks verified_safe when pricing_risk_score > 20
    // even when DOSafe, review, official, and fake-discount checks all pass (#4817).
    const highPricingBadge = evaluateMerchantTrustBadge({
      dosafe_risk_score: 4,
      dosafe_risk_known: true,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 20 },
      pricing_risk_score: 48,
      is_official: true,
      offerCount: 10,
      activeFakeDiscountCount: 0,
    });
    assert.equal(highPricingBadge.verifiedSafe, false);
    assert.ok(
      highPricingBadge.failedReasons.includes('pricing_risk_too_high'),
      'elevated pricing_risk_score > 20 must fail verifiedSafe with pricing_risk_too_high'
    );

    const cleanPricingBadge = evaluateMerchantTrustBadge({
      dosafe_risk_score: 4,
      dosafe_risk_known: true,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 20 },
      pricing_risk_score: 12,
      is_official: true,
      offerCount: 10,
      activeFakeDiscountCount: 0,
    });
    assert.equal(cleanPricingBadge.verifiedSafe, true);
    assert.deepEqual(cleanPricingBadge.failedReasons, []);

    const invalidPricingBadge = evaluateMerchantTrustBadge({
      dosafe_risk_score: 4,
      dosafe_risk_known: true,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 20 },
      pricing_risk_score: 'not-a-score',
      is_official: true,
      offerCount: 10,
      activeFakeDiscountCount: 0,
    });
    assert.equal(invalidPricingBadge.verifiedSafe, false);
    assert.ok(
      invalidPricingBadge.failedReasons.includes('invalid_pricing_score')
    );

    // (j) Deal Radar default client extracts nested metadata.review_risk_breakdown.pricing_risk_score
    // so elevated nested pricing risk blocks genuineDeals even when trust-view breakdown omits it.
    const nestedMetaDealClient = {
      from(table: string) {
        if (table === 'merchants') {
          return {
            select() {
              return {
                in: async () => ({
                  data: [
                    {
                      id: HUAWEI_MERCHANT_ID,
                      metadata: {
                        review_risk_breakdown: {
                          pricing_risk_score: 48,
                          reason_codes: ['ELEVATED_FAKE_SALE_RATIO'],
                        },
                      },
                    },
                  ],
                  error: null,
                }),
              };
            },
          };
        }
        return {
          select() {
            return {
              in() {
                return {
                  order() {
                    return {
                      order() {
                        return {
                          range: async (from: number) => ({
                            data:
                              from > 0
                                ? []
                                : [
                                    {
                                      id: 'offer-nested-pricing',
                                      cluster_id: masterId,
                                      merchant_id: HUAWEI_MERCHANT_ID,
                                      platform: 'shopee',
                                      title: 'Huawei Watch Fit 3',
                                      price_current: 1_800_000,
                                      price_original: 2_500_000,
                                      stock: 10,
                                      rating_star: 4.9,
                                      rating_count: 40,
                                      url: 'https://shopee.vn/product/1/4848',
                                      merchant_name: 'Nested Pricing Store',
                                      merchant_is_official: true,
                                      threat_source: 'dosafe',
                                      dosafe_risk_score: 5,
                                      review_risk_score: 5,
                                      review_risk_breakdown: {
                                        total_reviews: 20,
                                      },
                                    },
                                    {
                                      id: 'offer-nested-peer-1',
                                      cluster_id: masterId,
                                      merchant_id: VERIFIED_CLEAN_MERCHANT_ID,
                                      platform: 'lazada',
                                      title: 'Huawei Watch Fit 3',
                                      price_current: 2_600_000,
                                      price_original: 2_700_000,
                                      stock: 10,
                                      rating_star: 4.8,
                                      rating_count: 20,
                                      url: 'https://www.lazada.vn/products/p-i4849.html',
                                      merchant_name: 'Clean Peer A',
                                      merchant_is_official: true,
                                      threat_source: 'dosafe',
                                      dosafe_risk_score: 5,
                                      review_risk_score: 5,
                                      review_risk_breakdown: {
                                        total_reviews: 20,
                                      },
                                    },
                                    {
                                      id: 'offer-nested-peer-2',
                                      cluster_id: masterId,
                                      merchant_id: TIKI_MERCHANT_ID,
                                      platform: 'tiki',
                                      title: 'Huawei Watch Fit 3',
                                      price_current: 2_700_000,
                                      price_original: 2_800_000,
                                      stock: 10,
                                      rating_star: 4.9,
                                      rating_count: 30,
                                      url: 'https://tiki.vn/p-4850.html',
                                      merchant_name: 'Clean Peer B',
                                      merchant_is_official: true,
                                      threat_source: 'dosafe',
                                      dosafe_risk_score: 5,
                                      review_risk_score: 5,
                                      review_risk_breakdown: {
                                        total_reviews: 30,
                                      },
                                    },
                                  ],
                            error: null,
                          }),
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      },
      rpc: async () => ({ data: [], error: null }),
    };
    const dealRadarNestedPricing = await getCrossPlatformDealRadar(
      { limit: 10 },
      {
        getMasterProducts: async () => [dealMaster],
        client: nestedMetaDealClient,
      }
    );
    assert.equal(
      dealRadarNestedPricing.genuineDeals.some(
        (d) => d.merchantName === 'Nested Pricing Store'
      ),
      false,
      'nested metadata.review_risk_breakdown.pricing_risk_score=48 must block genuineDeals'
    );

    // (k) Zero-review pricing-only breakdown ({ total_reviews: 0, pricing_risk_score: 5 })
    // with review_risk_score=0 and no DOSafe provenance must keep risk_score: null.
    const zeroReviewPricingOffer = mapTrustViewRowToMerchantOffer({
      id: 'offer-zero-review-pricing',
      platform: 'shopee',
      title: 'Samsung Galaxy S25 Ultra 256GB',
      price_current: 23_990_000,
      price_original: null,
      stock: 10,
      rating_star: 0,
      rating_count: 0,
      url: 'https://shopee.vn/item-i.99.88',
      merchant_id: 'merchant-zero-review-pricing',
      merchant_name: 'Zero Review Shop',
      merchant_is_official: false,
      dosafe_risk_score: 0,
      threat_source: null,
      review_risk_score: 0,
      review_risk_breakdown: {
        total_reviews: 0,
        pricing_risk_score: 5,
      },
    });
    assert.equal(
      zeroReviewPricingOffer.merchant.risk_score,
      null,
      'zero-review pricing-only breakdown must not manufacture measured risk_score=0'
    );
    assert.equal(zeroReviewPricingOffer.merchant.dosafe_risk_score, null);
    assert.equal(zeroReviewPricingOffer.merchant.pricing_risk_score, 5);
  });
});
