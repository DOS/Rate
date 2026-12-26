'use client';

import '@/app/style/deal-radar-list.css';
import {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import StoreBadge, { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import { contentLang } from '@/lib/content-lang';
import {
  filterRadarItemsByStore,
  filterRadarSpreadsByStore,
  resolveActiveRadarStore,
  summarizeRadarStores,
} from '@/lib/deal-radar-store-filter';
import { HomeSpriteIcon } from '@/components/home/HomeIcon';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import {
  Sheet,
  SheetBody,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  type SheetSide,
} from '@/components/ui/sheet';
import {
  DEALS_BUDGET_STEP_VND,
  DEALS_MAX_BUDGET_VND,
  DEALS_MIN_BUDGET_VND,
  DEALS_PAGE_SIZE,
  DEFAULT_DEALS_MAX_BUDGET_VND,
  DEFAULT_DEALS_URL_STATE,
  type DealsSortOption,
  type DealsUrlState,
  hasDealsUrlParams,
  normalizeDealsUrlState,
  parseDealsUrlParams,
  sanitizeDealsBudget,
  syncDealsHistory,
} from '@/lib/deals-url';
import type { MasterProduct } from '@repo/shared-data';
import {
  type CanonicalCategorySlug,
  isCategoryVisibleInDirectory,
} from '@/lib/canonical-category-slugs';
import { resolveListingPriceCurrency } from '@/lib/listing-price-currency';
import {
  forEachOwnArrayEntry,
  isPlainRecord,
  readSafeOwnProp,
} from '@/lib/client-guards';
import CompareQuickToggle from '@/components/compare/CompareQuickToggle';
import {
  getRadarSignal,
  type CrossPlatformDealRadarItem,
  type CrossPlatformDealRadarResponse,
  type CrossPlatformPriceSpreadItem,
} from '@/lib/deal-radar-client';
import RadarBadge from '@/components/radar/RadarBadge';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import {
  formatListingPrice,
  formatNumber,
  formatPriceVnd,
  hasListingUnitSuffix,
  formatPlainPercent,
} from '@/lib/locale-format';
import { displayedScore5 } from '@/lib/rating-display';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import ThumbImage from '@/components/elementary/ThumbImage';
import {
  availableDealPersonas,
  countDealsActiveFilters,
  countSeasonalSaleCampaignDeals,
  filterValidRadarDeals,
  filterValidRadarSpreads,
  formatDealPersonaScore,
  formatDealRadarPriceVnd,
  isNonRetailDealEntity,
  localizedDealProductName,
  matchesSeasonalSaleFilter,
  MAX_DEAL_PRODUCTS_SCAN,
  rankProductsForDealFinder,
  resolveClaimedOriginalPriceVnd,
  resolveRadarProductHref,
  safeCategorySlugForProduct,
  sanitizeDealFinderBudgetVnd,
  sanitizeDealFinderCategorySlug,
  sanitizeDealFinderCount,
  sanitizeDealFinderCsvText,
  sanitizeDealFinderCurrency,
  sanitizeDealFinderExpertScore,
  sanitizeDealFinderExportFilename,
  sanitizeDealFinderExternalUrl,
  sanitizeDealFinderMarkdownCell,
  sanitizeDealFinderPath,
  sanitizeDealFinderPercent,
  sanitizeDealFinderScore5,
  sanitizeDealFinderSearchQuery,
  sanitizeDealFinderSlug,
  sanitizeDealRadarPayload,
  sanitizeDealRadarPriceVnd,
  sanitizeRadarDealItem,
  sanitizeRadarSpreadItem,
  type PersonaKey,
  type SafeDealRadarPayload,
  type SeasonalSaleFilterMode,
} from './deals-scoring';
import {
  DEALS_SHOPPING_INTENT_ANCHOR_HREF,
  buildDealsShoppingIntentPresets,
} from './deals-intent-presets';
import styles from './DealFinderWorkspace.module.css';

export {
  availableDealPersonas,
  countDealsActiveFilters,
  filterValidRadarDeals,
  filterValidRadarSpreads,
  formatDealPersonaScore,
  formatDealRadarPriceVnd,
  rankProductsForDealFinder,
  resolveClaimedOriginalPriceVnd,
  sanitizeDealFinderBudgetVnd,
  sanitizeDealFinderCategorySlug,
  sanitizeDealFinderCount,
  sanitizeDealFinderCsvText,
  sanitizeDealFinderCurrency,
  sanitizeDealFinderExpertScore,
  sanitizeDealFinderExportFilename,
  sanitizeDealFinderExternalUrl,
  sanitizeDealFinderMarkdownCell,
  sanitizeDealFinderPath,
  sanitizeDealFinderPercent,
  sanitizeDealFinderScore5,
  sanitizeDealFinderSearchQuery,
  sanitizeDealFinderSlug,
  sanitizeDealRadarPayload,
  sanitizeDealRadarPriceVnd,
  sanitizeRadarDealItem,
  sanitizeRadarSpreadItem,
  type PersonaKey,
  type SafeDealRadarPayload,
};

interface DealFinderWorkspaceProps {
  readonly products: MasterProduct[];
  readonly initialCategory?: CanonicalCategorySlug | 'all';
  readonly dealRadar?: CrossPlatformDealRadarResponse | null;
  readonly initialUrlState?: Partial<DealsUrlState>;
}

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_RE = /\p{Cc}/u;

/**
 * Mirrors ProductImage's URL acceptance so LCP priority skips entries that will
 * render an inline SVG placeholder instead of an `<img>`.
 */
function hasRenderableThumbUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (
    value.length === 0 ||
    value.length > 4_096 ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    CONTROL_CHAR_RE.test(value)
  ) {
    return false;
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 2_048 ||
    /\s/.test(trimmed) ||
    trimmed.includes('\\')
  ) {
    return false;
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return false;
    try {
      const parsed = new URL(trimmed, 'https://rate.invalid');
      return (
        parsed.origin === 'https://rate.invalid' &&
        parsed.username === '' &&
        parsed.password === ''
      );
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

/**
 * Computes the next `/deals` URL filter state when the empty-state reset CTA
 * is clicked: clears only the seasonal campaign filter when non-campaign deals
 * exist, or resets budget and catalog filters back to canonical defaults.
 */
export function resolveDealsResetState(
  current: Partial<DealsUrlState> | null | undefined,
  hasBaseDeals: boolean
): DealsUrlState {
  const safe = normalizeDealsUrlState(current);
  if (
    safe.saleMode !== DEFAULT_DEALS_URL_STATE.saleMode &&
    hasBaseDeals === true
  ) {
    return {
      ...safe,
      saleMode: DEFAULT_DEALS_URL_STATE.saleMode,
      page: DEFAULT_DEALS_URL_STATE.page,
    };
  }
  return {
    ...DEFAULT_DEALS_URL_STATE,
    persona: safe.persona,
  };
}

/**
 * Reports the URL's query string from useSearchParams inside its Suspense
 * boundary so DealFinderWorkspace remains SSR-safe in unit tests and pages.
 */
function FiltersFromUrl({
  onSearchChange,
}: {
  readonly onSearchChange: (searchStr: string) => void;
}) {
  const searchParams = useSearchParams();
  let searchStr = '';
  try {
    searchStr = searchParams ? searchParams.toString() : '';
  } catch {
    searchStr = '';
  }

  useEffect(() => {
    onSearchChange(searchStr);
  }, [searchStr, onSearchChange]);

  return null;
}

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const DEALS_SHEET_DESKTOP_QUERY = '(min-width: 768px)';

function resolveDealsSheetSide(): SheetSide {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return 'bottom';
  }
  try {
    return window.matchMedia(DEALS_SHEET_DESKTOP_QUERY)?.matches
      ? 'right'
      : 'bottom';
  } catch {
    return 'bottom';
  }
}

export default function DealFinderWorkspace({
  products,
  initialCategory = 'all',
  dealRadar = null,
  initialUrlState,
}: DealFinderWorkspaceProps) {
  const t = useTranslations('deals');
  const locale = useLocale();
  const categoryLabelId = useId();
  const personaLabelId = useId();
  const campaignLabelId = useId();
  const intentStripLabelId = useId();
  const shoppingIntentPresets = useMemo(
    () => buildDealsShoppingIntentPresets(locale),
    [locale]
  );
  const resolvedInitialState = normalizeDealsUrlState({
    cat:
      (readSafeOwnProp(initialUrlState, 'cat') as
        CanonicalCategorySlug | 'all' | undefined) ?? initialCategory,
    persona:
      (readSafeOwnProp(initialUrlState, 'persona') as PersonaKey | undefined) ??
      DEFAULT_DEALS_URL_STATE.persona,
    saleMode:
      (readSafeOwnProp(initialUrlState, 'saleMode') as
        SeasonalSaleFilterMode | undefined) ?? DEFAULT_DEALS_URL_STATE.saleMode,
    sort:
      (readSafeOwnProp(initialUrlState, 'sort') as
        DealsSortOption | undefined) ?? DEFAULT_DEALS_URL_STATE.sort,
    budget:
      (readSafeOwnProp(initialUrlState, 'budget') as number | undefined) ??
      DEFAULT_DEALS_MAX_BUDGET_VND,
    q:
      (readSafeOwnProp(initialUrlState, 'q') as string | undefined) ??
      DEFAULT_DEALS_URL_STATE.q,
    page:
      (readSafeOwnProp(initialUrlState, 'page') as number | undefined) ??
      DEFAULT_DEALS_URL_STATE.page,
  });
  const [categoryFilter, setCategoryFilter] = useState<
    CanonicalCategorySlug | 'all'
  >(resolvedInitialState.cat);
  const [chosenPersona, setPersona] = useState<PersonaKey>(
    resolvedInitialState.persona
  );
  const [campaignFilter, setCampaignFilter] = useState<SeasonalSaleFilterMode>(
    resolvedInitialState.saleMode
  );
  const [sortBy, setSortBy] = useState<DealsSortOption>(
    resolvedInitialState.sort
  );
  const [maxBudgetVnd, setMaxBudgetVnd] = useState<number>(
    resolvedInitialState.budget
  );
  const [searchQuery, setSearchQuery] = useState<string>(
    resolvedInitialState.q
  );
  const [page, setPage] = useState<number>(resolvedInitialState.page);
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const [filterSheetSide, setFilterSheetSide] = useState<SheetSide>('bottom');
  const [draftCategory, setDraftCategory] = useState<
    CanonicalCategorySlug | 'all'
  >(resolvedInitialState.cat);
  const [draftPersona, setDraftPersona] = useState<PersonaKey>(
    resolvedInitialState.persona
  );
  const [draftCampaign, setDraftCampaign] = useState<SeasonalSaleFilterMode>(
    resolvedInitialState.saleMode
  );
  const [draftMaxBudget, setDraftMaxBudget] = useState<number>(
    resolvedInitialState.budget
  );
  const [draftSort, setDraftSort] = useState<DealsSortOption>(
    resolvedInitialState.sort
  );
  const [categoriesExpanded, setCategoriesExpanded] = useState<boolean>(false);
  const [copiedMarkdown, setCopiedMarkdown] = useState<boolean>(false);
  const [copiedRadarMd, setCopiedRadarMd] = useState<boolean>(false);
  const [selectedRadarStore, setSelectedRadarStore] = useState<string>('all');
  const mountedRef = useRef<boolean>(true);
  const copiedMarkdownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const copiedRadarMdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedMarkdownTimerRef.current !== null) {
        clearTimeout(copiedMarkdownTimerRef.current);
        copiedMarkdownTimerRef.current = null;
      }
      if (copiedRadarMdTimerRef.current !== null) {
        clearTimeout(copiedRadarMdTimerRef.current);
        copiedRadarMdTimerRef.current = null;
      }
    };
  }, []);

  const safeDealRadar = useMemo(
    () => sanitizeDealRadarPayload(dealRadar),
    [dealRadar]
  );
  const radarIndex = useDealRadarIndex(dealRadar);
  // A persona whose criterion no product here has a score for is not
  // offered, and the ranking falls back to the default (DOS/Rate#1556).
  const availablePersonas = useMemo(
    () => availableDealPersonas(products, categoryFilter),
    [products, categoryFilter]
  );
  const persona: PersonaKey = availablePersonas.includes(chosenPersona)
    ? chosenPersona
    : 'default';

  const urlState = useMemo<DealsUrlState>(
    () => ({
      cat: categoryFilter,
      persona: chosenPersona,
      saleMode: campaignFilter,
      sort: sortBy,
      budget: maxBudgetVnd,
      q: searchQuery,
      page,
    }),
    [
      categoryFilter,
      chosenPersona,
      campaignFilter,
      sortBy,
      maxBudgetVnd,
      searchQuery,
      page,
    ]
  );
  const urlStateKey = JSON.stringify(normalizeDealsUrlState(urlState));
  const latestUrlStateKeyRef = useRef(urlStateKey);
  const hasAppliedInitialUrlRef = useRef(false);
  const lastWrittenSearchRef = useRef<string | null>(null);
  const pendingUrlApplyKeyRef = useRef<string | null>(null);

  useEffect(() => {
    latestUrlStateKeyRef.current = urlStateKey;
  }, [urlStateKey]);

  const applyUrlState = useCallback((next: DealsUrlState) => {
    setCategoryFilter(next.cat);
    setPersona(next.persona);
    setCampaignFilter(next.saleMode);
    setSortBy(next.sort);
    setMaxBudgetVnd(next.budget);
    setSearchQuery(next.q);
    setPage(next.page);
    // Keep open filter sheet draft state reconciled with externally accepted URL changes (DOS/Rate#4245).
    setDraftCategory(next.cat);
    setDraftPersona(next.persona);
    setDraftCampaign(next.saleMode);
    setDraftMaxBudget(next.budget);
    setDraftSort(next.sort);
  }, []);

  const handleUrlSearchChange = useCallback(
    (searchStr: string) => {
      if (typeof window !== 'undefined') {
        try {
          const windowSearch = window.location.search;
          const windowSearchNormalized = new URLSearchParams(
            windowSearch
          ).toString();
          if (searchStr !== windowSearchNormalized) {
            return;
          }
          if (
            lastWrittenSearchRef.current !== null &&
            windowSearch === lastWrittenSearchRef.current
          ) {
            return;
          }
          lastWrittenSearchRef.current = null;
        } catch {
          return;
        }
      }

      const isInitial = !hasAppliedInitialUrlRef.current;
      hasAppliedInitialUrlRef.current = true;

      if (isInitial && !hasDealsUrlParams(searchStr)) {
        return;
      }

      const parsed = parseDealsUrlParams(searchStr);
      const parsedKey = JSON.stringify(parsed);
      if (parsedKey !== latestUrlStateKeyRef.current) {
        pendingUrlApplyKeyRef.current = parsedKey;
        applyUrlState(parsed);
      }
    },
    [applyUrlState]
  );

  useEffect(() => {
    if (typeof window === 'undefined' || !hasAppliedInitialUrlRef.current) {
      return;
    }
    if (pendingUrlApplyKeyRef.current !== null) {
      if (urlStateKey !== pendingUrlApplyKeyRef.current) {
        return;
      }
      pendingUrlApplyKeyRef.current = null;
    }
    try {
      if (syncDealsHistory(window.location, window.history, urlState)) {
        lastWrittenSearchRef.current = window.location.search;
      }
    } catch {
      // Ignore history/location errors in restricted environments
    }
  }, [urlStateKey, urlState]);

  const filterKey = `${categoryFilter}|${persona}|${campaignFilter}|${sortBy}|${maxBudgetVnd}|${searchQuery}`;
  const visibleCount = page * DEALS_PAGE_SIZE;

  const handleCategoryChange = (slug: CanonicalCategorySlug | 'all') => {
    pendingUrlApplyKeyRef.current = null;
    setCategoryFilter(slug);
    setPage(1);
  };

  const handlePersonaChange = (nextPersona: PersonaKey) => {
    pendingUrlApplyKeyRef.current = null;
    setPersona(nextPersona);
    setPage(1);
  };

  const handleCampaignChange = (mode: SeasonalSaleFilterMode) => {
    pendingUrlApplyKeyRef.current = null;
    setCampaignFilter(mode);
    setPage(1);
  };

  const handleBudgetChange = (nextBudget: number) => {
    pendingUrlApplyKeyRef.current = null;
    setMaxBudgetVnd(sanitizeDealsBudget(nextBudget));
    setPage(1);
  };

  const handleSearchChange = (nextQuery: string) => {
    pendingUrlApplyKeyRef.current = null;
    setSearchQuery(nextQuery);
    setPage(1);
  };

  const handleSortChange = (nextSort: DealsSortOption) => {
    pendingUrlApplyKeyRef.current = null;
    setSortBy(nextSort);
    setPage(1);
  };

  // After "show more", focus the first new card's link so keyboard and
  // screen-reader users land on the new results (the button may be gone).
  const focusCardIndex = useRef<number | null>(null);
  useEffect(() => {
    const index = focusCardIndex.current;
    if (index === null) return;
    focusCardIndex.current = null;
    try {
      document
        .querySelectorAll<HTMLElement>('#rate-ranked-deals > div')
        [index]?.querySelector<HTMLElement>('a[href]')
        ?.focus();
    } catch {
      // Ignore DOM focus errors
    }
  }, [visibleCount, filterKey]);

  const categoryOptions = useMemo<
    Array<{
      slug: CanonicalCategorySlug | 'all';
      label: string;
    }>
  >(
    () => [
      { slug: 'all', label: t('catAll') },
      { slug: 'smartphones', label: t('catSmartphones') },
      { slug: 'tablets', label: t('catTablets') },
      { slug: 'laptops', label: t('catLaptops') },
      { slug: 'smartwatches', label: t('catSmartwatches') },
      { slug: 'earbuds', label: t('catEarbuds') },
      { slug: 'tvs', label: t('catTvs') },
      { slug: 'air-conditioners', label: t('catAirConditioners') },
      { slug: 'refrigerators', label: t('catRefrigerators') },
      { slug: 'washing-machines', label: t('catWashingMachines') },
      { slug: 'air-purifiers', label: t('catAirPurifiers') },
      { slug: 'bank-savings', label: t('catBankSavings') },
      { slug: 'internet-telecom', label: t('catInternetTelecom') },
      { slug: 'credit-cards', label: t('catCreditCards') },
      { slug: 'supplements', label: t('catSupplements') },
      { slug: 'cosmetics', label: t('catCosmetics') },
      { slug: 'mother-baby', label: t('catMotherBaby') },
      { slug: 'monitors', label: t('catMonitors') },
      { slug: 'cameras', label: t('catCameras') },
      { slug: 'vps-hosting', label: t('catVpsHosting') },
    ],
    [t]
  );

  const categoryProductCounts = useMemo(() => {
    const counts = new Map<string, number>();
    forEachOwnArrayEntry(products, MAX_DEAL_PRODUCTS_SCAN, (entry) => {
      if (!isPlainRecord(entry)) return;
      const slug = safeCategorySlugForProduct(entry);
      if (!slug) return;
      if (isNonRetailDealEntity(slug, readSafeOwnProp(entry, 'entity_type'))) {
        return;
      }
      counts.set(slug, (counts.get(slug) ?? 0) + 1);
    });
    return counts;
  }, [products]);

  const visibleCategoryOptions = useMemo(
    () =>
      categoryOptions.filter(
        (opt) =>
          opt.slug === 'all' ||
          isCategoryVisibleInDirectory(
            opt.slug,
            categoryProductCounts.get(opt.slug) ?? 0,
            categoryFilter
          )
      ),
    [categoryOptions, categoryProductCounts, categoryFilter]
  );

  const INITIAL_VISIBLE_CATEGORIES = 8;
  const displayedCategoryOptions = useMemo(() => {
    if (
      categoriesExpanded ||
      visibleCategoryOptions.length <= INITIAL_VISIBLE_CATEGORIES
    ) {
      return visibleCategoryOptions;
    }
    const base = visibleCategoryOptions.slice(0, INITIAL_VISIBLE_CATEGORIES);
    if (
      categoryFilter !== 'all' &&
      !base.some((opt) => opt.slug === categoryFilter)
    ) {
      const activeOpt = visibleCategoryOptions.find(
        (opt) => opt.slug === categoryFilter
      );
      if (activeOpt) {
        return [...base, activeOpt];
      }
    }
    return base;
  }, [categoriesExpanded, visibleCategoryOptions, categoryFilter]);
  const hiddenCategoryCount = Math.max(
    0,
    visibleCategoryOptions.length - displayedCategoryOptions.length
  );

  const personaOptions: Array<{
    key: PersonaKey;
    label: string;
  }> = [
    { key: 'value_hunter', label: t('personaValueHunter') },
    { key: 'default', label: t('personaDefault') },
    { key: 'photography', label: t('personaPhotography') },
    { key: 'gaming', label: t('personaGaming') },
    { key: 'endurance', label: t('personaEndurance') },
  ];

  const selectedCategoryLabel =
    categoryOptions.find((opt) => opt.slug === categoryFilter)?.label ??
    categoryFilter;
  const selectedPersonaLabel =
    personaOptions.find((opt) => opt.key === persona)?.label ?? persona;

  const categoryGenuineDeals = useMemo<CrossPlatformDealRadarItem[]>(
    () => filterValidRadarDeals(safeDealRadar?.genuineDeals, categoryFilter),
    [safeDealRadar, categoryFilter]
  );

  const categoryFakeSaleTraps = useMemo<CrossPlatformDealRadarItem[]>(
    () => filterValidRadarDeals(safeDealRadar?.fakeSaleTraps, categoryFilter),
    [safeDealRadar, categoryFilter]
  );

  const categoryPriceSpreadLeaders = useMemo<CrossPlatformPriceSpreadItem[]>(
    () =>
      filterValidRadarSpreads(
        safeDealRadar?.priceSpreadLeaders,
        categoryFilter
      ),
    [safeDealRadar, categoryFilter]
  );

  const visibleCategoryGenuineDeals = useMemo<CrossPlatformDealRadarItem[]>(
    () =>
      campaignFilter === 'inflated_presale_warnings'
        ? []
        : categoryGenuineDeals,
    [campaignFilter, categoryGenuineDeals]
  );

  const visibleCategoryFakeSaleTraps = useMemo<CrossPlatformDealRadarItem[]>(
    () =>
      campaignFilter === 'genuine_sale_drops' ? [] : categoryFakeSaleTraps,
    [campaignFilter, categoryFakeSaleTraps]
  );

  const radarStoreOptions = useMemo(
    () =>
      summarizeRadarStores(
        visibleCategoryGenuineDeals,
        visibleCategoryFakeSaleTraps,
        categoryPriceSpreadLeaders
      ),
    [
      visibleCategoryGenuineDeals,
      visibleCategoryFakeSaleTraps,
      categoryPriceSpreadLeaders,
    ]
  );

  const activeRadarStore = useMemo(
    () => resolveActiveRadarStore(selectedRadarStore, radarStoreOptions),
    [selectedRadarStore, radarStoreOptions]
  );

  const filteredGenuineDeals = useMemo<CrossPlatformDealRadarItem[]>(
    () => filterRadarItemsByStore(categoryGenuineDeals, activeRadarStore),
    [categoryGenuineDeals, activeRadarStore]
  );

  const filteredFakeSaleTraps = useMemo<CrossPlatformDealRadarItem[]>(
    () => filterRadarItemsByStore(categoryFakeSaleTraps, activeRadarStore),
    [categoryFakeSaleTraps, activeRadarStore]
  );

  const filteredPriceSpreadLeaders = useMemo<CrossPlatformPriceSpreadItem[]>(
    () =>
      filterRadarSpreadsByStore(categoryPriceSpreadLeaders, activeRadarStore),
    [categoryPriceSpreadLeaders, activeRadarStore]
  );

  const preloadDealsExport = () => {
    void import('./deals-export').catch(() => {});
  };

  const handleCopyRadarMarkdown = async () => {
    if (typeof window === 'undefined' || !safeDealRadar) return;
    try {
      const { buildDealRadarMarkdown, copyDealFinderTextWithClipboard } =
        await import('./deals-export');
      if (!mountedRef.current) return;
      const md = buildDealRadarMarkdown({
        t,
        locale,
        categoryLabel: selectedCategoryLabel,
        totalClustersAnalyzed: safeDealRadar.totalClustersAnalyzed,
        totalOffersAnalyzed: safeDealRadar.totalOffersAnalyzed,
        genuineDeals: filteredGenuineDeals,
        fakeSaleTraps: filteredFakeSaleTraps,
        priceSpreadLeaders: filteredPriceSpreadLeaders,
      });
      const ok = await copyDealFinderTextWithClipboard(md);
      if (!ok || !mountedRef.current) return;
      if (copiedRadarMdTimerRef.current !== null) {
        clearTimeout(copiedRadarMdTimerRef.current);
        copiedRadarMdTimerRef.current = null;
      }
      setCopiedRadarMd(true);
      copiedRadarMdTimerRef.current = setTimeout(() => {
        copiedRadarMdTimerRef.current = null;
        if (mountedRef.current) {
          setCopiedRadarMd(false);
        }
      }, 2200);
    } catch {
      // Ignore transient chunk load or clipboard errors.
    }
  };

  const handleDownloadRadarCsv = async () => {
    if (typeof window === 'undefined' || !safeDealRadar) return;
    try {
      const { downloadDealRadarCsv } = await import('./deals-export');
      if (!mountedRef.current) return;
      downloadDealRadarCsv({
        categoryFilter,
        activeRadarStore,
        genuineDeals: filteredGenuineDeals,
        fakeSaleTraps: filteredFakeSaleTraps,
        priceSpreadLeaders: filteredPriceSpreadLeaders,
        locale,
      });
    } catch {
      // Ignore transient chunk load errors.
    }
  };

  const handleDownloadRadarJson = async () => {
    if (typeof window === 'undefined' || !safeDealRadar) return;
    try {
      const { downloadDealRadarJson } = await import('./deals-export');
      if (!mountedRef.current) return;
      downloadDealRadarJson({
        categoryFilter,
        activeRadarStore,
        totalClustersAnalyzed: safeDealRadar.totalClustersAnalyzed,
        totalOffersAnalyzed: safeDealRadar.totalOffersAnalyzed,
        genuineDeals: filteredGenuineDeals,
        fakeSaleTraps: filteredFakeSaleTraps,
        priceSpreadLeaders: filteredPriceSpreadLeaders,
      });
    } catch {
      // Ignore transient chunk load errors.
    }
  };

  const baseRankedDeals = useMemo(
    () =>
      rankProductsForDealFinder(products, {
        categoryFilter,
        persona,
        maxBudgetVnd,
        searchQuery,
      }),
    [products, categoryFilter, persona, maxBudgetVnd, searchQuery]
  );

  const seasonalCampaignCounts = useMemo(
    () =>
      countSeasonalSaleCampaignDeals(baseRankedDeals, (slug) =>
        getRadarSignal(radarIndex, slug)
      ),
    [baseRankedDeals, radarIndex]
  );

  const rankedDeals = useMemo(() => {
    const filtered =
      campaignFilter === 'all'
        ? baseRankedDeals
        : baseRankedDeals.filter((d) =>
            matchesSeasonalSaleFilter(
              getRadarSignal(radarIndex, d.slug),
              campaignFilter
            )
          );
    const ordered =
      sortBy === 'best_value'
        ? filtered
        : [...filtered].sort((a, b) => {
            if (sortBy === 'price_asc') {
              return a.minPrice !== b.minPrice
                ? a.minPrice - b.minPrice
                : b.personaScore5 - a.personaScore5;
            }
            if (sortBy === 'price_desc') {
              return b.minPrice !== a.minPrice
                ? b.minPrice - a.minPrice
                : b.personaScore5 - a.personaScore5;
            }
            if (sortBy === 'spread_desc') {
              return b.spreadSavingsVnd !== a.spreadSavingsVnd
                ? b.spreadSavingsVnd - a.spreadSavingsVnd
                : b.personaScore5 - a.personaScore5;
            }
            if (sortBy === 'rating_desc') {
              const rA = displayedScore5(a.userScore5);
              const rB = displayedScore5(b.userScore5);
              if (rB !== rA) return rB - rA;
              if (b.combinedScore5 !== a.combinedScore5) {
                return b.combinedScore5 - a.combinedScore5;
              }
              return a.minPrice - b.minPrice;
            }
            return 0;
          });
    if (campaignFilter === 'all' && sortBy === 'best_value') {
      return ordered;
    }
    return ordered.map((d, idx) => ({
      ...d,
      rank: idx + 1,
    }));
  }, [baseRankedDeals, campaignFilter, radarIndex, sortBy]);

  const handleCopyDealsMarkdown = async () => {
    if (typeof window === 'undefined' || rankedDeals.length === 0) return;
    let currentHref = '';
    try {
      currentHref = window.location.href;
    } catch {
      currentHref = '';
    }
    try {
      const { buildDealsMarkdown, copyDealFinderTextWithClipboard } =
        await import('./deals-export');
      if (!mountedRef.current) return;
      const md = buildDealsMarkdown({
        t,
        locale,
        persona,
        personaLabel: selectedPersonaLabel,
        maxBudgetVnd,
        url: currentHref,
        rankedDeals,
        radarIndex,
      });
      const ok = await copyDealFinderTextWithClipboard(md);
      if (!ok || !mountedRef.current) return;
      if (copiedMarkdownTimerRef.current !== null) {
        clearTimeout(copiedMarkdownTimerRef.current);
        copiedMarkdownTimerRef.current = null;
      }
      setCopiedMarkdown(true);
      copiedMarkdownTimerRef.current = setTimeout(() => {
        copiedMarkdownTimerRef.current = null;
        if (mountedRef.current) {
          setCopiedMarkdown(false);
        }
      }, 2200);
    } catch {
      // Ignore transient chunk load or clipboard errors.
    }
  };

  const handleDownloadDealsCsv = async () => {
    if (typeof window === 'undefined' || rankedDeals.length === 0) return;
    let currentOrigin = '';
    try {
      currentOrigin = window.location.origin;
    } catch {
      currentOrigin = '';
    }
    try {
      const { downloadRankedDealsCsv } = await import('./deals-export');
      if (!mountedRef.current) return;
      downloadRankedDealsCsv({
        categoryFilter,
        persona,
        origin: currentOrigin,
        rankedDeals,
        radarIndex,
      });
    } catch {
      // Ignore transient chunk load errors.
    }
  };

  const handleDownloadDealsJson = async () => {
    if (typeof window === 'undefined' || rankedDeals.length === 0) return;
    try {
      const { downloadRankedDealsJson } = await import('./deals-export');
      if (!mountedRef.current) return;
      downloadRankedDealsJson({
        categoryFilter,
        persona,
        maxBudgetVnd,
        rankedDeals,
        radarIndex,
      });
    } catch {
      // Ignore transient chunk load errors.
    }
  };

  const hasRadarCard = Boolean(
    safeDealRadar &&
    (categoryGenuineDeals.length > 0 ||
      categoryFakeSaleTraps.length > 0 ||
      categoryPriceSpreadLeaders.length > 0)
  );
  const visibleGenuineDeals = filteredGenuineDeals.slice(0, 6);
  const visibleFakeSaleTraps = filteredFakeSaleTraps.slice(0, 6);
  const visibleSpreadLeaders = filteredPriceSpreadLeaders.slice(0, 6);
  const visibleRankedDeals = rankedDeals.slice(0, visibleCount);

  const primaryGenuineIndex =
    hasRadarCard && campaignFilter !== 'inflated_presale_warnings'
      ? visibleGenuineDeals.findIndex((g) => hasRenderableThumbUrl(g.imageUrl))
      : -1;
  const primaryTrapIndex =
    hasRadarCard &&
    campaignFilter !== 'genuine_sale_drops' &&
    primaryGenuineIndex === -1
      ? visibleFakeSaleTraps.findIndex((trap) =>
          hasRenderableThumbUrl(trap.imageUrl)
        )
      : -1;
  const primarySpreadIndex =
    hasRadarCard && primaryGenuineIndex === -1 && primaryTrapIndex === -1
      ? visibleSpreadLeaders.findIndex((s) => hasRenderableThumbUrl(s.imageUrl))
      : -1;
  const primaryRankedIndex =
    primaryGenuineIndex === -1 &&
    primaryTrapIndex === -1 &&
    primarySpreadIndex === -1
      ? visibleRankedDeals.findIndex((deal) =>
          hasRenderableThumbUrl(deal.thumbnail)
        )
      : -1;

  // Deals Filter Sheet (DOS/Rate#4233): native <dialog> bottom sheet on mobile,
  // right drawer on tablet/desktop, with sticky header, active filter count
  // badge, live draft match preview, and thumb-zone Apply/Reset footer.
  const activeFilterCount = countDealsActiveFilters({
    categoryFilter,
    persona,
    availablePersonas,
    campaignFilter,
    maxBudgetVnd,
    sortBy,
  });
  const filterSheetTriggerRef = useRef<HTMLButtonElement | null>(null);
  const filterSheetApplyBtnRef = useRef<HTMLButtonElement | null>(null);
  const filterSheetFocusRafRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (filterSheetFocusRafRef.current !== null) {
        try {
          window.cancelAnimationFrame(filterSheetFocusRafRef.current);
        } catch {
          // Ignore cancelAnimationFrame errors on unmount.
        }
        filterSheetFocusRafRef.current = null;
      }
    };
  }, []);

  const openFilterSheet = useCallback(() => {
    setDraftCategory(categoryFilter);
    setDraftPersona(chosenPersona);
    setDraftCampaign(campaignFilter);
    setDraftMaxBudget(maxBudgetVnd);
    setDraftSort(sortBy);
    setFilterSheetSide(resolveDealsSheetSide());
    setFilterSheetOpen(true);
  }, [categoryFilter, chosenPersona, campaignFilter, maxBudgetVnd, sortBy]);

  const closeFilterSheet = useCallback(() => {
    setFilterSheetOpen(false);
    try {
      if (filterSheetFocusRafRef.current !== null) {
        window.cancelAnimationFrame(filterSheetFocusRafRef.current);
      }
      filterSheetFocusRafRef.current = window.requestAnimationFrame(() => {
        filterSheetFocusRafRef.current = null;
        try {
          filterSheetTriggerRef.current?.focus();
        } catch {
          // Ignore focus errors if trigger is detached.
        }
      });
    } catch {
      // Ignore if requestAnimationFrame is unavailable.
    }
  }, []);

  const handleFilterSheetOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        openFilterSheet();
      } else {
        closeFilterSheet();
      }
    },
    [openFilterSheet, closeFilterSheet]
  );

  useIsomorphicLayoutEffect(() => {
    if (!filterSheetOpen || typeof document === 'undefined') return;
    let attachedDialog: HTMLDialogElement | null = null;
    const handleEarlyClose = () => {
      closeFilterSheet();
    };
    try {
      const dialog = document.getElementById('dealsFilterSheet');
      if (
        dialog &&
        dialog.isConnected &&
        typeof HTMLDialogElement !== 'undefined' &&
        dialog instanceof HTMLDialogElement
      ) {
        attachedDialog = dialog;
        dialog.addEventListener('close', handleEarlyClose);
        if (!dialog.open && typeof dialog.showModal === 'function') {
          if (
            filterSheetTriggerRef.current &&
            (!document.activeElement ||
              document.activeElement === document.body)
          ) {
            try {
              filterSheetTriggerRef.current.focus({ preventScroll: true });
            } catch {
              // Ignore focus errors if trigger is not focusable.
            }
          }
          dialog.showModal();
        }
      }
    } catch {
      // Fall through to Sheet's useNativeModalDialog effect if showModal fails.
    }
    return () => {
      try {
        attachedDialog?.removeEventListener('close', handleEarlyClose);
      } catch {
        // Ignore listener cleanup errors if dialog is detached.
      }
    };
  }, [filterSheetOpen, closeFilterSheet]);

  useEffect(() => {
    if (!filterSheetOpen || typeof window === 'undefined') return;
    let mql: MediaQueryList | null = null;
    try {
      mql = window.matchMedia(DEALS_SHEET_DESKTOP_QUERY);
    } catch {
      mql = null;
    }
    if (!mql) return;
    const syncSide = () => {
      setFilterSheetSide(mql?.matches ? 'right' : 'bottom');
    };
    syncSide();
    try {
      mql.addEventListener('change', syncSide);
    } catch {
      // Ignore listener registration errors.
    }
    return () => {
      try {
        mql?.removeEventListener('change', syncSide);
      } catch {
        // Ignore listener cleanup errors.
      }
    };
  }, [filterSheetOpen]);

  const draftAvailablePersonas = useMemo(
    () =>
      filterSheetOpen
        ? availableDealPersonas(products, draftCategory)
        : availablePersonas,
    [filterSheetOpen, products, draftCategory, availablePersonas]
  );
  const effectiveDraftPersona: PersonaKey = draftAvailablePersonas.includes(
    draftPersona
  )
    ? draftPersona
    : 'default';
  const draftActiveFilterCount = filterSheetOpen
    ? countDealsActiveFilters({
        categoryFilter: draftCategory,
        persona: effectiveDraftPersona,
        availablePersonas: draftAvailablePersonas,
        campaignFilter: draftCampaign,
        maxBudgetVnd: draftMaxBudget,
        sortBy: draftSort,
      })
    : activeFilterCount;

  const draftBaseRankedDeals = useMemo(() => {
    if (!filterSheetOpen) return baseRankedDeals;
    return rankProductsForDealFinder(products, {
      categoryFilter: draftCategory,
      persona: effectiveDraftPersona,
      maxBudgetVnd: draftMaxBudget,
      searchQuery,
    });
  }, [
    filterSheetOpen,
    baseRankedDeals,
    products,
    draftCategory,
    effectiveDraftPersona,
    draftMaxBudget,
    searchQuery,
  ]);

  const draftSeasonalCampaignCounts = useMemo(() => {
    if (!filterSheetOpen) return seasonalCampaignCounts;
    return countSeasonalSaleCampaignDeals(draftBaseRankedDeals, (slug) =>
      getRadarSignal(radarIndex, slug)
    );
  }, [
    filterSheetOpen,
    seasonalCampaignCounts,
    draftBaseRankedDeals,
    radarIndex,
  ]);

  const draftMatchCount = useMemo(() => {
    if (!filterSheetOpen) return rankedDeals.length;
    if (draftCampaign === 'all') return draftBaseRankedDeals.length;
    return draftBaseRankedDeals.filter((d) =>
      matchesSeasonalSaleFilter(
        getRadarSignal(radarIndex, d.slug),
        draftCampaign
      )
    ).length;
  }, [
    filterSheetOpen,
    rankedDeals.length,
    draftBaseRankedDeals,
    draftCampaign,
    radarIndex,
  ]);

  const handleResetFilterSheet = () => {
    setDraftCategory(DEFAULT_DEALS_URL_STATE.cat);
    setDraftPersona(DEFAULT_DEALS_URL_STATE.persona);
    setDraftCampaign(DEFAULT_DEALS_URL_STATE.saleMode);
    setDraftMaxBudget(DEFAULT_DEALS_MAX_BUDGET_VND);
    setDraftSort(DEFAULT_DEALS_URL_STATE.sort);
    try {
      filterSheetApplyBtnRef.current?.focus();
    } catch {
      // Ignore focus errors if button is detached.
    }
  };

  const handleApplyFilterSheet = () => {
    pendingUrlApplyKeyRef.current = null;
    setCategoryFilter(draftCategory);
    // Preserve the saved draftPersona (render-time fallback handles preview/live ranking; DOS/Rate#4245).
    setPersona(draftPersona);
    setCampaignFilter(draftCampaign);
    setMaxBudgetVnd(draftMaxBudget);
    setSortBy(draftSort);
    setPage(1);
    closeFilterSheet();
  };

  return (
    <div>
      <Suspense fallback={null}>
        <FiltersFromUrl onSearchChange={handleUrlSearchChange} />
      </Suspense>
      {/* Filter & Export Control Card */}
      <Card className="rate-card mb-[20px] p-[16px] md:p-[20px]">
        {/* Row 1: Search + Sort + Result Count + Collapsed Export Menu */}
        <div className="mb-[16px] flex flex-wrap items-center gap-[10px] border-b-[1px] border-solid border-border-subtle pb-[16px]">
          <div className="min-w-[220px] flex-1">
            <Input
              type="search"
              value={searchQuery}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder={t('searchPlaceholder')}
              // Named even after the placeholder is gone (DOS/Rate#1077).
              aria-label={t('searchPlaceholder')}
              className="min-h-[44px] border-[var(--rate-input-border)] bg-surface text-[14px] text-fg-primary placeholder:text-fg-muted! sm:min-h-10"
            />
          </div>
          <div className="flex flex-wrap items-center gap-[8px]">
            <select
              value={sortBy}
              onChange={(e) =>
                handleSortChange(e.target.value as DealsSortOption)
              }
              aria-label={t('sortLabel')}
              className="min-h-[44px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface px-[10px] text-[13px] font-medium text-fg-primary sm:min-h-9"
            >
              <option value="best_value">{t('sortBestValue')}</option>
              <option value="price_asc">{t('sortPriceAsc')}</option>
              <option value="price_desc">{t('sortPriceDesc')}</option>
              <option value="spread_desc">{t('sortSpreadDesc')}</option>
              <option value="rating_desc">{t('sortRatingDesc')}</option>
            </select>
            <strong className="text-[13px] font-semibold text-fg-secondary">
              {t('showingCount', {
                visible: Math.min(visibleCount, rankedDeals.length),
                count: rankedDeals.length,
              })}
            </strong>
            <Button
              ref={filterSheetTriggerRef}
              type="button"
              variant="outline"
              size="sm"
              data-testid="deals-filter-sheet-trigger"
              aria-haspopup="dialog"
              aria-expanded={filterSheetOpen}
              aria-controls={filterSheetOpen ? 'dealsFilterSheet' : undefined}
              className="min-h-[44px] whitespace-nowrap sm:min-h-9"
              onClick={openFilterSheet}
            >
              <svg
                stroke="currentColor"
                fill="currentColor"
                strokeWidth="0"
                viewBox="0 0 16 16"
                width="1em"
                height="1em"
                className="shrink-0"
                aria-hidden="true"
              >
                <path d="M1.5 1.5A.5.5 0 0 1 2 1h12a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-.128.334L10 8.692V13.5a.5.5 0 0 1-.342.474l-3 1A.5.5 0 0 1 6 14.5V8.692L1.628 3.834A.5.5 0 0 1 1.5 3.5zm1 .5v1.308l4.372 4.858A.5.5 0 0 1 7 8.5v5.306l2-.666V8.5a.5.5 0 0 1 .128-.334L13.5 3.308V2z" />
              </svg>
              <span>{t('filterSheetOpenBtn')}</span>
              {activeFilterCount > 0 && (
                <span
                  data-testid="deals-filter-active-count"
                  className="rate-tabular inline-flex min-w-[20px] items-center justify-center rounded-[999px] bg-brand px-[6px] py-[1px] text-[12px] leading-[1.3] font-bold text-brand-fg"
                >
                  {activeFilterCount}
                </span>
              )}
            </Button>
            <DropdownMenu data-testid="deals-export-menu">
              <DropdownMenuTrigger
                onPointerEnter={preloadDealsExport}
                onFocus={preloadDealsExport}
                onClick={preloadDealsExport}
              >
                {t('exportMenuLabel')}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[210px]">
                <DropdownMenuItem
                  variant="primary"
                  disabled={rankedDeals.length === 0}
                  onSelect={handleCopyDealsMarkdown}
                  data-testid="deals-copy-md-btn"
                >
                  {copiedMarkdown ? t('copiedMdBtn') : t('copyMdBtn')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={rankedDeals.length === 0}
                  onSelect={handleDownloadDealsCsv}
                  data-testid="deals-export-csv-btn"
                >
                  {t('exportCsvBtn', { count: rankedDeals.length })}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={rankedDeals.length === 0}
                  onSelect={handleDownloadDealsJson}
                  data-testid="deals-export-json-btn"
                >
                  {t('exportJsonBtn', { count: rankedDeals.length })}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* Category Pills: clean wrapped collapsible bar without scrollbar (DOS/Rate#1069, DOS/Rate#3433) */}
        <div className="mb-[16px]">
          <span
            id={categoryLabelId}
            className="mb-[8px] block text-[13px] font-semibold text-fg-secondary"
          >
            {t('categoryLabel')}
          </span>
          <div
            className="flex flex-wrap items-center gap-[8px]"
            role="group"
            aria-labelledby={categoryLabelId}
            data-testid="deals-category-group"
          >
            {displayedCategoryOptions.map((opt) => (
              <Button
                key={opt.slug}
                type="button"
                variant={categoryFilter === opt.slug ? 'primary' : 'outline'}
                size="sm"
                className="min-h-[44px] whitespace-nowrap sm:min-h-9"
                aria-pressed={categoryFilter === opt.slug}
                onClick={() => handleCategoryChange(opt.slug)}
              >
                {opt.label}
              </Button>
            ))}
            {(hiddenCategoryCount > 0 || categoriesExpanded) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-[44px] whitespace-nowrap text-fg-secondary sm:min-h-9"
                data-testid="deals-categories-toggle"
                onClick={() => setCategoriesExpanded((prev) => !prev)}
              >
                {categoriesExpanded
                  ? t('categoriesShowLess')
                  : t('categoriesShowMore', { count: hiddenCategoryCount })}
              </Button>
            )}
          </div>
        </div>

        {/* Persona Pills: only with a choice to make */}
        {availablePersonas.length > 1 && (
          <div
            id="rate-deal-personas"
            className="mb-[16px] flex flex-wrap items-center gap-[8px]"
            role="group"
            aria-labelledby={personaLabelId}
          >
            <span
              id={personaLabelId}
              className="mr-[4px] text-[13px] font-semibold text-fg-secondary"
            >
              {t('personaLabel')}
            </span>
            {personaOptions
              .filter((p) => availablePersonas.includes(p.key))
              .map((p) => (
                <Button
                  key={p.key}
                  type="button"
                  variant={persona === p.key ? 'primary' : 'outline'}
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  aria-pressed={persona === p.key}
                  onClick={() => handlePersonaChange(p.key)}
                >
                  {p.label}
                </Button>
              ))}
          </div>
        )}

        {/* Row 3: Seasonal Sale Signal Chips + Compact Budget Slider */}
        <div className="grid grid-cols-1 items-end gap-[16px] lg:grid-cols-12">
          <div className="lg:col-span-8">
            <span
              id={campaignLabelId}
              className="mb-[8px] block text-[13px] font-semibold text-fg-secondary"
            >
              {t('campaignFilterLabel')}
            </span>
            <div
              data-testid="deals-seasonal-campaign-filter"
              className="flex flex-wrap items-center gap-[8px]"
              role="group"
              aria-labelledby={campaignLabelId}
            >
              {(
                [
                  {
                    key: 'all',
                    label: t('campaignAll'),
                  },
                  {
                    key: 'genuine_sale_drops',
                    label: t('campaignGenuineDrops', {
                      count: seasonalCampaignCounts.genuineSaleCount,
                    }),
                  },
                  {
                    key: 'inflated_presale_warnings',
                    label: t('campaignInflatedTraps', {
                      count: seasonalCampaignCounts.inflatedWarningCount,
                    }),
                  },
                ] as const
              ).map((chip) => (
                <Button
                  key={chip.key}
                  type="button"
                  variant={campaignFilter === chip.key ? 'primary' : 'outline'}
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  data-testid={`deals-campaign-chip-${chip.key}`}
                  aria-pressed={campaignFilter === chip.key}
                  onClick={() => handleCampaignChange(chip.key)}
                >
                  {chip.label}
                </Button>
              ))}
            </div>
          </div>
          <div className="lg:col-span-4">
            <div className="mb-[4px] flex items-center justify-between gap-[8px] text-[13px]">
              <span className="font-semibold text-fg-secondary">
                {t('maxBudgetLabel')}
              </span>
              <strong className="rate-tabular font-bold text-ink-danger">
                ≤ {formatPriceVnd(maxBudgetVnd, locale)}
              </strong>
            </div>
            <input
              type="range"
              min={DEALS_MIN_BUDGET_VND}
              max={DEALS_MAX_BUDGET_VND}
              step={DEALS_BUDGET_STEP_VND}
              value={maxBudgetVnd}
              onChange={(e) => handleBudgetChange(Number(e.target.value))}
              className="min-h-[44px] w-full cursor-pointer accent-brand sm:h-9 sm:min-h-9"
              aria-label={t('maxBudgetAria')}
              data-testid="deals-budget-slider"
            />
          </div>
        </div>

        {/* Row 4: Shopping Intent quick-launch strip */}
        <div
          className="mt-[16px] border-t-[1px] border-solid border-border-subtle pt-[12px]"
          role="region"
          aria-labelledby={intentStripLabelId}
          data-testid="deals-shopping-intent-strip"
        >
          <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
            <div className="flex flex-wrap items-center gap-[8px]">
              <Badge variant="default" className="shrink-0">
                {t('intentStripEyebrow')}
              </Badge>
              <span
                id={intentStripLabelId}
                className="text-[13px] font-semibold text-fg-primary"
              >
                {t('intentStripTitle')}
              </span>
              <span className="text-[12px] text-fg-secondary">
                {t('intentStripSubtitle')}
              </span>
            </div>
            <Button
              variant="outline-primary"
              size="sm"
              wrap
              asChild
              className="min-h-[44px] shrink-0 sm:min-h-9"
            >
              <IntentLink
                href={DEALS_SHOPPING_INTENT_ANCHOR_HREF}
                data-testid="deals-shopping-intent-custom-cta"
              >
                {t('intentStripCustomCta')}
              </IntentLink>
            </Button>
          </div>
          <div
            className="flex flex-wrap items-center gap-[8px]"
            data-testid="deals-shopping-intent-presets"
          >
            {shoppingIntentPresets.map((preset) => (
              <Button
                key={preset.key}
                variant="outline"
                size="sm"
                wrap
                asChild
                className="min-h-[44px] sm:min-h-9"
              >
                <IntentLink
                  href={preset.href}
                  data-testid={`deals-shopping-intent-preset-${preset.key}`}
                >
                  {preset.label}
                </IntentLink>
              </Button>
            ))}
          </div>
        </div>
      </Card>

      {/* Live Cross-Platform Deal & Fake-Sale Trap Radar */}
      {safeDealRadar &&
        (categoryGenuineDeals.length > 0 ||
          categoryFakeSaleTraps.length > 0 ||
          categoryPriceSpreadLeaders.length > 0) && (
          <Card
            className="rate-card mb-[24px] p-[16px] md:p-[24px]"
            data-testid="cross-platform-deal-radar"
          >
            <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] border-b-[1px] border-solid border-border-subtle pb-[16px]">
              <h2 className="mt-[0px]! mb-[0px]! flex flex-wrap items-center gap-[8px] text-[16px]! leading-[1.5]! font-bold! text-fg-primary!">
                <Badge
                  variant="warning"
                  className="max-w-full whitespace-normal"
                >
                  {t('radarTitle')}
                </Badge>
                <span className="text-[14px] font-medium text-fg-secondary">
                  {t('radarSubtitle', {
                    offers: safeDealRadar.totalOffersAnalyzed,
                    clusters: safeDealRadar.totalClustersAnalyzed,
                  })}
                </span>
              </h2>
              <DropdownMenu data-testid="radar-export-menu">
                <DropdownMenuTrigger
                  onPointerEnter={preloadDealsExport}
                  onFocus={preloadDealsExport}
                  onClick={preloadDealsExport}
                >
                  {t('exportMenuLabel')}
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-[230px]">
                  <DropdownMenuItem
                    variant="primary"
                    onSelect={handleCopyRadarMarkdown}
                    data-testid="radar-copy-md-btn"
                  >
                    {copiedRadarMd
                      ? t('copiedRadarMdBtn')
                      : t('copyRadarMdBtn')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={handleDownloadRadarCsv}
                    data-testid="radar-export-csv-btn"
                  >
                    {t('exportRadarCsvBtn')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={handleDownloadRadarJson}
                    data-testid="radar-export-json-btn"
                  >
                    {t('exportRadarJsonBtn')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {radarStoreOptions.length > 1 && (
              <div className="mb-[16px]">
                <span className="mb-[8px] block text-[12px] font-medium text-fg-muted">
                  {t('radarStoreFilterLabel')}
                </span>
                <div
                  className="grid grid-cols-2 gap-[8px] sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5"
                  role="group"
                  aria-label={t('radarStoreFilterAria')}
                  data-testid="radar-store-filter"
                >
                  <Button
                    type="button"
                    size="sm"
                    variant={activeRadarStore === 'all' ? 'primary' : 'outline'}
                    className="min-h-[44px] w-full min-w-0 justify-start whitespace-nowrap sm:min-h-9"
                    aria-pressed={activeRadarStore === 'all'}
                    onClick={() => setSelectedRadarStore('all')}
                    data-testid="radar-store-chip-all"
                  >
                    <span className="min-w-0 truncate">
                      {t('radarAllStores')}
                    </span>
                  </Button>
                  {radarStoreOptions.map((store) => {
                    const isSelected = activeRadarStore === store.key;
                    return (
                      <Button
                        key={store.key}
                        type="button"
                        size="sm"
                        variant={isSelected ? 'primary' : 'outline'}
                        className="min-h-[44px] w-full min-w-0 justify-start gap-[6px] whitespace-nowrap sm:min-h-9"
                        aria-pressed={isSelected}
                        title={`${store.brand.label} (${store.count})`}
                        onClick={() => setSelectedRadarStore(store.key)}
                        data-testid={`radar-store-chip-${store.key}`}
                      >
                        <StoreLogoIcon
                          platform={store.key}
                          brand={store.brand}
                          size="2xs"
                        />
                        <span
                          className="min-w-0 truncate"
                          lang={contentLang(store.brand.label, locale)}
                        >
                          {store.brand.label}
                        </span>
                        <span className="shrink-0 tabular-nums">
                          ({store.count})
                        </span>
                      </Button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-2">
              {campaignFilter !== 'inflated_presale_warnings' && (
                <div
                  className={
                    campaignFilter === 'genuine_sale_drops'
                      ? 'lg:col-span-2'
                      : ''
                  }
                >
                  <h3 className="rate-radar-list-title is-good mt-[0px]! mb-[4px]! text-[15px]! leading-[1.4]! font-bold!">
                    <HomeSpriteIcon name="graphDownArrow" aria-hidden="true" />
                    {t('radarGoodTitle')}
                  </h3>
                  <p className="mt-[0px]! mb-[12px]! text-[12px]! leading-[1.45]! text-fg-muted!">
                    {t('radarGoodSubtitle')}
                  </p>
                  {filteredGenuineDeals.length > 0 ? (
                    <ul
                      className={`${styles.radarList} rate-radar-list m-[0px]! list-none! p-[0px]!`}
                    >
                      {visibleGenuineDeals.map((g, index) => {
                        const gCurrency =
                          g.currency ??
                          resolveListingPriceCurrency({
                            categorySlug: g.categorySlug,
                          });
                        const safeMedian = sanitizeDealRadarPriceVnd(
                          g.marketMedianPrice,
                          gCurrency
                        );
                        const safeSavings = sanitizeDealRadarPriceVnd(
                          g.savingsVsMedianVnd,
                          gCurrency
                        );
                        const productTitle = localizedDealProductName(
                          g,
                          locale
                        );
                        return (
                          <li
                            key={g.id}
                            className={`${styles.radarItem} items-center gap-[12px]`}
                          >
                            <ThumbImage
                              src={g.imageUrl}
                              alt={productTitle}
                              category={g.categorySlug}
                              className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[3px]"
                              size={48}
                              loading={
                                index === primaryGenuineIndex ? 'eager' : 'lazy'
                              }
                              {...(index === primaryGenuineIndex
                                ? { fetchPriority: 'high' as const }
                                : {})}
                            />
                            <div className="rate-radar-item-main min-w-0 flex-1 overflow-hidden">
                              <IntentLink
                                href={resolveRadarProductHref(g)}
                                data-slot="link"
                                className="block min-h-[24px] max-w-full truncate leading-[24px] font-semibold text-fg-primary no-underline hover:text-crimson"
                              >
                                {productTitle}
                              </IntentLink>
                              <div className="rate-radar-item-meta mt-[2px] flex flex-col items-start gap-[2px]">
                                <StoreBadge
                                  platform={g.platform}
                                  merchantName={g.merchantName}
                                  locale={locale}
                                  size="xs"
                                />
                                {safeMedian != null && (
                                  <span className="max-w-full truncate text-[12px] text-fg-muted">
                                    {hasListingUnitSuffix(
                                      gCurrency,
                                      g.categorySlug
                                    )
                                      ? t('marketPriceLabelCurrency', {
                                          price: formatListingPrice(
                                            safeMedian,
                                            gCurrency,
                                            locale,
                                            { categorySlug: g.categorySlug }
                                          ),
                                        })
                                      : t('marketPriceLabel', {
                                          price: formatNumber(
                                            safeMedian,
                                            locale
                                          ),
                                        })}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="rate-radar-item-side shrink-0">
                              <span className="rate-radar-price">
                                {formatDealRadarPriceVnd(
                                  g.priceCurrent,
                                  locale,
                                  gCurrency,
                                  g.categorySlug
                                )}
                              </span>
                              <span className="rate-radar-tag is-good">
                                {safeSavings != null
                                  ? t('saveVsMarketBadge', {
                                      amount: formatDealRadarPriceVnd(
                                        safeSavings,
                                        locale,
                                        gCurrency,
                                        g.categorySlug
                                      ),
                                      pct: formatPlainPercent(
                                        g.savingsVsMedianPct,
                                        locale
                                      ),
                                    })
                                  : t('savingsVsMedianBadge', {
                                      pct: formatPlainPercent(
                                        g.savingsVsMedianPct,
                                        locale
                                      ),
                                    })}
                              </span>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <div>
                      <p className="rate-radar-empty m-[0px]! text-[13px]! leading-[1.5]! text-fg-muted!">
                        {activeRadarStore !== 'all'
                          ? t('radarNoGenuineForStore')
                          : t('radarNoGenuine')}
                      </p>
                      {activeRadarStore !== 'all' && (
                        <Button
                          type="button"
                          size="sm"
                          wrap
                          variant="outline"
                          className="mt-[8px] min-h-[44px] sm:min-h-9"
                          onClick={() => setSelectedRadarStore('all')}
                        >
                          {t('radarShowAllStores')}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {campaignFilter !== 'genuine_sale_drops' && (
                <div
                  className={
                    campaignFilter === 'inflated_presale_warnings'
                      ? 'lg:col-span-2'
                      : ''
                  }
                >
                  <h3 className="rate-radar-list-title is-bad mt-[0px]! mb-[4px]! text-[15px]! leading-[1.4]! font-bold!">
                    <HomeSpriteIcon
                      name="exclamationTriangle"
                      aria-hidden="true"
                    />
                    {t('radarBadTitle')}
                  </h3>
                  <p className="mt-[0px]! mb-[12px]! text-[12px]! leading-[1.45]! text-fg-muted!">
                    {t('radarBadSubtitle')}
                  </p>
                  {filteredFakeSaleTraps.length > 0 ? (
                    <ul
                      className={`${styles.radarList} rate-radar-list m-[0px]! list-none! p-[0px]!`}
                    >
                      {visibleFakeSaleTraps.map((trap, index) => {
                        const tCurrency =
                          trap.currency ??
                          resolveListingPriceCurrency({
                            categorySlug: trap.categorySlug,
                          });
                        const claimedOrig = resolveClaimedOriginalPriceVnd(
                          trap.priceOriginal,
                          trap.priceCurrent,
                          tCurrency
                        );
                        const trapTitle = localizedDealProductName(
                          trap,
                          locale
                        );
                        return (
                          <li
                            key={trap.id}
                            className={`${styles.radarItem} items-center gap-[12px]`}
                          >
                            <ThumbImage
                              src={trap.imageUrl}
                              alt={trapTitle}
                              category={trap.categorySlug}
                              className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[3px]"
                              size={48}
                              loading={
                                index === primaryTrapIndex ? 'eager' : 'lazy'
                              }
                              {...(index === primaryTrapIndex
                                ? { fetchPriority: 'high' as const }
                                : {})}
                            />
                            <div className="rate-radar-item-main min-w-0 flex-1 overflow-hidden">
                              <IntentLink
                                href={resolveRadarProductHref(trap)}
                                data-slot="link"
                                className="block min-h-[24px] max-w-full truncate leading-[24px] font-semibold text-fg-primary no-underline hover:text-crimson"
                              >
                                {trapTitle}
                              </IntentLink>
                              <div className="rate-radar-item-meta mt-[2px] flex flex-col items-start gap-[2px]">
                                <StoreBadge
                                  platform={trap.platform}
                                  merchantName={trap.merchantName}
                                  locale={locale}
                                  size="xs"
                                />
                                {claimedOrig != null && (
                                  <span className="max-w-full truncate text-[12px] text-fg-muted">
                                    {t('claimedOrigShort')}{' '}
                                    <s>
                                      {hasListingUnitSuffix(
                                        tCurrency,
                                        trap.categorySlug
                                      )
                                        ? formatListingPrice(
                                            claimedOrig,
                                            tCurrency,
                                            locale,
                                            { categorySlug: trap.categorySlug }
                                          )
                                        : formatPriceVnd(claimedOrig, locale)}
                                    </s>
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="rate-radar-item-side shrink-0">
                              <span className="rate-radar-price">
                                {formatDealRadarPriceVnd(
                                  trap.priceCurrent,
                                  locale,
                                  tCurrency,
                                  trap.categorySlug
                                )}
                              </span>
                              <span className="rate-radar-tag is-bad">
                                {t('fakeOrigPriceBadge', {
                                  pct: formatPlainPercent(
                                    trap.fakeMarkupPct,
                                    locale
                                  ),
                                })}
                              </span>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <div>
                      <p className="rate-radar-empty m-[0px]! text-[13px]! leading-[1.5]! text-fg-muted!">
                        {activeRadarStore !== 'all'
                          ? t('radarNoTrapsForStore')
                          : t('radarNoTraps')}
                      </p>
                      {activeRadarStore !== 'all' && (
                        <Button
                          type="button"
                          size="sm"
                          wrap
                          variant="outline"
                          className="mt-[8px] min-h-[44px] sm:min-h-9"
                          onClick={() => setSelectedRadarStore('all')}
                        >
                          {t('radarShowAllStores')}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {filteredPriceSpreadLeaders.length > 0 && (
              <div
                data-testid="deals-price-spread-leaders"
                className={`${styles.radarSpreadSection} rate-radar-spread`}
              >
                <h3 className="rate-radar-list-title mt-[0px]! mb-[4px]! text-[15px]! leading-[1.4]! font-bold!">
                  <HomeSpriteIcon name="arrowLeftRight" aria-hidden="true" />
                  {t('radarSpreadTitle')}
                </h3>
                <p className="mt-[0px]! mb-[12px]! text-[12px]! leading-[1.45]! text-fg-muted!">
                  {t('radarSpreadSubtitle')}
                </p>
                <div className="grid grid-cols-1 gap-[10px] md:grid-cols-2 lg:grid-cols-3">
                  {visibleSpreadLeaders.map((s, index) => {
                    const sCurrency =
                      s.currency ??
                      resolveListingPriceCurrency({
                        categorySlug: s.categorySlug,
                      });
                    const spreadTitle = localizedDealProductName(s, locale);
                    return (
                      <div key={s.id}>
                        <div
                          className={`${styles.radarSpreadItem} rate-radar-spread-item items-center gap-[10px]`}
                        >
                          <ThumbImage
                            src={s.imageUrl}
                            alt={spreadTitle}
                            category={s.categorySlug}
                            className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[3px]"
                            size={48}
                            loading={
                              index === primarySpreadIndex ? 'eager' : 'lazy'
                            }
                            {...(index === primarySpreadIndex
                              ? { fetchPriority: 'high' as const }
                              : {})}
                          />
                          <div className="rate-radar-item-main min-w-0 flex-1 overflow-hidden">
                            <IntentLink
                              href={resolveRadarProductHref(s)}
                              data-slot="link"
                              className="block min-h-[24px] max-w-full truncate leading-[24px] font-semibold text-fg-primary no-underline hover:text-crimson"
                            >
                              {spreadTitle}
                            </IntentLink>
                            <div className="rate-radar-item-meta mt-[2px] flex flex-nowrap items-center gap-x-[6px] overflow-hidden">
                              <StoreBadge
                                platform={s.cheapestPlatform}
                                locale={locale}
                                size="xs"
                                showSeller={false}
                              />
                              <span className="shrink-0 text-[12px] text-fg-muted">
                                vs
                              </span>
                              <StoreBadge
                                platform={s.priciestPlatform}
                                locale={locale}
                                size="xs"
                                showSeller={false}
                              />
                            </div>
                            <span className="mt-[2px] block text-[12px] text-fg-muted">
                              {formatDealRadarPriceVnd(
                                s.minPrice,
                                locale,
                                sCurrency,
                                s.categorySlug
                              )}
                            </span>
                          </div>
                          <div className="rate-radar-item-side shrink-0">
                            <span className="rate-radar-price">
                              -
                              {formatDealRadarPriceVnd(
                                s.spreadVnd,
                                locale,
                                sCurrency,
                                s.categorySlug
                              )}
                            </span>
                            <span className="rate-radar-tag is-warn">
                              {t('spreadPctBadge', {
                                pct: formatPlainPercent(s.spreadPct, locale),
                              })}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </Card>
        )}

      {/* Ranked Deals Grid */}
      {rankedDeals.length === 0 ? (
        <Card className="rate-card p-[32px] text-center sm:p-[48px]">
          <p className="mb-[16px]! text-[14px]! leading-[1.6]! text-fg-secondary!">
            {campaignFilter === 'genuine_sale_drops' &&
            baseRankedDeals.length > 0
              ? t('campaignEmptyGenuine')
              : campaignFilter === 'inflated_presale_warnings' &&
                  baseRankedDeals.length > 0
                ? t('campaignEmptyTraps')
                : t('emptyBudgetText', {
                    budget: formatNumber(maxBudgetVnd, locale),
                  })}
          </p>
          <Button
            type="button"
            variant="outline-primary"
            size="sm"
            wrap
            className="min-h-[44px] sm:min-h-9"
            onClick={() => {
              pendingUrlApplyKeyRef.current = null;
              focusCardIndex.current = 0;
              applyUrlState(
                resolveDealsResetState(urlState, baseRankedDeals.length > 0)
              );
            }}
          >
            {campaignFilter !== 'all' && baseRankedDeals.length > 0
              ? t('campaignResetBtn')
              : t('resetBudgetBtn')}
          </Button>
        </Card>
      ) : (
        <>
          <div
            className={`${styles.rankedGrid} grid grid-cols-1 gap-[16px] lg:grid-cols-2`}
            id="rate-ranked-deals"
          >
            {visibleRankedDeals.map((deal, index) => {
              const dealSignal = getRadarSignal(radarIndex, deal.slug);
              const dealCurrency = deal.currency;
              const trapOrig = dealSignal.fakeSaleTrap
                ? resolveClaimedOriginalPriceVnd(
                    dealSignal.fakeSaleTrap.priceOriginal,
                    dealSignal.fakeSaleTrap.priceCurrent,
                    dealSignal.fakeSaleTrap.currency ?? dealCurrency
                  )
                : null;
              const genuineSavingsVnd = dealSignal.genuineDeal
                ? sanitizeDealRadarPriceVnd(
                    dealSignal.genuineDeal.savingsVsMedianVnd,
                    dealSignal.genuineDeal.currency ?? dealCurrency
                  )
                : null;
              const isDeferredCard = index >= 4 && index !== primaryRankedIndex;
              return (
                <div
                  key={deal.slug}
                  data-testid={`deals-ranked-card-${deal.rank}`}
                  data-rank={deal.rank}
                  className={
                    isDeferredCard
                      ? `${styles.rankedCard} ${styles.rankedCardDeferred}`
                      : styles.rankedCard
                  }
                >
                  <Card className="rate-card flex h-full flex-col justify-between p-[16px]">
                    <div>
                      <div className="mb-[8px] flex flex-wrap items-center gap-[8px]">
                        <Badge variant="default" className="rate-tabular">
                          {t('rankDealBadge', { rank: deal.rank })}
                        </Badge>
                        <span className="rate-spec-pill">{deal.brand}</span>
                        <StarRating
                          value={deal.personaScore5}
                          digits={persona === 'default' ? 1 : 2}
                          size="sm"
                          emptyLabel={t('noScore')}
                        />
                        <ExpertStarRating
                          score10={deal.expertScore10}
                          count={
                            deal.expertReviewCount && deal.expertReviewCount > 0
                              ? deal.expertReviewCount
                              : undefined
                          }
                          size="sm"
                          isAutomatedBenchmark={
                            deal.expertScoreOrigin === 'automated_benchmark'
                          }
                        />
                        <RadarBadge
                          signal={dealSignal}
                          minSpreadPct={Infinity}
                        />
                      </div>

                      <div className="my-[12px] flex items-start gap-[16px]">
                        <ThumbImage
                          src={deal.thumbnail}
                          alt={deal.name}
                          category={deal.categorySlug}
                          className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[4px]"
                          size={80}
                          loading={
                            index === primaryRankedIndex ? 'eager' : 'lazy'
                          }
                          {...(index === primaryRankedIndex
                            ? { fetchPriority: 'high' as const }
                            : {})}
                        />
                        <div className="min-w-0 flex-1 overflow-hidden">
                          <IntentLink
                            href={deal.productHref}
                            data-slot="link"
                            className="line-clamp-2 min-h-[24px] max-w-full text-[15px] leading-[1.35] font-semibold text-fg-primary no-underline hover:text-crimson"
                          >
                            {deal.name}
                          </IntentLink>
                          <div className="rate-tabular mt-[4px] flex flex-wrap items-center gap-[8px] font-bold text-ink-danger">
                            <span className="text-[18px] sm:text-[20px]">
                              {formatListingPrice(
                                deal.minPrice,
                                dealCurrency,
                                locale,
                                { categorySlug: deal.categorySlug }
                              )}
                            </span>
                            {deal.spreadSavingsVnd > 0 && (
                              <Badge
                                variant="success"
                                className="rate-tabular max-w-full whitespace-normal"
                              >
                                {dealCurrency === 'PCT'
                                  ? t('spreadSavingsBadgeCurrency', {
                                      amount: formatListingPrice(
                                        deal.spreadSavingsVnd,
                                        dealCurrency,
                                        locale,
                                        { includeUnitSuffix: false }
                                      ),
                                    })
                                  : t('spreadSavingsBadge', {
                                      amount: formatNumber(
                                        deal.spreadSavingsVnd,
                                        locale
                                      ),
                                    })}
                              </Badge>
                            )}
                          </div>
                        </div>
                      </div>

                      {campaignFilter === 'inflated_presale_warnings' &&
                        dealSignal.fakeSaleTrap &&
                        trapOrig != null && (
                          <div
                            className="mt-[8px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-status-bad-fg/25 bg-status-bad-bg p-[8px] text-[13px] text-status-bad-fg"
                            data-testid="deals-card-trap-callout"
                          >
                            {t('campaignCardTrapNote', {
                              platform:
                                dealSignal.fakeSaleTrap.platform.toUpperCase(),
                              claimed: hasListingUnitSuffix(
                                dealSignal.fakeSaleTrap.currency ??
                                  dealCurrency,
                                deal.categorySlug
                              )
                                ? formatListingPrice(
                                    trapOrig,
                                    dealSignal.fakeSaleTrap.currency ??
                                      dealCurrency,
                                    locale,
                                    { categorySlug: deal.categorySlug }
                                  )
                                : formatPriceVnd(trapOrig, locale),
                              pct: formatPlainPercent(
                                dealSignal.fakeSaleTrap.fakeMarkupPct,
                                locale
                              ),
                            })}
                          </div>
                        )}

                      {campaignFilter === 'genuine_sale_drops' &&
                        dealSignal.genuineDeal &&
                        genuineSavingsVnd != null && (
                          <div
                            className="mt-[8px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-status-good-fg/25 bg-status-good-bg p-[8px] text-[13px] text-status-good-fg"
                            data-testid="deals-card-genuine-callout"
                          >
                            {t('campaignCardGenuineNote', {
                              platform:
                                dealSignal.genuineDeal.platform.toUpperCase(),
                              savings:
                                (dealSignal.genuineDeal.currency ??
                                  dealCurrency) === 'PCT'
                                  ? formatListingPrice(
                                      genuineSavingsVnd,
                                      dealSignal.genuineDeal.currency ??
                                        dealCurrency,
                                      locale,
                                      { includeUnitSuffix: false }
                                    )
                                  : formatPriceVnd(genuineSavingsVnd, locale),
                              pct: formatPlainPercent(
                                dealSignal.genuineDeal.savingsVsMedianPct,
                                locale
                              ),
                            })}
                          </div>
                        )}
                    </div>

                    <div className="mt-[8px] flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px]">
                      <CompareQuickToggle
                        item={{
                          slug: deal.slug,
                          name: deal.name,
                          brand: deal.brand,
                          thumbnail: deal.thumbnail,
                          min_price: deal.minPrice,
                          currency: dealCurrency,
                          categoryPath: deal.categoryPath,
                        }}
                      />
                      <Button
                        variant="outline-primary"
                        size="sm"
                        wrap
                        className="min-h-[44px] sm:min-h-9"
                        asChild
                      >
                        <IntentLink
                          href={deal.productHref}
                          aria-label={t('audit10PlatformsAria', {
                            name: deal.name,
                          })}
                        >
                          {t('audit10PlatformsLink')}
                        </IntentLink>
                      </Button>
                    </div>
                  </Card>
                </div>
              );
            })}
          </div>
          {rankedDeals.length > visibleCount && (
            <div className="mt-[24px] text-center">
              <Button
                type="button"
                variant="outline"
                wrap
                className="min-h-[44px] sm:min-h-9"
                aria-controls="rate-ranked-deals"
                onClick={() => {
                  pendingUrlApplyKeyRef.current = null;
                  focusCardIndex.current = visibleCount;
                  setPage((prev) => prev + 1);
                }}
              >
                {t('showMoreDeals', {
                  count: rankedDeals.length - visibleCount,
                })}
              </Button>
            </div>
          )}
        </>
      )}

      {filterSheetOpen && (
        <Sheet
          open={filterSheetOpen}
          onOpenChange={handleFilterSheetOpenChange}
          side={filterSheetSide}
          id="dealsFilterSheet"
          data-open="true"
          data-testid="deals-filter-sheet"
          aria-labelledby="dealsFilterSheetTitle"
        >
          <SheetHeader className="flex-row items-center justify-between gap-[8px] px-[16px] py-[12px]">
            <div className="flex min-w-0 items-center gap-[8px]">
              <SheetTitle
                id="dealsFilterSheetTitle"
                className="mb-[0px]! truncate text-[18px]! leading-[1.3]! font-bold! text-fg-primary!"
              >
                {t('filterSheetTitle')}
              </SheetTitle>
              {draftActiveFilterCount > 0 && (
                <span
                  data-testid="deals-filter-sheet-active-count"
                  className="rate-tabular inline-flex shrink-0 items-center justify-center rounded-[999px] bg-brand px-[8px] py-[2px] text-[12px] leading-[1.3] font-bold text-brand-fg"
                >
                  {t('filterSheetActiveBadge', {
                    count: draftActiveFilterCount,
                  })}
                </span>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="deals-filter-sheet-close"
              className="h-[44px] w-[44px] shrink-0"
              aria-label={t('filterSheetCloseAria')}
              onClick={closeFilterSheet}
            >
              <svg
                stroke="currentColor"
                fill="currentColor"
                strokeWidth="0"
                viewBox="0 0 16 16"
                width="16"
                height="16"
                aria-hidden="true"
              >
                <path d="M2.146 2.854a.5.5 0 1 1 .708-.708L8 7.293l5.146-5.147a.5.5 0 0 1 .708.708L8.707 8l5.147 5.146a.5.5 0 0 1-.708.708L8 8.707l-5.146 5.147a.5.5 0 0 1-.708-.708L7.293 8z" />
              </svg>
            </Button>
          </SheetHeader>

          <SheetBody className="flex flex-col gap-[20px] px-[16px] py-[16px]">
            <div>
              <label
                htmlFor="deals-sheet-sort-select"
                className="mb-[8px] block text-[13px] font-semibold text-fg-secondary"
              >
                {t('sortLabel')}
              </label>
              <select
                id="deals-sheet-sort-select"
                data-testid="deals-sheet-sort"
                value={draftSort}
                onChange={(e) =>
                  setDraftSort(e.target.value as DealsSortOption)
                }
                className="min-h-[44px] w-full rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface px-[10px] text-[14px] font-medium text-fg-primary"
              >
                <option value="best_value">{t('sortBestValue')}</option>
                <option value="price_asc">{t('sortPriceAsc')}</option>
                <option value="price_desc">{t('sortPriceDesc')}</option>
                <option value="spread_desc">{t('sortSpreadDesc')}</option>
                <option value="rating_desc">{t('sortRatingDesc')}</option>
              </select>
            </div>

            <div>
              <div className="mb-[6px] flex items-center justify-between gap-[8px] text-[13px]">
                <label
                  htmlFor="deals-sheet-budget-input"
                  className="font-semibold text-fg-secondary"
                >
                  {t('maxBudgetLabel')}
                </label>
                <strong className="rate-tabular font-bold text-ink-danger">
                  ≤ {formatPriceVnd(draftMaxBudget, locale)}
                </strong>
              </div>
              <input
                id="deals-sheet-budget-input"
                type="range"
                min={DEALS_MIN_BUDGET_VND}
                max={DEALS_MAX_BUDGET_VND}
                step={DEALS_BUDGET_STEP_VND}
                value={draftMaxBudget}
                onChange={(e) => setDraftMaxBudget(Number(e.target.value))}
                className="h-11 w-full cursor-pointer accent-brand"
                aria-label={t('maxBudgetAria')}
                data-testid="deals-sheet-budget-slider"
              />
            </div>

            <div>
              <span className="mb-[8px] block text-[13px] font-semibold text-fg-secondary">
                {t('campaignFilterLabel')}
              </span>
              <div
                className="flex flex-wrap items-center gap-[8px]"
                role="group"
                aria-label={t('campaignFilterLabel')}
              >
                {(
                  [
                    { key: 'all', label: t('campaignAll') },
                    {
                      key: 'genuine_sale_drops',
                      label: t('campaignGenuineDrops', {
                        count: draftSeasonalCampaignCounts.genuineSaleCount,
                      }),
                    },
                    {
                      key: 'inflated_presale_warnings',
                      label: t('campaignInflatedTraps', {
                        count: draftSeasonalCampaignCounts.inflatedWarningCount,
                      }),
                    },
                  ] as const
                ).map((chip) => (
                  <Button
                    key={`sheet-campaign-${chip.key}`}
                    type="button"
                    variant={draftCampaign === chip.key ? 'primary' : 'outline'}
                    size="sm"
                    wrap
                    className="min-h-[44px]"
                    aria-pressed={draftCampaign === chip.key}
                    onClick={() => setDraftCampaign(chip.key)}
                  >
                    {chip.label}
                  </Button>
                ))}
              </div>
            </div>

            <div>
              <span className="mb-[8px] block text-[13px] font-semibold text-fg-secondary">
                {t('categoryLabel')}
              </span>
              <div
                className="flex flex-wrap items-center gap-[8px]"
                role="group"
                aria-label={t('categoryLabel')}
              >
                {visibleCategoryOptions.map((opt) => (
                  <Button
                    key={`sheet-cat-${opt.slug}`}
                    type="button"
                    variant={draftCategory === opt.slug ? 'primary' : 'outline'}
                    size="sm"
                    className="min-h-[44px] whitespace-nowrap"
                    aria-pressed={draftCategory === opt.slug}
                    onClick={() => setDraftCategory(opt.slug)}
                  >
                    {opt.label}
                  </Button>
                ))}
              </div>
            </div>

            {draftAvailablePersonas.length > 1 && (
              <div>
                <span className="mb-[8px] block text-[13px] font-semibold text-fg-secondary">
                  {t('personaLabel')}
                </span>
                <div
                  className="flex flex-wrap items-center gap-[8px]"
                  role="group"
                  aria-label={t('personaLabel')}
                >
                  {personaOptions
                    .filter((p) => draftAvailablePersonas.includes(p.key))
                    .map((p) => (
                      <Button
                        key={`sheet-persona-${p.key}`}
                        type="button"
                        variant={
                          effectiveDraftPersona === p.key
                            ? 'primary'
                            : 'outline'
                        }
                        size="sm"
                        wrap
                        className="min-h-[44px]"
                        aria-pressed={effectiveDraftPersona === p.key}
                        onClick={() => setDraftPersona(p.key)}
                      >
                        {p.label}
                      </Button>
                    ))}
                </div>
              </div>
            )}
          </SheetBody>

          <SheetFooter
            data-testid="deals-filter-sheet-footer"
            className="flex-nowrap gap-[8px] px-[16px] pt-[12px] pb-[calc(12px+env(safe-area-inset-bottom,0px))]"
          >
            <Button
              type="button"
              variant="outline"
              size="default"
              data-testid="deals-filter-sheet-reset"
              className="min-h-[44px] flex-1"
              disabled={draftActiveFilterCount === 0}
              onClick={handleResetFilterSheet}
            >
              {t('filterSheetResetBtn')}
            </Button>
            <Button
              ref={filterSheetApplyBtnRef}
              type="button"
              variant="primary"
              size="default"
              data-testid="deals-filter-sheet-apply"
              className="min-h-[44px] flex-[2]"
              onClick={handleApplyFilterSheet}
            >
              {t('filterSheetApplyBtn', { count: draftMatchCount })}
            </Button>
          </SheetFooter>
        </Sheet>
      )}
    </div>
  );
}
