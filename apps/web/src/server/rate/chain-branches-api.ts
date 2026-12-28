import 'server-only';
import { NextResponse } from 'next/server';
import type {
  ChainBranchSortOption,
  ChainBranchesPayload,
} from '@repo/shared-data/rules';
import {
  CHAIN_BRANCH_SORT_OPTIONS,
  DEFAULT_CHAIN_BRANCHES_LIMIT,
  MAX_CHAIN_BRANCHES_LIMIT,
  getCachedChainBranches,
  resolvePublishedChainItemBySlug,
  type GetChainBranchesOptions,
  type PublishedChainItemRecord,
} from '@/lib/chain-branches';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { createLogger, serializeError } from '@/lib/logger';
import { sanitizePlaceAdminCode } from '@/lib/place-details';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  resolveNewestFreshnessIso,
  safeExtractRecordsFreshness,
} from './agent-telemetry';
import {
  PUBLIC_API_CORS_HEADERS,
  parseFiniteDecimalInput,
  trimEdgeControlAndWhitespace,
} from './api-handler';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
  sliceUtf16Safe,
} from '@/lib/client-guards';

const log = createLogger('api.chain-branches');

const PUBLIC_API_NOSNIFF_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'X-Content-Type-Options': 'nosniff',
};

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const SAFE_CHAIN_PATH_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const UNSAFE_CHAIN_SLUGS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'null',
  'undefined',
  'nan',
  'none',
]);
const VALID_CHAIN_SORTS: ReadonlySet<string> = new Set(
  CHAIN_BRANCH_SORT_OPTIONS
);
const MAX_CHAIN_BRANCH_OFFSET = 100_000;
const MAX_CHAIN_FACET_ITEMS = 1_000;
const MAX_CHAIN_BRANCH_ITEMS = 500;
const MAX_COPY_OBJECT_KEYS = 200;
const MAX_SANITIZE_DEPTH = 6;
const MAX_QUERY_VALUE_LENGTH = 256;
const MAX_SLUG_INPUT_LENGTH = 512;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_LOCALE_PARAM_LENGTH = 64;
const MAX_ERROR_TEXT_LENGTH = 512;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const PAYLOAD_DEFERRED_KEYS: ReadonlySet<string> = new Set([
  'total',
  'filtered_total',
  'limit',
  'offset',
  'provinces',
  'districts',
  'branches',
]);
const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);

function isUnsafeObjectKey(key: string): boolean {
  return (
    UNSAFE_OBJECT_KEYS.has(key) || UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
  );
}

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
  }
}

function buildNullProtoErrorBody(
  error: string,
  code?: string
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  if (code !== undefined) {
    setOwnProperty(body, 'code', code);
  }
  return body;
}

function hasNonObjectProtoProp(obj: object, key: string): boolean {
  try {
    let cur: object | null = obj;
    while (cur !== null && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, key)) {
        return true;
      }
      cur = Object.getPrototypeOf(cur);
    }
    return false;
  } catch {
    return false;
  }
}

function safeIsInstanceOf<T>(
  value: unknown,
  ctor: abstract new (...args: never[]) => T
): value is T {
  try {
    return value instanceof ctor;
  } catch {
    return false;
  }
}

function safeHasOwn(target: object, key: PropertyKey): boolean {
  try {
    return Object.prototype.hasOwnProperty.call(target, key);
  } catch {
    return false;
  }
}

function safeObjectKeys(target: object): string[] {
  try {
    return Object.keys(target);
  } catch {
    return [];
  }
}

function tryReadOwnProp(
  record: Record<string, unknown>,
  key: string
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (isUnsafeObjectKey(key)) return { ok: false };
  try {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      return { ok: false };
    }
    return { ok: true, value: record[key] };
  } catch {
    return { ok: false };
  }
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  const read = tryReadOwnProp(record, key);
  return read.ok ? read.value : undefined;
}

function hasLoneSurrogate(str: string): boolean {
  return HAS_LONE_SURROGATE_RE.test(str);
}

function truncateUtf16Safe(str: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

function denseArrayElements(value: unknown, maxItems: number): unknown[] {
  if (!safeIsArray(value) || maxItems <= 0) return [];
  const keys = safeObjectKeys(value);
  const out: unknown[] = [];
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx > 0xffff_fffe) continue;
    try {
      appendItem(out, value[idx]);
    } catch {
      // Skip throwing element getters or revoked proxies.
    }
  }
  return out;
}

function sanitizePayloadValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  omitKeys?: ReadonlySet<string>
): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || value === undefined || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return sanitizeLoneSurrogates(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (seen.has(value)) {
    return undefined;
  }
  if (safeIsArray(value)) {
    seen.add(value);
    try {
      const dense = denseArrayElements(value, MAX_CHAIN_FACET_ITEMS);
      const out: unknown[] = [];
      for (let i = 0; i < dense.length; i += 1) {
        const sanitized = sanitizePayloadValue(dense[i], depth + 1, seen);
        if (sanitized !== undefined) {
          appendItem(out, sanitized);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainRecord(value)) {
    seen.add(value);
    try {
      const out = Object.create(null) as Record<string, unknown>;
      const keys = safeObjectKeys(value);
      let copied = 0;
      for (
        let i = 0;
        i < keys.length && copied < MAX_COPY_OBJECT_KEYS;
        i += 1
      ) {
        const key = keys[i]!;
        if (isUnsafeObjectKey(key) || (depth === 0 && omitKeys?.has(key))) {
          continue;
        }
        const cleanKey = sanitizeLoneSurrogates(key);
        if (
          !cleanKey ||
          isUnsafeObjectKey(cleanKey) ||
          (depth === 0 && omitKeys?.has(cleanKey))
        ) {
          continue;
        }
        const read = tryReadOwnProp(value, key);
        if (!read.ok || read.value === undefined) continue;
        const sanitized = sanitizePayloadValue(read.value, depth + 1, seen);
        if (sanitized !== undefined) {
          setOwnProperty(out, cleanKey, sanitized);
          copied += 1;
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return undefined;
}

function copySafeOwnRecord(
  record: Record<string, unknown>,
  omitKeys?: ReadonlySet<string>
): Record<string, unknown> {
  const sanitized = sanitizePayloadValue(
    record,
    0,
    new WeakSet<object>(),
    omitKeys
  );
  return isPlainRecord(sanitized)
    ? sanitized
    : (Object.create(null) as Record<string, unknown>);
}

function readNonNegativeIntOrFallback(
  value: unknown,
  fallback: number
): number {
  const safeFallback =
    typeof fallback === 'number' &&
    Number.isFinite(fallback) &&
    fallback >= 0 &&
    fallback <= Number.MAX_SAFE_INTEGER
      ? normalizeZero(Math.floor(fallback))
      : 0;
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
  ) {
    return normalizeZero(Math.floor(value));
  }
  return safeFallback;
}

function readPositiveIntOrFallback(value: unknown, fallback: number): number {
  const safeFallback =
    typeof fallback === 'number' &&
    Number.isFinite(fallback) &&
    fallback >= 1 &&
    fallback <= Number.MAX_SAFE_INTEGER
      ? Math.floor(fallback)
      : DEFAULT_CHAIN_BRANCHES_LIMIT;
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= Number.MAX_SAFE_INTEGER
  ) {
    return Math.floor(value);
  }
  return safeFallback;
}

interface ChainBranchesQueryParams {
  readonly provinceCode: string | null;
  readonly districtCode: string | null;
  readonly sort: ChainBranchSortOption;
  readonly limit: number;
  readonly offset: number;
}

export type ChainBranchesQueryInput =
  URLSearchParams | Readonly<Record<string, unknown>>;

function readQueryInputParam(searchParams: unknown, key: string): unknown {
  if (safeIsInstanceOf(searchParams, URLSearchParams)) {
    try {
      return searchParams.get(key);
    } catch {
      return undefined;
    }
  }
  if (isPlainRecord(searchParams)) {
    return ownProp(searchParams, key);
  }
  return undefined;
}

function sanitizeChainPathSlug(rawSlug: unknown): string | null {
  if (
    typeof rawSlug !== 'string' ||
    rawSlug.length > MAX_SLUG_INPUT_LENGTH ||
    hasLoneSurrogate(rawSlug)
  ) {
    return null;
  }
  const cleaned = trimEdgeControlAndWhitespace(
    rawSlug.replace(/\p{Cc}+/gu, '')
  ).toLowerCase();
  if (
    !cleaned ||
    cleaned.length > 120 ||
    !SAFE_CHAIN_PATH_SLUG_RE.test(cleaned) ||
    cleaned.includes('..') ||
    cleaned.endsWith('.') ||
    UNSAFE_CHAIN_SLUGS.has(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

export type ChainBranchesQueryParseResult =
  | { readonly ok: true; readonly params: ChainBranchesQueryParams }
  | { readonly ok: false; readonly error: string };

export function parseChainBranchesQueryParams(
  searchParams: ChainBranchesQueryInput
): ChainBranchesQueryParseResult {
  const rawProvince = readQueryInputParam(searchParams, 'province');
  let provinceCode: string | null = null;
  if (rawProvince !== undefined && rawProvince !== null) {
    if (
      typeof rawProvince !== 'string' ||
      rawProvince.length > MAX_QUERY_VALUE_LENGTH ||
      hasLoneSurrogate(rawProvince)
    ) {
      return { ok: false, error: 'Invalid province parameter' };
    }
    const trimmedProvince = trimEdgeControlAndWhitespace(rawProvince);
    if (trimmedProvince) {
      const cleaned = sanitizePlaceAdminCode(trimmedProvince.toLowerCase());
      if (!cleaned) {
        return { ok: false, error: 'Invalid province parameter' };
      }
      provinceCode = cleaned;
    }
  }

  const rawDistrict = readQueryInputParam(searchParams, 'district');
  let districtCode: string | null = null;
  if (rawDistrict !== undefined && rawDistrict !== null) {
    if (
      typeof rawDistrict !== 'string' ||
      rawDistrict.length > MAX_QUERY_VALUE_LENGTH ||
      hasLoneSurrogate(rawDistrict)
    ) {
      return { ok: false, error: 'Invalid district parameter' };
    }
    const trimmedDistrict = trimEdgeControlAndWhitespace(rawDistrict);
    if (trimmedDistrict) {
      const cleaned = sanitizePlaceAdminCode(trimmedDistrict.toLowerCase());
      if (!cleaned) {
        return { ok: false, error: 'Invalid district parameter' };
      }
      // District slugs collide across provinces; only honor district when province is set.
      districtCode = provinceCode ? cleaned : null;
    }
  }

  const rawSort = readQueryInputParam(searchParams, 'sort');
  let sort: ChainBranchSortOption = 'rating_desc';
  if (rawSort !== undefined && rawSort !== null) {
    if (
      typeof rawSort !== 'string' ||
      rawSort.length > MAX_QUERY_VALUE_LENGTH ||
      hasLoneSurrogate(rawSort)
    ) {
      return {
        ok: false,
        error: `Invalid sort parameter. Allowed values: ${CHAIN_BRANCH_SORT_OPTIONS.join(', ')}`,
      };
    }
    const trimmedSort = trimEdgeControlAndWhitespace(rawSort);
    if (trimmedSort) {
      const candidate = trimmedSort.toLowerCase();
      if (!VALID_CHAIN_SORTS.has(candidate)) {
        return {
          ok: false,
          error: `Invalid sort parameter. Allowed values: ${CHAIN_BRANCH_SORT_OPTIONS.join(', ')}`,
        };
      }
      sort = candidate as ChainBranchSortOption;
    }
  }

  const rawLimit = readQueryInputParam(searchParams, 'limit');
  let limit = DEFAULT_CHAIN_BRANCHES_LIMIT;
  if (
    rawLimit !== undefined &&
    rawLimit !== null &&
    !(
      typeof rawLimit === 'string' &&
      rawLimit.length <= MAX_QUERY_VALUE_LENGTH &&
      !hasLoneSurrogate(rawLimit) &&
      !trimEdgeControlAndWhitespace(rawLimit)
    )
  ) {
    if (
      typeof rawLimit === 'string' &&
      (rawLimit.length > MAX_QUERY_VALUE_LENGTH || hasLoneSurrogate(rawLimit))
    ) {
      return {
        ok: false,
        error: `Invalid limit parameter (expected integer between 1 and ${MAX_CHAIN_BRANCHES_LIMIT})`,
      };
    }
    const parsed = parseFiniteDecimalInput(rawLimit);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < 1 ||
      parsed > MAX_CHAIN_BRANCHES_LIMIT
    ) {
      return {
        ok: false,
        error: `Invalid limit parameter (expected integer between 1 and ${MAX_CHAIN_BRANCHES_LIMIT})`,
      };
    }
    limit = normalizeZero(parsed);
  }

  const rawOffset = readQueryInputParam(searchParams, 'offset');
  let offset = 0;
  if (
    rawOffset !== undefined &&
    rawOffset !== null &&
    !(
      typeof rawOffset === 'string' &&
      rawOffset.length <= MAX_QUERY_VALUE_LENGTH &&
      !hasLoneSurrogate(rawOffset) &&
      !trimEdgeControlAndWhitespace(rawOffset)
    )
  ) {
    if (
      typeof rawOffset === 'string' &&
      (rawOffset.length > MAX_QUERY_VALUE_LENGTH || hasLoneSurrogate(rawOffset))
    ) {
      return {
        ok: false,
        error: `Invalid offset parameter (expected integer between 0 and ${MAX_CHAIN_BRANCH_OFFSET})`,
      };
    }
    const parsed = parseFiniteDecimalInput(rawOffset);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < 0 ||
      parsed > MAX_CHAIN_BRANCH_OFFSET
    ) {
      return {
        ok: false,
        error: `Invalid offset parameter (expected integer between 0 and ${MAX_CHAIN_BRANCH_OFFSET})`,
      };
    }
    offset = normalizeZero(parsed);
  }

  return {
    ok: true,
    params: {
      provinceCode,
      districtCode,
      sort,
      limit,
      offset,
    },
  };
}

export interface ChainBranchesHandlerDeps {
  readonly resolveChain?: (
    slug: string
  ) => Promise<PublishedChainItemRecord | null>;
  readonly readBranches?: (
    chainItemId: string,
    options: GetChainBranchesOptions
  ) => Promise<ChainBranchesPayload>;
}

function resolveHandlerDeps(deps: unknown): {
  resolveChain: (slug: string) => Promise<PublishedChainItemRecord | null>;
  readBranches: (
    chainItemId: string,
    options: GetChainBranchesOptions
  ) => Promise<ChainBranchesPayload>;
} {
  if (!isPlainRecord(deps)) {
    return {
      resolveChain: resolvePublishedChainItemBySlug,
      readBranches: getCachedChainBranches,
    };
  }
  const rawResolveChain = ownProp(deps, 'resolveChain');
  const rawReadBranches = ownProp(deps, 'readBranches');
  return {
    resolveChain:
      typeof rawResolveChain === 'function'
        ? (rawResolveChain as NonNullable<
            ChainBranchesHandlerDeps['resolveChain']
          >)
        : resolvePublishedChainItemBySlug,
    readBranches:
      typeof rawReadBranches === 'function'
        ? (rawReadBranches as NonNullable<
            ChainBranchesHandlerDeps['readBranches']
          >)
        : getCachedChainBranches,
  };
}

function isMalformedRawUrl(rawUrl: string): boolean {
  if (
    rawUrl.length === 0 ||
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return true;
  }
  const trimmed = rawUrl.trim();
  return (
    trimmed.length === 0 ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('/\\') ||
    rawUrl.startsWith('\\') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    trimmed.startsWith('\\')
  );
}

function copyBoundedSearchParams(rawParams: unknown): URLSearchParams | null {
  if (
    rawParams === null ||
    typeof rawParams !== 'object' ||
    safeIsArray(rawParams)
  ) {
    return null;
  }
  if (!hasNonObjectProtoProp(rawParams, 'entries')) {
    return null;
  }
  let entriesFn: unknown;
  try {
    entriesFn = (rawParams as { entries?: unknown }).entries;
  } catch {
    return null;
  }
  if (typeof entriesFn !== 'function') {
    return null;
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
      return null;
    }
    for (const entry of iterator) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return null;
      }
      if (
        !safeIsArray(entry) ||
        entry.length < 2 ||
        !Object.hasOwn(entry, 0) ||
        !Object.hasOwn(entry, 1)
      ) {
        return null;
      }
      const rawKey = entry[0];
      const rawVal = entry[1];
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return null;
      }
      if (
        HAS_LONE_SURROGATE_RE.test(rawKey) ||
        HAS_LONE_SURROGATE_RE.test(rawVal)
      ) {
        return null;
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return null;
      }
      URLSearchParams.prototype.append.call(clean, rawKey, rawVal);
    }
  } catch {
    return null;
  }
  return clean;
}

function parseValidatedRequestUrl(rawUrl: string): URL | null {
  if (isMalformedRawUrl(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  const isRelative = trimmed.startsWith('/');
  let parsed: URL;
  try {
    parsed = isRelative
      ? new URL(trimmed, 'https://rate.vn')
      : new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    (isRelative && parsed.origin !== 'https://rate.vn')
  ) {
    return null;
  }
  if (copyBoundedSearchParams(parsed.searchParams) === null) {
    return null;
  }
  return parsed;
}

function extractValidatedRequestUrl(request: unknown): URL | null {
  const isRequestObj = safeIsInstanceOf(request, Request);
  if (!isRequestObj && !isPlainRecord(request)) {
    return null;
  }
  const reqObj = request as object;

  let parsedFromNextUrl: URL | null = null;
  let copiedNextUrlParams: URLSearchParams | null = null;
  let validatedNextUrlHref: string | null = null;
  if (hasNonObjectProtoProp(reqObj, 'nextUrl')) {
    let nextUrl: unknown;
    try {
      nextUrl = (reqObj as { nextUrl?: unknown }).nextUrl;
    } catch {
      return null;
    }
    if (nextUrl !== undefined) {
      if (
        nextUrl === null ||
        typeof nextUrl !== 'object' ||
        safeIsArray(nextUrl)
      ) {
        return null;
      }
      if (hasNonObjectProtoProp(nextUrl, 'href')) {
        let href: unknown;
        try {
          href = (nextUrl as { href?: unknown }).href;
        } catch {
          return null;
        }
        if (href !== undefined) {
          if (typeof href !== 'string') return null;
          const parsedHref = parseValidatedRequestUrl(href);
          if (!parsedHref) return null;
          validatedNextUrlHref = href;
          parsedFromNextUrl = parsedHref;
        }
      }
      if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
        let rawSp: unknown;
        try {
          rawSp = (nextUrl as { searchParams?: unknown }).searchParams;
        } catch {
          return null;
        }
        if (rawSp !== undefined) {
          const copied = copyBoundedSearchParams(rawSp);
          if (copied === null) {
            return null;
          }
          copiedNextUrlParams = copied;
        }
      }
    }
  }

  let parsedFromUrl: URL | null = null;
  if (hasNonObjectProtoProp(reqObj, 'url')) {
    let rawUrl: unknown;
    try {
      rawUrl = (reqObj as { url?: unknown }).url;
    } catch {
      return null;
    }
    if (rawUrl !== undefined) {
      if (typeof rawUrl !== 'string') return null;
      if (validatedNextUrlHref !== null && rawUrl === validatedNextUrlHref) {
        parsedFromUrl = parsedFromNextUrl;
      } else {
        const parsed = parseValidatedRequestUrl(rawUrl);
        if (!parsed) return null;
        parsedFromUrl = parsed;
      }
    }
  }

  const baseUrl = parsedFromNextUrl ?? parsedFromUrl;
  if (!baseUrl) {
    return null;
  }
  if (copiedNextUrlParams !== null) {
    const resolved = new URL(`${baseUrl.origin}${baseUrl.pathname}`);
    for (const [k, v] of URLSearchParams.prototype.entries.call(
      copiedNextUrlParams
    )) {
      URLSearchParams.prototype.append.call(resolved.searchParams, k, v);
    }
    return resolved;
  }
  return baseUrl;
}

function safeFormatDisplayTitle(
  name: string,
  slug: string,
  categorySlug: string | null,
  locale: ReturnType<typeof normalizeRateLocale>
): string {
  try {
    const formatted = formatProductDisplayTitle(
      {
        name,
        slug,
        category_slug: categorySlug,
      },
      locale,
      { categorySlug }
    );
    return typeof formatted === 'string'
      ? sanitizeLoneSurrogates(formatted)
      : name;
  } catch {
    return name;
  }
}

function normalizePlainRecordArray(
  rawList: unknown
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const entry of denseArrayElements(rawList, MAX_CHAIN_FACET_ITEMS)) {
    if (!isPlainRecord(entry)) continue;
    appendItem(out, copySafeOwnRecord(entry));
  }
  return out;
}

function normalizeLocalizedBranchesPayload(
  rawData: unknown,
  locale: ReturnType<typeof normalizeRateLocale>,
  fallbackLimit: number,
  fallbackOffset: number
): Record<string, unknown> {
  const safeFallbackLimit = readPositiveIntOrFallback(
    fallbackLimit,
    DEFAULT_CHAIN_BRANCHES_LIMIT
  );
  const safeFallbackOffset = readNonNegativeIntOrFallback(fallbackOffset, 0);

  if (!isPlainRecord(rawData)) {
    const emptyPayload = Object.create(null) as Record<string, unknown>;
    setOwnProperty(emptyPayload, 'total', 0);
    setOwnProperty(emptyPayload, 'filtered_total', 0);
    setOwnProperty(emptyPayload, 'limit', safeFallbackLimit);
    setOwnProperty(emptyPayload, 'offset', safeFallbackOffset);
    setOwnProperty(emptyPayload, 'provinces', []);
    setOwnProperty(emptyPayload, 'districts', []);
    setOwnProperty(emptyPayload, 'branches', []);
    return emptyPayload;
  }

  const out = copySafeOwnRecord(rawData, PAYLOAD_DEFERRED_KEYS);
  const rawBranches = ownProp(rawData, 'branches');
  const localizedBranches: Array<Record<string, unknown>> = [];

  for (const rawBranch of denseArrayElements(
    rawBranches,
    MAX_CHAIN_BRANCH_ITEMS
  )) {
    if (!isPlainRecord(rawBranch)) continue;

    const branchCopy = copySafeOwnRecord(rawBranch);
    const rawName = ownProp(rawBranch, 'name');
    const rawSlug = ownProp(rawBranch, 'slug');
    const rawCategorySlug = ownProp(rawBranch, 'category_slug');

    const branchName =
      typeof rawName === 'string' ? sanitizeLoneSurrogates(rawName) : '';
    const branchSlug =
      typeof rawSlug === 'string' ? sanitizeLoneSurrogates(rawSlug) : '';
    const branchCategorySlug =
      typeof rawCategorySlug === 'string'
        ? sanitizeLoneSurrogates(rawCategorySlug)
        : null;

    setOwnProperty(
      branchCopy,
      'display_name',
      safeFormatDisplayTitle(branchName, branchSlug, branchCategorySlug, locale)
    );
    appendItem(localizedBranches, branchCopy);
  }

  setOwnProperty(
    out,
    'total',
    readNonNegativeIntOrFallback(
      ownProp(rawData, 'total'),
      localizedBranches.length
    )
  );
  setOwnProperty(
    out,
    'filtered_total',
    readNonNegativeIntOrFallback(
      ownProp(rawData, 'filtered_total'),
      localizedBranches.length
    )
  );
  setOwnProperty(
    out,
    'limit',
    readPositiveIntOrFallback(ownProp(rawData, 'limit'), safeFallbackLimit)
  );
  setOwnProperty(
    out,
    'offset',
    readNonNegativeIntOrFallback(ownProp(rawData, 'offset'), safeFallbackOffset)
  );
  setOwnProperty(
    out,
    'provinces',
    normalizePlainRecordArray(ownProp(rawData, 'provinces'))
  );
  setOwnProperty(
    out,
    'districts',
    normalizePlainRecordArray(ownProp(rawData, 'districts'))
  );
  setOwnProperty(out, 'branches', localizedBranches);
  return out;
}

function readSafeErrorDetails(err: unknown): {
  code: string | undefined;
  message: string | undefined;
  status: number | undefined;
} {
  if (safeIsInstanceOf(err, Error)) {
    const errRecord = err as unknown as Record<string, unknown>;
    let rawCode: unknown;
    let rawStatus: unknown;
    let rawMessage: unknown;
    try {
      rawCode = safeHasOwn(err, 'code') ? errRecord.code : undefined;
    } catch {
      rawCode = undefined;
    }
    try {
      rawStatus = safeHasOwn(err, 'status') ? errRecord.status : undefined;
    } catch {
      rawStatus = undefined;
    }
    try {
      rawMessage = err.message;
    } catch {
      rawMessage = undefined;
    }
    const cleanCode =
      typeof rawCode === 'string'
        ? truncateUtf16Safe(sanitizeLoneSurrogates(rawCode), 64)
        : '';
    const cleanMessage =
      typeof rawMessage === 'string'
        ? truncateUtf16Safe(
            sanitizeLoneSurrogates(rawMessage),
            MAX_ERROR_TEXT_LENGTH
          )
        : '';
    return {
      code: cleanCode || undefined,
      message: cleanMessage || undefined,
      status:
        typeof rawStatus === 'number' && Number.isFinite(rawStatus)
          ? normalizeZero(rawStatus)
          : undefined,
    };
  }
  if (!isPlainRecord(err)) {
    return { code: undefined, message: undefined, status: undefined };
  }
  const rawCode = ownProp(err, 'code');
  const rawMessage = ownProp(err, 'message');
  const rawStatus = ownProp(err, 'status');
  const cleanCode =
    typeof rawCode === 'string'
      ? truncateUtf16Safe(sanitizeLoneSurrogates(rawCode), 64)
      : '';
  const cleanMessage =
    typeof rawMessage === 'string'
      ? truncateUtf16Safe(
          sanitizeLoneSurrogates(rawMessage),
          MAX_ERROR_TEXT_LENGTH
        )
      : '';
  return {
    code: cleanCode || undefined,
    message: cleanMessage || undefined,
    status:
      typeof rawStatus === 'number' && Number.isFinite(rawStatus)
        ? normalizeZero(rawStatus)
        : undefined,
  };
}

function safeSerializeCaughtError(err: unknown): Record<string, unknown> {
  if (safeIsInstanceOf(err, Error)) {
    const details = readSafeErrorDetails(err);
    try {
      const serialized = serializeError(err);
      return {
        ...serialized,
        ...(details.status !== undefined ? { status: details.status } : {}),
      };
    } catch {
      return {
        message: details.message ?? 'Unexpected error',
        ...(details.code !== undefined ? { code: details.code } : {}),
        ...(details.status !== undefined ? { status: details.status } : {}),
      };
    }
  }
  if (isPlainRecord(err)) {
    try {
      return serializeError(copySafeOwnRecord(err));
    } catch {
      return { message: 'Unexpected error' };
    }
  }
  if (safeIsArray(err)) {
    return { message: 'Unexpected array error' };
  }
  if (
    typeof err === 'string' ||
    typeof err === 'number' ||
    typeof err === 'boolean'
  ) {
    try {
      return serializeError(
        typeof err === 'string'
          ? truncateUtf16Safe(
              sanitizeLoneSurrogates(err),
              MAX_ERROR_TEXT_LENGTH
            )
          : err
      );
    } catch {
      return { message: 'Unexpected error' };
    }
  }
  return { message: 'Unexpected error' };
}

export async function handleChainBranchesGet(
  request: Request,
  context: { params: Promise<{ slug: string }> },
  deps?: ChainBranchesHandlerDeps
): Promise<NextResponse> {
  try {
    const rawParams = isPlainRecord(context)
      ? ownProp(context, 'params')
      : undefined;
    const resolvedParams =
      rawParams !== undefined && rawParams !== null
        ? await rawParams
        : undefined;
    const rawSlug = isPlainRecord(resolvedParams)
      ? ownProp(resolvedParams, 'slug')
      : undefined;
    const cleanSlug = sanitizeChainPathSlug(rawSlug);
    if (!cleanSlug) {
      return NextResponse.json(
        buildNullProtoErrorBody('Invalid chain slug', 'INVALID_QUERY'),
        { status: 400, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }

    const url = extractValidatedRequestUrl(request);
    if (!url) {
      return NextResponse.json(
        buildNullProtoErrorBody('Invalid request URL', 'INVALID_QUERY'),
        { status: 400, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }

    const rawLocaleParam = URLSearchParams.prototype.get.call(
      url.searchParams,
      'locale'
    );
    const locale = normalizeRateLocale(
      typeof rawLocaleParam === 'string'
        ? sliceUtf16Safe(rawLocaleParam, MAX_LOCALE_PARAM_LENGTH)
        : rawLocaleParam
    );
    const parsed = parseChainBranchesQueryParams(url.searchParams);
    if (!parsed.ok) {
      return NextResponse.json(
        buildNullProtoErrorBody(parsed.error, 'INVALID_QUERY'),
        { status: 400, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }

    const { resolveChain, readBranches } = resolveHandlerDeps(deps);
    const rawChain = await resolveChain(cleanSlug);
    if (!isPlainRecord(rawChain)) {
      return NextResponse.json(
        buildNullProtoErrorBody('Chain not found', 'NOT_FOUND'),
        { status: 404, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }

    const rawChainId = ownProp(rawChain, 'id');
    const rawChainSlug = ownProp(rawChain, 'slug');
    const rawChainName = ownProp(rawChain, 'name');
    const rawCategorySlug = ownProp(rawChain, 'categorySlug');
    const safeChainId =
      typeof rawChainId === 'string' ? sanitizeLoneSurrogates(rawChainId) : '';
    const safeChainSlug =
      typeof rawChainSlug === 'string'
        ? sanitizeLoneSurrogates(rawChainSlug)
        : '';
    const safeChainName =
      typeof rawChainName === 'string'
        ? sanitizeLoneSurrogates(rawChainName)
        : '';
    if (
      !trimEdgeControlAndWhitespace(safeChainId) ||
      !trimEdgeControlAndWhitespace(safeChainSlug) ||
      !trimEdgeControlAndWhitespace(safeChainName)
    ) {
      return NextResponse.json(
        buildNullProtoErrorBody('Chain not found', 'NOT_FOUND'),
        { status: 404, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }

    const rawData = await readBranches(safeChainId, {
      provinceCode: parsed.params.provinceCode,
      districtCode: parsed.params.districtCode,
      sort: parsed.params.sort,
      limit: parsed.params.limit,
      offset: parsed.params.offset,
    });

    const sanitizedCategorySlug =
      typeof rawCategorySlug === 'string'
        ? trimEdgeControlAndWhitespace(sanitizeLoneSurrogates(rawCategorySlug))
        : '';
    const chainCategorySlug = sanitizedCategorySlug || 'chains';

    const localizedData = normalizeLocalizedBranchesPayload(
      rawData,
      locale,
      parsed.params.limit,
      parsed.params.offset
    );

    const chainObj = Object.create(null) as Record<string, unknown>;
    setOwnProperty(chainObj, 'id', safeChainId);
    setOwnProperty(chainObj, 'slug', safeChainSlug);
    setOwnProperty(chainObj, 'name', safeChainName);
    setOwnProperty(
      chainObj,
      'display_name',
      safeFormatDisplayTitle(
        safeChainName,
        safeChainSlug,
        chainCategorySlug,
        locale
      )
    );
    setOwnProperty(chainObj, 'category_slug', chainCategorySlug);

    const responseBody = Object.create(null) as Record<string, unknown>;
    setOwnProperty(responseBody, 'ok', true);
    setOwnProperty(responseBody, 'chain', chainObj);
    setOwnProperty(responseBody, 'data', localizedData);

    const freshnessCandidates: string[] = [];
    const chainFreshness = safeExtractRecordsFreshness(rawChain);
    if (chainFreshness !== DATA_FRESHNESS_UNKNOWN) {
      appendItem(freshnessCandidates, chainFreshness);
    }
    const rawBranches = ownProp(localizedData, 'branches');
    if (safeIsArray(rawBranches)) {
      const branchesFreshness = safeExtractRecordsFreshness(
        rawBranches,
        undefined,
        { chunked: true }
      );
      if (branchesFreshness !== DATA_FRESHNESS_UNKNOWN) {
        appendItem(freshnessCandidates, branchesFreshness);
      }
    }
    const payloadFreshness = safeExtractRecordsFreshness(localizedData);
    if (payloadFreshness !== DATA_FRESHNESS_UNKNOWN) {
      appendItem(freshnessCandidates, payloadFreshness);
    }
    const dataFreshness =
      freshnessCandidates.length > 0
        ? resolveNewestFreshnessIso(freshnessCandidates)
        : DATA_FRESHNESS_UNKNOWN;

    return NextResponse.json(responseBody, {
      status: 200,
      headers: {
        ...PUBLIC_API_NOSNIFF_HEADERS,
        [DATA_FRESHNESS_HEADER]: dataFreshness,
        'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
      },
    });
  } catch (err) {
    if (safeIsRateDataUnavailableError(err)) {
      return NextResponse.json(
        buildNullProtoErrorBody(
          'Chain branches are temporarily unavailable',
          'SERVICE_UNAVAILABLE'
        ),
        { status: 503, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }
    log.error('GET /api/v1/rate/chains/[slug]/branches failed', {
      err: safeSerializeCaughtError(err),
    });
    return NextResponse.json(
      buildNullProtoErrorBody('Failed to load chain branches'),
      { status: 500, headers: PUBLIC_API_ERROR_HEADERS }
    );
  }
}
