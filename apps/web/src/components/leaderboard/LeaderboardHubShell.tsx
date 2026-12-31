'use client';

import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import ProductImage from '@/components/elementary/ProductImage';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import type { CrossPlatformDealRadarResponse } from '@/lib/deal-radar-client';
import { parseCompareToken } from '@/lib/item-compare';
import { isLikelyLogoImageUrl } from '@/lib/product-gallery';
import type { ItemCatalogRow } from '@/lib/item-directory';
import type {
  FilteredReviewCountsByMaster,
  LeaderboardPriceSegment,
} from '@/lib/leaderboard-engine';
import {
  LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT,
  formatCompactViewCount,
  formatLeaderboardHubExpandLabel,
  normalizeCategorySearchText,
  resolveHubPreviewItemHref,
  type LeaderboardHubCategoryPreview,
} from '@/lib/leaderboard-hub';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  getMasterProductCategorySlug,
  isCategoryVisibleInDirectory,
  isPlaceCategorySlug,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-shell';
import type {
  ActiveWeightMode,
  CategoryCriterionWeights,
} from '@/lib/use-case-weights';
import CategoryPickerPopover, {
  type CategoryPickerOption,
  type CategoryPickerPopoverCopy,
} from './CategoryPickerPopover';
import { LeaderboardIcon, type LeaderboardIconName } from './LeaderboardIcon';
import {
  parseLeaderboardBrandParam,
  parseLeaderboardSegmentParam,
} from './leaderboard-url-state';
import styles from './LeaderboardExplorer.module.css';

const loadLeaderboardExplorer = () => import('./LeaderboardExplorer');
const LazyLeaderboardExplorer = lazy(loadLeaderboardExplorer);

const EMPTY_PRODUCTS: readonly ItemCatalogRow[] = [];

const VALID_CATEGORY_SET = new Set<string>(ALL_CANONICAL_CATEGORY_SLUGS);
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const COMPARE_PIN_RE = /^[a-z0-9][a-z0-9._-]{0,159}@[a-z0-9][a-z0-9-]{0,40}$/i;

function normalizeHubCategoryParam(raw?: string | null): CanonicalCategorySlug {
  if (typeof raw !== 'string' || LONE_SURROGATE_RE.test(raw)) {
    return 'smartphones';
  }
  const cleaned = raw.replace(CONTROL_CHAR_RE, '').toLowerCase().trim();
  if (VALID_CATEGORY_SET.has(cleaned)) {
    return cleaned as CanonicalCategorySlug;
  }
  return 'smartphones';
}

function hasFinitePositiveScore(score: number | null | undefined): boolean {
  return typeof score === 'number' && Number.isFinite(score) && score > 0;
}

function hasAuthenticUserRating(
  userScore5: number | null | undefined,
  authenticCount: number | null | undefined
): boolean {
  return (
    hasFinitePositiveScore(userScore5) &&
    typeof authenticCount === 'number' &&
    Number.isFinite(authenticCount) &&
    authenticCount > 0
  );
}

function resolveUserEmptyCopy(
  authenticCount: number | null | undefined,
  noReviewsCopy: string,
  unratedCopy: string
): string {
  return typeof authenticCount === 'number' &&
    Number.isFinite(authenticCount) &&
    authenticCount > 0
    ? unratedCopy
    : noReviewsCopy;
}

interface HubCompareEntry {
  readonly token: string;
  readonly variantSlug: string;
}

function buildHubCompareEntries(
  preview: Pick<LeaderboardHubCategoryPreview, 'items'>,
  itemSlugBySlug?: Readonly<Record<string, string>> | null,
  limit = 3
): HubCompareEntry[] {
  const seen = new Set<string>();
  const out: HubCompareEntry[] = [];
  if (limit <= 0) return out;
  for (const item of preview.items) {
    const rawSlug = item.slug?.trim() ?? '';
    if (!rawSlug) continue;
    const mappedSlug =
      itemSlugBySlug && Object.hasOwn(itemSlugBySlug, rawSlug)
        ? itemSlugBySlug[rawSlug]
        : undefined;
    const canonical = (mappedSlug || item.itemSlug || rawSlug).trim();
    const key = (canonical || rawSlug).toLowerCase();
    if (!key || seen.has(key)) continue;

    let token = itemSlugBySlug === null ? rawSlug : canonical || rawSlug;
    const hasExplicitItemSlug =
      itemSlugBySlug !== null &&
      Boolean(item.itemSlug || (mappedSlug && mappedSlug !== rawSlug));
    const isConfirmedDefault = Boolean(
      item.defaultVariantId && item.id && item.id === item.defaultVariantId
    );
    if (
      hasExplicitItemSlug &&
      !isConfirmedDefault &&
      (Number(item.variantCount) > 1 ||
        Boolean(item.defaultVariantId && item.id))
    ) {
      const rawKey =
        typeof item.variantKey === 'string'
          ? item.variantKey.trim().toLowerCase()
          : '';
      const pinned = rawKey ? `${canonical}@${rawKey}` : '';
      token = pinned && COMPARE_PIN_RE.test(pinned) ? pinned : rawSlug || token;
    }

    if (!token) continue;
    seen.add(key);
    out.push({ token, variantSlug: rawSlug });
    if (out.length >= limit) break;
  }
  return out;
}

function buildHubCompareHref(
  entries: readonly HubCompareEntry[],
  category: CanonicalCategorySlug
): string {
  const slugs = entries
    .map(({ token }) => encodeURIComponent(token).replace(/%40/gi, '@'))
    .join(',');
  const fallbacks = new URLSearchParams();
  const needsFallback = entries.some(({ token, variantSlug }) => {
    const { slug, variantKey } = parseCompareToken(token);
    const master = variantSlug.toLowerCase();
    if (!variantKey) return master !== slug;
    return (
      variantKey === 'standard' ||
      slug.endsWith(`-${variantKey}`) ||
      `${slug}-${variantKey}` !== master
    );
  });
  if (needsFallback) {
    for (const { token, variantSlug } of entries) {
      if (token !== variantSlug) {
        fallbacks.set(`variant.${token.toLowerCase()}`, variantSlug);
      }
    }
  }
  const href = `/compare?cat=${category}&slugs=${slugs}`;
  return fallbacks.size ? `${href}&${fallbacks}` : href;
}

type TranslateFn = ReturnType<typeof useTranslations<'leaderboard'>>;

function buildHubCategoryTabs(t: TranslateFn): ReadonlyArray<{
  slug: CanonicalCategorySlug;
  iconName: LeaderboardIconName;
  label: string;
}> {
  return [
    { slug: 'smartphones', iconName: 'phone', label: t('tabSmartphones') },
    { slug: 'tablets', iconName: 'tablet', label: t('tabTablets') },
    { slug: 'laptops', iconName: 'laptop', label: t('tabLaptops') },
    {
      slug: 'smartwatches',
      iconName: 'smartwatch',
      label: t('tabSmartwatches'),
    },
    { slug: 'earbuds', iconName: 'earbuds', label: t('tabEarbuds') },
    { slug: 'tvs', iconName: 'tv', label: t('tabTvs') },
    {
      slug: 'air-conditioners',
      iconName: 'snow',
      label: t('tabAirConditioners'),
    },
    {
      slug: 'refrigerators',
      iconName: 'boxSeam',
      label: t('tabRefrigerators'),
    },
    {
      slug: 'washing-machines',
      iconName: 'droplet',
      label: t('tabWashingMachines'),
    },
    { slug: 'air-purifiers', iconName: 'wind', label: t('tabAirPurifiers') },
    { slug: 'bank-savings', iconName: 'bank', label: t('tabBankSavings') },
    {
      slug: 'internet-telecom',
      iconName: 'wifi',
      label: t('tabInternetTelecom'),
    },
    { slug: 'supplements', iconName: 'capsule', label: t('tabSupplements') },
    { slug: 'cosmetics', iconName: 'stars', label: t('tabCosmetics') },
    { slug: 'mother-baby', iconName: 'heartPulse', label: t('tabMotherBaby') },
    { slug: 'restaurants', iconName: 'forkKnife', label: t('tabRestaurants') },
    { slug: 'cafes', iconName: 'cupHot', label: t('tabCafes') },
    { slug: 'hotels', iconName: 'building', label: t('tabHotels') },
    { slug: 'homestays', iconName: 'houseHeart', label: t('tabHomestays') },
    {
      slug: 'dental-clinics',
      iconName: 'hospital',
      label: t('tabDentalClinics'),
    },
    {
      slug: 'gyms-fitness',
      iconName: 'personArmsUp',
      label: t('tabGymsFitness'),
    },
    {
      slug: 'spas-aesthetics',
      iconName: 'stars',
      label: t('tabSpasAesthetics'),
    },
    {
      slug: 'english-centers',
      iconName: 'mortarboard',
      label: t('tabEnglishCenters'),
    },
    {
      slug: 'credit-cards',
      iconName: 'creditCard2Front',
      label: t('tabCreditCards'),
    },
    { slug: 'monitors', iconName: 'display', label: t('tabMonitors') },
    { slug: 'cameras', iconName: 'camera', label: t('tabCameras') },
    { slug: 'vps-hosting', iconName: 'server', label: t('tabVpsHosting') },
    {
      slug: 'real-estate-projects',
      iconName: 'buildings',
      label: t('tabRealEstateProjects'),
    },
    {
      slug: 'real-estate-developers',
      iconName: 'building',
      label: t('tabRealEstateDevelopers'),
    },
    {
      slug: 'real-estate-contractors',
      iconName: 'hammer',
      label: t('tabRealEstateContractors'),
    },
    {
      slug: 'property-management',
      iconName: 'clipboardCheck',
      label: t('tabPropertyManagement'),
    },
    { slug: 'chains', iconName: 'shop', label: t('tabChains') },
    { slug: 'banks', iconName: 'bank', label: t('tabBanks') },
    { slug: 'bank-branches', iconName: 'bank', label: t('tabBankBranches') },
    {
      slug: 'hosting-providers',
      iconName: 'server',
      label: t('tabHostingProviders'),
    },
    {
      slug: 'telecom-providers',
      iconName: 'wifi',
      label: t('tabTelecomProviders'),
    },
    {
      slug: 'hospitals-clinics',
      iconName: 'hospital',
      label: t('tabHospitalsClinics'),
    },
    { slug: 'schools', iconName: 'mortarboard', label: t('tabSchools') },
  ];
}

function HubUrlWatcher({
  onEnterDetail,
}: {
  readonly onEnterDetail: (cat: CanonicalCategorySlug) => void;
}) {
  const searchParams = useSearchParams();
  const rawCat = searchParams.get('cat') ?? searchParams.get('category');
  const rawCrit = searchParams.get('criterion');
  const rawPreset = searchParams.get('preset') ?? searchParams.get('persona');
  const rawWeights = searchParams.get('weights');
  const parsedSegment = parseLeaderboardSegmentParam(
    searchParams.get('segment')
  );
  const parsedBrandSlug = parseLeaderboardBrandParam(searchParams.get('brand'));

  const hasDetailIntent =
    (typeof rawCat === 'string' && rawCat.trim().length > 0) ||
    (typeof rawCrit === 'string' && rawCrit.trim().length > 0) ||
    (typeof rawPreset === 'string' && rawPreset.trim().length > 0) ||
    (typeof rawWeights === 'string' && rawWeights.trim().length > 0) ||
    parsedSegment !== 'all' ||
    parsedBrandSlug !== null;

  const targetCategory = hasDetailIntent
    ? normalizeHubCategoryParam(rawCat)
    : null;

  useEffect(() => {
    if (targetCategory) {
      onEnterDetail(targetCategory);
    }
  }, [targetCategory, onEnterDetail]);

  return null;
}

interface HubCardCopy {
  readonly trustNote: string;
  readonly viewFullBtn: string;
  readonly unratedShort: string;
  readonly noAuthenticReviews: string;
}

interface HubCategoryCardProps {
  readonly preview: LeaderboardHubCategoryPreview;
  readonly rank: number;
  readonly iconName: LeaderboardIconName;
  readonly catLabel: string;
  readonly itemCountLabel: string;
  readonly viewsShortLabel: string | null;
  readonly viewFullAriaLabel: string;
  readonly copy: HubCardCopy;
  readonly onSelectCategory: (cat: CanonicalCategorySlug) => void;
  readonly onPrefetchDetail: () => void;
}

const HubCategoryCard = memo(function HubCategoryCard({
  preview,
  rank,
  iconName,
  catLabel,
  itemCountLabel,
  viewsShortLabel,
  viewFullAriaLabel,
  copy,
  onSelectCategory,
  onPrefetchDetail,
}: HubCategoryCardProps) {
  const handleOpen = useCallback(() => {
    onSelectCategory(preview.slug);
  }, [onSelectCategory, preview.slug]);

  return (
    <article
      className={
        rank > 4
          ? `${styles.hubCard} ${styles.hubCardDeferred}`
          : styles.hubCard
      }
      data-testid={`hub-card-${preview.slug}`}
    >
      <div className={styles.hubCardHead}>
        <h3 className={styles.hubCardTitle}>
          <LeaderboardIcon
            name={iconName}
            aria-hidden="true"
            className="shrink-0"
          />
          <span>{catLabel}</span>
          <Badge variant="default" className="rate-tabular">
            {itemCountLabel}
          </Badge>
        </h3>
        <span
          className={`${
            rank <= 4 ? styles.hubCardRankMeta : styles.hubCardRankMetaMuted
          } rate-tabular`}
        >
          #{rank}
          {viewsShortLabel ? ` · ${viewsShortLabel}` : ''}
        </span>
      </div>

      <div className={styles.hubList}>
        {preview.items.map((item, itemIdx) => {
          const isPlaceCover =
            isPlaceCategorySlug(preview.slug) &&
            Boolean(item.thumbnail) &&
            !item.isLogoThumbnail &&
            !isLikelyLogoImageUrl(item.thumbnail);
          return (
            <div
              key={item.id ?? item.slug}
              className={styles.hubRow}
              data-testid="hub-item-row"
            >
              <span
                className={`${styles.hubRank} ${
                  itemIdx === 0 ? styles.hubRankTop : ''
                } rate-tabular`}
              >
                {itemIdx + 1}
              </span>
              <span
                className={
                  isPlaceCover
                    ? `${styles.hubThumbLink} ${styles.hubThumbLinkCover} overflow-hidden`
                    : styles.hubThumbLink
                }
                aria-hidden="true"
              >
                {item.thumbnail ? (
                  <ProductImage
                    loading="lazy"
                    decoding="async"
                    src={item.thumbnail}
                    resizeWidth={128}
                    alt=""
                    width={isPlaceCover ? 48 : 42}
                    height={isPlaceCover ? 48 : 42}
                    sizes="48px"
                    className={
                      isPlaceCover
                        ? 'h-full w-full object-cover'
                        : 'max-h-full max-w-full object-contain'
                    }
                    fallback={
                      <ImagePlaceholder category={preview.slug} size="fill" />
                    }
                  />
                ) : (
                  <ImagePlaceholder category={preview.slug} size="fill" />
                )}
              </span>
              <div className={styles.hubItemMain}>
                <IntentLink
                  href={resolveHubPreviewItemHref(preview.slug, item)}
                  data-slot="link"
                  className={styles.hubItemLink}
                >
                  <span className={styles.hubItemName}>{item.name}</span>
                </IntentLink>
                <div className={styles.hubItemMeta}>
                  {hasAuthenticUserRating(
                    item.userScore5,
                    item.authenticCount
                  ) ? (
                    <StarRating
                      value={item.userScore5}
                      count={item.authenticCount}
                      size="sm"
                      variant="single"
                      tone="auto"
                      emptyLabel={copy.unratedShort}
                    />
                  ) : !hasFinitePositiveScore(item.expertScore10) ? (
                    <span
                      className={styles.hubNoReviews}
                      data-testid="hub-no-authentic-reviews"
                    >
                      {resolveUserEmptyCopy(
                        item.authenticCount,
                        copy.noAuthenticReviews,
                        copy.unratedShort
                      )}
                    </span>
                  ) : null}
                  {hasFinitePositiveScore(item.expertScore10) && (
                    <ExpertStarRating
                      score10={item.expertScore10}
                      count={
                        item.expertReviewCount && item.expertReviewCount > 0
                          ? item.expertReviewCount
                          : undefined
                      }
                      size="sm"
                      variant="single"
                      compactLabel
                      isAutomatedBenchmark={
                        item.expertScoreOrigin === 'automated_benchmark'
                      }
                    />
                  )}
                </div>
              </div>
              {item.priceText && (
                <span
                  className={`${styles.hubPrice} rate-tabular whitespace-nowrap`}
                >
                  {item.priceText}
                </span>
              )}
            </div>
          );
        })}
      </div>

      <div className={styles.hubCardFoot}>
        <span>{copy.trustNote}</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-[44px] sm:min-h-9"
          onClick={handleOpen}
          onPointerEnter={onPrefetchDetail}
          onFocus={onPrefetchDetail}
          aria-label={viewFullAriaLabel}
          data-testid={`hub-open-${preview.slug}`}
        >
          <span>{copy.viewFullBtn}</span>
          <span aria-hidden="true">-&gt;</span>
        </Button>
      </div>
    </article>
  );
});

export interface LeaderboardHubShellProps {
  readonly products?: readonly ItemCatalogRow[];
  readonly categoryCounts?: Readonly<Record<string, number>>;
  readonly dealRadar?: CrossPlatformDealRadarResponse | null;
  readonly locale?: string;
  readonly filteredReviewCounts?: FilteredReviewCountsByMaster;
  readonly itemSlugBySlug?: Readonly<Record<string, string>>;
  readonly initialCategory?: CanonicalCategorySlug;
  readonly initialView?: 'hub' | 'category';
  readonly hubPreviews?: readonly LeaderboardHubCategoryPreview[];
  readonly hubTotalCount?: number;
  readonly hubViewCounts?: Readonly<Record<string, number>>;
  readonly initialWeightMode?: ActiveWeightMode;
  readonly initialCustomWeights?: CategoryCriterionWeights;
  readonly initialShowWeightSliders?: boolean;
  readonly initialPriceSegment?: LeaderboardPriceSegment;
  readonly initialBrand?: string;
}

/**
 * Lightweight Hub-first shell for /leaderboard (DOS/Rate#3868).
 * Renders the multi-leaderboard Hub directly with zero rules/engine/Radix-Select
 * dependencies and lazy-loads the full LeaderboardExplorer only when the user
 * drills into a category or visits a deep-link (?cat= / ?category= / ?criterion=).
 */
export default function LeaderboardHubShell(props: LeaderboardHubShellProps) {
  const {
    products = EMPTY_PRODUCTS,
    categoryCounts: categoryCountsProp,
    locale: localeProp,
    itemSlugBySlug,
    initialCategory = 'smartphones',
    initialView = 'hub',
    hubPreviews,
    hubTotalCount,
    hubViewCounts,
  } = props;

  const t = useTranslations('leaderboard');
  const intlLocale = useLocale();
  const locale = localeProp ?? intlLocale;
  const hasHub = Boolean(hubPreviews && hubPreviews.length > 0);

  const [detailActivated, setDetailActivated] = useState(
    () => !hasHub || initialView !== 'hub'
  );
  const [selectedCategory, setSelectedCategory] =
    useState<CanonicalCategorySlug>(initialCategory);
  const [hubQuery, setHubQuery] = useState('');
  const deferredHubQuery = useDeferredValue(hubQuery);
  const [showAllHub, setShowAllHub] = useState(false);
  const [loadedHubPreviews, setLoadedHubPreviews] = useState<
    readonly LeaderboardHubCategoryPreview[] | null
  >(null);
  const [loadingAllHub, setLoadingAllHub] = useState(false);
  const [hubLoadError, setHubLoadError] = useState(false);
  const [hubRetryTick, setHubRetryTick] = useState(0);

  const activeHubPreviews = loadedHubPreviews ?? hubPreviews;
  const needsMoreHubPreviews =
    loadedHubPreviews === null &&
    typeof hubTotalCount === 'number' &&
    Number.isFinite(hubTotalCount) &&
    hubTotalCount > (hubPreviews?.length ?? 0);
  const isHubQueryActive = normalizeCategorySearchText(hubQuery).length > 0;
  const shouldLoadAllHub = showAllHub || isHubQueryActive;
  const isEnLocale = locale.toLowerCase().startsWith('en');

  useEffect(() => {
    if (!needsMoreHubPreviews || !shouldLoadAllHub) {
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setHubLoadError(false);
    setLoadingAllHub(true);
    fetch(
      `/api/leaderboard-rows?view=hub&locale=${encodeURIComponent(locale)}`,
      {
        signal: controller.signal,
      }
    )
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{
          previews?: readonly LeaderboardHubCategoryPreview[];
        }>;
      })
      .then((data) => {
        if (cancelled) return;
        if (Array.isArray(data?.previews) && data.previews.length > 0) {
          setLoadedHubPreviews(data.previews);
          setHubLoadError(false);
        } else {
          setHubLoadError(true);
          setShowAllHub(false);
        }
      })
      .catch(() => {
        if (cancelled) return;
        // Reset showAllHub so the toggle never claims expanded with 8 boards.
        setHubLoadError(true);
        setShowAllHub(false);
      })
      .finally(() => {
        if (!cancelled) setLoadingAllHub(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
      setLoadingAllHub(false);
    };
  }, [needsMoreHubPreviews, shouldLoadAllHub, locale, hubRetryTick]);

  const handleEnterDetailFromUrl = useCallback((cat: CanonicalCategorySlug) => {
    setSelectedCategory(cat);
    setDetailActivated(true);
  }, []);

  const handlePrefetchDetail = useCallback(() => {
    void loadLeaderboardExplorer();
  }, []);

  const handleSelectCategory = useCallback((cat: CanonicalCategorySlug) => {
    if (typeof window !== 'undefined') {
      const nextUrl = `${window.location.pathname}?cat=${encodeURIComponent(cat)}`;
      window.history.replaceState(null, '', nextUrl);
    }
    setSelectedCategory(cat);
    setDetailActivated(true);
  }, []);

  const handleSelectHub = useCallback(() => {
    setHubQuery('');
  }, []);

  const categoryTabs = useMemo(() => buildHubCategoryTabs(t), [t]);

  const categoryCounts = useMemo(() => {
    const map = new Map<CanonicalCategorySlug, number>();
    if (categoryCountsProp) {
      for (const [slug, n] of Object.entries(categoryCountsProp)) {
        map.set(slug as CanonicalCategorySlug, n);
      }
      return map;
    }
    for (const p of products) {
      const cat = getMasterProductCategorySlug(p);
      map.set(cat, (map.get(cat) ?? 0) + 1);
    }
    return map;
  }, [categoryCountsProp, products]);

  const tabBySlug = useMemo(() => {
    const map = new Map<CanonicalCategorySlug, (typeof categoryTabs)[number]>();
    for (const tab of categoryTabs) {
      map.set(tab.slug, tab);
    }
    return map;
  }, [categoryTabs]);

  const viewCountBySlug = useMemo(() => {
    const map = new Map<CanonicalCategorySlug, number>();
    if (hubViewCounts) {
      for (const [slug, views] of Object.entries(hubViewCounts)) {
        if (Number.isFinite(views) && views > 0) {
          map.set(slug as CanonicalCategorySlug, views);
        }
      }
    }
    if (activeHubPreviews) {
      for (const preview of activeHubPreviews) {
        if (preview.viewCount && preview.viewCount > 0) {
          map.set(preview.slug, preview.viewCount);
        } else if (!map.has(preview.slug)) {
          map.set(preview.slug, 0);
        }
      }
    }
    return map;
  }, [activeHubPreviews, hubViewCounts]);

  const pickerOptions: CategoryPickerOption[] = useMemo(() => {
    return categoryTabs
      .filter((tab) =>
        isCategoryVisibleInDirectory(
          tab.slug,
          categoryCounts.get(tab.slug) ?? 0,
          selectedCategory
        )
      )
      .map((tab) => ({
        slug: tab.slug,
        iconName: tab.iconName,
        label: tab.label,
        count: categoryCounts.get(tab.slug) ?? 0,
        viewCount: viewCountBySlug.get(tab.slug) ?? 0,
      }));
  }, [categoryTabs, categoryCounts, selectedCategory, viewCountBySlug]);

  const hotCategories: CategoryPickerOption[] = useMemo(() => {
    if (hubPreviews && hubPreviews.length > 0) {
      const out: CategoryPickerOption[] = [];
      for (const preview of hubPreviews) {
        const tab = tabBySlug.get(preview.slug);
        if (!tab) continue;
        out.push({
          slug: preview.slug,
          iconName: tab.iconName,
          label: tab.label,
          count: preview.totalCount,
          viewCount: preview.viewCount ?? 0,
        });
        if (out.length >= 4) break;
      }
      if (out.length > 0) return out;
    }
    return pickerOptions.slice(0, 4);
  }, [hubPreviews, tabBySlug, pickerOptions]);

  const hasViewStats = useMemo(
    () =>
      (activeHubPreviews?.some((p) => (p.viewCount ?? 0) > 0) ?? false) ||
      Boolean(
        hubViewCounts && Object.values(hubViewCounts).some((v) => Number(v) > 0)
      ),
    [activeHubPreviews, hubViewCounts]
  );

  const pickerCopy: CategoryPickerPopoverCopy = useMemo(
    () => ({
      ariaLabel: t('categoryTabsAria'),
      popoverRegionAria: t('pickerRegionAria'),
      triggerLabel: t('pickerTriggerLabel'),
      allHubLabel: t('pickerAllHubLabel'),
      categoriesCountLabel: t('pickerCategoriesCount', {
        count: pickerOptions.length,
      }),
      searchPlaceholder: t('pickerSearchPlaceholder'),
      closeAria: t('pickerCloseAria'),
      mostViewedTitle: hasViewStats
        ? t('pickerMostViewedTitle')
        : t('pickerMostActiveTitle'),
      allHubBtn: t('pickerAllHubBtn'),
      emptySearch: t('pickerEmptySearch'),
      rankHint: hasViewStats
        ? t('pickerRankHintViews')
        : t('pickerRankHintActivity'),
      formatViewsShort: (viewsFormatted: string) =>
        t('pickerViewsShort', { views: viewsFormatted }),
      groupLabels: {
        tech: t('groupTech'),
        appliances: t('groupAppliances'),
        foodStays: t('groupFoodStays'),
        financeTelecom: t('groupFinanceTelecom'),
        healthEducation: t('groupHealthEducation'),
        realEstateLifestyle: t('groupRealEstateLifestyle'),
      },
    }),
    [t, pickerOptions.length, hasViewStats]
  );

  const hubCardCopy: HubCardCopy = useMemo(
    () => ({
      trustNote: t('hubTrustNote'),
      viewFullBtn: t('hubViewFullBtn'),
      unratedShort: t('unratedShort'),
      noAuthenticReviews: t('noAuthenticReviews'),
    }),
    [t]
  );

  const filteredHubPreviews = useMemo(() => {
    if (!activeHubPreviews || activeHubPreviews.length === 0) return [];
    const normalized = normalizeCategorySearchText(deferredHubQuery);
    if (!normalized) return activeHubPreviews;
    return activeHubPreviews.filter((preview) => {
      const tab = tabBySlug.get(preview.slug);
      const catHay = normalizeCategorySearchText(
        `${tab?.label ?? ''} ${preview.slug}`
      );
      if (catHay.includes(normalized)) return true;
      return preview.items.some((item) =>
        normalizeCategorySearchText(
          `${item.name} ${item.brand ?? ''}`
        ).includes(normalized)
      );
    });
  }, [activeHubPreviews, deferredHubQuery, tabBySlug]);

  const isHubFiltering =
    normalizeCategorySearchText(deferredHubQuery).length > 0;
  const knownHubTotal = isHubFiltering
    ? filteredHubPreviews.length
    : Math.max(
        filteredHubPreviews.length,
        needsMoreHubPreviews && typeof hubTotalCount === 'number'
          ? Math.trunc(hubTotalCount)
          : 0
      );
  const canToggleHubAll =
    !isHubFiltering && knownHubTotal > LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT;
  const isHubExpanded = showAllHub && !needsMoreHubPreviews;
  const visibleHubPreviews =
    canToggleHubAll && !isHubExpanded
      ? filteredHubPreviews.slice(0, LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT)
      : filteredHubPreviews;

  const hubHeaderCompare = useMemo(() => {
    for (const preview of filteredHubPreviews) {
      const entries = buildHubCompareEntries(preview, itemSlugBySlug, 3);
      if (entries.length >= 2) {
        const categoryLabel =
          tabBySlug.get(preview.slug)?.label ?? preview.slug;
        const label =
          entries.length >= 3
            ? t('compareTop3ShortBtn')
            : t('compareTop2ShortBtn');
        const ariaLabel = t('compareTopAria', {
          label,
          category: categoryLabel,
        });
        return {
          category: preview.slug,
          entries,
          label,
          ariaLabel,
        };
      }
    }
    return null;
  }, [filteredHubPreviews, itemSlugBySlug, tabBySlug, t]);

  if (detailActivated) {
    return (
      <Suspense
        fallback={
          <Card
            className="p-[24px] text-center text-[13px] text-fg-secondary"
            role="status"
            data-testid="leaderboard-detail-loading"
          >
            {t('categoryLoading')}
          </Card>
        }
      >
        <LazyLeaderboardExplorer
          {...props}
          hubPreviews={activeHubPreviews}
          products={products}
          initialView="category"
          initialCategory={selectedCategory}
        />
      </Suspense>
    );
  }

  return (
    <div>
      <Suspense fallback={null}>
        <HubUrlWatcher onEnterDetail={handleEnterDetailFromUrl} />
      </Suspense>

      <div data-testid="leaderboard-hub-view">
        <Card className="mb-[16px] p-[12px] shadow-xs md:px-[16px] md:py-[14px]">
          <div className={styles.hubToolbar}>
            <CategoryPickerPopover
              options={pickerOptions}
              hotCategories={hotCategories}
              activeCategory={null}
              showHubToggle={hasHub}
              locale={locale}
              copy={pickerCopy}
              onSelectCategory={handleSelectCategory}
              onSelectHub={handleSelectHub}
              onPrefetchCategory={handlePrefetchDetail}
            />
            <div className={styles.hubSearchWrap}>
              <LeaderboardIcon
                name="search"
                aria-hidden="true"
                className={styles.hubSearchIcon}
              />
              <Input
                type="search"
                value={hubQuery}
                onChange={(e) => setHubQuery(e.target.value)}
                placeholder={t('hubSearchPlaceholder')}
                aria-label={t('hubSearchPlaceholder')}
                className="min-h-[44px] pl-[36px] placeholder:text-fg-muted! sm:min-h-9"
                data-testid="leaderboard-hub-search"
              />
            </div>
          </div>
        </Card>

        <div className={styles.hubHeader}>
          <div className={styles.hubHeaderText}>
            <h2 className="m-[0px]! mb-[4px]! text-[20px]! leading-[1.35]! font-bold! text-fg-primary!">
              {t('hubSectionTitle')}
            </h2>
            <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
              {t('hubSectionSubtitle')}
            </p>
          </div>
          {hubHeaderCompare && (
            <div className={styles.hubHeaderAction}>
              <Button
                variant="primary"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                asChild
              >
                <IntentLink
                  href={buildHubCompareHref(
                    hubHeaderCompare.entries,
                    hubHeaderCompare.category
                  )}
                  aria-label={hubHeaderCompare.ariaLabel}
                  title={hubHeaderCompare.ariaLabel}
                  data-testid="leaderboard-hub-compare-top-cta"
                >
                  <LeaderboardIcon name="arrowLeftRight" aria-hidden="true" />
                  <span>{hubHeaderCompare.label}</span>
                </IntentLink>
              </Button>
            </div>
          )}
        </div>

        {visibleHubPreviews.length > 0 ? (
          <>
            <div className={styles.hubGrid} data-testid="leaderboard-hub-grid">
              {visibleHubPreviews.map((preview, idx) => {
                const tab = tabBySlug.get(preview.slug);
                const catIconName = tab?.iconName ?? 'folder2Open';
                const catLabel = tab?.label ?? preview.slug;
                const previewViews = preview.viewCount ?? 0;
                const viewsShortLabel =
                  previewViews > 0
                    ? t('pickerViewsShort', {
                        views: formatCompactViewCount(previewViews, locale),
                      })
                    : null;
                return (
                  <HubCategoryCard
                    key={preview.slug}
                    preview={preview}
                    rank={idx + 1}
                    iconName={catIconName}
                    catLabel={catLabel}
                    itemCountLabel={t('hubItemCount', {
                      count: preview.totalCount,
                    })}
                    viewsShortLabel={viewsShortLabel}
                    viewFullAriaLabel={t('hubViewFullAria', {
                      category: catLabel,
                    })}
                    copy={hubCardCopy}
                    onSelectCategory={handleSelectCategory}
                    onPrefetchDetail={handlePrefetchDetail}
                  />
                );
              })}
            </div>
            {canToggleHubAll && (
              <div
                className="mt-[20px] flex flex-col items-center gap-[8px]"
                data-testid="leaderboard-hub-show-all-wrap"
              >
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-[44px] min-w-[220px] px-[20px] text-[14px] font-semibold"
                  aria-expanded={isHubExpanded}
                  aria-busy={loadingAllHub || undefined}
                  onClick={() => {
                    if (hubLoadError) {
                      setHubLoadError(false);
                      setShowAllHub(true);
                      setHubRetryTick((n) => n + 1);
                    } else {
                      setShowAllHub((prev) => !prev);
                    }
                  }}
                  data-testid="leaderboard-hub-show-all-btn"
                >
                  {loadingAllHub
                    ? t('categoryLoading')
                    : formatLeaderboardHubExpandLabel(
                        knownHubTotal,
                        isHubExpanded,
                        locale
                      )}
                </Button>
                {hubLoadError && (
                  <p
                    role="alert"
                    className="m-[0px]! text-[13px] text-fg-secondary"
                    data-testid="leaderboard-hub-load-error"
                  >
                    {isEnLocale
                      ? 'Could not load remaining leaderboards. Tap to retry.'
                      : 'Chưa tải được các bảng xếp hạng còn lại. Nhấn để thử lại.'}
                  </p>
                )}
              </div>
            )}
            {isHubFiltering && needsMoreHubPreviews && loadingAllHub && (
              <div
                className="mt-[16px] text-center text-[13px] text-fg-secondary"
                role="status"
                data-testid="leaderboard-hub-loading-more"
              >
                {t('categoryLoading')}
              </div>
            )}
            {isHubFiltering &&
              needsMoreHubPreviews &&
              !loadingAllHub &&
              hubLoadError && (
                <div
                  className="mt-[16px] flex flex-col items-center gap-[8px] text-center text-[13px] text-fg-secondary"
                  role="alert"
                  data-testid="leaderboard-hub-load-error"
                >
                  <span>
                    {isEnLocale
                      ? 'Showing partial results. Could not load all leaderboards.'
                      : 'Đang hiển thị kết quả một phần. Chưa tải được toàn bộ bảng xếp hạng.'}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-[44px] sm:min-h-9"
                    onClick={() => setHubRetryTick((n) => n + 1)}
                    data-testid="leaderboard-hub-retry-btn"
                  >
                    {isEnLocale ? 'Retry' : 'Thử lại'}
                  </Button>
                </div>
              )}
          </>
        ) : needsMoreHubPreviews && loadingAllHub ? (
          <Card
            className="p-[24px] text-center text-[13px] text-fg-secondary"
            role="status"
            data-testid="leaderboard-hub-loading-more"
          >
            {t('categoryLoading')}
          </Card>
        ) : needsMoreHubPreviews && hubLoadError ? (
          <Card
            className="flex flex-col items-center gap-[10px] p-[24px] text-center text-[13px] text-fg-secondary"
            role="alert"
            data-testid="leaderboard-hub-load-error"
          >
            <span>
              {isEnLocale
                ? 'Could not load all leaderboards to search.'
                : 'Chưa tải được toàn bộ bảng xếp hạng để tìm kiếm.'}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-[44px] sm:min-h-9"
              onClick={() => setHubRetryTick((n) => n + 1)}
              data-testid="leaderboard-hub-retry-btn"
            >
              {isEnLocale ? 'Retry' : 'Thử lại'}
            </Button>
          </Card>
        ) : (
          <Card className="p-[24px] text-center text-[13px] text-fg-secondary">
            {t('hubEmptyFilter')}
          </Card>
        )}
      </div>
    </div>
  );
}
