import type { EntityType } from '@repo/shared-data';
import {
  EMPTY_RADAR_SIGNAL,
  compactRadarSignalForClient,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import type { SaleState } from '@/lib/sale-state';
import type { ProductCardProps } from '@/components/product/ProductCard';

/**
 * Slim per-card RSC wire shape passed from `smartphones/page.tsx` into
 * `<CatalogProductGrid>` (DOS/Rate#4598).
 *
 * Shared grid-level fields (`categoryPath`, `verified`), deprecated ignored
 * props (`description`, `categoryLabel`, `specs`), and default/empty values
 * (`radarSignal: { kind: 'none' }`, `minPrice: 0`, `maxPrice: 0`,
 * `reviewCount: 0`, `merchantCount: 0`, `thumbnail: null`, `userScore: null`,
 * `expertScore: null`, default `${categoryPath}/${slug}` href) are omitted so
 * React Flight transfers ~400 B/card instead of ~8.6 KB/card of expanded
 * Server Component VDOM trees.
 */
export interface CatalogGridCardItem {
  readonly key: string;
  readonly slug: string;
  readonly href?: string;
  readonly name: string;
  readonly brand: string;
  readonly thumbnail?: string;
  readonly isLogoThumbnail?: boolean;
  readonly officialLogoUrl?: string;
  readonly imageFallbacks?: readonly string[];
  readonly tags?: readonly string[];
  readonly userScore?: number;
  readonly reviewCount?: number;
  readonly expertScore?: number;
  readonly expertReviewCount?: number;
  readonly isAutomatedBenchmark?: boolean;
  readonly radarSignal?: RadarSignal;
  readonly minPrice?: number;
  readonly maxPrice?: number;
  readonly currency?: string;
  readonly priceUnit?: string;
  readonly savingsTerm?: string;
  readonly merchantCount?: number;
  readonly saleState?: SaleState;
  readonly sizeChips?: readonly {
    readonly label: string;
    readonly href: string;
  }[];
  readonly hasMultipleVariantPrices?: boolean;
  readonly entityType?: EntityType;
  readonly imageLoading?: 'lazy' | 'eager';
  readonly fetchPriority?: 'high' | 'low' | 'auto';
}

export const DEFAULT_NONE_RADAR_SIGNAL: RadarSignal = EMPTY_RADAR_SIGNAL;

/**
 * Projects compacted `ProductCardProps` + `radarSignal` into a minimal
 * `CatalogGridCardItem` for the `<CatalogProductGrid>` RSC boundary.
 */
export function toCatalogGridCardItem(
  key: string,
  cardProps: Omit<ProductCardProps, 'radarSignal'>,
  radarSignal: RadarSignal | null | undefined,
  gridCategoryPath: string
): CatalogGridCardItem {
  const normalizedBase = gridCategoryPath.replace(/\/+$/, '');
  const defaultHref = cardProps.slug
    ? `${normalizedBase}/${cardProps.slug}`
    : normalizedBase || '/';
  const compactSignal = radarSignal
    ? compactRadarSignalForClient(radarSignal)
    : DEFAULT_NONE_RADAR_SIGNAL;

  const item: Record<string, unknown> = {
    key,
    slug: cardProps.slug,
    name: cardProps.name,
    brand: cardProps.brand,
  };

  if (cardProps.href && cardProps.href !== defaultHref) {
    item.href = cardProps.href;
  }
  if (cardProps.thumbnail) {
    item.thumbnail = cardProps.thumbnail;
  }
  if (cardProps.isLogoThumbnail === true) {
    item.isLogoThumbnail = true;
  }
  if (cardProps.officialLogoUrl) {
    item.officialLogoUrl = cardProps.officialLogoUrl;
  }
  if (cardProps.imageFallbacks && cardProps.imageFallbacks.length > 0) {
    item.imageFallbacks = cardProps.imageFallbacks;
  }
  if (cardProps.tags && cardProps.tags.length > 0) {
    item.tags = cardProps.tags;
  }
  if (cardProps.userScore != null && cardProps.userScore > 0) {
    item.userScore = cardProps.userScore;
  }
  if (cardProps.reviewCount > 0) {
    item.reviewCount = cardProps.reviewCount;
  }
  if (cardProps.expertScore != null && cardProps.expertScore > 0) {
    item.expertScore = cardProps.expertScore;
  }
  if (cardProps.expertReviewCount != null && cardProps.expertReviewCount > 0) {
    item.expertReviewCount = cardProps.expertReviewCount;
  }
  if (cardProps.isAutomatedBenchmark === true) {
    item.isAutomatedBenchmark = true;
  }
  if (compactSignal.verdict !== 'none') {
    item.radarSignal = compactSignal;
  }
  if (cardProps.minPrice > 0) {
    item.minPrice = cardProps.minPrice;
  }
  if (cardProps.maxPrice > 0) {
    item.maxPrice = cardProps.maxPrice;
  }
  if (cardProps.currency) {
    item.currency = cardProps.currency;
  }
  if (cardProps.priceUnit) {
    item.priceUnit = cardProps.priceUnit;
  }
  if (cardProps.savingsTerm) {
    item.savingsTerm = cardProps.savingsTerm;
  }
  if (cardProps.merchantCount > 0) {
    item.merchantCount = cardProps.merchantCount;
  }
  if (cardProps.saleState && cardProps.saleState !== 'on_sale') {
    item.saleState = cardProps.saleState;
  }
  if (cardProps.sizeChips && cardProps.sizeChips.length > 0) {
    item.sizeChips = cardProps.sizeChips;
  }
  if (cardProps.hasMultipleVariantPrices === true) {
    item.hasMultipleVariantPrices = true;
  }
  if (cardProps.entityType) {
    item.entityType = cardProps.entityType;
  }
  if (cardProps.imageLoading && cardProps.imageLoading !== 'lazy') {
    item.imageLoading = cardProps.imageLoading;
  }
  if (cardProps.fetchPriority && cardProps.fetchPriority !== 'auto') {
    item.fetchPriority = cardProps.fetchPriority;
  }

  return item as unknown as CatalogGridCardItem;
}

/**
 * Reconstructs full `ProductCardProps` from a slim `CatalogGridCardItem` and
 * shared grid-level defaults.
 */
export function expandCatalogGridCardItem(
  item: CatalogGridCardItem,
  categoryPath: string,
  verified = true
): ProductCardProps {
  const normalizedBase = categoryPath.replace(/\/+$/, '');
  const href =
    item.href ??
    (item.slug ? `${normalizedBase}/${item.slug}` : normalizedBase || '/');

  return {
    slug: item.slug,
    href,
    categoryPath,
    name: item.name,
    brand: item.brand,
    thumbnail: item.thumbnail ?? null,
    ...(item.isLogoThumbnail ? { isLogoThumbnail: true } : {}),
    ...(item.officialLogoUrl ? { officialLogoUrl: item.officialLogoUrl } : {}),
    ...(item.imageFallbacks ? { imageFallbacks: item.imageFallbacks } : {}),
    ...(item.tags ? { tags: item.tags } : {}),
    userScore: item.userScore ?? null,
    reviewCount: item.reviewCount ?? 0,
    expertScore: item.expertScore ?? null,
    ...(item.expertReviewCount && item.expertReviewCount > 0
      ? { expertReviewCount: item.expertReviewCount }
      : {}),
    ...(item.isAutomatedBenchmark ? { isAutomatedBenchmark: true } : {}),
    radarSignal: item.radarSignal ?? DEFAULT_NONE_RADAR_SIGNAL,
    minPrice: item.minPrice ?? 0,
    maxPrice: item.maxPrice ?? 0,
    ...(item.currency ? { currency: item.currency } : {}),
    ...(item.priceUnit ? { priceUnit: item.priceUnit } : {}),
    ...(item.savingsTerm ? { savingsTerm: item.savingsTerm } : {}),
    merchantCount: item.merchantCount ?? 0,
    ...(item.saleState ? { saleState: item.saleState } : {}),
    ...(verified ? { verified: true } : {}),
    ...(item.sizeChips ? { sizeChips: item.sizeChips } : {}),
    ...(item.hasMultipleVariantPrices
      ? { hasMultipleVariantPrices: true }
      : {}),
    ...(item.entityType ? { entityType: item.entityType } : {}),
    ...(item.imageLoading ? { imageLoading: item.imageLoading } : {}),
    ...(item.fetchPriority ? { fetchPriority: item.fetchPriority } : {}),
  };
}
