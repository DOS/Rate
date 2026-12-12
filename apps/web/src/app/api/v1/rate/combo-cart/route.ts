import { NextRequest, NextResponse } from 'next/server';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  jsonApiError,
  type RateLimitCheckResult,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import {
  executeComboCartOptimization,
  parseComboCartQuery,
} from '@/server/rate/combo-cart';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_QUERY_PARAMS = 64;
const MAX_SANITIZE_DEPTH = 10;
const MAX_SANITIZE_ARRAY_ITEMS = 500;

const comboCartRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxBuckets: 5_000,
});

const NO_STORE_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function safeGetOwn(obj: unknown, key: string): unknown {
  if (UNSAFE_KEYS.has(key) || obj === null || typeof obj !== 'object') {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnRecordKeys(obj: Record<string, unknown>): string[] {
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'string' && !UNSAFE_KEYS.has(key)) {
      appendItem(out, key);
    }
  }
  return out;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number.parseInt(key, 10);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function denseArrayItems<T>(
  input: unknown,
  maxItems: number = MAX_SANITIZE_ARRAY_ITEMS
): T[] {
  const out: T[] = [];
  if (!safeIsArray(input)) return out;
  const len = safeArrayLength(input);
  if (len === 0) return out;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(input);
  } catch {
    return out;
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const k = ownKeys[i];
    if (typeof k === 'string' && isArrayIndexKey(k, len)) {
      appendItem(indices, Number.parseInt(k, 10));
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      entry = input[idx];
    } catch {
      continue;
    }
    if (entry !== undefined) {
      appendItem(out, entry as T);
    }
  }
  return out;
}

function safeRequestHeaders(request: NextRequest): Headers {
  try {
    const headers = request.headers;
    if (headers && typeof headers.get === 'function') {
      return headers;
    }
  } catch {
    // Fall back to empty headers for malformed or revoked request objects.
  }
  return new Headers();
}

function sanitizeSearchParams(
  rawParams: URLSearchParams | null | undefined
): URLSearchParams {
  const clean = new URLSearchParams();
  if (!rawParams || typeof rawParams.entries !== 'function') {
    return clean;
  }
  try {
    let count = 0;
    for (const [rawKey, rawVal] of rawParams.entries()) {
      if (count >= MAX_QUERY_PARAMS) break;
      count += 1;
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
      const key = sanitizeLoneSurrogates(rawKey);
      if (!key || UNSAFE_KEYS.has(key)) continue;
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return clean;
  }
  return clean;
}

function sanitizePayloadValue(value: unknown, depth: number = 0): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (safeIsArray(value)) {
    const dense = denseArrayItems<unknown>(value, MAX_SANITIZE_ARRAY_ITEMS);
    const out: unknown[] = [];
    for (let i = 0; i < dense.length; i += 1) {
      const sanitized = sanitizePayloadValue(dense[i], depth + 1);
      if (sanitized !== undefined) {
        appendItem(out, sanitized);
      }
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    const keys = safeOwnRecordKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
      const prop = safeGetOwn(value, key);
      if (prop === undefined) continue;
      const sanitized = sanitizePayloadValue(prop, depth + 1);
      if (sanitized !== undefined) {
        setOwnProperty(out, cleanKey, sanitized);
      }
    }
    return out;
  }
  return undefined;
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/combo-cart?items=slug1,slug2,...&officialOnly=0|1&minTrust=80&maxStores=3&shippingVnd=0&locale=vi|en|cs
 * Resolves 2 to 5 master product or Item slugs, runs single-store and bounded
 * multi-store combo cart optimization, and evaluates live verified safe merchant badges.
 */
export async function GET(request: NextRequest) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    const clientIp = extractClientRateLimitKey(safeRequestHeaders(request));
    rateLimitCheck = comboCartRateLimiter.check(clientIp);
    if (!rateLimitCheck.allowed) {
      return rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 60 combo-cart requests per minute.',
        NO_STORE_CORS_HEADERS,
        60,
        rateLimitCheck
      );
    }

    const searchParams = sanitizeSearchParams(
      new URL(request.url).searchParams
    );
    const parsedQuery = parseComboCartQuery(searchParams);
    if (
      !isPlainRecord(parsedQuery) ||
      !parsedQuery.ok ||
      safeGetOwn(parsedQuery, 'ok') !== true
    ) {
      const rawErr = isPlainRecord(parsedQuery)
        ? safeGetOwn(parsedQuery, 'error')
        : undefined;
      return NextResponse.json(
        {
          ok: false,
          error:
            typeof rawErr === 'string'
              ? sanitizeLoneSurrogates(rawErr)
              : 'Invalid combo-cart query',
          code: 'INVALID_QUERY',
        },
        {
          status: 400,
          headers: {
            ...NO_STORE_CORS_HEADERS,
            ...buildRateLimitHeaders(rateLimitCheck),
          },
        }
      );
    }

    const result = await executeComboCartOptimization(parsedQuery.value);
    if (!isPlainRecord(result) || safeGetOwn(result, 'ok') !== true) {
      const rawErr = isPlainRecord(result)
        ? safeGetOwn(result, 'error')
        : undefined;
      const rawCode = isPlainRecord(result)
        ? safeGetOwn(result, 'code')
        : undefined;
      return NextResponse.json(
        {
          ok: false,
          error:
            typeof rawErr === 'string'
              ? sanitizeLoneSurrogates(rawErr)
              : 'Failed to optimize combo cart',
          code:
            typeof rawCode === 'string'
              ? sanitizeLoneSurrogates(rawCode)
              : 'INVALID_QUERY',
        },
        {
          status: 400,
          headers: {
            ...NO_STORE_CORS_HEADERS,
            ...buildRateLimitHeaders(rateLimitCheck),
          },
        }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        data: sanitizePayloadValue(safeGetOwn(result, 'data')),
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          ...buildPublicPolicyRateLimitHeaders(rateLimitCheck.limit, 60),
          'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        },
      }
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to optimize combo cart',
      safeIsError(error) ? error : undefined,
      {
        ...NO_STORE_CORS_HEADERS,
        ...(rateLimitCheck
          ? buildRateLimitHeaders(rateLimitCheck)
          : buildPublicPolicyRateLimitHeaders(60, 60)),
      }
    );
  }
}
