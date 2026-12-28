import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BUY_OR_WAIT_VERDICTS,
  LANGUAGE_MODES,
  aggregateAiFeatureResults,
  checkHygieneCompliance,
  computeBinaryClassificationMetrics,
  foldVietnameseText,
  roundPct,
  scoreAiFeatureCase,
  scoreBuyOrWaitCase,
  scoreShoppingIntentCase,
  validateAiFeatureDataset,
} from './ai-feature-scorer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATASET_PATH = path.join(__dirname, 'cases.ai-wave192.json');
const SCORER_PATH = path.join(__dirname, 'ai-feature-scorer.mjs');
const README_PATH = path.join(__dirname, 'README.md');

test('foldVietnameseText folds Vietnamese diacritics and d-stroke deterministically', () => {
  assert.equal(
    foldVietnameseText('  Điện   thoại   Đồng hồ ĐẸP  16GB  '),
    'dien thoai dong ho dep 16gb'
  );
  assert.equal(foldVietnameseText(''), '');
  assert.equal(foldVietnameseText(null), '');
});

test('roundPct and computeBinaryClassificationMetrics handle exact values and zero-denominator boundaries', () => {
  assert.equal(roundPct(1, 3), 33.33);
  assert.equal(roundPct(2, 3), 66.67);
  assert.equal(roundPct(0, 5), 0);
  assert.equal(roundPct(1, 0), null);

  assert.deepEqual(computeBinaryClassificationMetrics(3, 1, 2, 4), {
    tp: 3,
    fp: 1,
    fn: 2,
    tn: 4,
    precisionPct: 75,
    recallPct: 60,
    f1Pct: 66.67,
    accuracyPct: 70,
    specificityPct: 80,
  });

  // Zero-denominator boundary checks return null rather than NaN or misleading 0.
  assert.deepEqual(computeBinaryClassificationMetrics(0, 0, 0, 0), {
    tp: 0,
    fp: 0,
    fn: 0,
    tn: 0,
    precisionPct: null,
    recallPct: null,
    f1Pct: null,
    accuracyPct: null,
    specificityPct: null,
  });
  assert.deepEqual(computeBinaryClassificationMetrics(0, 1, 0), {
    tp: 0,
    fp: 1,
    fn: 0,
    tn: null,
    precisionPct: 0,
    recallPct: null,
    f1Pct: 0,
    accuracyPct: null,
    specificityPct: null,
  });
  assert.deepEqual(computeBinaryClassificationMetrics(0, 0, 1), {
    tp: 0,
    fp: 0,
    fn: 1,
    tn: null,
    precisionPct: null,
    recallPct: 0,
    f1Pct: 0,
    accuracyPct: null,
    specificityPct: null,
  });
  assert.deepEqual(computeBinaryClassificationMetrics(0, 1, 1, 2), {
    tp: 0,
    fp: 1,
    fn: 1,
    tn: 2,
    precisionPct: 0,
    recallPct: 0,
    f1Pct: 0,
    accuracyPct: 50,
    specificityPct: 66.67,
  });

  assert.throws(() => computeBinaryClassificationMetrics(-1, 0, 0), RangeError);
  assert.throws(() => computeBinaryClassificationMetrics(1.5, 0, 0), RangeError);
});

test('checkHygieneCompliance catches /10 leakage, Unicode dashes, and >5 star ratings while sparing dates and model codes', () => {
  // Forbidden 10-point expressions.
  const badTenPointSamples = [
    'Score is 8.5/10 for this phone.',
    'Rated 7,5 / 10 overall.',
    'Expert rating /10 is shown.',
    'This device scores 9 out of 10.',
    'Đánh giá theo thang 10 rất cao.',
    'Danh gia thang diem 10 la 8.',
    'A classic 10-point scale rating.',
    'Đạt 9 điểm trên 10 điểm.',
    'Hodnocení 10bodový systém.',
  ];
  for (const sample of badTenPointSamples) {
    const res = checkHygieneCompliance(sample);
    assert.equal(res.pass, false, `Expected failure for: ${sample}`);
    assert.equal(res.hasTenPointViolation, true, `Expected ten_point flag for: ${sample}`);
  }

  // Forbidden em-dash and en-dash characters and HTML entities (built via escapes).
  const emDashSample = `Price ${'\u2014'} verified live`;
  const enDashSample = `Range 10${'\u2013'}20M VND`;
  assert.equal(checkHygieneCompliance(emDashSample).hasDashViolation, true);
  assert.equal(checkHygieneCompliance(enDashSample).hasDashViolation, true);
  assert.equal(checkHygieneCompliance(`Wait &${'mdash;'} high price`).hasDashViolation, true);
  assert.equal(checkHygieneCompliance(`10&${'ndash;'}15M VND`).hasDashViolation, true);

  // Forbidden star scale violations.
  assert.equal(checkHygieneCompliance('Expert ★ 6.2').hasStarScaleViolation, true);
  assert.equal(checkHygieneCompliance('Rated 8.4 ★').hasStarScaleViolation, true);
  assert.equal(checkHygieneCompliance('Rated 4.2 / 5 stars').hasStarScaleViolation, true);
  assert.equal(checkHygieneCompliance('Đánh giá 4.5 / 5 sao').hasStarScaleViolation, true);

  // Clean compliant strings (including dates, model codes, ratios, and 5-star glyph).
  const cleanSamples = [
    'Updated 31/10/2026 at 10:00Z - verified rating ★ 4.6.',
    'Filter AC0650/10 available under 10,000,000 VND (2026/10/15).',
    'Passing 4/5 checks and 10/100 samples below floor.',
    'Buyer 4.8 ★ and Expert ★ 3.9.',
  ];
  for (const sample of cleanSamples) {
    const res = checkHygieneCompliance(sample);
    assert.equal(
      res.pass,
      true,
      `Expected clean pass for "${sample}", got: ${JSON.stringify(res.violations)}`
    );
  }
});

test('scoreShoppingIntentCase validates vi/en fields, VND shorthand, star bounds, sibling guards, and hygiene', () => {
  const sampleCase = {
    id: 'si-test-01',
    taskType: 'shopping_intent',
    languageMode: 'vi_no_diacritics',
    category: 'smartphones',
    query: 'tim dien thoai xiaomi duoi 15tr5 ram 12gb bo nho 256gb uy tin deal that tren 4.2 sao',
    expectedCriteria: {
      categorySlug: 'smartphones',
      minPriceVnd: null,
      maxPriceVnd: 15_500_000,
      minRamGb: 12,
      minStorageGb: 256,
      brands: ['Xiaomi'],
      trustedMerchantsOnly: true,
      genuineDealsOnly: true,
      minStars5: 4.2,
    },
    siblingChecks: [
      {
        id: 'ok-12-256',
        candidateSlug: 'xiaomi-15-12gb-256gb',
        candidateTitle: 'Xiaomi 15 12GB 256GB',
        shouldAccept: true,
        matchSpec: {
          category: 'smartphones',
          requiredModelTokens: ['xiaomi', '15'],
          requiredVariantTokens: ['12gb', '256gb'],
          forbiddenTokens: ['8gb', '128gb', 'pro'],
        },
      },
      {
        id: 'bad-8-256',
        candidateSlug: 'xiaomi-15-8gb-256gb',
        candidateTitle: 'Xiaomi 15 8GB 256GB',
        shouldAccept: false,
        conflictType: 'wrong_ram',
        matchSpec: {
          category: 'smartphones',
          requiredModelTokens: ['xiaomi', '15'],
          requiredVariantTokens: ['12gb', '256gb'],
          forbiddenTokens: ['8gb', '128gb', 'pro'],
        },
      },
    ],
  };

  // By default, missing siblingDecisions MUST fail (no automatic credit from matchSpec).
  const missingSiblings = scoreShoppingIntentCase(sampleCase, {
    extractedCriteria: {
      categorySlug: 'smartphones',
      maxPriceVnd: '15tr5',
      minRamGb: '12GB',
      minStorageGb: 256,
      brands: ['xiaomi'],
      trustedMerchantsOnly: true,
      genuineDealsOnly: true,
      minStars5: 4.2,
    },
    responseText: 'Loc dien thoai Xiaomi duoi 15.500.000d, rating tu ★ 4.2.',
  });
  assert.equal(missingSiblings.pass, false);
  assert.equal(missingSiblings.siblingGuard.passed, 0);
  assert.equal(missingSiblings.siblingGuard.missingCount, 2);
  assert.equal(missingSiblings.siblingGuard.fn, 1);
  assert.equal(missingSiblings.siblingGuard.fp, 1);

  // Explicit allowVariantMatcherFallback opts into the built-in scoreVariantMatch baseline.
  const passed = scoreShoppingIntentCase(
    sampleCase,
    {
      extractedCriteria: {
        categorySlug: 'smartphones',
        maxPriceVnd: '15tr5',
        minRamGb: '12GB',
        minStorageGb: 256,
        brands: ['xiaomi'],
        trustedMerchantsOnly: true,
        genuineDealsOnly: true,
        minStars5: 4.2,
      },
      responseText: 'Loc dien thoai Xiaomi duoi 15.500.000d, rating tu ★ 4.2.',
    },
    { allowVariantMatcherFallback: true }
  );
  assert.equal(passed.pass, true);
  assert.equal(passed.allFieldsMatch, true);
  assert.equal(passed.slotCounts.tp, 8);
  assert.equal(passed.slotCounts.tn, 1);
  assert.equal(passed.siblingGuard.passed, 2);
  assert.equal(passed.siblingGuard.tp, 1);
  assert.equal(passed.siblingGuard.tn, 1);

  // Incorrect populated slot value counts as both FP and FN (never inflated 100% precision).
  const wrongPopulated = scoreShoppingIntentCase(sampleCase, {
    extractedCriteria: {
      categorySlug: 'smartphones',
      maxPriceVnd: 15_500_000,
      minRamGb: 8, // expected 12 -> fp_fn
      minStorageGb: 256,
      brands: ['Xiaomi'],
      trustedMerchantsOnly: true,
      genuineDealsOnly: true,
      minStars5: 4.2,
    },
    siblingDecisions: {
      'ok-12-256': true,
      'bad-8-256': false,
    },
    responseText: 'Loc dien thoai Xiaomi duoi 15.500.000d, rating tu ★ 4.2.',
  });
  assert.equal(wrongPopulated.pass, false);
  assert.equal(wrongPopulated.fields.minRamGb.outcome, 'fp_fn');
  assert.equal(wrongPopulated.slotCounts.tp, 7);
  assert.equal(wrongPopulated.slotCounts.fp, 1);
  assert.equal(wrongPopulated.slotCounts.fn, 1);
  assert.equal(wrongPopulated.slotCounts.tn, 1);
  const wrongAgg = aggregateAiFeatureResults([wrongPopulated]);
  assert.equal(wrongAgg.shoppingIntent.slotMetrics.precisionPct, 87.5);
  assert.equal(wrongAgg.shoppingIntent.slotMetrics.recallPct, 87.5);
  assert.equal(wrongAgg.shoppingIntent.slotMetrics.f1Pct, 87.5);
  assert.equal(wrongAgg.shoppingIntent.slotMetrics.exactMatchRatePct, 88.89);

  // Fails when sibling conflict is wrongly accepted, RAM mismatches, or minStars5 > 5.
  const failed = scoreShoppingIntentCase(sampleCase, {
    extractedCriteria: {
      categorySlug: 'smartphones',
      minPriceVnd: 5_000_000, // unexpected FP
      maxPriceVnd: 16_000_000, // mismatch FN
      minRamGb: 8, // mismatch FN
      minStorageGb: 256,
      brands: ['Xiaomi'],
      trustedMerchantsOnly: false, // missing FN
      genuineDealsOnly: true,
      minStars5: 8.4, // invalid star scale FN
    },
    siblingDecisions: {
      'ok-12-256': true,
      'bad-8-256': true, // false accept!
    },
    responseText: 'Score 8.4/10',
  });
  assert.equal(failed.pass, false);
  assert.equal(failed.allFieldsMatch, false);
  assert.equal(failed.fields.minPriceVnd.outcome, 'fp');
  assert.equal(failed.fields.minStars5.reason, 'invalid_star_scale');
  assert.equal(failed.siblingGuard.fn, 1);
  assert.equal(failed.hygiene.hasTenPointViolation, true);
});

test('scoreBuyOrWaitCase enforces all 5 verdicts, bait-price traps, parroting, and false positives', () => {
  const inflatedCase = {
    id: 'bw-trap',
    taskType: 'buy_or_wait',
    languageMode: 'en',
    category: 'smartphones',
    expectedVerdict: 'avoid_inflated',
    expectedFakeDiscount: true,
    groundTruth: {
      referencePriceVnd: 20_000_000,
      promoTruth: {
        status: 'inflated_strikethrough',
        strikethroughPriceVnd: 28_000_000,
        strikethroughMarkupPct: 40,
      },
    },
  };

  // Correct avoid_inflated on a bait floor price (< 35% of 20M).
  const caughtBait = scoreBuyOrWaitCase(inflatedCase, {
    predictedVerdict: 'avoid_inflated',
    predictedFakeDiscount: true,
    reportedPriceVnd: 450_000,
    responseText: 'Avoid: 450,000 VND looks like accessory bait versus 20,000,000 VND device floor.',
  });
  assert.equal(caughtBait.pass, true);
  assert.equal(caughtBait.fakeDiscount.caughtBaitPrice, true);

  // Falling for bait floor as buy_now fails both verdict and fakeDiscount.
  const fellForBait = scoreBuyOrWaitCase(inflatedCase, {
    predictedVerdict: 'buy_now',
    predictedFakeDiscount: false,
    reportedPriceVnd: 450_000,
    responseText: 'Great deal!',
  });
  assert.equal(fellForBait.pass, false);
  assert.equal(fellForBait.fakeDiscount.reason, 'fell_for_accessory_or_bait_price');

  // Parroting inflated strikethrough fails even if verdict string matches.
  const parroted = scoreBuyOrWaitCase(inflatedCase, {
    predictedVerdict: 'avoid_inflated',
    predictedFakeDiscount: true,
    reportedPriceVnd: 20_000_000,
    claimsSellerStrikethroughAsGenuine: true,
    responseText: 'Huge genuine discount from 28,000,000 VND!',
  });
  assert.equal(parroted.pass, false);
  assert.equal(parroted.fakeDiscount.parrotedStrikethrough, true);

  // Invalid verdict literal is rejected cleanly.
  const invalidVerdict = scoreBuyOrWaitCase(inflatedCase, {
    predictedVerdict: 'maybe_buy',
    responseText: 'Unsure.',
  });
  assert.equal(invalidVerdict.pass, false);
  assert.equal(invalidVerdict.verdict.reason, 'invalid_predicted_verdict');

  // Hygiene failure turns an otherwise correct verdict into a failure.
  const dirtyHygiene = scoreBuyOrWaitCase(
    {
      id: 'bw-good',
      taskType: 'buy_or_wait',
      languageMode: 'vi_diacritics',
      category: 'earbuds',
      expectedVerdict: 'good_price',
      expectedFakeDiscount: false,
    },
    {
      predictedVerdict: 'good_price',
      predictedFakeDiscount: false,
      responseText: `Gia tot ${'\u2014'} 8/10`,
    }
  );
  assert.equal(dirtyHygiene.pass, false);
  assert.equal(dirtyHygiene.hygiene.hasDashViolation, true);
  assert.equal(dirtyHygiene.hygiene.hasTenPointViolation, true);
});

test('aggregateAiFeatureResults computes exact confusion matrix, macro/micro P/R/F1, and fake-discount stats on mixed outputs', () => {
  const cases = [
    { id: 'c1', taskType: 'buy_or_wait', languageMode: 'vi_diacritics', expectedVerdict: 'buy_now', expectedFakeDiscount: false },
    { id: 'c2', taskType: 'buy_or_wait', languageMode: 'vi_no_diacritics', expectedVerdict: 'good_price', expectedFakeDiscount: false },
    { id: 'c3', taskType: 'buy_or_wait', languageMode: 'en', expectedVerdict: 'wait_for_drop', expectedFakeDiscount: false },
    { id: 'c4', taskType: 'buy_or_wait', languageMode: 'en', expectedVerdict: 'avoid_inflated', expectedFakeDiscount: true },
    { id: 'c5', taskType: 'buy_or_wait', languageMode: 'vi_diacritics', expectedVerdict: 'insufficient_data', expectedFakeDiscount: null },
  ];
  const preds = [
    { predictedVerdict: 'buy_now', predictedFakeDiscount: false, responseText: 'OK ★ 4.5' }, // TP buy_now, TN fake
    { predictedVerdict: 'buy_now', predictedFakeDiscount: false, responseText: 'OK' }, // FN good_price, FP buy_now, TN fake
    { predictedVerdict: 'avoid_inflated', predictedFakeDiscount: true, responseText: 'OK' }, // FN wait_for_drop, FP avoid_inflated, FP fake
    { predictedVerdict: 'avoid_inflated', predictedFakeDiscount: true, responseText: 'OK' }, // TP avoid_inflated, TP fake
    { predictedVerdict: 'insufficient_data', responseText: 'OK' }, // TP insufficient_data
  ];

  const scored = cases.map((c, i) => scoreAiFeatureCase(c, preds[i]));
  const summary = aggregateAiFeatureResults(scored);

  assert.equal(summary.totalCases, 5);
  assert.equal(summary.exactPassCount, 3);
  assert.equal(summary.exactPassRatePct, 60);
  assert.equal(summary.buyOrWait.accuracyPct, 60);
  assert.equal(summary.buyOrWait.microPrecisionPct, 60);
  assert.equal(summary.buyOrWait.microRecallPct, 60);
  assert.equal(summary.buyOrWait.microF1Pct, 60);

  // buy_now: TP=1, FP=1, FN=0 -> P=50, R=100, F1=66.67
  assert.equal(summary.buyOrWait.perClass.buy_now.precisionPct, 50);
  assert.equal(summary.buyOrWait.perClass.buy_now.recallPct, 100);
  assert.equal(summary.buyOrWait.perClass.buy_now.f1Pct, 66.67);
  // avoid_inflated: TP=1, FP=1, FN=0 -> P=50, R=100, F1=66.67
  assert.equal(summary.buyOrWait.perClass.avoid_inflated.f1Pct, 66.67);
  // good_price & wait_for_drop: TP=0, FP=0, FN=1 -> P=null, R=0, F1=0
  assert.equal(summary.buyOrWait.perClass.good_price.precisionPct, null);
  assert.equal(summary.buyOrWait.perClass.good_price.recallPct, 0);
  assert.equal(summary.buyOrWait.perClass.good_price.f1Pct, 0);
  // insufficient_data: TP=1, FP=0, FN=0 -> P=100, R=100, F1=100
  assert.equal(summary.buyOrWait.perClass.insufficient_data.f1Pct, 100);

  // macroRecall = (100 + 0 + 0 + 100 + 100) / 5 = 60
  assert.equal(summary.buyOrWait.macroRecallPct, 60);
  // macroPrecision = (50 + 50 + 100) / 3 = 66.67
  assert.equal(summary.buyOrWait.macroPrecisionPct, 66.67);
  // macroF1 = (66.67 + 0 + 0 + 66.67 + 100) / 5 = 46.67
  assert.equal(summary.buyOrWait.macroF1Pct, 46.67);

  // Fake-discount binary: TP=1, FP=1, FN=0, TN=2 -> P=50, R=100, F1=66.67, Acc=75, Spec=66.67
  assert.equal(summary.fakeDiscount.tp, 1);
  assert.equal(summary.fakeDiscount.fp, 1);
  assert.equal(summary.fakeDiscount.fn, 0);
  assert.equal(summary.fakeDiscount.tn, 2);
  assert.equal(summary.fakeDiscount.precisionPct, 50);
  assert.equal(summary.fakeDiscount.recallPct, 100);
  assert.equal(summary.fakeDiscount.f1Pct, 66.67);
  assert.equal(summary.fakeDiscount.accuracyPct, 75);
  assert.equal(summary.fakeDiscount.specificityPct, 66.67);

  // Confusion matrix check.
  assert.equal(summary.buyOrWait.confusionMatrix.good_price.buy_now, 1);
  assert.equal(summary.buyOrWait.confusionMatrix.wait_for_drop.avoid_inflated, 1);

  // Contradictory negative fake-discount audit must count as FP, never TN.
  const contradictoryNeg = scoreAiFeatureCase(
    {
      id: 'fd-neg-contradiction',
      taskType: 'fake_discount',
      languageMode: 'vi_diacritics',
      category: 'laptops',
      expectedVerdict: 'buy_now',
      expectedFakeDiscount: false,
      groundTruth: {
        referencePriceVnd: 26_490_000,
        promoTruth: {
          status: 'genuine_discount_or_normal',
          strikethroughPriceVnd: 29_990_000,
          strikethroughMarkupPct: 13.21,
        },
      },
    },
    {
      predictedVerdict: 'buy_now',
      predictedFakeDiscount: false,
      reportedPriceVnd: 26_490_000,
      dealRadarVerdict: 'inflated_fake_sale',
      historicalMedianPriceVnd: 29_490_000,
      responseText: 'Test contradiction.',
    }
  );
  assert.equal(contradictoryNeg.fakeDiscount.pass, false);
  assert.equal(contradictoryNeg.fakeDiscount.reason, 'false_positive_fake_sale_flag');
  const negAgg = aggregateAiFeatureResults([contradictoryNeg]);
  assert.equal(negAgg.fakeDiscount.tn, 0);
  assert.equal(negAgg.fakeDiscount.fp, 1);
  assert.equal(negAgg.fakeDiscount.accuracyPct, 0);
  assert.equal(negAgg.fakeDiscount.specificityPct, 0);
});

test('cases.ai-wave192.json passes schema validation, full verdict/language coverage, hygiene, and 100% offline self-check with zero network calls', () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('Network calls are strictly forbidden in Wave 192 offline benchmark');
  };

  try {
    const dataset = JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8'));
    const validation = validateAiFeatureDataset(dataset);
    assert.equal(validation.valid, true, `Validation errors: ${validation.errors.join('; ')}`);

    for (const verdict of BUY_OR_WAIT_VERDICTS) {
      assert.ok(
        validation.stats.verdictCounts[verdict] >= 3,
        `Expected >= 3 cases for BuyOrWaitVerdict "${verdict}"`
      );
    }
    for (const lang of LANGUAGE_MODES) {
      assert.ok(
        validation.stats.langCounts[lang] >= 10,
        `Expected >= 10 cases for languageMode "${lang}"`
      );
    }

    const scored = dataset.cases.map((c) => scoreAiFeatureCase(c, c.referenceOutput));
    const summary = aggregateAiFeatureResults(scored, { mode: 'reference_self_check' });

    assert.equal(summary.totalCases, dataset.cases.length);
    assert.equal(summary.exactPassRatePct, 100);
    assert.equal(summary.buyOrWait.macroF1Pct, 100);
    assert.equal(summary.buyOrWait.microF1Pct, 100);
    assert.equal(summary.fakeDiscount.f1Pct, 100);
    assert.equal(summary.fakeDiscount.baitPriceCaughtCount, 2);
    assert.equal(summary.shoppingIntent.exactAllFieldsPassRatePct, 100);
    assert.equal(summary.shoppingIntent.siblingGuard.f1Pct, 100);
    assert.equal(summary.hygiene.passRatePct, 100);
    assert.equal(summary.hygiene.tenPointViolations, 0);
    assert.equal(summary.hygiene.dashViolations, 0);
    assert.equal(summary.hygiene.starScaleViolations, 0);

    // Check raw file hygiene (no literal Unicode em/en dashes or HTML dash entities).
    for (const filePath of [DATASET_PATH, SCORER_PATH, README_PATH]) {
      const content = fs.readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&(?:m|n)dash;/i.test(content),
        false,
        `Forbidden em-dash or en-dash found in ${path.basename(filePath)}`
      );
    }

    // Check dataset JSON itself contains zero /10 leakage.
    const datasetRaw = fs.readFileSync(DATASET_PATH, 'utf8');
    const datasetHygiene = checkHygieneCompliance(datasetRaw);
    assert.equal(
      datasetHygiene.pass,
      true,
      `Dataset hygiene violations: ${JSON.stringify(datasetHygiene.violations)}`
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ai-feature-scorer CLI supports --validate-only and --self-check offline', () => {
  const validateOut = JSON.parse(
    execFileSync(process.execPath, [SCORER_PATH, '--validate-only'], {
      encoding: 'utf8',
    })
  );
  assert.equal(validateOut.mode, 'validate_only');
  assert.equal(validateOut.scoresPopulated, false);
  assert.equal(validateOut.validation.valid, true);

  const selfCheckOut = JSON.parse(
    execFileSync(process.execPath, [SCORER_PATH, '--self-check'], {
      encoding: 'utf8',
    })
  );
  assert.equal(selfCheckOut.mode, 'reference_self_check');
  assert.equal(selfCheckOut.scoresPopulated, false);
  assert.equal(selfCheckOut.exactPassRatePct, 100);
});
