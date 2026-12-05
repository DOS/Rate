import 'server-only';
import {
  implausiblyLowOfferIds,
  plausibleOffers,
} from '@repo/shared-data/rules';
import {
  MAX_VALID_VND_PRICE,
  normalizeOfferOriginalPrice,
  type MasterProduct,
  type MerchantOffer,
  type MerchantProfileDetail,
} from '@/lib/rate-api';
import {
  isOfferCurrent,
  toOfferAvailability,
} from '@/lib/product-market-stats';
import {
  getMasterProductCategorySlug,
  getMasterProductHref,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  resolveListingPriceCurrency,
  reviewRiskScoreOrNull,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-core';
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
import { resolveWatchlistSlug } from '@/server/rate/item-compare';
import { getCachedCategorySlugById } from '@/server/rate/item-route';

const VALID_ITEM_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const VALID_MASTER_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/;
const MAX_SAFE_COPY_DEPTH = 6;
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
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(record, key)
      ? (record as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function hasOwnIndex(arr: readonly unknown[], index: number): boolean {
  return Object.prototype.hasOwnProperty.call(arr, index);
}

function denseArrayElements(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  const out: unknown[] = [];
  for (let i = 0; i < value.length; i += 1) {
    if (hasOwnIndex(value, i)) {
      out.push(value[i]);
    }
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
    Array.isArray(target) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = target;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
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
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of denseArrayElements(value)) {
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
      const copied = copySafeOwnValue(ownProp(value, key), depth + 1);
      if (copied !== undefined) {
        out[key] = copied;
      }
    }
    return out;
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }
  return undefined;
}

function copySafeOwnRecord(value: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null;
  const copied = copySafeOwnValue(value, 0);
  return isPlainRecord(copied) ? copied : null;
}

function readSafeIdString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = trimEdgeControlAndWhitespace(value);
  if (!cleaned || isUnsafeObjectKey(cleaned)) return null;
  return cleaned;
}

function readFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readSafeMasterSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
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

export function isSafeComboSlugToken(token: string): boolean {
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

export function deduplicateComboSlugs(rawSlugs: readonly string[]): string[] {
  if (!Array.isArray(rawSlugs)) return [];
  const uniqueSlugs: string[] = [];
  const seenLower = new Set<string>();
  for (let i = 0; i < rawSlugs.length; i += 1) {
    if (!hasOwnIndex(rawSlugs, i)) continue;
    const raw = rawSlugs[i];
    if (typeof raw !== 'string') continue;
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
      if (!Array.isArray(rawList)) {
        return rawList === null || rawList === undefined
          ? { ok: true, value: null }
          : { ok: false };
      }
      const elements = denseArrayElements(rawList);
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
  if (/[\p{Cc}]/u.test(rawItems)) {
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
  if (!fromFn) return undefined;
  const tableQuery = fromFn('categories');
  const selectFn = resolveObjectMethod<(cols: string) => unknown>(
    tableQuery,
    'select'
  );
  if (!selectFn) return undefined;
  const eqTarget = selectFn('slug');
  const eqFn = resolveObjectMethod<(col: string, val: string) => unknown>(
    eqTarget,
    'eq'
  );
  if (!eqFn) return undefined;
  const maybeTarget = eqFn('id', cleanCategoryId);
  const maybeSingleFn = resolveObjectMethod<() => Promise<unknown>>(
    maybeTarget,
    'maybeSingle'
  );
  if (!maybeSingleFn) return undefined;
  const rawResponse = await maybeSingleFn();
  if (!isPlainRecord(rawResponse) || ownProp(rawResponse, 'error')) {
    return undefined;
  }
  const data = ownProp(rawResponse, 'data');
  if (!isPlainRecord(data)) return undefined;
  const rawSlug = ownProp(data, 'slug');
  return typeof rawSlug === 'string' && !isUnsafeObjectKey(rawSlug.trim())
    ? rawSlug
    : undefined;
}

async function resolveItemCategorySlugs(
  categoryIds: readonly string[],
  getCached: () => Promise<ReadonlyMap<string, string>>,
  getUncached: (categoryId: string) => Promise<string | undefined>
): Promise<Map<string, CanonicalCategorySlug | false>> {
  const out = new Map<string, CanonicalCategorySlug | false>();
  if (categoryIds.length === 0) return out;
  let cachedById: ReadonlyMap<string, string>;
  try {
    const rawMap = await getCached();
    cachedById = rawMap instanceof Map ? rawMap : new Map<string, string>();
  } catch {
    for (const id of categoryIds) out.set(id, false);
    return out;
  }
  await Promise.all(
    categoryIds.map(async (id) => {
      let rawSlug = cachedById.get(id);
      if (rawSlug === undefined) {
        try {
          rawSlug = await getUncached(id);
        } catch {
          out.set(id, false);
          return;
        }
      }
      const norm =
        typeof rawSlug === 'string'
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
  return out;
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
      patchedMeta[key] = ownProp(safeMeta, key);
    }
  }
  patchedMeta.category_slug = resolvedItemCategory;
  const candidateItemHref =
    target && resolvedItemCategory && isSafeComboSlugToken(target.itemSlug)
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
  if (!target.itemCategoryId || !isSafeComboSlugToken(target.itemSlug)) {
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
  const rawName = ownProp(raw, 'name');
  const rawBrand = ownProp(raw, 'brand');
  const rawModel = ownProp(raw, 'model');
  const rawEntityType = ownProp(raw, 'entity_type');
  const rawStatus = ownProp(raw, 'status');
  const rawUpdatedAt = ownProp(raw, 'updated_at');
  const rawCurrency = ownProp(raw, 'currency');
  const rawCategorySlug = ownProp(raw, 'category_slug');
  const rawHas5g = ownProp(raw, 'has_5g');
  const rawImages = denseArrayElements(ownProp(raw, 'images')).filter(
    (entry): entry is string => typeof entry === 'string'
  );

  out.id = id;
  out.slug = slug;
  out.name = typeof rawName === 'string' ? rawName : '';
  out.brand = typeof rawBrand === 'string' ? rawBrand : null;
  out.model = typeof rawModel === 'string' ? rawModel : null;
  out.category_id = readSafeIdString(ownProp(raw, 'category_id'));
  out.category_slug =
    typeof rawCategorySlug === 'string' ? rawCategorySlug : undefined;
  out.entity_type = typeof rawEntityType === 'string' ? rawEntityType : null;
  out.status = typeof rawStatus === 'string' ? rawStatus : null;
  out.currency = typeof rawCurrency === 'string' ? rawCurrency : undefined;
  out.updated_at = typeof rawUpdatedAt === 'string' ? rawUpdatedAt : null;
  out.screen_size_inch = readFiniteNumberOrNull(
    ownProp(raw, 'screen_size_inch')
  );
  out.ram_gb = readFiniteNumberOrNull(ownProp(raw, 'ram_gb'));
  out.storage_gb = readFiniteNumberOrNull(ownProp(raw, 'storage_gb'));
  out.has_5g = typeof rawHas5g === 'boolean' ? rawHas5g : null;
  out.min_price = readFiniteNumberOrNull(ownProp(raw, 'min_price')) ?? 0;
  out.max_price = readFiniteNumberOrNull(ownProp(raw, 'max_price')) ?? 0;
  out.merchant_count =
    readFiniteNumberOrNull(ownProp(raw, 'merchant_count')) ?? 0;
  out.images = rawImages;
  out.metadata = copySafeOwnRecord(ownProp(raw, 'metadata'));
  out.specifications = copySafeOwnRecord(ownProp(raw, 'specifications'));

  return out as unknown as MasterProduct;
}

function normalizeOfferMerchantRecord(
  rawMerchant: unknown
): MerchantOffer['merchant'] | null {
  if (!isPlainRecord(rawMerchant)) return null;
  const out = Object.create(null) as Record<string, unknown>;
  const rawName = ownProp(rawMerchant, 'name');
  const rawPlatform = ownProp(rawMerchant, 'platform');
  const rawLocation = ownProp(rawMerchant, 'location');
  const rawDosafeKnown = ownProp(rawMerchant, 'dosafe_risk_known');
  const rawIsVerified = ownProp(rawMerchant, 'is_verified');
  const rawFollowerCount = ownProp(rawMerchant, 'follower_count');

  out.id = readSafeIdString(ownProp(rawMerchant, 'id'));
  out.name = typeof rawName === 'string' ? rawName : undefined;
  out.platform = typeof rawPlatform === 'string' ? rawPlatform : undefined;
  out.is_official = ownProp(rawMerchant, 'is_official') === true;
  if (typeof rawIsVerified === 'boolean') {
    out.is_verified = rawIsVerified;
  }
  out.rating_star = readFiniteNumberOrNull(ownProp(rawMerchant, 'rating_star'));
  out.follower_count =
    typeof rawFollowerCount === 'number' && Number.isFinite(rawFollowerCount)
      ? rawFollowerCount
      : undefined;
  out.location = typeof rawLocation === 'string' ? rawLocation : null;
  out.risk_score = readFiniteNumberOrNull(ownProp(rawMerchant, 'risk_score'));
  out.dosafe_risk_score = readFiniteNumberOrNull(
    ownProp(rawMerchant, 'dosafe_risk_score')
  );
  if (typeof rawDosafeKnown === 'boolean') {
    out.dosafe_risk_known = rawDosafeKnown;
  }
  out.review_risk_score = readFiniteNumberOrNull(
    ownProp(rawMerchant, 'review_risk_score')
  );
  out.review_risk_breakdown = copySafeOwnRecord(
    ownProp(rawMerchant, 'review_risk_breakdown')
  );
  return out as unknown as MerchantOffer['merchant'];
}

function normalizeOfferRecord(raw: unknown): MerchantOffer | null {
  if (!isPlainRecord(raw)) return null;
  const out = Object.create(null) as Record<string, unknown>;
  const rawPrice = ownProp(raw, 'price_current');
  const priceCurrent =
    typeof rawPrice === 'number' && Number.isFinite(rawPrice)
      ? rawPrice
      : Number.NaN;
  const rawOrig = ownProp(raw, 'price_original');
  const priceOriginal =
    typeof rawOrig === 'number' && Number.isFinite(rawOrig)
      ? rawOrig
      : typeof rawOrig === 'string'
        ? rawOrig
        : null;
  const rawPlatform = ownProp(raw, 'platform');
  const rawTitle = ownProp(raw, 'title');
  const rawUrl = ownProp(raw, 'url');
  const rawObservedAt = ownProp(raw, 'observed_at');
  const rawCurrency = ownProp(raw, 'currency');
  const rawAvailability = ownProp(raw, 'availability');

  out.id = readSafeIdString(ownProp(raw, 'id')) ?? undefined;
  out.platform = typeof rawPlatform === 'string' ? rawPlatform : undefined;
  out.title = typeof rawTitle === 'string' ? rawTitle : undefined;
  out.price_current = priceCurrent;
  out.price_original = priceOriginal;
  out.stock = readFiniteNumberOrNull(ownProp(raw, 'stock')) ?? undefined;
  out.rating_star =
    readFiniteNumberOrNull(ownProp(raw, 'rating_star')) ?? undefined;
  out.rating_count =
    readFiniteNumberOrNull(ownProp(raw, 'rating_count')) ?? undefined;
  out.historical_sold =
    readFiniteNumberOrNull(ownProp(raw, 'historical_sold')) ?? undefined;
  out.url = typeof rawUrl === 'string' ? rawUrl : undefined;
  out.availability = toOfferAvailability(rawAvailability) ?? undefined;
  out.observed_at = typeof rawObservedAt === 'string' ? rawObservedAt : null;
  out.currency = typeof rawCurrency === 'string' ? rawCurrency : undefined;
  out.merchant = normalizeOfferMerchantRecord(ownProp(raw, 'merchant'));

  return out as unknown as MerchantOffer;
}

function normalizeOffersByMasterMap(
  raw: unknown
): Map<string, MerchantOffer[]> {
  const out = new Map<string, MerchantOffer[]>();
  if (!(raw instanceof Map)) return out;
  for (const [rawMasterId, rawOffers] of raw.entries()) {
    const masterId = readSafeIdString(rawMasterId);
    if (!masterId || !Array.isArray(rawOffers)) continue;
    const normalizedOffers: MerchantOffer[] = [];
    for (const candidate of denseArrayElements(rawOffers)) {
      const normalized = normalizeOfferRecord(candidate);
      if (normalized) normalizedOffers.push(normalized);
    }
    out.set(masterId, normalizedOffers);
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
  if (!Array.isArray(rawListings)) return null;
  const out: NormalizedProfileListing[] = [];
  for (const entry of denseArrayElements(rawListings)) {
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
        ? rawOrig
        : typeof rawOrig === 'string'
          ? rawOrig
          : null;
    const rawPlatform = ownProp(entry, 'platform');
    const rawObservedAt = ownProp(entry, 'observed_at');
    const rawAnalysis = ownProp(entry, 'discount_analysis');
    let discountAnalysis: { verdict: string | null } | null = null;
    if (isPlainRecord(rawAnalysis)) {
      const rawVerdict = ownProp(rawAnalysis, 'verdict');
      discountAnalysis = {
        verdict: typeof rawVerdict === 'string' ? rawVerdict : null,
      };
    }
    out.push({
      availability:
        toOfferAvailability(ownProp(entry, 'availability')) ?? undefined,
      platform: typeof rawPlatform === 'string' ? rawPlatform : undefined,
      observed_at: typeof rawObservedAt === 'string' ? rawObservedAt : null,
      price_current: rawPrice,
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
    const rawDosafe = merchant
      ? ownProp(merchant, 'dosafe_risk_score')
      : undefined;
    const dosafe =
      typeof rawDosafe === 'number' && Number.isFinite(rawDosafe)
        ? rawDosafe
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
    const normalizedReview = reviewRiskScoreOrNull({
      review_risk_score:
        typeof rawReviewRisk === 'number' || typeof rawReviewRisk === 'string'
          ? rawReviewRisk
          : null,
      review_risk_breakdown: breakdown,
    });
    const rawRisk = merchant ? ownProp(merchant, 'risk_score') : undefined;
    const risk =
      typeof rawRisk === 'number' && Number.isFinite(rawRisk) ? rawRisk : null;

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
      masterUpdatedAtById: Record<string, string | null>;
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
  if (!Array.isArray(rawItems)) {
    return {
      ok: false,
      error: `Provide between ${COMBO_CART_MIN_ITEMS} and ${COMBO_CART_MAX_ITEMS} unique product slugs.`,
    };
  }
  const uniqueSlugs: string[] = [];
  const seenLower = new Set<string>();
  for (let i = 0; i < rawItems.length; i += 1) {
    if (!hasOwnIndex(rawItems, i)) {
      return {
        ok: false,
        error: 'Invalid product slug in items.',
      };
    }
    const part = rawItems[i];
    if (typeof part !== 'string') {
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

  const resolveWatchlistSlugFn =
    resolveObjectMethod<
      NonNullable<ComboCartDataReaders['resolveWatchlistSlug']>
    >(readers, 'resolveWatchlistSlug') ?? resolveWatchlistSlug;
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
      const target = normalizeWatchlistSlugTarget(
        await resolveWatchlistSlugFn(requestedSlug)
      );
      // Never substitute another live variant's offers for a retired variant
      // slug; require explicit size selection instead while preserving Item
      // slug default-variant resolution.
      const isRetiredVariantSubstitution =
        target !== null &&
        target.sizeRequired &&
        target.itemSlug.toLowerCase() !== requestedSlug.toLowerCase() &&
        target.variantSlug.toLowerCase() !== requestedSlug.toLowerCase();
      const master = isRetiredVariantSubstitution
        ? null
        : normalizeMasterProductRecord(
            await getMasterBySlugFn(target?.variantSlug ?? requestedSlug)
          );
      return {
        requestedSlug,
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
    masterUpdatedAtById[entry.master.id] =
      typeof entry.master.updated_at === 'string'
        ? entry.master.updated_at
        : null;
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

  const [rawOffersByMaster, itemCategorySlugs] = await Promise.all([
    validMasters.length > 0
      ? getOffersBatchFn(validMasters.map((m) => m.id))
      : Promise.resolve(new Map<string, MerchantOffer[]>()),
    resolveItemCategorySlugs(
      itemCategoryIds,
      getCachedCategorySlugFn,
      getCategorySlugUncachedFn
    ),
  ]);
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
    const rawOffers = offersByMaster.get(master.id) ?? [];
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
        typeof o.price_current === 'number' &&
        Number.isSafeInteger(o.price_current) &&
        o.price_current >= 1 &&
        o.price_current <= MAX_VALID_VND_PRICE
    );
    const baitIds = implausiblyLowOfferIds(inStockValid);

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

  const merchantProfiles = await Promise.all(
    referencedAudits.map((agg) =>
      agg.merchantId
        ? Promise.resolve()
            .then(() => getMerchantProfileFn(agg.merchantId!))
            .then((rawProfile) => normalizeProfileListings(rawProfile))
            .catch(() => null)
        : Promise.resolve(null)
    )
  );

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
    masterUpdatedAtById,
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
