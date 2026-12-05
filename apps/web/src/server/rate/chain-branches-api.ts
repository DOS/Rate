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
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function hasOwnIndex(arr: readonly unknown[], index: number): boolean {
  return Object.prototype.hasOwnProperty.call(arr, index);
}

function copySafeOwnRecord(
  record: Record<string, unknown>
): Record<string, unknown> {
  const entries = new Map<string, unknown>();
  for (const key of Object.keys(record)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) continue;
    entries.set(key, ownProp(record, key));
  }
  return Object.fromEntries(entries);
}

function readNonNegativeIntOrFallback(
  value: unknown,
  fallback: number
): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return fallback;
}

function readPositiveIntOrFallback(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return fallback;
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
  if (searchParams instanceof URLSearchParams) {
    return searchParams.get(key);
  }
  if (isPlainRecord(searchParams)) {
    return ownProp(searchParams, key);
  }
  return undefined;
}

function sanitizeChainPathSlug(rawSlug: unknown): string | null {
  if (typeof rawSlug !== 'string') return null;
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
    if (typeof rawProvince !== 'string') {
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
    if (typeof rawDistrict !== 'string') {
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
    if (typeof rawSort !== 'string') {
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
    !(typeof rawLimit === 'string' && !trimEdgeControlAndWhitespace(rawLimit))
  ) {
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
    limit = parsed;
  }

  const rawOffset = readQueryInputParam(searchParams, 'offset');
  let offset = 0;
  if (
    rawOffset !== undefined &&
    rawOffset !== null &&
    !(typeof rawOffset === 'string' && !trimEdgeControlAndWhitespace(rawOffset))
  ) {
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
    offset = parsed;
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
  if (request instanceof Request) {
    return typeof request.url === 'string' ? request.url : null;
  }
  if (isPlainRecord(request)) {
    const rawUrl = ownProp(request, 'url');
    return typeof rawUrl === 'string' ? rawUrl : null;
  }
  return null;
}

function normalizePlainRecordArray(
  rawList: unknown
): Array<Record<string, unknown>> {
  if (!Array.isArray(rawList)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < rawList.length; i += 1) {
    if (!hasOwnIndex(rawList, i)) continue;
    const entry: unknown = rawList[i];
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
  if (!isPlainRecord(rawData)) {
    return {
      total: 0,
      filtered_total: 0,
      limit: fallbackLimit,
      offset: fallbackOffset,
      provinces: [],
      districts: [],
      branches: [],
    };
  }

  const base = copySafeOwnRecord(rawData);
  const rawBranches = ownProp(rawData, 'branches');
  const localizedBranches: Array<Record<string, unknown>> = [];

  if (Array.isArray(rawBranches)) {
    for (let i = 0; i < rawBranches.length; i += 1) {
      if (!hasOwnIndex(rawBranches, i)) continue;
      const rawBranch: unknown = rawBranches[i];
      if (!isPlainRecord(rawBranch)) continue;

      const branchCopy = copySafeOwnRecord(rawBranch);
      const rawName = ownProp(rawBranch, 'name');
      const rawSlug = ownProp(rawBranch, 'slug');
      const rawCategorySlug = ownProp(rawBranch, 'category_slug');

      const branchName = typeof rawName === 'string' ? rawName : '';
      const branchSlug = typeof rawSlug === 'string' ? rawSlug : '';
      const branchCategorySlug =
        typeof rawCategorySlug === 'string' ? rawCategorySlug : null;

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
    limit: readPositiveIntOrFallback(ownProp(rawData, 'limit'), fallbackLimit),
    offset: readNonNegativeIntOrFallback(
      ownProp(rawData, 'offset'),
      fallbackOffset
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
  if (err instanceof Error) {
    const errRecord = err as unknown as Record<string, unknown>;
    const rawCode = Object.prototype.hasOwnProperty.call(err, 'code')
      ? errRecord.code
      : undefined;
    const rawStatus = Object.prototype.hasOwnProperty.call(err, 'status')
      ? errRecord.status
      : undefined;
    return {
      code: typeof rawCode === 'string' && rawCode ? rawCode : undefined,
      message:
        typeof err.message === 'string' && err.message
          ? err.message
          : undefined,
      status:
        typeof rawStatus === 'number' && Number.isFinite(rawStatus)
          ? rawStatus
          : undefined,
    };
  }
  if (!isPlainRecord(err)) {
    return { code: undefined, message: undefined, status: undefined };
  }
  const rawCode = ownProp(err, 'code');
  const rawMessage = ownProp(err, 'message');
  const rawStatus = ownProp(err, 'status');
  return {
    code: typeof rawCode === 'string' && rawCode ? rawCode : undefined,
    message:
      typeof rawMessage === 'string' && rawMessage ? rawMessage : undefined,
    status:
      typeof rawStatus === 'number' && Number.isFinite(rawStatus)
        ? rawStatus
        : undefined,
  };
}

function safeSerializeCaughtError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const details = readSafeErrorDetails(err);
    const serialized = serializeError(err);
    return {
      ...serialized,
      ...(details.status !== undefined ? { status: details.status } : {}),
    };
  }
  if (isPlainRecord(err)) {
    return serializeError(copySafeOwnRecord(err));
  }
  if (Array.isArray(err)) {
    return { message: 'Unexpected array error' };
  }
  if (
    typeof err === 'string' ||
    typeof err === 'number' ||
    typeof err === 'boolean'
  ) {
    return serializeError(err);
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
      err instanceof Error ? err : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
