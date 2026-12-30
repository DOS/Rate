import 'server-only';
import { cache } from 'react';
import {
  ItemModelUnavailableError,
  MAX_VALID_VND_PRICE,
  RateDataUnavailableError,
  getMasterProductCategorySlug,
  getMasterProductOffersBatch,
  getMasterProducts,
  getRateClient,
  hasDosafeProvenance,
  isCanonicalCategorySlug,
  normalizeOfferOriginalPrice,
  type CanonicalCategorySlug,
  type MasterItemLink,
  type MasterProduct,
  type MerchantOffer,
  type RateItem,
  type RateItemVariant,
} from '../../lib/rate-api';
import { resolveCanonicalItemTarget } from '../../lib/item-page';
import {
  EMPTY_RADAR_SIGNAL,
  buildRadarIndex,
  getRadarSignal,
  type RadarSignal,
} from '../../lib/deal-radar';
import {
  formatListingPrice,
  formatPlainPercent,
  sanitizeCurrencyPriceValue,
} from '../../lib/locale-format';
import {
  KNOWN_LOCAL_DEVICE_IMAGES,
  isNonRetailCategoryOrEntity,
  extractMerchantPricingRisk,
  resolveListingPriceCurrency,
  resolveMerchantPricingRisk,
  resolveMarketplaceAverageRating5,
  usableImageUrls,
} from '../../lib/rate-domain-core';
import { extractMerchantBaitSignal } from '../../lib/merchant-bait-signals';
import {
  isOfferCurrent,
  toOfferAvailability,
} from '../../lib/product-market-stats';
import {
  buildLocalizedDisplayNames,
  type LocalizedDisplayNames,
} from '../../lib/product-display-title';
import { roundScore } from '../../lib/rating-display';
import {
  isNonNewListingTitle,
  normalizeOfferId,
  plausibleOffers,
} from '@repo/shared-data/rules';
import {
  RATE_CACHE_TAGS,
  categoryCacheTag,
  withRateDataCache,
} from './cache-tags';
import { getCachedItemLinksForMastersWithStatus } from './item-directory';
import { getCachedCategorySlugById } from './item-route';
import {
  isMissingSchemaTableError,
  isRateDataUnavailableError,
} from '@/lib/isr-guards';
import {
  DATA_FRESHNESS_UNKNOWN,
  resolveNewestFreshnessIso,
} from './agent-telemetry';
import {
  HAS_CONTROL_CHAR_RE,
  isPlainRecord,
  safeIsArray,
  safeIsError,
} from '@/lib/client-guards';
import { createLogger } from '@/lib/logger';

const log = createLogger('server.rate.deals');
const DEAL_RADAR_CACHE_MAX_BYTES = 1_500_000;

export type DealRadarVerdict =
  'genuine_all_time_low' | 'best_market_deal' | 'inflated_fake_sale';

export type DealRadarRatingSource = 'expert' | 'buyer' | 'marketplace' | 'none';

export interface CrossPlatformDealRadarItem {
  id: string;
  verdict: DealRadarVerdict;
  verdictBadgeVi: string;
  productSlug: string;
  itemSlug?: string;
  variantKey?: string | null;
  productName: string;
  displayNames?: LocalizedDisplayNames;
  brand: string;
  categorySlug: CanonicalCategorySlug;
  productHref: string;
  imageUrl: string | null;
  platform: string;
  merchantId: string;
  merchantName: string;
  isOfficialMall: boolean;
  /** Null for a seller with no score at all (DOS/Rate#1484). */
  merchantRiskScore: number | null;
  offerUrl: string;
  currency?: 'VND' | 'PCT';
  priceCurrent: number;
  priceOriginal: number | null;
  marketMedianPrice: number;
  marketMinPrice: number;
  marketMaxPrice: number;
  savingsVsMedianVnd: number;
  savingsVsMedianPct: number;
  /** Offers behind marketMedianPrice / marketMinPrice (DOS/Rate#1145). */
  marketOfferCount: number;
  claimedDiscountPct: number;
  fakeMarkupPct: number;
  jreviewsScore10: number | null;
  /** Unrounded 0-5 score backing `jreviewsScore10` so consumers round once for 5-star display (DOS/Rate#6884). */
  rawRating5?: number | null;
  /** True provenance of `jreviewsScore10` so consumers never label buyer/marketplace fallbacks as expert ratings. */
  ratingSource?: DealRadarRatingSource;
  explanationVi: string;
  observed_at?: string;
}

export interface CrossPlatformPriceSpreadItem {
  id: string;
  productSlug: string;
  itemSlug?: string;
  variantKey?: string | null;
  productName: string;
  displayNames?: LocalizedDisplayNames;
  brand: string;
  categorySlug: CanonicalCategorySlug;
  productHref: string;
  imageUrl: string | null;
  currency?: 'VND' | 'PCT';
  platformCount: number;
  offerCount: number;
  minPrice: number;
  maxPrice: number;
  medianPrice: number;
  spreadVnd: number;
  spreadPct: number;
  cheapestPlatform: string;
  cheapestMerchantName: string;
  cheapestOfferUrl: string;
  priciestPlatform: string;
  priciestMerchantName: string;
  explanationVi: string;
  observed_at?: string;
}

export interface CrossPlatformDealRadarResponse {
  generatedAt: string;
  categoryFilter: CanonicalCategorySlug | 'all';
  platformFilter?: string;
  totalClustersAnalyzed: number;
  /** Offers (listings), not merchants: one merchant can list several. */
  totalOffersAnalyzed: number;
  /** Distinct merchants behind totalOffersAnalyzed (DOS/Rate#1145). */
  totalMerchantsAnalyzed: number;
  genuineDeals: CrossPlatformDealRadarItem[];
  fakeSaleTraps: CrossPlatformDealRadarItem[];
  priceSpreadLeaders: CrossPlatformPriceSpreadItem[];
}

/** Offers needed before a deal can be called the multi-platform floor. */
const MIN_OFFERS_FOR_ALL_TIME_LOW = 3;
const MAX_SAFE_COPY_DEPTH = 4;
const CLIENT_IN_FILTER_CHUNK_SIZE = 100;
const CLIENT_POSTGREST_PAGE_SIZE = 1000;
const CLIENT_MAX_PAGES_PER_CHUNK = 50;
const MISSING_RPC_CODES = new Set(['PGRST202', '42883', '42P01', 'PGRST205']);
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
const META_POLLUTION_GUARD_KEYS = ['category_slug', 'currency'] as const;

export interface DealRadarSupabaseClient {
  from?: (table: string) => unknown;
  rpc?: (fn: string, params?: unknown) => unknown;
}

export interface DealRadarDeps {
  readonly getMasterProducts?: (params?: {
    categorySlug?: CanonicalCategorySlug;
    minPrice?: number;
    sort?:
      | 'default'
      | 'price_asc'
      | 'price_desc'
      | 'rating_desc'
      | 'merchants_desc'
      | 'newest';
    limit?: number;
  }) => Promise<MasterProduct[]>;
  readonly getMasterProductOffersBatch?: (
    masterIds: readonly string[]
  ) => Promise<ReadonlyMap<string, MerchantOffer[]>>;
  readonly getItemLinksForMasters?: (
    masterIds: readonly string[]
  ) => Promise<ReadonlyMap<string, MasterItemLink>>;
  readonly getCategorySlugById?: () => Promise<ReadonlyMap<string, string>>;
  readonly client?: DealRadarSupabaseClient | null;
  readonly supabase?: DealRadarSupabaseClient | null;
}

interface ResolvedDealRadarDeps {
  hasCustomClient: boolean;
  readClient: () => DealRadarSupabaseClient | null;
  customGetMasterProducts: DealRadarDeps['getMasterProducts'] | null;
  customGetMasterProductOffersBatch:
    DealRadarDeps['getMasterProductOffersBatch'] | null;
  customGetItemLinksForMasters: DealRadarDeps['getItemLinksForMasters'] | null;
  customGetCategorySlugById: DealRadarDeps['getCategorySlugById'] | null;
}

type AnyFn = (...args: never[]) => unknown;

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function stripLoneSurrogates(value: string): string {
  return HAS_LONE_SURROGATE_RE.test(value)
    ? value.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : value;
}

function normalizeFiniteNumber(value: number): number {
  return value === 0 ? 0 : value;
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  if (isUnsafeObjectKey(key)) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(record, key)
      ? record[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function hasOwnIndex(arr: readonly unknown[], index: number): boolean {
  try {
    return Object.prototype.hasOwnProperty.call(arr, index);
  } catch {
    return false;
  }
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

function denseArrayElements(value: unknown, maxItems?: number): unknown[] {
  if (!safeIsArray(value)) return [];
  const length = safeArrayLength(value);
  if (length === 0) return [];
  const hasLimit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 0;
  const limit = hasLimit ? Math.floor(maxItems) : Number.POSITIVE_INFINITY;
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
    let item: unknown;
    try {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      item = value[Number(key)];
    } catch {
      continue;
    }
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function resolveObjectMethod<T extends AnyFn>(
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
    if (Object.prototype.hasOwnProperty.call(target, methodName)) {
      const candidate = (target as Record<string, unknown>)[methodName];
      return typeof candidate === 'function'
        ? (candidate.bind(target) as T)
        : null;
    }
    let cur: object | null = Object.getPrototypeOf(target);
    while (cur && cur !== Object.prototype) {
      const hasClassConstructor =
        Object.prototype.hasOwnProperty.call(cur, 'constructor') &&
        typeof (cur as Record<string, unknown>).constructor === 'function' &&
        (cur as Record<string, unknown>).constructor !== Object;
      if (
        hasClassConstructor &&
        Object.prototype.hasOwnProperty.call(cur, methodName)
      ) {
        const candidate = (cur as Record<string, unknown>)[methodName];
        return typeof candidate === 'function'
          ? (candidate.bind(target) as T)
          : null;
      }
      cur = Object.getPrototypeOf(cur);
    }
  } catch {
    return null;
  }
  return null;
}

function safeReadOwnObjectProp(
  target: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (!target || typeof target !== 'object' || safeIsArray(target)) {
    return { ok: false };
  }
  try {
    const present = Object.prototype.hasOwnProperty.call(target, key);
    return {
      ok: true,
      present,
      value: present ? (target as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function safeReadOwnEnvelopeProp(
  record: Record<string, unknown>,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (!isPlainRecord(record)) {
    return { ok: false };
  }
  return safeReadOwnObjectProp(record, key);
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return !Object.prototype.hasOwnProperty.call(value, '__proto__');
  } catch {
    return false;
  }
}

function isNonActionablePostgrestStatus(status: number | null): boolean {
  return (
    status !== null &&
    (status < 200 ||
      status === 204 ||
      status === 205 ||
      (status >= 300 && status < 400) ||
      status === 429 ||
      status >= 500)
  );
}

function isValidDbResponseDataArray(rawData: unknown): boolean {
  if (!safeIsArray(rawData)) {
    return false;
  }
  try {
    if (Object.getPrototypeOf(rawData) !== Array.prototype) {
      return false;
    }
    if (Object.prototype.hasOwnProperty.call(rawData, '__proto__')) {
      return false;
    }
  } catch {
    return false;
  }
  let rawLength: unknown;
  try {
    rawLength = rawData.length;
  } catch {
    return false;
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0)
  ) {
    return false;
  }
  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(rawData);
  } catch {
    return false;
  }
  try {
    Object.keys(rawData);
  } catch {
    return false;
  }
  if (rawLength === 0) {
    for (let i = 0; i < ownNames.length; i += 1) {
      if (ARRAY_INDEX_RE.test(ownNames[i]!)) {
        return false;
      }
    }
    return true;
  }
  let ownEnumerableIndexCount = 0;
  let plainRecordCount = 0;
  for (let i = 0; i < ownNames.length; i += 1) {
    const key = ownNames[i]!;
    if (!isArrayIndexKey(key, rawLength)) continue;
    let isEnumerable = false;
    let item: unknown;
    try {
      isEnumerable = Object.prototype.propertyIsEnumerable.call(rawData, key);
      if (isEnumerable) {
        item = rawData[Number(key)];
      }
    } catch {
      return false;
    }
    if (!isEnumerable) continue;
    ownEnumerableIndexCount += 1;
    if (isSafePlainRecord(item)) {
      plainRecordCount += 1;
    }
  }
  return ownEnumerableIndexCount > 0 && plainRecordCount > 0;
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
    if (HAS_CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
      return { ok: false, status: null };
    }
    if (/^ *[0-9]{3} *$/.test(raw)) {
      const parsed = Number(raw.trim());
      if (parsed >= 100 && parsed < 600) {
        return { ok: true, status: parsed };
      }
    }
    return { ok: false, status: null };
  }
  return { ok: false, status: null };
}

function readDbResponse(raw: unknown): {
  data: unknown;
  error: unknown;
  status: number | null;
  hasError: boolean;
  isServerStatusFailure: boolean;
} {
  if (!isSafePlainRecord(raw)) {
    return {
      data: null,
      error: { message: 'Malformed database response envelope' },
      status: null,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  try {
    Object.getOwnPropertyNames(raw);
  } catch {
    return {
      data: null,
      error: { message: 'Unreadable database response envelope' },
      status: null,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    return {
      data: null,
      error: { message: 'Unreadable database response envelope' },
      status: null,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  if (!dataProp.present && !errorProp.present) {
    return {
      data: null,
      error: { message: 'Empty database response envelope' },
      status: null,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  const rawError = errorProp.present ? errorProp.value : null;
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  if (rawStatus === 0 && !Object.is(rawStatus, -0)) {
    return {
      data: null,
      error:
        rawError !== null && rawError !== undefined
          ? rawError
          : { status: 0, message: 'PostgREST transport failure (HTTP 0).' },
      status: 0,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  const parsedStatus = parseEnvelopeHttpStatus(rawStatus);
  if (!parsedStatus.ok) {
    return {
      data: null,
      error: { message: 'Invalid database HTTP status' },
      status: null,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  const status = parsedStatus.status;
  if (isNonActionablePostgrestStatus(status)) {
    return {
      data: null,
      error:
        rawError !== null && rawError !== undefined
          ? rawError
          : { status, message: `HTTP ${status}` },
      status,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  if (rawError !== null && rawError !== undefined) {
    let errIsServerStatus = false;
    if (
      typeof rawError !== 'object' ||
      safeIsArray(rawError) ||
      (!safeIsError(rawError) && !isSafePlainRecord(rawError))
    ) {
      errIsServerStatus = true;
    } else {
      const errStatusProp = safeReadOwnObjectProp(rawError, 'status');
      if (!errStatusProp.ok) {
        errIsServerStatus = true;
      } else if (errStatusProp.present) {
        if (Object.is(errStatusProp.value, -0) || errStatusProp.value === 0) {
          errIsServerStatus = true;
        } else {
          const parsedErrStatus = parseEnvelopeHttpStatus(errStatusProp.value);
          if (
            !parsedErrStatus.ok ||
            isNonActionablePostgrestStatus(parsedErrStatus.status)
          ) {
            errIsServerStatus = true;
          }
        }
      }
    }
    return {
      data: null,
      error: rawError,
      status,
      hasError: true,
      isServerStatusFailure: errIsServerStatus,
    };
  }
  if (status !== null && status >= 400) {
    return {
      data: null,
      error: { status, message: `HTTP ${status}` },
      status,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  const rawData = dataProp.present ? dataProp.value : undefined;
  if (!isValidDbResponseDataArray(rawData)) {
    return {
      data: null,
      error: { message: 'Malformed database response data' },
      status,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  return {
    data: rawData,
    error: null,
    status,
    hasError: false,
    isServerStatusFailure: false,
  };
}

function readErrorDetails(error: unknown): {
  code?: string;
  message: string;
} {
  let isErr = false;
  try {
    isErr = error instanceof Error;
  } catch {
    return { message: 'Unknown error' };
  }
  if (isErr) {
    let ownCode: unknown;
    let errMsg = '';
    let errName = '';
    try {
      ownCode = Object.prototype.hasOwnProperty.call(error, 'code')
        ? (error as unknown as Record<string, unknown>).code
        : undefined;
    } catch {
      ownCode = undefined;
    }
    try {
      errMsg =
        typeof (error as Error).message === 'string'
          ? stripLoneSurrogates((error as Error).message)
          : '';
    } catch {
      errMsg = '';
    }
    try {
      errName =
        typeof (error as Error).name === 'string'
          ? stripLoneSurrogates((error as Error).name)
          : '';
    } catch {
      errName = '';
    }
    const cleanCode =
      typeof ownCode === 'string' ? stripLoneSurrogates(ownCode) : '';
    return {
      ...(cleanCode.length > 0 ? { code: cleanCode } : {}),
      message: errMsg || errName || 'Error',
    };
  }
  if (isPlainRecord(error)) {
    const rawCode = ownProp(error, 'code');
    const rawMessage = ownProp(error, 'message');
    const cleanCode =
      typeof rawCode === 'string' ? stripLoneSurrogates(rawCode) : '';
    const cleanMessage =
      typeof rawMessage === 'string' ? stripLoneSurrogates(rawMessage) : '';
    const code = cleanCode.length > 0 ? cleanCode : undefined;
    const message =
      cleanMessage.length > 0 ? cleanMessage : (code ?? 'Unknown error');
    return {
      ...(code ? { code } : {}),
      message,
    };
  }
  const cleanStr = typeof error === 'string' ? stripLoneSurrogates(error) : '';
  return {
    message: cleanStr.length > 0 ? cleanStr : 'Unknown error',
  };
}

function readStringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? stripLoneSurrogates(value) : '';
}

function readNullableString(value: unknown): string | null {
  return typeof value === 'string' ? stripLoneSurrogates(value) : null;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = stripLoneSurrogates(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readSafeEntityKey(value: unknown): string | null {
  const clean = readNonEmptyString(value);
  if (!clean || isUnsafeObjectKey(clean)) return null;
  return clean;
}

function readFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? normalizeFiniteNumber(value)
    : null;
}

function readNonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? normalizeFiniteNumber(value)
    : 0;
}

function copySafeOwnValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_SAFE_COPY_DEPTH) return undefined;
  if (safeIsArray(value)) {
    const out: unknown[] = [];
    for (const item of denseArrayElements(value)) {
      const copied = copySafeOwnValue(item, depth + 1);
      if (copied !== undefined) out.push(copied);
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const entries = new Map<string, unknown>();
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return {};
    }
    for (const key of keys) {
      if (isUnsafeObjectKey(key)) continue;
      const cleanKey = stripLoneSurrogates(key);
      if (!cleanKey || isUnsafeObjectKey(cleanKey)) continue;
      if (cleanKey !== key) {
        try {
          if (Object.prototype.hasOwnProperty.call(value, cleanKey)) continue;
        } catch {
          continue;
        }
      }
      const copied = copySafeOwnValue(ownProp(value, key), depth + 1);
      if (copied !== undefined) {
        entries.set(cleanKey, copied);
      }
    }
    return Object.fromEntries(entries);
  }
  if (typeof value === 'string') {
    return stripLoneSurrogates(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeFiniteNumber(value) : undefined;
  }
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  return undefined;
}

function normalizeMetadataOrSpecsRecord(
  value: unknown,
  includeCurrencyKey: boolean
): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null;
  const entries = new Map<string, unknown>();
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return null;
  }
  for (const key of keys) {
    if (isUnsafeObjectKey(key)) continue;
    const cleanKey = stripLoneSurrogates(key);
    if (!cleanKey || isUnsafeObjectKey(cleanKey)) continue;
    if (cleanKey !== key) {
      try {
        if (Object.prototype.hasOwnProperty.call(value, cleanKey)) continue;
      } catch {
        continue;
      }
    }
    const copied = copySafeOwnValue(ownProp(value, key), 1);
    if (copied !== undefined) {
      entries.set(cleanKey, copied);
    }
  }
  const guardKeys = includeCurrencyKey
    ? META_POLLUTION_GUARD_KEYS
    : (['category_slug'] as const);
  for (const key of guardKeys) {
    if (!entries.has(key) && key in Object.prototype) {
      entries.set(key, undefined);
    }
  }
  return Object.fromEntries(entries);
}

export const copySafeOwnValueForTests = copySafeOwnValue;
export const normalizeMetadataOrSpecsRecordForTests =
  normalizeMetadataOrSpecsRecord;

function computeMedian(values: number[], currency?: string | null): number {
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
  if (valid.length % 2 === 1) {
    return normalizeFiniteNumber(valid[mid]!);
  }
  return normalizeFiniteNumber(
    sanitizeCurrencyPriceValue((valid[mid - 1]! + valid[mid]!) / 2, currency)
  );
}

/**
 * A seller's effective risk, or null when it has no score at all (no seller,
 * or a null combined risk: no DOSafe score and no stored review score). A
 * radar deal is never "low risk" from no data (DOS/Rate#1484).
 */
function resolveEffectiveMerchantRisk(
  merchant: MerchantOffer['merchant'] | undefined
): number | null {
  if (!isPlainRecord(merchant)) return null;
  const risk = ownProp(merchant, 'risk_score');
  if (typeof risk !== 'number' || !Number.isFinite(risk)) {
    return null;
  }
  const dosafeKnown = ownProp(merchant, 'dosafe_risk_known');
  const rawDosafe =
    dosafeKnown === false ? null : ownProp(merchant, 'dosafe_risk_score');
  const dosafe =
    typeof rawDosafe === 'number' && Number.isFinite(rawDosafe) ? rawDosafe : 0;
  const rawReview = ownProp(merchant, 'review_risk_score');
  const review =
    typeof rawReview === 'number' && Number.isFinite(rawReview) ? rawReview : 0;
  const rawMax = Math.max(risk, dosafe, review);
  return normalizeFiniteNumber(Math.min(100, Math.max(0, rawMax)));
}

/**
 * Pure, deterministic analyzer that inspects a list of MasterProducts and their
 * cross-platform MerchantOffers to identify:
 * 1. `genuineDeals`: Lowest-price offers from low-risk merchants (`risk_score <= 25`)
 *    that sit significantly below the 10-platform market median.
 * 2. `fakeSaleTraps`: Offers claiming a strikethrough `price_original` that is inflated
 *    `>= 10%` above the 10-platform market median while the actual selling price is not a real deal.
 * 3. `priceSpreadLeaders`: Products with the largest absolute price spread (`max_price - min_price`)
 *    across 10 retailers so buyers can avoid overpriced listings and buy at the lowest verified retailer.
 */
const SAFE_PLATFORM_FILTER_REGEX = /^[a-z0-9_-]{1,40}$/;
const MAX_DEAL_ENTITY_ID_LEN = 128;
export const FAKE_MARKUP_THRESHOLD_PCT = 11;
export const MAX_DEAL_RADAR_CLUSTERS = 500;
/**
 * Minimum valid offers in a cluster before applying the median-band outlier
 * guard to `priceSpreadLeaders` pair selection (DOS/Rate#4262). Smaller
 * clusters (2-4 offers) have an unstable median and rely on comparability
 * checks alone.
 */
export const SPREAD_OUTLIER_MIN_OFFERS = 5;
/**
 * Credible price ratio band around `marketMedianPrice` for
 * `priceSpreadLeaders` candidates when a cluster has at least
 * `SPREAD_OUTLIER_MIN_OFFERS` offers (DOS/Rate#4262). Excludes single-listing
 * high outliers (e.g. 1.5x-2x mis-linked bundles or stale prices) and low bait
 * listings below 0.6x median so one odd listing cannot hijack the spread block.
 */
export const SPREAD_OUTLIER_MIN_MEDIAN_RATIO = 0.6;
export const SPREAD_OUTLIER_MAX_MEDIAN_RATIO = 1.45;
const SPREAD_OUTLIER_MIN_MEDIAN_PCT = Math.round(
  SPREAD_OUTLIER_MIN_MEDIAN_RATIO * 100
);
const SPREAD_OUTLIER_MAX_MEDIAN_PCT = Math.round(
  SPREAD_OUTLIER_MAX_MEDIAN_RATIO * 100
);
/**
 * Deep-discount threshold below market median where non-official sellers must
 * show minimum store/listing evidence before being promoted as a genuine deal
 * or setting the cheapest leg of a top cross-store spread (DOS/Rate#4818).
 */
export const DEEP_DISCOUNT_EVIDENCE_THRESHOLD_PCT = 15;
const DEEP_DISCOUNT_EVIDENCE_MAX_MEDIAN_PCT =
  100 - DEEP_DISCOUNT_EVIDENCE_THRESHOLD_PCT;
/** Minimum store followers paired with at least 1 rating or 5 analyzed reviews. */
export const MIN_DEEP_DISCOUNT_SELLER_FOLLOWERS = 500;
export const MIN_DEEP_DISCOUNT_LISTING_RATINGS = 1;
export const MIN_DEEP_DISCOUNT_FOLLOWERS_MERCHANT_REVIEWS = 5;
/** Standalone rating/review thresholds for platforms where follower_count is unavailable. */
export const MIN_DEEP_DISCOUNT_STRONG_RATINGS = 10;
export const MIN_DEEP_DISCOUNT_MERCHANT_REVIEWS = 10;

function readNonNegativeCount(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.min(Math.floor(normalizeFiniteNumber(raw)), 100_000_000);
  }
  if (typeof raw === 'string') {
    const trimmed = stripLoneSurrogates(raw).trim();
    if (trimmed && trimmed.length <= 16 && /^\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.min(Math.floor(normalizeFiniteNumber(parsed)), 100_000_000);
      }
    }
  }
  return 0;
}

function isDeepDiscountOutlier(
  offer: MerchantOffer,
  marketMedianPrice: number
): boolean {
  if (
    !Number.isFinite(marketMedianPrice) ||
    marketMedianPrice <= 0 ||
    !Number.isFinite(offer.price_current) ||
    offer.price_current <= 0
  ) {
    return false;
  }
  return (
    offer.price_current * 100 <=
    marketMedianPrice * DEEP_DISCOUNT_EVIDENCE_MAX_MEDIAN_PCT
  );
}

/**
 * Whether an offer carries sufficient seller/listing evidence to justify a
 * deep-discount promotion (>= 15% below market median) in Deal Radar and
 * Price Spread Leaders (DOS/Rate#4818):
 * - Official stores (`is_official === true`) always qualify.
 * - Non-official sellers qualify with either an established storefront
 *   (`follower_count >= 500` with `rating_count >= 1` or >= 5 analyzed
 *   merchant reviews), OR strong direct review history (`rating_count >= 10`
 *   or >= 10 analyzed merchant reviews).
 */
export function hasDeepDiscountSellerEvidence(offer: MerchantOffer): boolean {
  if (!isPlainRecord(offer)) return false;
  const merchant = ownProp(offer, 'merchant');
  if (!isPlainRecord(merchant)) return false;
  if (ownProp(merchant, 'is_official') === true) {
    return true;
  }
  const followers = readNonNegativeCount(ownProp(merchant, 'follower_count'));
  const listingRatings = readNonNegativeCount(ownProp(offer, 'rating_count'));
  const breakdown = ownProp(merchant, 'review_risk_breakdown');
  const analyzedReviews = isPlainRecord(breakdown)
    ? readNonNegativeCount(ownProp(breakdown, 'total_reviews'))
    : 0;

  if (
    followers >= MIN_DEEP_DISCOUNT_SELLER_FOLLOWERS &&
    (listingRatings >= MIN_DEEP_DISCOUNT_LISTING_RATINGS ||
      analyzedReviews >= MIN_DEEP_DISCOUNT_FOLLOWERS_MERCHANT_REVIEWS)
  ) {
    return true;
  }
  return (
    listingRatings >= MIN_DEEP_DISCOUNT_STRONG_RATINGS ||
    analyzedReviews >= MIN_DEEP_DISCOUNT_MERCHANT_REVIEWS
  );
}

function sanitizeDealEntityId(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 512) return '';
  const id = normalizeOfferId(stripLoneSurrogates(raw));
  if (!id || id.length > MAX_DEAL_ENTITY_ID_LEN || isUnsafeObjectKey(id)) {
    return '';
  }
  return id;
}

function sanitizeSafeMasterSlug(raw: unknown): string {
  const rawMasterSlug =
    typeof raw === 'string'
      ? stripLoneSurrogates(raw)
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .slice(0, 200)
      : '';
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(rawMasterSlug) &&
    !rawMasterSlug.endsWith('.') &&
    !rawMasterSlug.includes('..') &&
    !isUnsafeObjectKey(rawMasterSlug) &&
    !/^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i.test(
      rawMasterSlug
    )
    ? rawMasterSlug
    : '';
}

function sanitizePlatformToken(raw: unknown, fallback: string): string {
  const cleaned =
    typeof raw === 'string'
      ? stripLoneSurrogates(raw)
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
          .slice(0, 40)
      : '';
  if (
    cleaned &&
    cleaned !== 'all' &&
    SAFE_PLATFORM_FILTER_REGEX.test(cleaned) &&
    /[a-z0-9]/.test(cleaned) &&
    !isUnsafeObjectKey(cleaned) &&
    !/^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i.test(cleaned)
  ) {
    return cleaned;
  }
  return fallback;
}

function computeFakeMarkupPct(
  validOrig: number,
  marketMedianPrice: number
): number {
  if (
    !Number.isFinite(validOrig) ||
    !Number.isFinite(marketMedianPrice) ||
    marketMedianPrice <= 0
  ) {
    return 0;
  }
  const pct = Number(
    (((validOrig - marketMedianPrice) / marketMedianPrice) * 100).toFixed(1)
  );
  return Number.isFinite(pct) ? normalizeFiniteNumber(pct) : 0;
}

function hasInflatedFakeMarkup(
  validOrig: number,
  marketMedianPrice: number
): boolean {
  return (
    computeFakeMarkupPct(validOrig, marketMedianPrice) >=
    FAKE_MARKUP_THRESHOLD_PCT
  );
}

function sanitizeDealOfferHttpUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  if (/\p{Cc}/u.test(rawUrl) || HAS_LONE_SURROGATE_RE.test(rawUrl)) return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return '';
    }
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      !host.includes('.') ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..') ||
      host.startsWith('[') ||
      /^\d+(?:\.\d+){3}$/.test(host) ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      return '';
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

function resolveSafeProductImageUrl(
  master: NormalizedMasterProduct
): string | null {
  const localSlug = master.slug
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  if (localSlug && KNOWN_LOCAL_DEVICE_IMAGES.has(localSlug)) {
    return `/img/devices/${localSlug}.jpg`;
  }
  const candidates = [
    ...(master.thumbnail ? [master.thumbnail] : []),
    ...master.images,
  ];
  if (candidates.length === 0) return null;
  const usable = usableImageUrls(candidates);
  return usable.length > 0 && hasOwnIndex(usable, 0) ? usable[0]! : null;
}

type NormalizedMasterProduct = MasterProduct & {
  category_slug?: string | null;
  item_slug?: string | null;
  variant_key?: string | null;
  item_variants?: unknown[] | null;
};

function normalizeMasterProductRecord(
  raw: unknown
): NormalizedMasterProduct | null {
  if (!isPlainRecord(raw)) return null;
  const safeSlug = sanitizeSafeMasterSlug(ownProp(raw, 'slug'));
  if (!safeSlug) return null;

  const id = readSafeEntityKey(ownProp(raw, 'id')) ?? '';
  const rawImages = denseArrayElements(ownProp(raw, 'images')).filter(
    (entry): entry is string => typeof entry === 'string'
  );
  const rawItemVariants = ownProp(raw, 'item_variants');
  const has5g = ownProp(raw, 'has_5g');

  return {
    id,
    slug: safeSlug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    brand: readStringOrEmpty(ownProp(raw, 'brand')),
    model: readStringOrEmpty(ownProp(raw, 'model')),
    model_key: readStringOrEmpty(ownProp(raw, 'model_key')),
    category_id: readSafeEntityKey(ownProp(raw, 'category_id')),
    category_slug: readNullableString(ownProp(raw, 'category_slug')),
    entity_type: readNullableString(ownProp(raw, 'entity_type')),
    status: readNullableString(ownProp(raw, 'status')) ?? 'published',
    min_price: readNonNegativeNumber(ownProp(raw, 'min_price')),
    max_price: readNonNegativeNumber(ownProp(raw, 'max_price')),
    merchant_count: readNonNegativeNumber(ownProp(raw, 'merchant_count')),
    rating_score: readFiniteNumberOrNull(ownProp(raw, 'rating_score')),
    user_rating_weighted: readFiniteNumberOrNull(
      ownProp(raw, 'user_rating_weighted')
    ),
    average_rating: readFiniteNumberOrNull(ownProp(raw, 'average_rating')),
    total_reviews: readFiniteNumberOrNull(ownProp(raw, 'total_reviews')),
    authentic_review_count: readFiniteNumberOrNull(
      ownProp(raw, 'authentic_review_count')
    ),
    expert_rating: readFiniteNumberOrNull(ownProp(raw, 'expert_rating')),
    ...(readFiniteNumberOrNull(ownProp(raw, 'expert_review_count')) !== null &&
    (readFiniteNumberOrNull(ownProp(raw, 'expert_review_count')) ?? 0) > 0
      ? {
          expert_review_count: Math.round(
            readFiniteNumberOrNull(ownProp(raw, 'expert_review_count'))!
          ),
        }
      : {}),
    ...(ownProp(raw, 'expert_score_origin') === 'external_expert' ||
    ownProp(raw, 'expert_score_origin') === 'automated_benchmark' ||
    ownProp(raw, 'expert_score_origin') === 'mixed'
      ? { expert_score_origin: ownProp(raw, 'expert_score_origin') }
      : {}),
    screen_size_inch: readFiniteNumberOrNull(ownProp(raw, 'screen_size_inch')),
    ram_gb: readFiniteNumberOrNull(ownProp(raw, 'ram_gb')),
    storage_gb: readFiniteNumberOrNull(ownProp(raw, 'storage_gb')),
    has_5g: typeof has5g === 'boolean' ? has5g : null,
    thumbnail: readNullableString(ownProp(raw, 'thumbnail')),
    images: rawImages,
    metadata: normalizeMetadataOrSpecsRecord(ownProp(raw, 'metadata'), true),
    specifications: normalizeMetadataOrSpecsRecord(
      ownProp(raw, 'specifications'),
      false
    ),
    item_slug: readNullableString(ownProp(raw, 'item_slug')),
    variant_key: readNullableString(ownProp(raw, 'variant_key')),
    item_variants: safeIsArray(rawItemVariants)
      ? denseArrayElements(rawItemVariants)
      : null,
  } as unknown as NormalizedMasterProduct;
}

function normalizeMerchantRecord(
  rawMerchant: unknown,
  safePlatform: string
): MerchantOffer['merchant'] {
  if (!isPlainRecord(rawMerchant)) {
    return {
      id: '',
      name: safePlatform.toUpperCase(),
      platform: safePlatform,
      is_official: false,
      rating_star: null,
      follower_count: 0,
      location: null,
      risk_score: null,
      dosafe_risk_score: null,
      review_risk_score: null,
      review_risk_breakdown: null,
    } as unknown as MerchantOffer['merchant'];
  }
  const rawName = ownProp(rawMerchant, 'name');
  const safeMerchantName =
    typeof rawName === 'string'
      ? stripLoneSurrogates(rawName)
          .replace(/\p{Cc}+/gu, ' ')
          .trim()
          .slice(0, 160) || safePlatform.toUpperCase()
      : safePlatform.toUpperCase();
  const safeMerchantId = sanitizeDealEntityId(ownProp(rawMerchant, 'id'));
  const followerCount = ownProp(rawMerchant, 'follower_count');
  const rawBreakdown = ownProp(rawMerchant, 'review_risk_breakdown');
  const rawMetadata = ownProp(rawMerchant, 'metadata');
  const pricingRisk = resolveMerchantPricingRisk(rawMerchant);
  const hasBaitWarning =
    ownProp(rawMerchant, 'bait_price_warning') === true ||
    extractMerchantBaitSignal(rawBreakdown, rawMetadata).hasAnyBaitWarning;

  return {
    id: safeMerchantId,
    name: safeMerchantName,
    platform: safePlatform,
    is_official: ownProp(rawMerchant, 'is_official') === true,
    rating_star: readFiniteNumberOrNull(ownProp(rawMerchant, 'rating_star')),
    follower_count: readNonNegativeCount(followerCount),
    location: readNullableString(ownProp(rawMerchant, 'location')),
    risk_score: readFiniteNumberOrNull(ownProp(rawMerchant, 'risk_score')),
    dosafe_risk_score:
      ownProp(rawMerchant, 'dosafe_risk_known') === false
        ? null
        : readFiniteNumberOrNull(ownProp(rawMerchant, 'dosafe_risk_score')),
    pricing_risk_score: pricingRisk?.score ?? null,
    pricing_risk: pricingRisk,
    review_risk_score: readFiniteNumberOrNull(
      ownProp(rawMerchant, 'review_risk_score')
    ),
    review_risk_breakdown: isPlainRecord(rawBreakdown)
      ? (copySafeOwnValue(rawBreakdown) as Record<string, unknown>)
      : null,
    ...(hasBaitWarning ? { bait_price_warning: true } : {}),
  } as unknown as MerchantOffer['merchant'];
}

function normalizeOfferRecord(raw: unknown): MerchantOffer | null {
  if (!isPlainRecord(raw)) return null;
  const priceCurrent = ownProp(raw, 'price_current');
  if (
    typeof priceCurrent !== 'number' ||
    !Number.isFinite(priceCurrent) ||
    priceCurrent <= 0 ||
    priceCurrent > MAX_VALID_VND_PRICE
  ) {
    return null;
  }

  const safePlatform = sanitizePlatformToken(
    ownProp(raw, 'platform'),
    'shopee'
  );
  const rawAvailability = ownProp(raw, 'availability');
  const availability = toOfferAvailability(rawAvailability) ?? undefined;
  const observedAt = readNullableString(ownProp(raw, 'observed_at'));
  const rawCurrency = ownProp(raw, 'currency');
  const currency = typeof rawCurrency === 'string' ? rawCurrency : undefined;
  const rawTitle = ownProp(raw, 'title');
  const title =
    typeof rawTitle === 'string'
      ? stripLoneSurrogates(rawTitle)
          .replace(/\p{Cc}+/gu, ' ')
          .trim()
          .slice(0, 300)
      : '';
  const rawOriginal = ownProp(raw, 'price_original');
  const priceOriginal =
    typeof rawOriginal === 'number' || typeof rawOriginal === 'string'
      ? rawOriginal
      : null;
  const ratingCount = readNonNegativeCount(ownProp(raw, 'rating_count'));

  const normalized = {
    id: sanitizeDealEntityId(ownProp(raw, 'id')),
    platform: safePlatform,
    ...(title ? { title } : {}),
    url: sanitizeDealOfferHttpUrl(ownProp(raw, 'url')),
    price_current: priceCurrent,
    price_original: priceOriginal,
    rating_count: ratingCount,
    availability,
    observed_at: observedAt,
    currency,
    merchant: normalizeMerchantRecord(ownProp(raw, 'merchant'), safePlatform),
  } as unknown as MerchantOffer;

  if (!isOfferCurrent(normalized)) {
    return null;
  }
  // Defense in depth (DOS/Rate#4818): inspect the full raw title (bounded
  // internally to 2,000 chars) BEFORE slicing to 300 chars so a long prefix
  // cannot push trailing activated markers like "(kích t12)" past the slice.
  if (typeof rawTitle === 'string' && isNonNewListingTitle(rawTitle)) {
    return null;
  }
  return normalized;
}

function extractOfferSourceFreshness(raw: unknown): string | null {
  if (!isPlainRecord(raw)) return null;
  const freshness = resolveNewestFreshnessIso([
    ownProp(raw, 'price_observed_at'),
    ownProp(raw, 'observed_at'),
    ownProp(raw, 'last_crawled_at'),
    ownProp(raw, 'updated_at'),
  ]);
  return freshness !== DATA_FRESHNESS_UNKNOWN ? freshness : null;
}

const OFFER_PROLED_RE = /\bproled(?:\s+xdr)?\b/i;
const OFFER_NANO_TEXTURE_RE = /\bnano[\s-]*texture\b/i;
const OFFER_CPU_CORES_RE =
  /(?<![\p{L}\d])(\d{1,2})[\s-]{0,2}(?:core[\s-]{0,2}|nh[aâ]n[\s-]{0,2})?cpu(?![\p{L}\d])/iu;
const OFFER_GPU_CORES_RE =
  /(?<![\p{L}\d])(\d{1,2})[\s-]{0,2}(?:core[\s-]{0,2}|nh[aâ]n[\s-]{0,2})?gpu(?![\p{L}\d])/iu;
const VALID_OFFER_RAM_GB = new Set([
  4, 6, 8, 12, 16, 18, 24, 32, 36, 48, 64, 96, 128, 192,
]);
const NON_STORAGE_OFFER_RAM_RE =
  /(?<![\p{L}\d.,])(12|18|24|36|48|96|192)\s{0,2}gb(?![\p{L}\d])/giu;
const OFFER_RAM_WORD_BEFORE_RE =
  /(?<![\p{L}\d.,])(\d{1,3})\s{0,2}gb\s{0,2}(?:(?:lp)?ddr\w{0,8}\s{1,2})?ram(?![\p{L}\d])/giu;
const OFFER_RAM_WORD_AFTER_RE =
  /(?<![\p{L}\d])ram\s{0,2}(?:[:-]\s{0,2})?(?:(?:lp)?ddr\w{0,8}\s{1,2})?(?:\d{3,5}\s{0,2}mhz\s{1,2})?(\d{1,3})\s{0,2}gb(?![\p{L}\d])/giu;
const OFFER_RAM_DDR_RE =
  /(?<![\p{L}\d.,])(\d{1,3})\s{0,2}gb\s{1,2}(?:lp)?ddr\d\w{0,8}(?![\p{L}\d])/giu;
const OFFER_RAM_STORAGE_PAIR_RE =
  /(?<![\p{L}\d.,])(\d{1,3})\s{0,2}gb(?:\s{0,2}[/+|,-]\s{0,2}|\s{1,3})(?:(?:ssd|rom|nvme)\s{1,2})?(?=(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(gb|tb)(?![\p{L}\d]))/giu;
const OFFER_CORE_ADJACENT_RAM_RE =
  /\b\d{1,2}[\s-]{0,2}(?:core[\s-]{0,2}|nh[aâ]n[\s-]{0,2})?(?:cpu|gpu)\b[^,;()]{0,24}?(?<![\p{L}\d.,])(8|16|32|64)\s{0,2}gb(?![\p{L}\d])/giu;

interface OfferVariantTokens {
  hasProled: boolean;
  hasNanoTexture: boolean;
  ramGb: number | null;
  cpuCores: number | null;
  gpuCores: number | null;
}

interface SpreadOfferCandidateMeta {
  offer: MerchantOffer;
  platformKey: string;
  merchantIdKey: string;
  merchantNameKey: string;
  variant: OfferVariantTokens;
}

function normalizeMerchantIdentityText(value: string): string {
  return stripLoneSurrogates(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractExplicitOfferRamGb(title: string): number | null {
  const rams = new Set<number>();
  for (const re of [
    OFFER_RAM_WORD_BEFORE_RE,
    OFFER_RAM_WORD_AFTER_RE,
    OFFER_RAM_DDR_RE,
    OFFER_CORE_ADJACENT_RAM_RE,
    NON_STORAGE_OFFER_RAM_RE,
  ]) {
    for (const match of title.matchAll(re)) {
      const val = Number(match[1]);
      if (VALID_OFFER_RAM_GB.has(val)) {
        rams.add(val);
      }
    }
  }
  for (const match of title.matchAll(OFFER_RAM_STORAGE_PAIR_RE)) {
    const ramVal = Number(match[1]);
    const storageRaw = Number(match[2]!.replace(',', '.'));
    const storageGb =
      match[3]!.toLowerCase() === 'tb' ? storageRaw * 1024 : storageRaw;
    if (
      VALID_OFFER_RAM_GB.has(ramVal) &&
      Number.isFinite(storageGb) &&
      storageGb >= 64 &&
      storageGb > ramVal
    ) {
      rams.add(ramVal);
      const before = /(\d{1,3})\s{0,2}gb\s{0,2}[/+|,-]\s{0,2}$/iu.exec(
        title.slice(0, match.index ?? 0)
      );
      if (before && VALID_OFFER_RAM_GB.has(Number(before[1]))) {
        rams.add(Number(before[1]));
      }
    }
  }
  return rams.size === 1 ? [...rams][0]! : null;
}

function extractOfferVariantTokens(offer: MerchantOffer): OfferVariantTokens {
  const rawTitle = isPlainRecord(offer) ? ownProp(offer, 'title') : undefined;
  const title =
    typeof rawTitle === 'string'
      ? stripLoneSurrogates(rawTitle).normalize('NFC').slice(0, 300)
      : '';
  if (!title) {
    return {
      hasProled: false,
      hasNanoTexture: false,
      ramGb: null,
      cpuCores: null,
      gpuCores: null,
    };
  }
  const cpuMatch = OFFER_CPU_CORES_RE.exec(title);
  const gpuMatch = OFFER_GPU_CORES_RE.exec(title);
  return {
    hasProled: OFFER_PROLED_RE.test(title),
    hasNanoTexture: OFFER_NANO_TEXTURE_RE.test(title),
    ramGb: extractExplicitOfferRamGb(title),
    cpuCores: cpuMatch ? Number(cpuMatch[1]) : null,
    gpuCores: gpuMatch ? Number(gpuMatch[1]) : null,
  };
}

function areSpreadOffersComparableAndDistinct(
  cheapest: SpreadOfferCandidateMeta,
  priciest: SpreadOfferCandidateMeta
): boolean {
  if (cheapest.platformKey === priciest.platformKey) {
    return false;
  }
  if (
    cheapest.merchantIdKey &&
    priciest.merchantIdKey &&
    cheapest.merchantIdKey === priciest.merchantIdKey
  ) {
    return false;
  }
  if (
    cheapest.merchantNameKey &&
    priciest.merchantNameKey &&
    cheapest.merchantNameKey === priciest.merchantNameKey
  ) {
    return false;
  }
  const left = cheapest.variant;
  const right = priciest.variant;
  if (
    left.hasProled !== right.hasProled ||
    left.hasNanoTexture !== right.hasNanoTexture
  ) {
    return false;
  }
  if (
    left.ramGb !== null &&
    right.ramGb !== null &&
    left.ramGb !== right.ramGb
  ) {
    return false;
  }
  if (
    left.cpuCores !== null &&
    right.cpuCores !== null &&
    left.cpuCores !== right.cpuCores
  ) {
    return false;
  }
  if (
    left.gpuCores !== null &&
    right.gpuCores !== null &&
    left.gpuCores !== right.gpuCores
  ) {
    return false;
  }
  return true;
}

function selectBestComparableSpreadPair(
  sortedByPrice: readonly MerchantOffer[],
  platformFilter: string,
  marketMedianPrice: number,
  pricedOfferCount: number = sortedByPrice.length
): {
  cheapestOffer: MerchantOffer;
  priciestOffer: MerchantOffer;
  eligiblePlatformCount: number;
} | null {
  if (sortedByPrice.length < 2) return null;

  const applyMedianBandGuard =
    pricedOfferCount >= SPREAD_OUTLIER_MIN_OFFERS &&
    sortedByPrice.length >= SPREAD_OUTLIER_MIN_OFFERS &&
    Number.isFinite(marketMedianPrice) &&
    marketMedianPrice > 0;
  // Scale by 100 to compare exact integer-safe bounds against 60%/145% of
  // marketMedianPrice without float-product ulp drift (DOS/Rate#4262).
  const minCrediblePriceScaled = applyMedianBandGuard
    ? marketMedianPrice * SPREAD_OUTLIER_MIN_MEDIAN_PCT
    : Number.NEGATIVE_INFINITY;
  const maxCrediblePriceScaled = applyMedianBandGuard
    ? marketMedianPrice * SPREAD_OUTLIER_MAX_MEDIAN_PCT
    : Number.POSITIVE_INFINITY;

  const eligibleOffers = sortedByPrice.filter((offer) => {
    if (applyMedianBandGuard) {
      const scaledPrice = offer.price_current * 100;
      if (
        scaledPrice < minCrediblePriceScaled ||
        scaledPrice > maxCrediblePriceScaled
      ) {
        return false;
      }
    }
    if (
      isDeepDiscountOutlier(offer, marketMedianPrice) &&
      !hasDeepDiscountSellerEvidence(offer)
    ) {
      return false;
    }
    return true;
  });

  if (eligibleOffers.length < 2) return null;

  const candidates: SpreadOfferCandidateMeta[] = eligibleOffers.map(
    (offer) => ({
      offer,
      platformKey: offer.platform.toLowerCase(),
      merchantIdKey: offer.merchant.id.trim().toLowerCase(),
      merchantNameKey: normalizeMerchantIdentityText(offer.merchant.name),
      variant: extractOfferVariantTokens(offer),
    })
  );

  const eligiblePlatformCount = new Set(
    candidates.map((candidate) => candidate.platformKey)
  ).size;
  if (eligiblePlatformCount < 2) return null;

  const maxOverallPrice =
    candidates[candidates.length - 1]!.offer.price_current;
  let bestSpreadRaw = 0;
  let bestPair: {
    cheapestOffer: MerchantOffer;
    priciestOffer: MerchantOffer;
  } | null = null;

  for (let i = 0; i < candidates.length - 1; i += 1) {
    const cheapest = candidates[i]!;
    const minCandidatePrice = cheapest.offer.price_current;
    if (maxOverallPrice - minCandidatePrice <= bestSpreadRaw) {
      break;
    }
    const cheapestMatchesFilter =
      platformFilter === 'all' || cheapest.platformKey === platformFilter;

    for (let j = candidates.length - 1; j > i; j -= 1) {
      const priciest = candidates[j]!;
      const spreadRaw = priciest.offer.price_current - minCandidatePrice;
      if (spreadRaw <= bestSpreadRaw) {
        break;
      }
      if (!cheapestMatchesFilter && priciest.platformKey !== platformFilter) {
        continue;
      }
      if (!areSpreadOffersComparableAndDistinct(cheapest, priciest)) {
        continue;
      }
      bestSpreadRaw = spreadRaw;
      bestPair = {
        cheapestOffer: cheapest.offer,
        priciestOffer: priciest.offer,
      };
      break;
    }
  }

  return bestPair ? { ...bestPair, eligiblePlatformCount } : null;
}

function normalizeCategorySlugMap(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  try {
    if (!(raw instanceof Map)) return out;
    for (const [rawId, rawSlug] of raw.entries()) {
      const id = readSafeEntityKey(rawId);
      const slug = readSafeEntityKey(rawSlug);
      if (!id || !slug) continue;
      out.set(id, slug);
    }
  } catch {
    return out;
  }
  return out;
}

function normalizeRateItemRecord(raw: unknown): RateItem | null {
  if (!isPlainRecord(raw)) return null;
  const id = readSafeEntityKey(ownProp(raw, 'id'));
  const slug = readSafeEntityKey(ownProp(raw, 'slug'));
  if (!id || !slug) return null;
  return {
    id,
    item_key: readStringOrEmpty(ownProp(raw, 'item_key')),
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    brand: readStringOrEmpty(ownProp(raw, 'brand')),
    model: readStringOrEmpty(ownProp(raw, 'model')),
    category_id: readSafeEntityKey(ownProp(raw, 'category_id')),
    default_variant_id: readSafeEntityKey(ownProp(raw, 'default_variant_id')),
    min_price: readNonNegativeNumber(ownProp(raw, 'min_price')),
    max_price: readNonNegativeNumber(ownProp(raw, 'max_price')),
    price_variant_count: readNonNegativeNumber(
      ownProp(raw, 'price_variant_count')
    ),
    merchant_count: readNonNegativeNumber(ownProp(raw, 'merchant_count')),
    listing_count: readNonNegativeNumber(ownProp(raw, 'listing_count')),
    unknown_variant_listing_count: readNonNegativeNumber(
      ownProp(raw, 'unknown_variant_listing_count')
    ),
    updated_at: readNullableString(ownProp(raw, 'updated_at')),
  };
}

function normalizeRateItemVariantRecord(
  raw: unknown,
  fallbackItemId: string
): RateItemVariant | null {
  if (!isPlainRecord(raw)) return null;
  const id = readSafeEntityKey(ownProp(raw, 'id'));
  const slug = readSafeEntityKey(ownProp(raw, 'slug'));
  const variantKey = readSafeEntityKey(ownProp(raw, 'variant_key'));
  if (!id || !slug || !variantKey) return null;
  const itemId = readSafeEntityKey(ownProp(raw, 'item_id')) ?? fallbackItemId;
  return {
    id,
    item_id: itemId,
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    variant_key: variantKey,
    variant_name: readNullableString(ownProp(raw, 'variant_name')),
    sort_order: readFiniteNumberOrNull(ownProp(raw, 'sort_order')),
    storage_gb: readFiniteNumberOrNull(ownProp(raw, 'storage_gb')),
    min_price: readNonNegativeNumber(ownProp(raw, 'min_price')),
    max_price: readNonNegativeNumber(ownProp(raw, 'max_price')),
    merchant_count: readNonNegativeNumber(ownProp(raw, 'merchant_count')),
  };
}

function normalizeItemLinksMap(raw: unknown): Map<string, MasterItemLink> {
  const out = new Map<string, MasterItemLink>();
  try {
    if (!(raw instanceof Map)) return out;
    for (const [rawMasterId, rawLink] of raw.entries()) {
      const masterId = readSafeEntityKey(rawMasterId);
      if (!masterId || !isPlainRecord(rawLink)) continue;
      const item = normalizeRateItemRecord(ownProp(rawLink, 'item'));
      if (!item) continue;
      const variants: RateItemVariant[] = [];
      for (const rawVariant of denseArrayElements(
        ownProp(rawLink, 'variants')
      )) {
        const variant = normalizeRateItemVariantRecord(rawVariant, item.id);
        if (variant) variants.push(variant);
      }
      out.set(masterId, { item, variants });
    }
  } catch {
    return out;
  }
  return out;
}

function normalizeOffersByMasterMap(
  raw: unknown
): Map<string, MerchantOffer[]> {
  const out = new Map<string, MerchantOffer[]>();
  try {
    if (!(raw instanceof Map)) return out;
    for (const [rawMasterId, rawOffers] of raw.entries()) {
      const masterId = readSafeEntityKey(rawMasterId);
      if (!masterId) continue;
      const list: MerchantOffer[] = [];
      for (const candidate of denseArrayElements(rawOffers)) {
        if (isPlainRecord(candidate)) {
          list.push(candidate as unknown as MerchantOffer);
        }
      }
      out.set(masterId, list);
    }
  } catch {
    return out;
  }
  return out;
}

function matchesMerchantTrustFilter(
  merchant: MerchantOffer['merchant'] | undefined,
  effectiveRisk: number | null,
  officialOnly: boolean,
  minTrust: number
): boolean {
  if (officialOnly) {
    if (!isPlainRecord(merchant) || ownProp(merchant, 'is_official') !== true) {
      return false;
    }
  }
  if (minTrust > 0) {
    if (effectiveRisk === null || !Number.isFinite(effectiveRisk)) {
      return false;
    }
    const maxRiskScaled = Math.round((100 - minTrust) * 1_000_000);
    const riskScaled = Math.round(effectiveRisk * 1_000_000);
    if (riskScaled > maxRiskScaled) {
      return false;
    }
  }
  return true;
}

export function normalizeDealRadarOptions(options?: {
  categorySlug?: string | null;
  platform?: string | null;
  limit?: number;
  officialOnly?: boolean;
  minTrust?: number;
}): {
  categoryFilter: CanonicalCategorySlug | 'all';
  platformFilter: string;
  limit: number;
  officialOnly: boolean;
  minTrust: number;
} {
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawCategory = safeOptions
    ? ownProp(safeOptions, 'categorySlug')
    : undefined;
  const rawCat =
    typeof rawCategory === 'string'
      ? rawCategory
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : '';
  const categoryFilter: CanonicalCategorySlug | 'all' =
    rawCat && isCanonicalCategorySlug(rawCat) ? rawCat : 'all';

  const platformFilter = sanitizePlatformToken(
    safeOptions ? ownProp(safeOptions, 'platform') : undefined,
    'all'
  );

  const rawLimitValue = safeOptions ? ownProp(safeOptions, 'limit') : undefined;
  const rawLimit =
    typeof rawLimitValue === 'number' ? rawLimitValue : Number.NaN;
  const limit =
    Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(Math.floor(rawLimit), 50)
      : 12;

  const officialOnly = safeOptions
    ? ownProp(safeOptions, 'officialOnly') === true
    : false;

  const rawMinTrustValue = safeOptions
    ? ownProp(safeOptions, 'minTrust')
    : undefined;
  const minTrust =
    typeof rawMinTrustValue === 'number' && Number.isFinite(rawMinTrustValue)
      ? normalizeFiniteNumber(
          Math.round(Math.min(100, Math.max(0, rawMinTrustValue)) * 10) / 10
        )
      : 0;

  return { categoryFilter, platformFilter, limit, officialOnly, minTrust };
}

export function computeCrossPlatformDealRadarFromData(
  clusters: Array<{
    master: MasterProduct;
    offers: MerchantOffer[];
  }>,
  options?: {
    categorySlug?: CanonicalCategorySlug | 'all';
    platform?: string;
    limit?: number;
    officialOnly?: boolean;
    minTrust?: number;
    itemLinks?: ReadonlyMap<string, MasterItemLink>;
    categorySlugById?: ReadonlyMap<string, string>;
  }
): CrossPlatformDealRadarResponse {
  const safeOptions = isPlainRecord(options) ? options : null;
  const { categoryFilter, platformFilter, limit, officialOnly, minTrust } =
    normalizeDealRadarOptions(safeOptions ?? undefined);
  const safeItemLinks = normalizeItemLinksMap(
    safeOptions ? ownProp(safeOptions, 'itemLinks') : undefined
  );
  const safeCategorySlugById = normalizeCategorySlugMap(
    safeOptions ? ownProp(safeOptions, 'categorySlugById') : undefined
  );

  const genuineDeals: CrossPlatformDealRadarItem[] = [];
  const fakeSaleTraps: CrossPlatformDealRadarItem[] = [];
  const priceSpreadLeaders: CrossPlatformPriceSpreadItem[] = [];
  const offerFreshnessByRef = new WeakMap<object, string>();
  let totalClustersAnalyzed = 0;
  let totalOffersAnalyzed = 0;
  const analyzedMerchantKeys = new Set<string>();

  const boundedClusters = denseArrayElements(clusters, MAX_DEAL_RADAR_CLUSTERS);

  for (const cluster of boundedClusters) {
    if (!isPlainRecord(cluster)) {
      continue;
    }
    const master = normalizeMasterProductRecord(ownProp(cluster, 'master'));
    if (!master) {
      continue;
    }
    const safeMasterSlug = master.slug;
    const masterCategorySlug = getMasterProductCategorySlug(
      master,
      safeCategorySlugById
    );
    const rawItemLink =
      master.id && safeItemLinks.size > 0
        ? safeItemLinks.get(master.id)
        : undefined;
    const rawItem = isPlainRecord(rawItemLink)
      ? ownProp(rawItemLink, 'item')
      : undefined;
    const rawVariants = isPlainRecord(rawItemLink)
      ? ownProp(rawItemLink, 'variants')
      : undefined;
    const itemLink =
      isPlainRecord(rawItem) && safeIsArray(rawVariants)
        ? (rawItemLink as unknown as MasterItemLink)
        : undefined;
    const matchedVariant = itemLink
      ? (itemLink.variants.find((v) => v.id === master.id) ??
        itemLink.variants.find((v) => v.slug === safeMasterSlug))
      : undefined;
    const canonicalTarget = resolveCanonicalItemTarget({
      slug: safeMasterSlug,
      categorySlug: masterCategorySlug,
      itemSlug:
        itemLink?.item.slug ??
        (typeof master.item_slug === 'string' ? master.item_slug : null),
      itemCategorySlug:
        itemLink?.item.category_id && safeCategorySlugById.size > 0
          ? safeCategorySlugById.get(itemLink.item.category_id)
          : null,
      variantKey:
        matchedVariant?.variant_key ??
        (typeof master.variant_key === 'string' ? master.variant_key : null),
      variantCount: itemLink
        ? itemLink.variants.length
        : safeIsArray(master.item_variants)
          ? master.item_variants.length
          : null,
    });
    const categorySlug = canonicalTarget.categorySlug;
    if (isNonRetailCategoryOrEntity(categorySlug, master.entity_type)) {
      continue;
    }
    if (categoryFilter !== 'all' && categorySlug !== categoryFilter) {
      continue;
    }

    // Every offer counts: offers arrive sorted by price, so a slice would keep
    // only the cheapest and understate the spread (DOS/Rate#867, #333).
    const clusterOffers = denseArrayElements(ownProp(cluster, 'offers'));

    // Bait-price listings (far below every other store) set no market floor,
    // spread, deal or trap (DOS/Rate#797), and neither do sold-out or
    // discontinued listings, which keep their last price (DOS/Rate#1170).
    const normalizedOffers: MerchantOffer[] = [];
    for (const rawOffer of clusterOffers) {
      const normalized = normalizeOfferRecord(rawOffer);
      if (normalized) {
        const offerEntry: MerchantOffer = {
          ...normalized,
          id: normalized.id || `offer-${normalizedOffers.length + 1}`,
        };
        const sourceFreshness = extractOfferSourceFreshness(rawOffer);
        if (sourceFreshness) {
          offerFreshnessByRef.set(offerEntry, sourceFreshness);
        }
        normalizedOffers.push(offerEntry);
      }
    }
    const validOffers = plausibleOffers(normalizedOffers);
    if (validOffers.length < 2) continue;

    totalClustersAnalyzed++;
    totalOffersAnalyzed += validOffers.length;
    for (const o of validOffers) {
      // Without an id, a seller is its platform and name; without a name
      // either (the name fell back to the platform), only the offer is known.
      // Prefix each namespace so colon-composite merchant IDs never collide
      // with platform:name or offer:id keys (DOS/Rate#1702).
      const named = o.merchant.name !== o.platform.toUpperCase();
      analyzedMerchantKeys.add(
        o.merchant.id
          ? `id:${o.merchant.id}`
          : named
            ? `name:${o.platform.toLowerCase()}:${o.merchant.name.toLowerCase()}`
            : `offer:${o.platform.toLowerCase()}:${o.id}`
      );
    }

    const offerCurrency = resolveListingPriceCurrency({
      currency: undefined,
      categorySlug: undefined,
      metadata: undefined,
      master,
      offers: validOffers,
    });
    const fmtOfferPrice = (amount: number) =>
      formatListingPrice(amount, offerCurrency, 'vi');
    const prices: number[] = [];
    let marketMinPrice = Number.POSITIVE_INFINITY;
    let marketMaxPrice = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < validOffers.length; i += 1) {
      const p = validOffers[i]!.price_current;
      if (
        typeof p !== 'number' ||
        !Number.isFinite(p) ||
        p <= 0 ||
        p > MAX_VALID_VND_PRICE
      ) {
        continue;
      }
      const cleanPrice = normalizeFiniteNumber(p);
      prices.push(cleanPrice);
      if (cleanPrice < marketMinPrice) marketMinPrice = cleanPrice;
      if (cleanPrice > marketMaxPrice) marketMaxPrice = cleanPrice;
    }
    if (
      prices.length < 2 ||
      !Number.isFinite(marketMinPrice) ||
      !Number.isFinite(marketMaxPrice)
    ) {
      continue;
    }
    const marketMedianPrice = computeMedian(prices, offerCurrency);
    if (marketMedianPrice <= 0) continue;

    // Exclude deep-discount outliers lacking seller evidence from the displayed
    // market floor and all-time-low / trap-over-floor calculations so an
    // unproven shop cannot pin marketMinPrice below the real evidenced floor
    // (DOS/Rate#4818).
    let evidencedMinPrice = Number.POSITIVE_INFINITY;
    for (let i = 0; i < validOffers.length; i += 1) {
      const candidate = validOffers[i]!;
      if (
        isDeepDiscountOutlier(candidate, marketMedianPrice) &&
        !hasDeepDiscountSellerEvidence(candidate)
      ) {
        continue;
      }
      const p = candidate.price_current;
      if (
        typeof p === 'number' &&
        Number.isFinite(p) &&
        p > 0 &&
        p <= MAX_VALID_VND_PRICE
      ) {
        const cleanPrice = normalizeFiniteNumber(p);
        if (cleanPrice < evidencedMinPrice) evidencedMinPrice = cleanPrice;
      }
    }
    const effectiveMarketMinPrice = Number.isFinite(evidencedMinPrice)
      ? evidencedMinPrice
      : marketMinPrice;

    const pickPositiveRating = (val: unknown): number =>
      typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0;
    const expertRatingVal = pickPositiveRating(master.expert_rating);
    const buyerRatingVal =
      pickPositiveRating(master.rating_score) ||
      pickPositiveRating(master.user_rating_weighted);
    const marketplaceRatingVal = pickPositiveRating(
      resolveMarketplaceAverageRating5(master)
    );
    const rawExpert = expertRatingVal || buyerRatingVal || marketplaceRatingVal;
    const hasValidRawScore =
      Number.isFinite(rawExpert) && rawExpert > 0 && rawExpert <= 10;
    const rawRating5 = hasValidRawScore
      ? rawExpert <= 5
        ? rawExpert
        : rawExpert / 2
      : null;
    // No expert or user rating yet: leave the score empty instead of inventing one.
    const jreviewsScore10 = hasValidRawScore
      ? roundScore(rawExpert <= 5 ? rawExpert * 2 : rawExpert, 1)
      : null;
    const ratingSource: DealRadarRatingSource =
      jreviewsScore10 === null
        ? 'none'
        : expertRatingVal > 0
          ? 'expert'
          : buyerRatingVal > 0
            ? 'buyer'
            : 'marketplace';
    const imageUrl = resolveSafeProductImageUrl(master);
    const productHref = stripLoneSurrogates(canonicalTarget.href);
    const displayNames = buildLocalizedDisplayNames(master, { categorySlug });
    const canonicalItemFields = {
      ...(canonicalTarget.itemSlug
        ? {
            itemSlug: canonicalTarget.itemSlug,
            variantKey: canonicalTarget.variantKey,
          }
        : {}),
      ...(displayNames ? { displayNames } : {}),
    };

    // 1. Identify best genuine deal for this Master Product
    const sortedByPrice = [...validOffers].sort(
      (a, b) => a.price_current - b.price_current
    );
    const clusterPlatformCount = new Set(
      validOffers.map((o) => o.platform.toLowerCase())
    ).size;
    const bestSpreadPair =
      !officialOnly && minTrust === 0 && clusterPlatformCount >= 2
        ? selectBestComparableSpreadPair(
            sortedByPrice,
            platformFilter,
            marketMedianPrice,
            prices.length
          )
        : null;

    if (bestSpreadPair) {
      const { cheapestOffer, priciestOffer, eligiblePlatformCount } =
        bestSpreadPair;
      const pairMinPrice = normalizeFiniteNumber(
        sanitizeCurrencyPriceValue(cheapestOffer.price_current, offerCurrency)
      );
      const pairMaxPrice = normalizeFiniteNumber(
        sanitizeCurrencyPriceValue(priciestOffer.price_current, offerCurrency)
      );
      const spreadVnd = normalizeFiniteNumber(
        sanitizeCurrencyPriceValue(
          Math.max(0, pairMaxPrice - pairMinPrice),
          offerCurrency
        )
      );
      const spreadPct =
        pairMinPrice > 0
          ? normalizeFiniteNumber(
              Math.round((spreadVnd / pairMinPrice) * 1000) / 10
            )
          : 0;

      if (spreadVnd > 0) {
        const spreadObservedAt = resolveNewestFreshnessIso([
          offerFreshnessByRef.get(cheapestOffer),
          offerFreshnessByRef.get(priciestOffer),
        ]);
        priceSpreadLeaders.push({
          id: `spread-${safeMasterSlug}`,
          productSlug: safeMasterSlug,
          ...canonicalItemFields,
          productName: master.name,
          brand: master.brand,
          categorySlug,
          productHref,
          imageUrl,
          currency: offerCurrency,
          // platformCount reflects distinct in-band platforms participating in
          // spread comparison (excluding outlier-only platforms rejected by
          // the #4262 median-band guard), while offerCount and medianPrice stay
          // cluster-wide across all valid offers (DOS/Rate#4271).
          platformCount: eligiblePlatformCount,
          offerCount: validOffers.length,
          minPrice: pairMinPrice,
          maxPrice: pairMaxPrice,
          medianPrice: marketMedianPrice,
          spreadVnd,
          spreadPct,
          cheapestPlatform: cheapestOffer.platform,
          cheapestMerchantName: cheapestOffer.merchant.name,
          cheapestOfferUrl: cheapestOffer.url,
          priciestPlatform: priciestOffer.platform,
          priciestMerchantName: priciestOffer.merchant.name,
          explanationVi: `Chênh lệch ${fmtOfferPrice(spreadVnd)} (${formatPlainPercent(spreadPct, 'vi')}%) giữa ${cheapestOffer.platform.toUpperCase()} (${fmtOfferPrice(pairMinPrice)}) và ${priciestOffer.platform.toUpperCase()} (${fmtOfferPrice(pairMaxPrice)}).`,
          ...(spreadObservedAt !== DATA_FRESHNESS_UNKNOWN
            ? { observed_at: spreadObservedAt }
            : {}),
        });
      }
    }

    const bestOffer = sortedByPrice.find((o) => {
      const effectiveRisk = resolveEffectiveMerchantRisk(o.merchant);
      const pricingRiskScore =
        resolveMerchantPricingRisk(o.merchant)?.score ?? null;
      const hasBaitWarning =
        isPlainRecord(o.merchant) &&
        (ownProp(o.merchant, 'bait_price_warning') === true ||
          extractMerchantBaitSignal(
            ownProp(o.merchant, 'review_risk_breakdown'),
            ownProp(o.merchant, 'metadata')
          ).hasAnyBaitWarning);
      return (
        !hasBaitWarning &&
        (effectiveRisk ?? 100) <= 30 &&
        (pricingRiskScore === null || pricingRiskScore <= 30) &&
        (!isDeepDiscountOutlier(o, marketMedianPrice) ||
          hasDeepDiscountSellerEvidence(o)) &&
        (platformFilter === 'all' ||
          o.platform.toLowerCase() === platformFilter) &&
        matchesMerchantTrustFilter(
          o.merchant,
          effectiveRisk,
          officialOnly,
          minTrust
        )
      );
    });

    if (bestOffer && bestOffer.price_current < marketMedianPrice) {
      const savingsVsMedianVnd = normalizeFiniteNumber(
        offerCurrency === 'PCT'
          ? Math.round((marketMedianPrice - bestOffer.price_current) * 100) /
              100
          : marketMedianPrice - bestOffer.price_current
      );
      const savingsVsMedianPct = normalizeFiniteNumber(
        Number(((savingsVsMedianVnd / marketMedianPrice) * 100).toFixed(1))
      );
      const rawBestOrig = normalizeOfferOriginalPrice(
        bestOffer.price_current,
        bestOffer.price_original,
        offerCurrency
      );
      const validBestOrig =
        rawBestOrig !== null &&
        !hasInflatedFakeMarkup(rawBestOrig, marketMedianPrice)
          ? rawBestOrig
          : null;
      const claimedDiscountPct =
        validBestOrig && validBestOrig > bestOffer.price_current
          ? Math.round(
              ((validBestOrig - bestOffer.price_current) / validBestOrig) * 100
            )
          : 0;

      // A "multi-platform floor" needs at least 3 offers: with 2, the median
      // is just their midpoint and the cheaper one is always "the floor"
      // (DOS/Rate#1145). Fewer offers stay a plain best_market_deal.
      const isAllTimeLow =
        validOffers.length >= MIN_OFFERS_FOR_ALL_TIME_LOW &&
        bestOffer.price_current <= effectiveMarketMinPrice &&
        savingsVsMedianPct >= 2.0;
      const verdict: DealRadarVerdict = isAllTimeLow
        ? 'genuine_all_time_low'
        : 'best_market_deal';

      const bestOfferObservedAt = offerFreshnessByRef.get(bestOffer);
      genuineDeals.push({
        id: `deal-${safeMasterSlug}-${bestOffer.platform}`,
        verdict,
        verdictBadgeVi: isAllTimeLow
          ? '🔥 Đáy Giá Đa Sàn'
          : '✅ Giá Tốt Nhất Hiện Có',
        productSlug: safeMasterSlug,
        ...canonicalItemFields,
        productName: master.name,
        brand: master.brand,
        categorySlug,
        productHref,
        imageUrl,
        platform: bestOffer.platform,
        merchantId: bestOffer.merchant.id,
        merchantName: bestOffer.merchant.name,
        isOfficialMall: bestOffer.merchant.is_official === true,
        merchantRiskScore: resolveEffectiveMerchantRisk(bestOffer.merchant),
        offerUrl: bestOffer.url,
        currency: offerCurrency,
        priceCurrent: bestOffer.price_current,
        priceOriginal: validBestOrig,
        marketMedianPrice,
        marketMinPrice: effectiveMarketMinPrice,
        marketMaxPrice,
        savingsVsMedianVnd,
        savingsVsMedianPct,
        marketOfferCount: validOffers.length,
        claimedDiscountPct,
        fakeMarkupPct: 0,
        jreviewsScore10,
        rawRating5,
        ratingSource,
        explanationVi: `Rẻ hơn giá trung vị của ${validOffers.length} tin bán ${fmtOfferPrice(savingsVsMedianVnd)} (-${formatPlainPercent(savingsVsMedianPct, 'vi')}%) tại ${bestOffer.merchant.name} (${bestOffer.platform.toUpperCase()}).`,
        ...(bestOfferObservedAt ? { observed_at: bestOfferObservedAt } : {}),
      });
    }

    // 2. Identify the worst fake-sale trap (highest inflated strikethrough markup) for this cluster (#396)
    let worstTrap: CrossPlatformDealRadarItem | null = null;
    for (const off of validOffers) {
      if (
        platformFilter !== 'all' &&
        off.platform.toLowerCase() !== platformFilter
      ) {
        continue;
      }
      if (
        !matchesMerchantTrustFilter(
          off.merchant,
          resolveEffectiveMerchantRisk(off.merchant),
          officialOnly,
          minTrust
        )
      ) {
        continue;
      }
      const validOrig = normalizeOfferOriginalPrice(
        off.price_current,
        off.price_original,
        offerCurrency
      );
      if (!validOrig || validOrig <= off.price_current) {
        continue;
      }
      const fakeMarkupPct = computeFakeMarkupPct(validOrig, marketMedianPrice);
      const claimedDiscountPct = Math.round(
        ((validOrig - off.price_current) / validOrig) * 100
      );

      // Flag when original price is >= 11% above market median and current price is >= market median
      if (
        fakeMarkupPct >= FAKE_MARKUP_THRESHOLD_PCT &&
        off.price_current >= marketMedianPrice
      ) {
        const trapSavingsDelta = normalizeFiniteNumber(
          offerCurrency === 'PCT'
            ? Math.round((marketMedianPrice - off.price_current) * 100) / 100
            : marketMedianPrice - off.price_current
        );
        const trapOverFloor = normalizeFiniteNumber(
          offerCurrency === 'PCT'
            ? Math.round((off.price_current - effectiveMarketMinPrice) * 100) /
                100
            : off.price_current - effectiveMarketMinPrice
        );
        const trapSavingsPct = normalizeFiniteNumber(
          Number(
            (
              ((marketMedianPrice - off.price_current) / marketMedianPrice) *
              100
            ).toFixed(1)
          )
        );
        const trapOfferObservedAt = offerFreshnessByRef.get(off);
        const candidateTrap: CrossPlatformDealRadarItem = {
          id: `trap-${safeMasterSlug}-${off.platform}-${off.id}`,
          verdict: 'inflated_fake_sale',
          verdictBadgeVi: `⚠️ Nâng giá gốc +${formatPlainPercent(fakeMarkupPct, 'vi')}%`,
          productSlug: safeMasterSlug,
          ...canonicalItemFields,
          productName: master.name,
          brand: master.brand,
          categorySlug,
          productHref,
          imageUrl,
          platform: off.platform,
          merchantId: off.merchant.id,
          merchantName: off.merchant.name,
          isOfficialMall: off.merchant.is_official === true,
          merchantRiskScore: resolveEffectiveMerchantRisk(off.merchant),
          offerUrl: off.url,
          currency: offerCurrency,
          priceCurrent: off.price_current,
          priceOriginal: validOrig,
          marketMedianPrice,
          marketMinPrice: effectiveMarketMinPrice,
          marketMaxPrice,
          savingsVsMedianVnd: trapSavingsDelta,
          savingsVsMedianPct: trapSavingsPct,
          marketOfferCount: validOffers.length,
          claimedDiscountPct,
          fakeMarkupPct,
          jreviewsScore10,
          rawRating5,
          ratingSource,
          explanationVi: `Gian hàng treo giá gốc gạch ngang ${fmtOfferPrice(validOrig)} (cao hơn trung vị thị trường +${formatPlainPercent(fakeMarkupPct, 'vi')}%) để tạo cảm giác giảm ${formatPlainPercent(claimedDiscountPct, 'vi')}%, nhưng giá thực bán cao hơn đáy thị trường ${fmtOfferPrice(trapOverFloor)}.`,
          ...(trapOfferObservedAt ? { observed_at: trapOfferObservedAt } : {}),
        };

        if (
          !worstTrap ||
          candidateTrap.fakeMarkupPct > worstTrap.fakeMarkupPct ||
          (candidateTrap.fakeMarkupPct === worstTrap.fakeMarkupPct &&
            (candidateTrap.claimedDiscountPct > worstTrap.claimedDiscountPct ||
              (candidateTrap.claimedDiscountPct ===
                worstTrap.claimedDiscountPct &&
                candidateTrap.priceCurrent > worstTrap.priceCurrent)))
        ) {
          worstTrap = candidateTrap;
        }
      }
    }

    if (worstTrap) {
      fakeSaleTraps.push(worstTrap);
    }
  }

  genuineDeals.sort((a, b) => {
    if (b.savingsVsMedianPct !== a.savingsVsMedianPct) {
      return b.savingsVsMedianPct - a.savingsVsMedianPct;
    }
    return b.savingsVsMedianVnd - a.savingsVsMedianVnd;
  });

  fakeSaleTraps.sort((a, b) => b.fakeMarkupPct - a.fakeMarkupPct);

  priceSpreadLeaders.sort(
    (a, b) => b.spreadVnd - a.spreadVnd || b.spreadPct - a.spreadPct
  );

  return {
    generatedAt: new Date().toISOString(),
    categoryFilter,
    platformFilter,
    totalClustersAnalyzed,
    totalOffersAnalyzed,
    totalMerchantsAnalyzed: analyzedMerchantKeys.size,
    genuineDeals: genuineDeals.slice(0, limit),
    fakeSaleTraps: fakeSaleTraps.slice(0, limit),
    priceSpreadLeaders: priceSpreadLeaders.slice(0, limit),
  };
}

/**
 * Radar signal for ONE product, computed from its own offers.
 * Each cluster is analysed independently, so this equals the signal the
 * global radar would produce, without the top-N truncation of the feed.
 */
export function computeProductRadarSignal(
  master: MasterProduct,
  offers: MerchantOffer[]
): RadarSignal {
  if (!isPlainRecord(master)) {
    return EMPTY_RADAR_SIGNAL;
  }
  const safeSlug = sanitizeSafeMasterSlug(ownProp(master, 'slug'));
  if (!safeSlug) {
    return EMPTY_RADAR_SIGNAL;
  }
  const radar = computeCrossPlatformDealRadarFromData(
    [
      {
        master,
        offers: denseArrayElements(offers) as MerchantOffer[],
      },
    ],
    {
      categorySlug: 'all',
      limit: 50,
    }
  );
  return getRadarSignal(buildRadarIndex(radar), safeSlug);
}

function readDepFn<T extends AnyFn>(
  deps: Record<string, unknown> | null,
  key: string
): T | null {
  if (!deps) return null;
  const candidate = ownProp(deps, key);
  return typeof candidate === 'function' ? (candidate as T) : null;
}

function resolveDealRadarDeps(deps: unknown): ResolvedDealRadarDeps | null {
  if (!isPlainRecord(deps)) return null;
  let hasOwnClient = false;
  let hasOwnSupabase = false;
  try {
    hasOwnClient = Object.prototype.hasOwnProperty.call(deps, 'client');
    hasOwnSupabase = Object.prototype.hasOwnProperty.call(deps, 'supabase');
  } catch {
    return null;
  }
  const hasCustomClient = hasOwnClient || hasOwnSupabase;
  const customGetMasterProducts = readDepFn<
    NonNullable<DealRadarDeps['getMasterProducts']>
  >(deps, 'getMasterProducts');
  const customGetMasterProductOffersBatch = readDepFn<
    NonNullable<DealRadarDeps['getMasterProductOffersBatch']>
  >(deps, 'getMasterProductOffersBatch');
  const customGetItemLinksForMasters = readDepFn<
    NonNullable<DealRadarDeps['getItemLinksForMasters']>
  >(deps, 'getItemLinksForMasters');
  const customGetCategorySlugById = readDepFn<
    NonNullable<DealRadarDeps['getCategorySlugById']>
  >(deps, 'getCategorySlugById');

  if (
    !hasCustomClient &&
    !customGetMasterProducts &&
    !customGetMasterProductOffersBatch &&
    !customGetItemLinksForMasters &&
    !customGetCategorySlugById
  ) {
    return null;
  }

  return {
    hasCustomClient,
    readClient: () => {
      const candidate = hasOwnClient
        ? ownProp(deps, 'client')
        : ownProp(deps, 'supabase');
      return resolveObjectMethod(candidate, 'from')
        ? (candidate as DealRadarSupabaseClient)
        : null;
    },
    customGetMasterProducts,
    customGetMasterProductOffersBatch,
    customGetItemLinksForMasters,
    customGetCategorySlugById,
  };
}

async function runBuilderChain(
  initialBuilder: unknown,
  steps: Array<{ method: string; args: unknown[] }>
): Promise<{
  data: unknown;
  error: unknown;
  status: number | null;
  hasError: boolean;
  isServerStatusFailure: boolean;
}> {
  let current = initialBuilder;
  for (const step of steps) {
    const fn = resolveObjectMethod<(...args: unknown[]) => unknown>(
      current,
      step.method
    );
    if (fn) {
      current = fn(...step.args);
    }
  }
  const rawResponse = await (current as PromiseLike<unknown>);
  return readDbResponse(rawResponse);
}

async function runPagedBuilderChain(
  buildInitial: () => unknown,
  steps: Array<{ method: string; args: unknown[] }>,
  options?: {
    pageSize?: number;
    maxPages?: number;
  }
): Promise<{
  data: unknown[];
  error: unknown;
  hasError: boolean;
  isServerStatusFailure: boolean;
}> {
  const pageSize = options?.pageSize ?? CLIENT_POSTGREST_PAGE_SIZE;
  const maxPages = options?.maxPages ?? CLIENT_MAX_PAGES_PER_CHUNK;
  const rows: unknown[] = [];

  for (let pageIndex = 0, from = 0; pageIndex < maxPages; pageIndex += 1) {
    let current = buildInitial();
    for (const step of steps) {
      const fn = resolveObjectMethod<(...args: unknown[]) => unknown>(
        current,
        step.method
      );
      if (fn) {
        current = fn(...step.args);
      }
    }

    const rangeFn = resolveObjectMethod<
      (start: number, end: number) => unknown
    >(current, 'range');
    if (rangeFn) {
      current = rangeFn(from, from + pageSize - 1);
    }

    const res = readDbResponse(await (current as PromiseLike<unknown>));
    if (res.hasError) {
      const details = readErrorDetails(res.error);
      if (
        !res.isServerStatusFailure &&
        details.code === 'PGRST103' &&
        from > 0
      ) {
        return {
          data: rows,
          error: null,
          hasError: false,
          isServerStatusFailure: false,
        };
      }
      return {
        data: [],
        error: res.error,
        hasError: true,
        isServerStatusFailure: res.isServerStatusFailure,
      };
    }

    const page = denseArrayElements(res.data);
    for (let i = 0; i < page.length; i += 1) {
      rows.push(page[i]);
    }

    // Preserve compatibility with lightweight test mock builders that omit
    // `.range()`: never loop for page 2 when `.range` was not applied.
    if (!rangeFn || page.length < pageSize) {
      return {
        data: rows,
        error: null,
        hasError: false,
        isServerStatusFailure: false,
      };
    }
    from += page.length;
  }

  // Fail closed when the page cap is exhausted without reaching a short page
  // or PGRST103 (e.g. a no-op `.range()` mock or an unexpectedly huge chunk).
  return {
    data: [],
    error: { message: `Paged query exceeded ${maxPages} pages` },
    hasError: true,
    isServerStatusFailure: true,
  };
}

function resolveCategoryIdForSlug(
  categorySlugById: ReadonlyMap<string, string>,
  cat: CanonicalCategorySlug
): string | undefined {
  for (const [id, slug] of categorySlugById.entries()) {
    if (slug.toLowerCase() === cat) {
      return id;
    }
  }
  return undefined;
}

function mergeMasterCandidates(
  primary: readonly MasterProduct[],
  secondary: readonly MasterProduct[]
): MasterProduct[] {
  const out: MasterProduct[] = [];
  const seenIds = new Set<string>();
  for (const list of [primary, secondary]) {
    for (const candidate of denseArrayElements(list)) {
      const normalized = normalizeMasterProductRecord(candidate);
      if (!normalized) continue;
      if (normalized.id && !isUnsafeObjectKey(normalized.id)) {
        if (seenIds.has(normalized.id)) continue;
        seenIds.add(normalized.id);
      }
      out.push(normalized);
    }
  }
  return out;
}

async function fetchLinkedItemMastersFromClientWithStatus(
  client: DealRadarSupabaseClient,
  categoryId: string,
  limit: number
): Promise<{
  readonly masters: MasterProduct[];
  readonly degraded: boolean;
}> {
  const out: MasterProduct[] = [];
  const fromMethod = resolveObjectMethod<(table: string) => unknown>(
    client,
    'from'
  );
  if (!fromMethod) {
    return { masters: out, degraded: true };
  }

  try {
    const itemQuery = fromMethod('items');
    const itemSelect = resolveObjectMethod<(cols: string) => unknown>(
      itemQuery,
      'select'
    );
    if (!itemSelect) {
      return { masters: out, degraded: true };
    }
    const itemRes = await runBuilderChain(itemSelect('id'), [
      { method: 'eq', args: ['category_id', categoryId] },
      { method: 'eq', args: ['status', 'published'] },
      { method: 'gt', args: ['price_variant_count', 0] },
      { method: 'order', args: ['merchant_count', { ascending: false }] },
      { method: 'order', args: ['id', { ascending: true }] },
      { method: 'limit', args: [limit] },
    ]);
    if (itemRes.hasError) {
      return {
        masters: out,
        degraded:
          itemRes.isServerStatusFailure ||
          !isItemLinksSchemaMissingError(itemRes.error),
      };
    }

    const itemIdSet = new Set<string>();
    for (const row of denseArrayElements(itemRes.data)) {
      if (!isPlainRecord(row)) continue;
      const itemId = readSafeEntityKey(ownProp(row, 'id'));
      if (itemId) itemIdSet.add(itemId);
    }
    const itemIds = Array.from(itemIdSet);
    if (itemIds.length === 0) {
      return { masters: out, degraded: false };
    }

    for (let i = 0; i < itemIds.length; i += CLIENT_IN_FILTER_CHUNK_SIZE) {
      const itemChunk = itemIds.slice(i, i + CLIENT_IN_FILTER_CHUNK_SIZE);
      const masterQuery = fromMethod('master_products');
      const masterSelect = resolveObjectMethod<(cols: string) => unknown>(
        masterQuery,
        'select'
      );
      if (!masterSelect) {
        return { masters: [], degraded: true };
      }
      const masterRes = await runBuilderChain(masterSelect('*'), [
        { method: 'eq', args: ['status', 'published'] },
        { method: 'in', args: ['item_id', itemChunk] },
        { method: 'gte', args: ['min_price', 1] },
        { method: 'order', args: ['merchant_count', { ascending: false }] },
        { method: 'order', args: ['id', { ascending: true }] },
        { method: 'limit', args: [limit] },
      ]);
      if (masterRes.hasError) {
        return {
          masters: [],
          degraded:
            masterRes.isServerStatusFailure ||
            !isItemLinksSchemaMissingError(masterRes.error),
        };
      }
      for (const row of denseArrayElements(masterRes.data)) {
        const normalized = normalizeMasterProductRecord(row);
        if (normalized) out.push(normalized);
      }
    }
  } catch (err) {
    return {
      masters: [],
      degraded: !isItemLinksSchemaMissingError(err),
    };
  }
  return { masters: out, degraded: false };
}

async function fetchMasterProductsFromClient(
  client: DealRadarSupabaseClient,
  cat: CanonicalCategorySlug | 'all',
  limit: number,
  categorySlugById: ReadonlyMap<string, string>
): Promise<MasterProduct[]> {
  const fromMethod = resolveObjectMethod<(table: string) => unknown>(
    client,
    'from'
  );
  if (!fromMethod) {
    throw new RateDataUnavailableError('deal radar', {
      message: 'Deal radar client is unavailable',
    });
  }

  const categoryId =
    cat !== 'all' ? resolveCategoryIdForSlug(categorySlugById, cat) : undefined;

  const rpcMethod = resolveObjectMethod<
    (fn: string, params?: Record<string, unknown>) => PromiseLike<unknown>
  >(client, 'rpc');
  if (rpcMethod) {
    const rawRpc = await rpcMethod('search_master_products', {
      p_category_id: categoryId,
      p_min_price: 1,
      p_sort: 'merchants_desc',
      p_limit: limit,
    });
    const { data, error, hasError, isServerStatusFailure } =
      readDbResponse(rawRpc);
    if (!hasError) {
      const out: MasterProduct[] = [];
      for (const row of denseArrayElements(data)) {
        const normalized = normalizeMasterProductRecord(row);
        if (normalized) out.push(normalized);
      }
      return out;
    }
    const details = readErrorDetails(error);
    if (
      isServerStatusFailure ||
      !details.code ||
      !MISSING_RPC_CODES.has(details.code)
    ) {
      throw new RateDataUnavailableError('master products', details);
    }
  }

  const query = fromMethod('master_products');
  const selectMethod = resolveObjectMethod<(cols: string) => unknown>(
    query,
    'select'
  );
  if (!selectMethod) {
    throw new RateDataUnavailableError('master products', {
      message: 'Master products query builder is invalid',
    });
  }
  const steps: Array<{ method: string; args: unknown[] }> = [
    { method: 'eq', args: ['status', 'published'] },
    ...(categoryId
      ? [{ method: 'eq', args: ['category_id', categoryId] }]
      : []),
    { method: 'gte', args: ['min_price', 1] },
    { method: 'order', args: ['merchant_count', { ascending: false }] },
    { method: 'limit', args: [limit] },
  ];
  const { data, error, hasError } = await runBuilderChain(
    selectMethod('*'),
    steps
  );
  if (hasError) {
    throw new RateDataUnavailableError(
      'master products',
      readErrorDetails(error)
    );
  }
  const out: MasterProduct[] = [];
  for (const row of denseArrayElements(data)) {
    const normalized = normalizeMasterProductRecord(row);
    if (normalized) out.push(normalized);
  }
  return out;
}

function normalizeClientOfferRow(
  raw: unknown,
  merchantMetadata?: Record<string, unknown> | null,
  hasCommunityBaitWarning = false,
  merchantFollowerCount?: number | null
): {
  clusterId: string;
  offer: MerchantOffer;
} | null {
  if (!isPlainRecord(raw)) return null;
  const clusterId = readSafeEntityKey(ownProp(raw, 'cluster_id'));
  if (!clusterId) return null;

  const rawMerchant = ownProp(raw, 'merchant');
  if (isPlainRecord(rawMerchant)) {
    return {
      clusterId,
      offer: raw as unknown as MerchantOffer,
    };
  }

  const platform = readNullableString(ownProp(raw, 'platform')) ?? 'shopee';
  // Strict DOSafe provenance gate (#4817): require non-empty threat_source
  // before treating v_products_with_merchant_trust dosafe_risk_score as DOSafe
  // scam intelligence, never trust unverified bare risk_score or leaky
  // threat_risk_score, and never coerce an unscored seller to risk_score=0.
  const hasRealDosafe = hasDosafeProvenance(ownProp(raw, 'threat_source'));
  const dosafeRisk = hasRealDosafe
    ? readFiniteNumberOrNull(ownProp(raw, 'dosafe_risk_score'))
    : null;
  const reviewRisk = readFiniteNumberOrNull(ownProp(raw, 'review_risk_score'));
  const rawBreakdown = ownProp(raw, 'review_risk_breakdown');
  const safeBreakdown = isPlainRecord(rawBreakdown)
    ? (copySafeOwnValue(rawBreakdown) as Record<string, unknown>)
    : null;
  const safeMetadata = isPlainRecord(merchantMetadata)
    ? (copySafeOwnValue(merchantMetadata) as Record<string, unknown>)
    : null;
  const pricingRisk = extractMerchantPricingRisk(safeBreakdown, safeMetadata);
  const splitCombined = readFiniteNumberOrNull(
    safeBreakdown ? ownProp(safeBreakdown, 'combined_risk_score') : null
  );
  const breakdownTotalReviews = readFiniteNumberOrNull(
    safeBreakdown ? ownProp(safeBreakdown, 'total_reviews') : null
  );
  const hasMeasuredReviewRisk =
    reviewRisk !== null &&
    (reviewRisk > 0 ||
      (breakdownTotalReviews !== null && breakdownTotalReviews > 0));
  const riskScore =
    dosafeRisk !== null || splitCombined !== null || hasMeasuredReviewRisk
      ? Math.max(
          dosafeRisk ?? 0,
          splitCombined ?? 0,
          hasMeasuredReviewRisk ? (reviewRisk ?? 0) : 0
        )
      : null;

  const hasBaitWarning =
    hasCommunityBaitWarning ||
    extractMerchantBaitSignal(safeBreakdown, safeMetadata).hasAnyBaitWarning;

  const rawTitle = readNullableString(ownProp(raw, 'title'));
  const rawPriceObservedAt = readNullableString(
    ownProp(raw, 'price_observed_at')
  );
  const rawLastCrawledAt = readNullableString(ownProp(raw, 'last_crawled_at'));
  const rawUpdatedAt = readNullableString(ownProp(raw, 'updated_at'));
  const ratingCount = readNonNegativeCount(ownProp(raw, 'rating_count'));
  const effectiveFollowerCount =
    typeof merchantFollowerCount === 'number' &&
    Number.isFinite(merchantFollowerCount) &&
    merchantFollowerCount >= 0
      ? readNonNegativeCount(merchantFollowerCount)
      : readNonNegativeCount(
          ownProp(raw, 'merchant_follower_count') ??
            ownProp(raw, 'follower_count')
        );
  const offer = {
    id: readNullableString(ownProp(raw, 'id')) ?? '',
    platform,
    ...(rawTitle ? { title: rawTitle } : {}),
    url: readNullableString(ownProp(raw, 'url')) ?? '',
    price_current: ownProp(raw, 'price_current'),
    price_original: ownProp(raw, 'price_original'),
    rating_count: ratingCount,
    availability: ownProp(raw, 'availability'),
    observed_at:
      readNullableString(ownProp(raw, 'observed_at')) ?? rawLastCrawledAt,
    ...(rawPriceObservedAt ? { price_observed_at: rawPriceObservedAt } : {}),
    ...(rawLastCrawledAt ? { last_crawled_at: rawLastCrawledAt } : {}),
    ...(rawUpdatedAt ? { updated_at: rawUpdatedAt } : {}),
    currency: ownProp(raw, 'currency'),
    merchant: {
      id: readNullableString(ownProp(raw, 'merchant_id')) ?? '',
      name: readNullableString(ownProp(raw, 'merchant_name')) ?? '',
      platform,
      is_official: ownProp(raw, 'merchant_is_official') === true,
      follower_count: effectiveFollowerCount,
      risk_score: riskScore,
      dosafe_risk_score: dosafeRisk,
      pricing_risk_score: pricingRisk?.score ?? null,
      pricing_risk: pricingRisk,
      review_risk_score: reviewRisk,
      ...(safeBreakdown ? { review_risk_breakdown: safeBreakdown } : {}),
      ...(hasBaitWarning ? { bait_price_warning: true } : {}),
    },
  } as unknown as MerchantOffer;

  return { clusterId, offer };
}

async function fetchOffersBatchFromClient(
  client: DealRadarSupabaseClient,
  masterIds: readonly string[]
): Promise<Map<string, MerchantOffer[]>> {
  const fromMethod = resolveObjectMethod<(table: string) => unknown>(
    client,
    'from'
  );
  if (!fromMethod) {
    throw new RateDataUnavailableError('deal radar offers', {
      message: 'Deal radar client is unavailable',
    });
  }

  const uniqueMasterIds = Array.from(new Set(masterIds));
  if (uniqueMasterIds.length === 0) {
    return new Map<string, MerchantOffer[]>();
  }

  const queryOffersChunk = async (
    tableName: string,
    masterChunk: string[]
  ): Promise<unknown[]> => {
    const res = await runPagedBuilderChain(() => {
      const query = fromMethod(tableName);
      const selectMethod = resolveObjectMethod<(cols: string) => unknown>(
        query,
        'select'
      );
      if (!selectMethod) {
        throw new RateDataUnavailableError('deal radar offers', {
          message: 'Offers query builder is invalid',
        });
      }
      return selectMethod('*');
    }, [
      { method: 'in', args: ['cluster_id', masterChunk] },
      { method: 'order', args: ['price_current', { ascending: true }] },
      { method: 'order', args: ['id', { ascending: true }] },
    ]);
    if (res.hasError) {
      throw new RateDataUnavailableError(
        'deal radar offers',
        readErrorDetails(res.error)
      );
    }
    return res.data;
  };

  // Fail closed on v_products_with_merchant_trust errors (#4817): never fall
  // back to unverified raw `products` rows lacking trust-view provenance.
  // Chunk masterIds and paginate in <=1000-row slices so large batches never
  // hit HTTP 414 or PostgREST silent truncation (#4868).
  const rawRows: unknown[] = [];
  const seenOfferKeys = new Set<string>();
  for (
    let i = 0;
    i < uniqueMasterIds.length;
    i += CLIENT_IN_FILTER_CHUNK_SIZE
  ) {
    const chunk = uniqueMasterIds.slice(i, i + CLIENT_IN_FILTER_CHUNK_SIZE);
    const chunkRows = await queryOffersChunk(
      'v_products_with_merchant_trust',
      chunk
    );
    for (let j = 0; j < chunkRows.length; j += 1) {
      const row = chunkRows[j];
      if (isPlainRecord(row)) {
        const rowId = readSafeEntityKey(ownProp(row, 'id'));
        if (rowId) {
          const clusterId = readSafeEntityKey(ownProp(row, 'cluster_id')) ?? '';
          const dedupeKey = `${clusterId}\u0000${rowId}`;
          if (seenOfferKeys.has(dedupeKey)) continue;
          seenOfferKeys.add(dedupeKey);
        }
      }
      rawRows.push(row);
    }
  }
  const merchantIdsNeeded = new Set<string>();
  for (const row of rawRows) {
    if (!isPlainRecord(row) || isPlainRecord(ownProp(row, 'merchant'))) {
      continue;
    }
    const mid = readSafeEntityKey(ownProp(row, 'merchant_id'));
    if (mid) merchantIdsNeeded.add(mid);
  }

  // Hydrate merchants.follower_count + metadata (failing closed on DB error)
  // and community bait report summaries so client-backed Deal Radar runs
  // enforce the exact same pricingRisk <= 30, !hasBaitWarning, and seller
  // evidence gates as default Data Cache runs (#4817, #4818).
  const followerCountByMerchantId = new Map<string, number>();
  const metadataByMerchantId = new Map<string, Record<string, unknown>>();
  const communityBaitMerchantIds = new Set<string>();
  const allMerchantIds = Array.from(merchantIdsNeeded);
  for (let i = 0; i < allMerchantIds.length; i += CLIENT_IN_FILTER_CHUNK_SIZE) {
    const chunk = allMerchantIds.slice(i, i + CLIENT_IN_FILTER_CHUNK_SIZE);
    const merchantsQuery = fromMethod('merchants');
    const selectMerchants = resolveObjectMethod<(cols: string) => unknown>(
      merchantsQuery,
      'select'
    );
    if (selectMerchants) {
      const mRes = await runBuilderChain(
        selectMerchants('id, follower_count, metadata'),
        [{ method: 'in', args: ['id', chunk] }]
      );
      if (mRes.hasError) {
        throw new RateDataUnavailableError(
          'deal radar merchant metadata',
          readErrorDetails(mRes.error)
        );
      }
      for (const mRow of denseArrayElements(mRes.data)) {
        if (!isPlainRecord(mRow)) continue;
        const mId = readSafeEntityKey(ownProp(mRow, 'id'));
        if (!mId) continue;
        const rawFollowers = ownProp(mRow, 'follower_count');
        if (rawFollowers !== undefined && rawFollowers !== null) {
          followerCountByMerchantId.set(
            mId,
            readNonNegativeCount(rawFollowers)
          );
        }
        const meta = ownProp(mRow, 'metadata');
        if (isPlainRecord(meta)) {
          metadataByMerchantId.set(
            mId,
            copySafeOwnValue(meta) as Record<string, unknown>
          );
        }
      }
    }

    const rpcMethod = resolveObjectMethod<
      (fn: string, params: Record<string, unknown>) => PromiseLike<unknown>
    >(client, 'rpc');
    if (rpcMethod) {
      const bRes = readDbResponse(
        await rpcMethod('get_merchant_bait_report_summary', {
          p_merchant_ids: chunk,
        })
      );
      if (bRes.hasError) {
        const bDetails = readErrorDetails(bRes.error);
        if (
          bRes.isServerStatusFailure ||
          !bDetails.code ||
          !MISSING_RPC_CODES.has(bDetails.code)
        ) {
          throw new RateDataUnavailableError(
            'deal radar community bait summaries',
            bDetails
          );
        }
      } else {
        for (const bRow of denseArrayElements(bRes.data)) {
          if (!isPlainRecord(bRow)) continue;
          const mId = readSafeEntityKey(ownProp(bRow, 'merchant_id'));
          const reporters = readFiniteNumberOrNull(
            ownProp(bRow, 'unique_reporters_90d')
          );
          if (mId && reporters !== null && reporters >= 3) {
            communityBaitMerchantIds.add(mId);
          }
        }
      }
    }
  }

  const byMaster = new Map<string, MerchantOffer[]>();
  for (const row of rawRows) {
    const mid = isPlainRecord(row)
      ? readSafeEntityKey(ownProp(row, 'merchant_id'))
      : null;
    const parsed = normalizeClientOfferRow(
      row,
      mid ? (metadataByMerchantId.get(mid) ?? null) : null,
      mid ? communityBaitMerchantIds.has(mid) : false,
      mid ? (followerCountByMerchantId.get(mid) ?? null) : null
    );
    if (!parsed) continue;
    const list = byMaster.get(parsed.clusterId) ?? [];
    list.push(parsed.offer);
    byMaster.set(parsed.clusterId, list);
  }
  return byMaster;
}

const ITEM_SCHEMA_MISSING_CODES = new Set([
  '42P01',
  '42703',
  'PGRST204',
  'PGRST205',
]);

function isItemLinksSchemaMissingError(error: unknown): boolean {
  if (isRateDataUnavailableError(error)) return false;
  if (!error || typeof error !== 'object' || safeIsArray(error)) {
    return false;
  }
  const isErrInstance = safeIsError(error);
  if (!isErrInstance && !isSafePlainRecord(error)) {
    return false;
  }
  const statusProp = safeReadOwnObjectProp(error, 'status');
  if (!statusProp.ok) return false;
  if (statusProp.present) {
    if (Object.is(statusProp.value, -0) || statusProp.value === 0) {
      return false;
    }
    const parsed = parseEnvelopeHttpStatus(statusProp.value);
    if (!parsed.ok || isNonActionablePostgrestStatus(parsed.status)) {
      return false;
    }
  }
  try {
    if (error instanceof ItemModelUnavailableError) return true;
  } catch {
    return false;
  }
  const nameProp = safeReadOwnObjectProp(error, 'name');
  if (!nameProp.ok) return false;
  if (nameProp.present && nameProp.value === 'ItemModelUnavailableError') {
    return true;
  }
  const details = readErrorDetails(error);
  if (details.code) {
    return ITEM_SCHEMA_MISSING_CODES.has(details.code.trim().toUpperCase());
  }
  return isMissingSchemaTableError(error);
}

async function fetchItemLinksFromClientWithStatus(
  client: DealRadarSupabaseClient,
  masterIds: readonly string[]
): Promise<{
  readonly links: Map<string, MasterItemLink>;
  readonly degraded: boolean;
}> {
  const out = new Map<string, MasterItemLink>();
  const uniqueMasterIds = Array.from(new Set(masterIds));
  if (uniqueMasterIds.length === 0) {
    return { links: out, degraded: false };
  }
  const fromMethod = resolveObjectMethod<(table: string) => unknown>(
    client,
    'from'
  );
  if (!fromMethod) {
    return { links: out, degraded: true };
  }

  try {
    const itemIdByMasterId = new Map<string, string>();
    const itemIds = new Set<string>();
    for (
      let i = 0;
      i < uniqueMasterIds.length;
      i += CLIENT_IN_FILTER_CHUNK_SIZE
    ) {
      const masterChunk = uniqueMasterIds.slice(
        i,
        i + CLIENT_IN_FILTER_CHUNK_SIZE
      );
      const masterQuery = fromMethod('master_products');
      const masterSelect = resolveObjectMethod<(cols: string) => unknown>(
        masterQuery,
        'select'
      );
      if (!masterSelect) {
        return { links: out, degraded: true };
      }
      const masterRes = await runBuilderChain(masterSelect('id, item_id'), [
        { method: 'in', args: ['id', masterChunk] },
      ]);
      if (masterRes.hasError) {
        return {
          links: out,
          degraded:
            masterRes.isServerStatusFailure ||
            !isItemLinksSchemaMissingError(masterRes.error),
        };
      }

      for (const row of denseArrayElements(masterRes.data)) {
        if (!isPlainRecord(row)) continue;
        const mId = readSafeEntityKey(ownProp(row, 'id'));
        const iId = readSafeEntityKey(ownProp(row, 'item_id'));
        if (!mId || !iId) continue;
        itemIdByMasterId.set(mId, iId);
        itemIds.add(iId);
      }
    }
    if (itemIds.size === 0) {
      return { links: out, degraded: false };
    }

    const itemIdList = Array.from(itemIds);
    const itemsById = new Map<string, RateItem>();
    const variantsByItemId = new Map<string, RateItemVariant[]>();
    const seenVariantIdsByItem = new Map<string, Set<string>>();

    for (let i = 0; i < itemIdList.length; i += CLIENT_IN_FILTER_CHUNK_SIZE) {
      const itemChunk = itemIdList.slice(i, i + CLIENT_IN_FILTER_CHUNK_SIZE);
      const [itemsRes, variantsRes] = await Promise.all([
        (async () => {
          const itemQuery = fromMethod('items');
          const itemSelect = resolveObjectMethod<(cols: string) => unknown>(
            itemQuery,
            'select'
          );
          if (!itemSelect) {
            return {
              data: null,
              error: { message: 'Items query builder is invalid' },
              status: null,
              hasError: true,
              isServerStatusFailure: true,
            };
          }
          return runBuilderChain(itemSelect('*'), [
            { method: 'in', args: ['id', itemChunk] },
          ]);
        })(),
        runPagedBuilderChain(() => {
          const variantQuery = fromMethod('master_products');
          const variantSelect = resolveObjectMethod<(cols: string) => unknown>(
            variantQuery,
            'select'
          );
          if (!variantSelect) {
            throw new Error('Variant query builder is invalid');
          }
          return variantSelect('*');
        }, [
          { method: 'in', args: ['item_id', itemChunk] },
          { method: 'order', args: ['id', { ascending: true }] },
        ]),
      ]);
      if (itemsRes.hasError || variantsRes.hasError) {
        const itemsMissing =
          !itemsRes.hasError ||
          (!itemsRes.isServerStatusFailure &&
            isItemLinksSchemaMissingError(itemsRes.error));
        const variantsMissing =
          !variantsRes.hasError ||
          (!variantsRes.isServerStatusFailure &&
            isItemLinksSchemaMissingError(variantsRes.error));
        return {
          links: out,
          degraded: !(itemsMissing && variantsMissing),
        };
      }

      for (const row of denseArrayElements(itemsRes.data)) {
        const item = normalizeRateItemRecord(row);
        if (item) itemsById.set(item.id, item);
      }
      for (const row of variantsRes.data) {
        if (!isPlainRecord(row)) continue;
        const itemId = readSafeEntityKey(ownProp(row, 'item_id'));
        if (!itemId) continue;
        const variant = normalizeRateItemVariantRecord(row, itemId);
        if (!variant) continue;
        let seen = seenVariantIdsByItem.get(itemId);
        if (!seen) {
          seen = new Set<string>();
          seenVariantIdsByItem.set(itemId, seen);
        }
        if (seen.has(variant.id)) continue;
        seen.add(variant.id);
        const list = variantsByItemId.get(itemId) ?? [];
        list.push(variant);
        variantsByItemId.set(itemId, list);
      }
    }

    for (const [masterId, itemId] of itemIdByMasterId.entries()) {
      const item = itemsById.get(itemId);
      if (!item) continue;
      out.set(masterId, {
        item,
        variants: variantsByItemId.get(itemId) ?? [],
      });
    }
  } catch (err) {
    return {
      links: new Map<string, MasterItemLink>(),
      degraded: !isItemLinksSchemaMissingError(err),
    };
  }
  return { links: out, degraded: false };
}

export interface CrossPlatformDealRadarWithStatusResult {
  readonly radar: CrossPlatformDealRadarResponse;
  readonly categoryMapDegraded: boolean;
  readonly itemLinksDegraded: boolean;
  readonly degraded: boolean;
}

type CompactOfferTuple = readonly [
  id: string,
  platform: string,
  title: string,
  url: string,
  priceCurrent: number,
  priceOriginal: number | string | null,
  ratingCount: number,
  availability: string | null,
  observedAt: string | null,
  currency: string | null,
  merchantIdx: number,
  sourceFreshness: string | null,
];

interface CompactDealRadarCluster {
  readonly m: MasterProduct;
  readonly o: readonly CompactOfferTuple[];
}

interface DealRadarRawDatasetPayload {
  readonly generatedAt: string;
  readonly merchants: readonly Record<string, unknown>[];
  readonly clusters: readonly CompactDealRadarCluster[];
  readonly itemsByIdEntries: ReadonlyArray<readonly [string, MasterItemLink]>;
  readonly masterToItemIdEntries: ReadonlyArray<readonly [string, string]>;
  readonly categorySlugEntries: ReadonlyArray<readonly [string, string]>;
  readonly displayNamesBySlugEntries?: ReadonlyArray<
    readonly [string, LocalizedDisplayNames]
  >;
}

interface DealRadarRawDatasetWithStatusResult {
  readonly dataset: DealRadarRawDatasetPayload;
  readonly categoryMapDegraded: boolean;
  readonly itemLinksDegraded: boolean;
  readonly degraded: boolean;
}

interface DegradedDealRadarSentinelPayload {
  readonly dataset: DealRadarRawDatasetPayload;
  readonly categoryMapDegraded: boolean;
  readonly itemLinksDegraded: boolean;
}

const DEGRADED_DEAL_RADAR_PAYLOADS = new WeakMap<
  DegradedDealRadarSentinel,
  DegradedDealRadarSentinelPayload
>();

class DegradedDealRadarSentinel extends Error {
  constructor(payload: DegradedDealRadarSentinelPayload) {
    super('Deal radar auxiliary lookup degraded');
    this.name = 'DegradedDealRadarSentinel';
    DEGRADED_DEAL_RADAR_PAYLOADS.set(this, payload);
  }
}

function isDegradedDealRadarSentinel(
  err: unknown
): err is DegradedDealRadarSentinel {
  try {
    return err instanceof DegradedDealRadarSentinel;
  } catch {
    return false;
  }
}

function resolveDealRadarCandidateFetchLimit(
  cat: CanonicalCategorySlug | 'all',
  plat: string,
  lim: number,
  officialOnly: boolean,
  minTrust: number
): number {
  const baseLimit = Math.max(36, lim * 2);
  if (cat === 'all' && (plat !== 'all' || officialOnly || minTrust > 0)) {
    return Math.min(Math.max(lim * 8, 200), MAX_DEAL_RADAR_CLUSTERS);
  }
  return baseLimit;
}

function mapEntriesToSafeMap<V>(entries: unknown): Map<string, V> {
  const out = new Map<string, V>();
  for (const entry of denseArrayElements(entries)) {
    if (!safeIsArray(entry) || entry.length < 2) continue;
    const key = readSafeEntityKey(entry[0]);
    if (!key) continue;
    out.set(key, entry[1] as V);
  }
  return out;
}

function deduplicateItemLinksForCache(
  itemLinks: ReadonlyMap<string, MasterItemLink>,
  allowedMasterIds: ReadonlySet<string>
): {
  itemsByIdEntries: Array<[string, MasterItemLink]>;
  masterToItemIdEntries: Array<[string, string]>;
} {
  const itemsById = new Map<string, MasterItemLink>();
  const masterToItemIdEntries: Array<[string, string]> = [];
  for (const [masterId, link] of itemLinks.entries()) {
    if (!allowedMasterIds.has(masterId)) continue;
    const itemId = readSafeEntityKey(link.item?.id);
    if (!itemId) continue;
    if (!itemsById.has(itemId)) {
      itemsById.set(itemId, link);
    }
    masterToItemIdEntries.push([masterId, itemId]);
  }
  return {
    itemsByIdEntries: Array.from(itemsById.entries()),
    masterToItemIdEntries,
  };
}

function rebuildItemLinksFromDeduplicatedEntries(
  itemsByIdEntries: unknown,
  masterToItemIdEntries: unknown
): Map<string, MasterItemLink> {
  const itemsById = normalizeItemLinksMap(
    mapEntriesToSafeMap<MasterItemLink>(itemsByIdEntries)
  );
  const out = new Map<string, MasterItemLink>();
  for (const entry of denseArrayElements(masterToItemIdEntries)) {
    if (!safeIsArray(entry) || entry.length < 2) continue;
    const masterId = readSafeEntityKey(entry[0]);
    const itemId = readSafeEntityKey(entry[1]);
    if (!masterId || !itemId) continue;
    const link = itemsById.get(itemId);
    if (link) {
      out.set(masterId, link);
    }
  }
  return out;
}

function projectMasterForRadarCache(
  rawMaster: MasterProduct,
  canonicalCategorySlug: CanonicalCategorySlug | null
): { master: MasterProduct; displayNames?: LocalizedDisplayNames } | null {
  const normalized = normalizeMasterProductRecord(rawMaster);
  if (!normalized) return null;
  const imageUrl = resolveSafeProductImageUrl(normalized);
  const metaCategorySlug = normalized.metadata
    ? readNullableString(ownProp(normalized.metadata, 'category_slug'))
    : null;
  const metaCurrency = normalized.metadata
    ? readNullableString(ownProp(normalized.metadata, 'currency'))
    : null;
  const specsCategorySlug = normalized.specifications
    ? readNullableString(ownProp(normalized.specifications, 'category_slug'))
    : null;
  const metadata: Record<string, unknown> = {};
  if (metaCategorySlug) metadata.category_slug = metaCategorySlug;
  if (metaCurrency) metadata.currency = metaCurrency;
  const specifications: Record<string, unknown> = {};
  if (specsCategorySlug) specifications.category_slug = specsCategorySlug;

  const displayNames = canonicalCategorySlug
    ? buildLocalizedDisplayNames(normalized, {
        categorySlug: canonicalCategorySlug,
      })
    : undefined;

  const projected: Record<string, unknown> = {
    ...(normalized.id ? { id: normalized.id } : {}),
    slug: normalized.slug,
    name: normalized.name,
    ...(normalized.brand ? { brand: normalized.brand } : {}),
    ...(normalized.model ? { model: normalized.model } : {}),
    ...(normalized.category_id ? { category_id: normalized.category_id } : {}),
    ...(normalized.category_slug
      ? { category_slug: normalized.category_slug }
      : {}),
    ...(normalized.entity_type ? { entity_type: normalized.entity_type } : {}),
    ...(normalized.rating_score !== null
      ? { rating_score: normalized.rating_score }
      : {}),
    ...(normalized.user_rating_weighted !== null
      ? { user_rating_weighted: normalized.user_rating_weighted }
      : {}),
    ...(normalized.average_rating !== null
      ? { average_rating: normalized.average_rating }
      : {}),
    ...(normalized.total_reviews !== null
      ? { total_reviews: normalized.total_reviews }
      : {}),
    ...(normalized.authentic_review_count !== null
      ? { authentic_review_count: normalized.authentic_review_count }
      : {}),
    ...(normalized.expert_rating !== null
      ? { expert_rating: normalized.expert_rating }
      : {}),
    ...(imageUrl ? { thumbnail: imageUrl } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(Object.keys(specifications).length > 0 ? { specifications } : {}),
    ...(normalized.item_slug ? { item_slug: normalized.item_slug } : {}),
    ...(normalized.variant_key ? { variant_key: normalized.variant_key } : {}),
    ...(normalized.item_variants
      ? { item_variants: normalized.item_variants }
      : {}),
  };

  return {
    master: projected as unknown as MasterProduct,
    ...(displayNames ? { displayNames } : {}),
  };
}

function projectOfferForRadarCache(
  rawOffer: unknown
): { offer: MerchantOffer; sourceFreshness: string | null } | null {
  const normalized = normalizeOfferRecord(rawOffer);
  if (!normalized) return null;
  const sourceFreshness = extractOfferSourceFreshness(rawOffer);
  const rawMerchant = isPlainRecord(normalized.merchant)
    ? normalized.merchant
    : null;
  const merchantId = rawMerchant
    ? readStringOrEmpty(ownProp(rawMerchant, 'id'))
    : '';
  const merchantName = rawMerchant
    ? readStringOrEmpty(ownProp(rawMerchant, 'name'))
    : '';
  const isOfficial = rawMerchant
    ? ownProp(rawMerchant, 'is_official') === true
    : false;
  const followerCount = rawMerchant
    ? readNonNegativeCount(ownProp(rawMerchant, 'follower_count'))
    : 0;
  const riskScore = rawMerchant
    ? readFiniteNumberOrNull(ownProp(rawMerchant, 'risk_score'))
    : null;
  const dosafeRiskScore = rawMerchant
    ? readFiniteNumberOrNull(ownProp(rawMerchant, 'dosafe_risk_score'))
    : null;
  const pricingRiskScore = rawMerchant
    ? readFiniteNumberOrNull(ownProp(rawMerchant, 'pricing_risk_score'))
    : null;
  const reviewRiskScore = rawMerchant
    ? readFiniteNumberOrNull(ownProp(rawMerchant, 'review_risk_score'))
    : null;
  const rawBreakdown = rawMerchant
    ? ownProp(rawMerchant, 'review_risk_breakdown')
    : null;
  const totalReviews = isPlainRecord(rawBreakdown)
    ? readNonNegativeCount(ownProp(rawBreakdown, 'total_reviews'))
    : 0;
  const hasBaitWarning = rawMerchant
    ? ownProp(rawMerchant, 'bait_price_warning') === true
    : false;

  const merchant: Record<string, unknown> = {
    ...(merchantId ? { id: merchantId } : {}),
    ...(merchantName ? { name: merchantName } : {}),
    ...(isOfficial ? { is_official: true } : {}),
    ...(followerCount > 0 ? { follower_count: followerCount } : {}),
    ...(riskScore !== null ? { risk_score: riskScore } : {}),
    ...(dosafeRiskScore !== null ? { dosafe_risk_score: dosafeRiskScore } : {}),
    ...(pricingRiskScore !== null
      ? { pricing_risk_score: pricingRiskScore }
      : {}),
    ...(reviewRiskScore !== null ? { review_risk_score: reviewRiskScore } : {}),
    ...(totalReviews > 0
      ? { review_risk_breakdown: { total_reviews: totalReviews } }
      : {}),
    ...(hasBaitWarning ? { bait_price_warning: true } : {}),
  };

  // Preserve `normalized.observed_at` untouched so unknown observation times
  // are never promoted to stale `updated_at` timestamps on the second
  // `isOfferCurrent` check (DOS/Rate#6570).
  const projected: Record<string, unknown> = {
    ...(normalized.id ? { id: normalized.id } : {}),
    platform: normalized.platform,
    ...(normalized.title ? { title: normalized.title } : {}),
    ...(normalized.url ? { url: normalized.url } : {}),
    price_current: normalized.price_current,
    ...(normalized.price_original !== null
      ? { price_original: normalized.price_original }
      : {}),
    ...(normalized.rating_count && normalized.rating_count > 0
      ? { rating_count: normalized.rating_count }
      : {}),
    ...(normalized.availability !== undefined
      ? { availability: normalized.availability }
      : {}),
    ...(normalized.observed_at ? { observed_at: normalized.observed_at } : {}),
    ...(normalized.currency !== undefined
      ? { currency: normalized.currency }
      : {}),
    merchant,
  };
  return {
    offer: projected as unknown as MerchantOffer,
    sourceFreshness,
  };
}

function buildCompactDealRadarDataset(
  retailMasters: readonly MasterProduct[],
  offersByMaster: ReadonlyMap<string, MerchantOffer[]>,
  itemLinks: ReadonlyMap<string, MasterItemLink>,
  categorySlugById: ReadonlyMap<string, string>
): DealRadarRawDatasetPayload {
  const clusters: CompactDealRadarCluster[] = [];
  const merchants: Record<string, unknown>[] = [];
  const merchantIndexBySignature = new Map<string, number>();
  const keptMasterIds = new Set<string>();
  const displayNamesBySlugEntries: Array<[string, LocalizedDisplayNames]> = [];
  const seenDisplayNameSlugs = new Set<string>();

  const internMerchant = (merchant: Record<string, unknown>): number => {
    const signature = JSON.stringify(merchant);
    const existing = merchantIndexBySignature.get(signature);
    if (existing !== undefined) return existing;
    const idx = merchants.length;
    merchants.push(merchant);
    merchantIndexBySignature.set(signature, idx);
    return idx;
  };

  for (const rawMaster of retailMasters) {
    const normalizedMaster = normalizeMasterProductRecord(rawMaster);
    if (!normalizedMaster) continue;
    const rawItemLink = normalizedMaster.id
      ? itemLinks.get(normalizedMaster.id)
      : undefined;
    const masterCategorySlug = getMasterProductCategorySlug(
      normalizedMaster,
      categorySlugById
    );
    const matchedVariant = rawItemLink
      ? (rawItemLink.variants.find((v) => v.id === normalizedMaster.id) ??
        rawItemLink.variants.find((v) => v.slug === normalizedMaster.slug))
      : undefined;
    const canonicalTarget = resolveCanonicalItemTarget({
      slug: normalizedMaster.slug,
      categorySlug: masterCategorySlug,
      itemSlug:
        rawItemLink?.item.slug ??
        (typeof normalizedMaster.item_slug === 'string'
          ? normalizedMaster.item_slug
          : null),
      itemCategorySlug:
        rawItemLink?.item.category_id && categorySlugById.size > 0
          ? categorySlugById.get(rawItemLink.item.category_id)
          : null,
      variantKey:
        matchedVariant?.variant_key ??
        (typeof normalizedMaster.variant_key === 'string'
          ? normalizedMaster.variant_key
          : null),
      variantCount: rawItemLink
        ? rawItemLink.variants.length
        : safeIsArray(normalizedMaster.item_variants)
          ? normalizedMaster.item_variants.length
          : null,
    });

    const projectedMaster = projectMasterForRadarCache(
      rawMaster,
      canonicalTarget.categorySlug
    );
    if (!projectedMaster) continue;

    const rawOffers = normalizedMaster.id
      ? (offersByMaster.get(normalizedMaster.id) ?? [])
      : [];
    const projectedOffers: CompactOfferTuple[] = [];
    for (const rawOffer of rawOffers) {
      const projected = projectOfferForRadarCache(rawOffer);
      if (!projected) continue;
      const { offer: projectedOffer, sourceFreshness } = projected;
      const merchantObj = isPlainRecord(projectedOffer.merchant)
        ? (projectedOffer.merchant as unknown as Record<string, unknown>)
        : {};
      const merchantIdx = internMerchant(merchantObj);
      projectedOffers.push([
        projectedOffer.id ?? '',
        projectedOffer.platform,
        projectedOffer.title ?? '',
        projectedOffer.url ?? '',
        projectedOffer.price_current,
        projectedOffer.price_original ?? null,
        projectedOffer.rating_count ?? 0,
        projectedOffer.availability ?? null,
        projectedOffer.observed_at ?? null,
        (projectedOffer as { currency?: string }).currency ?? null,
        merchantIdx,
        sourceFreshness,
      ]);
    }
    if (projectedOffers.length < 2) continue;

    if (normalizedMaster.id) keptMasterIds.add(normalizedMaster.id);
    if (
      projectedMaster.displayNames &&
      !seenDisplayNameSlugs.has(normalizedMaster.slug)
    ) {
      seenDisplayNameSlugs.add(normalizedMaster.slug);
      displayNamesBySlugEntries.push([
        normalizedMaster.slug,
        projectedMaster.displayNames,
      ]);
    }
    clusters.push({ m: projectedMaster.master, o: projectedOffers });
  }

  const { itemsByIdEntries, masterToItemIdEntries } =
    deduplicateItemLinksForCache(itemLinks, keptMasterIds);

  return {
    generatedAt: new Date().toISOString(),
    merchants,
    clusters,
    itemsByIdEntries,
    masterToItemIdEntries,
    categorySlugEntries: Array.from(categorySlugById.entries()),
    ...(displayNamesBySlugEntries.length > 0
      ? { displayNamesBySlugEntries }
      : {}),
  };
}

function trimDealRadarDatasetToBudget(
  dataset: DealRadarRawDatasetPayload,
  maxBytes: number
): DealRadarRawDatasetPayload {
  const rebuildTrimmed = (keepCount: number): DealRadarRawDatasetPayload => {
    const slicedClusters = dataset.clusters.slice(0, keepCount);
    const keptMasterIds = new Set<string>();
    const keptSlugs = new Set<string>();
    const remappedMerchants: Record<string, unknown>[] = [];
    const oldToNewMerchantIdx = new Map<number, number>();
    const remappedClusters: CompactDealRadarCluster[] = [];

    for (const cluster of slicedClusters) {
      const masterRecord = isPlainRecord(cluster.m) ? cluster.m : null;
      const masterId = masterRecord
        ? readSafeEntityKey(ownProp(masterRecord, 'id'))
        : null;
      const masterSlug = masterRecord
        ? readStringOrEmpty(ownProp(masterRecord, 'slug'))
        : '';
      if (masterId) keptMasterIds.add(masterId);
      if (masterSlug) keptSlugs.add(masterSlug);

      const remappedOffers: CompactOfferTuple[] = cluster.o.map((tuple) => {
        const oldIdx = tuple[10];
        let newIdx = oldToNewMerchantIdx.get(oldIdx);
        if (newIdx === undefined) {
          newIdx = remappedMerchants.length;
          remappedMerchants.push(dataset.merchants[oldIdx] ?? {});
          oldToNewMerchantIdx.set(oldIdx, newIdx);
        }
        return [
          tuple[0],
          tuple[1],
          tuple[2],
          tuple[3],
          tuple[4],
          tuple[5],
          tuple[6],
          tuple[7],
          tuple[8],
          tuple[9],
          newIdx,
          tuple[11] ?? null,
        ];
      });
      remappedClusters.push({ m: cluster.m, o: remappedOffers });
    }

    const keptMasterToItemId = dataset.masterToItemIdEntries.filter(([mId]) =>
      keptMasterIds.has(mId)
    );
    const keptItemIds = new Set(keptMasterToItemId.map(([, iId]) => iId));
    const keptItemsById = dataset.itemsByIdEntries.filter(([iId]) =>
      keptItemIds.has(iId)
    );
    const keptDisplayNames = dataset.displayNamesBySlugEntries?.filter(
      ([slug]) => keptSlugs.has(slug)
    );

    return {
      generatedAt: dataset.generatedAt,
      merchants: remappedMerchants,
      clusters: remappedClusters,
      itemsByIdEntries: keptItemsById,
      masterToItemIdEntries: keptMasterToItemId,
      categorySlugEntries: dataset.categorySlugEntries,
      ...(keptDisplayNames && keptDisplayNames.length > 0
        ? { displayNamesBySlugEntries: keptDisplayNames }
        : {}),
    };
  };

  let lo = 0;
  let hi = dataset.clusters.length;
  let best: DealRadarRawDatasetPayload | null = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = rebuildTrimmed(mid);
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best ?? rebuildTrimmed(0);
}

export const trimDealRadarDatasetToBudgetForTests =
  trimDealRadarDatasetToBudget;

function finalizeDealRadarCacheEntry(
  cat: CanonicalCategorySlug | 'all',
  fetchLimit: number,
  result: DealRadarRawDatasetWithStatusResult
): DealRadarRawDatasetPayload {
  if (result.degraded) {
    throw new DegradedDealRadarSentinel({
      dataset: result.dataset,
      categoryMapDegraded: result.categoryMapDegraded,
      itemLinksDegraded: result.itemLinksDegraded,
    });
  }
  const serializedBytes = Buffer.byteLength(
    JSON.stringify(result.dataset),
    'utf8'
  );
  if (serializedBytes > DEAL_RADAR_CACHE_MAX_BYTES) {
    const trimmed = trimDealRadarDatasetToBudget(
      result.dataset,
      DEAL_RADAR_CACHE_MAX_BYTES
    );
    const trimmedBytes = Buffer.byteLength(JSON.stringify(trimmed), 'utf8');
    log.warn(
      'deal radar dataset exceeded cache size budget; trimmed trailing clusters to stay cached',
      {
        categorySlug: cat,
        candidateFetchLimit: fetchLimit,
        bytes: serializedBytes,
        trimmedBytes,
        limitBytes: DEAL_RADAR_CACHE_MAX_BYTES,
        clustersKept: trimmed.clusters.length,
        clustersTotal: result.dataset.clusters.length,
      }
    );
    return trimmed;
  }
  return result.dataset;
}

function applyCachedDisplayNames<
  T extends { productSlug: string; displayNames?: LocalizedDisplayNames },
>(
  items: T[],
  displayNamesBySlug: ReadonlyMap<string, LocalizedDisplayNames>
): T[] {
  if (displayNamesBySlug.size === 0 || items.length === 0) return items;
  return items.map((item) => {
    const cached = displayNamesBySlug.get(item.productSlug);
    return cached ? { ...item, displayNames: cached } : item;
  });
}

function expandCompactDealRadarClusters(
  rawClusters: unknown,
  rawMerchants: unknown
): Array<{ master: MasterProduct; offers: MerchantOffer[] }> {
  const merchants = denseArrayElements(rawMerchants);
  const out: Array<{ master: MasterProduct; offers: MerchantOffer[] }> = [];
  for (const rawCluster of denseArrayElements(
    rawClusters,
    MAX_DEAL_RADAR_CLUSTERS
  )) {
    if (!isPlainRecord(rawCluster)) continue;
    const master = ownProp(rawCluster, 'm');
    if (!isPlainRecord(master)) continue;
    const offers: MerchantOffer[] = [];
    for (const tuple of denseArrayElements(ownProp(rawCluster, 'o'))) {
      if (!safeIsArray(tuple) || tuple.length < 11) continue;
      const merchantIdx =
        typeof tuple[10] === 'number' && Number.isInteger(tuple[10])
          ? tuple[10]
          : -1;
      const rawMerchant =
        merchantIdx >= 0 && merchantIdx < merchants.length
          ? merchants[merchantIdx]
          : null;
      const offer: Record<string, unknown> = {
        ...(tuple[0] ? { id: tuple[0] } : {}),
        platform: tuple[1],
        ...(tuple[2] ? { title: tuple[2] } : {}),
        ...(tuple[3] ? { url: tuple[3] } : {}),
        price_current: tuple[4],
        ...(tuple[5] !== null ? { price_original: tuple[5] } : {}),
        ...(typeof tuple[6] === 'number' && tuple[6] > 0
          ? { rating_count: tuple[6] }
          : {}),
        ...(tuple[7] !== null ? { availability: tuple[7] } : {}),
        ...(tuple[8] !== null ? { observed_at: tuple[8] } : {}),
        ...(tuple[9] !== null ? { currency: tuple[9] } : {}),
        ...(tuple.length >= 12 && tuple[11] !== null
          ? { price_observed_at: tuple[11] }
          : {}),
        merchant: isPlainRecord(rawMerchant) ? rawMerchant : {},
      };
      offers.push(offer as unknown as MerchantOffer);
    }
    out.push({ master: master as unknown as MasterProduct, offers });
  }
  return out;
}

function computeDealRadarFromRawDataset(
  dataset: DealRadarRawDatasetPayload,
  options: {
    categorySlug: CanonicalCategorySlug | 'all';
    platform: string;
    limit: number;
    officialOnly: boolean;
    minTrust: number;
  }
): CrossPlatformDealRadarResponse {
  const safeDataset = isPlainRecord(dataset) ? dataset : null;
  const clusters = safeDataset
    ? expandCompactDealRadarClusters(
        ownProp(safeDataset, 'clusters'),
        ownProp(safeDataset, 'merchants')
      )
    : [];
  const itemLinks = rebuildItemLinksFromDeduplicatedEntries(
    safeDataset ? ownProp(safeDataset, 'itemsByIdEntries') : undefined,
    safeDataset ? ownProp(safeDataset, 'masterToItemIdEntries') : undefined
  );
  const categorySlugById = normalizeCategorySlugMap(
    mapEntriesToSafeMap<string>(
      safeDataset ? ownProp(safeDataset, 'categorySlugEntries') : undefined
    )
  );
  const displayNamesBySlug = mapEntriesToSafeMap<LocalizedDisplayNames>(
    safeDataset ? ownProp(safeDataset, 'displayNamesBySlugEntries') : undefined
  );
  const cachedGeneratedAt = safeDataset
    ? readNullableString(ownProp(safeDataset, 'generatedAt'))
    : null;

  const radar = computeCrossPlatformDealRadarFromData(clusters, {
    categorySlug: options.categorySlug,
    platform: options.platform,
    limit: options.limit,
    officialOnly: options.officialOnly,
    minTrust: options.minTrust,
    itemLinks,
    categorySlugById,
  });

  return {
    ...radar,
    ...(cachedGeneratedAt ? { generatedAt: cachedGeneratedAt } : {}),
    genuineDeals: applyCachedDisplayNames(
      radar.genuineDeals,
      displayNamesBySlug
    ),
    fakeSaleTraps: applyCachedDisplayNames(
      radar.fakeSaleTraps,
      displayNamesBySlug
    ),
    priceSpreadLeaders: applyCachedDisplayNames(
      radar.priceSpreadLeaders,
      displayNamesBySlug
    ),
  };
}

async function loadCrossPlatformDealRadarRawDataWithStatus(
  cat: CanonicalCategorySlug | 'all',
  candidateFetchLimit: number,
  resolvedDeps: ResolvedDealRadarDeps | null
): Promise<DealRadarRawDatasetWithStatusResult> {
  if (cat !== 'all' && isNonRetailCategoryOrEntity(cat)) {
    return {
      dataset: {
        generatedAt: new Date().toISOString(),
        merchants: [],
        clusters: [],
        itemsByIdEntries: [],
        masterToItemIdEntries: [],
        categorySlugEntries: [],
      },
      categoryMapDegraded: false,
      itemLinksDegraded: false,
      degraded: false,
    };
  }

  const client = resolvedDeps?.hasCustomClient
    ? resolvedDeps.readClient()
    : null;
  if (
    resolvedDeps?.hasCustomClient &&
    !client &&
    !resolvedDeps.customGetMasterProducts
  ) {
    throw new RateDataUnavailableError('deal radar', {
      message: 'Deal radar client is unavailable',
    });
  }

  let categoryMapDegraded = false;
  const categorySlugPromise: Promise<ReadonlyMap<string, string>> =
    (async () => {
      try {
        if (resolvedDeps?.customGetCategorySlugById) {
          return await resolvedDeps.customGetCategorySlugById();
        }
        if (client) {
          return await getCachedCategorySlugById({
            client: client as never,
          });
        }
        return await getCachedCategorySlugById();
      } catch {
        categoryMapDegraded = true;
        return new Map<string, string>();
      }
    })();

  const fetchLimit = candidateFetchLimit;
  let categorySlugById: Map<string, string>;
  let rawMasters: MasterProduct[];
  let linkedItemMastersDegraded = false;

  if (resolvedDeps?.customGetMasterProducts) {
    const supplementalMastersPromise: Promise<MasterProduct[]> =
      cat === 'all'
        ? Promise.resolve<MasterProduct[]>([])
        : (async () => {
            try {
              return await resolvedDeps.customGetMasterProducts!({
                categorySlug: undefined,
                minPrice: 1,
                sort: 'merchants_desc',
                limit: Math.min(Math.max(fetchLimit * 4, 200), 500),
              });
            } catch {
              linkedItemMastersDegraded = true;
              return [] as MasterProduct[];
            }
          })();
    const [categorySlugByIdRaw, mastersResult, unfilteredMastersResult] =
      await Promise.all([
        categorySlugPromise,
        resolvedDeps.customGetMasterProducts({
          categorySlug: cat === 'all' ? undefined : cat,
          minPrice: 1,
          sort: 'merchants_desc',
          limit: fetchLimit,
        }),
        supplementalMastersPromise,
      ]);
    categorySlugById = normalizeCategorySlugMap(categorySlugByIdRaw);
    rawMasters =
      cat === 'all'
        ? mastersResult
        : mergeMasterCandidates(mastersResult, unfilteredMastersResult);
  } else if (client) {
    if (cat === 'all') {
      const [categorySlugByIdRaw, mastersResult] = await Promise.all([
        categorySlugPromise,
        fetchMasterProductsFromClient(
          client,
          cat,
          fetchLimit,
          new Map<string, string>()
        ),
      ]);
      categorySlugById = normalizeCategorySlugMap(categorySlugByIdRaw);
      rawMasters = mastersResult;
    } else {
      categorySlugById = normalizeCategorySlugMap(await categorySlugPromise);
      const categoryId = resolveCategoryIdForSlug(categorySlugById, cat);
      const [directMasters, linkedResult] = await Promise.all([
        fetchMasterProductsFromClient(
          client,
          cat,
          fetchLimit,
          categorySlugById
        ),
        categoryId
          ? fetchLinkedItemMastersFromClientWithStatus(
              client,
              categoryId,
              fetchLimit
            )
          : Promise.resolve({
              masters: [] as MasterProduct[],
              degraded: false,
            }),
      ]);
      if (linkedResult.degraded) {
        linkedItemMastersDegraded = true;
      }
      rawMasters = mergeMasterCandidates(directMasters, linkedResult.masters);
    }
  } else {
    const [categorySlugByIdRaw, mastersResult] = await Promise.all([
      categorySlugPromise,
      getMasterProducts({
        categorySlug: cat === 'all' ? undefined : cat,
        minPrice: 1,
        sort: 'merchants_desc',
        limit: fetchLimit,
      }),
    ]);
    categorySlugById = normalizeCategorySlugMap(categorySlugByIdRaw);
    rawMasters = mastersResult;
    if (cat !== 'all') {
      const categoryId = resolveCategoryIdForSlug(categorySlugById, cat);
      if (categoryId) {
        try {
          const defaultClient = getRateClient() as unknown;
          if (resolveObjectMethod(defaultClient, 'from')) {
            const linkedResult =
              await fetchLinkedItemMastersFromClientWithStatus(
                defaultClient as DealRadarSupabaseClient,
                categoryId,
                fetchLimit
              );
            if (linkedResult.degraded) {
              linkedItemMastersDegraded = true;
            }
            rawMasters = mergeMasterCandidates(
              rawMasters,
              linkedResult.masters
            );
          } else {
            linkedItemMastersDegraded = true;
          }
        } catch (err) {
          if (!isItemLinksSchemaMissingError(err)) {
            linkedItemMastersDegraded = true;
          }
        }
      }
    }
  }

  const masters = mergeMasterCandidates(rawMasters, []);

  // Exclude only explicit non-retail entity types before fetching offers and
  // itemLinks; defer category-level exclusion to computeCrossPlatformDealRadarFromData
  // so a retail master with a stale place/organization category is retained when
  // its linked canonical Item resolves to a retail category (DOS/Rate#6127).
  const retailMasters = masters.filter(
    (m) => m.entity_type !== 'place' && m.entity_type !== 'organization'
  );
  const retailMasterIdSet = new Set<string>();
  for (const m of retailMasters) {
    if (m.id && !isUnsafeObjectKey(m.id)) {
      retailMasterIdSet.add(m.id);
    }
  }
  const retailMasterIds = Array.from(retailMasterIdSet);

  const [rawOffersByMaster, itemLinksResult] =
    retailMasterIds.length > 0
      ? await Promise.all([
          resolvedDeps?.customGetMasterProductOffersBatch
            ? resolvedDeps.customGetMasterProductOffersBatch(retailMasterIds)
            : client
              ? fetchOffersBatchFromClient(client, retailMasterIds)
              : getMasterProductOffersBatch(retailMasterIds),
          (async (): Promise<{
            readonly links: unknown;
            readonly degraded: boolean;
          }> => {
            if (resolvedDeps?.customGetItemLinksForMasters) {
              try {
                return {
                  links:
                    await resolvedDeps.customGetItemLinksForMasters(
                      retailMasterIds
                    ),
                  degraded: false,
                };
              } catch (err) {
                return {
                  links: new Map<string, MasterItemLink>(),
                  degraded: !isItemLinksSchemaMissingError(err),
                };
              }
            }
            if (client) {
              return fetchItemLinksFromClientWithStatus(
                client,
                retailMasterIds
              );
            }
            const res =
              await getCachedItemLinksForMastersWithStatus(retailMasterIds);
            return { links: res.links, degraded: res.degraded };
          })(),
        ])
      : [
          new Map<string, MerchantOffer[]>(),
          { links: new Map<string, MasterItemLink>(), degraded: false },
        ];

  const offersByMaster = normalizeOffersByMasterMap(rawOffersByMaster);
  const itemLinks = normalizeItemLinksMap(itemLinksResult.links);
  const itemLinksDegraded =
    linkedItemMastersDegraded || itemLinksResult.degraded === true;

  return {
    dataset: buildCompactDealRadarDataset(
      retailMasters,
      offersByMaster,
      itemLinks,
      categorySlugById
    ),
    categoryMapDegraded,
    itemLinksDegraded,
    degraded: categoryMapDegraded || itemLinksDegraded,
  };
}

const _getCrossPlatformDealRadarDatasetByKey = cache(
  async (
    categorySlug: CanonicalCategorySlug | 'all',
    candidateFetchLimit: number
  ): Promise<DealRadarRawDatasetWithStatusResult> => {
    try {
      const cached = await withRateDataCache(
        async (
          cat: CanonicalCategorySlug | 'all',
          fetchLimit: number
        ): Promise<DealRadarRawDatasetPayload> => {
          const result = await loadCrossPlatformDealRadarRawDataWithStatus(
            cat,
            fetchLimit,
            null
          );
          return finalizeDealRadarCacheEntry(cat, fetchLimit, result);
        },
        [
          // v2: the response gained totalMerchantsAnalyzed and marketOfferCount.
          // v3: genuine_all_time_low needs 3+ offers (DOS/Rate#1145).
          // v4: suppress inflated strikethroughs on genuineDeals and preserve composite IDs (DOS/Rate#1702).
          // v5: emit canonical Item URLs for productHref (DOS/Rate#2040).
          // v6: include localized displayNames for appliances (DOS/Rate#2060).
          // v7: filter priced retail masters sorted by merchant_count so non-retail places cannot crowd out category=all radar (DOS/Rate#3433).
          // v8: attach real source offer observed_at to included deal/trap/spread items (DOS/Rate#4158).
          // v9: enforce strict DOSafe threat_source provenance, pricing_risk <= 30, and bait_price_warning exclusion on genuineDeals (DOS/Rate#4817).
          // v10: enforce seller-evidence gate on deep-discount outliers and exclude non-new/already-activated listing titles (DOS/Rate#4818).
          // v11: thread officialOnly and minTrust into per-cluster offer selection and cache key (DOS/Rate#6560).
          // v12: cache compact projected raw dataset (clusters, deduplicated itemLinks, categorySlugById, displayNames, generatedAt) keyed only by bounded (category, candidateFetchLimit) so minTrust/officialOnly/platform cannot bust the cache, guard 1.5 MB budget, and widen category=all candidate pool for selective filters (DOS/Rate#6570).
          'rate-cross-platform-deal-radar-v12',
          categorySlug,
          String(candidateFetchLimit),
        ],
        {
          revalidate: 1800,
          tags: [
            RATE_CACHE_TAGS.DEALS,
            RATE_CACHE_TAGS.PRODUCTS,
            RATE_CACHE_TAGS.OFFERS,
            ...(categorySlug !== 'all' ? [categoryCacheTag(categorySlug)] : []),
          ],
        }
      )(categorySlug, candidateFetchLimit);

      return {
        dataset: cached,
        categoryMapDegraded: false,
        itemLinksDegraded: false,
        degraded: false,
      };
    } catch (err: unknown) {
      if (isDegradedDealRadarSentinel(err)) {
        const payload = DEGRADED_DEAL_RADAR_PAYLOADS.get(err);
        if (payload) {
          return {
            dataset: payload.dataset,
            categoryMapDegraded: payload.categoryMapDegraded,
            itemLinksDegraded: payload.itemLinksDegraded,
            degraded: payload.categoryMapDegraded || payload.itemLinksDegraded,
          };
        }
      }
      throw err;
    }
  }
);

/**
 * Companion to `getCrossPlatformDealRadar` that surfaces whether auxiliary
 * lookups failed (`categoryMapDegraded: true` for `categories`,
 * `itemLinksDegraded: true` for item links, and combined `degraded: true`) so
 * CDN-facing routes can emit `Cache-Control: no-store` and skip Data Cache
 * poisoning (DOS/Rate#4895, DOS/Rate#4908).
 */
export function getCrossPlatformDealRadarWithStatus(
  options?: {
    categorySlug?: CanonicalCategorySlug | 'all';
    platform?: string;
    limit?: number;
    officialOnly?: boolean;
    minTrust?: number;
  },
  deps?: DealRadarDeps
): Promise<CrossPlatformDealRadarWithStatusResult> {
  const { categoryFilter, platformFilter, limit, officialOnly, minTrust } =
    normalizeDealRadarOptions(options);
  if (categoryFilter !== 'all' && isNonRetailCategoryOrEntity(categoryFilter)) {
    return Promise.resolve({
      radar: computeCrossPlatformDealRadarFromData([], {
        categorySlug: categoryFilter,
        platform: platformFilter,
        limit,
        officialOnly,
        minTrust,
      }),
      categoryMapDegraded: false,
      itemLinksDegraded: false,
      degraded: false,
    });
  }
  const candidateFetchLimit = resolveDealRadarCandidateFetchLimit(
    categoryFilter,
    platformFilter,
    limit,
    officialOnly,
    minTrust
  );
  const resolvedDeps = resolveDealRadarDeps(deps);
  const rawPromise = resolvedDeps
    ? loadCrossPlatformDealRadarRawDataWithStatus(
        categoryFilter,
        candidateFetchLimit,
        resolvedDeps
      )
    : _getCrossPlatformDealRadarDatasetByKey(
        categoryFilter,
        candidateFetchLimit
      );
  return rawPromise.then((rawResult) => ({
    radar: computeDealRadarFromRawDataset(rawResult.dataset, {
      categorySlug: categoryFilter,
      platform: platformFilter,
      limit,
      officialOnly,
      minTrust,
    }),
    categoryMapDegraded: rawResult.categoryMapDegraded,
    itemLinksDegraded: rawResult.itemLinksDegraded,
    degraded: rawResult.degraded,
  }));
}

export function getCrossPlatformDealRadar(
  options?: {
    categorySlug?: CanonicalCategorySlug | 'all';
    platform?: string;
    limit?: number;
    officialOnly?: boolean;
    minTrust?: number;
  },
  deps?: DealRadarDeps
): Promise<CrossPlatformDealRadarResponse> {
  return getCrossPlatformDealRadarWithStatus(options, deps).then(
    (res) => res.radar
  );
}
