import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  evaluateBuyOrWait,
  formatBuyOrWaitMarkdown,
  parseBuyOrWaitFormatStrict,
  type BuyOrWaitOfferInput,
  type BuyOrWaitResult,
} from '@/lib/buy-or-wait';
import type { OmnibusAuditPointInput } from '@/lib/omnibus-price-audit';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+(?:điểm\s+)?10/i;
const DAY_MS = 86_400_000;
const ANCHOR_MS = Date.parse('2026-12-28T00:00:00.000Z');

function daysAgoIso(daysAgo: number): string {
  return new Date(ANCHOR_MS - daysAgo * DAY_MS).toISOString();
}

function makeDailyPoints(
  pricesByDaysAgo: ReadonlyArray<readonly [number, number]>,
  productId = 'offer-1'
): OmnibusAuditPointInput[] {
  return pricesByDaysAgo.map(([daysAgo, price]) => ({
    product_id: productId,
    price,
    recorded_at: daysAgoIso(daysAgo),
    source: 'crawler',
  }));
}

function assertReasonsHygiene(result: BuyOrWaitResult): void {
  assert.ok(
    result.reasons.length >= 2 && result.reasons.length <= 4,
    `Expected 2-4 reasons, got ${result.reasons.length}: ${JSON.stringify(result.reasons)}`
  );
  for (const reason of result.reasons) {
    assert.equal(
      EM_EN_DASH_RE.test(reason),
      false,
      `Found em/en dash in: ${reason}`
    );
    assert.equal(
      TEN_POINT_RE.test(reason),
      false,
      `Found /10 rating in: ${reason}`
    );
  }
}

const VERIFIED_REVIEWS = {
  total_analyzed: 40,
  authentic_pct: 92,
  suspicious_pct: 6,
  fake_pct: 2,
};

const BASE_OFFER_1: BuyOrWaitOfferInput = {
  id: 'offer-1',
  price_current: 20_000_000,
  availability: 'in_stock',
  observed_at: daysAgoIso(0),
  merchant: { is_official: true, risk_score: 10 },
};

const BASE_OFFER_2: BuyOrWaitOfferInput = {
  id: 'offer-2',
  price_current: 20_500_000,
  availability: 'in_stock',
  observed_at: daysAgoIso(0),
  merchant: { is_official: false, risk_score: 20 },
};

describe('buy-or-wait pure engine (DOS/Rate#5953)', () => {
  it('stays client-safe with zero node:* or server-only imports', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(dir, '..', 'buy-or-wait.ts'), 'utf8');
    assert.equal(/['"]node:/.test(source), false, 'must not import node:*');
    assert.equal(
      /['"]server-only['"]/.test(source),
      false,
      'must not import server-only'
    );
    assert.equal(
      /@\/server\//.test(source),
      false,
      'must not import @/server/*'
    );
    assert.equal(
      EM_EN_DASH_RE.test(source),
      false,
      'must not contain Unicode em/en dashes'
    );
    assert.equal(
      TEN_POINT_RE.test(source),
      false,
      'must not contain /10 ratings'
    );
  });

  it('returns buy_now with high confidence on a verified Omnibus 30d floor drop', () => {
    // 70d history holding 22,000,000 VND, dropping to 19,500,000 VND today.
    const points = makeDailyPoints([
      [70, 22_500_000],
      [60, 22_000_000],
      [50, 22_200_000],
      [40, 22_000_000],
      [32, 22_000_000],
      [25, 22_000_000],
      [18, 22_000_000],
      [10, 22_000_000],
      [5, 22_000_000],
      [1, 19_500_000],
      [0, 19_500_000],
    ]);
    const result = evaluateBuyOrWait({
      slug: 'iphone-16-256gb',
      canonicalPath: '/smartphones/iphone-16-256gb',
      locale: 'en',
      offers: [
        {
          ...BASE_OFFER_1,
          price_current: 19_500_000,
          price_original: 22_000_000,
        },
        { ...BASE_OFFER_2, price_current: 19_900_000 },
      ],
      historyPoints: points,
      reviewSummary: VERIFIED_REVIEWS,
      referenceTimestampMs: ANCHOR_MS,
    });

    assert.equal(result.verdict, 'buy_now');
    assert.equal(result.dataStatus, 'ok');
    assert.equal(result.insufficientData, false);
    assert.equal(result.signals.isOmnibusCertified, true);
    assert.equal(result.signals.omnibusVerdict, 'verified_omnibus_reduction');
    assert.equal(result.confidenceBand, 'high');
    assert.ok(result.confidence >= 75);
    assert.equal(result.suggestedTargetPriceVnd, 19_500_000);
    assert.equal(
      result.canonicalUrl,
      'https://rate.vn/smartphones/iphone-16-256gb'
    );
    assert.equal(result.signals.trustedOfferCount, 2);
    assert.equal(result.signals.reviewTrustStatus, 'verified');
    assertReasonsHygiene(result);
  });

  it('returns avoid_inflated on fake strikethrough above the 30d floor', () => {
    const points = makeDailyPoints([
      [60, 20_000_000],
      [45, 20_000_000],
      [31, 20_000_000],
      [22, 20_000_000],
      [14, 20_000_000],
      [7, 20_000_000],
      [2, 20_500_000],
      [0, 20_500_000],
    ]);
    const result = evaluateBuyOrWait({
      slug: 'fake-sale-item',
      locale: 'vi',
      offers: [
        {
          ...BASE_OFFER_1,
          price_current: 20_500_000,
          price_original: 26_000_000,
        },
      ],
      historyPoints: points,
      reviewSummary: VERIFIED_REVIEWS,
      referenceTimestampMs: ANCHOR_MS,
    });

    assert.equal(result.verdict, 'avoid_inflated');
    assert.equal(result.insufficientData, false);
    assert.equal(
      result.signals.omnibusVerdict,
      'fake_strikethrough_above_floor'
    );
    assert.equal(result.suggestedTargetPriceVnd, 20_000_000);
    assertReasonsHygiene(result);
    assert.ok(result.reasons[0]!.includes('thổi phồng'));
  });

  it('returns good_price when current price is fair market near the 30d floor', () => {
    const points = makeDailyPoints([
      [65, 21_500_000],
      [50, 20_500_000],
      [35, 20_000_000],
      [25, 20_000_000],
      [16, 20_200_000],
      [8, 20_000_000],
      [3, 20_000_000],
      [0, 20_000_000],
    ]);
    const result = evaluateBuyOrWait({
      slug: 'fair-market-phone',
      locale: 'en',
      offers: [{ ...BASE_OFFER_1, price_current: 20_200_000 }],
      historyPoints: points,
      reviewSummary: VERIFIED_REVIEWS,
      referenceTimestampMs: ANCHOR_MS,
    });

    assert.equal(result.verdict, 'good_price');
    assert.equal(result.insufficientData, false);
    assert.equal(result.suggestedTargetPriceVnd, 20_000_000);
    assertReasonsHygiene(result);
  });

  it('returns wait_for_drop when current price is well above 30d floor and > P70', () => {
    const points = makeDailyPoints([
      [75, 18_000_000],
      [60, 18_200_000],
      [45, 18_500_000],
      [31, 18_000_000],
      [22, 18_300_000],
      [14, 18_600_000],
      [8, 18_500_000],
      [2, 22_000_000],
      [0, 22_000_000],
    ]);
    const result = evaluateBuyOrWait({
      slug: 'overpriced-now',
      locale: 'en',
      offers: [{ ...BASE_OFFER_1, price_current: 22_000_000 }],
      historyPoints: points,
      reviewSummary: VERIFIED_REVIEWS,
      referenceTimestampMs: ANCHOR_MS,
    });

    assert.equal(result.verdict, 'wait_for_drop');
    assert.equal(result.insufficientData, false);
    assert.ok((result.signals.percentile90d ?? 0) > 70);
    assert.equal(result.suggestedTargetPriceVnd, 18_000_000);
    assertReasonsHygiene(result);
  });

  it('degrades honestly to insufficient_data when history is shorter than 30 days', () => {
    const points = makeDailyPoints([
      [14, 19_000_000],
      [10, 19_200_000],
      [5, 18_900_000],
      [0, 18_500_000],
    ]);
    const result = evaluateBuyOrWait({
      slug: 'new-launch',
      locale: 'en',
      offers: [{ ...BASE_OFFER_1, price_current: 18_500_000 }],
      historyPoints: points,
      reviewSummary: VERIFIED_REVIEWS,
      referenceTimestampMs: ANCHOR_MS,
    });

    assert.equal(result.insufficientData, true);
    assert.equal(result.dataStatus, 'insufficient_data');
    assert.equal(result.suggestedTargetPriceVnd, null);
    assert.equal(result.confidenceBand, 'low');
    assert.ok(result.confidence < 45);
    assert.ok(result.signals.observedSpanDays < 30);
    assertReasonsHygiene(result);
  });

  it('degrades honestly on a blackout gap inside the 30d Omnibus window', () => {
    const points = makeDailyPoints([
      [45, 19_000_000],
      [35, 19_000_000],
      [30, 19_000_000],
      // 26-day gap exceeds MAX_OMNIBUS_BLACKOUT_GAP_DAYS (18)
      [4, 18_500_000],
      [0, 18_500_000],
    ]);
    const result = evaluateBuyOrWait({
      slug: 'blackout-product',
      locale: 'vi',
      offers: [{ ...BASE_OFFER_1, price_current: 18_500_000 }],
      historyPoints: points,
      referenceTimestampMs: ANCHOR_MS,
    });

    assert.equal(result.insufficientData, true);
    assert.equal(result.dataStatus, 'insufficient_data');
    assert.equal(result.signals.omnibusStatus, 'blackout_gap');
    assert.equal(result.suggestedTargetPriceVnd, null);
    assert.equal(result.confidenceBand, 'low');
    assertReasonsHygiene(result);
  });

  it('handles out-of-stock products honestly and ignores bait prices', () => {
    const points = makeDailyPoints([
      [45, 20_000_000],
      [30, 20_000_000],
      [20, 20_000_000],
      [10, 20_000_000],
      [0, 20_000_000],
    ]);
    const outOfStock = evaluateBuyOrWait({
      slug: 'sold-out-item',
      locale: 'en',
      offers: [
        {
          id: 'oos-1',
          price_current: 20_000_000,
          availability: 'out_of_stock',
        },
      ],
      historyPoints: points,
      referenceTimestampMs: ANCHOR_MS,
    });

    assert.equal(outOfStock.verdict, 'wait_for_drop');
    assert.equal(outOfStock.insufficientData, true);
    assert.equal(outOfStock.suggestedTargetPriceVnd, null);
    assert.equal(outOfStock.signals.lowestInStockPriceVnd, null);
    assert.equal(outOfStock.signals.stockCount, 0);
    assert.equal(outOfStock.signals.outOfStockOfferCount, 1);
    assert.ok(outOfStock.confidence <= 30);
    assertReasonsHygiene(outOfStock);

    const baitExcluded = evaluateBuyOrWait({
      slug: 'bait-test',
      locale: 'en',
      offers: [
        { id: 'bait', price_current: 500_000, availability: 'in_stock' },
        { id: 'real-1', price_current: 20_000_000, availability: 'in_stock' },
        { id: 'real-2', price_current: 20_500_000, availability: 'in_stock' },
        { id: 'real-3', price_current: 21_000_000, availability: 'in_stock' },
      ],
      historyPoints: points,
      referenceTimestampMs: ANCHOR_MS,
    });

    assert.equal(baitExcluded.signals.lowestInStockPriceVnd, 20_000_000);
    assert.equal(baitExcluded.signals.stockCount, 3);
  });

  it('caps buy_now to good_price when review fake_pct >= 40 and maintains vi/en parity', () => {
    const points = makeDailyPoints([
      [60, 22_000_000],
      [45, 22_000_000],
      [31, 22_000_000],
      [20, 22_000_000],
      [10, 22_000_000],
      [5, 22_000_000],
      [0, 19_000_000],
    ]);
    const fakeReviews = {
      total_analyzed: 50,
      authentic_pct: 40,
      suspicious_pct: 15,
      fake_pct: 45,
    };
    const enResult = evaluateBuyOrWait({
      slug: 'risky-reviews',
      locale: 'en',
      offers: [{ ...BASE_OFFER_1, price_current: 19_000_000 }],
      historyPoints: points,
      reviewSummary: fakeReviews,
      referenceTimestampMs: ANCHOR_MS,
    });
    const viResult = evaluateBuyOrWait({
      slug: 'risky-reviews',
      locale: 'vi',
      offers: [{ ...BASE_OFFER_1, price_current: 19_000_000 }],
      historyPoints: points,
      reviewSummary: fakeReviews,
      referenceTimestampMs: ANCHOR_MS,
    });

    assert.equal(enResult.verdict, 'good_price');
    assert.equal(viResult.verdict, 'good_price');
    assert.equal(enResult.signals.reviewTrustStatus, 'caution');
    assert.equal(enResult.reasons.length, viResult.reasons.length);
    assert.ok(
      enResult.reasons.some(
        (r) => r.includes('15%') && r.includes('45%') && r.includes('40%')
      ),
      `Expected suspicious/fake/authentic percentages in EN caution reason: ${JSON.stringify(enResult.reasons)}`
    );
    assert.ok(
      viResult.reasons.some(
        (r) => r.includes('15%') && r.includes('45%') && r.includes('40%')
      ),
      `Expected suspicious/fake/authentic percentages in VI caution reason: ${JSON.stringify(viResult.reasons)}`
    );
    assertReasonsHygiene(enResult);
    assertReasonsHygiene(viResult);

    const truncatedResult = evaluateBuyOrWait({
      slug: 'risky-reviews',
      locale: 'en',
      offers: [{ ...BASE_OFFER_1, price_current: 19_000_000 }],
      historyPoints: points,
      reviewSummary: fakeReviews,
      windowTruncated: true,
      referenceTimestampMs: ANCHOR_MS,
    });
    assert.equal(truncatedResult.insufficientData, true);
    assert.equal(truncatedResult.dataStatus, 'insufficient_data');
    assert.equal(truncatedResult.verdict, 'wait_for_drop');
    assert.equal(truncatedResult.signals.isOmnibusCertified, false);
    assert.equal(truncatedResult.signals.priorFloorPriceVnd, null);
    assert.equal(truncatedResult.signals.low90dVnd, null);
    assert.equal(truncatedResult.signals.percentile90d, null);
    assert.equal(truncatedResult.suggestedTargetPriceVnd, null);
    assert.equal(truncatedResult.confidenceBand, 'low');
    assert.ok(truncatedResult.confidence <= 44);
    assert.equal(truncatedResult.signals.windowTruncated, true);
    assertReasonsHygiene(truncatedResult);
  });

  it('rejects PCT bank-savings yields from lower-is-better retail buy_now advice', () => {
    const pctPoints = makeDailyPoints([
      [60, 6.0],
      [45, 6.0],
      [31, 6.0],
      [20, 6.0],
      [10, 6.0],
      [5, 6.0],
      [0, 5.0],
    ]);
    const enResult = evaluateBuyOrWait({
      slug: 'vietcombank-savings-12m',
      canonicalPath: '/bank-savings/vietcombank-savings-12m',
      locale: 'en',
      currency: 'PCT',
      offers: [
        {
          id: 'offer-1',
          price_current: 5.0,
          availability: 'in_stock',
          observed_at: daysAgoIso(0),
        },
      ],
      historyPoints: pctPoints,
      referenceTimestampMs: ANCHOR_MS,
    });
    const viResult = evaluateBuyOrWait({
      slug: 'vietcombank-savings-12m',
      locale: 'vi',
      currency: 'PCT',
      offers: [
        {
          id: 'offer-1',
          price_current: 5.0,
          availability: 'in_stock',
          observed_at: daysAgoIso(0),
        },
      ],
      historyPoints: pctPoints,
      referenceTimestampMs: ANCHOR_MS,
    });
    for (const result of [enResult, viResult]) {
      assert.notEqual(result.verdict, 'buy_now');
      assert.equal(result.insufficientData, true);
      assert.equal(result.dataStatus, 'insufficient_data');
      assert.equal(result.suggestedTargetPriceVnd, null);
      assert.equal(result.confidence, 0);
      assert.equal(result.confidenceBand, 'low');
      assert.equal(result.signals.isOmnibusCertified, false);
      assert.equal(result.signals.priorFloorPriceVnd, null);
      assertReasonsHygiene(result);
    }
    assert.ok(enResult.reasons[0]!.toLowerCase().includes('percentage yield'));
    assert.ok(viResult.reasons[0]!.toLowerCase().includes('lãi suất'));
  });

  it('describes exaggerated_strikethrough accurately even when verdict is avoid_inflated', () => {
    // 70d history where floor dips to 20,000,000, then rises to 19,500,000?
    // Wait: exaggerated_strikethrough requires current < priorFloorPriceVnd AND
    // claimedOriginal > priorFloorPriceVnd * 1.02. With mostly lower points in 90d
    // and current slightly below 30d floor, percentile90d >= 70 triggers avoid_inflated.
    const points = makeDailyPoints([
      [88, 16_000_000],
      [86, 16_100_000],
      [84, 16_200_000],
      [82, 16_300_000],
      [80, 16_500_000],
      [78, 16_700_000],
      [76, 16_900_000],
      [74, 17_000_000],
      [72, 17_200_000],
      [70, 17_500_000],
      [68, 17_800_000],
      [65, 18_000_000],
      [60, 18_200_000],
      [55, 18_400_000],
      [50, 18_600_000],
      [45, 18_800_000],
      [40, 19_000_000],
      [35, 19_200_000],
      [30, 20_000_000],
      [25, 20_000_000],
      [20, 20_000_000],
      [15, 20_000_000],
      [10, 20_000_000],
      [5, 20_000_000],
      [0, 19_800_000],
    ]);
    const result = evaluateBuyOrWait({
      slug: 'exaggerated-drop',
      locale: 'en',
      offers: [
        {
          ...BASE_OFFER_1,
          price_current: 19_800_000,
          price_original: 25_000_000,
        },
      ],
      historyPoints: points,
      reviewSummary: VERIFIED_REVIEWS,
      referenceTimestampMs: ANCHOR_MS,
    });
    assert.equal(result.signals.omnibusVerdict, 'exaggerated_strikethrough');
    assert.equal(result.verdict, 'avoid_inflated');
    assert.ok((result.signals.deltaVsPriorFloorPct ?? 0) < 0);
    assert.ok(
      result.reasons[0]!.includes('dropped below the 30-day floor'),
      `Expected exaggerated_strikethrough wording, got: ${result.reasons[0]}`
    );
    assert.equal(result.reasons[0]!.includes('above the certified'), false);
    assertReasonsHygiene(result);
  });

  it('excludes stale offers exceeding platform freshness threshold from buyable price and stock', () => {
    const points = makeDailyPoints([
      [60, 22_000_000],
      [45, 22_000_000],
      [31, 22_000_000],
      [20, 22_000_000],
      [10, 22_000_000],
      [5, 22_000_000],
      [0, 22_000_000],
    ]);
    const mixed = evaluateBuyOrWait({
      slug: 'stale-low-offer',
      locale: 'en',
      offers: [
        {
          id: 'stale-offer',
          platform: 'shopee',
          price_current: 18_500_000,
          availability: 'in_stock',
          observed_at: daysAgoIso(25),
          merchant: { is_official: true, risk_score: 10 },
        },
        {
          id: 'fresh-offer',
          platform: 'cellphones',
          price_current: 22_000_000,
          availability: 'in_stock',
          observed_at: daysAgoIso(0),
          merchant: { is_official: true, risk_score: 10 },
        },
      ],
      historyPoints: points,
      reviewSummary: VERIFIED_REVIEWS,
      referenceTimestampMs: ANCHOR_MS,
    });
    assert.equal(mixed.signals.lowestInStockPriceVnd, 22_000_000);
    assert.equal(mixed.signals.stockCount, 1);
    assert.notEqual(mixed.verdict, 'buy_now');

    const allStale = evaluateBuyOrWait({
      slug: 'all-stale-offers',
      locale: 'en',
      offers: [
        {
          id: 'stale-only',
          platform: 'shopee',
          price_current: 19_000_000,
          availability: 'in_stock',
          observed_at: daysAgoIso(30),
        },
      ],
      historyPoints: points,
      referenceTimestampMs: ANCHOR_MS,
    });
    assert.equal(allStale.signals.lowestInStockPriceVnd, null);
    assert.equal(allStale.signals.stockCount, 0);
    assert.equal(allStale.insufficientData, true);
    assert.equal(allStale.verdict, 'wait_for_drop');
    assert.equal(allStale.suggestedTargetPriceVnd, null);
    assertReasonsHygiene(allStale);
  });

  it('excludes non-new (used/refurbished/activated) listings and their history points', () => {
    const points = [
      ...makeDailyPoints(
        [
          [60, 22_000_000],
          [45, 22_000_000],
          [31, 22_000_000],
          [20, 22_000_000],
          [10, 22_000_000],
          [5, 22_000_000],
          [0, 22_000_000],
        ],
        'new-offer'
      ),
      ...makeDailyPoints(
        [
          [30, 17_500_000],
          [15, 17_500_000],
          [0, 17_500_000],
        ],
        'used-offer'
      ),
    ];
    const result = evaluateBuyOrWait({
      slug: 'used-listing-mix',
      locale: 'en',
      offers: [
        {
          id: 'used-offer',
          title: 'iPhone 16 256GB Like New 99% (Used)',
          platform: 'shopee',
          price_current: 17_500_000,
          availability: 'in_stock',
          observed_at: daysAgoIso(0),
          merchant: { is_official: false, risk_score: 20 },
        },
        {
          id: 'new-offer',
          title: 'iPhone 16 256GB Chính Hãng VN/A',
          platform: 'cellphones',
          price_current: 22_000_000,
          availability: 'in_stock',
          observed_at: daysAgoIso(0),
          merchant: { is_official: true, risk_score: 10 },
        },
      ],
      historyPoints: points,
      reviewSummary: VERIFIED_REVIEWS,
      referenceTimestampMs: ANCHOR_MS,
    });

    assert.equal(result.signals.lowestInStockPriceVnd, 22_000_000);
    assert.equal(result.signals.stockCount, 1);
    assert.equal(result.signals.priorFloorPriceVnd, 22_000_000);
    assert.notEqual(result.verdict, 'buy_now');
    assertReasonsHygiene(result);
  });

  it('parses format parameter strictly with json default', () => {
    assert.equal(parseBuyOrWaitFormatStrict(undefined), 'json');
    assert.equal(parseBuyOrWaitFormatStrict('json'), 'json');
    assert.equal(parseBuyOrWaitFormatStrict('markdown'), 'markdown');
    assert.equal(parseBuyOrWaitFormatStrict('  MARKDOWN  '), 'markdown');
    assert.equal(parseBuyOrWaitFormatStrict('Json'), 'json');

    assert.equal(parseBuyOrWaitFormatStrict(''), null);
    assert.equal(parseBuyOrWaitFormatStrict('xml'), null);
    assert.equal(parseBuyOrWaitFormatStrict('html'), null);
    assert.equal(parseBuyOrWaitFormatStrict('markdown\n'), null);
    assert.equal(parseBuyOrWaitFormatStrict('json\u0000'), null);
    assert.equal(parseBuyOrWaitFormatStrict('json\uD800'), null);
    assert.equal(parseBuyOrWaitFormatStrict('m'.repeat(65)), null);
  });

  it('formats deterministic RAG-safe Markdown for en, vi, insufficient_data, and adversarial fields', () => {
    const enPoints = makeDailyPoints([
      [70, 22_500_000],
      [60, 22_000_000],
      [50, 22_200_000],
      [40, 22_000_000],
      [32, 22_000_000],
      [25, 22_000_000],
      [18, 22_000_000],
      [10, 22_000_000],
      [5, 22_000_000],
      [1, 19_500_000],
      [0, 19_500_000],
    ]);
    const enResult = evaluateBuyOrWait({
      slug: 'iphone-16-256gb',
      canonicalPath: '/smartphones/iphone-16-256gb',
      locale: 'en',
      offers: [
        {
          ...BASE_OFFER_1,
          price_current: 19_500_000,
          price_original: 22_000_000,
        },
        { ...BASE_OFFER_2, price_current: 19_900_000 },
      ],
      historyPoints: enPoints,
      reviewSummary: VERIFIED_REVIEWS,
      referenceTimestampMs: ANCHOR_MS,
    });

    const md1 = formatBuyOrWaitMarkdown(enResult);
    const md2 = formatBuyOrWaitMarkdown(enResult);
    assert.equal(md1, md2, 'markdown output must be deterministic');
    assert.ok(md1.includes('# Rate Buy-or-Wait Verdict: iphone-16-256gb'));
    assert.ok(md1.includes('`buy_now`'));
    assert.ok(md1.includes(`Observed at: ${enResult.observedAt}`));
    assert.ok(
      md1.includes('Canonical URL: https://rate.vn/smartphones/iphone-16-256gb')
    );
    assert.ok(md1.includes('5-star scale'));
    assert.equal(EM_EN_DASH_RE.test(md1), false);
    assert.equal(TEN_POINT_RE.test(md1), false);

    const viResult = evaluateBuyOrWait({
      slug: 'new-launch',
      locale: 'vi',
      offers: [{ ...BASE_OFFER_1, price_current: 18_500_000 }],
      historyPoints: makeDailyPoints([
        [14, 19_000_000],
        [10, 19_200_000],
        [5, 18_900_000],
        [0, 18_500_000],
      ]),
      referenceTimestampMs: ANCHOR_MS,
    });
    const viMd = formatBuyOrWaitMarkdown(viResult);
    assert.ok(viMd.includes('# Khuyến nghị Mua hay Chờ Rate: new-launch'));
    assert.ok(viMd.includes('`insufficient_data`'));
    assert.ok(viMd.includes('Tạm ẩn (chưa đủ dữ liệu)'));
    assert.ok(viMd.includes(`Thời điểm ghi nhận: ${viResult.observedAt}`));
    assert.ok(viMd.includes('https://rate.vn/products/new-launch'));
    assert.ok(viMd.includes('thang 5 sao'));
    assert.equal(EM_EN_DASH_RE.test(viMd), false);
    assert.equal(TEN_POINT_RE.test(viMd), false);

    const adversarialMd = formatBuyOrWaitMarkdown({
      ...enResult,
      canonicalUrl: 'https://evil.example/phish',
      reasons: ['Line 1 \u2014 dash \u2013 en\nInjected heading # bad'],
      signals: {
        ...enResult.signals,
        inStockOfferCount: 12,
        trustedOfferCount: 10,
        outOfStockOfferCount: 3,
        windowTruncated: true,
        isOmnibusCertified: true,
      },
    });
    assert.ok(
      adversarialMd.includes(
        'Canonical URL: https://rate.vn/products/iphone-16-256gb'
      )
    );
    assert.ok(
      adversarialMd.includes(
        '| Offer coverage | 12 in stock, 10 trusted, 3 out of stock |'
      )
    );
    assert.ok(adversarialMd.includes('| Omnibus certified | no |'));
    assert.ok(
      adversarialMd.includes('| EU Omnibus verdict | `unverified_window` |')
    );
    assert.ok(adversarialMd.includes('| 30d prior floor | - |'));
    assert.equal(adversarialMd.includes('evil.example'), false);
    assert.equal(adversarialMd.includes('\nInjected heading'), false);
    assert.equal(EM_EN_DASH_RE.test(adversarialMd), false);
    assert.equal(TEN_POINT_RE.test(adversarialMd), false);

    const escapedCellMd = formatBuyOrWaitMarkdown({
      ...enResult,
      signals: {
        ...enResult.signals,
        omnibusStatus: 'foo\\|bar|baz' as typeof enResult.signals.omnibusStatus,
      },
    });
    assert.ok(
      escapedCellMd.includes(
        '| EU Omnibus 30d status | `foo\\\\\\|bar\\|baz` |'
      ),
      `Expected escaped backslash and pipe in table cell, got:\n${escapedCellMd}`
    );
    assert.equal(EM_EN_DASH_RE.test(escapedCellMd), false);
    assert.equal(TEN_POINT_RE.test(escapedCellMd), false);
  });
});
