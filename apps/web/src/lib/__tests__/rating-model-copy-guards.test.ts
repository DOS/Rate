import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  displayRating,
  displayedScore5,
  expertScore10ToStars5,
  formatExpertStarsText,
  formatRatingAttr,
  formatRatingCount,
  formatRatingValue,
  formatScoreFixed,
  formatStarsText,
  ratingFillPercent,
  ratingTone,
  roundScore,
} from '../rating-display';
import {
  modelTokens,
  rankModelCandidates,
  type ModelCandidate,
} from '../model-match';
import {
  bayesianTierKey,
  radarExplanation,
  resolveDisplayVariantName,
} from '../product-detail-copy';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

class CustomCandidate implements ModelCandidate {
  name = 'Apple iPhone 16 128GB';
  brand = 'Apple';
  model = 'iPhone 16';
  storage_gb = 128;
  model_key = 'apple:iphone-16';
}

class CustomBayesianSummary {
  confidenceTier = 'high' as const;
  effectiveWeightSum = 50;
}

class CustomRadarSignal {
  verdict = 'genuine_deal' as const;
  genuineDeal = {
    marketOfferCount: 4,
    savingsVsMedianVnd: 1_500_000,
    savingsVsMedianPct: 12.5,
    merchantName: 'Custom Shop',
    platform: 'shopee',
  };
  fakeSaleTrap = null;
}

describe('rating-display, model-match, and product-detail-copy guards (DOS/Rate#3145)', () => {
  it('stays client-safe with zero node:* imports, server imports, or non-ASCII dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../rating-display.ts',
      '../model-match.ts',
      '../product-detail-copy.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(src, /['"]node:/, `${rel} must not import node:*`);
      assert.doesNotMatch(
        src,
        /\bfrom\s+['"][^'"]*server\/rate/,
        `${rel} must not import server/rate`
      );
      assert.equal(src.includes('\u2014'), false, `${rel} has em-dash`);
      assert.equal(src.includes('\u2013'), false, `${rel} has en-dash`);
      assert.equal(src.includes('&mdash;'), false, `${rel} has &mdash;`);
    }
  });

  it('resists Object.prototype throwing getters/setters and unsafe keys', () => {
    const pollutedKeys = [
      'get',
      'set',
      '0',
      '1',
      'name',
      'brand',
      'model',
      'storage_gb',
      'model_key',
      'confidenceTier',
      'effectiveWeightSum',
      'verdict',
      'genuineDeal',
      'fakeSaleTrap',
      'marketOfferCount',
      'savingsVsMedianVnd',
      'savingsVsMedianPct',
      'merchantName',
      'platform',
      'priceOriginal',
      'priceCurrent',
      'marketMinPrice',
      'fakeMarkupPct',
      'claimedDiscountPct',
      'maximumFractionDigits',
      'style',
      'useGrouping',
      'candidate',
      'index',
      'mismatch',
      'storageMiss',
      'candidateHas5g',
      'baseKey',
      'fiveGMiss',
      'has5g',
      'hasNon5g',
    ];

    const trap = (): never => {
      throw new Error('Object.prototype pollution trap triggered');
    };

    try {
      for (const key of pollutedKeys) {
        defineRaw(Object.prototype, key, {
          configurable: true,
          get: trap,
          set: trap,
        });
      }

      // rating-display under prototype pollution
      assert.equal(displayRating(4.6), 4.6);
      assert.equal(formatScoreFixed(4.35, 1), '4.4');
      assert.equal(roundScore(4.345, 2), 4.35);
      assert.equal(displayedScore5(4.35), 4.4);
      assert.equal(ratingTone(3.96), 'good');
      assert.equal(ratingFillPercent(4.5), 90);
      assert.equal(formatRatingValue(4.35, 'en', 1), '4.4');
      assert.equal(formatRatingAttr(4.35, 'vi', 1), '4.4');
      assert.equal(formatRatingCount(11204, 'en'), '11,204');
      assert.equal(formatRatingCount(11204, 'vi'), '11.204');
      assert.equal(expertScore10ToStars5(8.7), 4.4);
      assert.equal(formatStarsText(4.8, 'en'), '★ 4.8');
      assert.equal(formatExpertStarsText(6.2, 'en'), '★ 3.1');

      // model-match under prototype pollution
      const tokens = modelTokens('Apple iPhone 16e 128GB');
      assert.deepEqual(tokens, ['apple', 'iphone', '16', '~e']);

      const c1 = { name: 'Apple iPhone 16e 128GB', storage_gb: 128 };
      const c2 = { name: 'Apple iPhone 16 128GB', storage_gb: 128 };
      const cEmpty = {};
      const ranked = rankModelCandidates(
        'Apple iPhone 16 128GB',
        [c1, cEmpty, c2],
        128
      );
      assert.equal(ranked[0], c2);
      assert.equal(ranked.length, 3);

      // product-detail-copy under prototype pollution
      assert.equal(resolveDisplayVariantName('256GB'), '256GB');
      assert.equal(resolveDisplayVariantName('Standard'), null);
      assert.equal(bayesianTierKey({} as never), 'bayesianTierPrior');
      assert.equal(
        bayesianTierKey({ confidenceTier: 'medium', effectiveWeightSum: 0 }),
        'bayesianTierMedium'
      );
      assert.equal(radarExplanation({} as never), null);
      assert.equal(
        radarExplanation({
          verdict: 'genuine_deal',
          genuineDeal: {} as never,
          fakeSaleTrap: null,
        }),
        null
      );
      const dealNote = radarExplanation(
        {
          verdict: 'genuine_deal',
          genuineDeal: {
            marketOfferCount: 3,
            savingsVsMedianVnd: 1_200_000,
            savingsVsMedianPct: 10.5,
            merchantName: 'Shopee Mall',
            platform: 'shopee',
          } as never,
          fakeSaleTrap: null,
        },
        'en'
      );
      assert.equal(dealNote?.key, 'radarExplanationGenuineDeal');
      if (dealNote?.key === 'radarExplanationGenuineDeal') {
        assert.equal(dealNote.values.count, '3');
        assert.equal(dealNote.values.platform, 'SHOPEE');
      }
    } finally {
      for (const key of pollutedKeys) {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }

    // Unsafe keys (__proto__, constructor, prototype) in parsed JSON payloads
    const jsonSummary = JSON.parse(
      '{"__proto__":{"confidenceTier":"high"},"constructor":{"effectiveWeightSum":99},"prototype":{}}'
    );
    assert.equal(bayesianTierKey(jsonSummary), 'bayesianTierPrior');

    const jsonSignal = JSON.parse(
      '{"__proto__":{"verdict":"genuine_deal"},"verdict":"genuine_deal","genuineDeal":{"__proto__":{"marketOfferCount":5}}}'
    );
    assert.equal(radarExplanation(jsonSignal), null);

    // Null-prototype objects remain accepted as plain records
    const nullProtoSummary = Object.create(null) as Record<string, unknown>;
    nullProtoSummary.confidenceTier = 'high';
    nullProtoSummary.effectiveWeightSum = 12;
    assert.equal(
      bayesianTierKey(nullProtoSummary as never),
      'bayesianTierHigh'
    );

    const nullProtoCandidate = Object.create(null) as Record<string, unknown>;
    nullProtoCandidate.name = 'Apple iPhone 16 128GB';
    nullProtoCandidate.storage_gb = 128;
    const nullProtoRanked = rankModelCandidates('iPhone 16', [
      nullProtoCandidate as ModelCandidate,
    ]);
    assert.equal(nullProtoRanked.length, 1);
    assert.equal(nullProtoRanked[0], nullProtoCandidate);
  });

  it('handles revoked Proxies safely across all exported functions', () => {
    const revObj = Proxy.revocable<Record<string, unknown>>({}, {});
    revObj.revoke();
    const revoked = revObj.proxy;

    const revArr = Proxy.revocable<ModelCandidate[]>([], {});
    revArr.revoke();
    const revokedArray = revArr.proxy;

    // rating-display
    assert.equal(displayRating(revoked), null);
    assert.equal(formatScoreFixed(revoked as never), '0.0');
    assert.equal(roundScore(revoked as never), 0);
    assert.equal(displayedScore5(revoked as never), 0);
    assert.equal(ratingTone(revoked as never), 'poor');
    assert.equal(ratingFillPercent(revoked as never), 0);
    assert.equal(formatRatingValue(4.5, revoked as never), '4,5');
    assert.equal(formatRatingAttr(4.5, revoked as never), '4.5');
    assert.equal(formatRatingCount(revoked as never, revoked as never), '0');
    assert.equal(expertScore10ToStars5(revoked), null);
    assert.equal(formatStarsText(revoked as never, revoked as never), '★ 0,0');
    assert.equal(formatExpertStarsText(revoked, revoked as never), null);

    // model-match
    assert.deepEqual(modelTokens(revoked as never), []);
    assert.deepEqual(rankModelCandidates(revoked as never, revokedArray), []);
    const valid = { name: 'Apple iPhone 16 128GB', storage_gb: 128 };
    const rankedWithRevokedItem = rankModelCandidates(
      'Apple iPhone 16',
      [revoked as ModelCandidate, valid],
      revoked as never
    );
    assert.deepEqual(rankedWithRevokedItem, [valid]);

    // product-detail-copy
    assert.equal(resolveDisplayVariantName(revoked as never), null);
    assert.equal(bayesianTierKey(revoked as never), 'bayesianTierPrior');
    assert.equal(radarExplanation(revoked as never, revoked as never), null);
    assert.equal(
      radarExplanation({
        verdict: 'genuine_deal',
        genuineDeal: revoked as never,
        fakeSaleTrap: null,
      }),
      null
    );
    assert.equal(
      radarExplanation({
        verdict: 'fake_sale_trap',
        genuineDeal: null,
        fakeSaleTrap: revoked as never,
      }),
      null
    );
  });

  it('rejects non-plain instances and isolates throwing getters', () => {
    const customCandidate = new CustomCandidate();
    const plainCandidate = { name: 'Apple iPhone 16e 128GB', storage_gb: 128 };
    const ranked = rankModelCandidates('Apple iPhone 16', [
      customCandidate,
      new Date() as never,
      new Map() as never,
      plainCandidate,
    ]);
    assert.deepEqual(ranked, [plainCandidate]);

    assert.equal(
      bayesianTierKey(new CustomBayesianSummary() as never),
      'bayesianTierPrior'
    );
    assert.equal(bayesianTierKey(new Date() as never), 'bayesianTierPrior');
    assert.equal(radarExplanation(new CustomRadarSignal() as never), null);
    assert.equal(radarExplanation(new Set() as never), null);

    // Throwing getters on plain records never crash callers
    const throwingCandidate: ModelCandidate = {};
    defineRaw(throwingCandidate, 'name', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('boom name');
      },
    });
    defineRaw(throwingCandidate, 'storage_gb', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('boom storage');
      },
    });
    const rankedThrowing = rankModelCandidates(
      'Apple iPhone 16',
      [throwingCandidate, plainCandidate],
      128
    );
    assert.equal(rankedThrowing.length, 2);

    const throwingSummary: Record<string, unknown> = {};
    defineRaw(throwingSummary, 'confidenceTier', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('boom tier');
      },
    });
    defineRaw(throwingSummary, 'effectiveWeightSum', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('boom weight');
      },
    });
    assert.equal(
      bayesianTierKey(throwingSummary as never),
      'bayesianTierPrior'
    );

    const throwingSignal: Record<string, unknown> = {
      verdict: 'genuine_deal',
      genuineDeal: {},
      fakeSaleTrap: null,
    };
    defineRaw(throwingSignal.genuineDeal as object, 'marketOfferCount', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('boom offer count');
      },
    });
    assert.equal(radarExplanation(throwingSignal as never), null);

    // Throwing valueOf on numeric inputs in rating-display
    const throwingNumeric = {
      valueOf() {
        throw new Error('boom valueOf');
      },
    };
    assert.equal(displayRating(throwingNumeric), null);
    assert.equal(expertScore10ToStars5(throwingNumeric), null);
    assert.equal(displayRating(Symbol('x')), null);
    assert.equal(expertScore10ToStars5(Symbol('x')), null);
    assert.equal(displayRating(10n), null);
    assert.equal(expertScore10ToStars5(10n), null);
    assert.equal(displayRating(true), null);
    assert.equal(expertScore10ToStars5(true), null);
  });

  it('iterates huge sparse candidate arrays via own keys without scanning holes', () => {
    const watch = createHoleWatch();
    const sparse = new Array<ModelCandidate>(10_000_000);
    const c16e = { name: 'Apple iPhone 16e 128GB', storage_gb: 128 };
    const c16 = { name: 'Apple iPhone 16 128GB', storage_gb: 128 };
    sparse[5] = c16e;
    sparse[9_999_999] = c16;

    const tracked = watch.track(sparse);
    const ranked = rankModelCandidates('Apple iPhone 16 128GB', tracked, 128);
    watch.assertNoHoleScan();
    assert.deepEqual(ranked, [c16, c16e]);
  });

  it('guards -0, NaN, Infinity, invalid digits, and exact half-up rounding', () => {
    // -0 normalization and non-finite guards
    assert.equal(displayRating(-0), null);
    assert.equal(Object.is(roundScore(-0), 0), true);
    assert.equal(Object.is(displayedScore5(-0), 0), true);
    assert.equal(Object.is(ratingFillPercent(-0), 0), true);
    assert.equal(formatScoreFixed(-0, 1), '0.0');
    assert.equal(formatScoreFixed(-0, -0), '0');
    assert.equal(formatScoreFixed(Number.NaN, 2), '0.00');
    assert.equal(formatScoreFixed(Number.POSITIVE_INFINITY, 1), '0.0');
    assert.equal(formatScoreFixed(Number.NEGATIVE_INFINITY, 1), '0.0');

    // Invalid digits default safely to 1 and cap at 6
    assert.equal(formatScoreFixed(4.35, Number.NaN), '4.4');
    assert.equal(formatScoreFixed(4.35, -2), '4.4');
    assert.equal(formatScoreFixed(4.35, 1.5), '4.4');
    assert.equal(formatScoreFixed(4.35, 99), '4.350000');
    assert.equal(formatRatingValue(4.35, 'en', -1), '4.4');
    assert.equal(formatRatingValue(4.35, 'en', Number.NaN), '4.4');
    assert.equal(formatRatingAttr(4.35, 'en', 1.5), '4.4');

    // Non-finite count never prints "NaN" or "Infinity"
    assert.equal(formatRatingCount(Number.NaN, 'en'), '0');
    assert.equal(formatRatingCount(Number.POSITIVE_INFINITY, 'en'), '0');
    assert.equal(formatRatingCount(Number.NEGATIVE_INFINITY, 'en'), '0');
    assert.equal(formatRatingCount(-0, 'en'), '0');
    assert.equal(formatRatingCount(-5, 'vi'), '0');

    // Decimal-safe half-up rounding & 5-star policy preservation
    assert.equal(formatScoreFixed(1.005, 2), '1.01');
    assert.equal(formatScoreFixed(4.345, 2), '4.35');
    assert.equal(formatScoreFixed(4.35, 1), '4.4');
    assert.equal(expertScore10ToStars5(8.7), 4.4);
    assert.equal(expertScore10ToStars5('8.7'), 4.4);
    assert.equal(expertScore10ToStars5('0x8'), null);
    assert.equal(expertScore10ToStars5(12), 5);
    assert.equal(expertScore10ToStars5(0.01), null);
    const expertText = formatExpertStarsText(6.2, 'en');
    assert.equal(expertText, '★ 3.1');
    assert.equal(expertText?.includes('/10'), false);

    // -0 / NaN / Infinity in product-detail-copy
    assert.equal(
      bayesianTierKey({
        confidenceTier: 'none' as never,
        effectiveWeightSum: -0,
      }),
      'bayesianTierPrior'
    );
    assert.equal(
      bayesianTierKey({
        confidenceTier: 'none' as never,
        effectiveWeightSum: Number.POSITIVE_INFINITY,
      }),
      'bayesianTierPrior'
    );
    const trapExp = radarExplanation(
      {
        verdict: 'fake_sale_trap',
        genuineDeal: null,
        fakeSaleTrap: {
          priceOriginal: -0,
          priceCurrent: Number.NaN,
          marketMinPrice: Number.POSITIVE_INFINITY,
          fakeMarkupPct: -0,
          claimedDiscountPct: Number.POSITIVE_INFINITY,
        } as never,
      },
      'en'
    );
    assert.equal(trapExp?.key, 'radarExplanationFakeSale');
    if (trapExp?.key === 'radarExplanationFakeSale') {
      assert.equal(trapExp.values.original, '0');
      assert.equal(trapExp.values.markupPct, '0');
      assert.equal(trapExp.values.claimedPct, '0');
      assert.equal(trapExp.values.aboveFloor, '0');
    }

    // -0 / NaN storageGb in rankModelCandidates
    const c128 = { name: 'Apple iPhone 16 128GB', storage_gb: 128 };
    const c256 = { name: 'Apple iPhone 16 256GB', storage_gb: 256 };
    assert.equal(
      rankModelCandidates('iPhone 16', [c128, c256], Number.NaN)[0],
      c128
    );
    assert.equal(rankModelCandidates('iPhone 16', [c128, c256], -0)[0], c128);
  });

  it('sanitizes lone surrogates without splitting valid surrogate pairs', () => {
    const tokens = modelTokens('Apple \uD800iPhone 16\uDC00 128GB');
    assert.deepEqual(tokens, ['apple', 'iphone', '16']);
    for (const t of tokens) {
      assert.equal(LONE_SURROGATE_RE.test(t), false);
    }

    const variant = resolveDisplayVariantName(
      '  256GB \uD83D Titanium\uDC00  '
    );
    assert.equal(variant, '256GB Titanium');
    assert.equal(LONE_SURROGATE_RE.test(variant ?? ''), false);

    // Truncation at maxLen boundary must not leave a trailing lone high surrogate
    const emojiBoundaryMerchant = `${'a'.repeat(199)}\uD83D\uDE80extra`;
    const emojiBoundaryPlatform = `${'p'.repeat(63)}\uD83D\uDE80extra`;
    const exp = radarExplanation(
      {
        verdict: 'genuine_deal',
        genuineDeal: {
          marketOfferCount: 3,
          savingsVsMedianVnd: 500_000,
          savingsVsMedianPct: 5,
          merchantName: `\uD800${emojiBoundaryMerchant}`,
          platform: `\uDC00${emojiBoundaryPlatform}`,
        } as never,
        fakeSaleTrap: null,
      },
      'en'
    );
    assert.equal(exp?.key, 'radarExplanationGenuineDeal');
    if (exp?.key === 'radarExplanationGenuineDeal') {
      assert.equal(LONE_SURROGATE_RE.test(exp.values.merchant), false);
      assert.equal(LONE_SURROGATE_RE.test(exp.values.platform), false);
      assert.ok(exp.values.merchant.length <= 200);
      assert.ok(exp.values.platform.length <= 64);
    }
  });

  it('produces identical results across consecutive regex-backed calls', () => {
    const a17_4g = {
      name: 'Samsung Galaxy A17 128GB',
      storage_gb: 128,
      model_key: 'samsung:galaxy-a17',
    };
    const a17_5g = {
      name: 'Samsung Galaxy A17 5G 128GB',
      storage_gb: 128,
      model_key: 'samsung:galaxy-a17-5g',
    };

    for (let i = 0; i < 6; i += 1) {
      assert.deepEqual(modelTokens('Apple iPhone 16e 128GB'), [
        'apple',
        'iphone',
        '16',
        '~e',
      ]);
      assert.equal(
        rankModelCandidates(
          'Samsung Galaxy A17 128GB [Ưu đãi SIM 5G]',
          [a17_5g, a17_4g],
          128
        )[0],
        a17_4g
      );
      assert.equal(
        rankModelCandidates(
          'Samsung Galaxy A17 5G 128GB',
          [a17_4g, a17_5g],
          128
        )[0],
        a17_5g
      );
      assert.equal(resolveDisplayVariantName('Standard'), null);
      assert.equal(resolveDisplayVariantName('256GB'), '256GB');
      assert.equal(formatScoreFixed(4.35, 1), '4.4');
    }
  });
});
