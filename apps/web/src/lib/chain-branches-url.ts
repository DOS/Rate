import type {
  ChainBranchSortOption,
  LocationDistrictFacet,
  LocationProvinceFacet,
} from '@repo/shared-data/rules';
import { sanitizePlaceAdminCode } from './place-details';

export const DEFAULT_CHAIN_BRANCH_SORT: ChainBranchSortOption = 'rating_desc';
export const DEFAULT_CHAIN_BRANCH_PAGE_SIZE = 24;

export const CHAIN_BRANCH_SORT_OPTIONS: readonly ChainBranchSortOption[] = [
  'rating_desc',
  'reviews_desc',
  'expert_desc',
  'name_asc',
];

const VALID_CHAIN_BRANCH_SORT_SET: ReadonlySet<string> = new Set(
  CHAIN_BRANCH_SORT_OPTIONS
);

export const CHAIN_BRANCH_URL_PARAM_KEYS = [
  'province',
  'district',
  'sort',
  'page',
] as const;

export interface ChainBranchesUrlState {
  readonly provinceCode: string | null;
  readonly districtCode: string | null;
  readonly sort: ChainBranchSortOption;
  readonly page: number;
}

export const DEFAULT_CHAIN_BRANCHES_URL_STATE: ChainBranchesUrlState =
  Object.freeze({
    provinceCode: null,
    districtCode: null,
    sort: DEFAULT_CHAIN_BRANCH_SORT,
    page: 1,
  });

export interface ParseChainBranchesUrlOptions {
  readonly provinces: readonly LocationProvinceFacet[];
  readonly districts: readonly LocationDistrictFacet[];
  readonly total?: number;
  readonly pageSize?: number;
}

export interface ChainBranchesLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface ChainBranchesHistoryLike {
  readonly state: unknown;
  replaceState: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
}

/**
 * Normalizes and validates the chain branches sort key, falling back to
 * `rating_desc` when missing or unrecognized.
 */
export function sanitizeChainBranchSort(raw: unknown): ChainBranchSortOption {
  if (typeof raw !== 'string') return DEFAULT_CHAIN_BRANCH_SORT;
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return VALID_CHAIN_BRANCH_SORT_SET.has(cleaned)
    ? (cleaned as ChainBranchSortOption)
    : DEFAULT_CHAIN_BRANCH_SORT;
}

function normalizeFacetCode(raw: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return sanitizePlaceAdminCode(cleaned);
}

function toSearchParams(search: string | URLSearchParams): URLSearchParams {
  return typeof search === 'string'
    ? new URLSearchParams(search)
    : new URLSearchParams(search.toString());
}

/**
 * Computes the maximum 1-based page number for the active branch filter from
 * available facet counts and page size, always returning at least `1`.
 */
export function resolveChainBranchesMaxPage(options: {
  readonly provinceCode: string | null;
  readonly districtCode: string | null;
  readonly provinces: readonly LocationProvinceFacet[];
  readonly districts: readonly LocationDistrictFacet[];
  readonly total: number;
  readonly pageSize?: number;
}): number {
  const safePageSize =
    typeof options.pageSize === 'number' &&
    Number.isFinite(options.pageSize) &&
    options.pageSize > 0
      ? Math.floor(options.pageSize)
      : DEFAULT_CHAIN_BRANCH_PAGE_SIZE;
  let itemCount =
    Number.isFinite(options.total) && options.total > 0
      ? Math.floor(options.total)
      : 0;
  if (options.provinceCode) {
    if (options.districtCode) {
      const dist = options.districts.find(
        (d) =>
          d.province_code === options.provinceCode &&
          d.code === options.districtCode
      );
      itemCount =
        dist && Number.isFinite(dist.count) && dist.count > 0
          ? Math.floor(dist.count)
          : 0;
    } else {
      const prov = options.provinces.find(
        (p) => p.code === options.provinceCode
      );
      itemCount =
        prov && Number.isFinite(prov.count) && prov.count > 0
          ? Math.floor(prov.count)
          : 0;
    }
  }
  return Math.max(1, Math.ceil(itemCount / safePageSize));
}

function parseBoundedPageNumber(
  rawPage: string | null,
  maxPage: number | null
): number {
  if (typeof rawPage !== 'string') return 1;
  const trimmed = rawPage.replace(/\p{Cc}+/gu, '').trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return 1;
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed <= 1) return 1;
  if (!Number.isSafeInteger(parsed)) {
    return maxPage ?? 1;
  }
  return maxPage != null ? Math.min(maxPage, parsed) : parsed;
}

/**
 * Parses and validates `province`, `district`, `sort`, and `page` query params
 * against available chain location facets and valid page bounds.
 */
export function parseChainBranchesUrlState(
  search: string | URLSearchParams,
  options: ParseChainBranchesUrlOptions
): ChainBranchesUrlState {
  const params = toSearchParams(search);
  const provinces = Array.isArray(options.provinces) ? options.provinces : [];
  const districts = Array.isArray(options.districts) ? options.districts : [];

  const candidateProvince = normalizeFacetCode(params.get('province'));
  const provinceCode =
    candidateProvince && provinces.some((p) => p.code === candidateProvince)
      ? candidateProvince
      : null;

  const candidateDistrict = provinceCode
    ? normalizeFacetCode(params.get('district'))
    : null;
  const districtCode =
    provinceCode &&
    candidateDistrict &&
    districts.some(
      (d) => d.province_code === provinceCode && d.code === candidateDistrict
    )
      ? candidateDistrict
      : null;

  const sort = sanitizeChainBranchSort(params.get('sort'));

  const maxPage =
    typeof options.total === 'number' && Number.isFinite(options.total)
      ? resolveChainBranchesMaxPage({
          provinceCode,
          districtCode,
          provinces,
          districts,
          total: options.total,
          pageSize: options.pageSize,
        })
      : null;

  const page = parseBoundedPageNumber(params.get('page'), maxPage);

  return {
    provinceCode,
    districtCode,
    sort,
    page,
  };
}

export function isDefaultChainBranchesUrlState(
  state: ChainBranchesUrlState
): boolean {
  return (
    state.provinceCode === null &&
    state.districtCode === null &&
    state.sort === DEFAULT_CHAIN_BRANCH_SORT &&
    state.page <= 1
  );
}

export function hasChainBranchUrlParams(
  search: string | URLSearchParams
): boolean {
  const params = toSearchParams(search);
  return CHAIN_BRANCH_URL_PARAM_KEYS.some((key) => params.has(key));
}

/**
 * Merges chain branch filter/sort/page state into an existing query string
 * while omitting default values and preserving unrelated query parameters.
 */
export function mergeChainBranchesSearchParams(
  currentSearch: string | URLSearchParams,
  state: ChainBranchesUrlState
): URLSearchParams {
  const params = toSearchParams(currentSearch);
  const cleanProvince = normalizeFacetCode(state.provinceCode);
  const cleanDistrict = cleanProvince
    ? normalizeFacetCode(state.districtCode)
    : null;
  const cleanSort = sanitizeChainBranchSort(state.sort);
  const cleanPage =
    Number.isFinite(state.page) && state.page >= 1 ? Math.floor(state.page) : 1;

  if (cleanProvince) {
    params.set('province', cleanProvince);
    if (cleanDistrict) {
      params.set('district', cleanDistrict);
    } else {
      params.delete('district');
    }
  } else {
    params.delete('province');
    params.delete('district');
  }

  if (cleanSort !== DEFAULT_CHAIN_BRANCH_SORT) {
    params.set('sort', cleanSort);
  } else {
    params.delete('sort');
  }

  if (cleanPage > 1) {
    params.set('page', String(cleanPage));
  } else {
    params.delete('page');
  }

  return params;
}

/**
 * Builds the next `history.replaceState` URL from a location-like object,
 * preserving pathname, unrelated query parameters, and URL hash.
 */
export function buildChainBranchesHistoryUrl(
  locationLike: ChainBranchesLocationLike,
  state: ChainBranchesUrlState
): string {
  const nextParams = mergeChainBranchesSearchParams(locationLike.search, state);
  const qs = nextParams.toString();
  return `${locationLike.pathname}${qs ? `?${qs}` : ''}${locationLike.hash}`;
}

/**
 * Syncs chain branch state to browser history via `replaceState` only when
 * needed, leaving unrelated query strings untouched when no branch params exist.
 */
export function syncChainBranchesHistory(
  locationLike: ChainBranchesLocationLike,
  historyLike: ChainBranchesHistoryLike,
  state: ChainBranchesUrlState
): boolean {
  if (
    !hasChainBranchUrlParams(locationLike.search) &&
    isDefaultChainBranchesUrlState(state)
  ) {
    return false;
  }
  const currentHref = `${locationLike.pathname}${locationLike.search}${locationLike.hash}`;
  const nextHref = buildChainBranchesHistoryUrl(locationLike, state);
  if (nextHref === currentHref) {
    return false;
  }
  historyLike.replaceState(historyLike.state, '', nextHref);
  return true;
}
