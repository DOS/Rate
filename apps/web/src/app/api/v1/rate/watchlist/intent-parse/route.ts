import { NextRequest, NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  hasUnsafeOwnKey,
  isPlainRecord,
  safeIsArray,
  setSafeOwnProperty,
} from '@/lib/client-guards';
import {
  classifyHttpOutcome,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  startMonotonicTimer,
} from '@/server/rate/agent-telemetry';
import type {
  ShoppingIntentCriteria,
  ShoppingIntentParsePayload,
  ShoppingIntentSummaryChip,
  ShoppingIntentSummaryKind,
} from '@/lib/shopping-intent-types';
import {
  BoundedSlidingWindowRateLimiter,
  PublicApiError,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  jsonApiError,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';
import {
  parseShoppingIntent,
  resolveShoppingIntentOriginHeaders,
  validateIntentParseRequest,
} from '@/server/rate/shopping-intent';

const MAX_INTENT_PARSE_BODY_BYTES = 8_192;
const INTENT_PARSE_LIMIT_PER_MIN = 60;
const INTENT_PARSE_WINDOW_SECONDS = 60;
const MAX_INTENT_QUERY_CHARS = 300;
const MAX_PAYLOAD_SCAN_DEPTH = 16;
const MAX_PAYLOAD_SCAN_NODES = 512;
const MAX_PARSED_ARRAY_ITEMS = 64;
const DEFAULT_RETRY_AFTER_SECONDS = 5;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 3_600;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const POSITIVE_INT_HEADER_RE = /^[1-9]\d*$/;
const NON_NEGATIVE_INT_HEADER_RE = /^\d+$/;
const RATE_LIMIT_POLICY_HEADER_RE = /^[1-9]\d*;w=[1-9]\d*$/;

const EXPOSED_INTENT_PARSE_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';

const FORBIDDEN_COPIED_CORS_HEADERS: ReadonlySet<string> = new Set([
  'cache-control',
  'vary',
  'set-cookie',
  'access-control-expose-headers',
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'ratelimit-policy',
  'retry-after',
  'content-type',
  'content-length',
  'transfer-encoding',
  'x-content-type-options',
]);

const ALLOWED_RATE_LIMIT_HEADER_NAMES: ReadonlySet<string> = new Set([
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'ratelimit-policy',
]);

const VALID_SUMMARY_CHIP_KINDS: ReadonlySet<string> = new Set([
  'category',
  'budget',
  'ram',
  'storage',
  'brand',
  'trusted',
  'deal',
  'rating',
  'keyword',
]);

const intentParseRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: INTENT_PARSE_LIMIT_PER_MIN,
  maxBuckets: 5_000,
});

const FALLBACK_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'no-store',
    Vary: 'Origin',
    'X-Content-Type-Options': 'nosniff',
  });

type SafePropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

interface NormalizedRateLimitCheck extends RateLimitCheckResult {
  readonly retryAfterSeconds: number;
}

interface ValidatedIntentParseInput {
  readonly query: string;
  readonly locale: 'vi' | 'en';
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && !hasUnsafeOwnKey(value, UNSAFE_OBJECT_KEYS);
}

function readOwnPropSafe(
  record: Record<string, unknown>,
  key: string
): SafePropRead {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    if (!Object.hasOwn(record, key)) {
      return { ok: true, present: false, value: undefined };
    }
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc) {
      return { ok: false };
    }
    if (Object.hasOwn(desc, 'value')) {
      return { ok: true, present: true, value: desc.value };
    }
    if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
      return { ok: true, present: true, value: desc.get.call(record) };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function readOwnArrayElementSafe(
  arr: readonly unknown[],
  index: number
): SafePropRead {
  const key = String(index);
  try {
    if (!Object.hasOwn(arr, key)) {
      return { ok: true, present: false, value: undefined };
    }
    const desc = Object.getOwnPropertyDescriptor(arr, key);
    if (!desc) {
      return { ok: false };
    }
    if (Object.hasOwn(desc, 'value')) {
      return { ok: true, present: true, value: desc.value };
    }
    if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
      return { ok: true, present: true, value: desc.get.call(arr) };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function isSafeHeaderValue(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (
    value.length === 0 ||
    value.length > MAX_COPIED_HEADER_VALUE_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(value) ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    !PRINTABLE_ASCII_HEADER_VALUE_RE.test(value)
  ) {
    return false;
  }
  return value.trim().length > 0;
}

function buildSafeBaseNoStoreHeaders(
  rawHeaders: Record<string, unknown>,
  allowOriginHeader: boolean,
  expectedOrigin: string | null
): Record<string, string> {
  const out: Record<string, string> = {};
  const seenLower = new Set<string>();
  let keys: string[];
  try {
    keys = Object.keys(rawHeaders);
  } catch {
    setSafeOwnProperty(out, 'Cache-Control', 'no-store');
    setSafeOwnProperty(out, 'Vary', 'Origin');
    setSafeOwnProperty(out, 'X-Content-Type-Options', 'nosniff');
    setSafeOwnProperty(
      out,
      'Access-Control-Expose-Headers',
      EXPOSED_INTENT_PARSE_HEADERS
    );
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const lower = key.toLowerCase();
    if (
      UNSAFE_OBJECT_KEYS.has(lower) ||
      !HTTP_HEADER_NAME_RE.test(key) ||
      FORBIDDEN_COPIED_CORS_HEADERS.has(lower) ||
      seenLower.has(lower)
    ) {
      continue;
    }
    const prop = readOwnPropSafe(rawHeaders, key);
    if (!prop.ok || !prop.present || !isSafeHeaderValue(prop.value)) {
      continue;
    }
    const trimmed = prop.value.trim();
    if (lower === 'access-control-allow-origin') {
      if (
        !allowOriginHeader ||
        trimmed === '*' ||
        trimmed.includes('*') ||
        (expectedOrigin !== null && trimmed !== expectedOrigin)
      ) {
        continue;
      }
    }
    if (lower === 'access-control-allow-credentials' && !allowOriginHeader) {
      continue;
    }
    seenLower.add(lower);
    setSafeOwnProperty(out, key, trimmed);
  }
  setSafeOwnProperty(out, 'Cache-Control', 'no-store');
  setSafeOwnProperty(out, 'Vary', 'Origin');
  setSafeOwnProperty(out, 'X-Content-Type-Options', 'nosniff');
  setSafeOwnProperty(
    out,
    'Access-Control-Expose-Headers',
    EXPOSED_INTENT_PARSE_HEADERS
  );
  return out;
}

function resolveValidatedCors(request: NextRequest | undefined): {
  readonly headers: Record<string, string>;
  readonly origin: string | null;
  readonly originAllowed: boolean;
} {
  const cors: unknown = resolveShoppingIntentOriginHeaders(
    request,
    'POST, OPTIONS'
  );
  if (!isStrictPlainRecord(cors)) {
    throw new Error('Invalid CORS policy response');
  }
  const headersProp = readOwnPropSafe(cors, 'headers');
  const originProp = readOwnPropSafe(cors, 'origin');
  const allowedProp = readOwnPropSafe(cors, 'originAllowed');
  if (
    !headersProp.ok ||
    !headersProp.present ||
    !isStrictPlainRecord(headersProp.value) ||
    !originProp.ok ||
    !originProp.present ||
    (originProp.value !== null && typeof originProp.value !== 'string') ||
    !allowedProp.ok ||
    !allowedProp.present ||
    typeof allowedProp.value !== 'boolean'
  ) {
    throw new Error('Invalid CORS policy fields');
  }

  let normalizedOrigin: string | null = null;
  let originAllowed = allowedProp.value;
  if (typeof originProp.value === 'string') {
    if (!isSafeHeaderValue(originProp.value)) {
      normalizedOrigin = originProp.value;
      originAllowed = false;
    } else {
      const trimmedOrigin = originProp.value.trim();
      normalizedOrigin = trimmedOrigin;
      if (trimmedOrigin === '*' || trimmedOrigin.includes('*')) {
        originAllowed = false;
      }
    }
  }

  const allowOriginHeader = normalizedOrigin !== null && originAllowed;
  return {
    headers: buildSafeBaseNoStoreHeaders(
      headersProp.value,
      allowOriginHeader,
      allowOriginHeader ? normalizedOrigin : null
    ),
    origin: normalizedOrigin,
    originAllowed,
  };
}

function clampRetryAfterSeconds(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return fallback;
  }
  const rounded = Math.ceil(raw);
  if (!Number.isFinite(rounded) || rounded < MIN_RETRY_AFTER_SECONDS) {
    return fallback;
  }
  return Math.min(MAX_RETRY_AFTER_SECONDS, rounded);
}

function normalizeRateLimitCheck(
  raw: unknown
): NormalizedRateLimitCheck | null {
  if (!isStrictPlainRecord(raw)) {
    return null;
  }
  const allowedProp = readOwnPropSafe(raw, 'allowed');
  if (
    !allowedProp.ok ||
    !allowedProp.present ||
    typeof allowedProp.value !== 'boolean'
  ) {
    return null;
  }
  const limitProp = readOwnPropSafe(raw, 'limit');
  const remainingProp = readOwnPropSafe(raw, 'remaining');
  const resetProp = readOwnPropSafe(raw, 'resetSeconds');
  const retryAfterProp = readOwnPropSafe(raw, 'retryAfterSeconds');
  if (
    !limitProp.ok ||
    !remainingProp.ok ||
    !resetProp.ok ||
    !retryAfterProp.ok
  ) {
    return null;
  }

  const safeLimit =
    typeof limitProp.value === 'number' &&
    Number.isFinite(limitProp.value) &&
    limitProp.value >= 1
      ? Math.min(100_000, Math.floor(limitProp.value))
      : INTENT_PARSE_LIMIT_PER_MIN;
  const safeRemaining =
    typeof remainingProp.value === 'number' &&
    Number.isFinite(remainingProp.value)
      ? Math.max(0, Math.min(safeLimit, Math.floor(remainingProp.value)))
      : 0;
  const safeResetSeconds = clampRetryAfterSeconds(
    resetProp.value,
    DEFAULT_RETRY_AFTER_SECONDS
  );
  const safeRetryAfterSeconds = clampRetryAfterSeconds(
    retryAfterProp.value,
    safeResetSeconds
  );

  return {
    allowed: allowedProp.value,
    limit: safeLimit,
    remaining: safeRemaining,
    resetSeconds: safeResetSeconds,
    retryAfterSeconds: safeRetryAfterSeconds,
  };
}

function isValidRateLimitHeaderValue(lowerKey: string, value: string): boolean {
  if (lowerKey === 'ratelimit-remaining') {
    return NON_NEGATIVE_INT_HEADER_RE.test(value);
  }
  if (lowerKey === 'ratelimit-policy') {
    return RATE_LIMIT_POLICY_HEADER_RE.test(value);
  }
  return POSITIVE_INT_HEADER_RE.test(value);
}

function safeBuildRateLimitHeaders(
  rateLimitCheck: NormalizedRateLimitCheck | null
): Record<string, string> {
  const fallbackLimit = rateLimitCheck
    ? rateLimitCheck.limit
    : INTENT_PARSE_LIMIT_PER_MIN;
  const fallbackRemaining = rateLimitCheck
    ? rateLimitCheck.remaining
    : INTENT_PARSE_LIMIT_PER_MIN;
  const fallbackReset = rateLimitCheck
    ? rateLimitCheck.resetSeconds
    : INTENT_PARSE_WINDOW_SECONDS;
  const fallbackPolicy = `${fallbackLimit};w=${INTENT_PARSE_WINDOW_SECONDS}`;

  let rawHeaders: unknown;
  try {
    rawHeaders = rateLimitCheck
      ? buildRateLimitHeaders(rateLimitCheck)
      : buildPublicPolicyRateLimitHeaders(
          INTENT_PARSE_LIMIT_PER_MIN,
          INTENT_PARSE_WINDOW_SECONDS
        );
  } catch {
    rawHeaders = null;
  }

  const out: Record<string, string> = {};
  const seenLower = new Set<string>();
  if (isStrictPlainRecord(rawHeaders)) {
    let keys: string[];
    try {
      keys = Object.keys(rawHeaders);
    } catch {
      keys = [];
    }
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      const lower = key.toLowerCase();
      if (
        !ALLOWED_RATE_LIMIT_HEADER_NAMES.has(lower) ||
        seenLower.has(lower) ||
        !HTTP_HEADER_NAME_RE.test(key)
      ) {
        continue;
      }
      const prop = readOwnPropSafe(rawHeaders, key);
      if (!prop.ok || !prop.present || !isSafeHeaderValue(prop.value)) {
        continue;
      }
      const trimmed = prop.value.trim();
      if (!isValidRateLimitHeaderValue(lower, trimmed)) {
        continue;
      }
      seenLower.add(lower);
      setSafeOwnProperty(out, key, trimmed);
    }
  }

  if (!seenLower.has('ratelimit-limit')) {
    setSafeOwnProperty(out, 'RateLimit-Limit', String(fallbackLimit));
  }
  if (!seenLower.has('ratelimit-remaining')) {
    setSafeOwnProperty(out, 'RateLimit-Remaining', String(fallbackRemaining));
  }
  if (!seenLower.has('ratelimit-reset')) {
    setSafeOwnProperty(out, 'RateLimit-Reset', String(fallbackReset));
  }
  if (!seenLower.has('ratelimit-policy')) {
    setSafeOwnProperty(out, 'RateLimit-Policy', fallbackPolicy);
  }
  return out;
}

function mergeSafeResponseHeaders(
  baseNoStoreHeaders: Record<string, string>,
  rlHeaders: Record<string, string>,
  allowOriginEcho: boolean,
  expectedOrigin: string | null
): Record<string, string> {
  const merged = buildSafeBaseNoStoreHeaders(
    baseNoStoreHeaders,
    allowOriginEcho,
    allowOriginEcho ? expectedOrigin : null
  );
  let rlKeys: string[];
  try {
    rlKeys = Object.keys(rlHeaders);
  } catch {
    rlKeys = [];
  }
  for (let i = 0; i < rlKeys.length; i += 1) {
    const key = rlKeys[i]!;
    const lower = key.toLowerCase();
    if (!ALLOWED_RATE_LIMIT_HEADER_NAMES.has(lower)) {
      continue;
    }
    const prop = readOwnPropSafe(rlHeaders, key);
    if (!prop.ok || !prop.present || !isSafeHeaderValue(prop.value)) {
      continue;
    }
    setSafeOwnProperty(merged, key, prop.value.trim());
  }
  setSafeOwnProperty(merged, 'Cache-Control', 'no-store');
  setSafeOwnProperty(merged, 'Vary', 'Origin');
  setSafeOwnProperty(merged, 'X-Content-Type-Options', 'nosniff');
  setSafeOwnProperty(
    merged,
    'Access-Control-Expose-Headers',
    EXPOSED_INTENT_PARSE_HEADERS
  );
  return merged;
}

function sanitizeIntentParseRequestBody(
  raw: unknown
): Record<string, unknown> | null {
  if (!isStrictPlainRecord(raw)) {
    return null;
  }
  const snapshot: Record<string, unknown> = {};
  const seen = new WeakSet<object>();
  const stack: Array<{ readonly node: object; readonly depth: number }> = [
    { node: raw, depth: 0 },
  ];
  let visited = 0;

  while (stack.length > 0) {
    const current = stack.pop()!;
    const { node, depth } = current;
    if (seen.has(node)) {
      continue;
    }
    seen.add(node);
    visited += 1;
    if (visited > MAX_PAYLOAD_SCAN_NODES) {
      return null;
    }
    if (hasUnsafeOwnKey(node)) {
      return null;
    }
    let ownKeys: string[];
    try {
      ownKeys = Object.getOwnPropertyNames(node);
    } catch {
      return null;
    }
    const isArr = safeIsArray(node);
    for (let i = 0; i < ownKeys.length; i += 1) {
      const key = ownKeys[i]!;
      if (isArr && key === 'length') {
        continue;
      }
      if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
        return null;
      }
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(node, key);
      } catch {
        return null;
      }
      if (!desc) {
        continue;
      }
      let child: unknown;
      try {
        if (Object.hasOwn(desc, 'value')) {
          child = desc.value;
        } else if (
          Object.hasOwn(desc, 'get') &&
          typeof desc.get === 'function'
        ) {
          child = desc.get.call(node);
        } else {
          return null;
        }
      } catch {
        return null;
      }
      if (depth === 0 && Object.hasOwn(desc, 'enumerable') && desc.enumerable) {
        setSafeOwnProperty(snapshot, key, child);
      }
      if (child !== null && typeof child === 'object') {
        if (depth >= MAX_PAYLOAD_SCAN_DEPTH) {
          return null;
        }
        appendItem(stack, { node: child, depth: depth + 1 });
      }
    }
  }

  return snapshot;
}

function normalizeValidatedIntentParseRequest(
  raw: unknown
): ValidatedIntentParseInput | null {
  if (!isStrictPlainRecord(raw)) {
    return null;
  }
  const queryProp = readOwnPropSafe(raw, 'query');
  const localeProp = readOwnPropSafe(raw, 'locale');
  if (
    !queryProp.ok ||
    !queryProp.present ||
    typeof queryProp.value !== 'string' ||
    queryProp.value.length === 0 ||
    queryProp.value.length > MAX_INTENT_QUERY_CHARS ||
    queryProp.value.trim().length === 0 ||
    HAS_CONTROL_CHAR_RE.test(queryProp.value) ||
    HAS_LONE_SURROGATE_RE.test(queryProp.value)
  ) {
    return null;
  }
  if (
    !localeProp.ok ||
    !localeProp.present ||
    (localeProp.value !== 'vi' && localeProp.value !== 'en')
  ) {
    return null;
  }
  return {
    query: queryProp.value,
    locale: localeProp.value,
  };
}

function normalizeDenseStringArray(raw: unknown): string[] | null {
  if (!safeIsArray(raw) || hasUnsafeOwnKey(raw)) {
    return null;
  }
  let rawLen: unknown;
  try {
    rawLen = raw.length;
  } catch {
    return null;
  }
  if (
    typeof rawLen !== 'number' ||
    !Number.isSafeInteger(rawLen) ||
    rawLen < 0 ||
    rawLen > MAX_PARSED_ARRAY_ITEMS
  ) {
    return null;
  }
  const out: string[] = [];
  for (let i = 0; i < rawLen; i += 1) {
    const elem = readOwnArrayElementSafe(raw, i);
    if (
      !elem.ok ||
      !elem.present ||
      typeof elem.value !== 'string' ||
      HAS_CONTROL_CHAR_RE.test(elem.value) ||
      HAS_LONE_SURROGATE_RE.test(elem.value)
    ) {
      return null;
    }
    appendItem(out, elem.value);
  }
  return out;
}

function readOptionalFiniteNonNegative(
  record: Record<string, unknown>,
  key: string,
  maxValue?: number
):
  | { readonly ok: true; readonly value: number | null }
  | { readonly ok: false } {
  const prop = readOwnPropSafe(record, key);
  if (!prop.ok || !prop.present) {
    return { ok: false };
  }
  if (prop.value === null) {
    return { ok: true, value: null };
  }
  if (
    typeof prop.value !== 'number' ||
    !Number.isFinite(prop.value) ||
    prop.value < 0 ||
    (maxValue !== undefined && prop.value > maxValue)
  ) {
    return { ok: false };
  }
  return { ok: true, value: Object.is(prop.value, -0) ? 0 : prop.value };
}

function normalizeParsedIntentPayload(
  raw: unknown
): ShoppingIntentParsePayload | null {
  if (!isStrictPlainRecord(raw)) {
    return null;
  }
  const queryProp = readOwnPropSafe(raw, 'query');
  const localeProp = readOwnPropSafe(raw, 'locale');
  const criteriaProp = readOwnPropSafe(raw, 'criteria');
  const chipsProp = readOwnPropSafe(raw, 'summaryChips');
  if (
    !queryProp.ok ||
    !queryProp.present ||
    typeof queryProp.value !== 'string' ||
    queryProp.value.length > MAX_INTENT_QUERY_CHARS ||
    HAS_CONTROL_CHAR_RE.test(queryProp.value) ||
    HAS_LONE_SURROGATE_RE.test(queryProp.value) ||
    !localeProp.ok ||
    !localeProp.present ||
    (localeProp.value !== 'vi' && localeProp.value !== 'en') ||
    !criteriaProp.ok ||
    !criteriaProp.present ||
    !isStrictPlainRecord(criteriaProp.value) ||
    !chipsProp.ok ||
    !chipsProp.present ||
    !safeIsArray(chipsProp.value) ||
    hasUnsafeOwnKey(chipsProp.value)
  ) {
    return null;
  }

  const rawCriteria = criteriaProp.value;
  const categoryProp = readOwnPropSafe(rawCriteria, 'categorySlug');
  if (
    !categoryProp.ok ||
    !categoryProp.present ||
    (categoryProp.value !== null &&
      (typeof categoryProp.value !== 'string' ||
        categoryProp.value.length === 0 ||
        HAS_CONTROL_CHAR_RE.test(categoryProp.value) ||
        HAS_LONE_SURROGATE_RE.test(categoryProp.value)))
  ) {
    return null;
  }
  const minPrice = readOptionalFiniteNonNegative(rawCriteria, 'minPriceVnd');
  const maxPrice = readOptionalFiniteNonNegative(rawCriteria, 'maxPriceVnd');
  const minRam = readOptionalFiniteNonNegative(rawCriteria, 'minRamGb');
  const minStorage = readOptionalFiniteNonNegative(rawCriteria, 'minStorageGb');
  const minStars = readOptionalFiniteNonNegative(rawCriteria, 'minStars5', 5);
  const trustedProp = readOwnPropSafe(rawCriteria, 'trustedMerchantsOnly');
  const genuineProp = readOwnPropSafe(rawCriteria, 'genuineDealsOnly');
  const brandsProp = readOwnPropSafe(rawCriteria, 'brands');
  const keywordsProp = readOwnPropSafe(rawCriteria, 'keywords');
  if (
    !minPrice.ok ||
    !maxPrice.ok ||
    !minRam.ok ||
    !minStorage.ok ||
    !minStars.ok ||
    !trustedProp.ok ||
    !trustedProp.present ||
    typeof trustedProp.value !== 'boolean' ||
    !genuineProp.ok ||
    !genuineProp.present ||
    typeof genuineProp.value !== 'boolean' ||
    !brandsProp.ok ||
    !brandsProp.present ||
    !keywordsProp.ok ||
    !keywordsProp.present
  ) {
    return null;
  }
  const brands = normalizeDenseStringArray(brandsProp.value);
  const keywords = normalizeDenseStringArray(keywordsProp.value);
  if (!brands || !keywords) {
    return null;
  }

  let chipsLen: unknown;
  try {
    chipsLen = chipsProp.value.length;
  } catch {
    return null;
  }
  if (
    typeof chipsLen !== 'number' ||
    !Number.isSafeInteger(chipsLen) ||
    chipsLen < 0 ||
    chipsLen > MAX_PARSED_ARRAY_ITEMS
  ) {
    return null;
  }
  const summaryChips: ShoppingIntentSummaryChip[] = [];
  for (let i = 0; i < chipsLen; i += 1) {
    const elem = readOwnArrayElementSafe(chipsProp.value, i);
    if (!elem.ok || !elem.present || !isStrictPlainRecord(elem.value)) {
      return null;
    }
    const keyProp = readOwnPropSafe(elem.value, 'key');
    const kindProp = readOwnPropSafe(elem.value, 'kind');
    const labelProp = readOwnPropSafe(elem.value, 'label');
    if (
      !keyProp.ok ||
      !keyProp.present ||
      typeof keyProp.value !== 'string' ||
      keyProp.value.length === 0 ||
      HAS_CONTROL_CHAR_RE.test(keyProp.value) ||
      HAS_LONE_SURROGATE_RE.test(keyProp.value) ||
      !kindProp.ok ||
      !kindProp.present ||
      typeof kindProp.value !== 'string' ||
      !VALID_SUMMARY_CHIP_KINDS.has(kindProp.value) ||
      !labelProp.ok ||
      !labelProp.present ||
      typeof labelProp.value !== 'string' ||
      labelProp.value.length === 0 ||
      HAS_CONTROL_CHAR_RE.test(labelProp.value) ||
      HAS_LONE_SURROGATE_RE.test(labelProp.value)
    ) {
      return null;
    }
    const safeChip: Record<string, unknown> = {};
    setSafeOwnProperty(safeChip, 'key', keyProp.value);
    setSafeOwnProperty(
      safeChip,
      'kind',
      kindProp.value as ShoppingIntentSummaryKind
    );
    setSafeOwnProperty(safeChip, 'label', labelProp.value);
    appendItem(summaryChips, safeChip as unknown as ShoppingIntentSummaryChip);
  }

  const safeCriteria: Record<string, unknown> = {};
  setSafeOwnProperty(
    safeCriteria,
    'categorySlug',
    categoryProp.value as ShoppingIntentCriteria['categorySlug']
  );
  setSafeOwnProperty(safeCriteria, 'minPriceVnd', minPrice.value);
  setSafeOwnProperty(safeCriteria, 'maxPriceVnd', maxPrice.value);
  setSafeOwnProperty(safeCriteria, 'minRamGb', minRam.value);
  setSafeOwnProperty(safeCriteria, 'minStorageGb', minStorage.value);
  setSafeOwnProperty(safeCriteria, 'brands', brands);
  setSafeOwnProperty(safeCriteria, 'trustedMerchantsOnly', trustedProp.value);
  setSafeOwnProperty(safeCriteria, 'genuineDealsOnly', genuineProp.value);
  setSafeOwnProperty(safeCriteria, 'minStars5', minStars.value);
  setSafeOwnProperty(safeCriteria, 'keywords', keywords);

  const safePayload: Record<string, unknown> = {};
  setSafeOwnProperty(safePayload, 'query', queryProp.value);
  setSafeOwnProperty(safePayload, 'locale', localeProp.value);
  setSafeOwnProperty(
    safePayload,
    'criteria',
    safeCriteria as unknown as ShoppingIntentCriteria
  );
  setSafeOwnProperty(safePayload, 'summaryChips', summaryChips);
  return safePayload as unknown as ShoppingIntentParsePayload;
}

function safeRequestHeaders(
  request: NextRequest | Request | undefined
): Headers {
  try {
    const headers = request?.headers;
    if (headers && typeof headers.get === 'function') {
      return headers;
    }
  } catch {
    // Fall back to empty headers for malformed or revoked request objects.
  }
  return new Headers();
}

function safeIsPublicApiError(value: unknown): value is PublicApiError {
  try {
    return value instanceof PublicApiError;
  } catch {
    return false;
  }
}

function toSafePublicApiError(value: unknown): PublicApiError | undefined {
  if (!safeIsPublicApiError(value)) {
    return undefined;
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(value, 'message');
    let rawMessage: unknown;
    if (desc) {
      if (Object.hasOwn(desc, 'value')) {
        rawMessage = desc.value;
      } else if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
        rawMessage = desc.get.call(value);
      } else {
        return undefined;
      }
    } else {
      rawMessage = value.message;
    }
    if (typeof rawMessage !== 'string') {
      return undefined;
    }
    return new PublicApiError(rawMessage);
  } catch {
    return undefined;
  }
}

function isUsableResponse(value: unknown): value is NextResponse {
  try {
    if (!value || typeof value !== 'object') {
      return false;
    }
    const headers = (value as NextResponse).headers;
    return (
      Boolean(headers) &&
      typeof headers.get === 'function' &&
      typeof headers.set === 'function' &&
      typeof headers.delete === 'function'
    );
  } catch {
    return false;
  }
}

function ensureIntentParseHeaders(
  response: NextResponse,
  allowOriginEcho: boolean,
  expectedOrigin: string | null = null
): NextResponse {
  const existingAcao = response.headers.get('Access-Control-Allow-Origin');
  if (existingAcao !== null) {
    const trimmed = existingAcao.trim();
    const invalidAcao =
      !allowOriginEcho ||
      trimmed.length === 0 ||
      trimmed === '*' ||
      trimmed.includes('*') ||
      !isSafeHeaderValue(trimmed) ||
      (expectedOrigin !== null && trimmed !== expectedOrigin);
    if (invalidAcao) {
      response.headers.delete('Access-Control-Allow-Origin');
    }
  }
  if (!allowOriginEcho) {
    response.headers.delete('Access-Control-Allow-Credentials');
  }
  response.headers.delete('Set-Cookie');
  if (response.headers.get('Access-Control-Allow-Methods') === 'GET, OPTIONS') {
    response.headers.delete('Access-Control-Allow-Methods');
  }
  if (
    response.headers.get('Access-Control-Allow-Headers') ===
    'Content-Type, Authorization, X-Rate-Extension-Version'
  ) {
    response.headers.delete('Access-Control-Allow-Headers');
  }
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('Vary', 'Origin');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set(
    'Access-Control-Expose-Headers',
    EXPOSED_INTENT_PARSE_HEADERS
  );
  return response;
}

function safeJsonApiError(
  status: number,
  fallbackMessage: string,
  err: unknown,
  headers: Record<string, string>,
  allowOriginEcho: boolean,
  expectedOrigin: string | null,
  code?: string
): NextResponse {
  const safeErr =
    err !== undefined && status < 500 ? toSafePublicApiError(err) : undefined;
  const resolvedCode =
    typeof code === 'string' && code.trim() !== ''
      ? code.trim()
      : status === 400
        ? 'INVALID_QUERY'
        : status === 503
          ? 'SERVICE_UNAVAILABLE'
          : status >= 500
            ? 'INTERNAL_ERROR'
            : undefined;
  try {
    const res = jsonApiError(
      status,
      fallbackMessage,
      safeErr,
      headers,
      resolvedCode
    );
    if (isUsableResponse(res)) {
      return ensureIntentParseHeaders(res, allowOriginEcho, expectedOrigin);
    }
  } catch {
    // Fall back to direct JSON error response below.
  }
  const fallbackBody: { ok: false; error: string; code?: string } = {
    ok: false,
    error: fallbackMessage,
    ...(resolvedCode ? { code: resolvedCode } : {}),
  };
  return ensureIntentParseHeaders(
    NextResponse.json(fallbackBody, {
      status,
      headers,
    }),
    allowOriginEcho,
    expectedOrigin
  );
}

export async function OPTIONS(request?: NextRequest) {
  try {
    const cors = resolveValidatedCors(request);
    if (!cors.originAllowed) {
      return ensureIntentParseHeaders(
        NextResponse.json(
          {
            ok: false,
            error: 'Origin not allowed',
            code: 'ORIGIN_NOT_ALLOWED',
          },
          { status: 403, headers: cors.headers }
        ),
        false,
        null
      );
    }
    const allowOriginEcho = cors.origin !== null && cors.originAllowed;
    const rlHeaders = safeBuildRateLimitHeaders(null);
    const optionsHeaders = mergeSafeResponseHeaders(
      cors.headers,
      rlHeaders,
      allowOriginEcho,
      allowOriginEcho ? cors.origin : null
    );
    return ensureIntentParseHeaders(
      new NextResponse(null, {
        status: 204,
        headers: optionsHeaders,
      }),
      allowOriginEcho,
      allowOriginEcho ? cors.origin : null
    );
  } catch {
    return ensureIntentParseHeaders(
      NextResponse.json(
        {
          ok: false,
          error: 'Internal server error',
          code: 'INTERNAL_ERROR',
        },
        {
          status: 500,
          headers: { ...FALLBACK_NO_STORE_HEADERS },
        }
      ),
      false,
      null
    );
  }
}

/**
 * POST /api/v1/rate/watchlist/intent-parse
 * Deterministically parses a Vietnamese or English natural-language
 * shopping goal into typed `ShoppingIntentCriteria` and localized summary chips
 * at zero LLM token cost. Rejects untrusted cross-origin browser requests and
 * unsupported non-VND currencies.
 */
async function handleIntentParsePost(
  request: NextRequest
): Promise<NextResponse> {
  let rateLimitCheck: NormalizedRateLimitCheck | null = null;
  let baseNoStoreHeaders: Record<string, string> = {
    ...FALLBACK_NO_STORE_HEADERS,
    'Access-Control-Expose-Headers': EXPOSED_INTENT_PARSE_HEADERS,
  };
  let allowOriginEcho = false;
  let expectedOrigin: string | null = null;
  try {
    const cors = resolveValidatedCors(request);
    baseNoStoreHeaders = cors.headers;
    allowOriginEcho = cors.origin !== null && cors.originAllowed;
    expectedOrigin = allowOriginEcho ? cors.origin : null;

    if (!cors.originAllowed) {
      return ensureIntentParseHeaders(
        NextResponse.json(
          {
            ok: false,
            error: 'Origin not allowed',
            code: 'ORIGIN_NOT_ALLOWED',
          },
          { status: 403, headers: baseNoStoreHeaders }
        ),
        false,
        null
      );
    }

    const clientKey = extractClientRateLimitKey(safeRequestHeaders(request));
    const rawRateLimitCheck: unknown = intentParseRateLimiter.check(clientKey);
    const normalizedRateLimit = normalizeRateLimitCheck(rawRateLimitCheck);
    if (!normalizedRateLimit) {
      const rlHeaders = safeBuildRateLimitHeaders(null);
      const errorHeaders = mergeSafeResponseHeaders(
        baseNoStoreHeaders,
        rlHeaders,
        allowOriginEcho,
        expectedOrigin
      );
      return safeJsonApiError(
        500,
        'Failed to parse shopping intent',
        undefined,
        errorHeaders,
        allowOriginEcho,
        expectedOrigin
      );
    }
    rateLimitCheck = normalizedRateLimit;

    if (!rateLimitCheck.allowed) {
      const rlRes = rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 60 shopping intent parse requests per minute.',
        baseNoStoreHeaders,
        rateLimitCheck.retryAfterSeconds,
        {
          ...rateLimitCheck,
          windowSeconds: INTENT_PARSE_WINDOW_SECONDS,
        }
      );
      if (!isUsableResponse(rlRes)) {
        throw new Error('Malformed rate limit exceeded response');
      }
      rlRes.headers.set(
        'Retry-After',
        String(rateLimitCheck.retryAfterSeconds)
      );
      return ensureIntentParseHeaders(rlRes, allowOriginEcho, expectedOrigin);
    }

    const rlHeaders = safeBuildRateLimitHeaders(rateLimitCheck);
    const responseHeaders = mergeSafeResponseHeaders(
      baseNoStoreHeaders,
      rlHeaders,
      allowOriginEcho,
      expectedOrigin
    );

    const bodyRead: unknown = await readBoundedJsonBody(
      request,
      MAX_INTENT_PARSE_BODY_BYTES
    );
    if (!isStrictPlainRecord(bodyRead)) {
      return safeJsonApiError(
        500,
        'Failed to parse shopping intent',
        undefined,
        responseHeaders,
        allowOriginEcho,
        expectedOrigin
      );
    }
    const tooLargeProp = readOwnPropSafe(bodyRead, 'tooLarge');
    if (
      !tooLargeProp.ok ||
      (tooLargeProp.present && typeof tooLargeProp.value !== 'boolean')
    ) {
      return safeJsonApiError(
        500,
        'Failed to parse shopping intent',
        undefined,
        responseHeaders,
        allowOriginEcho,
        expectedOrigin
      );
    }
    if (tooLargeProp.value === true) {
      const tooLargeRes = payloadTooLargeResponse(responseHeaders);
      if (!isUsableResponse(tooLargeRes)) {
        throw new Error('Malformed payload too large response');
      }
      return ensureIntentParseHeaders(
        tooLargeRes,
        allowOriginEcho,
        expectedOrigin
      );
    }
    const valueProp = readOwnPropSafe(bodyRead, 'value');
    if (!valueProp.ok) {
      return safeJsonApiError(
        500,
        'Failed to parse shopping intent',
        undefined,
        responseHeaders,
        allowOriginEcho,
        expectedOrigin
      );
    }
    if (
      !valueProp.present ||
      valueProp.value === null ||
      valueProp.value === undefined
    ) {
      return safeJsonApiError(
        400,
        'Invalid JSON request body',
        undefined,
        responseHeaders,
        allowOriginEcho,
        expectedOrigin
      );
    }

    const sanitizedBody = sanitizeIntentParseRequestBody(valueProp.value);
    if (!sanitizedBody) {
      return safeJsonApiError(
        400,
        'Request body must be a JSON object',
        undefined,
        responseHeaders,
        allowOriginEcho,
        expectedOrigin
      );
    }

    const rawValidated: unknown = validateIntentParseRequest(sanitizedBody);
    const validated = normalizeValidatedIntentParseRequest(rawValidated);
    if (!validated) {
      return safeJsonApiError(
        500,
        'Failed to parse shopping intent',
        undefined,
        responseHeaders,
        allowOriginEcho,
        expectedOrigin
      );
    }

    const rawData: unknown = parseShoppingIntent(
      validated.query,
      validated.locale
    );
    const data = normalizeParsedIntentPayload(rawData);
    if (!data) {
      return safeJsonApiError(
        500,
        'Failed to parse shopping intent',
        undefined,
        responseHeaders,
        allowOriginEcho,
        expectedOrigin
      );
    }

    return ensureIntentParseHeaders(
      NextResponse.json(
        {
          ok: true,
          data,
        },
        {
          status: 200,
          headers: responseHeaders,
        }
      ),
      allowOriginEcho,
      expectedOrigin
    );
  } catch (error) {
    const rlHeaders = safeBuildRateLimitHeaders(rateLimitCheck);
    const errorHeaders = mergeSafeResponseHeaders(
      baseNoStoreHeaders,
      rlHeaders,
      allowOriginEcho,
      expectedOrigin
    );
    if (safeIsPublicApiError(error)) {
      return safeJsonApiError(
        400,
        'Invalid shopping intent parse request',
        error,
        errorHeaders,
        allowOriginEcho,
        expectedOrigin
      );
    }
    return safeJsonApiError(
      500,
      'Failed to parse shopping intent',
      undefined,
      errorHeaders,
      allowOriginEcho,
      expectedOrigin
    );
  }
}

export async function POST(request: NextRequest) {
  const readElapsedMs = startMonotonicTimer();

  let userAgent: string | null = null;
  try {
    const rawUa = extractRequestUserAgent(request);
    userAgent = typeof rawUa === 'string' ? rawUa : null;
  } catch {
    userAgent = null;
  }

  let response: NextResponse;
  try {
    response = await handleIntentParsePost(request);
  } catch {
    response = ensureIntentParseHeaders(
      NextResponse.json(
        {
          ok: false,
          error: 'Failed to parse shopping intent',
          code: 'INTERNAL_ERROR',
        },
        {
          status: 500,
          headers: { ...FALLBACK_NO_STORE_HEADERS },
        }
      ),
      false,
      null
    );
  }

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/watchlist/intent-parse',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
