import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAiDigestPayload,
  formatAiDigestMarkdown,
  parseAiDigestCategoryStrict,
  parseAiDigestFormatStrict,
  parseAiDigestLimitStrict,
  parseAiDigestLocaleStrict,
  parseAiDigestMinTrustStrict,
  parseAiDigestOfficialOnlyStrict,
  parseAiDigestPlatformStrict,
  sanitizeAiDigestMarkdownCell,
  sanitizeAiDigestText,
  sanitizeExternalOfferUrl,
  toCanonicalRateUrl,
} from '../ai-digest';
import type { CrossPlatformDealRadarResponse } from '@/server/rate/deals';
import { computeCrossPlatformDealRadarFromData } from '@/server/rate/deals';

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
        ratingSource: 'expert',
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
        ratingSource: 'none',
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
        ratingSource: 'buyer',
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
    assert.equal(payload.comparisonScope, 'current_market_offers');
    assert.equal(payload.canonicalUrl, 'https://rate.vn/deals');
    assert.equal(payload.genuineDeals.length, 2);
    assert.equal(payload.fakeSaleTraps.length, 1);
    assert.equal(payload.priceSpreadLeaders.length, 1);

    // Verdict maps genuine_all_time_low -> lowest_current_price with explicit comparisonScope
    assert.equal(payload.genuineDeals[0]?.verdict, 'lowest_current_price');
    assert.equal(
      payload.genuineDeals[0]?.comparisonScope,
      'current_market_offers'
    );
    assert.equal(payload.genuineDeals[1]?.verdict, 'best_market_deal');
    assert.equal(payload.fakeSaleTraps[0]?.verdict, 'inflated_fake_sale');

    // Expert rating populates expertRatingStars5; buyer fallback NEVER populates expertRatingStars5
    assert.equal(payload.genuineDeals[0]?.ratingSource, 'expert');
    assert.equal(payload.genuineDeals[0]?.ratingStars5, 4.3);
    assert.equal(payload.genuineDeals[0]?.ratingStarsText, '★ 4.3');
    assert.equal(payload.genuineDeals[0]?.expertRatingStars5, 4.3);
    assert.equal(payload.genuineDeals[0]?.expertRatingStarsText, '★ 4.3');

    assert.equal(payload.genuineDeals[1]?.ratingSource, 'none');
    assert.equal(payload.genuineDeals[1]?.ratingStars5, null);
    assert.equal(payload.genuineDeals[1]?.expertRatingStars5, null);

    assert.equal(payload.fakeSaleTraps[0]?.ratingSource, 'buyer');
    assert.equal(payload.fakeSaleTraps[0]?.ratingStars5, 4.5);
    assert.equal(payload.fakeSaleTraps[0]?.ratingStarsText, '★ 4.5');
    assert.equal(payload.fakeSaleTraps[0]?.expertRatingStars5, null);
    assert.equal(payload.fakeSaleTraps[0]?.expertRatingStarsText, null);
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
    assert.equal(serialized.includes('genuine_all_time_low'), false);
  });

  it('fails closed on missing or marketplace rating provenance and propagates source from deal radar', () => {
    const radar = createMockRadar();
    // Omitted provenance must not leak as expert or buyer rating
    const dealWithoutSource = { ...radar.genuineDeals[0]! };
    delete dealWithoutSource.ratingSource;
    const marketplaceDeal = {
      ...radar.genuineDeals[1]!,
      jreviewsScore10: 8.8,
      ratingSource: 'marketplace' as const,
    };
    const payload = buildAiDigestPayload(
      {
        ...radar,
        generatedAt: 'not-a-valid-date',
        genuineDeals: [dealWithoutSource, marketplaceDeal],
      },
      { locale: 'en', limit: 5 }
    );

    assert.equal(payload.generatedAt, null);
    assert.equal(payload.genuineDeals[0]?.ratingSource, 'none');
    assert.equal(payload.genuineDeals[0]?.ratingStars5, null);
    assert.equal(payload.genuineDeals[0]?.expertRatingStars5, null);

    assert.equal(payload.genuineDeals[1]?.ratingSource, 'marketplace');
    assert.equal(payload.genuineDeals[1]?.ratingStars5, 4.4);
    assert.equal(payload.genuineDeals[1]?.expertRatingStars5, null);
    assert.equal(payload.genuineDeals[1]?.expertRatingStarsText, null);

    const md = formatAiDigestMarkdown(payload);
    assert.match(md, /Generated at: Unknown/);
    assert.doesNotMatch(md, /1970-01-01/);
    assert.doesNotMatch(md, /★ 4\.4/);

    const makeCluster = (
      slug: string,
      masterOverrides: Record<string, unknown>
    ) => ({
      master: {
        id: `mp-${slug}`,
        slug,
        name: `Product ${slug}`,
        brand: 'Brand',
        model: slug,
        model_key: slug,
        category_id: 'cat-1',
        category_slug: 'smartphones',
        entity_type: 'product',
        status: 'published',
        min_price: 10_000_000,
        max_price: 12_000_000,
        merchant_count: 3,
        rating_score: null,
        user_rating_weighted: null,
        average_rating: null,
        total_reviews: null,
        authentic_review_count: null,
        expert_rating: null,
        ...masterOverrides,
      },
      offers: [
        {
          id: `o1-${slug}`,
          master_product_id: `mp-${slug}`,
          merchant_id: 'm1',
          platform: 'cellphones',
          url: `https://cellphones.com.vn/${slug}`,
          price_current: 10_000_000,
          price_original: 12_000_000,
          currency: 'VND' as const,
          in_stock: true,
          merchant: {
            id: 'm1',
            platform: 'cellphones',
            name: 'CellphoneS',
            is_official: true,
            risk_score: 10,
          },
        },
        {
          id: `o2-${slug}`,
          master_product_id: `mp-${slug}`,
          merchant_id: 'm2',
          platform: 'fptshop',
          url: `https://fptshop.com.vn/${slug}`,
          price_current: 12_000_000,
          price_original: 12_000_000,
          currency: 'VND' as const,
          in_stock: true,
          merchant: {
            id: 'm2',
            platform: 'fptshop',
            name: 'FPT Shop',
            is_official: true,
            risk_score: 10,
          },
        },
        {
          id: `o3-${slug}`,
          master_product_id: `mp-${slug}`,
          merchant_id: 'm3',
          platform: 'tiki',
          url: `https://tiki.vn/${slug}`,
          price_current: 12_000_000,
          price_original: 12_000_000,
          currency: 'VND' as const,
          in_stock: true,
          merchant: {
            id: 'm3',
            platform: 'tiki',
            name: 'Tiki',
            is_official: true,
            risk_score: 10,
          },
        },
      ],
    });

    const computed = computeCrossPlatformDealRadarFromData(
      [
        makeCluster('exp', { expert_rating: 8.6, rating_score: 4.1 }),
        makeCluster('buy', { expert_rating: null, rating_score: 4.2 }),
        makeCluster('unr', { expert_rating: null, rating_score: null }),
      ] as unknown as Parameters<
        typeof computeCrossPlatformDealRadarFromData
      >[0],
      { limit: 10 }
    );
    const bySlug = new Map(
      computed.genuineDeals.map((d) => [d.productSlug, d])
    );
    assert.equal(bySlug.get('exp')?.ratingSource, 'expert');
    assert.equal(bySlug.get('buy')?.ratingSource, 'buyer');
    assert.equal(bySlug.get('unr')?.ratingSource, 'none');
  });

  it('percent-encodes parentheses in canonical URLs inside Markdown links', () => {
    const radar = createMockRadar();
    radar.genuineDeals[0]!.productHref = '/smartphones/iphone-16-(256gb)-pro';
    radar.fakeSaleTraps[0]!.productHref = '/earbuds/sony-(black)';
    radar.priceSpreadLeaders[0]!.productHref =
      '/smartphones/iphone-16-(256gb)-pro';
    const payload = buildAiDigestPayload(radar, { locale: 'en', limit: 5 });
    const md = formatAiDigestMarkdown(payload);
    assert.match(
      md,
      /\(https:\/\/rate\.vn\/smartphones\/iphone-16-%28256gb%29-pro\)/
    );
    assert.match(md, /\(https:\/\/rate\.vn\/earbuds\/sony-%28black%29\)/);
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
    assert.match(viMd, /^# Bản tin Deal Rate cho AI/m);
    assert.match(viMd, /Cập nhật lúc:/);
    assert.match(viMd, /URL chính thức:/);
    assert.match(viMd, /Phạm vi so sánh: giá thị trường hiện tại/);
    assert.match(viMd, /★ 4,3/);
    assert.doesNotMatch(viMd, /★ 4,5/);
    assert.match(viMd, /-11,4%/);
    assert.match(viMd, /\| 17,9% \| 4 \|/);
    assert.match(viMd, /Giá thấp nhất hiện tại/);
    assert.match(viMd, /## Cảnh báo giảm giá ảo/);
    assert.match(viMd, /## Chênh lệch giá giữa các sàn/);
    assert.match(viMd, /## Số lượng theo danh mục/);
    assert.match(
      viPayload.genuineDeals[0]?.summary ?? '',
      /Giá thấp nhất hiện tại.*11,4%/
    );
    assert.match(
      viPayload.fakeSaleTraps[0]?.summary ?? '',
      /^Cảnh báo:.*từ giá gốc/
    );
    assert.match(
      viPayload.priceSpreadLeaders[0]?.summary ?? '',
      /^Chênh lệch 17,9% qua 4 sàn/
    );
    assert.equal(EM_EN_DASH_RE.test(viMd), false);
    assert.equal(TEN_POINT_RE.test(viMd), false);
    assert.equal(EM_EN_DASH_RE.test(JSON.stringify(viPayload)), false);
  });

  it('validates officialOnly, platform, and minTrust strictly (DOS/Rate#6560)', () => {
    assert.equal(parseAiDigestOfficialOnlyStrict(undefined), false);
    assert.equal(parseAiDigestOfficialOnlyStrict('true'), true);
    assert.equal(parseAiDigestOfficialOnlyStrict('FALSE'), false);
    assert.equal(parseAiDigestOfficialOnlyStrict(' true '), true);
    for (const bad of [
      '',
      '1',
      '0',
      'yes',
      'no',
      'true\u0000',
      'true\uD800',
      't'.repeat(65),
    ]) {
      assert.equal(
        parseAiDigestOfficialOnlyStrict(bad),
        null,
        `Expected null for officialOnly=${JSON.stringify(bad)}`
      );
    }

    assert.equal(parseAiDigestPlatformStrict(undefined), 'all');
    assert.equal(parseAiDigestPlatformStrict('all'), 'all');
    assert.equal(parseAiDigestPlatformStrict('ALL'), 'all');
    assert.equal(parseAiDigestPlatformStrict('CellphoneS'), 'cellphones');
    assert.equal(parseAiDigestPlatformStrict('  SHOPEE  '), 'shopee');
    for (const bad of [
      '',
      '   ',
      'unknown-platform',
      '__proto__',
      'constructor',
      'toString',
      'shopee\u0007',
      'shopee\uD800',
      'a'.repeat(65),
    ]) {
      assert.equal(
        parseAiDigestPlatformStrict(bad),
        null,
        `Expected null for platform=${JSON.stringify(bad)}`
      );
    }

    assert.equal(parseAiDigestMinTrustStrict(undefined), 0);
    assert.equal(parseAiDigestMinTrustStrict('0'), 0);
    assert.equal(parseAiDigestMinTrustStrict('0.0'), 0);
    assert.equal(parseAiDigestMinTrustStrict('80'), 80);
    assert.equal(parseAiDigestMinTrustStrict('87.5'), 87.5);
    assert.equal(parseAiDigestMinTrustStrict('100'), 100);
    assert.equal(parseAiDigestMinTrustStrict('100.0'), 100);
    for (const bad of [
      '',
      '   ',
      '-1',
      '100.1',
      '101',
      'NaN',
      'Infinity',
      '1e2',
      '0x50',
      '080',
      '80abc',
      '80.01',
      '80.000001',
      '.5',
      '5.',
      '80\u0000',
      '80\uD800',
      '1'.repeat(65),
    ]) {
      assert.equal(
        parseAiDigestMinTrustStrict(bad),
        null,
        `Expected null for minTrust=${JSON.stringify(bad)}`
      );
    }
  });

  it('filters digest items by officialOnly, platform, and minTrust and echoes metadata in JSON and Markdown (DOS/Rate#6560)', () => {
    const radar = createMockRadar();

    // Default metadata stays backwards compatible
    const defaultPayload = buildAiDigestPayload(radar, { locale: 'en' });
    assert.equal(defaultPayload.officialOnly, false);
    assert.equal(defaultPayload.platform, 'all');
    assert.equal(defaultPayload.minTrust, 0);
    assert.equal(defaultPayload.genuineDeals.length, 2);
    assert.equal(defaultPayload.fakeSaleTraps.length, 1);
    assert.equal(defaultPayload.priceSpreadLeaders.length, 1);

    // officialOnly=true keeps official deals only, drops non-official trap, omits spreads
    const officialPayload = buildAiDigestPayload(radar, {
      locale: 'en',
      officialOnly: true,
    });
    assert.equal(officialPayload.officialOnly, true);
    assert.equal(officialPayload.genuineDeals.length, 2);
    assert.equal(officialPayload.fakeSaleTraps.length, 0);
    assert.equal(officialPayload.priceSpreadLeaders.length, 0);
    assert.equal(officialPayload.summary.genuineDealCount, 2);
    assert.equal(officialPayload.summary.fakeSaleTrapCount, 0);
    assert.equal(officialPayload.summary.priceSpreadCount, 0);
    const officialMd = formatAiDigestMarkdown(officialPayload);
    assert.match(officialMd, /- Official Mall only: yes/);
    assert.match(officialMd, /Omitted when officialOnly=true or minTrust > 0/);

    // platform filter matches deals, traps, and spread endpoints (cheapestPlatform/priciestPlatform)
    const platformPayload = buildAiDigestPayload(radar, {
      locale: 'en',
      platform: 'fptshop',
    });
    assert.equal(platformPayload.platform, 'fptshop');
    assert.equal(platformPayload.genuineDeals.length, 0);
    assert.equal(platformPayload.fakeSaleTraps.length, 0);
    assert.equal(platformPayload.priceSpreadLeaders.length, 1);
    assert.equal(
      platformPayload.priceSpreadLeaders[0]?.priciestPlatform,
      'fptshop'
    );

    const shopeePayload = buildAiDigestPayload(radar, {
      locale: 'vi',
      platform: 'SHOPEE' as unknown as 'shopee',
    });
    assert.equal(shopeePayload.platform, 'shopee');
    assert.equal(shopeePayload.genuineDeals.length, 0);
    assert.equal(shopeePayload.fakeSaleTraps.length, 1);
    assert.equal(shopeePayload.priceSpreadLeaders.length, 0);

    // minTrust maps to merchantRiskScore <= 100 - minTrust and fails closed on null risk
    const trust88Payload = buildAiDigestPayload(radar, {
      locale: 'en',
      minTrust: 88,
    });
    assert.equal(trust88Payload.minTrust, 88);
    assert.deepEqual(
      trust88Payload.genuineDeals.map((d) => d.id),
      ['deal-1']
    );
    assert.equal(trust88Payload.fakeSaleTraps.length, 0);
    assert.equal(trust88Payload.priceSpreadLeaders.length, 0);

    const trust89Payload = buildAiDigestPayload(radar, {
      locale: 'en',
      minTrust: 89,
    });
    assert.equal(trust89Payload.genuineDeals.length, 0);

    // Exact decimal comparison: 100 - 80.1 = 19.9
    const decimalRadar = createMockRadar();
    decimalRadar.genuineDeals[0]!.merchantRiskScore = 19.9;
    decimalRadar.genuineDeals[1]!.merchantRiskScore = 19.9001;
    const decimalPayload = buildAiDigestPayload(decimalRadar, {
      locale: 'en',
      minTrust: 80.1,
    });
    assert.deepEqual(
      decimalPayload.genuineDeals.map((d) => d.id),
      ['deal-1']
    );

    // Combined filters + Vietnamese Markdown header + hygiene
    const combinedVi = buildAiDigestPayload(radar, {
      locale: 'vi',
      officialOnly: true,
      platform: 'cellphones',
      minTrust: 85,
    });
    assert.deepEqual(
      combinedVi.genuineDeals.map((d) => d.id),
      ['deal-1']
    );
    assert.equal(combinedVi.fakeSaleTraps.length, 0);
    assert.equal(combinedVi.priceSpreadLeaders.length, 0);
    assert.equal(combinedVi.summary.categoryCount, 1);
    const combinedMdVi = formatAiDigestMarkdown(combinedVi);
    assert.match(combinedMdVi, /- Sàn: cellphones/);
    assert.match(combinedMdVi, /- Chỉ Official Mall: có/);
    assert.match(
      combinedMdVi,
      /- Độ tin cậy tối thiểu: 85\/100 \(merchantRiskScore <= 15\)/
    );
    assert.equal(EM_EN_DASH_RE.test(combinedMdVi), false);
    assert.equal(TEN_POINT_RE.test(combinedMdVi), false);
    assert.equal(EM_EN_DASH_RE.test(JSON.stringify(combinedVi)), false);
  });

  it('ignores inherited prototype properties on buildAiDigestPayload options (DOS/Rate#6560)', () => {
    const proto = {
      officialOnly: true,
      platform: 'shopee',
      minTrust: 99,
      limit: 1,
    };
    const inheritedOptions = Object.create(proto) as Record<string, unknown>;
    const payload = buildAiDigestPayload(createMockRadar(), inheritedOptions);
    assert.equal(payload.officialOnly, false);
    assert.equal(payload.platform, 'all');
    assert.equal(payload.minTrust, 0);
    assert.equal(payload.limit, 10);
    assert.equal(payload.genuineDeals.length, 2);
  });

  it('selects qualifying official/high-trust offers per cluster inside computeCrossPlatformDealRadarFromData while keeping full-cluster median (DOS/Rate#6560)', () => {
    const cluster = {
      master: {
        id: 'mp-dual',
        slug: 'galaxy-s25-256gb',
        name: 'Galaxy S25 256GB',
        brand: 'Samsung',
        model: 's25',
        model_key: 's25',
        category_id: 'cat-1',
        category_slug: 'smartphones',
        entity_type: 'product',
        status: 'published',
        min_price: 19_000_000,
        max_price: 25_000_000,
        merchant_count: 5,
        rating_score: 4.5,
        user_rating_weighted: null,
        average_rating: null,
        total_reviews: 20,
        authentic_review_count: 20,
        expert_rating: 8.6,
      },
      offers: [
        // Cheapest offer: non-official, risk 25 (qualifies unfiltered, MUST NOT hide official low-risk offer)
        {
          id: 'o-cheapest-nonofficial',
          master_product_id: 'mp-dual',
          merchant_id: 'm-unofficial',
          platform: 'shopee',
          url: 'https://shopee.vn/s25-unofficial',
          price_current: 19_000_000,
          price_original: 21_000_000,
          currency: 'VND' as const,
          in_stock: true,
          merchant: {
            id: 'm-unofficial',
            platform: 'shopee',
            name: 'Unofficial Shop',
            is_official: false,
            risk_score: 25,
          },
        },
        // Second cheapest: Official Mall, risk 5 (qualifies for officialOnly=true & minTrust=90)
        {
          id: 'o-official-lowrisk',
          master_product_id: 'mp-dual',
          merchant_id: 'm-official',
          platform: 'cellphones',
          url: 'https://cellphones.com.vn/s25',
          price_current: 20_000_000,
          price_original: 22_000_000,
          currency: 'VND' as const,
          in_stock: true,
          merchant: {
            id: 'm-official',
            platform: 'cellphones',
            name: 'CellphoneS Official',
            is_official: true,
            risk_score: 5,
          },
        },
        // Median anchor offer
        {
          id: 'o-median',
          master_product_id: 'mp-dual',
          merchant_id: 'm-tiki',
          platform: 'tiki',
          url: 'https://tiki.vn/s25',
          price_current: 22_000_000,
          price_original: 22_000_000,
          currency: 'VND' as const,
          in_stock: true,
          merchant: {
            id: 'm-tiki',
            platform: 'tiki',
            name: 'Tiki Trading',
            is_official: true,
            risk_score: 10,
          },
        },
        // Higher fake-sale trap: non-official, risk 60, +50% markup
        {
          id: 'o-trap-nonofficial',
          master_product_id: 'mp-dual',
          merchant_id: 'm-trap-bad',
          platform: 'lazada',
          url: 'https://lazada.vn/s25-trap',
          price_current: 24_000_000,
          price_original: 33_000_000,
          currency: 'VND' as const,
          in_stock: true,
          merchant: {
            id: 'm-trap-bad',
            platform: 'lazada',
            name: 'Shady Trap',
            is_official: false,
            risk_score: 60,
          },
        },
        // Smaller fake-sale trap: official, risk 8, +22.7% markup (must surface when officialOnly/minTrust=90)
        {
          id: 'o-trap-official',
          master_product_id: 'mp-dual',
          merchant_id: 'm-trap-off',
          platform: 'fptshop',
          url: 'https://fptshop.com.vn/s25-trap',
          price_current: 23_000_000,
          price_original: 27_000_000,
          currency: 'VND' as const,
          in_stock: true,
          merchant: {
            id: 'm-trap-off',
            platform: 'fptshop',
            name: 'FPT Official',
            is_official: true,
            risk_score: 8,
          },
        },
      ],
    };

    const unfiltered = computeCrossPlatformDealRadarFromData(
      [cluster] as unknown as Parameters<
        typeof computeCrossPlatformDealRadarFromData
      >[0],
      { limit: 10 }
    );
    assert.equal(unfiltered.genuineDeals[0]?.platform, 'shopee');
    assert.equal(unfiltered.genuineDeals[0]?.marketMedianPrice, 22_000_000);
    assert.equal(unfiltered.fakeSaleTraps[0]?.platform, 'lazada');
    assert.equal(unfiltered.priceSpreadLeaders.length, 1);

    const officialAndTrust = computeCrossPlatformDealRadarFromData(
      [cluster] as unknown as Parameters<
        typeof computeCrossPlatformDealRadarFromData
      >[0],
      { limit: 10, officialOnly: true, minTrust: 90 }
    );
    assert.equal(officialAndTrust.genuineDeals.length, 1);
    assert.equal(officialAndTrust.genuineDeals[0]?.platform, 'cellphones');
    assert.equal(officialAndTrust.genuineDeals[0]?.priceCurrent, 20_000_000);
    assert.equal(officialAndTrust.genuineDeals[0]?.isOfficialMall, true);
    assert.equal(officialAndTrust.genuineDeals[0]?.merchantRiskScore, 5);
    assert.equal(
      officialAndTrust.genuineDeals[0]?.marketMedianPrice,
      22_000_000
    );
    assert.equal(officialAndTrust.genuineDeals[0]?.marketOfferCount, 5);
    assert.equal(officialAndTrust.fakeSaleTraps.length, 1);
    assert.equal(officialAndTrust.fakeSaleTraps[0]?.platform, 'fptshop');
    assert.equal(officialAndTrust.fakeSaleTraps[0]?.isOfficialMall, true);
    assert.equal(officialAndTrust.fakeSaleTraps[0]?.merchantRiskScore, 8);
    assert.equal(officialAndTrust.priceSpreadLeaders.length, 0);

    const digest = buildAiDigestPayload(officialAndTrust, {
      locale: 'en',
      officialOnly: true,
      minTrust: 90,
    });
    assert.equal(digest.genuineDeals.length, 1);
    assert.equal(digest.genuineDeals[0]?.platform, 'cellphones');
    assert.equal(digest.fakeSaleTraps.length, 1);
    assert.equal(digest.fakeSaleTraps[0]?.platform, 'fptshop');
    assert.equal(digest.priceSpreadLeaders.length, 0);
  });

  it('prefers single-rounded rawRating5 over jreviewsScore10 and falls back when absent or invalid (DOS/Rate#6906)', () => {
    const radar = createMockRadar();
    const baseDeal = radar.genuineDeals[0]!;
    const dealWithoutRaw = { ...baseDeal, id: 'deal-omitted' };
    delete dealWithoutRaw.rawRating5;

    const payload = buildAiDigestPayload(
      {
        ...radar,
        genuineDeals: [
          {
            ...baseDeal,
            id: 'deal-expert-424',
            jreviewsScore10: 8.5,
            rawRating5: 4.24,
            ratingSource: 'expert',
          },
          {
            ...baseDeal,
            id: 'deal-buyer-424',
            jreviewsScore10: 8.5,
            rawRating5: 4.24,
            ratingSource: 'buyer',
          },
          {
            ...baseDeal,
            id: 'deal-none-424',
            jreviewsScore10: 8.5,
            rawRating5: 4.24,
            ratingSource: 'none',
          },
          {
            ...baseDeal,
            id: 'deal-over-5',
            jreviewsScore10: 8.5,
            rawRating5: 5.4,
            ratingSource: 'expert',
          },
          {
            ...dealWithoutRaw,
            jreviewsScore10: 8.5,
            ratingSource: 'expert',
          },
          {
            ...baseDeal,
            id: 'deal-null',
            jreviewsScore10: 8.5,
            rawRating5: null,
            ratingSource: 'expert',
          },
          {
            ...baseDeal,
            id: 'deal-zero',
            jreviewsScore10: 8.5,
            rawRating5: 0,
            ratingSource: 'expert',
          },
          {
            ...baseDeal,
            id: 'deal-neg',
            jreviewsScore10: 8.5,
            rawRating5: -1,
            ratingSource: 'expert',
          },
          {
            ...baseDeal,
            id: 'deal-nan',
            jreviewsScore10: 8.5,
            rawRating5: Number.NaN,
            ratingSource: 'expert',
          },
        ],
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      },
      { locale: 'en', limit: 20 }
    );

    const byId = new Map(payload.genuineDeals.map((d) => [d.id, d]));

    const expert424 = byId.get('deal-expert-424')!;
    assert.equal(expert424.ratingStars5, 4.2);
    assert.equal(expert424.ratingStarsText, '★ 4.2');
    assert.equal(expert424.expertRatingStars5, 4.2);
    assert.equal(expert424.expertRatingStarsText, '★ 4.2');
    assert.equal('rawRating5' in expert424, false);

    const buyer424 = byId.get('deal-buyer-424')!;
    assert.equal(buyer424.ratingSource, 'buyer');
    assert.equal(buyer424.ratingStars5, 4.2);
    assert.equal(buyer424.ratingStarsText, '★ 4.2');
    assert.equal(buyer424.expertRatingStars5, null);
    assert.equal(buyer424.expertRatingStarsText, null);

    const none424 = byId.get('deal-none-424')!;
    assert.equal(none424.ratingSource, 'none');
    assert.equal(none424.ratingStars5, null);
    assert.equal(none424.ratingStarsText, null);
    assert.equal(none424.expertRatingStars5, null);
    assert.equal(none424.expertRatingStarsText, null);

    const over5 = byId.get('deal-over-5')!;
    assert.equal(over5.ratingStars5, 5);
    assert.equal(over5.ratingStarsText, '★ 5.0');
    assert.equal(over5.expertRatingStars5, 5);
    assert.equal(over5.expertRatingStarsText, '★ 5.0');

    for (const fallbackId of [
      'deal-omitted',
      'deal-null',
      'deal-zero',
      'deal-neg',
      'deal-nan',
    ]) {
      const deal = byId.get(fallbackId)!;
      assert.equal(deal.ratingStars5, 4.3, fallbackId);
      assert.equal(deal.ratingStarsText, '★ 4.3', fallbackId);
      assert.equal(deal.expertRatingStars5, 4.3, fallbackId);
      assert.equal(deal.expertRatingStarsText, '★ 4.3', fallbackId);
    }

    const serialized = JSON.stringify(payload);
    assert.equal(TEN_POINT_RE.test(serialized), false);
    assert.equal(serialized.includes('rawRating5'), false);
    const md = formatAiDigestMarkdown(payload);
    assert.equal(TEN_POINT_RE.test(md), false);
    assert.ok(md.includes('★ 4.2'));
  });
});
