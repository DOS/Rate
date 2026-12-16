import { NextResponse } from 'next/server';
import { getCrossPlatformDealRadar } from '../../../../../server/rate/deals';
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
} from '@/server/rate/agent-telemetry';
import { parseApiDisplayLocale } from '../display-name';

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

function safeDisplayLocale(request: Request): SupportedRateLocale {
  try {
    return parseApiDisplayLocale(request);
  } catch {
    return 'vi';
  }
}

type DealDisplayItem = {
  readonly productName: string;
  readonly displayNames?: Partial<Record<'vi' | 'en' | 'cs', string>>;
};

function attachDealDisplayName<T extends DealDisplayItem>(
  item: T,
  locale: SupportedRateLocale
): (T & { display_name: string }) | null {
  if (!isPlainRecord(item)) return null;
  const out: Record<string, unknown> = {};
  const keys = safeOwnRecordKeys(item);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined) continue;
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
  return out as T & { display_name: string };
}

function mapDealItems<T extends DealDisplayItem>(
  rawList: unknown,
  locale: SupportedRateLocale
): Array<T & { display_name: string }> {
  const dense = denseArrayItems<T>(rawList, MAX_DEAL_LIST_ITEMS);
  const out: Array<T & { display_name: string }> = [];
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
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

async function handleDealsGet(request: Request): Promise<NextResponse> {
  try {
    const { searchParams: rawSearchParams } = new URL(request.url);
    const searchParams = sanitizeSearchParams(rawSearchParams);
    const locale = safeDisplayLocale(request);
    const rawCat = sanitizeLoneSurrogates(
      parseBoundedStringParam(
        searchParams.get('category') || searchParams.get('cat'),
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
      parseBoundedStringParam(searchParams.get('platform'), 32) || 'all'
    )
      .trim()
      .toLowerCase();
    const platform = VALID_PLATFORMS.has(rawPlatform) ? rawPlatform : 'all';

    const limit = normalizeZero(
      parseBoundedIntParam(searchParams.get('limit'), 12, 1, 50)
    );

    const radar = await getCrossPlatformDealRadar({
      categorySlug,
      platform,
      limit,
    });
    if (!isPlainRecord(radar)) {
      return jsonApiError(
        500,
        'Failed to load Cross-Platform Deal Radar',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }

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
          'Cache-Control': 'public, s-maxage=120, stale-while-revalidate=300',
          [DATA_FRESHNESS_HEADER]: extractRecordsFreshness(radar),
        },
      }
    );
  } catch (err) {
    return jsonApiError(
      500,
      'Failed to load Cross-Platform Deal Radar',
      safeIsError(err) ? err : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}

export async function GET(request: Request) {
  const startedAt = Date.now();
  const userAgent = extractRequestUserAgent(request);
  const response = await handleDealsGet(request);
  if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
    response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  }
  recordPublicApiCallMetric({
    endpoint: '/api/v1/rate/deals',
    userAgent,
    outcome: classifyHttpOutcome(response.status),
    durationMs: Date.now() - startedAt,
  });
  return response;
}
