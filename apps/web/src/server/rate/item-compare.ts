import 'server-only';
import {
  compareTarget,
  dedupeCompareTargets,
  lookupSlugAnyCase,
  parseCompareToken,
  pickItemVariant,
  planVersusRoute,
  type CompareResolution,
  type VersusPlan,
} from '@/lib/item-compare';
import {
  ItemModelUnavailableError,
  RateDataUnavailableError,
  sortItemVariants,
  type CatalogSlugResolution,
  type RateItem,
  type RateItemVariant,
} from '../../lib/rate-api';
import { whenItemModelResult } from './item-directory';
import {
  getCachedCatalogSlugResolution,
  getCachedItemVariants,
} from './item-route';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
} from '@/lib/client-guards';
import { isRateDataUnavailableError } from '@/lib/isr-guards';

// Compare, versus and watchlist per Item while `RATE_ITEM_MODEL` is on
// (DOS/Rate#1156). Off, or with the Item tables missing or failing, every
// helper returns null and the caller does exactly what it did before.

// Capitals allowed: an Item slug may carry them, and the catalogue lookup is
// exact (DOS/Rate#1383).
const SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/;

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

const MISSING_SCHEMA_CODES = new Set([
  '42P01',
  '42703',
  'PGRST204',
  'PGRST205',
]);

const ITEM_SELECT =
  'id, item_key, slug, name, brand, model, category_id, default_variant_id, min_price, max_price, price_variant_count, merchant_count, listing_count, unknown_variant_listing_count, updated_at, entity_type';
const ITEM_VARIANT_SELECT =
  'id, item_id, slug, name, variant_key, variant_name, sort_order, storage_gb, min_price, max_price, merchant_count';
const VARIANT_BATCH_SIZE = 1000;
const MAX_VARIANT_BATCHES = 50;
const MAX_ARRAY_ELEMENTS = 10_000;
const MAX_ID_LENGTH = 256;
const MAX_TEXT_LENGTH = 2048;
const ARRAY_INDEX_REGEX = /^(?:0|[1-9]\d{0,9})$/;

export interface ItemCompareClient {
  from: (table: string) => unknown;
}

export interface ItemCompareDeps {
  readonly getCatalogSlugResolution?: (
    slug: string
  ) => Promise<CatalogSlugResolution | null>;
  readonly getItemVariants?: (
    item: RateItem
  ) => Promise<readonly RateItemVariant[]>;
  readonly client?: ItemCompareClient;
  readonly supabase?: ItemCompareClient;
}

interface ResolvedItemCompareDeps {
  getCatalogSlugResolution: (
    slug: string
  ) => Promise<CatalogSlugResolution | null>;
  getItemVariants: (item: RateItem) => Promise<readonly RateItemVariant[]>;
  invalidClient: boolean;
}

interface ResolvedSlugResult {
  slug: string;
  resolution: CompareResolution;
  itemCategoryId: string | null;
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

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isUnsafeCompareToken(token: string): boolean {
  if (hasLoneSurrogate(token)) return true;
  const trimmed = token.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_ID_LENGTH ||
    isUnsafeObjectKey(trimmed)
  ) {
    return true;
  }
  if (isUnsafeObjectKey(parseCompareToken(trimmed).slug)) return true;
  const atIndex = trimmed.indexOf('@');
  if (atIndex !== -1) {
    const base = trimmed.slice(0, atIndex).trim();
    const variant = trimmed.slice(atIndex + 1).trim();
    if (isUnsafeObjectKey(base) || isUnsafeObjectKey(variant)) return true;
  }
  return false;
}

function isErrorInstance(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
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

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  target: unknown,
  methodName: string
): T | null {
  if (typeof target !== 'object' || target === null || safeIsArray(target)) {
    return null;
  }
  try {
    let cur: object | null = target;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const fn = (cur as Record<string, unknown>)[methodName];
        return typeof fn === 'function' ? (fn as T) : null;
      }
      cur = Object.getPrototypeOf(cur);
    }
  } catch {
    return null;
  }
  return null;
}

function resolveCompareClient(candidate: unknown): ItemCompareClient | null {
  const from = resolveObjectMethod<ItemCompareClient['from']>(
    candidate,
    'from'
  );
  if (!from) return null;
  return {
    from: (table: string) => from.call(candidate, table),
  };
}

function invokeQueryMethod(
  target: unknown,
  methodName: string,
  ...args: unknown[]
): unknown {
  const fn = resolveObjectMethod<(...params: unknown[]) => unknown>(
    target,
    methodName
  );
  if (!fn) {
    throw new RateDataUnavailableError('item compare query', {
      message: `Missing query method ${methodName}`,
    });
  }
  return fn.apply(target, args);
}

function safeReadOwnProp(
  target: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (isUnsafeObjectKey(key)) {
    return { ok: true, present: false, value: undefined };
  }
  if (!isPlainRecord(target) && !isErrorInstance(target)) {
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

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    if (Object.prototype.hasOwnProperty.call(value, '__proto__')) {
      return false;
    }
    Object.getOwnPropertyNames(value);
    return true;
  } catch {
    return false;
  }
}

function isReadableEnvelopeError(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value) && !isErrorInstance(value)) {
    return false;
  }
  try {
    if (
      value instanceof Date ||
      value instanceof RegExp ||
      value instanceof Map ||
      value instanceof Set
    ) {
      return false;
    }
    if (Object.prototype.hasOwnProperty.call(value, '__proto__')) {
      return false;
    }
    Object.getOwnPropertyNames(value);
    return true;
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
      raw.length > 16 ||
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

function readOwnHttpStatus(target: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  const prop = safeReadOwnProp(target, 'status');
  if (!prop.ok) {
    return { ok: false, status: null };
  }
  if (!prop.present) {
    return { ok: true, status: null };
  }
  return parseEnvelopeHttpStatus(prop.value);
}

function toDbErrorRecord(rawError: unknown): Record<string, unknown> {
  if (isReadableEnvelopeError(rawError)) {
    return rawError;
  }
  return {
    message:
      typeof rawError === 'string' && rawError.trim().length > 0
        ? sanitizeText(rawError.trim())
        : 'Database query failed',
  };
}

function readDbResult(raw: unknown): {
  data: unknown;
  error: Record<string, unknown> | null;
  status: number | undefined;
  isServerStatusFailure: boolean;
} {
  if (!isSafePlainRecord(raw)) {
    return {
      data: undefined,
      error: { message: 'Malformed database response envelope' },
      status: undefined,
      isServerStatusFailure: true,
    };
  }
  const statusProp = safeReadOwnProp(raw, 'status');
  const errorProp = safeReadOwnProp(raw, 'error');
  const dataProp = safeReadOwnProp(raw, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    return {
      data: undefined,
      error: { message: 'Unreadable database response envelope' },
      status: undefined,
      isServerStatusFailure: true,
    };
  }
  if (!dataProp.present && !errorProp.present) {
    return {
      data: undefined,
      error: { message: 'Empty database response envelope' },
      status: undefined,
      isServerStatusFailure: true,
    };
  }
  const rawError = errorProp.present ? errorProp.value : null;
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  if (Object.is(rawStatus, 0)) {
    return {
      data: dataProp.value,
      error:
        rawError !== null && rawError !== undefined
          ? toDbErrorRecord(rawError)
          : { status: 0, message: 'PostgREST transport failure (HTTP 0)' },
      status: 0,
      isServerStatusFailure: true,
    };
  }
  const parsedStatus = parseEnvelopeHttpStatus(rawStatus);
  if (!parsedStatus.ok) {
    return {
      data: dataProp.value,
      error: { message: 'Invalid database HTTP status' },
      status: undefined,
      isServerStatusFailure: true,
    };
  }
  const status = parsedStatus.status;
  // Reject non-actionable HTTP statuses (1xx, 204, 205, 3xx, 429, 5xx) before
  // inspecting error payloads so transient gateway/proxy/rate-limit outages
  // can never be misclassified as missing-schema errors or cached as empty.
  if (isNonActionablePostgrestStatus(status)) {
    return {
      data: dataProp.value,
      error:
        rawError !== null && rawError !== undefined
          ? toDbErrorRecord(rawError)
          : { status, message: `HTTP ${status}` },
      status: status ?? undefined,
      isServerStatusFailure: true,
    };
  }
  if (rawError !== null && rawError !== undefined) {
    let errIsServerStatus = false;
    if (!isReadableEnvelopeError(rawError)) {
      errIsServerStatus = true;
    } else {
      const errStatus = readOwnHttpStatus(rawError);
      if (!errStatus.ok || isNonActionablePostgrestStatus(errStatus.status)) {
        errIsServerStatus = true;
      }
    }
    return {
      data: dataProp.value,
      error: toDbErrorRecord(rawError),
      status: status ?? undefined,
      isServerStatusFailure: errIsServerStatus,
    };
  }
  // Reject error-less HTTP 4xx (400/401/403/404, etc.) as degraded outages.
  if (status !== null && status >= 400) {
    return {
      data: dataProp.value,
      error: { status, message: `HTTP ${status}` },
      status,
      isServerStatusFailure: true,
    };
  }
  if (!dataProp.present) {
    return {
      data: undefined,
      error: { message: 'Malformed database response envelope' },
      status: status ?? undefined,
      isServerStatusFailure: true,
    };
  }
  return {
    data: dataProp.value,
    error: null,
    status: status ?? undefined,
    isServerStatusFailure: false,
  };
}

function itemReadError(
  what: string,
  error: unknown,
  responseStatus?: number,
  isServerStatusFailure = false
): Error {
  if (isRateDataUnavailableError(error)) {
    return error;
  }
  if (!isReadableEnvelopeError(error)) {
    return new RateDataUnavailableError(what, {
      message: 'Database query failed',
    });
  }
  const errStatus = readOwnHttpStatus(error);
  const codeProp = safeReadOwnProp(error, 'code');
  const messageProp = safeReadOwnProp(error, 'message');
  let rawMessage: unknown = messageProp.ok ? messageProp.value : undefined;
  if (rawMessage === undefined && isErrorInstance(error)) {
    try {
      rawMessage = error.message;
    } catch {
      rawMessage = undefined;
    }
  }
  const code = codeProp.ok
    ? (readNonEmptyString(codeProp.value)?.trim().toUpperCase() ?? undefined)
    : undefined;
  const message = readNonEmptyString(rawMessage) ?? 'Database query failed';
  const isServerOrInvalidStatus =
    isServerStatusFailure ||
    !errStatus.ok ||
    !codeProp.ok ||
    !messageProp.ok ||
    isNonActionablePostgrestStatus(errStatus.status) ||
    (responseStatus !== undefined &&
      (Object.is(responseStatus, 0) ||
        isNonActionablePostgrestStatus(responseStatus)));
  return !isServerOrInvalidStatus && code && MISSING_SCHEMA_CODES.has(code)
    ? new ItemModelUnavailableError(what, { code, message })
    : new RateDataUnavailableError(what, { message });
}

function readPlainListArray(
  data: unknown,
  what: string
): { readonly elements: unknown[]; readonly length: number } {
  if (!safeIsArray(data)) {
    throw new RateDataUnavailableError(what, {
      message: 'Malformed database list response',
    });
  }
  let dataLen: number;
  let keys: string[];
  try {
    if (
      Object.getPrototypeOf(data) !== Array.prototype ||
      Object.prototype.hasOwnProperty.call(data, '__proto__')
    ) {
      throw new RateDataUnavailableError(what, {
        message: 'Malformed database list response',
      });
    }
    const rawLen: unknown = data.length;
    if (
      typeof rawLen !== 'number' ||
      Object.is(rawLen, -0) ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > 0xffffffff
    ) {
      throw new RateDataUnavailableError(what, {
        message: 'Malformed database list response',
      });
    }
    dataLen = rawLen;
    keys = Object.keys(data);
  } catch (err) {
    if (isRateDataUnavailableError(err)) throw err;
    throw new RateDataUnavailableError(what, {
      message: 'Malformed database list response',
    });
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_REGEX.test(key)) continue;
    const index = Number(key);
    if (index >= 0 && index < 0xffffffff) {
      if (index >= dataLen) {
        throw new RateDataUnavailableError(what, {
          message: 'Malformed database list response',
        });
      }
      indices.push(index);
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, MAX_ARRAY_ELEMENTS);
  const elements: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      elements.push(data[indices[i]!]);
    } catch {
      throw new RateDataUnavailableError(what, {
        message: 'Malformed database list response',
      });
    }
  }
  return { elements, length: dataLen };
}

function normalizeRateItem(raw: unknown): RateItem | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const slug = readNonEmptyString(ownProp(raw, 'slug'));
  if (!id || !slug || isUnsafeObjectKey(id) || isUnsafeObjectKey(slug)) {
    return null;
  }
  const rawCategoryId = readNonEmptyString(ownProp(raw, 'category_id'));
  const rawDefaultVariantId = readNonEmptyString(
    ownProp(raw, 'default_variant_id')
  );
  return {
    id,
    item_key: readStringOrEmpty(ownProp(raw, 'item_key')),
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    brand: readStringOrEmpty(ownProp(raw, 'brand')),
    model: readStringOrEmpty(ownProp(raw, 'model')),
    category_id:
      rawCategoryId && !isUnsafeObjectKey(rawCategoryId) ? rawCategoryId : null,
    default_variant_id:
      rawDefaultVariantId && !isUnsafeObjectKey(rawDefaultVariantId)
        ? rawDefaultVariantId
        : null,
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

function normalizeRateItemVariant(
  raw: unknown,
  fallbackItemId?: string
): RateItemVariant | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const variantKey = readNonEmptyString(ownProp(raw, 'variant_key'));
  if (
    !id ||
    !variantKey ||
    isUnsafeObjectKey(id) ||
    isUnsafeObjectKey(variantKey)
  ) {
    return null;
  }
  const rawItemId = ownProp(raw, 'item_id');
  const itemId =
    rawItemId === undefined
      ? (fallbackItemId ?? null)
      : readNonEmptyString(rawItemId);
  const rawSlug = ownProp(raw, 'slug');
  const slug = rawSlug === undefined ? id : readNonEmptyString(rawSlug);
  if (
    !itemId ||
    !slug ||
    isUnsafeObjectKey(itemId) ||
    isUnsafeObjectKey(slug)
  ) {
    return null;
  }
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

function normalizeRateItemVariants(
  raw: unknown,
  fallbackItemId?: string
): RateItemVariant[] {
  const out: RateItemVariant[] = [];
  for (const candidate of denseArrayElements(raw)) {
    const variant = normalizeRateItemVariant(candidate, fallbackItemId);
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
    if (!item) return null;
    return { kind: 'item', item, variant: null };
  }
  if (kind === 'variant') {
    const item = normalizeRateItem(ownProp(raw, 'item'));
    if (!item) return null;
    const variant = normalizeRateItemVariant(ownProp(raw, 'variant'), item.id);
    if (!variant) return null;
    const retired = ownProp(raw, 'retired') === true;
    return { kind: 'variant', item, variant, retired };
  }
  return null;
}

async function readItemWithClient(
  client: ItemCompareClient,
  column: 'slug' | 'id',
  value: string
): Promise<RateItem | null> {
  let query = client.from('items');
  query = invokeQueryMethod(query, 'select', ITEM_SELECT);
  query = invokeQueryMethod(query, 'eq', column, value);
  query = invokeQueryMethod(query, 'eq', 'status', 'published');
  const res = await (invokeQueryMethod(
    query,
    'maybeSingle'
  ) as PromiseLike<unknown>);
  const { data, error, status, isServerStatusFailure } = readDbResult(res);
  if (error) {
    throw itemReadError('item', error, status, isServerStatusFailure);
  }
  return normalizeRateItem(data);
}

async function getItemVariantsWithClient(
  client: ItemCompareClient,
  itemId: string
): Promise<RateItemVariant[]> {
  const clean = readNonEmptyString(itemId);
  if (!clean || isUnsafeObjectKey(clean)) return [];
  const rows: RateItemVariant[] = [];
  for (
    let batch = 0, offset = 0;
    batch < MAX_VARIANT_BATCHES;
    batch += 1, offset += VARIANT_BATCH_SIZE
  ) {
    let query = client.from('master_products');
    query = invokeQueryMethod(query, 'select', ITEM_VARIANT_SELECT);
    query = invokeQueryMethod(query, 'eq', 'item_id', clean);
    query = invokeQueryMethod(query, 'eq', 'status', 'published');
    query = invokeQueryMethod(query, 'order', 'id');
    const res = await (invokeQueryMethod(
      query,
      'range',
      offset,
      offset + VARIANT_BATCH_SIZE - 1
    ) as PromiseLike<unknown>);
    const { data, error, status, isServerStatusFailure } = readDbResult(res);
    if (error) {
      throw itemReadError(
        'item variants',
        error,
        status,
        isServerStatusFailure
      );
    }
    const { elements, length: dataLen } = readPlainListArray(
      data,
      'item variants'
    );
    const normalizedBatch = normalizeRateItemVariants(elements, clean);
    for (let i = 0; i < normalizedBatch.length; i += 1) {
      rows.push(normalizedBatch[i]!);
    }
    if (dataLen < VARIANT_BATCH_SIZE) break;
  }
  return sortItemVariants(rows);
}

async function getItemByPreviousSlugWithClient(
  client: ItemCompareClient,
  clean: string
): Promise<RateItem | null> {
  let query = client.from('items');
  query = invokeQueryMethod(query, 'select', ITEM_SELECT);
  query = invokeQueryMethod(query, 'contains', 'metadata', {
    previous_slugs: [clean],
  });
  query = invokeQueryMethod(query, 'eq', 'status', 'published');
  query = invokeQueryMethod(query, 'order', 'updated_at', {
    ascending: false,
  });
  const res = await (invokeQueryMethod(
    query,
    'limit',
    1
  ) as PromiseLike<unknown>);
  const { data, error, status, isServerStatusFailure } = readDbResult(res);
  if (error) {
    throw itemReadError('item', error, status, isServerStatusFailure);
  }
  const { elements: rows } = readPlainListArray(data, 'item');
  const moved = rows.length > 0 ? normalizeRateItem(rows[0]) : null;
  if (!moved || moved.slug === clean) return null;
  return (await getItemVariantsWithClient(client, moved.id)).length > 0
    ? moved
    : null;
}

async function resolveCatalogSlugWithClient(
  client: ItemCompareClient,
  slug: string
): Promise<CatalogSlugResolution | null> {
  const clean =
    readNonEmptyString(slug)
      ?.replace(/\p{Cc}+/gu, '')
      .trim() ?? '';
  if (!clean || !SLUG_REGEX.test(clean) || isUnsafeObjectKey(clean)) {
    return null;
  }
  const item = await readItemWithClient(client, 'slug', clean);
  if (item) {
    const variants = await getItemVariantsWithClient(client, item.id);
    if (variants.length > 0) {
      return { kind: 'item', item, variant: null };
    }
  }

  let variantQuery = client.from('master_products');
  variantQuery = invokeQueryMethod(
    variantQuery,
    'select',
    `${ITEM_VARIANT_SELECT}, status`
  );
  variantQuery = invokeQueryMethod(variantQuery, 'eq', 'slug', clean);
  variantQuery = invokeQueryMethod(variantQuery, 'in', 'status', [
    'published',
    'archived',
  ]);
  const variantRes = await (invokeQueryMethod(
    variantQuery,
    'maybeSingle'
  ) as PromiseLike<unknown>);
  const { data, error, status, isServerStatusFailure } =
    readDbResult(variantRes);
  if (error) {
    throw itemReadError('variant', error, status, isServerStatusFailure);
  }
  const variant = normalizeRateItemVariant(data);
  if (!variant) {
    if (isPlainRecord(data)) {
      const id = readNonEmptyString(ownProp(data, 'id'));
      const status = ownProp(data, 'status');
      const itemId = ownProp(data, 'item_id');
      const variantKey = ownProp(data, 'variant_key');
      const hasVariantKey =
        typeof variantKey === 'string' && variantKey.length > 0;
      if (
        id &&
        !isUnsafeObjectKey(id) &&
        status === 'published' &&
        (itemId == null || !hasVariantKey)
      ) {
        return { kind: 'unlinked', item: null, variant: null };
      }
    }
    const moved = await getItemByPreviousSlugWithClient(client, clean);
    return moved ? { kind: 'item', item: moved, variant: null } : null;
  }

  const owner = await readItemWithClient(client, 'id', variant.item_id);
  if (!owner) {
    const moved = await getItemByPreviousSlugWithClient(client, clean);
    return moved ? { kind: 'item', item: moved, variant: null } : null;
  }
  const retired = isPlainRecord(data) && ownProp(data, 'status') === 'archived';
  return { kind: 'variant', item: owner, variant, retired };
}

function readDepFn<T extends (...args: never[]) => unknown>(
  deps: Record<string, unknown> | null,
  key: string
): T | null {
  if (!deps) return null;
  const candidate = ownProp(deps, key);
  return typeof candidate === 'function' ? (candidate as T) : null;
}

function resolveDeps(deps?: unknown): ResolvedItemCompareDeps {
  const safeDeps = isPlainRecord(deps) ? deps : null;
  const customResolution = readDepFn<
    NonNullable<ItemCompareDeps['getCatalogSlugResolution']>
  >(safeDeps, 'getCatalogSlugResolution');
  const customVariants = readDepFn<
    NonNullable<ItemCompareDeps['getItemVariants']>
  >(safeDeps, 'getItemVariants');

  let resolvedClient: ItemCompareClient | null = null;
  let invalidClient = false;
  if (safeDeps) {
    const hasClient =
      hasOwnPropSafe(safeDeps, 'client') &&
      ownProp(safeDeps, 'client') !== undefined;
    const hasSupabase =
      hasOwnPropSafe(safeDeps, 'supabase') &&
      ownProp(safeDeps, 'supabase') !== undefined;
    if (hasClient || hasSupabase) {
      const rawClient = hasClient
        ? ownProp(safeDeps, 'client')
        : ownProp(safeDeps, 'supabase');
      resolvedClient = resolveCompareClient(rawClient);
      if (!resolvedClient) {
        invalidClient = true;
      }
    }
  }

  return {
    getCatalogSlugResolution: customResolution
      ? async (slug: string) =>
          normalizeCatalogSlugResolution(await customResolution(slug))
      : resolvedClient
        ? (slug: string) => resolveCatalogSlugWithClient(resolvedClient, slug)
        : async (slug: string) =>
            normalizeCatalogSlugResolution(
              await getCachedCatalogSlugResolution(slug)
            ),
    getItemVariants: customVariants
      ? async (item: RateItem) =>
          normalizeRateItemVariants(await customVariants(item), item.id)
      : resolvedClient
        ? (item: RateItem) => getItemVariantsWithClient(resolvedClient, item.id)
        : async (item: RateItem) =>
            normalizeRateItemVariants(
              await getCachedItemVariants(item),
              item.id
            ),
    invalidClient: invalidClient && (!customResolution || !customVariants),
  };
}

async function resolveSlugAnyCase(
  slug: string,
  deps: ResolvedItemCompareDeps
): Promise<ResolvedSlugResult> {
  if (
    typeof slug !== 'string' ||
    !SLUG_REGEX.test(slug) ||
    isUnsafeObjectKey(slug)
  ) {
    return {
      slug: typeof slug === 'string' ? slug : '',
      resolution: null,
      itemCategoryId: null,
    };
  }
  // As typed, then lower-cased: the catalogue lookup is exact (#1383).
  const found = await lookupSlugAnyCase(slug, deps.getCatalogSlugResolution);
  const normalized = normalizeCatalogSlugResolution(found.found);
  return {
    slug: found.slug,
    resolution: await toCompareResolution(normalized, deps),
    itemCategoryId:
      normalized && normalized.kind !== 'unlinked'
        ? (normalized.item.category_id ?? null)
        : null,
  };
}

async function toCompareResolution(
  resolution: CatalogSlugResolution | null,
  deps: ResolvedItemCompareDeps
): Promise<CompareResolution> {
  // No published Item for this slug: it compares as a plain master, as with
  // the flag off (a master of a draft Item, or an unknown slug that the
  // compare read then drops) (#1275).
  if (!resolution) return { kind: 'unlinked' };
  if (resolution.kind === 'unlinked') return { kind: 'unlinked' };
  const variants = normalizeRateItemVariants(
    await deps.getItemVariants(resolution.item),
    resolution.item.id
  );
  return resolution.kind === 'item'
    ? { kind: 'item', item: resolution.item, variants }
    : {
        kind: 'variant',
        item: resolution.item,
        variant: resolution.variant,
        variants,
        retired: resolution.retired,
      };
}

export interface CompareTarget {
  variantSlug: string;
  itemId: string | null;
}

export interface CompareTargetsResult {
  readonly targets: CompareTarget[] | null;
  /** True when the Item model tables are available (not pre-rollout missing schema). */
  readonly itemModelActive: boolean;
  /**
   * True when a transient DB/network/runtime error caused the Item compare
   * lookup to fail so callers can propagate degraded status.
   */
  readonly degraded: boolean;
}

/**
 * Status-bearing companion to `resolveCompareTargets` that distinguishes
 * genuine Item-model schema unavailability (`itemModelActive: false,
 * degraded: false`) from transient runtime DB outages (`itemModelActive: true,
 * degraded: true`).
 */
export function resolveCompareTargetsResult(
  tokens: readonly string[],
  resolveUnlinkedPin?: (raw: string) => string | undefined,
  deps?: ItemCompareDeps
): Promise<CompareTargetsResult>;
export function resolveCompareTargetsResult(
  tokens: readonly string[],
  deps?: ItemCompareDeps
): Promise<CompareTargetsResult>;
export async function resolveCompareTargetsResult(
  tokens: readonly string[],
  resolveUnlinkedPinOrDeps?:
    ((raw: string) => string | undefined) | ItemCompareDeps,
  maybeDeps?: ItemCompareDeps
): Promise<CompareTargetsResult> {
  const resolveUnlinkedPin =
    typeof resolveUnlinkedPinOrDeps === 'function'
      ? resolveUnlinkedPinOrDeps
      : undefined;
  const rawDeps =
    typeof resolveUnlinkedPinOrDeps === 'function' || maybeDeps !== undefined
      ? maybeDeps
      : resolveUnlinkedPinOrDeps;
  const resolvedDeps = resolveDeps(rawDeps);

  const result = await whenItemModelResult('compare slugs', async () => {
    if (resolvedDeps.invalidClient) {
      throw new RateDataUnavailableError('compare slugs', {
        message: 'Invalid item compare client',
      });
    }
    const safeTokens = denseArrayElements(tokens).filter(
      (raw): raw is string =>
        typeof raw === 'string' && !isUnsafeCompareToken(raw)
    );
    const resolutionCache = new Map<string, Promise<ResolvedSlugResult>>();
    const lookupTypedSlug = (
      typedSlug: string
    ): Promise<ResolvedSlugResult> => {
      if (!typedSlug || isUnsafeObjectKey(typedSlug)) {
        return Promise.resolve({
          slug: typedSlug,
          resolution: null,
          itemCategoryId: null,
        });
      }
      const existing = resolutionCache.get(typedSlug);
      if (existing) return existing;
      const pending = resolveSlugAnyCase(typedSlug, resolvedDeps);
      resolutionCache.set(typedSlug, pending);
      return pending;
    };

    const targets = await Promise.all(
      safeTokens.map(async (raw) => {
        const token = parseCompareToken(raw);
        // Looked up as typed, then lower-cased (#1383).
        const typedSlug = parseCompareToken(raw, true).slug;
        if (
          !typedSlug ||
          isUnsafeObjectKey(typedSlug) ||
          (token.variantKey && isUnsafeObjectKey(token.variantKey))
        ) {
          return null;
        }
        const resolved = await lookupTypedSlug(typedSlug);
        const target = compareTarget(resolved.resolution, token);
        if (!target) return null;
        const candidateSlug =
          target.itemId === null && token.variantKey && resolveUnlinkedPin
            ? resolveUnlinkedPin(raw)
            : target.variantSlug;
        const masterSlug =
          typeof candidateSlug === 'string' &&
          candidateSlug.trim().length > 0 &&
          !isUnsafeCompareToken(candidateSlug)
            ? candidateSlug.trim()
            : null;
        return masterSlug
          ? {
              ...target,
              masterSlug,
            }
          : null;
      })
    );
    // Take the first size for each Item or unlinked alias before comparing
    // the exact masters and their published owners.
    return dedupeCompareTargets(targets).map(({ masterSlug, itemId }) => ({
      variantSlug: masterSlug,
      itemId,
    }));
  });
  return {
    targets: result.value,
    itemModelActive: result.itemModelActive,
    degraded: result.degraded,
  };
}

/**
 * The targets to compare for the requested tokens (Item or variant
 * slugs, `slug@256gb` pinning a size), one per Item, in request order; null
 * while the Item model is off.
 */
export function resolveCompareTargets(
  tokens: readonly string[],
  resolveUnlinkedPin?: (raw: string) => string | undefined,
  deps?: ItemCompareDeps
): Promise<Array<{ variantSlug: string; itemId: string | null }> | null>;
export function resolveCompareTargets(
  tokens: readonly string[],
  deps?: ItemCompareDeps
): Promise<Array<{ variantSlug: string; itemId: string | null }> | null>;
export async function resolveCompareTargets(
  tokens: readonly string[],
  resolveUnlinkedPinOrDeps?:
    ((raw: string) => string | undefined) | ItemCompareDeps,
  maybeDeps?: ItemCompareDeps
): Promise<Array<{ variantSlug: string; itemId: string | null }> | null> {
  const { targets } =
    typeof resolveUnlinkedPinOrDeps === 'function' || maybeDeps !== undefined
      ? await resolveCompareTargetsResult(
          tokens,
          typeof resolveUnlinkedPinOrDeps === 'function'
            ? resolveUnlinkedPinOrDeps
            : undefined,
          maybeDeps
        )
      : await resolveCompareTargetsResult(tokens, resolveUnlinkedPinOrDeps);
  return targets;
}

export async function resolveCompareSlugs(
  tokens: readonly string[],
  deps?: ItemCompareDeps
): Promise<string[] | null> {
  const targets = await resolveCompareTargets(tokens, undefined, deps);
  return targets?.map((target) => target.variantSlug) ?? null;
}

export interface VersusPlanResult {
  readonly plan: VersusPlan | null;
  /** True when the Item model tables are available (not pre-rollout missing schema). */
  readonly itemModelActive: boolean;
  /**
   * True when a transient DB/network/runtime error caused the Item versus plan
   * read to fail so ISR routes can fail closed instead of caching a false 404.
   */
  readonly degraded: boolean;
}

/**
 * Status-bearing companion to `resolveVersusPlan` that distinguishes genuine
 * Item-model schema unavailability (`itemModelActive: false, degraded: false`)
 * from transient runtime `items` DB outages (`itemModelActive: true, degraded: true`).
 */
export async function resolveVersusPlanResult(
  slugA: string,
  slugB: string,
  deps?: ItemCompareDeps
): Promise<VersusPlanResult> {
  const resolvedDeps = resolveDeps(deps);
  const result = await whenItemModelResult('versus route', async () => {
    if (resolvedDeps.invalidClient) {
      throw new RateDataUnavailableError('versus route', {
        message: 'Invalid item compare client',
      });
    }
    if (
      typeof slugA !== 'string' ||
      typeof slugB !== 'string' ||
      isUnsafeCompareToken(slugA) ||
      isUnsafeCompareToken(slugB)
    ) {
      return { kind: 'not_found' } as VersusPlan;
    }
    // Each side is looked up as typed, then lower-cased, and is planned under
    // the slug it was found under, so an unlinked side keeps the case the
    // compare read knows (DOS/Rate#1383).
    const [sideA, sideB] = await Promise.all([
      resolveSlugAnyCase(parseCompareToken(slugA, true).slug, resolvedDeps),
      resolveSlugAnyCase(parseCompareToken(slugB, true).slug, resolvedDeps),
    ]);
    const plan = planVersusRoute(sideA, sideB);
    return plan.kind === 'legacy' ? null : plan;
  });
  return {
    plan: result.value,
    itemModelActive: result.itemModelActive,
    degraded: result.degraded,
  };
}

/** The versus route for two URL slugs; null while the Item model is off. */
export async function resolveVersusPlan(
  slugA: string,
  slugB: string,
  deps?: ItemCompareDeps
): Promise<VersusPlan | null> {
  const { plan } = await resolveVersusPlanResult(slugA, slugB, deps);
  return plan;
}

export interface WatchlistSlugTarget {
  variantSlug: string;
  itemSlug: string;
  itemCategoryId: string | null;
  sizeRequired: boolean;
}

export interface WatchlistSlugResult {
  readonly target: WatchlistSlugTarget | null;
  /** True when the Item model tables are available (not pre-rollout missing schema). */
  readonly itemModelActive: boolean;
  /**
   * True when a transient DB/network/runtime error caused the Item watchlist
   * slug lookup to fail so callers can fail closed or avoid caching degraded
   * fallback responses.
   */
  readonly degraded: boolean;
}

/**
 * Status-bearing companion to `resolveWatchlistSlug` that distinguishes
 * genuine Item-model schema unavailability (`itemModelActive: false,
 * degraded: false`) from transient runtime DB outages (`itemModelActive: true,
 * degraded: true`).
 */
export async function resolveWatchlistSlugResult(
  slug: string,
  deps?: ItemCompareDeps
): Promise<WatchlistSlugResult> {
  const resolvedDeps = resolveDeps(deps);
  const result = await whenItemModelResult('watchlist slug', async () => {
    if (resolvedDeps.invalidClient) {
      throw new RateDataUnavailableError('watchlist slug', {
        message: 'Invalid item compare client',
      });
    }
    if (typeof slug !== 'string' || isUnsafeCompareToken(slug)) {
      return null;
    }
    const {
      slug: matchedSlug,
      resolution,
      itemCategoryId,
    } = await resolveSlugAnyCase(slug, resolvedDeps);
    if (!resolution || resolution.kind === 'unlinked') return null;
    if (resolution.kind === 'variant' && !resolution.retired) {
      return {
        variantSlug: resolution.variant.slug,
        itemSlug: resolution.item.slug,
        itemCategoryId,
        sizeRequired: false,
      };
    }
    const { item, variants } = resolution;
    // An Item may share its slug with one of its sizes (design doc 5.1):
    // that size is the one watched, as before the Item model.
    const sameSlug = variants.find((v) => v.slug === matchedSlug);
    if (resolution.kind === 'item' && sameSlug) {
      return {
        variantSlug: sameSlug.slug,
        itemSlug: item.slug,
        itemCategoryId,
        sizeRequired: false,
      };
    }
    const shown = pickItemVariant(item, variants, null);
    // A retired size is never swapped for another one silently: the alert
    // was for that size, so a size is asked for again (review round 1).
    const retired = resolution.kind === 'variant';
    return shown
      ? {
          variantSlug: shown.slug,
          itemSlug: item.slug,
          itemCategoryId,
          sizeRequired: retired || variants.length > 1,
        }
      : null;
  });
  return {
    target: result.value,
    itemModelActive: result.itemModelActive,
    degraded: result.degraded,
  };
}

/**
 * The variant a watchlist slug watches. Alerts stay per size (Q5): an old
 * variant slug watches its size, an Item with one size that size, and an
 * Item with several needs a size first (`sizeRequired`, with its default
 * size for the price shown meanwhile). Null while the Item model is off or
 * the slug is no Item.
 */
export async function resolveWatchlistSlug(
  slug: string,
  deps?: ItemCompareDeps
): Promise<WatchlistSlugTarget | null> {
  const { target } = await resolveWatchlistSlugResult(slug, deps);
  return target;
}
