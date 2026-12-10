import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BAIT_PRICE_REASON_CODE,
  EMPTY_MERCHANT_BAIT_SIGNAL,
  SEO_BAIT_OOS_REASON_CODE,
  evaluateListingSeoBaitFallback,
  extractMerchantBaitSignal,
  mergeMerchantBaitSignals,
} from '../merchant-bait-signals';
import { evaluateMerchantTrustBadge } from '../merchant-trust-badge';

test('extractMerchantBaitSignal reads persisted breakdown and falls back to metadata', () => {
  const signal = extractMerchantBaitSignal({
    reason_codes: [SEO_BAIT_OOS_REASON_CODE, BAIT_PRICE_REASON_CODE],
    bait_price_count: 4,
    bait_price_ratio_pct: 40,
    seo_bait_oos_count: 3,
    seo_bait_oos_ratio_pct: 25,
  });
  assert.equal(signal.hasAnyBaitWarning, true);
  assert.equal(signal.hasHighBaitPriceRatio, true);
  assert.equal(signal.hasSeoBaitOutOfStock, true);
  assert.equal(signal.baitPriceCount, 4);
  assert.equal(signal.baitPriceRatioPct, 40);
  assert.equal(signal.seoBaitOosCount, 3);
  assert.equal(signal.seoBaitOosRatioPct, 25);

  const fromMeta = extractMerchantBaitSignal(
    {},
    {
      review_risk_breakdown: {
        reason_codes: [SEO_BAIT_OOS_REASON_CODE],
        seo_bait_oos_count: 2,
        seo_bait_oos_ratio_pct: 20,
      },
    }
  );
  assert.equal(fromMeta.hasAnyBaitWarning, true);
  assert.equal(fromMeta.hasSeoBaitOutOfStock, true);
  assert.equal(fromMeta.seoBaitOosCount, 2);

  assert.deepEqual(
    extractMerchantBaitSignal(null, null),
    EMPTY_MERCHANT_BAIT_SIGNAL
  );
  assert.deepEqual(
    extractMerchantBaitSignal(JSON.parse('{"__proto__":{"polluted":true}}')),
    EMPTY_MERCHANT_BAIT_SIGNAL
  );
});

test('evaluateListingSeoBaitFallback detects >= 2 cheap out_of_stock listings at >= 15% and ignores discontinued or single SKU', () => {
  const singleOos = evaluateListingSeoBaitFallback([
    {
      availability: 'in_stock',
      price_current: 10_000_000,
      master_product: { min_price: 10_000_000 },
    },
    {
      availability: 'out_of_stock',
      price_current: 8_000_000,
      master_product: { min_price: 10_000_000 },
    },
    {
      availability: 'discontinued',
      price_current: 5_000_000,
      master_product: { min_price: 10_000_000 },
    },
  ]);
  assert.equal(singleOos.seoBaitOosCount, 1);
  assert.equal(singleOos.hasSeoBaitOutOfStock, false);

  const flagged = evaluateListingSeoBaitFallback([
    {
      availability: 'in_stock',
      price_current: 10_000_000,
      master_product: { min_price: 10_000_000 },
    },
    {
      availability: 'in_stock',
      price_current: 10_500_000,
      master_product: { min_price: 10_000_000 },
    },
    {
      availability: 'out_of_stock',
      price_current: 9_000_000,
      master_product: { min_price: 10_000_000 },
    },
    {
      availability: 'out_of_stock',
      price_current: 8_500_000,
      master_product: { min_price: 10_000_000 },
    },
  ]);
  assert.equal(flagged.seoBaitOosCount, 2);
  assert.equal(flagged.seoBaitOosRatioPct, 50);
  assert.equal(flagged.hasSeoBaitOutOfStock, true);
});

test('mergeMerchantBaitSignals combines persisted and live fallback signals', () => {
  const merged = mergeMerchantBaitSignals(EMPTY_MERCHANT_BAIT_SIGNAL, {
    seoBaitOosCount: 3,
    seoBaitOosRatioPct: 30,
    hasSeoBaitOutOfStock: true,
  });
  assert.equal(merged.hasAnyBaitWarning, true);
  assert.equal(merged.hasSeoBaitOutOfStock, true);
  assert.equal(merged.seoBaitOosCount, 3);
});

test('evaluateMerchantTrustBadge blocks verified_safe when bait-price pattern is active', () => {
  const baseSafe = {
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
    review_risk_score: 8,
    review_risk_breakdown: { total_reviews: 20 },
    trust_score: 92,
    is_official: true,
    offerCount: 10,
    activeFakeDiscountCount: 0,
  };
  assert.equal(evaluateMerchantTrustBadge(baseSafe).verifiedSafe, true);

  const blockedBySignal = evaluateMerchantTrustBadge({
    ...baseSafe,
    bait_price_signal: { hasAnyBaitWarning: true },
  });
  assert.equal(blockedBySignal.verifiedSafe, false);
  assert.ok(
    blockedBySignal.failedReasons.includes('bait_price_pattern_detected')
  );

  const blockedByReasonCode = evaluateMerchantTrustBadge({
    ...baseSafe,
    review_risk_breakdown: {
      total_reviews: 20,
      reason_codes: [` ${SEO_BAIT_OOS_REASON_CODE} `],
    },
  });
  assert.equal(blockedByReasonCode.verifiedSafe, false);
  assert.ok(
    blockedByReasonCode.failedReasons.includes('bait_price_pattern_detected')
  );
});

test('bait-signal helpers survive revoked Proxies, throwing getters, sparse arrays, and NaN', () => {
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();

  assert.deepEqual(
    extractMerchantBaitSignal(revoked, revoked),
    EMPTY_MERCHANT_BAIT_SIGNAL
  );
  assert.deepEqual(evaluateListingSeoBaitFallback(revoked as never), {
    seoBaitOosCount: 0,
    seoBaitOosRatioPct: 0,
    hasSeoBaitOutOfStock: false,
  });
  assert.deepEqual(
    mergeMerchantBaitSignals(
      {
        hasHighBaitPriceRatio: false,
        hasSeoBaitOutOfStock: false,
        baitPriceCount: Number.NaN,
        baitPriceRatioPct: Number.NaN,
        seoBaitOosCount: Number.NaN,
        seoBaitOosRatioPct: Number.NaN,
        hasAnyBaitWarning: false,
      },
      revoked as never
    ),
    EMPTY_MERCHANT_BAIT_SIGNAL
  );

  const throwingArray = new Proxy([], {
    get() {
      throw new Error('boom');
    },
  });
  const badgeRes = evaluateMerchantTrustBadge({
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
    review_risk_score: 8,
    review_risk_breakdown: {
      total_reviews: 20,
      reason_codes: throwingArray,
    },
    trust_score: 92,
    is_official: true,
    offerCount: 10,
    activeFakeDiscountCount: 0,
  });
  assert.equal(badgeRes.verifiedSafe, true);
});
