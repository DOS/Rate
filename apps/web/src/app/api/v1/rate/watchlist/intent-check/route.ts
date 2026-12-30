import { types } from 'node:util';
import { NextRequest, NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  hasUnsafeOwnKey,
  isPlainRecord,
  safeIsArray,
  safeIsError,
  setSafeOwnProperty,
} from '@/lib/client-guards';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  startMonotonicTimer,
} from '@/server/rate/agent-telemetry';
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
} from '@/server/rate/api-handler';
import {
  INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
  MAX_SHOPPING_INTENT_CHECK_BATCH,
  checkIntentMatchDeploymentQuota,
  checkShoppingIntents,
  resolveShoppingIntentOriginHeaders,
  validateIntentCheckRequest,
  type IntentMatchQuotaCheckResult,
} from '@/server/rate/shopping-intent';

export const MAX_INTENT_CHECK_BODY_BYTES = 32_768;
export const INTENT_CHECK_INGRESS_LIMIT_PER_MIN = 60;

const MAX_FRESHNESS_HEADER_LENGTH = 64;
const DEFAULT_RETRY_AFTER_SECONDS = 5;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 3_600;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;

const intentCheckIngressRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: INTENT_CHECK_INGRESS_LIMIT_PER_MIN,
  maxBuckets: 5_000,
});

const EXPOSED_INTENT_CHECK_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness';

const FORBIDDEN_COPIED_CORS_HEADERS: ReadonlySet<string> = new Set([
  'cache-control',
  'vary',
  'access-control-expose-headers',
  DATA_FRESHNESS_HEADER.toLowerCase(),
  'set-cookie',
  'x-content-type-options',
]);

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

type CheckShoppingIntentsInput = Parameters<typeof checkShoppingIntents>[0];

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

function buildSafeBaseNoStoreHeaders(
  rawHeaders: Record<string, unknown>,
  allowOriginHeader: boolean
): Record<string, string> {
  const out: Record<string, string> = {};
  const seenLower = new Set<string>();
  let keys: string[];
  try {
    keys = Object.keys(rawHeaders);
  } catch {
    return {
      ...FALLBACK_NO_STORE_HEADERS,
      'Access-Control-Expose-Headers': EXPOSED_INTENT_CHECK_HEADERS,
    };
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
    if (!prop.ok || !prop.present || typeof prop.value !== 'string') {
      continue;
    }
    const val = prop.value;
    if (
      val.length === 0 ||
      val.length > MAX_COPIED_HEADER_VALUE_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(val) ||
      HAS_LONE_SURROGATE_RE.test(val) ||
      !PRINTABLE_ASCII_HEADER_VALUE_RE.test(val)
    ) {
      continue;
    }
    const trimmed = val.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (lower === 'access-control-allow-origin') {
      if (!allowOriginHeader || trimmed === '*' || trimmed.includes('*')) {
        continue;
      }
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
    EXPOSED_INTENT_CHECK_HEADERS
  );
  return out;
}

function resolveValidatedCors(request: NextRequest | undefined): {
  readonly headers: Record<string, string>;
  readonly origin: string | null;
  readonly originAllowed: boolean;
} {
  const cors = resolveShoppingIntentOriginHeaders(request, 'POST, OPTIONS');
  if (!isPlainRecord(cors) || hasUnsafeOwnKey(cors)) {
    throw new Error('Invalid CORS policy response');
  }
  const headersProp = readOwnPropSafe(cors, 'headers');
  const originProp = readOwnPropSafe(cors, 'origin');
  const allowedProp = readOwnPropSafe(cors, 'originAllowed');
  if (
    !headersProp.ok ||
    !headersProp.present ||
    !isPlainRecord(headersProp.value) ||
    hasUnsafeOwnKey(headersProp.value) ||
    !originProp.ok ||
    !originProp.present ||
    (originProp.value !== null && typeof originProp.value !== 'string') ||
    !allowedProp.ok ||
    !allowedProp.present ||
    typeof allowedProp.value !== 'boolean'
  ) {
    throw new Error('Invalid CORS policy fields');
  }
  const isWildcardOrigin =
    typeof originProp.value === 'string' &&
    (originProp.value.trim() === '*' || originProp.value.includes('*'));
  const originAllowed = allowedProp.value && !isWildcardOrigin;
  const allowOriginHeader = originProp.value !== null && originAllowed;
  return {
    headers: buildSafeBaseNoStoreHeaders(headersProp.value, allowOriginHeader),
    origin: originProp.value,
    originAllowed,
  };
}

function clampRetryAfterSeconds(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_RETRY_AFTER_SECONDS;
  }
  const rounded = Math.ceil(raw);
  if (!Number.isFinite(rounded) || rounded < MIN_RETRY_AFTER_SECONDS) {
    return DEFAULT_RETRY_AFTER_SECONDS;
  }
  return Math.min(MAX_RETRY_AFTER_SECONDS, rounded);
}

function sanitizeFreshnessHeaderValue(raw: unknown): string {
  if (typeof raw !== 'string') {
    return DATA_FRESHNESS_UNKNOWN;
  }
  if (
    raw.length === 0 ||
    raw.length > MAX_FRESHNESS_HEADER_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return DATA_FRESHNESS_UNKNOWN;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !PRINTABLE_ASCII_HEADER_VALUE_RE.test(trimmed)) {
    return DATA_FRESHNESS_UNKNOWN;
  }
  return trimmed;
}

function normalizeRateLimitCheck(
  raw: unknown,
  defaultLimit: number,
  checkQuotaStoreFlag: boolean
): IntentMatchQuotaCheckResult | null {
  if (!isPlainRecord(raw) || hasUnsafeOwnKey(raw)) {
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
  let quotaStoreUnavailable = false;
  if (checkQuotaStoreFlag) {
    const unavailableProp = readOwnPropSafe(raw, 'quotaStoreUnavailable');
    if (!unavailableProp.ok) {
      return null;
    }
    if (
      unavailableProp.present &&
      unavailableProp.value !== undefined &&
      typeof unavailableProp.value !== 'boolean'
    ) {
      return null;
    }
    quotaStoreUnavailable = unavailableProp.value === true;
  }
  const limitProp = readOwnPropSafe(raw, 'limit');
  const remainingProp = readOwnPropSafe(raw, 'remaining');
  const resetProp = readOwnPropSafe(raw, 'resetSeconds');
  if (!limitProp.ok || !remainingProp.ok || !resetProp.ok) {
    return null;
  }
  let safeScope: 'client' | 'deployment' | undefined;
  if (checkQuotaStoreFlag) {
    const scopeProp = readOwnPropSafe(raw, 'scope');
    if (!scopeProp.ok) {
      return null;
    }
    if (
      scopeProp.present &&
      (scopeProp.value === 'client' || scopeProp.value === 'deployment')
    ) {
      safeScope = scopeProp.value;
    }
  }
  const safeLimit =
    typeof limitProp.value === 'number' &&
    Number.isFinite(limitProp.value) &&
    limitProp.value >= 1
      ? Math.min(100_000, Math.floor(limitProp.value))
      : defaultLimit;
  const safeRemaining =
    typeof remainingProp.value === 'number' &&
    Number.isFinite(remainingProp.value)
      ? Math.max(0, Math.min(safeLimit, Math.floor(remainingProp.value)))
      : 0;
  const safeResetSeconds = clampRetryAfterSeconds(resetProp.value);
  return {
    allowed: allowedProp.value,
    limit: safeLimit,
    remaining: safeRemaining,
    resetSeconds: safeResetSeconds,
    quotaStoreUnavailable,
    ...(safeScope ? { scope: safeScope } : {}),
  };
}

function buildClientRateLimitHeaders(
  rateLimitCheck: IntentMatchQuotaCheckResult
): Record<string, string> {
  const headers = buildRateLimitHeaders(rateLimitCheck);
  return {
    ...headers,
    'RateLimit-Policy': `${headers['RateLimit-Limit']};w=60`,
  };
}

function normalizeValidatedIntentCheckRequest(
  raw: unknown
): CheckShoppingIntentsInput | null {
  if (!isPlainRecord(raw) || hasUnsafeOwnKey(raw)) {
    return null;
  }
  const intentsProp = readOwnPropSafe(raw, 'intents');
  if (
    !intentsProp.ok ||
    !intentsProp.present ||
    !safeIsArray(intentsProp.value) ||
    hasUnsafeOwnKey(intentsProp.value)
  ) {
    return null;
  }
  let rawLen: unknown;
  try {
    rawLen = intentsProp.value.length;
  } catch {
    return null;
  }
  if (
    typeof rawLen !== 'number' ||
    !Number.isSafeInteger(rawLen) ||
    rawLen < 1 ||
    rawLen > MAX_SHOPPING_INTENT_CHECK_BATCH
  ) {
    return null;
  }
  const snapshotIntents: Array<{
    readonly id?: string;
    readonly criteria: CheckShoppingIntentsInput['intents'][number]['criteria'];
  }> = [];
  for (let i = 0; i < rawLen; i += 1) {
    const elemProp = readOwnArrayElementSafe(intentsProp.value, i);
    if (
      !elemProp.ok ||
      !elemProp.present ||
      !isPlainRecord(elemProp.value) ||
      hasUnsafeOwnKey(elemProp.value)
    ) {
      return null;
    }
    const criteriaProp = readOwnPropSafe(elemProp.value, 'criteria');
    if (
      !criteriaProp.ok ||
      !criteriaProp.present ||
      !isPlainRecord(criteriaProp.value) ||
      hasUnsafeOwnKey(criteriaProp.value)
    ) {
      return null;
    }
    const idProp = readOwnPropSafe(elemProp.value, 'id');
    if (
      !idProp.ok ||
      (idProp.present &&
        idProp.value !== undefined &&
        typeof idProp.value !== 'string')
    ) {
      return null;
    }
    const safeItem: Record<string, unknown> = {};
    if (idProp.present && typeof idProp.value === 'string') {
      setSafeOwnProperty(safeItem, 'id', idProp.value);
    }
    setSafeOwnProperty(safeItem, 'criteria', criteriaProp.value);
    appendItem(
      snapshotIntents,
      safeItem as {
        readonly id?: string;
        readonly criteria: CheckShoppingIntentsInput['intents'][number]['criteria'];
      }
    );
  }

  const localeProp = readOwnPropSafe(raw, 'locale');
  if (
    !localeProp.ok ||
    (localeProp.present &&
      localeProp.value !== undefined &&
      typeof localeProp.value !== 'string')
  ) {
    return null;
  }
  const limitProp = readOwnPropSafe(raw, 'limit');
  if (
    !limitProp.ok ||
    (limitProp.present &&
      limitProp.value !== undefined &&
      (typeof limitProp.value !== 'number' ||
        !Number.isSafeInteger(limitProp.value) ||
        limitProp.value < 1))
  ) {
    return null;
  }

  const normalized: Record<string, unknown> = {};
  setSafeOwnProperty(normalized, 'intents', snapshotIntents);
  if (localeProp.present && localeProp.value !== undefined) {
    setSafeOwnProperty(normalized, 'locale', localeProp.value);
  }
  if (limitProp.present && limitProp.value !== undefined) {
    setSafeOwnProperty(normalized, 'limit', limitProp.value);
  }
  return normalized as unknown as CheckShoppingIntentsInput;
}

function safeRequestHeaders(request: NextRequest | Request): Headers {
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

function safeIsRateDataUnavailableError(
  value: unknown
): value is RateDataUnavailableError {
  try {
    if (value instanceof RateDataUnavailableError) {
      return true;
    }
    if (!safeIsError(value) && !types.isNativeError(value)) {
      return false;
    }
    if (!Object.hasOwn(value, 'name')) {
      return false;
    }
    const desc = Object.getOwnPropertyDescriptor(value, 'name');
    return (
      Boolean(desc) &&
      Object.hasOwn(desc!, 'value') &&
      desc!.value === 'RateDataUnavailableError'
    );
  } catch {
    return false;
  }
}

function ensureFreshnessHeader(
  response: NextResponse,
  omitRateLimitHeaders = false
): NextResponse {
  const existingFreshness = response.headers.get(DATA_FRESHNESS_HEADER);
  if (
    typeof existingFreshness !== 'string' ||
    sanitizeFreshnessHeaderValue(existingFreshness) !== existingFreshness
  ) {
    response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  }
  const existingAcao = response.headers.get('Access-Control-Allow-Origin');
  if (
    existingAcao !== null &&
    (existingAcao.trim() === '*' || existingAcao.includes('*'))
  ) {
    response.headers.delete('Access-Control-Allow-Origin');
  }
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('Vary', 'Origin');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  if (omitRateLimitHeaders) {
    if (!response.headers.has('Access-Control-Expose-Headers')) {
      response.headers.set(
        'Access-Control-Expose-Headers',
        'Retry-After, X-Rate-Data-Freshness'
      );
    }
  } else {
    response.headers.set(
      'Access-Control-Expose-Headers',
      EXPOSED_INTENT_CHECK_HEADERS
    );
  }
  return response;
}

function quotaUnavailableResponse(
  baseNoStoreHeaders: Record<string, string>,
  rateLimitCheck: IntentMatchQuotaCheckResult
): NextResponse {
  return ensureFreshnessHeader(
    jsonApiError(
      503,
      'Shopping intent quota store temporarily unavailable',
      undefined,
      {
        ...baseNoStoreHeaders,
        ...buildClientRateLimitHeaders(rateLimitCheck),
        'Retry-After': String(
          clampRetryAfterSeconds(rateLimitCheck.resetSeconds)
        ),
        [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
      },
      'SERVICE_UNAVAILABLE'
    )
  );
}

function quotaExceededResponse(
  baseNoStoreHeaders: Record<string, string>,
  rateLimitCheck: IntentMatchQuotaCheckResult
): NextResponse {
  if (
    Object.hasOwn(rateLimitCheck, 'scope') &&
    rateLimitCheck.scope === 'deployment'
  ) {
    return ensureFreshnessHeader(
      rateLimitExceededResponse(
        'Shopping intent checking is temporarily at deployment capacity. Please retry shortly.',
        {
          ...baseNoStoreHeaders,
          [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
        },
        60,
        {
          omitRateLimitHeaders: true,
          resetSeconds: rateLimitCheck.resetSeconds,
        }
      ),
      true
    );
  }
  return ensureFreshnessHeader(
    rateLimitExceededResponse(
      `Rate limit exceeded. Maximum ${INTENT_MATCH_CLIENT_LIMIT_PER_MIN} shopping intent match units per minute.`,
      {
        ...baseNoStoreHeaders,
        [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
      },
      60,
      { ...rateLimitCheck, windowSeconds: 60 }
    )
  );
}

export async function OPTIONS(request?: NextRequest) {
  try {
    const cors = resolveValidatedCors(request);
    if (cors.origin !== null && !cors.originAllowed) {
      return ensureFreshnessHeader(
        NextResponse.json(
          {
            ok: false,
            error: 'Origin not allowed',
            code: 'ORIGIN_NOT_ALLOWED',
          },
          {
            status: 403,
            headers: {
              ...cors.headers,
              [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
            },
          }
        )
      );
    }
    const policyHeaders = buildPublicPolicyRateLimitHeaders(
      INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
      60
    );
    const response = new NextResponse(null, {
      status: 204,
      headers: cors.headers,
    });
    for (const key of Object.keys(policyHeaders)) {
      const value = policyHeaders[key];
      if (typeof value === 'string') {
        response.headers.set(key, value);
      }
    }
    response.headers.set('X-Content-Type-Options', 'nosniff');
    return response;
  } catch {
    return ensureFreshnessHeader(
      NextResponse.json(
        {
          ok: false,
          error: 'Internal server error',
          code: 'INTERNAL_ERROR',
        },
        {
          status: 500,
          headers: {
            ...FALLBACK_NO_STORE_HEADERS,
            [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
          },
        }
      )
    );
  }
}

/**
 * POST /api/v1/rate/watchlist/intent-check
 * Batch-evaluates 1 to 5 saved `ShoppingIntentCriteria` items at zero LLM token
 * cost, reusing `matchShoppingIntent()` with shared per-request memoized catalog
 * reads and deterministic `dealSignature` values. Enforces allowed first-party
 * web `Origin` headers, a 32 KB max body guard, and shared quota accounting
 * (`1` unit per evaluated intent against the `20/min` client + `240/min`
 * deployment budget). Always responds with `Cache-Control: no-store`.
 */
async function handleIntentCheckPost(
  request: NextRequest
): Promise<NextResponse> {
  let rateLimitCheck: IntentMatchQuotaCheckResult | null = null;
  let baseNoStoreHeaders: Record<string, string> = {
    ...FALLBACK_NO_STORE_HEADERS,
  };
  try {
    const cors = resolveValidatedCors(request);
    baseNoStoreHeaders = cors.headers;

    if (cors.origin !== null && !cors.originAllowed) {
      return ensureFreshnessHeader(
        NextResponse.json(
          {
            ok: false,
            error: 'Origin not allowed',
            code: 'ORIGIN_NOT_ALLOWED',
          },
          {
            status: 403,
            headers: {
              ...baseNoStoreHeaders,
              [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
            },
          }
        )
      );
    }

    const unconsumedErrorHeaders: Record<string, string> = {
      ...baseNoStoreHeaders,
      ...buildPublicPolicyRateLimitHeaders(
        INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
        60
      ),
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    };

    const clientKey = extractClientRateLimitKey(safeRequestHeaders(request));
    const rawIngressCheck = intentCheckIngressRateLimiter.check(clientKey);
    const ingressCheck = normalizeRateLimitCheck(
      rawIngressCheck,
      INTENT_CHECK_INGRESS_LIMIT_PER_MIN,
      false
    );
    if (!ingressCheck) {
      return ensureFreshnessHeader(
        jsonApiError(
          503,
          'Shopping intent quota store temporarily unavailable',
          undefined,
          {
            ...unconsumedErrorHeaders,
            'Retry-After': String(DEFAULT_RETRY_AFTER_SECONDS),
          },
          'SERVICE_UNAVAILABLE'
        )
      );
    }
    if (!ingressCheck.allowed) {
      return ensureFreshnessHeader(
        rateLimitExceededResponse(
          `Rate limit exceeded. Maximum ${INTENT_CHECK_INGRESS_LIMIT_PER_MIN} shopping intent check requests per minute.`,
          {
            ...baseNoStoreHeaders,
            [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
          },
          60,
          { ...ingressCheck, windowSeconds: 60 }
        )
      );
    }

    const bodyRead = await readBoundedJsonBody(
      request,
      MAX_INTENT_CHECK_BODY_BYTES
    );
    if (!isPlainRecord(bodyRead) || hasUnsafeOwnKey(bodyRead)) {
      return ensureFreshnessHeader(
        jsonApiError(
          500,
          'Failed to check shopping intents against catalog',
          undefined,
          unconsumedErrorHeaders,
          'INTERNAL_ERROR'
        )
      );
    }
    const tooLargeProp = readOwnPropSafe(bodyRead, 'tooLarge');
    if (
      !tooLargeProp.ok ||
      (tooLargeProp.present && typeof tooLargeProp.value !== 'boolean')
    ) {
      return ensureFreshnessHeader(
        jsonApiError(
          500,
          'Failed to check shopping intents against catalog',
          undefined,
          unconsumedErrorHeaders,
          'INTERNAL_ERROR'
        )
      );
    }
    if (tooLargeProp.value === true) {
      return ensureFreshnessHeader(
        payloadTooLargeResponse(unconsumedErrorHeaders)
      );
    }
    const valueProp = readOwnPropSafe(bodyRead, 'value');
    if (!valueProp.ok) {
      return ensureFreshnessHeader(
        jsonApiError(
          500,
          'Failed to check shopping intents against catalog',
          undefined,
          unconsumedErrorHeaders,
          'INTERNAL_ERROR'
        )
      );
    }
    if (
      !valueProp.present ||
      valueProp.value === null ||
      valueProp.value === undefined
    ) {
      return ensureFreshnessHeader(
        jsonApiError(
          400,
          'Invalid JSON request body',
          undefined,
          unconsumedErrorHeaders,
          'INVALID_QUERY'
        )
      );
    }

    const rawValidated = validateIntentCheckRequest(valueProp.value);
    const validated = normalizeValidatedIntentCheckRequest(rawValidated);
    if (!validated) {
      return ensureFreshnessHeader(
        jsonApiError(
          500,
          'Failed to check shopping intents against catalog',
          undefined,
          unconsumedErrorHeaders,
          'INTERNAL_ERROR'
        )
      );
    }

    const rawRateLimitCheck = await checkIntentMatchDeploymentQuota(clientKey, {
      cost: validated.intents.length,
    });
    const normalizedRateLimit = normalizeRateLimitCheck(
      rawRateLimitCheck,
      INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
      true
    );
    if (!normalizedRateLimit) {
      return ensureFreshnessHeader(
        jsonApiError(
          503,
          'Shopping intent quota store temporarily unavailable',
          undefined,
          {
            ...unconsumedErrorHeaders,
            'Retry-After': String(DEFAULT_RETRY_AFTER_SECONDS),
          },
          'SERVICE_UNAVAILABLE'
        )
      );
    }
    rateLimitCheck = normalizedRateLimit;

    if (!rateLimitCheck.allowed) {
      if (rateLimitCheck.quotaStoreUnavailable) {
        return quotaUnavailableResponse(baseNoStoreHeaders, rateLimitCheck);
      }
      return quotaExceededResponse(baseNoStoreHeaders, rateLimitCheck);
    }

    const rlHeaders = buildClientRateLimitHeaders(rateLimitCheck);
    const result = await checkShoppingIntents(validated);
    if (!isPlainRecord(result) || hasUnsafeOwnKey(result)) {
      return ensureFreshnessHeader(
        jsonApiError(
          500,
          'Failed to check shopping intents against catalog',
          undefined,
          {
            ...baseNoStoreHeaders,
            ...rlHeaders,
            [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
          },
          'INTERNAL_ERROR'
        )
      );
    }

    const freshnessProp = readOwnPropSafe(result, 'freshness');
    const freshness =
      freshnessProp.ok && freshnessProp.present
        ? sanitizeFreshnessHeaderValue(freshnessProp.value)
        : DATA_FRESHNESS_UNKNOWN;

    return ensureFreshnessHeader(
      NextResponse.json(
        {
          ok: true,
          data: result,
        },
        {
          status: 200,
          headers: {
            ...baseNoStoreHeaders,
            ...rlHeaders,
            [DATA_FRESHNESS_HEADER]: freshness,
          },
        }
      )
    );
  } catch (error) {
    const errorHeaders: Record<string, string> = {
      ...baseNoStoreHeaders,
      ...(rateLimitCheck
        ? buildClientRateLimitHeaders(rateLimitCheck)
        : buildPublicPolicyRateLimitHeaders(
            INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
            60
          )),
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    };
    if (safeIsPublicApiError(error)) {
      return ensureFreshnessHeader(
        jsonApiError(
          400,
          'Invalid shopping intent batch check request',
          error,
          errorHeaders,
          'INVALID_QUERY'
        )
      );
    }
    if (safeIsRateDataUnavailableError(error)) {
      return ensureFreshnessHeader(
        jsonApiError(
          503,
          'Catalog or live offer data temporarily unavailable',
          undefined,
          {
            ...errorHeaders,
            'Retry-After': String(DEFAULT_RETRY_AFTER_SECONDS),
          },
          'SERVICE_UNAVAILABLE'
        )
      );
    }
    return ensureFreshnessHeader(
      jsonApiError(
        500,
        'Failed to check shopping intents against catalog',
        undefined,
        errorHeaders,
        'INTERNAL_ERROR'
      )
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
    response = await handleIntentCheckPost(request);
  } catch (error) {
    const isUnavailable = safeIsRateDataUnavailableError(error);
    const fallbackHeaders: Record<string, string> = {
      ...FALLBACK_NO_STORE_HEADERS,
      ...buildPublicPolicyRateLimitHeaders(
        INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
        60
      ),
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
      ...(isUnavailable
        ? { 'Retry-After': String(DEFAULT_RETRY_AFTER_SECONDS) }
        : {}),
    };
    response = ensureFreshnessHeader(
      NextResponse.json(
        {
          ok: false,
          error: isUnavailable
            ? 'Catalog or live offer data temporarily unavailable'
            : 'Failed to check shopping intents against catalog',
          code: isUnavailable ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR',
        },
        {
          status: isUnavailable ? 503 : 500,
          headers: Object.entries(fallbackHeaders),
        }
      )
    );
  }

  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
  } catch {
    // Never let freshness header enforcement reject a built response.
  }

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/watchlist/intent-check',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
