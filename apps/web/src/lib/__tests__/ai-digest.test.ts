import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAiDigestPayload,
  formatAiDigestMarkdown,
  parseAiDigestCategoryStrict,
  parseAiDigestFormatStrict,
  parseAiDigestLimitStrict,
  parseAiDigestLocaleStrict,
  sanitizeAiDigestMarkdownCell,
  sanitizeAiDigestText,
  sanitizeExternalOfferUrl,
  toCanonicalRateUrl,
} from '../ai-digest';
import type { CrossPlatformDealRadarResponse } from '@/server/rate/deals';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+(?:điểm\s+)?10/i;

function createMockRadar(): CrossPlatformDealRadarResponse {
  return {
    generatedAt: '2026-12-28T01:00:00.000Z',
    categoryFilter: 'all',
    platformFilter: 'all',
    totalClustersAnalyzed: 42,
    totalOffersAnalyzed: 185,
    totalMerchantsAnalyzed: 14,
    genuineDeals: [
      {
        id: 'deal-1',
        verdict: 'genuine_all_time_low',
        verdictBadgeVi: 'Gia tot nhat',
        productSlug: 'iphone-16-256gb',
        productName: 'iPhone 16 \u2014 256GB [Sale]',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-256gb#prices',
        imageUrl: null,
        platform: 'cellphones',
        merchantId: 'm-1',
        merchantName: 'CellphoneS | Official',
        isOfficialMall: true,
        merchantRiskScore: 12,
        offerUrl: 'https://cellphones.com.vn/iphone-16-256gb',
        currency: 'VND',
        priceCurrent: 19_500_000,
        priceOriginal: 22_990_000,
        marketMedianPrice: 22_000_000,
        marketMinPrice: 19_500_000,
        marketMaxPrice: 23_500_000,
        savingsVsMedianVnd: 2_500_000,
        savingsVsMedianPct: 11.4,
        marketOfferCount: 5,
        claimedDiscountPct: 15.2,
        fakeMarkupPct: 0,
        jreviewsScore10: 8.6,
        explanationVi: 'Legacy \u2013 note',
        observed_at: '2026-12-28T00:55:00.000Z',
      },
      {
        id: 'deal-2',
        verdict: 'best_market_deal',
        verdictBadgeVi: 'Deal tot',
        productSlug: 'macbook-air-m3',
        productName: 'MacBook Air M3',
        brand: 'Apple',
        categorySlug: 'laptops',
        productHref: 'https://evil.example/phish',
        imageUrl: null,
        platform: 'tiki',
        merchantId: 'm-2',
        merchantName: 'Tiki Trading',
        isOfficialMall: true,
        merchantRiskScore: null,
        offerUrl: 'javascript:alert(1)',
        currency: 'VND',
        priceCurrent: 24_990_000,
        priceOriginal: null,
        marketMedianPrice: 26_500_000,
        marketMinPrice: 24_990_000,
        marketMaxPrice: 27_990_000,
        savingsVsMedianVnd: 1_510_000,
        savingsVsMedianPct: 5.7,
        marketOfferCount: 2,
        claimedDiscountPct: 0,
        fakeMarkupPct: 0,
        jreviewsScore10: null,
        explanationVi: 'Deal',
      },
    ],
    fakeSaleTraps: [
      {
        id: 'trap-1',
        verdict: 'inflated_fake_sale',
        verdictBadgeVi: 'Giam gia ao',
        productSlug: 'sony-wh1000xm5',
        productName: 'Sony WH-1000XM5 \u2013 Black',
        brand: 'Sony',
        categorySlug: 'earbuds',
        productHref: 'https://www.rate.vn/earbuds/sony-wh1000xm5',
        imageUrl: null,
        platform: 'shopee',
        merchantId: 'm-3',
        merchantName: 'Shady Store',
        isOfficialMall: false,
        merchantRiskScore: 78,
        offerUrl: 'https://user:pass@shopee.vn/item',
        currency: 'VND',
        priceCurrent: 8_500_000,
        priceOriginal: 12_000_000,
        marketMedianPrice: 6_800_000,
        marketMinPrice: 6_500_000,
        marketMaxPrice: 8_500_000,
        savingsVsMedianVnd: -1_700_000,
        savingsVsMedianPct: -25,
        marketOfferCount: 4,
        claimedDiscountPct: 29.2,
        fakeMarkupPct: 25,
        jreviewsScore10: 9.0,
        explanationVi: 'Fake sale',
        observed_at: '2026-12-28T00:50:00.000Z',
      },
    ],
    priceSpreadLeaders: [
      {
        id: 'spread-1',
        productSlug: 'iphone-16-256gb',
        productName: 'iPhone 16 \u2014 256GB',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-256gb',
        imageUrl: null,
        currency: 'VND',
        platformCount: 4,
        offerCount: 5,
        minPrice: 19_500_000,
        maxPrice: 23_500_000,
        medianPrice: 22_000_000,
        spreadVnd: 3_500_000,
        spreadPct: 17.9,
        cheapestPlatform: 'cellphones',
        cheapestMerchantName: 'CellphoneS',
        cheapestOfferUrl: 'https://cellphones.com.vn/iphone-16-256gb',
        priciestPlatform: 'fptshop',
        priciestMerchantName: 'FPT Shop',
        explanationVi: 'Spread',
        observed_at: '2026-12-28T00:55:00.000Z',
      },
    ],
  };
}

describe('ai-digest pure helpers and formatters (DOS/Rate#5967)', () => {
  it('sanitizes text, Markdown cells, canonical URLs, and offer URLs', () => {
    assert.equal(
      sanitizeAiDigestText(
        '  Hello \u2014 world \u2013 ok\u0007\u200B\uD800  '
      ),
      'Hello - world - ok'
    );
    assert.equal(
      sanitizeAiDigestMarkdownCell('Phone | [Pro] (2026) *New*'),
      'Phone \\| \\[Pro\\] \\(2026\\) \\*New\\*'
    );
    assert.equal(
      toCanonicalRateUrl('/smartphones/iphone-16#tab'),
      'https://rate.vn/smartphones/iphone-16'
    );
    assert.equal(
      toCanonicalRateUrl('http://www.rate.vn/deals?cat=laptops'),
      'https://rate.vn/deals?cat=laptops'
    );
    assert.equal(
      toCanonicalRateUrl('https://evil.example/smartphones/iphone-16'),
      'https://rate.vn/deals'
    );
    assert.equal(
      toCanonicalRateUrl('//evil.example/foo'),
      'https://rate.vn/deals'
    );
    assert.equal(
      sanitizeExternalOfferUrl('https://cellphones.com.vn/iphone-16'),
      'https://cellphones.com.vn/iphone-16'
    );
    assert.equal(sanitizeExternalOfferUrl('javascript:alert(1)'), null);
    assert.equal(
      sanitizeExternalOfferUrl('https://user:pass@example.com/item'),
      null
    );
  });

  it('validates query parameters strictly', () => {
    assert.equal(parseAiDigestFormatStrict(undefined), 'json');
    assert.equal(parseAiDigestFormatStrict('MARKDOWN'), 'markdown');
    assert.equal(parseAiDigestFormatStrict('xml'), null);

    assert.equal(parseAiDigestLocaleStrict(undefined), 'vi');
    assert.equal(parseAiDigestLocaleStrict('en'), 'en');
    assert.equal(parseAiDigestLocaleStrict('cs'), null);

    assert.deepEqual(parseAiDigestCategoryStrict(undefined), {
      ok: true,
      value: 'all',
    });
    assert.deepEqual(parseAiDigestCategoryStrict('smartphones'), {
      ok: true,
      value: 'smartphones',
    });
    assert.deepEqual(parseAiDigestCategoryStrict('not-a-category'), {
      ok: false,
    });
    assert.deepEqual(parseAiDigestCategoryStrict(''), { ok: false });

    assert.equal(parseAiDigestLimitStrict(undefined), 10);
    assert.equal(parseAiDigestLimitStrict('1'), 1);
    assert.equal(parseAiDigestLimitStrict('20'), 20);
    assert.equal(parseAiDigestLimitStrict('0'), null);
    assert.equal(parseAiDigestLimitStrict('21'), null);
    assert.equal(parseAiDigestLimitStrict('10.5'), null);
    assert.equal(parseAiDigestLimitStrict('5abc'), null);
  });

  it('builds 5-star-only, ASCII-hyphen-only JSON payloads with deduplicated category counts', () => {
    const payload = buildAiDigestPayload(createMockRadar(), {
      locale: 'en',
      limit: 10,
    });

    assert.equal(payload.ratingScale, '5-star');
    assert.equal(payload.canonicalUrl, 'https://rate.vn/deals');
    assert.equal(payload.genuineDeals.length, 2);
    assert.equal(payload.fakeSaleTraps.length, 1);
    assert.equal(payload.priceSpreadLeaders.length, 1);

    // 8.6 -> 4.3 stars, 9.0 -> 4.5 stars, null -> null (never leaks 0-10 score)
    assert.equal(payload.genuineDeals[0]?.expertRatingStars5, 4.3);
    assert.equal(payload.genuineDeals[0]?.expertRatingStarsText, '★ 4.3');
    assert.equal(payload.genuineDeals[1]?.expertRatingStars5, null);
    assert.equal(payload.fakeSaleTraps[0]?.expertRatingStars5, 4.5);
    assert.equal(payload.fakeSaleTraps[0]?.expertRatingStarsText, '★ 4.5');
    assert.equal('jreviewsScore10' in payload.genuineDeals[0]!, false);

    // Foreign / unsafe URLs normalized or nulled (foreign productHref falls back to canonical item URL)
    assert.equal(
      payload.genuineDeals[0]?.canonicalUrl,
      'https://rate.vn/smartphones/iphone-16-256gb'
    );
    assert.equal(
      payload.genuineDeals[1]?.canonicalUrl,
      'https://rate.vn/laptops/macbook-air-m3'
    );
    assert.equal(payload.genuineDeals[1]?.offerUrl, null);
    assert.equal(payload.fakeSaleTraps[0]?.offerUrl, null);

    // Smartphones appears in both genuineDeals and priceSpreadLeaders with same slug -> count = 1
    const smartphonesCount = payload.categoryCounts.find(
      (entry) => entry.categorySlug === 'smartphones'
    );
    assert.deepEqual(smartphonesCount, {
      categorySlug: 'smartphones',
      count: 1,
      genuineDeals: 1,
      fakeSaleTraps: 0,
      priceSpreadLeaders: 1,
    });

    const serialized = JSON.stringify(payload);
    assert.equal(EM_EN_DASH_RE.test(serialized), false);
    assert.equal(TEN_POINT_RE.test(serialized), false);
  });

  it('respects section limits and renders clean Markdown in vi and en', () => {
    const radar = createMockRadar();
    const enPayload = buildAiDigestPayload(radar, {
      locale: 'en',
      category: 'smartphones',
      limit: 1,
    });
    assert.equal(enPayload.genuineDeals.length, 1);
    assert.equal(
      enPayload.canonicalUrl,
      'https://rate.vn/deals?cat=smartphones'
    );

    const enMd = formatAiDigestMarkdown(enPayload);
    assert.match(enMd, /^# Rate AI Deal Digest/m);
    assert.match(enMd, /https:\/\/rate\.vn\/smartphones\/iphone-16-256gb/);
    assert.match(enMd, /★ 4\.3/);
    assert.match(enMd, /-11\.4%/);
    assert.match(enMd, /-29\.2%/);
    assert.match(enMd, /\+25%/);
    assert.match(
      enMd,
      /\| Original Price \| Claimed Off \| Original vs Median \|/
    );
    assert.match(
      enPayload.fakeSaleTraps[0]?.summary ?? '',
      /from original .*12,000,000/
    );
    assert.match(
      enPayload.fakeSaleTraps[0]?.summary ?? '',
      /\+25% above median/
    );
    assert.match(enMd, /\| 17\.9% \| 4 \|/);
    assert.match(enMd, /Lowest current price/);
    assert.doesNotMatch(enMd, /All-time low/i);
    assert.match(enPayload.genuineDeals[0]?.summary ?? '', /-11\.4%/);
    assert.match(
      enPayload.genuineDeals[0]?.summary ?? '',
      /Lowest current price/
    );
    assert.match(
      enPayload.priceSpreadLeaders[0]?.summary ?? '',
      /17\.9% spread/
    );
    assert.match(enMd, /## Fake-Sale Traps/);
    assert.match(enMd, /## Cross-Platform Price Spreads/);
    assert.match(enMd, /## Category Counts/);
    assert.equal(EM_EN_DASH_RE.test(enMd), false);
    assert.equal(TEN_POINT_RE.test(enMd), false);
    // Escaped pipe in merchant name must not break table columns
    assert.match(enMd, /CellphoneS \\\| Official/);

    const viPayload = buildAiDigestPayload(radar, { locale: 'vi', limit: 5 });
    const viMd = formatAiDigestMarkdown(viPayload);
    assert.match(viMd, /^# Ban tin Deal Rate cho AI/m);
    assert.match(viMd, /★ 4,3/);
    assert.match(viMd, /-11,4%/);
    assert.match(viMd, /\| 17,9% \| 4 \|/);
    assert.match(viMd, /Gia thap nhat hien tai/);
    assert.match(viPayload.genuineDeals[0]?.summary ?? '', /11,4%/);
    assert.match(viPayload.priceSpreadLeaders[0]?.summary ?? '', /17,9%/);
    assert.equal(EM_EN_DASH_RE.test(viMd), false);
    assert.equal(TEN_POINT_RE.test(viMd), false);
  });
});
