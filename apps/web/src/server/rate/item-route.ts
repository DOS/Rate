import 'server-only';
import { cache } from 'react';
import {
  ItemModelUnavailableError,
  RateDataUnavailableError,
  getItemBySlug as _getItemBySlug,
  getItemVariants as _getItemVariants,
  getRateClient,
  resolveCatalogSlug as _resolveCatalogSlug,
  type CatalogSlugResolution,
  type RateItem,
  type RateItemVariant,
} from '../../lib/rate-api';
import { createLogger } from '@/lib/logger';
import { sanitizeRelationSlug } from '@/lib/item-relations';
import { isCanonicalCategorySlug } from '@/lib/rate-domain-core';
import {
  RATE_CACHE_TAGS,
  productCacheTag,
  withRateDataCache,
} from './cache-tags';
import { planItemRoute, type ItemRoutePlan } from './item-model';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
} from '@/lib/client-guards';

const log = createLogger('server.item-route');

const UNSAFE_OBJECT_KEYS_LOWER = new Set([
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
const DISALLOWED_ITEM_SLUG_REGEX =
  /^(?:0+|null|undefined|nan|none|infinity|-infinity|true|false|__proto__|constructor|prototype|tostring|valueof|hasownproperty)$/i;
const MAX_ARRAY_ELEMENTS = 10_000;
const MAX_ID_LENGTH = 256;
const MAX_TEXT_LENGTH = 2048;
const MAX_HTTP_STATUS_STRING_LENGTH = 16;
const ARRAY_INDEX_REGEX = /^(?:0|[1-9]\d{0,9})$/;

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS_LOWER.has(key.toLowerCase());
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  if (isUnsafeObjectKey(key)) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(record, key)) return undefined;
    return record[key];
  } catch {
    return undefined;
  }
}

function hasOwnPropSafe(record: Record<string, unknown>, key: string): boolean {
  if (isUnsafeObjectKey(key)) return false;
  try {
    return Object.prototype.hasOwnProperty.call(record, key);
  } catch {
    return false;
  }
}

function readOwnIndex(
  arr: readonly unknown[],
  index: number
): { present: boolean; value: unknown } {
  try {
    const target = String(index);
    const keys = Object.keys(arr);
    for (let i = 0; i < keys.length; i += 1) {
      if (keys[i] === target) {
        return { present: true, value: arr[index] };
      }
    }
    return { present: false, value: undefined };
  } catch {
    return { present: false, value: undefined };
  }
}

function denseArrayElements(
  value: unknown,
  maxItems = MAX_ARRAY_ELEMENTS
): unknown[] {
  if (!safeIsArray(value)) return [];
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_REGEX.test(key)) continue;
    const index = Number(key);
    if (index >= 0 && index < 0xffffffff) {
      indices.push(index);
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      out.push(value[indices[i]!]);
    } catch {
      continue;
    }
  }
  return out;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function truncateUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  if (end > 0) {
    const lastCode = value.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

function healLoneSurrogates(value: string): string {
  if (!hasLoneSurrogate(value)) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += value.slice(i, i + 2);
          i += 1;
          continue;
        }
      }
      out += '\uFFFD';
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += value[i]!;
    }
  }
  return out;
}

function sanitizeText(value: string, maxLen = MAX_TEXT_LENGTH): string {
  return healLoneSurrogates(truncateUtf16Safe(value, maxLen));
}

function isErrorInstance(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function isItemModelUnavailableError(
  value: unknown
): value is ItemModelUnavailableError {
  try {
    return value instanceof ItemModelUnavailableError;
  } catch {
    return false;
  }
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  target: unknown,
  methodName: string
): T | null {
  if (typeof target !== 'object' || target === null || safeIsArray(target)) {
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

function readStringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? sanitizeText(value) : '';
}

function readNullableString(value: unknown): string | null {
  return typeof value === 'string' ? sanitizeText(value) : null;
}

function readNonEmptyString(
  value: unknown,
  maxLen = MAX_ID_LENGTH
): string | null {
  if (typeof value !== 'string' || hasLoneSurrogate(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) return null;
  return trimmed;
}

function readSafeNullableId(value: unknown): string | null {
  const clean = readNonEmptyString(value);
  if (!clean || isUnsafeObjectKey(clean)) return null;
  return clean;
}

function readNonNegativeNumber(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    return 0;
  }
  return value === 0 ? 0 : value;
}

function readNullableFiniteNumber(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Math.abs(value) > Number.MAX_SAFE_INTEGER
  ) {
    return null;
  }
  return value === 0 ? 0 : value;
}

function readPositiveFiniteNumber(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    return null;
  }
  return value;
}

function safeReadOwnEnvelopeProp(
  record: Record<string, unknown>,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (isUnsafeObjectKey(key)) {
    return { ok: false };
  }
  try {
    const present = Object.prototype.hasOwnProperty.call(record, key);
    return {
      ok: true,
      present,
      value: present ? record[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

export type ParsedEnvelopeHttpStatus =
  | { readonly kind: 'absent'; readonly status: undefined }
  | { readonly kind: 'transport_zero'; readonly status: 0 }
  | { readonly kind: 'http'; readonly status: number }
  | { readonly kind: 'invalid'; readonly status: undefined };

/**
 * Parses a PostgREST envelope HTTP `status` field.
 *
 * Rejects `-0`, control characters, lone UTF-16 surrogates, unbounded strings,
 * and non-ASCII whitespace before trimming, and classifies `+0` / `'0'` as
 * `transport_zero` distinctly from valid HTTP status codes (`100..599`).
 *
 * @internal Exported for unit tests.
 */
export function parseEnvelopeHttpStatus(
  raw: unknown
): ParsedEnvelopeHttpStatus {
  if (raw === undefined) {
    return { kind: 'absent', status: undefined };
  }
  if (typeof raw === 'number') {
    if (Object.is(raw, -0)) {
      return { kind: 'invalid', status: undefined };
    }
    if (raw === 0) {
      return { kind: 'transport_zero', status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { kind: 'invalid', status: undefined };
    }
    return { kind: 'http', status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > MAX_HTTP_STATUS_STRING_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { kind: 'invalid', status: undefined };
    }
    if (/^ *0 *$/.test(raw)) {
      return { kind: 'transport_zero', status: 0 };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { kind: 'http', status: Number(raw.trim()) };
    }
    return { kind: 'invalid', status: undefined };
  }
  return { kind: 'invalid', status: undefined };
}

function isErrorlessEnvelopeHttpFailureStatus(
  status: number | undefined
): status is number {
  return (
    status !== undefined &&
    (status < 200 || status === 204 || status === 205 || status >= 300)
  );
}

/** @internal Exported for unit tests. */
export function readDbResponse(raw: unknown): {
  data: unknown;
  error: unknown;
  status: number | undefined;
  hasError: boolean;
} {
  if (!isPlainRecord(raw)) {
    return {
      data: null,
      error: { message: 'Malformed database response envelope' },
      status: undefined,
      hasError: true,
    };
  }
  try {
    Reflect.ownKeys(raw);
  } catch {
    return {
      data: null,
      error: { message: 'Unreadable database response envelope' },
      status: undefined,
      hasError: true,
    };
  }
  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    return {
      data: null,
      error: { message: 'Unreadable database response envelope' },
      status: undefined,
      hasError: true,
    };
  }
  if (!dataProp.present && !errorProp.present) {
    return {
      data: null,
      error: { message: 'Empty database response envelope' },
      status: undefined,
      hasError: true,
    };
  }

  const rawError = errorProp.present ? errorProp.value : null;
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  const hasExplicitError = rawError !== null && rawError !== undefined;

  const parsedStatus = parseEnvelopeHttpStatus(rawStatus);
  if (parsedStatus.kind === 'invalid') {
    return {
      data: null,
      error: { message: 'Invalid database response HTTP status' },
      status: undefined,
      hasError: true,
    };
  }

  if (parsedStatus.kind === 'transport_zero') {
    return {
      data: null,
      error: {
        status: 0,
        message: hasExplicitError
          ? readErrorDetails(rawError).message
          : 'HTTP 0',
      },
      status: 0,
      hasError: true,
    };
  }

  const status = parsedStatus.status;
  if (status !== undefined && status >= 500) {
    return {
      data: null,
      error: {
        status,
        message: hasExplicitError
          ? readErrorDetails(rawError).message
          : `HTTP ${status}`,
      },
      status,
      hasError: true,
    };
  }

  if (hasExplicitError) {
    return {
      data: dataProp.present ? dataProp.value : null,
      error: rawError,
      status,
      hasError: true,
    };
  }

  if (isErrorlessEnvelopeHttpFailureStatus(status)) {
    return {
      data: null,
      error: { status, message: `HTTP ${status}` },
      status,
      hasError: true,
    };
  }

  if (!dataProp.present) {
    return {
      data: null,
      error: { message: 'Malformed database response envelope' },
      status,
      hasError: true,
    };
  }

  return {
    data: dataProp.value,
    error: null,
    status,
    hasError: false,
  };
}

function readErrorDetails(error: unknown): {
  code?: string;
  message: string;
} {
  if (isErrorInstance(error)) {
    try {
      const ownCode = Object.prototype.hasOwnProperty.call(error, 'code')
        ? (error as unknown as Record<string, unknown>).code
        : undefined;
      const safeCode =
        typeof ownCode === 'string' && ownCode.length > 0
          ? sanitizeText(ownCode, MAX_ID_LENGTH)
          : undefined;
      const rawMsg =
        typeof error.message === 'string' && error.message.length > 0
          ? error.message
          : typeof error.name === 'string' && error.name.length > 0
            ? error.name
            : 'Error';
      return {
        ...(safeCode ? { code: safeCode } : {}),
        message: sanitizeText(rawMsg),
      };
    } catch {
      return { message: 'Error' };
    }
  }
  if (isPlainRecord(error)) {
    const rawCode = ownProp(error, 'code');
    const rawMessage = ownProp(error, 'message');
    const code =
      typeof rawCode === 'string' && rawCode.length > 0
        ? sanitizeText(rawCode, MAX_ID_LENGTH)
        : undefined;
    const message =
      typeof rawMessage === 'string' && rawMessage.length > 0
        ? sanitizeText(rawMessage)
        : (code ?? 'Unknown error');
    return {
      ...(code ? { code } : {}),
      message,
    };
  }
  return {
    message:
      typeof error === 'string' && error.length > 0
        ? sanitizeText(error)
        : 'Unknown error',
  };
}

function normalizeRateItem(raw: unknown): RateItem | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const slug = readNonEmptyString(ownProp(raw, 'slug'));
  if (!id || !slug || isUnsafeObjectKey(id) || isUnsafeObjectKey(slug)) {
    return null;
  }
  return {
    id,
    item_key: readStringOrEmpty(ownProp(raw, 'item_key')),
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    brand: readStringOrEmpty(ownProp(raw, 'brand')),
    model: readStringOrEmpty(ownProp(raw, 'model')),
    category_id: readSafeNullableId(ownProp(raw, 'category_id')),
    default_variant_id: readSafeNullableId(ownProp(raw, 'default_variant_id')),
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

function normalizeRateItemVariant(raw: unknown): RateItemVariant | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const slug = readNonEmptyString(ownProp(raw, 'slug'));
  const variantKey = readNonEmptyString(ownProp(raw, 'variant_key'));
  if (
    !id ||
    !slug ||
    !variantKey ||
    isUnsafeObjectKey(id) ||
    isUnsafeObjectKey(slug) ||
    isUnsafeObjectKey(variantKey)
  ) {
    return null;
  }
  const rawItemId = readStringOrEmpty(ownProp(raw, 'item_id'));
  const itemId = isUnsafeObjectKey(rawItemId.trim()) ? '' : rawItemId;
  return {
    id,
    item_id: itemId,
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    variant_key: variantKey,
    variant_name: readNullableString(ownProp(raw, 'variant_name')),
    sort_order: readNullableFiniteNumber(ownProp(raw, 'sort_order')),
    storage_gb: readPositiveFiniteNumber(ownProp(raw, 'storage_gb')),
    min_price: readNonNegativeNumber(ownProp(raw, 'min_price')),
    max_price: readNonNegativeNumber(ownProp(raw, 'max_price')),
    merchant_count: readNonNegativeNumber(ownProp(raw, 'merchant_count')),
  };
}

function normalizeVariantList(rawVariants: unknown): RateItemVariant[] {
  const out: RateItemVariant[] = [];
  for (const entry of denseArrayElements(rawVariants)) {
    const variant = normalizeRateItemVariant(entry);
    if (variant) out.push(variant);
  }
  return out;
}

function normalizeCatalogSlugResolution(
  raw: unknown
): CatalogSlugResolution | null {
  if (!isPlainRecord(raw)) return null;
  const kind = ownProp(raw, 'kind');
  if (kind === 'unlinked') {
    return { kind: 'unlinked', item: null, variant: null };
  }
  if (kind === 'item') {
    const item = normalizeRateItem(ownProp(raw, 'item'));
    return item ? { kind: 'item', item, variant: null } : null;
  }
  if (kind === 'variant') {
    const item = normalizeRateItem(ownProp(raw, 'item'));
    const variant = normalizeRateItemVariant(ownProp(raw, 'variant'));
    if (!item || !variant) return null;
    const retired = ownProp(raw, 'retired') === true;
    return { kind: 'variant', item, variant, retired };
  }
  return null;
}

function normalizeCategoryRow(raw: unknown): [string, string] | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const slug = readNonEmptyString(ownProp(raw, 'slug'));
  if (!id || !slug || isUnsafeObjectKey(id) || isUnsafeObjectKey(slug)) {
    return null;
  }
  return [id, slug];
}

function buildCategorySlugMap(rawPairs: unknown): Map<string, string> {
  const byId = new Map<string, string>();
  for (const entry of denseArrayElements(rawPairs)) {
    if (!safeIsArray(entry)) continue;
    const slot0 = readOwnIndex(entry, 0);
    const slot1 = readOwnIndex(entry, 1);
    const id = slot0.present ? readNonEmptyString(slot0.value) : null;
    const slug = slot1.present ? readNonEmptyString(slot1.value) : null;
    if (!id || !slug || isUnsafeObjectKey(id) || isUnsafeObjectKey(slug)) {
      continue;
    }
    byId.set(id, slug);
  }
  return byId;
}

function sanitizeCatalogSlugInput(raw: unknown): string {
  if (typeof raw !== 'string' || hasLoneSurrogate(raw)) return '';
  const clean = raw.replace(/\p{Cc}+/gu, '').trim();
  if (!clean || clean.length > 120 || isUnsafeObjectKey(clean)) {
    return '';
  }
  return clean;
}

function sanitizeCachedItemSlug(slug: unknown): string {
  if (typeof slug !== 'string' || hasLoneSurrogate(slug)) return '';
  const clean = sanitizeRelationSlug(slug);
  if (
    !clean ||
    DISALLOWED_ITEM_SLUG_REGEX.test(clean) ||
    isUnsafeObjectKey(clean)
  ) {
    return '';
  }
  return clean;
}

function sanitizeCategoryBasePath(raw: unknown): string {
  if (typeof raw !== 'string' || hasLoneSurrogate(raw)) return '';
  const clean = raw.replace(/\p{Cc}+/gu, '').trim();
  if (
    !clean ||
    clean.length > MAX_ID_LENGTH ||
    !clean.startsWith('/') ||
    clean.startsWith('//')
  ) {
    return '';
  }
  if (clean.includes('..') || clean.includes('\\')) {
    return '';
  }
  return clean;
}

/** Optional injected dependencies for testing `item-route` helpers. */
export interface ItemRouteDeps {
  readonly client?: ReturnType<typeof getRateClient> | null;
  readonly supabase?: ReturnType<typeof getRateClient> | null;
  readonly resolveCatalogSlug?: typeof _resolveCatalogSlug;
  readonly getItemBySlug?: typeof _getItemBySlug;
  readonly getItemVariants?: typeof _getItemVariants;
}

interface ResolvedItemRouteDeps {
  hasCustomClient: boolean;
  readClient: () => ReturnType<typeof getRateClient> | null;
  customResolveCatalogSlug: typeof _resolveCatalogSlug | null;
  customGetItemBySlug: typeof _getItemBySlug | null;
  customGetItemVariants: typeof _getItemVariants | null;
}

function readDepFn<T extends (...args: never[]) => unknown>(
  deps: Record<string, unknown> | null,
  key: string
): T | null {
  if (!deps) return null;
  const candidate = ownProp(deps, key);
  return typeof candidate === 'function' ? (candidate as T) : null;
}

function resolveDeps(deps: unknown): ResolvedItemRouteDeps {
  const record = isPlainRecord(deps) ? deps : null;
  const hasOwnClient = Boolean(record && hasOwnPropSafe(record, 'client'));
  const hasOwnSupabase = Boolean(record && hasOwnPropSafe(record, 'supabase'));
  const hasCustomClient = hasOwnClient || hasOwnSupabase;

  return {
    hasCustomClient,
    readClient: () => {
      if (hasCustomClient && record) {
        const candidate = hasOwnClient
          ? ownProp(record, 'client')
          : ownProp(record, 'supabase');
        return resolveObjectMethod(candidate, 'from')
          ? (candidate as ReturnType<typeof getRateClient>)
          : null;
      }
      const defaultClient = getRateClient() as unknown;
      return resolveObjectMethod(defaultClient, 'from')
        ? (defaultClient as ReturnType<typeof getRateClient>)
        : null;
    },
    customResolveCatalogSlug: readDepFn<typeof _resolveCatalogSlug>(
      record,
      'resolveCatalogSlug'
    ),
    customGetItemBySlug: readDepFn<typeof _getItemBySlug>(
      record,
      'getItemBySlug'
    ),
    customGetItemVariants: readDepFn<typeof _getItemVariants>(
      record,
      'getItemVariants'
    ),
  };
}

function assertReadablePlainRecord(
  value: unknown,
  subject: string,
  malformedMessage: string,
  unreadableMessage: string
): asserts value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new RateDataUnavailableError(subject, {
      message: malformedMessage,
    });
  }
  try {
    Reflect.ownKeys(value);
  } catch {
    throw new RateDataUnavailableError(subject, {
      message: unreadableMessage,
    });
  }
}

/**
 * Pre-cache validator for `_getCachedCatalogSlug`. Permits explicit `null`
 * (not found) and valid `CatalogSlugResolution` objects, while throwing
 * `RateDataUnavailableError` on malformed or unreadable non-null payloads so
 * `unstable_cache` never caches a coerced false-404 for 1800s.
 *
 * @internal Exported for unit tests.
 */
export function validateCachedCatalogSlugResolution(
  raw: unknown
): CatalogSlugResolution | null {
  if (raw === null) return null;
  assertReadablePlainRecord(
    raw,
    'catalog-slug',
    'Malformed catalog slug resolution payload',
    'Unreadable catalog slug resolution payload'
  );
  const kind = ownProp(raw, 'kind');
  if (kind === 'item') {
    assertReadablePlainRecord(
      ownProp(raw, 'item'),
      'catalog-slug',
      'Malformed catalog slug resolution item payload',
      'Unreadable catalog slug resolution item payload'
    );
  } else if (kind === 'variant') {
    assertReadablePlainRecord(
      ownProp(raw, 'item'),
      'catalog-slug',
      'Malformed catalog slug resolution item payload',
      'Unreadable catalog slug resolution item payload'
    );
    assertReadablePlainRecord(
      ownProp(raw, 'variant'),
      'catalog-slug',
      'Malformed catalog slug resolution variant payload',
      'Unreadable catalog slug resolution variant payload'
    );
  }
  const normalized = normalizeCatalogSlugResolution(raw);
  if (!normalized) {
    throw new RateDataUnavailableError('catalog-slug', {
      message: 'Malformed catalog slug resolution payload',
    });
  }
  return normalized;
}

/**
 * Pre-cache validator for `_getCachedItemVariants`. Permits valid arrays
 * (including empty `[]`) of `RateItemVariant` rows, while throwing
 * `RateDataUnavailableError` on non-array, proxy-hostile, or all-malformed
 * payloads so `unstable_cache` never caches a coerced empty list for 1800s.
 *
 * @internal Exported for unit tests.
 */
export function validateCachedVariantList(raw: unknown): RateItemVariant[] {
  if (!safeIsArray(raw)) {
    throw new RateDataUnavailableError('item-variants', {
      message: 'Malformed item variants payload',
    });
  }
  let rawLength: number;
  try {
    rawLength = raw.length;
    Reflect.ownKeys(raw);
  } catch {
    throw new RateDataUnavailableError('item-variants', {
      message: 'Unreadable item variants payload',
    });
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0
  ) {
    throw new RateDataUnavailableError('item-variants', {
      message: 'Malformed item variants payload',
    });
  }
  const normalized = normalizeVariantList(raw);
  if (rawLength > 0 && normalized.length === 0) {
    throw new RateDataUnavailableError('item-variants', {
      message: 'Malformed item variants payload',
    });
  }
  return normalized;
}

/**
 * Pre-cache validator for `_getCachedItemBySlug`. Permits explicit `null`
 * (not found) and valid `RateItem` records, while throwing
 * `RateDataUnavailableError` on malformed or unreadable non-null payloads so
 * `unstable_cache` never caches a coerced false-404 for 1800s.
 *
 * @internal Exported for unit tests.
 */
export function validateCachedRateItem(raw: unknown): RateItem | null {
  if (raw === null) return null;
  assertReadablePlainRecord(
    raw,
    'item',
    'Malformed item payload',
    'Unreadable item payload'
  );
  const normalized = normalizeRateItem(raw);
  if (!normalized) {
    throw new RateDataUnavailableError('item', {
      message: 'Malformed item payload',
    });
  }
  return normalized;
}

// Cached like the variant pages: refreshed every 30 minutes, or when the slug's
// (or its Item's) product tag is revalidated (DOS/Rate#1153).
const _getCachedCatalogSlug = cache((slug: string) =>
  withRateDataCache(
    async (cleanSlug: string) =>
      validateCachedCatalogSlugResolution(await _resolveCatalogSlug(cleanSlug)),
    ['rate-catalog-slug', slug],
    {
      revalidate: 1800,
      tags: [RATE_CACHE_TAGS.PRODUCTS, productCacheTag(slug)],
    }
  )(slug)
);

const _getCachedItemVariants = cache((itemId: string, itemSlug: string) =>
  withRateDataCache(
    async (id: string) => validateCachedVariantList(await _getItemVariants(id)),
    ['rate-item-variants', itemId],
    {
      revalidate: 1800,
      tags: [RATE_CACHE_TAGS.PRODUCTS, productCacheTag(itemSlug)],
    }
  )(itemId)
);

const _getCachedItemBySlug = cache((cleanSlug: string) =>
  withRateDataCache(
    async (slug: string) => validateCachedRateItem(await _getItemBySlug(slug)),
    ['rate-item-by-slug', cleanSlug],
    {
      revalidate: 1800,
      tags: [RATE_CACHE_TAGS.PRODUCTS, productCacheTag(cleanSlug)],
    }
  )(cleanSlug)
);

async function fetchCategorySlugPairs(
  client: ReturnType<typeof getRateClient> | null
): Promise<Array<[string, string]>> {
  const fromMethod = resolveObjectMethod<(table: string) => unknown>(
    client,
    'from'
  );
  if (!fromMethod) {
    throw new RateDataUnavailableError('categories', {
      message: 'Categories client is unavailable',
    });
  }
  const tableQuery = fromMethod('categories');
  const selectMethod = resolveObjectMethod<
    (cols: string) => PromiseLike<unknown>
  >(tableQuery, 'select');
  if (!selectMethod) {
    throw new RateDataUnavailableError('categories', {
      message: 'Categories query builder is invalid',
    });
  }
  const rawResponse = await selectMethod('id, slug');
  const { data, error, hasError } = readDbResponse(rawResponse);
  if (hasError) {
    throw new RateDataUnavailableError('categories', readErrorDetails(error));
  }
  if (!safeIsArray(data)) {
    throw new RateDataUnavailableError('categories', {
      message: 'Malformed categories response data',
    });
  }
  try {
    Reflect.ownKeys(data);
  } catch {
    throw new RateDataUnavailableError('categories', {
      message: 'Unreadable categories response data',
    });
  }
  const pairs: Array<[string, string]> = [];
  for (const row of denseArrayElements(data)) {
    const pair = normalizeCategoryRow(row);
    if (pair) pairs.push(pair);
  }
  return pairs;
}

async function fetchCategorySlugByIdUncached(
  client: ReturnType<typeof getRateClient> | null,
  categoryId: string
): Promise<string | undefined> {
  const fromMethod = resolveObjectMethod<(table: string) => unknown>(
    client,
    'from'
  );
  if (!fromMethod) {
    throw new RateDataUnavailableError('categories', {
      message: 'Categories client is unavailable',
    });
  }
  const tableQuery = fromMethod('categories');
  const selectMethod = resolveObjectMethod<(cols: string) => unknown>(
    tableQuery,
    'select'
  );
  const eqMethod = resolveObjectMethod<(col: string, val: string) => unknown>(
    selectMethod ? selectMethod('slug') : null,
    'eq'
  );
  const maybeSingleMethod = resolveObjectMethod<() => PromiseLike<unknown>>(
    eqMethod ? eqMethod('id', categoryId) : null,
    'maybeSingle'
  );
  if (!maybeSingleMethod) {
    throw new RateDataUnavailableError('categories', {
      message: 'Categories lookup builder is invalid',
    });
  }
  const rawResponse = await maybeSingleMethod();
  const { data, error, hasError } = readDbResponse(rawResponse);
  if (hasError) {
    throw new RateDataUnavailableError('categories', readErrorDetails(error));
  }
  if (data === null) return undefined;
  if (!isPlainRecord(data)) {
    throw new RateDataUnavailableError('categories', {
      message: 'Malformed categories lookup response data',
    });
  }
  try {
    Reflect.ownKeys(data);
  } catch {
    throw new RateDataUnavailableError('categories', {
      message: 'Unreadable categories lookup response data',
    });
  }
  const slug = readNonEmptyString(ownProp(data, 'slug'));
  if (!slug || isUnsafeObjectKey(slug)) return undefined;
  return slug;
}

/** A catalogue slug's Item or variant, cached like the product pages. */
export async function getCachedCatalogSlugResolution(
  slug: string,
  deps?: ItemRouteDeps
): Promise<CatalogSlugResolution | null> {
  const cleanSlug = sanitizeCatalogSlugInput(slug);
  if (!cleanSlug) return null;
  const resolvedDeps = resolveDeps(deps);
  if (resolvedDeps.customResolveCatalogSlug) {
    return normalizeCatalogSlugResolution(
      await resolvedDeps.customResolveCatalogSlug(cleanSlug)
    );
  }
  return normalizeCatalogSlugResolution(await _getCachedCatalogSlug(cleanSlug));
}

/** A published Item by slug, cached with product tags. */
export async function getCachedItemBySlug(
  slug: string,
  deps?: ItemRouteDeps
): Promise<RateItem | null> {
  const cleanSlug = sanitizeCachedItemSlug(slug);
  if (!cleanSlug) return null;
  const resolvedDeps = resolveDeps(deps);
  if (resolvedDeps.customGetItemBySlug) {
    return normalizeRateItem(await resolvedDeps.customGetItemBySlug(cleanSlug));
  }
  return normalizeRateItem(await _getCachedItemBySlug(cleanSlug));
}

export async function getCachedItemVariants(
  item: RateItem,
  deps?: ItemRouteDeps
): Promise<RateItemVariant[]> {
  if (!isPlainRecord(item)) return [];
  const itemId = readNonEmptyString(ownProp(item, 'id'));
  if (!itemId || isUnsafeObjectKey(itemId)) return [];
  const rawSlug = readNonEmptyString(ownProp(item, 'slug'));
  const itemSlug = rawSlug && !isUnsafeObjectKey(rawSlug) ? rawSlug : '';
  const resolvedDeps = resolveDeps(deps);
  if (resolvedDeps.customGetItemVariants) {
    return normalizeVariantList(
      await resolvedDeps.customGetItemVariants(itemId)
    );
  }
  return normalizeVariantList(await _getCachedItemVariants(itemId, itemSlug));
}

// Category id to slug, as pairs (the Data Cache stores JSON).
const _getCachedCategorySlugs = cache(() =>
  withRateDataCache(
    async (): Promise<Array<[string, string]>> =>
      fetchCategorySlugPairs(getRateClient()),
    ['rate-category-slugs'],
    { revalidate: 3600, tags: [RATE_CACHE_TAGS.CATEGORIES] }
  )()
);

/**
 * Category id to slug, from the same cached read the Item route uses. The
 * master-product route checks its category against it (DOS/Rate#1366).
 */
export async function getCachedCategorySlugById(
  deps?: ItemRouteDeps
): Promise<ReadonlyMap<string, string>> {
  const resolvedDeps = resolveDeps(deps);
  if (resolvedDeps.hasCustomClient) {
    return buildCategorySlugMap(
      await fetchCategorySlugPairs(resolvedDeps.readClient())
    );
  }
  return buildCategorySlugMap(await _getCachedCategorySlugs());
}

/**
 * The Item's category path (`/tablets`): null when it has no category, false
 * when its category is no catalogue category (DOS/Rate#1281).
 */
async function itemCategoryPath(
  item: RateItem,
  resolvedDeps: ResolvedItemRouteDeps
): Promise<string | null | false> {
  const categoryId = isPlainRecord(item)
    ? readSafeNullableId(ownProp(item, 'category_id'))
    : null;
  if (!categoryId) return null;
  const categoryMap = resolvedDeps.hasCustomClient
    ? buildCategorySlugMap(
        await fetchCategorySlugPairs(resolvedDeps.readClient())
      )
    : buildCategorySlugMap(await _getCachedCategorySlugs());
  let slug = categoryMap.get(categoryId);
  if (slug === undefined) {
    // A category newer than the cached map: read it before calling the Item
    // lost; a read error is thrown, never a 404.
    slug = await fetchCategorySlugByIdUncached(
      resolvedDeps.readClient(),
      categoryId
    );
  }
  return slug && isCanonicalCategorySlug(slug) ? `/${slug}` : false;
}

/**
 * The Item route for a product URL, or null while the Item tables are missing
 * (M1+M2 not applied): then the page is exactly as before. The query string is
 * never read, so product pages keep their ISR cache: an Item URL renders its
 * default variant, and `?v=` (which the redirects carry) is applied on the
 * client by the Item page (#1154).
 */
export async function resolveItemRoute(
  input: {
    slug: string;
    categoryBasePath: string;
  },
  deps?: ItemRouteDeps
): Promise<ItemRoutePlan | null> {
  if (!isPlainRecord(input)) {
    return { kind: 'not_found' };
  }
  const safeSlug = sanitizeCatalogSlugInput(ownProp(input, 'slug'));
  if (!safeSlug) {
    return { kind: 'not_found' };
  }
  const categoryBasePath = sanitizeCategoryBasePath(
    ownProp(input, 'categoryBasePath')
  );
  const resolvedDeps = resolveDeps(deps);
  try {
    const resolution = await getCachedCatalogSlugResolution(safeSlug, deps);
    // Variants are read only for a URL that renders: an Item URL, or a
    // single-variant Item sharing its variant's slug.
    const renders =
      resolution !== null &&
      (resolution.kind === 'item' || resolution.kind === 'variant') &&
      resolution.item.slug === safeSlug;
    const variants =
      renders && resolution.item
        ? await getCachedItemVariants(resolution.item, deps)
        : [];
    const categoryPath =
      resolution &&
      (resolution.kind === 'item' || resolution.kind === 'variant')
        ? await itemCategoryPath(resolution.item, resolvedDeps)
        : null;
    const plan = planItemRoute({
      resolution,
      requestedSlug: safeSlug,
      requestedVariant: null,
      categoryBasePath,
      variants,
      itemCategoryPath: categoryPath,
    });
    return plan.kind === 'legacy' ? null : plan;
  } catch (err) {
    if (isItemModelUnavailableError(err)) {
      log.warn(
        'item model on but its tables are missing; serving variant pages',
        {
          slug: safeSlug,
          message: readErrorDetails(err).message,
        }
      );
      return null;
    }
    throw err;
  }
}
