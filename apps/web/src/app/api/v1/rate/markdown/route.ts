import { NextRequest, NextResponse } from 'next/server';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import {
  RATE_CACHE_TAGS,
  computeProductRadarSignal,
  getCachedChainBranchCountsBatch,
  getCachedChainBranches,
  getCachedChainSectorFacets,
  getChainItemIdsBySector,
  getCachedCompareMasterProducts,
  getCachedFilteredReviewCountsByMaster,
  getCachedItemRelations,
  getCachedMasterProductBySlug,
  getCachedMasterProductExpertCitations,
  getCachedMasterProductOffers,
  getCachedMasterProductPriceHistory,
  getCachedMasterProductReviewSummary,
  getCachedMasterProducts,
  getCachedMerchantProfileById,
  getCachedMerchantsList,
  getCachedRatePlatformStats,
  getMasterProductCategorySlug,
  getMasterProductHref,
  resolvePublishedChainItemBySlug,
  withRateDataCache,
} from '@/server/rate';
import {
  getCrossPlatformDealRadarWithStatus,
  type CrossPlatformDealRadarResponse,
} from '@/server/rate/deals';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
  SUPPORTED_PLATFORM_SLUGS,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  jsonApiError,
  parseBoundedIntParam,
  splitComparePinToken,
} from '@/server/rate/api-handler';
import { resolveApiItemContext } from '@/server/rate/item-api';
import {
  getPublicBusinessDetailResult,
  getPublicBusinessOrganizationRatingResult,
  listPublicBusinesses,
} from '@/server/rate/businesses';
import {
  listReviewRequests,
  normalizeRequestSort,
} from '@/server/rate/review-requests';
import {
  getPublicReviewerProfile,
  isValidReviewerSlug,
} from '@/server/rate/reviewer-profiles';
import { resolveVersusPlan } from '@/server/rate/item-compare';
import {
  compareTarget,
  dedupeCompareTargets,
  inPairOrder,
  lookupSlugAnyCase,
  versusHref,
  type CompareResolution,
} from '@/lib/item-compare';
import { resolveCanonicalItemHref } from '@/lib/item-canonical-href';
import { sanitizeRelationCategorySlug } from '@/lib/item-relations';
import {
  getItemSlugsForResult,
  groupCatalogRowsByItemWithStatus,
  whenItemModel,
} from '@/server/rate/item-directory';
import {
  getCachedCatalogSlugResolution,
  getCachedItemVariants,
} from '@/server/rate/item-route';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar';
import {
  normalizeLeaderboardCriterion,
  rankMasterProductsForLeaderboard,
  scoreMasterProductForLeaderboard,
} from '@/lib/leaderboard-engine';
import {
  LEADERBOARD_MACRO_GROUP_ORDER,
  getCategoryMacroGroup,
  type LeaderboardMacroGroupId,
} from '@/lib/leaderboard-hub';
import {
  executeComboCartOptimization,
  parseComboCartQuery,
} from '@/server/rate/combo-cart';
import {
  MARKDOWN_COOKIE_LOCALE_HEADER,
  MARKDOWN_NEGOTIATED_HEADER,
  isMarkdownNegotiablePath,
  isValidRequestCategorySlug,
  normalizeDirectMarkdownApiPath,
  renderAboutMarkdown,
  renderBusinessDetailMarkdown,
  renderBusinessesDirectoryMarkdown,
  renderCategoriesDirectoryMarkdown,
  renderCategoryMarkdown,
  renderChainsDirectoryMarkdown,
  renderComboCartMarkdown,
  renderCompareHubMarkdown,
  renderContactUsMarkdown,
  renderDealsMarkdown,
  renderDevelopersMarkdown,
  renderFaqMarkdown,
  renderHomeMarkdown,
  renderInspectMarkdown,
  renderLeaderboardMarkdown,
  renderMerchantMarkdown,
  renderMerchantsDirectoryMarkdown,
  renderMethodologyMarkdown,
  renderNotFoundMarkdown,
  renderPrivacyPolicyMarkdown,
  renderProductMarkdown,
  renderRequestsMarkdown,
  renderReviewerProfileMarkdown,
  renderTermsMarkdown,
  renderVersusMarkdown,
  verifyMarkdownNegotiationProof,
} from '@/lib/markdown-view';
import enMessages from '../../../../../../locales/en.json';
import viMessages from '../../../../../../locales/vi.json';
import { isOfferCurrent } from '@/lib/product-market-stats';
import { getProductOriginProfileResult } from '@/lib/product-origin-profile';
import {
  getRateClient,
  type CanonicalCategorySlug,
  type MasterProductPriceHistorySummary,
  type MerchantOffer,
  type PlaceDetail,
} from '@/lib/rate-api';
import {
  sanitizePlaceAdminCode,
  sanitizePlaceBranchGroupKey,
  sanitizePlaceCoordinates,
  sanitizePlacePriceTier,
  sanitizePlacePriceUnit,
  sanitizePlaceText,
  sanitizePlaceWebsiteUrl,
} from '@/lib/place-details';
import {
  isCanonicalCategorySlug,
  isNonRetailCategoryOrEntity,
  isPlaceCategorySlug,
  resolveCompareEffectiveUserRating,
} from '@/lib/rate-domain';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  sanitizeInlineText,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

const LOCALE_MESSAGES = {
  vi: viMessages,
  en: enMessages,
} as const;

type LocaleMessagesEntry =
  (typeof LOCALE_MESSAGES)[keyof typeof LOCALE_MESSAGES];

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const UUID_ENTITY_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLACE_DETAIL_MARKDOWN_SELECT =
  'master_id, place_key, branch_group_key, geo_lat, geo_lng, geohash7, address, province_code, district_code, price_min, price_max, price_tier, price_unit, opening_hours, phone, website, cuisine, star_rating, overture_confidence, created_at, updated_at';
const MAX_PLACE_PRICE_VND = 10_000_000_000;
const markdownDirectRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 120,
});
const markdownComboCartRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
});

function sanitizeMarkdownUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = sanitizeLoneSurrogates(value).trim();
  return UUID_ENTITY_ID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function parsePlaceDetailPriceInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value <= 0 || value > MAX_PLACE_PRICE_VND) return null;
  return normalizeZero(Math.round(value));
}

function parsePlaceDetailRange(
  value: unknown,
  min: number,
  max: number
): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < min || value > max) return null;
  return normalizeZero(value);
}

function normalizeMarkdownPlaceDetailRow(row: unknown): PlaceDetail | null {
  if (typeof row !== 'object' || row === null || safeIsArray(row)) return null;
  const masterId = sanitizeMarkdownUuid(readOwnProperty(row, 'master_id'));
  const placeKey = sanitizePlaceText(readOwnProperty(row, 'place_key'), 350);
  const branchGroupKey = sanitizePlaceBranchGroupKey(
    readOwnProperty(row, 'branch_group_key')
  );
  const provinceCode = sanitizePlaceAdminCode(
    readOwnProperty(row, 'province_code')
  );
  if (!masterId || !placeKey || !branchGroupKey || !provinceCode) return null;

  const coords = sanitizePlaceCoordinates(
    readOwnProperty(row, 'geo_lat'),
    readOwnProperty(row, 'geo_lng')
  );
  const priceMin = parsePlaceDetailPriceInt(readOwnProperty(row, 'price_min'));
  const priceMaxRaw = parsePlaceDetailPriceInt(
    readOwnProperty(row, 'price_max')
  );
  const priceMax =
    priceMin !== null && priceMaxRaw !== null && priceMaxRaw < priceMin
      ? priceMin
      : priceMaxRaw;
  const geohashRaw = sanitizePlaceText(readOwnProperty(row, 'geohash7'), 16);
  const geohash7 =
    geohashRaw && /^[0-9bcdefghjkmnpqrstuvwxyz]{7}$/.test(geohashRaw)
      ? geohashRaw
      : null;

  return {
    master_id: masterId,
    place_key: placeKey,
    branch_group_key: branchGroupKey,
    geo_lat: coords?.lat ?? null,
    geo_lng: coords?.lng ?? null,
    geohash7,
    address: sanitizePlaceText(readOwnProperty(row, 'address'), 500),
    province_code: provinceCode,
    district_code: sanitizePlaceAdminCode(
      readOwnProperty(row, 'district_code')
    ),
    price_min: priceMin,
    price_max: priceMax,
    price_tier: sanitizePlacePriceTier(readOwnProperty(row, 'price_tier')),
    price_unit: sanitizePlacePriceUnit(readOwnProperty(row, 'price_unit')),
    opening_hours: sanitizePlaceText(
      readOwnProperty(row, 'opening_hours'),
      500
    ),
    phone: sanitizePlaceText(readOwnProperty(row, 'phone'), 64),
    website: sanitizePlaceWebsiteUrl(readOwnProperty(row, 'website')),
    cuisine: sanitizePlaceText(readOwnProperty(row, 'cuisine'), 200),
    star_rating: parsePlaceDetailRange(
      readOwnProperty(row, 'star_rating'),
      1,
      5
    ),
    overture_confidence: parsePlaceDetailRange(
      readOwnProperty(row, 'overture_confidence'),
      0,
      1
    ),
    created_at: sanitizePlaceText(readOwnProperty(row, 'created_at'), 64) ?? '',
    updated_at: sanitizePlaceText(readOwnProperty(row, 'updated_at'), 64) ?? '',
  };
}

const MAX_MARKDOWN_ERROR_MESSAGE_LENGTH = 256;

type ParsedMarkdownHttpStatus =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false };

function isSafeMarkdownPlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    if (Object.hasOwn(value, '__proto__')) {
      return false;
    }
    Object.getOwnPropertyNames(value);
    return true;
  } catch {
    return false;
  }
}

function parseMarkdownQueryHttpStatus(raw: unknown): ParsedMarkdownHttpStatus {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (
      Object.is(raw, -0) ||
      !Number.isInteger(raw) ||
      raw < 100 ||
      raw >= 600
    ) {
      return { ok: false };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > 16 ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false };
  }
  return { ok: false };
}

function isMarkdownQueryFailureStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
    (status < 200 || status === 204 || status === 205 || status >= 300)
  );
}

function tryReadMarkdownEnvelopeProp(
  obj: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (!obj || typeof obj !== 'object' || safeIsArray(obj)) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(obj, key);
    return {
      ok: true,
      present,
      value: present ? (obj as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function extractMarkdownEnvelopeErrorMessage(rawError: unknown): string {
  let rawMessage: unknown = undefined;
  if (typeof rawError === 'string') {
    rawMessage = rawError;
  } else if (isSafeMarkdownPlainRecord(rawError)) {
    const msgProp = tryReadMarkdownEnvelopeProp(rawError, 'message');
    if (msgProp.ok && msgProp.present) {
      rawMessage = msgProp.value;
    }
  } else if (safeIsError(rawError)) {
    let readable = true;
    try {
      if (
        rawError instanceof Date ||
        rawError instanceof RegExp ||
        rawError instanceof Map ||
        rawError instanceof Set ||
        Object.hasOwn(rawError, '__proto__')
      ) {
        readable = false;
      } else {
        Object.getOwnPropertyNames(rawError);
      }
    } catch {
      readable = false;
    }
    if (readable) {
      const msgProp = tryReadMarkdownEnvelopeProp(rawError, 'message');
      if (msgProp.ok && msgProp.present) {
        rawMessage = msgProp.value;
      } else if (msgProp.ok) {
        try {
          let proto: object | null = Object.getPrototypeOf(rawError);
          while (proto && proto !== Object.prototype) {
            if (Object.hasOwn(proto, 'message')) {
              const desc = Object.getOwnPropertyDescriptor(proto, 'message');
              if (desc && 'value' in desc) {
                rawMessage = desc.value;
              } else if (desc && typeof desc.get === 'function') {
                rawMessage = desc.get.call(rawError);
              }
              break;
            }
            proto = Object.getPrototypeOf(proto);
          }
        } catch {
          rawMessage = undefined;
        }
      }
    }
  }
  const sanitized = sanitizeInlineText(
    rawMessage,
    MAX_MARKDOWN_ERROR_MESSAGE_LENGTH,
    true
  );
  return sanitized || 'place_details query failed';
}

/**
 * Loads `rate.place_details` with strict error propagation so query failures
 * are never cached as missing rows and allow the route to mark degraded
 * responses `Cache-Control: no-store`.
 */
async function fetchStrictMarkdownPlaceDetail(
  cleanMasterId: string
): Promise<PlaceDetail | null> {
  const rawRes: unknown = await getRateClient()
    .from('place_details')
    .select(PLACE_DETAIL_MARKDOWN_SELECT)
    .eq('master_id', cleanMasterId)
    .maybeSingle();

  if (!isSafeMarkdownPlainRecord(rawRes)) {
    throw new Error('place_details returned malformed response envelope');
  }

  const statusProp = tryReadMarkdownEnvelopeProp(rawRes, 'status');
  const errorProp = tryReadMarkdownEnvelopeProp(rawRes, 'error');
  const dataProp = tryReadMarkdownEnvelopeProp(rawRes, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    throw new Error('place_details returned malformed response envelope');
  }
  if (!dataProp.present && !errorProp.present) {
    throw new Error('place_details returned malformed response envelope');
  }

  const rawError = errorProp.present ? errorProp.value : undefined;
  if (rawError !== null && rawError !== undefined) {
    throw new Error(extractMarkdownEnvelopeErrorMessage(rawError));
  }

  const parsedStatus = parseMarkdownQueryHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    throw new Error('place_details returned invalid HTTP status');
  }
  if (isMarkdownQueryFailureStatus(parsedStatus.status)) {
    throw new Error(`place_details returned HTTP ${parsedStatus.status}`);
  }

  if (!dataProp.present || dataProp.value === undefined) {
    throw new Error('place_details returned malformed response envelope');
  }
  if (dataProp.value === null) {
    return null;
  }
  if (!isSafeMarkdownPlainRecord(dataProp.value)) {
    throw new Error('place_details returned malformed data payload');
  }
  const normalized = normalizeMarkdownPlaceDetailRow(dataProp.value);
  if (!normalized) {
    throw new Error('place_details returned malformed data payload');
  }
  return normalized;
}

async function getCachedMarkdownPlaceDetail(
  masterId: string
): Promise<PlaceDetail | null> {
  const cleanId = sanitizeMarkdownUuid(masterId);
  if (!cleanId) return null;
  return withRateDataCache(
    fetchStrictMarkdownPlaceDetail,
    ['rate-markdown-place-detail', cleanId],
    { revalidate: 300, tags: [RATE_CACHE_TAGS.PRODUCTS] }
  )(cleanId);
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function collectDenseArrayItems<T>(value: unknown, maxItems?: number): T[] {
  const out: T[] = [];
  if (!safeIsArray(value)) return out;
  const len = safeArrayLength(value);
  if (len === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
      appendItem(indices, idx);
    }
  }
  indices.sort((a, b) => a - b);
  const limit =
    typeof maxItems === 'number' &&
    Number.isSafeInteger(maxItems) &&
    maxItems >= 0
      ? maxItems
      : indices.length;
  for (let i = 0; i < indices.length && out.length < limit; i += 1) {
    try {
      appendItem(out, value[indices[i]!] as T);
    } catch {
      // Skip throwing element getters.
    }
  }
  return out;
}

function readOwnProperty(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return record[key];
  } catch {
    return undefined;
  }
}

function readLocaleMessages(locale: string): LocaleMessagesEntry {
  if (!UNSAFE_KEYS.has(locale) && Object.hasOwn(LOCALE_MESSAGES, locale)) {
    return LOCALE_MESSAGES[locale as keyof typeof LOCALE_MESSAGES];
  }
  return LOCALE_MESSAGES.en;
}

function sanitizeFilteredReviewCounts(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isPlainRecord(raw)) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      const val = raw[key];
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        setOwnProperty(out, key, normalizeZero(Math.floor(val)));
      }
    } catch {
      // Skip throwing getters.
    }
  }
  return out;
}

function withResolvedItemSlug<T extends { slug: string }>(
  product: T,
  itemSlugs: Record<string, string> | null
): T & { item_slug?: string } {
  const mapped = readOwnProperty(itemSlugs, product.slug);
  if (
    typeof mapped === 'string' &&
    mapped.length > 0 &&
    mapped !== product.slug
  ) {
    return { ...product, item_slug: sanitizeLoneSurrogates(mapped) };
  }
  return product;
}

function safeReadHeader(request: NextRequest, name: string): string | null {
  try {
    const val = request.headers.get(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function safeErrorForApi(err: unknown): unknown {
  if (safeIsError(err)) return err;
  if (typeof err === 'string') return sanitizeLoneSurrogates(err);
  return 'Unexpected error';
}

const STATIC_MARKDOWN_CACHE_CONTROL =
  'public, s-maxage=3600, stale-while-revalidate=86400';

const MARKDOWN_BASE_SUCCESS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Content-Type': 'text/markdown; charset=utf-8',
  'Content-Signal': 'ai-train=yes, search=yes, ai-input=yes',
  Vary: 'Accept, Accept-Language',
  'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=3600',
};

const MARKDOWN_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'X-Robots-Tag': 'noindex',
  Vary: 'Accept',
  'Cache-Control': 'no-store',
};

function markdownResponse(
  body: string,
  options: {
    isNegotiated: boolean;
    isCookieCustomized?: boolean;
    cacheControl?: string;
    extraHeaders?: Record<string, string>;
  }
): NextResponse {
  const safeBody = sanitizeLoneSurrogates(body);
  const headers: Record<string, string> = {};
  const baseKeys = Object.keys(MARKDOWN_BASE_SUCCESS_HEADERS);
  for (let i = 0; i < baseKeys.length; i += 1) {
    const key = baseKeys[i]!;
    if (Object.hasOwn(MARKDOWN_BASE_SUCCESS_HEADERS, key)) {
      setOwnProperty(headers, key, MARKDOWN_BASE_SUCCESS_HEADERS[key]);
    }
  }
  if (options.extraHeaders) {
    const extraKeys = Object.keys(options.extraHeaders);
    for (let i = 0; i < extraKeys.length; i += 1) {
      const key = extraKeys[i]!;
      if (Object.hasOwn(options.extraHeaders, key) && !UNSAFE_KEYS.has(key)) {
        setOwnProperty(headers, key, options.extraHeaders[key]);
      }
    }
  }
  const tokenEstimate = Math.max(1, Math.ceil(safeBody.length / 4));
  setOwnProperty(
    headers,
    'X-Markdown-Tokens',
    String(normalizeZero(tokenEstimate))
  );
  if (options.isNegotiated && options.isCookieCustomized) {
    setOwnProperty(headers, 'Cache-Control', 'private, no-store');
  } else if (options.cacheControl) {
    setOwnProperty(headers, 'Cache-Control', options.cacheControl);
  }
  if (!options.isNegotiated) {
    setOwnProperty(headers, 'X-Robots-Tag', 'noindex');
  }
  return new NextResponse(safeBody, {
    status: 200,
    headers,
  });
}

function notFoundResponse(
  message: string,
  options: {
    path: string;
    locale: string;
    observedAt: string;
  }
): NextResponse {
  const safeBody = sanitizeLoneSurrogates(
    renderNotFoundMarkdown({
      path: options.path,
      locale: options.locale,
      observedAt: options.observedAt,
      reason: message,
    })
  );
  const headers: Record<string, string> = {};
  const errKeys = Object.keys(MARKDOWN_ERROR_HEADERS);
  for (let i = 0; i < errKeys.length; i += 1) {
    const key = errKeys[i]!;
    if (Object.hasOwn(MARKDOWN_ERROR_HEADERS, key)) {
      setOwnProperty(headers, key, MARKDOWN_ERROR_HEADERS[key]);
    }
  }
  setOwnProperty(headers, 'Content-Type', 'text/markdown; charset=utf-8');
  setOwnProperty(
    headers,
    'Content-Signal',
    'ai-train=yes, search=yes, ai-input=yes'
  );
  const tokenEstimate = Math.max(1, Math.ceil(safeBody.length / 4));
  setOwnProperty(
    headers,
    'X-Markdown-Tokens',
    String(normalizeZero(tokenEstimate))
  );
  return new NextResponse(safeBody, { status: 404, headers });
}

async function resolveVersusPairForMarkdown(
  rawA: string,
  rawB: string
): Promise<[string, string] | null> {
  const cleanA = sanitizeLoneSurrogates(rawA);
  const cleanB = sanitizeLoneSurrogates(rawB);
  const typedA = splitComparePinToken(cleanA, true);
  const typedB = splitComparePinToken(cleanB, true);
  const lowerA = splitComparePinToken(cleanA, false);
  const lowerB = splitComparePinToken(cleanB, false);
  const hasPinnedVariant =
    typedA.variantKey !== null || typedB.variantKey !== null;

  const plan = await resolveVersusPlan(typedA.slug, typedB.slug);
  if (plan?.kind === 'not_found') return null;

  if (plan?.kind === 'render' && !hasPinnedVariant) {
    return [
      sanitizeLoneSurrogates(plan.slugA),
      sanitizeLoneSurrogates(plan.slugB),
    ];
  }

  if (plan || hasPinnedVariant) {
    const resolved = await whenItemModel('markdown versus route', async () => {
      const targets = await Promise.all(
        [[typedA.slug, lowerA] as const, [typedB.slug, lowerB] as const].map(
          async ([typedSlug, lower]) => {
            const found = await lookupSlugAnyCase(
              typedSlug,
              getCachedCatalogSlugResolution
            );
            const catalogRes = found.found;
            const cmpRes: CompareResolution =
              !catalogRes || catalogRes.kind === 'unlinked'
                ? { kind: 'unlinked' }
                : catalogRes.kind === 'item'
                  ? {
                      kind: 'item',
                      item: catalogRes.item,
                      variants: await getCachedItemVariants(catalogRes.item),
                    }
                  : {
                      kind: 'variant',
                      item: catalogRes.item,
                      variant: catalogRes.variant,
                      variants: await getCachedItemVariants(catalogRes.item),
                      retired: catalogRes.retired,
                    };
            return compareTarget(cmpRes, lower);
          }
        )
      );
      const deduped = collectDenseArrayItems<{ variantSlug: string }>(
        dedupeCompareTargets(targets)
      );
      const slugs: string[] = [];
      for (let i = 0; i < deduped.length; i += 1) {
        const slug = deduped[i]?.variantSlug;
        if (typeof slug === 'string' && slug.length > 0) {
          appendItem(slugs, sanitizeLoneSurrogates(slug));
        }
      }
      return slugs;
    });
    const denseResolved = collectDenseArrayItems<string>(resolved, 2);
    if (denseResolved.length >= 2 && denseResolved[0] && denseResolved[1]) {
      return [denseResolved[0], denseResolved[1]];
    }
    if (resolved) return null;
  }

  return [lowerA.slug, lowerB.slug];
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/markdown?path=<negotiable-path>&locale=vi|en
 * Renders clean, bounded Markdown views of public Rate routes using cached
 * server loaders only (no outbound untrusted fetches).
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const rawPath = searchParams.get('path') ?? '';
    const rawLocale = searchParams.get('locale');
    const locale = normalizeRateLocale(
      rawLocale === null ? null : sanitizeLoneSurrogates(rawLocale)
    );

    const cleanPath = HAS_LONE_SURROGATE_RE.test(rawPath)
      ? null
      : normalizeDirectMarkdownApiPath(rawPath);
    if (!cleanPath) {
      return jsonApiError(
        400,
        'Invalid or non-negotiable path parameter',
        undefined,
        MARKDOWN_ERROR_HEADERS
      );
    }

    const isCookieCustomized =
      safeReadHeader(request, MARKDOWN_COOKIE_LOCALE_HEADER) === '1';
    const rawNegotiatedProof = safeReadHeader(
      request,
      MARKDOWN_NEGOTIATED_HEADER
    );
    const isNegotiated =
      isMarkdownNegotiablePath(cleanPath) &&
      rawNegotiatedProof !== null &&
      !HAS_LONE_SURROGATE_RE.test(rawNegotiatedProof) &&
      verifyMarkdownNegotiationProof(
        rawNegotiatedProof,
        cleanPath,
        locale,
        isCookieCustomized
      );

    let comboRateLimitHeaders: Record<string, string> | undefined;
    if (!isNegotiated) {
      let safeHeaders: Headers;
      try {
        safeHeaders = request.headers;
      } catch {
        safeHeaders = new Headers();
      }
      const clientRateLimitKey = extractClientRateLimitKey(safeHeaders);
      const rateLimitCheck =
        markdownDirectRateLimiter.check(clientRateLimitKey);
      if (!rateLimitCheck.allowed) {
        return jsonApiError(
          429,
          'Too many Markdown API requests. Please retry shortly.',
          undefined,
          {
            ...MARKDOWN_ERROR_HEADERS,
            ...buildRateLimitHeaders(rateLimitCheck),
            'RateLimit-Policy': '120;w=60',
            'Retry-After': String(Math.max(1, rateLimitCheck.resetSeconds)),
          }
        );
      }
      if (cleanPath === '/combo-cart' && searchParams.has('items')) {
        const comboRateLimitCheck =
          markdownComboCartRateLimiter.check(clientRateLimitKey);
        comboRateLimitHeaders = {
          ...buildRateLimitHeaders(comboRateLimitCheck),
          'RateLimit-Policy': '60;w=60',
        };
        if (!comboRateLimitCheck.allowed) {
          return jsonApiError(
            429,
            'Too many combo-cart optimization requests. Please retry shortly.',
            undefined,
            {
              ...MARKDOWN_ERROR_HEADERS,
              ...comboRateLimitHeaders,
              'Retry-After': String(
                Math.max(1, comboRateLimitCheck.resetSeconds)
              ),
            }
          );
        }
      }
    }

    const observedAt = new Date().toISOString();
    const localeMessages = readLocaleMessages(locale);

    if (cleanPath === '/categories') {
      const catMessages = localeMessages.categoriesPage;
      const navMessages = localeMessages.rate.nav as Record<string, string>;
      const macroGroupKeyMap: Readonly<
        Record<LeaderboardMacroGroupId, string>
      > = {
        tech: 'groupTech',
        appliances: 'groupAppliances',
        foodStays: 'groupFoodStays',
        financeTelecom: 'groupFinanceTelecom',
        healthEducation: 'groupHealthEducation',
        realEstateLifestyle: 'groupRealEstateLifestyle',
      };
      const stats = await getCachedRatePlatformStats().catch(() => null);
      const rawCats = collectDenseArrayItems<
        NonNullable<NonNullable<typeof stats>['categoriesWithCounts']>[number]
      >(stats?.categoriesWithCounts);
      const countBySlug = new Map<CanonicalCategorySlug, number>();
      for (let i = 0; i < rawCats.length; i += 1) {
        const entry = rawCats[i];
        const rawSlug = readOwnProperty(entry, 'slug');
        const rawCount = readOwnProperty(entry, 'productCount');
        if (
          typeof rawSlug === 'string' &&
          isCanonicalCategorySlug(rawSlug) &&
          typeof rawCount === 'number' &&
          Number.isFinite(rawCount) &&
          rawCount > 0
        ) {
          countBySlug.set(rawSlug, normalizeZero(Math.trunc(rawCount)));
        }
      }
      const orderedSlugs: CanonicalCategorySlug[] =
        countBySlug.size > 0
          ? [...countBySlug.entries()]
              .sort((a, b) => b[1] - a[1])
              .map(([slug]) => slug)
          : ['smartphones', 'laptops', 'tablets', 'smartwatches', 'earbuds'];

      const byGroup = new Map<
        LeaderboardMacroGroupId,
        Array<{
          slug: CanonicalCategorySlug;
          name: string;
          groupLabel: string;
          productCount: number;
        }>
      >();
      for (const groupId of LEADERBOARD_MACRO_GROUP_ORDER) {
        byGroup.set(groupId, []);
      }
      for (const slug of orderedSlugs) {
        const groupId = getCategoryMacroGroup(slug);
        const groupKey = macroGroupKeyMap[groupId];
        const groupLabel =
          typeof readOwnProperty(navMessages, groupKey) === 'string'
            ? (navMessages[groupKey] as string)
            : groupId;
        const name =
          typeof readOwnProperty(navMessages, slug) === 'string'
            ? (navMessages[slug] as string)
            : slug;
        byGroup.get(groupId)?.push({
          slug,
          name,
          groupLabel,
          productCount: countBySlug.get(slug) ?? 0,
        });
      }
      const orderedCategories = LEADERBOARD_MACRO_GROUP_ORDER.flatMap(
        (groupId) => byGroup.get(groupId) ?? []
      );
      return markdownResponse(
        renderCategoriesDirectoryMarkdown({
          locale,
          observedAt,
          title: catMessages.title || catMessages.metaTitle,
          subtitle: catMessages.subtitle || catMessages.metaDescription,
          categories: orderedCategories,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          ...(stats === null ? { cacheControl: 'no-store' } : {}),
        }
      );
    }

    if (cleanPath === '/chains') {
      const activeSector =
        sanitizeRelationCategorySlug(searchParams.get('sector')) || null;
      const [sectorItemIds, sectorFacets] = await Promise.all([
        activeSector
          ? getChainItemIdsBySector(activeSector)
          : Promise.resolve(undefined),
        getCachedChainSectorFacets().catch(() => null),
      ]);
      const rawChainProducts =
        activeSector && sectorItemIds && sectorItemIds.length === 0
          ? []
          : await getCachedMasterProducts({
              categorySlug: 'chains',
              limit: 100,
              sort: 'rating_desc',
              ...(sectorItemIds ? { itemIds: sectorItemIds } : {}),
            });
      const denseChains =
        collectDenseArrayItems<(typeof rawChainProducts)[number]>(
          rawChainProducts
        );
      const groupedChainsRes =
        await groupCatalogRowsByItemWithStatus(denseChains);
      const groupedChains = collectDenseArrayItems<
        (typeof denseChains)[number]
      >(groupedChainsRes.rows);
      const chainsGroupingDegraded = groupedChainsRes.degraded === true;
      const chainSlugs: string[] = [];
      const seenChainSlugs = new Set<string>();
      for (let i = 0; i < groupedChains.length; i += 1) {
        const entry = groupedChains[i];
        if (!isPlainRecord(entry)) continue;
        const rawItemSlug = readOwnProperty(entry, 'item_slug');
        const rawSlug = readOwnProperty(entry, 'slug');
        const candidateSlug =
          typeof rawItemSlug === 'string' && rawItemSlug.trim()
            ? rawItemSlug.trim().toLowerCase()
            : typeof rawSlug === 'string'
              ? rawSlug.trim().toLowerCase()
              : '';
        if (candidateSlug && !seenChainSlugs.has(candidateSlug)) {
          seenChainSlugs.add(candidateSlug);
          appendItem(chainSlugs, sanitizeLoneSurrogates(candidateSlug));
        }
      }
      const branchCounts =
        chainSlugs.length > 0
          ? await getCachedChainBranchCountsBatch(chainSlugs).catch(() => null)
          : {};
      const chainsMeta = localeMessages.catalog?.meta?.chains;
      return markdownResponse(
        renderChainsDirectoryMarkdown({
          locale,
          observedAt,
          title: chainsMeta?.titleDefault || undefined,
          subtitle: chainsMeta?.description || undefined,
          chains: groupedChains,
          sectors: sectorFacets,
          branchCountsBySlug: branchCounts,
          totalCount:
            denseChains.length < 100 ? groupedChains.length : undefined,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          ...(sectorFacets === null ||
          branchCounts === null ||
          chainsGroupingDegraded
            ? { cacheControl: 'no-store' }
            : {}),
        }
      );
    }

    if (cleanPath === '/compare') {
      const compareMessages = localeMessages.compare;
      return markdownResponse(
        renderCompareHubMarkdown({
          locale,
          observedAt,
          title:
            compareMessages.breadcrumbCompare ||
            compareMessages.compareMetaDefaultTitle,
          subtitle: compareMessages.compareMetaDefaultDesc,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/developers') {
      const devMessages = localeMessages.developers;
      return markdownResponse(
        renderDevelopersMarkdown({
          locale,
          observedAt,
          title: `${devMessages.heroTitlePrefix} ${devMessages.heroTitleHighlight}`,
          subtitle: devMessages.seoDesc,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/inspect') {
      const inspectMessages = localeMessages.inspect;
      return markdownResponse(
        renderInspectMarkdown({
          locale,
          observedAt,
          title: inspectMessages.title || inspectMessages.metaTitle,
          subtitle: inspectMessages.subtitle || inspectMessages.metaDescription,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/faq') {
      const tStatic = localeMessages.staticPages;
      return markdownResponse(
        renderFaqMarkdown({
          locale,
          observedAt,
          title: tStatic.faqHeroTitle,
          subtitle: tStatic.faqHeroSubtitle,
          items: [
            { question: tStatic.faqQ1, answer: tStatic.faqA1 },
            { question: tStatic.faqQ2, answer: tStatic.faqA2 },
            { question: tStatic.faqQ3, answer: tStatic.faqA3 },
            { question: tStatic.faqQ4, answer: tStatic.faqA4 },
            { question: tStatic.faqQ5, answer: tStatic.faqA5 },
            { question: tStatic.faqQ6, answer: tStatic.faqA6 },
            { question: tStatic.faqQ7, answer: tStatic.faqA7 },
          ],
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/about-us') {
      const tStatic = localeMessages.staticPages;
      return markdownResponse(
        renderAboutMarkdown({
          locale,
          observedAt,
          title: `${tStatic.aboutHeroTitlePrefix} Rate`,
          subtitle: tStatic.aboutHeroDesc,
          bullets: [
            {
              title: tStatic.aboutPillar1Title,
              desc: tStatic.aboutPillar1Desc,
            },
            {
              title: tStatic.aboutPillar2Title,
              desc: tStatic.aboutPillar2Desc,
            },
            {
              title: tStatic.aboutPillar3Title,
              desc: tStatic.aboutPillar3Desc,
            },
            {
              title: tStatic.aboutBullet1Label,
              desc: tStatic.aboutBullet1Desc,
            },
            {
              title: tStatic.aboutBullet2Label,
              desc: tStatic.aboutBullet2Desc,
            },
            {
              title: tStatic.aboutBullet3Label,
              desc: tStatic.aboutBullet3Desc,
            },
          ],
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/methodology') {
      const tStatic = localeMessages.staticPages;
      return markdownResponse(
        renderMethodologyMarkdown({
          locale,
          observedAt,
          title: tStatic.methodologyHeroTitle,
          subtitle: tStatic.methodologyHeroSubtitle,
          tiersTitle: tStatic.methodologyTiersTitle,
          tiers: [
            {
              title: tStatic.methodologyTier1Title,
              desc: tStatic.methodologyTier1Desc,
            },
            {
              title: tStatic.methodologyTier2Title,
              desc: tStatic.methodologyTier2Desc,
            },
            {
              title: tStatic.methodologyTier3Title,
              desc: tStatic.methodologyTier3Desc,
            },
          ],
          automatedTitle: tStatic.methodologyAutoTitle,
          automatedSubtitle: tStatic.methodologyAutoSubtitle,
          automatedDisclaimer: tStatic.methodologyAutoDisclaimer,
          benchmarks: [
            {
              slug: 'rate-places-benchmark',
              title: tStatic.methodologyBenchPlacesTitle,
              inputsLabel: tStatic.methodologyInputsLabel,
              inputs: tStatic.methodologyBenchPlacesInputs,
            },
            {
              slug: 'rate-finance-benchmark',
              title: tStatic.methodologyBenchFinanceTitle,
              inputsLabel: tStatic.methodologyInputsLabel,
              inputs: tStatic.methodologyBenchFinanceInputs,
            },
            {
              slug: 'rate-appliance-benchmark',
              title: tStatic.methodologyBenchAppliancesTitle,
              inputsLabel: tStatic.methodologyInputsLabel,
              inputs: tStatic.methodologyBenchAppliancesInputs,
            },
            {
              slug: 'rate-display-benchmark',
              title: tStatic.methodologyBenchDisplaysTitle,
              inputsLabel: tStatic.methodologyInputsLabel,
              inputs: tStatic.methodologyBenchDisplaysInputs,
            },
            {
              slug: 'rate-retail-benchmark',
              title: tStatic.methodologyBenchRetailTitle,
              inputsLabel: tStatic.methodologyInputsLabel,
              inputs: tStatic.methodologyBenchRetailInputs,
            },
            {
              slug: 'rate-real-estate-benchmark',
              title: tStatic.methodologyBenchRealEstateTitle,
              inputsLabel: tStatic.methodologyInputsLabel,
              inputs: tStatic.methodologyBenchRealEstateInputs,
            },
            {
              slug: 'rate-service-benchmark',
              title: tStatic.methodologyBenchServicesTitle,
              inputsLabel: tStatic.methodologyInputsLabel,
              inputs: tStatic.methodologyBenchServicesInputs,
            },
            {
              slug: 'rate-vps-telemetry',
              title: tStatic.methodologyBenchVpsTitle,
              inputsLabel: tStatic.methodologyInputsLabel,
              inputs: tStatic.methodologyBenchVpsInputs,
            },
          ],
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/privacy-policy') {
      const tStatic = localeMessages.staticPages;
      return markdownResponse(
        renderPrivacyPolicyMarkdown({
          locale,
          observedAt,
          title: tStatic.privacyHeroTitle,
          subtitle: tStatic.privacyHeroDesc,
          sections: [
            { title: tStatic.privacyS1Title, desc: tStatic.privacyS1Desc },
            { title: tStatic.privacyS2Title, desc: tStatic.privacyS2Desc },
            { title: tStatic.privacyS3Title, desc: tStatic.privacyS3Desc },
            { title: tStatic.privacyS4Title, desc: tStatic.privacyS4Desc },
            { title: tStatic.privacyS5Title, desc: tStatic.privacyS5Desc },
            { title: tStatic.privacyS6Title, desc: tStatic.privacyS6Desc },
            { title: tStatic.privacyS7Title, desc: tStatic.privacyS7Desc },
            { title: tStatic.privacyS8Title, desc: tStatic.privacyS8Desc },
            { title: tStatic.privacyS9Title, desc: tStatic.privacyS9Desc },
          ],
          notes: [
            {
              title: tStatic.privacySide1Title,
              desc: tStatic.privacySide1Desc,
            },
            {
              title: tStatic.privacySide2Title,
              desc: tStatic.privacySide2Desc,
            },
          ],
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/terms') {
      const tStatic = localeMessages.staticPages;
      return markdownResponse(
        renderTermsMarkdown({
          locale,
          observedAt,
          title: tStatic.termsHeroTitle,
          subtitle: tStatic.termsHeroDesc,
          sections: [
            { title: tStatic.termsS1Title, desc: tStatic.termsS1Desc },
            { title: tStatic.termsS2Title, desc: tStatic.termsS2Desc },
            { title: tStatic.termsS3Title, desc: tStatic.termsS3Desc },
            { title: tStatic.termsS4Title, desc: tStatic.termsS4Desc },
            { title: tStatic.termsS5Title, desc: tStatic.termsS5Desc },
          ],
          notes: [
            {
              title: tStatic.termsSide1Title,
              desc: tStatic.termsSide1Desc,
            },
            {
              title: tStatic.termsSide2Title,
              desc: tStatic.termsSide2Desc,
            },
          ],
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/contact-us') {
      const tStatic = localeMessages.staticPages;
      return markdownResponse(
        renderContactUsMarkdown({
          locale,
          observedAt,
          title: tStatic.contactHeroTitle,
          subtitle: tStatic.contactHeroDesc,
          channels: [
            {
              title: tStatic.contactCard1Title,
              desc: tStatic.contactCard1Desc,
            },
            {
              title: tStatic.contactCard2Title,
              desc: tStatic.contactCard2Desc,
            },
            {
              title: tStatic.contactCard3Title,
              desc: tStatic.contactCard3Desc,
            },
          ],
          officialContactTitle: tStatic.contactFooterTitle,
          officialContactDesc: `${tStatic.contactFooterDescPrefix} security@rate.vn ${tStatic.contactFooterDescMiddle} github.com/DOS/Rate.`,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
        }
      );
    }

    if (cleanPath === '/') {
      let radarDegraded = false;
      const [stats, radarResult] = await Promise.all([
        getCachedRatePlatformStats(),
        getCrossPlatformDealRadarWithStatus({
          categorySlug: 'all',
          platform: 'all',
          limit: 5,
        }).catch(() => {
          radarDegraded = true;
          return null;
        }),
      ]);
      const rawRadar = isPlainRecord(radarResult)
        ? readOwnProperty(radarResult, 'radar')
        : null;
      const radar = isPlainRecord(rawRadar)
        ? (rawRadar as unknown as CrossPlatformDealRadarResponse)
        : null;
      if (
        !radar ||
        (isPlainRecord(radarResult) &&
          (readOwnProperty(radarResult, 'degraded') === true ||
            readOwnProperty(radarResult, 'categoryMapDegraded') === true ||
            readOwnProperty(radarResult, 'itemLinksDegraded') === true))
      ) {
        radarDegraded = true;
      }
      return markdownResponse(
        renderHomeMarkdown({
          locale,
          observedAt,
          stats,
          topDeals: radar?.genuineDeals,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          ...(radarDegraded ? { cacheControl: 'no-store' } : {}),
        }
      );
    }

    if (cleanPath === '/deals') {
      const rawCatPrimary = searchParams.get('cat');
      const rawCatParam =
        rawCatPrimary !== null && rawCatPrimary.length > 0
          ? rawCatPrimary
          : searchParams.get('category');
      const cleanedCat =
        rawCatParam !== null &&
        rawCatParam.length <= 64 &&
        !HAS_LONE_SURROGATE_RE.test(rawCatParam) &&
        !HAS_CONTROL_CHAR_RE.test(rawCatParam)
          ? rawCatParam.trim().toLowerCase()
          : '';
      const dealsCategory: CanonicalCategorySlug | 'all' =
        cleanedCat &&
        !UNSAFE_KEYS.has(cleanedCat) &&
        isCanonicalCategorySlug(cleanedCat)
          ? cleanedCat
          : 'all';

      const rawPlatformParam = searchParams.get('platform');
      const cleanedPlatform =
        rawPlatformParam !== null &&
        rawPlatformParam.length <= 64 &&
        !HAS_LONE_SURROGATE_RE.test(rawPlatformParam) &&
        !HAS_CONTROL_CHAR_RE.test(rawPlatformParam)
          ? rawPlatformParam.trim().toLowerCase()
          : '';
      const dealsPlatform =
        cleanedPlatform &&
        !UNSAFE_KEYS.has(cleanedPlatform) &&
        SUPPORTED_PLATFORM_SLUGS.has(cleanedPlatform)
          ? cleanedPlatform
          : 'all';

      const dealsLimit = parseBoundedIntParam(
        searchParams.get('limit'),
        15,
        1,
        25
      );

      const radarResult = await getCrossPlatformDealRadarWithStatus({
        categorySlug: dealsCategory,
        platform: dealsPlatform,
        limit: dealsLimit,
      });
      const rawRadar = isPlainRecord(radarResult)
        ? readOwnProperty(radarResult, 'radar')
        : null;
      if (!isPlainRecord(rawRadar)) {
        return jsonApiError(
          500,
          'Failed to load deal radar data.',
          undefined,
          MARKDOWN_ERROR_HEADERS
        );
      }
      const radar = rawRadar as unknown as CrossPlatformDealRadarResponse;
      const radarDegraded =
        readOwnProperty(radarResult, 'degraded') === true ||
        readOwnProperty(radarResult, 'categoryMapDegraded') === true ||
        readOwnProperty(radarResult, 'itemLinksDegraded') === true;

      const userRatingsBySlug: Record<string, number | null> = Object.create(
        null
      ) as Record<string, number | null>;
      const rawGenuineDeals = readOwnProperty(radar, 'genuineDeals');
      const dealItems = collectDenseArrayItems<
        (typeof radar.genuineDeals)[number]
      >(rawGenuineDeals, dealsLimit);
      const uniqueSlugs: string[] = [];
      const seenSlugs = new Set<string>();
      for (let i = 0; i < dealItems.length; i += 1) {
        const rawSlug = readOwnProperty(dealItems[i], 'productSlug');
        if (
          typeof rawSlug === 'string' &&
          rawSlug.length > 0 &&
          rawSlug.length <= 160 &&
          !HAS_LONE_SURROGATE_RE.test(rawSlug) &&
          !UNSAFE_KEYS.has(rawSlug) &&
          !seenSlugs.has(rawSlug)
        ) {
          seenSlugs.add(rawSlug);
          appendItem(uniqueSlugs, rawSlug);
        }
      }
      let userRatingsDegraded = false;
      if (uniqueSlugs.length > 0) {
        const masters = await Promise.all(
          uniqueSlugs.map((slug) =>
            getCachedMasterProductBySlug(slug).catch(() => {
              userRatingsDegraded = true;
              return null;
            })
          )
        );
        for (let i = 0; i < uniqueSlugs.length; i += 1) {
          const requestedSlug = uniqueSlugs[i];
          const master = masters[i];
          if (!requestedSlug || !isPlainRecord(master)) continue;
          const userRating5 = resolveCompareEffectiveUserRating(master);
          if (
            typeof userRating5 === 'number' &&
            Number.isFinite(userRating5) &&
            userRating5 > 0
          ) {
            setOwnProperty(
              userRatingsBySlug,
              requestedSlug,
              normalizeZero(userRating5)
            );
            const canonicalSlug = readOwnProperty(master, 'slug');
            if (
              typeof canonicalSlug === 'string' &&
              canonicalSlug.length > 0 &&
              canonicalSlug !== requestedSlug &&
              !UNSAFE_KEYS.has(canonicalSlug)
            ) {
              setOwnProperty(
                userRatingsBySlug,
                canonicalSlug,
                normalizeZero(userRating5)
              );
            }
          }
        }
      }

      const rawGeneratedAt = readOwnProperty(radar, 'generatedAt');
      const dealsObservedAt =
        typeof rawGeneratedAt === 'string' && rawGeneratedAt.trim().length > 0
          ? rawGeneratedAt
          : observedAt;

      return markdownResponse(
        renderDealsMarkdown({
          locale,
          observedAt: dealsObservedAt,
          radar,
          userRatingsBySlug,
          limit: dealsLimit,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          ...(userRatingsDegraded || radarDegraded
            ? { cacheControl: 'no-store' }
            : {}),
        }
      );
    }

    if (cleanPath === '/combo-cart') {
      if (!searchParams.has('items')) {
        return markdownResponse(
          renderComboCartMarkdown({
            locale,
            observedAt,
          }),
          {
            isNegotiated: false,
            cacheControl: STATIC_MARKDOWN_CACHE_CONTROL,
          }
        );
      }

      const comboSearchParams = new URLSearchParams();
      const comboParamKeys = [
        'items',
        'officialOnly',
        'minTrust',
        'maxStores',
        'shippingVnd',
        'locale',
      ] as const;
      for (let i = 0; i < comboParamKeys.length; i += 1) {
        const key = comboParamKeys[i]!;
        const val = searchParams.get(key);
        if (val !== null) {
          comboSearchParams.set(key, sanitizeLoneSurrogates(val));
        }
      }
      if (!comboSearchParams.has('locale')) {
        comboSearchParams.set('locale', locale);
      }

      const parsedCombo = parseComboCartQuery(comboSearchParams);
      if (
        !isPlainRecord(parsedCombo) ||
        !parsedCombo.ok ||
        readOwnProperty(parsedCombo, 'ok') !== true
      ) {
        const rawErr = isPlainRecord(parsedCombo)
          ? readOwnProperty(parsedCombo, 'error')
          : undefined;
        return NextResponse.json(
          {
            ok: false,
            error:
              typeof rawErr === 'string'
                ? sanitizeLoneSurrogates(rawErr)
                : 'Invalid combo-cart query',
            code: 'INVALID_QUERY',
          },
          {
            status: 400,
            headers: {
              ...MARKDOWN_ERROR_HEADERS,
              ...(comboRateLimitHeaders ?? {}),
            },
          }
        );
      }

      const comboResult = await executeComboCartOptimization(parsedCombo.value);
      if (
        !isPlainRecord(comboResult) ||
        !comboResult.ok ||
        readOwnProperty(comboResult, 'ok') !== true
      ) {
        const rawErr = isPlainRecord(comboResult)
          ? readOwnProperty(comboResult, 'error')
          : undefined;
        const rawCode = isPlainRecord(comboResult)
          ? readOwnProperty(comboResult, 'code')
          : undefined;
        return NextResponse.json(
          {
            ok: false,
            error:
              typeof rawErr === 'string'
                ? sanitizeLoneSurrogates(rawErr)
                : 'Failed to optimize combo cart',
            code:
              typeof rawCode === 'string'
                ? sanitizeLoneSurrogates(rawCode)
                : 'INVALID_QUERY',
          },
          {
            status: 400,
            headers: {
              ...MARKDOWN_ERROR_HEADERS,
              ...(comboRateLimitHeaders ?? {}),
            },
          }
        );
      }

      const isComboDegraded = readOwnProperty(comboResult, 'degraded') === true;

      return markdownResponse(
        renderComboCartMarkdown({
          locale: parsedCombo.value.locale,
          observedAt,
          result: comboResult,
        }),
        {
          isNegotiated: false,
          cacheControl: isComboDegraded
            ? 'no-store'
            : 'public, s-maxage=60, stale-while-revalidate=300',
          ...(comboRateLimitHeaders
            ? { extraHeaders: comboRateLimitHeaders }
            : {}),
        }
      );
    }

    if (cleanPath === '/leaderboard') {
      const rawCat = sanitizeLoneSurrogates(searchParams.get('cat') ?? '')
        .replace(CONTROL_CHARS_GLOBAL_RE, '')
        .trim()
        .toLowerCase()
        .slice(0, 64);
      const leaderboardCategory: CanonicalCategorySlug =
        isCanonicalCategorySlug(rawCat) ? rawCat : 'smartphones';
      const rawCriterion = searchParams.get('criterion');
      const leaderboardCriterion = normalizeLeaderboardCriterion(
        rawCriterion === null ? null : sanitizeLoneSurrogates(rawCriterion)
      );
      let enrichmentDegraded = false;
      const [rawAllProducts, rawFilteredReviewCounts] = await Promise.all([
        getCachedMasterProducts({
          categorySlug: leaderboardCategory,
          limit: 500,
          sort: 'rating_desc',
        }),
        getCachedFilteredReviewCountsByMaster().catch(() => {
          enrichmentDegraded = true;
          return {} as Record<string, number>;
        }),
      ]);
      const allProducts =
        collectDenseArrayItems<(typeof rawAllProducts)[number]>(rawAllProducts);
      const filteredReviewCounts = sanitizeFilteredReviewCounts(
        rawFilteredReviewCounts
      );
      const scoped: Array<(typeof allProducts)[number]> = [];
      for (let i = 0; i < allProducts.length; i += 1) {
        const p = allProducts[i];
        if (!p) continue;
        appendItem(
          scoped,
          applyCategorySpecTemplate(getMasterProductCategorySlug(p), p)
        );
      }
      const groupedRes = await groupCatalogRowsByItemWithStatus(scoped);
      if (groupedRes.degraded) {
        enrichmentDegraded = true;
      }
      const grouped = groupedRes.rows;
      const rawRanked = rankMasterProductsForLeaderboard(grouped, {
        category: leaderboardCategory,
        criterion: leaderboardCriterion,
        priceSegment: 'all',
        brand: 'all',
        query: '',
        filteredReviewCounts,
      });
      const topRanked = collectDenseArrayItems<(typeof rawRanked)[number]>(
        rawRanked,
        20
      );
      return markdownResponse(
        renderLeaderboardMarkdown({
          locale,
          observedAt,
          category: leaderboardCategory,
          criterion: leaderboardCriterion,
          items: topRanked,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          ...(enrichmentDegraded ? { cacheControl: 'no-store' } : {}),
        }
      );
    }

    if (cleanPath === '/businesses') {
      const result = await listPublicBusinesses({ limit: 25, offset: 0 });
      const businesses = collectDenseArrayItems<
        (typeof result.businesses)[number]
      >(result.businesses);
      return markdownResponse(
        renderBusinessesDirectoryMarkdown({
          locale,
          observedAt,
          businesses,
          total: result.total,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          ...(readOwnProperty(result, 'degraded') === true
            ? { cacheControl: 'no-store' }
            : {}),
        }
      );
    }

    if (cleanPath.startsWith('/businesses/')) {
      const businessSlug = cleanPath.slice('/businesses/'.length);
      const detailResult = await getPublicBusinessDetailResult(businessSlug);
      if (detailResult.status === 'degraded') {
        return jsonApiError(
          503,
          'Business directory is temporarily unavailable',
          undefined,
          MARKDOWN_ERROR_HEADERS
        );
      }
      if (detailResult.status !== 'ok') {
        return notFoundResponse('Verified business not found', {
          path: cleanPath,
          locale,
          observedAt,
        });
      }
      const detail = detailResult.detail;
      const orgRatingResult = await getPublicBusinessOrganizationRatingResult(
        detail.business
      ).catch(() => ({ rating: null, degraded: true }));
      const isDegraded =
        readOwnProperty(detailResult, 'degraded') === true ||
        readOwnProperty(orgRatingResult, 'degraded') === true;
      const canonicalBusinessPath = `/businesses/${encodeURIComponent(
        sanitizeLoneSurrogates(detail.business.slug)
      )}`;
      return markdownResponse(
        renderBusinessDetailMarkdown({
          locale,
          observedAt,
          canonicalPath: canonicalBusinessPath,
          detail,
          organizationRating: orgRatingResult.rating,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          ...(isDegraded ? { cacheControl: 'no-store' } : {}),
        }
      );
    }

    if (cleanPath === '/requests') {
      const rawSortParam = searchParams.get('sort');
      const cleanedSort =
        rawSortParam !== null &&
        rawSortParam.length <= 32 &&
        !HAS_LONE_SURROGATE_RE.test(rawSortParam) &&
        !HAS_CONTROL_CHAR_RE.test(rawSortParam)
          ? rawSortParam.trim().toLowerCase()
          : null;
      const sort = normalizeRequestSort(cleanedSort);

      const rawCategoryParam = searchParams.get('category');
      const cleanedCategory =
        rawCategoryParam !== null &&
        rawCategoryParam.length <= 64 &&
        !HAS_LONE_SURROGATE_RE.test(rawCategoryParam) &&
        !HAS_CONTROL_CHAR_RE.test(rawCategoryParam)
          ? rawCategoryParam.trim().toLowerCase()
          : '';
      const activeCategory =
        cleanedCategory.length > 0 &&
        !UNSAFE_KEYS.has(cleanedCategory) &&
        isValidRequestCategorySlug(cleanedCategory)
          ? cleanedCategory
          : null;

      const result = await listReviewRequests({
        sort,
        limit: 50,
      });
      const denseRequests = collectDenseArrayItems<
        (typeof result.requests)[number]
      >(result.requests);
      const filteredRequests = activeCategory
        ? denseRequests
            .filter((req) => {
              if (!isPlainRecord(req)) return false;
              const rawSlug = readOwnProperty(req, 'category_slug');
              return (
                typeof rawSlug === 'string' &&
                rawSlug.trim().toLowerCase() === activeCategory
              );
            })
            .slice(0, 25)
        : denseRequests.slice(0, 25);
      const denseRespondents = collectDenseArrayItems<
        (typeof result.topRespondents)[number]
      >(result.topRespondents, 10);

      return markdownResponse(
        renderRequestsMarkdown({
          locale,
          observedAt,
          sort: result.sort,
          category: activeCategory,
          requests: filteredRequests,
          totalOpenCount: result.totalOpenCount,
          topRespondents: denseRespondents,
          schemaReady: result.schemaReady,
          degraded: result.degraded,
          primaryReadFailed: result.primaryReadFailed === true,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          ...(!result.schemaReady || result.degraded
            ? { cacheControl: 'no-store' }
            : {}),
        }
      );
    }

    if (cleanPath.startsWith('/reviewers/')) {
      const reviewerSlug = cleanPath.slice('/reviewers/'.length).toLowerCase();
      if (!isValidReviewerSlug(reviewerSlug) || UNSAFE_KEYS.has(reviewerSlug)) {
        return notFoundResponse('Reviewer profile not found', {
          path: cleanPath,
          locale,
          observedAt,
        });
      }
      const profile = await getPublicReviewerProfile(reviewerSlug);
      if (!isPlainRecord(profile)) {
        return notFoundResponse('Reviewer profile not found', {
          path: cleanPath,
          locale,
          observedAt,
        });
      }
      const rawProfileSlug = readOwnProperty(profile, 'slug');
      const resolvedSlug =
        typeof rawProfileSlug === 'string' &&
        isValidReviewerSlug(rawProfileSlug.trim().toLowerCase()) &&
        !UNSAFE_KEYS.has(rawProfileSlug.trim().toLowerCase())
          ? rawProfileSlug.trim().toLowerCase()
          : reviewerSlug;
      const canonicalReviewerPath = `/reviewers/${encodeURIComponent(
        sanitizeLoneSurrogates(resolvedSlug)
      )}`;
      return markdownResponse(
        renderReviewerProfileMarkdown({
          locale,
          observedAt,
          canonicalPath: canonicalReviewerPath,
          profile,
        }),
        { isNegotiated, isCookieCustomized }
      );
    }

    if (cleanPath === '/merchants') {
      const rawMerchants = await getCachedMerchantsList({
        sort: 'trust_desc',
        limit: 25,
      });
      const merchants =
        collectDenseArrayItems<(typeof rawMerchants)[number]>(rawMerchants);
      return markdownResponse(
        renderMerchantsDirectoryMarkdown({
          locale,
          observedAt,
          merchants,
        }),
        { isNegotiated, isCookieCustomized }
      );
    }

    if (cleanPath.startsWith('/merchants/')) {
      const merchantSlug = cleanPath.slice('/merchants/'.length);
      const profile = await getCachedMerchantProfileById(merchantSlug);
      if (!profile) {
        return notFoundResponse('Merchant not found', {
          path: cleanPath,
          locale,
          observedAt,
        });
      }
      const denseListings = collectDenseArrayItems<
        NonNullable<typeof profile.listings>[number]
      >(profile.listings, 15);
      const seenListingSlugs = new Set<string>();
      const listingSlugs: string[] = [];
      for (let i = 0; i < denseListings.length; i += 1) {
        const listing = denseListings[i];
        const mp = readOwnProperty(listing, 'master_product');
        const slug = readOwnProperty(mp, 'slug');
        if (typeof slug === 'string') {
          const cleanSlug = sanitizeLoneSurrogates(slug);
          if (cleanSlug.trim().length > 0 && !seenListingSlugs.has(cleanSlug)) {
            seenListingSlugs.add(cleanSlug);
            appendItem(listingSlugs, cleanSlug);
          }
        }
      }
      const itemSlugsResult =
        listingSlugs.length > 0
          ? await getItemSlugsForResult(listingSlugs).catch(() => ({
              slugs: null,
              degraded: true,
            }))
          : { slugs: null, degraded: false };
      const safeMerchantId = sanitizeLoneSurrogates(
        profile.id || profile.slug || ''
      );
      const canonicalMerchantPath = `/merchants/${encodeURIComponent(
        safeMerchantId
      )}`;
      return markdownResponse(
        renderMerchantMarkdown({
          locale,
          observedAt,
          canonicalPath: canonicalMerchantPath,
          profile,
          itemSlugs: itemSlugsResult.slugs,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          ...(itemSlugsResult.degraded ? { cacheControl: 'no-store' } : {}),
        }
      );
    }

    if (cleanPath.startsWith('/compare/')) {
      const versusPart = cleanPath.slice('/compare/'.length);
      const vsParts = versusPart.split('-vs-');
      if (vsParts.length !== 2 || !vsParts[0] || !vsParts[1]) {
        return notFoundResponse('Invalid comparison pair', {
          path: cleanPath,
          locale,
          observedAt,
        });
      }
      const pair = await resolveVersusPairForMarkdown(vsParts[0], vsParts[1]);
      if (!pair) {
        return notFoundResponse('Comparison products not found', {
          path: cleanPath,
          locale,
          observedAt,
        });
      }
      const rawCompared = await getCachedCompareMasterProducts(pair.join(','));
      const compared =
        collectDenseArrayItems<(typeof rawCompared)[number]>(rawCompared);
      const [orderedA, orderedB] = inPairOrder(compared, pair);
      if (!orderedA || !orderedB) {
        return notFoundResponse('Comparison products not found', {
          path: cleanPath,
          locale,
          observedAt,
        });
      }
      const categorySlug = getMasterProductCategorySlug(orderedA);
      const prodA = applyCategorySpecTemplate(categorySlug, orderedA);
      const prodB = applyCategorySpecTemplate(
        getMasterProductCategorySlug(orderedB),
        orderedB
      );
      let enrichmentDegraded = false;
      const [rawFilteredReviewCounts, itemSlugsResult] = await Promise.all([
        getCachedFilteredReviewCountsByMaster().catch(() => {
          enrichmentDegraded = true;
          return {} as Record<string, number>;
        }),
        getItemSlugsForResult([prodA.slug, prodB.slug]).catch(() => ({
          slugs: null,
          degraded: true,
        })),
      ]);
      if (itemSlugsResult.degraded) {
        enrichmentDegraded = true;
      }
      const itemSlugs = itemSlugsResult.slugs;
      const filteredReviewCounts = sanitizeFilteredReviewCounts(
        rawFilteredReviewCounts
      );
      const canonicalVersusPath = versusHref(prodA.slug, prodB.slug, itemSlugs);
      const scoreA = scoreMasterProductForLeaderboard(
        withResolvedItemSlug(prodA, itemSlugs),
        'combined',
        filteredReviewCounts
      );
      const scoreB = scoreMasterProductForLeaderboard(
        withResolvedItemSlug(prodB, itemSlugs),
        'combined',
        filteredReviewCounts
      );
      return markdownResponse(
        renderVersusMarkdown({
          locale,
          observedAt,
          canonicalPath: canonicalVersusPath,
          categorySlug,
          productA: prodA,
          productB: prodB,
          scoreA,
          scoreB,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          ...(enrichmentDegraded ? { cacheControl: 'no-store' } : {}),
        }
      );
    }

    const segments = cleanPath.slice(1).split('/');
    if (segments.length === 1) {
      const categorySlug = segments[0] as CanonicalCategorySlug;
      const rawProducts = await getCachedMasterProducts({
        categorySlug,
        limit: 100,
        sort: 'rating_desc',
      });
      const denseProducts =
        collectDenseArrayItems<(typeof rawProducts)[number]>(rawProducts);
      const groupedProductsRes =
        await groupCatalogRowsByItemWithStatus(denseProducts);
      const products = groupedProductsRes.rows;
      return markdownResponse(
        renderCategoryMarkdown({
          locale,
          observedAt,
          categorySlug,
          products,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          ...(groupedProductsRes.degraded ? { cacheControl: 'no-store' } : {}),
        }
      );
    }

    if (segments.length === 2) {
      const [categorySeg, slugSeg] = segments as [
        CanonicalCategorySlug,
        string,
      ];
      const rawRequestedVariant = searchParams.get('v');
      const requestedVariant =
        rawRequestedVariant === null
          ? null
          : sanitizeLoneSurrogates(rawRequestedVariant);
      const itemContext = await resolveApiItemContext(
        slugSeg,
        requestedVariant
      );
      const storedProduct = await getCachedMasterProductBySlug(
        itemContext ? itemContext.selected.slug : slugSeg
      );
      if (!storedProduct) {
        return notFoundResponse('Product not found', {
          path: cleanPath,
          locale,
          observedAt,
        });
      }
      const resolvedCategory = getMasterProductCategorySlug(storedProduct);
      if (resolvedCategory !== categorySeg) {
        return notFoundResponse('Product not found in category', {
          path: cleanPath,
          locale,
          observedAt,
        });
      }
      const product = applyCategorySpecTemplate(
        resolvedCategory,
        storedProduct
      );
      const ownEntityType = readOwnProperty(storedProduct, 'entity_type');
      const isNonRetail = isNonRetailCategoryOrEntity(
        resolvedCategory,
        typeof ownEntityType === 'string' ? ownEntityType : undefined
      );
      const isPlace =
        isPlaceCategorySlug(resolvedCategory) || ownEntityType === 'place';
      const rawContextItemId = itemContext
        ? readOwnProperty(itemContext.item, 'id')
        : undefined;
      const rawStoredItemId = readOwnProperty(storedProduct, 'item_id');
      const cleanContextItemId =
        typeof rawContextItemId === 'string'
          ? sanitizeLoneSurrogates(rawContextItemId).trim()
          : '';
      const cleanStoredItemId =
        typeof rawStoredItemId === 'string'
          ? sanitizeLoneSurrogates(rawStoredItemId).trim()
          : '';
      const relationItemId = cleanContextItemId || cleanStoredItemId || null;

      const isChainCategory = resolvedCategory === 'chains';
      let placeEnrichmentFailed = false;
      let chainEnrichmentFailed = false;
      let enrichmentDegraded = false;
      const resolvedChainItemId =
        isChainCategory && !relationItemId
          ? await resolvePublishedChainItemBySlug(slugSeg)
              .then((rec) => {
                const rawId = isPlainRecord(rec)
                  ? readOwnProperty(rec, 'id')
                  : undefined;
                return typeof rawId === 'string' && rawId.trim()
                  ? sanitizeLoneSurrogates(rawId).trim()
                  : null;
              })
              .catch(() => {
                chainEnrichmentFailed = true;
                return null;
              })
          : relationItemId;

      const [
        rawOffers,
        reviewSummary,
        expertCitations,
        placeDetail,
        itemRelations,
        chainBranches,
        originProfileResult,
      ] = await Promise.all([
        isNonRetail
          ? Promise.resolve<MerchantOffer[]>([])
          : getCachedMasterProductOffers(product.id),
        getCachedMasterProductReviewSummary(product.id).catch(() => {
          enrichmentDegraded = true;
          return null;
        }),
        product.expert_rating != null
          ? getCachedMasterProductExpertCitations(
              product.slug,
              relationItemId,
              product.id
            ).catch(() => {
              enrichmentDegraded = true;
              return [];
            })
          : Promise.resolve([]),
        isPlace
          ? getCachedMarkdownPlaceDetail(storedProduct.id).catch(() => {
              placeEnrichmentFailed = true;
              return null;
            })
          : Promise.resolve(null),
        isPlace && relationItemId
          ? getCachedItemRelations(relationItemId).catch(() => {
              placeEnrichmentFailed = true;
              return null;
            })
          : Promise.resolve(null),
        isChainCategory && resolvedChainItemId
          ? getCachedChainBranches(resolvedChainItemId, {
              limit: 15,
              offset: 0,
              sort: 'rating_desc',
            }).catch(() => {
              chainEnrichmentFailed = true;
              return null;
            })
          : Promise.resolve(null),
        isNonRetail
          ? Promise.resolve({ profile: null, degraded: false })
          : getProductOriginProfileResult({
              masterProductId: product.id,
              itemId: relationItemId,
            }).catch(() => ({ profile: null, degraded: true })),
      ]);
      if (originProfileResult.degraded) {
        enrichmentDegraded = true;
      }
      const originProfile = originProfileResult.profile;
      const offers = collectDenseArrayItems<MerchantOffer>(rawOffers);

      const priceHistory: MasterProductPriceHistorySummary | null = isNonRetail
        ? null
        : await getCachedMasterProductPriceHistory(product.id, offers).catch(
            () => {
              enrichmentDegraded = true;
              return null;
            }
          );

      const currentOffers: MerchantOffer[] = [];
      for (let i = 0; i < offers.length; i += 1) {
        const offer = offers[i];
        if (offer && isOfferCurrent(offer)) {
          appendItem(currentOffers, offer);
        }
      }
      const radarSignal = isNonRetail
        ? EMPTY_RADAR_SIGNAL
        : computeProductRadarSignal(product, currentOffers);

      const denseVariants = itemContext
        ? collectDenseArrayItems<(typeof itemContext.variants)[number]>(
            itemContext.variants
          )
        : undefined;
      const variants = denseVariants
        ? denseVariants.map((v) => ({
            slug: sanitizeLoneSurrogates(v.slug),
            variantKey:
              typeof v.variant_key === 'string'
                ? sanitizeLoneSurrogates(v.variant_key)
                : v.variant_key,
            label: sanitizeLoneSurrogates(v.variant_name || v.name || v.slug),
            minPrice:
              typeof v.min_price === 'number' && Number.isFinite(v.min_price)
                ? normalizeZero(v.min_price)
                : v.min_price,
          }))
        : undefined;
      const selectedVariantKey = itemContext?.sizeChosen
        ? itemContext.selected.variant_key
        : null;
      const canonicalProductPath = itemContext
        ? resolveCanonicalItemHref({
            slug: itemContext.selected.slug,
            categorySlug: resolvedCategory,
            itemSlug: itemContext.item.slug,
            variantKey: selectedVariantKey,
            variantCount: denseVariants ? denseVariants.length : 0,
          })
        : getMasterProductHref(product);

      return markdownResponse(
        renderProductMarkdown({
          locale,
          observedAt,
          canonicalPath: canonicalProductPath,
          product,
          categorySlug: resolvedCategory,
          itemSlug: itemContext?.item.slug ?? null,
          variantKey: selectedVariantKey,
          offers,
          priceHistory,
          reviewSummary,
          expertCitations,
          radarSignal,
          placeDetail,
          itemRelations,
          chainBranches,
          originProfile,
          variants,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          ...(placeEnrichmentFailed ||
          chainEnrichmentFailed ||
          enrichmentDegraded
            ? { cacheControl: 'no-store' }
            : {}),
        }
      );
    }

    return jsonApiError(
      400,
      'Invalid or non-negotiable path parameter',
      undefined,
      MARKDOWN_ERROR_HEADERS
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to render Markdown view',
      safeErrorForApi(error),
      MARKDOWN_ERROR_HEADERS
    );
  }
}
