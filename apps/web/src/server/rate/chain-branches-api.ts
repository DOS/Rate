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
import { createLogger, serializeError } from '@/lib/logger';
import { sanitizePlaceAdminCode } from '@/lib/place-details';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseFiniteDecimalInput,
  trimEdgeControlAndWhitespace,
} from './api-handler';

const log = createLogger('api.chain-branches');

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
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
const MAX_QUERY_VALUE_LENGTH = 256;
const MAX_SLUG_INPUT_LENGTH = 512;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_ERROR_TEXT_LENGTH = 512;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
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

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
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
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function sanitizeLoneSurrogates(str: string): string {
  if (!hasLoneSurrogate(str)) return str;
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += str.slice(i, i + 2);
        i += 1;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Drop lone low surrogate.
    } else {
      out += str[i];
    }
  }
  return out;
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
      out.push(value[idx]);
    } catch {
      // Skip throwing element getters or revoked proxies.
    }
  }
  return out;
}

function copySafeOwnRecord(
  record: Record<string, unknown>
): Record<string, unknown> {
  const entries = new Map<string, unknown>();
  const keys = safeObjectKeys(record);
  for (
    let i = 0;
    i < keys.length && entries.size < MAX_COPY_OBJECT_KEYS;
    i += 1
  ) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key)) continue;
    const read = tryReadOwnProp(record, key);
    if (!read.ok) continue;
    const val =
      typeof read.value === 'number' && Object.is(read.value, -0)
        ? 0
        : read.value;
    entries.set(key, val);
  }
  return Object.fromEntries(entries);
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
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

function readRequestUrl(request: unknown): string | null {
  let rawUrl: unknown = null;
  if (safeIsInstanceOf(request, Request)) {
    try {
      rawUrl = request.url;
    } catch {
      return null;
    }
  } else if (isPlainRecord(request)) {
    rawUrl = ownProp(request, 'url');
  }
  if (
    typeof rawUrl !== 'string' ||
    !rawUrl ||
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    hasLoneSurrogate(rawUrl) ||
    /\p{Cc}/u.test(rawUrl)
  ) {
    return null;
  }
  return rawUrl;
}

function normalizePlainRecordArray(
  rawList: unknown
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const entry of denseArrayElements(rawList, MAX_CHAIN_FACET_ITEMS)) {
    if (!isPlainRecord(entry)) continue;
    out.push(copySafeOwnRecord(entry));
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
    return {
      total: 0,
      filtered_total: 0,
      limit: safeFallbackLimit,
      offset: safeFallbackOffset,
      provinces: [],
      districts: [],
      branches: [],
    };
  }

  const base = copySafeOwnRecord(rawData);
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

    localizedBranches.push({
      ...branchCopy,
      display_name: formatProductDisplayTitle(
        {
          name: branchName,
          slug: branchSlug,
          category_slug: branchCategorySlug,
        },
        locale,
        { categorySlug: branchCategorySlug }
      ),
    });
  }

  return {
    ...base,
    total: readNonNegativeIntOrFallback(
      ownProp(rawData, 'total'),
      localizedBranches.length
    ),
    filtered_total: readNonNegativeIntOrFallback(
      ownProp(rawData, 'filtered_total'),
      localizedBranches.length
    ),
    limit: readPositiveIntOrFallback(
      ownProp(rawData, 'limit'),
      safeFallbackLimit
    ),
    offset: readNonNegativeIntOrFallback(
      ownProp(rawData, 'offset'),
      safeFallbackOffset
    ),
    provinces: normalizePlainRecordArray(ownProp(rawData, 'provinces')),
    districts: normalizePlainRecordArray(ownProp(rawData, 'districts')),
    branches: localizedBranches,
  };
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
      return jsonApiError(
        400,
        'Invalid chain slug',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }

    const rawUrl = readRequestUrl(request);
    if (!rawUrl) {
      return jsonApiError(
        400,
        'Invalid request URL',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return jsonApiError(
        400,
        'Invalid request URL',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }

    const locale = normalizeRateLocale(url.searchParams.get('locale'));
    const parsed = parseChainBranchesQueryParams(url.searchParams);
    if (!parsed.ok) {
      return jsonApiError(
        400,
        parsed.error,
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }

    const { resolveChain, readBranches } = resolveHandlerDeps(deps);
    const rawChain = await resolveChain(cleanSlug);
    if (!isPlainRecord(rawChain)) {
      return NextResponse.json(
        { ok: false, error: 'Chain not found', code: 'NOT_FOUND' },
        { status: 404, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }

    const chainId = ownProp(rawChain, 'id');
    const chainSlug = ownProp(rawChain, 'slug');
    const chainName = ownProp(rawChain, 'name');
    const rawCategorySlug = ownProp(rawChain, 'categorySlug');
    if (
      typeof chainId !== 'string' ||
      !trimEdgeControlAndWhitespace(chainId) ||
      typeof chainSlug !== 'string' ||
      !trimEdgeControlAndWhitespace(chainSlug) ||
      typeof chainName !== 'string' ||
      !trimEdgeControlAndWhitespace(chainName)
    ) {
      return NextResponse.json(
        { ok: false, error: 'Chain not found', code: 'NOT_FOUND' },
        { status: 404, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }

    const rawData = await readBranches(chainId, {
      provinceCode: parsed.params.provinceCode,
      districtCode: parsed.params.districtCode,
      sort: parsed.params.sort,
      limit: parsed.params.limit,
      offset: parsed.params.offset,
    });

    const chainCategorySlug =
      typeof rawCategorySlug === 'string' &&
      trimEdgeControlAndWhitespace(rawCategorySlug)
        ? trimEdgeControlAndWhitespace(rawCategorySlug)
        : 'chains';

    const localizedData = normalizeLocalizedBranchesPayload(
      rawData,
      locale,
      parsed.params.limit,
      parsed.params.offset
    );

    return NextResponse.json(
      {
        ok: true,
        chain: {
          id: chainId,
          slug: chainSlug,
          name: chainName,
          display_name: formatProductDisplayTitle(
            {
              name: chainName,
              slug: chainSlug,
              category_slug: chainCategorySlug,
            },
            locale,
            { categorySlug: chainCategorySlug }
          ),
          category_slug: chainCategorySlug,
        },
        data: localizedData,
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
        },
      }
    );
  } catch (err) {
    log.error('GET /api/v1/rate/chains/[slug]/branches failed', {
      err: safeSerializeCaughtError(err),
    });
    return jsonApiError(
      500,
      'Failed to load chain branches',
      safeIsInstanceOf(err, Error) ? err : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
