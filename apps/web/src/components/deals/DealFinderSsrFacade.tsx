import '@/app/style/deal-radar-list.css';
import { useId } from 'react';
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
import { Input } from '@/components/ui/input';
import {
  DEALS_BUDGET_STEP_VND,
  DEALS_MAX_BUDGET_VND,
  DEALS_MIN_BUDGET_VND,
  DEALS_PAGE_SIZE,
  DEFAULT_DEALS_MAX_BUDGET_VND,
  DEFAULT_DEALS_URL_STATE,
  type DealsSortOption,
  type DealsUrlState,
  normalizeDealsUrlState,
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
  sanitizeInlineText,
} from '@/lib/client-guards';
import {
  buildRadarIndex,
  getRadarSignal,
  unwrapRadarPayload,
  type CrossPlatformDealRadarItem,
  type CrossPlatformDealRadarResponse,
  type CrossPlatformPriceSpreadItem,
  type RadarIndex,
} from '@/lib/deal-radar-client';
import RadarBadge from '@/components/radar/RadarBadge';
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
  formatDealRadarPriceVnd,
  isNonRetailDealEntity,
  localizedDealProductName,
  matchesSeasonalSaleFilter,
  MAX_DEAL_PRODUCTS_SCAN,
  rankProductsForDealFinder,
  resolveClaimedOriginalPriceVnd,
  resolveRadarProductHref,
  safeCategorySlugForProduct,
  sanitizeDealRadarPayload,
  sanitizeDealRadarPriceVnd,
  type PersonaKey,
  type SeasonalSaleFilterMode,
} from './deals-scoring';
import {
  DEALS_SHOPPING_INTENT_ANCHOR_HREF,
  buildDealsShoppingIntentPresets,
} from './deals-intent-presets';
import styles from './DealFinderWorkspace.module.css';

export interface DealFinderSsrFacadeProps {
  readonly products: MasterProduct[];
  readonly initialCategory?: CanonicalCategorySlug | 'all';
  readonly dealRadar?: CrossPlatformDealRadarResponse | null;
  readonly initialUrlState?: Partial<DealsUrlState>;
}

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const INITIAL_VISIBLE_CATEGORIES = 8;

const STATIC_DROPDOWN_TRIGGER_CLASS =
  'inline-flex min-h-[44px] cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface px-[12px] text-[13px] font-medium text-fg-secondary hover:text-fg-primary focus-visible:outline-[2px] focus-visible:outline-solid focus-visible:outline-focus-ring sm:min-h-9';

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

function formatQuickToggleAriaLabel(
  visibleLabel: string,
  itemName: unknown,
  maxLen: number
): string {
  const label = sanitizeInlineText(visibleLabel, maxLen, true);
  const name = sanitizeInlineText(itemName, maxLen, true);
  if (!name) return label;
  if (!label) return name;
  return `${label}: ${name}`;
}

function buildInitialRadarIndex(
  dealRadar: CrossPlatformDealRadarResponse | null | undefined
): RadarIndex {
  if (dealRadar == null) return new Map();
  try {
    const unwrapped = unwrapRadarPayload(dealRadar);
    return buildRadarIndex(unwrapped);
  } catch {
    return new Map();
  }
}

/**
 * Pure Server Component SSR facade for `DealFinderWorkspace` (DOS/Rate#3991).
 *
 * Runs `deals-scoring.ts` strictly on the server and renders identical initial
 * DOM and layout geometry (CLS 0.000) without pulling `DealFinderWorkspace`,
 * `deals-scoring`, `DropdownMenu`, `CompareQuickToggle`, or `WatchlistQuickToggle`
 * into the initial `/deals` client JavaScript bundle.
 */
export default function DealFinderSsrFacade({
  products,
  initialCategory = 'all',
  dealRadar = null,
  initialUrlState,
}: DealFinderSsrFacadeProps) {
  const t = useTranslations('deals');
  const tCompare = useTranslations('compare');
  const tWatchlist = useTranslations('watchlist');
  const locale = useLocale();
  const categoryLabelId = useId();
  const personaLabelId = useId();
  const campaignLabelId = useId();
  const intentStripLabelId = useId();
  const shoppingIntentPresets = buildDealsShoppingIntentPresets(locale);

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

  const categoryFilter = resolvedInitialState.cat;
  const chosenPersona = resolvedInitialState.persona;
  const campaignFilter = resolvedInitialState.saleMode;
  const sortBy = resolvedInitialState.sort;
  const maxBudgetVnd = resolvedInitialState.budget;
  const searchQuery = resolvedInitialState.q;
  const page = resolvedInitialState.page;
  const visibleCount = page * DEALS_PAGE_SIZE;

  const safeDealRadar = sanitizeDealRadarPayload(dealRadar);
  const radarIndex = buildInitialRadarIndex(dealRadar);
  const availablePersonas = availableDealPersonas(products, categoryFilter);
  const persona: PersonaKey = availablePersonas.includes(chosenPersona)
    ? chosenPersona
    : 'default';

  const categoryOptions: Array<{
    slug: CanonicalCategorySlug | 'all';
    label: string;
  }> = [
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
  ];

  const categoryProductCounts = new Map<string, number>();
  forEachOwnArrayEntry(products, MAX_DEAL_PRODUCTS_SCAN, (entry) => {
    if (!isPlainRecord(entry)) return;
    const slug = safeCategorySlugForProduct(entry);
    if (!slug) return;
    if (isNonRetailDealEntity(slug, readSafeOwnProp(entry, 'entity_type'))) {
      return;
    }
    categoryProductCounts.set(slug, (categoryProductCounts.get(slug) ?? 0) + 1);
  });

  const visibleCategoryOptions = categoryOptions.filter(
    (opt) =>
      opt.slug === 'all' ||
      isCategoryVisibleInDirectory(
        opt.slug,
        categoryProductCounts.get(opt.slug) ?? 0,
        categoryFilter
      )
  );

  let displayedCategoryOptions = visibleCategoryOptions;
  if (visibleCategoryOptions.length > INITIAL_VISIBLE_CATEGORIES) {
    const base = visibleCategoryOptions.slice(0, INITIAL_VISIBLE_CATEGORIES);
    if (
      categoryFilter !== 'all' &&
      !base.some((opt) => opt.slug === categoryFilter)
    ) {
      const activeOpt = visibleCategoryOptions.find(
        (opt) => opt.slug === categoryFilter
      );
      displayedCategoryOptions = activeOpt ? [...base, activeOpt] : base;
    } else {
      displayedCategoryOptions = base;
    }
  }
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

  const categoryGenuineDeals: CrossPlatformDealRadarItem[] =
    filterValidRadarDeals(safeDealRadar?.genuineDeals, categoryFilter);
  const categoryFakeSaleTraps: CrossPlatformDealRadarItem[] =
    filterValidRadarDeals(safeDealRadar?.fakeSaleTraps, categoryFilter);
  const categoryPriceSpreadLeaders: CrossPlatformPriceSpreadItem[] =
    filterValidRadarSpreads(safeDealRadar?.priceSpreadLeaders, categoryFilter);

  const visibleCategoryGenuineDeals: CrossPlatformDealRadarItem[] =
    campaignFilter === 'inflated_presale_warnings' ? [] : categoryGenuineDeals;
  const visibleCategoryFakeSaleTraps: CrossPlatformDealRadarItem[] =
    campaignFilter === 'genuine_sale_drops' ? [] : categoryFakeSaleTraps;

  const radarStoreOptions = summarizeRadarStores(
    visibleCategoryGenuineDeals,
    visibleCategoryFakeSaleTraps,
    categoryPriceSpreadLeaders
  );
  const activeRadarStore = resolveActiveRadarStore('all', radarStoreOptions);

  const filteredGenuineDeals = filterRadarItemsByStore(
    categoryGenuineDeals,
    activeRadarStore
  );
  const filteredFakeSaleTraps = filterRadarItemsByStore(
    categoryFakeSaleTraps,
    activeRadarStore
  );
  const filteredPriceSpreadLeaders = filterRadarSpreadsByStore(
    categoryPriceSpreadLeaders,
    activeRadarStore
  );

  const baseRankedDeals = rankProductsForDealFinder(products, {
    categoryFilter,
    persona,
    maxBudgetVnd,
    searchQuery,
  });

  const seasonalCampaignCounts = countSeasonalSaleCampaignDeals(
    baseRankedDeals,
    (slug) => getRadarSignal(radarIndex, slug)
  );

  const filteredRanked =
    campaignFilter === 'all'
      ? baseRankedDeals
      : baseRankedDeals.filter((d) =>
          matchesSeasonalSaleFilter(
            getRadarSignal(radarIndex, d.slug),
            campaignFilter
          )
        );
  const orderedRanked =
    sortBy === 'best_value'
      ? filteredRanked
      : [...filteredRanked].sort((a, b) => {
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
  const rankedDeals =
    campaignFilter === 'all' && sortBy === 'best_value'
      ? orderedRanked
      : orderedRanked.map((d, idx) => ({
          ...d,
          rank: idx + 1,
        }));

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

  const watchlistBtnLabel = tWatchlist('quickToggleBtnUnwatched');
  const watchlistBtnTitle = tWatchlist('quickToggleTitleUnwatched');
  const compareBtnLabel = tCompare('quickToggleAddBtn');
  const compareBtnTitle = tCompare('quickToggleAddTitle');
  const activeFilterCount = countDealsActiveFilters({
    categoryFilter,
    persona,
    availablePersonas,
    campaignFilter,
    maxBudgetVnd,
    sortBy,
  });

  return (
    <div data-deals-facade="true">
      {/* Filter & Export Control Card */}
      <Card className="rate-card mb-[20px] p-[16px] md:p-[20px]">
        {/* Row 1: Search + Sort + Result Count + Collapsed Export Menu */}
        <div className="mb-[16px] flex flex-wrap items-center gap-[10px] border-b-[1px] border-solid border-border-subtle pb-[16px]">
          <div className="min-w-[220px] flex-1">
            <Input
              type="search"
              defaultValue={searchQuery}
              placeholder={t('searchPlaceholder')}
              aria-label={t('searchPlaceholder')}
              className="min-h-[44px] border-[var(--rate-input-border)] bg-surface text-[14px] text-fg-primary placeholder:text-fg-muted! sm:min-h-10"
            />
          </div>
          <div className="flex flex-wrap items-center gap-[8px]">
            <select
              defaultValue={sortBy}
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
              type="button"
              variant="outline"
              size="sm"
              data-testid="deals-filter-sheet-trigger"
              aria-haspopup="dialog"
              aria-expanded={false}
              className="min-h-[44px] whitespace-nowrap sm:min-h-9"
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
            <div
              data-slot="dropdown-menu"
              data-testid="deals-export-menu"
              className="relative inline-block"
            >
              <button
                data-slot="dropdown-menu-trigger"
                type="button"
                aria-haspopup="menu"
                aria-expanded={false}
                className={STATIC_DROPDOWN_TRIGGER_CLASS}
              >
                {t('exportMenuLabel')}
              </button>
            </div>
          </div>
        </div>

        {/* Category Pills: clean wrapped collapsible bar without scrollbar */}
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
            {displayedCategoryOptions.map((opt, idx) => (
              <Button
                key={opt.slug}
                type="button"
                variant={categoryFilter === opt.slug ? 'primary' : 'outline'}
                size="sm"
                className="min-h-[44px] whitespace-nowrap sm:min-h-9"
                aria-pressed={categoryFilter === opt.slug}
                data-facade-category-index={idx}
              >
                {opt.label}
              </Button>
            ))}
            {hiddenCategoryCount > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-[44px] whitespace-nowrap text-fg-secondary sm:min-h-9"
                data-testid="deals-categories-toggle"
              >
                {t('categoriesShowMore', { count: hiddenCategoryCount })}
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
              .map((p, idx) => (
                <Button
                  key={p.key}
                  type="button"
                  variant={persona === p.key ? 'primary' : 'outline'}
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  aria-pressed={persona === p.key}
                  data-facade-persona-index={idx}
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
              defaultValue={maxBudgetVnd}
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
      {hasRadarCard && safeDealRadar && (
        <Card
          className="rate-card mb-[24px] p-[16px] md:p-[24px]"
          data-testid="cross-platform-deal-radar"
        >
          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] border-b-[1px] border-solid border-border-subtle pb-[16px]">
            <h2 className="mt-[0px]! mb-[0px]! flex flex-wrap items-center gap-[8px] text-[16px]! leading-[1.5]! font-bold! text-fg-primary!">
              <Badge variant="warning" className="max-w-full whitespace-normal">
                {t('radarTitle')}
              </Badge>
              <span className="text-[14px] font-medium text-fg-secondary">
                {t('radarSubtitle', {
                  offers: safeDealRadar.totalOffersAnalyzed,
                  clusters: safeDealRadar.totalClustersAnalyzed,
                })}
              </span>
            </h2>
            <div
              data-slot="dropdown-menu"
              data-testid="radar-export-menu"
              className="relative inline-block"
            >
              <button
                data-slot="dropdown-menu-trigger"
                type="button"
                aria-haspopup="menu"
                aria-expanded={false}
                className={STATIC_DROPDOWN_TRIGGER_CLASS}
              >
                {t('exportMenuLabel')}
              </button>
            </div>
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
                  campaignFilter === 'genuine_sale_drops' ? 'lg:col-span-2' : ''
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
                      const productTitle = localizedDealProductName(g, locale);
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
                                        price: formatNumber(safeMedian, locale),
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
                      {t('radarNoGenuine')}
                    </p>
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
                      const trapTitle = localizedDealProductName(trap, locale);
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
                      {t('radarNoTraps')}
                    </p>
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
            data-facade-empty-reset="true"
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
                      <div className="inline-flex flex-wrap items-center gap-[4px]">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          title={watchlistBtnTitle}
                          aria-label={formatQuickToggleAriaLabel(
                            watchlistBtnLabel,
                            deal.name,
                            300
                          )}
                          aria-pressed={false}
                          data-facade-card-rank={deal.rank}
                          data-facade-card-action="watchlist"
                        >
                          <span>{watchlistBtnLabel}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          title={compareBtnTitle}
                          aria-label={formatQuickToggleAriaLabel(
                            compareBtnLabel,
                            deal.name,
                            200
                          )}
                          aria-pressed={false}
                          data-facade-card-rank={deal.rank}
                          data-facade-card-action="compare"
                        >
                          <span>{compareBtnLabel}</span>
                        </Button>
                      </div>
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
              >
                {t('showMoreDeals', {
                  count: rankedDeals.length - visibleCount,
                })}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
