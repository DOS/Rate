import { NextRequest, NextResponse } from 'next/server';
import {
  isNonRetailCategoryOrEntity,
  productRatingScore5,
} from '@/lib/rate-domain';
import {
  filterExpertCriteriaScoresForOrigin,
  readExpertScoreOrigin,
} from '@/lib/expert-citations';
import {
  RateDataUnavailableError,
  type MasterProduct,
  type MerchantOffer,
} from '@/lib/rate-api';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  getCachedCompareMasterProducts,
  getCachedMasterProductBySlug,
  getMasterProductCategorySlug,
  getMasterProductHref,
  getMasterProductOffersBatch,
} from '@/server/rate';
import { computeProductRadarSignal } from '@/server/rate/deals';
import { EMPTY_RADAR_SIGNAL, radarExportFields } from '@/lib/deal-radar';
import { isOfferCurrent } from '@/lib/product-market-stats';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import {
  SALE_STATES,
  listingCountForSaleState,
  saleStateOfMaster,
  type SaleState,
} from '@/lib/sale-state';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseCompareSlugsParam,
  splitComparePinToken,
} from '@/server/rate/api-handler';
import {
  compareTarget,
  lookupSlugAnyCase,
  type CompareResolution,
} from '@/lib/item-compare';
import { resolveCompareSlugs } from '@/server/rate/item-compare';
import { whenItemModelResult } from '@/server/rate/item-directory';
import {
  getCachedCatalogSlugResolution,
  getCachedItemVariants,
} from '@/server/rate/item-route';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  startMonotonicTimer,
} from '@/server/rate/agent-telemetry';
import { parseApiDisplayLocale, withApiDisplayName } from '../display-name';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  hasUnsafeOwnKey,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

const ITEM_RESOLVER_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const MAX_QUERY_PARAMS = 64;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_HEADER_VALUE_LENGTH = 512;
const MAX_CANONICAL_HREF_LENGTH = 512;
const VALID_SALE_STATE_SET: ReadonlySet<string> = new Set<string>(SALE_STATES);
const MAP_SIZE_GETTER = Object.getOwnPropertyDescriptor(
  Map.prototype,
  'size'
)?.get;

const PUBLIC_COMPARE_CACHE_CONTROL =
  'public, s-maxage=60, stale-while-revalidate=300';

function normalizeFiniteOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeZero(value);
}

function sanitizeHeaderValue(value: string): string {
  const cleaned = sanitizeLoneSurrogates(value)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (
    cleaned.length === 0 ||
    cleaned.length > MAX_HEADER_VALUE_LENGTH ||
    !PRINTABLE_ASCII_HEADER_VALUE_RE.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

function safeHasOwnToJson(value: object): boolean {
  try {
    return Object.hasOwn(value, 'toJSON');
  } catch {
    return true;
  }
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && !hasUnsafeOwnKey(value, UNSAFE_KEYS);
}

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (isUnsafeKey(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnRecordKeys(obj: Record<string, unknown>): string[] {
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'string' && !isUnsafeKey(key)) {
      appendItem(out, key);
    }
  }
  return out;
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

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number.parseInt(key, 10);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function isValidArrayEnvelope(value: unknown): value is readonly unknown[] {
  if (!safeIsArray(value)) return false;
  try {
    if (
      Object.getPrototypeOf(value) !== Array.prototype ||
      hasUnsafeOwnKey(value, UNSAFE_KEYS)
    ) {
      return false;
    }
    const len = value.length;
    if (
      typeof len !== 'number' ||
      Object.is(len, -0) ||
      !Number.isSafeInteger(len) ||
      len < 0 ||
      len > 0xffffffff
    ) {
      return false;
    }
    Object.getOwnPropertyNames(value);
    return true;
  } catch {
    return false;
  }
}

function isValidMapEnvelope(value: unknown): value is Map<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  try {
    if (!(value instanceof Map) || hasUnsafeOwnKey(value, UNSAFE_KEYS)) {
      return false;
    }
    if (typeof MAP_SIZE_GETTER !== 'function') {
      return false;
    }
    const size = MAP_SIZE_GETTER.call(value);
    if (
      typeof size !== 'number' ||
      Object.is(size, -0) ||
      !Number.isSafeInteger(size) ||
      size < 0
    ) {
      return false;
    }
    return (
      typeof value.get === 'function' && typeof value.values === 'function'
    );
  } catch {
    return false;
  }
}

function forEachDenseOwnItem(
  value: unknown,
  visitor: (item: unknown, index: number) => void
): void {
  if (!safeIsArray(value)) return;
  const len = safeArrayLength(value);
  if (len === 0) return;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(value);
  } catch {
    return;
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const k = ownKeys[i];
    if (typeof k === 'string' && isArrayIndexKey(k, len)) {
      appendItem(indices, Number.parseInt(k, 10));
    }
  }
  indices.sort((a, b) => a - b);
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      entry = value[idx];
    } catch {
      continue;
    }
    visitor(entry, idx);
  }
}

function readValidatedProductsEnvelope(raw: unknown): MasterProduct[] {
  if (!isValidArrayEnvelope(raw)) {
    throw new Error('Malformed compare products envelope');
  }
  const len = safeArrayLength(raw);
  if (len === 0) return [];
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(raw);
  } catch {
    throw new Error('Malformed compare products envelope');
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const k = ownKeys[i];
    if (typeof k === 'string' && isArrayIndexKey(k, len)) {
      appendItem(indices, Number.parseInt(k, 10));
    }
  }
  indices.sort((a, b) => a - b);
  const products: MasterProduct[] = [];
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      entry = raw[idx];
    } catch {
      throw new Error('Malformed compare product entry');
    }
    if (!isStrictPlainRecord(entry) || safeHasOwnToJson(entry)) {
      throw new Error('Malformed compare product entry');
    }
    appendItem(products, entry as unknown as MasterProduct);
  }
  return products;
}

function sanitizeSearchParams(
  rawParams: URLSearchParams | null | undefined
): URLSearchParams {
  const clean = new URLSearchParams();
  if (!rawParams || typeof rawParams.entries !== 'function') {
    return clean;
  }
  try {
    let count = 0;
    for (const [rawKey, rawVal] of rawParams.entries()) {
      if (count >= MAX_QUERY_PARAMS) break;
      count += 1;
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
      const key = sanitizeLoneSurrogates(rawKey);
      if (!key || isUnsafeKey(key)) continue;
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return clean;
  }
  return clean;
}

function safeGetSearchParams(request: NextRequest): URLSearchParams {
  try {
    const nextUrl = request.nextUrl;
    if (nextUrl && nextUrl.searchParams) {
      return sanitizeSearchParams(nextUrl.searchParams);
    }
  } catch {
    // Fallback to request.url below.
  }
  try {
    if (typeof request.url === 'string' && request.url.length > 0) {
      return sanitizeSearchParams(new URL(request.url).searchParams);
    }
  } catch {
    // Return empty params on malformed URL or revoked Proxy.
  }
  return new URLSearchParams();
}

function safeGetParam(sp: URLSearchParams, key: string): string | null {
  if (isUnsafeKey(key)) return null;
  try {
    const val = sp.get(key);
    return typeof val === 'string' ? sanitizeLoneSurrogates(val) : null;
  } catch {
    return null;
  }
}

function safeParseDisplayLocale(
  request: NextRequest,
  sp: URLSearchParams
): SupportedRateLocale {
  const fromSp = safeGetParam(sp, 'locale');
  if (fromSp !== null) {
    return normalizeRateLocale(fromSp);
  }
  try {
    return parseApiDisplayLocale(request);
  } catch {
    return 'vi';
  }
}

function setHeaderDeduplicated(
  headers: Record<string, string>,
  existingByLower: Map<string, string>,
  key: string,
  value: string
): void {
  const lower = key.toLowerCase();
  const prevKey = existingByLower.get(lower);
  if (prevKey && prevKey !== key) {
    delete headers[prevKey];
  }
  setOwnProperty(headers, key, value);
  existingByLower.set(lower, key);
}

function buildCorsHeaders(
  extra?: Record<string, string>
): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
  const existingByLower = new Map<string, string>();
  const copySource = (source: unknown) => {
    if (!isPlainRecord(source)) return;
    const keys = safeOwnRecordKeys(source);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (
        key === undefined ||
        key.length === 0 ||
        key.length > MAX_HEADER_NAME_LENGTH ||
        !HTTP_HEADER_NAME_RE.test(key)
      ) {
        continue;
      }
      const val = safeGetOwn(source, key);
      if (typeof val !== 'string') continue;
      const cleanVal = sanitizeHeaderValue(val);
      if (cleanVal.length > 0) {
        setHeaderDeduplicated(headers, existingByLower, key, cleanVal);
      }
    }
  };
  copySource(PUBLIC_API_CORS_HEADERS);
  copySource(extra);
  setHeaderDeduplicated(
    headers,
    existingByLower,
    'X-Content-Type-Options',
    'nosniff'
  );
  return headers;
}

function buildFallbackErrorHeaders(): Record<string, string> {
  return buildCorsHeaders({
    'Cache-Control': 'no-store',
    [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
  });
}

function isResponseLike(value: unknown): value is NextResponse {
  if (!value || typeof value !== 'object') return false;
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
}

function safeJsonApiError(
  status: number,
  fallbackMessage: string,
  err?: unknown,
  code?: string
): NextResponse {
  const errorHeaders = buildCorsHeaders({ 'Cache-Control': 'no-store' });
  const resolvedCode =
    typeof code === 'string' && code.trim() !== ''
      ? code.trim()
      : status === 400
        ? 'INVALID_QUERY'
        : status === 503
          ? 'SERVICE_UNAVAILABLE'
          : status >= 500
            ? 'INTERNAL_ERROR'
            : undefined;
  try {
    const res = jsonApiError(
      status,
      fallbackMessage,
      err,
      errorHeaders,
      resolvedCode
    );
    if (isResponseLike(res)) {
      const resStatus = res.status;
      if (resStatus === status) {
        return res;
      }
    }
  } catch {
    // Fall back to direct NextResponse below if jsonApiError throws.
  }
  const fallbackBody: { ok: false; error: string; code?: string } = {
    ok: false,
    error: fallbackMessage,
    ...(resolvedCode ? { code: resolvedCode } : {}),
  };
  return NextResponse.json(fallbackBody, {
    status,
    headers: buildFallbackErrorHeaders(),
  });
}

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
  }
}

function copySafeOwnProperties(
  target: Record<string, unknown>,
  source: unknown
): void {
  if (!isPlainRecord(source)) return;
  const keys = safeOwnRecordKeys(source);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || isUnsafeKey(cleanKey) || cleanKey === 'toJSON') {
      continue;
    }
    const val = safeGetOwn(source, key);
    setOwnProperty(target, cleanKey, val);
  }
}

function safeDenseStrings(raw: unknown): string[] {
  const out: string[] = [];
  forEachDenseOwnItem(raw, (item) => {
    if (typeof item === 'string') {
      const cleaned = sanitizeLoneSurrogates(item);
      if (cleaned.length > 0) {
        appendItem(out, cleaned);
      }
    }
  });
  return out;
}

function safeDensePlainOffers(rawOffers: unknown): MerchantOffer[] {
  const out: MerchantOffer[] = [];
  forEachDenseOwnItem(rawOffers, (item) => {
    if (isPlainRecord(item)) {
      appendItem(out, item as unknown as MerchantOffer);
    }
  });
  return out;
}

function readValidatedOffersForMaster(
  offersByMasterId: Map<string, unknown>,
  masterId: string
): MerchantOffer[] {
  if (!masterId) return [];
  const rawOffers = offersByMasterId.get(masterId);
  if (rawOffers === undefined) return [];
  if (!isValidArrayEnvelope(rawOffers)) {
    throw new Error('Malformed master product offers entry');
  }
  return safeDensePlainOffers(rawOffers);
}

function safeCountCurrentOffers(offers: readonly MerchantOffer[]): number {
  let count = 0;
  for (let i = 0; i < offers.length; i += 1) {
    const offer = offers[i];
    if (!offer) continue;
    try {
      if (isOfferCurrent(offer)) {
        count += 1;
      }
    } catch {
      // Ignore malformed offer records.
    }
  }
  return count;
}

function readValidatedCategorySlug(product: MasterProduct): string | null {
  const slug = getMasterProductCategorySlug(product);
  if (slug === null) return null;
  if (typeof slug !== 'string') {
    throw new Error('Invalid master product category slug');
  }
  const clean = sanitizeLoneSurrogates(slug).trim();
  return clean.length > 0 ? clean : null;
}

function readValidatedCanonicalHref(product: MasterProduct): string {
  const rawHref = getMasterProductHref(product);
  if (
    typeof rawHref !== 'string' ||
    rawHref.length === 0 ||
    rawHref.length > MAX_CANONICAL_HREF_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawHref) ||
    HAS_LONE_SURROGATE_RE.test(rawHref) ||
    !rawHref.startsWith('/') ||
    rawHref.startsWith('//')
  ) {
    throw new Error('Invalid master product canonical href');
  }
  return rawHref;
}

function readValidatedScopedProduct(
  lockedCategory: string | null,
  product: MasterProduct
): Record<string, unknown> {
  const scoped = applyCategorySpecTemplate(lockedCategory, product);
  if (!isStrictPlainRecord(scoped) || safeHasOwnToJson(scoped)) {
    throw new Error('Invalid scoped compare product envelope');
  }
  return scoped;
}

function readValidatedRadarSignal(
  product: MasterProduct,
  offers: MerchantOffer[],
  isNonRetail: boolean
): Parameters<typeof radarExportFields>[0] {
  const signal = isNonRetail
    ? EMPTY_RADAR_SIGNAL
    : computeProductRadarSignal(product, offers);
  if (!isStrictPlainRecord(signal) || safeHasOwnToJson(signal)) {
    throw new Error('Invalid product radar signal envelope');
  }
  return signal as Parameters<typeof radarExportFields>[0];
}

function assertValidatedRadarExport(
  exported: unknown
): asserts exported is Record<string, unknown> {
  if (!isStrictPlainRecord(exported) || safeHasOwnToJson(exported)) {
    throw new Error('Invalid product radar export envelope');
  }
}

function readValidatedSaleState(
  product: MasterProduct,
  offers: readonly MerchantOffer[]
): SaleState {
  const listingCount = listingCountForSaleState(
    offers.length,
    safeCountCurrentOffers(offers)
  );
  const state = saleStateOfMaster(product, listingCount);
  if (typeof state !== 'string' || !VALID_SALE_STATE_SET.has(state)) {
    throw new Error('Invalid product sale state');
  }
  return state as SaleState;
}

function readValidatedDisplayNameProduct(
  itemRecord: Record<string, unknown>,
  locale: SupportedRateLocale,
  categorySlug: string | null
): Record<string, unknown> {
  const decorated = withApiDisplayName(
    itemRecord as unknown as Parameters<typeof withApiDisplayName>[0],
    locale,
    { categorySlug }
  );
  if (!isStrictPlainRecord(decorated) || safeHasOwnToJson(decorated)) {
    throw new Error('Invalid display name product envelope');
  }
  const displayName = safeGetOwn(decorated, 'display_name');
  if (
    typeof displayName !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(displayName)
  ) {
    throw new Error('Invalid product display_name field');
  }
  return decorated;
}

function safeExtractRecordsFreshness(
  products: readonly MasterProduct[],
  offersByMasterId: ReadonlyMap<string, unknown>
): string {
  try {
    const raw = extractRecordsFreshness(products, offersByMasterId);
    if (typeof raw === 'string') {
      const clean = sanitizeHeaderValue(raw);
      if (clean.length > 0) return clean;
    }
  } catch {
    // Freshness extraction failures must not break valid compare responses.
  }
  return DATA_FRESHNESS_UNKNOWN;
}

async function lookupMissingSlugExists(variantSlug: string): Promise<boolean> {
  const product = await getCachedMasterProductBySlug(variantSlug);
  if (product === null) return false;
  if (!isStrictPlainRecord(product) || safeHasOwnToJson(product)) {
    throw new Error('Malformed master product lookup envelope');
  }
  return true;
}

type ResolvedCompareEntry = {
  requested: string;
  variantSlug: string | null;
  deduplicated: boolean;
};

function makePassthroughEntries(
  tokens: readonly string[]
): ResolvedCompareEntry[] {
  const out: ResolvedCompareEntry[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const requested = tokens[i];
    if (typeof requested !== 'string') continue;
    appendItem(out, {
      requested,
      variantSlug: requested,
      deduplicated: false,
    });
  }
  return out;
}

async function resolveCompareEntries(
  requestedTokens: readonly string[]
): Promise<ResolvedCompareEntry[]> {
  const denseTokens = safeDenseStrings(requestedTokens);
  const probe = await resolveCompareSlugs([]);
  if (probe === null) {
    return makePassthroughEntries(denseTokens);
  }
  if (!isValidArrayEnvelope(probe)) {
    throw new Error('Malformed compare slug probe envelope');
  }

  const itemResult = await whenItemModelResult(
    'compare route tokens',
    async () => {
      const tasks: Array<
        Promise<{
          requested: string;
          target: ReturnType<typeof compareTarget>;
        }>
      > = [];
      for (let i = 0; i < denseTokens.length; i += 1) {
        const requested = denseTokens[i];
        if (requested === undefined) continue;
        appendItem(
          tasks,
          (async () => {
            const typed = splitComparePinToken(requested, true);
            const lower = splitComparePinToken(requested, false);
            if (!ITEM_RESOLVER_SLUG_REGEX.test(typed.slug)) {
              return typed.variantKey === null
                ? {
                    requested,
                    target: {
                      variantSlug: lower.slug,
                      itemId: null,
                      itemSlug: null,
                    },
                  }
                : { requested, target: null };
            }
            const found = await lookupSlugAnyCase(
              typed.slug,
              getCachedCatalogSlugResolution
            );
            const catalogRes =
              found && isPlainRecord(found)
                ? (safeGetOwn(
                    found as unknown as Record<string, unknown>,
                    'found'
                  ) as typeof found.found)
                : null;
            let cmpRes: CompareResolution = { kind: 'unlinked' };
            if (catalogRes && isPlainRecord(catalogRes)) {
              const catalogRecord = catalogRes as unknown as Record<
                string,
                unknown
              >;
              const kind = safeGetOwn(catalogRecord, 'kind');
              const item = safeGetOwn(catalogRecord, 'item');
              if (kind === 'item' && isPlainRecord(item)) {
                const rateItem = item as unknown as Parameters<
                  typeof getCachedItemVariants
                >[0];
                const variants = await getCachedItemVariants(rateItem);
                if (!isValidArrayEnvelope(variants)) {
                  throw new Error('Malformed item variants envelope');
                }
                cmpRes = {
                  kind: 'item',
                  item: rateItem,
                  variants: variants as Awaited<
                    ReturnType<typeof getCachedItemVariants>
                  >,
                };
              } else if (kind === 'variant' && isPlainRecord(item)) {
                const variant = safeGetOwn(catalogRecord, 'variant');
                const retired = safeGetOwn(catalogRecord, 'retired');
                if (isPlainRecord(variant)) {
                  const rateItem = item as unknown as Parameters<
                    typeof getCachedItemVariants
                  >[0];
                  const variants = await getCachedItemVariants(rateItem);
                  if (!isValidArrayEnvelope(variants)) {
                    throw new Error('Malformed item variants envelope');
                  }
                  cmpRes = {
                    kind: 'variant',
                    item: rateItem,
                    variant: variant as unknown as Extract<
                      CompareResolution,
                      { kind: 'variant' }
                    >['variant'],
                    variants: variants as Awaited<
                      ReturnType<typeof getCachedItemVariants>
                    >,
                    retired: Boolean(retired),
                  };
                }
              }
            }
            return {
              requested,
              target: compareTarget(cmpRes, lower),
            };
          })()
        );
      }
      const rawTargets = await Promise.all(tasks);

      const seenItems = new Set<string>();
      const seenVariantSlugs = new Set<string>();
      const out: ResolvedCompareEntry[] = [];
      for (let i = 0; i < rawTargets.length; i += 1) {
        const row = rawTargets[i];
        if (!row) continue;
        const { requested, target } = row;
        if (!target || !isPlainRecord(target)) {
          appendItem(out, {
            requested,
            variantSlug: null,
            deduplicated: false,
          });
          continue;
        }
        const rawVariantSlug = safeGetOwn(
          target as unknown as Record<string, unknown>,
          'variantSlug'
        );
        if (typeof rawVariantSlug !== 'string' || rawVariantSlug.length === 0) {
          appendItem(out, {
            requested,
            variantSlug: null,
            deduplicated: false,
          });
          continue;
        }
        const variantSlug = sanitizeLoneSurrogates(rawVariantSlug);
        const rawItemId = safeGetOwn(
          target as unknown as Record<string, unknown>,
          'itemId'
        );
        const itemId = typeof rawItemId === 'string' ? rawItemId : null;
        const lowerVariantSlug = variantSlug.toLowerCase();
        if (
          seenVariantSlugs.has(lowerVariantSlug) ||
          (itemId !== null && seenItems.has(itemId))
        ) {
          appendItem(out, {
            requested,
            variantSlug,
            deduplicated: true,
          });
          continue;
        }
        seenVariantSlugs.add(lowerVariantSlug);
        if (itemId !== null) seenItems.add(itemId);
        appendItem(out, {
          requested,
          variantSlug,
          deduplicated: false,
        });
      }
      return out;
    }
  );

  if (!isStrictPlainRecord(itemResult)) {
    throw new Error('Malformed item model resolution envelope');
  }
  if (safeGetOwn(itemResult, 'degraded') === true) {
    throw new RateDataUnavailableError('compare route tokens', {
      message: 'Item compare resolution temporarily unavailable',
    });
  }
  if (safeGetOwn(itemResult, 'itemModelActive') === false) {
    return makePassthroughEntries(denseTokens);
  }
  const resolved = safeGetOwn(itemResult, 'value');
  if (!isValidArrayEnvelope(resolved)) {
    throw new Error('Malformed compare resolution entries');
  }
  const out: ResolvedCompareEntry[] = [];
  forEachDenseOwnItem(resolved, (entry) => {
    if (isPlainRecord(entry)) {
      appendItem(out, entry as unknown as ResolvedCompareEntry);
    }
  });
  return out;
}

export async function OPTIONS() {
  try {
    return new NextResponse(null, {
      status: 204,
      headers: buildCorsHeaders({
        [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
      }),
    });
  } catch {
    return safeJsonApiError(
      500,
      'Failed to handle compare preflight',
      undefined,
      'INTERNAL_ERROR'
    );
  }
}

/**
 * GET /api/v1/rate/compare?slugs=slug1,slug2
 * Returns side-by-side 10-Field-Groups comparison data for 2 to 4 Master Products
 * strictly locked to the same canonical category (Same-Category Comparison Lock).
 */
async function handleCompareGet(request: NextRequest): Promise<NextResponse> {
  try {
    const sp = safeGetSearchParams(request);
    const locale = safeParseDisplayLocale(request, sp);
    const rawParsedSlugs = parseCompareSlugsParam(safeGetParam(sp, 'slugs'), 4);
    if (!isValidArrayEnvelope(rawParsedSlugs)) {
      throw new Error('Malformed parsed compare slugs');
    }
    const slugs = safeDenseStrings(rawParsedSlugs);

    if (slugs.length === 0) {
      return safeJsonApiError(
        400,
        'Missing or invalid ?slugs= parameter (provide 1 to 4 comma-separated master product slugs)',
        undefined,
        'INVALID_QUERY'
      );
    }

    const resolvedEntries = await resolveCompareEntries(slugs);
    const comparedSlugs: string[] = [];
    for (let i = 0; i < resolvedEntries.length; i += 1) {
      const entry = resolvedEntries[i];
      if (!entry) continue;
      if (!entry.deduplicated && entry.variantSlug !== null) {
        appendItem(comparedSlugs, entry.variantSlug);
      }
    }

    const products: MasterProduct[] =
      comparedSlugs.length > 0
        ? readValidatedProductsEnvelope(
            await getCachedCompareMasterProducts(comparedSlugs.join(','))
          )
        : [];

    // Slugs are looked up lowercased, so `IPhone-16` came back as `iphone-16`.
    const returnedSlugSet = new Set<string>();
    for (let i = 0; i < products.length; i += 1) {
      const p = products[i];
      if (!p) continue;
      const slugVal = safeGetOwn(
        p as unknown as Record<string, unknown>,
        'slug'
      );
      if (typeof slugVal === 'string' && slugVal.length > 0) {
        returnedSlugSet.add(slugVal.toLowerCase());
      }
    }
    const lockedCategory = products[0]
      ? readValidatedCategorySlug(products[0])
      : null;

    // A requested slug that did not come back is either a published product
    // of another category, dropped by the lock, or no published product at
    // all (DOS/Rate#1364). Report the caller's original token in the exclusions.
    const missingEntries: ResolvedCompareEntry[] = [];
    for (let i = 0; i < resolvedEntries.length; i += 1) {
      const entry = resolvedEntries[i];
      if (!entry) continue;
      if (
        !entry.deduplicated &&
        (entry.variantSlug === null ||
          !returnedSlugSet.has(entry.variantSlug.toLowerCase()))
      ) {
        appendItem(missingEntries, entry);
      }
    }

    const retailMasterIds: string[] = [];
    for (let i = 0; i < products.length; i += 1) {
      const p = products[i];
      if (!p) continue;
      const rawEntityType = safeGetOwn(
        p as unknown as Record<string, unknown>,
        'entity_type'
      );
      if (
        !isNonRetailCategoryOrEntity(
          readValidatedCategorySlug(p),
          typeof rawEntityType === 'string' ? rawEntityType : undefined
        )
      ) {
        const rawId = safeGetOwn(p as unknown as Record<string, unknown>, 'id');
        if (typeof rawId === 'string' && rawId.length > 0) {
          appendItem(retailMasterIds, rawId);
        }
      }
    }

    const missingTasks: Array<Promise<boolean>> = [];
    for (let i = 0; i < missingEntries.length; i += 1) {
      const entry = missingEntries[i];
      if (!entry) continue;
      appendItem(
        missingTasks,
        entry.variantSlug === null
          ? Promise.resolve(false)
          : lookupMissingSlugExists(entry.variantSlug)
      );
    }

    const [rawOffersByMasterId, missingFound] = await Promise.all([
      retailMasterIds.length > 0
        ? getMasterProductOffersBatch(retailMasterIds)
        : Promise.resolve(new Map<string, MerchantOffer[]>()),
      Promise.all(missingTasks),
    ]);

    if (!isValidMapEnvelope(rawOffersByMasterId)) {
      throw new Error('Malformed master product offers map envelope');
    }
    const offersByMasterId = rawOffersByMasterId;

    const excludedCrossCategorySlugs: string[] = [];
    const notFoundSlugs: string[] = [];
    for (let i = 0; i < missingEntries.length; i += 1) {
      const entry = missingEntries[i];
      if (!entry) continue;
      if (missingFound[i]) {
        appendItem(excludedCrossCategorySlugs, entry.requested);
      } else {
        appendItem(notFoundSlugs, entry.requested);
      }
    }

    const data: unknown[] = [];
    for (let i = 0; i < products.length; i += 1) {
      const p = products[i];
      if (!p) continue;
      const categorySlug = readValidatedCategorySlug(p);
      const rawEntityType = safeGetOwn(
        p as unknown as Record<string, unknown>,
        'entity_type'
      );
      const isNonRetail = isNonRetailCategoryOrEntity(
        categorySlug,
        typeof rawEntityType === 'string' ? rawEntityType : undefined
      );
      const rawId = safeGetOwn(p as unknown as Record<string, unknown>, 'id');
      const id = typeof rawId === 'string' ? rawId : '';
      const offers = isNonRetail
        ? []
        : readValidatedOffersForMaster(offersByMasterId, id);
      const radarSignal = readValidatedRadarSignal(p, offers, isNonRetail);

      const itemRecord = Object.create(null) as Record<string, unknown>;
      // The category's spec view, as /compare shows it (DOS/Rate#1166).
      copySafeOwnProperties(
        itemRecord,
        readValidatedScopedProduct(lockedCategory, p)
      );
      setOwnProperty(
        itemRecord,
        'canonical_href',
        readValidatedCanonicalHref(p)
      );
      setOwnProperty(
        itemRecord,
        'rating_score_5',
        normalizeFiniteOrNull(productRatingScore5(p))
      );
      const resolvedOrigin = readExpertScoreOrigin(p);
      if (resolvedOrigin !== null && typeof resolvedOrigin !== 'string') {
        throw new Error('Invalid expert score origin');
      }
      setOwnProperty(itemRecord, 'expert_score_origin', resolvedOrigin);
      if (resolvedOrigin === 'automated_benchmark') {
        const rawExpertCriteria = safeGetOwn(
          itemRecord,
          'expert_criteria_scores'
        );
        if (rawExpertCriteria !== undefined && rawExpertCriteria !== null) {
          setOwnProperty(
            itemRecord,
            'expert_criteria_scores',
            filterExpertCriteriaScoresForOrigin(
              rawExpertCriteria,
              categorySlug,
              resolvedOrigin
            )
          );
        }
      }
      const radarExportEnvelope = {
        deal_radar: radarExportFields(radarSignal),
      };
      assertValidatedRadarExport(radarExportEnvelope.deal_radar);
      copySafeOwnProperties(itemRecord, radarExportEnvelope);
      setOwnProperty(
        itemRecord,
        'sale_state',
        readValidatedSaleState(p, offers)
      );
      appendItem(
        data,
        readValidatedDisplayNameProduct(itemRecord, locale, categorySlug)
      );
    }

    const body = Object.create(null) as Record<string, unknown>;
    setOwnProperty(body, 'ok', true);
    setOwnProperty(body, 'count', data.length);
    setOwnProperty(body, 'locked_category', lockedCategory);
    setOwnProperty(body, 'requested_slugs', slugs);
    setOwnProperty(
      body,
      'excluded_cross_category_slugs',
      excludedCrossCategorySlugs
    );
    setOwnProperty(body, 'not_found_slugs', notFoundSlugs);
    setOwnProperty(body, 'data', data);

    return NextResponse.json(body, {
      status: 200,
      headers: buildCorsHeaders({
        'Cache-Control': PUBLIC_COMPARE_CACHE_CONTROL,
        [DATA_FRESHNESS_HEADER]: safeExtractRecordsFreshness(
          products,
          offersByMasterId
        ),
      }),
    });
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      return safeJsonApiError(
        503,
        'Product comparison is temporarily unavailable',
        undefined,
        'SERVICE_UNAVAILABLE'
      );
    }
    return safeJsonApiError(
      500,
      'Failed to compare products',
      undefined,
      'INTERNAL_ERROR'
    );
  }
}

function safeApplyResponseHeaders(response: NextResponse): NextResponse {
  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
    const existingNosniff = response.headers.get('x-content-type-options');
    if (
      typeof existingNosniff !== 'string' ||
      existingNosniff.trim().toLowerCase() !== 'nosniff'
    ) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
    const exposeHeaders = response.headers.get('Access-Control-Expose-Headers');
    if (exposeHeaders && !exposeHeaders.includes(DATA_FRESHNESS_HEADER)) {
      response.headers.set(
        'Access-Control-Expose-Headers',
        `${exposeHeaders}, ${DATA_FRESHNESS_HEADER}`
      );
    }
    return response;
  } catch {
    // Fall back to cloning with canonical headers if response.headers is immutable or throws.
  }

  try {
    const status =
      typeof response.status === 'number' &&
      Number.isSafeInteger(response.status) &&
      response.status >= 200 &&
      response.status <= 599
        ? response.status
        : 500;
    const copied = Object.create(null) as Record<string, string>;
    try {
      for (const [key, val] of response.headers.entries()) {
        if (
          typeof key === 'string' &&
          typeof val === 'string' &&
          key.length > 0 &&
          key.length <= MAX_HEADER_NAME_LENGTH &&
          !isUnsafeKey(key) &&
          HTTP_HEADER_NAME_RE.test(key)
        ) {
          const cleanVal = sanitizeHeaderValue(val);
          if (cleanVal.length > 0) {
            setOwnProperty(copied, key, cleanVal);
          }
        }
      }
    } catch {
      // Ignore unreadable source headers and fall back to canonical defaults.
    }
    const hasFreshness = Object.keys(copied).some(
      (k) => k.toLowerCase() === DATA_FRESHNESS_HEADER.toLowerCase()
    );
    if (!hasFreshness) {
      setOwnProperty(copied, DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
    if (status >= 400) {
      setOwnProperty(copied, 'Cache-Control', 'no-store');
    }
    return new NextResponse(response.body, {
      status,
      headers: buildCorsHeaders(copied),
    });
  } catch {
    return response;
  }
}

export async function GET(request: NextRequest) {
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
    response = await handleCompareGet(request);
  } catch (error) {
    response = safeIsRateDataUnavailableError(error)
      ? safeJsonApiError(
          503,
          'Product comparison is temporarily unavailable',
          undefined,
          'SERVICE_UNAVAILABLE'
        )
      : safeJsonApiError(
          500,
          'Failed to compare products',
          undefined,
          'INTERNAL_ERROR'
        );
  }

  response = safeApplyResponseHeaders(response);

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/compare',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never break or reject the HTTP response.
  }

  return response;
}
