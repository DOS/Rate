/**
 * Open-Core Data Contracts for E-Commerce Product Ingestion
 * Decouples the public Normalization, Entity Matching & AI Spec Enricher engine
 * from private scraper implementations (see DOS/Rate-Services).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { SupportedPriceCurrency, SupportedServicePlatform } from '@repo/shared-data';
export {
  MAX_VALID_VND_PRICE,
  EntityTypeSchema,
  PlacePriceTierSchema,
  PlacePriceUnitSchema,
  PlaceDetailSchema,
  SupportedEcommercePlatformSchema,
  SUPPORTED_SERVICE_PLATFORMS,
  SupportedServicePlatformSchema,
  SupportedIngestionPlatformSchema,
  SUPPORTED_RETAIL_INGESTION_PLATFORMS,
  SupportedPriceCurrencySchema,
  ScrapedReviewerSchema,
  ScrapedReviewSchema,
  ScrapedProductSchema,
  type EntityType,
  type PlacePriceTier,
  type PlacePriceUnit,
  type PlaceDetail,
  type SupportedServicePlatform,
  type SupportedIngestionPlatform,
  type SupportedPriceCurrency,
  type ValidatedScrapedProduct,
} from '@repo/shared-data';

export type RateSupabaseClient = SupabaseClient;

/**
 * Scopes a SupabaseClient instance to the `rate` schema without using `any`.
 */
export function scopeSupabaseToRate(client: SupabaseClient): RateSupabaseClient {
  if (
    !client ||
    typeof client !== 'object' ||
    typeof (client as unknown as { schema?: unknown }).schema !== 'function'
  ) {
    throw new Error('scopeSupabaseToRate requires a valid SupabaseClient with a .schema() method');
  }
  return (client as unknown as { schema: (name: 'rate') => RateSupabaseClient }).schema('rate');
}

export type SupportedEcommercePlatform =
  | 'shopee'
  | 'lazada'
  | 'tiki'
  | 'tiktok'
  | 'cellphones'
  | 'tgdd'
  | 'fptshop'
  | 'hoangha'
  | 'didongviet'
  | 'phongvu'
  | 'dienmayxanh'
  | 'topzone'
  | 'gearvn'
  | 'nguyenkim'
  | 'shopdunk'
  | 'hacom'
  | 'clickbuy'
  | 'viettelstore'
  | 'pico'
  | 'mediamart'
  | 'memoryzone'
  | 'anphatpc';

export type SupportedPlatform =
  | SupportedEcommercePlatform
  | SupportedServicePlatform
  | 'avakids'
  | 'pharmacity'
  | 'kidsplaza'
  | 'concung';

/**
 * Reviewer metadata scraped alongside a review. What each platform exposes differs
 * (Shopee: user id + shop page; Tiki: join date, review count, purchase flag;
 * retail chains: only a "đã mua" badge), so every field is optional and
 * `undefined` means "the platform does not say", never "no".
 */
export interface ScrapedReviewer {
  /** Pseudonymous stable key (keyed hash of platform + platform user id). Never the raw id. */
  key?: string;
  /** Platform marks the review as anonymous / hides the reviewer's identity. */
  isAnonymous?: boolean;
  /** Public profile page on the platform, when one exists. */
  profileUrl?: string;
  /** Account creation time on the platform (ISO 8601). */
  joinedAt?: string;
  /** Total reviews this account has written on the platform. */
  totalReviews?: number;
  /** Helpful / thank votes this account has received across its reviews. */
  helpfulVotes?: number;
  /** Platform confirms this reviewer bought the item. */
  verifiedPurchase?: boolean;
  /** Purchase time as reported by the platform (ISO 8601). */
  purchasedAt?: string;
  /** Platform flags the reviewer as a repeat buyer of this item/shop. */
  repeatPurchase?: boolean;
}

export interface ShopeeReview {
  reviewId: string;
  author: string;
  /** Keyed HMAC of the original author name (RS), 16 to 128 chars of [A-Za-z0-9_-]. */
  authorKey?: string;
  authorAvatar?: string;
  ratingStar: number;
  comment: string;
  variation?: string;
  /** When the review was posted. Unset when the page does not show it; never the crawl time. */
  createdAt?: string;
  images: string[];
  videos?: string[];
  sellerReply?: string;
  /** When the seller reply was posted (ISO 8601). */
  sellerReplyAt?: string;
  /** Helpful/like count shown on the platform for this review. */
  likeCount?: number;
  reviewer?: ScrapedReviewer;
}

export interface ShopeeProduct {
  /** Platform identifier (defaults to 'shopee' for backward compatibility) */
  platform?: SupportedPlatform;
  /** Entity type supplied by trusted sources (e.g. 'service' for Wave E2, 'place' for Wave E4, 'organization' for Real Estate). */
  entityType?: 'product' | 'service' | 'place' | 'organization';
  /** Snake-case alias accepted by ScrapedProductSchema for entityType. */
  entity_type?: 'product' | 'service' | 'place' | 'organization';
  /** Optional explicit category slug hint from upstream crawler/feed. */
  categorySlug?: string;
  /** Snake-case alias accepted by ScrapedProductSchema for categorySlug. */
  category_slug?: string;
  /** Optional category-specific metadata payload. */
  metadata?: Record<string, unknown>;
  itemId: string;
  shopId: string;
  url: string;
  title: string;
  /** Optional brand hint from upstream crawler/feed. */
  brand?: string;
  description?: string;
  priceMin: number;
  priceMax: number;
  priceBeforeDiscount?: number;
  currency: SupportedPriceCurrency | (string & {});
  historicalSold: number;
  /**
   * Marketplace sold label (e.g. "20k+") when historicalSold is only that
   * label's floor; unset when historicalSold is an exact count.
   */
  historicalSoldDisplay?: string;
  /** Units in stock. Unset when the page does not show it (stored as null, not 0 = sold out). */
  stock?: number;
  ratingStar: number;
  ratingCount: number;
  ratingScoreDistribution?: number[];
  images: string[];
  models: Array<{
    modelId: string;
    name: string;
    price: number;
    stock?: number;
    sku?: string;
  }>;
  attributes: Array<{
    name: string;
    value: string;
  }>;
  shop: {
    shopId: string;
    name: string;
    isMall: boolean;
    ratingStar?: number;
    followerCount?: number;
    location?: string;
    url?: string;
  };
  reviews: ShopeeReview[];
  /**
   * True when the payload comes from a price-only source (e.g., Shopee Affiliate API)
   * and carries no newly scraped reviews or reviewer metadata.
   */
  pricesOnly?: boolean;
  /**
   * Optional explicit service Item/Variant key override (`brand:service-line:variant`),
   * validated via `isModelKey` and web-safe `?v=` variant pattern (`/^[a-z0-9][a-z0-9-]{0,40}$/`)
   * (DOS/Rate#2057).
   */
  explicitModelKey?: string;
  /** Optional trimmed display label for the explicit variant (1..80 chars). */
  explicitVariantName?: string;
  /** Optional numeric sort order (0..9999) so plans/tenors sort numerically. */
  explicitSortOrder?: number;
  /** Optional display name for the parent `rate.items` row when newly seeded. */
  explicitItemName?: string;
}

export type ScrapedProduct = ShopeeProduct;
export type ScrapedReview = ShopeeReview;
