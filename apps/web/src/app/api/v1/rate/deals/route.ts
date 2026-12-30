import { NextRequest, NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { getCrossPlatformDealRadarWithStatus } from '../../../../../server/rate/deals';
import type { CanonicalCategorySlug } from '../../../../../lib/rate-api';
import {
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
} from '../../../../../lib/rate-domain-core';
import { localizedDealProductName } from '@/lib/product-display-title';
import type { SupportedRateLocale } from '@/lib/rate-i18n';
import {
  PUBLIC_API_CORS_HEADERS,
  SUPPORTED_PLATFORM_SLUGS,
  jsonApiError,
  parseBoundedIntParam,
  parseBoundedStringParam,
} from '@/server/rate/api-handler';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  startMonotonicTimer,
} from '@/server/rate/agent-telemetry';
import { parseApiDisplayLocale } from '../display-name';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
  sliceUtf16Safe,
} from '@/lib/client-guards';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_HEADER_VALUE_LENGTH = 256;
const MAX_LOCALE_PARAM_LENGTH = 64;
const MAX_DEAL_LIST_ITEMS = 250;

const VALID_CATEGORIES = new Set<CanonicalCategorySlug>([
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'credit-cards',
  'supplements',
  'cosmetics',
  'mother-baby',
  'monitors',
  'cameras',
  'vps-hosting',
]);

const VALID_PLATFORMS = SUPPORTED_PLATFORM_SLUGS;

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
};

type ExtractedSearchParams =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'error'; readonly error: unknown };

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function safeGetOwn(obj: unknown, key: string): unknown {
  if (isUnsafeKey(key) || obj === null || typeof obj !== 'object') {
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
    if (typeof key === 'string' && !isUnsafeKey(key)) {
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
  maxItems: number = MAX_DEAL_LIST_ITEMS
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

function hasNonObjectProtoProp(obj: object, key: string): boolean {
  let cur: object | null = obj;
  while (cur !== null && cur !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

function copyBoundedSearchParams(
  rawParams: unknown
):
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'unreadable' } {
  if (
    rawParams === null ||
    typeof rawParams !== 'object' ||
    safeIsArray(rawParams)
  ) {
    return { kind: 'unreadable' };
  }
  let entriesFn: unknown;
  try {
    entriesFn = (rawParams as { entries?: unknown }).entries;
  } catch {
    return { kind: 'unreadable' };
  }
  if (typeof entriesFn !== 'function') {
    return { kind: 'unreadable' };
  }

  const clean = new URLSearchParams();
  let count = 0;
  let totalChars = 0;
  try {
    const iterator = (entriesFn as (this: unknown) => Iterable<unknown>).call(
      rawParams
    );
    if (
      iterator === null ||
      iterator === undefined ||
      typeof (iterator as { [Symbol.iterator]?: unknown })[Symbol.iterator] !==
        'function'
    ) {
      return { kind: 'unreadable' };
    }
    for (const entry of iterator) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { kind: 'invalid_url' };
      }
      if (!safeIsArray(entry) || entry.length < 2) {
        return { kind: 'unreadable' };
      }
      const rawKey = entry[0];
      const rawVal = entry[1];
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return { kind: 'unreadable' };
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      const key = sanitizeLoneSurrogates(rawKey);
      if (!key || isUnsafeKey(key)) continue;
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

function extractDealsSearchParams(request: unknown): ExtractedSearchParams {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    return { kind: 'error', error: new TypeError('Invalid request object') };
  }

  let hasNextUrl = false;
  try {
    hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');
  } catch (error) {
    return { kind: 'error', error };
  }

  if (hasNextUrl) {
    let nextUrl: unknown;
    try {
      nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    } catch (error) {
      return { kind: 'error', error };
    }

    if (
      nextUrl !== null &&
      typeof nextUrl === 'object' &&
      !safeIsArray(nextUrl)
    ) {
      try {
        if (hasNonObjectProtoProp(nextUrl, 'href')) {
          const href = (nextUrl as { href?: unknown }).href;
          if (
            typeof href === 'string' &&
            href.length > MAX_REQUEST_URL_LENGTH
          ) {
            return { kind: 'invalid_url' };
          }
        }
      } catch {
        // Fall back to searchParams or request.url if nextUrl.href throws.
      }

      try {
        if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
          const sp = (nextUrl as { searchParams?: unknown }).searchParams;
          const copied = copyBoundedSearchParams(sp);
          if (copied.kind === 'ok' || copied.kind === 'invalid_url') {
            return copied;
          }
        }
      } catch {
        // Fall back to request.url when nextUrl.searchParams throws.
      }
    }
  }

  let hasUrl = false;
  try {
    hasUrl = hasNonObjectProtoProp(request, 'url');
  } catch (error) {
    return { kind: 'error', error };
  }

  if (hasUrl) {
    let rawUrl: unknown;
    try {
      rawUrl = (request as { url?: unknown }).url;
    } catch (error) {
      return { kind: 'error', error };
    }
    if (typeof rawUrl === 'string' && rawUrl.length > 0) {
      if (rawUrl.length > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      try {
        const cleanedUrl = sanitizeLoneSurrogates(rawUrl);
        const parsed =
          cleanedUrl.startsWith('/') && !cleanedUrl.startsWith('//')
            ? new URL(cleanedUrl, 'https://rate.vn')
            : new URL(cleanedUrl);
        const copied = copyBoundedSearchParams(parsed.searchParams);
        if (copied.kind === 'ok') {
          return copied;
        }
        return { kind: 'invalid_url' };
      } catch {
        return { kind: 'invalid_url' };
      }
    }
  }

  return { kind: 'ok', params: new URLSearchParams() };
}

function safeSearchParam(sp: URLSearchParams, key: string): string | null {
  try {
    const raw = sp.get(key);
    return typeof raw === 'string' ? sanitizeLoneSurrogates(raw) : null;
  } catch {
    return null;
  }
}

function safeDisplayLocale(searchParams: URLSearchParams): SupportedRateLocale {
  try {
    const fromParam = safeSearchParam(searchParams, 'locale');
    if (fromParam === null) {
      return 'vi';
    }
    const bounded = sliceUtf16Safe(fromParam, MAX_LOCALE_PARAM_LENGTH);
    const synthetic = Object.create(null) as { url: string };
    synthetic.url = `https://rate.vn/api/v1/rate/deals?locale=${encodeURIComponent(bounded)}`;
    return parseApiDisplayLocale(synthetic as unknown as Request);
  } catch {
    return 'vi';
  }
}

function isSafeHeaderValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_HEADER_VALUE_LENGTH &&
    !HAS_CONTROL_CHAR_RE.test(value) &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    PRINTABLE_ASCII_HEADER_VALUE_RE.test(value)
  );
}

function safeExtractRecordsFreshness(radar: unknown): string {
  try {
    const freshness = extractRecordsFreshness(radar);
    if (isSafeHeaderValue(freshness)) {
      const trimmed = freshness.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  } catch {
    // Fall back to unknown when freshness extraction throws.
  }
  return DATA_FRESHNESS_UNKNOWN;
}

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
  }
}

type DealDisplayItem = {
  readonly productName: string;
  readonly displayNames?: Partial<Record<'vi' | 'en', string>>;
};

function attachDealDisplayName<T extends DealDisplayItem>(
  item: T,
  locale: SupportedRateLocale
): (Omit<T, 'rawRating5'> & { display_name: string }) | null {
  if (!isPlainRecord(item)) return null;
  const out: Record<string, unknown> = {};
  const keys = safeOwnRecordKeys(item);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined || key === 'rawRating5') continue;
    setOwnProperty(out, key, safeGetOwn(item, key));
  }
  let displayName = '';
  try {
    const localized = localizedDealProductName(out as unknown as T, locale);
    displayName =
      typeof localized === 'string' ? sanitizeLoneSurrogates(localized) : '';
  } catch {
    const rawProductName = safeGetOwn(out, 'productName');
    displayName =
      typeof rawProductName === 'string'
        ? sanitizeLoneSurrogates(rawProductName)
        : '';
  }
  setOwnProperty(out, 'display_name', displayName);
  return out as Omit<T, 'rawRating5'> & { display_name: string };
}

function mapDealItems<T extends DealDisplayItem>(
  rawList: unknown,
  locale: SupportedRateLocale
): Array<Omit<T, 'rawRating5'> & { display_name: string }> {
  const dense = denseArrayItems<T>(rawList, MAX_DEAL_LIST_ITEMS);
  const out: Array<Omit<T, 'rawRating5'> & { display_name: string }> = [];
  for (let i = 0; i < dense.length; i += 1) {
    const item = dense[i];
    if (item === undefined) continue;
    const decorated = attachDealDisplayName(item, locale);
    if (decorated !== null) {
      appendItem(out, decorated);
    }
  }
  return out;
}

export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: {
      ...PUBLIC_API_CORS_HEADERS,
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    },
  });
  try {
    response.headers.set('X-Content-Type-Options', 'nosniff');
  } catch {
    // Preserve 204 preflight response if header mutation fails.
  }
  return response;
}

async function handleDealsGet(
  request: NextRequest | Request
): Promise<NextResponse> {
  try {
    const extracted = extractDealsSearchParams(request);
    if (extracted.kind === 'error') {
      return jsonApiError(
        500,
        'Failed to load Cross-Platform Deal Radar',
        safeIsError(extracted.error) ? extracted.error : undefined,
        PUBLIC_API_ERROR_HEADERS,
        'INTERNAL_ERROR'
      );
    }
    if (extracted.kind === 'invalid_url') {
      return jsonApiError(
        400,
        'Invalid request URL',
        undefined,
        PUBLIC_API_ERROR_HEADERS,
        'INVALID_QUERY'
      );
    }

    const searchParams = extracted.params;
    const locale = safeDisplayLocale(searchParams);
    const rawCat = sanitizeLoneSurrogates(
      parseBoundedStringParam(
        safeSearchParam(searchParams, 'category') ||
          safeSearchParam(searchParams, 'cat'),
        32
      ) || 'all'
    )
      .trim()
      .toLowerCase();
    const categorySlug: CanonicalCategorySlug | 'all' =
      VALID_CATEGORIES.has(rawCat as CanonicalCategorySlug) ||
      isPlaceCategorySlug(rawCat) ||
      isOrganizationCategorySlug(rawCat)
        ? (rawCat as CanonicalCategorySlug)
        : 'all';

    const rawPlatform = sanitizeLoneSurrogates(
      parseBoundedStringParam(safeSearchParam(searchParams, 'platform'), 32) ||
        'all'
    )
      .trim()
      .toLowerCase();
    const platform = VALID_PLATFORMS.has(rawPlatform) ? rawPlatform : 'all';

    const limit = normalizeZero(
      parseBoundedIntParam(safeSearchParam(searchParams, 'limit'), 12, 1, 50)
    );

    const radarResult = await getCrossPlatformDealRadarWithStatus({
      categorySlug,
      platform,
      limit,
    });
    const radar = isPlainRecord(radarResult)
      ? safeGetOwn(radarResult, 'radar')
      : null;
    if (!isPlainRecord(radar)) {
      return jsonApiError(
        500,
        'Failed to load Cross-Platform Deal Radar',
        undefined,
        PUBLIC_API_ERROR_HEADERS,
        'INTERNAL_ERROR'
      );
    }
    const categoryMapDegraded =
      safeGetOwn(radarResult, 'categoryMapDegraded') !== false;
    const itemLinksDegraded =
      safeGetOwn(radarResult, 'itemLinksDegraded') === true;
    const radarDegraded =
      categoryMapDegraded ||
      itemLinksDegraded ||
      safeGetOwn(radarResult, 'degraded') === true;

    const data: Record<string, unknown> = {};
    const radarKeys = safeOwnRecordKeys(radar);
    for (let i = 0; i < radarKeys.length; i += 1) {
      const key = radarKeys[i];
      if (key === undefined) continue;
      setOwnProperty(data, key, safeGetOwn(radar, key));
    }
    setOwnProperty(
      data,
      'genuineDeals',
      mapDealItems(safeGetOwn(radar, 'genuineDeals'), locale)
    );
    setOwnProperty(
      data,
      'fakeSaleTraps',
      mapDealItems(safeGetOwn(radar, 'fakeSaleTraps'), locale)
    );
    setOwnProperty(
      data,
      'priceSpreadLeaders',
      mapDealItems(safeGetOwn(radar, 'priceSpreadLeaders'), locale)
    );

    return NextResponse.json(
      {
        ok: true,
        data,
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          'Cache-Control': radarDegraded
            ? 'no-store'
            : 'public, s-maxage=120, stale-while-revalidate=300',
          'X-Content-Type-Options': 'nosniff',
          [DATA_FRESHNESS_HEADER]: safeExtractRecordsFreshness(radar),
        },
      }
    );
  } catch (err) {
    if (safeIsRateDataUnavailableError(err)) {
      return jsonApiError(
        503,
        'Deal radar is temporarily unavailable',
        undefined,
        PUBLIC_API_ERROR_HEADERS,
        'SERVICE_UNAVAILABLE'
      );
    }
    return jsonApiError(
      500,
      'Failed to load Cross-Platform Deal Radar',
      safeIsError(err) ? err : undefined,
      PUBLIC_API_ERROR_HEADERS,
      'INTERNAL_ERROR'
    );
  }
}

export async function GET(request: NextRequest | Request) {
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
    response = await handleDealsGet(request);
  } catch (err) {
    response = safeIsRateDataUnavailableError(err)
      ? jsonApiError(
          503,
          'Deal radar is temporarily unavailable',
          undefined,
          PUBLIC_API_ERROR_HEADERS,
          'SERVICE_UNAVAILABLE'
        )
      : jsonApiError(
          500,
          'Failed to load Cross-Platform Deal Radar',
          safeIsError(err) ? err : undefined,
          PUBLIC_API_ERROR_HEADERS,
          'INTERNAL_ERROR'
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
    const existingNosniff = response.headers.get('X-Content-Type-Options');
    if (
      typeof existingNosniff !== 'string' ||
      existingNosniff.trim().toLowerCase() !== 'nosniff'
    ) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
  } catch {
    // Never let nosniff header enforcement reject a built response.
  }

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/deals',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
