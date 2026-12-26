import 'server-only';
import {
  implausiblyLowOfferIds,
  plausibleOffers,
} from '@repo/shared-data/rules';
import {
  ItemModelUnavailableError,
  MAX_VALID_VND_PRICE,
  RateDataUnavailableError,
  normalizeOfferOriginalPrice,
  type MasterProduct,
  type MerchantOffer,
  type MerchantProfileDetail,
} from '@/lib/rate-api';
import {
  parseMillimeterScopePin,
  scopeOffersByMillimeterPin,
  slugCarriesMillimeterSize,
  type MillimeterScopePin,
} from '@/lib/alphanumeric-search';
import {
  parseMcpSpecScopePin,
  scopeOffersByMcpSpecPin,
  shouldPreferDirectBaseVariantForSpecPin,
  slugMatchesStorageFallbackForSpecPin,
  slugSatisfiesMcpSpecPin,
  type McpSpecScopePin,
} from './mcp-search-scoring';
import {
  DATA_FRESHNESS_UNKNOWN,
  resolveNewestFreshnessIso,
} from '@/server/rate/agent-telemetry';
import {
  isOfferCurrent,
  isOfferNonNew,
  toOfferAvailability,
} from '@/lib/product-market-stats';
import {
  getMasterProductCategorySlug,
  getMasterProductHref,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  resolveListingPriceCurrency,
  resolveMerchantPricingRisk,
  reviewRiskScoreOrNull,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-core';
import { extractMerchantBaitSignal } from '@/lib/merchant-bait-signals';
import { radarExportFields } from '@/lib/deal-radar';
import {
  buildLocalizedDisplayNames,
  formatProductDisplayTitle,
} from '@/lib/product-display-title';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  COMBO_CART_DEFAULT_MAX_STORES,
  COMBO_CART_DEFAULT_MIN_TRUST,
  COMBO_CART_DEFAULT_SHIPPING_VND,
  COMBO_CART_MAX_ITEMS,
  COMBO_CART_MAX_MAX_STORES,
  COMBO_CART_MAX_SHIPPING_VND,
  COMBO_CART_MIN_ITEMS,
  COMBO_CART_MIN_MAX_STORES,
  optimizeComboCart,
  resolveComboStoreIdentity,
  type ComboCartDiagnostics,
  type ComboCartItemInput,
  type ComboCartPlan,
  type ComboCartSelectedAllocation,
  type ComboCartStoreGroup,
} from '@/lib/combo-cart-optimizer';
import {
  evaluateMerchantTrustBadge,
  type MerchantTrustBadgeResult,
} from '@/lib/merchant-trust-badge';
import {
  computeProductRadarSignal,
  getCachedMasterProductBySlug,
  getCachedMerchantProfileById,
  getMasterProductOffersBatch,
  getRateClient,
} from '@/server/rate';
import {
  parseFiniteDecimalInput,
  trimEdgeControlAndWhitespace,
  withPublicOfferReviewRisk,
} from '@/server/rate/api-handler';
import { FAKE_MARKUP_THRESHOLD_PCT } from '@/server/rate/deals';
import {
  resolveCompareTargetsResult,
  resolveWatchlistSlugResult,
  type WatchlistSlugResult,
} from '@/server/rate/item-compare';
import { getCachedCategorySlugById } from '@/server/rate/item-route';
import {
  HAS_CONTROL_CHAR_RE,
  isPlainRecord,
  safeIsArray,
  setSafeOwnProperty,
} from '@/lib/client-guards';

const VALID_ITEM_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const VALID_MASTER_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/;
const MAX_SAFE_COPY_DEPTH = 6;
const MAX_SAFE_OFFERS = 20_000;
const MAX_SAFE_ITEMS = 1_000;
const MAX_SAFE_STRING_LENGTH = 8_192;
const MAX_SAFE_URL_LENGTH = 2_048;
const MAX_SAFE_NAME_LENGTH = 512;
const MAX_SAFE_ID_LENGTH = 256;
const MAX_HTTP_STATUS_STRING_LENGTH = 16;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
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
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);
const UNSAFE_SLUG_TOKENS = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'none',
  'n/a',
  'na',
  'false',
  'true',
  'infinity',
  '-infinity',
  '__proto__',
  'constructor',
  'prototype',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);

function isUnsafeObjectKey(key: string): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function stripLoneSurrogates(value: string): string {
  return HAS_LONE_SURROGATE_RE.test(value)
    ? value.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : value;
}

function sanitizeBoundedString(
  value: unknown,
  maxLen = MAX_SAFE_STRING_LENGTH
): string | null {
  if (typeof value !== 'string') return null;
  const clipped = value.length > maxLen ? value.slice(0, maxLen) : value;
  return stripLoneSurrogates(clipped);
}

function normalizeFiniteNumber(value: number): number {
  return value === 0 ? 0 : value;
}

function safeGetOwn(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.hasOwn(record, key)
      ? (record as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function ownProp(record: unknown, key: string): unknown {
  return safeGetOwn(record, key);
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
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function denseArrayElements(
  value: unknown,
  maxItems = MAX_SAFE_OFFERS
): unknown[] {
  if (!safeIsArray(value)) return [];
  const length = safeArrayLength(value);
  if (length === 0) return [];
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 0
      ? Math.floor(maxItems)
      : Number.POSITIVE_INFINITY;
  if (limit === 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(value, key)) continue;
      out.push(value[Number(key)]);
    } catch {
      continue;
    }
    if (out.length >= limit) break;
  }
  return out;
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  target: unknown,
  methodName: string
): T | null {
  if (
    typeof target !== 'object' ||
    target === null ||
    safeIsArray(target) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = target;
    while (cur && cur !== Object.prototype) {
      if (Object.hasOwn(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(
            target
          ) as unknown as T;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return null;
  } catch {
    return null;
  }
}

function copySafeOwnValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_SAFE_COPY_DEPTH) return undefined;
  if (safeIsArray(value)) {
    const out: unknown[] = [];
    for (const item of denseArrayElements(value, MAX_SAFE_OFFERS)) {
      const copied = copySafeOwnValue(item, depth + 1);
      if (copied !== undefined) out.push(copied);
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const out = Object.create(null) as Record<string, unknown>;
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return out;
    }
    for (const key of keys) {
      if (isUnsafeObjectKey(key)) continue;
      const copied = copySafeOwnValue(safeGetOwn(value, key), depth + 1);
      if (copied !== undefined) {
        setSafeOwnProperty(out, key, copied);
      }
    }
    return out;
  }
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return sanitizeBoundedString(value, MAX_SAFE_STRING_LENGTH);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return normalizeFiniteNumber(value);
  }
  return undefined;
}

function copySafeOwnRecord(value: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null;
  const copied = copySafeOwnValue(value, 0);
  return isPlainRecord(copied) ? copied : null;
}

function isDisallowedHost(host: string): boolean {
  if (
    !host ||
    !host.includes('.') ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..') ||
    host.startsWith('[') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (/^\d+(?:\.\d+){3}$/.test(host)) {
    return true;
  }
  return false;
}

function sanitizeSafeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (/\p{Cc}/u.test(value) || HAS_LONE_SURROGATE_RE.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_SAFE_URL_LENGTH || /\s/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    if (isDisallowedHost(parsed.hostname.toLowerCase())) {
      return null;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function sanitizeMasterImageUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (/\p{Cc}/u.test(value) || HAS_LONE_SURROGATE_RE.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_SAFE_URL_LENGTH || /\s/.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  return sanitizeSafeHttpUrl(trimmed);
}

function readSafeIdString(value: unknown): string | null {
  if (typeof value !== 'string' || HAS_LONE_SURROGATE_RE.test(value)) {
    return null;
  }
  const cleaned = trimEdgeControlAndWhitespace(value);
  if (
    !cleaned ||
    cleaned.length > MAX_SAFE_ID_LENGTH ||
    isUnsafeObjectKey(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

function readFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? normalizeFiniteNumber(value)
    : null;
}

function readSafeMasterSlug(value: unknown): string | null {
  if (typeof value !== 'string' || HAS_LONE_SURROGATE_RE.test(value)) {
    return null;
  }
  const cleaned = trimEdgeControlAndWhitespace(value);
  if (
    !VALID_MASTER_SLUG_REGEX.test(cleaned) ||
    cleaned.endsWith('.') ||
    cleaned.includes('..') ||
    isUnsafeObjectKey(cleaned) ||
    UNSAFE_SLUG_TOKENS.has(cleaned.toLowerCase())
  ) {
    return null;
  }
  return cleaned;
}

function isSafeBaseComboSlugToken(token: string): boolean {
  if (typeof token !== 'string' || !VALID_ITEM_SLUG_REGEX.test(token)) {
    return false;
  }
  const lower = token.toLowerCase();
  if (
    /^0+$/.test(token) ||
    token.endsWith('.') ||
    token.includes('..') ||
    isUnsafeObjectKey(token) ||
    Object.prototype.hasOwnProperty.call(Object.prototype, token) ||
    Object.prototype.hasOwnProperty.call(Object.prototype, lower) ||
    UNSAFE_SLUG_TOKENS.has(lower)
  ) {
    return false;
  }
  return true;
}

export function isSafeComboSlugToken(token: string): boolean {
  if (typeof token !== 'string') {
    return false;
  }
  if (isSafeBaseComboSlugToken(token)) {
    return true;
  }
  const mmPin = parseMillimeterScopePin(token);
  if (mmPin) {
    return isSafeBaseComboSlugToken(mmPin.baseSlug);
  }
  const specPin = parseMcpSpecScopePin(token);
  if (specPin) {
    return isSafeBaseComboSlugToken(specPin.baseSlug);
  }
  return false;
}

export function deduplicateComboSlugs(rawSlugs: readonly string[]): string[] {
  const elements = denseArrayElements(rawSlugs, MAX_SAFE_ITEMS);
  const uniqueSlugs: string[] = [];
  const seenLower = new Set<string>();
  for (let i = 0; i < elements.length; i += 1) {
    const raw = elements[i];
    if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) continue;
    const token = trimEdgeControlAndWhitespace(raw);
    if (!isSafeComboSlugToken(token)) continue;
    const lower = token.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    uniqueSlugs.push(token);
  }
  return uniqueSlugs;
}

export interface ParsedComboCartQuery {
  items: string[];
  officialOnly: boolean;
  minTrust: number;
  maxStores: number;
  shippingVnd: number;
  locale: SupportedRateLocale;
}

function readSearchParamValue(
  getFn: ((name: string) => unknown) | null,
  getAllFn: ((name: string) => unknown) | null,
  key: string
): { ok: true; value: string | null } | { ok: false } {
  try {
    if (getFn) {
      const raw = getFn(key);
      if (raw === null || raw === undefined) {
        return { ok: true, value: null };
      }
      return typeof raw === 'string' ? { ok: true, value: raw } : { ok: false };
    }
    if (getAllFn) {
      const rawList = getAllFn(key);
      if (!safeIsArray(rawList)) {
        return rawList === null || rawList === undefined
          ? { ok: true, value: null }
          : { ok: false };
      }
      const elements = denseArrayElements(rawList, 1);
      if (elements.length === 0) {
        return { ok: true, value: null };
      }
      const first = elements[0];
      return typeof first === 'string'
        ? { ok: true, value: first }
        : { ok: false };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

export function parseComboCartQuery(
  searchParams: Pick<URLSearchParams, 'get'>
): { ok: true; value: ParsedComboCartQuery } | { ok: false; error: string } {
  const getParamFn = resolveObjectMethod<(name: string) => unknown>(
    searchParams,
    'get'
  );
  const getAllParamFn = resolveObjectMethod<(name: string) => unknown>(
    searchParams,
    'getAll'
  );
  if (!getParamFn && !getAllParamFn) {
    return {
      ok: false,
      error:
        'Missing ?items= parameter (provide 2 to 5 comma-separated product slugs).',
    };
  }

  const rawItemsRes = readSearchParamValue(getParamFn, getAllParamFn, 'items');
  if (!rawItemsRes.ok || typeof rawItemsRes.value !== 'string') {
    return {
      ok: false,
      error:
        'Missing ?items= parameter (provide 2 to 5 comma-separated product slugs).',
    };
  }
  const rawItems = rawItemsRes.value;
  if (/[\p{Cc}]/u.test(rawItems) || HAS_LONE_SURROGATE_RE.test(rawItems)) {
    return {
      ok: false,
      error: 'Invalid characters in ?items= parameter.',
    };
  }
  const trimmedItems = trimEdgeControlAndWhitespace(rawItems);
  if (!trimmedItems || trimmedItems.length > 1000) {
    return {
      ok: false,
      error:
        'Invalid ?items= parameter (provide 2 to 5 comma-separated product slugs).',
    };
  }

  const rawTokens = trimmedItems.split(',');
  const uniqueSlugs: string[] = [];
  const seenLower = new Set<string>();

  for (const part of rawTokens) {
    const token = trimEdgeControlAndWhitespace(part);
    if (!isSafeComboSlugToken(token)) {
      return {
        ok: false,
        error: 'Invalid product slug in ?items= parameter.',
      };
    }
    const lower = token.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    uniqueSlugs.push(token);
  }

  if (
    uniqueSlugs.length < COMBO_CART_MIN_ITEMS ||
    uniqueSlugs.length > COMBO_CART_MAX_ITEMS
  ) {
    return {
      ok: false,
      error: `Provide between ${COMBO_CART_MIN_ITEMS} and ${COMBO_CART_MAX_ITEMS} unique product slugs in ?items=.`,
    };
  }

  const rawOfficialRes = readSearchParamValue(
    getParamFn,
    getAllParamFn,
    'officialOnly'
  );
  if (!rawOfficialRes.ok) {
    return {
      ok: false,
      error: 'Invalid ?officialOnly= parameter (expected 0 or 1).',
    };
  }
  const rawOfficial = rawOfficialRes.value;
  let officialOnly = false;
  if (rawOfficial !== null) {
    const cleaned = trimEdgeControlAndWhitespace(rawOfficial);
    if (cleaned === '1') {
      officialOnly = true;
    } else if (cleaned === '0' || cleaned === '') {
      officialOnly = false;
    } else {
      return {
        ok: false,
        error: 'Invalid ?officialOnly= parameter (expected 0 or 1).',
      };
    }
  }

  const rawMinTrustRes = readSearchParamValue(
    getParamFn,
    getAllParamFn,
    'minTrust'
  );
  if (!rawMinTrustRes.ok) {
    return {
      ok: false,
      error: 'Invalid ?minTrust= parameter (expected 0 to 100).',
    };
  }
  const rawMinTrust = rawMinTrustRes.value;
  let minTrust = COMBO_CART_DEFAULT_MIN_TRUST;
  if (rawMinTrust !== null) {
    const cleaned = trimEdgeControlAndWhitespace(rawMinTrust);
    if (cleaned !== '') {
      const parsed = parseFiniteDecimalInput(cleaned);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        return {
          ok: false,
          error: 'Invalid ?minTrust= parameter (expected 0 to 100).',
        };
      }
      minTrust = parsed === 0 ? 0 : parsed;
    }
  }

  const rawMaxStoresRes = readSearchParamValue(
    getParamFn,
    getAllParamFn,
    'maxStores'
  );
  if (!rawMaxStoresRes.ok) {
    return {
      ok: false,
      error: `Invalid ?maxStores= parameter (expected integer ${COMBO_CART_MIN_MAX_STORES} to ${COMBO_CART_MAX_MAX_STORES}).`,
    };
  }
  const rawMaxStores = rawMaxStoresRes.value;
  let maxStores = COMBO_CART_DEFAULT_MAX_STORES;
  if (rawMaxStores !== null) {
    const cleaned = trimEdgeControlAndWhitespace(rawMaxStores);
    if (cleaned !== '') {
      const parsed = parseFiniteDecimalInput(cleaned);
      if (
        !Number.isSafeInteger(parsed) ||
        parsed < COMBO_CART_MIN_MAX_STORES ||
        parsed > COMBO_CART_MAX_MAX_STORES
      ) {
        return {
          ok: false,
          error: `Invalid ?maxStores= parameter (expected integer ${COMBO_CART_MIN_MAX_STORES} to ${COMBO_CART_MAX_MAX_STORES}).`,
        };
      }
      maxStores = parsed;
    }
  }

  const rawShippingRes = readSearchParamValue(
    getParamFn,
    getAllParamFn,
    'shippingVnd'
  );
  if (!rawShippingRes.ok) {
    return {
      ok: false,
      error: `Invalid ?shippingVnd= parameter (expected integer 0 to ${COMBO_CART_MAX_SHIPPING_VND}).`,
    };
  }
  const rawShippingVnd = rawShippingRes.value;
  let shippingVnd = COMBO_CART_DEFAULT_SHIPPING_VND;
  if (rawShippingVnd !== null) {
    const cleaned = trimEdgeControlAndWhitespace(rawShippingVnd);
    if (cleaned !== '') {
      const parsed = parseFiniteDecimalInput(cleaned);
      if (
        !Number.isSafeInteger(parsed) ||
        parsed < 0 ||
        parsed > COMBO_CART_MAX_SHIPPING_VND
      ) {
        return {
          ok: false,
          error: `Invalid ?shippingVnd= parameter (expected integer 0 to ${COMBO_CART_MAX_SHIPPING_VND}).`,
        };
      }
      shippingVnd = parsed === 0 ? 0 : parsed;
    }
  }

  const rawLocaleRes = readSearchParamValue(
    getParamFn,
    getAllParamFn,
    'locale'
  );
  const locale = normalizeRateLocale(
    rawLocaleRes.ok ? rawLocaleRes.value : null
  );

  return {
    ok: true,
    value: {
      items: uniqueSlugs,
      officialOnly,
      minTrust,
      maxStores,
      shippingVnd,
      locale,
    },
  };
}

interface WatchlistSlugTarget {
  variantSlug: string;
  itemSlug: string;
  itemCategoryId: string | null;
  sizeRequired: boolean;
}

export interface ComboCartDataReaders {
  resolveWatchlistSlug?: (slug: string) => Promise<WatchlistSlugTarget | null>;
  resolveWatchlistSlugResult?: (slug: string) => Promise<WatchlistSlugResult>;
  resolveCompareTokenTarget?: (
    rawToken: string
  ) => Promise<{ variantSlug: string | null; itemId: string | null } | null>;
  getCachedMasterProductBySlug?: (
    slug: string
  ) => Promise<MasterProduct | null>;
  getMasterProductOffersBatch?: (
    masterProductIds: string[]
  ) => Promise<Map<string, MerchantOffer[]>>;
  getCachedMerchantProfileById?: (
    merchantId: string
  ) => Promise<Pick<MerchantProfileDetail, 'listings'> | null>;
  getCachedCategorySlugById?: () => Promise<ReadonlyMap<string, string>>;
  getCategorySlugByIdUncached?: (
    categoryId: string
  ) => Promise<string | undefined>;
}

function tryReadOwnProp(
  obj: unknown,
  key: string
): { ok: true; present: boolean; value: unknown } | { ok: false } {
  if (
    !obj ||
    typeof obj !== 'object' ||
    safeIsArray(obj) ||
    isUnsafeObjectKey(key)
  ) {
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

function hasOwnProtoKey(obj: Record<string, unknown>): boolean | null {
  try {
    return Object.prototype.hasOwnProperty.call(obj, '__proto__');
  } catch {
    return null;
  }
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (
      Object.is(raw, -0) ||
      !Number.isInteger(raw) ||
      raw < 100 ||
      raw >= 600
    ) {
      return { ok: false, status: null };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > MAX_HTTP_STATUS_STRING_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false, status: null };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false, status: null };
  }
  return { ok: false, status: null };
}

function isFailureEnvelopeHttpStatus(status: number | null): status is number {
  return (
    status !== null &&
    (status < 200 || status === 204 || status === 205 || status >= 300)
  );
}

async function defaultGetCategorySlugByIdUncached(
  categoryId: string
): Promise<string | undefined> {
  const cleanCategoryId = readSafeIdString(categoryId);
  if (!cleanCategoryId) return undefined;
  const client = getRateClient();
  const fromFn = resolveObjectMethod<(table: string) => unknown>(
    client,
    'from'
  );
  if (!fromFn) {
    throw new RateDataUnavailableError('categories', {
      message: 'Categories client is unavailable',
    });
  }
  const tableQuery = fromFn('categories');
  const selectFn = resolveObjectMethod<(cols: string) => unknown>(
    tableQuery,
    'select'
  );
  if (!selectFn) {
    throw new RateDataUnavailableError('categories', {
      message: 'Categories query builder is invalid',
    });
  }
  const eqTarget = selectFn('slug');
  const eqFn = resolveObjectMethod<(col: string, val: string) => unknown>(
    eqTarget,
    'eq'
  );
  if (!eqFn) {
    throw new RateDataUnavailableError('categories', {
      message: 'Categories query builder is invalid',
    });
  }
  const maybeTarget = eqFn('id', cleanCategoryId);
  const maybeSingleFn = resolveObjectMethod<() => Promise<unknown>>(
    maybeTarget,
    'maybeSingle'
  );
  if (!maybeSingleFn) {
    throw new RateDataUnavailableError('categories', {
      message: 'Categories query builder is invalid',
    });
  }
  const rawResponse = await maybeSingleFn();
  if (!isPlainRecord(rawResponse)) {
    throw new RateDataUnavailableError('categories', {
      message: 'Malformed category query response envelope',
    });
  }
  const envelopeHasProto = hasOwnProtoKey(rawResponse);
  if (envelopeHasProto === null || envelopeHasProto) {
    throw new RateDataUnavailableError('categories', {
      message: 'Malformed category query response envelope',
    });
  }
  const statusProp = tryReadOwnProp(rawResponse, 'status');
  const errorProp = tryReadOwnProp(rawResponse, 'error');
  const dataProp = tryReadOwnProp(rawResponse, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    throw new RateDataUnavailableError('categories', {
      message: 'Unreadable category query response envelope',
    });
  }
  const hasData = dataProp.present;
  const hasError = errorProp.present;
  if (!hasData && !hasError) {
    throw new RateDataUnavailableError('categories', {
      message: 'Empty category query response envelope',
    });
  }
  const parsedStatus = parseEnvelopeHttpStatus(statusProp.value);
  if (!parsedStatus.ok) {
    throw new RateDataUnavailableError('categories', {
      message: 'Invalid category query HTTP status',
    });
  }
  const status = parsedStatus.status;
  if (status !== null && status >= 500) {
    throw new RateDataUnavailableError('categories', {
      message: `HTTP ${status}`,
    });
  }
  if (errorProp.value !== null && errorProp.value !== undefined) {
    throw new RateDataUnavailableError('categories', {
      message: 'Category query failed',
    });
  }
  if (isFailureEnvelopeHttpStatus(status)) {
    throw new RateDataUnavailableError('categories', {
      message: `HTTP ${status}`,
    });
  }
  if (!hasData) {
    throw new RateDataUnavailableError('categories', {
      message: 'Malformed category query response envelope',
    });
  }
  const data = dataProp.value;
  if (data === null) {
    return undefined;
  }
  if (data === undefined || !isPlainRecord(data)) {
    throw new RateDataUnavailableError('categories', {
      message: 'Unexpected category query payload',
    });
  }
  const rowHasProto = hasOwnProtoKey(data);
  if (rowHasProto === null || rowHasProto) {
    throw new RateDataUnavailableError('categories', {
      message: 'Malformed category row payload',
    });
  }
  const slugProp = tryReadOwnProp(data, 'slug');
  if (!slugProp.ok || !slugProp.present) {
    throw new RateDataUnavailableError('categories', {
      message: 'Malformed category row: missing slug',
    });
  }
  const rawSlug = slugProp.value;
  if (
    typeof rawSlug !== 'string' ||
    rawSlug.length === 0 ||
    rawSlug.length > MAX_SAFE_ID_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(rawSlug) ||
    HAS_CONTROL_CHAR_RE.test(rawSlug)
  ) {
    throw new RateDataUnavailableError('categories', {
      message: 'Malformed category row: invalid slug',
    });
  }
  const trimmedSlug = rawSlug.trim();
  if (
    trimmedSlug.length === 0 ||
    isUnsafeObjectKey(trimmedSlug) ||
    UNSAFE_SLUG_TOKENS.has(trimmedSlug.toLowerCase()) ||
    !VALID_ITEM_SLUG_REGEX.test(trimmedSlug) ||
    trimmedSlug.includes('..') ||
    trimmedSlug.endsWith('.')
  ) {
    throw new RateDataUnavailableError('categories', {
      message: 'Malformed category row: unsafe or empty slug',
    });
  }
  return trimmedSlug;
}

async function resolveItemCategorySlugs(
  categoryIds: readonly string[],
  getCached: () => Promise<ReadonlyMap<string, string>>,
  getUncached: (categoryId: string) => Promise<string | undefined>
): Promise<{
  slugs: Map<string, CanonicalCategorySlug | false>;
  degraded: boolean;
}> {
  const out = new Map<string, CanonicalCategorySlug | false>();
  if (categoryIds.length === 0) return { slugs: out, degraded: false };
  let degraded = false;
  let cachedById: ReadonlyMap<string, string>;
  try {
    const rawMap = await getCached();
    let isMap = false;
    try {
      isMap = rawMap instanceof Map;
    } catch {
      isMap = false;
    }
    if (!isMap) {
      degraded = true;
      cachedById = new Map<string, string>();
    } else {
      cachedById = rawMap;
    }
  } catch {
    for (const id of categoryIds) out.set(id, false);
    return { slugs: out, degraded: true };
  }
  await Promise.all(
    categoryIds.map(async (id) => {
      let rawSlug: unknown;
      try {
        rawSlug = cachedById.get(id);
      } catch {
        degraded = true;
        rawSlug = undefined;
      }
      if (rawSlug === undefined) {
        try {
          rawSlug = await getUncached(id);
        } catch {
          degraded = true;
          out.set(id, false);
          return;
        }
      }
      const norm =
        typeof rawSlug === 'string' && !HAS_LONE_SURROGATE_RE.test(rawSlug)
          ? rawSlug
              .replace(/\p{Cc}+/gu, '')
              .trim()
              .toLowerCase()
          : '';
      out.set(
        id,
        norm && !isUnsafeObjectKey(norm) && isCanonicalCategorySlug(norm)
          ? norm
          : false
      );
    })
  );
  return { slugs: out, degraded };
}

function resolveComboItemHref(
  master: MasterProduct,
  target: {
    variantSlug: string;
    itemSlug: string;
    itemCategoryId: string | null;
    sizeRequired: boolean;
  } | null,
  itemCategorySlugs: ReadonlyMap<string, CanonicalCategorySlug | false>,
  resolvedCategorySlugById?: ReadonlyMap<string, string>
): string {
  const resolvedItemCategory: CanonicalCategorySlug | null = target
    ? target.itemCategoryId === null
      ? getMasterProductCategorySlug(master, resolvedCategorySlugById)
      : (() => {
          const mapped = itemCategorySlugs.get(target.itemCategoryId);
          return typeof mapped === 'string' && isCanonicalCategorySlug(mapped)
            ? mapped
            : null;
        })()
    : null;
  const rawMeta = isPlainRecord(master)
    ? ownProp(master, 'metadata')
    : undefined;
  const safeMeta = copySafeOwnRecord(rawMeta);
  const patchedMeta = Object.create(null) as Record<string, unknown>;
  if (safeMeta) {
    for (const key of Object.keys(safeMeta)) {
      if (isUnsafeObjectKey(key)) continue;
      setSafeOwnProperty(patchedMeta, key, ownProp(safeMeta, key));
    }
  }
  setSafeOwnProperty(patchedMeta, 'category_slug', resolvedItemCategory);
  const candidateItemHref =
    target && resolvedItemCategory && isSafeBaseComboSlugToken(target.itemSlug)
      ? getMasterProductHref({
          ...master,
          slug: target.itemSlug,
          category_id: null,
          metadata: patchedMeta,
        })
      : null;
  return candidateItemHref &&
    /^\/[a-z0-9-]+\/[^/?#\s]+$/.test(candidateItemHref)
    ? candidateItemHref
    : getMasterProductHref(master, resolvedCategorySlugById);
}

function resolveRetiredItemHref(
  target: {
    itemSlug: string;
    itemCategoryId: string | null;
  },
  itemCategorySlugs: ReadonlyMap<string, CanonicalCategorySlug | false>
): string | null {
  if (!target.itemCategoryId || !isSafeBaseComboSlugToken(target.itemSlug)) {
    return null;
  }
  const cat = itemCategorySlugs.get(target.itemCategoryId);
  if (typeof cat !== 'string' || !isCanonicalCategorySlug(cat)) return null;
  const href = `/${cat}/${target.itemSlug}`;
  return /^\/[a-z][a-z0-9-]*\/[^/?#\s]+$/.test(href) ? href : null;
}

function computeMedianPrice(values: readonly number[]): number {
  const valid = denseArrayElements(values)
    .filter(
      (v): v is number =>
        typeof v === 'number' &&
        Number.isFinite(v) &&
        v > 0 &&
        v <= MAX_VALID_VND_PRICE
    )
    .sort((a, b) => a - b);
  if (valid.length === 0) return 0;
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 1) return valid[mid]!;
  return Math.round((valid[mid - 1]! + valid[mid]!) / 2);
}

function normalizeWatchlistSlugTarget(
  raw: unknown
): WatchlistSlugTarget | null {
  if (!isPlainRecord(raw)) return null;
  const variantSlug = readSafeIdString(ownProp(raw, 'variantSlug'));
  const itemSlug = readSafeIdString(ownProp(raw, 'itemSlug'));
  if (!variantSlug || !itemSlug) return null;
  return {
    variantSlug,
    itemSlug,
    itemCategoryId: readSafeIdString(ownProp(raw, 'itemCategoryId')),
    sizeRequired: ownProp(raw, 'sizeRequired') === true,
  };
}

function normalizeMasterProductRecord(raw: unknown): MasterProduct | null {
  if (!isPlainRecord(raw)) return null;
  const id = readSafeIdString(ownProp(raw, 'id'));
  const slug = readSafeMasterSlug(ownProp(raw, 'slug'));
  if (!id || !slug) return null;

  const copied = copySafeOwnRecord(raw);
  const out = (copied ?? Object.create(null)) as Record<string, unknown>;
  const rawName = sanitizeBoundedString(
    ownProp(raw, 'name'),
    MAX_SAFE_NAME_LENGTH
  );
  const rawBrand = sanitizeBoundedString(
    ownProp(raw, 'brand'),
    MAX_SAFE_NAME_LENGTH
  );
  const rawModel = sanitizeBoundedString(
    ownProp(raw, 'model'),
    MAX_SAFE_NAME_LENGTH
  );
  const rawEntityType = sanitizeBoundedString(ownProp(raw, 'entity_type'), 64);
  const rawStatus = sanitizeBoundedString(ownProp(raw, 'status'), 64);
  const rawUpdatedAt = sanitizeBoundedString(ownProp(raw, 'updated_at'), 128);
  const rawCurrency = sanitizeBoundedString(ownProp(raw, 'currency'), 32);
  const rawCategorySlug = sanitizeBoundedString(
    ownProp(raw, 'category_slug'),
    128
  );
  const rawHas5g = ownProp(raw, 'has_5g');
  const rawImages = denseArrayElements(ownProp(raw, 'images'), 100)
    .map((entry) => sanitizeMasterImageUrl(entry))
    .filter((entry): entry is string => entry !== null);

  setSafeOwnProperty(out, 'id', id);
  setSafeOwnProperty(out, 'slug', slug);
  setSafeOwnProperty(out, 'name', rawName ?? '');
  setSafeOwnProperty(out, 'brand', rawBrand);
  setSafeOwnProperty(out, 'model', rawModel);
  setSafeOwnProperty(
    out,
    'category_id',
    readSafeIdString(ownProp(raw, 'category_id'))
  );
  setSafeOwnProperty(out, 'category_slug', rawCategorySlug ?? undefined);
  setSafeOwnProperty(out, 'entity_type', rawEntityType);
  setSafeOwnProperty(out, 'status', rawStatus);
  setSafeOwnProperty(out, 'currency', rawCurrency ?? undefined);
  setSafeOwnProperty(out, 'updated_at', rawUpdatedAt);
  setSafeOwnProperty(
    out,
    'screen_size_inch',
    readFiniteNumberOrNull(ownProp(raw, 'screen_size_inch'))
  );
  setSafeOwnProperty(
    out,
    'ram_gb',
    readFiniteNumberOrNull(ownProp(raw, 'ram_gb'))
  );
  setSafeOwnProperty(
    out,
    'storage_gb',
    readFiniteNumberOrNull(ownProp(raw, 'storage_gb'))
  );
  setSafeOwnProperty(
    out,
    'has_5g',
    typeof rawHas5g === 'boolean' ? rawHas5g : null
  );
  setSafeOwnProperty(
    out,
    'min_price',
    readFiniteNumberOrNull(ownProp(raw, 'min_price')) ?? 0
  );
  setSafeOwnProperty(
    out,
    'max_price',
    readFiniteNumberOrNull(ownProp(raw, 'max_price')) ?? 0
  );
  setSafeOwnProperty(
    out,
    'merchant_count',
    readFiniteNumberOrNull(ownProp(raw, 'merchant_count')) ?? 0
  );
  setSafeOwnProperty(out, 'images', rawImages);
  setSafeOwnProperty(
    out,
    'metadata',
    copySafeOwnRecord(ownProp(raw, 'metadata'))
  );
  setSafeOwnProperty(
    out,
    'specifications',
    copySafeOwnRecord(ownProp(raw, 'specifications'))
  );

  return out as unknown as MasterProduct;
}

function normalizeOfferMerchantRecord(
  rawMerchant: unknown
): MerchantOffer['merchant'] | null {
  if (!isPlainRecord(rawMerchant)) return null;
  const out = Object.create(null) as Record<string, unknown>;
  const rawName = sanitizeBoundedString(
    ownProp(rawMerchant, 'name'),
    MAX_SAFE_NAME_LENGTH
  );
  const rawPlatform = sanitizeBoundedString(
    ownProp(rawMerchant, 'platform'),
    128
  );
  const rawLocation = sanitizeBoundedString(
    ownProp(rawMerchant, 'location'),
    MAX_SAFE_NAME_LENGTH
  );
  const rawDosafeKnown = ownProp(rawMerchant, 'dosafe_risk_known');
  const rawIsVerified = ownProp(rawMerchant, 'is_verified');
  const rawFollowerCount = readFiniteNumberOrNull(
    ownProp(rawMerchant, 'follower_count')
  );

  setSafeOwnProperty(out, 'id', readSafeIdString(ownProp(rawMerchant, 'id')));
  setSafeOwnProperty(out, 'name', rawName ?? undefined);
  setSafeOwnProperty(out, 'platform', rawPlatform ?? undefined);
  setSafeOwnProperty(
    out,
    'is_official',
    ownProp(rawMerchant, 'is_official') === true
  );
  if (typeof rawIsVerified === 'boolean') {
    setSafeOwnProperty(out, 'is_verified', rawIsVerified);
  }
  setSafeOwnProperty(
    out,
    'rating_star',
    readFiniteNumberOrNull(ownProp(rawMerchant, 'rating_star'))
  );
  setSafeOwnProperty(out, 'follower_count', rawFollowerCount ?? undefined);
  setSafeOwnProperty(out, 'location', rawLocation);
  setSafeOwnProperty(
    out,
    'risk_score',
    readFiniteNumberOrNull(ownProp(rawMerchant, 'risk_score'))
  );
  setSafeOwnProperty(
    out,
    'dosafe_risk_score',
    readFiniteNumberOrNull(ownProp(rawMerchant, 'dosafe_risk_score'))
  );
  if (typeof rawDosafeKnown === 'boolean') {
    setSafeOwnProperty(out, 'dosafe_risk_known', rawDosafeKnown);
  }
  const pricingRisk = resolveMerchantPricingRisk(rawMerchant);
  setSafeOwnProperty(out, 'pricing_risk_score', pricingRisk?.score ?? null);
  setSafeOwnProperty(out, 'pricing_risk', pricingRisk);
  setSafeOwnProperty(
    out,
    'review_risk_score',
    readFiniteNumberOrNull(ownProp(rawMerchant, 'review_risk_score'))
  );
  const rawBreakdownForMerchant = ownProp(rawMerchant, 'review_risk_breakdown');
  setSafeOwnProperty(
    out,
    'review_risk_breakdown',
    copySafeOwnRecord(rawBreakdownForMerchant)
  );
  const hasBaitWarning =
    ownProp(rawMerchant, 'bait_price_warning') === true ||
    extractMerchantBaitSignal(
      rawBreakdownForMerchant,
      ownProp(rawMerchant, 'metadata')
    ).hasAnyBaitWarning;
  if (hasBaitWarning) {
    setSafeOwnProperty(out, 'bait_price_warning', true);
  }
  return out as unknown as MerchantOffer['merchant'];
}

function resolveOfferCrawlObservationValue(
  rawRecord: Record<string, unknown>
): string | null {
  const rawPriceObservedAt = sanitizeBoundedString(
    ownProp(rawRecord, 'price_observed_at'),
    128
  );
  const rawObservedAt = sanitizeBoundedString(
    ownProp(rawRecord, 'observed_at'),
    128
  );
  const rawLastCrawledAt = sanitizeBoundedString(
    ownProp(rawRecord, 'last_crawled_at'),
    128
  );
  const resolvedIso = resolveNewestFreshnessIso([
    rawPriceObservedAt,
    rawObservedAt,
    rawLastCrawledAt,
  ]);
  if (resolvedIso !== DATA_FRESHNESS_UNKNOWN) {
    return resolvedIso;
  }
  return rawObservedAt ?? rawPriceObservedAt ?? rawLastCrawledAt ?? null;
}

function normalizeOfferRecord(raw: unknown): MerchantOffer | null {
  if (!isPlainRecord(raw)) return null;
  const out = Object.create(null) as Record<string, unknown>;
  const rawPrice = ownProp(raw, 'price_current');
  const priceCurrent =
    typeof rawPrice === 'number' && Number.isFinite(rawPrice)
      ? normalizeFiniteNumber(rawPrice)
      : Number.NaN;
  const rawOrig = ownProp(raw, 'price_original');
  const priceOriginal =
    typeof rawOrig === 'number' && Number.isFinite(rawOrig)
      ? normalizeFiniteNumber(rawOrig)
      : typeof rawOrig === 'string'
        ? sanitizeBoundedString(rawOrig, 64)
        : null;
  const rawPlatform = sanitizeBoundedString(ownProp(raw, 'platform'), 128);
  const rawTitle = sanitizeBoundedString(
    ownProp(raw, 'title'),
    MAX_SAFE_NAME_LENGTH
  );
  const rawUrl = ownProp(raw, 'url');
  const rawObservedAt = resolveOfferCrawlObservationValue(raw);
  const rawPriceObservedAt = sanitizeBoundedString(
    ownProp(raw, 'price_observed_at'),
    128
  );
  const rawLastCrawledAt = sanitizeBoundedString(
    ownProp(raw, 'last_crawled_at'),
    128
  );
  const rawUpdatedAt = sanitizeBoundedString(ownProp(raw, 'updated_at'), 128);
  const rawCurrency = sanitizeBoundedString(ownProp(raw, 'currency'), 32);
  const rawAvailability = ownProp(raw, 'availability');

  setSafeOwnProperty(
    out,
    'id',
    readSafeIdString(ownProp(raw, 'id')) ?? undefined
  );
  setSafeOwnProperty(out, 'platform', rawPlatform ?? undefined);
  setSafeOwnProperty(out, 'title', rawTitle ?? undefined);
  setSafeOwnProperty(out, 'price_current', priceCurrent);
  setSafeOwnProperty(out, 'price_original', priceOriginal);
  setSafeOwnProperty(
    out,
    'stock',
    readFiniteNumberOrNull(ownProp(raw, 'stock')) ?? undefined
  );
  setSafeOwnProperty(
    out,
    'rating_star',
    readFiniteNumberOrNull(ownProp(raw, 'rating_star')) ?? undefined
  );
  setSafeOwnProperty(
    out,
    'rating_count',
    readFiniteNumberOrNull(ownProp(raw, 'rating_count')) ?? undefined
  );
  setSafeOwnProperty(
    out,
    'historical_sold',
    readFiniteNumberOrNull(ownProp(raw, 'historical_sold')) ?? undefined
  );
  setSafeOwnProperty(out, 'url', sanitizeSafeHttpUrl(rawUrl) ?? undefined);
  setSafeOwnProperty(
    out,
    'availability',
    toOfferAvailability(rawAvailability) ?? undefined
  );
  setSafeOwnProperty(out, 'observed_at', rawObservedAt);
  if (rawPriceObservedAt) {
    setSafeOwnProperty(out, 'price_observed_at', rawPriceObservedAt);
  }
  if (rawLastCrawledAt) {
    setSafeOwnProperty(out, 'last_crawled_at', rawLastCrawledAt);
  }
  if (rawUpdatedAt) {
    setSafeOwnProperty(out, 'updated_at', rawUpdatedAt);
  }
  setSafeOwnProperty(out, 'currency', rawCurrency ?? undefined);
  setSafeOwnProperty(
    out,
    'merchant',
    normalizeOfferMerchantRecord(ownProp(raw, 'merchant'))
  );

  return out as unknown as MerchantOffer;
}

function normalizeOffersByMasterMap(
  raw: unknown
): Map<string, MerchantOffer[]> {
  const out = new Map<string, MerchantOffer[]>();
  let isMap = false;
  try {
    isMap = raw instanceof Map;
  } catch {
    return out;
  }
  if (!isMap) return out;
  let entries: IterableIterator<[unknown, unknown]>;
  try {
    entries = (raw as Map<unknown, unknown>).entries();
  } catch {
    return out;
  }
  try {
    for (const [rawMasterId, rawOffers] of entries) {
      const masterId = readSafeIdString(rawMasterId);
      if (!masterId || !safeIsArray(rawOffers)) continue;
      const normalizedOffers: MerchantOffer[] = [];
      for (const candidate of denseArrayElements(rawOffers, MAX_SAFE_OFFERS)) {
        const normalized = normalizeOfferRecord(candidate);
        if (normalized) normalizedOffers.push(normalized);
      }
      out.set(masterId, normalizedOffers);
    }
  } catch {
    // Ignore revoked or hostile Map iterator failures.
  }
  return out;
}

interface NormalizedProfileListing {
  availability?: 'in_stock' | 'out_of_stock' | 'discontinued';
  platform?: string;
  observed_at: string | null;
  price_current: number;
  price_original: number | string | null;
  discount_analysis: { verdict: string | null } | null;
}

function normalizeProfileListings(
  rawProfile: unknown
): NormalizedProfileListing[] | null {
  if (!isPlainRecord(rawProfile)) return null;
  const rawListings = ownProp(rawProfile, 'listings');
  if (!safeIsArray(rawListings)) return null;
  const out: NormalizedProfileListing[] = [];
  for (const entry of denseArrayElements(rawListings, MAX_SAFE_OFFERS)) {
    if (!isPlainRecord(entry)) continue;
    const rawPrice = ownProp(entry, 'price_current');
    if (
      typeof rawPrice !== 'number' ||
      !Number.isFinite(rawPrice) ||
      rawPrice < 0
    ) {
      continue;
    }
    const rawOrig = ownProp(entry, 'price_original');
    const priceOriginal =
      typeof rawOrig === 'number' && Number.isFinite(rawOrig)
        ? normalizeFiniteNumber(rawOrig)
        : typeof rawOrig === 'string'
          ? sanitizeBoundedString(rawOrig, 64)
          : null;
    const rawPlatform = sanitizeBoundedString(ownProp(entry, 'platform'), 128);
    const rawObservedAt = resolveOfferCrawlObservationValue(entry);
    const rawAnalysis = ownProp(entry, 'discount_analysis');
    let discountAnalysis: { verdict: string | null } | null = null;
    if (isPlainRecord(rawAnalysis)) {
      const rawVerdict = sanitizeBoundedString(
        ownProp(rawAnalysis, 'verdict'),
        128
      );
      discountAnalysis = {
        verdict: rawVerdict,
      };
    }
    out.push({
      availability:
        toOfferAvailability(ownProp(entry, 'availability')) ?? undefined,
      platform: rawPlatform ?? undefined,
      observed_at: rawObservedAt,
      price_current: normalizeFiniteNumber(rawPrice),
      price_original: priceOriginal,
      discount_analysis: discountAnalysis,
    });
  }
  return out;
}

interface AggregatedMerchantAudit {
  internalKey: string;
  storeKey: string;
  merchantId: string | null;
  merchantName: string;
  platform: string;
  isOfficial: boolean;
  dosafeRiskScore: number | null;
  pricingRiskScore: number | null;
  hasBaitWarning: boolean;
  reviewRiskScore: number | null;
  reviewRiskBreakdown: { total_reviews?: unknown } | null;
  riskScore: number | null;
  cartOfferCount: number;
  cartFakeDiscountCount: number;
}

function accumulateMerchantSignals(
  offers: readonly MerchantOffer[],
  radarFakeTrap: {
    merchantId: string;
    merchantName: string;
    platform: string;
  } | null,
  acc: Map<string, AggregatedMerchantAudit>
): void {
  const inStockValid = denseArrayElements(offers).filter(
    (o): o is MerchantOffer => {
      if (!isPlainRecord(o)) return false;
      const priceCurrent = ownProp(o, 'price_current');
      return (
        isOfferCurrent(o) &&
        !isOfferNonNew(o) &&
        typeof priceCurrent === 'number' &&
        Number.isSafeInteger(priceCurrent) &&
        priceCurrent >= 1 &&
        priceCurrent <= MAX_VALID_VND_PRICE
      );
    }
  );
  const plausible = plausibleOffers(inStockValid);
  const median =
    plausible.length >= 2
      ? computeMedianPrice(plausible.map((o) => o.price_current))
      : 0;

  let trapCountedForProduct = false;

  for (let idx = 0; idx < plausible.length; idx++) {
    const offer = plausible[idx]!;
    if (!isPlainRecord(offer)) continue;
    const identity = resolveComboStoreIdentity(offer, `agg-${idx + 1}`);
    const rawMerchant = ownProp(offer, 'merchant');
    const merchant = isPlainRecord(rawMerchant) ? rawMerchant : null;
    const isOfficial = merchant
      ? ownProp(merchant, 'is_official') === true
      : false;
    const rawDosafeKnown = merchant
      ? ownProp(merchant, 'dosafe_risk_known')
      : undefined;
    const rawDosafe = merchant
      ? ownProp(merchant, 'dosafe_risk_score')
      : undefined;
    const dosafe =
      rawDosafeKnown === false
        ? null
        : typeof rawDosafe === 'number' && Number.isFinite(rawDosafe)
          ? normalizeFiniteNumber(rawDosafe)
          : null;
    const rawBreakdown = merchant
      ? ownProp(merchant, 'review_risk_breakdown')
      : undefined;
    const breakdown = copySafeOwnRecord(rawBreakdown) as {
      total_reviews?: unknown;
    } | null;
    // Normalize each review score against its own breakdown so measured evidence
    // and its score stay paired regardless of cart item order.
    const rawReviewRisk = merchant
      ? ownProp(merchant, 'review_risk_score')
      : undefined;
    const normalizedReviewRaw = reviewRiskScoreOrNull({
      review_risk_score:
        typeof rawReviewRisk === 'number' || typeof rawReviewRisk === 'string'
          ? rawReviewRisk
          : null,
      review_risk_breakdown: breakdown,
    });
    const normalizedReview =
      normalizedReviewRaw !== null
        ? normalizeFiniteNumber(normalizedReviewRaw)
        : null;
    const rawRisk = merchant ? ownProp(merchant, 'risk_score') : undefined;
    const risk =
      typeof rawRisk === 'number' && Number.isFinite(rawRisk)
        ? normalizeFiniteNumber(rawRisk)
        : null;
    const pricingRiskScore = merchant
      ? (resolveMerchantPricingRisk(merchant)?.score ?? null)
      : null;
    const hasBaitWarning = merchant
      ? ownProp(merchant, 'bait_price_warning') === true ||
        extractMerchantBaitSignal(rawBreakdown, ownProp(merchant, 'metadata'))
          .hasAnyBaitWarning
      : false;

    let isFakeSale = false;
    if (median > 0) {
      const validOrig = normalizeOfferOriginalPrice(
        offer.price_current,
        offer.price_original
      );
      if (validOrig && validOrig > offer.price_current) {
        const fakeMarkupPct = Number(
          (((validOrig - median) / median) * 100).toFixed(1)
        );
        if (
          fakeMarkupPct >= FAKE_MARKUP_THRESHOLD_PCT &&
          offer.price_current >= median
        ) {
          isFakeSale = true;
        }
      }
    }

    if (
      !isFakeSale &&
      !trapCountedForProduct &&
      radarFakeTrap &&
      ((identity.merchantId &&
        radarFakeTrap.merchantId === identity.merchantId) ||
        (!identity.merchantId &&
          radarFakeTrap.platform.toLowerCase() === identity.platform &&
          radarFakeTrap.merchantName.toLowerCase() ===
            identity.merchantName.toLowerCase()))
    ) {
      isFakeSale = true;
      trapCountedForProduct = true;
    }

    const prev = acc.get(identity.internalKey);
    if (prev) {
      prev.cartOfferCount += 1;
      if (isFakeSale) prev.cartFakeDiscountCount += 1;
      prev.isOfficial = prev.isOfficial && isOfficial;
      if (dosafe !== null) {
        prev.dosafeRiskScore =
          prev.dosafeRiskScore === null
            ? dosafe
            : Math.max(prev.dosafeRiskScore, dosafe);
      }
      if (pricingRiskScore !== null) {
        prev.pricingRiskScore =
          prev.pricingRiskScore === null
            ? pricingRiskScore
            : Math.max(prev.pricingRiskScore, pricingRiskScore);
      }
      if (hasBaitWarning) {
        prev.hasBaitWarning = true;
      }
      if (
        normalizedReview !== null &&
        (prev.reviewRiskScore === null ||
          normalizedReview > prev.reviewRiskScore)
      ) {
        prev.reviewRiskScore = normalizedReview;
        prev.reviewRiskBreakdown = breakdown;
      }
      if (risk !== null) {
        prev.riskScore =
          prev.riskScore === null ? risk : Math.max(prev.riskScore, risk);
      }
    } else {
      acc.set(identity.internalKey, {
        internalKey: identity.internalKey,
        storeKey: identity.storeKey,
        merchantId: identity.merchantId,
        merchantName: identity.merchantName,
        platform: identity.platform,
        isOfficial,
        dosafeRiskScore: dosafe,
        pricingRiskScore,
        hasBaitWarning,
        reviewRiskScore: normalizedReview,
        reviewRiskBreakdown: normalizedReview !== null ? breakdown : null,
        riskScore: risk,
        cartOfferCount: 1,
        cartFakeDiscountCount: isFakeSale ? 1 : 0,
      });
    }
  }
}

type MerchantBadgeAuditScope = 'merchant_wide' | 'cart_only_unverified';

export interface ComboCartApiMerchantBadge extends MerchantTrustBadgeResult {
  storeKey: string;
  merchantId: string | null;
  merchantName: string;
  platform: string;
  auditScope: MerchantBadgeAuditScope;
  cartOfferCount: number;
  cartFakeDiscountCount: number;
  pricingRiskScore?: number | null;
}

export interface ComboCartApiSelectedAllocation extends ComboCartSelectedAllocation {
  display_name: string;
}

export interface ComboCartApiStoreGroup extends Omit<
  ComboCartStoreGroup,
  'items'
> {
  items: ComboCartApiSelectedAllocation[];
  trustBadge: ComboCartApiMerchantBadge;
}

export interface ComboCartApiPlan extends Omit<
  ComboCartPlan,
  'allocations' | 'storeGroups'
> {
  allocations: ComboCartApiSelectedAllocation[];
  storeGroups: ComboCartApiStoreGroup[];
}

interface ComboCartItemSummary {
  requestedSlug: string;
  resolvedSlug: string | null;
  itemSlug: string | null;
  masterProductId: string | null;
  name: string;
  display_name: string;
  brand: string | null;
  categorySlug: CanonicalCategorySlug | null;
  productHref: string | null;
  sizeRequired: boolean;
  retiredVariant: boolean;
  found: boolean;
  offerCount: number;
  dealRadar: ReturnType<typeof radarExportFields> | null;
}

interface ComboCartOrchestrationData {
  query: ParsedComboCartQuery;
  items: ComboCartItemSummary[];
  missingSlugs: string[];
  singleStoreBest: ComboCartApiPlan | null;
  multiStoreOptimal: ComboCartApiPlan | null;
  savingsVsSingleStoreVnd: number;
  savingsVsSingleStorePct: number;
  cheapestPerItemSubtotalVnd: number | null;
  uncoveredSlugs: string[];
  merchantBadges: ComboCartApiMerchantBadge[];
  diagnostics: ComboCartDiagnostics;
}

export type ComboCartOrchestrationResult =
  | {
      ok: true;
      data: ComboCartOrchestrationData;
      degraded?: boolean;
      masterUpdatedAtById: Record<string, string | null>;
      offerObservedAtByAllocationKey?: Record<string, string | null>;
      itemOfferPriceObservedAtBySlug?: Record<string, string | null>;
    }
  | {
      ok: false;
      code: 'INVALID_QUERY';
      error: string;
    };

function groupLookupKey(
  group: Pick<ComboCartStoreGroup, 'merchantId' | 'storeKey'>
): string {
  return group.merchantId ? `id:${group.merchantId}` : group.storeKey;
}

function enrichComboAllocation(
  alloc: ComboCartSelectedAllocation,
  displayNameByRequestedSlug: ReadonlyMap<string, string>
): ComboCartApiSelectedAllocation {
  return {
    ...alloc,
    display_name:
      displayNameByRequestedSlug.get(alloc.itemSlug) ?? alloc.itemName,
  };
}

function attachTrustBadgesToPlan(
  plan: ComboCartPlan | null,
  badgesByInternalKey: ReadonlyMap<string, ComboCartApiMerchantBadge>,
  displayNameByRequestedSlug: ReadonlyMap<string, string>
): ComboCartApiPlan | null {
  if (!plan) return null;
  return {
    ...plan,
    allocations: plan.allocations.map((alloc) =>
      enrichComboAllocation(alloc, displayNameByRequestedSlug)
    ),
    storeGroups: plan.storeGroups.map((group) => {
      const items = group.items.map((alloc) =>
        enrichComboAllocation(alloc, displayNameByRequestedSlug)
      );
      const found = badgesByInternalKey.get(groupLookupKey(group));
      if (found) {
        return { ...group, items, trustBadge: found };
      }
      const fallbackBadge = evaluateMerchantTrustBadge({
        risk_score: group.riskScore,
        is_official: group.isOfficial,
        offerCount: group.itemCount,
        activeFakeDiscountCount: null,
      });
      return {
        ...group,
        items,
        trustBadge: {
          ...fallbackBadge,
          storeKey: group.storeKey,
          merchantId: group.merchantId,
          merchantName: group.merchantName,
          platform: group.platform,
          auditScope: 'cart_only_unverified',
          cartOfferCount: group.itemCount,
          cartFakeDiscountCount: 0,
          pricingRiskScore: null,
        },
      };
    }),
  };
}

function normalizeQueryOptions(
  rawInput: unknown
): { ok: true; value: ParsedComboCartQuery } | { ok: false; error: string } {
  if (!isPlainRecord(rawInput)) {
    return {
      ok: false,
      error: `Provide between ${COMBO_CART_MIN_ITEMS} and ${COMBO_CART_MAX_ITEMS} unique product slugs.`,
    };
  }
  const rawItems = ownProp(rawInput, 'items');
  if (!safeIsArray(rawItems)) {
    return {
      ok: false,
      error: `Provide between ${COMBO_CART_MIN_ITEMS} and ${COMBO_CART_MAX_ITEMS} unique product slugs.`,
    };
  }
  const itemsLength = safeArrayLength(rawItems);
  if (itemsLength > MAX_SAFE_ITEMS) {
    return {
      ok: false,
      error: 'Invalid product slug in items.',
    };
  }
  let ownItemKeys: string[];
  try {
    ownItemKeys = Object.keys(rawItems);
  } catch {
    return {
      ok: false,
      error: 'Invalid product slug in items.',
    };
  }
  let numericKeyCount = 0;
  for (let k = 0; k < ownItemKeys.length; k += 1) {
    if (isArrayIndexKey(ownItemKeys[k]!, itemsLength)) {
      numericKeyCount += 1;
    }
  }
  if (numericKeyCount !== itemsLength) {
    return {
      ok: false,
      error: 'Invalid product slug in items.',
    };
  }
  const uniqueSlugs: string[] = [];
  const seenLower = new Set<string>();
  for (let i = 0; i < itemsLength; i += 1) {
    let part: unknown;
    try {
      if (!Object.hasOwn(rawItems, i)) {
        return {
          ok: false,
          error: 'Invalid product slug in items.',
        };
      }
      part = rawItems[i];
    } catch {
      return {
        ok: false,
        error: 'Invalid product slug in items.',
      };
    }
    if (typeof part !== 'string' || HAS_LONE_SURROGATE_RE.test(part)) {
      return {
        ok: false,
        error: 'Invalid product slug in items.',
      };
    }
    const token = trimEdgeControlAndWhitespace(part);
    if (!isSafeComboSlugToken(token)) {
      return {
        ok: false,
        error: 'Invalid product slug in items.',
      };
    }
    const lower = token.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    uniqueSlugs.push(token);
  }

  if (
    uniqueSlugs.length < COMBO_CART_MIN_ITEMS ||
    uniqueSlugs.length > COMBO_CART_MAX_ITEMS
  ) {
    return {
      ok: false,
      error: `Provide between ${COMBO_CART_MIN_ITEMS} and ${COMBO_CART_MAX_ITEMS} unique product slugs.`,
    };
  }

  const rawMinTrust = ownProp(rawInput, 'minTrust');
  const minTrust =
    typeof rawMinTrust === 'number' && Number.isFinite(rawMinTrust)
      ? Math.max(0, Math.min(100, rawMinTrust))
      : COMBO_CART_DEFAULT_MIN_TRUST;

  const rawMaxStores = ownProp(rawInput, 'maxStores');
  const maxStores =
    typeof rawMaxStores === 'number' && Number.isSafeInteger(rawMaxStores)
      ? Math.max(
          COMBO_CART_MIN_MAX_STORES,
          Math.min(COMBO_CART_MAX_MAX_STORES, rawMaxStores)
        )
      : COMBO_CART_DEFAULT_MAX_STORES;

  const rawShippingVnd = ownProp(rawInput, 'shippingVnd');
  const shippingVnd =
    typeof rawShippingVnd === 'number' && Number.isSafeInteger(rawShippingVnd)
      ? Math.max(0, Math.min(COMBO_CART_MAX_SHIPPING_VND, rawShippingVnd))
      : COMBO_CART_DEFAULT_SHIPPING_VND;

  const rawOfficialOnly = ownProp(rawInput, 'officialOnly');
  const rawLocale = ownProp(rawInput, 'locale');

  return {
    ok: true,
    value: {
      items: uniqueSlugs,
      officialOnly: rawOfficialOnly === true,
      minTrust: minTrust === 0 ? 0 : minTrust,
      maxStores,
      shippingVnd: shippingVnd === 0 ? 0 : shippingVnd,
      locale: normalizeRateLocale(
        typeof rawLocale === 'string' ? rawLocale : null
      ),
    },
  };
}

/**
 * Shared server-only orchestration for combo cart optimization and live
 * merchant-wide `verified_safe` audit badges. Used by both
 * `GET /api/v1/rate/combo-cart` and MCP `optimize_combo_cart`.
 */
export async function executeComboCartOptimization(
  input: {
    items: readonly string[];
    officialOnly?: boolean;
    minTrust?: number;
    maxStores?: number;
    shippingVnd?: number;
    locale?: string | null;
  },
  readers?: ComboCartDataReaders
): Promise<ComboCartOrchestrationResult> {
  const normalized = normalizeQueryOptions(input);
  if (!normalized.ok) {
    return {
      ok: false,
      code: 'INVALID_QUERY',
      error: normalized.error,
    };
  }

  const {
    items: requestedSlugs,
    officialOnly,
    minTrust,
    maxStores,
    shippingVnd,
    locale,
  } = normalized.value;

  const injectedResolveWatchlistSlugResult = resolveObjectMethod<
    NonNullable<ComboCartDataReaders['resolveWatchlistSlugResult']>
  >(readers, 'resolveWatchlistSlugResult');
  const isDefaultResolveWatchlistSlugResult = (() => {
    if (!readers || typeof readers !== 'object' || safeIsArray(readers)) {
      return false;
    }
    try {
      const desc = Object.getOwnPropertyDescriptor(
        readers,
        'resolveWatchlistSlugResult'
      );
      return (
        Boolean(desc) &&
        'value' in desc! &&
        desc!.value === resolveWatchlistSlugResult
      );
    } catch {
      return false;
    }
  })();
  const isCustomResolveWatchlistSlugResult =
    injectedResolveWatchlistSlugResult !== null &&
    !isDefaultResolveWatchlistSlugResult;
  const injectedResolveWatchlistSlug = resolveObjectMethod<
    NonNullable<ComboCartDataReaders['resolveWatchlistSlug']>
  >(readers, 'resolveWatchlistSlug');
  const injectedResolveCompareTokenTarget = resolveObjectMethod<
    NonNullable<ComboCartDataReaders['resolveCompareTokenTarget']>
  >(readers, 'resolveCompareTokenTarget');
  let itemResolutionDegraded = false;
  const resolveWatchlistSlugFn = async (
    slug: string
  ): Promise<WatchlistSlugTarget | null> => {
    if (injectedResolveWatchlistSlugResult) {
      try {
        const rawResult: unknown =
          await injectedResolveWatchlistSlugResult(slug);
        if (!isPlainRecord(rawResult)) {
          itemResolutionDegraded = true;
          return null;
        }
        const degradedProp = tryReadOwnProp(rawResult, 'degraded');
        const targetProp = tryReadOwnProp(rawResult, 'target');
        if (
          !degradedProp.ok ||
          !targetProp.ok ||
          typeof degradedProp.value !== 'boolean'
        ) {
          itemResolutionDegraded = true;
          return null;
        }
        if (degradedProp.value) {
          itemResolutionDegraded = true;
        }
        return normalizeWatchlistSlugTarget(targetProp.value);
      } catch (err) {
        let isMissingSchema = false;
        try {
          isMissingSchema = err instanceof ItemModelUnavailableError;
        } catch {
          isMissingSchema = false;
        }
        if (!isMissingSchema) {
          itemResolutionDegraded = true;
        }
        return null;
      }
    }
    if (injectedResolveWatchlistSlug) {
      try {
        return normalizeWatchlistSlugTarget(
          await injectedResolveWatchlistSlug(slug)
        );
      } catch (err) {
        let isMissingSchema = false;
        try {
          isMissingSchema = err instanceof ItemModelUnavailableError;
        } catch {
          isMissingSchema = false;
        }
        if (!isMissingSchema) {
          itemResolutionDegraded = true;
        }
        return null;
      }
    }
    const result = await resolveWatchlistSlugResult(slug);
    if (result.degraded) {
      itemResolutionDegraded = true;
    }
    return normalizeWatchlistSlugTarget(result.target);
  };
  const defaultResolveComparePinFn = async (
    rawToken: string
  ): Promise<{ variantSlug: string | null; itemId: string | null } | null> => {
    const result = await resolveCompareTargetsResult([rawToken]);
    if (result.degraded) {
      itemResolutionDegraded = true;
    }
    const resolved = result.targets;
    return resolved && resolved.length > 0 ? (resolved[0] ?? null) : null;
  };
  const resolveComparePinFn =
    injectedResolveCompareTokenTarget ??
    (injectedResolveWatchlistSlug || isCustomResolveWatchlistSlugResult
      ? null
      : defaultResolveComparePinFn);
  const resolvePinnedWatchlistTarget = async (
    pinnedToken: string
  ): Promise<WatchlistSlugTarget | null> => {
    const directWatchlist = await resolveWatchlistSlugFn(pinnedToken);
    if (directWatchlist !== null) {
      return directWatchlist;
    }
    if (!resolveComparePinFn) {
      return null;
    }
    let pinResolved: unknown = null;
    try {
      pinResolved = await resolveComparePinFn(pinnedToken);
    } catch {
      itemResolutionDegraded = true;
      pinResolved = null;
    }
    if (!isPlainRecord(pinResolved)) {
      return null;
    }
    const resolvedVariantSlug = readSafeMasterSlug(
      ownProp(pinResolved, 'variantSlug')
    );
    if (!resolvedVariantSlug || resolvedVariantSlug.includes('@')) {
      return null;
    }
    const watchlistForVariant =
      await resolveWatchlistSlugFn(resolvedVariantSlug);
    if (watchlistForVariant !== null) {
      return watchlistForVariant;
    }
    return {
      variantSlug: resolvedVariantSlug,
      itemSlug: resolvedVariantSlug,
      itemCategoryId: null,
      sizeRequired: false,
    };
  };
  const getMasterBySlugFn =
    resolveObjectMethod<
      NonNullable<ComboCartDataReaders['getCachedMasterProductBySlug']>
    >(readers, 'getCachedMasterProductBySlug') ?? getCachedMasterProductBySlug;
  const getOffersBatchFn =
    resolveObjectMethod<
      NonNullable<ComboCartDataReaders['getMasterProductOffersBatch']>
    >(readers, 'getMasterProductOffersBatch') ?? getMasterProductOffersBatch;
  const getMerchantProfileFn =
    resolveObjectMethod<
      NonNullable<ComboCartDataReaders['getCachedMerchantProfileById']>
    >(readers, 'getCachedMerchantProfileById') ?? getCachedMerchantProfileById;
  const getCachedCategorySlugFn =
    resolveObjectMethod<
      NonNullable<ComboCartDataReaders['getCachedCategorySlugById']>
    >(readers, 'getCachedCategorySlugById') ?? getCachedCategorySlugById;
  const getCategorySlugUncachedFn =
    resolveObjectMethod<
      NonNullable<ComboCartDataReaders['getCategorySlugByIdUncached']>
    >(readers, 'getCategorySlugByIdUncached') ??
    defaultGetCategorySlugByIdUncached;

  const resolvedTargets = await Promise.all(
    requestedSlugs.map(async (requestedSlug) => {
      const mmPin: MillimeterScopePin | null = requestedSlug.includes('@')
        ? parseMillimeterScopePin(requestedSlug)
        : null;
      const specPin: McpSpecScopePin | null =
        !mmPin && requestedSlug.includes('@')
          ? parseMcpSpecScopePin(requestedSlug)
          : null;
      if (mmPin) {
        const lookupSlug = mmPin.baseSlug;
        const baseCarriesMm = slugCarriesMillimeterSize(
          lookupSlug,
          mmPin.mmSize
        );
        const baseTarget = baseCarriesMm
          ? normalizeWatchlistSlugTarget(
              await resolveWatchlistSlugFn(lookupSlug)
            )
          : null;
        const baseMatchesExactOrMm =
          baseTarget !== null &&
          (baseTarget.variantSlug.toLowerCase() === lookupSlug.toLowerCase() ||
            (baseTarget.itemSlug.toLowerCase() === lookupSlug.toLowerCase() &&
              slugCarriesMillimeterSize(baseTarget.variantSlug, mmPin.mmSize)));
        let directCarriesMm = false;
        let target = baseMatchesExactOrMm ? baseTarget : null;
        if (!target) {
          const fallbackBaseTarget =
            baseTarget ??
            normalizeWatchlistSlugTarget(
              await resolveWatchlistSlugFn(lookupSlug)
            );
          const canResolvePinAgainstItem =
            fallbackBaseTarget === null ||
            fallbackBaseTarget.itemSlug.toLowerCase() ===
              lookupSlug.toLowerCase();
          if (canResolvePinAgainstItem) {
            const directTarget =
              await resolvePinnedWatchlistTarget(requestedSlug);
            directCarriesMm =
              directTarget !== null &&
              slugCarriesMillimeterSize(directTarget.variantSlug, mmPin.mmSize);
            if (directCarriesMm) {
              target = directTarget;
            }
          }
          if (!target) {
            target = fallbackBaseTarget;
          }
        }
        const isRetiredVariantSubstitution =
          target !== null &&
          target.sizeRequired &&
          target.itemSlug.toLowerCase() !== lookupSlug.toLowerCase() &&
          target.variantSlug.toLowerCase() !== lookupSlug.toLowerCase() &&
          !directCarriesMm;
        const master = isRetiredVariantSubstitution
          ? null
          : normalizeMasterProductRecord(
              await getMasterBySlugFn(target?.variantSlug ?? lookupSlug)
            );
        return {
          requestedSlug,
          mmPin,
          specPin: null,
          target,
          isRetiredVariantSubstitution,
          master,
        };
      }
      if (specPin) {
        const lookupSlug = specPin.baseSlug;
        const baseTarget = normalizeWatchlistSlugTarget(
          await resolveWatchlistSlugFn(lookupSlug)
        );
        const baseMatchesExactOrSpec =
          baseTarget !== null &&
          shouldPreferDirectBaseVariantForSpecPin(
            lookupSlug,
            baseTarget.variantSlug,
            specPin
          );
        let matchedPinVariant = false;
        let target = baseMatchesExactOrSpec ? baseTarget : null;
        const canResolvePinAgainstItem =
          baseTarget === null ||
          baseTarget.itemSlug.toLowerCase() === lookupSlug.toLowerCase();
        if (!target && canResolvePinAgainstItem) {
          const directTarget =
            await resolvePinnedWatchlistTarget(requestedSlug);
          if (
            directTarget !== null &&
            slugSatisfiesMcpSpecPin(directTarget.variantSlug, specPin)
          ) {
            target = directTarget;
            matchedPinVariant = true;
          }
          if (!target && specPin.storageGb !== null) {
            const storageKey =
              specPin.storageGb >= 1024 && specPin.storageGb % 1024 === 0
                ? `${specPin.storageGb / 1024}tb`
                : `${specPin.storageGb}gb`;
            const storageTarget = await resolvePinnedWatchlistTarget(
              `${lookupSlug}@${storageKey}`
            );
            if (
              storageTarget !== null &&
              slugMatchesStorageFallbackForSpecPin(
                storageTarget.variantSlug,
                storageKey,
                specPin
              )
            ) {
              target = storageTarget;
              matchedPinVariant = true;
            }
          }
          if (!target && specPin.mmSize !== null) {
            const mmKey = `${specPin.mmSize}mm`;
            const mmTarget = await resolvePinnedWatchlistTarget(
              `${lookupSlug}@${mmKey}`
            );
            if (
              mmTarget !== null &&
              slugMatchesStorageFallbackForSpecPin(
                mmTarget.variantSlug,
                mmKey,
                specPin
              )
            ) {
              target = mmTarget;
              matchedPinVariant = true;
            }
          }
        }
        if (!target) {
          target = baseTarget;
        }
        const isRetiredVariantSubstitution =
          target !== null &&
          target.sizeRequired &&
          target.itemSlug.toLowerCase() !== lookupSlug.toLowerCase() &&
          target.variantSlug.toLowerCase() !== lookupSlug.toLowerCase() &&
          !matchedPinVariant;
        const master = isRetiredVariantSubstitution
          ? null
          : normalizeMasterProductRecord(
              await getMasterBySlugFn(target?.variantSlug ?? lookupSlug)
            );
        return {
          requestedSlug,
          mmPin: null,
          specPin,
          target,
          isRetiredVariantSubstitution,
          master,
        };
      }
      const isLegacyAtPin = requestedSlug.includes('@');
      const directTarget = isLegacyAtPin
        ? await resolvePinnedWatchlistTarget(requestedSlug)
        : normalizeWatchlistSlugTarget(
            await resolveWatchlistSlugFn(requestedSlug)
          );
      const lookupSlug = isLegacyAtPin
        ? requestedSlug.slice(0, requestedSlug.indexOf('@'))
        : requestedSlug;
      const target = directTarget;
      // Never substitute another live variant's offers for a retired variant
      // slug; require explicit size selection instead while preserving Item
      // slug default-variant resolution.
      const isRetiredVariantSubstitution =
        target !== null &&
        target.sizeRequired &&
        target.itemSlug.toLowerCase() !== lookupSlug.toLowerCase() &&
        target.variantSlug.toLowerCase() !== lookupSlug.toLowerCase();
      const master = isRetiredVariantSubstitution
        ? null
        : normalizeMasterProductRecord(
            await getMasterBySlugFn(target?.variantSlug ?? lookupSlug)
          );
      return {
        requestedSlug,
        mmPin: null,
        specPin: null,
        target,
        isRetiredVariantSubstitution,
        master,
      };
    })
  );

  const seenMasterIds = new Set<string>();
  const masterUpdatedAtById: Record<string, string | null> = Object.create(
    null
  ) as Record<string, string | null>;
  for (const entry of resolvedTargets) {
    if (!entry.master) continue;
    if (seenMasterIds.has(entry.master.id)) {
      return {
        ok: false,
        code: 'INVALID_QUERY',
        error: 'Requested slugs resolve to duplicate products.',
      };
    }
    seenMasterIds.add(entry.master.id);
    setSafeOwnProperty(
      masterUpdatedAtById as Record<string, unknown>,
      entry.master.id,
      typeof entry.master.updated_at === 'string'
        ? entry.master.updated_at
        : null
    );
  }

  const validMasters = resolvedTargets
    .map((r) => r.master)
    .filter((m): m is MasterProduct => m !== null);
  const itemCategoryIds = Array.from(
    new Set(
      resolvedTargets
        .flatMap((r) => [r.target?.itemCategoryId, r.master?.category_id])
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    )
  );

  const [rawOffersByMaster, itemCategorySlugsResult] = await Promise.all([
    validMasters.length > 0
      ? getOffersBatchFn(validMasters.map((m) => m.id))
      : Promise.resolve(new Map<string, MerchantOffer[]>()),
    resolveItemCategorySlugs(
      itemCategoryIds,
      getCachedCategorySlugFn,
      getCategorySlugUncachedFn
    ),
  ]);
  const itemCategorySlugs = itemCategorySlugsResult.slugs;
  const offersByMaster = normalizeOffersByMasterMap(rawOffersByMaster);

  const resolvedCategorySlugById = new Map<string, string>();
  for (const [id, slug] of itemCategorySlugs) {
    if (typeof slug === 'string') {
      resolvedCategorySlugById.set(id, slug);
    }
  }

  const missingSlugs: string[] = [];
  const merchantAuditByInternalKey = new Map<string, AggregatedMerchantAudit>();
  const optimizerItems: ComboCartItemInput[] = [];
  const itemSummaries: ComboCartItemSummary[] = [];
  const displayNameByRequestedSlug = new Map<string, string>();
  const offerObservedAtByAllocationKey: Record<string, string | null> =
    Object.create(null) as Record<string, string | null>;
  const itemOfferPriceObservedAtBySlug: Record<string, string | null> =
    Object.create(null) as Record<string, string | null>;

  for (const entry of resolvedTargets) {
    if (!entry.master) {
      missingSlugs.push(entry.requestedSlug);
      displayNameByRequestedSlug.set(entry.requestedSlug, entry.requestedSlug);
      optimizerItems.push({
        slug: entry.requestedSlug,
        name: entry.requestedSlug,
        offers: [],
      });
      itemSummaries.push({
        requestedSlug: entry.requestedSlug,
        resolvedSlug: null,
        itemSlug: entry.target?.itemSlug ?? null,
        masterProductId: null,
        name: entry.requestedSlug,
        display_name: entry.requestedSlug,
        brand: null,
        categorySlug: null,
        productHref:
          entry.isRetiredVariantSubstitution && entry.target
            ? resolveRetiredItemHref(entry.target, itemCategorySlugs)
            : null,
        sizeRequired: entry.isRetiredVariantSubstitution,
        retiredVariant: entry.isRetiredVariantSubstitution,
        found: false,
        offerCount: 0,
        dealRadar: null,
      });
      continue;
    }

    const master = entry.master;
    const unscopedOffers = offersByMaster.get(master.id) ?? [];
    let rawOffers = unscopedOffers;
    if (entry.mmPin) {
      const mmScoped = scopeOffersByMillimeterPin({
        product: master,
        offers: unscopedOffers,
        pin: entry.mmPin,
      });
      if (!mmScoped.matches) {
        missingSlugs.push(entry.requestedSlug);
        displayNameByRequestedSlug.set(
          entry.requestedSlug,
          entry.requestedSlug
        );
        optimizerItems.push({
          slug: entry.requestedSlug,
          name: entry.requestedSlug,
          offers: [],
        });
        itemSummaries.push({
          requestedSlug: entry.requestedSlug,
          resolvedSlug: null,
          itemSlug: entry.target?.itemSlug ?? null,
          masterProductId: null,
          name: entry.requestedSlug,
          display_name: entry.requestedSlug,
          brand: null,
          categorySlug: null,
          productHref: null,
          sizeRequired: false,
          retiredVariant: false,
          found: false,
          offerCount: 0,
          dealRadar: null,
        });
        continue;
      }
      rawOffers = mmScoped.scopedOffers;
    } else if (entry.specPin) {
      const specScoped = scopeOffersByMcpSpecPin({
        product: master,
        offers: unscopedOffers,
        pin: entry.specPin,
      });
      if (!specScoped.matches) {
        missingSlugs.push(entry.requestedSlug);
        displayNameByRequestedSlug.set(
          entry.requestedSlug,
          entry.requestedSlug
        );
        optimizerItems.push({
          slug: entry.requestedSlug,
          name: entry.requestedSlug,
          offers: [],
        });
        itemSummaries.push({
          requestedSlug: entry.requestedSlug,
          resolvedSlug: null,
          itemSlug: entry.target?.itemSlug ?? null,
          masterProductId: null,
          name: entry.requestedSlug,
          display_name: entry.requestedSlug,
          brand: null,
          categorySlug: null,
          productHref: null,
          sizeRequired: false,
          retiredVariant: false,
          found: false,
          offerCount: 0,
          dealRadar: null,
        });
        continue;
      }
      rawOffers = specScoped.scopedOffers;
    }
    const categorySlug = getMasterProductCategorySlug(
      master,
      resolvedCategorySlugById
    );
    const displayNames = buildLocalizedDisplayNames(master, { categorySlug });
    const displayName = formatProductDisplayTitle(master, locale, {
      categorySlug,
    });
    displayNameByRequestedSlug.set(entry.requestedSlug, displayName);
    const targetCategorySlug = entry.target?.itemCategoryId
      ? itemCategorySlugs.get(entry.target.itemCategoryId)
      : undefined;
    const isTargetIneligible =
      typeof targetCategorySlug === 'string' &&
      (isOrganizationCategorySlug(targetCategorySlug) ||
        isPlaceCategorySlug(targetCategorySlug) ||
        resolveListingPriceCurrency(
          Object.assign(Object.create(null), {
            categorySlug: targetCategorySlug,
          })
        ) === 'PCT');
    const isIneligible =
      master.entity_type === 'organization' ||
      master.entity_type === 'place' ||
      isOrganizationCategorySlug(categorySlug) ||
      isPlaceCategorySlug(categorySlug) ||
      resolveListingPriceCurrency(
        Object.assign(Object.create(null), {
          categorySlug,
          master,
        })
      ) === 'PCT' ||
      rawOffers.some(
        (offer) =>
          resolveListingPriceCurrency(
            Object.assign(Object.create(null), {
              currency: offer.currency,
            })
          ) === 'PCT'
      ) ||
      isTargetIneligible;

    if (isIneligible) {
      missingSlugs.push(entry.requestedSlug);
      optimizerItems.push({
        slug: entry.requestedSlug,
        name: master.name,
        offers: [],
      });
      itemSummaries.push({
        requestedSlug: entry.requestedSlug,
        resolvedSlug: master.slug,
        itemSlug: entry.target?.itemSlug ?? null,
        masterProductId: master.id,
        name: master.name,
        display_name: displayName,
        ...(displayNames ? { displayNames } : {}),
        brand: master.brand ?? null,
        categorySlug,
        productHref: resolveComboItemHref(
          master,
          entry.target,
          itemCategorySlugs,
          resolvedCategorySlugById
        ),
        sizeRequired: Boolean(entry.target?.sizeRequired),
        retiredVariant: false,
        found: false,
        offerCount: 0,
        dealRadar: null,
      });
      continue;
    }

    const publicOffers = rawOffers.map(withPublicOfferReviewRisk);
    const radarSignal = computeProductRadarSignal(master, publicOffers);

    const inStockValid = publicOffers.filter(
      (o) =>
        isOfferCurrent(o) &&
        !isOfferNonNew(o) &&
        typeof o.price_current === 'number' &&
        Number.isSafeInteger(o.price_current) &&
        o.price_current >= 1 &&
        o.price_current <= MAX_VALID_VND_PRICE
    );
    const baitIds = implausiblyLowOfferIds(inStockValid);
    const itemIndex = optimizerItems.length;
    const requestedSlugKey = entry.requestedSlug.toLowerCase();

    const extractComboOfferFreshnessIso = (
      candidateOffer: MerchantOffer
    ): string | null => {
      if (!isPlainRecord(candidateOffer)) {
        const direct = resolveNewestFreshnessIso([candidateOffer.observed_at]);
        return direct === DATA_FRESHNESS_UNKNOWN ? null : direct;
      }
      const explicitObservation = resolveNewestFreshnessIso([
        ownProp(candidateOffer, 'price_observed_at'),
        ownProp(candidateOffer, 'observed_at'),
        ownProp(candidateOffer, 'last_crawled_at'),
      ]);
      if (explicitObservation !== DATA_FRESHNESS_UNKNOWN) {
        return explicitObservation;
      }
      const fallbackUpdated = resolveNewestFreshnessIso([
        ownProp(candidateOffer, 'updated_at'),
      ]);
      return fallbackUpdated === DATA_FRESHNESS_UNKNOWN
        ? null
        : fallbackUpdated;
    };

    for (let idx = 0; idx < inStockValid.length; idx += 1) {
      const offer = inStockValid[idx]!;
      const identity = resolveComboStoreIdentity(
        offer,
        `offer-${itemIndex}-${idx + 1}`
      );
      const offerIso = extractComboOfferFreshnessIso(offer);
      const allocKey = `${requestedSlugKey}::${identity.offerId}`;
      const existingIso = safeGetOwn(offerObservedAtByAllocationKey, allocKey);
      const mergedIso = resolveNewestFreshnessIso([existingIso, offerIso]);
      setSafeOwnProperty(
        offerObservedAtByAllocationKey as Record<string, unknown>,
        allocKey,
        mergedIso === DATA_FRESHNESS_UNKNOWN ? null : mergedIso
      );
    }

    const plausibleItemOffers = plausibleOffers(inStockValid);
    let latestItemOfferIso = DATA_FRESHNESS_UNKNOWN;
    for (let idx = 0; idx < plausibleItemOffers.length; idx += 1) {
      const offerIso = extractComboOfferFreshnessIso(plausibleItemOffers[idx]!);
      if (offerIso) {
        latestItemOfferIso = resolveNewestFreshnessIso([
          latestItemOfferIso,
          offerIso,
        ]);
      }
    }
    setSafeOwnProperty(
      itemOfferPriceObservedAtBySlug as Record<string, unknown>,
      requestedSlugKey,
      latestItemOfferIso === DATA_FRESHNESS_UNKNOWN ? null : latestItemOfferIso
    );

    accumulateMerchantSignals(
      publicOffers,
      radarSignal.fakeSaleTrap
        ? {
            merchantId: radarSignal.fakeSaleTrap.merchantId,
            merchantName: radarSignal.fakeSaleTrap.merchantName,
            platform: radarSignal.fakeSaleTrap.platform,
          }
        : null,
      merchantAuditByInternalKey
    );

    optimizerItems.push({
      slug: entry.requestedSlug,
      name: master.name,
      offers: publicOffers,
      implausiblyLowOfferIds: baitIds,
    });

    itemSummaries.push({
      requestedSlug: entry.requestedSlug,
      resolvedSlug: master.slug,
      itemSlug: entry.target?.itemSlug ?? null,
      masterProductId: master.id,
      name: master.name,
      display_name: displayName,
      ...(displayNames ? { displayNames } : {}),
      brand: master.brand ?? null,
      categorySlug,
      productHref: resolveComboItemHref(
        master,
        entry.target,
        itemCategorySlugs,
        resolvedCategorySlugById
      ),
      sizeRequired: Boolean(entry.target?.sizeRequired),
      retiredVariant: false,
      found: true,
      offerCount: inStockValid.length,
      dealRadar: radarExportFields(radarSignal),
    });
  }

  const optimization = optimizeComboCart(optimizerItems, {
    officialOnly,
    minTrust,
    maxStores,
    shippingVndPerOrder: shippingVnd,
  });

  // Bounded fan-out: only read merchant profiles for stores appearing in Plan A
  // or Plan B (never scan the entire merchant directory).
  const referencedInternalKeys = new Set<string>();
  for (const plan of [
    optimization.singleStoreBest,
    optimization.multiStoreOptimal,
  ]) {
    if (!plan) continue;
    for (const group of plan.storeGroups) {
      referencedInternalKeys.add(groupLookupKey(group));
    }
  }

  const referencedAudits = Array.from(referencedInternalKeys)
    .map((key) => merchantAuditByInternalKey.get(key))
    .filter((agg): agg is AggregatedMerchantAudit => Boolean(agg));

  let merchantProfileDegraded = false;
  const merchantProfiles = await Promise.all(
    referencedAudits.map((agg) =>
      agg.merchantId
        ? Promise.resolve()
            .then(() => getMerchantProfileFn(agg.merchantId!))
            .then((rawProfile) => normalizeProfileListings(rawProfile))
            .catch(() => {
              merchantProfileDegraded = true;
              return null;
            })
        : Promise.resolve(null)
    )
  );
  const degraded =
    itemResolutionDegraded ||
    itemCategorySlugsResult.degraded ||
    merchantProfileDegraded;

  const badgesByInternalKey = new Map<string, ComboCartApiMerchantBadge>();
  const merchantBadges: ComboCartApiMerchantBadge[] = [];

  for (let i = 0; i < referencedAudits.length; i++) {
    const agg = referencedAudits[i]!;
    const profileListings = merchantProfiles[i] ?? null;

    let merchantOfferCount: number;
    let activeFakeDiscountCount: number | null;
    let auditScope: MerchantBadgeAuditScope;

    if (profileListings) {
      const activeListings = profileListings.filter((l) => isOfferCurrent(l));
      merchantOfferCount = activeListings.length;
      const profileFakeCount = activeListings.filter(
        (l) =>
          l.discount_analysis?.verdict === 'fake_discount' ||
          l.discount_analysis?.verdict === 'suspicious_discount'
      ).length;
      // An active listing advertising a strikethrough discount without a
      // resolved verdict (e.g. unclustered cluster_id = null) cannot earn
      // clean merchant-wide discount clearance.
      const hasUnauditedActiveDiscount = activeListings.some((l) => {
        const validOrig = normalizeOfferOriginalPrice(
          l.price_current,
          l.price_original
        );
        const advertisesDiscount =
          (validOrig !== null && validOrig > l.price_current) ||
          (typeof l.price_original === 'number' &&
            Number.isFinite(l.price_original) &&
            l.price_original > Math.max(0, l.price_current));
        const hasVerdict = Boolean(l.discount_analysis?.verdict);
        return advertisesDiscount && !hasVerdict;
      });
      const knownFakeCount = Math.max(
        profileFakeCount,
        agg.cartFakeDiscountCount
      );
      if (knownFakeCount > 0) {
        activeFakeDiscountCount = knownFakeCount;
      } else if (hasUnauditedActiveDiscount) {
        activeFakeDiscountCount = null;
      } else {
        activeFakeDiscountCount = 0;
      }
      auditScope = 'merchant_wide';
    } else {
      merchantOfferCount = agg.cartOfferCount;
      activeFakeDiscountCount =
        agg.cartFakeDiscountCount > 0 ? agg.cartFakeDiscountCount : null;
      auditScope = 'cart_only_unverified';
    }

    const badge = evaluateMerchantTrustBadge({
      dosafe_risk_score: agg.dosafeRiskScore,
      review_risk_score: agg.reviewRiskScore,
      review_risk_breakdown: agg.reviewRiskBreakdown,
      pricing_risk_score: agg.pricingRiskScore,
      bait_price_signal: agg.hasBaitWarning
        ? { hasAnyBaitWarning: true }
        : null,
      risk_score: agg.riskScore,
      is_official: agg.isOfficial,
      offerCount: merchantOfferCount,
      activeFakeDiscountCount,
    });

    const fullBadge: ComboCartApiMerchantBadge = {
      storeKey: agg.storeKey,
      merchantId: agg.merchantId,
      merchantName: agg.merchantName,
      platform: agg.platform,
      auditScope,
      cartOfferCount: agg.cartOfferCount,
      cartFakeDiscountCount: agg.cartFakeDiscountCount,
      pricingRiskScore: agg.pricingRiskScore,
      ...badge,
    };
    badgesByInternalKey.set(agg.internalKey, fullBadge);
    merchantBadges.push(fullBadge);
  }

  const singleStoreBest = attachTrustBadgesToPlan(
    optimization.singleStoreBest,
    badgesByInternalKey,
    displayNameByRequestedSlug
  );
  const multiStoreOptimal = attachTrustBadgesToPlan(
    optimization.multiStoreOptimal,
    badgesByInternalKey,
    displayNameByRequestedSlug
  );

  return {
    ok: true,
    degraded,
    masterUpdatedAtById,
    offerObservedAtByAllocationKey,
    itemOfferPriceObservedAtBySlug,
    data: {
      query: normalized.value,
      items: itemSummaries,
      missingSlugs,
      singleStoreBest,
      multiStoreOptimal,
      savingsVsSingleStoreVnd: optimization.savingsVsSingleStoreVnd,
      savingsVsSingleStorePct: optimization.savingsVsSingleStorePct,
      cheapestPerItemSubtotalVnd: optimization.cheapestPerItemSubtotalVnd,
      uncoveredSlugs: optimization.uncoveredSlugs,
      merchantBadges,
      diagnostics: optimization.diagnostics,
    },
  };
}
