import { types } from 'node:util';
import { NextRequest, NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  hasUnsafeOwnKey,
  isPlainRecord,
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
  checkIntentMatchDeploymentQuota,
  matchShoppingIntent,
  resolveShoppingIntentOriginHeaders,
  validateIntentMatchRequest,
  type IntentMatchQuotaCheckResult,
} from '@/server/rate/shopping-intent';

const MAX_INTENT_MATCH_BODY_BYTES = 16_384;
const MAX_FRESHNESS_HEADER_LENGTH = 64;
const DEFAULT_RETRY_AFTER_SECONDS = 5;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 3_600;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const EXPOSED_INTENT_MATCH_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness';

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

function buildSafeBaseNoStoreHeaders(
  rawHeaders: Record<string, unknown>
): Record<string, string> {
  const out: Record<string, string> = {};
  let keys: string[];
  try {
    keys = Object.keys(rawHeaders);
  } catch {
    return { ...FALLBACK_NO_STORE_HEADERS };
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (
      UNSAFE_OBJECT_KEYS.has(key.toLowerCase()) ||
      !HTTP_HEADER_NAME_RE.test(key)
    ) {
      continue;
    }
    const lower = key.toLowerCase();
    if (
      lower === 'cache-control' ||
      lower === 'vary' ||
      lower === 'x-content-type-options'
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
    if (lower === 'access-control-allow-origin' && val.trim() === '*') {
      continue;
    }
    setSafeOwnProperty(out, key, val);
  }
  setSafeOwnProperty(out, 'Cache-Control', 'no-store');
  setSafeOwnProperty(out, 'Vary', 'Origin');
  setSafeOwnProperty(out, 'X-Content-Type-Options', 'nosniff');
  return out;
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
  raw: unknown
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
  const limitProp = readOwnPropSafe(raw, 'limit');
  const remainingProp = readOwnPropSafe(raw, 'remaining');
  const resetProp = readOwnPropSafe(raw, 'resetSeconds');
  if (!limitProp.ok || !remainingProp.ok || !resetProp.ok) {
    return null;
  }
  const scopeProp = readOwnPropSafe(raw, 'scope');
  if (!scopeProp.ok) {
    return null;
  }
  const safeScope: 'client' | 'deployment' | undefined =
    scopeProp.present &&
    (scopeProp.value === 'client' || scopeProp.value === 'deployment')
      ? scopeProp.value
      : undefined;
  const safeLimit =
    typeof limitProp.value === 'number' &&
    Number.isFinite(limitProp.value) &&
    limitProp.value >= 1
      ? Math.min(100_000, Math.floor(limitProp.value))
      : INTENT_MATCH_CLIENT_LIMIT_PER_MIN;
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
    quotaStoreUnavailable: unavailableProp.value === true,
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
  if (response.headers.get('Access-Control-Allow-Origin') === '*') {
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
      EXPOSED_INTENT_MATCH_HEADERS
    );
  }
  return response;
}

export async function OPTIONS(request?: NextRequest) {
  try {
    const cors = resolveShoppingIntentOriginHeaders(request, 'POST, OPTIONS');
    if (
      !isPlainRecord(cors) ||
      hasUnsafeOwnKey(cors) ||
      !isPlainRecord(cors.headers) ||
      hasUnsafeOwnKey(cors.headers)
    ) {
      throw new Error('Invalid CORS policy response');
    }
    const originProp = readOwnPropSafe(cors, 'origin');
    const allowedProp = readOwnPropSafe(cors, 'originAllowed');
    if (
      !originProp.ok ||
      !originProp.present ||
      (originProp.value !== null && typeof originProp.value !== 'string') ||
      !allowedProp.ok ||
      !allowedProp.present ||
      typeof allowedProp.value !== 'boolean'
    ) {
      throw new Error('Invalid CORS policy fields');
    }
    const corsHeaders = buildSafeBaseNoStoreHeaders(cors.headers);
    if (originProp.value !== null && !allowedProp.value) {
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
              ...corsHeaders,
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
      headers: corsHeaders,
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
 * POST /api/v1/rate/watchlist/intent-match
 * Enforces allowed first-party web Origin policy and a per-client (`20/min`) +
 * deployment budget (`240/min` via shared Runtime Cache or `60/min` degraded
 * single-instance budget when unconfigured locally; failing closed with HTTP 503
 * if a configured quota store fails), validates typed `ShoppingIntentCriteria`,
 * and executes zero-token live catalog matching under a bounded cached read budget.
 */
async function handleIntentMatchPost(
  request: NextRequest
): Promise<NextResponse> {
  let rateLimitCheck: IntentMatchQuotaCheckResult | null = null;
  let baseNoStoreHeaders: Record<string, string> = {
    ...FALLBACK_NO_STORE_HEADERS,
  };
  try {
    const cors = resolveShoppingIntentOriginHeaders(request, 'POST, OPTIONS');
    if (
      !isPlainRecord(cors) ||
      hasUnsafeOwnKey(cors) ||
      !isPlainRecord(cors.headers) ||
      hasUnsafeOwnKey(cors.headers)
    ) {
      throw new Error('Invalid CORS policy response');
    }
    const originProp = readOwnPropSafe(cors, 'origin');
    const allowedProp = readOwnPropSafe(cors, 'originAllowed');
    if (
      !originProp.ok ||
      !originProp.present ||
      (originProp.value !== null && typeof originProp.value !== 'string') ||
      !allowedProp.ok ||
      !allowedProp.present ||
      typeof allowedProp.value !== 'boolean'
    ) {
      throw new Error('Invalid CORS policy fields');
    }
    baseNoStoreHeaders = buildSafeBaseNoStoreHeaders(cors.headers);

    if (originProp.value !== null && !allowedProp.value) {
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

    const clientKey = extractClientRateLimitKey(safeRequestHeaders(request));
    const rawRateLimitCheck = await checkIntentMatchDeploymentQuota(clientKey);
    const normalizedRateLimit = normalizeRateLimitCheck(rawRateLimitCheck);
    if (!normalizedRateLimit) {
      return ensureFreshnessHeader(
        jsonApiError(
          503,
          'Shopping intent quota store temporarily unavailable',
          undefined,
          {
            ...baseNoStoreHeaders,
            ...buildPublicPolicyRateLimitHeaders(
              INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
              60
            ),
            'Retry-After': String(DEFAULT_RETRY_AFTER_SECONDS),
            [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
          },
          'SERVICE_UNAVAILABLE'
        )
      );
    }
    rateLimitCheck = normalizedRateLimit;

    if (!rateLimitCheck.allowed) {
      if (rateLimitCheck.quotaStoreUnavailable) {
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
      if (
        Object.hasOwn(rateLimitCheck, 'scope') &&
        rateLimitCheck.scope === 'deployment'
      ) {
        return ensureFreshnessHeader(
          rateLimitExceededResponse(
            'Shopping intent matching is temporarily at deployment capacity. Please retry shortly.',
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
          `Rate limit exceeded. Maximum ${INTENT_MATCH_CLIENT_LIMIT_PER_MIN} shopping intent match requests per minute.`,
          {
            ...baseNoStoreHeaders,
            [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
          },
          60,
          { ...rateLimitCheck, windowSeconds: 60 }
        )
      );
    }

    const rlHeaders = buildClientRateLimitHeaders(rateLimitCheck);
    const errorBaseHeaders: Record<string, string> = {
      ...baseNoStoreHeaders,
      ...rlHeaders,
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    };

    const bodyRead = await readBoundedJsonBody(
      request,
      MAX_INTENT_MATCH_BODY_BYTES
    );
    if (!isPlainRecord(bodyRead) || hasUnsafeOwnKey(bodyRead)) {
      return ensureFreshnessHeader(
        jsonApiError(
          500,
          'Failed to match shopping intent against catalog',
          undefined,
          errorBaseHeaders,
          'INTERNAL_ERROR'
        )
      );
    }
    const tooLargeProp = readOwnPropSafe(bodyRead, 'tooLarge');
    if (tooLargeProp.ok && tooLargeProp.value === true) {
      return ensureFreshnessHeader(payloadTooLargeResponse(errorBaseHeaders));
    }
    const valueProp = readOwnPropSafe(bodyRead, 'value');
    if (
      !valueProp.ok ||
      !valueProp.present ||
      valueProp.value === null ||
      valueProp.value === undefined
    ) {
      return ensureFreshnessHeader(
        jsonApiError(
          400,
          'Invalid JSON request body',
          undefined,
          errorBaseHeaders,
          'INVALID_QUERY'
        )
      );
    }

    const validated = validateIntentMatchRequest(valueProp.value);
    const result = await matchShoppingIntent(validated);
    if (!isPlainRecord(result) || hasUnsafeOwnKey(result)) {
      return ensureFreshnessHeader(
        jsonApiError(
          500,
          'Failed to match shopping intent against catalog',
          undefined,
          errorBaseHeaders,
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
          'Invalid shopping intent match request',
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
        'Failed to match shopping intent against catalog',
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
    response = await handleIntentMatchPost(request);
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
            : 'Failed to match shopping intent against catalog',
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
      endpoint: '/api/v1/rate/watchlist/intent-match',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
