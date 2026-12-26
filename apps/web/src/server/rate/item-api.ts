import 'server-only';
import {
  ItemModelUnavailableError,
  RateDataUnavailableError,
  getItemById,
  getItemOffers,
  getRateClient,
  getItemVariants,
  getItemVariantsBatch,
  listItems,
  resolveCatalogSlug,
  type ItemListParams,
  type MerchantOffer,
  type RateItem,
  type RateItemVariant,
} from '../../lib/rate-api';
import { createLogger } from '@/lib/logger';
import { sanitizeVariantParam } from './item-model';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  safeIsArray,
  safeIsError,
} from '@/lib/client-guards';
import { isRateDataUnavailableError } from '@/lib/isr-guards';

const log = createLogger('server.item-api');

/**
 * API v1 and the extension under the Item model (DOS/Rate#1158, design doc
 * 5.2). Everything here is additive: with `RATE_ITEM_MODEL` off, or while the
 * Item tables are missing, callers get null and answer exactly as before.
 */

const UNSAFE_OBJECT_KEYS = new Set<string>([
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
const MAX_SAFE_COPY_DEPTH = 6;
const MAX_ARRAY_ELEMENTS = 10_000;
const MAX_OBJECT_KEYS = 256;
const MAX_ID_LENGTH = 256;
const MAX_TEXT_LENGTH = 2048;
const MAX_LIST_LIMIT = 1000;
const ARRAY_INDEX_REGEX = /^(?:0|[1-9]\d{0,9})$/;

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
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

function readOwnZero(arr: readonly unknown[]): unknown {
  try {
    const keys = Object.keys(arr);
    for (let i = 0; i < keys.length; i += 1) {
      if (keys[i] === '0') {
        return arr[0];
      }
    }
    return undefined;
  } catch {
    return undefined;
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

function defineSafeProp(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  if (isUnsafeObjectKey(key)) return;
  const descriptor = Object.create(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.enumerable = true;
  descriptor.writable = true;
  descriptor.configurable = true;
  Object.defineProperty(target, key, descriptor);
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

function isMapInstance(value: unknown): value is Map<unknown, unknown> {
  try {
    return value instanceof Map;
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
    let cur: object | null = target;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const fn = (cur as Record<string, unknown>)[methodName];
        return typeof fn === 'function' ? (fn.bind(target) as T) : null;
      }
      cur = Object.getPrototypeOf(cur);
    }
  } catch {
    return null;
  }
  return null;
}

function hasClientFromMethod(value: object): boolean {
  return resolveObjectMethod(value, 'from') !== null;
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
    const out: Record<string, unknown> = {};
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return out;
    }
    const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i]!;
      if (isUnsafeObjectKey(key)) continue;
      const copied = copySafeOwnValue(ownProp(value, key), depth + 1);
      if (copied !== undefined) {
        defineSafeProp(out, key, copied);
      }
    }
    return out;
  }
  if (typeof value === 'string') {
    return sanitizeText(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    return value === 0 ? 0 : value;
  }
  return value;
}

function copySafeOwnRecord(
  record: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(record);
  } catch {
    return out;
  }
  const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key)) continue;
    const copied = copySafeOwnValue(ownProp(record, key), 1);
    if (copied !== undefined) {
      defineSafeProp(out, key, copied);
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

function emptyRateItem(): RateItem {
  return {
    id: '',
    item_key: '',
    slug: '',
    name: '',
    brand: '',
    model: '',
    category_id: null,
    default_variant_id: null,
    min_price: 0,
    max_price: 0,
    price_variant_count: 0,
    merchant_count: 0,
    listing_count: 0,
    unknown_variant_listing_count: 0,
    updated_at: null,
  };
}

function normalizeRateItem(raw: unknown): RateItem | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const slug = readNonEmptyString(ownProp(raw, 'slug'));
  if (!id || !slug) return null;
  return {
    id,
    item_key: readStringOrEmpty(ownProp(raw, 'item_key')),
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    brand: readStringOrEmpty(ownProp(raw, 'brand')),
    model: readStringOrEmpty(ownProp(raw, 'model')),
    category_id: readNullableString(ownProp(raw, 'category_id')),
    default_variant_id: readNullableString(ownProp(raw, 'default_variant_id')),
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
  if (!id || !slug || !variantKey) return null;
  return {
    id,
    item_id: readStringOrEmpty(ownProp(raw, 'item_id')),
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
  const normalized: RateItemVariant[] = [];
  for (const entry of denseArrayElements(rawVariants)) {
    const variant = normalizeRateItemVariant(entry);
    if (variant) normalized.push(variant);
  }
  return normalized;
}

function safeReadOwnObjectProp(
  target: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (
    !target ||
    typeof target !== 'object' ||
    safeIsArray(target) ||
    isUnsafeObjectKey(key)
  ) {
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
  if (!isPlainRecord(value) && !safeIsError(value)) {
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

function isNonActionablePostgrestStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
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
  readonly status: number | undefined;
} {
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
      return { ok: false, status: undefined };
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
      return { ok: false, status: undefined };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false, status: undefined };
  }
  return { ok: false, status: undefined };
}

function safeReadErrorMessage(error: Record<string, unknown>): {
  readonly ok: boolean;
  readonly value: unknown;
} {
  const ownMsg = safeReadOwnObjectProp(error, 'message');
  if (!ownMsg.ok) {
    return { ok: false, value: undefined };
  }
  if (ownMsg.present) {
    return { ok: true, value: ownMsg.value };
  }
  if (!safeIsError(error)) {
    return { ok: true, value: undefined };
  }
  try {
    let proto: object | null = Object.getPrototypeOf(error);
    while (proto && proto !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(proto, 'message')) {
        const desc = Object.getOwnPropertyDescriptor(proto, 'message');
        if (!desc) return { ok: true, value: undefined };
        if ('value' in desc) {
          return { ok: true, value: desc.value };
        }
        if (typeof desc.get === 'function') {
          return { ok: true, value: desc.get.call(error) };
        }
        return { ok: true, value: undefined };
      }
      proto = Object.getPrototypeOf(proto);
    }
    return { ok: true, value: undefined };
  } catch {
    return { ok: false, value: undefined };
  }
}

function readPlainListArray(data: unknown, what: string): unknown[] {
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
    Object.getOwnPropertyNames(data);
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
      appendItem(elements, data[indices[i]!]);
    } catch {
      throw new RateDataUnavailableError(what, {
        message: 'Malformed database list response',
      });
    }
  }
  return elements;
}

function readDbResponse(raw: unknown): {
  data: unknown;
  error: unknown;
  status: number | undefined;
  hasError: boolean;
  isServerStatusFailure: boolean;
} {
  if (!isSafePlainRecord(raw)) {
    return {
      data: null,
      error: { message: 'Malformed database response envelope' },
      status: undefined,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  const statusProp = safeReadOwnObjectProp(raw, 'status');
  const errorProp = safeReadOwnObjectProp(raw, 'error');
  const dataProp = safeReadOwnObjectProp(raw, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    return {
      data: null,
      error: { message: 'Unreadable database response envelope' },
      status: undefined,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  if (!dataProp.present && !errorProp.present) {
    return {
      data: null,
      error: { message: 'Empty database response envelope' },
      status: undefined,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  const rawError = errorProp.present ? errorProp.value : null;
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  if (Object.is(rawStatus, 0)) {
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
      status: undefined,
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
    if (!isReadableEnvelopeError(rawError)) {
      errIsServerStatus = true;
    } else {
      const errStatusProp = safeReadOwnObjectProp(rawError, 'status');
      const errCodeProp = safeReadOwnObjectProp(rawError, 'code');
      const errNameProp = safeReadOwnObjectProp(rawError, 'name');
      const errMsgProp = safeReadErrorMessage(rawError);
      if (
        !errStatusProp.ok ||
        !errCodeProp.ok ||
        !errNameProp.ok ||
        !errMsgProp.ok
      ) {
        errIsServerStatus = true;
      } else if (errStatusProp.present) {
        if (
          Object.is(errStatusProp.value, 0) ||
          Object.is(errStatusProp.value, -0)
        ) {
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
  if (status !== undefined && status >= 400) {
    return {
      data: null,
      error: { status, message: `HTTP ${status}` },
      status,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  if (!dataProp.present) {
    return {
      data: null,
      error: { message: 'Malformed database response envelope' },
      status,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  return {
    data: dataProp.value,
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
  if (!isReadableEnvelopeError(error)) {
    return {
      message:
        typeof error === 'string' && error.length > 0
          ? sanitizeText(error)
          : 'unknown error',
    };
  }
  const codeProp = safeReadOwnObjectProp(error, 'code');
  const msgProp = safeReadErrorMessage(error);
  const rawCode = codeProp.ok && codeProp.present ? codeProp.value : undefined;
  const rawMessage = msgProp.ok ? msgProp.value : undefined;
  const safeCode =
    typeof rawCode === 'string' && rawCode.length > 0
      ? sanitizeText(rawCode, MAX_ID_LENGTH)
      : undefined;
  const safeMessage =
    typeof rawMessage === 'string' && rawMessage.length > 0
      ? sanitizeText(rawMessage)
      : 'unknown error';
  return {
    ...(safeCode ? { code: safeCode } : {}),
    message: safeMessage,
  };
}

function firstOwnVariantInput(rawVariant: unknown): unknown {
  if (!safeIsArray(rawVariant)) return rawVariant;
  return readOwnZero(rawVariant);
}

function cleanSlugInput(raw: unknown): string {
  if (typeof raw !== 'string' || hasLoneSurrogate(raw)) return '';
  const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
  return cleaned.length <= MAX_ID_LENGTH ? cleaned : '';
}

/** Optional injected dependencies for testing `item-api` helpers. */
export interface ItemApiDeps {
  readonly client?: ReturnType<typeof getRateClient> | null;
  readonly resolveCatalogSlug?: typeof resolveCatalogSlug;
  readonly getItemVariants?: typeof getItemVariants;
  readonly getItemOffers?: typeof getItemOffers;
  readonly getItemById?: typeof getItemById;
  readonly listItems?: typeof listItems;
  readonly getItemVariantsBatch?: typeof getItemVariantsBatch;
}

function resolveDeps(deps: unknown): {
  readClient: () => ReturnType<typeof getRateClient> | null;
  resolveCatalogSlug: typeof resolveCatalogSlug;
  getItemVariants: typeof getItemVariants;
  getItemOffers: typeof getItemOffers;
  getItemById: typeof getItemById;
  listItems: typeof listItems;
  getItemVariantsBatch: typeof getItemVariantsBatch;
} {
  const record = isPlainRecord(deps) ? deps : null;
  const pickFn = <T extends (...args: never[]) => unknown>(
    key: string,
    fallback: T
  ): T => {
    if (!record) return fallback;
    const candidate = ownProp(record, key);
    return typeof candidate === 'function' ? (candidate as T) : fallback;
  };
  return {
    readClient: () => {
      if (record && hasOwnPropSafe(record, 'client')) {
        const candidate = ownProp(record, 'client');
        return typeof candidate === 'object' &&
          candidate !== null &&
          !safeIsArray(candidate) &&
          hasClientFromMethod(candidate)
          ? (candidate as ReturnType<typeof getRateClient>)
          : null;
      }
      const defaultClient = getRateClient() as unknown;
      return typeof defaultClient === 'object' &&
        defaultClient !== null &&
        !safeIsArray(defaultClient) &&
        hasClientFromMethod(defaultClient)
        ? (defaultClient as ReturnType<typeof getRateClient>)
        : null;
    },
    resolveCatalogSlug: pickFn('resolveCatalogSlug', resolveCatalogSlug),
    getItemVariants: pickFn('getItemVariants', getItemVariants),
    getItemOffers: pickFn('getItemOffers', getItemOffers),
    getItemById: pickFn('getItemById', getItemById),
    listItems: pickFn('listItems', listItems),
    getItemVariantsBatch: pickFn('getItemVariantsBatch', getItemVariantsBatch),
  };
}

/** A catalogue slug read as an Item, with the variant a response is about. */
export interface ApiItemContext {
  item: RateItem;
  variants: RateItemVariant[];
  /** The variant the response's `product` is: `?v=`, the slug's, the default, the first. */
  selected: RateItemVariant;
  /** True when the slug or `?v=` named the size; false for a default pick. */
  sizeChosen: boolean;
  /** The page states a size the Item does not have: no variant may be judged. */
  sizeMismatch?: boolean;
}

/** The public Item object of API v1. */
export interface ApiItem {
  id: string;
  item_key: string;
  slug: string;
  name: string;
  brand: string;
  model: string;
  category_id: string | null;
  min_price: number;
  max_price: number;
  price_variant_count: number;
  merchant_count: number;
  listing_count: number;
  unknown_variant_listing_count: number;
}

/** A public variant of an Item. */
interface ApiItemVariant {
  id: string;
  slug: string;
  name: string;
  variant_key: string;
  variant_name: string | null;
  storage_gb: number | null;
  min_price: number;
  max_price: number;
  merchant_count: number;
}

/** The fields `/products/{slug}` adds under the Item model. */
export interface ApiItemFields {
  item: ApiItem;
  variants: ApiItemVariant[];
  selected_variant: string | null;
  unknown_variant_offers: MerchantOffer[];
}

/** Projects a `RateItem` record into the public API v1 `ApiItem` shape. */
export function toApiItem(item: RateItem): ApiItem {
  if (!isPlainRecord(item)) {
    return {
      id: '',
      item_key: '',
      slug: '',
      name: '',
      brand: '',
      model: '',
      category_id: null,
      min_price: 0,
      max_price: 0,
      price_variant_count: 0,
      merchant_count: 0,
      listing_count: 0,
      unknown_variant_listing_count: 0,
    };
  }
  return {
    id: readStringOrEmpty(ownProp(item, 'id')),
    item_key: readStringOrEmpty(ownProp(item, 'item_key')),
    slug: readStringOrEmpty(ownProp(item, 'slug')),
    name: readStringOrEmpty(ownProp(item, 'name')),
    brand: readStringOrEmpty(ownProp(item, 'brand')),
    model: readStringOrEmpty(ownProp(item, 'model')),
    category_id: readNullableString(ownProp(item, 'category_id')),
    min_price: readNonNegativeNumber(ownProp(item, 'min_price')),
    max_price: readNonNegativeNumber(ownProp(item, 'max_price')),
    price_variant_count: readNonNegativeNumber(
      ownProp(item, 'price_variant_count')
    ),
    merchant_count: readNonNegativeNumber(ownProp(item, 'merchant_count')),
    listing_count: readNonNegativeNumber(ownProp(item, 'listing_count')),
    unknown_variant_listing_count: readNonNegativeNumber(
      ownProp(item, 'unknown_variant_listing_count')
    ),
  };
}

function toApiItemVariant(variant: RateItemVariant): ApiItemVariant {
  if (!isPlainRecord(variant)) {
    return {
      id: '',
      slug: '',
      name: '',
      variant_key: '',
      variant_name: null,
      storage_gb: null,
      min_price: 0,
      max_price: 0,
      merchant_count: 0,
    };
  }
  return {
    id: readStringOrEmpty(ownProp(variant, 'id')),
    slug: readStringOrEmpty(ownProp(variant, 'slug')),
    name: readStringOrEmpty(ownProp(variant, 'name')),
    variant_key: readStringOrEmpty(ownProp(variant, 'variant_key')),
    variant_name: readNullableString(ownProp(variant, 'variant_name')),
    storage_gb: readPositiveFiniteNumber(ownProp(variant, 'storage_gb')),
    min_price: readNonNegativeNumber(ownProp(variant, 'min_price')),
    max_price: readNonNegativeNumber(ownProp(variant, 'max_price')),
    merchant_count: readNonNegativeNumber(ownProp(variant, 'merchant_count')),
  };
}

/** Runs an Item read; null when the Item tables are missing (M1+M2 not applied). */
async function orUnavailable<T>(
  what: string,
  read: () => Promise<T>
): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    if (isItemModelUnavailableError(err)) {
      log.warn('item model on but its tables are missing', {
        what,
        message: readErrorDetails(err).message,
      });
      return null;
    }
    throw err;
  }
}

/**
 * The Item a catalogue slug belongs to, and the variant to answer with: the
 * one `?v=` names, else the old variant slug's own size, else the Item's
 * default variant, else its first. Null while the flag is off, the tables are
 * missing, or the slug is no published Item or variant of one (callers then
 * answer as before).
 */
export async function resolveApiItemContext(
  slug: string,
  rawVariant?: unknown,
  deps?: ItemApiDeps
): Promise<ApiItemContext | null> {
  const cleanSlug = cleanSlugInput(slug);
  if (!cleanSlug || UNSAFE_OBJECT_KEYS.has(cleanSlug.toLowerCase())) {
    return null;
  }
  const resolvedDeps = resolveDeps(deps);
  return orUnavailable('slug', async () => {
    const rawResolution: unknown =
      await resolvedDeps.resolveCatalogSlug(cleanSlug);
    if (!isPlainRecord(rawResolution)) return null;
    const kind = ownProp(rawResolution, 'kind');
    if (kind !== 'item' && kind !== 'variant') return null;

    const item = normalizeRateItem(ownProp(rawResolution, 'item'));
    if (!item) return null;

    const variants = normalizeVariantList(
      await resolvedDeps.getItemVariants(item.id)
    );
    if (variants.length === 0) return null;

    const variantsByKey = new Map<string, RateItemVariant>();
    const variantsById = new Map<string, RateItemVariant>();
    for (const variant of variants) {
      if (!variantsByKey.has(variant.variant_key)) {
        variantsByKey.set(variant.variant_key, variant);
      }
      if (!variantsById.has(variant.id)) {
        variantsById.set(variant.id, variant);
      }
    }

    const requested = sanitizeVariantParam(firstOwnVariantInput(rawVariant));
    const safeRequested =
      requested && !UNSAFE_OBJECT_KEYS.has(requested) ? requested : null;
    const byParam = safeRequested
      ? variantsByKey.get(safeRequested)
      : undefined;

    const retired = ownProp(rawResolution, 'retired') === true;
    const resVariant =
      kind === 'variant' && !retired
        ? normalizeRateItemVariant(ownProp(rawResolution, 'variant'))
        : null;
    const bySlug = resVariant ? variantsById.get(resVariant.id) : undefined;
    const byDefault =
      typeof item.default_variant_id === 'string'
        ? variantsById.get(item.default_variant_id)
        : undefined;

    const selected = byParam ?? bySlug ?? byDefault ?? variants[0];
    if (!selected) return null;
    return {
      item,
      variants,
      selected,
      sizeChosen: Boolean(byParam ?? bySlug),
    };
  });
}

/**
 * The Item fields of `/products/{slug}` for a resolved context, or null when
 * the Item columns turn out to be missing (the route then answers as before).
 */
export async function buildApiItemFields(
  context: ApiItemContext,
  deps?: ItemApiDeps
): Promise<ApiItemFields | null> {
  if (!isPlainRecord(context)) return null;
  const item = normalizeRateItem(ownProp(context, 'item'));
  if (!item) return null;
  const variants = normalizeVariantList(ownProp(context, 'variants'));
  const selected = normalizeRateItemVariant(ownProp(context, 'selected'));
  const resolvedDeps = resolveDeps(deps);
  const offers: unknown = await orUnavailable('offers', () =>
    resolvedDeps.getItemOffers(item.id, [])
  );
  if (!isPlainRecord(offers)) return null;
  const rawUnknownVariant = ownProp(offers, 'unknownVariant');
  const unknownVariantOffers: MerchantOffer[] = [];
  for (const entry of denseArrayElements(rawUnknownVariant)) {
    if (!isPlainRecord(entry)) continue;
    unknownVariantOffers.push(
      copySafeOwnRecord(entry) as unknown as MerchantOffer
    );
  }
  return {
    item: toApiItem(item),
    variants: variants.map(toApiItemVariant),
    selected_variant: selected ? selected.variant_key : null,
    unknown_variant_offers: unknownVariantOffers,
  };
}

/** The Item URL on rate.vn, with the variant preselected when one is known. */
export function itemProductPath(
  categoryPath: string,
  itemSlug: string,
  variantKey?: string | null
): string {
  const cleanCategory = cleanSlugInput(categoryPath).replace(/^\/+|\/+$/g, '');
  const cleanSlug = cleanSlugInput(itemSlug);
  const encodedSlug = cleanSlug ? encodeURIComponent(cleanSlug) : '';
  const base = cleanCategory
    ? encodedSlug
      ? `/${cleanCategory}/${encodedSlug}`
      : `/${cleanCategory}`
    : encodedSlug
      ? `/${encodedSlug}`
      : '/';
  const cleanVariant = cleanSlugInput(variantKey);
  if (!cleanVariant || UNSAFE_OBJECT_KEYS.has(cleanVariant.toLowerCase())) {
    return base;
  }
  return `${base}?v=${encodeURIComponent(cleanVariant)}`;
}

// undefined_table, undefined_column, and PostgREST's schema-cache misses.
const MISSING_SCHEMA_CODES = new Set([
  '42P01',
  '42703',
  'PGRST204',
  'PGRST205',
]);

/**
 * The variant an extension lookup answers with (design doc 4.4, 5.2):
 * - the listing's own variant when the listing has one (`listingVariantId`);
 * - else the one variant of the size the page states, when exactly one has it;
 *   a stated size the Item lacks (or shares between variants) chooses none and
 *   sets `sizeMismatch` when no variant has it;
 * - else the Item's only variant, when it has one;
 * - else none: the default variant is shown with no size chosen.
 */
export function chooseItemVariant(
  context: ApiItemContext,
  page: { storageGb: number | null; listingVariantId: string | null }
): ApiItemContext {
  const ctxRecord = isPlainRecord(context) ? context : null;
  const item =
    (ctxRecord ? normalizeRateItem(ownProp(ctxRecord, 'item')) : null) ??
    emptyRateItem();
  const variants = ctxRecord
    ? normalizeVariantList(ownProp(ctxRecord, 'variants'))
    : [];
  const rawSelected = ctxRecord
    ? normalizeRateItemVariant(ownProp(ctxRecord, 'selected'))
    : null;
  const fallbackSelected: RateItemVariant = rawSelected ??
    (variants.length > 0 ? variants[0] : undefined) ?? {
      id: '',
      item_id: item.id,
      slug: '',
      name: '',
      variant_key: '',
      variant_name: null,
      sort_order: null,
      storage_gb: null,
      min_price: 0,
      max_price: 0,
      merchant_count: 0,
    };

  const base: ApiItemContext = {
    item,
    variants,
    selected: fallbackSelected,
    sizeChosen: false,
    sizeMismatch: false,
  };

  const variantsById = new Map<string, RateItemVariant>();
  const variantsByStorage = new Map<number, RateItemVariant[]>();
  for (const variant of variants) {
    if (!variantsById.has(variant.id)) {
      variantsById.set(variant.id, variant);
    }
    if (
      typeof variant.storage_gb === 'number' &&
      Number.isFinite(variant.storage_gb)
    ) {
      const bucket = variantsByStorage.get(variant.storage_gb);
      if (bucket) {
        bucket.push(variant);
      } else {
        variantsByStorage.set(variant.storage_gb, [variant]);
      }
    }
  }

  const pageRecord = isPlainRecord(page) ? page : null;
  const listingVariantId = pageRecord
    ? readNonEmptyString(ownProp(pageRecord, 'listingVariantId'))
    : null;
  const rawStorageGb = pageRecord ? ownProp(pageRecord, 'storageGb') : null;
  const storageGb =
    typeof rawStorageGb === 'number' &&
    Number.isFinite(rawStorageGb) &&
    rawStorageGb > 0
      ? rawStorageGb
      : null;

  const own = listingVariantId ? variantsById.get(listingVariantId) : undefined;
  if (own) return { ...base, selected: own, sizeChosen: true };
  if (storageGb !== null) {
    const sized = variantsByStorage.get(storageGb) ?? [];
    if (sized.length === 1) {
      return { ...base, selected: sized[0]!, sizeChosen: true };
    }
    return { ...base, sizeMismatch: sized.length === 0 };
  }
  if (variants.length === 1) {
    return { ...base, selected: variants[0]!, sizeChosen: true };
  }
  return base;
}

/**
 * The Item of a marketplace listing with no variant (`cluster_id` NULL,
 * `item_id` set, design doc 4.4), with the Item's default variant and no
 * size chosen yet. `'no_variant'` when the listing's Item is known but has no
 * published variant (or is not published): the lookup must not guess another
 * product then. Null while the flag is off, the columns are missing, or no
 * such listing exists.
 */
export async function resolveListingItemContext(
  platformItemIds: readonly string[],
  platform?: string | null,
  deps?: ItemApiDeps
): Promise<ApiItemContext | 'no_variant' | null> {
  const idRank = new Map<string, number>();
  const cleanIds: string[] = [];
  for (const rawId of denseArrayElements(platformItemIds)) {
    const cleanId = readNonEmptyString(rawId);
    if (!cleanId || idRank.has(cleanId)) continue;
    idRank.set(cleanId, cleanIds.length);
    cleanIds.push(cleanId);
  }
  if (cleanIds.length === 0) return null;

  const resolvedDeps = resolveDeps(deps);
  const client = resolvedDeps.readClient();
  if (!client) return null;

  const cleanPlatform = readNonEmptyString(platform);

  // `item_id` is not in the generated types until #1150 lands.
  type ListingItemQuery = {
    eq: (col: string, val: string) => ListingItemQuery;
    limit: (n: number) => PromiseLike<unknown>;
  };
  let query = (
    client.from('products') as unknown as {
      select: (cols: string) => {
        in: (
          col: string,
          values: readonly string[]
        ) => {
          is: (
            col: string,
            value: null
          ) => {
            not: (col: string, op: string, value: null) => ListingItemQuery;
          };
        };
      };
    }
  )
    .select('item_id, platform, platform_item_id')
    .in('platform_item_id', cleanIds)
    .is('cluster_id', null)
    .not('item_id', 'is', null);
  if (cleanPlatform) {
    query = query.eq('platform', cleanPlatform);
  }
  const { data, error, status, hasError, isServerStatusFailure } =
    readDbResponse(await query.limit(10));
  if (hasError) {
    const details = readErrorDetails(error);
    const normalizedCode = details.code?.trim().toUpperCase();
    if (
      !isServerStatusFailure &&
      !isRateDataUnavailableError(error) &&
      normalizedCode &&
      MISSING_SCHEMA_CODES.has(normalizedCode)
    ) {
      log.warn('item model on but products.item_id is missing', {
        message: details.message,
      });
      return null;
    }
    log.error('listing item lookup failed', {
      ...(status !== undefined ? { status } : {}),
      message: details.message,
    });
    throw new RateDataUnavailableError('products', details);
  }

  const rows = readPlainListArray(data, 'products');

  let bestItemId: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  const fallbackRank = Math.max(999, cleanIds.length);
  for (const entry of rows) {
    if (!isPlainRecord(entry)) continue;
    const rowItemId = readNonEmptyString(ownProp(entry, 'item_id'));
    if (!rowItemId) continue;
    const rowPlatform = readNonEmptyString(ownProp(entry, 'platform'));
    if (cleanPlatform && rowPlatform && rowPlatform !== cleanPlatform) {
      continue;
    }
    const rowPlatformItemId = readNonEmptyString(
      ownProp(entry, 'platform_item_id')
    );
    const rank =
      rowPlatformItemId !== null
        ? (idRank.get(rowPlatformItemId) ?? fallbackRank)
        : fallbackRank;
    if (rank < bestRank) {
      bestRank = rank;
      bestItemId = rowItemId;
    }
  }

  if (!bestItemId) return null;
  const targetItemId = bestItemId;
  return orUnavailable('listing item', async () => {
    const item = normalizeRateItem(
      await resolvedDeps.getItemById(targetItemId)
    );
    if (!item) return 'no_variant' as const;
    const variants = normalizeVariantList(
      await resolvedDeps.getItemVariants(item.id)
    );
    const variantsById = new Map<string, RateItemVariant>();
    for (const variant of variants) {
      if (!variantsById.has(variant.id)) {
        variantsById.set(variant.id, variant);
      }
    }
    const selected =
      (typeof item.default_variant_id === 'string'
        ? variantsById.get(item.default_variant_id)
        : undefined) ?? (variants.length > 0 ? variants[0] : undefined);
    return selected
      ? { item, variants, selected, sizeChosen: false }
      : ('no_variant' as const);
  });
}

/**
 * A matched variant's Item context, its variant chosen by `chooseItemVariant`:
 * `listingVariantId` is the variant the listing itself is on (an exact
 * listing match), null for a catalogue guess.
 */
export async function resolveVariantItemContext(
  variantSlug: string,
  storageGb: number | null,
  listingVariantId: string | null,
  deps?: ItemApiDeps
): Promise<ApiItemContext | null> {
  const context = await resolveApiItemContext(variantSlug, undefined, deps);
  if (!context) return null;
  return chooseItemVariant(context, { storageGb, listingVariantId });
}

/** One row of `/products?group=item`: the Item and its variants. */
export interface ApiItemListRow extends ApiItem {
  variants: ApiItemVariant[];
}

function normalizeListParams(
  rawParams: unknown,
  categoryId: string | null
): ItemListParams {
  const record = isPlainRecord(rawParams) ? rawParams : null;
  const rawLimit = record ? ownProp(record, 'limit') : undefined;
  const rawOffset = record ? ownProp(record, 'offset') : undefined;
  const rawBrands = record ? ownProp(record, 'brands') : undefined;
  const rawSearch = record ? ownProp(record, 'search') : undefined;
  const rawMinPrice = record ? ownProp(record, 'minPrice') : undefined;
  const rawMaxPrice = record ? ownProp(record, 'maxPrice') : undefined;
  const rawSort = record ? ownProp(record, 'sort') : undefined;

  const brands = safeIsArray(rawBrands)
    ? denseArrayElements(rawBrands, 200)
        .filter((b): b is string => typeof b === 'string')
        .map((b) => sanitizeText(b, MAX_ID_LENGTH))
    : undefined;

  const minPrice =
    typeof rawMinPrice === 'number' &&
    Number.isFinite(rawMinPrice) &&
    rawMinPrice >= 0 &&
    rawMinPrice <= Number.MAX_SAFE_INTEGER
      ? rawMinPrice === 0
        ? 0
        : rawMinPrice
      : undefined;

  const maxPrice =
    typeof rawMaxPrice === 'number' &&
    Number.isFinite(rawMaxPrice) &&
    rawMaxPrice >= 0 &&
    rawMaxPrice <= Number.MAX_SAFE_INTEGER
      ? rawMaxPrice === 0
        ? 0
        : rawMaxPrice
      : undefined;

  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 0
      ? Math.min(
          Math.trunc(rawLimit) === 0 ? 0 : Math.trunc(rawLimit),
          MAX_LIST_LIMIT
        )
      : 24;

  const offset =
    typeof rawOffset === 'number' &&
    Number.isFinite(rawOffset) &&
    rawOffset >= 0
      ? Math.min(
          Math.trunc(rawOffset) === 0 ? 0 : Math.trunc(rawOffset),
          Number.MAX_SAFE_INTEGER
        )
      : 0;

  return {
    categoryId,
    brands,
    search:
      typeof rawSearch === 'string'
        ? sanitizeText(rawSearch, MAX_TEXT_LENGTH)
        : undefined,
    minPrice,
    maxPrice,
    sort:
      typeof rawSort === 'string' && !hasLoneSurrogate(rawSort)
        ? (rawSort as ItemListParams['sort'])
        : undefined,
    limit,
    offset,
  };
}

/**
 * `/products?group=item` (DOS/Rate#1158): a page of published Items with their
 * variants. Null while the flag is off or the Item tables are missing, so the
 * route answers the variant list as before.
 */
export async function listApiItems(
  categorySlug: string,
  params: Omit<ItemListParams, 'categoryId'>,
  deps?: ItemApiDeps
): Promise<ApiItemListRow[] | null> {
  const resolvedDeps = resolveDeps(deps);
  return orUnavailable('item list', async () => {
    let categoryId: string | null = null;
    const cleanCategorySlug = cleanSlugInput(categorySlug);
    if (cleanCategorySlug && cleanCategorySlug !== 'all') {
      if (UNSAFE_OBJECT_KEYS.has(cleanCategorySlug.toLowerCase())) {
        await resolvedDeps.listItems(
          normalizeListParams({ limit: 1, offset: 0 }, null)
        );
        return [];
      }
      const client = resolvedDeps.readClient();
      if (!client) return null;
      const { data, error, hasError } = readDbResponse(
        await client
          .from('categories')
          .select('id')
          .eq('slug', cleanCategorySlug)
          .maybeSingle()
      );
      if (hasError) {
        throw new RateDataUnavailableError(
          'categories',
          readErrorDetails(error)
        );
      }
      if (data !== null && !isSafePlainRecord(data)) {
        throw new RateDataUnavailableError('categories', {
          message: 'Malformed category response data',
        });
      }
      let resolvedCatId: string | null = null;
      if (data !== null) {
        const idProp = safeReadOwnObjectProp(data, 'id');
        if (!idProp.ok) {
          throw new RateDataUnavailableError('categories', {
            message: 'Unreadable category response row',
          });
        }
        resolvedCatId = readNonEmptyString(idProp.value);
      }
      if (!resolvedCatId) {
        // An unknown category lists nothing, but only once the Item tables
        // are known to exist: without them the route answers as before.
        await resolvedDeps.listItems(
          normalizeListParams({ limit: 1, offset: 0 }, null)
        );
        return [];
      }
      categoryId = resolvedCatId;
    }

    const rawItems: unknown = await resolvedDeps.listItems(
      normalizeListParams(params, categoryId)
    );
    const items: RateItem[] = [];
    for (const entry of denseArrayElements(rawItems)) {
      const normalized = normalizeRateItem(entry);
      if (normalized) items.push(normalized);
    }
    const rawVariantsMap: unknown = await resolvedDeps.getItemVariantsBatch(
      items.map((i) => i.id)
    );
    const variantsMap = isMapInstance(rawVariantsMap)
      ? rawVariantsMap
      : new Map<string, unknown>();

    return items.map((item) => ({
      ...toApiItem(item),
      variants: normalizeVariantList(variantsMap.get(item.id)).map(
        toApiItemVariant
      ),
    }));
  });
}
