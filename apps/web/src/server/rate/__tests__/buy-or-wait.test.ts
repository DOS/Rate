import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  RateDataUnavailableError,
  type MasterProduct,
  type MerchantOffer,
  type ReviewAnalysisSummary,
} from '@/lib/rate-api';
import {
  executeBuyOrWaitAdvice,
  isBuyOrWaitTransientOutageError,
  parseBuyOrWaitLocaleStrict,
  parseBuyOrWaitSlug,
  type BuyOrWaitDataReaders,
} from '@/server/rate/buy-or-wait';
import type { MasterProductPriceHistoryWindowResult } from '@/server/rate/mcp-insights';

const ANCHOR_MS = Date.parse('2026-12-28T00:00:00.000Z');
const DAY_MS = 86_400_000;

const SAMPLE_PRODUCT = {
  id: '11111111-1111-4111-8111-111111115953',
  slug: 'sony-wh-1000xm5',
  name: 'Sony WH-1000XM5',
  brand: 'Sony',
  model: 'WH-1000XM5',
  status: 'published',
  specifications: { category_slug: 'earbuds' },
} as unknown as MasterProduct;

const SAMPLE_OFFERS = [
  {
    id: 'offer-1',
    price_current: 6_490_000,
    price_original: 7_490_000,
    availability: 'in_stock',
    observed_at: new Date(ANCHOR_MS).toISOString(),
    merchant: { is_official: true, risk_score: 12 },
  },
] as unknown as MerchantOffer[];

const SAMPLE_REVIEW_SUMMARY: ReviewAnalysisSummary = {
  total_analyzed: 28,
  authentic_pct: 90,
  suspicious_pct: 8,
  fake_pct: 2,
  pros: ['Great ANC'],
  cons: ['Case is bulky'],
  ai_summary: 'Solid flagship headphones',
};

const SAMPLE_HISTORY_WINDOW: MasterProductPriceHistoryWindowResult = {
  points: [60, 45, 31, 20, 12, 5, 0].map((d, idx) => ({
    id: idx + 1,
    product_id: 'offer-1',
    merchant_name: 'Official Store',
    platform: 'shopee',
    is_official: true,
    price: d === 0 ? 6_490_000 : 7_290_000,
    price_original: 7_490_000,
    recorded_at: new Date(ANCHOR_MS - d * DAY_MS).toISOString(),
    source: 'crawler',
  })),
  byOffer: {},
  lowestEverPrice: 6_490_000,
  lowestEverDate: new Date(ANCHOR_MS).toISOString(),
  lowestEverMerchant: 'Official Store',
  highestEverPrice: 7_290_000,
  currentMinPrice: 6_490_000,
  fakeDiscountCount: 0,
  genuineDealCount: 1,
  windowTruncated: false,
};

function makeReaders(
  overrides?: Partial<BuyOrWaitDataReaders>
): BuyOrWaitDataReaders {
  return {
    getCachedMasterProductBySlug: async () => SAMPLE_PRODUCT,
    getCachedMasterProductOffers: async () => SAMPLE_OFFERS,
    getCachedMasterProductPriceHistoryWindow: async () => SAMPLE_HISTORY_WINDOW,
    getCachedMasterProductReviewSummary: async () => SAMPLE_REVIEW_SUMMARY,
    now: () => ANCHOR_MS,
    ...overrides,
  };
}

describe('server/rate/buy-or-wait orchestrator (DOS/Rate#5953)', () => {
  it('validates slugs and locales strictly', () => {
    assert.equal(parseBuyOrWaitSlug('iphone-16-256gb'), 'iphone-16-256gb');
    assert.equal(parseBuyOrWaitSlug('a'.repeat(120)), 'a'.repeat(120));
    assert.equal(parseBuyOrWaitSlug('../etc/passwd'), null);
    assert.equal(parseBuyOrWaitSlug('.leading-dot'), null);
    assert.equal(parseBuyOrWaitSlug('trailing-dot.'), null);
    assert.equal(parseBuyOrWaitSlug('null'), null);
    assert.equal(parseBuyOrWaitSlug('bad slug!'), null);
    assert.equal(parseBuyOrWaitSlug('a'.repeat(121)), null);
    assert.equal(parseBuyOrWaitSlug(''), null);

    assert.equal(parseBuyOrWaitLocaleStrict(undefined), 'vi');
    assert.equal(parseBuyOrWaitLocaleStrict('vi'), 'vi');
    assert.equal(parseBuyOrWaitLocaleStrict('en'), 'en');
    assert.equal(parseBuyOrWaitLocaleStrict('cs'), null);
    assert.equal(parseBuyOrWaitLocaleStrict('fr'), null);
  });

  it('composes product, offers, 90d history window, and review summary into advice', async () => {
    let seenStartIso = '';
    let seenEndIso = '';
    const result = await executeBuyOrWaitAdvice(
      { slug: 'sony-wh-1000xm5', locale: 'en' },
      makeReaders({
        getCachedMasterProductPriceHistoryWindow: async (
          _id,
          _offers,
          startIso,
          endIso
        ) => {
          seenStartIso = startIso;
          seenEndIso = endIso;
          return SAMPLE_HISTORY_WINDOW;
        },
      })
    );

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.degraded, false);
    assert.equal(result.data.verdict, 'buy_now');
    assert.equal(result.data.insufficientData, false);
    assert.equal(
      result.data.canonicalUrl,
      'https://rate.vn/earbuds/sony-wh-1000xm5'
    );
    assert.equal(
      Math.round((Date.parse(seenEndIso) - Date.parse(seenStartIso)) / DAY_MS),
      90
    );
  });

  it('returns NOT_FOUND when product lookup yields null and INVALID_QUERY on bad slug', async () => {
    const missing = await executeBuyOrWaitAdvice(
      { slug: 'missing-product', locale: 'vi' },
      makeReaders({ getCachedMasterProductBySlug: async () => null })
    );
    assert.deepEqual(missing, {
      ok: false,
      code: 'NOT_FOUND',
      error: 'Product not found',
    });

    const invalid = await executeBuyOrWaitAdvice(
      { slug: '../invalid', locale: 'vi' },
      makeReaders()
    );
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.equal(invalid.code, 'INVALID_QUERY');
    }
  });

  it('applies category-specific minimumListingPriceVnd floor consistently', async () => {
    const cosmeticsProduct = {
      ...SAMPLE_PRODUCT,
      slug: 'vitamin-c-serum',
      name: 'Vitamin C Serum',
      specifications: { category_slug: 'cosmetics' },
    } as unknown as MasterProduct;
    const cosmeticsOffers = [
      {
        id: 'cos-1',
        price_current: 150_000,
        availability: 'in_stock',
        observed_at: new Date(ANCHOR_MS).toISOString(),
        merchant: { is_official: true, risk_score: 10 },
      },
    ] as unknown as MerchantOffer[];
    const cosmeticsHistory: MasterProductPriceHistoryWindowResult = {
      ...SAMPLE_HISTORY_WINDOW,
      points: [60, 45, 31, 20, 12, 5, 0].map((d, idx) => ({
        id: idx + 1,
        product_id: 'cos-1',
        merchant_name: 'Official Store',
        platform: 'shopee',
        is_official: true,
        price: d === 0 ? 150_000 : 180_000,
        price_original: 200_000,
        recorded_at: new Date(ANCHOR_MS - d * DAY_MS).toISOString(),
        source: 'crawler',
      })),
    };
    const cosmeticsResult = await executeBuyOrWaitAdvice(
      { slug: 'vitamin-c-serum', locale: 'en' },
      makeReaders({
        getCachedMasterProductBySlug: async () => cosmeticsProduct,
        getCachedMasterProductOffers: async () => cosmeticsOffers,
        getCachedMasterProductPriceHistoryWindow: async () => cosmeticsHistory,
      })
    );
    assert.equal(cosmeticsResult.ok, true);
    if (cosmeticsResult.ok) {
      assert.equal(cosmeticsResult.data.signals.lowestInStockPriceVnd, 150_000);
      assert.equal(cosmeticsResult.data.verdict, 'buy_now');
    }

    const smartphoneProduct = {
      ...SAMPLE_PRODUCT,
      slug: 'iphone-16-128gb',
      name: 'iPhone 16 128GB',
      specifications: { category_slug: 'smartphones' },
    } as unknown as MasterProduct;
    const accessoryAndPhoneOffers = [
      {
        id: 'acc-1',
        price_current: 500_000,
        availability: 'in_stock',
        observed_at: new Date(ANCHOR_MS).toISOString(),
        merchant: { is_official: false, risk_score: 20 },
      },
      {
        id: 'phone-1',
        price_current: 20_000_000,
        availability: 'in_stock',
        observed_at: new Date(ANCHOR_MS).toISOString(),
        merchant: { is_official: true, risk_score: 10 },
      },
    ] as unknown as MerchantOffer[];
    const phoneHistory: MasterProductPriceHistoryWindowResult = {
      ...SAMPLE_HISTORY_WINDOW,
      points: [
        ...[60, 45, 31, 20, 12, 5, 0].map((d, idx) => ({
          id: idx + 1,
          product_id: 'phone-1',
          merchant_name: 'Official Store',
          platform: 'shopee',
          is_official: true,
          price: 20_000_000,
          price_original: 22_000_000,
          recorded_at: new Date(ANCHOR_MS - d * DAY_MS).toISOString(),
          source: 'crawler',
        })),
        {
          id: 99,
          product_id: 'acc-1',
          merchant_name: 'Case Shop',
          platform: 'shopee',
          is_official: false,
          price: 500_000,
          price_original: 700_000,
          recorded_at: new Date(ANCHOR_MS - 10 * DAY_MS).toISOString(),
          source: 'crawler',
        },
      ],
    };
    const phoneResult = await executeBuyOrWaitAdvice(
      { slug: 'iphone-16-128gb', locale: 'en' },
      makeReaders({
        getCachedMasterProductBySlug: async () => smartphoneProduct,
        getCachedMasterProductOffers: async () => accessoryAndPhoneOffers,
        getCachedMasterProductPriceHistoryWindow: async () => phoneHistory,
      })
    );
    assert.equal(phoneResult.ok, true);
    if (phoneResult.ok) {
      assert.equal(phoneResult.data.signals.lowestInStockPriceVnd, 20_000_000);
      assert.equal(phoneResult.data.signals.priorFloorPriceVnd, 20_000_000);
      assert.equal(phoneResult.data.signals.stockCount, 1);
    }
  });

  it('marks degraded when price history window is truncated', async () => {
    const result = await executeBuyOrWaitAdvice(
      { slug: 'sony-wh-1000xm5', locale: 'vi' },
      makeReaders({
        getCachedMasterProductPriceHistoryWindow: async () => ({
          ...SAMPLE_HISTORY_WINDOW,
          windowTruncated: true,
        }),
      })
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.degraded, true);
      assert.equal(result.data.signals.windowTruncated, true);
    }
  });

  it('classifies PGRST000, PGRST001, PGRST002, PGRST003, 57014, 503, and AbortError as transient outages', () => {
    for (const code of [
      'PGRST000',
      'PGRST001',
      'PGRST002',
      'PGRST003',
      '57014',
    ]) {
      assert.equal(
        isBuyOrWaitTransientOutageError({ code, message: 'db issue' }),
        true,
        `${code} should be classified as transient`
      );
    }
    assert.equal(isBuyOrWaitTransientOutageError({ status: 503 }), true);
    assert.equal(isBuyOrWaitTransientOutageError({ name: 'AbortError' }), true);
    assert.equal(
      isBuyOrWaitTransientOutageError(
        new Error('wrapper', { cause: { code: 'PGRST001' } })
      ),
      true
    );
    assert.equal(
      isBuyOrWaitTransientOutageError(new Error('unexpected coding bug')),
      false
    );
  });

  it('fails closed with RateDataUnavailableError across all reader stages on PGRST000-PGRST003', async () => {
    const outageCodes = [
      'PGRST000',
      'PGRST001',
      'PGRST002',
      'PGRST003',
    ] as const;
    for (const code of outageCodes) {
      await assert.rejects(
        () =>
          executeBuyOrWaitAdvice(
            { slug: 'sony-wh-1000xm5' },
            makeReaders({
              getCachedMasterProductBySlug: async () => {
                throw Object.assign(new Error(`fail ${code}`), { code });
              },
            })
          ),
        (err) => err instanceof RateDataUnavailableError
      );

      await assert.rejects(
        () =>
          executeBuyOrWaitAdvice(
            { slug: 'sony-wh-1000xm5' },
            makeReaders({
              getCachedMasterProductOffers: async () => {
                throw Object.assign(new Error(`fail ${code}`), { code });
              },
            })
          ),
        (err) => err instanceof RateDataUnavailableError
      );

      await assert.rejects(
        () =>
          executeBuyOrWaitAdvice(
            { slug: 'sony-wh-1000xm5' },
            makeReaders({
              getCachedMasterProductReviewSummary: async () => {
                throw Object.assign(new Error(`fail ${code}`), { code });
              },
            })
          ),
        (err) => err instanceof RateDataUnavailableError
      );

      await assert.rejects(
        () =>
          executeBuyOrWaitAdvice(
            { slug: 'sony-wh-1000xm5' },
            makeReaders({
              getCachedMasterProductPriceHistoryWindow: async () => {
                throw Object.assign(new Error(`fail ${code}`), { code });
              },
            })
          ),
        (err) => err instanceof RateDataUnavailableError
      );
    }
  });
});
