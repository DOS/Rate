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
import { formatNumber } from '@/lib/locale-format';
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

export interface ChainBranchesSectionProps {
  readonly chainSlug: string;
  readonly chainName: string;
  readonly initialData: ChainBranchesPayload;
  readonly locale?: string;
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

export default function ChainBranchesSection({
  chainSlug,
  chainName,
  initialData,
  locale,
}: ChainBranchesSectionProps) {
  const t = useTranslations('chainBranches');
  const [data, setData] = useState<ChainBranchesPayload>(initialData);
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
        });
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const json = (await res.json()) as {
          ok?: boolean;
          data?: ChainBranchesPayload;
        };
        if (!json?.ok || !json.data || !Array.isArray(json.data.branches)) {
          throw new Error('Malformed chain branches response');
        }
        if (controller.signal.aborted) return;

        const resolvedLimit =
          json.data.limit > 0 ? json.data.limit : requestPageSize;
        const resolvedTotal = Math.max(0, json.data.filtered_total);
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
        setData(json.data);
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
    [chainSlug]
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
      className="rate-card mb-4 p-4"
      data-testid="chain-branches-section"
      aria-labelledby="chain-branches-heading"
    >
      <div className="d-flex flex-column flex-lg-row justify-content-between align-items-lg-end gap-3 mb-3">
        <div>
          <span className="rate-eyebrow mb-1 d-inline-block">
            {t('chainBranchesEyebrow')}
          </span>
          <h2 id="chain-branches-heading" className="h4 fw-bold mb-1">
            {t('chainBranchesHeading', { name: chainName })}
          </h2>
          <p
            className="mb-0"
            style={{ fontSize: '0.88rem', color: 'var(--rate-fg-secondary)' }}
          >
            {t('chainBranchesSubtitle', {
              total: formatNumber(data.total, locale),
            })}
          </p>
        </div>

        <div className="d-flex align-items-center gap-2 shrink-0">
          <label
            htmlFor="chain-branches-sort-select"
            className="fw-medium text-nowrap mb-0"
            style={{ fontSize: '0.82rem', color: 'var(--rate-fg-secondary)' }}
          >
            {t('chainBranchesSortLabel')}
          </label>
          <select
            id="chain-branches-sort-select"
            data-testid="chain-branches-sort"
            className="form-select form-select-sm"
            value={sort}
            disabled={loading}
            onChange={(e) =>
              handleSortChange(e.target.value as ChainBranchSortOption)
            }
          >
            <option value="rating_desc">{t('chainBranchesSortRating')}</option>
            <option value="reviews_desc">
              {t('chainBranchesSortReviews')}
            </option>
            <option value="expert_desc">{t('chainBranchesSortExpert')}</option>
            <option value="name_asc">{t('chainBranchesSortName')}</option>
          </select>
        </div>
      </div>

      {/* Province filter pills */}
      {data.provinces.length > 0 && (
        <div className="mb-3" data-testid="chain-branches-provinces">
          <div
            className="fw-medium mb-2"
            style={{ fontSize: '0.78rem', color: 'var(--rate-fg-secondary)' }}
          >
            {t('chainBranchesFilterProvince')}
          </div>
          <div className="d-flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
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
          className="mb-3 pt-2"
          data-testid="chain-branches-districts"
          style={{ borderTop: '1px solid var(--rate-glass-border)' }}
        >
          <div
            className="fw-medium mb-2"
            style={{ fontSize: '0.78rem', color: 'var(--rate-fg-secondary)' }}
          >
            {t('chainBranchesFilterDistrict')}
          </div>
          <div className="d-flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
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
      <div className="d-flex align-items-center justify-content-between flex-wrap gap-2 mb-3">
        <span
          className="small"
          style={{ color: 'var(--rate-fg-secondary)' }}
          data-testid="chain-branches-count"
        >
          {t('chainBranchesShowing', {
            from: formatNumber(showingFrom, locale),
            to: formatNumber(showingTo, locale),
            total: formatNumber(totalFiltered, locale),
          })}
        </span>
        <div className="d-flex align-items-center flex-wrap gap-2">
          {loading && (
            <span
              role="status"
              className="small fw-medium"
              style={{ color: 'var(--rate-fg-secondary)' }}
            >
              {t('chainBranchesLoading')}
            </span>
          )}
          {hasActiveFilters && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading}
              data-testid="chain-branches-clear-filters"
              onClick={handleClearFilters}
              style={{ minHeight: '44px' }}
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
          className="rounded-3 p-3 mb-3 d-flex align-items-center justify-content-between flex-wrap gap-2"
          role="alert"
          style={{
            background: 'var(--rate-surface-muted, rgba(220,38,38,0.08))',
            border: '1px solid var(--rate-glass-border)',
          }}
        >
          <span className="small">{t('chainBranchesError')}</span>
          <Button
            type="button"
            size="sm"
            variant="outline-primary"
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
        <div
          className="rounded-3 p-4 text-center"
          style={{
            background: 'var(--rate-surface-muted, rgba(148,163,184,0.06))',
            border: '1px solid var(--rate-glass-border)',
          }}
        >
          <p
            className="mb-3"
            style={{ color: 'var(--rate-fg-secondary)', fontSize: '0.9rem' }}
          >
            {t('chainBranchesEmpty')}
          </p>
          {(hasActiveFilters || currentPage > 1) && (
            <Button
              type="button"
              size="sm"
              variant="outline-primary"
              disabled={loading}
              data-testid="chain-branches-reset-empty"
              onClick={handleClearFilters}
              style={{ minHeight: '44px' }}
            >
              {t('chainBranchesResetLocation')}
            </Button>
          )}
        </div>
      ) : (
        <div
          className={`row g-3${loading ? ' opacity-50' : ''}`}
          data-testid="chain-branches-grid"
        >
          {data.branches.map((branch: ChainBranchSummary) => {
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
              <div key={branch.item_id} className="col-12 col-md-6">
                <IntentLink
                  href={branchDetailHref(branch)}
                  className="d-flex flex-column justify-content-between h-100 rounded-3 p-3 text-decoration-none"
                  data-testid={`chain-branch-card-${branch.slug}`}
                  style={{
                    background:
                      'var(--rate-surface-muted, rgba(148,163,184,0.06))',
                    border: '1px solid var(--rate-glass-border)',
                    color: 'var(--rate-fg-primary)',
                  }}
                >
                  <div>
                    <div className="d-flex justify-content-between align-items-start gap-2 mb-2">
                      <div className="d-flex align-items-start gap-2 min-w-0">
                        <span
                          className="rounded-2 d-inline-flex align-items-center justify-content-center shrink-0 border"
                          style={{
                            width: '40px',
                            height: '40px',
                            overflow: 'hidden',
                            borderColor: 'var(--rate-glass-border)',
                            background: 'var(--rate-surface-card, #ffffff)',
                          }}
                        >
                          {branch.thumbnail_url ? (
                            <img
                              src={branch.thumbnail_url}
                              alt=""
                              loading="lazy"
                              decoding="async"
                              style={{
                                width: '100%',
                                height: '100%',
                                objectFit: 'cover',
                              }}
                            />
                          ) : (
                            <BsShop
                              aria-hidden="true"
                              style={{ color: 'var(--rate-fg-secondary)' }}
                            />
                          )}
                        </span>
                        <div className="min-w-0">
                          <div className="fw-semibold text-truncate">
                            {branch.name}
                          </div>
                          {locationDisplay && (
                            <div
                              className="d-flex align-items-center gap-1"
                              style={{
                                fontSize: '0.8rem',
                                color: 'var(--rate-fg-secondary)',
                              }}
                            >
                              <BsGeoAlt
                                aria-hidden="true"
                                className="shrink-0"
                              />
                              <span className="text-truncate">
                                {locationDisplay}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                      <BsArrowUpRight
                        aria-hidden="true"
                        className="shrink-0 mt-1"
                        style={{
                          fontSize: '0.8rem',
                          color: 'var(--rate-fg-secondary)',
                        }}
                      />
                    </div>

                    {branch.address && (
                      <p
                        className="mb-2 text-truncate"
                        title={branch.address}
                        style={{
                          fontSize: '0.82rem',
                          color: 'var(--rate-fg-secondary)',
                        }}
                      >
                        {branch.address}
                      </p>
                    )}

                    {(branch.price_tier || priceRange) && (
                      <div className="d-flex align-items-center flex-wrap gap-2 mb-2">
                        {branch.price_tier && (
                          <Badge variant="secondary">{branch.price_tier}</Badge>
                        )}
                        {priceRange && (
                          <span
                            className="small fw-medium rate-tabular"
                            style={{ color: 'var(--rate-fg-primary)' }}
                          >
                            {priceRange}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="d-flex align-items-center justify-content-between flex-wrap gap-2 pt-2">
                    <div className="d-flex align-items-center flex-wrap gap-2">
                      <StarRating
                        value={userStars > 0 ? userStars : null}
                        count={branch.authentic_review_count}
                        size="sm"
                        emptyLabel={t('chainBranchesNoScore')}
                      />
                      {expertScore10 != null && (
                        <ExpertStarRating score10={expertScore10} size="sm" />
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
          className="d-flex align-items-center justify-content-between flex-wrap gap-2 mt-4 pt-3"
          data-testid="chain-branches-pagination"
          aria-label={t('chainBranchesHeading', { name: chainName })}
          style={{ borderTop: '1px solid var(--rate-glass-border)' }}
        >
          <span className="small" style={{ color: 'var(--rate-fg-secondary)' }}>
            {t('chainBranchesPageInfo', {
              page: formatNumber(currentPage, locale),
              totalPages: formatNumber(totalPages, locale),
            })}
          </span>
          <div className="d-flex align-items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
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
    </section>
  );
}
