'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  BsArrowCounterclockwise,
  BsArrowLeft,
  BsArrowRight,
  BsArrowUpRight,
  BsGeoAlt,
  BsShop,
} from 'react-icons/bs';
import type {
  ChainBranchSortOption,
  ChainBranchSummary,
  ChainBranchesPayload,
  LocationDistrictFacet,
} from '@repo/shared-data/rules';
import { IntentLink } from '@/components/elementary/IntentLink';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { formatNumber, toFormatLocale } from '@/lib/locale-format';
import {
  formatPlaceLocationDisplay,
  formatPlaceReferencePriceRange,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
} from '@/lib/place-details';
import {
  isCanonicalCategorySlug,
  normalizeCompareFiveStarRating,
  resolveCompareExpertRating10,
} from '@/lib/rate-domain';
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

export function resolveChainBranchDisplayName(branch: {
  readonly name: string;
  readonly display_name?: string | null;
}): string {
  const trimmed =
    typeof branch.display_name === 'string' ? branch.display_name.trim() : '';
  return trimmed || branch.name;
}

export function filterDistrictsForProvince(
  districts: readonly LocationDistrictFacet[],
  provinceCode: string | null
): LocationDistrictFacet[] {
  if (!provinceCode || !Array.isArray(districts)) return [];
  return districts.filter((d) => d.province_code === provinceCode);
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
  const params = new URLSearchParams();
  if (options.provinceCode) {
    params.set('province', options.provinceCode);
    if (options.districtCode) {
      params.set('district', options.districtCode);
    }
  }
  params.set('sort', options.sort);
  params.set('limit', String(options.limit));
  params.set('offset', String(options.offset));
  if (options.locale != null && String(options.locale).trim() !== '') {
    params.set('locale', toFormatLocale(options.locale));
  }
  return `/api/v1/rate/chains/${encodeURIComponent(chainSlug)}/branches?${params.toString()}`;
}

export function branchDetailHref(branch: {
  readonly slug: string;
  readonly category_slug?: string | null;
}): string {
  const cat =
    branch.category_slug && isCanonicalCategorySlug(branch.category_slug)
      ? branch.category_slug
      : 'restaurants';
  return `/${cat}/${encodeURIComponent(branch.slug)}`;
}

interface BranchRequestState {
  readonly provinceCode: string | null;
  readonly districtCode: string | null;
  readonly sort: ChainBranchSortOption;
  readonly offset: number;
}

function syncChainBranchesUrl(state: ChainBranchesUrlState): void {
  if (typeof window === 'undefined') return;
  syncChainBranchesHistory(window.location, window.history, state);
}

/** Safely cancels an unread fetch response body without throwing on closed streams. */
export function cancelUnreadResponseBody(
  res:
    | { body?: { cancel?: () => Promise<unknown> | unknown } | null }
    | null
    | undefined
): void {
  try {
    const cancelResult = res?.body?.cancel?.();
    if (
      cancelResult &&
      typeof (cancelResult as PromiseLike<unknown>).then === 'function'
    ) {
      void Promise.resolve(cancelResult).catch(() => undefined);
    }
  } catch {
    // Ignore stream cleanup failures on unread responses.
  }
}

export async function fetchChainBranchesPayload(
  url: string,
  signal: AbortSignal
): Promise<ChainBranchesPayloadWithDisplayName | null> {
  const res = await fetch(url, { signal, redirect: 'error' });
  if (!res.ok) {
    cancelUnreadResponseBody(res);
    throw new Error(`HTTP ${res.status}`);
  }
  if (signal.aborted) {
    cancelUnreadResponseBody(res);
    return null;
  }
  const json = (await res.json()) as {
    ok?: boolean;
    data?: ChainBranchesPayloadWithDisplayName;
  };
  if (!json?.ok || !json.data || !Array.isArray(json.data.branches)) {
    throw new Error('Malformed chain branches response');
  }
  if (signal.aborted) return null;
  return json.data;
}

export default function ChainBranchesSection({
  chainSlug,
  chainName,
  initialData,
  locale,
}: ChainBranchesSectionProps) {
  const t = useTranslations('chainBranches');
  const [data, setData] =
    useState<ChainBranchesPayloadWithDisplayName>(initialData);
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

      const cleanProvince = next.provinceCode;
      const cleanDistrict = cleanProvince ? next.districtCode : null;
      const cleanSort = sanitizeChainBranchSort(next.sort);
      const cleanOffset = Math.max(0, Math.floor(next.offset));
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
          limit: requestPageSize,
          offset: cleanOffset,
          locale,
        });
        const payload = await fetchChainBranchesPayload(url, controller.signal);
        if (!payload || controller.signal.aborted) return;

        const resolvedLimit =
          payload.limit > 0 ? payload.limit : requestPageSize;
        const resolvedTotal = Math.max(0, payload.filtered_total);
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
    setData(initialData);
    setProvinceCode(null);
    setDistrictCode(null);
    setSort(DEFAULT_CHAIN_BRANCH_SORT);
    setOffset(0);
    setPendingRequest(null);
    setLoading(false);
    setError(false);

    if (
      typeof window === 'undefined' ||
      !initialData ||
      (initialData.total <= 0 && initialData.branches.length === 0)
    ) {
      return;
    }

    const initialPageSize =
      initialData.limit > 0
        ? initialData.limit
        : DEFAULT_CHAIN_BRANCH_PAGE_SIZE;
    const parsed = parseChainBranchesUrlState(window.location.search, {
      provinces: initialData.provinces,
      districts: initialData.districts,
      total: initialData.total,
      pageSize: initialPageSize,
    });

    if (
      hasChainBranchUrlParams(window.location.search) ||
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

  if (
    !initialData ||
    (initialData.total <= 0 && initialData.branches.length === 0)
  ) {
    return null;
  }

  const pageSize = data.limit > 0 ? data.limit : DEFAULT_CHAIN_BRANCH_PAGE_SIZE;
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
        provinceCode: nextProvince,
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
        districtCode: nextDistrict,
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
    const bounded = Math.max(0, nextOffset);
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

  const totalFiltered = data.filtered_total;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
  const currentPage = Math.min(totalPages, Math.floor(offset / pageSize) + 1);
  const showingFrom = totalFiltered > 0 ? offset + 1 : 0;
  const showingTo = Math.min(totalFiltered, offset + data.branches.length);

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
                {t('chainBranchesHeading', { name: chainName })}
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
              <select
                id="chain-branches-sort-select"
                data-testid="chain-branches-sort"
                className="min-h-11 max-w-full min-w-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-elevated px-[12px] py-[6px] text-[13px] font-medium text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring disabled:opacity-50 sm:min-h-9"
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
                  {t('chainBranchesSortExpert')}
                </option>
                <option value="name_asc">{t('chainBranchesSortName')}</option>
              </select>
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
                  <BsArrowCounterclockwise aria-hidden="true" />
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
                            <span className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center overflow-hidden rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface">
                              {branch.thumbnail_url ? (
                                <img
                                  src={branch.thumbnail_url}
                                  alt=""
                                  loading="lazy"
                                  decoding="async"
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <BsShop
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
                                  <BsGeoAlt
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
                          <BsArrowUpRight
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
              aria-label={t('chainBranchesHeading', { name: chainName })}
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
                  <BsArrowLeft aria-hidden="true" />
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
                  <BsArrowRight aria-hidden="true" />
                </Button>
              </div>
            </nav>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
