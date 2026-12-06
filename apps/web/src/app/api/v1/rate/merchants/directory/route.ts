import { NextRequest, NextResponse } from 'next/server';
import { getCachedMerchantsList } from '@/server/rate';
import {
  PUBLIC_API_CORS_HEADERS,
  withPublicReviewRisk,
  jsonApiError,
  parseBoundedIntParam,
} from '@/server/rate/api-handler';
import {
  pageMerchantDirectory,
  parseMerchantDirectoryFilters,
} from '@/lib/merchant-directory';
import type { MerchantSummary } from '@/lib/rate-domain';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const MAX_DIRECTORY_MERCHANTS = 50_000;
const MAX_SANITIZE_DEPTH = 6;
const MAX_SANITIZE_KEYS = 128;
const MAX_SANITIZE_ARRAY_ITEMS = 50_000;

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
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
  maxItems: number = MAX_DIRECTORY_MERCHANTS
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

function safeNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return normalizeZero(Math.floor(value));
  }
  return normalizeZero(fallback);
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/merchants/directory
 * One page of the merchant directory with the /merchants filters (q, platform,
 * official, risk, seeding, sort) plus the number of matching stores, so the
 * page no longer ships every store to the browser (DOS/Rate#452).
 */
export async function GET(request: NextRequest) {
  try {
    const sp = extractSearchParams(request);
    const filters = parseMerchantDirectoryFilters((key) =>
      safeSearchParam(sp, key)
    );
    const offset = normalizeZero(
      parseBoundedIntParam(
        safeDecimalParam(safeSearchParam(sp, 'offset')),
        0,
        0,
        100_000
      )
    );
    const limit = normalizeZero(
      parseBoundedIntParam(
        safeDecimalParam(safeSearchParam(sp, 'limit')),
        48,
        1,
        500
      )
    );
    const merchants = await getCachedMerchantsList();
    const denseMerchants = denseArrayItems<MerchantSummary>(
      merchants,
      MAX_DIRECTORY_MERCHANTS
    );
    const page = pageMerchantDirectory(denseMerchants, filters, offset, limit);
    const pageItems = isPlainRecord(page)
      ? denseArrayItems<unknown>(safeGetOwn(page, 'items'), limit)
      : [];
    const safeItems: unknown[] = [];
    for (let i = 0; i < pageItems.length; i += 1) {
      const entry = pageItems[i];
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
        appendItem(safeItems, sanitized);
      }
    }

    const data: Record<string, unknown> = {};
    setOwnProperty(data, 'items', safeItems);
    setOwnProperty(
      data,
      'matched',
      safeNonNegativeInt(
        isPlainRecord(page) ? safeGetOwn(page, 'matched') : 0,
        safeItems.length
      )
    );
    setOwnProperty(
      data,
      'offset',
      safeNonNegativeInt(
        isPlainRecord(page) ? safeGetOwn(page, 'offset') : offset,
        offset
      )
    );

    const payload: Record<string, unknown> = {};
    setOwnProperty(payload, 'ok', true);
    setOwnProperty(payload, 'data', data);

    return NextResponse.json(payload, {
      status: 200,
      headers: {
        ...PUBLIC_API_CORS_HEADERS,
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
      },
    });
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to fetch merchant directory',
      safeIsError(error) ? error : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
