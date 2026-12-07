import { NextResponse } from 'next/server';
import { loadItemSizePanel } from '@/server/rate/item-page';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  withPublicOfferReviewRisk,
} from '@/server/rate/api-handler';
import type { SupportedRateLocale } from '@/lib/rate-i18n';
import { parseApiDisplayLocale } from '../../display-name';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const VALID_SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_SLUG_LENGTH = 120;
const MAX_ITEM_SIZE_OFFERS = 250;

const ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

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
  maxItems: number = MAX_ITEM_SIZE_OFFERS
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

function safeDisplayLocale(request: Request): SupportedRateLocale {
  try {
    return parseApiDisplayLocale(request);
  } catch {
    return 'vi';
  }
}

// Cached via `withRateDataCache` inside `loadItemSizePanel` and edge
// `Cache-Control` (5 min fresh, 10 min stale-while-revalidate). Dynamic route
// execution allows `OPTIONS()` preflight without Next.js ISR prerender
// rejecting non-GET handlers (#1285, #1811).
export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

type RouteContext = { params: Promise<{ slug: string }> };

/**
 * GET /api/v1/rate/item-size/{variant slug}
 * One size of an Item page, loaded when the size is picked on an Item with
 * many sizes (DOS/Rate#1285): its price strip data, history and offers. Only
 * while `RATE_ITEM_MODEL` is on; 404 otherwise.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const locale = safeDisplayLocale(request);
    const resolvedParams = await context.params;
    const rawSlug = isPlainRecord(resolvedParams)
      ? safeGetOwn(resolvedParams, 'slug')
      : undefined;
    const cleanSlug =
      typeof rawSlug === 'string' ? sanitizeLoneSurrogates(rawSlug).trim() : '';
    if (
      !cleanSlug ||
      cleanSlug.length > MAX_SLUG_LENGTH ||
      UNSAFE_KEYS.has(cleanSlug) ||
      !VALID_SLUG_RE.test(cleanSlug)
    ) {
      return jsonApiError(
        400,
        'Invalid product slug',
        undefined,
        ERROR_HEADERS
      );
    }
    const data = await loadItemSizePanel(cleanSlug);
    if (!data) {
      return NextResponse.json(
        { ok: false, error: 'Product not found', code: 'NOT_FOUND' },
        { status: 404, headers: ERROR_HEADERS }
      );
    }
    if (!isPlainRecord(data)) {
      return jsonApiError(
        500,
        'Failed to load the size',
        undefined,
        ERROR_HEADERS
      );
    }

    const rawProduct = safeGetOwn(data, 'product');
    if (!isPlainRecord(rawProduct)) {
      return jsonApiError(
        500,
        'Failed to load the size',
        undefined,
        ERROR_HEADERS
      );
    }

    const rawDisplayNames = safeGetOwn(rawProduct, 'display_names');
    const localizedName = isPlainRecord(rawDisplayNames)
      ? safeGetOwn(rawDisplayNames, locale)
      : undefined;
    const rawName = safeGetOwn(rawProduct, 'name');
    const displayName = sanitizeLoneSurrogates(
      typeof localizedName === 'string'
        ? localizedName
        : typeof rawName === 'string'
          ? rawName
          : ''
    );

    const safeProduct: Record<string, unknown> = {};
    const productKeys = safeOwnRecordKeys(rawProduct);
    for (let i = 0; i < productKeys.length; i += 1) {
      const key = productKeys[i];
      if (key === undefined) continue;
      setOwnProperty(safeProduct, key, safeGetOwn(rawProduct, key));
    }
    setOwnProperty(safeProduct, 'display_name', displayName);

    const rawOffers = denseArrayItems<(typeof data.offers)[number]>(
      safeGetOwn(data, 'offers'),
      MAX_ITEM_SIZE_OFFERS
    );
    const safeOffers: typeof rawOffers = [];
    for (let i = 0; i < rawOffers.length; i += 1) {
      const offer = rawOffers[i];
      if (!isPlainRecord(offer)) continue;
      appendItem(safeOffers, offer);
    }
    const publicOffers = safeOffers.map(withPublicOfferReviewRisk);

    const safeData: Record<string, unknown> = {};
    const dataKeys = safeOwnRecordKeys(data);
    for (let i = 0; i < dataKeys.length; i += 1) {
      const key = dataKeys[i];
      if (key === undefined) continue;
      setOwnProperty(safeData, key, safeGetOwn(data, key));
    }
    setOwnProperty(safeData, 'product', safeProduct);
    setOwnProperty(safeData, 'offers', publicOffers);

    return NextResponse.json(
      {
        ok: true,
        // A seller with no analysed review has no review risk (#1376).
        data: safeData,
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
        },
      }
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to load the size',
      safeIsError(error) ? error : undefined,
      ERROR_HEADERS
    );
  }
}
