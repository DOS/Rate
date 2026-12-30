import 'server-only';
import { z } from 'zod';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  isNonRetailCategoryOrEntity,
} from '@/lib/rate-domain';
import {
  MAX_VALID_VND_PRICE,
  type MasterItemLink,
  type MasterProduct,
  type MasterProductFilterParams,
  type MerchantOffer,
} from '@/lib/rate-api';
import { formatListingPrice } from '@/lib/locale-format';
import { formatStarsText, roundScore } from '@/lib/rating-display';
import type {
  ShoppingIntentBestOffer,
  ShoppingIntentCriteria,
  ShoppingIntentMatchItem,
  ShoppingIntentMatchPayload,
} from '@/lib/shopping-intent-types';
import {
  DATA_FRESHNESS_UNKNOWN,
  parseValidIsoTimestampMs,
} from './agent-telemetry';
import { PublicApiError } from './api-handler';
import {
  DEFAULT_SHOPPING_INTENT_MATCH_LIMIT,
  MAX_SHOPPING_INTENT_MATCH_LIMIT,
  MAX_SHOPPING_INTENT_QUERY_CHARS,
  matchShoppingIntent,
  parseShoppingIntent,
  validateShoppingIntentCriteria,
  type ShoppingIntentMatchDeps,
} from './shopping-intent';
import { MCP_CANONICAL_RATE_ORIGIN } from '@/lib/mcp-registry-constants';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  setSafeOwnProperty,
  sliceUtf16Safe,
} from '@/lib/client-guards';
import { isRateDataUnavailableError } from '@/lib/isr-guards';

const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_SUMMARY_MARKDOWN_CHARS = 4_000;
export const MIN_SHOPPING_BUDGET_VND = 1_000;
const MAX_RAM_GB = 2_048;
const MAX_STORAGE_GB = 65_536;

export const RETAIL_SHOPPING_CATEGORY_SLUGS =
  ALL_CANONICAL_CATEGORY_SLUGS.filter(
    (slug) => !isNonRetailCategoryOrEntity(slug)
  ) as [string, ...string[]];

export const RETAIL_SHOPPING_CATEGORY_ENUM = z.enum(
  RETAIL_SHOPPING_CATEGORY_SLUGS
);

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
]);

export interface McpShoppingIntentToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

export interface McpShoppingIntentDataReaders {
  readonly getCachedMasterProducts?: (
    params?: MasterProductFilterParams
  ) => Promise<MasterProduct[]>;
  readonly getCachedMasterProductOffers?: (
    masterProductId: string
  ) => Promise<MerchantOffer[]>;
  readonly getMasterProductOffersBatch?: (
    masterIds: string[]
  ) => Promise<ReadonlyMap<string, MerchantOffer[]>>;
  readonly getItemLinksForMasters?: (
    masterIds: readonly string[]
  ) => Promise<ReadonlyMap<string, MasterItemLink>>;
  readonly getCachedCategorySlugById?: () => Promise<
    ReadonlyMap<string, string>
  >;
  readonly nowIso?: () => string;
}

export const MatchShoppingIntentInputSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(MAX_SHOPPING_INTENT_QUERY_CHARS)
    .refine(
      (value) =>
        !HAS_CONTROL_CHAR_RE.test(value) && !HAS_LONE_SURROGATE_RE.test(value),
      {
        message: 'Query must not contain control characters or lone surrogates',
      }
    )
    .describe(
      'Natural-language shopping goal in Vietnamese or English (1 to 300 chars; for example "laptop 16GB RAM duoi 25tr giam gia that" or "Samsung smartphone under 15M VND genuine deals").'
    ),
  category: RETAIL_SHOPPING_CATEGORY_ENUM.optional().describe(
    'Optional retail shopping category override (for example "smartphones", "laptops", "earbuds", "tvs"). Excludes non-retail places and organizations.'
  ),
  max_price_vnd: z
    .number()
    .int()
    .min(MIN_SHOPPING_BUDGET_VND)
    .max(MAX_VALID_VND_PRICE)
    .optional()
    .describe(
      'Optional maximum price budget override in VND as an integer (1000 to 50000000000).'
    ),
  min_ram_gb: z
    .number()
    .int()
    .min(1)
    .max(MAX_RAM_GB)
    .optional()
    .describe(
      'Optional minimum RAM override in gigabytes (integer between 1 and 2048).'
    ),
  min_storage_gb: z
    .number()
    .int()
    .min(1)
    .max(MAX_STORAGE_GB)
    .optional()
    .describe(
      'Optional minimum storage override in gigabytes (integer between 1 and 65536).'
    ),
  trusted_only: z
    .boolean()
    .optional()
    .describe(
      'Optional override restricting matched offers to official mall or verified-safe trusted merchants.'
    ),
  genuine_deals_only: z
    .boolean()
    .optional()
    .describe(
      'Optional override restricting matches to verified in-stock offers priced below the current market median (or at the lowest current offer price).'
    ),
  min_stars_5: z
    .number()
    .finite()
    .min(0.1)
    .max(5)
    .optional()
    .describe(
      'Optional minimum 5-star rating filter override (number from 0.1 to 5.0).'
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_SHOPPING_INTENT_MATCH_LIMIT)
    .default(DEFAULT_SHOPPING_INTENT_MATCH_LIMIT)
    .describe(
      'Maximum number of matched catalog items to return (integer 1 to 20; defaults to 8).'
    ),
  locale: z
    .enum(['vi', 'en'])
    .default('vi')
    .describe(
      'Output language for summary chips, display names, and markdown summary ("vi" or "en"; defaults to "vi").'
    ),
});

export type MatchShoppingIntentInput = z.infer<
  typeof MatchShoppingIntentInputSchema
>;

function stripTypographicDashes(value: string): string {
  return value.replace(/\s*[\u2013\u2014]+\s*/g, ' - ');
}

function toWellFormedString(raw: string): string {
  const maybe = (raw as unknown as { toWellFormed?: () => string })
    .toWellFormed;
  if (typeof maybe === 'function') {
    return maybe.call(raw);
  }
  return raw.replace(LONE_SURROGATE_GLOBAL_RE, '\uFFFD');
}

function sanitizeOutputText(raw: unknown, maxLen = 240): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripTypographicDashes(toWellFormedString(raw))
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return sliceUtf16Safe(cleaned, maxLen).trimEnd();
}

function sanitizeExternalOfferUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

export function toCanonicalRateCitationUrl(productHref: unknown): string {
  if (typeof productHref !== 'string') return MCP_CANONICAL_RATE_ORIGIN;
  const trimmed = productHref.trim();
  if (!trimmed) return MCP_CANONICAL_RATE_ORIGIN;
  try {
    if (trimmed.startsWith('/')) {
      const parsed = new URL(trimmed, MCP_CANONICAL_RATE_ORIGIN);
      if (parsed.origin !== MCP_CANONICAL_RATE_ORIGIN) {
        return MCP_CANONICAL_RATE_ORIGIN;
      }
      return parsed.toString();
    }
    const parsed = new URL(trimmed);
    if (parsed.origin !== MCP_CANONICAL_RATE_ORIGIN) {
      return MCP_CANONICAL_RATE_ORIGIN;
    }
    return parsed.toString();
  } catch {
    return MCP_CANONICAL_RATE_ORIGIN;
  }
}

function resolveValidIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const ms = parseValidIsoTimestampMs(trimmed);
  return ms !== null ? new Date(ms).toISOString() : null;
}

function safeNowIso(readers?: McpShoppingIntentDataReaders | null): string {
  try {
    if (typeof readers?.nowIso === 'function') {
      const candidate = resolveValidIsoTimestamp(readers.nowIso());
      if (candidate) return candidate;
    }
  } catch {
    // Fall back to current wall clock.
  }
  return new Date().toISOString();
}

function deepSanitizeWellFormed<T>(value: T, depth = 0): T {
  if (depth > 20 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return toWellFormedString(value) as unknown as T;
  }
  if (typeof value === 'number') {
    return (Number.isFinite(value)
      ? Object.is(value, -0)
        ? 0
        : value
      : null) as unknown as T;
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (safeIsArray(value)) {
    return value.map((item) =>
      deepSanitizeWellFormed(item, depth + 1)
    ) as unknown as T;
  }
  if (!isPlainRecord(value)) {
    return {} as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) continue;
    const rawVal = Object.hasOwn(value, key) ? value[key] : undefined;
    if (rawVal === undefined) continue;
    setSafeOwnProperty(
      out,
      toWellFormedString(key),
      deepSanitizeWellFormed(rawVal, depth + 1)
    );
  }
  return out as unknown as T;
}

function buildToolResult(
  payload: Record<string, unknown>,
  isError = false
): McpShoppingIntentToolCallResult {
  const sanitized = deepSanitizeWellFormed(payload);
  return {
    content: [{ type: 'text', text: JSON.stringify(sanitized) }],
    structuredContent: sanitized,
    ...(isError ? { isError: true } : {}),
  };
}

function formatStarsMachine(stars: number | null): string | null {
  if (
    typeof stars !== 'number' ||
    !Number.isFinite(stars) ||
    stars <= 0 ||
    stars > 5
  ) {
    return null;
  }
  return formatStarsText(roundScore(stars, 1), 'en', 1);
}

export type McpCurrentMarketDealVerdict =
  | 'lowest_current_price'
  | 'below_current_median'
  | 'fake_sale_warning'
  | 'none';

export function mapCurrentMarketDealVerdict(
  verdict: ShoppingIntentMatchItem['dealVerdict']
): McpCurrentMarketDealVerdict {
  switch (verdict) {
    case 'all_time_low':
      return 'lowest_current_price';
    case 'genuine_deal':
      return 'below_current_median';
    case 'fake_sale_trap':
      return 'fake_sale_warning';
    default:
      return 'none';
  }
}

function formatDealVerdictLabel(
  verdict: ShoppingIntentMatchItem['dealVerdict'],
  locale: 'vi' | 'en'
): string {
  switch (verdict) {
    case 'all_time_low':
      return locale === 'vi' ? 'Thấp nhất hiện tại' : 'Lowest current price';
    case 'genuine_deal':
      return locale === 'vi'
        ? 'Thấp hơn trung vị hiện tại'
        : 'Below current median';
    case 'fake_sale_trap':
      return locale === 'vi' ? 'Cảnh báo giảm ảo' : 'Fake-sale warning';
    default:
      return locale === 'vi'
        ? 'Giá thị trường hiện tại'
        : 'Current market price';
  }
}

export function mergeShoppingIntentCriteria(
  parsedCriteria: ShoppingIntentCriteria,
  overrides: Pick<
    MatchShoppingIntentInput,
    | 'category'
    | 'max_price_vnd'
    | 'min_ram_gb'
    | 'min_storage_gb'
    | 'trusted_only'
    | 'genuine_deals_only'
    | 'min_stars_5'
  >
): ShoppingIntentCriteria {
  const categorySlug =
    overrides.category !== undefined
      ? (overrides.category as ShoppingIntentCriteria['categorySlug'])
      : parsedCriteria.categorySlug;
  const maxPriceVnd =
    overrides.max_price_vnd !== undefined
      ? overrides.max_price_vnd
      : parsedCriteria.maxPriceVnd;
  const minPriceVnd =
    overrides.max_price_vnd !== undefined &&
    parsedCriteria.minPriceVnd !== null &&
    parsedCriteria.minPriceVnd > overrides.max_price_vnd
      ? null
      : parsedCriteria.minPriceVnd;
  const minRamGb =
    overrides.min_ram_gb !== undefined
      ? overrides.min_ram_gb
      : parsedCriteria.minRamGb;
  const minStorageGb =
    overrides.min_storage_gb !== undefined
      ? overrides.min_storage_gb
      : parsedCriteria.minStorageGb;
  const trustedMerchantsOnly =
    overrides.trusted_only !== undefined
      ? overrides.trusted_only
      : parsedCriteria.trustedMerchantsOnly;
  const genuineDealsOnly =
    overrides.genuine_deals_only !== undefined
      ? overrides.genuine_deals_only
      : parsedCriteria.genuineDealsOnly;
  const minStars5 =
    overrides.min_stars_5 !== undefined
      ? roundScore(overrides.min_stars_5, 1)
      : parsedCriteria.minStars5;

  return validateShoppingIntentCriteria({
    categorySlug,
    minPriceVnd,
    maxPriceVnd,
    minRamGb,
    minStorageGb,
    brands: parsedCriteria.brands,
    trustedMerchantsOnly,
    genuineDealsOnly,
    minStars5,
    keywords: parsedCriteria.keywords,
  });
}

function shapeBestOffer(offer: ShoppingIntentBestOffer | null) {
  if (!offer) return null;
  return {
    id: sanitizeOutputText(offer.id, 128),
    platform: sanitizeOutputText(offer.platform, 48),
    merchant_name: sanitizeOutputText(offer.merchantName, 160),
    price_vnd: offer.priceVnd,
    original_price_vnd: offer.originalPriceVnd,
    is_official_mall: offer.isOfficialMall,
    is_trusted_merchant: offer.isTrustedMerchant,
    verified_safe: offer.verifiedSafe,
    bait_price_warning: Boolean(offer.baitPriceWarning),
    trust_score: offer.trustScore,
    url: sanitizeExternalOfferUrl(offer.url),
  };
}

function resolveRatingSource(
  item: Pick<ShoppingIntentMatchItem, 'buyerStars5' | 'expertStars5'>
): 'buyer' | 'expert' | 'none' {
  if (
    typeof item.buyerStars5 === 'number' &&
    Number.isFinite(item.buyerStars5) &&
    item.buyerStars5 > 0
  ) {
    return 'buyer';
  }
  if (
    typeof item.expertStars5 === 'number' &&
    Number.isFinite(item.expertStars5) &&
    item.expertStars5 > 0
  ) {
    return 'expert';
  }
  return 'none';
}

function formatLabeledStars(
  item: Pick<
    ShoppingIntentMatchItem,
    'ratingStars5' | 'buyerStars5' | 'expertStars5'
  >,
  locale: 'vi' | 'en'
): string | null {
  const starsText = formatStarsMachine(item.ratingStars5);
  if (!starsText) return null;
  if (resolveRatingSource(item) === 'expert') {
    return locale === 'vi' ? `Chuyên gia ${starsText}` : `Expert ${starsText}`;
  }
  return starsText;
}

function shapeMatchItem(item: ShoppingIntentMatchItem, locale: 'vi' | 'en') {
  const canonicalUrl = toCanonicalRateCitationUrl(item.productHref);
  const ratingStars5 =
    typeof item.ratingStars5 === 'number' && Number.isFinite(item.ratingStars5)
      ? roundScore(item.ratingStars5, 1)
      : null;
  const buyerStars5 =
    typeof item.buyerStars5 === 'number' && Number.isFinite(item.buyerStars5)
      ? roundScore(item.buyerStars5, 1)
      : null;
  const expertStars5 =
    typeof item.expertStars5 === 'number' && Number.isFinite(item.expertStars5)
      ? roundScore(item.expertStars5, 1)
      : null;
  const ratingSource = resolveRatingSource({ buyerStars5, expertStars5 });

  return {
    master_product_id: sanitizeOutputText(item.masterProductId, 128),
    slug: sanitizeOutputText(item.slug, 160),
    name: sanitizeOutputText(item.name, 200),
    display_name: sanitizeOutputText(item.displayName, 200),
    brand: sanitizeOutputText(item.brand, 80),
    category_slug: item.categorySlug,
    canonical_citation_url: canonicalUrl,
    image_url: sanitizeExternalOfferUrl(item.imageUrl) || null,
    currency: item.currency,
    lowest_verified_price_vnd: item.lowestVerifiedPriceVnd,
    max_price_vnd: item.maxPriceVnd,
    ram_gb: item.ramGb,
    storage_gb: item.storageGb,
    rating_stars_5: ratingStars5,
    rating_source: ratingSource,
    rating_stars_text: formatLabeledStars(
      { ratingStars5, buyerStars5, expertStars5 },
      locale
    ),
    buyer_stars_5: buyerStars5,
    review_count: item.reviewCount,
    expert_stars_5: expertStars5,
    expert_stars_text: formatStarsMachine(expertStars5),
    merchant_count: item.merchantCount,
    platform_count: item.platformCount,
    best_offer: shapeBestOffer(item.bestOffer),
    deal_verdict: mapCurrentMarketDealVerdict(item.dealVerdict),
    deal_verdict_label: formatDealVerdictLabel(item.dealVerdict, locale),
    deal_comparison_scope: 'current_market_offers',
    savings_vs_median_pct: item.savingsVsMedianPct,
    savings_vs_median_vnd: item.savingsVsMedianVnd,
    matched_tags: item.matchedTags
      .slice(0, 12)
      .map((tag) => sanitizeOutputText(tag, 80)),
    match_score: item.matchScore,
    observed_at: resolveValidIsoTimestamp(item.observedAt),
  };
}

export function formatShoppingIntentMarkdown(
  payload: ShoppingIntentMatchPayload,
  query: string
): string {
  const locale = payload.locale;
  const safeQuery = sanitizeOutputText(query, MAX_SHOPPING_INTENT_QUERY_CHARS);
  const lines: string[] = [];

  lines.push(
    locale === 'vi'
      ? `### Kết quả tìm kiếm theo nhu cầu: "${safeQuery}"`
      : `### Shopping intent matches: "${safeQuery}"`
  );

  if (payload.summaryChips.length > 0) {
    const chipLine = payload.summaryChips
      .slice(0, 10)
      .map((chip) => `\`${sanitizeOutputText(chip.label, 80)}\``)
      .join(' · ');
    lines.push(
      locale === 'vi' ? `Tiêu chí: ${chipLine}` : `Filters: ${chipLine}`
    );
  }

  if (payload.matches.length === 0) {
    lines.push('');
    lines.push(
      locale === 'vi'
        ? 'Không tìm thấy sản phẩm còn hàng khớp đầy đủ tiêu chí đã chọn.'
        : 'No verified in-stock products matched all selected criteria.'
    );
    return lines.join('\n');
  }

  lines.push('');
  for (let i = 0; i < payload.matches.length; i += 1) {
    const item = payload.matches[i]!;
    const title = sanitizeOutputText(item.displayName || item.name, 160);
    const url = toCanonicalRateCitationUrl(item.productHref);
    const priceLabel = formatListingPrice(
      item.lowestVerifiedPriceVnd,
      item.currency,
      locale
    );
    const starLabel =
      formatLabeledStars(item, locale) ??
      (locale === 'vi' ? 'Chưa có đánh giá' : 'No ratings yet');
    const verdictLabel = formatDealVerdictLabel(item.dealVerdict, locale);
    const sellerLabel = item.bestOffer
      ? sanitizeOutputText(
          `${item.bestOffer.merchantName} (${item.bestOffer.platform})`,
          120
        )
      : locale === 'vi'
        ? 'Chưa rõ nơi bán'
        : 'Merchant unavailable';
    const trustSuffix = item.bestOffer?.verifiedSafe
      ? locale === 'vi'
        ? ' [Đã kiểm chứng an toàn]'
        : ' [Verified safe]'
      : item.bestOffer?.isOfficialMall
        ? locale === 'vi'
          ? ' [Gian hàng chính hãng]'
          : ' [Official mall]'
        : '';

    const parts = [
      `${i + 1}. **[${title}](${url})**`,
      priceLabel,
      starLabel,
      verdictLabel,
      `${sellerLabel}${trustSuffix}`,
    ];
    if (
      typeof item.savingsVsMedianPct === 'number' &&
      Number.isFinite(item.savingsVsMedianPct) &&
      item.savingsVsMedianPct > 0
    ) {
      parts.push(
        locale === 'vi'
          ? `Thấp hơn trung vị hiện tại ${roundScore(item.savingsVsMedianPct, 1)}%`
          : `${roundScore(item.savingsVsMedianPct, 1)}% below current median`
      );
    }
    lines.push(parts.join(' - '));
  }

  lines.push('');
  lines.push(
    locale === 'vi'
      ? `Cập nhật: ${sanitizeOutputText(payload.freshness, 64)} | Đã quét ${payload.totalCandidatesScanned} sản phẩm`
      : `Freshness: ${sanitizeOutputText(payload.freshness, 64)} | Scanned ${payload.totalCandidatesScanned} candidates`
  );

  const joined = stripTypographicDashes(lines.join('\n'));
  if (joined.length <= MAX_SUMMARY_MARKDOWN_CHARS) return joined;
  return `${sliceUtf16Safe(joined, MAX_SUMMARY_MARKDOWN_CHARS - 3).trimEnd()}...`;
}

function buildMatchDepsFromReaders(
  readers?: McpShoppingIntentDataReaders | null
): ShoppingIntentMatchDeps {
  const deps: {
    nowMs?: number;
    getMasterProducts?: ShoppingIntentMatchDeps['getMasterProducts'];
    getMasterProductOffersBatch?: ShoppingIntentMatchDeps['getMasterProductOffersBatch'];
    getItemLinksForMasters?: ShoppingIntentMatchDeps['getItemLinksForMasters'];
    getCategorySlugById?: ShoppingIntentMatchDeps['getCategorySlugById'];
  } = {};

  if (typeof readers?.nowIso === 'function') {
    const parsedMs = parseValidIsoTimestampMs(readers.nowIso());
    if (parsedMs !== null) {
      deps.nowMs = parsedMs;
    }
  }
  if (typeof readers?.getCachedMasterProducts === 'function') {
    deps.getMasterProducts = readers.getCachedMasterProducts;
  }
  if (typeof readers?.getMasterProductOffersBatch === 'function') {
    const batchOfferReader = readers.getMasterProductOffersBatch;
    deps.getMasterProductOffersBatch = (masterIds: readonly string[]) =>
      batchOfferReader([...masterIds]);
  } else if (typeof readers?.getCachedMasterProductOffers === 'function') {
    const singleOfferReader = readers.getCachedMasterProductOffers;
    deps.getMasterProductOffersBatch = async (masterIds: readonly string[]) => {
      const entries = await Promise.all(
        masterIds.map(async (id) => {
          const offers = await singleOfferReader(id);
          return [id, offers] as const;
        })
      );
      return new Map<string, MerchantOffer[]>(entries);
    };
  }
  if (typeof readers?.getItemLinksForMasters === 'function') {
    deps.getItemLinksForMasters = readers.getItemLinksForMasters;
  }
  if (typeof readers?.getCachedCategorySlugById === 'function') {
    deps.getCategorySlugById = readers.getCachedCategorySlugById;
  }

  return deps;
}

export async function executeMatchShoppingIntent(
  input: MatchShoppingIntentInput,
  readers?: McpShoppingIntentDataReaders | null
): Promise<McpShoppingIntentToolCallResult> {
  const snapshotAt = safeNowIso(readers);
  const locale = input.locale;

  let mergedCriteria: ShoppingIntentCriteria;
  try {
    const parsedIntent = parseShoppingIntent(input.query, locale);
    mergedCriteria = mergeShoppingIntentCriteria(parsedIntent.criteria, input);
  } catch (err) {
    const message =
      err instanceof PublicApiError
        ? sanitizeOutputText(err.message, 280)
        : 'Invalid shopping intent query or override criteria.';
    return buildToolResult(
      {
        ok: false,
        tool: 'match_shopping_intent',
        code: 'INVALID_ARGUMENT',
        error: message,
        canonical_citation_url: MCP_CANONICAL_RATE_ORIGIN,
        observed_at: snapshotAt,
        freshness_source: 'cache_snapshot',
      },
      true
    );
  }

  let payload: ShoppingIntentMatchPayload;
  try {
    payload = await matchShoppingIntent(
      {
        criteria: mergedCriteria,
        locale,
        limit: input.limit,
      },
      buildMatchDepsFromReaders(readers)
    );
  } catch (err) {
    const isUnavailable = isRateDataUnavailableError(err);
    const code = isUnavailable
      ? 'INTERNAL_ERROR'
      : err instanceof PublicApiError
        ? 'INVALID_ARGUMENT'
        : 'INTERNAL_ERROR';
    const message = isUnavailable
      ? 'Live offer verification is temporarily unavailable. Please retry shortly.'
      : err instanceof PublicApiError
        ? sanitizeOutputText(err.message, 280)
        : 'Temporary service error while matching shopping intent.';
    return buildToolResult(
      {
        ok: false,
        tool: 'match_shopping_intent',
        code,
        error: message,
        canonical_citation_url: MCP_CANONICAL_RATE_ORIGIN,
        observed_at: snapshotAt,
        freshness_source: 'cache_snapshot',
      },
      true
    );
  }

  const shapedMatches = payload.matches.map((item) =>
    shapeMatchItem(item, payload.locale)
  );
  const canonicalCitationUrl =
    shapedMatches[0]?.canonical_citation_url ??
    (mergedCriteria.categorySlug
      ? `${MCP_CANONICAL_RATE_ORIGIN}/${mergedCriteria.categorySlug}`
      : MCP_CANONICAL_RATE_ORIGIN);
  const validFreshness = resolveValidIsoTimestamp(payload.freshness);
  const observedAt = validFreshness ?? snapshotAt;

  return buildToolResult({
    ok: true,
    tool: 'match_shopping_intent',
    query: sanitizeOutputText(input.query, MAX_SHOPPING_INTENT_QUERY_CHARS),
    locale: payload.locale,
    criteria: {
      category_slug: payload.criteria.categorySlug,
      min_price_vnd: payload.criteria.minPriceVnd,
      max_price_vnd: payload.criteria.maxPriceVnd,
      min_ram_gb: payload.criteria.minRamGb,
      min_storage_gb: payload.criteria.minStorageGb,
      brands: payload.criteria.brands.map((b) => sanitizeOutputText(b, 40)),
      trusted_only: payload.criteria.trustedMerchantsOnly,
      genuine_deals_only: payload.criteria.genuineDealsOnly,
      min_stars_5: payload.criteria.minStars5,
      keywords: payload.criteria.keywords.map((k) => sanitizeOutputText(k, 40)),
    },
    summary_chips: payload.summaryChips.map((chip) => ({
      key: sanitizeOutputText(chip.key, 64),
      kind: chip.kind,
      label: sanitizeOutputText(chip.label, 80),
    })),
    total_candidates_scanned: payload.totalCandidatesScanned,
    count: shapedMatches.length,
    matches: shapedMatches,
    summary_markdown: formatShoppingIntentMarkdown(payload, input.query),
    freshness: validFreshness ?? DATA_FRESHNESS_UNKNOWN,
    canonical_citation_url: canonicalCitationUrl,
    observed_at: observedAt,
    ...(validFreshness ? {} : { freshness_source: 'cache_snapshot' }),
  });
}
