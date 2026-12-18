import { NextResponse } from 'next/server';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import { resolveMerchantReviewProductTitle } from '@/lib/rate-api';
import type { SupportedRateLocale } from '@/lib/rate-i18n';
import { getCachedMerchantProfileById } from '@/server/rate';
import {
  PUBLIC_API_CORS_HEADERS,
  withPublicReviewRisk,
  jsonApiError,
  parseBoundedIntParam,
} from '@/server/rate/api-handler';
import { parseApiDisplayLocale } from '../../display-name';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const SAFE_MERCHANT_ID_RE = /^[a-zA-Z0-9._-]+$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const MAX_PROFILE_ARRAY_ITEMS = 50_000;
const DEFAULT_OVERFLOW_LISTINGS_LIMIT = 10;
const MAX_OVERFLOW_LISTINGS_LIMIT = 100;
const MAX_SANITIZE_DEPTH = 6;
const MAX_SANITIZE_KEYS = 128;
const CONTROL_CHAR_RE = /\p{Cc}/gu;
const RADIX_PREFIX_RE = /^0[xXoObB]/;

const ERROR_HEADERS: Record<string, string> = {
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
  maxItems: number = MAX_PROFILE_ARRAY_ITEMS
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
    const items = denseArrayItems<unknown>(value, MAX_PROFILE_ARRAY_ITEMS);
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
  if (request === null || typeof request !== 'object') {
    return new URLSearchParams();
  }
  try {
    const nextUrl = (request as { nextUrl?: { searchParams?: unknown } })
      .nextUrl;
    if (nextUrl && nextUrl.searchParams instanceof URLSearchParams) {
      return nextUrl.searchParams;
    }
  } catch {
    // Fall through to request.url
  }
  try {
    const rawUrl = (request as { url?: unknown }).url;
    if (typeof rawUrl === 'string' && rawUrl.length > 0) {
      return new URL(rawUrl, 'https://rate.vn').searchParams;
    }
  } catch {
    return new URLSearchParams();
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

function safeParseListingPagination(
  request: unknown
): { readonly offset: number; readonly limit: number } | undefined {
  const sp = extractSearchParams(request);
  const rawOffset = safeSearchParam(sp, 'offset');
  const rawLimit = safeSearchParam(sp, 'limit');
  if (rawOffset === null && rawLimit === null) {
    return undefined;
  }
  const offset = normalizeZero(
    parseBoundedIntParam(
      safeDecimalParam(rawOffset),
      0,
      0,
      MAX_PROFILE_ARRAY_ITEMS
    )
  );
  const limit = normalizeZero(
    parseBoundedIntParam(
      safeDecimalParam(rawLimit),
      DEFAULT_OVERFLOW_LISTINGS_LIMIT,
      1,
      MAX_OVERFLOW_LISTINGS_LIMIT
    )
  );
  return { offset, limit };
}

function safeParseDisplayLocale(request: unknown): SupportedRateLocale {
  if (request === null || typeof request !== 'object') {
    return 'vi';
  }
  try {
    return parseApiDisplayLocale(request as Request);
  } catch {
    return 'vi';
  }
}

async function safeResolveMerchantId(context: unknown): Promise<string | null> {
  if (!isPlainRecord(context)) return null;
  const rawParams = safeGetOwn(context, 'params');
  if (rawParams === null || rawParams === undefined) return null;
  const resolvedParams: unknown = await Promise.resolve(rawParams);
  if (!isPlainRecord(resolvedParams)) return null;
  const rawId = safeGetOwn(resolvedParams, 'id');
  if (typeof rawId !== 'string') return null;
  const cleanId = sanitizeLoneSurrogates(rawId).trim();
  if (
    !cleanId ||
    cleanId.length > 120 ||
    !SAFE_MERCHANT_ID_RE.test(cleanId) ||
    cleanId.includes('..') ||
    UNSAFE_KEYS.has(cleanId.toLowerCase())
  ) {
    return null;
  }
  return cleanId;
}

function localizeListings(
  rawListings: unknown,
  locale: SupportedRateLocale,
  window?: { readonly offset: number; readonly limit: number }
): Record<string, unknown>[] {
  const allItems = denseArrayItems<unknown>(
    rawListings,
    MAX_PROFILE_ARRAY_ITEMS
  );
  const items = window
    ? allItems.slice(window.offset, window.offset + window.limit)
    : allItems;
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rawListing = items[i];
    if (!isPlainRecord(rawListing)) continue;
    const sanitizedListing = sanitizeJsonValue(rawListing, 0);
    if (!isPlainRecord(sanitizedListing)) continue;

    const rawMp = safeGetOwn(rawListing, 'master_product');
    if (isPlainRecord(rawMp)) {
      const sanitizedMp = sanitizeJsonValue(rawMp, 0);
      if (isPlainRecord(sanitizedMp)) {
        const displayNames = safeGetOwn(sanitizedMp, 'display_names');
        const localizedEntry = isPlainRecord(displayNames)
          ? safeGetOwn(displayNames, locale)
          : undefined;
        const rawName = safeGetOwn(sanitizedMp, 'name');
        const rawBrand = safeGetOwn(sanitizedMp, 'brand');
        const rawCategorySlug = safeGetOwn(sanitizedMp, 'category_slug');
        const displayName =
          typeof localizedEntry === 'string' && localizedEntry.length > 0
            ? sanitizeLoneSurrogates(localizedEntry)
            : sanitizeLoneSurrogates(
                formatProductDisplayTitle(
                  {
                    name: typeof rawName === 'string' ? rawName : '',
                    brand: typeof rawBrand === 'string' ? rawBrand : null,
                  },
                  locale,
                  {
                    categorySlug:
                      typeof rawCategorySlug === 'string'
                        ? rawCategorySlug
                        : null,
                  }
                )
              );
        setOwnProperty(sanitizedMp, 'display_name', displayName);
        setOwnProperty(sanitizedListing, 'master_product', sanitizedMp);
      }
    }
    appendItem(out, sanitizedListing);
  }
  return out;
}

function localizeRecentReviews(
  rawReviews: unknown,
  locale: SupportedRateLocale
): Record<string, unknown>[] {
  const items = denseArrayItems<unknown>(rawReviews, MAX_PROFILE_ARRAY_ITEMS);
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rawReview = items[i];
    if (!isPlainRecord(rawReview)) continue;
    const sanitizedReview = sanitizeJsonValue(rawReview, 0);
    if (!isPlainRecord(sanitizedReview)) continue;

    const rawProductTitle = safeGetOwn(sanitizedReview, 'product_title');
    const rawDisplayNames = safeGetOwn(
      sanitizedReview,
      'product_display_names'
    );
    const safeDisplayNames: Record<string, string> | undefined = isPlainRecord(
      rawDisplayNames
    )
      ? (() => {
          const mapObj: Record<string, string> = {};
          const keys = safeOwnRecordKeys(rawDisplayNames);
          for (let j = 0; j < keys.length; j += 1) {
            const k = keys[j];
            if (!k) continue;
            const v = safeGetOwn(rawDisplayNames, k);
            if (typeof v === 'string') {
              setOwnProperty(mapObj, k, sanitizeLoneSurrogates(v));
            }
          }
          return mapObj;
        })()
      : undefined;

    const productDisplayName = sanitizeLoneSurrogates(
      resolveMerchantReviewProductTitle(
        {
          product_title:
            typeof rawProductTitle === 'string' ? rawProductTitle : '',
          product_display_names: safeDisplayNames as Parameters<
            typeof resolveMerchantReviewProductTitle
          >[0]['product_display_names'],
        },
        locale
      )
    );
    setOwnProperty(sanitizedReview, 'product_display_name', productDisplayName);
    appendItem(out, sanitizedReview);
  }
  return out;
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

type RouteContext = {
  params: Promise<{ id: string }>;
};

/**
 * GET /api/v1/rate/merchants/[id]
 * Returns detailed Merchant Trust Profile, Dual Risk Breakdown, Listings with Fake Discount verdicts,
 * and recent buyer reviews with AI flags.
 * Accepts optional `?locale=vi|en|cs` (defaults to `vi`) to attach additive `display_name`
 * on each listing's `master_product` and `product_display_name` on each entry in `recent_reviews`
 * without mutating cached profile data or raw `name` / `product_title`.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const locale = safeParseDisplayLocale(request);
    const listingPagination = safeParseListingPagination(request);
    const cleanId = await safeResolveMerchantId(context);
    if (!cleanId) {
      return jsonApiError(
        400,
        'Invalid merchant identifier',
        undefined,
        ERROR_HEADERS
      );
    }

    const profile = listingPagination
      ? await getCachedMerchantProfileById(cleanId, {
          window: listingPagination,
        })
      : await getCachedMerchantProfileById(cleanId);

    if (!isPlainRecord(profile)) {
      const notFoundBody: Record<string, unknown> = {};
      setOwnProperty(notFoundBody, 'ok', false);
      setOwnProperty(notFoundBody, 'error', 'Merchant not found');
      setOwnProperty(notFoundBody, 'code', 'NOT_FOUND');
      return NextResponse.json(notFoundBody, {
        status: 404,
        headers: ERROR_HEADERS,
      });
    }

    const publicProfile = withPublicReviewRisk(
      profile as Parameters<typeof withPublicReviewRisk>[0]
    );
    const sanitizedBase = sanitizeJsonValue(publicProfile, 0);
    const localizedProfile: Record<string, unknown> = isPlainRecord(
      sanitizedBase
    )
      ? sanitizedBase
      : {};

    setOwnProperty(
      localizedProfile,
      'listings',
      localizeListings(
        safeGetOwn(publicProfile, 'listings'),
        locale,
        listingPagination
      )
    );
    setOwnProperty(
      localizedProfile,
      'recent_reviews',
      localizeRecentReviews(safeGetOwn(publicProfile, 'recent_reviews'), locale)
    );

    const responseBody: Record<string, unknown> = {};
    setOwnProperty(responseBody, 'ok', true);
    setOwnProperty(responseBody, 'data', localizedProfile);

    return NextResponse.json(responseBody, {
      status: 200,
      headers: {
        ...PUBLIC_API_CORS_HEADERS,
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
      },
    });
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to fetch merchant profile',
      safeIsError(error) ? error : undefined,
      ERROR_HEADERS
    );
  }
}
