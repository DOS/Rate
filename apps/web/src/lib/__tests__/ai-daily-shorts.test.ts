import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AI_DAILY_SHORTS_MAX_BEAT_LENGTH,
  AI_DAILY_SHORTS_MAX_CTA_LENGTH,
  AI_DAILY_SHORTS_MAX_DURATION_SEC,
  AI_DAILY_SHORTS_MAX_HASHTAG_LENGTH,
  AI_DAILY_SHORTS_MAX_HASHTAGS,
  AI_DAILY_SHORTS_MAX_HOOK_LENGTH,
  AI_DAILY_SHORTS_MAX_TITLE_LENGTH,
  AI_DAILY_SHORTS_MIN_DURATION_SEC,
  buildAiDailyShortsPack,
  type AiDailyShortScript,
  type AiDailyShortsPack,
} from '../ai-daily-shorts';
import {
  buildAiDigestPayload,
  parseAiDigestFormatStrict,
  type AiDigestLocale,
  type AiDigestPayload,
} from '../ai-digest';
import type { CrossPlatformDealRadarResponse } from '@/server/rate/deals';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+(?:điểm\s+)?10/i;
const CONTROL_OR_BIDI_RE =
  /[\p{Cc}\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/u;
const BRAND_DOMAIN_IN_PROSE_RE = /rate\.vn/i;

function createSampleRadar(): CrossPlatformDealRadarResponse {
  return {
    generatedAt: '2027-01-01T04:00:00.000Z',
    categoryFilter: 'all',
    platformFilter: 'all',
    totalClustersAnalyzed: 30,
    totalOffersAnalyzed: 120,
    totalMerchantsAnalyzed: 11,
    genuineDeals: [
      {
        id: 'g-1',
        verdict: 'genuine_all_time_low',
        verdictBadgeVi: 'Gia tot',
        productSlug: 'iphone-16-256gb',
        productName: 'iPhone 16 \u2014 256GB\u200B\u0007',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-256gb#prices',
        imageUrl: null,
        platform: 'cellphones',
        merchantId: 'm-1',
        merchantName: 'CellphoneS \u2013 Official',
        isOfficialMall: true,
        merchantRiskScore: 10,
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
        explanationVi: 'Deal',
        observed_at: '2027-01-01T03:55:00.000Z',
      },
      {
        id: 'g-2',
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
        merchantRiskScore: 15,
        offerUrl: 'https://tiki.vn/macbook-air-m3',
        currency: 'VND',
        priceCurrent: 24_990_000,
        priceOriginal: null,
        marketMedianPrice: 26_500_000,
        marketMinPrice: 24_990_000,
        marketMaxPrice: 27_000_000,
        savingsVsMedianVnd: 1_510_000,
        savingsVsMedianPct: 5.7,
        marketOfferCount: 3,
        claimedDiscountPct: 0,
        fakeMarkupPct: 0,
        jreviewsScore10: null,
        ratingSource: 'none',
        explanationVi: 'Deal',
        observed_at: '2027-01-01T03:50:00.000Z',
      },
    ],
    fakeSaleTraps: [
      {
        id: 'f-1',
        verdict: 'inflated_fake_sale',
        verdictBadgeVi: 'Gia ao',
        productSlug: 'sony-wh1000xm5',
        productName: 'Sony WH-1000XM5 \u2013 Black',
        brand: 'Sony',
        categorySlug: 'earbuds',
        productHref: '/earbuds/sony-wh1000xm5',
        imageUrl: null,
        platform: 'shopee',
        merchantId: 'm-3',
        merchantName: 'Trap Shop',
        isOfficialMall: false,
        merchantRiskScore: 75,
        offerUrl: 'https://shopee.vn/sony-wh1000xm5',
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
        fakeMarkupPct: 76.5,
        jreviewsScore10: 9.0,
        ratingSource: 'buyer',
        explanationVi: 'Trap',
        observed_at: '2027-01-01T03:45:00.000Z',
      },
    ],
    priceSpreadLeaders: [
      {
        id: 's-1',
        productSlug: 'iphone-16-256gb',
        productName: 'iPhone 16 \u2014 256GB',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-256gb',
        imageUrl: null,
        currency: 'VND',
        platformCount: 3,
        offerCount: 5,
        minPrice: 19_500_000,
        maxPrice: 23_500_000,
        medianPrice: 22_000_000,
        spreadVnd: 4_000_000,
        spreadPct: 20.5,
        cheapestPlatform: 'cellphones',
        cheapestMerchantName: 'CellphoneS',
        cheapestOfferUrl: 'https://cellphones.com.vn/iphone-16-256gb',
        priciestPlatform: 'fptshop',
        priciestMerchantName: 'FPT Shop',
        explanationVi: 'Spread',
        observed_at: '2027-01-01T03:55:00.000Z',
      },
    ],
  };
}

function assertScriptHygiene(script: AiDailyShortScript): void {
  assert.ok(
    script.durationSec >= AI_DAILY_SHORTS_MIN_DURATION_SEC &&
      script.durationSec <= AI_DAILY_SHORTS_MAX_DURATION_SEC,
    `durationSec out of range: ${script.durationSec}`
  );
  assert.ok(
    script.beats.length >= 3 && script.beats.length <= 4,
    `beats length out of range: ${script.beats.length}`
  );
  assert.ok(
    script.title.length > 0 &&
      script.title.length <= AI_DAILY_SHORTS_MAX_TITLE_LENGTH
  );
  assert.ok(
    script.hook.length > 0 &&
      script.hook.length <= AI_DAILY_SHORTS_MAX_HOOK_LENGTH
  );
  assert.ok(
    script.cta.length > 0 && script.cta.length <= AI_DAILY_SHORTS_MAX_CTA_LENGTH
  );
  assert.ok(
    script.hashtags.length > 0 &&
      script.hashtags.length <= AI_DAILY_SHORTS_MAX_HASHTAGS
  );
  assert.ok(script.canonicalUrl.startsWith('https://rate.vn/'));

  const proseFields = [
    script.title,
    script.hook,
    script.cta,
    ...script.beats.map((b) => `${b.timeRange} ${b.text}`),
    ...script.hashtags,
  ];
  for (const field of proseFields) {
    assert.equal(EM_EN_DASH_RE.test(field), false, `em/en-dash in: ${field}`);
    assert.equal(TEN_POINT_RE.test(field), false, `/10 scale in: ${field}`);
    assert.equal(
      CONTROL_OR_BIDI_RE.test(field),
      false,
      `control/bidi char in: ${field}`
    );
    assert.equal(
      BRAND_DOMAIN_IN_PROSE_RE.test(field),
      false,
      `rate.vn brand name in prose: ${field}`
    );
  }
  for (const beat of script.beats) {
    assert.ok(beat.timeRange.length > 0 && beat.timeRange.length <= 16);
    assert.ok(
      beat.text.length > 0 &&
        beat.text.length <= AI_DAILY_SHORTS_MAX_BEAT_LENGTH
    );
  }
  for (const tag of script.hashtags) {
    assert.ok(tag.startsWith('#'), `hashtag missing #: ${tag}`);
    assert.ok(tag.length <= AI_DAILY_SHORTS_MAX_HASHTAG_LENGTH);
  }
}

describe('ai-daily-shorts pure generator (DOS/Rate#7121)', () => {
  it('parses format=shorts strictly in parseAiDigestFormatStrict', () => {
    assert.equal(parseAiDigestFormatStrict('shorts'), 'shorts');
    assert.equal(parseAiDigestFormatStrict('SHORTS'), 'shorts');
    assert.equal(parseAiDigestFormatStrict('shorts '), 'shorts');
    assert.equal(parseAiDigestFormatStrict('reels'), null);
  });

  for (const locale of [
    'vi',
    'en',
  ] as const satisfies readonly AiDigestLocale[]) {
    it(`builds a deterministic mixed shorts pack in ${locale} obeying all Rate hard rules`, () => {
      const digest = buildAiDigestPayload(createSampleRadar(), {
        locale,
        limit: 10,
      });
      const pack1 = buildAiDailyShortsPack(digest);
      const pack2 = buildAiDailyShortsPack(digest);

      assert.deepEqual(pack1, pack2);
      assert.equal(pack1.schemaVersion, '1.0');
      assert.equal(pack1.format, 'shorts');
      assert.equal(pack1.locale, locale);
      assert.equal(pack1.generatedAt, '2027-01-01T04:00:00.000Z');
      assert.equal(pack1.ratingScale, '5-star');
      assert.equal(pack1.comparisonScope, 'current_market_offers');
      assert.equal(pack1.canonicalUrl, 'https://rate.vn/deals');
      assert.equal(pack1.scripts.length, 4);

      // Interleaved order: fake_sale_alert, real_deal, price_check, real_deal
      assert.deepEqual(
        pack1.scripts.map((s) => s.verdictType),
        ['fake_sale_alert', 'real_deal', 'price_check', 'real_deal']
      );

      for (const script of pack1.scripts) {
        assertScriptHygiene(script);
      }

      // 5-star ratings rendered with ★ (never /10) and only when ratingSource !== 'none'
      const fakeAlert = pack1.scripts[0];
      const realDealWithRating = pack1.scripts[1];
      const realDealNoRating = pack1.scripts[3];
      assert.ok(fakeAlert);
      assert.ok(realDealWithRating);
      assert.ok(realDealNoRating);

      const expectedBuyerStar = locale === 'vi' ? '★ 4,5' : '★ 4.5';
      const expectedExpertStar = locale === 'vi' ? '★ 4,3' : '★ 4.3';
      assert.ok(
        fakeAlert.beats.some((b) => b.text.includes(expectedBuyerStar)),
        `expected ${expectedBuyerStar} in fake alert beats`
      );
      assert.ok(
        fakeAlert.beats.some((b) =>
          locale === 'vi'
            ? b.text.includes('giá gốc cao hơn trung vị 76,5%')
            : b.text.includes('original price is 76.5% above median')
        ),
        'fake_sale_alert beat must attribute fakeMarkupPct to the original price vs median'
      );
      if (locale === 'en') {
        assert.equal(
          /claimed -\d/.test(fakeAlert.hook),
          false,
          `avoid double negative in hook: ${fakeAlert.hook}`
        );
        assert.equal(
          /is -\d/.test(realDealNoRating.hook),
          false,
          `avoid double negative in hook: ${realDealNoRating.hook}`
        );
      }
      assert.ok(
        realDealWithRating.beats.some((b) =>
          b.text.includes(expectedExpertStar)
        ),
        `expected ${expectedExpertStar} in real deal beats`
      );
      assert.equal(
        realDealNoRating.beats.some((b) => b.text.includes('★')),
        false,
        'must not fabricate rating when ratingSource is none'
      );

      // Untrusted foreign canonical URL falls back to canonical product URL on https://rate.vn
      assert.equal(
        realDealNoRating.canonicalUrl,
        'https://rate.vn/laptops/macbook-air-m3'
      );

      // Serialized pack stays clean of em/en-dashes and /10 ratings
      const serialized = JSON.stringify(pack1);
      assert.equal(EM_EN_DASH_RE.test(serialized), false);
      assert.equal(TEN_POINT_RE.test(serialized), false);
    });
  }

  it('handles empty digest payloads safely without crashing', () => {
    const emptyRadar: CrossPlatformDealRadarResponse = {
      generatedAt: '2027-01-01T00:00:00.000Z',
      categoryFilter: 'all',
      platformFilter: 'all',
      totalClustersAnalyzed: 0,
      totalOffersAnalyzed: 0,
      totalMerchantsAnalyzed: 0,
      genuineDeals: [],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    };
    const digest = buildAiDigestPayload(emptyRadar, { locale: 'en' });
    const pack = buildAiDailyShortsPack(digest);

    assert.equal(pack.schemaVersion, '1.0');
    assert.equal(pack.format, 'shorts');
    assert.equal(pack.locale, 'en');
    assert.equal(pack.generatedAt, '2027-01-01T00:00:00.000Z');
    assert.equal(pack.canonicalUrl, 'https://rate.vn/deals');
    assert.deepEqual(pack.scripts, []);
  });

  it('enforces maxScripts bounds and handles sparse arrays / tampered ratings / unsafe keys', () => {
    const tamperedDigest = {
      schemaVersion: '1.0',
      generatedAt: 'invalid-date',
      comparisonScope: 'current_market_offers',
      locale: 'en',
      category: 'smartphones',
      limit: 2,
      officialOnly: false,
      platform: 'all',
      minTrust: 0,
      ratingScale: '5-star',
      canonicalUrl: 'https://evil.example/deals',
      summary: {
        totalClustersAnalyzed: 0,
        totalOffersAnalyzed: 0,
        totalMerchantsAnalyzed: 0,
        genuineDealCount: 0,
        fakeSaleTrapCount: 0,
        priceSpreadCount: 0,
        categoryCount: 0,
      },
      categoryCounts: [],
      genuineDeals: [
        // Sparse hole below
        undefined,
        {
          id: 'tampered-1',
          verdict: 'lowest_current_price',
          comparisonScope: 'current_market_offers',
          productSlug: 'galaxy-s25',
          productName: `Galaxy ${'S25 '.repeat(40)} \u2014 Ultra`,
          brand: 'Samsung \u2013 Mobile',
          categorySlug: 'smartphones',
          canonicalUrl: 'javascript:alert(1)',
          platform: 'cellphones',
          merchantName: `Store ${'A'.repeat(120)}`,
          isOfficialMall: true,
          merchantRiskScore: 5,
          offerUrl: null,
          currency: 'VND',
          priceCurrent: 20_000_000,
          priceOriginal: null,
          marketMedianPrice: 23_000_000,
          savingsVsMedianVnd: 3_000_000,
          savingsVsMedianPct: 13.0,
          marketOfferCount: 4,
          claimedDiscountPct: 0,
          fakeMarkupPct: 0,
          ratingSource: 'expert',
          ratingStars5: 4.4,
          ratingStarsText: '8.8/10',
          expertRatingStars5: 4.4,
          expertRatingStarsText: '8.8/10',
          summary: '',
          observedAt: '2027-01-01T01:00:00.000Z',
        },
        JSON.parse('{"__proto__":{"polluted":true},"productSlug":"bad-proto"}'),
      ],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    } as unknown as AiDigestPayload;

    const pack: AiDailyShortsPack = buildAiDailyShortsPack(tamperedDigest, {
      maxScripts: 1,
    });
    assert.equal(pack.generatedAt, null);
    assert.equal(pack.canonicalUrl, 'https://rate.vn/deals?cat=smartphones');
    assert.equal(pack.scripts.length, 1);
    assert.equal(Object.prototype.hasOwnProperty.call({}, 'polluted'), false);

    const script = pack.scripts[0];
    assert.ok(script);
    assertScriptHygiene(script);
    assert.equal(script.productSlug, 'galaxy-s25');
    assert.equal(script.canonicalUrl, 'https://rate.vn/smartphones/galaxy-s25');
    assert.ok(script.beats.some((b) => b.text.includes('★ 4.4')));
    assert.equal(JSON.stringify(script).includes('8.8/10'), false);
  });

  it('returns an empty safe pack when given non-plain or throwing inputs', () => {
    const hostile = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(hostile, 'genuineDeals', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const pack = buildAiDailyShortsPack(hostile as unknown as AiDigestPayload);
    assert.equal(pack.format, 'shorts');
    assert.equal(pack.locale, 'vi');
    assert.equal(pack.canonicalUrl, 'https://rate.vn/deals');
    assert.deepEqual(pack.scripts, []);

    const nullPack = buildAiDailyShortsPack(null as unknown as AiDigestPayload);
    assert.deepEqual(nullPack.scripts, []);
  });

  it('does not truncate Vietnamese price_check CTA mid-word for 100-char product names', () => {
    const longName =
      'Dien thoai sieu mong cao cap phien ban dac biet mau den titan dung luong 512GB chinh hang Viet Nam ok';
    assert.ok(longName.length >= 100);
    const radar = createSampleRadar();
    radar.genuineDeals = [];
    radar.fakeSaleTraps = [];
    radar.priceSpreadLeaders = [
      {
        ...radar.priceSpreadLeaders[0]!,
        productName: longName,
      },
    ];
    const digest = buildAiDigestPayload(radar, { locale: 'vi', limit: 1 });
    const pack = buildAiDailyShortsPack(digest);
    const script = pack.scripts[0];
    assert.ok(script);
    assertScriptHygiene(script);
    assert.ok(
      script.cta.endsWith('trước khi chọn nơi mua.'),
      `CTA truncated unexpectedly: ${script.cta}`
    );
  });

  it('transliterates Vietnamese brand hashtags and skips placeholder brands', () => {
    const radar = createSampleRadar();
    radar.fakeSaleTraps = [];
    radar.priceSpreadLeaders = [];
    radar.genuineDeals = [
      {
        ...radar.genuineDeals[0]!,
        id: 'vn-brand-1',
        productSlug: 'may-loc-nuoc',
        productName: 'May loc nuoc',
        brand: 'Điện Máy Xanh',
      },
      {
        ...radar.genuineDeals[1]!,
        id: 'vn-brand-placeholder',
        productSlug: 'phu-kien-khac',
        productName: 'Phu kien',
        brand: 'Khác',
      },
    ];
    const digest = buildAiDigestPayload(radar, { locale: 'vi', limit: 2 });
    const pack = buildAiDailyShortsPack(digest);
    const vnScript = pack.scripts[0];
    const placeholderScript = pack.scripts[1];
    assert.ok(vnScript);
    assert.ok(placeholderScript);
    assertScriptHygiene(vnScript);
    assertScriptHygiene(placeholderScript);
    assert.ok(
      vnScript.hashtags.includes('#DienMayXanh'),
      `expected #DienMayXanh in ${vnScript.hashtags.join(', ')}`
    );
    assert.equal(
      placeholderScript.hashtags.some((tag) => /^#kh/i.test(tag)),
      false,
      `placeholder brand Khác must not emit a hashtag: ${placeholderScript.hashtags.join(', ')}`
    );
  });
});
