import { NextRequest, NextResponse } from 'next/server';
import type { MasterProduct } from '@repo/shared-data';
import {
  buildLeaderboardCategoryPayload,
  getLeaderboardCategoryProducts,
  getLeaderboardFilteredCounts,
  parseLeaderboardCategory,
} from '@/server/rate/leaderboard-rows';
import type { FilteredReviewCountsByMaster } from '@/lib/leaderboard-engine';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseBoundedStringParam,
} from '@/server/rate/api-handler';

// The rows of one leaderboard tab, loaded when the user opens it instead of
// shipping the top 100 of all 32 categories in the cached page
// (DOS/Rate#2229). Same rows, order and slimming as the page's first tab.
export const revalidate = 60;

const CACHE_HEADERS = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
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
    if (key === undefined) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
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
  const locale = normalizeRateLocale(
    parseBoundedStringParam(safeReadSearchParam(searchParams, 'locale'), 8)
  );
  try {
    const [rawProducts, rawFilteredCounts] = await Promise.all([
      getLeaderboardCategoryProducts(category),
      getLeaderboardFilteredCounts(),
    ]);
    const denseProducts = denseArrayItems<MasterProduct>(
      rawProducts,
      MAX_SANITIZE_ARRAY_ITEMS
    );
    const safeCounts = sanitizeFilteredCounts(rawFilteredCounts);
    const payload = buildLeaderboardCategoryPayload(
      category,
      denseProducts,
      locale,
      safeCounts
    );
    const safePayload = sanitizePayloadValue(payload);
    return NextResponse.json(safePayload, {
      status: 200,
      headers: CACHE_HEADERS,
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
