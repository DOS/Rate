'use client';
import React, {
  useEffect,
  useId,
  useRef,
  useState,
  useTransition,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { formatDecimal, formatNumber } from '@/lib/locale-format';
import { BsFunnel, BsStarFill } from 'react-icons/bs';
import { usePathname, useRouter } from '@/lib/navigation';
import { startNavigationProgress } from '@/components/elementary/NavigationProgress';
import RangeSlider from './range-slider';
import {
  formatStorageLabel,
  getCategoryFilterSchema,
  localizeCategoryFilterSchema,
  RATING_FILTER_OPTIONS,
} from '@/lib/category-filters';
import {
  applySidebarBankTypeSelect,
  applySidebarDistrictSelect,
  applySidebarProvinceSelect,
  applySidebarRelationToggle,
  applySidebarSectorSelect,
  resolveSidebarBrandHeaderKey,
  resolveSidebarKeywordHeaderKey,
  sanitizeSidebarAdminCode,
  sanitizeSidebarRelationValues,
} from '@/lib/sidebar-copy';
import { formatBankTypeLabel, sanitizeBankType } from '@/lib/bank-type-format';
import {
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
} from '@/lib/place-details';
import {
  isCanonicalCategorySlug,
  type RateCategoryItem,
} from '@/lib/rate-domain';
import {
  isRelationTypeCode,
  relationFilterParamName,
  type BankTypeFacet,
  type CategoryRelationFacet,
  type ChainSectorFacet,
  type PlaceLocationFacetsPayload,
} from '@repo/shared-data/rules';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

export interface ListSidebarOneProps {
  categorySlug?: string;
  categories?: RateCategoryItem[];
  brandFacets?: { name: string; count: number }[];
  relationFacets?: CategoryRelationFacet[];
  locationFacets?: PlaceLocationFacetsPayload;
  sectorFacets?: ChainSectorFacet[];
  bankTypeFacets?: BankTypeFacet[];
}

export function sanitizeSidebarRating(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Number(Math.min(5, num).toFixed(1));
}

export function sanitizeSidebarPositiveInts(
  csvOrValue: unknown,
  maxItemValue = 65_536
): number[] {
  if (typeof csvOrValue !== 'string' || !csvOrValue.trim()) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const part of csvOrValue.split(',')) {
    const cleaned = part.replace(/\p{Cc}+/gu, '').trim();
    if (!cleaned) continue;
    const num = Number(cleaned);
    if (!Number.isFinite(num) || num <= 0) continue;
    const rounded = Math.round(num);
    if (rounded <= 0 || rounded > maxItemValue || seen.has(rounded)) continue;
    seen.add(rounded);
    out.push(rounded);
    if (out.length >= 20) break;
  }
  return out;
}

export function sanitizeSidebarBrands(csvOrValue: unknown): string[] {
  if (typeof csvOrValue !== 'string' || !csvOrValue.trim()) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of csvOrValue.split(',')) {
    const cleaned = part
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .slice(0, 64);
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(cleaned);
    if (out.length >= 25) break;
  }
  return out;
}

export function resolveSidebarActiveBrands(
  brandsParam: unknown,
  legacyBrandParam?: unknown
): string[] {
  const multi = sanitizeSidebarBrands(brandsParam);
  if (multi.length > 0) return multi;
  if (typeof legacyBrandParam !== 'string') return [];
  const single = legacyBrandParam
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .slice(0, 64);
  if (!single || single.includes(',')) return [];
  return [single];
}

export function applySidebarBrandToggle(
  params: URLSearchParams,
  brand: string
): void {
  const cleanVal = brand
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .slice(0, 64);
  if (!cleanVal || cleanVal.includes(',')) return;
  const existing = resolveSidebarActiveBrands(
    params.get('brands'),
    params.get('brand')
  );
  params.delete('brand');
  const lower = cleanVal.toLowerCase();
  const has = existing.some((x) => x.toLowerCase() === lower);
  const next = has
    ? existing.filter((x) => x.toLowerCase() !== lower)
    : [...existing, cleanVal];
  if (next.length > 0) {
    params.set('brands', next.join(','));
  } else {
    params.delete('brands');
  }
}

export function sanitizeSidebarPriceMillion(
  rawPriceVnd: unknown,
  sliderMin: number,
  sliderMax: number,
  fallbackMillion: number,
  step = 1
): number {
  const safeMin = Number.isFinite(sliderMin) && sliderMin >= 0 ? sliderMin : 0;
  const safeMax =
    Number.isFinite(sliderMax) && sliderMax >= safeMin ? sliderMax : safeMin;
  const safeStep = Number.isFinite(step) && step > 0 ? step : 1;
  const safeFallback = Math.min(
    safeMax,
    Math.max(
      safeMin,
      Number.isFinite(fallbackMillion) ? fallbackMillion : safeMin
    )
  );
  if (rawPriceVnd === null || rawPriceVnd === undefined || rawPriceVnd === '') {
    return safeFallback;
  }
  const num =
    typeof rawPriceVnd === 'number' ? rawPriceVnd : Number(rawPriceVnd);
  if (!Number.isFinite(num) || num <= 0) return safeFallback;
  const stepped = Math.round(num / 1_000_000 / safeStep) * safeStep;
  const million = Math.round(stepped * 1_000_000) / 1_000_000;
  if (!Number.isFinite(million) || million <= 0) return safeFallback;
  return Math.min(safeMax, Math.max(safeMin, million));
}

export {
  applySidebarBankTypeSelect,
  applySidebarDistrictSelect,
  applySidebarProvinceSelect,
  applySidebarRelationToggle,
  applySidebarSectorSelect,
  sanitizeSidebarAdminCode,
  sanitizeSidebarRelationValues,
};

export function sanitizeSidebarKeyword(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

export default function ListSidebarOne({
  categorySlug = 'smartphones',
  categories = [],
  brandFacets = [],
  relationFacets = [],
  locationFacets,
  sectorFacets = [],
  bankTypeFacets = [],
}: ListSidebarOneProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [isPending, startTransition] = useTransition();
  const t = useTranslations('catalog');
  const tNav = useTranslations('rate.nav');
  const locale = useLocale();
  // Category names come from the database in Vietnamese; other locales use
  // the navbar labels for the canonical categories (DOS/Rate#646).
  const categoryLabel = (cat: RateCategoryItem) =>
    locale !== 'vi' && isCanonicalCategorySlug(cat.slug)
      ? tNav(cat.slug)
      : cat.name;

  const baseSchema = getCategoryFilterSchema(
    categorySlug,
    brandFacets.map((b) => b.name)
  );
  const schema = localizeCategoryFilterSchema(baseSchema, t);
  const brandCountMap = new Map(
    brandFacets.map((b) => [b.name.toLowerCase(), b.count])
  );

  // Parse active filter state from URL query params
  const currentQ = sanitizeSidebarKeyword(searchParams?.get('q'));
  const currentMinRating = sanitizeSidebarRating(searchParams?.get('rating'));
  const currentBrands = resolveSidebarActiveBrands(
    searchParams?.get('brands'),
    searchParams?.get('brand')
  );
  const currentRams = sanitizeSidebarPositiveInts(
    searchParams?.get('ram'),
    1024
  );
  const currentStorages = sanitizeSidebarPositiveInts(
    searchParams?.get('storage'),
    16_384
  );
  const currentProvince = sanitizeSidebarAdminCode(
    searchParams?.get('province')
  );
  const currentDistrict = currentProvince
    ? sanitizeSidebarAdminCode(searchParams?.get('district'))
    : null;
  const currentSector = sanitizeSidebarAdminCode(searchParams?.get('sector'));
  const currentBankType = sanitizeBankType(searchParams?.get('type'));

  const sliderMin = schema.priceRangeMillion.min;
  const sliderMax = schema.priceRangeMillion.max;
  const sliderStep = schema.priceRangeMillion.step;
  const rawMinMillion = sanitizeSidebarPriceMillion(
    searchParams?.get('minPrice'),
    sliderMin,
    sliderMax,
    sliderMin,
    sliderStep
  );
  const rawMaxMillion = sanitizeSidebarPriceMillion(
    searchParams?.get('maxPrice'),
    sliderMin,
    sliderMax,
    sliderMax,
    sliderStep
  );
  const urlMinMillion = Math.min(rawMinMillion, rawMaxMillion);
  const urlMaxMillion = Math.max(rawMinMillion, rawMaxMillion);

  const [keyword, setKeyword] = useState(currentQ);
  const keywordHeaderId = useId();
  const [priceRange, setPriceRange] = useState<[number, number]>([
    urlMinMillion,
    urlMaxMillion,
  ]);

  useEffect(() => {
    setKeyword(currentQ);
  }, [currentQ]);

  useEffect(() => {
    setPriceRange([urlMinMillion, urlMaxMillion]);
  }, [urlMinMillion, urlMaxMillion]);

  // The filter drawer on small screens, driven by React state instead of
  // Bootstrap's JS bundle (DOS/Rate#1331); Bootstrap's CSS still styles
  // `.offcanvas.show`. From 992px the panel is inline (`.largeshow`).
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerTriggerRef = useRef<HTMLAnchorElement>(null);
  const closeDrawer = () => {
    setDrawerOpen(false);
    // After the effect cleanup has lifted `inert` from the trigger.
    requestAnimationFrame(() => drawerTriggerRef.current?.focus());
  };
  useEffect(() => {
    if (!drawerOpen) return;
    const drawer = drawerRef.current;
    drawer?.focus();
    // aria-modal: the rest of the page is inert while the drawer is open
    // (every sibling along the drawer's path to <body>), and comes back on close.
    const madeInert: Element[] = [];
    for (
      let node: Element | null = drawer;
      node && node !== document.body;
      node = node.parentElement
    ) {
      for (const sibling of Array.from(node.parentElement?.children ?? [])) {
        if (sibling !== node && !sibling.hasAttribute('inert')) {
          sibling.setAttribute('inert', '');
          madeInert.push(sibling);
        }
      }
    }
    // From 992px the panel is inline: a drawer left open would come back on
    // its own when the window narrows again, so close it. Focus is not moved
    // to the trigger here: at that width the trigger is hidden (d-lg-none)
    // and the panel the focus is in stays on screen inline.
    const wide = window.matchMedia('(min-width: 992px)');
    const onWide = () => {
      if (wide.matches) setDrawerOpen(false);
    };
    // Escape closes; Tab stays inside the open drawer, as Bootstrap's did.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeDrawer();
        return;
      }
      if (e.key !== 'Tab' || !drawerRef.current) return;
      const focusables = Array.from(
        drawerRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null);
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === drawerRef.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      } else if (!drawerRef.current.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    wide.addEventListener('change', onWide);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      for (const el of madeInert) el.removeAttribute('inert');
      wide.removeEventListener('change', onWide);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [drawerOpen]);

  useEffect(() => {
    setPriceRange([urlMinMillion, urlMaxMillion]);
  }, [urlMinMillion, urlMaxMillion]);

  const updateUrlParams = (updater: (params: URLSearchParams) => void) => {
    const nextParams = new URLSearchParams(searchParams?.toString() || '');
    // A changed filter starts again from the first catalogue page (#466).
    nextParams.delete('page');
    updater(nextParams);
    const qs = nextParams.toString();
    startTransition(() => {
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    });
  };

  const toggleMultiString = (paramKey: string, val: string) => {
    const cleanVal = val
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .slice(0, 64);
    if (!cleanVal) return;
    if (paramKey === 'brands' && cleanVal.includes(',')) return;
    updateUrlParams((params) => {
      if (paramKey === 'brands') {
        applySidebarBrandToggle(params, cleanVal);
        return;
      }
      const existing = sanitizeSidebarBrands(params.get(paramKey));
      const lower = cleanVal.toLowerCase();
      const has = existing.some((x) => x.toLowerCase() === lower);
      const next = has
        ? existing.filter((x) => x.toLowerCase() !== lower)
        : [...existing, cleanVal];
      if (next.length > 0) {
        params.set(paramKey, next.join(','));
      } else {
        params.delete(paramKey);
      }
    });
  };

  const toggleRelationFilter = (
    paramKey: string,
    targetSlug: string,
    targetItemId: string
  ) => {
    updateUrlParams((params) => {
      applySidebarRelationToggle(params, paramKey, targetSlug, targetItemId);
    });
  };

  const handleProvinceSelect = (provinceCode: string | null) => {
    updateUrlParams((params) => {
      applySidebarProvinceSelect(params, provinceCode);
    });
  };

  const handleDistrictSelect = (districtCode: string | null) => {
    updateUrlParams((params) => {
      applySidebarDistrictSelect(params, districtCode);
    });
  };

  const handleSectorSelect = (sectorSlug: string | null) => {
    updateUrlParams((params) => {
      applySidebarSectorSelect(params, sectorSlug);
    });
  };

  const handleBankTypeSelect = (bankType: string | null) => {
    updateUrlParams((params) => {
      applySidebarBankTypeSelect(params, bankType);
    });
  };

  const toggleMultiNumber = (paramKey: string, val: number) => {
    if (!Number.isFinite(val) || val <= 0) return;
    const cleanVal = Math.round(val);
    updateUrlParams((params) => {
      const existing = sanitizeSidebarPositiveInts(params.get(paramKey));
      const has = existing.includes(cleanVal);
      const next = has
        ? existing.filter((x) => x !== cleanVal)
        : [...existing, cleanVal];
      if (next.length > 0) {
        params.set(paramKey, next.join(','));
      } else {
        params.delete(paramKey);
      }
    });
  };

  const handleRatingChange = (ratingVal: number) => {
    const safeRating = sanitizeSidebarRating(ratingVal);
    updateUrlParams((params) => {
      if (safeRating > 0) {
        params.set('rating', String(safeRating));
      } else {
        params.delete('rating');
      }
    });
  };

  const handlePriceSliderComplete = (values: [number, number]) => {
    updateUrlParams((params) => {
      if (values[0] > sliderMin) {
        params.set('minPrice', String(Math.round(values[0] * 1_000_000)));
      } else {
        params.delete('minPrice');
      }
      if (values[1] < sliderMax) {
        params.set('maxPrice', String(Math.round(values[1] * 1_000_000)));
      } else {
        params.delete('maxPrice');
      }
    });
  };

  const handlePricePresetClick = (minVnd?: number, maxVnd?: number) => {
    const isCurrentlySelected =
      (minVnd
        ? Number(searchParams?.get('minPrice') || 0) === minVnd
        : !searchParams?.get('minPrice')) &&
      (maxVnd && maxVnd < sliderMax * 1_000_000
        ? Number(searchParams?.get('maxPrice') || 0) === maxVnd
        : !searchParams?.get('maxPrice'));

    updateUrlParams((params) => {
      if (isCurrentlySelected) {
        params.delete('minPrice');
        params.delete('maxPrice');
      } else {
        if (minVnd && minVnd > 0) {
          params.set('minPrice', String(minVnd));
        } else {
          params.delete('minPrice');
        }
        if (maxVnd && maxVnd < sliderMax * 1_000_000) {
          params.set('maxPrice', String(maxVnd));
        } else {
          params.delete('maxPrice');
        }
      }
    });
  };

  const toggleFeatureCheckbox = (key: string) => {
    updateUrlParams((params) => {
      if (params.get(key) === '1') {
        params.delete(key);
      } else {
        params.set(key, '1');
      }
    });
  };

  const handleApplyForm = (e: React.FormEvent) => {
    e.preventDefault();
    updateUrlParams((params) => {
      const cleanQ = sanitizeSidebarKeyword(keyword);
      if (cleanQ) {
        params.set('q', cleanQ);
      } else {
        params.delete('q');
      }
      if (priceRange[0] > sliderMin) {
        params.set('minPrice', String(Math.round(priceRange[0] * 1_000_000)));
      } else {
        params.delete('minPrice');
      }
      if (priceRange[1] < sliderMax) {
        params.set('maxPrice', String(Math.round(priceRange[1] * 1_000_000)));
      } else {
        params.delete('maxPrice');
      }
    });
  };

  const handleResetAll = () => {
    setKeyword('');
    setPriceRange([sliderMin, sliderMax]);
    startTransition(() => {
      router.replace(pathname, { scroll: false });
    });
  };

  return (
    <>
      <div className="searchingSidebar">
        <div
          ref={drawerRef}
          className={`offcanvas offcanvas-start largeshow${drawerOpen ? ' show' : ''}`}
          tabIndex={-1}
          {...(drawerOpen ? { role: 'dialog', 'aria-modal': true } : {})}
          id="filterSlider"
          aria-labelledby="filterSliderTitle"
        >
          <div className="offcanvas-header border-bottom py-3">
            <h2 id="filterSliderTitle" className="h5 mb-0">
              {t('sidebar.filterTitle')}
            </h2>
            <button
              type="button"
              className="btn-close d-lg-none text-sm"
              aria-label={t('sidebar.closeAria')}
              onClick={closeDrawer}
            ></button>
          </div>
          <div
            className="offcanvas-body p-lg-0 overflow-x-hidden p-4"
            id="filterSliderLabel"
          >
            <div className="searchInner">
              <form className="search-inner" onSubmit={handleApplyForm}>
                {/* 1. Keyword Search Box */}
                <div className="filter-search-box mb-4">
                  {/* Wraps in the 280px sidebar: the badge drops under the
                  title instead of squeezing it onto three lines (#1132). */}
                  <div className="filtersearch-title d-flex justify-content-between align-items-center column-gap-2 flex-wrap">
                    <h3
                      id={keywordHeaderId}
                      className="lh-base text-uppercase fw-medium text-nowrap mb-2 text-sm"
                    >
                      {t(resolveSidebarKeywordHeaderKey(categorySlug))}
                    </h3>
                    <Badge variant="secondary" className="mb-2">
                      {schema.directoryName}
                    </Badge>
                  </div>
                  <div className="form-group form-border mb-0">
                    {/* Named by the heading above, not only by the
                        placeholder (DOS/Rate#1077). */}
                    <input
                      type="text"
                      className="form-control"
                      aria-labelledby={keywordHeaderId}
                      placeholder={schema.searchPlaceholder}
                      value={keyword}
                      onChange={(e) => setKeyword(e.target.value)}
                    />
                  </div>
                </div>

                {/* 2. Rating Filter (JReviews Weighted Score) */}
                <div className="prtsTypes mb-4">
                  <div className="filtersearch-title">
                    <h3 className="lh-base text-uppercase fw-medium mb-2 text-sm">
                      {t('sidebar.jreviewsRatingHeader')}
                    </h3>
                  </div>
                  <div className="filterButton">
                    {RATING_FILTER_OPTIONS.map((opt) => {
                      const checked = currentMinRating === opt.value;
                      return (
                        <div className="filterFlex" key={opt.id}>
                          <input
                            type="radio"
                            className="btn-check"
                            name="ratingsfilter"
                            id={opt.id}
                            checked={checked}
                            onChange={() => handleRatingChange(opt.value)}
                          />
                          <label className="btn" htmlFor={opt.id}>
                            <BsStarFill className="me-1" />
                            {opt.value === 0
                              ? t('sidebar.ratingAll')
                              : // "4,5+" on cs (DOS/Rate#1411).
                                `${formatDecimal(opt.value, locale, 1)}+`}
                          </label>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* 3. Directory Categories Switcher (if multiple categories in Directory) */}
                {categories.length > 0 && (
                  <div className="filter-search-box mb-4">
                    <div className="filtersearch-title">
                      <h3 className="lh-base text-uppercase fw-medium mb-2 text-sm">
                        {t('sidebar.categoryHeader')}
                      </h3>
                    </div>
                    <div className="row align-items-center justify-content-between gy-2">
                      <div className="col-xl-12 col-lg-12 col-md-12">
                        <div className="d-flex align-items-center justify-content-start flex-wrap gap-2">
                          {categories.map((cat) => {
                            const active = cat.slug === categorySlug;
                            return (
                              <div
                                className="form-checks flex-fill"
                                key={cat.id}
                              >
                                <input
                                  type="radio"
                                  className="btn-check"
                                  name="categorySwitcher"
                                  id={`cat-${cat.slug}`}
                                  checked={active}
                                  onChange={() => {
                                    const href = isCanonicalCategorySlug(
                                      cat.slug
                                    )
                                      ? `/${cat.slug}`
                                      : `/smartphones?category=${encodeURIComponent(cat.slug)}`;
                                    // Outside the transition: inside it the bar's
                                    // update would wait for the navigation and never show.
                                    startNavigationProgress(href);
                                    startTransition(() => {
                                      router.push(href);
                                    });
                                  }}
                                />
                                <label
                                  className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                                  htmlFor={`cat-${cat.slug}`}
                                >
                                  {categoryLabel(cat)}
                                </label>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* 4. Brands Filter (Multi-select pills) */}
                {schema.defaultBrands.length > 0 && (
                  <div className="filter-search-box mb-4">
                    <div className="filtersearch-title">
                      <h3 className="lh-base text-uppercase fw-medium mb-2 text-sm">
                        {t(resolveSidebarBrandHeaderKey(schema.directorySlug))}
                      </h3>
                    </div>
                    <div className="row align-items-center justify-content-between gy-2">
                      <div className="col-xl-12 col-lg-12 col-md-12">
                        <div className="d-flex align-items-center justify-content-center mb-1 flex-wrap gap-2">
                          {schema.defaultBrands.map((brand) => {
                            const checked = currentBrands.some(
                              (b) => b.toLowerCase() === brand.toLowerCase()
                            );
                            const count = brandCountMap.get(
                              brand.toLowerCase()
                            );
                            const inputId = `brand-${brand.toLowerCase().replace(/\s+/g, '-')}`;
                            return (
                              <div
                                className="form-checks flex-fill"
                                key={brand}
                              >
                                <input
                                  type="checkbox"
                                  className="btn-check"
                                  id={inputId}
                                  checked={checked}
                                  onChange={() =>
                                    toggleMultiString('brands', brand)
                                  }
                                />
                                <label
                                  className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                                  htmlFor={inputId}
                                >
                                  {brand}
                                  {typeof count === 'number' && count > 0
                                    ? ` (${count})`
                                    : ''}
                                </label>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* 4a. Chain Sector Taxonomy Filter (JReviews sector filter on /chains) */}
                {categorySlug === 'chains' && sectorFacets.length > 0 && (
                  <div
                    className="filter-search-box mb-4"
                    data-testid="sidebar-chain-sector-facets"
                  >
                    <div className="filtersearch-title">
                      <h3 className="lh-base text-uppercase fw-medium mb-2 text-sm">
                        {t('sidebar.sectorHeader')}
                      </h3>
                    </div>
                    <div className="d-flex align-items-center justify-content-start mb-1 flex-wrap gap-2">
                      <div className="form-checks flex-fill">
                        <input
                          type="radio"
                          className="btn-check"
                          name="chainSectorFilter"
                          id="chain-sector-all"
                          checked={!currentSector}
                          onChange={() => handleSectorSelect(null)}
                        />
                        <label
                          className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                          htmlFor="chain-sector-all"
                        >
                          {t('sidebar.allSectors')}
                        </label>
                      </div>
                      {sectorFacets.map((sector) => {
                        const checked = currentSector === sector.sector_slug;
                        const label =
                          locale !== 'vi' &&
                          isCanonicalCategorySlug(sector.sector_slug)
                            ? tNav(sector.sector_slug)
                            : sector.sector_name;
                        const inputId = `chain-sector-${sector.sector_slug}`;
                        return (
                          <div
                            className="form-checks flex-fill"
                            key={sector.sector_slug}
                          >
                            <input
                              type="radio"
                              className="btn-check"
                              name="chainSectorFilter"
                              id={inputId}
                              checked={checked}
                              onChange={() =>
                                handleSectorSelect(sector.sector_slug)
                              }
                            />
                            <label
                              className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                              htmlFor={inputId}
                            >
                              {label} ({sector.chain_count})
                            </label>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 4a-bis. Bank Type Taxonomy Filter (JReviews bank_type filter on /banks) */}
                {categorySlug === 'banks' && bankTypeFacets.length > 0 && (
                  <div
                    className="filter-search-box mb-4"
                    data-testid="sidebar-bank-type-facets"
                  >
                    <div className="filtersearch-title">
                      <h3 className="lh-base text-uppercase fw-medium mb-2 text-sm">
                        {t('sidebar.bankTypeHeader')}
                      </h3>
                    </div>
                    <div className="d-flex align-items-center justify-content-start mb-1 flex-wrap gap-2">
                      <div className="form-checks flex-fill">
                        <input
                          type="radio"
                          className="btn-check"
                          name="bankTypeFilter"
                          id="bank-type-all"
                          checked={!currentBankType}
                          onChange={() => handleBankTypeSelect(null)}
                        />
                        <label
                          className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                          htmlFor="bank-type-all"
                        >
                          {t('sidebar.allBankTypes')}
                        </label>
                      </div>
                      {bankTypeFacets.map((facet) => {
                        const checked = currentBankType === facet.bank_type;
                        const label =
                          formatBankTypeLabel(facet.bank_type, locale) ??
                          facet.bank_type;
                        const inputId = `bank-type-${facet.bank_type}`;
                        return (
                          <div
                            className="form-checks flex-fill"
                            key={facet.bank_type}
                          >
                            <input
                              type="radio"
                              className="btn-check"
                              name="bankTypeFilter"
                              id={inputId}
                              checked={checked}
                              onChange={() =>
                                handleBankTypeSelect(facet.bank_type)
                              }
                            />
                            <label
                              className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                              htmlFor={inputId}
                            >
                              {label} ({formatNumber(facet.bank_count, locale)})
                            </label>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 4b. Related-Item Partner Facets (e.g. Developer, Contractor, Management, #2082) */}
                {Array.isArray(relationFacets) &&
                  relationFacets.map((facet) => {
                    if (
                      !facet.targets ||
                      facet.targets.length === 0 ||
                      !isRelationTypeCode(facet.relation_type)
                    ) {
                      return null;
                    }
                    const paramKey = relationFilterParamName(
                      facet.relation_type
                    );
                    const activeValues = sanitizeSidebarRelationValues(
                      searchParams?.get(paramKey)
                    );
                    const headingKey = `sidebar.rel_${facet.relation_type}`;
                    const heading = t.has(headingKey as never)
                      ? t(headingKey as never)
                      : locale === 'vi'
                        ? facet.forward_label_vi
                        : facet.forward_label_en;
                    return (
                      <div
                        className="filter-search-box mb-4"
                        key={facet.relation_type}
                        data-testid={`sidebar-relation-facet-${facet.relation_type}`}
                      >
                        <div className="filtersearch-title">
                          <h3 className="lh-base text-uppercase fw-medium mb-2 text-sm">
                            {heading}
                          </h3>
                        </div>
                        <div className="row align-items-center justify-content-between gy-2">
                          <div className="col-xl-12 col-lg-12 col-md-12">
                            <div className="d-flex align-items-center justify-content-center mb-1 flex-wrap gap-2">
                              {facet.targets.map((target) => {
                                const checked = activeValues.some(
                                  (v) =>
                                    v.toLowerCase() ===
                                      target.slug.toLowerCase() ||
                                    v.toLowerCase() ===
                                      target.item_id.toLowerCase()
                                );
                                const inputId = `${paramKey}-${target.slug}`;
                                return (
                                  <div
                                    className="form-checks flex-fill"
                                    key={target.item_id}
                                  >
                                    <input
                                      type="checkbox"
                                      className="btn-check"
                                      id={inputId}
                                      checked={checked}
                                      onChange={() =>
                                        toggleRelationFilter(
                                          paramKey,
                                          target.slug,
                                          target.item_id
                                        )
                                      }
                                    />
                                    <label
                                      className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                                      htmlFor={inputId}
                                    >
                                      {target.name}
                                      {target.count > 0
                                        ? ` (${target.count})`
                                        : ''}
                                    </label>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}

                {/* 4c. Nested Place Location Taxonomy (Province -> District) */}
                {Array.isArray(locationFacets?.provinces) &&
                  locationFacets.provinces.length > 0 &&
                  (() => {
                    const scopedDistricts = currentProvince
                      ? (locationFacets?.districts ?? []).filter(
                          (d) => d.province_code === currentProvince
                        )
                      : [];
                    return (
                      <div
                        className="filter-search-box mb-4"
                        data-testid="sidebar-place-location-facets"
                      >
                        <div className="filtersearch-title">
                          <h3 className="lh-base text-uppercase fw-medium mb-2 text-sm">
                            {t('sidebar.locationProvinceHeader')}
                          </h3>
                        </div>
                        <div
                          className="d-flex align-items-center justify-content-start mb-2 flex-wrap gap-2"
                          data-testid="sidebar-place-province-facets"
                        >
                          <div className="form-checks flex-fill">
                            <input
                              type="radio"
                              className="btn-check"
                              name="placeProvinceFilter"
                              id="place-province-all"
                              checked={!currentProvince}
                              onChange={() => handleProvinceSelect(null)}
                            />
                            <label
                              className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                              htmlFor="place-province-all"
                            >
                              {t('sidebar.allProvinces')}
                            </label>
                          </div>
                          {locationFacets.provinces.map((prov) => {
                            const checked = currentProvince === prov.code;
                            const label =
                              formatVietnamProvinceLabel(prov.code, locale) ??
                              prov.code;
                            const inputId = `place-province-${prov.code}`;
                            return (
                              <div
                                className="form-checks flex-fill"
                                key={prov.code}
                              >
                                <input
                                  type="radio"
                                  className="btn-check"
                                  name="placeProvinceFilter"
                                  id={inputId}
                                  checked={checked}
                                  onChange={() =>
                                    handleProvinceSelect(prov.code)
                                  }
                                />
                                <label
                                  className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                                  htmlFor={inputId}
                                >
                                  {label} ({prov.count})
                                </label>
                              </div>
                            );
                          })}
                        </div>

                        {currentProvince && scopedDistricts.length > 0 && (
                          <div
                            className="mt-3 pt-2"
                            data-testid="sidebar-place-district-facets"
                            style={{
                              borderTop: '1px solid var(--rate-glass-border)',
                            }}
                          >
                            <div className="filtersearch-title">
                              <h4 className="lh-base text-uppercase fw-medium mb-2 text-xs">
                                {t('sidebar.locationDistrictHeader')}
                              </h4>
                            </div>
                            <div className="d-flex align-items-center justify-content-start flex-wrap gap-2">
                              <div className="form-checks flex-fill">
                                <input
                                  type="radio"
                                  className="btn-check"
                                  name="placeDistrictFilter"
                                  id="place-district-all"
                                  checked={!currentDistrict}
                                  onChange={() => handleDistrictSelect(null)}
                                />
                                <label
                                  className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                                  htmlFor="place-district-all"
                                >
                                  {t('sidebar.allDistricts')}
                                </label>
                              </div>
                              {scopedDistricts.map((dist) => {
                                const checked = currentDistrict === dist.code;
                                const label =
                                  formatVietnamDistrictLabel(
                                    dist.code,
                                    locale
                                  ) ?? dist.code;
                                const inputId = `place-district-${dist.province_code}-${dist.code}`;
                                return (
                                  <div
                                    className="form-checks flex-fill"
                                    key={`${dist.province_code}:${dist.code}`}
                                  >
                                    <input
                                      type="radio"
                                      className="btn-check"
                                      name="placeDistrictFilter"
                                      id={inputId}
                                      checked={checked}
                                      onChange={() =>
                                        handleDistrictSelect(dist.code)
                                      }
                                    />
                                    <label
                                      className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                                      htmlFor={inputId}
                                    >
                                      {label} ({dist.count})
                                    </label>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                {/* 5. Price Range in Million VND (Presets + rc-slider RangeSlider) */}
                {(schema.pricePresets.length > 0 ||
                  schema.priceRangeMillion.max > 0) && (
                  <div className="filter-search-box mb-4">
                    <div className="filtersearch-title">
                      <h3 className="lh-base text-uppercase fw-medium mb-2 text-sm">
                        {t('sidebar.priceRangeHeader')}
                      </h3>
                    </div>
                    {schema.pricePresets.length > 0 && (
                      <div className="d-flex align-items-center justify-content-center mb-3 flex-wrap gap-2">
                        {schema.pricePresets.map((preset) => {
                          const active =
                            (preset.minVnd
                              ? Number(searchParams?.get('minPrice') || 0) ===
                                preset.minVnd
                              : !searchParams?.get('minPrice')) &&
                            (preset.maxVnd &&
                            preset.maxVnd < sliderMax * 1_000_000
                              ? Number(searchParams?.get('maxPrice') || 0) ===
                                preset.maxVnd
                              : !searchParams?.get('maxPrice') &&
                                Boolean(preset.minVnd));
                          return (
                            <div
                              className="form-checks flex-fill"
                              key={preset.id}
                            >
                              <input
                                type="checkbox"
                                className="btn-check"
                                id={`price-${preset.id}`}
                                checked={active}
                                onChange={() =>
                                  handlePricePresetClick(
                                    preset.minVnd,
                                    preset.maxVnd
                                  )
                                }
                              />
                              <label
                                className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                                htmlFor={`price-${preset.id}`}
                              >
                                {preset.label}
                              </label>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {schema.priceRangeMillion.max > 0 && (
                      <div className="row align-items-center justify-content-between">
                        <div className="col-12">
                          <RangeSlider
                            min={sliderMin}
                            max={sliderMax}
                            step={schema.priceRangeMillion.step}
                            value={priceRange}
                            unitSuffix={t('sidebar.priceMillionUnit')}
                            onChange={setPriceRange}
                            onChangeComplete={handlePriceSliderComplete}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* 6. Hardware: RAM Filter */}
                {schema.ramOptionsGb.length > 0 && (
                  <div className="filter-search-box mb-4">
                    <div className="filtersearch-title">
                      <h3 className="lh-base text-uppercase fw-medium mb-2 text-sm">
                        {t('sidebar.ramHeader')}
                      </h3>
                    </div>
                    <div className="d-flex align-items-center justify-content-center flex-wrap gap-2">
                      {schema.ramOptionsGb.map((ram) => {
                        const checked = currentRams.includes(ram);
                        const id = `ram-${ram}gb`;
                        return (
                          <div className="form-checks flex-fill" key={id}>
                            <input
                              type="checkbox"
                              className="btn-check"
                              id={id}
                              checked={checked}
                              onChange={() => toggleMultiNumber('ram', ram)}
                            />
                            <label
                              className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                              htmlFor={id}
                            >
                              {ram}GB
                            </label>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 7. Hardware: Storage (ROM) Filter */}
                {schema.storageOptionsGb.length > 0 && (
                  <div className="filter-search-box mb-4">
                    <div className="filtersearch-title">
                      <h3 className="lh-base text-uppercase fw-medium mb-2 text-sm">
                        {t('sidebar.storageHeader')}
                      </h3>
                    </div>
                    <div className="d-flex align-items-center justify-content-center flex-wrap gap-2">
                      {schema.storageOptionsGb.map((rom) => {
                        const checked = currentStorages.includes(rom);
                        const id = `rom-${rom}gb`;
                        return (
                          <div className="form-checks flex-fill" key={id}>
                            <input
                              type="checkbox"
                              className="btn-check"
                              id={id}
                              checked={checked}
                              onChange={() => toggleMultiNumber('storage', rom)}
                            />
                            <label
                              className="btn btn-sm btn-secondary rounded-1 fw-medium full-width"
                              htmlFor={id}
                            >
                              {formatStorageLabel(rom)}
                            </label>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 8. 10 Field Groups Feature Checkboxes (Display, Battery, Cellular, Connectivity) */}
                {schema.featureCheckboxes.length > 0 && (
                  <div className="filter-search-box mb-4">
                    <div className="filtersearch-title">
                      <h3 className="lh-base text-uppercase fw-medium mb-2 text-sm">
                        {t('sidebar.featuresHeader')}
                      </h3>
                    </div>
                    <div className="row align-items-center justify-content-between gy-2">
                      {schema.featureCheckboxes.map((feat) => {
                        const checked = searchParams?.get(feat.key) === '1';
                        const id = `feat-${feat.key}`;
                        return (
                          <div className="col-6" key={feat.key}>
                            <div
                              className="form-check"
                              title={feat.description}
                            >
                              <input
                                className="form-check-input"
                                type="checkbox"
                                id={id}
                                checked={checked}
                                onChange={() => toggleFeatureCheckbox(feat.key)}
                              />
                              <label className="form-check-label" htmlFor={id}>
                                {feat.label}
                              </label>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 9. Submit / Reset Actions */}
                <div className="form-group filter_button d-grid mb-0 gap-2">
                  <Button
                    type="submit"
                    variant="primary"
                    size="default"
                    className="w-100"
                    disabled={isPending}
                  >
                    {isPending
                      ? t('sidebar.filteringBtn')
                      : t('sidebar.applyFiltersBtn')}
                  </Button>
                  {searchParams && searchParams.toString().length > 0 && (
                    <Button
                      type="button"
                      variant="outline"
                      size="default"
                      onClick={handleResetAll}
                      className="w-100"
                    >
                      {t('sidebar.clearAllFiltersBtn')}
                    </Button>
                  )}
                </div>
              </form>
            </div>
          </div>
        </div>
      </div>
      {drawerOpen && (
        <div
          className="offcanvas-backdrop fade show d-lg-none"
          onClick={closeDrawer}
          aria-hidden="true"
        />
      )}
      <a
        ref={drawerTriggerRef}
        href="#filterSlider"
        role="button"
        aria-controls="filterSlider"
        aria-expanded={drawerOpen}
        className="fixed-bottom z-sticky d-lg-none filterButtons"
        onClick={(e) => {
          e.preventDefault();
          setDrawerOpen(true);
        }}
        // A link opens on Enter only; as a button it opens on Space too.
        onKeyDown={(e) => {
          if (e.key === ' ') {
            e.preventDefault();
            setDrawerOpen(true);
          }
        }}
      >
        <BsFunnel className="me-1" />
        {t('sidebar.filterTitle')}
      </a>
    </>
  );
}
