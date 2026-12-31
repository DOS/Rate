// Route-scoped CSS for /compare (loaded by both this SSR facade and the lazy
// CompareWorkspace chunk so initial paint matches interactive layout with 0 CLS).
import '@/app/style/responsive-table.css';
import { useId } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import {
  applyCategorySpecTemplate,
  getRatingUseCasePresetLabel,
} from '@repo/shared-data/rules';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import { IntentLink } from '@/components/elementary/IntentLink';
import ProductImage from '@/components/elementary/ProductImage';
import StarRating from '@/components/elementary/StarRating';
import ThumbImage from '@/components/elementary/ThumbImage';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { TableContainer } from '@/components/ui/table';
import {
  buildAiDealHuntBridgeHref,
  getAiDealHuntCopy,
} from '@/lib/ai-deal-hunt-bridge';
import { buildWatchlistComboHref } from '@/lib/combo-cart-links';
import {
  isRecordAutomatedBenchmarkOnly,
  readExpertReviewCount,
} from '@/lib/expert-citations';
import {
  resolveCompareBatteryMah,
  resolveCompareMemoryScore,
  resolveCompareRamGb,
  resolveCompareStorageGb,
} from '@/lib/compare-spec-extractors';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  versusHref,
} from '@/lib/item-compare';
import { catalogRowSlug, type ItemCatalogRow } from '@/lib/item-directory';
import {
  buildPopular1v1BattlesForCategory,
  rankMasterProductsForLeaderboard,
} from '@/lib/leaderboard-engine';
import {
  formatListingPrice,
  formatNumber,
  formatPriceVnd,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import { masterSiblingKeyPrefix } from '@/lib/product-variant-links';
import {
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  getMasterProductHref,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isServiceCategorySlug,
  parseFiniteNumericSpec,
  productImageUrl,
  resolveCompareEffectiveUserRating,
  resolveEffectiveReviewCount,
  resolveListingPriceCurrency,
  resolveProductImageUrl,
  usableImageUrls,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-shell';
import {
  displayedScore5,
  formatStarsText,
  roundScore,
} from '@/lib/rating-display';
import { safeExternalHttpUrl } from '@/lib/seo';
import {
  availableCategoryUseCasePresets,
  scoredCategoryCriteriaForProducts,
} from '@/lib/use-case-weights';
import { buildCompareCategoryChips } from './category-chips';
import {
  INITIAL_VISIBLE_SPEC_ROWS,
  countCompareSummaryTiles,
  resolveCompareSummaryGridClass,
} from './compare-v5-helpers';
import { CompareIcon } from './CompareIcon';
import styles from './CompareWorkspace.module.css';
import { isPlainOrDelegatedRecord } from '@/lib/client-guards';

const MAX_COMPARE_ITEMS = 4;
const MAX_COMPARE_FALLBACK_IMAGES = 6;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const PATH_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/;
const RESERVED_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

type CompareTranslator = ReturnType<typeof useTranslations<'compare'>>;

export interface CompareHubSsrFacadeProps {
  readonly initialProducts: readonly MasterProduct[];
  readonly catalogCandidates: readonly MasterProduct[];
  readonly initialCategory?: CanonicalCategorySlug;
  readonly hasExplicitSlugs?: boolean;
  readonly hasExplicitEmpty?: boolean;
  readonly locale?: string;
  readonly itemSlugBySlug?: Readonly<Record<string, string>>;
}

function stripUnsafeTextChars(raw: string): string {
  return raw.replace(LONE_SURROGATE_RE, '').replace(CONTROL_CHARS_RE, '');
}

/**
 * Validates root-relative internal paths so the SSR facade never emits
 * protocol-relative, backslash, traversal, or control-character hrefs.
 */
export function safeCompareInternalHref(
  raw: unknown,
  fallback = '/compare'
): string {
  if (typeof raw !== 'string') return fallback;
  if (HAS_LONE_SURROGATE_RE.test(raw)) return fallback;
  const cleaned = stripUnsafeTextChars(raw).trim();
  if (
    !cleaned ||
    cleaned.length > 2048 ||
    !cleaned.startsWith('/') ||
    cleaned.startsWith('//') ||
    cleaned.startsWith('/\\') ||
    cleaned.includes('\\') ||
    PATH_TRAVERSAL_RE.test(cleaned)
  ) {
    return fallback;
  }
  return cleaned;
}

/**
 * Sanitizes product media URLs for the SSR facade: permits safe root-relative
 * local assets (`/img/...`) and public http/https URLs verified by
 * `safeExternalHttpUrl`, rejecting unsafe schemes, credentials, and private IPs.
 */
export function safeCompareMediaUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  if (HAS_LONE_SURROGATE_RE.test(raw)) return '';
  const cleaned = stripUnsafeTextChars(raw).trim();
  if (!cleaned || cleaned.length > 2048) return '';
  if (cleaned.startsWith('/')) {
    if (
      cleaned.startsWith('//') ||
      cleaned.startsWith('/\\') ||
      cleaned.includes('\\') ||
      PATH_TRAVERSAL_RE.test(cleaned)
    ) {
      return '';
    }
    return cleaned;
  }
  return safeExternalHttpUrl(cleaned) ?? '';
}

/**
 * Collects distinct, sanitized secondary stored image URLs for a compare
 * product, excluding the already-selected primary thumbnail so ProductImage
 * can try stored fallbacks before rendering ImagePlaceholder.
 */
export function compareProductFallbackSrcs(
  product: Pick<MasterProduct, 'thumbnail' | 'images'>,
  primarySrc: string | null | undefined,
  maxFallbacks = MAX_COMPARE_FALLBACK_IMAGES
): string[] | undefined {
  const cap =
    typeof maxFallbacks === 'number' &&
    Number.isFinite(maxFallbacks) &&
    maxFallbacks > 0
      ? Math.floor(maxFallbacks)
      : 0;
  if (cap === 0) return undefined;

  const primary = safeCompareMediaUrl(primarySrc);
  const seen = new Set<string>();
  const out: string[] = [];

  const consider = (raw: unknown): void => {
    if (out.length >= cap) return;
    const url = safeCompareMediaUrl(raw);
    if (!url || seen.has(url)) return;
    seen.add(url);
    if (primary && url === primary) return;
    out.push(url);
  };

  if (isPlainOrDelegatedRecord(product)) {
    consider(readOwnField(product, 'thumbnail'));
    const images = readOwnField(product, 'images');
    if (Array.isArray(images)) {
      for (const img of usableImageUrls(images)) {
        consider(img);
        if (out.length >= cap) break;
      }
    }
  }

  return out.length > 0 ? out : undefined;
}

function readOwnField(obj: Record<string, unknown>, key: string): unknown {
  if (RESERVED_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function lookupOwnSlug(
  map: Readonly<Record<string, string>> | null | undefined,
  slug: string
): string | undefined {
  if (!map || !slug || RESERVED_KEYS.has(slug) || !Object.hasOwn(map, slug)) {
    return undefined;
  }
  const val = map[slug];
  return typeof val === 'string' && val ? val : undefined;
}

function setOwnSlug(
  map: Record<string, string>,
  slug: string,
  value: string
): void {
  if (!slug || RESERVED_KEYS.has(slug)) return;
  map[slug] = value;
}

function isSameItem(
  slugA: string,
  slugB: string,
  versusSlugMap?: Readonly<Record<string, string>> | null
): boolean {
  if (!slugA || !slugB) return false;
  if (slugA.toLowerCase() === slugB.toLowerCase()) return true;
  const resolveSide = (slug: string) => {
    const mapped = lookupOwnSlug(versusSlugMap, slug);
    return mapped && !mapped.toLowerCase().includes('-vs-') ? mapped : slug;
  };
  if (resolveSide(slugA).toLowerCase() === resolveSide(slugB).toLowerCase()) {
    return true;
  }
  const rawA = lookupOwnSlug(versusSlugMap, slugA);
  const rawB = lookupOwnSlug(versusSlugMap, slugB);
  return Boolean(rawA && rawB && rawA.toLowerCase() === rawB.toLowerCase());
}

function isValidVersusPair(
  slugA: string,
  slugB: string,
  versusSlugMap?: Readonly<Record<string, string>> | null
): boolean {
  if (!slugA || !slugB) return false;
  if (isSameItem(slugA, slugB, versusSlugMap)) return false;
  if (
    lookupOwnSlug(versusSlugMap, slugA)?.toLowerCase().includes('-vs-') ||
    lookupOwnSlug(versusSlugMap, slugB)?.toLowerCase().includes('-vs-')
  ) {
    return false;
  }
  const resolveSide = (slug: string) => {
    const mapped = lookupOwnSlug(versusSlugMap, slug);
    return mapped && !mapped.toLowerCase().includes('-vs-') ? mapped : slug;
  };
  const [first, second] = canonicalVersusOrder(
    resolveSide(slugA),
    resolveSide(slugB)
  );
  return Boolean(
    first &&
    second &&
    first.toLowerCase() !== second.toLowerCase() &&
    isParseableVersusPair(first.toLowerCase(), second.toLowerCase())
  );
}

function dedupeByItem<T extends { slug: string }>(
  rows: readonly T[],
  versusSlugMap?: Readonly<Record<string, string>> | null
): T[] {
  const kept: T[] = [];
  for (const row of rows) {
    if (!row || typeof row.slug !== 'string' || !row.slug) continue;
    if (
      kept.some((existing) =>
        isSameItem(existing.slug, row.slug, versusSlugMap)
      )
    ) {
      continue;
    }
    kept.push(row);
  }
  return kept;
}

function buildVersusSlugMap(
  rows: readonly MasterProduct[],
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): Record<string, string> | undefined {
  const map = Object.create(null) as Record<string, string>;
  const explicitRowItemSlugs = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row.slug !== 'string' || !row.slug) continue;
    const itemRow = row as ItemCatalogRow;
    if (typeof itemRow.item_slug === 'string' && itemRow.item_slug) {
      setOwnSlug(map, row.slug, itemRow.item_slug);
      explicitRowItemSlugs.add(row.slug);
    }
  }
  if (itemSlugBySlug) {
    for (const [slug, itemSlug] of Object.entries(itemSlugBySlug)) {
      if (slug && typeof itemSlug === 'string' && itemSlug) {
        setOwnSlug(map, slug, itemSlug);
      }
    }
  }

  const itemModeActive = itemSlugBySlug != null || Object.keys(map).length > 0;
  if (itemModeActive) {
    const prefixItemSlugs = new Map<string, Set<string>>();
    for (const row of rows) {
      if (!row?.slug) continue;
      const mapped = lookupOwnSlug(map, row.slug);
      if (!mapped) continue;
      const isGenuineItemSlug =
        mapped !== row.slug || explicitRowItemSlugs.has(row.slug);
      if (!isGenuineItemSlug) continue;
      const prefix = masterSiblingKeyPrefix(row.model_key);
      if (!prefix) continue;
      let set = prefixItemSlugs.get(prefix);
      if (!set) {
        set = new Set<string>();
        prefixItemSlugs.set(prefix, set);
      }
      set.add(mapped);
    }
    for (const row of rows) {
      if (!row?.slug || lookupOwnSlug(map, row.slug)) continue;
      const prefix = masterSiblingKeyPrefix(row.model_key);
      const set = prefix ? prefixItemSlugs.get(prefix) : undefined;
      if (set && set.size === 1) {
        setOwnSlug(map, row.slug, [...set][0]!);
      }
    }
  }

  return itemSlugBySlug != null || Object.keys(map).length > 0
    ? map
    : undefined;
}

function getEffectiveRating(p: MasterProduct): number {
  return resolveCompareEffectiveUserRating(p);
}

function shownRating(p: MasterProduct): number {
  return displayedScore5(getEffectiveRating(p));
}

function scaleExpertRating5(
  p: Pick<MasterProduct, 'expert_rating'>
): number | null {
  if (!isPlainOrDelegatedRecord(p)) return null;
  const num = parseFiniteNumericSpec(readOwnField(p, 'expert_rating'));
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  const scaled5 = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  if (!Number.isFinite(scaled5) || scaled5 <= 0 || scaled5 > 5) return null;
  return Object.is(scaled5, -0) ? 0 : scaled5;
}

function resolveExpertRating5Shown(
  p: Pick<MasterProduct, 'expert_rating'>
): number | null {
  const scaled5 = scaleExpertRating5(p);
  if (scaled5 == null) return null;
  const rounded = displayedScore5(scaled5);
  return Object.is(rounded, -0) ? 0 : rounded;
}

function resolveExpertRating5(
  p: Pick<MasterProduct, 'expert_rating'>
): number | null {
  const scaled5 = scaleExpertRating5(p);
  if (scaled5 == null) return null;
  const rounded = roundScore(scaled5, 2);
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isOrganizationEntity(
  product: MasterProduct | null | undefined
): boolean {
  if (!product) return false;
  if (product.entity_type === 'organization') return true;
  return isOrganizationCategorySlug(getMasterProductCategorySlug(product));
}

function isPlaceEntity(product: MasterProduct | null | undefined): boolean {
  if (!product) return false;
  if (product.entity_type === 'place') return true;
  if (isOrganizationEntity(product)) return false;
  return isPlaceCategorySlug(getMasterProductCategorySlug(product));
}

function sanitizePriceVnd(value: unknown, currency?: string | null): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  let num: number;
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return 0;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return 0;
    }
    num = Number(trimmed);
  } else {
    num = value;
  }
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  const normalized = sanitizeCurrencyPriceValue(num, currency);
  return normalized > 0 && normalized <= MAX_VALID_VND_PRICE ? normalized : 0;
}

function formatPrice(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const safe = sanitizePriceVnd(value, currency);
  if (safe <= 0) return '-';
  return currency || categorySlug
    ? formatListingPrice(safe, currency ?? 'VND', locale, { categorySlug })
    : formatPriceVnd(safe, locale);
}

function sanitizeMerchantCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.min(Math.floor(value), 9_999);
}

function pickHighestRated(
  products: readonly MasterProduct[]
): MasterProduct | null {
  const byRating = products
    .filter((p) => shownRating(p) > 0)
    .sort((a, b) => shownRating(b) - shownRating(a));
  const [first, second] = byRating;
  if (!first) return null;
  if (second && shownRating(second) === shownRating(first)) return null;
  return first;
}

function pickLowestPrice(
  products: readonly MasterProduct[]
): MasterProduct | null {
  const byPrice = products
    .filter((p) => {
      if (isOrganizationEntity(p)) return false;
      const catSlug = getMasterProductCategorySlug(p);
      const cur = resolveListingPriceCurrency({
        categorySlug: catSlug,
        metadata: p.metadata,
      });
      return sanitizePriceVnd(p.min_price, cur) > 0;
    })
    .sort((a, b) => {
      const aCur = resolveListingPriceCurrency({
        categorySlug: getMasterProductCategorySlug(a),
        metadata: a.metadata,
      });
      const bCur = resolveListingPriceCurrency({
        categorySlug: getMasterProductCategorySlug(b),
        metadata: b.metadata,
      });
      return (
        sanitizePriceVnd(a.min_price, aCur) -
        sanitizePriceVnd(b.min_price, bCur)
      );
    });
  const [first, second] = byPrice;
  if (!first) return null;
  const firstPrice = sanitizePriceVnd(
    first.min_price,
    resolveListingPriceCurrency({
      categorySlug: getMasterProductCategorySlug(first),
      metadata: first.metadata,
    })
  );
  if (second) {
    const secondPrice = sanitizePriceVnd(
      second.min_price,
      resolveListingPriceCurrency({
        categorySlug: getMasterProductCategorySlug(second),
        metadata: second.metadata,
      })
    );
    if (secondPrice === firstPrice) return null;
  }
  return first;
}

function pickHighestMemory(
  products: readonly MasterProduct[]
): MasterProduct | null {
  const byMem = products
    .filter((p) => (resolveCompareMemoryScore(p) ?? 0) > 0)
    .sort(
      (a, b) =>
        (resolveCompareMemoryScore(b) ?? 0) -
        (resolveCompareMemoryScore(a) ?? 0)
    );
  const [first, second] = byMem;
  if (!first) return null;
  if (
    second &&
    (resolveCompareMemoryScore(second) ?? 0) ===
      (resolveCompareMemoryScore(first) ?? 0)
  ) {
    return null;
  }
  return first;
}

function pickBestBattery(
  products: readonly MasterProduct[]
): MasterProduct | null {
  const byBattery = products
    .filter((p) => (resolveCompareBatteryMah(p) ?? 0) > 0)
    .sort(
      (a, b) =>
        (resolveCompareBatteryMah(b) ?? 0) - (resolveCompareBatteryMah(a) ?? 0)
    );
  const [first, second] = byBattery;
  if (!first) return null;
  if (
    second &&
    (resolveCompareBatteryMah(second) ?? 0) ===
      (resolveCompareBatteryMah(first) ?? 0)
  ) {
    return null;
  }
  return first;
}

function resolveProductHref(
  p: MasterProduct,
  versusSlugMap?: Readonly<Record<string, string>> | null
): string {
  const colCatSlug = getMasterProductCategorySlug(p);
  const rawHref = getMasterProductHref({
    ...p,
    slug:
      lookupOwnSlug(versusSlugMap, p.slug) ||
      catalogRowSlug(p as ItemCatalogRow),
    metadata: {
      ...(p.metadata &&
      typeof p.metadata === 'object' &&
      !Array.isArray(p.metadata)
        ? p.metadata
        : {}),
      category_slug: colCatSlug,
    },
  });
  return safeCompareInternalHref(rawHref, `/${colCatSlug}`);
}

function resolvePopularBattles(
  catalogCandidates: readonly MasterProduct[],
  category: CanonicalCategorySlug,
  versusSlugMap?: Readonly<Record<string, string>> | null,
  maxPairs = 3
) {
  const mergedMap =
    buildVersusSlugMap(catalogCandidates, versusSlugMap) ??
    (Object.create(null) as Record<string, string>);
  const ranked = rankMasterProductsForLeaderboard([...catalogCandidates], {
    category,
    criterion: 'combined',
  });
  const seenItems = new Set<string>();
  const uniqueItemCandidates: MasterProduct[] = [];
  for (const entry of ranked) {
    const slug = entry.product.slug;
    if (!slug) continue;
    const mappedItem = lookupOwnSlug(mergedMap, slug);
    if (mappedItem && mappedItem.toLowerCase().includes('-vs-')) continue;
    const itemKey = (mappedItem || slug).toLowerCase();
    if (seenItems.has(itemKey)) continue;
    seenItems.add(itemKey);
    uniqueItemCandidates.push(
      mappedItem && mappedItem !== slug
        ? ({ ...entry.product, item_slug: mappedItem } as MasterProduct)
        : entry.product
    );
  }
  const rawBattles = buildPopular1v1BattlesForCategory(
    uniqueItemCandidates,
    category,
    20
  );
  const seenHrefs = new Set<string>();
  const resolved: typeof rawBattles = [];
  for (const battle of rawBattles) {
    const slugA = battle.productA.slug;
    const slugB = battle.productB.slug;
    if (!isValidVersusPair(slugA, slugB, mergedMap)) continue;
    const href = safeCompareInternalHref(
      versusHref(slugA, slugB, mergedMap),
      ''
    );
    if (!href) continue;
    const nextVersusSlug = href.replace(/^\/compare\//, '');
    const hrefKey = href.toLowerCase();
    if (seenHrefs.has(hrefKey)) continue;
    seenHrefs.add(hrefKey);
    resolved.push({
      ...battle,
      versusSlug: nextVersusSlug,
      versusHref: href,
    });
    if (resolved.length >= maxPairs) break;
  }
  return resolved;
}

function buildCategoryTabs(t: CompareTranslator): Array<{
  slug: CanonicalCategorySlug;
  label: string;
  unitLabel: string;
}> {
  return [
    {
      slug: 'smartphones',
      label: t('catSmartphones'),
      unitLabel: t('catSmartphonesUnit'),
    },
    {
      slug: 'tablets',
      label: t('catTablets'),
      unitLabel: t('catTabletsUnit'),
    },
    {
      slug: 'laptops',
      label: t('catLaptops'),
      unitLabel: t('catLaptopsUnit'),
    },
    {
      slug: 'smartwatches',
      label: t('catSmartwatches'),
      unitLabel: t('catSmartwatchesUnit'),
    },
    {
      slug: 'earbuds',
      label: t('catEarbuds'),
      unitLabel: t('catEarbudsUnit'),
    },
    { slug: 'tvs', label: t('catTvs'), unitLabel: t('catTvsUnit') },
    {
      slug: 'air-conditioners',
      label: t('catAirConditioners'),
      unitLabel: t('catAirConditionersUnit'),
    },
    {
      slug: 'refrigerators',
      label: t('catRefrigerators'),
      unitLabel: t('catRefrigeratorsUnit'),
    },
    {
      slug: 'washing-machines',
      label: t('catWashingMachines'),
      unitLabel: t('catWashingMachinesUnit'),
    },
    {
      slug: 'air-purifiers',
      label: t('catAirPurifiers'),
      unitLabel: t('catAirPurifiersUnit'),
    },
    {
      slug: 'bank-savings',
      label: t('catBankSavings'),
      unitLabel: t('catBankSavingsUnit'),
    },
    {
      slug: 'internet-telecom',
      label: t('catInternetTelecom'),
      unitLabel: t('catInternetTelecomUnit'),
    },
    {
      slug: 'supplements',
      label: t('catSupplements'),
      unitLabel: t('catSupplementsUnit'),
    },
    {
      slug: 'cosmetics',
      label: t('catCosmetics'),
      unitLabel: t('catCosmeticsUnit'),
    },
    {
      slug: 'mother-baby',
      label: t('catMotherBaby'),
      unitLabel: t('catMotherBabyUnit'),
    },
    {
      slug: 'restaurants',
      label: t('catRestaurants'),
      unitLabel: t('catRestaurantsUnit'),
    },
    { slug: 'cafes', label: t('catCafes'), unitLabel: t('catCafesUnit') },
    { slug: 'hotels', label: t('catHotels'), unitLabel: t('catHotelsUnit') },
    {
      slug: 'homestays',
      label: t('catHomestays'),
      unitLabel: t('catHomestaysUnit'),
    },
    {
      slug: 'dental-clinics',
      label: t('catDentalClinics'),
      unitLabel: t('catDentalClinicsUnit'),
    },
    {
      slug: 'gyms-fitness',
      label: t('catGymsFitness'),
      unitLabel: t('catGymsFitnessUnit'),
    },
    {
      slug: 'spas-aesthetics',
      label: t('catSpasAesthetics'),
      unitLabel: t('catSpasAestheticsUnit'),
    },
    {
      slug: 'english-centers',
      label: t('catEnglishCenters'),
      unitLabel: t('catEnglishCentersUnit'),
    },
    {
      slug: 'credit-cards',
      label: t('catCreditCards'),
      unitLabel: t('catCreditCardsUnit'),
    },
    {
      slug: 'monitors',
      label: t('catMonitors'),
      unitLabel: t('catMonitorsUnit'),
    },
    {
      slug: 'cameras',
      label: t('catCameras'),
      unitLabel: t('catCamerasUnit'),
    },
    {
      slug: 'vps-hosting',
      label: t('catVpsHosting'),
      unitLabel: t('catVpsHostingUnit'),
    },
    {
      slug: 'real-estate-projects',
      label: t('catRealEstateProjects'),
      unitLabel: t('catRealEstateProjectsUnit'),
    },
    {
      slug: 'real-estate-developers',
      label: t('catRealEstateDevelopers'),
      unitLabel: t('catRealEstateDevelopersUnit'),
    },
    {
      slug: 'real-estate-contractors',
      label: t('catRealEstateContractors'),
      unitLabel: t('catRealEstateContractorsUnit'),
    },
    {
      slug: 'property-management',
      label: t('catPropertyManagement'),
      unitLabel: t('catPropertyManagementUnit'),
    },
    { slug: 'chains', label: t('catChains'), unitLabel: t('catChainsUnit') },
    { slug: 'banks', label: t('catBanks'), unitLabel: t('catBanksUnit') },
    {
      slug: 'bank-branches',
      label: t('catBankBranches'),
      unitLabel: t('catBankBranchesUnit'),
    },
    {
      slug: 'hosting-providers',
      label: t('catHostingProviders'),
      unitLabel: t('catHostingProvidersUnit'),
    },
    {
      slug: 'telecom-providers',
      label: t('catTelecomProviders'),
      unitLabel: t('catTelecomProvidersUnit'),
    },
    {
      slug: 'hospitals-clinics',
      label: t('catHospitalsClinics'),
      unitLabel: t('catHospitalsClinicsUnit'),
    },
    {
      slug: 'schools',
      label: t('catSchools'),
      unitLabel: t('catSchoolsUnit'),
    },
  ];
}

function cleanAriaLabel(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function countPopulatedDetailSpecKeys(
  products: readonly MasterProduct[]
): number {
  const keys = new Set<string>();
  for (const p of products) {
    if (isPlainOrDelegatedRecord(p.specifications)) {
      for (const [groupKey, groupVal] of Object.entries(p.specifications)) {
        if (RESERVED_KEYS.has(groupKey)) continue;
        if (isPlainOrDelegatedRecord(groupVal)) {
          for (const [fieldKey, fieldVal] of Object.entries(groupVal)) {
            if (RESERVED_KEYS.has(fieldKey)) continue;
            if (
              fieldVal !== null &&
              fieldVal !== undefined &&
              fieldVal !== ''
            ) {
              keys.add(`${groupKey}.${fieldKey}`);
            }
          }
        }
      }
    }
    if (keys.size === 0 && isPlainOrDelegatedRecord(p.key_specs)) {
      for (const [fieldKey, fieldVal] of Object.entries(p.key_specs)) {
        if (RESERVED_KEYS.has(fieldKey)) continue;
        if (fieldVal !== null && fieldVal !== undefined && fieldVal !== '') {
          keys.add(`key_specs.${fieldKey}`);
        }
      }
    }
  }
  return keys.size;
}

function computeBestNumeric(
  products: readonly MasterProduct[],
  getter: (p: MasterProduct) => number | null,
  higherIsBetter: boolean
): number | null {
  if (products.length < 2) return null;
  const nums = products
    .map((p) => getter(p))
    .filter((n): n is number => n !== null && !Number.isNaN(n));
  if (nums.length < 2) return null;
  if (new Set(nums).size <= 1) return null;
  return higherIsBetter ? Math.max(...nums) : Math.min(...nums);
}

/**
 * Pure Server Component SSR facade for `CompareWorkspace` on `/compare`
 * (DOS/Rate#4072).
 *
 * Mirrors the layout, CSS modules, ARIA hooks, 5-star User-before-Expert
 * ratings, popular 1v1 versus links, verdict summary, selected product cards,
 * and collapsed overview matrix of `CompareWorkspace` so default `/compare`
 * ships 0 B of `CompareWorkspace` JS until visitor interaction or deep-link
 * URL state requires full interactive hydration.
 */
export default function CompareHubSsrFacade({
  initialProducts,
  catalogCandidates,
  initialCategory = 'smartphones',
  hasExplicitSlugs = false,
  locale: localeProp,
  itemSlugBySlug,
}: CompareHubSsrFacadeProps) {
  const t = useTranslations('compare');
  const intlLocale = useLocale();
  const locale = localeProp ?? intlLocale;
  const specMatrixId = useId();
  const useCaseGroupLabelId = useId();

  const categoryTabs = buildCategoryTabs(t);
  const activeCategory: CanonicalCategorySlug =
    initialProducts.length > 0
      ? getMasterProductCategorySlug(initialProducts[0]!)
      : initialCategory;
  const activeCategoryMeta =
    categoryTabs.find((tab) => tab.slug === activeCategory) ?? categoryTabs[0]!;

  const versusSlugMap = buildVersusSlugMap(
    [...catalogCandidates, ...initialProducts],
    itemSlugBySlug
  );

  const sameCatInitial = initialProducts.filter(
    (p) => getMasterProductCategorySlug(p) === activeCategory
  );
  const baseProducts = hasExplicitSlugs
    ? sameCatInitial
    : dedupeByItem(sameCatInitial, versusSlugMap);
  const products = baseProducts.map((p) =>
    applyCategorySpecTemplate(activeCategory, p)
  );

  const categoryLockedCandidates = catalogCandidates.filter(
    (c) => getMasterProductCategorySlug(c) === activeCategory
  );
  const emptySeedDefaults = dedupeByItem(
    categoryLockedCandidates,
    versusSlugMap
  ).slice(0, 3);

  const categoryChips = buildCompareCategoryChips(
    categoryTabs,
    products,
    (p) => getMasterProductCategorySlug(p),
    activeCategory
  );
  const activeCategoryBasketCount =
    categoryChips.find((chip) => chip.slug === activeCategory)?.count ?? 0;

  const isNonRetailCategory =
    isOrganizationCategorySlug(activeCategory) ||
    isPlaceCategorySlug(activeCategory);

  const watchableProducts = products.filter((p) => !isOrganizationEntity(p));
  const comboCartAllowed =
    products.length >= 2 &&
    !isOrganizationCategorySlug(activeCategory) &&
    !isPlaceCategorySlug(activeCategory) &&
    !products.some((p) => isOrganizationEntity(p) || isPlaceEntity(p));
  const comboCartHref = comboCartAllowed
    ? buildWatchlistComboHref(
        products.map((p) => p.slug),
        { minItems: 2 }
      )
    : null;

  let dealHuntLowestPriceVnd = Number.POSITIVE_INFINITY;
  for (const p of watchableProducts) {
    const cur = resolveListingPriceCurrency({ master: p });
    if (cur !== 'VND') continue;
    const price = sanitizePriceVnd(p.min_price, cur);
    if (price > 0 && price < dealHuntLowestPriceVnd) {
      dealHuntLowestPriceVnd = price;
    }
  }
  const showCompareDealHunt =
    watchableProducts.length > 0 &&
    !isNonRetailCategory &&
    watchableProducts.some(
      (p) => resolveListingPriceCurrency({ master: p }) === 'VND'
    );
  const dealHuntCopy = showCompareDealHunt ? getAiDealHuntCopy(locale) : null;
  const dealHuntHref = showCompareDealHunt
    ? buildAiDealHuntBridgeHref({
        compareNames: watchableProducts.map((p) => p.name),
        categorySlug: activeCategory,
        lowestVerifiedPrice: Number.isFinite(dealHuntLowestPriceVnd)
          ? dealHuntLowestPriceVnd
          : null,
        currency: 'VND',
        locale,
      })
    : null;

  const scoredCompareCriteria = scoredCategoryCriteriaForProducts(
    activeCategory,
    products.map((p) => ({ product: p }))
  );
  const availableComparePresets = availableCategoryUseCasePresets(
    activeCategory,
    scoredCompareCriteria
  );
  const canWeighCompare =
    products.length >= 2 && availableComparePresets.length > 0;

  const popularBattles = resolvePopularBattles(
    catalogCandidates,
    activeCategory,
    versusSlugMap,
    3
  );

  const headToHeadSummary =
    products.length >= 2
      ? (() => {
          const bestRated = pickHighestRated(products);
          const lowestPrice = pickLowestPrice(products);
          const highestMemory = pickHighestMemory(products);
          const bestBattery = pickBestBattery(products);
          if (!bestRated && !lowestPrice && !highestMemory && !bestBattery) {
            return null;
          }
          return { bestRated, lowestPrice, highestMemory, bestBattery };
        })()
      : null;
  const summaryTileCount = countCompareSummaryTiles(headToHeadSummary);
  const summaryGridCls = resolveCompareSummaryGridClass(summaryTileCount);
  const isSingleSummaryTile = summaryTileCount === 1;

  const addSlotAriaLabel = cleanAriaLabel(
    t('addSameCategoryTitle', { unit: activeCategoryMeta.unitLabel })
  );
  const replaceVisibleLabel = cleanAriaLabel(t('replaceDeviceBtn'));

  const switchInputCls =
    "relative h-[24px] w-[44px] shrink-0 cursor-pointer appearance-none rounded-[9999px] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface transition-colors before:absolute before:top-[3px] before:left-[3px] before:h-[16px] before:w-[16px] before:rounded-[50%] before:bg-fg-secondary before:transition-transform before:content-[''] checked:border-brand checked:bg-brand checked:before:translate-x-[20px] checked:before:bg-brand-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring";
  const removeBtnCls =
    'inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] border-[0px] bg-[transparent] p-[0px] text-fg-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring';
  const removeDotCls = `rate-remove-dot ${styles.removeDot} inline-flex h-[24px] w-[24px] items-center justify-center rounded-[50%] text-[14px] leading-none`;
  const tdBaseCls =
    'border-[1px] border-solid border-border-subtle px-[12px] py-[10px] text-left align-middle text-[13px]';
  const tdLabelCls = `${tdBaseCls} bg-elevated text-left! font-semibold text-fg-secondary`;
  const tdWinnerCls = `${tdBaseCls} bg-status-good-bg font-bold text-status-good-fg`;

  const bestUserRating = computeBestNumeric(
    products,
    (p) => {
      const r = getEffectiveRating(p);
      return r > 0 ? shownRating(p) : null;
    },
    true
  );
  const bestExpertRating = computeBestNumeric(
    products,
    (p) => resolveExpertRating5Shown(p),
    true
  );
  const bestMinPrice = computeBestNumeric(
    products,
    (p) => {
      if (isOrganizationEntity(p)) return null;
      const cur = resolveListingPriceCurrency({
        categorySlug: getMasterProductCategorySlug(p),
        metadata: p.metadata,
      });
      const safe = sanitizePriceVnd(p.min_price, cur);
      return safe > 0 ? safe : null;
    },
    false
  );
  const bestMerchantCount = computeBestNumeric(
    products,
    (p) => sanitizeMerchantCount(p.merchant_count),
    true
  );
  const bestValuePerPoint = computeBestNumeric(
    products,
    (p) => {
      const catSlug = getMasterProductCategorySlug(p);
      const cur = resolveListingPriceCurrency({
        categorySlug: catSlug,
        metadata: p.metadata,
      });
      if (
        cur === 'PCT' ||
        isOrganizationEntity(p) ||
        isServiceCategorySlug(catSlug) ||
        isPlaceCategorySlug(catSlug)
      ) {
        return null;
      }
      const min = sanitizePriceVnd(p.min_price, cur);
      if (min <= 0) return null;
      const u = getEffectiveRating(p) > 0 ? getEffectiveRating(p) : null;
      const e = resolveExpertRating5(p);
      const combined5 =
        u != null && e != null ? u * 0.6 + e * 0.4 : (u ?? e ?? 0);
      if (combined5 <= 0) return null;
      return Math.round(min / combined5);
    },
    false
  );

  const quickAddCandidates = categoryLockedCandidates
    .filter(
      (c) => !products.some((p) => isSameItem(p.slug, c.slug, versusSlugMap))
    )
    .slice(0, 5);

  const showValuePerPointRow = products.some((p) => {
    const catSlug = getMasterProductCategorySlug(p);
    const cur = resolveListingPriceCurrency({
      categorySlug: catSlug,
      metadata: p.metadata,
    });
    return (
      cur !== 'PCT' &&
      !isOrganizationEntity(p) &&
      !isServiceCategorySlug(catSlug) &&
      !isPlaceCategorySlug(catSlug)
    );
  });

  const canBuildDirect1v1 =
    products.length === 2 &&
    Boolean(products[0]) &&
    Boolean(products[1]) &&
    isValidVersusPair(products[0]!.slug, products[1]!.slug, versusSlugMap);
  const direct1v1Href = canBuildDirect1v1
    ? safeCompareInternalHref(
        versusHref(products[0]!.slug, products[1]!.slug, versusSlugMap),
        ''
      )
    : '';

  const overviewRowCount = showValuePerPointRow ? 6 : 5;
  const detailSpecRowCount = countPopulatedDetailSpecKeys(products);
  const hiddenSpecRowCount = Math.max(
    0,
    overviewRowCount + detailSpecRowCount - INITIAL_VISIBLE_SPEC_ROWS
  );
  const isSpecCollapsible = hiddenSpecRowCount > 0;

  return (
    <div data-compare-hub-facade="true" className="min-w-0 max-w-full">
      {/* Compact Grouped Searchable Category Picker & Top Toolbar */}
      <Card className="rate-card mb-[16px] min-w-0 max-w-full p-[16px]">
        <div className={styles.toolbarTop}>
          <div className={styles.toolbarLeft}>
            <div className={styles.catPickerWrap}>
              <button
                type="button"
                className={styles.catPickerBtn}
                data-testid="compare-category-picker-btn"
                aria-expanded={false}
                aria-controls="compare-category-picker-popover"
                title={t('categoryTabsAria')}
              >
                <span>
                  {`${activeCategoryMeta.label} `}
                  <span className="rate-tabular">
                    ({activeCategoryBasketCount})
                  </span>
                </span>
                <CompareIcon name="chevronDown" aria-hidden="true" />
              </button>

              <div
                id="compare-category-picker-popover"
                className={styles.catPopover}
                data-testid="compare-category-picker-popover"
                hidden
              />
            </div>

            <Badge
              variant="brand"
              className="max-w-full whitespace-normal"
              data-testid="compare-category-badge"
            >
              {t('sameCategoryBadge', { category: activeCategoryMeta.label })}
            </Badge>
          </div>

          <div className={styles.toolbarRight}>
            <Button
              type="button"
              variant="primary"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              data-testid="compare-add-product-btn"
              data-compare-slot-trigger="add"
              disabled={products.length >= MAX_COMPARE_ITEMS}
              title={addSlotAriaLabel}
            >
              {products.length >= MAX_COMPARE_ITEMS ? (
                t('maxProductsToolbarBtn', {
                  count: products.length,
                  max: MAX_COMPARE_ITEMS,
                })
              ) : (
                <>
                  <span aria-hidden="true">+</span>{' '}
                  {t('addProductToolbarBtn', {
                    count: products.length,
                    max: MAX_COMPARE_ITEMS,
                  })}
                </>
              )}
            </Button>
          </div>
        </div>
      </Card>

      {/* Top Autocomplete Search & Control Bar */}
      <Card className="rate-card mb-[24px] min-w-0 max-w-full p-[16px] md:p-[24px]">
        <div className="grid grid-cols-1 items-end gap-[16px] lg:grid-cols-12">
          <div className="min-w-0 lg:col-span-6">
            <label
              htmlFor="compare-autocomplete-input"
              className="mb-[6px] block text-[13px] font-bold tracking-[0.02em] text-fg-secondary uppercase"
            >
              {t('searchAddDeviceLabel', {
                category: activeCategoryMeta.label,
                count: products.length,
                max: MAX_COMPARE_ITEMS,
              })}
            </label>
            <div className="relative">
              <div className="flex items-center gap-[8px]">
                <div className="relative flex min-w-0 flex-1 items-center">
                  <CompareIcon
                    name="search"
                    aria-hidden="true"
                    className="pointer-events-none absolute left-[12px] text-[14px] text-fg-muted"
                  />
                  <Input
                    id="compare-autocomplete-input"
                    type="text"
                    role="combobox"
                    aria-autocomplete="list"
                    aria-expanded={false}
                    autoComplete="off"
                    defaultValue=""
                    placeholder={
                      products.length >= MAX_COMPARE_ITEMS
                        ? t('maxDevicesPlaceholder')
                        : t('searchDevicePlaceholder', {
                            unit: activeCategoryMeta.unitLabel,
                          })
                    }
                    disabled={products.length >= MAX_COMPARE_ITEMS}
                    className="min-h-[44px] pl-[36px]! placeholder:text-fg-muted! sm:min-h-10"
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="min-w-0 lg:col-span-6">
            <div className="flex flex-wrap items-center gap-x-[16px] gap-y-[8px] lg:min-h-[40px] lg:justify-end">
              <div className="flex min-h-[44px] items-center gap-[8px] sm:min-h-[24px]">
                <input
                  id="toggle-diff-only"
                  type="checkbox"
                  className={switchInputCls}
                  defaultChecked={false}
                />
                <label
                  htmlFor="toggle-diff-only"
                  className="flex min-h-[44px] cursor-pointer items-center text-[13px] font-semibold whitespace-nowrap text-fg-primary select-none sm:min-h-[24px]"
                >
                  {t('showDiffOnlyToggle')}
                </label>
              </div>

              <div className="flex min-h-[44px] items-center gap-[8px] sm:min-h-[24px]">
                <input
                  id="toggle-highlight-winners"
                  type="checkbox"
                  className={switchInputCls}
                  defaultChecked={true}
                />
                <label
                  htmlFor="toggle-highlight-winners"
                  className="flex min-h-[44px] cursor-pointer items-center text-[13px] font-semibold whitespace-nowrap text-fg-primary select-none sm:min-h-[24px]"
                >
                  {t('highlightWinnersToggle')}
                </label>
              </div>
            </div>
          </div>
        </div>

        {/* Balanced Action Toolbar Row (prevents orphan dangling buttons) */}
        <div className="mt-[14px] flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[14px]">
          <div className="flex flex-wrap items-center gap-[8px]">
            <Button
              type="button"
              variant="outline"
              size="sm"
              wrap
              className="min-h-[44px] whitespace-nowrap sm:min-h-9"
              data-compare-action="copy-link"
            >
              {t('copyCompareLinkBtn')}
            </Button>

            {watchableProducts.length > 0 &&
              !isOrganizationCategorySlug(activeCategory) && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  data-compare-action="watch-all"
                >
                  {t('watchAllGroupBtn', {
                    count: watchableProducts.length,
                  })}
                </Button>
              )}

            {products.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                className="min-h-[44px] whitespace-nowrap sm:min-h-9"
                data-testid="compare-clear-all-btn"
                data-compare-action="clear-all"
              >
                {t('trayClearAll')}
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-[8px]">
            {direct1v1Href && (
              <Button
                variant="outline-primary"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                asChild
              >
                <IntentLink href={direct1v1Href}>
                  {t('deep1v1PageBtn')}
                </IntentLink>
              </Button>
            )}

            {comboCartHref && (
              <Button
                variant="outline-success"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                asChild
              >
                <IntentLink
                  href={safeCompareInternalHref(comboCartHref, '/watchlist')}
                  data-testid="compare-combo-cart-link"
                >
                  {t('comboCartBtn', { count: products.length })}
                </IntentLink>
              </Button>
            )}

            {showCompareDealHunt && dealHuntHref && dealHuntCopy && (
              <a
                href={dealHuntHref}
                data-testid="compare-ai-deal-hunt-btn"
                data-slot="ai-deal-hunt-button"
                aria-label={`${dealHuntCopy.buttonAriaPrefix}: ${watchableProducts.map((p) => p.name).join(', ')}`}
                className="inline-flex min-h-[44px] min-w-0 cursor-pointer items-center justify-center gap-[6px] rounded-[var(--rate-radius-btn)] border border-ink-primary/40 bg-brand-bg px-[12px] text-center text-[13px] leading-[1.15] font-semibold whitespace-normal text-ink-primary no-underline transition-colors hover:border-ink-primary hover:bg-brand-bg/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
              >
                <span>{dealHuntCopy.buttonLabel}</span>
              </a>
            )}
          </div>
        </div>

        {quickAddCandidates.length > 0 && (
          <div className="mt-[14px] flex flex-wrap items-center gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[14px]">
            <span className="mr-[4px] text-[13px] font-medium text-fg-secondary">
              {t('quickAddSameCategory', {
                unit: activeCategoryMeta.unitLabel,
              })}
            </span>
            {quickAddCandidates.map((c) => (
              <Button
                key={c.slug}
                type="button"
                variant="outline"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                disabled={products.length >= MAX_COMPARE_ITEMS}
                data-compare-quick-add={c.slug}
              >
                + {c.name}
              </Button>
            ))}
          </div>
        )}
      </Card>

      {/* Use-Case Presets Bar (SSR parity when criteria exist) */}
      {canWeighCompare && (
        <Card
          className="rate-card mb-[24px] min-w-0 max-w-full p-[16px] md:p-[24px]"
          data-testid="compare-use-case-card"
        >
          <div data-testid="compare-weights-bar">
            <div className="flex flex-wrap items-center justify-between gap-[8px]">
              <div
                className="flex flex-wrap items-center gap-[8px]"
                role="group"
                aria-labelledby={useCaseGroupLabelId}
              >
                <span
                  id={useCaseGroupLabelId}
                  className="mr-[4px] text-[13px] font-semibold text-fg-secondary"
                >
                  {t('useCaseLabel')}
                </span>
                {availableComparePresets.map((preset) => (
                  <Button
                    key={preset.id}
                    type="button"
                    variant={preset.id === 'default' ? 'primary' : 'outline'}
                    size="sm"
                    wrap
                    aria-pressed={preset.id === 'default'}
                    data-testid={`compare-weights-preset-${preset.id}`}
                    className={
                      preset.id === 'default'
                        ? 'min-h-[44px] shadow-xs sm:min-h-9'
                        : 'min-h-[44px] sm:min-h-9'
                    }
                  >
                    {getRatingUseCasePresetLabel(preset, locale)}
                  </Button>
                ))}
                <Button
                  type="button"
                  variant="outline-primary"
                  size="sm"
                  wrap
                  aria-expanded={false}
                  data-testid="compare-weights-toggle-sliders"
                  className="min-h-[44px] sm:min-h-9"
                >
                  <CompareIcon name="sliders" aria-hidden="true" />
                  {t('customWeightsBtn')}
                </Button>
              </div>
            </div>
          </div>
        </Card>
      )}

      {/* Popular 1v1 Head-to-Head Battles Hub */}
      {popularBattles.length > 0 && (
        <Card
          className={`rate-card mb-[24px] min-w-0 max-w-full p-[16px] md:p-[24px] ${styles.popularSection}`}
        >
          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
            <div>
              <div className="rate-eyebrow mb-[4px]">
                {t('popular1v1Eyebrow', {
                  category: activeCategoryMeta.label,
                })}
              </div>
              <h2 className="mt-[0px]! mb-[0px]! text-[16px]! leading-[1.35]! font-bold! text-fg-primary!">
                {t('popular1v1Heading', {
                  category: activeCategoryMeta.label,
                })}
              </h2>
            </div>
            <Button
              variant="outline"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              asChild
            >
              <IntentLink
                href={safeCompareInternalHref(
                  `/leaderboard?cat=${activeCategory}`,
                  '/leaderboard'
                )}
              >
                {t('viewLeaderboardCategoryBtn', {
                  category: activeCategoryMeta.label,
                })}
              </IntentLink>
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-[16px] md:grid-cols-2 lg:grid-cols-3">
            {popularBattles.map((battle, battleIdx) => {
              const thumbA = safeCompareMediaUrl(battle.productA.thumbnail);
              const thumbB = safeCompareMediaUrl(battle.productB.thumbnail);
              const battleHref = safeCompareInternalHref(
                versusHref(
                  battle.productA.slug,
                  battle.productB.slug,
                  versusSlugMap
                ),
                '/compare'
              );
              return (
                <div key={battle.versusSlug} className="min-w-0">
                  <Card
                    tone="elevated"
                    className="flex h-full flex-col justify-between p-[16px]"
                  >
                    <div>
                      <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[4px]">
                        <Badge
                          variant="default"
                          className="max-w-full whitespace-normal"
                        >
                          #{battle.productA.rank} vs #{battle.productB.rank}{' '}
                          {activeCategoryMeta.label}
                        </Badge>
                        <Badge
                          variant="danger"
                          className="rate-tabular max-w-full whitespace-normal"
                        >
                          {battle.scoreDelta5 > 0.05
                            ? t('scoreDeltaBadge', {
                                delta: formatStarsText(
                                  battle.scoreDelta5,
                                  locale
                                ),
                              })
                            : t('mdRowTie')}
                        </Badge>
                      </div>

                      <div className="my-[8px] flex items-center justify-between gap-[8px]">
                        <div className="flex min-w-0 flex-1 items-center gap-[8px] overflow-hidden">
                          <ThumbImage
                            src={thumbA}
                            alt={battle.productA.name}
                            category={battle.productA.categorySlug}
                            className="shrink-0 rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[4px]"
                            size={44}
                          />
                          <div className="min-w-0 overflow-hidden">
                            <div className="truncate text-[13px] font-bold text-fg-primary">
                              {battle.productA.name}
                            </div>
                            <StarRating
                              value={battle.productA.userScore5}
                              digits={1}
                              size="sm"
                            />
                          </div>
                        </div>

                        <Badge variant="secondary" className="shrink-0">
                          VS
                        </Badge>

                        <div className="flex min-w-0 flex-1 items-center justify-end gap-[8px] overflow-hidden text-right">
                          <div className="min-w-0 overflow-hidden">
                            <div className="truncate text-[13px] font-bold text-fg-primary">
                              {battle.productB.name}
                            </div>
                            <StarRating
                              value={battle.productB.userScore5}
                              digits={1}
                              size="sm"
                            />
                          </div>
                          <ThumbImage
                            src={thumbB}
                            alt={battle.productB.name}
                            category={battle.productB.categorySlug}
                            className="shrink-0 rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[4px]"
                            size={44}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="mt-[8px] flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px]">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        wrap
                        className="min-h-[44px] sm:min-h-9"
                        data-compare-load-battle={battle.versusSlug}
                        data-compare-load-battle-index={battleIdx}
                      >
                        {t('loadIntoMatrixBtn')}
                      </Button>
                      <Button
                        variant="outline-primary"
                        size="sm"
                        wrap
                        className="min-h-[44px] sm:min-h-9"
                        asChild
                      >
                        <IntentLink
                          href={battleHref}
                          data-testid="popular-battle-1v1-link"
                        >
                          {t('go1v1Btn')}
                        </IntentLink>
                      </Button>
                    </div>
                  </Card>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {/* Automated Head-to-Head Verdict Summary Card */}
      {headToHeadSummary && (
        <Card
          className={`rate-scoreboard-dark mb-[24px] min-w-0 max-w-full p-[16px] shadow-xs md:p-[24px] ${styles.summarySection}`}
        >
          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
            <div className="flex flex-wrap items-center gap-[8px]">
              <Badge
                variant="success"
                className="max-w-full font-semibold whitespace-normal"
              >
                {t('verdictBadge', { category: activeCategoryMeta.label })}
              </Badge>
              <span className="font-bold text-fg-primary">
                {t('verdictSummaryHeading', {
                  count: products.length,
                  category: activeCategoryMeta.label,
                })}
              </span>
            </div>
            <Button
              variant="outline"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              asChild
            >
              <IntentLink
                href={safeCompareInternalHref(`/${activeCategory}`, '/compare')}
              >
                {t('viewAllCategoryBtn', {
                  category: activeCategoryMeta.label,
                })}
              </IntentLink>
            </Button>
          </div>
          <div
            className={summaryGridCls}
            data-summary-tiles={String(summaryTileCount)}
          >
            {headToHeadSummary.bestRated && (
              <div className="min-w-0">
                <div
                  className={`h-full rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px]${isSingleSummaryTile ? ' sm:flex sm:items-center sm:justify-between sm:gap-[16px]' : ''}`}
                >
                  <div className={isSingleSummaryTile ? 'min-w-0' : ''}>
                    <div className="mb-[4px] text-[13px] font-bold text-ink-success">
                      {t('verdictHighestRatedTitle')}
                    </div>
                    <div className="truncate font-bold text-fg-primary">
                      {headToHeadSummary.bestRated.name}
                    </div>
                  </div>
                  <StarRating
                    value={getEffectiveRating(headToHeadSummary.bestRated)}
                    size="sm"
                    title={t('verdictAiFilteredNote')}
                  />
                </div>
              </div>
            )}
            {headToHeadSummary.highestMemory && (
              <div className="min-w-0">
                <div
                  className={`h-full rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px]${isSingleSummaryTile ? ' sm:flex sm:items-center sm:justify-between sm:gap-[16px]' : ''}`}
                >
                  <div className={isSingleSummaryTile ? 'min-w-0' : ''}>
                    <div className="mb-[4px] text-[13px] font-bold text-[var(--rate-ink-expert)]">
                      {t('verdictTopHardwareTitle')}
                    </div>
                    <div className="truncate font-bold text-fg-primary">
                      {headToHeadSummary.highestMemory.name}
                    </div>
                  </div>
                  <div className="rate-tabular text-[13px] text-fg-secondary">
                    {(() => {
                      const ram = resolveCompareRamGb(
                        headToHeadSummary.highestMemory
                      );
                      const rom = resolveCompareStorageGb(
                        headToHeadSummary.highestMemory
                      );
                      return `${ram ? `${ram}GB RAM - ` : ''}${
                        rom
                          ? rom >= 1024
                            ? `${rom / 1024}TB`
                            : `${rom}GB`
                          : t('verdictNormalized10Groups')
                      }`;
                    })()}
                  </div>
                </div>
              </div>
            )}
            {headToHeadSummary.bestBattery && (
              <div className="min-w-0">
                <div
                  className={`h-full rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px]${isSingleSummaryTile ? ' sm:flex sm:items-center sm:justify-between sm:gap-[16px]' : ''}`}
                >
                  <div className={isSingleSummaryTile ? 'min-w-0' : ''}>
                    <div className="mb-[4px] text-[13px] font-bold text-ink-warning">
                      {t('verdictBestBatteryTitle')}
                    </div>
                    <div className="truncate font-bold text-fg-primary">
                      {headToHeadSummary.bestBattery.name}
                    </div>
                  </div>
                  <div className="rate-tabular text-[13px] text-fg-secondary">
                    {(() => {
                      const mah = resolveCompareBatteryMah(
                        headToHeadSummary.bestBattery
                      );
                      return mah
                        ? `${mah} mAh`
                        : t('verdictNormalized10Groups');
                    })()}
                  </div>
                </div>
              </div>
            )}
            {headToHeadSummary.lowestPrice && (
              <div className="min-w-0">
                <div
                  className={`h-full rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px]${isSingleSummaryTile ? ' sm:flex sm:items-center sm:justify-between sm:gap-[16px]' : ''}`}
                >
                  <div className={isSingleSummaryTile ? 'min-w-0' : ''}>
                    <div className="mb-[4px] text-[13px] font-bold text-fg-secondary">
                      {t('verdictLowestPriceTitle')}
                    </div>
                    <div className="truncate font-bold text-fg-primary">
                      {headToHeadSummary.lowestPrice.name}
                    </div>
                  </div>
                  <div className="rate-tabular text-[13px] text-fg-secondary">
                    {(() => {
                      const lp = headToHeadSummary.lowestPrice;
                      const lpCat = getMasterProductCategorySlug(lp);
                      const lpCur = resolveListingPriceCurrency({
                        categorySlug: lpCat,
                        metadata: lp.metadata,
                      });
                      return formatPrice(lp.min_price, locale, lpCur, lpCat);
                    })()}
                  </div>
                </div>
              </div>
            )}
          </div>
        </Card>
      )}

      {/* Selected Product Cards & Comparison Matrix (or Empty State) */}
      {products.length === 0 ? (
        <Card className="rate-card p-[32px] text-center sm:p-[48px]">
          <h2 className="mt-[0px]! mb-[8px]! text-[22px]! leading-[1.35]! font-bold! text-fg-primary!">
            {t('emptyMatrixTitle', { unit: activeCategoryMeta.unitLabel })}
          </h2>
          <p className="mt-[0px]! mb-[24px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
            {t('emptyMatrixDesc', { unit: activeCategoryMeta.unitLabel })}
          </p>
          <div className="flex flex-wrap justify-center gap-[8px]">
            {emptySeedDefaults.length >= 2 && (
              <Button
                type="button"
                variant="primary"
                wrap
                data-testid="compare-empty-seed-top3-btn"
                className="min-h-[44px] sm:min-h-9"
              >
                {t('compareTop3Btn', {
                  count: emptySeedDefaults.length,
                  unit: activeCategoryMeta.unitLabel,
                })}
              </Button>
            )}
            {categoryLockedCandidates.slice(0, 3).map((c) => (
              <Button
                key={c.slug}
                type="button"
                variant="secondary"
                wrap
                className="min-h-[44px] sm:min-h-9"
                data-compare-quick-add={c.slug}
              >
                {t('addDeviceQuickBtn', { name: c.name })}
              </Button>
            ))}
            <Button
              variant="outline"
              wrap
              className="min-h-[44px] sm:min-h-9"
              asChild
            >
              <IntentLink
                href={safeCompareInternalHref(`/${activeCategory}`, '/compare')}
              >
                {t('viewCategoryCatalogBtn', {
                  category: activeCategoryMeta.label,
                })}
              </IntentLink>
            </Button>
          </div>
        </Card>
      ) : (
        <Card
          className={`rate-card min-w-0 max-w-full p-[16px] md:p-[24px] ${styles.matrixCard}`}
        >
          {/* Mobile/tablet product cards strip */}
          <ul
            className="m-[0px]! mb-[16px]! grid! min-w-0 max-w-full list-none! gap-[8px] p-[0px]! min-[992px]:hidden!"
            data-testid="compare-phone-cards"
            aria-label={t('phoneCardsLabel')}
          >
            {products.map((p, idx) => {
              const cardThumb = safeCompareMediaUrl(
                resolveProductImageUrl(p.slug, productImageUrl(p))
              );
              const cardFallbacks = compareProductFallbackSrcs(p, cardThumb);
              const cardHref = resolveProductHref(p, versusSlugMap);
              const cardCatSlug = getMasterProductCategorySlug(p);
              const isCardOrganization = isOrganizationEntity(p);
              const cardCur = resolveListingPriceCurrency({
                categorySlug: cardCatSlug,
                metadata: p.metadata,
              });
              const cardMinPriceFormatted = isCardOrganization
                ? ''
                : formatPrice(p.min_price, locale, cardCur, cardCatSlug);
              const cardReviewCount = resolveEffectiveReviewCount(p);
              const cardUserRating = getEffectiveRating(p);
              const cardExpertShown5 = resolveExpertRating5Shown(p);
              const cardExpert10 =
                cardExpertShown5 != null ? cardExpertShown5 * 2 : null;
              const cleanName = cleanAriaLabel(p.name);
              const replaceAria =
                cleanName && replaceVisibleLabel
                  ? `${replaceVisibleLabel}: ${cleanName}`
                  : replaceVisibleLabel || cleanName;
              return (
                <li
                  key={p.id}
                  data-testid="compare-phone-card"
                  className="flex min-w-0 max-w-full flex-col gap-[8px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]"
                >
                  <div className="flex items-start gap-[8px]">
                    <div className="flex h-[52px] w-[52px] shrink-0 items-center justify-center rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[4px]">
                      <ProductImage
                        loading="eager"
                        src={cardThumb}
                        {...(cardFallbacks
                          ? { fallbackSrcs: cardFallbacks }
                          : {})}
                        alt=""
                        width={44}
                        height={44}
                        className="h-auto w-auto max-h-[44px] max-w-[44px] object-contain"
                        fallback={<ImagePlaceholder category={cardCatSlug} />}
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <IntentLink
                        href={cardHref}
                        data-slot="link"
                        className="block break-words text-[14px] font-bold text-fg-primary no-underline hover:text-crimson"
                      >
                        {p.name}
                      </IntentLink>
                      {!isCardOrganization &&
                        cardMinPriceFormatted &&
                        cardMinPriceFormatted !== '-' && (
                          <div className="mt-[4px] flex flex-wrap items-center gap-[6px]">
                            <span
                              data-testid="compare-phone-price"
                              className="rate-tabular text-[14px] font-bold text-fg-primary"
                            >
                              {cardMinPriceFormatted}
                            </span>
                          </div>
                        )}
                      <div className="mt-[4px] flex flex-wrap items-center gap-[8px]">
                        <StarRating
                          value={cardUserRating}
                          count={cardReviewCount}
                          size="sm"
                          variant="single"
                          emptyLabel={t('unratedShort')}
                        />
                        {cardExpert10 != null && (
                          <ExpertStarRating
                            score10={cardExpert10}
                            count={readExpertReviewCount(p) ?? undefined}
                            size="sm"
                            variant="single"
                            compactLabel
                            isAutomatedBenchmark={isRecordAutomatedBenchmarkOnly(
                              p
                            )}
                          />
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`rate-remove-target ${styles.removeTarget} ${removeBtnCls}`}
                      title={t('removeDeviceTitle')}
                      aria-label={t('removeDeviceAria', { name: p.name })}
                      data-compare-remove-slug={p.slug}
                    >
                      <span className={removeDotCls} aria-hidden="true">
                        ×
                      </span>
                    </button>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    wrap
                    className="min-h-[44px]"
                    data-compare-slot-trigger="replace"
                    data-compare-replace-index={idx}
                    aria-pressed={false}
                    aria-label={replaceAria}
                    title={t('replaceDeviceTitle', {
                      unit: activeCategoryMeta.unitLabel,
                    })}
                  >
                    {replaceVisibleLabel}
                  </Button>
                </li>
              );
            })}
            {products.length < MAX_COMPARE_ITEMS && (
              <li data-testid="compare-phone-add-card">
                <Button
                  type="button"
                  variant="outline"
                  wrap
                  className="min-h-[44px] w-full"
                  data-compare-slot-trigger="add"
                  title={addSlotAriaLabel}
                >
                  <span aria-hidden="true">+ </span>
                  {t('addCategorySlotTitle', {
                    category: activeCategoryMeta.label,
                  })}
                </Button>
              </li>
            )}
          </ul>

          {/* Desktop comparison matrix preview (collapsed state matching CompareWorkspace) */}
          <div
            id={specMatrixId}
            data-collapsible-mode="fade"
            data-spec-collapsed={isSpecCollapsible ? 'true' : 'false'}
            className={`${styles.specFadeWrap}${
              isSpecCollapsible ? ` ${styles.specFadeCollapsed}` : ''
            }`}
          >
            <TableContainer
              role="region"
              tabIndex={0}
              aria-label={t('matrixHeaderSubtitle', {
                count: products.length,
                unit: activeCategoryMeta.unitLabel,
              })}
              className={styles.tableWrap}
            >
              <table className={styles.specMatrix}>
                <caption className="sr-only">
                  {t('matrixHeaderSubtitle', {
                    count: products.length,
                    unit: activeCategoryMeta.unitLabel,
                  })}
                </caption>
                <thead className="bg-elevated">
                  <tr>
                    <th scope="col" className={styles.metaTh}>
                      <div className="rate-eyebrow mb-[4px]">
                        {activeCategoryMeta.label}
                      </div>
                      <div className="text-[13px] font-bold text-fg-primary">
                        {t('matrixHeaderSubtitle', {
                          count: products.length,
                          unit: activeCategoryMeta.unitLabel,
                        })}
                      </div>
                      <div className="text-[13px] font-normal text-fg-secondary">
                        {t('stickyHeaderHint')}
                      </div>
                    </th>

                    {products.map((p, idx) => {
                      const thumb = safeCompareMediaUrl(
                        resolveProductImageUrl(p.slug, productImageUrl(p))
                      );
                      const thumbFallbacks = compareProductFallbackSrcs(
                        p,
                        thumb
                      );
                      const colCatSlug = getMasterProductCategorySlug(p);
                      const isColOrganization = isOrganizationEntity(p);
                      const colCur = resolveListingPriceCurrency({
                        categorySlug: colCatSlug,
                        metadata: p.metadata,
                      });
                      const minPriceFormatted = isColOrganization
                        ? ''
                        : formatPrice(p.min_price, locale, colCur, colCatSlug);
                      const productHref = resolveProductHref(p, versusSlugMap);
                      const userRating = getEffectiveRating(p);
                      const expertShown5 = resolveExpertRating5Shown(p);
                      const expert10 =
                        expertShown5 != null ? expertShown5 * 2 : null;
                      const reviewCount = resolveEffectiveReviewCount(p);
                      const cleanName = cleanAriaLabel(p.name);
                      const replaceAria =
                        cleanName && replaceVisibleLabel
                          ? `${replaceVisibleLabel}: ${cleanName}`
                          : replaceVisibleLabel || cleanName;

                      return (
                        <th key={p.id} scope="col" className={styles.prodTh}>
                          <div className={styles.compactHead}>
                            <div className={styles.compactThumb}>
                              <ProductImage
                                loading="eager"
                                {...(idx < 2
                                  ? { fetchPriority: 'high' as const }
                                  : {})}
                                src={thumb}
                                {...(thumbFallbacks
                                  ? { fallbackSrcs: thumbFallbacks }
                                  : {})}
                                alt={p.name}
                                width={36}
                                height={36}
                                className={styles.compactThumbImg}
                                fallback={
                                  <ImagePlaceholder category={colCatSlug} />
                                }
                              />
                            </div>

                            <div className={styles.compactBody}>
                              <IntentLink
                                href={productHref}
                                data-slot="link"
                                className={styles.compactTitle}
                                title={p.name}
                              >
                                <span className={styles.compactTitleText}>
                                  {p.name}
                                </span>
                              </IntentLink>

                              <div className={styles.compactMetaRow}>
                                {!isColOrganization &&
                                  minPriceFormatted !== '-' && (
                                    <span className={styles.compactPrice}>
                                      {minPriceFormatted}
                                    </span>
                                  )}
                                <IntentLink
                                  href={`${productHref}#jreviews-section`}
                                  data-slot="link"
                                  className="inline-flex min-h-[24px] items-center no-underline"
                                  title={t('readReviewsAndScoreBtn')}
                                >
                                  <StarRating
                                    value={userRating}
                                    count={reviewCount}
                                    size="sm"
                                    variant="single"
                                    emptyLabel={t('unratedShort')}
                                  />
                                </IntentLink>
                                {expert10 != null && (
                                  <ExpertStarRating
                                    score10={expert10}
                                    count={
                                      readExpertReviewCount(p) ?? undefined
                                    }
                                    size="sm"
                                    variant="single"
                                    compactLabel
                                    isAutomatedBenchmark={isRecordAutomatedBenchmarkOnly(
                                      p
                                    )}
                                  />
                                )}
                              </div>

                              <div
                                className={`rate-compare-head-actions ${styles.compactActionsRow}`}
                              >
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  className={styles.compactReplaceBtn}
                                  data-compare-slot-trigger="replace"
                                  data-compare-replace-index={idx}
                                  aria-pressed={false}
                                  aria-label={replaceAria}
                                  title={t('replaceDeviceTitle', {
                                    unit: activeCategoryMeta.unitLabel,
                                  })}
                                >
                                  {replaceVisibleLabel}
                                </Button>
                                <button
                                  type="button"
                                  className={`rate-remove-target ${styles.removeTarget} ${styles.desktopRemoveBtn}`}
                                  title={t('removeDeviceTitle')}
                                  aria-label={t('removeDeviceAria', {
                                    name: p.name,
                                  })}
                                  data-compare-remove-slug={p.slug}
                                >
                                  <span
                                    className={removeDotCls}
                                    aria-hidden="true"
                                  >
                                    ×
                                  </span>
                                </button>
                              </div>
                            </div>
                          </div>
                        </th>
                      );
                    })}
                  </tr>
                </thead>

                <tbody>
                  {!isNonRetailCategory && (
                    <tr data-testid="compare-radar-row">
                      <th scope="row" className={tdLabelCls}>
                        {t('radarRowMatrixTitle')}
                      </th>
                      {products.map((p) => (
                        <td
                          key={`radar-${p.id}`}
                          data-label={p.name}
                          className={`${tdBaseCls} text-fg-secondary`}
                        >
                          {t('radarStableMedian')}
                        </td>
                      ))}
                    </tr>
                  )}

                  <tr>
                    <td
                      colSpan={products.length + 1}
                      className={styles.groupRowTd}
                    >
                      <CompareIcon
                        name="starOutline"
                        aria-hidden="true"
                        className="mr-[8px] inline-block align-[-2px]"
                      />
                      {t('group0Title')}
                    </td>
                  </tr>

                  {/* User Rating Row (always before Expert Rating) */}
                  <tr>
                    <th scope="row" className={`${tdLabelCls} font-medium`}>
                      {t('rowRatingWeighted')}
                    </th>
                    {products.map((p) => {
                      const r = getEffectiveRating(p);
                      const numVal = r > 0 ? shownRating(p) : null;
                      const isWinner =
                        bestUserRating !== null &&
                        numVal !== null &&
                        numVal === bestUserRating;
                      return (
                        <td
                          key={`rating_weighted-${p.id}`}
                          data-label={p.name}
                          data-compare-winner={isWinner ? 'true' : undefined}
                          className={
                            isWinner
                              ? tdWinnerCls
                              : `${tdBaseCls} text-fg-primary`
                          }
                        >
                          <StarRating
                            value={r}
                            count={resolveEffectiveReviewCount(p)}
                            size="sm"
                            variant="single"
                            emptyLabel={t('valNoReviews')}
                          />
                          {isWinner && (
                            <Badge
                              variant="success"
                              className="ml-[4px] border-status-good-fg/40"
                            >
                              {t('bestBadge')}
                            </Badge>
                          )}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Expert Rating Row (5-star scale, strictly after User Rating) */}
                  {(() => {
                    const expertScored = products.filter(
                      (p) => resolveExpertRating5Shown(p) != null
                    );
                    const allAutomated =
                      expertScored.length > 0 &&
                      expertScored.every((p) =>
                        isRecordAutomatedBenchmarkOnly(p)
                      );
                    return (
                      <tr>
                        <th scope="row" className={`${tdLabelCls} font-medium`}>
                          {allAutomated
                            ? t('rowAutomatedBenchmarkRating')
                            : t('rowExpertRating')}
                        </th>
                        {products.map((p) => {
                          const exp5 = resolveExpertRating5Shown(p);
                          const isWinner =
                            bestExpertRating !== null &&
                            exp5 !== null &&
                            exp5 === bestExpertRating;
                          return (
                            <td
                              key={`expert_rating-${p.id}`}
                              data-label={p.name}
                              data-compare-winner={
                                isWinner ? 'true' : undefined
                              }
                              className={
                                isWinner
                                  ? tdWinnerCls
                                  : `${tdBaseCls} text-fg-primary`
                              }
                            >
                              {!allAutomated &&
                              isRecordAutomatedBenchmarkOnly(p) &&
                              exp5 !== null ? (
                                <ExpertStarRating
                                  score10={exp5 * 2}
                                  size="sm"
                                  variant="single"
                                  compactLabel={false}
                                  isAutomatedBenchmark
                                />
                              ) : (
                                <StarRating
                                  value={exp5}
                                  size="sm"
                                  variant="single"
                                  tone="expert"
                                  emptyLabel="-"
                                />
                              )}
                              {isWinner && (
                                <Badge
                                  variant="success"
                                  className="ml-[4px] border-status-good-fg/40"
                                >
                                  {t('bestBadge')}
                                </Badge>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })()}

                  {/* Min Price Row */}
                  {!isOrganizationCategorySlug(activeCategory) && (
                    <tr>
                      <th scope="row" className={`${tdLabelCls} font-medium`}>
                        {t('rowMinPrice')}
                      </th>
                      {products.map((p) => {
                        const catSlug = getMasterProductCategorySlug(p);
                        const cur = resolveListingPriceCurrency({
                          categorySlug: catSlug,
                          metadata: p.metadata,
                        });
                        const safe = isOrganizationEntity(p)
                          ? 0
                          : sanitizePriceVnd(p.min_price, cur);
                        const isWinner =
                          bestMinPrice !== null &&
                          safe > 0 &&
                          safe === bestMinPrice;
                        return (
                          <td
                            key={`min_price-${p.id}`}
                            data-label={p.name}
                            data-compare-winner={isWinner ? 'true' : undefined}
                            className={
                              isWinner
                                ? tdWinnerCls
                                : `${tdBaseCls} text-fg-primary`
                            }
                          >
                            {isOrganizationEntity(p)
                              ? '-'
                              : formatPrice(p.min_price, locale, cur, catSlug)}
                            {isWinner && (
                              <Badge
                                variant="success"
                                className="ml-[4px] border-status-good-fg/40"
                              >
                                {t('bestBadge')}
                              </Badge>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  )}

                  {/* Price Range Row */}
                  {!isOrganizationCategorySlug(activeCategory) && (
                    <tr>
                      <th scope="row" className={`${tdLabelCls} font-medium`}>
                        {t('rowPriceRange')}
                      </th>
                      {products.map((p) => {
                        if (isOrganizationEntity(p)) {
                          return (
                            <td
                              key={`price_range-${p.id}`}
                              data-label={p.name}
                              className={`${tdBaseCls} text-fg-primary`}
                            >
                              -
                            </td>
                          );
                        }
                        const catSlug = getMasterProductCategorySlug(p);
                        const cur = resolveListingPriceCurrency({
                          categorySlug: catSlug,
                          metadata: p.metadata,
                        });
                        const min = sanitizePriceVnd(p.min_price, cur);
                        const max = sanitizePriceVnd(p.max_price, cur);
                        const text =
                          min <= 0
                            ? '-'
                            : max > min
                              ? `${formatListingPrice(min, cur, locale, { categorySlug: catSlug, includeUnitSuffix: false })} - ${formatListingPrice(max, cur, locale, { categorySlug: catSlug })}`
                              : formatListingPrice(min, cur, locale, {
                                  categorySlug: catSlug,
                                });
                        return (
                          <td
                            key={`price_range-${p.id}`}
                            data-label={p.name}
                            className={`${tdBaseCls} text-fg-primary`}
                          >
                            {text}
                          </td>
                        );
                      })}
                    </tr>
                  )}

                  {/* Merchant Count Row */}
                  {!isNonRetailCategory && (
                    <tr>
                      <th scope="row" className={`${tdLabelCls} font-medium`}>
                        {t('rowMerchantCount')}
                      </th>
                      {products.map((p) => {
                        const count = sanitizeMerchantCount(p.merchant_count);
                        const isWinner =
                          bestMerchantCount !== null &&
                          count === bestMerchantCount;
                        return (
                          <td
                            key={`merchant_count-${p.id}`}
                            data-label={p.name}
                            data-compare-winner={isWinner ? 'true' : undefined}
                            className={
                              isWinner
                                ? tdWinnerCls
                                : `${tdBaseCls} text-fg-primary`
                            }
                          >
                            {t('valSourcesCount', { count })}
                            {isWinner && (
                              <Badge
                                variant="success"
                                className="ml-[4px] border-status-good-fg/40"
                              >
                                {t('bestBadge')}
                              </Badge>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  )}

                  {/* Cost per Star Row */}
                  {showValuePerPointRow && (
                    <tr>
                      <th scope="row" className={`${tdLabelCls} font-medium`}>
                        {t('rowValuePerPoint')}
                      </th>
                      {products.map((p) => {
                        const catSlug = getMasterProductCategorySlug(p);
                        const cur = resolveListingPriceCurrency({
                          categorySlug: catSlug,
                          metadata: p.metadata,
                        });
                        let costPerStar: number | null = null;
                        if (
                          cur !== 'PCT' &&
                          !isOrganizationEntity(p) &&
                          !isServiceCategorySlug(catSlug) &&
                          !isPlaceCategorySlug(catSlug)
                        ) {
                          const min = sanitizePriceVnd(p.min_price, cur);
                          const u =
                            getEffectiveRating(p) > 0
                              ? getEffectiveRating(p)
                              : null;
                          const e = resolveExpertRating5(p);
                          const combined5 =
                            u != null && e != null
                              ? u * 0.6 + e * 0.4
                              : (u ?? e ?? 0);
                          if (min > 0 && combined5 > 0) {
                            costPerStar = Math.round(min / combined5);
                          }
                        }
                        const isWinner =
                          bestValuePerPoint !== null &&
                          costPerStar !== null &&
                          costPerStar === bestValuePerPoint;
                        return (
                          <td
                            key={`value_per_point-${p.id}`}
                            data-label={p.name}
                            data-compare-winner={isWinner ? 'true' : undefined}
                            className={
                              isWinner
                                ? tdWinnerCls
                                : `${tdBaseCls} text-fg-primary`
                            }
                          >
                            {costPerStar !== null
                              ? t('valPerPoint', {
                                  cost: formatNumber(costPerStar, locale),
                                })
                              : '-'}
                            {isWinner && (
                              <Badge
                                variant="success"
                                className="ml-[4px] border-status-good-fg/40"
                              >
                                {t('bestBadge')}
                              </Badge>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  )}
                </tbody>
              </table>
            </TableContainer>
          </div>

          {isSpecCollapsible && (
            <div className={styles.specCollapseFooter}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="compare-spec-collapse-btn"
                aria-expanded={false}
                aria-controls={specMatrixId}
                className={styles.specCollapseBtn}
              >
                {t('showMoreSpecsBtn', { count: hiddenSpecRowCount })}
                <CompareIcon
                  name="chevronDown"
                  aria-hidden="true"
                  className={styles.specCollapseChevron}
                />
              </Button>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
