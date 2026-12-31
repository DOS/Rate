import { NextRequest, NextResponse } from 'next/server';
import type { MasterProduct } from '@repo/shared-data';
import {
  buildLeaderboardCategoryPayload,
  buildLeaderboardHubPreviews,
  getLeaderboardCategoryProductsWithStatus,
  getLeaderboardCategoryViewCountsWithStatus,
  getLeaderboardFilteredCountsWithStatus,
  parseLeaderboardCategory,
} from '@/server/rate/leaderboard-rows';
import { VALID_LEADERBOARD_CATEGORIES } from '@/lib/leaderboard-engine';
import {
  LEADERBOARD_HUB_FETCH_CONCURRENCY,
  mapWithConcurrency,
  trimHubPreviewForClient,
} from '@/lib/leaderboard-hub';
import { withFormattedDisplayName } from '@/lib/product-display-title';
import type { FilteredReviewCountsByMaster } from '@/lib/leaderboard-engine';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseBoundedStringParam,
} from '@/server/rate/api-handler';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

// The rows of one leaderboard tab, loaded when the user opens it instead of
// shipping the top 100 of all 32 categories in the cached page
// (DOS/Rate#2229). Same rows, order and slimming as the page's first tab.
export const revalidate = 300;

const CACHE_HEADERS = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
};

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

const MAX_SANITIZE_DEPTH = 10;
const MAX_SANITIZE_KEYS = 256;
const MAX_SANITIZE_ARRAY_ITEMS = 512;
const MAX_URL_LENGTH = 4096;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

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
    const key = ownKeys[i];
    if (typeof key === 'string' && isArrayIndexKey(key, len)) {
      appendItem(indices, Number.parseInt(key, 10));
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      if (!Object.hasOwn(input, idx)) continue;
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

function isUnsafeKey(key: string): boolean {
  if (UNSAFE_KEYS.has(key.toLowerCase())) {
    return true;
  }
  const cleaned = sanitizeLoneSurrogates(key);
  return cleaned !== key && UNSAFE_KEYS.has(cleaned.toLowerCase());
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

function sanitizePayloadValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'boolean') return value;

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
    const keys = safeOwnRecordKeys(value);
    const out: Record<string, unknown> = {};
    const limit = Math.min(keys.length, MAX_SANITIZE_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i];
      if (key === undefined || isUnsafeKey(key)) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (!cleanKey || isUnsafeKey(cleanKey)) continue;
      let prop: unknown;
      try {
        if (!Object.hasOwn(value, key)) continue;
        prop = value[key];
      } catch {
        continue;
      }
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

function safeExtractSearchParams(req: unknown): URLSearchParams | null {
  if (!req || typeof req !== 'object') return null;
  let rawUrl: unknown;
  try {
    rawUrl = (req as { url?: unknown }).url;
  } catch {
    return null;
  }
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null;
  const boundedUrl =
    rawUrl.length > MAX_URL_LENGTH ? rawUrl.slice(0, MAX_URL_LENGTH) : rawUrl;
  const cleanUrl = sanitizeLoneSurrogates(boundedUrl);
  try {
    return new URL(cleanUrl).searchParams;
  } catch {
    return null;
  }
}

function safeReadSearchParam(
  params: URLSearchParams,
  key: string
): string | null {
  let raw: string | null;
  try {
    raw = params.get(key);
  } catch {
    return null;
  }
  if (typeof raw !== 'string') return null;
  return sanitizeLoneSurrogates(raw);
}

function sanitizeFilteredCounts(raw: unknown): FilteredReviewCountsByMaster {
  const out: FilteredReviewCountsByMaster = {};
  if (!isPlainRecord(raw)) return out;
  const keys = safeOwnRecordKeys(raw);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined || isUnsafeKey(key)) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || isUnsafeKey(cleanKey)) continue;
    let val: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      val = raw[key];
    } catch {
      continue;
    }
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      setOwnProperty(out, cleanKey, normalizeZero(Math.trunc(val)));
    }
  }
  return out;
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

export async function GET(req: NextRequest) {
  const searchParams = safeExtractSearchParams(req);
  if (!searchParams) {
    return jsonApiError(
      400,
      'Unknown leaderboard category',
      undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
  const view = parseBoundedStringParam(
    safeReadSearchParam(searchParams, 'view'),
    16
  );
  const rawLocale = parseBoundedStringParam(
    safeReadSearchParam(searchParams, 'locale'),
    8
  );
  const locale = normalizeRateLocale(rawLocale);
  if (view === 'hub') {
    const normalizedRawLocale = rawLocale?.trim().toLowerCase() ?? '';
    if (
      normalizedRawLocale !== '' &&
      normalizedRawLocale !== 'vi' &&
      normalizedRawLocale !== 'en' &&
      normalizedRawLocale !== 'cs'
    ) {
      return jsonApiError(
        400,
        'Unsupported locale',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }
    try {
      const [
        productsResultsByCategory,
        filteredCountsResult,
        viewCountsResult,
      ] = await Promise.all([
        mapWithConcurrency(
          VALID_LEADERBOARD_CATEGORIES,
          LEADERBOARD_HUB_FETCH_CONCURRENCY,
          (cat) => getLeaderboardCategoryProductsWithStatus(cat)
        ),
        getLeaderboardFilteredCountsWithStatus(),
        getLeaderboardCategoryViewCountsWithStatus(),
      ]);
      let anyCategoryDegraded = false;
      const formattedByCategory = productsResultsByCategory.map((res, idx) => {
        const hasOwnRows = isPlainRecord(res) && Object.hasOwn(res, 'rows');
        const hasOwnDegraded =
          isPlainRecord(res) && Object.hasOwn(res, 'degraded');
        if (!hasOwnDegraded || res.degraded !== false) {
          anyCategoryDegraded = true;
        }
        const categorySlug = VALID_LEADERBOARD_CATEGORIES[idx]!;
        const denseRows = denseArrayItems<MasterProduct>(
          hasOwnRows ? res.rows : undefined,
          MAX_SANITIZE_ARRAY_ITEMS
        );
        return denseRows.map((p) =>
          withFormattedDisplayName(p, locale, { categorySlug })
        );
      });
      const hasOwnCounts =
        isPlainRecord(filteredCountsResult) &&
        Object.hasOwn(filteredCountsResult, 'counts');
      const hasOwnCountsDegraded =
        isPlainRecord(filteredCountsResult) &&
        Object.hasOwn(filteredCountsResult, 'degraded');
      const safeCounts = sanitizeFilteredCounts(
        hasOwnCounts ? filteredCountsResult.counts : undefined
      );
      const filteredCountsDegraded =
        !hasOwnCountsDegraded || filteredCountsResult.degraded === true;
      const hasOwnViews =
        isPlainRecord(viewCountsResult) &&
        Object.hasOwn(viewCountsResult, 'counts');
      const hasOwnViewsDegraded =
        isPlainRecord(viewCountsResult) &&
        Object.hasOwn(viewCountsResult, 'degraded');
      const safeViewCounts = sanitizeFilteredCounts(
        hasOwnViews ? viewCountsResult.counts : undefined
      );
      const viewCountsDegraded =
        !hasOwnViewsDegraded || viewCountsResult.degraded === true;
      const previews = buildLeaderboardHubPreviews(
        formattedByCategory,
        locale,
        safeCounts,
        safeViewCounts,
        { namesFormatted: true }
      ).map(trimHubPreviewForClient);
      const safePayload = sanitizePayloadValue({ previews });
      return NextResponse.json(safePayload, {
        status: 200,
        headers:
          anyCategoryDegraded || filteredCountsDegraded || viewCountsDegraded
            ? PUBLIC_API_ERROR_HEADERS
            : CACHE_HEADERS,
      });
    } catch (err) {
      return jsonApiError(
        503,
        'Leaderboard hub previews are unavailable',
        safeIsError(err) ? err : undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }
  }
  const category = parseLeaderboardCategory(
    parseBoundedStringParam(safeReadSearchParam(searchParams, 'category'), 32)
  );
  if (!category) {
    return jsonApiError(
      400,
      'Unknown leaderboard category',
      undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
  try {
    const [productsResult, filteredCountsResult] = await Promise.all([
      getLeaderboardCategoryProductsWithStatus(category),
      getLeaderboardFilteredCountsWithStatus(),
    ]);
    const hasOwnRows =
      isPlainRecord(productsResult) && Object.hasOwn(productsResult, 'rows');
    const hasOwnProductsDegraded =
      isPlainRecord(productsResult) &&
      Object.hasOwn(productsResult, 'degraded');
    const denseProducts = denseArrayItems<MasterProduct>(
      hasOwnRows ? productsResult.rows : undefined,
      MAX_SANITIZE_ARRAY_ITEMS
    );
    const productsDegraded =
      !hasOwnProductsDegraded || productsResult.degraded !== false;
    const hasOwnCounts =
      isPlainRecord(filteredCountsResult) &&
      Object.hasOwn(filteredCountsResult, 'counts');
    const hasOwnDegraded =
      isPlainRecord(filteredCountsResult) &&
      Object.hasOwn(filteredCountsResult, 'degraded');
    const safeCounts = sanitizeFilteredCounts(
      hasOwnCounts ? filteredCountsResult.counts : undefined
    );
    const filteredCountsDegraded =
      !hasOwnDegraded || filteredCountsResult.degraded === true;
    const payload = buildLeaderboardCategoryPayload(
      category,
      denseProducts,
      locale,
      safeCounts
    );
    const safePayload = sanitizePayloadValue(payload);
    return NextResponse.json(safePayload, {
      status: 200,
      headers:
        productsDegraded || filteredCountsDegraded
          ? PUBLIC_API_ERROR_HEADERS
          : CACHE_HEADERS,
    });
  } catch (err) {
    return jsonApiError(
      503,
      'Leaderboard rows are unavailable',
      safeIsError(err) ? err : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
