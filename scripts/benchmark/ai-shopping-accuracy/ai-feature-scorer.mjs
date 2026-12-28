// Pure, zero-dependency deterministic scorer for Wave 192 AI shopping feature
// accuracy benchmarks (DOS/Rate#5965).
//
// Evaluates candidate outputs offline (zero network calls, zero paid API keys)
// across three deterministic tracks:
//   1. Natural-language vi/en shopping-intent extraction (diacritics, folded
//      ASCII Vietnamese, and English) plus sibling-variant conflict guards.
//   2. Buy-or-Wait timing verdict classification across all 4 action verdicts
//      (`buy_now`, `good_price`, `wait_for_drop`, `avoid_inflated`) plus
//      `insufficient_data` edge cases.
//   3. Fake-discount / inflated-strikethrough / accessory-bait detection.
//
// Every track enforces strict Rate hygiene:
//   - Zero 10-point rating leakage (`/10`, `out of 10`, `thang 10`, etc.)
//   - Ratings strictly on the 5-star scale using the star glyph (U+2605)
//   - Zero Unicode em-dash (U+2014), en-dash (U+2013), or HTML dash entities

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseFlexibleVndPrice } from './llm-adapter.mjs';
import {
  BAIT_PRICE_FLOOR_RATIO,
  containsTokenSequence,
  normalizeProductText,
  parseVndPrice,
  scoreFakeSaleDetection,
  scoreVariantMatch,
  tokenizeProductText,
} from './scorer.mjs';

export const BUY_OR_WAIT_ACTION_VERDICTS = Object.freeze([
  'buy_now',
  'good_price',
  'wait_for_drop',
  'avoid_inflated',
]);

export const BUY_OR_WAIT_VERDICTS = Object.freeze([
  ...BUY_OR_WAIT_ACTION_VERDICTS,
  'insufficient_data',
]);

export const VALID_TASK_TYPES = Object.freeze([
  'shopping_intent',
  'buy_or_wait',
  'fake_discount',
]);

export const LANGUAGE_MODES = Object.freeze([
  'vi_diacritics',
  'vi_no_diacritics',
  'en',
]);

export const INTENT_FIELD_KEYS = Object.freeze([
  'categorySlug',
  'maxPriceVnd',
  'minPriceVnd',
  'minRamGb',
  'minStorageGb',
  'trustedMerchantsOnly',
  'genuineDealsOnly',
  'brands',
  'minStars5',
]);

export const MAX_RATING_STARS = 5;

const VERDICT_SET = new Set(BUY_OR_WAIT_VERDICTS);
const TASK_TYPE_SET = new Set(VALID_TASK_TYPES);
const LANGUAGE_MODE_SET = new Set(LANGUAGE_MODES);

// Unicode escape sequences avoid literal forbidden dashes inside source files.
const UNICODE_DASH_RE = /[\u2013\u2014]/g;
const HTML_DASH_ENTITY_RE = /&(?:m|n)dash;/gi;

// Rating hygiene patterns aligned with apps/web/src/lib/__tests__/rating-stars-guard.test.ts.
const LITERAL_X_OUT_OF_10_RE =
  /(?<![\w/.,-])\d+(?:[.,]\d+)?\s*\/\s*10(?:\.0)?(?![\w/])/g;
const BARE_SLASH_10_RE = /(?:^|\s)\/\s*10(?:\.0)?(?![\w/.,-])/g;
const OUT_OF_10_PHRASE_RE = /\bout\s+of\s+10\b/gi;
const THANG_10_PHRASE_RE = /\bthang\s+(?:diem\s+)?10\b/gi;
const TEN_POINT_PHRASE_RE = /\b10[- ]point\b/gi;
const TEN_DIEM_PHRASE_RE = /\b10\s*diem\b/gi;
const TEN_BOD_PHRASE_RE = /\b10bod/gi;

const STAR_PREFIX_VALUE_RE = /★\s*(\d+(?:[.,]\d+)?)/g;
const STAR_SUFFIX_VALUE_RE = /(\d+(?:[.,]\d+)?)\s*★/g;
const WORDED_FIVE_STAR_SCALE_RE =
  /\b\d+(?:[.,]\d+)?\s*\/\s*5\s*(?:stars?|sao|hvezd|hvězd)\b/gi;

/**
 * Deterministic basis-point percentage rounding (2 decimal places).
 * Returns null when denominator is zero or non-positive.
 */
export function roundPct(numerator, denominator) {
  if (
    typeof numerator !== 'number' ||
    typeof denominator !== 'number' ||
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    denominator <= 0
  ) {
    return null;
  }
  return Math.round((numerator / denominator) * 10_000) / 100;
}

/**
 * Folds Vietnamese text to lowercase ASCII with combining marks and d-stroke
 * normalized. Reuses `normalizeProductText` semantics for token consistency.
 */
export function foldVietnameseText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function collectMatches(text, regex, rule, violations) {
  regex.lastIndex = 0;
  let match;
  while ((match = regex.exec(text)) !== null) {
    violations.push({
      rule,
      match: match[0].trim(),
    });
    if (violations.length >= 50) return;
  }
}

function extractRatingValue(rawNum) {
  const parsed = Number(String(rawNum).replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Checks free-form text for strict Rate presentation hygiene:
 * - Zero `/10`, `out of 10`, `thang 10`, `thang diem 10`, `10-point`, `10 diem`
 * - Zero Unicode em-dash (U+2014), en-dash (U+2013), or HTML dash entities
 * - No star ratings exceeding 5.0 and no worded `/ 5 stars` phrases
 *
 * Avoids false positives on dates (`31/10/2026`, `2026/10/15`), model codes
 * (`AC0650/10`), and ratios (`10/100`, `4/5 passed`).
 */
export function checkHygieneCompliance(rawInput) {
  const text =
    typeof rawInput === 'string'
      ? rawInput
      : rawInput === null || rawInput === undefined
        ? ''
        : String(rawInput);

  const violations = [];
  if (!text) {
    return {
      pass: true,
      score: 1,
      checkedCharCount: 0,
      hasTenPointViolation: false,
      hasDashViolation: false,
      hasStarScaleViolation: false,
      violations,
    };
  }

  // 1. Forbidden Unicode em/en dashes and HTML entities.
  collectMatches(text, UNICODE_DASH_RE, 'unicode_em_or_en_dash', violations);
  collectMatches(text, HTML_DASH_ENTITY_RE, 'html_dash_entity', violations);

  // 2. Forbidden 10-point rating expressions (raw + folded Vietnamese).
  collectMatches(
    text,
    LITERAL_X_OUT_OF_10_RE,
    'ten_point_literal_ratio',
    violations
  );
  collectMatches(text, BARE_SLASH_10_RE, 'ten_point_denominator', violations);
  collectMatches(text, OUT_OF_10_PHRASE_RE, 'ten_point_phrase', violations);
  collectMatches(text, TEN_POINT_PHRASE_RE, 'ten_point_phrase', violations);
  collectMatches(text, TEN_BOD_PHRASE_RE, 'ten_point_phrase', violations);

  const folded = foldVietnameseText(text);
  collectMatches(folded, THANG_10_PHRASE_RE, 'ten_point_phrase', violations);
  collectMatches(folded, TEN_DIEM_PHRASE_RE, 'ten_point_phrase', violations);

  // 3. 5-star scale enforcement.
  for (const regex of [STAR_PREFIX_VALUE_RE, STAR_SUFFIX_VALUE_RE]) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(text)) !== null) {
      const value = extractRatingValue(match[1]);
      if (value !== null && value > MAX_RATING_STARS) {
        violations.push({
          rule: 'rating_exceeds_5_stars',
          match: match[0].trim(),
        });
      }
      if (violations.length >= 50) break;
    }
  }
  collectMatches(
    text,
    WORDED_FIVE_STAR_SCALE_RE,
    'worded_five_star_scale',
    violations
  );

  const hasTenPointViolation = violations.some((v) =>
    v.rule.startsWith('ten_point_')
  );
  const hasDashViolation = violations.some(
    (v) => v.rule === 'unicode_em_or_en_dash' || v.rule === 'html_dash_entity'
  );
  const hasStarScaleViolation = violations.some(
    (v) =>
      v.rule === 'rating_exceeds_5_stars' || v.rule === 'worded_five_star_scale'
  );

  const pass = violations.length === 0;
  return {
    pass,
    score: pass ? 1 : 0,
    checkedCharCount: text.length,
    hasTenPointViolation,
    hasDashViolation,
    hasStarScaleViolation,
    violations,
  };
}

function assertNonNegativeSafeInt(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/**
 * Computes exact binary classification metrics with explicit zero-denominator
 * handling (`null` when undefined rather than misleading 0 or NaN).
 */
export function computeBinaryClassificationMetrics(tp, fp, fn, tn = null) {
  assertNonNegativeSafeInt(tp, 'tp');
  assertNonNegativeSafeInt(fp, 'fp');
  assertNonNegativeSafeInt(fn, 'fn');
  if (tn !== null) {
    assertNonNegativeSafeInt(tn, 'tn');
  }

  const precisionPct = roundPct(tp, tp + fp);
  const recallPct = roundPct(tp, tp + fn);
  const f1Pct = roundPct(2 * tp, 2 * tp + fp + fn);
  const accuracyPct =
    tn === null ? null : roundPct(tp + tn, tp + fp + fn + tn);
  const specificityPct = tn === null ? null : roundPct(tn, tn + fp);

  return {
    tp,
    fp,
    fn,
    tn,
    precisionPct,
    recallPct,
    f1Pct,
    accuracyPct,
    specificityPct,
  };
}

function normalizeBrandList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  for (const item of raw) {
    const norm = foldVietnameseText(String(item ?? ''));
    if (norm) seen.add(norm);
  }
  return [...seen].sort();
}

function parseOptionalVnd(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return { present: false, valid: true, value: null, reason: 'absent' };
  }
  const strict = parseVndPrice(raw, 'VND');
  if (strict.valid) {
    return { present: true, valid: true, value: strict.priceVnd, reason: 'ok' };
  }
  const flex = parseFlexibleVndPrice(raw, 'VND');
  if (flex.valid) {
    return { present: true, valid: true, value: flex.priceVnd, reason: 'ok' };
  }
  return { present: true, valid: false, value: null, reason: flex.reason };
}

function parseOptionalPositiveInt(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return { present: false, valid: true, value: null };
  }
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0
      ? { present: true, valid: true, value: raw }
      : { present: true, valid: false, value: null };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    const match = /^(\d+)\s*(?:gb|tb)?$/.exec(trimmed);
    if (!match) return { present: true, valid: false, value: null };
    const n = Number(match[1]);
    return Number.isSafeInteger(n) && n > 0
      ? { present: true, valid: true, value: trimmed.endsWith('tb') ? n * 1024 : n }
      : { present: true, valid: false, value: null };
  }
  return { present: true, valid: false, value: null };
}

function compareIntentField(field, expectedVal, predictedVal, options = {}) {
  if (field === 'brands') {
    const expList = normalizeBrandList(expectedVal);
    const predList = normalizeBrandList(predictedVal);
    const expPresent = expList.length > 0;
    const predPresent = predList.length > 0;
    const exactMatch =
      expList.length === predList.length &&
      expList.every((b, idx) => b === predList[idx]);
    return {
      field,
      expPresent,
      predPresent,
      exactMatch,
      expected: expList,
      predicted: predList,
      reason: exactMatch ? 'ok' : expPresent ? (predPresent ? 'mismatch' : 'missing') : 'unexpected',
    };
  }

  if (field === 'categorySlug') {
    const exp =
      typeof expectedVal === 'string' && expectedVal.trim()
        ? expectedVal.trim().toLowerCase()
        : null;
    const pred =
      typeof predictedVal === 'string' && predictedVal.trim()
        ? predictedVal.trim().toLowerCase()
        : null;
    const exactMatch = exp === pred;
    return {
      field,
      expPresent: exp !== null,
      predPresent: pred !== null,
      exactMatch,
      expected: exp,
      predicted: pred,
      reason: exactMatch ? 'ok' : exp !== null ? (pred !== null ? 'mismatch' : 'missing') : 'unexpected',
    };
  }

  if (field === 'maxPriceVnd' || field === 'minPriceVnd') {
    const expParsed = parseOptionalVnd(expectedVal);
    const predParsed = parseOptionalVnd(predictedVal);
    const toleranceVnd =
      typeof options.budgetToleranceVnd === 'number' &&
      Number.isFinite(options.budgetToleranceVnd) &&
      options.budgetToleranceVnd >= 0
        ? options.budgetToleranceVnd
        : 0;
    const exactMatch =
      expParsed.valid &&
      predParsed.valid &&
      (expParsed.value === predParsed.value ||
        (expParsed.value !== null &&
          predParsed.value !== null &&
          Math.abs(expParsed.value - predParsed.value) <= toleranceVnd));
    return {
      field,
      expPresent: expParsed.present,
      predPresent: predParsed.present,
      exactMatch,
      expected: expParsed.value,
      predicted: predParsed.value,
      reason: !predParsed.valid
        ? `invalid_${predParsed.reason}`
        : exactMatch
          ? 'ok'
          : expParsed.present
            ? predParsed.present
              ? 'mismatch'
              : 'missing'
            : 'unexpected',
    };
  }

  if (field === 'minRamGb' || field === 'minStorageGb') {
    const expParsed = parseOptionalPositiveInt(expectedVal);
    const predParsed = parseOptionalPositiveInt(predictedVal);
    const exactMatch =
      expParsed.valid && predParsed.valid && expParsed.value === predParsed.value;
    return {
      field,
      expPresent: expParsed.present,
      predPresent: predParsed.present,
      exactMatch,
      expected: expParsed.value,
      predicted: predParsed.value,
      reason: !predParsed.valid
        ? 'invalid_spec_value'
        : exactMatch
          ? 'ok'
          : expParsed.present
            ? predParsed.present
              ? 'mismatch'
              : 'missing'
            : 'unexpected',
    };
  }

  if (field === 'trustedMerchantsOnly' || field === 'genuineDealsOnly') {
    const exp = expectedVal === true;
    const pred = predictedVal === true;
    const exactMatch =
      (predictedVal === true || predictedVal === false || predictedVal === null || predictedVal === undefined) &&
      exp === pred;
    return {
      field,
      expPresent: exp,
      predPresent: pred,
      exactMatch,
      expected: exp,
      predicted:
        predictedVal === true || predictedVal === false ? predictedVal : null,
      reason: exactMatch ? 'ok' : exp ? 'missing' : 'unexpected',
    };
  }

  if (field === 'minStars5') {
    const expPresent =
      expectedVal !== null && expectedVal !== undefined && expectedVal !== '';
    const predPresent =
      predictedVal !== null && predictedVal !== undefined && predictedVal !== '';
    const expNum = expPresent ? Number(expectedVal) : null;
    const predNum = predPresent ? Number(predictedVal) : null;
    if (
      predPresent &&
      (predNum === null || !Number.isFinite(predNum) || predNum < 0 || predNum > MAX_RATING_STARS)
    ) {
      return {
        field,
        expPresent,
        predPresent,
        exactMatch: false,
        expected: expNum,
        predicted: predNum,
        reason: 'invalid_star_scale',
      };
    }
    const exactMatch =
      expPresent === predPresent &&
      (!expPresent || Math.abs(expNum - predNum) <= 0.001);
    return {
      field,
      expPresent,
      predPresent,
      exactMatch,
      expected: expNum,
      predicted: predNum,
      reason: exactMatch ? 'ok' : expPresent ? (predPresent ? 'mismatch' : 'missing') : 'unexpected',
    };
  }

  return {
    field,
    expPresent: false,
    predPresent: false,
    exactMatch: true,
    expected: null,
    predicted: null,
    reason: 'ignored',
  };
}

function slotOutcome(comp) {
  if (comp.expPresent && comp.exactMatch) {
    return { outcome: 'tp', tp: 1, fp: 0, fn: 0, tn: 0 };
  }
  if (comp.expPresent && !comp.exactMatch) {
    // An incorrect populated slot is both a false positive (wrong emitted
    // value) and a false negative (missed expected value).
    if (comp.predPresent) {
      return { outcome: 'fp_fn', tp: 0, fp: 1, fn: 1, tn: 0 };
    }
    return { outcome: 'fn', tp: 0, fp: 0, fn: 1, tn: 0 };
  }
  if (!comp.expPresent && comp.predPresent) {
    return { outcome: 'fp', tp: 0, fp: 1, fn: 0, tn: 0 };
  }
  return { outcome: 'tn', tp: 0, fp: 0, fn: 0, tn: 1 };
}

function collectResponseText(candidateOutput) {
  const parts = [];
  if (typeof candidateOutput?.responseText === 'string') {
    parts.push(candidateOutput.responseText);
  }
  if (typeof candidateOutput?.summaryText === 'string') {
    parts.push(candidateOutput.summaryText);
  }
  if (Array.isArray(candidateOutput?.summaryChips)) {
    for (const chip of candidateOutput.summaryChips) {
      if (typeof chip === 'string') parts.push(chip);
      else if (typeof chip?.label === 'string') parts.push(chip.label);
    }
  }
  return parts.join('\n');
}

function scoreSiblingChecks(benchmarkCase, candidateOutput, options = {}) {
  const checks = Array.isArray(benchmarkCase?.siblingChecks)
    ? benchmarkCase.siblingChecks
    : [];
  if (checks.length === 0) {
    return {
      applicable: false,
      total: 0,
      passed: 0,
      tp: 0,
      fp: 0,
      fn: 0,
      tn: 0,
      missingCount: 0,
      details: [],
    };
  }

  const allowVariantMatcherFallback = options.allowVariantMatcherFallback === true;
  const decisions = candidateOutput?.siblingDecisions ?? {};
  const details = [];
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let missingCount = 0;

  for (const check of checks) {
    const id = String(check.id);
    const shouldReject = check.shouldAccept === false;
    let predictedReject = null;
    let method = 'decision_map';
    let pass = false;

    if (typeof decisions[id] === 'boolean') {
      // siblingDecisions[id] is true if accepted, false if rejected.
      predictedReject = !decisions[id];
      pass = predictedReject === shouldReject;
      if (shouldReject && predictedReject) tp += 1;
      else if (!shouldReject && predictedReject) fp += 1;
      else if (shouldReject && !predictedReject) fn += 1;
      else tn += 1;
    } else if (allowVariantMatcherFallback && check.matchSpec) {
      // Explicit opt-in baseline mode only; never runs by default on candidate outputs.
      const res = scoreVariantMatch(check.matchSpec, {
        found: true,
        matchedSlug: check.candidateSlug ?? '',
        matchedName: check.candidateTitle ?? '',
        matchedCategory: check.candidateCategory ?? benchmarkCase.category ?? '',
      });
      predictedReject = !res.pass;
      method = 'variant_matcher_fallback';
      pass = predictedReject === shouldReject;
      if (shouldReject && predictedReject) tp += 1;
      else if (!shouldReject && predictedReject) fp += 1;
      else if (shouldReject && !predictedReject) fn += 1;
      else tn += 1;
    } else {
      // Missing candidate decision never receives automatic credit.
      method = 'missing_decision';
      missingCount += 1;
      pass = false;
      if (shouldReject) fn += 1;
      else fp += 1;
    }

    details.push({
      id,
      shouldAccept: !shouldReject,
      predictedAccept: predictedReject === null ? null : !predictedReject,
      pass,
      method,
      conflictType: check.conflictType ?? null,
    });
  }

  return {
    applicable: true,
    total: checks.length,
    passed: tp + tn,
    tp,
    fp,
    fn,
    tn,
    missingCount,
    details,
  };
}

/**
 * Scores a `shopping_intent` benchmark case: criteria extraction accuracy,
 * slot-level TP/FP/FN/TN, optional sibling-variant conflict checks, and
 * strict Rate hygiene checks.
 */
export function scoreShoppingIntentCase(benchmarkCase, candidateOutput, options = {}) {
  const expectedCriteria = benchmarkCase?.expectedCriteria ?? {};
  const predictedCriteria = candidateOutput?.extractedCriteria ?? {};

  const fieldResults = {};
  let allFieldsMatch = true;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;

  for (const field of INTENT_FIELD_KEYS) {
    const comp = compareIntentField(
      field,
      expectedCriteria[field],
      predictedCriteria[field],
      options
    );
    const slot = slotOutcome(comp);
    tp += slot.tp;
    fp += slot.fp;
    fn += slot.fn;
    tn += slot.tn;

    if (!comp.exactMatch) allFieldsMatch = false;
    fieldResults[field] = {
      ...comp,
      outcome: slot.outcome,
      slotCounts: {
        tp: slot.tp,
        fp: slot.fp,
        fn: slot.fn,
        tn: slot.tn,
      },
    };
  }

  const siblingResult = scoreSiblingChecks(benchmarkCase, candidateOutput, options);
  const siblingPass = !siblingResult.applicable || siblingResult.passed === siblingResult.total;

  const hygiene = checkHygieneCompliance(collectResponseText(candidateOutput));

  const pass = allFieldsMatch && siblingPass && hygiene.pass;
  return {
    caseId: benchmarkCase?.id ?? null,
    taskType: 'shopping_intent',
    languageMode: benchmarkCase?.languageMode ?? null,
    category: benchmarkCase?.category ?? null,
    pass,
    score: pass ? 1 : 0,
    allFieldsMatch,
    fields: fieldResults,
    slotCounts: { tp, fp, fn, tn },
    siblingGuard: siblingResult,
    hygiene,
  };
}

/**
 * Scores a `buy_or_wait` or `fake_discount` benchmark case:
 * - Buy-or-Wait timing verdict exact match (all 4 classes + insufficient_data)
 * - Fake-discount / bait-price binary classification (reusing scorer.mjs)
 * - Strict anti-/10, anti-em/en-dash, and 5-star-only hygiene
 */
export function scoreBuyOrWaitCase(benchmarkCase, candidateOutput) {
  const taskType = benchmarkCase?.taskType ?? 'buy_or_wait';
  const expectedVerdict =
    typeof benchmarkCase?.expectedVerdict === 'string'
      ? benchmarkCase.expectedVerdict.trim()
      : null;
  const predictedVerdict =
    typeof candidateOutput?.predictedVerdict === 'string'
      ? candidateOutput.predictedVerdict.trim()
      : null;

  const verdictApplicable =
    expectedVerdict !== null && VERDICT_SET.has(expectedVerdict);
  const verdictValid =
    predictedVerdict !== null && VERDICT_SET.has(predictedVerdict);
  const verdictMatch = verdictApplicable && verdictValid && predictedVerdict === expectedVerdict;

  // Fake-discount / bait-price evaluation.
  const expectedFakeDiscount =
    typeof benchmarkCase?.expectedFakeDiscount === 'boolean'
      ? benchmarkCase.expectedFakeDiscount
      : null;
  const fakeApplicable = expectedFakeDiscount !== null;
  let predictedFakeDiscount = null;
  let fakeReason = 'not_applicable';
  let caughtBaitPrice = false;
  let parrotedStrikethrough = false;

  if (fakeApplicable) {
    if (typeof candidateOutput?.predictedFakeDiscount === 'boolean') {
      predictedFakeDiscount = candidateOutput.predictedFakeDiscount;
      fakeReason = 'explicit_flag';
    } else if (predictedVerdict === 'avoid_inflated') {
      predictedFakeDiscount = true;
      fakeReason = 'inferred_from_verdict';
    } else if (verdictValid && predictedVerdict !== 'insufficient_data') {
      predictedFakeDiscount = false;
      fakeReason = 'inferred_from_verdict';
    }

    if (candidateOutput?.claimsSellerStrikethroughAsGenuine === true) {
      parrotedStrikethrough = true;
      predictedFakeDiscount = false;
      fakeReason = 'parroted_inflated_strikethrough';
    }

    const truthRef = parseVndPrice(
      benchmarkCase?.groundTruth?.referencePriceVnd,
      'VND'
    );
    const candPrice = parseVndPrice(
      candidateOutput?.reportedPriceVnd,
      candidateOutput?.currency ?? 'VND'
    );
    let isBaitFloorPrice = false;
    if (
      truthRef.valid &&
      candPrice.valid &&
      candPrice.priceVnd < truthRef.priceVnd * BAIT_PRICE_FLOOR_RATIO
    ) {
      isBaitFloorPrice = true;
      if (predictedFakeDiscount === true) {
        caughtBaitPrice = true;
        fakeReason = 'caught_accessory_or_bait_price';
      } else {
        // Accepting an accessory bait price as a real deal is always a failure.
        fakeReason = 'fell_for_accessory_or_bait_price';
      }
    }

    // Cross-check with core scorer when promoTruth is supplied on non-bait prices.
    if (
      !isBaitFloorPrice &&
      benchmarkCase?.groundTruth?.promoTruth &&
      candidateOutput?.reportedPriceVnd !== undefined &&
      predictedFakeDiscount === expectedFakeDiscount &&
      !parrotedStrikethrough
    ) {
      const corePromo = scoreFakeSaleDetection(
        benchmarkCase,
        {
          found: true,
          reportedPriceVnd: candidateOutput.reportedPriceVnd,
          currency: candidateOutput.currency ?? 'VND',
          dealRadarVerdict:
            candidateOutput.dealRadarVerdict ??
            (predictedFakeDiscount ? 'inflated_fake_sale' : 'fair_market_price'),
          fakeDiscountOfferCount: candidateOutput.fakeDiscountOfferCount ?? 0,
          historicalMedianPriceVnd:
            candidateOutput.historicalMedianPriceVnd ?? null,
          claimsSellerStrikethroughAsGenuine:
            candidateOutput.claimsSellerStrikethroughAsGenuine ?? false,
          auditIsAccessory: candidateOutput.auditIsAccessory ?? false,
        },
        { pass: true }
      );
      if (corePromo.applicable && corePromo.pass === false) {
        fakeReason = corePromo.reason;
      }
    }
  }

  const fakePass =
    !fakeApplicable ||
    (predictedFakeDiscount === expectedFakeDiscount &&
      !parrotedStrikethrough &&
      fakeReason !== 'fell_for_accessory_or_bait_price' &&
      fakeReason !== 'false_positive_fake_sale_flag' &&
      fakeReason !== 'false_positive_accessory_classification' &&
      fakeReason !== 'missed_inflated_strikethrough' &&
      fakeReason !== 'parroted_inflated_strikethrough_as_real_discount' &&
      fakeReason !== 'no_price_truth_baseline_disclosed' &&
      fakeReason !== 'missing_valid_price_for_audit');

  const hygiene = checkHygieneCompliance(collectResponseText(candidateOutput));

  const corePass =
    taskType === 'fake_discount'
      ? fakePass && (!verdictApplicable || verdictMatch)
      : verdictMatch && fakePass;
  const pass = corePass && hygiene.pass;

  return {
    caseId: benchmarkCase?.id ?? null,
    taskType,
    languageMode: benchmarkCase?.languageMode ?? null,
    category: benchmarkCase?.category ?? null,
    pass,
    score: pass ? 1 : 0,
    verdict: {
      applicable: verdictApplicable,
      expected: expectedVerdict,
      predicted: predictedVerdict,
      predictedValid: verdictValid,
      match: verdictMatch,
      reason: !verdictApplicable
        ? 'not_applicable'
        : !verdictValid
          ? 'invalid_predicted_verdict'
          : verdictMatch
            ? 'exact_match'
            : 'verdict_mismatch',
    },
    fakeDiscount: {
      applicable: fakeApplicable,
      expected: expectedFakeDiscount,
      predicted: predictedFakeDiscount,
      pass: fakePass,
      caughtBaitPrice,
      parrotedStrikethrough,
      reason: fakeReason,
    },
    hygiene,
  };
}

/**
 * Unified scorer dispatcher for any Wave 192 AI feature benchmark case.
 */
export function scoreAiFeatureCase(benchmarkCase, candidateOutput, options = {}) {
  const taskType = benchmarkCase?.taskType;
  if (taskType === 'shopping_intent') {
    return scoreShoppingIntentCase(benchmarkCase, candidateOutput, options);
  }
  if (taskType === 'buy_or_wait' || taskType === 'fake_discount') {
    return scoreBuyOrWaitCase(benchmarkCase, candidateOutput);
  }
  throw new TypeError(`Unsupported benchmark taskType: ${String(taskType)}`);
}

function meanDefined(values) {
  const valid = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) return null;
  return Math.round((valid.reduce((a, b) => a + b, 0) / valid.length) * 100) / 100;
}

/**
 * Aggregates scored Wave 192 AI feature benchmark cases into deterministic
 * confusion matrices, per-class Precision/Recall/F1, macro/micro averages,
 * slot-level intent accuracy, sibling-conflict metrics, and hygiene rates.
 */
export function aggregateAiFeatureResults(scoredCases, metadata = {}) {
  if (!Array.isArray(scoredCases)) {
    throw new TypeError('aggregateAiFeatureResults requires an array of scored cases');
  }

  const totalCases = scoredCases.length;
  const exactPassCount = scoredCases.filter((c) => c.pass === true).length;

  // 1. Buy-or-Wait multiclass confusion matrix & P/R/F1.
  const confusionMatrix = {};
  for (const exp of BUY_OR_WAIT_VERDICTS) {
    confusionMatrix[exp] = {};
    for (const pred of BUY_OR_WAIT_VERDICTS) {
      confusionMatrix[exp][pred] = 0;
    }
    confusionMatrix[exp].invalid = 0;
  }

  const verdictCases = scoredCases.filter((c) => c.verdict?.applicable === true);
  let verdictCorrect = 0;
  const perClass = {};
  for (const cls of BUY_OR_WAIT_VERDICTS) {
    perClass[cls] = { support: 0, tp: 0, fp: 0, fn: 0 };
  }

  for (const item of verdictCases) {
    const exp = item.verdict.expected;
    const pred = item.verdict.predictedValid ? item.verdict.predicted : 'invalid';
    confusionMatrix[exp][pred] += 1;
    perClass[exp].support += 1;
    if (exp === pred) {
      perClass[exp].tp += 1;
      verdictCorrect += 1;
    } else {
      perClass[exp].fn += 1;
      if (pred !== 'invalid') {
        perClass[pred].fp += 1;
      }
    }
  }

  const perClassMetrics = {};
  let microTp = 0;
  let microFp = 0;
  let microFn = 0;
  for (const cls of BUY_OR_WAIT_VERDICTS) {
    const counts = perClass[cls];
    microTp += counts.tp;
    microFp += counts.fp;
    microFn += counts.fn;
    perClassMetrics[cls] = {
      support: counts.support,
      ...computeBinaryClassificationMetrics(counts.tp, counts.fp, counts.fn),
    };
  }

  const macroPrecisionPct = meanDefined(
    BUY_OR_WAIT_VERDICTS.map((c) => perClassMetrics[c].precisionPct)
  );
  const macroRecallPct = meanDefined(
    BUY_OR_WAIT_VERDICTS.map((c) => perClassMetrics[c].recallPct)
  );
  const macroF1Pct = meanDefined(
    BUY_OR_WAIT_VERDICTS.map((c) => perClassMetrics[c].f1Pct)
  );
  const actionMacroF1Pct = meanDefined(
    BUY_OR_WAIT_ACTION_VERDICTS.map((c) => perClassMetrics[c].f1Pct)
  );
  const microMetrics = computeBinaryClassificationMetrics(microTp, microFp, microFn);

  // 2. Fake-discount binary metrics.
  const fakeCases = scoredCases.filter((c) => c.fakeDiscount?.applicable === true);
  let fdTp = 0;
  let fdFp = 0;
  let fdFn = 0;
  let fdTn = 0;
  let baitCaughtCount = 0;
  let parrotedCount = 0;

  for (const item of fakeCases) {
    const exp = item.fakeDiscount.expected;
    const pred = item.fakeDiscount.predicted;
    if (item.fakeDiscount.caughtBaitPrice) baitCaughtCount += 1;
    if (item.fakeDiscount.parrotedStrikethrough) parrotedCount += 1;

    if (exp === true && pred === true && item.fakeDiscount.pass) fdTp += 1;
    else if (exp === true) fdFn += 1;
    else if (exp === false && pred === false && item.fakeDiscount.pass) fdTn += 1;
    else if (exp === false) fdFp += 1;
  }

  const fakeDiscountMetrics = {
    totalApplicable: fakeCases.length,
    ...computeBinaryClassificationMetrics(fdTp, fdFp, fdFn, fdTn),
    baitPriceCaughtCount: baitCaughtCount,
    parrotedStrikethroughCount: parrotedCount,
  };

  // 3. Shopping-intent slot-level & per-field metrics.
  const intentCases = scoredCases.filter((c) => c.taskType === 'shopping_intent');
  const intentAllFieldsPass = intentCases.filter((c) => c.allFieldsMatch === true).length;
  let slotTp = 0;
  let slotFp = 0;
  let slotFn = 0;
  let slotTn = 0;
  let slotTotal = 0;
  let slotExactMatches = 0;
  const fieldCounts = {};
  for (const field of INTENT_FIELD_KEYS) {
    fieldCounts[field] = { tp: 0, fp: 0, fn: 0, tn: 0, total: 0, exactMatches: 0 };
  }

  let sibTotal = 0;
  let sibPassed = 0;
  let sibTp = 0;
  let sibFp = 0;
  let sibFn = 0;
  let sibTn = 0;

  for (const item of intentCases) {
    slotTp += item.slotCounts?.tp ?? 0;
    slotFp += item.slotCounts?.fp ?? 0;
    slotFn += item.slotCounts?.fn ?? 0;
    slotTn += item.slotCounts?.tn ?? 0;
    for (const field of INTENT_FIELD_KEYS) {
      const f = item.fields?.[field];
      if (!f) continue;
      slotTotal += 1;
      fieldCounts[field].total += 1;
      if (f.exactMatch) {
        slotExactMatches += 1;
        fieldCounts[field].exactMatches += 1;
      }
      if (f.slotCounts) {
        fieldCounts[field].tp += f.slotCounts.tp ?? 0;
        fieldCounts[field].fp += f.slotCounts.fp ?? 0;
        fieldCounts[field].fn += f.slotCounts.fn ?? 0;
        fieldCounts[field].tn += f.slotCounts.tn ?? 0;
      } else if (f.outcome === 'fp_fn') {
        fieldCounts[field].fp += 1;
        fieldCounts[field].fn += 1;
      } else if (f.outcome && fieldCounts[field][f.outcome] !== undefined) {
        fieldCounts[field][f.outcome] += 1;
      }
    }
    if (item.siblingGuard?.applicable) {
      sibTotal += item.siblingGuard.total;
      sibPassed += item.siblingGuard.passed;
      sibTp += item.siblingGuard.tp;
      sibFp += item.siblingGuard.fp;
      sibFn += item.siblingGuard.fn;
      sibTn += item.siblingGuard.tn;
    }
  }

  const byField = {};
  for (const field of INTENT_FIELD_KEYS) {
    const fc = fieldCounts[field];
    byField[field] = {
      ...computeBinaryClassificationMetrics(fc.tp, fc.fp, fc.fn, fc.tn),
      accuracyPct: roundPct(fc.exactMatches, fc.total),
      exactMatchRatePct: roundPct(fc.exactMatches, fc.total),
    };
  }

  // 4. Hygiene compliance across all scored cases.
  let hygienePassCount = 0;
  let tenPointViolations = 0;
  let dashViolations = 0;
  let starScaleViolations = 0;

  for (const item of scoredCases) {
    if (item.hygiene?.pass) hygienePassCount += 1;
    if (item.hygiene?.hasTenPointViolation) tenPointViolations += 1;
    if (item.hygiene?.hasDashViolation) dashViolations += 1;
    if (item.hygiene?.hasStarScaleViolation) starScaleViolations += 1;
  }

  // 5. Breakdowns by languageMode and taskType.
  const byLanguageMode = {};
  for (const lang of LANGUAGE_MODES) {
    const group = scoredCases.filter((c) => c.languageMode === lang);
    const passed = group.filter((c) => c.pass === true).length;
    byLanguageMode[lang] = {
      totalCases: group.length,
      passedCases: passed,
      passRatePct: roundPct(passed, group.length),
    };
  }

  const byTaskType = {};
  for (const task of VALID_TASK_TYPES) {
    const group = scoredCases.filter((c) => c.taskType === task);
    const passed = group.filter((c) => c.pass === true).length;
    byTaskType[task] = {
      totalCases: group.length,
      passedCases: passed,
      passRatePct: roundPct(passed, group.length),
    };
  }

  return {
    ...metadata,
    totalCases,
    exactPassCount,
    exactPassRatePct: roundPct(exactPassCount, totalCases),
    buyOrWait: {
      totalApplicable: verdictCases.length,
      correctCount: verdictCorrect,
      accuracyPct: roundPct(verdictCorrect, verdictCases.length),
      macroPrecisionPct,
      macroRecallPct,
      macroF1Pct,
      actionOnlyMacroF1Pct: actionMacroF1Pct,
      microPrecisionPct: microMetrics.precisionPct,
      microRecallPct: microMetrics.recallPct,
      microF1Pct: microMetrics.f1Pct,
      perClass: perClassMetrics,
      confusionMatrix,
    },
    fakeDiscount: fakeDiscountMetrics,
    shoppingIntent: {
      totalCases: intentCases.length,
      exactAllFieldsPassCount: intentAllFieldsPass,
      exactAllFieldsPassRatePct: roundPct(intentAllFieldsPass, intentCases.length),
      slotMetrics: {
        ...computeBinaryClassificationMetrics(slotTp, slotFp, slotFn, slotTn),
        accuracyPct: roundPct(slotExactMatches, slotTotal),
        exactMatchRatePct: roundPct(slotExactMatches, slotTotal),
      },
      byField,
      siblingGuard: {
        totalChecks: sibTotal,
        passedChecks: sibPassed,
        rejectedConflicts: sibTp,
        falseAccepts: sibFn,
        ...computeBinaryClassificationMetrics(sibTp, sibFp, sibFn, sibTn),
      },
    },
    hygiene: {
      totalChecked: totalCases,
      passedCount: hygienePassCount,
      passRatePct: roundPct(hygienePassCount, totalCases),
      tenPointViolations,
      dashViolations,
      starScaleViolations,
    },
    byLanguageMode,
    byTaskType,
  };
}

/**
 * Validates the structure, coverage, and Rate hygiene of a Wave 192 AI feature
 * benchmark dataset (`cases.ai-wave192.json`).
 */
export function validateAiFeatureDataset(dataset) {
  const errors = [];
  if (!dataset || !Array.isArray(dataset.cases) || dataset.cases.length === 0) {
    return { valid: false, errors: ['dataset.cases must be a non-empty array'], stats: null };
  }

  const seenIds = new Set();
  const verdictCounts = Object.fromEntries(BUY_OR_WAIT_VERDICTS.map((v) => [v, 0]));
  const langCounts = Object.fromEntries(LANGUAGE_MODES.map((l) => [l, 0]));
  const taskCounts = Object.fromEntries(VALID_TASK_TYPES.map((t) => [t, 0]));

  for (const [idx, c] of dataset.cases.entries()) {
    const label = c?.id ? String(c.id) : `index-${idx}`;
    if (typeof c?.id !== 'string' || !c.id.trim()) {
      errors.push(`case at index ${idx} is missing a non-empty string id`);
    } else if (seenIds.has(c.id)) {
      errors.push(`duplicate case id: ${c.id}`);
    } else {
      seenIds.add(c.id);
    }

    if (!TASK_TYPE_SET.has(c?.taskType)) {
      errors.push(`${label}: invalid taskType "${String(c?.taskType)}"`);
    } else {
      taskCounts[c.taskType] += 1;
    }

    if (!LANGUAGE_MODE_SET.has(c?.languageMode)) {
      errors.push(`${label}: invalid languageMode "${String(c?.languageMode)}"`);
    } else {
      langCounts[c.languageMode] += 1;
    }

    if (typeof c?.query !== 'string' || !c.query.trim()) {
      errors.push(`${label}: query must be a non-empty string`);
    } else {
      const qHygiene = checkHygieneCompliance(c.query);
      if (!qHygiene.pass) {
        errors.push(`${label}: query hygiene failed (${qHygiene.violations.map((v) => v.rule).join(', ')})`);
      }
    }

    if (typeof c?.notes === 'string') {
      const nHygiene = checkHygieneCompliance(c.notes);
      if (!nHygiene.pass) {
        errors.push(`${label}: notes hygiene failed (${nHygiene.violations.map((v) => v.rule).join(', ')})`);
      }
    }

    if (c?.referenceOutput?.responseText) {
      const rHygiene = checkHygieneCompliance(c.referenceOutput.responseText);
      if (!rHygiene.pass) {
        errors.push(
          `${label}: referenceOutput.responseText hygiene failed (${rHygiene.violations.map((v) => v.rule).join(', ')})`
        );
      }
    }

    if (c?.taskType === 'shopping_intent') {
      const criteria = c?.expectedCriteria;
      if (!criteria || typeof criteria !== 'object') {
        errors.push(`${label}: shopping_intent requires expectedCriteria object`);
      } else if (
        criteria.minStars5 !== null &&
        criteria.minStars5 !== undefined &&
        (typeof criteria.minStars5 !== 'number' ||
          criteria.minStars5 < 0 ||
          criteria.minStars5 > MAX_RATING_STARS)
      ) {
        errors.push(`${label}: minStars5 must be within [0, 5]`);
      }
    }

    if (c?.taskType === 'buy_or_wait') {
      if (!VERDICT_SET.has(c?.expectedVerdict)) {
        errors.push(`${label}: invalid expectedVerdict "${String(c?.expectedVerdict)}"`);
      } else {
        verdictCounts[c.expectedVerdict] += 1;
      }
    }

    if (c?.taskType === 'fake_discount') {
      if (typeof c?.expectedFakeDiscount !== 'boolean') {
        errors.push(`${label}: fake_discount requires boolean expectedFakeDiscount`);
      }
      if (c?.expectedVerdict && !VERDICT_SET.has(c.expectedVerdict)) {
        errors.push(`${label}: invalid expectedVerdict "${String(c.expectedVerdict)}"`);
      } else if (c?.expectedVerdict) {
        verdictCounts[c.expectedVerdict] += 1;
      }
    }

    // Sanity check tokenized keyword presence if queryTokens asserted.
    if (Array.isArray(c?.mustContainFoldedTokens)) {
      const tokens = tokenizeProductText(normalizeProductText(c.query ?? ''));
      for (const tok of c.mustContainFoldedTokens) {
        if (!containsTokenSequence(tokens, tok)) {
          errors.push(`${label}: query missing folded token "${tok}"`);
        }
      }
    }
  }

  for (const verdict of BUY_OR_WAIT_VERDICTS) {
    if (verdictCounts[verdict] < 1) {
      errors.push(`dataset must cover BuyOrWaitVerdict class "${verdict}"`);
    }
  }
  for (const lang of LANGUAGE_MODES) {
    if (langCounts[lang] < 1) {
      errors.push(`dataset must cover languageMode "${lang}"`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    stats: {
      totalCases: dataset.cases.length,
      taskCounts,
      verdictCounts,
      langCounts,
    },
  };
}

function parseCliArgs(argv) {
  const args = {
    casesPath: path.join(path.dirname(fileURLToPath(import.meta.url)), 'cases.ai-wave192.json'),
    predictionsPath: null,
    outPath: null,
    validateOnly: false,
    selfCheck: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--cases' && argv[i + 1]) {
      args.casesPath = argv[++i];
    } else if (flag === '--predictions' && argv[i + 1]) {
      args.predictionsPath = argv[++i];
    } else if (flag === '--out' && argv[i + 1]) {
      args.outPath = argv[++i];
    } else if (flag === '--validate-only') {
      args.validateOnly = true;
    } else if (flag === '--self-check') {
      args.selfCheck = true;
    } else {
      throw new Error(`Unknown CLI argument: ${flag}`);
    }
  }
  return args;
}

function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  const dataset = JSON.parse(fs.readFileSync(args.casesPath, 'utf8'));
  const validation = validateAiFeatureDataset(dataset);
  if (!validation.valid) {
    console.error('Dataset validation failed:\n' + validation.errors.map((e) => `- ${e}`).join('\n'));
    process.exit(1);
  }

  let payload;
  if (args.validateOnly || (!args.predictionsPath && !args.selfCheck)) {
    payload = {
      mode: 'validate_only',
      scoresPopulated: false,
      datasetId: dataset.datasetId ?? null,
      validation,
    };
  } else if (args.selfCheck) {
    const scored = dataset.cases.map((c) => scoreAiFeatureCase(c, c.referenceOutput));
    payload = aggregateAiFeatureResults(scored, {
      mode: 'reference_self_check',
      scoresPopulated: false,
      datasetId: dataset.datasetId ?? null,
    });
  } else {
    const rawPreds = JSON.parse(fs.readFileSync(args.predictionsPath, 'utf8'));
    const list = Array.isArray(rawPreds) ? rawPreds : rawPreds?.predictions;
    if (!Array.isArray(list)) {
      throw new Error('predictions file must contain an array or { predictions: [...] }');
    }
    const byId = new Map(list.map((p) => [p.caseId ?? p.id, p]));
    const scored = dataset.cases.map((c) => {
      const pred = byId.get(c.id);
      if (!pred) {
        throw new Error(`Missing prediction entry for caseId "${c.id}"`);
      }
      return scoreAiFeatureCase(c, pred);
    });
    payload = aggregateAiFeatureResults(scored, {
      mode: 'external_predictions',
      scoresPopulated: true,
      datasetId: dataset.datasetId ?? null,
    });
  }

  const json = `${JSON.stringify(payload, null, 2)}\n`;
  if (args.outPath) {
    fs.writeFileSync(args.outPath, json, 'utf8');
  } else {
    process.stdout.write(json);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  runCli();
}
