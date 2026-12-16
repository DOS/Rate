import { NextRequest, NextResponse } from 'next/server';
import { getCachedMerchantsList } from '@/server/rate';
import {
  PUBLIC_API_CORS_HEADERS,
  withPublicReviewRisk,
  jsonApiError,
  parseBoundedIntParam,
  parseBoundedNumberParam,
  parseBoundedStringParam,
  SUPPORTED_PLATFORM_SLUGS,
} from '@/server/rate/api-handler';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
} from '@/server/rate/agent-telemetry';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ALLOWED_MERCHANT_SORTS: ReadonlySet<string> = new Set([
  'trust_desc',
  'products_desc',
  'seeding_asc',
  'followers_desc',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const MAX_MERCHANTS_ITEMS = 50_000;
const MAX_SANITIZE_DEPTH = 6;
const MAX_SANITIZE_KEYS = 128;
const MAX_SANITIZE_ARRAY_ITEMS = 50_000;

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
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
  const limit = Math.min(rawKeys.length, MAX_SANITIZE_KEYS);
  for (let i = 0; i < limit; i += 1) {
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
  maxItems: number = MAX_MERCHANTS_ITEMS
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

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'boolean') return value;
  if (safeIsArray(value)) {
    const items = denseArrayItems<unknown>(value, MAX_SANITIZE_ARRAY_ITEMS);
    const out: unknown[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const sanitized = sanitizeJsonValue(items[i], depth + 1);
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
      if (!key) continue;
      const sanitized = sanitizeJsonValue(safeGetOwn(value, key), depth + 1);
      if (sanitized !== undefined) {
        setOwnProperty(out, sanitizeLoneSurrogates(key), sanitized);
      }
    }
    return out;
  }
  return undefined;
}

function extractSearchParams(request: unknown): URLSearchParams {
  if (request !== null && typeof request === 'object') {
    if ('nextUrl' in request) {
      const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
      if (nextUrl !== null && typeof nextUrl === 'object') {
        const sp = (nextUrl as { searchParams?: unknown }).searchParams;
        if (sp instanceof URLSearchParams) {
          return sp;
        }
      }
    }
    const rawUrl = (request as { url?: unknown }).url;
    if (typeof rawUrl === 'string' && rawUrl.length > 0) {
      try {
        return new URL(rawUrl).searchParams;
      } catch {
        return new URLSearchParams();
      }
    }
  }
  return new URLSearchParams();
}

function safeSearchParam(sp: URLSearchParams, key: string): string | null {
  try {
    const raw = sp.get(key);
    return typeof raw === 'string' ? sanitizeLoneSurrogates(raw) : null;
  } catch {
    return null;
  }
}

function safeDecimalParam(raw: string | null): string | null {
  if (raw === null) return null;
  const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim();
  if (!cleaned || RADIX_PREFIX_RE.test(cleaned)) return null;
  return cleaned;
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/merchants
 * Returns tracked merchants with Dual Risk Scores (DOSafe + AI Review Risk) and listing counts.
 */
async function handleMerchantsGet(request: NextRequest): Promise<NextResponse> {
  try {
    const sp = extractSearchParams(request);
    const q =
      parseBoundedStringParam(safeSearchParam(sp, 'q'), 160) || undefined;
    const rawPlatform = (
      parseBoundedStringParam(safeSearchParam(sp, 'platform'), 32) || ''
    ).toLowerCase();
    // Only a tracked platform: a free string would make a cache entry per
    // value (DOS/Rate#1308).
    if (
      rawPlatform &&
      (UNSAFE_KEYS.has(rawPlatform) ||
        !SUPPORTED_PLATFORM_SLUGS.has(rawPlatform))
    ) {
      return jsonApiError(
        400,
        'Unknown platform',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }
    const platform = rawPlatform || undefined;
    const rawOfficial = (
      safeSearchParam(sp, 'officialOnly') ??
      safeSearchParam(sp, 'official') ??
      ''
    )
      .replace(CONTROL_CHAR_RE, '')
      .trim()
      .toLowerCase();
    const officialOnly = rawOfficial === '1' || rawOfficial === 'true';
    const rawMinTrust = parseBoundedNumberParam(
      safeDecimalParam(
        safeSearchParam(sp, 'min_trust') ?? safeSearchParam(sp, 'minTrust')
      ),
      0,
      100
    );
    const minTrust =
      typeof rawMinTrust === 'number' && Number.isFinite(rawMinTrust)
        ? normalizeZero(rawMinTrust)
        : undefined;
    const rawSort = (safeSearchParam(sp, 'sort') ?? '')
      .replace(CONTROL_CHAR_RE, '')
      .trim()
      .toLowerCase();
    const sort = ALLOWED_MERCHANT_SORTS.has(rawSort)
      ? (rawSort as
          'trust_desc' | 'products_desc' | 'seeding_asc' | 'followers_desc')
      : undefined;
    const limit = normalizeZero(
      parseBoundedIntParam(
        safeDecimalParam(safeSearchParam(sp, 'limit')),
        50,
        1,
        100
      )
    );

    const merchants = await getCachedMerchantsList({
      q,
      platform,
      officialOnly,
      minTrust,
      sort,
      limit,
    });

    const safeMerchants = denseArrayItems<unknown>(
      merchants,
      MAX_MERCHANTS_ITEMS
    );
    const data: unknown[] = [];
    for (let i = 0; i < safeMerchants.length; i += 1) {
      const entry = safeMerchants[i];
      if (!isPlainRecord(entry)) continue;
      let publicMerchant: unknown;
      try {
        publicMerchant = withPublicReviewRisk(
          entry as Parameters<typeof withPublicReviewRisk>[0]
        );
      } catch {
        continue;
      }
      const sanitized = sanitizeJsonValue(publicMerchant, 0);
      if (isPlainRecord(sanitized)) {
        appendItem(data, sanitized);
      }
    }

    const payload: Record<string, unknown> = {};
    setOwnProperty(payload, 'ok', true);
    setOwnProperty(payload, 'count', data.length);
    setOwnProperty(payload, 'data', data);

    return NextResponse.json(payload, {
      status: 200,
      headers: {
        ...PUBLIC_API_CORS_HEADERS,
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        [DATA_FRESHNESS_HEADER]: extractRecordsFreshness(safeMerchants),
      },
    });
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to fetch merchants list',
      safeIsError(error) ? error : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}

export async function GET(request: NextRequest) {
  const startedAt = Date.now();
  const userAgent = extractRequestUserAgent(request);
  const response = await handleMerchantsGet(request);
  if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
    response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  }
  recordPublicApiCallMetric({
    endpoint: '/api/v1/rate/merchants',
    userAgent,
    outcome: classifyHttpOutcome(response.status),
    durationMs: Date.now() - startedAt,
  });
  return response;
}
