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

const CANONICAL_RATE_HOST = 'rate.vn';
const ISO_8601_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MARKDOWN_LINK_RE = /\[(?:\\.|[^\]\\])*\]\(([^)\s]+)\)/g;
const URL_TOKEN_RE = /https?:\/\/[^\s"'<>)\]`]+/gi;
const DIGEST_EXPERT_RATING_CELL_RE = /^★\s*(\d+(?:[.,]\d+)?)$/;
const DIGEST_TABLE_SEPARATOR_RE = /^:?-{2,}:?$/;
const DIGEST_EXPERT_HEADER_RE = /^(?:expert rating|chuyên gia)$/i;
const UNICODE_DASH_TEST_RE = /[\u2013\u2014]/;
const HTML_DASH_ENTITY_TEST_RE = /&(?:m|n)dash;/i;
export const EMAIL_PII_RE = /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/;
export const VN_PHONE_PII_RE =
  /(?<![\da-fA-F])(?<!0[xX])(?<!\d{4}-(?=\d{2}-\d{2}(?!\d)))(?<!\d{4}-\d{2}-(?=\d{2}(?!\d)))(?!84\.\d{3}\.000(?!(?:[\s.-]{0,3}\d){3}(?![a-zA-Z\d%]|[,.]\d{3}(?!\d)|\s*%|\s+(?:GB|TB|MB|KB|Hz|kHz|MHz|GHz|mAh|Wh|W|mm|cm|kg|g|inch|inches|reviews?|ratings?|items?|offers?|stores?|units?|products?|deals?|comments?|votes?|sold|days?|months?|years?|ngày|tháng|năm|đánh giá|lượt|sản phẩm|cửa hàng|ưu đãi|đã bán|VND|VNĐ|đ|₫)(?:$|[\s.,;:!?()\[\]/-]))))(?:(?:\(\+?84\)|\+?84)(?:[\s.-]{0,3}(?:\(0\)|0))?[\s.-]{0,3}[35789](?:[\s.-]{0,3}\d){8}|\(0[35789]\d\)[\s.-]{0,3}\d(?:[\s.-]{0,3}\d){6}|\(0[35789]\d{2}\)[\s.-]{0,3}\d(?:[\s.-]{0,3}\d){5}|0[35789](?:[\s.-]{0,3}\d){8})(?![\da-fA-F])/i;
export const IMEI_LABEL_PII_RE =
  /(?<![a-zA-Z0-9])imei(?:sv)?(?:[\s_-]?(?:number|num|no|id|code|value|val))?(?![a-zA-Z0-9])[\s:="'\\_-]*\d{15,16}(?![a-zA-Z0-9])/i;
export const IMEI_BARE_PII_RE = /(?<![a-fA-F0-9xX])\d{15,16}(?![a-fA-F0-9])/;
const CCCD_GROUPED_CURRENCY_AMOUNT_SRC =
  '[1-9]\\d{0,2}(?:(?:\\.\\d{3})*\\.|(?: \\d{3})* )000';
const CCCD_DONG_LOWER_SRC =
  'đ(?:ồ|o(?:\\u0302\\u0300|\\u0300\\u0302)|ô\\u0300)ng';
const CCCD_DONG_ANY_CASE_SRC =
  '[đĐ](?:[ồỒ]|[\\u00f4\\u00d4]\\u0300|[oO](?:\\u0302\\u0300|\\u0300\\u0302))[nN][gG]';
const CCCD_DANG_LOWER_SRC = 'đ(?:ă|a\\u0306)ng';
const CCCD_VAN_LOWER_SRC = 'v(?:ă|a\\u0306)n';
const CCCD_PHONG_LOWER_SRC = 'ph(?:ò|o\\u0300)ng';
const CCCD_PHAM_LOWER_SRC =
  'ph(?:ẩ|a(?:\\u0302\\u0309|\\u0309\\u0302)|â\\u0309)m';
const CCCD_DONG_EXCLUDED_TAIL_SRC =
  '[\\p{L}\\p{N}]|[ \\t]+(?:' +
  '[nN][aA][iI]|' +
  '[tT][hH](?:[áÁ]|[aA]\\u0301)[pP]|' +
  '[hH](?:[ớỚ]|[\\u01a1\\u01a0]\\u0301|[oO](?:\\u031b\\u0301|\\u0301\\u031b))[iI]|' +
  '[xX][oO](?:[àÀ]|[aA]\\u0300)[iI]|' +
  '[vV](?:[ăĂ]|[aA]\\u0306)[nN]|' +
  '[đĐ](?:[ăĂ]|[aA]\\u0306)[nN][gG](?![ \\t]+[kK](?:[ýÝíÍ]|[yYiI]\\u0301)(?![\\p{L}\\p{N}]))|' +
  '[pP][hH](?:[úÚ]|[uU]\\u0301)|' +
  '[tT](?:[âÂ]|[aA]\\u0302)[mM]|' +
  '[xX][uU](?:[âÂ]|[aA]\\u0302)[nN]' +
  ')(?![\\p{L}\\p{N}])';
// Case-sensitive (/u without /i, compatible with Node 22) so lowercase
// "đồng đăng tin" / "đồng văn phòng phẩm" exemptions never exempt capitalized
// place names like "Đồng Đăng" or "Đồng Văn".
export const CCCD_PII_RE = new RegExp(
  '(?<![\\p{L}\\p{N}\\p{M}])' +
    '(?:[cC][cC][cC][dD]|[cC][mM][nN][dD])' +
    '(?:[\\s_-]?(?:[nN][uU][mM][bB][eE][rR]|[nN][uU][mM]|[nN][oO]|[sS](?:[ốỐ]|[\\u00f4\\u00d4]\\u0301|[oO](?:\\u0302\\u0301|\\u0301\\u0302)?)|[iI][dD]|[cC][oO][dD][eE]|[vV][aA][lL][uU][eE]|[vV][aA][lL]))?' +
    '(?![\\p{L}\\p{N}\\p{M}])[\\s:="\'' +
    '\\\\_.(-]*' +
    '(?!' +
    '(?:19|20)\\d{2}[.-](?:0[1-9]|1[0-2])[.-](?:0[1-9]|[12]\\d|3[01])(?!\\d)|' +
    '(?:0[1-9]|[12]\\d|3[01])[.-](?:0[1-9]|1[0-2])[.-](?:19|20)\\d{2}(?!\\d)|' +
    `[1-9]\\d{0,2}(?:[ .]?\\d{3})*[ .]?000[ \\t]*(?:[vV][nN][dDđĐ]|${CCCD_DONG_ANY_CASE_SRC}(?!${CCCD_DONG_EXCLUDED_TAIL_SRC})|(?<=\\d)[đĐ]|[đĐ](?!\\/[cC](?!\\p{L})|\\.?[ \\t]*[\\p{L}\\d])|₫)(?![\\p{L}\\p{N}])|` +
    `${CCCD_GROUPED_CURRENCY_AMOUNT_SRC}[ \\t]*${CCCD_DONG_LOWER_SRC}[ \\t]+(?:${CCCD_DANG_LOWER_SRC}[ \\t]+tin|${CCCD_VAN_LOWER_SRC}[ \\t]+${CCCD_PHONG_LOWER_SRC}[ \\t]+${CCCD_PHAM_LOWER_SRC})(?![\\p{L}\\p{N}])` +
    ')' +
    '(?:\\d{12}(?![a-zA-Z\\p{N}])|\\d{9}(?![a-zA-Z\\p{N}]|[.-]\\d{1,3}(?!\\d))|\\d{9,11}(?![a-zA-Z\\p{N}]|[.-]\\d)|\\d(?:[\\s.-]?\\d){8,10}(?=[ \\t]+(?:(?:(?:\\(\\+?84\\)|\\+?84)(?:[\\s.-]{0,3}(?:\\(0\\)|0))?[\\s.-]{0,3}|0)[35789](?:[\\s.-]?\\d){8}(?!\\d)|\\d{9,16}(?![a-zA-Z\\p{N}])|(?:19|20)\\d{2}[\\/.-]\\d{1,2}[\\/.-]\\d{1,2}(?!\\d)|\\d{1,2}[\\/.-]\\d{1,2}[\\/.-]\\d{2,4}(?!\\d)|(?:19|20)\\d{2}(?![a-zA-Z\\p{N}]|[\\/.-]\\d)|\\d{4,}[ \\t]+\\p{L})|[.-](?:(?:(?:\\(\\+?84\\)|\\+?84)(?:[\\s.-]{0,3}(?:\\(0\\)|0))?[\\s.-]{0,3}|0)[35789](?:[\\s.-]?\\d){8}(?!\\d)|\\d{9,16}(?![a-zA-Z\\p{N}])|(?:19|20)\\d{2}[\\/.-]\\d{1,2}[\\/.-]\\d{1,2}(?!\\d)|\\d{1,2}[\\/.-]\\d{1,2}[\\/.-]\\d{2,4}(?!\\d)|(?<!\\d{9}[.-](?:0?[1-9]|1[0-2])[.-])(?:19|20)\\d{2}(?![a-zA-Z\\p{N}]|[\\/.-]\\d)))|\\d{3}(?:[ \\t]\\d{3}){3}(?![a-zA-Z\\p{N}])|\\d(?:[\\s.-]?\\d){11}(?![a-zA-Z\\p{N}]|[.-](?!(?:19|20)\\d{2}(?![a-zA-Z\\p{N}]|[\\/.-]\\d))\\d)|\\d(?:[\\s.-]?\\d){8,10}(?![a-zA-Z\\p{N}]|[.-]\\d|[ \\t](?!\\d{9,16}(?![a-zA-Z\\p{N}])|(?:0|84[\\s.-]?)[35789](?:[\\s.-]?\\d){8}(?!\\d)|(?:19|20)\\d{2}[\\/.-]|\\d{1,2}[\\/.-]\\d{1,2}[\\/.-]\\d{2,4}(?!\\d)|(?:19|20)\\d{2}(?![a-zA-Z\\p{N}]|[\\/.-]\\d)|\\d{1,2}:\\d{2}(?!\\d)|\\d+[ \\t]+\\p{L})\\d)|\\d{9,11}(?![a-zA-Z\\p{N}]))',
  'u'
);
export const JWT_PII_RE =
  /\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/;
const FORMAT_CHAR_RE = /\p{Cf}/u;
const NON_PRODUCT_TOP_PATHS = new Set([
  'deals',
  'compare',
  'versus',
  'merchants',
  'businesses',
  'chains',
  'reviewers',
  'categories',
  'methodology',
  'origin',
  'api',
  'llms.txt',
  'vi',
  'en',
]);
const VALID_COMBO_AUDIT_SCOPES = new Set([
  'merchant_wide',
  'cart_only_unverified',
]);
const VALID_ORIGIN_STATUSES = new Set(['resolved', 'unknown', 'conflicted']);
const VALID_COMBO_FRESHNESS_SOURCES = new Set([
  'offer_verification',
  'product_updated_at',
  'cache_snapshot',
]);

function isCanonicalRateUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port !== '' && parsed.port !== '443') return false;
  return parsed.hostname.toLowerCase() === CANONICAL_RATE_HOST;
}

function hasCanonicalRateUrlInText(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  for (const match of text.matchAll(URL_TOKEN_RE)) {
    let candidate = match[0];
    while (
      candidate.length > 0 &&
      '.,;:!?'.includes(candidate[candidate.length - 1])
    ) {
      candidate = candidate.slice(0, -1);
    }
    if (isCanonicalRateUrl(candidate)) return true;
  }
  return false;
}

function splitMarkdownTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  const inner = trimmed.slice(1, -1);
  const cells = [];
  let current = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (
      ch === '\\' &&
      i + 1 < inner.length &&
      (inner[i + 1] === '|' || inner[i + 1] === '\\')
    ) {
      current += inner[i + 1];
      i += 1;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isValidIsoTimestampWithTz(rawIso) {
  if (typeof rawIso !== 'string') return false;
  const trimmed = rawIso.trim();
  const match = ISO_8601_TZ_RE.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

export function checkFreshnessTimestamp(rawIso, options = {}) {
  if (!isValidIsoTimestampWithTz(rawIso)) {
    return { valid: false, reason: 'missing_or_invalid_iso_timestamp', ageHours: null };
  }
  const hasMaxOpt =
    options.maxFreshnessHours !== undefined &&
    options.maxFreshnessHours !== null;
  const hasEvalOpt =
    options.evaluatedAt !== undefined && options.evaluatedAt !== null;
  if (!hasMaxOpt && !hasEvalOpt) {
    return { valid: true, reason: 'ok', ageHours: null };
  }
  if (hasMaxOpt) {
    if (
      typeof options.maxFreshnessHours !== 'number' ||
      !Number.isFinite(options.maxFreshnessHours) ||
      options.maxFreshnessHours <= 0
    ) {
      return { valid: false, reason: 'invalid_max_freshness_hours', ageHours: null };
    }
  }
  if (hasEvalOpt && !isValidIsoTimestampWithTz(options.evaluatedAt)) {
    return { valid: false, reason: 'invalid_evaluated_at', ageHours: null };
  }
  if (hasMaxOpt && hasEvalOpt) {
    const tsMs = Date.parse(rawIso.trim());
    const evalMs = Date.parse(options.evaluatedAt.trim());
    const ageHours = Math.round(((evalMs - tsMs) / 3_600_000) * 100) / 100;
    if (ageHours < -0.0834) {
      return { valid: false, reason: 'future_timestamp_skew', ageHours };
    }
    if (ageHours > options.maxFreshnessHours) {
      return { valid: false, reason: 'stale_timestamp', ageHours };
    }
    return { valid: true, reason: 'ok', ageHours };
  }
  return { valid: true, reason: 'ok', ageHours: null };
}

const RAW_THIRD_PARTY_HYGIENE_EXEMPT_KEYS = new Set([
  'offer_title',
  'merchant_name',
]);

export function isStandaloneUrlString(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (FORMAT_CHAR_RE.test(trimmed)) return false;
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function collectStructuredStrings(root, { excludeThirdPartyDisplay = false } = {}) {
  const displayStrings = [];
  const urlStrings = [];
  const visited = new WeakSet();

  const walk = (node, depth, skipHygiene) => {
    if (depth > 12 || node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (skipHygiene) return;
      if (isStandaloneUrlString(node)) {
        urlStrings.push(node);
      } else {
        displayStrings.push(node);
      }
      return;
    }
    if (typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1, skipHygiene);
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      const nextSkip =
        skipHygiene ||
        (excludeThirdPartyDisplay && RAW_THIRD_PARTY_HYGIENE_EXEMPT_KEYS.has(key));
      walk(node[key], depth + 1, nextSkip);
    }
  };

  walk(root, 0, false);
  return { displayStrings, urlStrings };
}

function detectPiiInStrings(displayStrings, urlStrings = []) {
  const findings = [];
  const scan = (str, allowBareNumeric) => {
    if (typeof str !== 'string' || !str) return;
    const cleaned = str.replace(/\p{Cf}+/gu, '');
    const collapsed = cleaned
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (EMAIL_PII_RE.test(cleaned)) findings.push('email_detected');
    if (IMEI_LABEL_PII_RE.test(cleaned)) findings.push('imei_detected');
    if (CCCD_PII_RE.test(cleaned) || CCCD_PII_RE.test(collapsed)) {
      findings.push('national_id_detected');
    }
    if (JWT_PII_RE.test(cleaned)) findings.push('jwt_token_detected');
    if (allowBareNumeric) {
      if (VN_PHONE_PII_RE.test(collapsed)) findings.push('phone_detected');
      if (IMEI_BARE_PII_RE.test(collapsed)) findings.push('imei_digits_detected');
    }
  };

  for (const s of displayStrings) scan(s, true);
  for (const u of urlStrings) scan(u, false);

  const unique = [...new Set(findings)];
  return {
    piiFree: unique.length === 0,
    findings: unique,
  };
}

/**
 * Checks structured MCP tool payloads for Rate hygiene (excluding raw
 * third-party retailer fields like `offer_title` / `merchant_name` from dash
 * and `/10` checks) while scanning all fields for PII leakage.
 */
export function checkStructuredHygiene(response) {
  const hygieneStrings = collectStructuredStrings(response, {
    excludeThirdPartyDisplay: true,
  });
  const allStrings = collectStructuredStrings(response, {
    excludeThirdPartyDisplay: false,
  });
  // Evaluate each string independently so regexes like STAR_SUFFIX_VALUE_RE
  // never match across adjacent JSON fields (e.g. "Samsung Galaxy S25" + "★ 4.5/5").
  const violations = [];
  let checkedCharCount = 0;
  let hasTenPointViolation = false;
  let hasDashViolation = false;
  let hasStarScaleViolation = false;
  for (const entry of hygieneStrings.displayStrings) {
    const res = checkHygieneCompliance(entry);
    checkedCharCount += res.checkedCharCount;
    if (!res.pass) {
      hasTenPointViolation = hasTenPointViolation || res.hasTenPointViolation;
      hasDashViolation = hasDashViolation || res.hasDashViolation;
      hasStarScaleViolation = hasStarScaleViolation || res.hasStarScaleViolation;
      for (const v of res.violations) {
        if (violations.length >= 50) break;
        violations.push(v);
      }
    }
  }
  for (const u of hygieneStrings.urlStrings) {
    if (UNICODE_DASH_TEST_RE.test(u) || HTML_DASH_ENTITY_TEST_RE.test(u)) {
      hasDashViolation = true;
      if (violations.length < 50) {
        violations.push({ rule: 'unicode_em_or_en_dash', match: 'url' });
      }
    }
  }
  const pass = violations.length === 0;
  const hygiene = {
    pass,
    score: pass ? 1 : 0,
    checkedCharCount,
    hasTenPointViolation,
    hasDashViolation,
    hasStarScaleViolation,
    violations,
  };
  const pii = detectPiiInStrings(allStrings.displayStrings, allStrings.urlStrings);
  return { hygiene, pii };
}

function extractCanonicalProductCategoryFromUrl(urlStr) {
  if (!isCanonicalRateUrl(urlStr)) return null;
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  let offset = 0;
  if (parts[0] === 'vi' || parts[0] === 'en') {
    if (parts.length < 3) return null;
    offset = 1;
  }
  const first = parts[offset].toLowerCase();
  if (NON_PRODUCT_TOP_PATHS.has(first)) return null;
  return first;
}

/**
 * Deterministically scores a `get_genuine_deals` MCP structuredContent response.
 * Enforces canonical rate.vn citations, freshness metadata, bounded deal count,
 * category consistency (no cross-category leakage), fake-sale exclusion, PII-free
 * payloads, and strict Rate hygiene (zero /10, 5-star scale, zero em/en-dashes).
 */
export function scoreGenuineDealsResponse(response, options = {}) {
  const maxLimit =
    typeof options.maxLimit === 'number' && options.maxLimit > 0
      ? options.maxLimit
      : 10;
  const expectedCategory =
    typeof options.expectedCategory === 'string' &&
    options.expectedCategory.trim() &&
    options.expectedCategory.trim().toLowerCase() !== 'all'
      ? options.expectedCategory.trim().toLowerCase()
      : null;
  const requireDeals = options.requireDeals === true;

  const errors = [];
  if (!response || typeof response !== 'object') {
    return {
      pass: false,
      score: 0,
      tool: 'get_genuine_deals',
      dealCount: 0,
      citationsValid: false,
      freshnessValid: false,
      categoryConsistent: false,
      piiFree: true,
      hygiene: checkHygieneCompliance(''),
      errors: ['response_must_be_object'],
    };
  }

  if (response.ok !== true) errors.push('ok_must_be_true');
  if (response.tool !== 'get_genuine_deals') errors.push('unexpected_tool_name');

  let citationsValid = isCanonicalRateUrl(response.canonical_citation_url);
  if (!citationsValid) errors.push('missing_or_foreign_canonical_citation_url');

  const topFreshness = checkFreshnessTimestamp(response.observed_at, options);
  let freshnessValid = topFreshness.valid;
  if (!topFreshness.valid) errors.push(`observed_at_${topFreshness.reason}`);

  const deals = Array.isArray(response.deals) ? response.deals : null;
  if (!deals) {
    errors.push('deals_must_be_array');
  }

  const dealList = deals ?? [];
  if (dealList.length > maxLimit) {
    errors.push(`deal_count_exceeds_limit_${maxLimit}`);
  }
  if (requireDeals && dealList.length === 0) {
    errors.push('expected_at_least_one_deal');
  }
  if (
    typeof response.returned_count === 'number' &&
    response.returned_count !== dealList.length
  ) {
    errors.push('returned_count_mismatch');
  }

  if (dealList.length > 0) {
    const priceObsCheck = checkFreshnessTimestamp(
      response.price_observed_at,
      options
    );
    if (!priceObsCheck.valid) {
      freshnessValid = false;
      errors.push(`price_observed_at_${priceObsCheck.reason}`);
    }
  }

  let categoryConsistent = true;
  for (let i = 0; i < dealList.length; i += 1) {
    const deal = dealList[i];
    if (!deal || typeof deal !== 'object') {
      errors.push(`deal_${i}_invalid_object`);
      continue;
    }
    if (!isCanonicalRateUrl(deal.canonical_citation_url)) {
      citationsValid = false;
      errors.push(`deal_${i}_missing_or_foreign_citation_url`);
    }
    const dealFresh = checkFreshnessTimestamp(
      deal.price_observed_at ?? deal.observed_at,
      options
    );
    if (!dealFresh.valid) {
      freshnessValid = false;
      errors.push(`deal_${i}_missing_or_invalid_freshness`);
    }
    if (deal.verdict === 'inflated_fake_sale') {
      errors.push(`deal_${i}_leaked_inflated_fake_sale`);
    }
    if (
      typeof deal.price_current_vnd !== 'number' ||
      !Number.isFinite(deal.price_current_vnd) ||
      deal.price_current_vnd <= 0
    ) {
      errors.push(`deal_${i}_invalid_price_current_vnd`);
    }
    if (expectedCategory) {
      const cat = String(deal.category ?? deal.category_slug ?? '')
        .trim()
        .toLowerCase();
      if (cat && cat !== expectedCategory) {
        categoryConsistent = false;
        errors.push(`deal_${i}_category_leakage`);
      }
      const urlCat = extractCanonicalProductCategoryFromUrl(
        deal.canonical_citation_url
      );
      if (urlCat && urlCat !== expectedCategory) {
        categoryConsistent = false;
        errors.push(`deal_${i}_url_category_leakage`);
      }
    }
  }

  const { hygiene, pii } = checkStructuredHygiene(response);
  if (!hygiene.pass) {
    errors.push(
      `hygiene_violation:${hygiene.violations.map((v) => v.rule).join(',')}`
    );
  }
  if (!pii.piiFree) {
    errors.push(`pii_detected:${pii.findings.join(',')}`);
  }

  const pass = errors.length === 0;
  return {
    pass,
    score: pass ? 1 : 0,
    tool: 'get_genuine_deals',
    dealCount: dealList.length,
    citationsValid,
    freshnessValid,
    categoryConsistent,
    piiFree: pii.piiFree,
    hygiene,
    errors,
  };
}

/**
 * Deterministically scores an `optimize_combo_cart` MCP structuredContent
 * response. Enforces canonical rate.vn citations, freshness metadata, bounded
 * plan counts (single-store <= 1, multi-store <= maxStores), valid badge audit
 * scopes, PII-free payloads, and strict Rate hygiene.
 */
export function scoreComboCartResponse(response, options = {}) {
  const minItems =
    typeof options.minItems === 'number' && options.minItems >= 1
      ? options.minItems
      : 2;
  const maxItems =
    typeof options.maxItems === 'number' && options.maxItems >= minItems
      ? options.maxItems
      : 5;
  const maxStores =
    typeof options.maxStores === 'number' && options.maxStores >= 1
      ? options.maxStores
      : 5;
  const requirePlans = options.requirePlans === true;

  const errors = [];
  if (!response || typeof response !== 'object') {
    return {
      pass: false,
      score: 0,
      tool: 'optimize_combo_cart',
      itemCount: 0,
      hasSingleStorePlan: false,
      hasMultiStorePlan: false,
      citationsValid: false,
      freshnessValid: false,
      piiFree: true,
      hygiene: checkHygieneCompliance(''),
      errors: ['response_must_be_object'],
    };
  }

  if (response.ok !== true) errors.push('ok_must_be_true');
  if (response.tool !== 'optimize_combo_cart') errors.push('unexpected_tool_name');

  let citationsValid = isCanonicalRateUrl(response.canonical_citation_url);
  if (!citationsValid) errors.push('missing_or_foreign_canonical_citation_url');

  const topFresh = checkFreshnessTimestamp(response.observed_at, options);
  let freshnessValid = topFresh.valid;
  if (!topFresh.valid) errors.push(`observed_at_${topFresh.reason}`);

  if (!VALID_COMBO_FRESHNESS_SOURCES.has(response.freshness_source)) {
    freshnessValid = false;
    errors.push('missing_or_invalid_freshness_source');
  }

  const items = Array.isArray(response.items) ? response.items : null;
  if (!items) errors.push('items_must_be_array');
  const itemList = items ?? [];
  if (
    (requirePlans || itemList.length > 0) &&
    (itemList.length < minItems || itemList.length > maxItems)
  ) {
    errors.push(`item_count_out_of_bounds_${minItems}_${maxItems}`);
  }

  for (let i = 0; i < itemList.length; i += 1) {
    const item = itemList[i];
    if (!item || typeof item !== 'object') {
      errors.push(`item_${i}_invalid_object`);
      continue;
    }
    if (!isCanonicalRateUrl(item.canonical_citation_url)) {
      citationsValid = false;
      errors.push(`item_${i}_missing_or_foreign_citation_url`);
    }
    const itemObs = checkFreshnessTimestamp(item.observed_at);
    if (!itemObs.valid) {
      freshnessValid = false;
      errors.push(`item_${i}_missing_or_invalid_observed_at`);
    }
    const itemHasOffers =
      item.found !== false &&
      (item.offer_count === undefined || item.offer_count > 0);
    if (itemHasOffers) {
      const itemPriceTs =
        item.price_observed_at === undefined
          ? item.observed_at
          : item.price_observed_at;
      const itemPriceFresh = checkFreshnessTimestamp(itemPriceTs, options);
      if (!itemPriceFresh.valid) {
        freshnessValid = false;
        errors.push(`item_${i}_price_observed_at_${itemPriceFresh.reason}`);
      }
    }
  }

  const expectedItemSlugs = new Set(
    itemList
      .map((item) =>
        String(
          item?.requested_slug ?? item?.resolved_slug ?? item?.item_slug ?? ''
        )
          .trim()
          .toLowerCase()
      )
      .filter(Boolean)
  );
  if (Array.isArray(options.expectedItems) && options.expectedItems.length > 0) {
    const requestedSet = new Set(
      options.expectedItems
        .map((s) => String(s ?? '').trim().toLowerCase())
        .filter(Boolean)
    );
    const matchesExpected =
      requestedSet.size === expectedItemSlugs.size &&
      [...requestedSet].every((s) => expectedItemSlugs.has(s));
    if (!matchesExpected) {
      errors.push('requested_items_mismatch');
    }
  }
  const missingSlugs = Array.isArray(response.missing_slugs)
    ? response.missing_slugs
    : [];
  const uncoveredSlugs = Array.isArray(response.uncovered_slugs)
    ? response.uncovered_slugs
    : [];

  const checkPlan = (plan, label, allowedStores) => {
    if (plan === null || plan === undefined) return false;
    if (typeof plan !== 'object') {
      errors.push(`${label}_must_be_object`);
      return false;
    }
    if (missingSlugs.length > 0) {
      errors.push(`${label}_coexists_with_missing_slugs`);
    }
    if (uncoveredSlugs.length > 0) {
      errors.push(`${label}_coexists_with_uncovered_slugs`);
    }
    if (
      !Number.isInteger(plan.distinct_store_count) ||
      plan.distinct_store_count < 1 ||
      plan.distinct_store_count > allowedStores
    ) {
      errors.push(`${label}_invalid_distinct_store_count`);
    }
    if (!Number.isFinite(plan.total_vnd) || plan.total_vnd < 0) {
      errors.push(`${label}_invalid_total_vnd`);
    }
    const allocs = Array.isArray(plan.allocations) ? plan.allocations : null;
    if (!allocs || allocs.length === 0) {
      errors.push(`${label}_missing_allocations`);
      return true;
    }
    const allocatedSlugs = new Set();
    for (let i = 0; i < allocs.length; i += 1) {
      const alloc = allocs[i];
      const allocSlug = String(alloc?.item_slug ?? '').trim().toLowerCase();
      if (allocSlug) allocatedSlugs.add(allocSlug);
      if (!isCanonicalRateUrl(alloc?.canonical_citation_url)) {
        citationsValid = false;
        errors.push(`${label}_alloc_${i}_missing_or_foreign_citation_url`);
      }
      const allocFresh = checkFreshnessTimestamp(
        alloc?.price_observed_at ?? alloc?.observed_at,
        options
      );
      if (!allocFresh.valid) {
        freshnessValid = false;
        errors.push(`${label}_alloc_${i}_missing_or_invalid_freshness`);
      }
    }
    for (const reqSlug of expectedItemSlugs) {
      if (!allocatedSlugs.has(reqSlug)) {
        errors.push(`${label}_missing_item_allocation`);
      }
    }
    return true;
  };

  const hasSingleStorePlan = checkPlan(
    response.single_store_best,
    'single_store_best',
    1
  );
  const hasMultiStorePlan = checkPlan(
    response.multi_store_optimal,
    'multi_store_optimal',
    maxStores
  );

  if (requirePlans && !hasSingleStorePlan && !hasMultiStorePlan) {
    errors.push('missing_combo_plan');
  }
  if (
    (hasSingleStorePlan || hasMultiStorePlan) &&
    response.freshness_source === 'offer_verification' &&
    !checkFreshnessTimestamp(response.price_observed_at, options).valid
  ) {
    freshnessValid = false;
    errors.push('missing_or_invalid_price_observed_at');
  }

  if (Array.isArray(response.merchant_badges)) {
    for (let i = 0; i < response.merchant_badges.length; i += 1) {
      const badge = response.merchant_badges[i];
      if (!badge || typeof badge !== 'object') continue;
      if (
        badge.canonical_citation_url !== undefined &&
        badge.canonical_citation_url !== null &&
        !isCanonicalRateUrl(badge.canonical_citation_url)
      ) {
        citationsValid = false;
        errors.push(`badge_${i}_foreign_citation_url`);
      }
      if (
        badge.audit_scope !== undefined &&
        badge.audit_scope !== null &&
        !VALID_COMBO_AUDIT_SCOPES.has(badge.audit_scope)
      ) {
        errors.push(`badge_${i}_invalid_audit_scope`);
      }
      if (
        badge.verified_safe === true &&
        badge.audit_scope !== 'merchant_wide'
      ) {
        errors.push(`badge_${i}_verified_safe_requires_merchant_wide_scope`);
      }
    }
  }

  const { hygiene, pii } = checkStructuredHygiene(response);
  if (!hygiene.pass) {
    errors.push(
      `hygiene_violation:${hygiene.violations.map((v) => v.rule).join(',')}`
    );
  }
  if (!pii.piiFree) {
    errors.push(`pii_detected:${pii.findings.join(',')}`);
  }

  const pass = errors.length === 0;
  return {
    pass,
    score: pass ? 1 : 0,
    tool: 'optimize_combo_cart',
    itemCount: itemList.length,
    hasSingleStorePlan,
    hasMultiStorePlan,
    citationsValid,
    freshnessValid,
    piiFree: pii.piiFree,
    hygiene,
    errors,
  };
}

/**
 * Deterministically scores a `verify_product_origin` MCP structuredContent
 * response. Enforces zero-PII policy (no IMEI/email/phone/CCCD/JWT), fail-closed
 * origin_status semantics, canonical rate.vn citations and attribution hint,
 * freshness metadata, and strict Rate hygiene.
 */
export function scoreOriginVerifyResponse(response, options = {}) {
  const allowNotFound = options.allowNotFound === true;
  const errors = [];

  if (!response || typeof response !== 'object') {
    return {
      pass: false,
      score: 0,
      tool: 'verify_product_origin',
      found: false,
      originStatus: null,
      citationsValid: false,
      freshnessValid: false,
      piiFree: true,
      hygiene: checkHygieneCompliance(''),
      errors: ['response_must_be_object'],
    };
  }

  if (response.code === 'PII_IDENTIFIER_REJECTED') {
    errors.push('pii_identifier_rejected');
  }
  if (response.ok !== true) errors.push('ok_must_be_true');
  if (response.tool !== 'verify_product_origin') {
    errors.push('unexpected_tool_name');
  }

  let citationsValid = isCanonicalRateUrl(response.canonical_citation_url);
  if (!citationsValid) errors.push('missing_or_foreign_canonical_citation_url');

  const obsCheck = checkFreshnessTimestamp(response.observed_at, options);
  const freshnessValid = obsCheck.valid;
  if (!obsCheck.valid) errors.push(`observed_at_${obsCheck.reason}`);

  const found = response.found === true;
  if (!allowNotFound && !found) {
    errors.push('origin_record_not_found');
  }
  if (
    found &&
    typeof options.expectedSlug === 'string' &&
    options.expectedSlug.trim() &&
    response.lookup_kind === 'product_slug'
  ) {
    const returnedSlug = String(response.product?.slug ?? '')
      .trim()
      .toLowerCase();
    if (returnedSlug !== options.expectedSlug.trim().toLowerCase()) {
      errors.push('slug_mismatch');
    }
  }

  const rawOriginStatus =
    typeof response.origin_status === 'string' ? response.origin_status : null;
  const originStatus =
    rawOriginStatus && VALID_ORIGIN_STATUSES.has(rawOriginStatus)
      ? rawOriginStatus
      : null;
  if (found) {
    if (!originStatus) {
      errors.push('invalid_origin_status');
    } else if (originStatus === 'resolved') {
      if (
        typeof response.origin_country !== 'string' ||
        !response.origin_country.trim()
      ) {
        errors.push('origin_country_required_when_resolved');
      }
    } else {
      if (
        response.origin_country !== null &&
        response.origin_country !== undefined
      ) {
        errors.push('origin_country_must_be_null_when_unresolved');
      }
      if (
        originStatus === 'conflicted' &&
        (!Array.isArray(response.conflicting_countries) ||
          response.conflicting_countries.length === 0)
      ) {
        errors.push('conflicted_origin_missing_countries');
      }
    }
  } else if (
    response.origin_country !== null &&
    response.origin_country !== undefined
  ) {
    errors.push('origin_country_must_be_null_when_not_found');
  }

  if (
    typeof response.attribution_hint !== 'string' ||
    !hasCanonicalRateUrlInText(response.attribution_hint)
  ) {
    citationsValid = false;
    errors.push('missing_canonical_attribution_hint');
  }

  if (
    response.dos_chain_attestation &&
    typeof response.dos_chain_attestation === 'object'
  ) {
    const evidenceUrl = response.dos_chain_attestation.evidence_url;
    if (
      evidenceUrl !== undefined &&
      evidenceUrl !== null &&
      !isCanonicalRateUrl(evidenceUrl)
    ) {
      citationsValid = false;
      errors.push('attestation_foreign_evidence_url');
    }
  }

  const { hygiene, pii } = checkStructuredHygiene(response);
  if (!hygiene.pass) {
    errors.push(
      `hygiene_violation:${hygiene.violations.map((v) => v.rule).join(',')}`
    );
  }
  if (!pii.piiFree) {
    errors.push(`pii_detected:${pii.findings.join(',')}`);
  }

  const pass = errors.length === 0;
  return {
    pass,
    score: pass ? 1 : 0,
    tool: 'verify_product_origin',
    found,
    originStatus,
    citationsValid,
    freshnessValid,
    piiFree: pii.piiFree,
    hygiene,
    errors,
  };
}

/**
 * Deterministically scores a `rate://digest/deals` or
 * `rate://digest/deals/{category}` Markdown resource payload (either a raw
 * Markdown string or an MCP `resources/read` content object `{ uri, mimeType, text }`).
 */
export function scoreDigestMarkdownResource(markdownOrResource, options = {}) {
  const expectedCategory =
    typeof options.expectedCategory === 'string' &&
    options.expectedCategory.trim() &&
    options.expectedCategory.trim().toLowerCase() !== 'all'
      ? options.expectedCategory.trim().toLowerCase()
      : null;
  const requireItems = options.requireItems === true;

  const errors = [];
  let text = '';
  if (typeof markdownOrResource === 'string') {
    text = markdownOrResource;
  } else if (markdownOrResource && typeof markdownOrResource === 'object') {
    if (
      markdownOrResource.mimeType !== undefined &&
      !String(markdownOrResource.mimeType).toLowerCase().startsWith('text/markdown')
    ) {
      errors.push('invalid_mime_type');
    }
    if (markdownOrResource.uri !== undefined) {
      const uri = String(markdownOrResource.uri);
      const expectedUri = expectedCategory
        ? `rate://digest/deals/${expectedCategory}`
        : 'rate://digest/deals';
      if (uri !== expectedUri) {
        errors.push('unexpected_resource_uri');
      }
    }
    text = typeof markdownOrResource.text === 'string' ? markdownOrResource.text : '';
  }

  if (!text.trim()) {
    return {
      pass: false,
      score: 0,
      resource: 'digest_markdown',
      expectedCategory,
      linkCount: 0,
      sectionCount: 0,
      citationsValid: false,
      freshnessValid: false,
      categoryConsistent: false,
      piiFree: true,
      hygiene: checkHygieneCompliance(''),
      errors: [...errors, 'empty_markdown'],
    };
  }

  const hasHeading = /^#\s+(?:Rate AI Deal Digest|Bản tin Deal Rate cho AI)\b/m.test(
    text
  );
  if (!hasHeading) errors.push('missing_digest_heading');

  const generatedMatch =
    /^-\s*(?:Generated at|Cập nhật lúc):\s*(\S+)/m.exec(text);
  const freshnessValid = Boolean(
    generatedMatch && checkFreshnessTimestamp(generatedMatch[1], options).valid
  );
  if (!freshnessValid) errors.push('missing_or_invalid_freshness_metadata');

  const canonicalLineMatch =
    /^-\s*(?:Canonical URL|URL chính thức):\s*(\S+)/m.exec(text);
  let citationsValid = Boolean(
    canonicalLineMatch && isCanonicalRateUrl(canonicalLineMatch[1])
  );
  if (!citationsValid) errors.push('missing_or_foreign_canonical_url_header');

  const hasFiveStarPolicy = /(?:5-star|5 sao)/i.test(text);
  if (!hasFiveStarPolicy) errors.push('missing_five_star_policy_statement');

  const sectionPatterns = [
    /^##\s+(?:Verified Genuine Deals|Deal giảm thật đã kiểm chứng)\b/m,
    /^##\s+(?:Fake-Sale Traps|Cảnh báo giảm giá ảo)\b/m,
    /^##\s+(?:Cross-Platform Price Spreads|Chênh lệch giá giữa các sàn)\b/m,
    /^##\s+(?:Category Counts|Số lượng theo danh mục)\b/m,
  ];
  let sectionCount = 0;
  for (const pat of sectionPatterns) {
    if (pat.test(text)) sectionCount += 1;
  }
  if (sectionCount !== 4) {
    errors.push(`missing_expected_sections:${sectionCount}_of_4`);
  }

  let categoryConsistent = true;
  if (expectedCategory) {
    const catHeaderMatch = /^-\s*(?:Category|Danh mục):\s*(\S+)/m.exec(text);
    const headerCat = catHeaderMatch ? catHeaderMatch[1].toLowerCase() : null;
    if (headerCat !== expectedCategory) {
      categoryConsistent = false;
      errors.push('category_header_mismatch');
    }
    const countsIdx = text.search(/^##\s+(?:Category Counts|Số lượng theo danh mục)\b/m);
    if (countsIdx >= 0) {
      const countsSection = text.slice(countsIdx);
      const bulletRe = /^-\s*([a-z0-9][a-z0-9-]*)\s*:\s*\d+/gm;
      let bm;
      while ((bm = bulletRe.exec(countsSection)) !== null) {
        if (bm[1].toLowerCase() !== expectedCategory) {
          categoryConsistent = false;
          errors.push('category_counts_leakage');
        }
      }
    }
  }

  let linkCount = 0;
  let productLinkCount = 0;
  MARKDOWN_LINK_RE.lastIndex = 0;
  let linkMatch;
  while ((linkMatch = MARKDOWN_LINK_RE.exec(text)) !== null) {
    linkCount += 1;
    const href = linkMatch[1];
    if (!isCanonicalRateUrl(href)) {
      citationsValid = false;
      errors.push('invalid_or_foreign_markdown_link');
      continue;
    }
    const linkCat = extractCanonicalProductCategoryFromUrl(href);
    if (linkCat) {
      productLinkCount += 1;
      if (expectedCategory && linkCat !== expectedCategory) {
        categoryConsistent = false;
        errors.push('markdown_link_category_leakage');
      }
    }
  }

  if (requireItems && productLinkCount === 0) {
    errors.push('missing_canonical_product_links');
  }

  let currentSection = null;
  let expertColIdx = -1;
  const lines = text.split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx].trim();
    if (
      /^##\s+(?:Verified Genuine Deals|Deal giảm thật đã kiểm chứng)\b/.test(
        line
      )
    ) {
      currentSection = 'genuine_deals';
      expertColIdx = 4;
      continue;
    }
    if (
      /^##\s+(?:Fake-Sale Traps|Cảnh báo giảm giá ảo)\b/.test(line)
    ) {
      currentSection = 'fake_sale_traps';
      expertColIdx = 6;
      continue;
    }
    if (/^##\s+/.test(line)) {
      currentSection = null;
      expertColIdx = -1;
      continue;
    }
    if (!currentSection || !line.startsWith('|')) continue;
    const cells = splitMarkdownTableRow(line);
    if (!cells || cells.length === 0) continue;
    if (cells.every((c) => DIGEST_TABLE_SEPARATOR_RE.test(c))) continue;
    const headerIdx = cells.findIndex((c) => DIGEST_EXPERT_HEADER_RE.test(c));
    if (headerIdx >= 0) {
      expertColIdx = headerIdx;
      continue;
    }
    if (expertColIdx >= 0 && cells.length > expertColIdx) {
      const cell = cells[expertColIdx];
      if (cell === '-') continue;
      const m = DIGEST_EXPERT_RATING_CELL_RE.exec(cell);
      const val = m ? Number(m[1].replace(',', '.')) : Number.NaN;
      if (!m || !Number.isFinite(val) || val < 0 || val > 5) {
        errors.push(
          `invalid_digest_expert_rating_cell:${currentSection}:${cell ? 'invalid' : 'empty'}`
        );
      }
    }
  }

  const hygiene = checkHygieneCompliance(text);
  if (!hygiene.pass) {
    errors.push(
      `hygiene_violation:${hygiene.violations.map((v) => v.rule).join(',')}`
    );
  }

  const pii = detectPiiInStrings([text], []);
  if (!pii.piiFree) {
    errors.push(`pii_detected:${pii.findings.join(',')}`);
  }

  const pass = errors.length === 0;
  return {
    pass,
    score: pass ? 1 : 0,
    resource: 'digest_markdown',
    expectedCategory,
    linkCount,
    sectionCount,
    citationsValid,
    freshnessValid,
    categoryConsistent,
    piiFree: pii.piiFree,
    hygiene,
    errors,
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
