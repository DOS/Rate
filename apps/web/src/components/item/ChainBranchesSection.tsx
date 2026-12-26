'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import type {
  ChainBranchSortOption,
  ChainBranchSummary,
  ChainBranchesPayload,
  LocationDistrictFacet,
} from '@repo/shared-data/rules';
import { IntentLink } from '@/components/elementary/IntentLink';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import { readExpertScoreOrigin } from '@/lib/expert-citations';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import { formatNumber, toFormatLocale } from '@/lib/locale-format';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import {
  forEachOwnArrayEntry,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import {
  formatPlaceLocationDisplay,
  formatPlaceReferencePriceRange,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
} from '@/lib/place-display';
import { isCanonicalCategorySlug } from '@/lib/canonical-category-slugs';
import {
  normalizeCompareFiveStarRating,
  resolveCompareExpertRating10,
} from '@/lib/rating-score-resolvers';
import {
  DEFAULT_CHAIN_BRANCH_PAGE_SIZE,
  DEFAULT_CHAIN_BRANCH_SORT,
  hasChainBranchUrlParams,
  isDefaultChainBranchesUrlState,
  parseChainBranchesUrlState,
  sanitizeChainBranchSort,
  syncChainBranchesHistory,
  type ChainBranchesUrlState,
} from '@/lib/chain-branches-url';

const MAX_CHAIN_BRANCHES_RESPONSE_BYTES = 1_048_576;
const MAX_BRANCH_ROWS = 200;
const MAX_PROVINCE_FACETS = 200;
const MAX_DISTRICT_FACETS = 1_000;
const MAX_SLUG_LEN = 200;
const MAX_CODE_LEN = 128;
const MAX_TEXT_LEN = 240;
const MAX_ADDRESS_LEN = 320;
const MAX_URL_LEN = 2_048;
const MAX_PAGE_SIZE = 200;
const MAX_OFFSET = 1_000_000;
const MAX_COUNT = 10_000_000;
const UNSAFE_SLUG_CHARS_RE = /[/?#\\]/;
const JSON_CONTENT_TYPE_RE = /\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i;

export type ChainBranchWithDisplayName = ChainBranchSummary & {
  readonly display_name?: string | null;
};

export type ChainBranchesPayloadWithDisplayName = Omit<
  ChainBranchesPayload,
  'branches'
> & {
  readonly branches: readonly ChainBranchWithDisplayName[];
};

export interface ChainBranchesSectionProps {
  readonly chainSlug: string;
  readonly chainName: string;
  readonly initialData: ChainBranchesPayloadWithDisplayName;
  readonly locale?: string;
}

const EMPTY_CHAIN_BRANCHES_PAYLOAD: ChainBranchesPayloadWithDisplayName = {
  total: 0,
  filtered_total: 0,
  limit: DEFAULT_CHAIN_BRANCH_PAGE_SIZE,
  offset: 0,
  provinces: [],
  districts: [],
  branches: [],
};

export function sanitizeChainSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SLUG_LEN ||
    trimmed === '.' ||
    trimmed.includes('..') ||
    UNSAFE_SLUG_CHARS_RE.test(trimmed) ||
    UNSAFE_OBJECT_KEYS.has(trimmed.toLowerCase())
  ) {
    return null;
  }
  return trimmed;
}

export function sanitizeLocationCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_CODE_LEN ||
    trimmed === '.' ||
    trimmed.includes('..') ||
    UNSAFE_SLUG_CHARS_RE.test(trimmed) ||
    UNSAFE_OBJECT_KEYS.has(trimmed.toLowerCase())
  ) {
    return null;
  }
  return trimmed;
}

export function sanitizePositiveInt(
  raw: unknown,
  fallback: number,
  max = MAX_PAGE_SIZE
): number {
  const parsed = parseSafeDecimalNumber(raw);
  if (parsed === null || parsed < 1) return fallback;
  return normalizeZero(Math.min(max, Math.floor(parsed)));
}

export function sanitizeNonNegativeInt(
  raw: unknown,
  fallback = 0,
  max = MAX_OFFSET
): number {
  const parsed = parseSafeDecimalNumber(raw);
  if (parsed === null || parsed < 0) return fallback;
  return normalizeZero(Math.min(max, Math.floor(parsed)));
}

function sanitizeSafeThumbnailUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LEN) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function sanitizeChainBranchSummary(
  raw: unknown
): ChainBranchWithDisplayName | null {
  if (!isPlainRecord(raw)) return null;
  const slug = sanitizeChainSlug(readSafeOwnProp(raw, 'slug'));
  if (!slug) return null;

  const displayName = sanitizeInlineText(
    readSafeOwnProp(raw, 'display_name'),
    MAX_TEXT_LEN,
    true
  );
  const name =
    sanitizeInlineText(readSafeOwnProp(raw, 'name'), MAX_TEXT_LEN, true) ||
    displayName;
  if (!name) return null;

  const itemId =
    sanitizeInlineText(readSafeOwnProp(raw, 'item_id'), 128) || slug;
  const rawCat = readSafeOwnProp(raw, 'category_slug');
  const cleanCat =
    typeof rawCat === 'string' &&
    !HAS_CONTROL_CHAR_RE.test(rawCat) &&
    !HAS_LONE_SURROGATE_RE.test(rawCat)
      ? rawCat.trim().toLowerCase()
      : '';
  const categorySlug =
    cleanCat && isCanonicalCategorySlug(cleanCat) ? cleanCat : null;

  const address =
    sanitizeInlineText(
      readSafeOwnProp(raw, 'address'),
      MAX_ADDRESS_LEN,
      true
    ) || null;
  const priceTier =
    sanitizeInlineText(readSafeOwnProp(raw, 'price_tier'), 64, true) || null;
  const priceUnit =
    sanitizeInlineText(readSafeOwnProp(raw, 'price_unit'), 32, true) || null;
  const openingHours =
    sanitizeInlineText(readSafeOwnProp(raw, 'opening_hours'), 128, true) ||
    null;
  const phone =
    sanitizeInlineText(readSafeOwnProp(raw, 'phone'), 64, true) || null;
  const expertScoreOrigin = readExpertScoreOrigin(raw);

  return {
    item_id: itemId,
    slug,
    name,
    display_name: displayName || null,
    category_slug: categorySlug,
    thumbnail_url: sanitizeSafeThumbnailUrl(
      readSafeOwnProp(raw, 'thumbnail_url')
    ),
    rating_score: parseSafeDecimalNumber(readSafeOwnProp(raw, 'rating_score')),
    user_rating_weighted: parseSafeDecimalNumber(
      readSafeOwnProp(raw, 'user_rating_weighted')
    ),
    authentic_review_count: sanitizeNonNegativeInt(
      readSafeOwnProp(raw, 'authentic_review_count'),
      0,
      MAX_COUNT
    ),
    expert_rating: parseSafeDecimalNumber(
      readSafeOwnProp(raw, 'expert_rating')
    ),
    expert_source_count: sanitizeNonNegativeInt(
      readSafeOwnProp(raw, 'expert_source_count'),
      0,
      MAX_COUNT
    ),
    ...(expertScoreOrigin ? { expert_score_origin: expertScoreOrigin } : {}),
    address,
    province_code: sanitizeLocationCode(readSafeOwnProp(raw, 'province_code')),
    district_code: sanitizeLocationCode(readSafeOwnProp(raw, 'district_code')),
    price_min: parseSafeDecimalNumber(readSafeOwnProp(raw, 'price_min')),
    price_max: parseSafeDecimalNumber(readSafeOwnProp(raw, 'price_max')),
    price_tier: priceTier,
    price_unit: priceUnit,
    opening_hours: openingHours,
    phone,
    star_rating: parseSafeDecimalNumber(readSafeOwnProp(raw, 'star_rating')),
  };
}

export function sanitizeChainBranchesPayload(
  raw: unknown
): ChainBranchesPayloadWithDisplayName | null {
  if (!isPlainRecord(raw)) return null;
  const rawBranches = readSafeOwnProp(raw, 'branches');
  if (!safeIsArray(rawBranches)) return null;

  const branches: ChainBranchWithDisplayName[] = [];
  forEachOwnArrayEntry(rawBranches, MAX_BRANCH_ROWS, (entry) => {
    const clean = sanitizeChainBranchSummary(entry);
    if (clean) branches.push(clean);
  });

  const provinces: Array<{ code: string; count: number }> = [];
  const seenProvinces = new Set<string>();
  forEachOwnArrayEntry(
    readSafeOwnProp(raw, 'provinces'),
    MAX_PROVINCE_FACETS,
    (entry) => {
      if (!isPlainRecord(entry)) return;
      const code = sanitizeLocationCode(readSafeOwnProp(entry, 'code'));
      if (!code || seenProvinces.has(code)) return;
      seenProvinces.add(code);
      const count = sanitizeNonNegativeInt(
        readSafeOwnProp(entry, 'count'),
        0,
        MAX_COUNT
      );
      provinces.push({ code, count });
    }
  );

  const districts: LocationDistrictFacet[] = [];
  const seenDistricts = new Set<string>();
  forEachOwnArrayEntry(
    readSafeOwnProp(raw, 'districts'),
    MAX_DISTRICT_FACETS,
    (entry) => {
      if (!isPlainRecord(entry)) return;
      const code = sanitizeLocationCode(readSafeOwnProp(entry, 'code'));
      const provinceCode = sanitizeLocationCode(
        readSafeOwnProp(entry, 'province_code')
      );
      if (!code || !provinceCode) return;
      const key = `${provinceCode}:${code}`;
      if (seenDistricts.has(key)) return;
      seenDistricts.add(key);
      const count = sanitizeNonNegativeInt(
        readSafeOwnProp(entry, 'count'),
        0,
        MAX_COUNT
      );
      districts.push({ code, province_code: provinceCode, count });
    }
  );

  const limit = sanitizePositiveInt(
    readSafeOwnProp(raw, 'limit'),
    DEFAULT_CHAIN_BRANCH_PAGE_SIZE,
    MAX_PAGE_SIZE
  );
  const offset = sanitizeNonNegativeInt(
    readSafeOwnProp(raw, 'offset'),
    0,
    MAX_OFFSET
  );
  const total = sanitizeNonNegativeInt(
    readSafeOwnProp(raw, 'total'),
    branches.length,
    MAX_COUNT
  );
  const filteredTotal = sanitizeNonNegativeInt(
    readSafeOwnProp(raw, 'filtered_total'),
    branches.length,
    MAX_COUNT
  );

  return {
    total,
    filtered_total: filteredTotal,
    limit,
    offset,
    provinces,
    districts,
    branches,
  };
}

export function resolveChainBranchDisplayName(branch: {
  readonly name: string;
  readonly display_name?: string | null;
}): string {
  if (!isPlainRecord(branch)) return '';
  const displayName = sanitizeInlineText(
    readSafeOwnProp(branch, 'display_name'),
    MAX_TEXT_LEN,
    true
  );
  if (displayName) return displayName;
  return sanitizeInlineText(
    readSafeOwnProp(branch, 'name'),
    MAX_TEXT_LEN,
    true
  );
}

export function filterDistrictsForProvince(
  districts: readonly LocationDistrictFacet[],
  provinceCode: string | null
): LocationDistrictFacet[] {
  const cleanProvince = sanitizeLocationCode(provinceCode);
  if (!cleanProvince) return [];
  const result: LocationDistrictFacet[] = [];
  const seen = new Set<string>();
  forEachOwnArrayEntry(districts, MAX_DISTRICT_FACETS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const prov = sanitizeLocationCode(readSafeOwnProp(entry, 'province_code'));
    if (prov !== cleanProvince) return;
    const code = sanitizeLocationCode(readSafeOwnProp(entry, 'code'));
    if (!code || seen.has(code)) return;
    seen.add(code);
    const count = sanitizeNonNegativeInt(
      readSafeOwnProp(entry, 'count'),
      0,
      MAX_COUNT
    );
    result.push({ code, province_code: prov, count });
  });
  return result;
}

export function buildChainBranchesApiPath(
  chainSlug: string,
  options: {
    readonly provinceCode: string | null;
    readonly districtCode: string | null;
    readonly sort: ChainBranchSortOption;
    readonly limit: number;
    readonly offset: number;
    readonly locale?: string | null;
  }
): string {
  const cleanSlug = sanitizeChainSlug(chainSlug);
  if (!cleanSlug) return '';
  const cleanProvince = isPlainRecord(options)
    ? sanitizeLocationCode(readSafeOwnProp(options, 'provinceCode'))
    : null;
  const cleanDistrict =
    cleanProvince && isPlainRecord(options)
      ? sanitizeLocationCode(readSafeOwnProp(options, 'districtCode'))
      : null;
  const rawSort = isPlainRecord(options)
    ? readSafeOwnProp(options, 'sort')
    : undefined;
  const cleanSort = sanitizeChainBranchSort(
    typeof rawSort === 'string' ? rawSort : null
  );
  const cleanLimit = sanitizePositiveInt(
    isPlainRecord(options) ? readSafeOwnProp(options, 'limit') : undefined,
    DEFAULT_CHAIN_BRANCH_PAGE_SIZE,
    MAX_PAGE_SIZE
  );
  const cleanOffset = sanitizeNonNegativeInt(
    isPlainRecord(options) ? readSafeOwnProp(options, 'offset') : undefined,
    0,
    MAX_OFFSET
  );
  const rawLocale = isPlainRecord(options)
    ? readSafeOwnProp(options, 'locale')
    : undefined;
  const cleanLocale =
    typeof rawLocale === 'string' ? sanitizeInlineText(rawLocale, 32) : '';

  const params = new URLSearchParams();
  if (cleanProvince) {
    params.set('province', cleanProvince);
    if (cleanDistrict) {
      params.set('district', cleanDistrict);
    }
  }
  params.set('sort', cleanSort);
  params.set('limit', String(cleanLimit));
  params.set('offset', String(cleanOffset));
  if (cleanLocale) {
    params.set('locale', toFormatLocale(cleanLocale));
  }
  return `/api/v1/rate/chains/${encodeURIComponent(cleanSlug)}/branches?${params.toString()}`;
}

export function branchDetailHref(branch: {
  readonly slug: string;
  readonly category_slug?: string | null;
}): string {
  if (!isPlainRecord(branch)) return '/';
  const cleanSlug = sanitizeChainSlug(readSafeOwnProp(branch, 'slug'));
  if (!cleanSlug) return '/';
  const rawCat = readSafeOwnProp(branch, 'category_slug');
  const cleanCat =
    typeof rawCat === 'string' &&
    !HAS_CONTROL_CHAR_RE.test(rawCat) &&
    !HAS_LONE_SURROGATE_RE.test(rawCat)
      ? rawCat.trim().toLowerCase()
      : '';
  const cat =
    cleanCat && isCanonicalCategorySlug(cleanCat) ? cleanCat : 'restaurants';
  return `/${cat}/${encodeURIComponent(cleanSlug)}`;
}

interface BranchRequestState {
  readonly provinceCode: string | null;
  readonly districtCode: string | null;
  readonly sort: ChainBranchSortOption;
  readonly offset: number;
}

function syncChainBranchesUrl(state: ChainBranchesUrlState): void {
  if (typeof window === 'undefined') return;
  try {
    syncChainBranchesHistory(window.location, window.history, state);
  } catch {
    // Ignore history API restrictions in sandboxed or private frames.
  }
}

function readWindowSearchSafely(): string {
  if (typeof window === 'undefined') return '';
  try {
    return typeof window.location.search === 'string'
      ? window.location.search
      : '';
  } catch {
    return '';
  }
}

function readSafeResponseHeader(res: Response, name: string): string | null {
  try {
    const headers = res.headers;
    if (!headers || typeof headers.get !== 'function') return null;
    const val = headers.get(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

async function readBoundedChainBranchesJson(res: Response): Promise<unknown> {
  const contentType = readSafeResponseHeader(res, 'content-type');
  if (contentType && !JSON_CONTENT_TYPE_RE.test(contentType)) {
    cancelUnreadResponseBody(res);
    return null;
  }
  const contentLength = readSafeResponseHeader(res, 'content-length');
  if (contentLength) {
    const parsedLength = parseSafeDecimalNumber(contentLength);
    if (
      parsedLength !== null &&
      parsedLength > MAX_CHAIN_BRANCHES_RESPONSE_BYTES
    ) {
      cancelUnreadResponseBody(res);
      return null;
    }
  }
  if (typeof res.text === 'function') {
    const rawText = await res.text();
    if (
      typeof rawText !== 'string' ||
      rawText.length === 0 ||
      rawText.length > MAX_CHAIN_BRANCHES_RESPONSE_BYTES
    ) {
      return null;
    }
    try {
      return JSON.parse(rawText);
    } catch {
      return null;
    }
  }
  if (typeof res.json === 'function') {
    return await res.json();
  }
  return null;
}

export { cancelUnreadResponseBody };

export async function fetchChainBranchesPayload(
  url: string,
  signal: AbortSignal
): Promise<ChainBranchesPayloadWithDisplayName | null> {
  if (
    typeof url !== 'string' ||
    !url.startsWith('/api/v1/rate/chains/') ||
    HAS_CONTROL_CHAR_RE.test(url) ||
    HAS_LONE_SURROGATE_RE.test(url)
  ) {
    throw new Error('Invalid chain branches URL');
  }
  const res = await fetch(url, { signal, redirect: 'error' });
  if (!res.ok) {
    cancelUnreadResponseBody(res);
    throw new Error(`HTTP ${res.status}`);
  }
  if (signal.aborted) {
    cancelUnreadResponseBody(res);
    return null;
  }
  const json = await readBoundedChainBranchesJson(res);
  if (signal.aborted) return null;
  if (!isPlainRecord(json) || readSafeOwnProp(json, 'ok') !== true) {
    throw new Error('Malformed chain branches response');
  }
  const sanitized = sanitizeChainBranchesPayload(readSafeOwnProp(json, 'data'));
  if (!sanitized) {
    throw new Error('Malformed chain branches response');
  }
  return sanitized;
}

export default function ChainBranchesSection({
  chainSlug,
  chainName,
  initialData,
  locale,
}: ChainBranchesSectionProps) {
  const t = useTranslations('chainBranches');
  const safeInitialData =
    sanitizeChainBranchesPayload(initialData) ?? EMPTY_CHAIN_BRANCHES_PAYLOAD;
  const safeChainName = sanitizeInlineText(chainName, MAX_TEXT_LEN, true);
  const [data, setData] =
    useState<ChainBranchesPayloadWithDisplayName>(safeInitialData);
  const [provinceCode, setProvinceCode] = useState<string | null>(null);
  const [districtCode, setDistrictCode] = useState<string | null>(null);
  const [sort, setSort] = useState<ChainBranchSortOption>(
    DEFAULT_CHAIN_BRANCH_SORT
  );
  const [offset, setOffset] = useState<number>(0);
  const [pendingRequest, setPendingRequest] =
    useState<BranchRequestState | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<boolean>(false);
  const abortRef = useRef<AbortController | null>(null);

  const fetchBranches = useCallback(
    async (
      next: BranchRequestState,
      requestPageSize: number,
      allowOutOfRangeRetry = true
    ) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const cleanProvince = sanitizeLocationCode(next.provinceCode);
      const cleanDistrict = cleanProvince
        ? sanitizeLocationCode(next.districtCode)
        : null;
      const cleanSort = sanitizeChainBranchSort(next.sort);
      const cleanPageSize = sanitizePositiveInt(
        requestPageSize,
        DEFAULT_CHAIN_BRANCH_PAGE_SIZE,
        MAX_PAGE_SIZE
      );
      const cleanOffset = sanitizeNonNegativeInt(next.offset, 0, MAX_OFFSET);
      const targetState: BranchRequestState = {
        provinceCode: cleanProvince,
        districtCode: cleanDistrict,
        sort: cleanSort,
        offset: cleanOffset,
      };

      // Keep committed filter/page state aligned with `data.branches` until the
      // response succeeds so failed fetches never desynchronize the UI controls.
      setPendingRequest(targetState);
      setLoading(true);
      setError(false);

      try {
        const url = buildChainBranchesApiPath(chainSlug, {
          provinceCode: cleanProvince,
          districtCode: cleanDistrict,
          sort: cleanSort,
          limit: cleanPageSize,
          offset: cleanOffset,
          locale,
        });
        if (!url) {
          throw new Error('Invalid chain slug');
        }
        const payload = await fetchChainBranchesPayload(url, controller.signal);
        if (!payload || controller.signal.aborted) return;

        const resolvedLimit = sanitizePositiveInt(
          payload.limit,
          cleanPageSize,
          MAX_PAGE_SIZE
        );
        const resolvedTotal = sanitizeNonNegativeInt(
          payload.filtered_total,
          0,
          MAX_COUNT
        );
        const totalPages = Math.max(
          1,
          Math.ceil(resolvedTotal / resolvedLimit)
        );
        if (
          allowOutOfRangeRetry &&
          resolvedTotal > 0 &&
          cleanOffset >= resolvedTotal
        ) {
          const lastPageOffset = (totalPages - 1) * resolvedLimit;
          if (lastPageOffset !== cleanOffset) {
            await fetchBranches(
              {
                provinceCode: cleanProvince,
                districtCode: cleanDistrict,
                sort: cleanSort,
                offset: lastPageOffset,
              },
              resolvedLimit,
              false
            );
            return;
          }
        }

        const committedPage = Math.min(
          totalPages,
          Math.floor(cleanOffset / resolvedLimit) + 1
        );
        setData(payload);
        setProvinceCode(cleanProvince);
        setDistrictCode(cleanDistrict);
        setSort(cleanSort);
        setOffset(cleanOffset);
        setPendingRequest(null);
        setLoading(false);
        syncChainBranchesUrl({
          provinceCode: cleanProvince,
          districtCode: cleanDistrict,
          sort: cleanSort,
          page: committedPage,
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (!controller.signal.aborted) {
          setLoading(false);
          setError(true);
        }
      }
    },
    [chainSlug, locale]
  );

  useEffect(() => {
    abortRef.current?.abort();
    const nextInitialData =
      sanitizeChainBranchesPayload(initialData) ?? EMPTY_CHAIN_BRANCHES_PAYLOAD;
    setData(nextInitialData);
    setProvinceCode(null);
    setDistrictCode(null);
    setSort(DEFAULT_CHAIN_BRANCH_SORT);
    setOffset(0);
    setPendingRequest(null);
    setLoading(false);
    setError(false);

    if (
      typeof window === 'undefined' ||
      (nextInitialData.total <= 0 && nextInitialData.branches.length === 0)
    ) {
      return;
    }

    const search = readWindowSearchSafely();
    const initialPageSize = sanitizePositiveInt(
      nextInitialData.limit,
      DEFAULT_CHAIN_BRANCH_PAGE_SIZE,
      MAX_PAGE_SIZE
    );
    const parsed = parseChainBranchesUrlState(search, {
      provinces: nextInitialData.provinces,
      districts: nextInitialData.districts,
      total: nextInitialData.total,
      pageSize: initialPageSize,
    });

    if (
      hasChainBranchUrlParams(search) ||
      !isDefaultChainBranchesUrlState(parsed)
    ) {
      syncChainBranchesUrl(parsed);
    }

    if (!isDefaultChainBranchesUrlState(parsed)) {
      void fetchBranches(
        {
          provinceCode: parsed.provinceCode,
          districtCode: parsed.districtCode,
          sort: parsed.sort,
          offset: (parsed.page - 1) * initialPageSize,
        },
        initialPageSize
      );
    }
  }, [chainSlug, initialData, fetchBranches]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    []
  );

  if (safeInitialData.total <= 0 && safeInitialData.branches.length === 0) {
    return null;
  }

  const pageSize = sanitizePositiveInt(
    data.limit,
    DEFAULT_CHAIN_BRANCH_PAGE_SIZE,
    MAX_PAGE_SIZE
  );
  const effectiveDistrict = provinceCode ? districtCode : null;
  const scopedDistricts = filterDistrictsForProvince(
    data.districts,
    provinceCode
  );
  const hasActiveFilters =
    provinceCode !== null ||
    effectiveDistrict !== null ||
    sort !== DEFAULT_CHAIN_BRANCH_SORT;

  const handleProvinceSelect = (nextProvince: string | null) => {
    void fetchBranches(
      {
        provinceCode: sanitizeLocationCode(nextProvince),
        districtCode: null,
        sort,
        offset: 0,
      },
      pageSize
    );
  };

  const handleDistrictSelect = (nextDistrict: string | null) => {
    if (!provinceCode) return;
    void fetchBranches(
      {
        provinceCode,
        districtCode: sanitizeLocationCode(nextDistrict),
        sort,
        offset: 0,
      },
      pageSize
    );
  };

  const handleSortChange = (nextSort: ChainBranchSortOption) => {
    void fetchBranches(
      {
        provinceCode,
        districtCode: effectiveDistrict,
        sort: sanitizeChainBranchSort(nextSort),
        offset: 0,
      },
      pageSize
    );
  };

  const handlePageChange = (nextOffset: number) => {
    const bounded = sanitizeNonNegativeInt(nextOffset, 0, MAX_OFFSET);
    void fetchBranches(
      {
        provinceCode,
        districtCode: effectiveDistrict,
        sort,
        offset: bounded,
      },
      pageSize
    );
  };

  const handleClearFilters = () => {
    void fetchBranches(
      {
        provinceCode: null,
        districtCode: null,
        sort: DEFAULT_CHAIN_BRANCH_SORT,
        offset: 0,
      },
      pageSize
    );
  };

  const totalFiltered = sanitizeNonNegativeInt(
    data.filtered_total,
    0,
    MAX_COUNT
  );
  const safeOffset = sanitizeNonNegativeInt(offset, 0, MAX_OFFSET);
  const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
  const currentPage = Math.min(
    totalPages,
    Math.floor(safeOffset / pageSize) + 1
  );
  const showingFrom = totalFiltered > 0 ? safeOffset + 1 : 0;
  const showingTo = Math.min(totalFiltered, safeOffset + data.branches.length);

  return (
    <section
      id="chain-branches-section"
      className="mb-[24px] py-[0px]!"
      data-testid="chain-branches-section"
      aria-labelledby="chain-branches-heading"
    >
      <Card>
        <CardContent className="p-[20px] sm:p-[24px]">
          <div className="mb-[16px] flex flex-col justify-between gap-[12px] lg:flex-row lg:items-end">
            <div>
              <span className="rate-eyebrow mb-[6px]">
                {t('chainBranchesEyebrow')}
              </span>
              <h2
                id="chain-branches-heading"
                className="mb-[4px]! text-[1.25rem]! leading-[1.3]! font-bold! text-fg-primary!"
              >
                {t('chainBranchesHeading', { name: safeChainName })}
              </h2>
              <p className="mb-[0px]! text-[14px]! leading-[1.5]! text-fg-secondary!">
                {t('chainBranchesSubtitle', {
                  total: formatNumber(data.total, locale),
                })}
              </p>
            </div>

            <div className="flex max-w-full shrink-0 items-center gap-[8px]">
              <label
                htmlFor="chain-branches-sort-select"
                className="mb-[0px]! text-[13px] font-medium whitespace-nowrap text-fg-secondary"
              >
                {t('chainBranchesSortLabel')}
              </label>
              <Select
                id="chain-branches-sort-select"
                data-testid="chain-branches-sort"
                size="sm"
                className="h-auto min-h-11 w-auto max-w-full min-w-0 bg-elevated px-[12px] py-[6px] font-medium sm:min-h-9"
                value={sort}
                disabled={loading}
                onChange={(e) =>
                  handleSortChange(e.target.value as ChainBranchSortOption)
                }
              >
                <option value="rating_desc">
                  {t('chainBranchesSortRating')}
                </option>
                <option value="reviews_desc">
                  {t('chainBranchesSortReviews')}
                </option>
                <option value="expert_desc">
                  {data.branches.some(
                    (b) =>
                      resolveCompareExpertRating10({
                        expert_rating: b.expert_rating,
                      }) != null
                  ) &&
                  data.branches.every(
                    (b) =>
                      resolveCompareExpertRating10({
                        expert_rating: b.expert_rating,
                      }) == null ||
                      b.expert_score_origin === 'automated_benchmark'
                  )
                    ? t('chainBranchesSortAutomatedBenchmark')
                    : t('chainBranchesSortExpert')}
                </option>
                <option value="name_asc">{t('chainBranchesSortName')}</option>
              </Select>
            </div>
          </div>

          {/* Province filter pills */}
          {data.provinces.length > 0 && (
            <div className="mb-[14px]" data-testid="chain-branches-provinces">
              <div className="mb-[8px] text-[13px] font-medium text-fg-secondary">
                {t('chainBranchesFilterProvince')}
              </div>
              <div className="flex flex-wrap gap-[8px]">
                <Button
                  type="button"
                  size="sm"
                  wrap
                  className="min-h-11 sm:min-h-9"
                  variant={provinceCode === null ? 'primary' : 'outline'}
                  disabled={loading}
                  aria-pressed={provinceCode === null}
                  onClick={() => handleProvinceSelect(null)}
                >
                  {t('chainBranchesAllProvinces', {
                    count: formatNumber(data.total, locale),
                  })}
                </Button>
                {data.provinces.map((prov) => {
                  const active = provinceCode === prov.code;
                  const label =
                    formatVietnamProvinceLabel(prov.code, locale) ?? prov.code;
                  return (
                    <Button
                      key={prov.code}
                      type="button"
                      size="sm"
                      wrap
                      className="min-h-11 sm:min-h-9"
                      variant={active ? 'primary' : 'outline'}
                      disabled={loading}
                      aria-pressed={active}
                      data-testid={`chain-province-pill-${prov.code}`}
                      onClick={() =>
                        handleProvinceSelect(active ? null : prov.code)
                      }
                    >
                      {label} ({formatNumber(prov.count, locale)})
                    </Button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Nested District filter pills when a province is selected */}
          {provinceCode && scopedDistricts.length > 0 && (
            <div
              className="mb-[14px] border-t-[1px] border-solid border-border-subtle pt-[12px]"
              data-testid="chain-branches-districts"
            >
              <div className="mb-[8px] text-[13px] font-medium text-fg-secondary">
                {t('chainBranchesFilterDistrict')}
              </div>
              <div className="flex flex-wrap gap-[8px]">
                <Button
                  type="button"
                  size="sm"
                  wrap
                  className="min-h-11 sm:min-h-9"
                  variant={effectiveDistrict === null ? 'secondary' : 'outline'}
                  disabled={loading}
                  aria-pressed={effectiveDistrict === null}
                  onClick={() => handleDistrictSelect(null)}
                >
                  {t('chainBranchesAllDistricts')}
                </Button>
                {scopedDistricts.map((dist) => {
                  const active = effectiveDistrict === dist.code;
                  const label =
                    formatVietnamDistrictLabel(dist.code, locale) ?? dist.code;
                  return (
                    <Button
                      key={`${dist.province_code}:${dist.code}`}
                      type="button"
                      size="sm"
                      wrap
                      className="min-h-11 sm:min-h-9"
                      variant={active ? 'secondary' : 'outline'}
                      disabled={loading}
                      aria-pressed={active}
                      data-testid={`chain-district-pill-${dist.code}`}
                      onClick={() =>
                        handleDistrictSelect(active ? null : dist.code)
                      }
                    >
                      {label} ({formatNumber(dist.count, locale)})
                    </Button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Status bar, clear-filters action & loading indicator */}
          <div className="mb-[14px] flex flex-wrap items-center justify-between gap-[8px]">
            <span
              className="text-[13px] text-fg-secondary"
              data-testid="chain-branches-count"
            >
              {t('chainBranchesShowing', {
                from: formatNumber(showingFrom, locale),
                to: formatNumber(showingTo, locale),
                total: formatNumber(totalFiltered, locale),
              })}
            </span>
            <div className="flex flex-wrap items-center gap-[8px]">
              {loading && (
                <span
                  role="status"
                  className="text-[13px] font-medium text-fg-secondary"
                >
                  {t('chainBranchesLoading')}
                </span>
              )}
              {hasActiveFilters && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  wrap
                  className="min-h-11"
                  disabled={loading}
                  data-testid="chain-branches-clear-filters"
                  onClick={handleClearFilters}
                >
                  <RouteUiIcon
                    name="arrowCounterclockwise"
                    aria-hidden="true"
                  />
                  <span>{t('chainBranchesClearFilters')}</span>
                </Button>
              )}
            </div>
          </div>

          {/* Error banner */}
          {error && (
            <div
              className="mb-[14px] flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/25 bg-status-bad-bg p-[14px]"
              role="alert"
            >
              <span className="text-[13px] text-status-bad-fg">
                {t('chainBranchesError')}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline-primary"
                wrap
                className="min-h-11 sm:min-h-9"
                onClick={() =>
                  void fetchBranches(
                    pendingRequest ?? {
                      provinceCode,
                      districtCode: effectiveDistrict,
                      sort,
                      offset,
                    },
                    pageSize
                  )
                }
              >
                {t('chainBranchesRetry')}
              </Button>
            </div>
          )}

          {/* Branch cards */}
          {data.branches.length === 0 ? (
            <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[20px] text-center">
              <p className="mb-[12px]! text-[14px]! leading-[1.5]! text-fg-secondary!">
                {t('chainBranchesEmpty')}
              </p>
              {(hasActiveFilters || currentPage > 1) && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline-primary"
                  wrap
                  className="min-h-11"
                  disabled={loading}
                  data-testid="chain-branches-reset-empty"
                  onClick={handleClearFilters}
                >
                  {t('chainBranchesResetLocation')}
                </Button>
              )}
            </div>
          ) : (
            <div
              className={`grid grid-cols-1 gap-[12px] md:grid-cols-2${loading ? ' opacity-50' : ''}`}
              data-testid="chain-branches-grid"
            >
              {data.branches.map((branch: ChainBranchWithDisplayName) => {
                const locationDisplay = formatPlaceLocationDisplay(
                  branch.district_code,
                  branch.province_code,
                  locale
                );
                const priceRange = formatPlaceReferencePriceRange({
                  priceMin: branch.price_min,
                  priceMax: branch.price_max,
                  categorySlug: branch.category_slug ?? 'restaurants',
                  priceUnit: branch.price_unit,
                  locale,
                });
                const userStars = normalizeCompareFiveStarRating(
                  branch.rating_score ?? branch.user_rating_weighted
                );
                const expertScore10 = resolveCompareExpertRating10({
                  expert_rating: branch.expert_rating,
                });

                return (
                  <div key={branch.item_id}>
                    <IntentLink
                      href={branchDetailHref(branch)}
                      data-slot="link"
                      data-testid={`chain-branch-card-${branch.slug}`}
                      className="flex h-full flex-col justify-between rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] text-fg-primary! no-underline! transition-colors hover:border-border-strong hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                    >
                      <div>
                        <div className="mb-[8px] flex items-start justify-between gap-[8px]">
                          <div className="flex min-w-0 items-start gap-[8px]">
                            <span className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center overflow-hidden rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[3px]">
                              {branch.thumbnail_url ? (
                                <img
                                  src={branch.thumbnail_url}
                                  alt=""
                                  loading="lazy"
                                  decoding="async"
                                  data-rate-image=""
                                  className="max-h-full max-w-full object-contain"
                                />
                              ) : (
                                <RouteUiIcon
                                  name="shop"
                                  aria-hidden="true"
                                  className="text-fg-secondary"
                                />
                              )}
                            </span>
                            <div className="min-w-0">
                              <div className="truncate rate-wrap-phone font-semibold text-fg-primary">
                                {resolveChainBranchDisplayName(branch)}
                              </div>
                              {locationDisplay && (
                                <div className="flex items-center gap-[4px] text-[13px] text-fg-secondary">
                                  <RouteUiIcon
                                    name="geoAlt"
                                    aria-hidden="true"
                                    className="shrink-0"
                                  />
                                  <span className="truncate rate-wrap-phone">
                                    {locationDisplay}
                                  </span>
                                </div>
                              )}
                            </div>
                          </div>
                          <RouteUiIcon
                            name="arrowUpRight"
                            aria-hidden="true"
                            className="mt-[4px] shrink-0 text-[13px] text-fg-secondary"
                          />
                        </div>

                        {branch.address && (
                          <p
                            className="mb-[8px]! truncate rate-wrap-phone text-[13px]! leading-[1.4]! text-fg-secondary!"
                            title={branch.address}
                          >
                            {branch.address}
                          </p>
                        )}

                        {(branch.price_tier || priceRange) && (
                          <div className="mb-[8px] flex flex-wrap items-center gap-[8px]">
                            {branch.price_tier && (
                              <Badge variant="secondary">
                                {branch.price_tier}
                              </Badge>
                            )}
                            {priceRange && (
                              <span className="rate-tabular text-[13px] font-medium text-fg-primary">
                                {priceRange}
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-[8px] pt-[8px]">
                        <div className="flex flex-wrap items-center gap-[8px]">
                          <StarRating
                            value={userStars > 0 ? userStars : null}
                            count={branch.authentic_review_count}
                            size="sm"
                            emptyLabel={t('chainBranchesNoScore')}
                          />
                          {expertScore10 != null && (
                            <ExpertStarRating
                              score10={expertScore10}
                              size="sm"
                              isAutomatedBenchmark={
                                branch.expert_score_origin ===
                                'automated_benchmark'
                              }
                            />
                          )}
                        </div>
                      </div>
                    </IntentLink>
                  </div>
                );
              })}
            </div>
          )}

          {/* Pagination controls */}
          {totalPages > 1 && (
            <nav
              className="mt-[20px] flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[14px]"
              data-testid="chain-branches-pagination"
              aria-label={t('chainBranchesHeading', { name: safeChainName })}
            >
              <span className="text-[13px] text-fg-secondary">
                {t('chainBranchesPageInfo', {
                  page: formatNumber(currentPage, locale),
                  totalPages: formatNumber(totalPages, locale),
                })}
              </span>
              <div className="flex items-center gap-[8px]">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  wrap
                  className="min-h-11 sm:min-h-9"
                  disabled={loading || currentPage <= 1}
                  data-testid="chain-branches-prev"
                  onClick={() => handlePageChange(offset - pageSize)}
                >
                  <RouteUiIcon name="arrowLeft" aria-hidden="true" />
                  <span>{t('chainBranchesPrev')}</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  wrap
                  className="min-h-11 sm:min-h-9"
                  disabled={loading || currentPage >= totalPages}
                  data-testid="chain-branches-next"
                  onClick={() => handlePageChange(offset + pageSize)}
                >
                  <span>{t('chainBranchesNext')}</span>
                  <RouteUiIcon name="arrowRight" aria-hidden="true" />
                </Button>
              </div>
            </nav>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
