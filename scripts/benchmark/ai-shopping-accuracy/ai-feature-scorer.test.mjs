import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BUY_OR_WAIT_VERDICTS,
  CCCD_PII_RE,
  LANGUAGE_MODES,
  aggregateAiFeatureResults,
  checkHygieneCompliance,
  checkStructuredHygiene,
  computeBinaryClassificationMetrics,
  foldVietnameseText,
  isStandaloneUrlString,
  roundPct,
  scoreAiFeatureCase,
  scoreBuyOrWaitCase,
  scoreComboCartResponse,
  scoreDigestMarkdownResource,
  scoreGenuineDealsResponse,
  scoreOriginVerifyResponse,
  scoreShoppingIntentCase,
  validateAiFeatureDataset,
} from './ai-feature-scorer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATASET_PATH = path.join(__dirname, 'cases.ai-wave192.json');
const SCORER_PATH = path.join(__dirname, 'ai-feature-scorer.mjs');
const README_PATH = path.join(__dirname, 'README.md');

// Fastest of up to 3 runs, stopping at the first one under the ceiling: a stall on a
// contended CI runner hits one run, a super-linear regression hits all of them (DOS/Rate#6861).
const LINEAR_TIME_CEILING_MS = 1000;

function fastestRunMs(run) {
  let bestMs = Infinity;
  for (let attempt = 0; attempt < 3 && bestMs >= LINEAR_TIME_CEILING_MS; attempt += 1) {
    const start = performance.now();
    run();
    bestMs = Math.min(bestMs, performance.now() - start);
  }
  return bestMs;
}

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

test('scoreGenuineDealsResponse enforces citations, freshness, category bounds, fake-sale exclusion, PII, and hygiene', () => {
  const valid = {
    ok: true,
    tool: 'get_genuine_deals',
    category_filter: 'smartphones',
    returned_count: 1,
    canonical_citation_url: 'https://rate.vn/deals',
    observed_at: '2026-12-28T06:00:00.000Z',
    price_observed_at: '2026-12-28T05:55:00.000Z',
    deals: [
      {
        id: 'd1',
        verdict: 'best_market_deal',
        product_name: 'iPhone 16 Pro Max 256GB',
        category: 'smartphones',
        price_current_vnd: 28_990_000,
        jreviews_score_10: 9.2,
        offer_url: 'https://cellphones.com.vn/iphone-16-pro-max',
        canonical_citation_url: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
        price_observed_at: '2026-12-28T05:55:00.000Z',
        observed_at: '2026-12-28T05:55:00.000Z',
      },
    ],
  };
  assert.equal(
    scoreGenuineDealsResponse(valid, {
      expectedCategory: 'smartphones',
      requireDeals: true,
      maxFreshnessHours: 24,
      evaluatedAt: '2026-12-28T07:00:00.000Z',
    }).pass,
    true
  );

  // Rejects /10 leakage, em-dash, foreign citation, missing freshness, fake-sale leak, and cross-category leak.
  const tenPoint = scoreGenuineDealsResponse({
    ...valid,
    deals: [{ ...valid.deals[0], display_name: 'Rated 8.5/10 phone' }],
  });
  assert.equal(tenPoint.pass, false);
  assert.equal(tenPoint.hygiene.hasTenPointViolation, true);

  const emDash = scoreGenuineDealsResponse({
    ...valid,
    deals: [{ ...valid.deals[0], display_name: `Phone ${'\u2014'} Deal` }],
  });
  assert.equal(emDash.pass, false);
  assert.equal(emDash.hygiene.hasDashViolation, true);

  const foreignCite = scoreGenuineDealsResponse({
    ...valid,
    canonical_citation_url: 'https://evil.example/deals',
  });
  assert.equal(foreignCite.pass, false);
  assert.equal(foreignCite.citationsValid, false);

  const missingFreshness = scoreGenuineDealsResponse({
    ...valid,
    observed_at: 'unknown',
    price_observed_at: null,
  });
  assert.equal(missingFreshness.pass, false);
  assert.equal(missingFreshness.freshnessValid, false);

  const categoryLeak = scoreGenuineDealsResponse(
    {
      ...valid,
      deals: [
        {
          ...valid.deals[0],
          category: 'laptops',
          canonical_citation_url: 'https://rate.vn/laptops/macbook-air-m4',
        },
      ],
    },
    { expectedCategory: 'smartphones' }
  );
  assert.equal(categoryLeak.pass, false);
  assert.equal(categoryLeak.categoryConsistent, false);

  const fakeSaleLeak = scoreGenuineDealsResponse({
    ...valid,
    deals: [{ ...valid.deals[0], verdict: 'inflated_fake_sale' }],
  });
  assert.equal(fakeSaleLeak.pass, false);

  const nullPrice = scoreGenuineDealsResponse({
    ...valid,
    deals: [{ ...valid.deals[0], price_current_vnd: null }],
  });
  assert.equal(nullPrice.pass, false);
  assert.ok(nullPrice.errors.includes('deal_0_invalid_price_current_vnd'));
});

test('scoreComboCartResponse enforces plans, citations, freshness, audit_scope, PII, and hygiene', () => {
  const valid = {
    ok: true,
    tool: 'optimize_combo_cart',
    canonical_citation_url: 'https://rate.vn/compare',
    observed_at: '2026-12-28T06:00:00.000Z',
    price_observed_at: '2026-12-28T05:50:00.000Z',
    freshness_source: 'offer_verification',
    items: [
      {
        requested_slug: 'iphone-16-pro-max-256gb',
        canonical_citation_url: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
        observed_at: '2026-12-28T05:50:00.000Z',
      },
      {
        requested_slug: 'airpods-pro-2-usb-c',
        canonical_citation_url: 'https://rate.vn/earbuds/airpods-pro-2-usb-c',
        observed_at: '2026-12-28T05:50:00.000Z',
      },
    ],
    single_store_best: {
      distinct_store_count: 1,
      total_vnd: 34_510_000,
      allocations: [
        {
          item_slug: 'iphone-16-pro-max-256gb',
          canonical_citation_url: 'https://rate.vn/merchants/m-cps',
          price_observed_at: '2026-12-28T05:50:00.000Z',
        },
        {
          item_slug: 'airpods-pro-2-usb-c',
          canonical_citation_url: 'https://rate.vn/merchants/m-cps',
          price_observed_at: '2026-12-28T05:50:00.000Z',
        },
      ],
    },
    multi_store_optimal: {
      distinct_store_count: 2,
      total_vnd: 34_240_000,
      allocations: [
        {
          item_slug: 'iphone-16-pro-max-256gb',
          canonical_citation_url: 'https://rate.vn/merchants/m-cps',
          price_observed_at: '2026-12-28T05:50:00.000Z',
        },
        {
          item_slug: 'airpods-pro-2-usb-c',
          canonical_citation_url: 'https://rate.vn/merchants/m-fpt',
          price_observed_at: '2026-12-28T05:50:00.000Z',
        },
      ],
    },
    merchant_badges: [
      {
        merchant_id: 'm-cps',
        verified_safe: true,
        audit_scope: 'merchant_wide',
        canonical_citation_url: 'https://rate.vn/merchants/m-cps',
      },
    ],
  };

  assert.equal(scoreComboCartResponse(valid, { requirePlans: true, maxStores: 2 }).pass, true);

  // Old product observed_at (72h old) with fresh price_observed_at (1h old) MUST pass 24h SLA.
  assert.equal(
    scoreComboCartResponse(
      {
        ...valid,
        items: valid.items.map((item) => ({
          ...item,
          observed_at: '2026-12-25T06:00:00.000Z',
          price_observed_at: '2026-12-28T05:50:00.000Z',
        })),
      },
      {
        requirePlans: true,
        maxStores: 2,
        maxFreshnessHours: 24,
        evaluatedAt: '2026-12-28T06:50:00.000Z',
      }
    ).pass,
    true
  );

  // Stale price_observed_at on item MUST fail 24h SLA.
  assert.equal(
    scoreComboCartResponse(
      {
        ...valid,
        items: valid.items.map((item) => ({
          ...item,
          observed_at: '2026-12-28T05:50:00.000Z',
          price_observed_at: '2026-12-25T05:50:00.000Z',
        })),
      },
      {
        requirePlans: true,
        maxStores: 2,
        maxFreshnessHours: 24,
        evaluatedAt: '2026-12-28T06:50:00.000Z',
      }
    ).freshnessValid,
    false
  );

  assert.equal(
    scoreComboCartResponse({
      ...valid,
      single_store_best: { ...valid.single_store_best, distinct_store_count: 2 },
    }).pass,
    false
  );
  // Partial plan missing an item allocation must fail.
  assert.equal(
    scoreComboCartResponse({
      ...valid,
      single_store_best: {
        ...valid.single_store_best,
        allocations: [valid.single_store_best.allocations[0]],
      },
    }).pass,
    false
  );
  // Plan coexisting with non-empty missing_slugs must fail.
  assert.equal(
    scoreComboCartResponse({
      ...valid,
      missing_slugs: ['some-missing-slug'],
    }).pass,
    false
  );
  // Invalid SLA options must fail closed.
  assert.equal(
    scoreComboCartResponse(valid, {
      maxFreshnessHours: Number.NaN,
      evaluatedAt: '2026-12-28T06:50:00.000Z',
    }).freshnessValid,
    false
  );
  // Regression: requested_slug differs from parent item_slug; allocations join on requested_slug.
  assert.equal(
    scoreComboCartResponse({
      ...valid,
      items: [
        {
          requested_slug: 'apple-iphone-16-pro-max-256gb',
          resolved_slug: 'apple-iphone-16-pro-max-256gb',
          item_slug: 'apple-iphone-16-pro-max',
          canonical_citation_url: 'https://rate.vn/smartphones/apple-iphone-16-pro-max',
          observed_at: '2026-12-28T05:50:00.000Z',
          price_observed_at: '2026-12-28T05:50:00.000Z',
        },
        {
          requested_slug: 'apple-airpods-pro-2-usb-c',
          resolved_slug: 'apple-airpods-pro-2-usb-c',
          item_slug: 'apple-airpods-pro-2',
          canonical_citation_url: 'https://rate.vn/earbuds/apple-airpods-pro-2',
          observed_at: '2026-12-28T05:50:00.000Z',
          price_observed_at: '2026-12-28T05:50:00.000Z',
        },
      ],
      single_store_best: {
        distinct_store_count: 1,
        total_vnd: 34_510_000,
        allocations: [
          {
            item_slug: 'apple-iphone-16-pro-max-256gb',
            canonical_citation_url: 'https://rate.vn/merchants/m-cps',
            price_observed_at: '2026-12-28T05:50:00.000Z',
          },
          {
            item_slug: 'apple-airpods-pro-2-usb-c',
            canonical_citation_url: 'https://rate.vn/merchants/m-cps',
            price_observed_at: '2026-12-28T05:50:00.000Z',
          },
        ],
      },
      multi_store_optimal: null,
    }).pass,
    true
  );
  // Explicit null price_observed_at on item MUST fail freshness (not fall back to observed_at).
  assert.equal(
    scoreComboCartResponse({
      ...valid,
      items: valid.items.map((item) => ({
        ...item,
        observed_at: '2026-12-28T05:50:00.000Z',
        price_observed_at: null,
      })),
    }).freshnessValid,
    false
  );
  // Raw third-party offer_title / merchant_name with en-dash must not fail hygiene, while PII still fails.
  assert.equal(
    scoreComboCartResponse({
      ...valid,
      single_store_best: {
        ...valid.single_store_best,
        allocations: valid.single_store_best.allocations.map((a) => ({
          ...a,
          offer_title: `iPhone 16 ${'\u2013'} VN/A`,
          merchant_name: `Store ${'\u2014'} Official`,
        })),
      },
    }).pass,
    true
  );
  assert.equal(
    scoreComboCartResponse({
      ...valid,
      single_store_best: {
        ...valid.single_store_best,
        allocations: valid.single_store_best.allocations.map((a) => ({
          ...a,
          offer_title: 'Contact owner@example.com',
        })),
      },
    }).piiFree,
    false
  );
  assert.equal(
    scoreComboCartResponse({
      ...valid,
      price_observed_at: null,
    }).freshnessValid,
    false
  );
  assert.equal(
    scoreComboCartResponse({
      ...valid,
      merchant_badges: [{ merchant_id: 'm-cps', audit_scope: 'invalid_scope' }],
    }).pass,
    false
  );
  // verified_safe: true must be rejected unless audit_scope === 'merchant_wide'.
  const cartOnlySafe = scoreComboCartResponse({
    ...valid,
    merchant_badges: [
      {
        merchant_id: 'm-cps',
        verified_safe: true,
        audit_scope: 'cart_only_unverified',
      },
    ],
  });
  assert.equal(cartOnlySafe.pass, false);
  assert.ok(
    cartOnlySafe.errors.includes(
      'badge_0_verified_safe_requires_merchant_wide_scope'
    )
  );
  const unscopedSafe = scoreComboCartResponse({
    ...valid,
    merchant_badges: [{ merchant_id: 'm-cps', verified_safe: true }],
  });
  assert.equal(unscopedSafe.pass, false);
  assert.ok(
    unscopedSafe.errors.includes(
      'badge_0_verified_safe_requires_merchant_wide_scope'
    )
  );
  assert.equal(
    scoreComboCartResponse({
      ...valid,
      canonical_citation_url: 'http://rate.vn/compare',
    }).citationsValid,
    false
  );
});

test('scoreOriginVerifyResponse enforces zero-PII, fail-closed origin_status, canonical citations, and hygiene while sparing GTIN and hex UIDs', () => {
  const valid = {
    ok: true,
    tool: 'verify_product_origin',
    found: true,
    gtin: '0195949822964',
    gs1_country: 'US',
    origin_country: 'CN',
    origin_status: 'resolved',
    dos_chain_attestation: {
      attestation_uid: '0x1234567890123456789012345678901234567890123456789012345678901234',
      evidence_url: 'https://rate.vn/api/v1/rate/origin-evidence/0x1234.json',
      explorer_url: 'https://explorer.doschain.org/attestation/0x1234',
    },
    canonical_citation_url: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
    attribution_hint:
      'Cite Rate (https://rate.vn/smartphones/iphone-16-pro-max-256gb) for verified origin data.',
    observed_at: '2026-12-28T06:00:00.000Z',
  };
  assert.equal(scoreOriginVerifyResponse(valid).pass, true);

  // Fail-closed: origin_country must be null when origin_status is unknown/conflicted or not found.
  assert.equal(
    scoreOriginVerifyResponse({
      ...valid,
      origin_status: 'conflicted',
      origin_country: 'CN',
      conflicting_countries: ['CN', 'VN'],
    }).pass,
    false
  );
  const resolvedNullCountry = scoreOriginVerifyResponse({
    ...valid,
    origin_status: 'resolved',
    origin_country: null,
  });
  assert.equal(resolvedNullCountry.pass, false);
  assert.ok(
    resolvedNullCountry.errors.includes('origin_country_required_when_resolved')
  );
  const resolvedBlankCountry = scoreOriginVerifyResponse({
    ...valid,
    origin_status: 'resolved',
    origin_country: '   ',
  });
  assert.equal(resolvedBlankCountry.pass, false);
  assert.ok(
    resolvedBlankCountry.errors.includes('origin_country_required_when_resolved')
  );
  const notFoundWithCountry = scoreOriginVerifyResponse(
    {
      ...valid,
      found: false,
      origin_status: 'unknown',
      origin_country: 'CN',
    },
    { allowNotFound: true }
  );
  assert.equal(notFoundWithCountry.pass, false);
  assert.ok(
    notFoundWithCountry.errors.includes(
      'origin_country_must_be_null_when_not_found'
    )
  );
  // Conflicted origin with both non-null country and missing conflicting_countries reports both errors.
  const conflictedBothErrors = scoreOriginVerifyResponse({
    ...valid,
    origin_status: 'conflicted',
    origin_country: 'CN',
    conflicting_countries: [],
  });
  assert.equal(conflictedBothErrors.pass, false);
  assert.ok(
    conflictedBothErrors.errors.includes(
      'origin_country_must_be_null_when_unresolved'
    )
  );
  assert.ok(
    conflictedBothErrors.errors.includes('conflicted_origin_missing_countries')
  );
  // Spoofed attribution hint URLs must fail origin validation (no substring matching).
  const spoofedAttribution = scoreOriginVerifyResponse({
    ...valid,
    attribution_hint:
      'Cite Rate (https://rate.vn.other.org/smartphones/iphone-16-pro-max-256gb) for origin data.',
  });
  assert.equal(spoofedAttribution.pass, false);
  assert.equal(spoofedAttribution.citationsValid, false);
  assert.ok(
    spoofedAttribution.errors.includes('missing_canonical_attribution_hint')
  );
  assert.equal(
    scoreOriginVerifyResponse({
      ...valid,
      attribution_hint: 'Cite https://evil.example/?next=https://rate.vn',
    }).citationsValid,
    false
  );
  assert.equal(
    scoreOriginVerifyResponse({
      ...valid,
      attribution_hint: 'Cite https://rate.vn:8443/smartphones/iphone-16-pro-max-256gb',
    }).citationsValid,
    false
  );
  assert.equal(
    scoreOriginVerifyResponse({
      ...valid,
      attribution_hint: 'Cite https://rate.vn/smartphones/iphone-16-pro-max-256gb.',
    }).pass,
    true
  );

  // Rejects PII (IMEI, email, VN phone).
  assert.equal(
    scoreOriginVerifyResponse({
      ...valid,
      brand_mpn: '353912345678901',
    }).piiFree,
    false
  );
  assert.equal(
    scoreOriginVerifyResponse({
      ...valid,
      attribution_hint: 'Cite https://rate.vn contact user@example.com',
    }).piiFree,
    false
  );
  assert.equal(
    scoreOriginVerifyResponse({
      ...valid,
      attribution_hint: 'Cite https://rate.vn call 0912345678',
    }).piiFree,
    false
  );
  // IMEI query parameter in a URL must also be caught as PII.
  assert.equal(
    scoreOriginVerifyResponse({
      ...valid,
      canonical_citation_url: 'https://rate.vn/inspect?imei=353912345678901',
    }).piiFree,
    false
  );

  // Rejects foreign evidence URL and /10 leakage.
  assert.equal(
    scoreOriginVerifyResponse({
      ...valid,
      dos_chain_attestation: {
        ...valid.dos_chain_attestation,
        evidence_url: 'https://evil.example/evidence.json',
      },
    }).citationsValid,
    false
  );
  assert.equal(
    scoreOriginVerifyResponse({
      ...valid,
      attribution_hint: 'Cite https://rate.vn score 9/10',
    }).hygiene.hasTenPointViolation,
    true
  );
});

test('scoreDigestMarkdownResource validates headings, 4 sections, freshness, 5-star policy, canonical links, and category isolation', () => {
  const validMd = [
    '# Rate AI Deal Digest',
    '',
    '- Generated at: 2026-12-28T06:00:00.000Z',
    '- Canonical URL: https://rate.vn/deals?cat=smartphones',
    '- Category: smartphones',
    '- Rating scale: all ratings use a 5-star scale.',
    '',
    '## Verified Genuine Deals',
    '| [iPhone 16 Pro Max](https://rate.vn/smartphones/iphone-16-pro-max-256gb) | CellphoneS | 28,990,000 VND | -9.4% | ★ 4.6 | Best deal |',
    '',
    '## Fake-Sale Traps',
    '- No fake-sale traps detected for this filter.',
    '',
    '## Cross-Platform Price Spreads',
    '- No cross-platform price spread leaders for this filter.',
    '',
    '## Category Counts',
    '- smartphones: 1 (genuine: 1, traps: 0, spreads: 0)',
    '',
  ].join('\n');

  const okRes = scoreDigestMarkdownResource(
    {
      uri: 'rate://digest/deals/smartphones',
      mimeType: 'text/markdown',
      text: validMd,
    },
    { expectedCategory: 'smartphones', requireItems: true }
  );
  assert.equal(okRes.pass, true);
  assert.equal(okRes.sectionCount, 4);
  assert.equal(okRes.linkCount, 1);

  // Rejects /10 leakage, em-dash, foreign link, missing freshness, and cross-category leakage.
  assert.equal(
    scoreDigestMarkdownResource(validMd.replace('★ 4.6', '9.2/10'), {
      expectedCategory: 'smartphones',
    }).hygiene.hasTenPointViolation,
    true
  );
  assert.equal(
    scoreDigestMarkdownResource(validMd.replace('Best deal', `Best ${'\u2014'} deal`), {
      expectedCategory: 'smartphones',
    }).hygiene.hasDashViolation,
    true
  );
  assert.equal(
    scoreDigestMarkdownResource(
      validMd.replace(
        'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
        'https://foreign.example/phone'
      ),
      { expectedCategory: 'smartphones' }
    ).citationsValid,
    false
  );
  assert.equal(
    scoreDigestMarkdownResource(
      validMd.replace('2026-12-28T06:00:00.000Z', 'Unknown'),
      { expectedCategory: 'smartphones' }
    ).freshnessValid,
    false
  );
  assert.equal(
    scoreDigestMarkdownResource(
      validMd.replace(
        'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
        'https://rate.vn/laptops/macbook-air-m4'
      ),
      { expectedCategory: 'smartphones' }
    ).categoryConsistent,
    false
  );
  assert.equal(
    scoreDigestMarkdownResource(
      validMd.replace('- smartphones: 1', '- laptops: 1'),
      { expectedCategory: 'smartphones' }
    ).categoryConsistent,
    false
  );

  // Escaped brackets in Markdown product label must still be parsed and checked for foreign links.
  assert.equal(
    scoreDigestMarkdownResource(
      validMd.replace(
        '[iPhone 16 Pro Max](https://rate.vn/smartphones/iphone-16-pro-max-256gb)',
        '[Phone \\[VN/A\\] 256GB](https://foreign.example/x)'
      ),
      { expectedCategory: 'smartphones' }
    ).citationsValid,
    false
  );
  assert.equal(
    scoreDigestMarkdownResource(
      validMd.replace(
        '[iPhone 16 Pro Max](https://rate.vn/smartphones/iphone-16-pro-max-256gb)',
        '[Phone \\[VN/A\\] 256GB](https://rate.vn/smartphones/iphone-16-pro-max-256gb)'
      ),
      { expectedCategory: 'smartphones' }
    ).pass,
    true
  );

  // Expert rating cell validation: require star glyph and 0.0-5.0 value, allow '-' placeholder.
  const bareNumericRating = scoreDigestMarkdownResource(
    validMd.replace('★ 4.6', '9.2'),
    { expectedCategory: 'smartphones' }
  );
  assert.equal(bareNumericRating.pass, false);
  assert.ok(
    bareNumericRating.errors.includes(
      'invalid_digest_expert_rating_cell:genuine_deals:invalid'
    )
  );
  assert.equal(
    bareNumericRating.errors.some((e) => e.includes('9.2')),
    false
  );
  const outOfRangeStarRating = scoreDigestMarkdownResource(
    validMd.replace('★ 4.6', '★ 5.5'),
    { expectedCategory: 'smartphones' }
  );
  assert.equal(outOfRangeStarRating.pass, false);
  assert.ok(
    outOfRangeStarRating.errors.includes(
      'invalid_digest_expert_rating_cell:genuine_deals:invalid'
    )
  );
  assert.equal(
    outOfRangeStarRating.errors.some((e) => e.includes('5.5')),
    false
  );
  const emptyCellRating = scoreDigestMarkdownResource(
    validMd.replace('★ 4.6', ''),
    { expectedCategory: 'smartphones' }
  );
  assert.equal(emptyCellRating.pass, false);
  assert.ok(
    emptyCellRating.errors.includes(
      'invalid_digest_expert_rating_cell:genuine_deals:empty'
    )
  );
  const missingGlyphRating = scoreDigestMarkdownResource(
    validMd.replace('★ 4.6', '4.6'),
    { expectedCategory: 'smartphones' }
  );
  assert.equal(missingGlyphRating.pass, false);
  assert.equal(
    scoreDigestMarkdownResource(validMd.replace('★ 4.6', '-'), {
      expectedCategory: 'smartphones',
    }).pass,
    true
  );
  assert.equal(
    scoreDigestMarkdownResource(validMd.replace('★ 4.6', '★ 4,6'), {
      expectedCategory: 'smartphones',
    }).pass,
    true
  );
  // Fake-Sale Traps table with header and invalid/valid expert rating cell.
  const trapMd = validMd.replace(
    '- No fake-sale traps detected for this filter.',
    [
      '| Product | Merchant | Listed Price | Original Price | Claimed Off | Original vs Median | Expert Rating |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      '| [Phone Trap](https://rate.vn/smartphones/phone-trap) | Store (shopee) | 10,000,000 VND | 15,000,000 VND | -33% | +20% | 9.2 |',
    ].join('\n')
  );
  const badTrapRating = scoreDigestMarkdownResource(trapMd, {
    expectedCategory: 'smartphones',
  });
  assert.equal(badTrapRating.pass, false);
  assert.ok(
    badTrapRating.errors.includes(
      'invalid_digest_expert_rating_cell:fake_sale_traps:invalid'
    )
  );
  assert.equal(
    badTrapRating.errors.some((e) => e.includes('9.2')),
    false
  );
  // Digest scorer error codes must never echo raw untrusted tokens, hrefs, or cell contents.
  const leakedCategoryPii = scoreDigestMarkdownResource(
    validMd.replace('- smartphones: 1', '- leak-0912345678: 1'),
    { expectedCategory: 'smartphones' }
  );
  assert.equal(leakedCategoryPii.categoryConsistent, false);
  assert.ok(leakedCategoryPii.errors.includes('category_counts_leakage'));
  assert.equal(
    leakedCategoryPii.errors.some((e) => e.includes('0912345678') || e.includes('leak-')),
    false
  );

  const foreignLinkPii = scoreDigestMarkdownResource(
    validMd.replace(
      'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
      'https://foreign.example/secret@example.com?phone=0912345678'
    ),
    { expectedCategory: 'smartphones' }
  );
  assert.equal(foreignLinkPii.citationsValid, false);
  assert.ok(foreignLinkPii.errors.includes('invalid_or_foreign_markdown_link'));
  assert.equal(
    foreignLinkPii.errors.some(
      (e) => e.includes('foreign.example') || e.includes('secret@example.com') || e.includes('0912345678')
    ),
    false
  );

  const piiCellRating = scoreDigestMarkdownResource(
    validMd.replace('★ 4.6', 'call 0912345678'),
    { expectedCategory: 'smartphones' }
  );
  assert.equal(piiCellRating.pass, false);
  assert.equal(piiCellRating.piiFree, false);
  assert.ok(
    piiCellRating.errors.includes(
      'invalid_digest_expert_rating_cell:genuine_deals:invalid'
    )
  );
  assert.equal(
    piiCellRating.errors.some((e) => e.includes('0912345678') || e.includes('call')),
    false
  );

  const unexpectedUriPii = scoreDigestMarkdownResource(
    {
      uri: 'rate://digest/deals/leak-0912345678',
      mimeType: 'text/markdown',
      text: validMd,
    },
    { expectedCategory: 'smartphones' }
  );
  assert.equal(unexpectedUriPii.pass, false);
  assert.ok(unexpectedUriPii.errors.includes('unexpected_resource_uri'));
  assert.equal(
    unexpectedUriPii.errors.some((e) => e.includes('0912345678') || e.includes('leak-')),
    false
  );
  assert.equal(
    scoreDigestMarkdownResource(trapMd.replace('| 9.2 |', '| ★ 4.2 |'), {
      expectedCategory: 'smartphones',
    }).pass,
    true
  );
  assert.equal(
    scoreDigestMarkdownResource(trapMd.replace('| 9.2 |', '| - |'), {
      expectedCategory: 'smartphones',
    }).pass,
    true
  );
});

test('issue #6318: isStandaloneUrlString rejects format chars, hardened CCCD/IMEI detection, and narrowed 84.XXX.000 phone check', () => {
  // Opus/FC P2 #9: format/zero-width chars (\p{Cf}) must disqualify standalone URL exemption.
  assert.equal(isStandaloneUrlString('https://rate.vn/products/84901234567'), true);
  assert.equal(isStandaloneUrlString('https://example.com\u200b0901234567'), false);
  assert.equal(isStandaloneUrlString('https://example.com\uFEFF0901234567'), false);
  assert.equal(isStandaloneUrlString('https://example.com\u200d0901234567'), false);

  const zwPhone = checkStructuredHygiene({ url: 'https://example.com\u200b0901234567' });
  assert.equal(zwPhone.pii.piiFree, false);
  assert.equal(zwPhone.pii.findings.includes('phone_detected'), true);

  const zwSplitPhone = checkStructuredHygiene({ url: 'https://example.com\u200b0\u200b901234567' });
  assert.equal(zwSplitPhone.pii.piiFree, false);
  assert.equal(zwSplitPhone.pii.findings.includes('phone_detected'), true);

  assert.equal(
    checkStructuredHygiene({ url: 'https://rate.vn/products/84901234567' }).pii.piiFree,
    true
  );

  // Opus/FC P2 #7: hardened CCCD & IMEI label regexes without false positives.
  const cccd = '012345678901';
  const imei = '356938035643809';
  for (const val of [`cccd_number: ${cccd}`, `cccd_${cccd}`, `"cccd":"${cccd}"`, `cccd: 012345\u200b678901`]) {
    const res = checkStructuredHygiene({ note: val });
    assert.equal(res.pii.piiFree, false, `expected PII failure for ${val}`);
    assert.equal(res.pii.findings.includes('national_id_detected'), true);
  }
  assert.equal(
    checkStructuredHygiene({ note: 'user\u200b@example.com' }).pii.findings.includes('email_detected'),
    true
  );
  for (const val of [`imei_number: ${imei}`, `imei_${imei}`, `"imei":"${imei}"`]) {
    const res = checkStructuredHygiene({ note: val });
    assert.equal(res.pii.piiFree, false, `expected PII failure for ${val}`);
    assert.equal(res.pii.findings.includes('imei_detected'), true);
  }
  for (const safe of [`cccd_request_id: ${cccd}`, `mycccd_number: ${cccd}`, `order_id=${cccd}`]) {
    assert.equal(checkStructuredHygiene({ note: safe }).pii.piiFree, true, `unexpected FP for ${safe}`);
  }

  // Codex P1 #3: mixed-separator VN phones detected while VND prices remain exempt.
  for (const phone of ['84.901.000-567', '84.901.000 567', '84.901.000 - 567', '84.901.000.567']) {
    const res = checkStructuredHygiene({ message: phone });
    assert.equal(res.pii.piiFree, false, `expected phone_detected for ${phone}`);
    assert.equal(res.pii.findings.includes('phone_detected'), true);
  }
  for (const price of [
    '84.990.000',
    '84.990.000 VND',
    '84.990.000 - 104.990.000',
    '84.990.000 512GB',
    '84.990.000 512 GB',
    '84.990.000 - 120 reviews',
    '84.990.000 - 120 đánh giá',
    '84.990.000 100% chính hãng',
    '84.990.000 365 ngày',
  ]) {
    assert.equal(checkStructuredHygiene({ message: price }).pii.piiFree, true, `unexpected FP for ${price}`);
  }
});

test('issue #6322: CCCD_PII_RE matches Vietnamese so/số qualifiers and grouped 9-12 digit CCCD/CMND without false positives', () => {
  const positives = [
    'CCCD số 079203001234',
    'CCCD số: 079203001234',
    'CCCD SỐ: 079203001234',
    'CCCD số 079203001234'.normalize('NFD'),
    'CCCD s\u00f4\u0301 079203001234',
    'CCCD so 079203001234',
    'CCCD: 079 203 001 234',
    'CCCD: 079  203  001  234',
    'CMND 025 123 456',
    'CCCD: 079-203-001-234',
    'CCCD: 079.203.001.234',
    'CCCD số: 079 203 001 234',
    'CCCD: 079 203 001 234 0901 234 567',
    'CCCD: 079 203 001 234 01/01/1990',
    'CCCD: 079.203.001.234 3 retries',
    'CCCD: 079 203 001 234\n3 retries',
    'CCCD: 079 203 001 234 09:30',
    'CCCD: 079 203 001 234\n09:30',
    'CCCD: 079 203 001 234 1990',
    'CCCD: 079 203 001 234 1500 requests',
    'CCCD: 079 203 001 234 429 (rate limit)',
    'CCCD: 079 203 001 234 025 123 456',
    'CCCD: 079 203 001 234 567',
  ];
  for (const val of positives) {
    const res = checkStructuredHygiene({ note: val });
    assert.equal(res.pii.piiFree, false, `expected PII failure for ${val}`);
    assert.equal(
      res.pii.findings.includes('national_id_detected'),
      true,
      `expected national_id_detected for ${val}, got ${res.pii.findings.join(',')}`
    );
  }

  // Phone-only text must not trigger national_id_detected.
  const phoneOnly = checkStructuredHygiene({ note: 'Phone: 0901 234 567' });
  assert.equal(phoneOnly.pii.piiFree, false);
  assert.equal(phoneOnly.pii.findings.includes('phone_detected'), true);
  assert.equal(phoneOnly.pii.findings.includes('national_id_detected'), false);

  const negatives = [
    'CCCD: 2026-12-28',
    'CCCD: 2026-12-28 09:30',
    'CCCD: 2026.12.28 09:30',
    'CCCD: 28.12.2026 09:30',
    'CCCD: 28-12-2026 09:30',
    'CCCD: 28/12/2026 09:30',
    'CCCD: 12345678',
    'CCCD: 0792030012345',
    'CCCD: 079 203 001 2345',
    'CCCD: 079-203-001-2345',
    'CCCD: 079.203.001.2345',
    'CCCD: 079203001234abc',
    'CCCD sốc 079203001234',
    'CCCD sống 079203001234',
    'CCCD soạn 079203001234',
    'CCCD sở 079203001234'.normalize('NFD'),
    'order_id=079203001234',
    'cccd_request_id: 079 203 001 234',
    'mycccd_number: 079-203-001-234',
    'đcccd_number: 079203001234',
  ];
  for (const safe of negatives) {
    assert.equal(
      checkStructuredHygiene({ note: safe }).pii.piiFree,
      true,
      `unexpected FP for ${safe}`
    );
  }
});

test('issue #6333: CCCD_PII_RE handles adjacent phone/year/count, mixed separators, and Vietnamese prose boundaries', () => {
  const positives = [
    'CMND 025 123 456 090 123 4567',
    'CMND 025 123 456 1990',
    'CMND: 025 123 456 1500 requests',
    'CCCD: 079203001-234',
    'CCCD: 079203001-2345',
    'CMND: 123456789-1990',
    'CMND: 123456789-12-2020',
    'CMND: 123456789-123-4567',
    'CMND: 123456789-2nd request',
    'CMND 123456789.1500 requests',
    'CCCD: 079 203 001 234-1990',
    'CCCD: 079 203 001 234-01/01/1990',
    'CCCD: 079203001234-1',
    'CCCD: 079203001234.429',
    'CCCD: 079203001234-01/01/1990',
    'CMND 025123456-0901234567',
    'CCCD: 079203001234đã được sử dụng',
    'CCCD: 079203001234\u200bđã được sử dụng',
    'CCCD: 079 203 001 234 requests',
    'CCCD: 079 203 001 234 090 123 4567',
    'CCCD: 079 203 001 234đã được sử dụng',
  ];
  for (const val of positives) {
    const res = checkStructuredHygiene({ note: val });
    assert.equal(res.pii.piiFree, false, `expected PII failure for ${val}`);
    assert.equal(
      res.pii.findings.includes('national_id_detected'),
      true,
      `expected national_id_detected for ${val}, got ${res.pii.findings.join(',')}`
    );
  }

  const phoneAndCmnd = checkStructuredHygiene({ note: 'CMND 025 123 456 090 123 4567' });
  assert.equal(phoneAndCmnd.pii.findings.includes('national_id_detected'), true);
  assert.equal(phoneAndCmnd.pii.findings.includes('phone_detected'), true);
});

test('issue #6340: CCCD_PII_RE handles period/paren separators and trailing year suffixes without false positives', () => {
  const redactCccdRe = new RegExp(CCCD_PII_RE.source, `${CCCD_PII_RE.flags}g`);
  const positives = [
    ['CCCD số. 001234567890', '[redacted-id]'],
    ['CCCD số (001234567890)', '[redacted-id])'],
    ['CCCD số. (001234567890)', '[redacted-id])'],
    ['CMND 025 123 456-1990', '[redacted-id]-1990'],
    ['CMND 025 123 456.1990', '[redacted-id].1990'],
    ['CCCD 001-234-567-890-1990', '[redacted-id]-1990'],
    ['CCCD 001.234.567.890-1990', '[redacted-id]-1990'],
    ['CCCD 001-234-567-890.2026', '[redacted-id].2026'],
    ['CCCD 001.234.567.890-1990.', '[redacted-id]-1990.'],
    ['CMND: 123456789-12-2020', '[redacted-id]-12-2020'],
    ['CCCD: 079203001-234-1990', '[redacted-id]-1990'],
    ['CCCD: 001.234.567.890\nĐ/c: 12 Lê Lợi', '[redacted-id]\nĐ/c: 12 Lê Lợi'],
    ['CCCD 079.203.001.234 Đ. Lê Lợi', '[redacted-id] Đ. Lê Lợi'],
    ['CMND 025.123.456 Đ/c Hà Nội', '[redacted-id] Đ/c Hà Nội'],
    ['CMND 123.456.789 Đ/c Hà Nội', '[redacted-id] Đ/c Hà Nội'],
    ['CMND 123.456.789 Đ. Lê Lợi', '[redacted-id] Đ. Lê Lợi'],
    ['CMND 123456789 Đ. 3/2, Q.10', '[redacted-id] Đ. 3/2, Q.10'],
    ['CMND 234.567.890 Đ. 30/4', '[redacted-id] Đ. 30/4'],
    ['CMND 123456789 Đ 3/2', '[redacted-id] Đ 3/2'],
    ['CMND 271234567 Đồng Nai', '[redacted-id] Đồng Nai'],
    ['CMND 271234000 Đồng Nai', '[redacted-id] Đồng Nai'],
    ['CMND 271234000 Đồng Nai.', '[redacted-id] Đồng Nai.'],
    ['CMND 341.234.567 Đồng Tháp', '[redacted-id] Đồng Tháp'],
    ['CMND 341.234.000 Đồng Tháp', '[redacted-id] Đồng Tháp'],
    ['CMND 123456789 Đ Lê Lợi', '[redacted-id] Đ Lê Lợi'],
    ['CMND 271234567 Đồng Nai'.normalize('NFD'), `[redacted-id] ${'Đồng Nai'.normalize('NFD')}`],
    ['CMND 271234000 Đồng Nai'.normalize('NFD'), `[redacted-id] ${'Đồng Nai'.normalize('NFD')}`],
    ['CMND 341.234.000 Đồng Tháp'.normalize('NFD'), `[redacted-id] ${'Đồng Tháp'.normalize('NFD')}`],
    ['CMND 271234000 Đồng Văn', '[redacted-id] Đồng Văn'],
    ['CMND 271234000 Đồng Đăng', '[redacted-id] Đồng Đăng'],
    ['CMND 271234000 đồng đăng tin', '[redacted-id] đồng đăng tin'],
    ['CMND 271234000 đồng văn phòng phẩm', '[redacted-id] đồng văn phòng phẩm'],
    ['CMND 271234000 đồng đăng tin'.normalize('NFD'), `[redacted-id] ${'đồng đăng tin'.normalize('NFD')}`],
    ['CMND 271234000 đồng văn phòng phẩm'.normalize('NFD'), `[redacted-id] ${'đồng văn phòng phẩm'.normalize('NFD')}`],
    ['CMND 271.234.000 Đồng Đăng tin', '[redacted-id] Đồng Đăng tin'],
    ['CMND 271.234.000 Đồng Văn phòng phẩm', '[redacted-id] Đồng Văn phòng phẩm'],
    ['CMND 271.234.000 đồng Đăng tin', '[redacted-id] đồng Đăng tin'],
    ['CMND 271.234.000 đồng Văn phòng phẩm', '[redacted-id] đồng Văn phòng phẩm'],
    ['CMND 271.234.000 Đồng Đăng', '[redacted-id] Đồng Đăng'],
    ['CMND 271.234.000 Đồng Văn', '[redacted-id] Đồng Văn'],
    ['CMND 271.234.000 đồng đăng', '[redacted-id] đồng đăng'],
    ['CMND 271.234.000 đồng văn', '[redacted-id] đồng văn'],
    ['CMND 271234.000 đồng đăng tin', '[redacted-id] đồng đăng tin'],
    ['CMND 271.234 000 đồng văn phòng phẩm', '[redacted-id] đồng văn phòng phẩm'],
    ['CMND 271.234.000 đồng đăng tinx', '[redacted-id] đồng đăng tinx'],
    ['CMND 123456000 Đ Lê Lợi', '[redacted-id] Đ Lê Lợi'],
  ];
  for (const [val, expectedRedacted] of positives) {
    const res = checkStructuredHygiene({ note: val });
    assert.equal(res.pii.piiFree, false, `expected PII failure for ${val}`);
    assert.equal(
      res.pii.findings.includes('national_id_detected'),
      true,
      `expected national_id_detected for ${val}, got ${res.pii.findings.join(',')}`
    );
    assert.equal(
      val.replace(redactCccdRe, '[redacted-id]'),
      expectedRedacted,
      `unexpected redaction for ${val}`
    );
  }

  const negatives = [
    'CCCD số. 2026-12-28',
    'CCCD số (2026-12-28)',
    'CCCD số. (28.12.2026)',
    'CCCD số. Next sentence 001234567890',
    'CCCD số (optional) 001234567890',
    'CCCD số (12345678)',
    'CCCD số (0012345678901)',
    'CCCD.v2 001234567890',
    'CCCD số. 001234567890abc',
    'CMND 025 123 456-2345',
    'CMND 025 123 456-19901',
    'CMND 025 123 456-1990a',
    'CMND 025 123 456-1990-01',
    'CCCD 001-234-567-890-2345',
    'CCCD 001-234-567-890-19901',
    'CCCD 001-234-567-890-1990a',
    'CCCD 001-234-567-890-1990-01',
    'CCCD 001.234.567.890-1990/01',
    'CCCD 001.234.567.890-1990.5',
    'Cần CCCD. 100.000.000 VND',
    'CCCD (100.000.000đ)',
    'Cần CCCD. 100 000 000 VND',
    'CCCD (100000000 VND)',
    'Cần CCCD. 100.000.000 đồng',
    'Cần CCCD. 100.000.000 đồng'.normalize('NFD'),
    'Cần CCCD. 100.000.000 đồng Việt Nam',
    'Cần CCCD. 100.000.000 đồng đăng ký',
    'Cần CCCD. 100.000.000 đồng đăng ký'.normalize('NFD'),
    'Cần CCCD. 100.000.000 đồng đăng tin',
    'Cần CCCD. 100.000.000 đồng đăng tin'.normalize('NFD'),
    'Cần CCCD. 100 000 000 đồng đăng tin',
    'Cần CCCD. 100.000.000 đồng đăng tin.',
    'Cần CCCD. 100.000.000 đồng văn phòng phẩm',
    'Cần CCCD. 100.000.000 đồng văn phòng phẩm'.normalize('NFD'),
    'Cần CCCD. 100 000 000 đồng văn phòng phẩm',
    'Cần CCCD. 100.000.000 đồng văn phòng phẩm.',
    'Cần CCCD. 100.000.000đ. Miễn phí hồ sơ',
    'CCCD (100.000.000đ/chiếc)',
  ];
  for (const safe of negatives) {
    assert.equal(
      checkStructuredHygiene({ note: safe }).pii.piiFree,
      true,
      `unexpected FP for ${safe}`
    );
  }

  // ReDoS safety: pathological separator and grouped-digit payloads must resolve quickly.
  const elapsedMs = fastestRunMs(() => {
    assert.equal(CCCD_PII_RE.test(`CCCD${'.('.repeat(40_000)}`), false);
    assert.equal(CCCD_PII_RE.test(`CCCD ${'0-'.repeat(40_000)}`), false);
    assert.equal(CCCD_PII_RE.test(`CCCD ${'1'.repeat(40_000)}X`), false);
    assert.equal(CCCD_PII_RE.test(`CCCD 100${'.000'.repeat(10_000)}X`), false);
    assert.equal(CCCD_PII_RE.test(`CCCD 100${'.000'.repeat(10_000)} đồng đăng`), false);
    assert.equal(CCCD_PII_RE.test(`CCCD 100${' 000'.repeat(10_000)} đồng văn phòng phẩm`), false);
  });
  assert.ok(
    elapsedMs < LINEAR_TIME_CEILING_MS,
    `CCCD_PII_RE took too long: ${elapsedMs.toFixed(1)}ms (expected < ${LINEAR_TIME_CEILING_MS}ms)`
  );
});
