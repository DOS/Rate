import { NextRequest, NextResponse } from 'next/server';
import {
  applyCategorySpecTemplate,
  plausibleOffers,
} from '@repo/shared-data/rules';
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
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  resolveNewestFreshnessIso,
} from '@/server/rate/agent-telemetry';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
  SUPPORTED_PLATFORM_SLUGS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  parseBoundedIntParam,
  splitComparePinToken,
} from '@/server/rate/api-handler';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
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
import { isOfferCurrent, isOfferNonNew } from '@/lib/product-market-stats';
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

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_PROTO_DEPTH = 32;
const MARKDOWN_DIRECT_MAX_REQUESTS = 120;
const MARKDOWN_DIRECT_WINDOW_SECONDS = 60;
const MARKDOWN_COMBO_MAX_REQUESTS = 60;
const MARKDOWN_COMBO_WINDOW_SECONDS = 60;
const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;

const UUID_ENTITY_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLACE_DETAIL_MARKDOWN_SELECT =
  'master_id, place_key, branch_group_key, geo_lat, geo_lng, geohash7, address, province_code, district_code, price_min, price_max, price_tier, price_unit, opening_hours, phone, website, cuisine, star_rating, overture_confidence, created_at, updated_at';
const MAX_PLACE_PRICE_VND = 10_000_000_000;
const markdownDirectRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: MARKDOWN_DIRECT_WINDOW_SECONDS * 1000,
  maxRequests: MARKDOWN_DIRECT_MAX_REQUESTS,
});
const markdownComboCartRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: MARKDOWN_COMBO_WINDOW_SECONDS * 1000,
  maxRequests: MARKDOWN_COMBO_MAX_REQUESTS,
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
const MAX_MARKDOWN_FRESHNESS_OFFERS = 20_000;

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

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
  }
}

function hasNonObjectProtoProp(obj: object, key: string): boolean {
  let cur: object | null = obj;
  let depth = 0;
  while (cur !== null && cur !== Object.prototype && depth < MAX_PROTO_DEPTH) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
    depth += 1;
  }
  return false;
}

function buildNullProtoErrorBody(
  error: string,
  code?: string
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  if (code !== undefined) {
    setOwnProperty(body, 'code', sanitizeLoneSurrogates(code));
  }
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  return body;
}

function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
  value: string
): void {
  const lower = name.toLowerCase();
  const existingKeys = Object.keys(headers);
  for (let i = 0; i < existingKeys.length; i += 1) {
    const existingKey = existingKeys[i]!;
    if (existingKey.toLowerCase() === lower && existingKey !== name) {
      delete headers[existingKey];
    }
  }
  setOwnProperty(headers, name, value);
}

function deleteHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string
): void {
  const lower = name.toLowerCase();
  const existingKeys = Object.keys(headers);
  for (let i = 0; i < existingKeys.length; i += 1) {
    const existingKey = existingKeys[i]!;
    if (existingKey.toLowerCase() === lower) {
      delete headers[existingKey];
    }
  }
}

function buildNullProtoHeaders(
  base: Record<string, string>,
  extra?: Record<string, string>
): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
  const baseKeys = Object.keys(base);
  for (let i = 0; i < baseKeys.length; i += 1) {
    const key = baseKeys[i]!;
    if (Object.hasOwn(base, key) && !isUnsafeKey(key)) {
      const val = base[key];
      if (typeof val === 'string') {
        setHeaderCaseInsensitive(headers, key, val);
      }
    }
  }
  if (extra) {
    const extraKeys = Object.keys(extra);
    for (let i = 0; i < extraKeys.length; i += 1) {
      const key = extraKeys[i]!;
      if (Object.hasOwn(extra, key) && !isUnsafeKey(key)) {
        const val = extra[key];
        if (typeof val === 'string') {
          setHeaderCaseInsensitive(headers, key, val);
        }
      }
    }
  }
  return headers;
}

function buildNullProtoResponseInit(
  status: number,
  headers: Record<string, string>
): ResponseInit {
  const init = Object.create(null) as Record<string, unknown>;
  setOwnProperty(init, 'status', status);
  setOwnProperty(init, 'headers', headers);
  return init as ResponseInit;
}

type SearchParamsResult =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' };

function isMalformedRawUrl(rawUrl: string): boolean {
  if (
    rawUrl.length === 0 ||
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return true;
  }
  const trimmed = rawUrl.trim();
  return (
    trimmed.length === 0 ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('/\\') ||
    rawUrl.startsWith('\\') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    trimmed.startsWith('\\')
  );
}

function parseBoundedUrl(rawUrl: string): URL | null {
  if (isMalformedRawUrl(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  const isRelative = trimmed.startsWith('/');
  if (!isRelative && !HTTP_ORIGIN_PREFIX_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = isRelative
      ? new URL(trimmed, 'https://rate.vn')
      : new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    (isRelative && parsed.origin !== 'https://rate.vn')
  ) {
    return null;
  }
  return parsed;
}

function copyBoundedSearchParams(
  rawParams: unknown
):
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'unreadable' } {
  if (
    rawParams === null ||
    typeof rawParams !== 'object' ||
    safeIsArray(rawParams)
  ) {
    return { kind: 'unreadable' };
  }
  let hasEntries = false;
  try {
    hasEntries = hasNonObjectProtoProp(rawParams, 'entries');
  } catch {
    return { kind: 'unreadable' };
  }
  if (!hasEntries) {
    return { kind: 'unreadable' };
  }
  let entriesFn: unknown;
  try {
    entriesFn = (rawParams as { entries?: unknown }).entries;
  } catch {
    return { kind: 'unreadable' };
  }
  if (typeof entriesFn !== 'function') {
    return { kind: 'unreadable' };
  }

  const clean = new URLSearchParams();
  let count = 0;
  let totalChars = 0;
  try {
    const iterator = (entriesFn as (this: unknown) => Iterable<unknown>).call(
      rawParams
    );
    if (
      iterator === null ||
      iterator === undefined ||
      typeof (iterator as { [Symbol.iterator]?: unknown })[Symbol.iterator] !==
        'function'
    ) {
      return { kind: 'unreadable' };
    }
    for (const entry of iterator) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { kind: 'invalid_url' };
      }
      if (
        !safeIsArray(entry) ||
        entry.length < 2 ||
        !Object.hasOwn(entry, 0) ||
        !Object.hasOwn(entry, 1)
      ) {
        return { kind: 'unreadable' };
      }
      const rawKey = entry[0];
      const rawVal = entry[1];
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return { kind: 'invalid_url' };
      }
      if (
        HAS_CONTROL_CHAR_RE.test(rawKey) ||
        HAS_CONTROL_CHAR_RE.test(rawVal) ||
        HAS_LONE_SURROGATE_RE.test(rawKey) ||
        HAS_LONE_SURROGATE_RE.test(rawVal)
      ) {
        return { kind: 'invalid_url' };
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      if (!rawKey || isUnsafeKey(rawKey)) continue;
      URLSearchParams.prototype.append.call(clean, rawKey, rawVal);
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

function safeGetSearchParams(request: unknown): SearchParamsResult {
  if (
    request === undefined ||
    request === null ||
    typeof request !== 'object' ||
    safeIsArray(request)
  ) {
    return { kind: 'invalid_url' };
  }

  // Intentionally read outside a swallowing catch so revoked Proxy requests
  // and throwing getters propagate to GET's 500 handler.
  const hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');

  let nextUrlParams: URLSearchParams | null = null;
  let validatedHref: string | null = null;
  if (hasNextUrl) {
    const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    if (nextUrl !== undefined) {
      if (
        nextUrl === null ||
        typeof nextUrl !== 'object' ||
        safeIsArray(nextUrl)
      ) {
        return { kind: 'invalid_url' };
      }
      let parsedHrefParams: URLSearchParams | null = null;
      try {
        if (hasNonObjectProtoProp(nextUrl, 'href')) {
          const href = (nextUrl as { href?: unknown }).href;
          if (href !== undefined) {
            if (typeof href !== 'string') {
              return { kind: 'invalid_url' };
            }
            const parsedHref = parseBoundedUrl(href);
            if (parsedHref === null) {
              return { kind: 'invalid_url' };
            }
            const copiedHref = copyBoundedSearchParams(parsedHref.searchParams);
            if (copiedHref.kind !== 'ok') {
              return { kind: 'invalid_url' };
            }
            validatedHref = href;
            parsedHrefParams = copiedHref.params;
          }
        }
      } catch {
        // Continue to searchParams or request.url fallback if nextUrl.href throws.
      }
      try {
        if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
          const rawSp = (nextUrl as { searchParams?: unknown }).searchParams;
          if (rawSp !== undefined) {
            const copied = copyBoundedSearchParams(rawSp);
            if (copied.kind === 'invalid_url') {
              return copied;
            }
            if (copied.kind === 'ok') {
              nextUrlParams = copied.params;
            }
          }
        }
      } catch {
        // Fall back to parsedHrefParams or request.url below.
      }
      if (nextUrlParams === null && parsedHrefParams !== null) {
        nextUrlParams = parsedHrefParams;
      }
    }
  }

  if (hasNonObjectProtoProp(request, 'url')) {
    const rawUrl = (request as { url?: unknown }).url;
    if (rawUrl !== undefined) {
      if (typeof rawUrl !== 'string') {
        return { kind: 'invalid_url' };
      }
      if (validatedHref !== null && rawUrl === validatedHref) {
        return {
          kind: 'ok',
          params: nextUrlParams ?? new URLSearchParams(),
        };
      }
      const parsed = parseBoundedUrl(rawUrl);
      if (!parsed) {
        return { kind: 'invalid_url' };
      }
      const copied = copyBoundedSearchParams(parsed.searchParams);
      if (copied.kind !== 'ok') {
        return { kind: 'invalid_url' };
      }
      return nextUrlParams !== null
        ? { kind: 'ok', params: nextUrlParams }
        : copied;
    }
  }

  if (nextUrlParams !== null) {
    return { kind: 'ok', params: nextUrlParams };
  }

  return { kind: 'invalid_url' };
}

function safeRequestHeaders(request: NextRequest | Request): Headers {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    throw new TypeError('Invalid request object');
  }
  if (!hasNonObjectProtoProp(request, 'headers')) {
    return new Headers();
  }
  const headers = (request as { headers?: unknown }).headers;
  if (
    headers !== null &&
    typeof headers === 'object' &&
    !safeIsArray(headers) &&
    hasNonObjectProtoProp(headers, 'get') &&
    typeof (headers as { get?: unknown }).get === 'function'
  ) {
    return headers as Headers;
  }
  return new Headers();
}

function safeQueryParam(sp: URLSearchParams, key: string): string | null {
  if (isUnsafeKey(key)) return null;
  try {
    const raw = URLSearchParams.prototype.get.call(sp, key);
    return typeof raw === 'string' ? raw : null;
  } catch {
    return null;
  }
}

function safeHasQueryParam(sp: URLSearchParams, key: string): boolean {
  if (isUnsafeKey(key)) return false;
  try {
    return URLSearchParams.prototype.has.call(sp, key);
  } catch {
    return false;
  }
}

function safeReadHeader(headers: Headers, name: string): string | null {
  try {
    const val = headers.get(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

const STATIC_MARKDOWN_CACHE_CONTROL =
  'public, s-maxage=3600, stale-while-revalidate=86400';

const MARKDOWN_OPTIONS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  ...buildPublicPolicyRateLimitHeaders(
    MARKDOWN_DIRECT_MAX_REQUESTS,
    MARKDOWN_DIRECT_WINDOW_SECONDS
  ),
  'X-Content-Type-Options': 'nosniff',
};

const MARKDOWN_BASE_SUCCESS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Content-Type': 'text/markdown; charset=utf-8',
  'Content-Signal': 'ai-train=yes, search=yes, ai-input=yes',
  Vary: 'Accept, Accept-Language',
  'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=3600',
  'X-Content-Type-Options': 'nosniff',
};

const COMBO_CACHEABLE_RATE_LIMIT_POLICY_HEADERS: Record<string, string> =
  Object.freeze(
    buildNullProtoHeaders({
      'RateLimit-Policy': `${MARKDOWN_COMBO_MAX_REQUESTS};w=${MARKDOWN_COMBO_WINDOW_SECONDS}`,
    })
  );

const MARKDOWN_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'X-Robots-Tag': 'noindex',
  Vary: 'Accept',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function markdownJsonErrorResponse(
  status: number,
  message: string,
  options?: {
    code?: string;
    extraHeaders?: Record<string, string>;
  }
): NextResponse {
  const ownCode =
    options &&
    Object.hasOwn(options, 'code') &&
    typeof options.code === 'string'
      ? options.code
      : undefined;
  const ownExtraHeaders =
    options &&
    Object.hasOwn(options, 'extraHeaders') &&
    isPlainRecord(options.extraHeaders)
      ? (options.extraHeaders as Record<string, string>)
      : undefined;
  const headers = buildNullProtoHeaders(
    MARKDOWN_ERROR_HEADERS,
    ownExtraHeaders
  );
  setHeaderCaseInsensitive(headers, 'Cache-Control', 'no-store');
  setHeaderCaseInsensitive(headers, 'X-Content-Type-Options', 'nosniff');
  return NextResponse.json(
    buildNullProtoErrorBody(message, ownCode),
    buildNullProtoResponseInit(status, headers)
  );
}

function markdownResponse(
  body: string,
  options: {
    isNegotiated: boolean;
    isCookieCustomized?: boolean;
    cacheControl?: string;
    omitQuotaRateLimitHeaders?: boolean;
    dataFreshness?: string;
    extraHeaders?: Record<string, string>;
  }
): NextResponse {
  const safeBody = sanitizeLoneSurrogates(body);
  const ownExtraHeaders =
    Object.hasOwn(options, 'extraHeaders') &&
    isPlainRecord(options.extraHeaders)
      ? (options.extraHeaders as Record<string, string>)
      : undefined;
  const ownIsCookieCustomized =
    Object.hasOwn(options, 'isCookieCustomized') &&
    options.isCookieCustomized === true;
  const ownCacheControl =
    Object.hasOwn(options, 'cacheControl') &&
    typeof options.cacheControl === 'string' &&
    options.cacheControl.length > 0
      ? options.cacheControl
      : undefined;
  const ownOmitQuotaRateLimitHeaders =
    Object.hasOwn(options, 'omitQuotaRateLimitHeaders') &&
    options.omitQuotaRateLimitHeaders === true;
  const ownDataFreshness =
    Object.hasOwn(options, 'dataFreshness') &&
    typeof options.dataFreshness === 'string' &&
    options.dataFreshness.length > 0
      ? options.dataFreshness
      : undefined;
  const headers = buildNullProtoHeaders(
    MARKDOWN_BASE_SUCCESS_HEADERS,
    ownExtraHeaders
  );
  if (ownDataFreshness) {
    setHeaderCaseInsensitive(headers, DATA_FRESHNESS_HEADER, ownDataFreshness);
  }
  if (ownOmitQuotaRateLimitHeaders) {
    deleteHeaderCaseInsensitive(headers, 'RateLimit-Limit');
    deleteHeaderCaseInsensitive(headers, 'RateLimit-Remaining');
    deleteHeaderCaseInsensitive(headers, 'RateLimit-Reset');
  }
  const tokenEstimate = Math.max(1, Math.ceil(safeBody.length / 4));
  setHeaderCaseInsensitive(
    headers,
    'X-Markdown-Tokens',
    String(normalizeZero(tokenEstimate))
  );
  if (options.isNegotiated && ownIsCookieCustomized) {
    setHeaderCaseInsensitive(headers, 'Cache-Control', 'private, no-store');
  } else if (ownCacheControl) {
    setHeaderCaseInsensitive(headers, 'Cache-Control', ownCacheControl);
  }
  if (!options.isNegotiated) {
    setHeaderCaseInsensitive(headers, 'X-Robots-Tag', 'noindex');
  }
  setHeaderCaseInsensitive(headers, 'X-Content-Type-Options', 'nosniff');
  return new NextResponse(safeBody, buildNullProtoResponseInit(200, headers));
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
  const headers = buildNullProtoHeaders(MARKDOWN_ERROR_HEADERS);
  setHeaderCaseInsensitive(
    headers,
    'Content-Type',
    'text/markdown; charset=utf-8'
  );
  setHeaderCaseInsensitive(
    headers,
    'Content-Signal',
    'ai-train=yes, search=yes, ai-input=yes'
  );
  setHeaderCaseInsensitive(headers, 'X-Content-Type-Options', 'nosniff');
  const tokenEstimate = Math.max(1, Math.ceil(safeBody.length / 4));
  setHeaderCaseInsensitive(
    headers,
    'X-Markdown-Tokens',
    String(normalizeZero(tokenEstimate))
  );
  return new NextResponse(safeBody, buildNullProtoResponseInit(404, headers));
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
  const response = new NextResponse(
    null,
    buildNullProtoResponseInit(
      204,
      buildNullProtoHeaders(MARKDOWN_OPTIONS_HEADERS)
    )
  );
  try {
    const existing = response.headers.get('X-Content-Type-Options');
    if (
      typeof existing !== 'string' ||
      existing.trim().toLowerCase() !== 'nosniff'
    ) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
  } catch {
    // Preserve 204 preflight response if header mutation fails.
  }
  return response;
}

function startMonotonicTimer(): () => number {
  try {
    if (typeof globalThis.performance?.now === 'function') {
      const start = globalThis.performance.now();
      if (typeof start === 'number' && Number.isFinite(start)) {
        return () => {
          try {
            const end = globalThis.performance.now();
            if (typeof end === 'number' && Number.isFinite(end)) {
              const delta = end - start;
              return delta > 0 ? normalizeZero(delta) : 0;
            }
          } catch {
            // Ignore clock read failure.
          }
          return 0;
        };
      }
    }
  } catch {
    // Fall through to Date.now fallback.
  }
  try {
    const start = Date.now();
    if (typeof start === 'number' && Number.isFinite(start)) {
      return () => {
        try {
          const end = Date.now();
          if (typeof end === 'number' && Number.isFinite(end)) {
            const delta = end - start;
            return delta > 0 ? normalizeZero(delta) : 0;
          }
        } catch {
          // Ignore clock read failure.
        }
        return 0;
      };
    }
  } catch {
    // Ignore clock read failure.
  }
  return () => 0;
}

function safeExtractRecordsFreshness(
  records: unknown,
  offersByMasterId?: unknown
): string {
  try {
    const freshness = extractRecordsFreshness(records, offersByMasterId);
    return typeof freshness === 'string' && freshness.length > 0
      ? freshness
      : DATA_FRESHNESS_UNKNOWN;
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

function safeResolveFreshnessFromFields(
  records: unknown,
  keys: readonly string[]
): string {
  try {
    const candidates: unknown[] = [];
    const items = safeIsArray(records)
      ? collectDenseArrayItems<unknown>(records, 200)
      : [records];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!isPlainRecord(item)) continue;
      for (let k = 0; k < keys.length; k += 1) {
        const key = keys[k];
        if (!key) continue;
        const val = readOwnProperty(item, key);
        if (typeof val === 'string') {
          appendItem(candidates, val);
        }
      }
    }
    return resolveNewestFreshnessIso(candidates);
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

function safeExtractComboCartFreshness(
  result: Record<string, unknown>
): string {
  try {
    const offerObservedByKey = readOwnProperty(
      result,
      'offerObservedAtByAllocationKey'
    );
    const data = readOwnProperty(result, 'data');
    if (isPlainRecord(offerObservedByKey) && isPlainRecord(data)) {
      const plans: unknown[] = [];
      for (const planKey of [
        'singleStoreBest',
        'multiStoreOptimal',
        'multiStoreBest',
      ] as const) {
        const plan = readOwnProperty(data, planKey);
        if (isPlainRecord(plan)) {
          appendItem(plans, plan);
        }
      }
      const alternatives = collectDenseArrayItems<unknown>(
        readOwnProperty(data, 'alternatives'),
        32
      );
      for (let i = 0; i < alternatives.length; i += 1) {
        const alt = alternatives[i];
        if (isPlainRecord(alt)) {
          appendItem(plans, alt);
        }
      }

      const selectedCandidates: unknown[] = [];
      for (let p = 0; p < plans.length; p += 1) {
        const plan = plans[p];
        if (!isPlainRecord(plan)) continue;
        const allocations = collectDenseArrayItems<unknown>(
          readOwnProperty(plan, 'allocations'),
          64
        );
        for (let a = 0; a < allocations.length; a += 1) {
          const alloc = allocations[a];
          if (!isPlainRecord(alloc)) continue;
          const rawItemSlug = readOwnProperty(alloc, 'itemSlug');
          const rawOfferId = readOwnProperty(alloc, 'offerId');
          if (
            typeof rawItemSlug !== 'string' ||
            typeof rawOfferId !== 'string'
          ) {
            continue;
          }
          const itemSlug = rawItemSlug.trim().toLowerCase();
          const offerId = rawOfferId.trim();
          if (
            !itemSlug ||
            !offerId ||
            isUnsafeKey(itemSlug) ||
            isUnsafeKey(offerId)
          ) {
            continue;
          }
          const ts = readOwnProperty(
            offerObservedByKey,
            `${itemSlug}::${offerId}`
          );
          if (typeof ts === 'string') {
            appendItem(selectedCandidates, ts);
          }
        }
      }

      const newestSelected = resolveNewestFreshnessIso(selectedCandidates);
      if (newestSelected !== DATA_FRESHNESS_UNKNOWN) {
        return newestSelected;
      }
    }

    const masterMap = readOwnProperty(result, 'masterUpdatedAtById');
    if (!isPlainRecord(masterMap)) return DATA_FRESHNESS_UNKNOWN;
    const masterValues: unknown[] = [];
    let keys: string[];
    try {
      keys = Object.keys(masterMap);
    } catch {
      return DATA_FRESHNESS_UNKNOWN;
    }
    for (let i = 0; i < keys.length && i < 256; i += 1) {
      const key = keys[i];
      if (key === undefined || UNSAFE_KEYS.has(key)) continue;
      const val = readOwnProperty(masterMap, key);
      if (typeof val === 'string') {
        appendItem(masterValues, val);
      }
    }
    return resolveNewestFreshnessIso(masterValues);
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

function safeFilterPlausibleCurrentOffers(
  offers: readonly MerchantOffer[]
): MerchantOffer[] {
  const currentNew: MerchantOffer[] = [];
  const limit = Math.min(offers.length, MAX_MARKDOWN_FRESHNESS_OFFERS);
  for (let i = 0; i < limit; i += 1) {
    const offer = offers[i];
    if (!isPlainRecord(offer)) continue;
    try {
      // Touch offer fields inside the guard because isOfferCurrent/isOfferNonNew
      // swallow getter throws instead of rejecting malformed offers.
      void offer.availability;
      void offer.observed_at;
      void offer.platform;
      void (offer as { title?: unknown }).title;
      void offer.price_current;
      if (isOfferCurrent(offer) && !isOfferNonNew(offer)) {
        appendItem(currentNew, offer);
      }
    } catch {
      // Skip malformed offers whose getters throw during freshness or condition checks.
    }
  }
  if (currentNew.length === 0) return [];
  try {
    return collectDenseArrayItems<MerchantOffer>(
      plausibleOffers(currentNew),
      MAX_MARKDOWN_FRESHNESS_OFFERS
    );
  } catch {
    return [];
  }
}

/**
 * GET /api/v1/rate/markdown?path=<negotiable-path>&locale=vi|en
 * Renders clean, bounded Markdown views of public Rate routes using cached
 * server loaders only (no outbound untrusted fetches).
 */
async function handleMarkdownGet(request: NextRequest | Request) {
  let comboRateLimitHeaders: Record<string, string> | undefined;
  try {
    const headers = safeRequestHeaders(request);
    const searchParamsResult = safeGetSearchParams(request);
    if (searchParamsResult.kind === 'invalid_url') {
      return markdownJsonErrorResponse(400, 'Invalid request query', {
        code: 'INVALID_QUERY',
      });
    }

    const searchParams = searchParamsResult.params;
    const rawPath = safeQueryParam(searchParams, 'path') ?? '';
    const rawLocale = safeQueryParam(searchParams, 'locale');
    const locale = normalizeRateLocale(
      rawLocale === null ? null : sanitizeLoneSurrogates(rawLocale)
    );

    const cleanPath = HAS_LONE_SURROGATE_RE.test(rawPath)
      ? null
      : normalizeDirectMarkdownApiPath(rawPath);
    if (!cleanPath) {
      return markdownJsonErrorResponse(
        400,
        'Invalid or non-negotiable path parameter'
      );
    }

    const isCookieCustomized =
      safeReadHeader(headers, MARKDOWN_COOKIE_LOCALE_HEADER) === '1';
    const rawNegotiatedProof = safeReadHeader(
      headers,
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

    if (!isNegotiated) {
      const clientRateLimitKey = extractClientRateLimitKey(headers);
      const rateLimitCheck =
        markdownDirectRateLimiter.check(clientRateLimitKey);
      if (!rateLimitCheck.allowed) {
        return markdownJsonErrorResponse(
          429,
          'Too many Markdown API requests. Please retry shortly.',
          {
            code: 'RATE_LIMIT_EXCEEDED',
            extraHeaders: {
              ...buildRateLimitHeaders(rateLimitCheck),
              'RateLimit-Policy': '120;w=60',
              'Retry-After': String(Math.max(1, rateLimitCheck.resetSeconds)),
              'Access-Control-Expose-Headers':
                'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
            },
          }
        );
      }
      if (
        cleanPath === '/combo-cart' &&
        safeHasQueryParam(searchParams, 'items')
      ) {
        const comboRateLimitCheck =
          markdownComboCartRateLimiter.check(clientRateLimitKey);
        comboRateLimitHeaders = buildNullProtoHeaders(
          buildRateLimitHeaders(comboRateLimitCheck),
          { 'RateLimit-Policy': '60;w=60' }
        );
        if (!comboRateLimitCheck.allowed) {
          return markdownJsonErrorResponse(
            429,
            'Too many combo-cart optimization requests. Please retry shortly.',
            {
              code: 'RATE_LIMIT_EXCEEDED',
              extraHeaders: {
                ...comboRateLimitHeaders,
                'Retry-After': String(
                  Math.max(1, comboRateLimitCheck.resetSeconds)
                ),
                'Access-Control-Expose-Headers':
                  'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
              },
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
        sanitizeRelationCategorySlug(safeQueryParam(searchParams, 'sector')) ||
        null;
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
          dataFreshness: safeExtractRecordsFreshness(groupedChains),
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
          dataFreshness: radar
            ? safeExtractRecordsFreshness(
                readOwnProperty(radar, 'genuineDeals')
              )
            : DATA_FRESHNESS_UNKNOWN,
          ...(radarDegraded ? { cacheControl: 'no-store' } : {}),
        }
      );
    }

    if (cleanPath === '/deals') {
      const rawCatPrimary = safeQueryParam(searchParams, 'cat');
      const rawCatParam =
        rawCatPrimary !== null && rawCatPrimary.length > 0
          ? rawCatPrimary
          : safeQueryParam(searchParams, 'category');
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

      const rawPlatformParam = safeQueryParam(searchParams, 'platform');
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
        safeQueryParam(searchParams, 'limit'),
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
        return markdownJsonErrorResponse(
          500,
          'Failed to load deal radar data.'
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
          dataFreshness: safeExtractRecordsFreshness(radar),
          ...(userRatingsDegraded || radarDegraded
            ? { cacheControl: 'no-store' }
            : {}),
        }
      );
    }

    if (cleanPath === '/combo-cart') {
      if (!safeHasQueryParam(searchParams, 'items')) {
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
        const val = safeQueryParam(searchParams, key);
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
        return markdownJsonErrorResponse(
          400,
          typeof rawErr === 'string'
            ? sanitizeLoneSurrogates(rawErr)
            : 'Invalid combo-cart query',
          {
            code: 'INVALID_QUERY',
            ...(comboRateLimitHeaders
              ? { extraHeaders: comboRateLimitHeaders }
              : {}),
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
        return markdownJsonErrorResponse(
          400,
          typeof rawErr === 'string'
            ? sanitizeLoneSurrogates(rawErr)
            : 'Failed to optimize combo cart',
          {
            code:
              typeof rawCode === 'string'
                ? sanitizeLoneSurrogates(rawCode)
                : 'INVALID_QUERY',
            ...(comboRateLimitHeaders
              ? { extraHeaders: comboRateLimitHeaders }
              : {}),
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
          dataFreshness: safeExtractComboCartFreshness(comboResult),
          cacheControl: isComboDegraded
            ? 'no-store'
            : 'public, s-maxage=60, stale-while-revalidate=300',
          ...(!isComboDegraded
            ? {
                omitQuotaRateLimitHeaders: true,
                extraHeaders: COMBO_CACHEABLE_RATE_LIMIT_POLICY_HEADERS,
              }
            : comboRateLimitHeaders
              ? { extraHeaders: comboRateLimitHeaders }
              : {}),
        }
      );
    }

    if (cleanPath === '/leaderboard') {
      const rawCat = sanitizeLoneSurrogates(
        safeQueryParam(searchParams, 'cat') ?? ''
      )
        .replace(CONTROL_CHARS_GLOBAL_RE, '')
        .trim()
        .toLowerCase()
        .slice(0, 64);
      const leaderboardCategory: CanonicalCategorySlug =
        isCanonicalCategorySlug(rawCat) ? rawCat : 'smartphones';
      const rawCriterion = safeQueryParam(searchParams, 'criterion');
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
      const topProducts: unknown[] = [];
      for (let i = 0; i < topRanked.length; i += 1) {
        const entry = topRanked[i];
        const product = readOwnProperty(entry, 'product');
        if (isPlainRecord(product)) {
          appendItem(topProducts, product);
        }
      }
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
          dataFreshness: safeExtractRecordsFreshness(topProducts),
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
          dataFreshness: safeExtractRecordsFreshness(businesses),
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
        return markdownJsonErrorResponse(
          503,
          'Business directory is temporarily unavailable',
          { code: 'SERVICE_UNAVAILABLE' }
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
      const businessListings = collectDenseArrayItems<unknown>(
        readOwnProperty(detail, 'listings')
      );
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
          dataFreshness: safeExtractRecordsFreshness([
            detail.business,
            ...businessListings,
          ]),
          ...(isDegraded ? { cacheControl: 'no-store' } : {}),
        }
      );
    }

    if (cleanPath === '/requests') {
      const rawSortParam = safeQueryParam(searchParams, 'sort');
      const cleanedSort =
        rawSortParam !== null &&
        rawSortParam.length <= 32 &&
        !HAS_LONE_SURROGATE_RE.test(rawSortParam) &&
        !HAS_CONTROL_CHAR_RE.test(rawSortParam)
          ? rawSortParam.trim().toLowerCase()
          : null;
      const sort = normalizeRequestSort(cleanedSort);

      const rawCategoryParam = safeQueryParam(searchParams, 'category');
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

      const requestsFreshnessRaw =
        !result.schemaReady || result.primaryReadFailed === true
          ? DATA_FRESHNESS_UNKNOWN
          : safeExtractRecordsFreshness(filteredRequests);
      const requestsFreshness =
        requestsFreshnessRaw !== DATA_FRESHNESS_UNKNOWN ||
        !result.schemaReady ||
        result.primaryReadFailed === true
          ? requestsFreshnessRaw
          : safeResolveFreshnessFromFields(filteredRequests, [
              'updated_at',
              'created_at',
            ]);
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
          dataFreshness: requestsFreshness,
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
      const reviewerDirectFreshness = safeExtractRecordsFreshness(profile);
      const reviewerFreshness =
        reviewerDirectFreshness !== DATA_FRESHNESS_UNKNOWN
          ? reviewerDirectFreshness
          : safeResolveFreshnessFromFields(
              [
                profile,
                ...collectDenseArrayItems<unknown>(
                  readOwnProperty(profile, 'recentReviews')
                ),
                ...collectDenseArrayItems<unknown>(
                  readOwnProperty(profile, 'recentExpertScores')
                ),
              ],
              [
                'updatedAt',
                'publishedAt',
                'createdAt',
                'updated_at',
                'published_at',
                'created_at',
              ]
            );
      return markdownResponse(
        renderReviewerProfileMarkdown({
          locale,
          observedAt,
          canonicalPath: canonicalReviewerPath,
          profile,
        }),
        {
          isNegotiated,
          isCookieCustomized,
          dataFreshness: reviewerFreshness,
        }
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
        {
          isNegotiated,
          isCookieCustomized,
          dataFreshness: safeExtractRecordsFreshness(merchants),
        }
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
      const merchantFreshnessRecords: unknown[] = [profile];
      for (let i = 0; i < denseListings.length; i += 1) {
        const listing = denseListings[i];
        if (isPlainRecord(listing)) {
          appendItem(merchantFreshnessRecords, listing);
          const mp = readOwnProperty(listing, 'master_product');
          if (isPlainRecord(mp)) {
            appendItem(merchantFreshnessRecords, mp);
          }
        }
      }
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
          dataFreshness: safeExtractRecordsFreshness(merchantFreshnessRecords),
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
          dataFreshness: safeExtractRecordsFreshness([prodA, prodB]),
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
          dataFreshness: safeExtractRecordsFreshness(products),
          ...(groupedProductsRes.degraded ? { cacheControl: 'no-store' } : {}),
        }
      );
    }

    if (segments.length === 2) {
      const [categorySeg, slugSeg] = segments as [
        CanonicalCategorySlug,
        string,
      ];
      const rawRequestedVariant = safeQueryParam(searchParams, 'v');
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

      const productFreshnessRecords: unknown[] = [product];
      if (isPlainRecord(placeDetail)) {
        appendItem(productFreshnessRecords, placeDetail);
      }
      const chainBranchRows = collectDenseArrayItems<unknown>(
        readOwnProperty(chainBranches, 'branches')
      );
      for (let i = 0; i < chainBranchRows.length; i += 1) {
        const branch = chainBranchRows[i];
        if (isPlainRecord(branch)) {
          appendItem(productFreshnessRecords, branch);
        }
      }
      const plausibleFreshOffers = isNonRetail
        ? []
        : safeFilterPlausibleCurrentOffers(offers);
      const freshOffersByMasterId =
        plausibleFreshOffers.length > 0 &&
        typeof product.id === 'string' &&
        product.id.length > 0
          ? new Map<string, MerchantOffer[]>([
              [product.id, plausibleFreshOffers],
            ])
          : undefined;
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
          dataFreshness: safeExtractRecordsFreshness(
            productFreshnessRecords,
            freshOffersByMasterId
          ),
          ...(placeEnrichmentFailed ||
          chainEnrichmentFailed ||
          enrichmentDegraded
            ? { cacheControl: 'no-store' }
            : {}),
        }
      );
    }

    return markdownJsonErrorResponse(
      400,
      'Invalid or non-negotiable path parameter'
    );
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      return markdownJsonErrorResponse(
        503,
        'Markdown view is temporarily unavailable',
        {
          code: 'SERVICE_UNAVAILABLE',
          ...(comboRateLimitHeaders
            ? { extraHeaders: comboRateLimitHeaders }
            : {}),
        }
      );
    }
    return markdownJsonErrorResponse(500, 'Failed to render Markdown view', {
      ...(comboRateLimitHeaders ? { extraHeaders: comboRateLimitHeaders } : {}),
    });
  }
}

export async function GET(request: NextRequest | Request) {
  const readElapsedMs = startMonotonicTimer();

  let userAgent: string | null = null;
  try {
    const rawUa = extractRequestUserAgent(request);
    userAgent = typeof rawUa === 'string' ? rawUa : null;
  } catch {
    userAgent = null;
  }

  let response: NextResponse;
  try {
    response = await handleMarkdownGet(request);
  } catch (error) {
    response = safeIsRateDataUnavailableError(error)
      ? markdownJsonErrorResponse(
          503,
          'Markdown view is temporarily unavailable',
          { code: 'SERVICE_UNAVAILABLE' }
        )
      : markdownJsonErrorResponse(500, 'Failed to render Markdown view');
  }

  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
  } catch {
    // Never let freshness header enforcement break a built response.
  }

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/markdown',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
