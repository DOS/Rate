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
  getMerchantProfileBase,
  getMerchantsList,
  hasDosafeProvenance,
  mapOfferRowToMerchantOffer,
  mapTrustViewRowToMerchantOffer,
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
import { buildRateOpenApiSpec } from '../../server/rate/openapi';
import { handleMcpHttpPost } from '../../server/rate/mcp';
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
});
