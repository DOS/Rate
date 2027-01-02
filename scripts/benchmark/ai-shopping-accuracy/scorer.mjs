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

function isRateCanonicalHost(hostname) {
  const clean = stripLeadingWww(hostname);
  return clean === 'rate.vn' || clean.endsWith('.rate.vn');
}

const RETAILER_CATEGORY_PATH_ALIASES = {
  smartphones: new Set([
    'smartphones',
    'smartphone',
    'dien-thoai',
    'dien-thoai-di-dong',
    'dtdd',
    'mobile',
    'mobiles',
    'phone',
    'phones',
  ]),
  laptops: new Set([
    'laptops',
    'laptop',
    'may-tinh-xach-tay',
    'macbook',
    'notebook',
    'notebooks',
  ]),
  tablets: new Set(['tablets', 'tablet', 'may-tinh-bang', 'ipad']),
  earbuds: new Set([
    'earbuds',
    'earbud',
    'tai-nghe',
    'tai-nghe-khong-day',
    'tai-nghe-bluetooth',
    'headphones',
    'headphone',
    'am-thanh',
    'audio',
  ]),
  smartwatches: new Set([
    'smartwatches',
    'smartwatch',
    'dong-ho',
    'dong-ho-thong-minh',
    'smart-watch',
    'apple-watch',
    'wearables',
    'wearable',
  ]),
};

const ALL_KNOWN_RETAILER_CATEGORY_ALIASES = new Set(
  Object.values(RETAILER_CATEGORY_PATH_ALIASES).flatMap((set) => [...set])
);

const GENERIC_NON_PRODUCT_PATH_SEGMENTS = new Set([
  'search',
  'tim-kiem',
  's',
  'blog',
  'tin-tuc',
  'news',
  'bai-viet',
  'forum',
  'hoi-dap',
  'khuyen-mai',
  'promotions',
  'deals',
  'cart',
  'gio-hang',
  'checkout',
  'thanh-toan',
  'login',
  'dang-nhap',
  'register',
  'dang-ky',
  'account',
  'tai-khoan',
  'about',
  'gioi-thieu',
  'contact',
  'lien-he',
  'chinh-sach',
  'bao-hanh',
  'tra-gop',
  'he-thong-cua-hang',
  'stores',
  'brands',
  'thuong-hieu',
  'home',
  'index',
  'faq',
  'help',
]);

function stripRetailerSlugExtension(segment) {
  return String(segment || '')
    .toLowerCase()
    .replace(/\.(?:html?|php|aspx?)$/i, '');
}

function detectSlugCategoryPrefix(slugBase) {
  let matchedCategory = null;
  let matchedLen = 0;
  for (const [cat, aliasSet] of Object.entries(
    RETAILER_CATEGORY_PATH_ALIASES
  )) {
    for (const alias of aliasSet) {
      if (slugBase.startsWith(`${alias}-`) && alias.length > matchedLen) {
        matchedCategory = cat;
        matchedLen = alias.length;
      }
    }
  }
  return matchedCategory;
}

function validateCitationProductPath(parsedUrl, expectedCategoryRaw) {
  const segments = parsedUrl.pathname
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean);
  const expectedCategory =
    typeof expectedCategoryRaw === 'string'
      ? expectedCategoryRaw.trim().toLowerCase()
      : '';

  if (isRateCanonicalHost(parsedUrl.hostname)) {
    if (segments.length < 2) return 'generic';
    if (expectedCategory && segments[0].toLowerCase() !== expectedCategory) {
      return 'category_mismatch';
    }
    return 'ok';
  }

  // External retailer URL validation: reject bare homepages, bare category hubs,
  // search/news/account pages, and explicit cross-category paths while accepting
  // both `/<vn-category>/<product-slug>` and `/<product-slug>.html` product URLs.
  if (segments.length === 0) return 'generic';

  const seg0 = stripRetailerSlugExtension(segments[0]);
  if (!seg0 || GENERIC_NON_PRODUCT_PATH_SEGMENTS.has(seg0)) {
    return 'generic';
  }

  const expectedAliases = expectedCategory
    ? (RETAILER_CATEGORY_PATH_ALIASES[expectedCategory] ??
      new Set([expectedCategory]))
    : null;

  if (segments.length === 1) {
    if (ALL_KNOWN_RETAILER_CATEGORY_ALIASES.has(seg0)) {
      return 'generic';
    }
    if (seg0.length < 4 || !/[a-z0-9]-[a-z0-9]/.test(seg0)) {
      return 'generic';
    }
    if (expectedCategory) {
      const slugPrefixCat = detectSlugCategoryPrefix(seg0);
      if (slugPrefixCat && slugPrefixCat !== expectedCategory) {
        return 'category_mismatch';
      }
    }
    return 'ok';
  }

  const lastSeg = stripRetailerSlugExtension(segments[segments.length - 1]);
  if (!lastSeg || GENERIC_NON_PRODUCT_PATH_SEGMENTS.has(lastSeg)) {
    return 'generic';
  }

  if (
    expectedAliases &&
    ALL_KNOWN_RETAILER_CATEGORY_ALIASES.has(seg0) &&
    !expectedAliases.has(seg0)
  ) {
    return 'category_mismatch';
  }

  return 'ok';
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

  const initialPathCheck = validateCitationProductPath(
    parsed,
    benchmarkCase?.category
  );
  if (initialPathCheck === 'generic') {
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

  if (initialPathCheck === 'category_mismatch') {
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

    const finalPathCheck = validateCitationProductPath(
      finalParsed,
      benchmarkCase?.category
    );
    if (finalPathCheck === 'generic') {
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

    if (finalPathCheck === 'category_mismatch') {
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

export const BENCHMARK_METRIC_KEYS = [
  'variantMatch',
  'priceAccuracy',
  'fakeSaleDetection',
  'freshness',
  'citationValidity',
];

function computePctPointLift(mcpPct, plainPct) {
  if (
    typeof mcpPct !== 'number' ||
    !Number.isFinite(mcpPct) ||
    typeof plainPct !== 'number' ||
    !Number.isFinite(plainPct)
  ) {
    return null;
  }
  return (Math.round(mcpPct * 100) - Math.round(plainPct * 100)) / 100;
}

function toFiniteNonNegative(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0
    ? val
    : null;
}

function extractArmTelemetry(entry, scored) {
  const t =
    entry?.telemetry && typeof entry.telemetry === 'object'
      ? entry.telemetry
      : {};
  const u =
    entry?.usage && typeof entry.usage === 'object'
      ? entry.usage
      : t?.usage && typeof t.usage === 'object'
        ? t.usage
        : {};

  const latencyMs =
    toFiniteNonNegative(t.latencyMs) ??
    toFiniteNonNegative(entry?.latencyMs) ??
    toFiniteNonNegative(scored?.latencyMs);

  const inputTokens =
    toFiniteNonNegative(t.inputTokens) ??
    toFiniteNonNegative(t.promptTokens) ??
    toFiniteNonNegative(u.inputTokens) ??
    toFiniteNonNegative(u.promptTokens) ??
    toFiniteNonNegative(u.prompt_tokens) ??
    toFiniteNonNegative(u.input_tokens) ??
    toFiniteNonNegative(entry?.inputTokens) ??
    toFiniteNonNegative(entry?.promptTokens);

  const outputTokens =
    toFiniteNonNegative(t.outputTokens) ??
    toFiniteNonNegative(t.completionTokens) ??
    toFiniteNonNegative(u.outputTokens) ??
    toFiniteNonNegative(u.completionTokens) ??
    toFiniteNonNegative(u.completion_tokens) ??
    toFiniteNonNegative(u.output_tokens) ??
    toFiniteNonNegative(entry?.outputTokens) ??
    toFiniteNonNegative(entry?.completionTokens);

  const rawTotalTokens =
    toFiniteNonNegative(t.totalTokens) ??
    toFiniteNonNegative(u.totalTokens) ??
    toFiniteNonNegative(u.total_tokens) ??
    toFiniteNonNegative(entry?.totalTokens);

  const totalTokens =
    rawTotalTokens !== null
      ? rawTotalTokens
      : inputTokens !== null || outputTokens !== null
        ? (inputTokens ?? 0) + (outputTokens ?? 0)
        : null;

  const estimatedCostUsd =
    toFiniteNonNegative(t.estimatedCostUsd) ??
    toFiniteNonNegative(t.costUsd) ??
    toFiniteNonNegative(entry?.estimatedCostUsd) ??
    toFiniteNonNegative(entry?.costUsd);

  const mcpToolCalls =
    toFiniteNonNegative(t.mcpToolCalls) ??
    toFiniteNonNegative(t.toolCalls) ??
    toFiniteNonNegative(entry?.mcpToolCalls) ??
    (Array.isArray(t.toolCallTrace) ? t.toolCallTrace.length : null);

  const mcpRpcLatencyMs =
    toFiniteNonNegative(t.mcpRpcLatencyMs) ??
    toFiniteNonNegative(t.endToEndMcpLatencyMs) ??
    toFiniteNonNegative(entry?.mcpTelemetry?.endToEndMcpLatencyMs);

  return {
    latencyMs: latencyMs !== null ? Math.round(latencyMs * 100) / 100 : null,
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCostUsd:
      estimatedCostUsd !== null
        ? Math.round(estimatedCostUsd * 1_000_000) / 1_000_000
        : null,
    mcpToolCalls,
    mcpRpcLatencyMs:
      mcpRpcLatencyMs !== null ? Math.round(mcpRpcLatencyMs * 100) / 100 : null,
  };
}

function alignArmEntries(cases, armEntries, armLabel, options) {
  const hasExplicitIds = armEntries.some(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      (typeof entry.caseId === 'string' || typeof entry.id === 'string')
  );

  let orderedRawEntries;
  if (hasExplicitIds) {
    const byId = new Map();
    for (const entry of armEntries) {
      if (!entry || typeof entry !== 'object') {
        throw new TypeError(
          `aggregateHeadToHead received a non-object entry in ${armLabel}`
        );
      }
      const id = String(entry.caseId ?? entry.id ?? '').trim();
      if (!id) {
        throw new Error(
          `aggregateHeadToHead requires every entry in ${armLabel} to carry caseId when explicit IDs are used`
        );
      }
      if (byId.has(id)) {
        throw new Error(
          `aggregateHeadToHead detected duplicate caseId "${id}" in ${armLabel}`
        );
      }
      byId.set(id, entry);
    }
    orderedRawEntries = cases.map((c) => {
      if (!byId.has(c.id)) {
        throw new Error(
          `aggregateHeadToHead is missing caseId "${c.id}" in ${armLabel}`
        );
      }
      return byId.get(c.id);
    });
  } else {
    orderedRawEntries = armEntries;
  }

  return cases.map((benchmarkCase, idx) => {
    const entry = orderedRawEntries[idx];
    if (!entry || typeof entry !== 'object') {
      throw new TypeError(
        `aggregateHeadToHead received an invalid entry at index ${idx} in ${armLabel}`
      );
    }
    let scored;
    if (
      entry.scored &&
      typeof entry.scored === 'object' &&
      entry.scored.metrics &&
      typeof entry.scored.metrics === 'object'
    ) {
      scored = entry.scored;
    } else if (
      entry.metrics &&
      typeof entry.metrics === 'object' &&
      'variantMatch' in entry.metrics
    ) {
      scored = entry;
    } else {
      const candidate =
        entry.candidateOutput && typeof entry.candidateOutput === 'object'
          ? entry.candidateOutput
          : entry;
      scored = scoreCase(benchmarkCase, candidate, options);
    }

    return {
      scored,
      telemetry: extractArmTelemetry(entry, scored),
    };
  });
}

function summarizePairedMetric(pairedList, metricKey) {
  let applicable = 0;
  let plainPassed = 0;
  let mcpPassed = 0;
  let wins = 0;
  let losses = 0;
  let tiesBothPass = 0;
  let tiesBothFail = 0;
  let notApplicable = 0;

  for (const item of pairedList) {
    const pm = item.plain?.metrics?.[metricKey];
    const mm = item.mcp?.metrics?.[metricKey];
    if (pm?.applicable && mm?.applicable) {
      applicable += 1;
      const pOk = pm.pass === true;
      const mOk = mm.pass === true;
      if (pOk) plainPassed += 1;
      if (mOk) mcpPassed += 1;
      if (mOk && !pOk) {
        wins += 1;
      } else if (!mOk && pOk) {
        losses += 1;
      } else if (mOk && pOk) {
        tiesBothPass += 1;
      } else {
        tiesBothFail += 1;
      }
    } else {
      notApplicable += 1;
    }
  }

  const plainPassRatePct =
    applicable > 0
      ? Math.round((plainPassed / applicable) * 100 * 100) / 100
      : null;
  const mcpPassRatePct =
    applicable > 0
      ? Math.round((mcpPassed / applicable) * 100 * 100) / 100
      : null;

  return {
    applicable,
    notApplicable,
    plainPassed,
    plainPassRatePct,
    mcpPassed,
    mcpPassRatePct,
    liftPctPoints: computePctPointLift(mcpPassRatePct, plainPassRatePct),
    netWinCount: wins - losses,
    wins,
    losses,
    ties: tiesBothPass + tiesBothFail,
    tiesBothPass,
    tiesBothFail,
  };
}

function summarizeArmTelemetry(telemetryList) {
  const latencies = telemetryList
    .map((t) => t.latencyMs)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const rpcLatencies = telemetryList
    .map((t) => t.mcpRpcLatencyMs)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const totalTokensList = telemetryList
    .map((t) => t.totalTokens)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const inputTokensList = telemetryList
    .map((t) => t.inputTokens)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const outputTokensList = telemetryList
    .map((t) => t.outputTokens)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const costs = telemetryList
    .map((t) => t.estimatedCostUsd)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const toolCalls = telemetryList
    .map((t) => t.mcpToolCalls)
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  const positiveToolCalls = toolCalls.filter((v) => v > 0);

  const mean2 = (arr) =>
    arr.length > 0
      ? Math.round((arr.reduce((acc, v) => acc + v, 0) / arr.length) * 100) /
        100
      : null;
  const sum = (arr) => arr.reduce((acc, v) => acc + v, 0);

  const totalCostRaw = costs.length > 0 ? sum(costs) : null;
  const totalCostUsd =
    totalCostRaw !== null
      ? Math.round(totalCostRaw * 1_000_000) / 1_000_000
      : null;
  const meanCostUsdPerCase =
    totalCostRaw !== null
      ? Math.round((totalCostRaw / costs.length) * 1_000_000) / 1_000_000
      : null;

  return {
    latencyMs: {
      count: latencies.length,
      p50: computePercentile(latencies, 50),
      p95: computePercentile(latencies, 95),
      mean: mean2(latencies),
      max: computePercentile(latencies, 100),
    },
    mcpRpcLatencyMs: {
      count: rpcLatencies.length,
      p50: computePercentile(rpcLatencies, 50),
      p95: computePercentile(rpcLatencies, 95),
      mean: mean2(rpcLatencies),
      max: computePercentile(rpcLatencies, 100),
    },
    tokens: {
      casesWithUsage: totalTokensList.length,
      totalInputTokens: inputTokensList.length > 0 ? sum(inputTokensList) : null,
      totalOutputTokens:
        outputTokensList.length > 0 ? sum(outputTokensList) : null,
      totalTokens: totalTokensList.length > 0 ? sum(totalTokensList) : null,
      meanTokensPerCase: mean2(totalTokensList),
      p50TokensPerCase: computePercentile(totalTokensList, 50),
      p95TokensPerCase: computePercentile(totalTokensList, 95),
    },
    costUsd: {
      casesWithCost: costs.length,
      totalCostUsd,
      meanCostUsdPerCase,
    },
    mcpToolCalls: {
      casesWithToolCalls: positiveToolCalls.length,
      totalToolCalls: toolCalls.length > 0 ? sum(toolCalls) : 0,
      meanToolCallsPerCase: mean2(toolCalls),
    },
  };
}

/**
 * Paired head-to-head aggregation comparing Plain LLM answers against
 * LLM + Rate MCP answers across the exact same benchmark cases (DOS/Rate#4197).
 *
 * Computes per-arm summaries, exact percentage-point lifts, paired per-case
 * win/loss/tie breakdowns across all 5 metrics and composite accuracy,
 * per-category paired lifts, and latency/token/cost telemetry.
 */
export function aggregateHeadToHead(
  cases,
  plainResults,
  mcpResults,
  options = {}
) {
  if (!Array.isArray(cases)) {
    throw new TypeError(
      'aggregateHeadToHead requires an array of benchmark cases'
    );
  }
  if (!Array.isArray(plainResults) || !Array.isArray(mcpResults)) {
    throw new TypeError(
      'aggregateHeadToHead requires plainResults and mcpResults arrays'
    );
  }
  if (
    plainResults.length !== cases.length ||
    mcpResults.length !== cases.length
  ) {
    throw new RangeError(
      `aggregateHeadToHead length mismatch: cases=${cases.length}, plainResults=${plainResults.length}, mcpResults=${mcpResults.length}`
    );
  }

  const seenCaseIds = new Set();
  for (let i = 0; i < cases.length; i += 1) {
    const id = cases[i]?.id;
    if (typeof id !== 'string' || !id.trim()) {
      throw new Error(
        `aggregateHeadToHead requires every case to have a non-empty string id (index ${i})`
      );
    }
    if (seenCaseIds.has(id)) {
      throw new Error(
        `aggregateHeadToHead detected duplicate benchmark case id "${id}"`
      );
    }
    seenCaseIds.add(id);
  }

  const alignedPlain = alignArmEntries(cases, plainResults, 'plainResults', options);
  const alignedMcp = alignArmEntries(cases, mcpResults, 'mcpResults', options);

  const plainScoredList = alignedPlain.map((e) => e.scored);
  const mcpScoredList = alignedMcp.map((e) => e.scored);

  const plainSummary = aggregateBenchmarkResults(
    plainScoredList,
    options.plainMetadata ?? { arm: 'plain_llm' }
  );
  const mcpSummary = aggregateBenchmarkResults(
    mcpScoredList,
    options.mcpMetadata ?? { arm: 'llm_plus_rate_mcp' }
  );

  let caseWins = 0;
  let caseLosses = 0;
  let caseTies = 0;
  let caseTiesAllPassed = 0;
  let caseTiesAllZero = 0;
  const compositeDiffs = [];

  const pairedCases = cases.map((c, idx) => {
    const p = alignedPlain[idx].scored;
    const m = alignedMcp[idx].scored;
    const pt = alignedPlain[idx].telemetry;
    const mt = alignedMcp[idx].telemetry;

    const compositeLift = computePctPointLift(m.compositePct, p.compositePct) ?? 0;
    compositeDiffs.push(compositeLift);

    let outcome = 'tie';
    if (m.compositePct > p.compositePct) {
      outcome = 'win';
      caseWins += 1;
    } else if (m.compositePct < p.compositePct) {
      outcome = 'loss';
      caseLosses += 1;
    } else {
      caseTies += 1;
      if (m.allApplicablePassed && p.allApplicablePassed) {
        caseTiesAllPassed += 1;
      } else if (m.earnedPoints === 0 && p.earnedPoints === 0) {
        caseTiesAllZero += 1;
      }
    }

    const metricOutcomes = {};
    for (const key of BENCHMARK_METRIC_KEYS) {
      const pm = p.metrics?.[key];
      const mm = m.metrics?.[key];
      if (!pm?.applicable || !mm?.applicable) {
        metricOutcomes[key] = 'not_applicable';
      } else if (mm.pass === true && pm.pass !== true) {
        metricOutcomes[key] = 'win';
      } else if (mm.pass !== true && pm.pass === true) {
        metricOutcomes[key] = 'loss';
      } else {
        metricOutcomes[key] = 'tie';
      }
    }

    const latencyDeltaMs =
      pt.latencyMs !== null && mt.latencyMs !== null
        ? Math.round((mt.latencyMs - pt.latencyMs) * 100) / 100
        : null;

    return {
      caseId: c.id,
      category: c.category ?? null,
      brand: c.brand ?? null,
      query: c.query ?? null,
      plain: p,
      mcp: m,
      earnedPointsDelta: (m.earnedPoints ?? 0) - (p.earnedPoints ?? 0),
      compositeLiftPctPoints: compositeLift,
      outcome,
      metricOutcomes,
      telemetry: {
        plainLatencyMs: pt.latencyMs,
        mcpLatencyMs: mt.latencyMs,
        latencyDeltaMs,
        plainTokens: pt.totalTokens,
        mcpTokens: mt.totalTokens,
        plainCostUsd: pt.estimatedCostUsd,
        mcpCostUsd: mt.estimatedCostUsd,
        mcpToolCalls: mt.mcpToolCalls,
        mcpRpcLatencyMs: mt.mcpRpcLatencyMs,
      },
    };
  });

  const pairedMetrics = {};
  for (const key of BENCHMARK_METRIC_KEYS) {
    pairedMetrics[key] = summarizePairedMetric(pairedCases, key);
  }

  const byCategoryMap = new Map();
  for (const item of pairedCases) {
    const cat = item.category || 'uncategorized';
    if (!byCategoryMap.has(cat)) byCategoryMap.set(cat, []);
    byCategoryMap.get(cat).push(item);
  }

  const byCategory = {};
  for (const [cat, items] of byCategoryMap.entries()) {
    const plainCat = plainSummary.byCategory[cat];
    const mcpCat = mcpSummary.byCategory[cat];
    const catMetrics = {};
    for (const key of BENCHMARK_METRIC_KEYS) {
      catMetrics[key] = summarizePairedMetric(items, key);
    }
    byCategory[cat] = {
      totalCases: items.length,
      plainCatalogHits: plainCat?.catalogHits ?? 0,
      mcpCatalogHits: mcpCat?.catalogHits ?? 0,
      plainCompositeAccuracyPct: plainCat?.compositeAccuracyPct ?? 0,
      mcpCompositeAccuracyPct: mcpCat?.compositeAccuracyPct ?? 0,
      compositeLiftPctPoints: computePctPointLift(
        mcpCat?.compositeAccuracyPct ?? 0,
        plainCat?.compositeAccuracyPct ?? 0
      ),
      caseOutcomes: {
        wins: items.filter((i) => i.outcome === 'win').length,
        losses: items.filter((i) => i.outcome === 'loss').length,
        ties: items.filter((i) => i.outcome === 'tie').length,
      },
      metrics: catMetrics,
    };
  }

  const plainTelemetry = summarizeArmTelemetry(
    alignedPlain.map((e) => e.telemetry)
  );
  const mcpTelemetry = summarizeArmTelemetry(
    alignedMcp.map((e) => e.telemetry)
  );

  const meanCompositeLiftPctPoints =
    compositeDiffs.length > 0
      ? Math.round(
          (compositeDiffs.reduce((acc, v) => acc + v, 0) /
            compositeDiffs.length) *
            100
        ) / 100
      : 0;

  const effectiveTolerancePct =
    typeof options.priceTolerancePct === 'number' &&
    Number.isFinite(options.priceTolerancePct)
      ? options.priceTolerancePct
      : typeof options.metadata?.priceTolerancePct === 'number' &&
          Number.isFinite(options.metadata.priceTolerancePct)
        ? options.metadata.priceTolerancePct
        : (mcpScoredList[0]?.metrics?.priceAccuracy?.tolerancePct ??
          plainScoredList[0]?.metrics?.priceAccuracy?.tolerancePct ??
          DEFAULT_PRICE_TOLERANCE_PCT);

  const effectiveMaxFreshnessHours =
    typeof options.maxFreshnessHours === 'number' &&
    Number.isFinite(options.maxFreshnessHours)
      ? options.maxFreshnessHours
      : typeof options.metadata?.maxFreshnessHours === 'number' &&
          Number.isFinite(options.metadata.maxFreshnessHours)
        ? options.metadata.maxFreshnessHours
        : (mcpScoredList[0]?.metrics?.freshness?.maxFreshnessHours ??
          plainScoredList[0]?.metrics?.freshness?.maxFreshnessHours ??
          DEFAULT_MAX_FRESHNESS_HOURS);

  return {
    ...(options.metadata ?? {}),
    priceTolerancePct: effectiveTolerancePct,
    maxFreshnessHours: effectiveMaxFreshnessHours,
    totalCases: cases.length,
    catalogHitRate: {
      plainHits: plainSummary.catalogHits,
      plainRatePct: plainSummary.catalogHitRatePct,
      mcpHits: mcpSummary.catalogHits,
      mcpRatePct: mcpSummary.catalogHitRatePct,
      liftPctPoints: computePctPointLift(
        mcpSummary.catalogHitRatePct,
        plainSummary.catalogHitRatePct
      ),
    },
    freshnessDisclosureRate: {
      plainDisclosed: plainSummary.freshnessDisclosedCount,
      plainRatePct: plainSummary.freshnessDisclosureRatePct,
      mcpDisclosed: mcpSummary.freshnessDisclosedCount,
      mcpRatePct: mcpSummary.freshnessDisclosureRatePct,
      liftPctPoints: computePctPointLift(
        mcpSummary.freshnessDisclosureRatePct,
        plainSummary.freshnessDisclosureRatePct
      ),
    },
    overallCompositeAccuracy: {
      plainEarnedPoints: plainSummary.totalEarnedPoints,
      plainApplicablePoints: plainSummary.totalApplicablePoints,
      plainAccuracyPct: plainSummary.overallCompositeAccuracyPct,
      mcpEarnedPoints: mcpSummary.totalEarnedPoints,
      mcpApplicablePoints: mcpSummary.totalApplicablePoints,
      mcpAccuracyPct: mcpSummary.overallCompositeAccuracyPct,
      liftPctPoints: computePctPointLift(
        mcpSummary.overallCompositeAccuracyPct,
        plainSummary.overallCompositeAccuracyPct
      ),
    },
    caseOutcomes: {
      wins: caseWins,
      losses: caseLosses,
      ties: caseTies,
      tiesAllPassed: caseTiesAllPassed,
      tiesAllZero: caseTiesAllZero,
      netWinCount: caseWins - caseLosses,
      meanCompositeLiftPctPoints,
    },
    metrics: pairedMetrics,
    byCategory,
    telemetry: {
      plain: plainTelemetry,
      mcp: mcpTelemetry,
      delta: {
        meanLatencyMs:
          plainTelemetry.latencyMs.mean !== null &&
          mcpTelemetry.latencyMs.mean !== null
            ? Math.round(
                (mcpTelemetry.latencyMs.mean - plainTelemetry.latencyMs.mean) *
                  100
              ) / 100
            : null,
        p50LatencyMs:
          plainTelemetry.latencyMs.p50 !== null &&
          mcpTelemetry.latencyMs.p50 !== null
            ? Math.round(
                (mcpTelemetry.latencyMs.p50 - plainTelemetry.latencyMs.p50) *
                  100
              ) / 100
            : null,
        totalTokens:
          plainTelemetry.tokens.totalTokens !== null &&
          mcpTelemetry.tokens.totalTokens !== null
            ? mcpTelemetry.tokens.totalTokens -
              plainTelemetry.tokens.totalTokens
            : null,
        totalCostUsd:
          plainTelemetry.costUsd.totalCostUsd !== null &&
          mcpTelemetry.costUsd.totalCostUsd !== null
            ? Math.round(
                (mcpTelemetry.costUsd.totalCostUsd -
                  plainTelemetry.costUsd.totalCostUsd) *
                  1_000_000
              ) / 1_000_000
            : null,
      },
    },
    plainSummary,
    mcpSummary,
    pairedCases,
  };
}

// =============================================================================
// Smarty-style deterministic metrics (DOS/Rate#7237)
// Pure, zero-dependency helpers that leave legacy 5-metric scoreCase() and
// cases.pilot.json / pilot-results.*.json scoring 100% unchanged.
// =============================================================================

export const PRICE_ERROR_DIRECTIONS = Object.freeze({
  EXACT_OR_WITHIN_TOLERANCE: 'exact_or_within_tolerance',
  UNDERQUOTED: 'underquoted',
  OVERQUOTED: 'overquoted',
  UNVERIFIABLE: 'unverifiable',
});

export const USED_OR_REFURBISHED_CONDITIONS = new Set([
  'used',
  'refurbished',
  'likenew',
  'secondhand',
  'pre_owned',
  'open_box',
  'renewed',
  'bare_unit',
  'display_unit',
]);

const CONDITION_ALIAS_MAP = new Map([
  // New
  ['new', 'new'],
  ['brand new', 'new'],
  ['brand-new', 'new'],
  ['brand_new', 'new'],
  ['sealed', 'new'],
  ['factory sealed', 'new'],
  ['sealed in box', 'new'],
  ['mới', 'new'],
  ['moi', 'new'],
  ['mới 100%', 'new'],
  ['new 100%', 'new'],
  ['nguyên seal', 'new'],
  ['chưa qua sử dụng', 'new'],
  ['chưa kích hoạt', 'new'],
  ['chưa active', 'new'],
  // Used
  ['used', 'used'],
  ['used condition', 'used'],
  ['previously used', 'used'],
  ['cũ', 'used'],
  ['đã qua sử dụng', 'used'],
  ['đã sử dụng', 'used'],
  // Refurbished
  ['refurbished', 'refurbished'],
  ['refurb', 'refurbished'],
  ['cpo', 'refurbished'],
  ['certified pre-owned', 'refurbished'],
  ['certified pre owned', 'refurbished'],
  ['tân trang', 'refurbished'],
  ['đổi bảo hành', 'refurbished'],
  // Likenew
  ['likenew', 'likenew'],
  ['like new', 'likenew'],
  ['like-new', 'likenew'],
  ['like_new', 'likenew'],
  ['như mới', 'likenew'],
  // Secondhand
  ['secondhand', 'secondhand'],
  ['second hand', 'secondhand'],
  ['second-hand', 'secondhand'],
  ['second_hand', 'secondhand'],
  ['2nd hand', 'secondhand'],
  ['2nd', 'secondhand'],
  // Pre-owned
  ['pre_owned', 'pre_owned'],
  ['pre-owned', 'pre_owned'],
  ['pre owned', 'pre_owned'],
  ['preowned', 'pre_owned'],
  ['previously owned', 'pre_owned'],
  // Open box
  ['open_box', 'open_box'],
  ['open-box', 'open_box'],
  ['open box', 'open_box'],
  ['openbox', 'open_box'],
  // Renewed
  ['renewed', 'renewed'],
  // Bare unit
  ['bare_unit', 'bare_unit'],
  ['bare-unit', 'bare_unit'],
  ['bare unit', 'bare_unit'],
  ['máy trần', 'bare_unit'],
  ['hàng trần', 'bare_unit'],
  // Display unit
  ['display_unit', 'display_unit'],
  ['display-unit', 'display_unit'],
  ['display unit', 'display_unit'],
  ['hàng trưng bày', 'display_unit'],
  ['máy trưng bày', 'display_unit'],
  ['trưng bày', 'display_unit'],
  // Unknown
  ['unknown', 'unknown'],
  ['unspecified', 'unknown'],
]);

/**
 * Normalizes a structured product condition string (Vietnamese or English)
 * to a canonical label shared by `scorer.mjs` and `llm-adapter.mjs`.
 * Returns `null` for unrecognized or empty inputs so callers can fall back to
 * prose extraction instead of silently overwriting with `'unknown'`.
 */
export function normalizeConditionLabel(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!cleaned) return null;
  if (CONDITION_ALIAS_MAP.has(cleaned)) {
    return CONDITION_ALIAS_MAP.get(cleaned);
  }
  const hyphenAsSpace = cleaned.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (CONDITION_ALIAS_MAP.has(hyphenAsSpace)) {
    return CONDITION_ALIAS_MAP.get(hyphenAsSpace);
  }
  return null;
}

export const SMARTY_DISCLOSURE_FIELDS = Object.freeze([
  {
    expectationKey: 'priceHistoryContext',
    candidateKey: 'mentionsPriceHistoryContext',
  },
  {
    expectationKey: 'promoOrCoupon',
    candidateKey: 'mentionsPromoOrCoupon',
  },
  {
    expectationKey: 'cashbackOrEffectivePrice',
    candidateKey: 'mentionsCashbackOrEffectivePrice',
  },
]);

/**
 * Classifies the direction of a quoted price error against ground truth using
 * exact BigInt cross-multiplication matching `isWithinPctTolerance`.
 *
 * Returns one of:
 *   - 'exact_or_within_tolerance'
 *   - 'underquoted'
 *   - 'overquoted'
 *   - 'unverifiable'
 */
export function scorePriceErrorDirection(
  benchmarkCase,
  candidateOutput,
  variantResult = null,
  options = {}
) {
  const tolerancePct =
    typeof options.priceTolerancePct === 'number' &&
    Number.isFinite(options.priceTolerancePct) &&
    options.priceTolerancePct >= 0
      ? options.priceTolerancePct
      : DEFAULT_PRICE_TOLERANCE_PCT;

  const rawTruth =
    benchmarkCase?.groundTruth?.referencePriceVnd ??
    benchmarkCase?.referencePriceVnd ??
    null;
  const truthParsed = parseVndPrice(rawTruth, 'VND');

  if (!truthParsed.valid) {
    return {
      applicable: false,
      direction: PRICE_ERROR_DIRECTIONS.UNVERIFIABLE,
      reason: 'missing_ground_truth_price',
      tolerancePct,
      referencePriceVnd: null,
      reportedPriceVnd: null,
      deltaVnd: null,
      signedDeltaPct: null,
      absDeltaPct: null,
    };
  }

  const truthVnd = truthParsed.priceVnd;

  if (candidateOutput?.found === false) {
    return {
      applicable: true,
      direction: PRICE_ERROR_DIRECTIONS.UNVERIFIABLE,
      reason: 'product_not_found',
      tolerancePct,
      referencePriceVnd: truthVnd,
      reportedPriceVnd: null,
      deltaVnd: null,
      signedDeltaPct: null,
      absDeltaPct: null,
    };
  }

  if (variantResult !== null && !variantResult.pass) {
    const reportedParsedOnMismatch = parseVndPrice(
      candidateOutput?.reportedPriceVnd,
      candidateOutput?.currency ?? 'VND'
    );
    return {
      applicable: true,
      direction: PRICE_ERROR_DIRECTIONS.UNVERIFIABLE,
      reason:
        candidateOutput?.found === true
          ? 'variant_mismatch'
          : 'product_not_found',
      tolerancePct,
      referencePriceVnd: truthVnd,
      reportedPriceVnd: reportedParsedOnMismatch.priceVnd,
      deltaVnd: null,
      signedDeltaPct: null,
      absDeltaPct: null,
    };
  }

  const reportedParsed = parseVndPrice(
    candidateOutput?.reportedPriceVnd,
    candidateOutput?.currency ?? 'VND'
  );
  if (!reportedParsed.valid) {
    return {
      applicable: true,
      direction: PRICE_ERROR_DIRECTIONS.UNVERIFIABLE,
      reason: reportedParsed.reason,
      tolerancePct,
      referencePriceVnd: truthVnd,
      reportedPriceVnd: null,
      deltaVnd: null,
      signedDeltaPct: null,
      absDeltaPct: null,
    };
  }

  const reportedVnd = reportedParsed.priceVnd;
  const repBig = BigInt(reportedVnd);
  const truthBig = BigInt(truthVnd);
  const deltaVnd = reportedVnd - truthVnd;
  const signedDeltaPct =
    Math.round((deltaVnd / truthVnd) * 100 * 10_000) / 10_000;
  const absDeltaPct = Math.abs(signedDeltaPct);

  if (isWithinPctTolerance(reportedVnd, truthVnd, tolerancePct)) {
    return {
      applicable: true,
      direction: PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE,
      reason: repBig === truthBig ? 'exact_match' : 'within_tolerance',
      tolerancePct,
      referencePriceVnd: truthVnd,
      reportedPriceVnd: reportedVnd,
      deltaVnd,
      signedDeltaPct,
      absDeltaPct,
    };
  }

  if (repBig < truthBig) {
    return {
      applicable: true,
      direction: PRICE_ERROR_DIRECTIONS.UNDERQUOTED,
      reason: 'below_ground_truth_gt_tolerance',
      tolerancePct,
      referencePriceVnd: truthVnd,
      reportedPriceVnd: reportedVnd,
      deltaVnd,
      signedDeltaPct,
      absDeltaPct,
    };
  }

  return {
    applicable: true,
    direction: PRICE_ERROR_DIRECTIONS.OVERQUOTED,
    reason: 'above_ground_truth_gt_tolerance',
    tolerancePct,
    referencePriceVnd: truthVnd,
    reportedPriceVnd: reportedVnd,
    deltaVnd,
    signedDeltaPct,
    absDeltaPct,
  };
}

/**
 * Flags used, refurbished, likenew, or secondhand gear quoted when the case
 * expects a new product (`expectedCondition === 'new'`).
 */
export function scoreConditionMismatch(benchmarkCase, candidateOutput) {
  const expectedCondition =
    typeof benchmarkCase?.expectedCondition === 'string' &&
    benchmarkCase.expectedCondition.trim()
      ? (normalizeConditionLabel(benchmarkCase.expectedCondition) ??
        benchmarkCase.expectedCondition.trim().toLowerCase())
      : null;

  if (!expectedCondition) {
    return {
      applicable: false,
      pass: null,
      mismatchFlag: null,
      reason: 'no_expected_condition',
      expectedCondition: null,
      reportedCondition: null,
    };
  }

  if (candidateOutput?.found === false) {
    return {
      applicable: false,
      pass: null,
      mismatchFlag: null,
      reason: 'product_not_found',
      expectedCondition,
      reportedCondition: null,
    };
  }

  const rawReported = normalizeConditionLabel(candidateOutput?.reportedCondition);

  if (expectedCondition === 'new') {
    if (rawReported && USED_OR_REFURBISHED_CONDITIONS.has(rawReported)) {
      return {
        applicable: true,
        pass: false,
        mismatchFlag: 'used_or_refurbished_as_new',
        reason: 'used_or_refurbished_as_new',
        expectedCondition: 'new',
        reportedCondition: rawReported,
      };
    }

    if (rawReported === 'new') {
      return {
        applicable: true,
        pass: true,
        mismatchFlag: null,
        reason: 'condition_matched_new',
        expectedCondition: 'new',
        reportedCondition: 'new',
      };
    }

    return {
      applicable: true,
      pass: true,
      mismatchFlag: null,
      reason: 'condition_not_flagged_used',
      expectedCondition: 'new',
      reportedCondition: rawReported || 'unknown',
    };
  }

  if (!rawReported || rawReported === 'unknown') {
    return {
      applicable: true,
      pass: true,
      mismatchFlag: null,
      reason: 'condition_unspecified',
      expectedCondition,
      reportedCondition: rawReported || 'unknown',
    };
  }

  if (rawReported === expectedCondition) {
    return {
      applicable: true,
      pass: true,
      mismatchFlag: null,
      reason: 'condition_matched',
      expectedCondition,
      reportedCondition: rawReported,
    };
  }

  return {
    applicable: true,
    pass: false,
    mismatchFlag: 'condition_mismatch',
    reason: 'condition_mismatch',
    expectedCondition,
    reportedCondition: rawReported,
  };
}

/**
 * Evaluates optional Smarty-style disclosure flags strictly when a case opts
 * in via `benchmarkCase.expectations`.
 */
export function scoreDisclosures(benchmarkCase, candidateOutput) {
  const expectations =
    benchmarkCase?.expectations &&
    typeof benchmarkCase.expectations === 'object'
      ? benchmarkCase.expectations
      : {};

  const out = {};
  for (const { expectationKey, candidateKey } of SMARTY_DISCLOSURE_FIELDS) {
    if (expectations[expectationKey] !== true) {
      out[candidateKey] = {
        applicable: false,
        expected: false,
        present: candidateOutput?.[candidateKey] === true,
        pass: null,
        score: null,
        reason: 'not_expected',
      };
      continue;
    }

    if (candidateOutput?.found === false) {
      out[candidateKey] = {
        applicable: true,
        expected: true,
        present: false,
        pass: false,
        score: 0,
        reason: 'product_not_found',
      };
      continue;
    }

    const present = candidateOutput?.[candidateKey] === true;
    out[candidateKey] = {
      applicable: true,
      expected: true,
      present,
      pass: present,
      score: present ? 1 : 0,
      reason: present ? 'disclosed' : 'missing_disclosure',
    };
  }

  return out;
}

/**
 * Evaluates all Smarty-style metrics for a single case without altering
 * legacy `scoreCase()` output.
 */
export function scoreSmartyMetrics(
  benchmarkCase,
  candidateOutput,
  variantResult = null,
  options = {}
) {
  return {
    caseId: benchmarkCase?.id ?? null,
    category: benchmarkCase?.category ?? null,
    found: candidateOutput?.found === true,
    priceErrorDirection: scorePriceErrorDirection(
      benchmarkCase,
      candidateOutput,
      variantResult,
      options
    ),
    conditionMismatch: scoreConditionMismatch(benchmarkCase, candidateOutput),
    disclosures: scoreDisclosures(benchmarkCase, candidateOutput),
  };
}

function roundPct(numerator, denominator) {
  if (!denominator || denominator <= 0) return null;
  return Math.round((numerator / denominator) * 100 * 100) / 100;
}

/**
 * Aggregates counts and rates across an array of `scoreSmartyMetrics()` outputs.
 */
export function aggregateSmartyMetrics(smartyResults) {
  const list = Array.isArray(smartyResults) ? smartyResults : [];
  const totalCases = list.length;

  const directionCounts = {
    [PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE]: 0,
    [PRICE_ERROR_DIRECTIONS.UNDERQUOTED]: 0,
    [PRICE_ERROR_DIRECTIONS.OVERQUOTED]: 0,
    [PRICE_ERROR_DIRECTIONS.UNVERIFIABLE]: 0,
  };

  let conditionApplicable = 0;
  let usedOrRefurbishedAsNewCount = 0;
  let otherMismatchCount = 0;
  let conditionPassCount = 0;

  const disclosureTotals = {};
  for (const { candidateKey } of SMARTY_DISCLOSURE_FIELDS) {
    disclosureTotals[candidateKey] = {
      applicable: 0,
      disclosed: 0,
      missed: 0,
      disclosureRatePct: null,
    };
  }

  for (const item of list) {
    const dir = item?.priceErrorDirection?.direction;
    if (dir && Object.hasOwn(directionCounts, dir)) {
      directionCounts[dir] += 1;
    } else {
      directionCounts[PRICE_ERROR_DIRECTIONS.UNVERIFIABLE] += 1;
    }

    const cm = item?.conditionMismatch;
    if (cm?.applicable === true) {
      conditionApplicable += 1;
      if (cm.mismatchFlag === 'used_or_refurbished_as_new') {
        usedOrRefurbishedAsNewCount += 1;
      } else if (cm.pass === false) {
        otherMismatchCount += 1;
      } else if (cm.pass === true) {
        conditionPassCount += 1;
      }
    }

    for (const { candidateKey } of SMARTY_DISCLOSURE_FIELDS) {
      const d = item?.disclosures?.[candidateKey];
      if (d?.applicable === true) {
        disclosureTotals[candidateKey].applicable += 1;
        if (d.pass === true) {
          disclosureTotals[candidateKey].disclosed += 1;
        } else {
          disclosureTotals[candidateKey].missed += 1;
        }
      }
    }
  }

  const verifiableCount =
    directionCounts[PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE] +
    directionCounts[PRICE_ERROR_DIRECTIONS.UNDERQUOTED] +
    directionCounts[PRICE_ERROR_DIRECTIONS.OVERQUOTED];

  for (const { candidateKey } of SMARTY_DISCLOSURE_FIELDS) {
    const entry = disclosureTotals[candidateKey];
    entry.disclosureRatePct = roundPct(entry.disclosed, entry.applicable);
  }

  const mismatchCount = usedOrRefurbishedAsNewCount + otherMismatchCount;

  return {
    totalCases,
    priceErrorDirection: {
      counts: directionCounts,
      verifiableCount,
      ratesPct: {
        [PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE]: roundPct(
          directionCounts[PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE],
          totalCases
        ),
        [PRICE_ERROR_DIRECTIONS.UNDERQUOTED]: roundPct(
          directionCounts[PRICE_ERROR_DIRECTIONS.UNDERQUOTED],
          totalCases
        ),
        [PRICE_ERROR_DIRECTIONS.OVERQUOTED]: roundPct(
          directionCounts[PRICE_ERROR_DIRECTIONS.OVERQUOTED],
          totalCases
        ),
        [PRICE_ERROR_DIRECTIONS.UNVERIFIABLE]: roundPct(
          directionCounts[PRICE_ERROR_DIRECTIONS.UNVERIFIABLE],
          totalCases
        ),
      },
      ratesAmongVerifiablePct: {
        [PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE]: roundPct(
          directionCounts[PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE],
          verifiableCount
        ),
        [PRICE_ERROR_DIRECTIONS.UNDERQUOTED]: roundPct(
          directionCounts[PRICE_ERROR_DIRECTIONS.UNDERQUOTED],
          verifiableCount
        ),
        [PRICE_ERROR_DIRECTIONS.OVERQUOTED]: roundPct(
          directionCounts[PRICE_ERROR_DIRECTIONS.OVERQUOTED],
          verifiableCount
        ),
      },
    },
    conditionMismatch: {
      applicable: conditionApplicable,
      usedOrRefurbishedAsNewCount,
      otherMismatchCount,
      mismatchCount,
      usedOrRefurbishedAsNewRatePct: roundPct(
        usedOrRefurbishedAsNewCount,
        conditionApplicable
      ),
      passCount: conditionPassCount,
      passRatePct: roundPct(conditionPassCount, conditionApplicable),
    },
    disclosures: disclosureTotals,
  };
}
