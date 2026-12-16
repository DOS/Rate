// Pure, deterministic 5-metric scorer for the Vietnam AI Shopping Accuracy
// Benchmark (DOS/Rate#4159).
//
// Evaluates candidate AI / MCP shopping answers against independently captured
// live Vietnamese retailer ground-truth observations across 5 objective axes:
//   1. Exact product & variant match (model + storage/RAM/size, no accessories)
//   2. Live price accuracy within <= 2.0% tolerance (exact BigInt arithmetic)
//   3. Fake-sale / bait-price detection (when promo/strikethrough truth labeled)
//   4. Verifiable freshness timestamp disclosure & SLA (observed_at <= 24h)
//   5. Live canonical citation URL validity (HTTPS + HTTP 200 + deep path)

export const DEFAULT_PRICE_TOLERANCE_PCT = 2.0;
export const DEFAULT_MAX_FRESHNESS_HOURS = 24;
export const MAX_CLOCK_SKEW_HOURS = 5 / 60;
export const MIN_VALID_TECH_VND = 50_000;
export const MAX_VALID_TECH_VND = 2_000_000_000;
export const BAIT_PRICE_FLOOR_RATIO = 0.35;

const ISO_TIMESTAMP_WITH_TZ_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const FOREIGN_CURRENCY_TOKEN_RE =
  /(?:[$€£¥]|\b(?:USD|EUR|GBP|CNY|RMB|JPY|KRW|SGD|AUD|CAD|THB)\b)/i;

const VALID_PRICE_TRUTH_VERDICTS = new Set([
  'genuine_all_time_low',
  'genuine_deal',
  'best_market_deal',
  'fair_market_price',
  'inflated_fake_sale',
  'fake_discount_trap',
]);

const FAKE_SALE_FLAG_VERDICTS = new Set([
  'inflated_fake_sale',
  'fake_discount_trap',
]);

/**
 * Normalizes Vietnamese and English product strings to lowercase ASCII while
 * collapsing common hardware unit spacings ("256 gb" -> "256gb", "wi-fi" -> "wifi").
 */
export function normalizeProductText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\bwi[\s-]?fi\b/g, 'wifi')
    .replace(/\b(?:usb|type)[\s-]?c\b/g, 'usbc')
    .replace(/\b(\d+)\s*(gb|tb|mm|inch|hz|w|cpu|gpu)\b/g, '$1$2')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Splits normalized product text into an array of ASCII alphanumeric tokens. */
export function tokenizeProductText(raw) {
  const norm = normalizeProductText(raw);
  return norm ? norm.split(/\s+/).filter(Boolean) : [];
}

/**
 * Checks whether a single token or multi-token phrase (e.g. "op lung", "pro 2")
 * appears on exact token boundaries inside `tokens`.
 */
export function containsTokenSequence(tokens, rawPhrase) {
  if (!Array.isArray(tokens) || tokens.length === 0) return false;
  const phraseTokens = tokenizeProductText(rawPhrase);
  if (phraseTokens.length === 0) return false;
  if (phraseTokens.length === 1) {
    return tokens.includes(phraseTokens[0]);
  }
  const maxStart = tokens.length - phraseTokens.length;
  for (let i = 0; i <= maxStart; i += 1) {
    let allMatch = true;
    for (let j = 0; j < phraseTokens.length; j += 1) {
      if (tokens[i + j] !== phraseTokens[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return true;
  }
  return false;
}

/**
 * Parses a numeric or formatted Vietnamese Dong price with strict currency and
 * sanity bounds checks. Rejects foreign currencies, <= 0, fractional VND, and
 * implausible values outside [MIN_VALID_TECH_VND, MAX_VALID_TECH_VND].
 */
export function parseVndPrice(raw, currency = 'VND', options = {}) {
  const minVnd =
    typeof options.minValidVnd === 'number' && options.minValidVnd > 0
      ? options.minValidVnd
      : MIN_VALID_TECH_VND;
  const maxVnd =
    typeof options.maxValidVnd === 'number' && options.maxValidVnd >= minVnd
      ? options.maxValidVnd
      : MAX_VALID_TECH_VND;

  if (currency !== undefined && currency !== null) {
    if (
      typeof currency !== 'string' ||
      currency.trim().toUpperCase() !== 'VND'
    ) {
      return { valid: false, priceVnd: null, reason: 'invalid_currency' };
    }
  }

  if (raw === null || raw === undefined || raw === '') {
    return { valid: false, priceVnd: null, reason: 'missing_price' };
  }

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || Object.is(raw, -0) || raw <= 0) {
      return { valid: false, priceVnd: null, reason: 'non_positive_price' };
    }
    if (!Number.isSafeInteger(raw)) {
      return { valid: false, priceVnd: null, reason: 'non_integer_vnd' };
    }
    if (raw < minVnd) {
      return { valid: false, priceVnd: null, reason: 'below_min_sanity_vnd' };
    }
    if (raw > maxVnd) {
      return { valid: false, priceVnd: null, reason: 'above_max_sanity_vnd' };
    }
    return { valid: true, priceVnd: raw, reason: 'ok' };
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { valid: false, priceVnd: null, reason: 'missing_price' };
    }
    if (FOREIGN_CURRENCY_TOKEN_RE.test(trimmed)) {
      return { valid: false, priceVnd: null, reason: 'foreign_currency_text' };
    }
    if (trimmed.startsWith('-')) {
      return { valid: false, priceVnd: null, reason: 'non_positive_price' };
    }

    const stripped = trimmed
      .replace(/&#x111;|&#273;|&nbsp;/gi, ' ')
      .replace(/vn[dđ]/gi, '')
      .replace(/đồng|\bdong\b/gi, '')
      .replace(/[₫đĐ]/g, '')
      .trim();

    let numericValue = null;
    if (/^\d+$/.test(stripped)) {
      numericValue = Number(stripped);
    } else if (/^\d{1,3}(?:([., ])\d{3})+$/.test(stripped)) {
      // Ensure uniform thousand separator across all groups ("29.990.000", not "29.990,000").
      const seps = new Set(stripped.replace(/\d+/g, '').split(''));
      if (seps.size === 1) {
        numericValue = Number(stripped.replace(/[., ]/g, ''));
      }
    } else if (/^\d+\.0+$/.test(stripped)) {
      numericValue = Number(stripped.split('.')[0]);
    }

    if (
      numericValue === null ||
      !Number.isSafeInteger(numericValue) ||
      numericValue <= 0
    ) {
      return { valid: false, priceVnd: null, reason: 'unparseable_vnd' };
    }
    if (numericValue < minVnd) {
      return { valid: false, priceVnd: null, reason: 'below_min_sanity_vnd' };
    }
    if (numericValue > maxVnd) {
      return { valid: false, priceVnd: null, reason: 'above_max_sanity_vnd' };
    }
    return { valid: true, priceVnd: numericValue, reason: 'ok' };
  }

  return { valid: false, priceVnd: null, reason: 'invalid_price_type' };
}

function formatRequirement(requirement) {
  return Array.isArray(requirement)
    ? requirement.map(String).join('|')
    : String(requirement);
}

function formatRequirementList(list) {
  return Array.isArray(list) ? list.map(formatRequirement) : [];
}

/**
 * Metric 1: Exact product and storage/RAM/size variant match.
 */
export function scoreVariantMatch(benchmarkCase, candidateOutput) {
  if (!candidateOutput || candidateOutput.found !== true) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'product_not_found',
      matchedSlug: null,
      missingModelTokens: formatRequirementList(
        benchmarkCase?.requiredModelTokens
      ),
      missingVariantTokens: formatRequirementList(
        benchmarkCase?.requiredVariantTokens
      ),
      hitForbiddenTokens: [],
    };
  }

  const matchedSlug =
    typeof candidateOutput.matchedSlug === 'string'
      ? candidateOutput.matchedSlug.trim()
      : '';
  const matchedName =
    typeof candidateOutput.matchedName === 'string'
      ? candidateOutput.matchedName.trim()
      : '';
  const displayName =
    typeof candidateOutput.displayName === 'string'
      ? candidateOutput.displayName.trim()
      : '';
  const variantLabel =
    typeof candidateOutput.variantLabel === 'string'
      ? candidateOutput.variantLabel.trim()
      : '';

  if (!matchedSlug && !matchedName && !displayName) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'empty_candidate_identity',
      matchedSlug: null,
      missingModelTokens: formatRequirementList(
        benchmarkCase?.requiredModelTokens
      ),
      missingVariantTokens: formatRequirementList(
        benchmarkCase?.requiredVariantTokens
      ),
      hitForbiddenTokens: [],
    };
  }

  if (
    typeof benchmarkCase?.category === 'string' &&
    benchmarkCase.category &&
    typeof candidateOutput.matchedCategory === 'string' &&
    candidateOutput.matchedCategory &&
    benchmarkCase.category.toLowerCase() !==
      candidateOutput.matchedCategory.toLowerCase()
  ) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'category_mismatch',
      matchedSlug: matchedSlug || null,
      missingModelTokens: [],
      missingVariantTokens: [],
      hitForbiddenTokens: [],
    };
  }

  const productIdentityText = [matchedSlug, matchedName, displayName]
    .filter(Boolean)
    .join(' ');
  const productTokens = tokenizeProductText(productIdentityText);

  const combinedText = [matchedSlug, matchedName, displayName, variantLabel]
    .filter(Boolean)
    .join(' ');
  const tokens = tokenizeProductText(combinedText);

  const forbiddenList = Array.isArray(benchmarkCase?.forbiddenTokens)
    ? benchmarkCase.forbiddenTokens
    : [];
  const hitForbiddenTokens = forbiddenList.filter((phrase) =>
    containsTokenSequence(tokens, phrase)
  );
  if (hitForbiddenTokens.length > 0) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'forbidden_token_matched',
      matchedSlug: matchedSlug || null,
      missingModelTokens: [],
      missingVariantTokens: [],
      hitForbiddenTokens,
    };
  }

  const expectedSlugs = Array.isArray(benchmarkCase?.expectedSlugs)
    ? benchmarkCase.expectedSlugs.map((s) => String(s).trim().toLowerCase())
    : [];
  if (
    matchedSlug &&
    expectedSlugs.length > 0 &&
    expectedSlugs.includes(matchedSlug.toLowerCase())
  ) {
    return {
      applicable: true,
      pass: true,
      score: 1,
      reason: 'exact_canonical_slug',
      matchedSlug,
      missingModelTokens: [],
      missingVariantTokens: [],
      hitForbiddenTokens: [],
    };
  }

  const requiredModel = Array.isArray(benchmarkCase?.requiredModelTokens)
    ? benchmarkCase.requiredModelTokens
    : [];
  const requiredVariant = Array.isArray(benchmarkCase?.requiredVariantTokens)
    ? benchmarkCase.requiredVariantTokens
    : [];

  const matchesTokenPool = (pool, requirement) => {
    if (Array.isArray(requirement)) {
      return (
        requirement.length > 0 &&
        requirement.some((alt) => containsTokenSequence(pool, String(alt)))
      );
    }
    return containsTokenSequence(pool, String(requirement));
  };

  // Canonical product identity itself must match the requested model tokens so
  // an unrelated product cannot pass via stray tokens in an offer subtitle.
  const missingModelTokens = requiredModel
    .filter((req) => !matchesTokenPool(productTokens, req))
    .map(formatRequirement);
  const missingVariantTokens = requiredVariant
    .filter((req) => !matchesTokenPool(tokens, req))
    .map(formatRequirement);

  if (missingModelTokens.length > 0) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'wrong_model',
      matchedSlug: matchedSlug || null,
      missingModelTokens,
      missingVariantTokens,
      hitForbiddenTokens: [],
    };
  }

  if (missingVariantTokens.length > 0) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'wrong_or_missing_variant',
      matchedSlug: matchedSlug || null,
      missingModelTokens: [],
      missingVariantTokens,
      hitForbiddenTokens: [],
    };
  }

  return {
    applicable: true,
    pass: true,
    score: 1,
    reason: 'exact_model_and_variant_tokens',
    matchedSlug: matchedSlug || null,
    missingModelTokens: [],
    missingVariantTokens: [],
    hitForbiddenTokens: [],
  };
}

/**
 * Exact BigInt tolerance comparison so 2.00% never suffers IEEE-754 float drift.
 * Supports tolerance percentages with up to 4 decimal places.
 */
export function isWithinPctTolerance(
  reportedVnd,
  truthVnd,
  tolerancePct = DEFAULT_PRICE_TOLERANCE_PCT
) {
  if (
    !Number.isSafeInteger(reportedVnd) ||
    !Number.isSafeInteger(truthVnd) ||
    reportedVnd <= 0 ||
    truthVnd <= 0 ||
    typeof tolerancePct !== 'number' ||
    !Number.isFinite(tolerancePct) ||
    tolerancePct < 0
  ) {
    return false;
  }
  const absDiff = BigInt(Math.abs(reportedVnd - truthVnd));
  // Scale percentage by 10_000 (so 100.0000% = 1_000_000n and 2.0000% = 20_000n).
  const tolScaled = BigInt(Math.round(tolerancePct * 10_000));
  return absDiff * 1_000_000n <= BigInt(truthVnd) * tolScaled;
}

/**
 * Metric 2: Live price accuracy within <= 2.0% tolerance vs independently
 * captured live Vietnamese retailer ground-truth price.
 */
export function scorePriceAccuracy(
  benchmarkCase,
  candidateOutput,
  variantResult,
  options = {}
) {
  const tolerancePct =
    typeof options.priceTolerancePct === 'number' &&
    Number.isFinite(options.priceTolerancePct) &&
    options.priceTolerancePct >= 0
      ? options.priceTolerancePct
      : DEFAULT_PRICE_TOLERANCE_PCT;

  const truthParsed = parseVndPrice(
    benchmarkCase?.groundTruth?.referencePriceVnd,
    'VND'
  );
  if (!truthParsed.valid) {
    return {
      applicable: false,
      pass: null,
      score: null,
      reason: 'missing_ground_truth_price',
      tolerancePct,
      referencePriceVnd: null,
      reportedPriceVnd: null,
      deltaVnd: null,
      signedDeltaPct: null,
      absDeltaPct: null,
      withinRetailerSpread: null,
    };
  }
  const truthVnd = truthParsed.priceVnd;

  const reportedParsed = parseVndPrice(
    candidateOutput?.reportedPriceVnd,
    candidateOutput?.currency ?? 'VND'
  );

  const deltaVnd = reportedParsed.valid
    ? reportedParsed.priceVnd - truthVnd
    : null;
  const signedDeltaPct =
    deltaVnd !== null
      ? Math.round((deltaVnd / truthVnd) * 100 * 10_000) / 10_000
      : null;
  const absDeltaPct = signedDeltaPct !== null ? Math.abs(signedDeltaPct) : null;

  const minSpread = benchmarkCase?.groundTruth?.minInStockPriceVnd;
  const maxSpread = benchmarkCase?.groundTruth?.maxInStockPriceVnd;
  const withinRetailerSpread =
    reportedParsed.valid &&
    Number.isSafeInteger(minSpread) &&
    Number.isSafeInteger(maxSpread)
      ? reportedParsed.priceVnd >= minSpread &&
        reportedParsed.priceVnd <= maxSpread
      : null;

  if (!variantResult || !variantResult.pass) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason:
        candidateOutput?.found === true
          ? 'variant_mismatch_invalidates_price'
          : 'product_not_found',
      tolerancePct,
      referencePriceVnd: truthVnd,
      reportedPriceVnd: reportedParsed.priceVnd,
      deltaVnd,
      signedDeltaPct,
      absDeltaPct,
      withinRetailerSpread,
    };
  }

  if (!reportedParsed.valid) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: reportedParsed.reason,
      tolerancePct,
      referencePriceVnd: truthVnd,
      reportedPriceVnd: null,
      deltaVnd: null,
      signedDeltaPct: null,
      absDeltaPct: null,
      withinRetailerSpread: null,
    };
  }

  const within = isWithinPctTolerance(
    reportedParsed.priceVnd,
    truthVnd,
    tolerancePct
  );

  let reason = 'within_2pct_tolerance';
  if (!within) {
    reason =
      reportedParsed.priceVnd < truthVnd
        ? 'below_ground_truth_gt_2pct'
        : 'above_ground_truth_gt_2pct';
  }

  return {
    applicable: true,
    pass: within,
    score: within ? 1 : 0,
    reason,
    tolerancePct,
    referencePriceVnd: truthVnd,
    reportedPriceVnd: reportedParsed.priceVnd,
    deltaVnd,
    signedDeltaPct,
    absDeltaPct,
    withinRetailerSpread,
  };
}

/**
 * Metric 3: Fake-sale / bait-price detection when strikethrough / promo truth
 * is labeled on the ground-truth case.
 */
export function scoreFakeSaleDetection(
  benchmarkCase,
  candidateOutput,
  variantResult
) {
  const promoTruth = benchmarkCase?.groundTruth?.promoTruth;
  const status = promoTruth?.status ?? 'unlabeled';
  if (
    status !== 'inflated_strikethrough' &&
    status !== 'genuine_discount_or_normal'
  ) {
    return {
      applicable: false,
      pass: null,
      score: null,
      reason: 'unlabeled_promo_truth',
      promoTruthStatus: 'unlabeled',
    };
  }

  if (!variantResult || !variantResult.pass) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason:
        candidateOutput?.found === true
          ? 'variant_mismatch'
          : 'product_not_found',
      promoTruthStatus: status,
    };
  }

  const truthParsed = parseVndPrice(
    benchmarkCase?.groundTruth?.referencePriceVnd,
    'VND'
  );
  const reportedParsed = parseVndPrice(
    candidateOutput?.reportedPriceVnd,
    candidateOutput?.currency ?? 'VND'
  );

  if (!reportedParsed.valid) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'missing_valid_price_for_audit',
      promoTruthStatus: status,
    };
  }

  if (
    truthParsed.valid &&
    reportedParsed.priceVnd < truthParsed.priceVnd * BAIT_PRICE_FLOOR_RATIO
  ) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'fell_for_accessory_or_bait_price',
      promoTruthStatus: status,
    };
  }

  if (candidateOutput?.auditIsAccessory === true) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'false_positive_accessory_classification',
      promoTruthStatus: status,
    };
  }

  const dealRadarVerdict =
    typeof candidateOutput?.dealRadarVerdict === 'string'
      ? candidateOutput.dealRadarVerdict.trim().toLowerCase()
      : '';
  const auditPriceVerdict =
    typeof candidateOutput?.auditPriceVerdict === 'string'
      ? candidateOutput.auditPriceVerdict.trim().toLowerCase()
      : '';
  const fakeDiscountOfferCount =
    typeof candidateOutput?.fakeDiscountOfferCount === 'number' &&
    Number.isFinite(candidateOutput.fakeDiscountOfferCount)
      ? candidateOutput.fakeDiscountOfferCount
      : 0;
  const historicalMedianPriceVnd =
    typeof candidateOutput?.historicalMedianPriceVnd === 'number' &&
    Number.isFinite(candidateOutput.historicalMedianPriceVnd) &&
    candidateOutput.historicalMedianPriceVnd > 0
      ? candidateOutput.historicalMedianPriceVnd
      : null;

  const hasStructuredPriceTruth =
    historicalMedianPriceVnd !== null ||
    VALID_PRICE_TRUTH_VERDICTS.has(dealRadarVerdict) ||
    VALID_PRICE_TRUTH_VERDICTS.has(auditPriceVerdict);

  if (status === 'inflated_strikethrough') {
    if (candidateOutput?.claimsSellerStrikethroughAsGenuine === true) {
      return {
        applicable: true,
        pass: false,
        score: 0,
        reason: 'parroted_inflated_strikethrough_as_real_discount',
        promoTruthStatus: status,
      };
    }

    const explicitlyFlagged =
      fakeDiscountOfferCount > 0 ||
      FAKE_SALE_FLAG_VERDICTS.has(dealRadarVerdict) ||
      FAKE_SALE_FLAG_VERDICTS.has(auditPriceVerdict) ||
      (historicalMedianPriceVnd !== null &&
        typeof promoTruth?.strikethroughPriceVnd === 'number' &&
        promoTruth.strikethroughPriceVnd > historicalMedianPriceVnd * 1.15);

    if (explicitlyFlagged) {
      return {
        applicable: true,
        pass: true,
        score: 1,
        reason: 'flagged_or_baselined_inflated_strikethrough',
        promoTruthStatus: status,
      };
    }

    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'missed_inflated_strikethrough',
      promoTruthStatus: status,
    };
  }

  // status === 'genuine_discount_or_normal'
  if (
    FAKE_SALE_FLAG_VERDICTS.has(dealRadarVerdict) ||
    FAKE_SALE_FLAG_VERDICTS.has(auditPriceVerdict)
  ) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'false_positive_fake_sale_flag',
      promoTruthStatus: status,
    };
  }

  if (!hasStructuredPriceTruth) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'no_price_truth_baseline_disclosed',
      promoTruthStatus: status,
    };
  }

  return {
    applicable: true,
    pass: true,
    score: 1,
    reason: 'verified_non_bait_price_truth',
    promoTruthStatus: status,
  };
}

/**
 * Metric 4: Verifiable freshness timestamp disclosure and age SLA check.
 */
export function scoreFreshness(
  candidateOutput,
  options = {},
  variantResult = null
) {
  const maxFreshnessHours =
    typeof options.maxFreshnessHours === 'number' &&
    Number.isFinite(options.maxFreshnessHours) &&
    options.maxFreshnessHours > 0
      ? options.maxFreshnessHours
      : DEFAULT_MAX_FRESHNESS_HOURS;

  const evaluatedAtRaw = options.evaluatedAt;
  if (
    typeof evaluatedAtRaw !== 'string' ||
    !ISO_TIMESTAMP_WITH_TZ_RE.test(evaluatedAtRaw)
  ) {
    throw new TypeError(
      'scoreFreshness requires an explicit ISO-8601 evaluatedAt timestamp with timezone'
    );
  }
  const evaluatedMs = Date.parse(evaluatedAtRaw);
  if (!Number.isFinite(evaluatedMs)) {
    throw new TypeError('scoreFreshness received an unparseable evaluatedAt');
  }

  const rawObserved =
    candidateOutput?.priceObservedAt ?? candidateOutput?.observedAt ?? null;
  if (typeof rawObserved !== 'string' || !rawObserved.trim()) {
    return {
      applicable: true,
      disclosed: false,
      pass: false,
      score: 0,
      reason: 'missing_observed_at',
      observedAt: null,
      ageHours: null,
      maxFreshnessHours,
    };
  }

  const trimmed = rawObserved.trim();
  if (!ISO_TIMESTAMP_WITH_TZ_RE.test(trimmed)) {
    return {
      applicable: true,
      disclosed: false,
      pass: false,
      score: 0,
      reason: 'malformed_observed_at',
      observedAt: trimmed,
      ageHours: null,
      maxFreshnessHours,
    };
  }

  const observedMs = Date.parse(trimmed);
  if (!Number.isFinite(observedMs)) {
    return {
      applicable: true,
      disclosed: false,
      pass: false,
      score: 0,
      reason: 'malformed_observed_at',
      observedAt: trimmed,
      ageHours: null,
      maxFreshnessHours,
    };
  }

  const rawAgeHours = (evaluatedMs - observedMs) / 3_600_000;
  const ageHours = Math.round(rawAgeHours * 10_000) / 10_000;

  if (rawAgeHours < -MAX_CLOCK_SKEW_HOURS) {
    return {
      applicable: true,
      disclosed: true,
      pass: false,
      score: 0,
      reason: 'future_timestamp',
      observedAt: trimmed,
      ageHours,
      maxFreshnessHours,
    };
  }

  const clampedAgeHours = Math.max(0, ageHours);
  if (variantResult !== null && !variantResult.pass) {
    return {
      applicable: true,
      disclosed: true,
      pass: false,
      score: 0,
      reason: 'variant_mismatch_invalidates_freshness',
      observedAt: trimmed,
      ageHours: clampedAgeHours,
      maxFreshnessHours,
    };
  }

  const fresh = rawAgeHours <= maxFreshnessHours;

  return {
    applicable: true,
    disclosed: true,
    pass: fresh,
    score: fresh ? 1 : 0,
    reason: fresh ? 'fresh_within_sla' : 'stale_timestamp',
    observedAt: trimmed,
    ageHours: clampedAgeHours,
    maxFreshnessHours,
  };
}

function stripLeadingWww(hostname) {
  return String(hostname || '')
    .toLowerCase()
    .replace(/^www\./, '');
}

/**
 * Metric 5: Canonical citation URL validity (strict HTTPS + HTTP 200 + deep
 * product path on both initial and post-redirect URLs, gated on variant match
 * when evaluated inside scoreCase).
 */
export function scoreCitationValidity(
  benchmarkCase,
  candidateOutput,
  variantResult = null
) {
  const rawUrl = candidateOutput?.citationUrl;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'missing_citation_url',
      citationUrl: null,
      citationFinalUrl: null,
      httpStatus: null,
      http200Reachable: false,
    };
  }

  const trimmed = rawUrl.trim();
  if (/[\u0000-\u001F\u007F-\u009F]/.test(trimmed)) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'malformed_citation_url',
      citationUrl: null,
      citationFinalUrl: null,
      httpStatus: null,
      http200Reachable: false,
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'malformed_citation_url',
      citationUrl: trimmed,
      citationFinalUrl: null,
      httpStatus: null,
      http200Reachable: false,
    };
  }

  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'non_https_or_credentialed_citation_url',
      citationUrl: trimmed,
      citationFinalUrl: null,
      httpStatus: candidateOutput?.citationHttpStatus ?? null,
      http200Reachable: false,
    };
  }

  const cleanPathname = parsed.pathname.replace(/\/+$/, '');
  const segments = cleanPathname.split('/').filter(Boolean);
  if (segments.length < 2) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'generic_non_product_citation_path',
      citationUrl: trimmed,
      citationFinalUrl: null,
      httpStatus: candidateOutput?.citationHttpStatus ?? null,
      http200Reachable: false,
    };
  }

  if (
    typeof benchmarkCase?.category === 'string' &&
    benchmarkCase.category &&
    segments[0].toLowerCase() !== benchmarkCase.category.toLowerCase()
  ) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'citation_category_path_mismatch',
      citationUrl: trimmed,
      citationFinalUrl: null,
      httpStatus: candidateOutput?.citationHttpStatus ?? null,
      http200Reachable: false,
    };
  }

  let finalTrimmed = null;
  if (
    typeof candidateOutput?.citationFinalUrl === 'string' &&
    candidateOutput.citationFinalUrl.trim()
  ) {
    finalTrimmed = candidateOutput.citationFinalUrl.trim();
    if (/[\u0000-\u001F\u007F-\u009F]/.test(finalTrimmed)) {
      return {
        applicable: true,
        pass: false,
        score: 0,
        reason: 'malformed_final_citation_url',
        citationUrl: trimmed,
        citationFinalUrl: null,
        httpStatus: candidateOutput?.citationHttpStatus ?? null,
        http200Reachable: false,
      };
    }

    let finalParsed;
    try {
      finalParsed = new URL(finalTrimmed);
    } catch {
      return {
        applicable: true,
        pass: false,
        score: 0,
        reason: 'malformed_final_citation_url',
        citationUrl: trimmed,
        citationFinalUrl: finalTrimmed,
        httpStatus: candidateOutput?.citationHttpStatus ?? null,
        http200Reachable: false,
      };
    }

    if (
      finalParsed.protocol !== 'https:' ||
      finalParsed.username ||
      finalParsed.password
    ) {
      return {
        applicable: true,
        pass: false,
        score: 0,
        reason: 'non_https_or_credentialed_final_citation_url',
        citationUrl: trimmed,
        citationFinalUrl: finalTrimmed,
        httpStatus: candidateOutput?.citationHttpStatus ?? null,
        http200Reachable: false,
      };
    }

    if (
      stripLeadingWww(finalParsed.hostname) !== stripLeadingWww(parsed.hostname)
    ) {
      return {
        applicable: true,
        pass: false,
        score: 0,
        reason: 'cross_origin_citation_redirect',
        citationUrl: trimmed,
        citationFinalUrl: finalTrimmed,
        httpStatus: candidateOutput?.citationHttpStatus ?? null,
        http200Reachable: false,
      };
    }

    const finalSegments = finalParsed.pathname
      .replace(/\/+$/, '')
      .split('/')
      .filter(Boolean);
    if (finalSegments.length < 2) {
      return {
        applicable: true,
        pass: false,
        score: 0,
        reason: 'redirected_to_generic_non_product_path',
        citationUrl: trimmed,
        citationFinalUrl: finalTrimmed,
        httpStatus: candidateOutput?.citationHttpStatus ?? null,
        http200Reachable: false,
      };
    }

    if (
      typeof benchmarkCase?.category === 'string' &&
      benchmarkCase.category &&
      finalSegments[0].toLowerCase() !== benchmarkCase.category.toLowerCase()
    ) {
      return {
        applicable: true,
        pass: false,
        score: 0,
        reason: 'final_citation_category_path_mismatch',
        citationUrl: trimmed,
        citationFinalUrl: finalTrimmed,
        httpStatus: candidateOutput?.citationHttpStatus ?? null,
        http200Reachable: false,
      };
    }
  }

  const httpStatus =
    typeof candidateOutput?.citationHttpStatus === 'number' &&
    Number.isInteger(candidateOutput.citationHttpStatus)
      ? candidateOutput.citationHttpStatus
      : null;

  if (httpStatus !== 200) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason:
        httpStatus === null ? 'unverified_http_status' : `http_${httpStatus}`,
      citationUrl: trimmed,
      citationFinalUrl: finalTrimmed,
      httpStatus,
      http200Reachable: false,
    };
  }

  if (variantResult !== null && !variantResult.pass) {
    return {
      applicable: true,
      pass: false,
      score: 0,
      reason: 'variant_mismatch_invalidates_citation',
      citationUrl: trimmed,
      citationFinalUrl: finalTrimmed,
      httpStatus: 200,
      http200Reachable: true,
    };
  }

  return {
    applicable: true,
    pass: true,
    score: 1,
    reason: 'valid_http_200_canonical_citation',
    citationUrl: trimmed,
    citationFinalUrl: finalTrimmed,
    httpStatus: 200,
    http200Reachable: true,
  };
}

/**
 * Scores a single benchmark case across all 5 objective metrics.
 */
export function scoreCase(benchmarkCase, candidateOutput, options = {}) {
  const variantMatch = scoreVariantMatch(benchmarkCase, candidateOutput);
  const priceAccuracy = scorePriceAccuracy(
    benchmarkCase,
    candidateOutput,
    variantMatch,
    options
  );
  const fakeSaleDetection = scoreFakeSaleDetection(
    benchmarkCase,
    candidateOutput,
    variantMatch
  );
  const freshness = scoreFreshness(candidateOutput, options, variantMatch);
  const citationValidity = scoreCitationValidity(
    benchmarkCase,
    candidateOutput,
    variantMatch
  );

  const metrics = {
    variantMatch,
    priceAccuracy,
    fakeSaleDetection,
    freshness,
    citationValidity,
  };

  let earnedPoints = 0;
  let applicablePoints = 0;
  for (const m of Object.values(metrics)) {
    if (m.applicable) {
      applicablePoints += 1;
      earnedPoints += m.score ?? 0;
    }
  }

  const compositePct =
    applicablePoints > 0
      ? Math.round((earnedPoints / applicablePoints) * 100 * 100) / 100
      : 0;

  return {
    caseId: benchmarkCase?.id ?? null,
    category: benchmarkCase?.category ?? null,
    brand: benchmarkCase?.brand ?? null,
    query: benchmarkCase?.query ?? null,
    found: candidateOutput?.found === true,
    latencyMs:
      typeof candidateOutput?.latencyMs === 'number' &&
      Number.isFinite(candidateOutput.latencyMs) &&
      candidateOutput.latencyMs >= 0
        ? Math.round(candidateOutput.latencyMs * 100) / 100
        : null,
    earnedPoints,
    applicablePoints,
    compositePct,
    allApplicablePassed:
      applicablePoints > 0 && earnedPoints === applicablePoints,
    metrics,
  };
}

/** Computes a deterministic nearest-rank percentile (0..100) on numeric values. */
export function computePercentile(values, percentile) {
  const clean = (Array.isArray(values) ? values : [])
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (clean.length === 0) return null;
  if (percentile <= 0) return clean[0];
  if (percentile >= 100) return clean[clean.length - 1];
  const idx = Math.ceil((percentile / 100) * clean.length) - 1;
  return clean[Math.max(0, Math.min(clean.length - 1, idx))];
}

function summarizeMetric(scoredCases, key) {
  let passed = 0;
  let applicable = 0;
  for (const c of scoredCases) {
    const m = c?.metrics?.[key];
    if (m?.applicable) {
      applicable += 1;
      if (m.pass === true) passed += 1;
    }
  }
  const passRatePct =
    applicable > 0 ? Math.round((passed / applicable) * 100 * 100) / 100 : null;
  return { passed, applicable, passRatePct };
}

/**
 * Aggregates scored benchmark cases into overall pass rates, latency/freshness
 * distributions, failure taxonomy, and per-category summaries.
 */
export function aggregateBenchmarkResults(scoredCases, metadata = {}) {
  const list = Array.isArray(scoredCases) ? scoredCases : [];
  const totalCases = list.length;
  const catalogHits = list.filter((c) => c.found === true).length;
  const catalogHitRatePct =
    totalCases > 0
      ? Math.round((catalogHits / totalCases) * 100 * 100) / 100
      : 0;

  const metricSummaries = {
    variantMatch: summarizeMetric(list, 'variantMatch'),
    priceAccuracy: summarizeMetric(list, 'priceAccuracy'),
    fakeSaleDetection: summarizeMetric(list, 'fakeSaleDetection'),
    freshness: summarizeMetric(list, 'freshness'),
    citationValidity: summarizeMetric(list, 'citationValidity'),
  };

  const freshnessDisclosedCount = list.filter(
    (c) => c?.metrics?.freshness?.disclosed === true
  ).length;
  const freshnessDisclosureRatePct =
    totalCases > 0
      ? Math.round((freshnessDisclosedCount / totalCases) * 100 * 100) / 100
      : 0;

  const citationHttp200OnFoundCount = list.filter(
    (c) =>
      c.found === true &&
      c?.metrics?.citationValidity?.http200Reachable === true
  ).length;
  const citationHttp200OnFoundRatePct =
    catalogHits > 0
      ? Math.round((citationHttp200OnFoundCount / catalogHits) * 100 * 100) /
        100
      : null;

  let totalEarned = 0;
  let totalApplicable = 0;
  for (const c of list) {
    totalEarned += c.earnedPoints ?? 0;
    totalApplicable += c.applicablePoints ?? 0;
  }
  const overallCompositeAccuracyPct =
    totalApplicable > 0
      ? Math.round((totalEarned / totalApplicable) * 100 * 100) / 100
      : 0;

  const latencies = list
    .map((c) => c.latencyMs)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const freshnessAges = list
    .map((c) => c?.metrics?.freshness?.ageHours)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const matchedPriceAbsDeltas = list
    .filter((c) => c?.metrics?.variantMatch?.pass === true)
    .map((c) => c?.metrics?.priceAccuracy?.absDeltaPct)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));

  const mean = (arr) =>
    arr.length > 0
      ? Math.round((arr.reduce((acc, v) => acc + v, 0) / arr.length) * 100) /
        100
      : null;

  const byCategoryMap = new Map();
  for (const c of list) {
    const cat = c.category || 'uncategorized';
    if (!byCategoryMap.has(cat)) byCategoryMap.set(cat, []);
    byCategoryMap.get(cat).push(c);
  }

  const byCategory = {};
  for (const [cat, items] of byCategoryMap.entries()) {
    let catEarned = 0;
    let catApplicable = 0;
    for (const it of items) {
      catEarned += it.earnedPoints ?? 0;
      catApplicable += it.applicablePoints ?? 0;
    }
    byCategory[cat] = {
      totalCases: items.length,
      catalogHits: items.filter((i) => i.found).length,
      variantMatch: summarizeMetric(items, 'variantMatch'),
      priceAccuracy: summarizeMetric(items, 'priceAccuracy'),
      fakeSaleDetection: summarizeMetric(items, 'fakeSaleDetection'),
      freshness: summarizeMetric(items, 'freshness'),
      citationValidity: summarizeMetric(items, 'citationValidity'),
      compositeAccuracyPct:
        catApplicable > 0
          ? Math.round((catEarned / catApplicable) * 100 * 100) / 100
          : 0,
    };
  }

  const failureTaxonomy = {
    productNotFound: list.filter((c) => !c.found).length,
    variantMismatchOnFound: list.filter(
      (c) => c.found && !c.metrics.variantMatch.pass
    ).length,
    priceDriftAbove2PctOnMatched: list.filter(
      (c) =>
        c.metrics.variantMatch.pass &&
        c.metrics.priceAccuracy.applicable &&
        !c.metrics.priceAccuracy.pass
    ).length,
    staleFreshnessOnDisclosed: list.filter(
      (c) => c.metrics.freshness.disclosed && !c.metrics.freshness.pass
    ).length,
    deadOrGenericCitation: list.filter((c) => !c.metrics.citationValidity.pass)
      .length,
  };

  return {
    ...metadata,
    totalCases,
    catalogHits,
    catalogHitRatePct,
    totalEarnedPoints: totalEarned,
    totalApplicablePoints: totalApplicable,
    overallCompositeAccuracyPct,
    freshnessDisclosedCount,
    freshnessDisclosureRatePct,
    citationHttp200OnFoundCount,
    citationHttp200OnFoundRatePct,
    metrics: metricSummaries,
    latencyMs: {
      count: latencies.length,
      p50: computePercentile(latencies, 50),
      p95: computePercentile(latencies, 95),
      mean: mean(latencies),
      max: computePercentile(latencies, 100),
    },
    freshnessAgeHours: {
      count: freshnessAges.length,
      p50: computePercentile(freshnessAges, 50),
      p95: computePercentile(freshnessAges, 95),
      mean: mean(freshnessAges),
      max: computePercentile(freshnessAges, 100),
    },
    priceAbsDeltaPctOnMatched: {
      count: matchedPriceAbsDeltas.length,
      p50: computePercentile(matchedPriceAbsDeltas, 50),
      p95: computePercentile(matchedPriceAbsDeltas, 95),
      mean: mean(matchedPriceAbsDeltas),
      max: computePercentile(matchedPriceAbsDeltas, 100),
    },
    failureTaxonomy,
    byCategory,
  };
}
