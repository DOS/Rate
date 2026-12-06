/**
 * Ingestion pipeline: Multi-Platform Scraped Data (Shopee, Lazada, Tiki, CellphoneS, TGDD) -> Supabase Cloud Schema `rate`
 * Uses 2-Tier Architecture (rate.master_products + rate.products)
 * Automatic 10 Field Groups Normalization & Entity Matching via Postgres
 */
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { PlaceDetailSchema, type Database, type Json } from '@repo/shared-data';
import { minimumListingPriceVnd } from '@repo/shared-data/rules';
import {
  MAX_VALID_VND_PRICE,
  ScrapedProductSchema,
  scopeSupabaseToRate,
  type RateSupabaseClient,
  type ShopeeProduct,
  type ShopeeReview,
  type SupportedPlatform,
  type ValidatedScrapedProduct,
} from './types.js';
import {
  formulaTitleNeedsPack,
  isAccessoryTitle,
  NonNewListingError,
  ORGANIZATION_CATEGORY_SLUGS,
  ProductNormalizer,
  UnkeyableProductTitleError,
  SERVICE_CATEGORY_SLUGS,
  storedFormulaPack,
  WAVE_E3_CATEGORY_SLUGS,
  PLACE_CATEGORY_SLUGS,
} from './product-normalizer.js';
import {
  EntityMatcher,
  sanitizeHttpUrl,
  sanitizeHttpUrlList,
  type ItemMatchResult,
} from './entity-matcher.js';
import { effectiveProvinceCode } from './place-province.js';
import { warnPlaceIdentityDuplicates } from './place-identity-db.js';
import { resolveItemModelMode, type ItemModelMode } from './item-model-flag.js';
import { AiSpecEnricher, type AiSpecEnricherConfig } from './ai-spec-enricher.js';
import { AiReviewAnalyzer, type ReviewInputItem } from './ai-review-analyzer.js';
import { createImporterLogger, errorDetail } from './logger.js';
import { resolveBackfillSupabaseTarget } from './paging.js';
import {
  resolveClusterPeerFloorPrice,
  type ClusterPeerPriceCandidate,
} from './cluster-peer-floor.js';
import { probeImageUrl } from './image-probe.js';
import { foldLookalikes } from './lookalike-fold.js';
import { resolveListingRatingStar } from './listing-rating.js';
import { scoreSellerReviewRisk } from './merchant-review-risk.js';

dotenv.config({ quiet: true });

const logger = createImporterLogger('ShopeeIngestionPipeline');

function hashEntity(val: string): string {
  return '0x' + crypto.createHash('sha256').update(val.toLowerCase()).digest('hex');
}

const DISALLOWED_INGEST_ID_REGEX =
  /^(?:null|undefined|nan|infinity|-infinity|true|false|none|n\/a|unknown|__proto__|constructor|prototype)$/i;

export function sanitizeIngestionEntityId(raw: unknown, maxLen = 128): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  if (typeof raw === 'number' && (!Number.isFinite(raw) || raw <= 0)) return null;
  const cleaned = String(raw)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!cleaned || cleaned.length > maxLen || /\s/.test(cleaned)) return null;
  if (
    /^0+$/.test(cleaned) ||
    !/[\p{L}\p{N}]/u.test(cleaned) ||
    DISALLOWED_INGEST_ID_REGEX.test(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

export function platformReviewIdFor(r: ShopeeReview): string {
  const safeReview =
    r && typeof r === 'object' && !Array.isArray(r) ? r : ({} as Partial<ShopeeReview>);
  const cleanId = sanitizeIngestionEntityId(safeReview.reviewId, 160);
  if (cleanId) {
    return cleanId;
  }
  const author = String(safeReview.author || '').slice(0, 200);
  const rating =
    typeof safeReview.ratingStar === 'boolean' ? '' : String(safeReview.ratingStar ?? '');
  const variation = String(safeReview.variation || '').slice(0, 200);
  const createdAt = String(safeReview.createdAt || '').slice(0, 64);
  const comment = String(safeReview.comment || '').slice(0, 10_000);
  return (
    'rv-' +
    crypto
      .createHash('sha256')
      .update(`${author}|${rating}|${variation}|${createdAt}|${comment}`)
      .digest('hex')
  );
}

const SPEC_FIELD_GROUP_KEYS = [
  'availability',
  'design',
  'display',
  'hardware',
  'battery',
  'camera',
  'connectivity',
  'cellular',
  'multimedia',
  'regulatory',
] as const;

// One size token after spacing is folded: "1TB", "SSD512GB", "ROM128/256GB",
// "128/256/512GB", "1.5/2TB", "512GB/1TB", "12+256GB". A size glued to any
// other word ("Spark64/128GB") is not one.
const SIZE_TOKEN_RE =
  /^(?:SSD|ROM|HDD|EMMC|UFS)?:?(\d[\d.,]*(?:GB|TB)?(?:[/+]\d[\d.,]*(?:GB|TB)?)*(?<=GB|TB))$/i;
const SIZE_PART_RE = /^(\d+(?:[.,]\d+)?)(GB|TB)?$/i;
const RAM_LABEL_RE = /^RAM:?$/i;
const STORAGE_LABEL_RE = /^(?:SSD|ROM|HDD|EMMC|UFS):?$/i;
const MAX_TITLE_SCAN = 500;

const sizesOfToken = (list: string): number[] => {
  const parts = list.split(/[/+]/);
  const listUnit = SIZE_PART_RE.exec(parts[parts.length - 1])?.[2];
  if (!listUnit) return [];
  const sizes: number[] = [];
  for (const part of parts) {
    const sized = SIZE_PART_RE.exec(part);
    if (!sized) return [];
    const value = parseFloat(sized[1].replace(',', '.'));
    const unit = (sized[2] ?? listUnit).toUpperCase();
    if (Number.isFinite(value) && value > 0) {
      sizes.push(Math.round(unit === 'TB' ? value * 1024 : value));
    }
  }
  return sizes;
};

/**
 * The storage sizes, in GB, a title names (DOS/Rate#1197), RAM left out.
 * A RAM label next to a size binds to it when no other size sits on the
 * label's far side ("RAM 16GB", "64GB RAM"). Between two sizes it binds by
 * the title's habit: after it when the title writes labels first ("SSD 512GB
 * RAM 16GB"), else before it ("64GB RAM 1TB SSD"). Token by token, so the cost
 * stays linear in the title.
 */
export function titleStorageSizesGb(title: string): number[] {
  const tokens = title
    .slice(0, MAX_TITLE_SCAN)
    .replace(/\s+/g, ' ')
    .replace(/(\d) (GB|TB)\b/gi, '$1$2')
    .replace(/ ?([/+]) ?/g, '$1')
    // A unit followed by a suffix: "512GB-VN/A", "1TB.".
    .replace(/(\d(?:GB|TB))[-.:!]/gi, '$1 ')
    .split(/[\s,;|()[\]]+/)
    .filter(Boolean);
  const isSize = (i: number) => i >= 0 && i < tokens.length && SIZE_TOKEN_RE.test(tokens[i]);
  const isRamLabel = (i: number) => i >= 0 && i < tokens.length && RAM_LABEL_RE.test(tokens[i]);
  const isLabel = (t: string) => RAM_LABEL_RE.test(t) || STORAGE_LABEL_RE.test(t);
  const firstLabel = tokens.findIndex(isLabel);
  const firstSize = tokens.findIndex((_, i) => isSize(i));
  const labelsFirst = firstLabel !== -1 && firstLabel < firstSize;
  // Whether the RAM label at `label` names the size at `size` (a neighbour).
  const ramNames = (label: number, size: number) => {
    if (!isRamLabel(label)) return false;
    const far = label + (label - size);
    if (!isSize(far)) return true;
    return labelsFirst ? label < size : label > size;
  };
  const sizes: number[] = [];
  tokens.forEach((token, i) => {
    const size = SIZE_TOKEN_RE.exec(token);
    if (!size) return;
    const glued = token.length !== size[1].length;
    const isRam = !glued && (ramNames(i - 1, i) || ramNames(i + 1, i));
    if (!isRam) sizes.push(...sizesOfToken(size[1]));
  });
  return sizes;
}

/** Whether a title names a storage size, also as one of a list. */
export function titleNamesStorage(title: string, storageGb: number): boolean {
  return titleStorageSizesGb(title).includes(storageGb);
}

/**
 * Returns true if at least one of the 10 specification field groups contains a
 * non-empty value (ignoring top-level metadata keys such as `category_slug`).
 */
export function hasPopulatedSpecificationGroups(specs: unknown): boolean {
  if (!specs || typeof specs !== 'object' || Array.isArray(specs)) return false;
  const record = specs as Record<string, unknown>;
  for (const groupKey of SPEC_FIELD_GROUP_KEYS) {
    const group = record[groupKey];
    if (group && typeof group === 'object' && !Array.isArray(group)) {
      const hasValue = Object.values(group as Record<string, unknown>).some(v => {
        if (v === undefined || v === null) return false;
        if (typeof v === 'number') return Number.isFinite(v);
        if (typeof v === 'boolean') return true;
        if (Array.isArray(v)) {
          return v.some(
            item =>
              item !== undefined &&
              item !== null &&
              (typeof item === 'number'
                ? Number.isFinite(item)
                : typeof item === 'boolean'
                  ? true
                  : String(item)
                      .replace(/\p{Cc}+/gu, '')
                      .trim() !== '')
          );
        }
        return (
          String(v)
            .replace(/\p{Cc}+/gu, '')
            .trim() !== ''
        );
      });
      if (hasValue) return true;
    }
  }
  return false;
}

/**
 * Normalizes optional original/discount prices and variant models on a validated
 * product before writing to `rate.products` and `rate.price_history`:
 *  - clamps `priceMax` to `>= priceMin` (within `MAX_VALID_VND_PRICE`);
 *  - strips `priceBeforeDiscount` when `<= 0`, `< priceMin`, non-finite, or `> MAX_VALID_VND_PRICE`;
 *  - filters out variant `models` whose `price` is `<= 0`, non-finite, or `> MAX_VALID_VND_PRICE`.
 */
function cleanOptionalBrand(rawBrand: unknown): string | undefined {
  if (typeof rawBrand !== 'string') return undefined;
  const cleaned = rawBrand
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function cleanOptionalSellerReply(rawReply: unknown): string | null {
  if (typeof rawReply !== 'string') return null;
  const cleaned = rawReply
    .replace(/\r\n?/g, '\n')
    .replace(/[^\P{Cc}\n]+/gu, '')
    .trim()
    .slice(0, 5000)
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function cleanOptionalTimestamp(rawTs: unknown): string | null {
  if (typeof rawTs !== 'string') return null;
  const cleaned = rawTs.replace(/\p{Cc}+/gu, '').trim();
  if (!cleaned || cleaned.length > 64) return null;
  const parsedMs = Date.parse(cleaned);
  return Number.isFinite(parsedMs) && parsedMs > 0 ? new Date(parsedMs).toISOString() : null;
}

interface StoredSellerReply {
  sellerReply: string | null;
  sellerReplyAt: string | null;
}

/**
 * True when a crawled seller reply differs from the stored one. Timestamps are
 * compared as instants because PostgREST returns `+00:00` where the crawl has `Z`.
 * A crawl without a reply timestamp never clears or changes the stored one.
 */
function sellerReplyChanged(
  incoming: { seller_reply: string | null; seller_reply_at: string | null },
  stored: StoredSellerReply | undefined
): boolean {
  if (!incoming.seller_reply) return false;
  if (!stored || stored.sellerReply !== incoming.seller_reply) return true;
  if (!incoming.seller_reply_at) return false;
  const storedMs = stored.sellerReplyAt ? Date.parse(stored.sellerReplyAt) : Number.NaN;
  return storedMs !== Date.parse(incoming.seller_reply_at);
}

function prepareRawScrapedProduct(rawProduct: unknown): unknown {
  if (!rawProduct || typeof rawProduct !== 'object' || Array.isArray(rawProduct)) {
    return rawProduct;
  }
  const rawObj = rawProduct as Record<string, unknown>;
  const { brand: rawBrand, ...rest } = rawObj;
  const cleanedBrand = cleanOptionalBrand(rawBrand);
  const preserveNonStringBrand = rawBrand !== undefined && typeof rawBrand !== 'string';
  return {
    ...rest,
    ...(cleanedBrand !== undefined
      ? { brand: cleanedBrand }
      : preserveNonStringBrand
        ? { brand: rawBrand }
        : {}),
    ...(rawObj.category_slug === undefined && rawObj.categorySlug !== undefined
      ? { category_slug: rawObj.categorySlug }
      : {}),
    ...(rawObj.entity_type === undefined && rawObj.entityType !== undefined
      ? { entity_type: rawObj.entityType }
      : {}),
  };
}

export function normalizeScrapedProductPrices(
  product: Omit<ValidatedScrapedProduct, 'currency'> & {
    currency?: string;
    categorySlug?: string;
    entityType?: 'product' | 'service' | 'place' | 'organization';
  }
): ValidatedScrapedProduct {
  if (!product || typeof product !== 'object' || Array.isArray(product)) {
    throw new Error('normalizeScrapedProductPrices requires a non-null product object');
  }
  const normalizedCurrency =
    String(product.currency || 'VND')
      .trim()
      .toUpperCase() === 'PCT'
      ? 'PCT'
      : 'VND';
  const isPercentCurrency = normalizedCurrency === 'PCT';
  const roundPriceValue = (value: number): number =>
    isPercentCurrency ? Math.round(value * 100) / 100 : Math.round(value);
  const rawPriceMin = typeof product.priceMin === 'boolean' ? 0 : Number(product.priceMin);
  const priceMin =
    Number.isFinite(rawPriceMin) && rawPriceMin > 0
      ? Math.min(roundPriceValue(rawPriceMin), MAX_VALID_VND_PRICE)
      : 0;
  const rawPriceMax = typeof product.priceMax === 'boolean' ? Number.NaN : Number(product.priceMax);
  const roundedPriceMax = Number.isFinite(rawPriceMax) ? roundPriceValue(rawPriceMax) : Number.NaN;
  const priceMax =
    Number.isFinite(roundedPriceMax) &&
    roundedPriceMax >= priceMin &&
    roundedPriceMax <= MAX_VALID_VND_PRICE
      ? roundedPriceMax
      : priceMin;
  const rawBefore =
    product.priceBeforeDiscount !== undefined &&
    product.priceBeforeDiscount !== null &&
    typeof product.priceBeforeDiscount !== 'boolean'
      ? roundPriceValue(Number(product.priceBeforeDiscount))
      : undefined;
  const validBeforeDiscount =
    rawBefore !== undefined &&
    Number.isFinite(rawBefore) &&
    rawBefore > 0 &&
    rawBefore >= priceMin &&
    rawBefore <= MAX_VALID_VND_PRICE
      ? rawBefore
      : undefined;
  const models = Array.isArray(product.models)
    ? product.models
        .filter(m => {
          if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.price === 'boolean')
            return false;
          const p = roundPriceValue(Number(m.price));
          return Number.isFinite(p) && p > 0 && p <= MAX_VALID_VND_PRICE;
        })
        .map(m => ({
          ...m,
          price: roundPriceValue(Number(m.price)),
        }))
    : [];
  const rawSold =
    typeof product.historicalSold === 'boolean' ? Number.NaN : Number(product.historicalSold);
  const historicalSold =
    Number.isFinite(rawSold) && rawSold >= 0 ? Math.min(Math.floor(rawSold), 1_000_000_000) : 0;
  const rawRatingStar =
    typeof product.ratingStar === 'boolean' ? Number.NaN : Number(product.ratingStar);
  const ratingStar =
    Number.isFinite(rawRatingStar) && rawRatingStar >= 0 && rawRatingStar <= 5 ? rawRatingStar : 0;
  const rawRatingCount =
    typeof product.ratingCount === 'boolean' ? Number.NaN : Number(product.ratingCount);
  const ratingCount =
    Number.isFinite(rawRatingCount) && rawRatingCount >= 0
      ? Math.min(Math.floor(rawRatingCount), 100_000_000)
      : 0;
  const images = sanitizeHttpUrlList(product.images);
  const safeShop =
    product.shop && typeof product.shop === 'object' && !Array.isArray(product.shop)
      ? product.shop
      : ({} as ValidatedScrapedProduct['shop']);
  const shopUrl = sanitizeHttpUrl(safeShop.url) ?? undefined;
  const reviews = Array.isArray(product.reviews)
    ? product.reviews
        .filter((r): r is ShopeeReview => Boolean(r && typeof r === 'object' && !Array.isArray(r)))
        .map(r => ({
          ...r,
          authorAvatar: sanitizeHttpUrl(r.authorAvatar) ?? undefined,
          images: sanitizeHttpUrlList(r.images),
          ...(r.videos !== undefined ? { videos: sanitizeHttpUrlList(r.videos) } : {}),
          reviewer:
            r.reviewer && typeof r.reviewer === 'object' && !Array.isArray(r.reviewer)
              ? {
                  ...r.reviewer,
                  profileUrl: sanitizeHttpUrl(r.reviewer.profileUrl) ?? undefined,
                }
              : undefined,
        }))
    : [];
  const resolvedCategorySlug = product.category_slug ?? product.categorySlug;
  const resolvedEntityType = product.entity_type ?? product.entityType;
  const { brand: rawBrand, ...productRest } = product;
  const normalizedBrand = cleanOptionalBrand(rawBrand)?.slice(0, 120).trim();
  return {
    ...productRest,
    ...(normalizedBrand ? { brand: normalizedBrand } : {}),
    ...(resolvedCategorySlug !== undefined ? { category_slug: resolvedCategorySlug } : {}),
    ...(resolvedEntityType !== undefined ? { entity_type: resolvedEntityType } : {}),
    currency: normalizedCurrency,
    priceMin,
    priceMax,
    priceBeforeDiscount: validBeforeDiscount,
    historicalSold,
    ratingStar,
    ratingCount,
    images,
    models,
    shop: {
      ...safeShop,
      url: shopUrl,
    },
    reviews,
  };
}

export {
  resolveClusterPeerFloorPrice,
  type ClusterPeerPriceCandidate,
} from './cluster-peer-floor.js';

export interface ShopeeIngestionPipelineConfig extends AiSpecEnricherConfig {
  /**
   * Optional pre-scoped `rate` schema Supabase client for dependency injection / deterministic testing.
   */
  supabaseClient?: RateSupabaseClient;
  /** Item model rollout mode; defaults to the `RATE_ITEM_MODEL` env (see item-model-flag.ts). */
  itemModel?: ItemModelMode;
}

export interface IngestOptions {
  /**
   * Master product this listing is already known to belong to. Used when it exists;
   * otherwise the listing goes through entity matching as usual.
   */
  masterIdHint?: string | null;
  /**
   * Item this listing is known to belong to, for a page that states no size
   * (DOS/Rate#1151). Its variant still comes from the title. Ignored when
   * `masterIdHint` resolves.
   */
  itemIdHint?: string | null;
  /**
   * When true, skips Step 6 review re-analysis so price-only (affiliate) ingests
   * do not re-score stored reviews without reviewer metadata or pay an extra AI pass.
   */
  skipReviewAnalysis?: boolean;
  /**
   * Alias for `skipReviewAnalysis` for price-only (affiliate) ingests.
   */
  pricesOnly?: boolean;
  /**
   * Optional explicit service Item/Variant key override (`brand:service-line:variant`),
   * validated via `ScrapedProductSchema` (DOS/Rate#2057).
   */
  explicitModelKey?: string;
  /** Optional trimmed display label for the explicit variant (1..80 chars). */
  explicitVariantName?: string;
  /** Optional numeric sort order (0..9999) so plans/tenors sort numerically. */
  explicitSortOrder?: number;
  /** Optional display name for the parent `rate.items` row when newly seeded. */
  explicitItemName?: string;
}

export class ShopeeIngestionPipeline {
  private supabase: RateSupabaseClient;
  private normalizer: ProductNormalizer;
  private matcher: EntityMatcher;
  private enricher: AiSpecEnricher;
  private reviewAnalyzer: AiReviewAnalyzer;
  private categoryIdBySlug = new Map<string, string>();

  constructor(aiConfig?: ShopeeIngestionPipelineConfig) {
    if (aiConfig?.supabaseClient) {
      this.supabase = aiConfig.supabaseClient;
    } else {
      const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
      const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_KEY || '').trim();

      if (!rawUrl.trim() || !key) {
        throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
      }
      const { url } = resolveBackfillSupabaseTarget(rawUrl);

      const admin = createClient(url, key, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      // Scope to rate schema
      this.supabase = scopeSupabaseToRate(admin);
    }
    this.normalizer = new ProductNormalizer();
    this.enricher = new AiSpecEnricher(aiConfig);
    this.reviewAnalyzer = new AiReviewAnalyzer(aiConfig);
    this.matcher = new EntityMatcher(this.supabase, this.enricher, {
      itemModel: aiConfig?.itemModel,
      imageProbe: url => probeImageUrl(url),
    });
  }

  /**
   * Which of `ids` this product already stores. Filters on the ids (50 per
   * request, a short URL) instead of reading every stored review, which
   * PostgREST caps at max-rows.
   */
  /**
   * Keep the per-review author key RS computed (DOS/Rate#1614) in rate.review_author_keys,
   * a table anon cannot read. Never fails the ingest: without a key the analyzer falls back
   * to author_name.
   */
  private async storeAuthorKeys(
    productId: string,
    reviews: readonly ShopeeReview[]
  ): Promise<void> {
    const keyByPlatformId = new Map<string, string>();
    for (const r of reviews) {
      const platformId = platformReviewIdFor(r);
      if (platformId && typeof r.authorKey === 'string' && r.authorKey) {
        keyByPlatformId.set(platformId, r.authorKey);
      }
    }
    if (keyByPlatformId.size === 0) return;
    try {
      const platformIds = [...keyByPlatformId.keys()];
      for (let i = 0; i < platformIds.length; i += 50) {
        const chunk = platformIds.slice(i, i + 50);
        const { data: rows, error: lookupErr } = await this.supabase
          .from('reviews')
          .select('id, platform_review_id')
          .eq('product_id', productId)
          .in('platform_review_id', chunk);
        if (lookupErr) throw new Error(lookupErr.message);
        const payload = (rows || [])
          .map(row => ({
            review_id: row.id as string,
            author_key: keyByPlatformId.get(row.platform_review_id as string),
          }))
          .filter(p => Boolean(p.review_id && p.author_key));
        if (payload.length === 0) continue;
        const { error: upsertErr } = await this.supabase
          .from('review_author_keys')
          .upsert(payload, { onConflict: 'review_id' });
        if (upsertErr) throw new Error(upsertErr.message);
      }
    } catch (err) {
      logger.warn(
        'ingest.author_keys_store_warn',
        `Could not store review author keys: ${err instanceof Error ? err.message : String(err)}`,
        { productId }
      );
    }
  }

  /** Author keys of stored reviews by review id; empty when none or the read fails. */
  private async loadAuthorKeys(
    productId: string,
    reviewIds: readonly string[]
  ): Promise<Map<string, string>> {
    let out = new Map<string, string>();
    const ids = reviewIds.filter(Boolean);
    try {
      for (let i = 0; i < ids.length; i += 100) {
        const { data, error } = await this.supabase
          .from('review_author_keys')
          .select('review_id, author_key')
          .in('review_id', ids.slice(i, i + 100));
        if (error) throw new Error(error.message);
        for (const row of data || []) {
          if (row.review_id && row.author_key)
            out.set(String(row.review_id), String(row.author_key));
        }
      }
    } catch (err) {
      // All or nothing: a partial map would mix key and name identities in one analysis.
      out = new Map<string, string>();
      logger.warn(
        'ingest.author_keys_load_warn',
        `Review analysis falls back to author_name: ${err instanceof Error ? err.message : String(err)}`,
        { productId }
      );
    }
    return out;
  }

  /**
   * Looks up already-stored reviews by platform review id, with their stored seller
   * reply, so recrawls can skip reply UPDATEs that would change nothing.
   */
  private async findExistingReviews(
    productId: string,
    ids: readonly string[],
    errorPrefix: string
  ): Promise<Map<string, StoredSellerReply>> {
    const found = new Map<string, StoredSellerReply>();
    const safeProductId = sanitizeIngestionEntityId(productId, 128) ?? '';
    if (!safeProductId || !Array.isArray(ids) || ids.length === 0) return found;
    const unique = [
      ...new Set(
        ids.map(id => sanitizeIngestionEntityId(id, 160)).filter((id): id is string => id !== null)
      ),
    ].slice(0, 1_000);
    type StoredReviewRow = {
      platform_review_id: string;
      seller_reply?: string | null;
      seller_reply_at?: string | null;
    };
    type StoredReviewResult = PromiseLike<{
      data: StoredReviewRow[] | null;
      error: { message: string } | null;
    }>;
    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const eqBuilder = this.supabase
        .from('reviews')
        .select('platform_review_id, seller_reply, seller_reply_at')
        .eq('product_id', safeProductId) as unknown as {
        in?: (col: string, vals: string[]) => StoredReviewResult;
        not: (col: string, op: string, val: null) => StoredReviewResult;
      };
      const { data, error } =
        typeof eqBuilder.in === 'function'
          ? await eqBuilder.in('platform_review_id', chunk)
          : await eqBuilder.not('platform_review_id', 'is', null);
      if (error) throw new Error(`${errorPrefix}: ${error.message}`);
      for (const r of (data || []) as StoredReviewRow[]) {
        if (!r || typeof r !== 'object') continue;
        const cleanRevId = sanitizeIngestionEntityId(r.platform_review_id, 160);
        if (cleanRevId) {
          found.set(cleanRevId, {
            sellerReply: typeof r.seller_reply === 'string' ? r.seller_reply : null,
            sellerReplyAt: typeof r.seller_reply_at === 'string' ? r.seller_reply_at : null,
          });
        }
      }
      if (typeof eqBuilder.in !== 'function') break;
    }
    return found;
  }

  /**
   * Initializes category lookup across all canonical categories
   */
  public async init(): Promise<void> {
    const { data: cats, error: catsErr } = await this.supabase
      .from('categories')
      .select('id, slug');
    if (catsErr) {
      throw new Error(`Failed to initialize categories: ${catsErr.message}`);
    }

    for (const c of cats || []) {
      if (!c || typeof c !== 'object') continue;
      const safeSlug = sanitizeIngestionEntityId(c.slug, 120) ?? '';
      const safeId =
        typeof c.id === 'string' && !/[\s\p{Cc}]/u.test(c.id.trim())
          ? (sanitizeIngestionEntityId(c.id.trim(), 128) ?? '')
          : '';
      if (!safeSlug || !safeId) continue;
      this.categoryIdBySlug.set(safeSlug, safeId);
    }

    const aiInfo = this.enricher.getProviderInfo();
    logger.info(
      'ingest.init',
      `AI Spec Enricher status: provider=${aiInfo.provider}, model=${aiInfo.model}, configured=${aiInfo.configured}`,
      {
        provider: aiInfo.provider,
        model: aiInfo.model,
        configured: aiInfo.configured,
      }
    );
  }

  /**
   * A formula-milk crawl that arrives without the pack (no `custom_fields.weight_or_size`, no
   * pack in the title) keeps the pack the stored listing already states, so the key does not
   * flip between the packed and the packless one from crawl to crawl (DOS/Rate#2543). Only a
   * packless formula title reads the stored row, and only the pack is carried over.
   */
  private async withStoredFormulaPack<
    T extends {
      title: string;
      platform?: string;
      itemId: string;
      metadata?: unknown;
      categorySlug?: string | null;
    },
  >(product: T): Promise<T> {
    // A caller that names another category than mother-baby skips the read.
    if (product.categorySlug && product.categorySlug !== 'mother-baby') return product;
    if (!formulaTitleNeedsPack(product.title) || storedFormulaPack(product.metadata))
      return product;
    const { data, error } = await this.supabase
      .from('products')
      .select('metadata')
      .eq('platform', product.platform || 'shopee')
      .eq('platform_item_id', product.itemId)
      .maybeSingle();
    if (error) throw new Error(`Failed to read the stored formula pack: ${error.message}`);
    const stored = (data as { metadata?: unknown } | null)?.metadata;
    const pack = storedFormulaPack(stored);
    if (!pack) return product;
    const own =
      product.metadata && typeof product.metadata === 'object' && !Array.isArray(product.metadata)
        ? (product.metadata as Record<string, unknown>)
        : {};
    const ownCustom =
      own.custom_fields &&
      typeof own.custom_fields === 'object' &&
      !Array.isArray(own.custom_fields)
        ? (own.custom_fields as Record<string, unknown>)
        : {};
    return {
      ...product,
      metadata: { ...own, custom_fields: { ...ownCustom, weight_or_size: pack } },
    };
  }

  /**
   * Ingest a full e-commerce product or service feed row into rate schema
   * with canonical Master Product deduplication.
   */
  public async ingestProduct(
    rawProduct: ShopeeProduct,
    report?: (section: 'merchant' | 'master' | 'listing' | 'price' | 'reviews') => Promise<void>,
    options: IngestOptions = {}
  ): Promise<{
    productId: string;
    merchantId: string;
    /** The listing's variant; null only in `RATE_ITEM_MODEL=nullable_variant` (no variant). */
    masterId: string | null;
    /** The listing's Item; null only if unlinked/missing. */
    itemId: string | null;
    platform: SupportedPlatform;
  }> {
    if (!options || typeof options !== 'object' || Array.isArray(options)) options = {};
    const rawWithExplicitOverrides =
      options.explicitModelKey !== undefined ||
      options.explicitVariantName !== undefined ||
      options.explicitSortOrder !== undefined ||
      options.explicitItemName !== undefined
        ? {
            ...(rawProduct && typeof rawProduct === 'object' && !Array.isArray(rawProduct)
              ? rawProduct
              : {}),
            ...(options.explicitModelKey !== undefined
              ? { explicitModelKey: options.explicitModelKey }
              : {}),
            ...(options.explicitVariantName !== undefined
              ? { explicitVariantName: options.explicitVariantName }
              : {}),
            ...(options.explicitSortOrder !== undefined
              ? { explicitSortOrder: options.explicitSortOrder }
              : {}),
            ...(options.explicitItemName !== undefined
              ? { explicitItemName: options.explicitItemName }
              : {}),
          }
        : rawProduct;
    const scrapedProduct = normalizeScrapedProductPrices(
      ScrapedProductSchema.parse(prepareRawScrapedProduct(rawWithExplicitOverrides))
    );
    // Fold look-alike letters once, here, so the normalizer, the storage, pack and model-code
    // checks below and the stored title all read the same text (DOS/Rate#3062).
    const parsedProduct = { ...scrapedProduct, title: foldLookalikes(scrapedProduct.title) };
    const product = await this.withStoredFormulaPack(parsedProduct);
    if (
      !Number.isFinite(product.priceMin) ||
      product.priceMin < 0 ||
      product.priceMin > MAX_VALID_VND_PRICE
    ) {
      throw new Error(
        `Cannot ingest unpriced or out-of-bounds product listing (priceMin=${product.priceMin})`
      );
    }

    // Normalize first: unpriced check, E3 20k floor, and UnkeyableProductTitleError run
    // before any category lookup or DB write. With a masterIdHint whose row is gone,
    // the matcher throws after the merchant upsert instead.
    const candidate = this.normalizer.normalize(product);
    const resolvedEntityType: 'product' | 'service' | 'place' | 'organization' =
      candidate.entity_type ??
      (SERVICE_CATEGORY_SLUGS.has(candidate.category_slug)
        ? 'service'
        : PLACE_CATEGORY_SLUGS.has(candidate.category_slug)
          ? 'place'
          : ORGANIZATION_CATEGORY_SLUGS.has(candidate.category_slug)
            ? 'organization'
            : 'product');
    if (
      resolvedEntityType !== 'place' &&
      resolvedEntityType !== 'organization' &&
      product.priceMin <= 0
    ) {
      throw new Error(
        `Cannot ingest unpriced or out-of-bounds product listing (priceMin=${product.priceMin})`
      );
    }
    if (
      WAVE_E3_CATEGORY_SLUGS.has(candidate.category_slug) ||
      resolvedEntityType === 'place' ||
      resolvedEntityType === 'organization'
    ) {
      const minListingFloor = minimumListingPriceVnd([product.title, product.url], {
        categorySlug: candidate.category_slug,
        entityType: resolvedEntityType,
        currency: product.currency,
      });
      if (minListingFloor > 0 && product.priceMin < minListingFloor) {
        throw new Error(
          `Cannot ingest listing below category minimum floor (priceMin=${product.priceMin}, minFloor=${minListingFloor}, category=${candidate.category_slug})`
        );
      }
    }
    if (this.categoryIdBySlug.size === 0) {
      await this.init();
    }

    const platform: SupportedPlatform = product.platform || 'shopee';
    const platLogger = logger.child({ platform });

    platLogger.info('ingest.start', `Processing: "${product.title}"`, {
      itemId: product.itemId,
      shopId: product.shop.shopId,
    });

    // With a masterIdHint the title's key is not used; the matcher still rejects
    // the candidate if the hint does not resolve. An accessory is rejected even with a
    // hint: a crawl for a device's master also finds its cases (DOS/Rate#1505).
    if (
      candidate.keyable === false &&
      (!options.masterIdHint || isAccessoryTitle(product.title, candidate.category_slug))
    ) {
      throw new UnkeyableProductTitleError(product.title);
    }
    // A used, like-new or refurbished listing is rejected even with a hint: with no
    // stored condition, its price would become the new device's min_price (DOS/Rate#1430).
    // Only the title decides: description boilerplate ("không bán hàng cũ", "99% khách
    // hàng hài lòng") would drop new listings, so a description hit still only sets needs_review.
    const condition = candidate.title_condition ?? 'new';
    if (condition !== 'new') {
      throw new NonNewListingError(product.title, condition);
    }

    // 1. Upsert merchant
    const entityHash = hashEntity(`${platform}:${product.shop.shopId}`);
    const { data: merchant, error: merchantErr } = await this.supabase
      .from('merchants')
      .upsert(
        {
          platform,
          platform_shop_id: product.shop.shopId,
          name: product.shop.name,
          url: product.shop.url || null,
          is_official: product.shop.isMall,
          rating_star: product.shop.ratingStar || null,
          follower_count: product.shop.followerCount || 0,
          location: product.shop.location || null,
          entity_hash: entityHash,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'platform,platform_shop_id' }
      )
      .select('id')
      .single();

    if (merchantErr || !merchant) {
      throw new Error(
        `Failed to upsert merchant (shop ${product.shop.shopId}, item ${product.itemId})${errorDetail(merchantErr)}`
      );
    }

    const merchantId = merchant.id;
    platLogger.info(
      'ingest.merchant_resolved',
      `Merchant resolved: ${product.shop.name} -> ID: ${merchantId}`,
      { merchantId, shopName: product.shop.name }
    );
    await report?.('merchant');

    // 2. Match / Seed Master Product
    const targetCategorySlug = candidate.category_slug || 'smartphones';
    const resolvedCategoryId = this.categoryIdBySlug.get(targetCategorySlug) ?? null;
    if (
      !resolvedCategoryId &&
      this.categoryIdBySlug.size > 0 &&
      targetCategorySlug !== 'smartphones' &&
      !options.masterIdHint
    ) {
      throw new Error(
        `Missing category_id for canonical slug "${targetCategorySlug}" in rate.categories`
      );
    }

    platLogger.info(
      'ingest.specs_normalized',
      `Specs normalized -> Key: "${candidate.model_key}", Category: ${candidate.category_slug || 'smartphones'}, RAM: ${candidate.ram_gb}GB, Storage: ${candidate.storage_gb}GB`,
      {
        modelKey: candidate.model_key,
        categorySlug: candidate.category_slug || 'smartphones',
        ramGb: candidate.ram_gb,
        storageGb: candidate.storage_gb,
      }
    );

    // A caller that already verified the master (coverage discovery, or a refresh of
    // a listing that is already clustered) keeps the listing on it instead of
    // re-matching every crawl, which can split it onto a new draft master.
    // A matcher with no mode (e.g. a test double) falls back to resolveItemModelMode().
    const itemModel: ItemModelMode = this.matcher.itemModel ?? resolveItemModelMode();
    let hinted: ItemMatchResult | null = null;
    // undefined = leave the stored variant_source as it is.
    let hintedVariantSource: ItemMatchResult['variantSource'] | undefined;
    // A hinted master left on a storage conflict: its stats follow the move if
    // the stored listing row does not carry a different previous cluster.
    let ignoredHintMasterId: string | null = null;
    let safeItemIdHint =
      typeof options.itemIdHint === 'string'
        ? (sanitizeIngestionEntityId(options.itemIdHint, 128) ?? '')
        : '';
    const safeMasterIdHint =
      typeof options.masterIdHint === 'string'
        ? (sanitizeIngestionEntityId(options.masterIdHint, 128) ?? '')
        : '';
    if (safeMasterIdHint) {
      const { data: hintData, error: hintErr } = await this.supabase
        .from('master_products')
        .select('id, specifications, storage_gb, status, item_id, variant_key')
        .eq('id', safeMasterIdHint)
        .maybeSingle();
      if (hintErr) {
        throw new Error(
          `Failed to verify masterIdHint (${safeMasterIdHint})${errorDetail(hintErr)}`
        );
      }
      const hintRow = hintData as {
        id?: string;
        specifications?: Record<string, unknown> | null;
      } | null;
      const hintMeta = hintData as {
        status?: unknown;
        item_id?: unknown;
        variant_key?: unknown;
        storage_gb?: unknown;
      } | null;
      // A hint to a master that no longer exists is dropped: log it so a stale
      // caller is found (DOS/Rate#1432).
      if (!hintRow?.id) {
        platLogger.warn(
          'ingest.master_hint_missing',
          `masterIdHint ${safeMasterIdHint} matches no master: matching from the title`,
          { masterId: safeMasterIdHint, platformItemId: product.itemId }
        );
      }
      // The page states a storage the hinted master does not have (a 1TB page
      // hinted to the 512GB master): the hint is not applied and the listing is
      // matched like any other (DOS/Rate#1197). A page with no stated storage,
      // a title that also names the hinted size ("256/512GB") and a title too
      // bare to match keep the hint. A size the model is not sold in ("iPhone 17e 128GB",
      // keyed ':unknown') is stated too, and conflicts the same way (DOS/Rate#1739).
      const hintStorageGb = Number(hintMeta?.storage_gb);
      const pageStorageGb =
        candidate.variant_source === 'title' && typeof candidate.storage_gb === 'number'
          ? candidate.storage_gb
          : typeof candidate.unsold_storage_gb === 'number'
            ? candidate.unsold_storage_gb
            : null;
      const storageConflict =
        candidate.keyable !== false &&
        pageStorageGb !== null &&
        pageStorageGb > 0 &&
        Number.isFinite(hintStorageGb) &&
        hintStorageGb > 0 &&
        pageStorageGb !== hintStorageGb &&
        !titleNamesStorage(product.title, hintStorageGb);
      const hintItemId = sanitizeIngestionEntityId(hintMeta?.item_id, 128);
      if (hintRow?.id && storageConflict) {
        platLogger.warn(
          'ingest.master_hint_storage_conflict',
          `masterIdHint ${hintRow.id} ignored: the page states ${pageStorageGb}GB, the master is ${hintStorageGb}GB`,
          {
            masterId: hintRow.id,
            pageStorageGb,
            hintStorageGb,
          }
        );
        ignoredHintMasterId = hintRow.id;
        // The hinted variant's Item still holds the listing's model.
        if (hintItemId && !safeItemIdHint) safeItemIdHint = hintItemId;
      } else if (hintRow?.id && hintMeta?.status === 'archived') {
        // A retired master (an Item's `unknown` variant after M3) must not take the
        // listing back: the hint maps to its Item, and the variant comes from the title.
        platLogger.info(
          'ingest.master_hint_archived',
          `masterIdHint ${hintRow.id} is archived: matching under its Item ${hintItemId ?? '(none)'}`,
          { masterId: hintRow.id, itemId: hintItemId }
        );
        if (hintItemId) safeItemIdHint = hintItemId;
      } else if (hintRow?.id) {
        hinted = { masterId: hintRow.id, itemId: hintItemId, isNew: false, variantSource: null };
        // The title's variant source holds only when it names the hinted variant.
        hintedVariantSource =
          candidate.variant_known && candidate.variant_key === hintMeta?.variant_key
            ? (candidate.variant_source ?? null)
            : undefined;
        const existingSpecs = (hintRow as { specifications?: Record<string, unknown> | null })
          .specifications;
        if (existingSpecs !== undefined && !hasPopulatedSpecificationGroups(existingSpecs)) {
          try {
            await this.matcher.enrichMasterProductById(hintRow.id);
          } catch (enrichErr: unknown) {
            const msg = enrichErr instanceof Error ? enrichErr.message : String(enrichErr);
            platLogger.warn(
              'ingest.master_hint_enrich_warn',
              `Could not enrich hinted master ${hintRow.id}: ${msg}`,
              { masterId: hintRow.id }
            );
          }
        }
      }
    }
    const resolved =
      hinted ??
      (await this.matcher.resolveItemAndVariant(
        candidate,
        resolvedCategoryId || undefined,
        product.title,
        { itemIdHint: safeItemIdHint || null }
      ));
    const { isNew } = resolved;
    let itemId = resolved.itemId;
    let masterId = resolved.masterId;
    let variantSourceToWrite = hinted ? hintedVariantSource : resolved.variantSource;
    // The variant and Item the listing had before this crawl, so their stats follow a move.
    let previousClusterId: string | null = null;
    let previousItemId: string | null = null;
    // True when itemId comes from a kept variant: then it is written even when null.
    let itemIdFromKeptVariant = false;
    // A variant set by hand is evidence, never undone by a later page that just
    // does not state the size (design doc 4.4): only listing evidence
    // (variant_source set) may move it.
    const { data: stored, error: storedErr } = await this.supabase
      .from('products')
      .select('cluster_id, variant_source, item_id')
      .eq('platform', platform)
      .eq('platform_item_id', product.itemId)
      .maybeSingle();
    if (storedErr) {
      throw new Error(`Failed to read the stored listing variant: ${storedErr.message}`);
    }
    const storedClusterId = sanitizeIngestionEntityId(stored?.cluster_id, 128);
    previousClusterId = storedClusterId ?? ignoredHintMasterId;
    previousItemId = sanitizeIngestionEntityId(stored?.item_id, 128);
    // A hand-set variant always stays. A variant backed by listing evidence stays
    // when this crawl has none; a `legacy` or NULL-source link (e.g. a #1105
    // fuzzy link) does not. A caller hint is not overridden.
    const storedSource = stored?.variant_source;
    const keepStored =
      !hinted &&
      (storedSource === 'manual' ||
        (!resolved.variantSource &&
          (storedSource === 'title' || storedSource === 'sku' || storedSource === 'single_size')));
    if (storedClusterId && keepStored) {
      masterId = storedClusterId;
      variantSourceToWrite = undefined;
      // The kept variant brings its own Item: the title may now resolve to another
      // one (a repurposed listing), and a variant never sits under a foreign Item.
      const { data: keptVariant, error: keptErr } = await this.supabase
        .from('master_products')
        .select('id, item_id')
        .eq('id', storedClusterId)
        .maybeSingle();
      if (keptErr) {
        throw new Error(`Failed to read the kept variant's Item: ${keptErr.message}`);
      }
      const keptItemId = sanitizeIngestionEntityId(
        (keptVariant as { item_id?: unknown } | null)?.item_id,
        128
      );
      if (keptItemId !== itemId) {
        platLogger.info(
          'ingest.kept_variant_item',
          `Kept variant ${storedClusterId} belongs to Item ${keptItemId ?? '(none)'}, not the title's ${itemId ?? '(none)'}`,
          { masterId: storedClusterId, itemId: keptItemId, titleItemId: itemId }
        );
      }
      itemId = keptItemId;
      itemIdFromKeptVariant = true;
    }
    platLogger.info(
      'ingest.master_resolved',
      `Master Product ${hinted ? 'LINKED (caller hint)' : isNew ? 'CREATED' : 'LINKED'}: ID = ${masterId ?? '(no variant)'}`,
      { masterId, itemId, isNew, hinted: Boolean(hinted) }
    );
    await report?.('master');

    const itemColumns: { item_id?: string | null; variant_source?: string | null } = {};
    // A kept variant with no Item clears a stale item_id rather than leave it.
    if (itemId || itemIdFromKeptVariant) itemColumns.item_id = itemId;
    if (variantSourceToWrite !== undefined) itemColumns.variant_source = variantSourceToWrite;

    // 3. Upsert product listing into rate.products (linked via cluster_id)
    const { data: savedProduct, error: productErr } = await this.supabase
      .from('products')
      .upsert(
        {
          ...itemColumns,
          merchant_id: merchantId,
          cluster_id: masterId,
          category_id: resolvedCategoryId,
          platform,
          platform_item_id: product.itemId,
          title: product.title,
          brand: candidate.brand,
          description: product.description || '',
          price_current: product.priceMin,
          price_min: product.priceMin,
          price_max: product.priceMax,
          price_original: product.priceBeforeDiscount || null,
          currency: product.currency || 'VND',
          historical_sold: product.historicalSold || 0,
          historical_sold_display: product.historicalSoldDisplay ?? null,
          stock: product.stock ?? null,
          rating_star: resolveListingRatingStar(product.ratingStar, product.ratingCount),
          rating_count: product.ratingCount || 0,
          images: product.images || [],
          models: product.models || [],
          attributes: product.attributes || [],
          ...(product.metadata &&
          typeof product.metadata === 'object' &&
          !Array.isArray(product.metadata)
            ? { metadata: product.metadata }
            : {}),
          url: product.url,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'platform,platform_item_id' }
      )
      .select('id')
      .single();

    if (productErr || !savedProduct) {
      throw new Error(
        `Failed to upsert product listing (item ${product.itemId}, model_key ${candidate.model_key}, master ${masterId ?? 'none'})${errorDetail(productErr)}`
      );
    }

    const productId = savedProduct.id;
    platLogger.info('ingest.listing_upserted', `Listing upserted -> ID: ${productId}`, {
      productId,
      masterId,
    });

    // 3b. Refresh canonical master_products market stats (min_price, max_price, merchant_count) via SQL RPC (Audit C5)
    // A variant the listing just left is refreshed too, or it keeps the old price.
    const statsMasterIds = [masterId, previousClusterId].filter(
      (id, i, all): id is string => Boolean(id) && all.indexOf(id) === i
    );
    for (const statsMasterId of typeof this.supabase.rpc === 'function' ? statsMasterIds : []) {
      const { error: marketStatsErr } = await this.supabase.rpc('refresh_master_market_stats', {
        p_master_id: statsMasterId,
      });
      if (marketStatsErr) {
        platLogger.warn(
          'ingest.market_stats_rpc_warn',
          `Could not refresh master market stats via RPC${errorDetail(marketStatsErr)}`,
          { masterId: statsMasterId, productId, code: marketStatsErr.code }
        );
      }
    }
    // Then the Item roll-up (DOS-Me M2 `refresh_item_stats`, design doc 4.1), for the
    // Item the listing just left too.
    const statsItemIds = [itemId, previousItemId].filter(
      (id, i, all): id is string => Boolean(id) && all.indexOf(id) === i
    );
    for (const statsItemId of typeof this.supabase.rpc === 'function' ? statsItemIds : []) {
      const { error: itemStatsErr } = await this.supabase.rpc('refresh_item_stats', {
        p_item_id: statsItemId,
      });
      if (itemStatsErr) {
        platLogger.warn(
          'ingest.item_stats_rpc_warn',
          `Could not refresh Item stats via RPC${errorDetail(itemStatsErr)}`,
          { itemId: statsItemId, productId, code: itemStatsErr.code }
        );
      }
    }

    await report?.('listing');

    // 4. Smart Delta Price Compression + stable observation_id (Audit M7)
    // Prefer single-round-trip `rate.record_price_observation` RPC (performs 7-day delta
    // check + `ON CONFLICT (observation_id) WHERE observation_id IS NOT NULL DO NOTHING`).
    // Unpriced Wave E4 place listings (priceMin === 0) skip price_history writes.
    if (product.priceMin > 0) {
      const dayBucket = new Date().toISOString().slice(0, 10);
      const observationId =
        'px-' +
        crypto
          .createHash('sha256')
          .update(
            `${productId}|${product.priceMin}|${product.priceBeforeDiscount || ''}|${dayBucket}`
          )
          .digest('hex');

      let handledByObservationRpc = false;
      if (typeof this.supabase.rpc === 'function') {
        const { data: obsStatus, error: obsRpcErr } = await this.supabase.rpc(
          'record_price_observation',
          {
            p_product_id: productId,
            p_price: product.priceMin,
            p_price_original: product.priceBeforeDiscount || null,
            p_source: `${platform}_crawler`,
            p_observation_id: observationId,
            p_promotion_id: null,
          }
        );

        if (!obsRpcErr && typeof obsStatus === 'string') {
          handledByObservationRpc = true;
          if (obsStatus === 'unchanged_delta') {
            const priceLabel =
              product.currency === 'PCT'
                ? `${Number(product.priceMin).toFixed(2)}%`
                : `${Number(product.priceMin).toLocaleString('vi-VN')}₫`;
            platLogger.info(
              'ingest.price_delta_unchanged',
              `Delta Price Compression (RPC): price unchanged (${priceLabel}), skipping redundant history row.`,
              { productId, observationId, priceMin: product.priceMin, currency: product.currency }
            );
          } else if (obsStatus === 'deduped_conflict') {
            platLogger.info(
              'ingest.price_deduped_rpc',
              `Price observation already recorded via RPC (${observationId}), skipping.`,
              { productId, observationId }
            );
          }
        } else if (
          obsRpcErr &&
          !/function .*record_price_observation.* does not exist|PGRST202/i.test(
            `${obsRpcErr.code || ''} ${obsRpcErr.message || ''}`
          )
        ) {
          platLogger.warn(
            'ingest.price_rpc_fallback',
            `record_price_observation RPC warning (${obsRpcErr.message}); falling back to client-side delta check.`,
            { productId }
          );
        }
      }

      if (!handledByObservationRpc) {
        const { data: latestObsRows, error: latestObsErr } = await this.supabase
          .from('price_history')
          .select('observation_id, price, price_original, recorded_at')
          .eq('product_id', productId)
          .order('recorded_at', { ascending: false })
          .limit(1);
        // Without the last observation the unchanged-price check cannot run, and a
        // blind insert would add a redundant history row (DOS/Rate#1431).
        if (latestObsErr) {
          throw new Error(
            `Failed to read the latest price observation (product ${productId})${errorDetail(latestObsErr)}`
          );
        }

        const latestObs = Array.isArray(latestObsRows)
          ? (latestObsRows.find(row => row && typeof row === 'object' && !Array.isArray(row)) ??
            null)
          : null;
        const currentPrice = Number(product.priceMin);
        const currentOriginal = Number(product.priceBeforeDiscount || 0);
        const prevPrice = latestObs ? Number(latestObs.price) : -1;
        const prevOriginal = latestObs ? Number(latestObs.price_original || 0) : -1;
        const ageMs =
          latestObs && latestObs.recorded_at
            ? Date.now() - new Date(latestObs.recorded_at).getTime()
            : Number.POSITIVE_INFINITY;
        const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

        if (
          latestObs &&
          prevPrice === currentPrice &&
          prevOriginal === currentOriginal &&
          ageMs < sevenDaysMs
        ) {
          platLogger.info(
            'ingest.price_delta_unchanged_client',
            `Delta Price Compression: price unchanged (${currentPrice.toLocaleString('vi-VN')}₫, last anchor ${String(latestObs.recorded_at).slice(0, 10)}), skipping redundant history row.`,
            { productId, observationId }
          );
        } else {
          const { data: existingPrice, error: priceLookupErr } = await this.supabase
            .from('price_history')
            .select('observation_id')
            .eq('observation_id', observationId)
            .limit(1);
          if (priceLookupErr) {
            throw new Error(
              `Failed to check existing price observation: ${priceLookupErr.message}`
            );
          }
          if (Array.isArray(existingPrice) && existingPrice.length > 0) {
            platLogger.info(
              'ingest.price_deduped_client',
              `Price observation already recorded (${observationId}), skipping.`,
              { productId, observationId }
            );
          } else {
            const { error: priceErr } = await this.supabase.from('price_history').insert({
              product_id: productId,
              observation_id: observationId,
              price: product.priceMin,
              price_original: product.priceBeforeDiscount || null,
              recorded_at: new Date().toISOString(),
              source: `${platform}_crawler`,
            });
            if (priceErr) {
              const pCode = (priceErr as { code?: string }).code || '';
              if (pCode === '23505' || /duplicate key/i.test(priceErr.message)) {
                platLogger.warn(
                  'ingest.price_race_deduped',
                  'Concurrent price observation insert lost the race; treated as dedupe.',
                  { productId, observationId }
                );
              } else {
                throw new Error(
                  `Failed to record price history (observation ${observationId}): ${priceErr.message}`
                );
              }
            }
          }
        }
      }
    }
    await report?.('price');

    // 5. Batch insert reviews if available
    if (product.reviews && product.reviews.length > 0) {
      const reviewRows = product.reviews.map(r => {
        const sellerReply = cleanOptionalSellerReply(r.sellerReply);
        const sellerReplyAt = sellerReply ? cleanOptionalTimestamp(r.sellerReplyAt) : null;
        return {
          product_id: productId,
          platform_review_id: platformReviewIdFor(r),
          author_name: r.author,
          author_avatar: r.authorAvatar || null,
          rating_star: r.ratingStar,
          comment: r.comment,
          variation: r.variation || null,
          images: r.images || [],
          // null = the platform does not say (the column default `true` would claim a purchase we cannot confirm)
          is_verified_buyer: r.reviewer?.verifiedPurchase ?? null,
          platform_created_at: r.createdAt || null,
          seller_reply: sellerReply,
          seller_reply_at: sellerReplyAt,
        };
      });

      // Ask only about the ids in this batch: reading every stored id stops at
      // PostgREST's max-rows (1000), so popular products missed duplicates.
      const candidateIds = reviewRows
        .map(r => r.platform_review_id)
        .filter((id): id is string => Boolean(id));
      const storedReviews = await this.findExistingReviews(
        productId,
        candidateIds,
        'Failed to fetch existing reviews'
      );
      const seen = new Set(storedReviews.keys());
      const alreadyExistingIds = new Set(seen);
      const newRows = reviewRows.filter(r => {
        if (!r.platform_review_id) return true;
        if (seen.has(r.platform_review_id)) return false;
        seen.add(r.platform_review_id);
        return true;
      });

      if (newRows.length === 0) {
        platLogger.info(
          'ingest.reviews_none_new',
          `No new reviews to ingest (${seen.size} duplicates skipped).`,
          { productId, skippedDuplicates: seen.size }
        );
      } else {
        let pending = newRows;
        for (let pass = 0; pass < 2; pass++) {
          const { error: reviewErr } = await this.supabase.from('reviews').insert(pending);
          if (!reviewErr) {
            platLogger.info(
              'ingest.reviews_inserted',
              `Successfully ingested ${pending.length} reviews (batch pass ${pass + 1}).`,
              { productId, insertedCount: pending.length, pass: pass + 1 }
            );
            pending = [];
            break;
          }
          const code = (reviewErr as { code?: string }).code || '';
          const isRace = code === '23505' || /duplicate key/i.test(reviewErr.message);
          if (!isRace || pass > 0) {
            throw new Error(
              `Failed to insert reviews (product ${productId})${errorDetail(reviewErr)}`
            );
          }
          platLogger.warn(
            'ingest.reviews_race_retry',
            'Review batch hit a unique-index race; retrying the remainder.',
            { productId }
          );
          const nowSeen = await this.findExistingReviews(
            productId,
            pending.map(r => r.platform_review_id).filter((id): id is string => Boolean(id)),
            'Failed to refetch reviews after race'
          );
          pending = pending.filter(r => !nowSeen.has(r.platform_review_id as string));
        }
        if (pending.length > 0) {
          throw new Error(
            `Failed to insert reviews: unexplained retry state (${pending.length} rows left)`
          );
        }
      }
      await this.storeAuthorKeys(productId, product.reviews);
      // Rows stored before the platform's purchase flag was captured still carry the
      // column default; refresh it for reviews already in the DB.
      for (const verified of [true, false]) {
        const ids = Array.from(
          new Set(
            product.reviews
              .filter(r => r.reviewer?.verifiedPurchase === verified)
              .map(platformReviewIdFor)
          )
        );
        if (ids.length === 0) continue;
        for (let i = 0; i < ids.length; i += 100) {
          const chunk = ids.slice(i, i + 100);
          const { error: verifiedErr } = await this.supabase
            .from('reviews')
            .update({ is_verified_buyer: verified })
            .eq('product_id', productId)
            .in('platform_review_id', chunk);
          if (verifiedErr) {
            platLogger.warn(
              'ingest.reviews_verified_refresh_warn',
              `Could not refresh is_verified_buyer: ${verifiedErr.message}`,
              { productId }
            );
          }
        }
      }
      // Persist seller replies that are new or changed on a subsequent crawl for already-stored reviews.
      const seenExistingReplies = new Set<string>();
      for (const row of reviewRows) {
        if (
          !row.platform_review_id ||
          !alreadyExistingIds.has(row.platform_review_id) ||
          !row.seller_reply ||
          seenExistingReplies.has(row.platform_review_id)
        ) {
          continue;
        }
        seenExistingReplies.add(row.platform_review_id);
        // Recrawls resend the same replies: write only when the stored reply differs
        // (the values were read with the duplicate lookup above, no extra round trip).
        if (!sellerReplyChanged(row, storedReviews.get(row.platform_review_id))) continue;
        const { error: replyErr } = await this.supabase
          .from('reviews')
          .update({
            seller_reply: row.seller_reply,
            ...(row.seller_reply_at ? { seller_reply_at: row.seller_reply_at } : {}),
          })
          .eq('product_id', productId)
          .eq('platform_review_id', row.platform_review_id);
        if (replyErr) {
          platLogger.warn(
            'ingest.reviews_seller_reply_refresh_warn',
            `Could not refresh seller_reply: ${replyErr.message}`,
            { productId }
          );
        }
      }
      await report?.('reviews');
    }

    // 6. Review analysis + JReviews-style weighted rating + merchant risk score
    const shouldSkipReviewAnalysis = Boolean(
      options.skipReviewAnalysis || options.pricesOnly || product.pricesOnly
    );
    if (shouldSkipReviewAnalysis) {
      platLogger.info(
        'ingest.review_analysis_skipped_prices_only',
        'Review analysis skipped for price-only ingest.',
        { productId, masterId }
      );
    } else {
      try {
        const { data: storedReviews, error: storedErr } = await this.supabase
          .from('reviews')
          .select(
            'id, platform_review_id, author_name, rating_star, comment, variation, images, is_verified_buyer, reviewer_type, upvotes, downvotes, report_count, platform_created_at'
          )
          .eq('product_id', productId)
          .order('created_at', { ascending: false })
          .limit(200);

        // Reviewer metadata is not persisted yet; attach what this scrape saw so the analyzer can use it.
        const reviewerByPlatformId = new Map(
          (product.reviews || [])
            .filter(r => r.reviewer)
            .map(r => [platformReviewIdFor(r), r.reviewer] as const)
        );
        const authorKeyByReviewId = storedErr
          ? new Map<string, string>()
          : await this.loadAuthorKeys(
              productId,
              (storedReviews || []).map(r => String(r?.id ?? ''))
            );
        const analysisInput: ReviewInputItem[] = (storedReviews || [])
          .filter(row => Boolean(row && typeof row === 'object' && !Array.isArray(row)))
          .map((row: ReviewInputItem & { platform_review_id?: string | null }) => ({
            ...row,
            author_key: authorKeyByReviewId.get(String(row.id)) ?? null,
            reviewer: row.platform_review_id
              ? reviewerByPlatformId.get(row.platform_review_id)
              : undefined,
          }));

        if (storedErr) {
          platLogger.warn(
            'ingest.review_analysis_skipped',
            `Review analysis skipped (fetch failed): ${storedErr.message}`,
            { productId }
          );
        } else if (analysisInput.length > 0) {
          // No variant: no peer floor, since peers and min price are per variant.
          const [
            { data: masterRow, error: masterPriceErr },
            { data: peerRows, error: peerPriceErr },
          ] = !masterId
            ? [
                { data: null, error: null },
                { data: null, error: null },
              ]
            : await Promise.all([
                this.supabase
                  .from('master_products')
                  .select('min_price')
                  .eq('id', masterId)
                  .maybeSingle(),
                (() => {
                  const q = this.supabase
                    .from('products')
                    .select('id, price_current, merchants(is_official)')
                    .eq('cluster_id', masterId)
                    .gt('price_current', 0);
                  const withLte =
                    typeof (q as unknown as { lte?: (col: string, val: number) => typeof q })
                      .lte === 'function'
                      ? q.lte('price_current', MAX_VALID_VND_PRICE)
                      : q;
                  return withLte.limit(100);
                })(),
              ]);

          // A failed read leaves the price-anomaly signal out of the review risk:
          // say so rather than let it drop silently (DOS/Rate#1431).
          for (const [what, err] of [
            ['master min_price', masterPriceErr],
            ['peer prices', peerPriceErr],
          ] as const) {
            if (err) {
              platLogger.warn(
                'ingest.review_price_context_failed',
                `Review analysis runs without ${what}${errorDetail(err)}`,
                { productId, masterId, code: err.code }
              );
            }
          }
          const rawMasterMinPrice = masterRow?.min_price;
          const parsedMasterMinPrice =
            typeof rawMasterMinPrice === 'number'
              ? rawMasterMinPrice
              : typeof rawMasterMinPrice === 'string'
                ? (() => {
                    const cleaned = rawMasterMinPrice.replace(/\p{Cc}+/gu, '').trim();
                    return cleaned && !/^0[xob]/i.test(cleaned) ? Number(cleaned) : Number.NaN;
                  })()
                : Number.NaN;
          const canonicalMinPrice = resolveClusterPeerFloorPrice(
            Array.isArray(peerRows) ? (peerRows as ClusterPeerPriceCandidate[]) : [],
            productId,
            Number.isFinite(parsedMasterMinPrice) &&
              parsedMasterMinPrice > 0 &&
              parsedMasterMinPrice <= MAX_VALID_VND_PRICE
              ? parsedMasterMinPrice
              : undefined
          );

          const { summary, merchantRisk } = await this.reviewAnalyzer.persistAnalysisToSupabase(
            this.supabase,
            {
              productId,
              masterId,
              itemId,
              itemModel,
              merchantId,
              reviews: analysisInput,
              entityName: candidate.name,
              entityType: resolvedEntityType,
              categorySlug: candidate.category_slug,
              platform,
              listingPrice: product.priceMin,
              canonicalMinPrice,
              isOfficial: product.shop.isMall,
              followerCount: product.shop.followerCount,
            }
          );
          // Log the seller-wide score (DOS/Rate#698). It is not stored: Rate
          // Services' MerchantRiskAuditor owns the merchant review risk and runs
          // at the end of the Shopee job (DOS/Rate#1341).
          if (merchantId) {
            try {
              const sellerWide = await scoreSellerReviewRisk(
                this.supabase,
                this.reviewAnalyzer,
                merchantId
              );
              platLogger.info(
                'ingest.review_risk_rescored',
                `Seller review risk ${sellerWide?.risk.risk_score ?? 'n/a'} from ${sellerWide?.risk.total_reviews ?? 0} reviews (log only; the RS auditor stores it).`,
                {
                  merchantId,
                  reviewRiskScore: sellerWide?.risk.risk_score ?? null,
                  totalReviews: sellerWide?.risk.total_reviews ?? 0,
                }
              );
            } catch (err: unknown) {
              platLogger.warn(
                'ingest.review_risk_rescore_failed',
                `Seller-wide review risk scoring failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
                { merchantId }
              );
            }
          }
          platLogger.info(
            'ingest.review_analysis_completed',
            `Review analysis: ${summary.authentic_review_count}/${summary.total_reviews_analyzed} authentic, weighted rating ${summary.user_rating_weighted}/5, merchant risk ${merchantRisk?.risk_score ?? 'n/a'} (${merchantRisk?.risk_level ?? 'n/a'}).`,
            {
              productId,
              masterId,
              authenticCount: summary.authentic_review_count,
              totalAnalyzed: summary.total_reviews_analyzed,
              weightedRating: summary.user_rating_weighted,
              merchantRiskScore: merchantRisk?.risk_score ?? null,
            }
          );
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        platLogger.warn(
          'ingest.review_analysis_failed',
          `Review analysis failed (non-fatal): ${errMsg}`,
          { productId }
        );
      }
    }

    platLogger.info(
      'ingest.completed',
      `Product ingestion complete! (Master: ${masterId}, Product: ${productId})`,
      { masterId, productId, merchantId }
    );
    return { productId, merchantId, masterId, itemId, platform };
  }

  /**
   * Validates and upserts Wave E4 place details for a canonical master entity.
   */
  public async upsertPlaceDetails(
    rawDetails: PlaceDetailInput
  ): Promise<{ masterId: string; placeKey: string }> {
    return upsertPlaceDetails(this.supabase, rawDetails);
  }
}

export type PlaceDetailInput = (typeof PlaceDetailSchema)['_input'];

type PlaceDetailsInsertRow = Database['rate']['Tables']['place_details']['Insert'];

/**
 * Validates and upserts Wave E4 place_details metadata against rate.place_details.
 * Zero private collector logic lives in Open-Core DOS/Rate.
 */
export async function upsertPlaceDetails(
  supabase: RateSupabaseClient,
  rawDetails: PlaceDetailInput
): Promise<{ masterId: string; placeKey: string }> {
  const parsed = PlaceDetailSchema.parse(rawDetails);
  if (!supabase || typeof supabase.from !== 'function') {
    throw new Error('upsertPlaceDetails requires a configured RateSupabaseClient');
  }
  const rateClient =
    typeof (supabase as unknown as { schema?: unknown }).schema === 'function'
      ? scopeSupabaseToRate(supabase)
      : supabase;
  const row: PlaceDetailsInsertRow = {
    master_id: parsed.masterId,
    place_key: parsed.placeKey,
    branch_group_key: parsed.branchGroupKey,
    geo_lat: parsed.geoLat ?? null,
    geo_lng: parsed.geoLng ?? null,
    geohash7: parsed.geohash7 ?? null,
    address: parsed.address ?? null,
    // DOS/Rate#2534: an unresolved province ("vn") is resolved from the address when it names one.
    province_code: effectiveProvinceCode(parsed.provinceCode, parsed.address),
    district_code: parsed.districtCode ?? null,
    price_min: parsed.priceMin ?? null,
    price_max: parsed.priceMax ?? null,
    price_tier: parsed.priceTier ?? null,
    price_unit: parsed.priceUnit ?? null,
    opening_hours: parsed.openingHours ?? null,
    phone: parsed.phone ?? null,
    website: parsed.website ?? null,
    cuisine: parsed.cuisine ?? null,
    star_rating: parsed.starRating ?? null,
    source_ids: parsed.sourceIds as Json,
    overture_confidence: parsed.overtureConfidence ?? null,
    updated_at: new Date().toISOString(),
  };
  const { error } = await rateClient.from('place_details').upsert(row, { onConflict: 'master_id' });
  if (error) {
    throw new Error(
      `Failed to upsert place_details (master ${parsed.masterId}, place_key ${parsed.placeKey})${errorDetail(error)}`
    );
  }
  // DOS/Rate#2533: the key carries the province, so a place keyed twice shows up here as a
  // second master with the same name and address. Warn only; jobs/plan-place-merges.ts merges.
  await warnPlaceIdentityDuplicates(rateClient, parsed.masterId, parsed.address);
  return {
    masterId: parsed.masterId,
    placeKey: parsed.placeKey,
  };
}
