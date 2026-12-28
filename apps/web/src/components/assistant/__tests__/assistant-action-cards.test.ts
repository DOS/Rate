import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  SUPPORTED_ECOMMERCE_PLATFORMS,
  detectInspectableEcommerceUrl,
  extractAssistantActionCardData,
  getAssistantActionCardCopy,
  parseInspectMiniAuditPayload,
} from '../assistant-action-cards';
import {
  AssistantActionCard,
  AssistantUrlAuditPanel,
} from '../AssistantActionCard';
import AssistantSidebar, {
  extractAssistantCitationMetadata,
} from '../AssistantSidebar';

const WEB_ROOT = join(__dirname, '..', '..', '..', '..');
const LOCALES = ['vi', 'en'] as const;
const MESSAGES = {
  vi: JSON.parse(readFileSync(join(WEB_ROOT, 'locales/vi.json'), 'utf8')),
  en: JSON.parse(readFileSync(join(WEB_ROOT, 'locales/en.json'), 'utf8')),
};
const FIXED_NOW_MS = Date.parse('2026-12-28T01:00:00.000Z');
const EM_OR_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\/\s?10(?:\.0)?(?![\d/])|\bout of 10\b|\bthang 10\b/i;

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function renderWithIntl(locale: 'vi' | 'en', node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      {
        locale,
        messages: MESSAGES[locale],
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      node
    )
  );
}

describe('assistant-action-cards pure validators and copy', () => {
  it('supports all 22 Vietnamese e-commerce and retail platforms', () => {
    assert.equal(SUPPORTED_ECOMMERCE_PLATFORMS.length, 22);
    const ids = new Set(SUPPORTED_ECOMMERCE_PLATFORMS.map((p) => p.id));
    assert.equal(ids.size, 22);

    const sampleUrls: Record<string, string> = {
      shopee: 'https://shopee.vn/item-i.123.456?utm_source=fb&sp_atk=abc',
      lazada: 'https://www.lazada.vn/products/iphone-i123.html?fbclid=1',
      tiki: 'https://tiki.vn/product-p12345.html',
      tiktok: 'https://shop.tiktok.com/view/product/12345',
      cellphones: 'https://cellphones.com.vn/iphone-16-pro.html',
      tgdd: 'https://www.thegioididong.com/dtdd/iphone-16-pro',
      dienmayxanh: 'https://www.dienmayxanh.com/may-giat/test',
      topzone: 'https://www.topzone.vn/iphone/iphone-16-pro',
      fptshop: 'https://fptshop.com.vn/dien-thoai/iphone-16-pro',
      hoangha: 'https://hoanghamobile.com/dien-thoai/iphone-16-pro',
      didongviet: 'https://didongviet.vn/iphone-16-pro.html',
      phongvu: 'https://phongvu.vn/laptop-abc--s123',
      gearvn: 'https://gearvn.com/products/laptop-xyz',
      nguyenkim: 'https://www.nguyenkim.com/tv-samsung.html',
      shopdunk: 'https://shopdunk.com/iphone-16-pro',
      hacom: 'https://hacom.vn/laptop-gaming-abc',
      clickbuy: 'https://clickbuy.com.vn/iphone-16-pro',
      viettelstore: 'https://viettelstore.vn/dien-thoai/iphone-16-pro.html',
      pico: 'https://pico.vn/tu-lanh-abc.html',
      mediamart: 'https://mediamart.vn/tivi/samsung-abc',
      memoryzone: 'https://memoryzone.com.vn/ssd-samsung',
      anphatpc: 'https://www.anphatpc.com.vn/laptop-abc.html',
    };

    for (const platform of SUPPORTED_ECOMMERCE_PLATFORMS) {
      const url = sampleUrls[platform.id];
      assert.ok(url, `Missing sample URL for ${platform.id}`);
      const detected = detectInspectableEcommerceUrl(url);
      assert.ok(detected, `Failed to detect ${platform.id}: ${url}`);
      assert.equal(detected.platform, platform.id);
      assert.equal(detected.displayName, platform.displayName);
      assert.ok(detected.url.startsWith('https://'));
      assert.equal(
        detected.url.includes('?'),
        false,
        'must strip query params'
      );
      assert.ok(
        detected.inspectHref.startsWith('/inspect?q=https%3A%2F%2F'),
        'must link to /inspect?q='
      );
    }
  });

  it('detects supported URLs inside pasted sentences and strictly rejects unsafe inputs', () => {
    const pasted = detectInspectableEcommerceUrl(
      'Check gia giup toi link nay nhe: https://shopee.vn/san-pham-i.1.2?utm_source=zalo.'
    );
    assert.ok(pasted);
    assert.equal(pasted.platform, 'shopee');
    assert.equal(pasted.url, 'https://shopee.vn/san-pham-i.1.2');

    const rejected: unknown[] = [
      null,
      undefined,
      42,
      '',
      '   ',
      'http://shopee.vn/item-i.1.2',
      'javascript:alert(1)',
      'javascript:https://shopee.vn/item',
      'data:text/html,https://shopee.vn/item',
      'https://user:pass@shopee.vn/item-i.1.2',
      'https://shopee.vn:8443/item-i.1.2',
      'https://shopee.vn.evil.com/item-i.1.2',
      'https://evilshopee.vn/item-i.1.2',
      'https://localhost/item',
      'https://127.0.0.1/item',
      'https://192.168.1.10/item',
      'https://10.0.0.5/item',
      'https://[::1]/item',
      'https://example.com/product/123',
      'https://shopee.vn/item\u0000bad',
      'https://shopee.vn/item\uD800bad',
      `https://shopee.vn/${'a'.repeat(2100)}`,
    ];

    for (const bad of rejected) {
      assert.equal(
        detectInspectableEcommerceUrl(bad),
        null,
        `Should reject unsafe input: ${String(bad)}`
      );
    }
  });

  it('maintains vi/en copy parity with zero em/en-dashes and zero /10 ratings', () => {
    const vi = getAssistantActionCardCopy('vi');
    const en = getAssistantActionCardCopy('en');
    assert.deepEqual(Object.keys(vi).sort(), Object.keys(en).sort());

    for (const [locale, copy] of [
      ['vi', vi],
      ['en', en],
    ] as const) {
      for (const [key, val] of Object.entries(copy)) {
        assert.equal(typeof val, 'string', `${locale}.${key} must be string`);
        assert.ok(val.trim().length > 0, `${locale}.${key} must not be empty`);
        assert.equal(
          EM_OR_EN_DASH_RE.test(val),
          false,
          `${locale}.${key} contains forbidden em/en-dash: ${val}`
        );
        assert.equal(
          TEN_POINT_RE.test(val),
          false,
          `${locale}.${key} mentions 10-point scale: ${val}`
        );
        assert.equal(
          val.includes('Rate.vn'),
          false,
          `${locale}.${key} must use brand Rate, not Rate.vn: ${val}`
        );
      }
    }
  });

  it('extracts action card metadata safely with strict variant scoping and guards', () => {
    const card = extractAssistantActionCardData(
      {
        slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro 512GB',
        categorySlug: 'smartphones',
        href: '/smartphones/iphone-16-pro?v=512gb',
        variantKey: '512gb',
      },
      [
        {
          slug: 'iphone-16-pro',
          lowestPrice: 11_111_000,
          dealBadge: 'inflated_fake_sale',
          buyerRating: 3.1,
        },
        {
          slug: 'iphone-16-pro',
          variantKey: '256gb',
          lowestPrice: 24_990_000,
          dealBadge: 'genuine_all_time_low',
        },
        {
          slug: 'iphone-16-pro',
          variantKey: '512gb',
          buyerRating: 4.8,
          reviewCount: 320,
          expertScore10: 9.2,
          expertScoreOrigin: 'automated_benchmark',
          lowestPrice: 29_990_000,
          dealBadge: 'best_market_deal',
          observed_at: '2026-12-28T00:30:00Z',
          canonical_citation_url:
            'https://rate.vn/smartphones/iphone-16-pro?v=512gb',
        },
      ]
    );

    assert.ok(card);
    assert.equal(card.slug, 'iphone-16-pro');
    assert.equal(card.variantKey, '512gb');
    assert.equal(card.buyerRating5, 4.8);
    assert.equal(card.reviewCount, 320);
    assert.equal(card.expertScore10, 9.2);
    assert.equal(card.isAutomatedBenchmark, true);
    assert.equal(card.lowestPriceVnd, 29_990_000);
    assert.equal(card.dealBadge, 'best_market_deal');
    assert.equal(card.observedAtIso, '2026-12-28T00:30:00.000Z');
    assert.equal(
      card.inspectHref,
      `/inspect?q=${encodeURIComponent('https://rate.vn/smartphones/iphone-16-pro')}`
    );

    // Rejects invalid ratings, bait price, prototype keys, and non-plain objects
    assert.equal(extractAssistantActionCardData(null), null);
    assert.equal(extractAssistantActionCardData({ slug: '__proto__' }), null);
    const sanitized = extractAssistantActionCardData({
      slug: 'test-item',
      categorySlug: 'smartphones',
      buyerRating: 7,
      expertScore10: 15,
      lowestPrice: 10_000_000,
      is_bait_price: true,
      observed_at: 'unknown',
    });
    assert.ok(sanitized);
    assert.equal(sanitized.buyerRating5, null);
    assert.equal(sanitized.expertScore10, null);
    assert.equal(sanitized.lowestPriceVnd, null);
    assert.equal(sanitized.observedAtIso, null);
  });

  it('parses bounded /api/v1/rate/inspect payloads safely', () => {
    const targetUrl = 'https://shopee.vn/iphone-16-pro-i.11.22';
    const parsed = parseInspectMiniAuditPayload(
      {
        ok: true,
        data: {
          canonicalUrl: targetUrl,
          masterProduct: {
            display_name: 'iPhone 16 Pro 256GB',
            slug: 'iphone-16-pro',
            category_slug: 'smartphones',
            avg_rating: 4.7,
            total_reviews: 1450,
            review_count: 1450,
            expert_score_10: 8.8,
            min_price: 25_490_000,
          },
          matchedOffer: {
            price_current: 24_990_000,
            observed_at: '2026-12-28T00:40:00Z',
          },
          merchantProfile: {
            name: 'Official Store VN',
            trust_score: 91,
            dosafe_risk_known: true,
            dosafe_risk_score: 12,
          },
          priceVerdict: {
            verdict: 'genuine_deal',
            observedPrice: 24_990_000,
            marketMedianPrice: 27_990_000,
            claimedDiscountPct: 18,
          },
        },
      },
      targetUrl,
      'vi'
    );

    assert.ok(parsed);
    assert.equal(parsed.matched, true);
    assert.equal(parsed.platform, 'shopee');
    assert.equal(parsed.verdict, 'genuine_deal');
    assert.equal(parsed.verdictTone, 'good');
    assert.equal(parsed.observedPrice, 24_990_000);
    assert.equal(parsed.marketMedianPrice, 27_990_000);
    assert.equal(parsed.merchantTrustScore, 91);
    assert.equal(parsed.merchantRiskTone, 'good');
    assert.equal(parsed.buyerRating5, 4.7);
    assert.equal(parsed.expertScore10, 8.8);
    assert.equal(parsed.productHref, '/smartphones/iphone-16-pro');

    // Public API contract: `withPublicReviewRisk` strips `dosafe_risk_known`
    // and leaves nullable `dosafe_risk_score`. High public risk MUST override
    // a high trust_score and never render as Trusted.
    const publicHighRisk = parseInspectMiniAuditPayload(
      {
        ok: true,
        data: {
          merchantProfile: {
            name: 'Public Risky Shop',
            trust_score: 92,
            dosafe_risk_score: 78,
          },
          priceVerdict: { verdict: 'fair_market_price' },
        },
      },
      targetUrl,
      'en'
    );
    assert.ok(publicHighRisk);
    assert.equal(publicHighRisk.merchantRiskTone, 'bad');

    // Internal/unserialized flag `dosafe_risk_known: false` still ignores default 0
    const unknownFlagRisk = parseInspectMiniAuditPayload(
      {
        ok: true,
        data: {
          merchantProfile: {
            name: 'Unknown Risk Shop',
            trust_score: 82,
            dosafe_risk_known: false,
            dosafe_risk_score: 0,
          },
          priceVerdict: { verdict: 'fair_market_price' },
        },
      },
      targetUrl,
      'en'
    );
    assert.ok(unknownFlagRisk);
    assert.equal(unknownFlagRisk.merchantRiskTone, 'good');

    // Real MasterProduct field names (rating_score, user_rating_weighted,
    // average_rating, expert_rating, total_reviews) normalize properly.
    const masterShaped = parseInspectMiniAuditPayload(
      {
        ok: true,
        data: {
          canonicalUrl: targetUrl,
          masterProduct: {
            display_name: 'Nokia 8.1 64GB',
            slug: 'nokia-8.1',
            category_slug: 'smartphones',
            rating_score: 4.5,
            user_rating_weighted: 4.4,
            average_rating: 4.6,
            expert_rating: 8.4,
            total_reviews: 312,
            min_price: 5_990_000,
          },
          priceVerdict: { verdict: 'fair_market_price' },
        },
      },
      targetUrl,
      'en'
    );
    assert.ok(masterShaped);
    assert.equal(masterShaped.buyerRating5, 4.5);
    assert.equal(masterShaped.reviewCount, 312);
    assert.equal(masterShaped.expertScore10, 8.4);
    assert.equal(masterShaped.productHref, '/smartphones/nokia-8.1');
    // Unpriced listing must NOT inherit catalog min_price as observedPrice
    assert.equal(masterShaped.observedPrice, null);
    assert.equal(masterShaped.marketMinPrice, 5_990_000);

    // Combined merchant risk: low DOSafe (5) + high review risk (90) with
    // review evidence MUST resolve to worst-known risk ('bad'), never 'good'.
    const combinedRisky = parseInspectMiniAuditPayload(
      {
        ok: true,
        data: {
          merchantProfile: {
            name: 'Fake Review Shop',
            trust_score: 88,
            dosafe_risk_score: 5,
            review_risk_score: 90,
            review_risk_breakdown: { total_reviews: 120 },
          },
          priceVerdict: { verdict: 'fair_market_price' },
        },
      },
      targetUrl,
      'en'
    );
    assert.ok(combinedRisky);
    assert.equal(combinedRisky.merchantRiskTone, 'bad');

    // Unpriced listing must NOT leak server-fallback master.min_price via
    // priceVerdict.observedPrice when no matched offer carries a price.
    const serverFallbackPrice = parseInspectMiniAuditPayload(
      {
        ok: true,
        data: {
          masterProduct: {
            display_name: 'Sony WH-1000XM5',
            slug: 'sony-wh-1000xm5',
            metadata: { category_slug: 'earbuds' },
            min_price: 6_490_000,
            average_rating: 5,
            total_reviews: 0,
          },
          matchedOffer: null,
          priceVerdict: {
            verdict: 'insufficient_data',
            observedPrice: 6_490_000,
          },
        },
      },
      targetUrl,
      'vi'
    );
    assert.ok(serverFallbackPrice);
    assert.equal(serverFallbackPrice.observedPrice, null);
    assert.equal(serverFallbackPrice.marketMinPrice, 6_490_000);
    assert.equal(serverFallbackPrice.productHref, '/earbuds/sony-wh-1000xm5');
    // Zero reviews MUST suppress average_rating: 5
    assert.equal(serverFallbackPrice.buyerRating5, null);

    // Filtered-out reviews (authentic_review_count: 0) MUST suppress average_rating: 5
    const filteredOut = parseInspectMiniAuditPayload(
      {
        ok: true,
        data: {
          masterProduct: {
            display_name: 'Filtered Item',
            slug: 'filtered-item',
            category_slug: 'smartphones',
            average_rating: 5,
            total_reviews: 40,
            authentic_review_count: 0,
          },
          priceVerdict: { verdict: 'insufficient_data' },
        },
      },
      targetUrl,
      'en'
    );
    assert.ok(filteredOut);
    assert.equal(filteredOut.buyerRating5, null);

    // Preserve raw rating precision for single final rounding in StarRating/ExpertStarRating
    const rawPrecision = extractAssistantActionCardData({
      slug: 'precision-phone',
      categorySlug: 'smartphones',
      buyerRating: 4.446,
      expertScore10: 8.886,
    });
    assert.ok(rawPrecision);
    assert.equal(rawPrecision.buyerRating5, 4.446);
    assert.equal(rawPrecision.expertScore10, 8.886);

    // High DOSafe risk overrides trust tone to bad
    const risky = parseInspectMiniAuditPayload(
      {
        ok: true,
        data: {
          merchantProfile: {
            name: 'Sketchy Shop',
            trust_score: 80,
            dosafe_risk_known: true,
            dosafe_risk_score: 75,
          },
          priceVerdict: { verdict: 'inflated_fake_sale' },
        },
      },
      targetUrl,
      'en'
    );
    assert.ok(risky);
    assert.equal(risky.verdictTone, 'bad');
    assert.equal(risky.merchantRiskTone, 'bad');

    // Unmatched listing
    const unmatched = parseInspectMiniAuditPayload(
      {
        ok: true,
        data: {
          masterProduct: null,
          matchedOffer: null,
          merchantProfile: null,
          priceVerdict: { verdict: 'insufficient_data' },
        },
      },
      targetUrl,
      'en'
    );
    assert.ok(unmatched);
    assert.equal(unmatched.matched, false);

    // Invalid envelopes & unsafe targets
    assert.equal(parseInspectMiniAuditPayload({ ok: false }, targetUrl), null);
    assert.equal(
      parseInspectMiniAuditPayload({ ok: true, data: null }, targetUrl),
      null
    );
    assert.equal(
      parseInspectMiniAuditPayload(
        { ok: true, data: {} },
        'javascript:alert(1)'
      ),
      null
    );
  });

  it('extracts structured citation card fields from upstream assistant and MCP payloads', () => {
    const meta = extractAssistantCitationMetadata({
      citations: [
        {
          canonical_citation_url: 'https://rate.vn/smartphones/galaxy-s25',
          buyer_rating: 4.6,
          review_count: 890,
          expert_score_10: 8.6,
          lowest_price: 21_990_000,
          deal_badge: 'genuine_all_time_low',
        },
        {
          canonical_citation_url: 'https://rate.vn/smartphones/iphone-16-pro',
          bayesian_rating_5: 4.8,
          authentic_review_count: 228,
          expert_rating_10: 9.2,
          expert_score_origin: 'automated_benchmark',
          verified_min_price_vnd: 25_490_000,
        },
      ],
    });
    assert.equal(meta.length, 2);
    assert.equal(meta[0]?.slug, 'galaxy-s25');
    assert.equal(meta[0]?.buyerRating, 4.6);
    assert.equal(meta[0]?.expertScore10, 8.6);
    assert.equal(meta[0]?.lowestPrice, 21_990_000);
    assert.equal(meta[0]?.dealBadge, 'genuine_all_time_low');
    assert.equal(meta[1]?.slug, 'iphone-16-pro');
    assert.equal(meta[1]?.buyerRating, 4.8);
    assert.equal(meta[1]?.reviewCount, 228);
    assert.equal(meta[1]?.expertScore10, 9.2);
    assert.equal(meta[1]?.expertScoreOrigin, 'automated_benchmark');
    assert.equal(meta[1]?.lowestPrice, 25_490_000);

    // Bait prices MUST be dropped when projecting upstream citations
    const baitMeta = extractAssistantCitationMetadata({
      citations: [
        {
          canonical_citation_url: 'https://rate.vn/smartphones/bait-phone',
          is_bait_price: true,
          verified_min_price_vnd: 99_000,
          observed_at: '2026-12-28T01:00:00Z',
        },
      ],
    });
    assert.equal(baitMeta[0]?.lowestPrice, undefined);

    // Variant-pinned slug@variant parses before metadata probe
    const pinnedMeta = extractAssistantCitationMetadata({
      citations: [
        {
          slug: 'iphone-16-pro@512gb',
          category_slug: 'smartphones',
          verified_min_price_vnd: 29_990_000,
          observed_at: '2026-12-28T01:00:00Z',
        },
      ],
    });
    assert.equal(pinnedMeta.length, 1);
    assert.equal(pinnedMeta[0]?.slug, 'iphone-16-pro');
    assert.equal(pinnedMeta[0]?.variantKey, '512gb');
    assert.equal(pinnedMeta[0]?.lowestPrice, 29_990_000);

    // Freshness pairing: stale entry must NOT overwrite fresher price/deal badge
    const freshnessPaired = extractAssistantCitationMetadata({
      citations: [
        {
          canonical_citation_url: 'https://rate.vn/smartphones/paired-phone',
          verified_min_price_vnd: 24_990_000,
          deal_badge: 'best_market_deal',
          observed_at: '2026-12-28T02:00:00Z',
        },
        {
          canonical_citation_url: 'https://rate.vn/smartphones/paired-phone',
          verified_min_price_vnd: 19_990_000,
          deal_badge: 'inflated_fake_sale',
          observed_at: '2026-12-28T01:00:00Z',
        },
      ],
    });
    assert.equal(freshnessPaired.length, 1);
    assert.equal(freshnessPaired[0]?.observed_at, '2026-12-28T02:00:00.000Z');
    assert.equal(freshnessPaired[0]?.lowestPrice, 24_990_000);
    assert.equal(freshnessPaired[0]?.dealBadge, 'best_market_deal');
  });
});

describe('AssistantActionCard and AssistantUrlAuditPanel SSR rendering', () => {
  it('renders 5-star ratings, VND price, deal badge, freshness, and 3 actions with zero /10', () => {
    const cardData = extractAssistantActionCardData({
      slug: 'galaxy-s25-ultra',
      name: 'Samsung Galaxy S25 Ultra',
      categorySlug: 'smartphones',
      href: '/smartphones/galaxy-s25-ultra',
      buyerRating: 4.7,
      reviewCount: 412,
      expertScore10: 9.0,
      lowestPrice: 26_990_000,
      dealBadge: 'genuine_all_time_low',
      observed_at: '2026-12-28T00:30:00Z',
    })!;

    for (const locale of LOCALES) {
      const html = renderWithIntl(
        locale,
        React.createElement(AssistantActionCard, {
          data: cardData,
          locale,
          nowMs: FIXED_NOW_MS,
          compareSelected: false,
          compareLimitAlert: false,
          compareAriaLabel: 'Compare Samsung Galaxy S25 Ultra',
          compareTitle: 'Compare',
          compareVisibleLabel: 'Compare',
          onCompareClick: () => {},
          canWatchPrice: true,
          watched: false,
          watchPending: false,
          watchAriaLabel: 'Watch Samsung Galaxy S25 Ultra',
          watchTitle: 'Watch',
          watchVisibleLabel: 'Watch',
          onWatchClick: () => {},
        })
      );
      assert.match(html, /class="rate-stars\b/);
      assert.match(html, /class="rate-expert-stars\b/);
      assert.match(html, /data-testid="assistant-action-deal-badge"/);
      assert.match(html, /data-testid="assistant-action-price"/);
      assert.match(html, /data-testid="assistant-citation-freshness"/);
      assert.match(html, /data-testid="assistant-citation-compare-btn"/);
      assert.match(html, /data-testid="assistant-citation-watch-btn"/);
      assert.match(html, /data-testid="assistant-citation-inspect-link"/);
      assert.equal(TEN_POINT_RE.test(html), false);
      assert.equal(EM_OR_EN_DASH_RE.test(html), false);
    }
  });

  it('renders URL auto-audit chip and inline mini-audit summary card', () => {
    const detected = detectInspectableEcommerceUrl(
      'https://shopee.vn/item-i.1.2'
    )!;
    const chipHtml = renderWithIntl(
      'vi',
      React.createElement(AssistantUrlAuditPanel, {
        detected,
        locale: 'vi',
        nowMs: FIXED_NOW_MS,
        loading: false,
        error: false,
        result: null,
        onRunAudit: () => {},
        onDismiss: () => {},
      })
    );
    assert.match(chipHtml, /data-testid="assistant-url-audit-chip"/);
    assert.ok(chipHtml.includes('Shopee VN'));

    const audit = parseInspectMiniAuditPayload(
      {
        ok: true,
        data: {
          canonicalUrl: detected.url,
          masterProduct: {
            display_name: 'Sony WH-1000XM5',
            slug: 'sony-wh-1000xm5',
            category_slug: 'earbuds',
            avg_rating: 4.8,
            review_count: 520,
            expert_score_10: 9.4,
          },
          merchantProfile: {
            name: 'Sony Official Store',
            trust_score: 95,
          },
          priceVerdict: {
            verdict: 'inflated_fake_sale',
            observedPrice: 7_490_000,
            marketMedianPrice: 6_290_000,
          },
        },
      },
      detected.url,
      'en'
    )!;

    const cardHtml = renderWithIntl(
      'en',
      React.createElement(AssistantUrlAuditPanel, {
        detected,
        locale: 'en',
        nowMs: FIXED_NOW_MS,
        loading: false,
        error: false,
        result: audit,
        onRunAudit: () => {},
        onDismiss: () => {},
      })
    );
    assert.match(cardHtml, /data-testid="assistant-url-audit-card"/);
    assert.match(cardHtml, /data-verdict="inflated_fake_sale"/);
    assert.match(cardHtml, /data-testid="assistant-url-audit-full-link"/);
    assert.match(cardHtml, /95\/100/);
    assert.match(cardHtml, /class="rate-stars\b/);
    assert.match(cardHtml, /class="rate-expert-stars\b/);
    assert.equal(TEN_POINT_RE.test(cardHtml), false);
    assert.equal(EM_OR_EN_DASH_RE.test(cardHtml), false);
  });

  it('integrates interactive action cards cleanly inside AssistantSidebar', () => {
    const html = renderWithIntl(
      'en',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        nowMs: FIXED_NOW_MS,
        initialContext: {
          pageType: 'home',
          pathname: '/',
          locale: 'en',
        },
        initialMessages: [
          {
            id: 'a-card-1',
            role: 'assistant',
            content:
              'Top pick: [Samsung Galaxy S25 Ultra](https://rate.vn/smartphones/galaxy-s25-ultra)',
            citations: [
              {
                slug: 'galaxy-s25-ultra',
                canonical_citation_url:
                  'https://rate.vn/smartphones/galaxy-s25-ultra',
                buyerRating: 4.8,
                reviewCount: 210,
                expertScore10: 9.0,
                lowestPrice: 27_490_000,
                dealBadge: 'best_market_deal',
                observed_at: '2026-12-28T00:45:00Z',
              },
            ],
          },
        ],
      })
    );

    assert.match(html, /data-testid="assistant-action-deal-badge"/);
    assert.match(html, /data-testid="assistant-action-price"/);
    assert.match(html, /data-testid="assistant-citation-inspect-link"/);
    assert.match(html, /class="rate-stars\b/);
    assert.match(html, /class="rate-expert-stars\b/);
    assert.equal(TEN_POINT_RE.test(html), false);
  });

  it('preserves action cards for valid dotted catalog slugs in AssistantSidebar', () => {
    const html = renderWithIntl(
      'en',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        nowMs: FIXED_NOW_MS,
        initialContext: {
          pageType: 'home',
          pathname: '/',
          locale: 'en',
        },
        initialMessages: [
          {
            id: 'a-dotted-1',
            role: 'assistant',
            content:
              'Classic pick: [Nokia 8.1](https://rate.vn/smartphones/nokia-8.1)',
          },
        ],
      })
    );
    assert.match(html, /data-slug="nokia-8\.1"/);
    assert.match(html, /data-testid="assistant-citation-compare-btn"/);
    assert.match(html, /data-testid="assistant-citation-watch-btn"/);
    assert.match(html, /data-testid="assistant-citation-inspect-link"/);

    // Path traversal / trailing dots remain strictly rejected
    assert.equal(
      extractAssistantActionCardData({
        slug: 'nokia..8.1',
        categorySlug: 'smartphones',
      }),
      null
    );
    assert.equal(
      extractAssistantActionCardData({
        slug: 'nokia-8.',
        categorySlug: 'smartphones',
      }),
      null
    );
  });
});

describe('source hygiene', () => {
  it('contains zero Unicode em/en-dashes in wave 191 assistant action card files', () => {
    const files = [
      'src/components/assistant/assistant-action-cards.ts',
      'src/components/assistant/AssistantActionCard.tsx',
      'src/components/assistant/__tests__/assistant-action-cards.test.ts',
    ];
    for (const rel of files) {
      const content = readFileSync(join(WEB_ROOT, rel), 'utf8');
      assert.equal(
        EM_OR_EN_DASH_RE.test(content),
        false,
        `Found em/en-dash in ${rel}`
      );
    }
  });
});
