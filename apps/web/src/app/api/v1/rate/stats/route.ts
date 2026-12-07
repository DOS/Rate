import { NextResponse } from 'next/server';
import { resolveRecentReviewProductTitle } from '@/lib/rate-api';
import type { SupportedRateLocale } from '@/lib/rate-i18n';
import { getCachedRatePlatformStats } from '@/server/rate';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
} from '@/server/rate/api-handler';
import { parseApiDisplayLocale } from '../display-name';

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

const MAX_SANITIZE_DEPTH = 8;
const MAX_SANITIZE_KEYS = 128;
const MAX_SANITIZE_ARRAY_ITEMS = 256;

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

function safeIsError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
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

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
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
      const sanitized = sanitizeJsonValue(dense[i], depth + 1);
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
      if (key === undefined) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
      let prop: unknown;
      try {
        if (!Object.hasOwn(value, key)) continue;
        prop = value[key];
      } catch {
        continue;
      }
      if (prop === undefined) continue;
      const sanitized = sanitizeJsonValue(prop, depth + 1);
      if (sanitized !== undefined) {
        setOwnProperty(out, cleanKey, sanitized);
      }
    }
    return out;
  }

  return undefined;
}

function resolveRequestLocale(request: unknown): SupportedRateLocale {
  if (request === undefined || request === null) return 'vi';
  if (typeof request !== 'object') return 'vi';
  // Allow throwing request getters or revoked Proxies to propagate to GET's
  // catch block so callers receive a clean 500 with Cache-Control: no-store.
  return parseApiDisplayLocale(request as Request);
}

function buildLocalizedStatsPayload(
  rawStats: unknown,
  locale: SupportedRateLocale
): Record<string, unknown> {
  const localizedStats: Record<string, unknown> = {};
  if (!isPlainRecord(rawStats)) {
    setOwnProperty(localizedStats, 'recentReviewsSample', []);
    return localizedStats;
  }
  const keys = safeOwnRecordKeys(rawStats);
  const limit = Math.min(keys.length, MAX_SANITIZE_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i];
    if (key === undefined || key === 'recentReviewsSample') continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
    let prop: unknown;
    try {
      if (!Object.hasOwn(rawStats, key)) continue;
      prop = rawStats[key];
    } catch {
      continue;
    }
    if (prop === undefined) continue;
    const sanitized = sanitizeJsonValue(prop, 1);
    if (sanitized !== undefined) {
      setOwnProperty(localizedStats, cleanKey, sanitized);
    }
  }

  let rawReviews: unknown;
  try {
    rawReviews = Object.hasOwn(rawStats, 'recentReviewsSample')
      ? rawStats.recentReviewsSample
      : undefined;
  } catch {
    rawReviews = undefined;
  }

  const denseReviews = denseArrayItems<unknown>(
    rawReviews,
    MAX_SANITIZE_ARRAY_ITEMS
  );
  const localizedReviews: Record<string, unknown>[] = [];
  for (let i = 0; i < denseReviews.length; i += 1) {
    const entry = denseReviews[i];
    if (!isPlainRecord(entry)) continue;
    const cleanReview = sanitizeJsonValue(entry, 1);
    if (!isPlainRecord(cleanReview)) continue;
    let displayTitle: string;
    try {
      displayTitle = sanitizeLoneSurrogates(
        resolveRecentReviewProductTitle(
          cleanReview as Parameters<typeof resolveRecentReviewProductTitle>[0],
          locale
        )
      );
    } catch {
      displayTitle = '';
    }
    setOwnProperty(cleanReview, 'product_display_name', displayTitle);
    appendItem(localizedReviews, cleanReview);
  }
  setOwnProperty(localizedStats, 'recentReviewsSample', localizedReviews);
  return localizedStats;
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/stats
 * Returns live Rate.vn platform telemetry, category counts, and recent AI-audited buyer reviews.
 */
export async function GET(request?: Request) {
  try {
    const locale = resolveRequestLocale(request);
    const stats = await getCachedRatePlatformStats();
    const localizedStats = buildLocalizedStatsPayload(stats, locale);

    const responseBody: Record<string, unknown> = {};
    setOwnProperty(responseBody, 'ok', true);
    setOwnProperty(responseBody, 'data', localizedStats);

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
      'Failed to fetch platform stats',
      safeIsError(error) ? error : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
