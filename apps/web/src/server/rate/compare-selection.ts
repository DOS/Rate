import 'server-only';
import { cache } from 'react';
import type { MasterProduct } from '@repo/shared-data';
import { compareCategoryParam } from '@/lib/compare-params';
import type { ItemCatalogRow } from '@/lib/item-directory';
import { dedupeCompareTargets, parseCompareToken } from '@/lib/item-compare';
import { createLogger } from '@/lib/logger';
import {
  getItemById,
  getRateClient,
  RateDataUnavailableError,
} from '@/lib/rate-api';
import { isBuildOrUnconfiguredRateEnv } from '@/lib/isr-guards';
import {
  getCachedCompareMasterProducts,
  getCachedMasterProducts,
  getMasterProductCategorySlug,
  isCanonicalCategorySlug,
  sanitizeCachedProductSlug,
} from './index';
import { RATE_CACHE_TAGS, withRateDataCache } from './cache-tags';
import {
  resolveCompareTargets,
  resolveCompareTargetsResult,
} from './item-compare';
import {
  groupCatalogRowsByItem,
  groupCatalogRowsByItemWithStatus,
  whenItemModel,
} from './item-directory';
import { ITEM_VARIANT_SLUG_SUFFIX } from './item-model';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
} from '@/lib/client-guards';

type CompareSearchParams = Record<string, string | string[] | undefined>;

const MAX_COMPARE_COLUMNS = 4;
const MAX_ARRAY_ELEMENTS = 10_000;
const MAX_OBJECT_KEYS = 256;
const MAX_ID_LENGTH = 256;
const MAX_TEXT_LENGTH = 2048;
const MAX_CSV_LENGTH = 4096;
const MAX_HTTP_STATUS_STRING_LENGTH = 16;
const ARRAY_INDEX_REGEX = /^(?:0|[1-9]\d{0,9})$/;
const DB_MASTER_SLUG_RE = /^[a-z0-9._-]+$/;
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

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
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

function cloneWithItemSlug(
  standing: MasterProduct,
  itemSlug: string
): ItemCatalogRow {
  const out: Record<string, unknown> = {};
  const record = standing as unknown as Record<string, unknown>;
  let keys: string[];
  try {
    keys = Object.keys(record);
  } catch {
    keys = [];
  }
  const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key)) continue;
    defineSafeProp(out, key, ownProp(record, key));
  }
  defineSafeProp(out, 'item_slug', itemSlug);
  return out as unknown as ItemCatalogRow;
}

function formatErrorMessage(err: unknown): string {
  if (isErrorInstance(err)) {
    try {
      if (typeof err.message === 'string' && err.message.length > 0) {
        return sanitizeText(err.message);
      }
      if (typeof err.name === 'string' && err.name.length > 0) {
        return sanitizeText(err.name, MAX_ID_LENGTH);
      }
    } catch {
      return 'Error';
    }
    return 'Error';
  }
  if (isPlainRecord(err)) {
    const msg = ownProp(err, 'message');
    if (typeof msg === 'string' && msg.length > 0) return sanitizeText(msg);
    const code = ownProp(err, 'code');
    if (typeof code === 'string' && code.length > 0) {
      return sanitizeText(code, MAX_ID_LENGTH);
    }
    return 'Unknown error';
  }
  if (typeof err === 'string') return sanitizeText(err);
  if (
    typeof err === 'number' ||
    typeof err === 'boolean' ||
    typeof err === 'bigint' ||
    err === null ||
    err === undefined
  ) {
    return String(err);
  }
  return 'Unknown error';
}

function readFirstOwnString(
  value: unknown,
  allowLoneSurrogate = false
): string | undefined {
  const first = safeIsArray(value) ? readOwnZero(value) : value;
  return typeof first === 'string' &&
    first.length > 0 &&
    (allowLoneSurrogate || !hasLoneSurrogate(first))
    ? first
    : undefined;
}

function readParamsMap(params: unknown): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (!isPlainRecord(params)) return out;
  let keys: string[];
  try {
    keys = Object.keys(params);
  } catch {
    return out;
  }
  const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key)) continue;
    out.set(key, ownProp(params, key));
  }
  return out;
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
  | { readonly kind: 'absent'; readonly status: null }
  | { readonly kind: 'transport_zero'; readonly status: 0 }
  | { readonly kind: 'http'; readonly status: number }
  | { readonly kind: 'invalid'; readonly status: null };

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
    return { kind: 'absent', status: null };
  }
  if (typeof raw === 'number') {
    if (Object.is(raw, -0)) {
      return { kind: 'invalid', status: null };
    }
    if (raw === 0) {
      return { kind: 'transport_zero', status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { kind: 'invalid', status: null };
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
      return { kind: 'invalid', status: null };
    }
    if (/^ *0 *$/.test(raw)) {
      return { kind: 'transport_zero', status: 0 };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { kind: 'http', status: Number(raw.trim()) };
    }
    return { kind: 'invalid', status: null };
  }
  return { kind: 'invalid', status: null };
}

function isFailureHttpStatus(status: number | null): status is number {
  return (
    status !== null &&
    (status < 200 || status === 204 || status === 205 || status >= 300)
  );
}

function resolveEnvelopeEffectiveStatus(
  envStatus: number | null,
  errStatus: number | null
): number | null {
  if (envStatus === null) return errStatus;
  if (errStatus === null) return envStatus;
  if (envStatus === 0 || errStatus === 0) return 0;
  if (errStatus >= 500 && envStatus < 500) return errStatus;
  if (isFailureHttpStatus(errStatus) && !isFailureHttpStatus(envStatus)) {
    return errStatus;
  }
  return envStatus;
}

type InspectedEnvelopeError =
  | {
      readonly ok: true;
      readonly message: string | null;
      readonly parsedStatus: ParsedEnvelopeHttpStatus;
    }
  | {
      readonly ok: false;
    };

function inspectEnvelopeError(rawError: unknown): InspectedEnvelopeError {
  if (typeof rawError === 'string') {
    const trimmed = rawError.trim();
    return {
      ok: true,
      message: trimmed.length > 0 ? sanitizeText(trimmed) : null,
      parsedStatus: { kind: 'absent', status: null },
    };
  }
  if (typeof rawError !== 'object' && typeof rawError !== 'function') {
    return {
      ok: true,
      message: null,
      parsedStatus: { kind: 'absent', status: null },
    };
  }
  if (rawError === null) {
    return {
      ok: true,
      message: null,
      parsedStatus: { kind: 'absent', status: null },
    };
  }
  let ownKeys: Array<string | symbol>;
  try {
    Object.getPrototypeOf(rawError);
    ownKeys = Reflect.ownKeys(rawError);
  } catch {
    return { ok: false };
  }
  for (let i = 0; i < ownKeys.length; i += 1) {
    if (ownKeys[i] === '__proto__') {
      return { ok: false };
    }
  }

  let message: string | null = null;
  if (isErrorInstance(rawError)) {
    let rawMessage: unknown;
    try {
      rawMessage = rawError.message;
    } catch {
      return { ok: false };
    }
    if (typeof rawMessage === 'string') {
      const trimmed = rawMessage.trim();
      if (trimmed.length > 0) {
        message = sanitizeText(trimmed);
      }
    }
  } else {
    const messageProp = safeReadOwnEnvelopeProp(
      rawError as Record<string, unknown>,
      'message'
    );
    if (!messageProp.ok) {
      return { ok: false };
    }
    if (messageProp.present && typeof messageProp.value === 'string') {
      const trimmed = messageProp.value.trim();
      if (trimmed.length > 0) {
        message = sanitizeText(trimmed);
      }
    }
  }

  const statusProp = safeReadOwnEnvelopeProp(
    rawError as Record<string, unknown>,
    'status'
  );
  if (!statusProp.ok) {
    return { ok: false };
  }
  const parsedStatus = parseEnvelopeHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (parsedStatus.kind === 'invalid') {
    return { ok: false };
  }
  return { ok: true, message, parsedStatus };
}

const INVALID_DB_RESULT = {
  ok: false,
  data: undefined,
  error: undefined,
  count: undefined,
  status: null,
} as const;

/**
 * Parses a PostgREST envelope while preserving envelope validity (`ok`) and
 * parsed HTTP `status` so callers fail closed on malformed envelopes, throwing
 * getters, empty envelopes, own `__proto__` envelopes, missing `data` when
 * `error` is null, and invalid HTTP status values.
 *
 * @internal Exported for unit tests.
 */
export function readDbResult(raw: unknown): {
  ok: boolean;
  data: unknown;
  error: unknown;
  count: unknown;
  status: number | null;
} {
  if (!isPlainRecord(raw)) {
    return { ...INVALID_DB_RESULT };
  }
  let ownKeys: Array<string | symbol>;
  try {
    ownKeys = Reflect.ownKeys(raw);
  } catch {
    return { ...INVALID_DB_RESULT };
  }
  for (let i = 0; i < ownKeys.length; i += 1) {
    if (ownKeys[i] === '__proto__') {
      return { ...INVALID_DB_RESULT };
    }
  }
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const countProp = safeReadOwnEnvelopeProp(raw, 'count');
  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  if (!dataProp.ok || !errorProp.ok || !countProp.ok || !statusProp.ok) {
    return { ...INVALID_DB_RESULT };
  }
  const hasError =
    errorProp.present &&
    errorProp.value !== null &&
    errorProp.value !== undefined;
  if (!dataProp.present && !hasError) {
    return { ...INVALID_DB_RESULT };
  }
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  const parsedStatus = parseEnvelopeHttpStatus(rawStatus);
  if (parsedStatus.kind === 'invalid') {
    return { ...INVALID_DB_RESULT };
  }
  if (parsedStatus.kind === 'transport_zero' && !hasError) {
    return { ...INVALID_DB_RESULT };
  }
  let errorStatus: number | null = null;
  if (hasError) {
    const inspectedError = inspectEnvelopeError(errorProp.value);
    if (!inspectedError.ok) {
      return { ...INVALID_DB_RESULT };
    }
    errorStatus = inspectedError.parsedStatus.status;
  }
  return {
    ok: true,
    data: dataProp.value,
    error: errorProp.value,
    count: countProp.value,
    status: resolveEnvelopeEffectiveStatus(parsedStatus.status, errorStatus),
  };
}

function assertValidCompareDbListResult(
  what: string,
  raw: unknown
): { data: readonly unknown[]; count: unknown } {
  const { ok, data, error, count, status } = readDbResult(raw);
  if (!ok) {
    throw new RateDataUnavailableError(what, {
      message: 'Malformed database response envelope',
    });
  }
  if (error !== null && error !== undefined) {
    const inspectedError = inspectEnvelopeError(error);
    if (!inspectedError.ok) {
      throw new RateDataUnavailableError(what, {
        message: 'Malformed database response envelope',
      });
    }
    const effectiveStatus = resolveEnvelopeEffectiveStatus(
      status,
      inspectedError.parsedStatus.status
    );
    const causeMessage =
      inspectedError.message ??
      (effectiveStatus === 0
        ? 'PostgREST transport failure (HTTP 0).'
        : effectiveStatus !== null
          ? `PostgREST upstream returned HTTP ${effectiveStatus}.`
          : 'Database query returned an error.');
    throw new RateDataUnavailableError(what, { message: causeMessage });
  }
  if (isFailureHttpStatus(status)) {
    throw new RateDataUnavailableError(what, {
      message:
        status === 0
          ? 'PostgREST transport failure (HTTP 0).'
          : `PostgREST upstream returned HTTP ${status}.`,
    });
  }
  if (!safeIsArray(data)) {
    throw new RateDataUnavailableError(what, {
      message: 'PostgREST response data is not an array.',
    });
  }
  return { data, count };
}

function isSafePlainRowRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    const ownKeys = Reflect.ownKeys(value);
    for (let i = 0; i < ownKeys.length; i += 1) {
      if (ownKeys[i] === '__proto__') return false;
    }
    return true;
  } catch {
    return false;
  }
}

function validateStrictCompareRows(
  what: string,
  rawData: unknown
): readonly Record<string, unknown>[] {
  if (!safeIsArray(rawData)) {
    throw new RateDataUnavailableError(what, {
      message: 'PostgREST response data is not an array.',
    });
  }
  let dataLen: number;
  let ownNames: string[];
  let keys: string[];
  try {
    if (
      Object.getPrototypeOf(rawData) !== Array.prototype ||
      Object.prototype.hasOwnProperty.call(rawData, '__proto__')
    ) {
      throw new RateDataUnavailableError(what, {
        message: 'PostgREST response data is not a plain array.',
      });
    }
    const rawLen: unknown = rawData.length;
    if (
      typeof rawLen !== 'number' ||
      Object.is(rawLen, -0) ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > MAX_ARRAY_ELEMENTS
    ) {
      throw new RateDataUnavailableError(what, {
        message: 'PostgREST response array length is invalid.',
      });
    }
    dataLen = rawLen;
    ownNames = Object.getOwnPropertyNames(rawData);
    keys = Object.keys(rawData);
  } catch (err) {
    if (err instanceof RateDataUnavailableError) throw err;
    throw new RateDataUnavailableError(what, {
      message: 'PostgREST response array is unreadable.',
    });
  }
  if (dataLen === 0) {
    for (let i = 0; i < ownNames.length; i += 1) {
      if (ARRAY_INDEX_REGEX.test(ownNames[i]!)) {
        throw new RateDataUnavailableError(what, {
          message: 'PostgREST response array contains out-of-range indices.',
        });
      }
    }
    return [];
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_REGEX.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= dataLen) {
      throw new RateDataUnavailableError(what, {
        message: 'PostgREST response array contains invalid indices.',
      });
    }
    indices.push(index);
  }
  if (indices.length !== dataLen) {
    throw new RateDataUnavailableError(what, {
      message: 'PostgREST response array contains sparse holes.',
    });
  }
  indices.sort((a, b) => a - b);
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i]!;
    if (idx !== i) {
      throw new RateDataUnavailableError(what, {
        message: 'PostgREST response array contains sparse holes.',
      });
    }
    let item: unknown;
    try {
      item = rawData[idx];
    } catch {
      throw new RateDataUnavailableError(what, {
        message: 'PostgREST response row getter threw.',
      });
    }
    if (!isSafePlainRowRecord(item)) {
      throw new RateDataUnavailableError(what, {
        message: 'PostgREST response contains a non-plain row.',
      });
    }
    rows.push(item);
  }
  return rows;
}

function assertValidExactCount(
  what: string,
  count: unknown,
  rowCount: number
): number {
  if (
    typeof count !== 'number' ||
    Object.is(count, -0) ||
    !Number.isSafeInteger(count) ||
    count < 0
  ) {
    throw new RateDataUnavailableError(what, {
      message: 'PostgREST response exact count is invalid.',
    });
  }
  if (count === 0) {
    if (rowCount !== 0) {
      throw new RateDataUnavailableError(what, {
        message: 'PostgREST response exact count conflicts with returned rows.',
      });
    }
    return 0;
  }
  if (rowCount === 0 || rowCount > count) {
    throw new RateDataUnavailableError(what, {
      message: 'PostgREST response exact count conflicts with returned rows.',
    });
  }
  return count;
}

function isValidDbMasterSlug(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    !HAS_CONTROL_CHAR_RE.test(value) &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    !isUnsafeObjectKey(value) &&
    DB_MASTER_SLUG_RE.test(value) &&
    /[a-z0-9]/.test(value) &&
    !value.startsWith('.') &&
    !value.endsWith('.') &&
    !value.includes('..')
  );
}

function isValidDbModelKey(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_TEXT_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(value) ||
    HAS_LONE_SURROGATE_RE.test(value)
  ) {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed !== value) {
    return false;
  }
  const [brand] = value.split(':', 2);
  return typeof brand === 'string' && brand.trim().length > 0;
}

function readValidatedAliasRow(row: Record<string, unknown>): {
  readonly slug: string;
  readonly modelKey: string;
} {
  const slugProp = safeReadOwnEnvelopeProp(row, 'slug');
  const modelKeyProp = safeReadOwnEnvelopeProp(row, 'model_key');
  if (
    !slugProp.ok ||
    !modelKeyProp.ok ||
    !slugProp.present ||
    !modelKeyProp.present ||
    !isValidDbMasterSlug(slugProp.value) ||
    !isValidDbModelKey(modelKeyProp.value)
  ) {
    throw new RateDataUnavailableError('compare alias', {
      message: 'PostgREST compare alias row is malformed.',
    });
  }
  return {
    slug: slugProp.value,
    modelKey: modelKeyProp.value,
  };
}

function assertValidSiblingRows(
  rows: readonly Record<string, unknown>[]
): void {
  for (let i = 0; i < rows.length; i += 1) {
    const slugProp = safeReadOwnEnvelopeProp(rows[i]!, 'slug');
    if (
      !slugProp.ok ||
      !slugProp.present ||
      !isValidDbMasterSlug(slugProp.value)
    ) {
      throw new RateDataUnavailableError('compare siblings', {
        message: 'PostgREST compare sibling row is malformed.',
      });
    }
  }
}

function filterSafeMasterProducts(value: unknown): MasterProduct[] {
  const out: MasterProduct[] = [];
  for (const entry of denseArrayElements(value)) {
    if (!isPlainRecord(entry)) continue;
    const slug = ownProp(entry, 'slug');
    if (
      typeof slug !== 'string' ||
      !slug ||
      slug.length > MAX_ID_LENGTH ||
      hasLoneSurrogate(slug) ||
      isUnsafeObjectKey(slug)
    ) {
      continue;
    }
    out.push(entry as unknown as MasterProduct);
  }
  return out;
}

function safeProductCategorySlug(product: MasterProduct) {
  const record = product as unknown as Record<string, unknown>;
  const rawMeta = ownProp(record, 'metadata');
  const rawSpecs = ownProp(record, 'specifications');
  const metaCategory = isPlainRecord(rawMeta)
    ? ownProp(rawMeta, 'category_slug')
    : undefined;
  const specCategory = isPlainRecord(rawSpecs)
    ? ownProp(rawSpecs, 'category_slug')
    : undefined;
  const rawName = ownProp(record, 'name');
  const rawModel = ownProp(record, 'model');
  const rawCategoryId = ownProp(record, 'category_id');
  const rawSlug = ownProp(record, 'slug');

  return getMasterProductCategorySlug({
    slug: typeof rawSlug === 'string' ? rawSlug : '',
    name: typeof rawName === 'string' ? rawName : null,
    model: typeof rawModel === 'string' ? rawModel : null,
    category_id: typeof rawCategoryId === 'string' ? rawCategoryId : null,
    metadata:
      typeof metaCategory === 'string' ? { category_slug: metaCategory } : null,
    specifications:
      typeof specCategory === 'string' ? { category_slug: specCategory } : null,
  });
}

export function parseCompareSlugs(value?: string | string[]): string[] {
  const csv = readFirstOwnString(value, true);
  if (!csv) return [];
  const boundedCsv = truncateUtf16Safe(csv, MAX_CSV_LENGTH);
  const uniqueSlugs: string[] = [];
  const seen = new Set<string>();
  for (const part of boundedCsv.split(',')) {
    const slug = part.trim();
    if (!slug || isUnsafeCompareToken(slug) || seen.has(slug)) {
      continue;
    }
    seen.add(slug);
    uniqueSlugs.push(slug);
    if (uniqueSlugs.length >= MAX_COMPARE_COLUMNS) break;
  }
  return uniqueSlugs;
}

function validMasterSlug(slug: string): boolean {
  return (
    typeof slug === 'string' &&
    slug.length > 0 &&
    slug.length <= MAX_ID_LENGTH &&
    !hasLoneSurrogate(slug) &&
    !isUnsafeObjectKey(slug) &&
    sanitizeCachedProductSlug(slug) === slug
  );
}

function regexLiteral(value: string) {
  return value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
}

/** A pin or represented-master hint names an exact catalogue row. */
function legacyTarget(token: string, paramsMap: ReadonlyMap<string, unknown>) {
  if (typeof token !== 'string') return null;
  const { slug, variantKey } = parseCompareToken(token);
  if (
    !slug ||
    isUnsafeObjectKey(slug) ||
    (variantKey && isUnsafeObjectKey(variantKey)) ||
    slug.includes('..') ||
    slug.endsWith('.') ||
    (!variantKey && !validMasterSlug(slug))
  ) {
    return null;
  }
  const hintKey = `variant.${token.toLowerCase()}`;
  const rawHint = readFirstOwnString(paramsMap.get(hintKey));
  const hint = rawHint ? rawHint.toLowerCase() : '';
  const hasHint = validMasterSlug(hint);
  const suffix =
    variantKey && variantKey !== 'standard' && !slug.endsWith(`-${variantKey}`)
      ? `-${variantKey}`
      : '';
  const master = hasHint ? hint : slug + suffix;
  return validMasterSlug(master)
    ? { slug, master, bare: !variantKey && !hasHint }
    : null;
}

// The picker only holds 50 rows. Check the published catalogue for the exact
// slug and every conventional size, including variants outside that window.
/** @internal Exported for unit tests. */
export async function readUniqueCompareMaster(
  alias: string
): Promise<string | null> {
  if (typeof alias !== 'string' || !alias || isUnsafeObjectKey(alias)) {
    return null;
  }
  const db = getRateClient();
  const pattern = `^${regexLiteral(alias)}(${ITEM_VARIANT_SLUG_SUFFIX})?$`;
  const rawAliasResult: unknown = await db
    .from('master_products')
    .select('slug,model_key', { count: 'exact' })
    .eq('status', 'published')
    .regexMatch('slug', pattern)
    .limit(1);
  const { data, count } = assertValidCompareDbListResult(
    'compare alias',
    rawAliasResult
  );
  const aliasRows = validateStrictCompareRows('compare alias', data);
  const exactCount = assertValidExactCount(
    'compare alias',
    count,
    aliasRows.length
  );
  const validatedAliasRows = aliasRows.map(readValidatedAliasRow);
  if (exactCount !== 1) {
    return null;
  }
  const candidate = validatedAliasRows[0]!;
  const candidateSlug = candidate.slug;
  const candidateModelKey = candidate.modelKey;
  if (candidateSlug === alias || !validMasterSlug(candidateSlug)) {
    return null;
  }

  // M1 groups by the first two model_key segments. A missing segment is
  // empty, including on legacy keys with no colons. A retail slug can differ.
  const [brand, model] = candidateModelKey.split(':', 2);
  if (!brand) {
    throw new RateDataUnavailableError('compare alias', {
      message: 'PostgREST compare alias row is malformed.',
    });
  }
  const family = model
    ? `^${regexLiteral(brand + ':' + model)}(:|$)`
    : `^${regexLiteral(brand)}($|:$|::)`;
  const rawSiblingResult: unknown = await db
    .from('master_products')
    .select('slug')
    .eq('status', 'published')
    .regexMatch('model_key', family)
    .neq('slug', candidateSlug)
    .limit(1);
  const { data: siblings } = assertValidCompareDbListResult(
    'compare siblings',
    rawSiblingResult
  );
  const siblingRows = validateStrictCompareRows('compare siblings', siblings);
  assertValidSiblingRows(siblingRows);
  return siblingRows.length === 0 ? candidateSlug : null;
}

const getUniqueCompareMaster = cache(
  withRateDataCache(readUniqueCompareMaster, ['rate-compare-bare-alias'], {
    revalidate: 1800,
    tags: [RATE_CACHE_TAGS.PRODUCTS],
  })
);
const log = createLogger('server.item-compare');

const getPublishedCompareItem = cache((id: string) =>
  whenItemModel('compare pin owner', () => getItemById(id))
);

async function readItemComparison(
  targets: readonly { variantSlug: string; itemId: string | null }[]
) {
  const safeTargets: { variantSlug: string; itemId: string | null }[] = [];
  for (const entry of denseArrayElements(targets)) {
    if (!isPlainRecord(entry)) continue;
    const variantSlug = ownProp(entry, 'variantSlug');
    const itemId = ownProp(entry, 'itemId');
    if (typeof variantSlug !== 'string' || !variantSlug) continue;
    safeTargets.push({
      variantSlug,
      itemId:
        typeof itemId === 'string' && itemId && !isUnsafeObjectKey(itemId)
          ? itemId
          : null,
    });
  }
  // Compare cache keys are limited to 120 characters. A truncated slug
  // could name a different published master.
  const selection = dedupeCompareTargets(safeTargets)
    .map((target) => target.variantSlug)
    .filter((slug) => validMasterSlug(slug.toLowerCase()));
  const products = filterSafeMasterProducts(
    await getCachedCompareMasterProducts(selection.join(','))
  );
  const publishedOwners = new Set(
    safeTargets
      .map((target) => target.itemId)
      .filter((id): id is string => id !== null)
  );
  const seenOwners = new Set<string>();
  const duplicateSlugs = new Set<string>();
  for (const product of products) {
    // An old alias and a current Item slug can name two of its masters.
    // Check publication only for a repeated owner; draft Items stay unlinked.
    const productRecord = product as unknown as Record<string, unknown>;
    const rawProductSlug = ownProp(productRecord, 'slug');
    const productSlug =
      typeof rawProductSlug === 'string' ? rawProductSlug : '';
    const owner = ownProp(productRecord, 'item_id');
    if (
      !productSlug ||
      typeof owner !== 'string' ||
      !owner ||
      hasLoneSurrogate(owner) ||
      isUnsafeObjectKey(owner)
    ) {
      continue;
    }
    if (
      seenOwners.has(owner) &&
      (publishedOwners.has(owner) ||
        isPlainRecord(await getPublishedCompareItem(owner)))
    ) {
      duplicateSlugs.add(productSlug);
    }
    seenOwners.add(owner);
  }
  return {
    products: products.filter((product) => {
      const rawSlug = ownProp(
        product as unknown as Record<string, unknown>,
        'slug'
      );
      const productSlug = typeof rawSlug === 'string' ? rawSlug : '';
      return !duplicateSlugs.has(productSlug);
    }),
    resolvedSelection: selection.filter(
      (slug) => !duplicateSlugs.has(slug.toLowerCase())
    ),
  };
}

async function readRequestedComparison(
  tokens: readonly string[],
  params: CompareSearchParams,
  strict: boolean
) {
  const safeTokens = denseArrayElements(tokens).filter(
    (token): token is string =>
      typeof token === 'string' &&
      token.trim().length > 0 &&
      !isUnsafeCompareToken(token)
  );
  if (!safeTokens.length) return { products: [], resolvedSelection: undefined };
  const paramsMap = readParamsMap(params);
  let rawItemTargets: unknown;
  if (strict && typeof resolveCompareTargetsResult === 'function') {
    const targetResult = await resolveCompareTargetsResult(
      safeTokens,
      (pin) => legacyTarget(pin, paramsMap)?.master
    );
    if (targetResult.degraded) {
      throw new RateDataUnavailableError('compare targets', {
        message: 'item target resolution degraded during compare lookup',
      });
    }
    rawItemTargets = targetResult.targets;
  } else {
    rawItemTargets = await resolveCompareTargets(
      safeTokens,
      (pin) => legacyTarget(pin, paramsMap)?.master
    );
  }
  if (safeIsArray(rawItemTargets)) {
    return readItemComparison(
      rawItemTargets as { variantSlug: string; itemId: string | null }[]
    );
  }
  if (rawItemTargets !== null && rawItemTargets !== undefined) {
    return { products: [], resolvedSelection: [] };
  }

  const seen = new Set<string>();
  const targets: Array<{ slug: string; master: string; bare: boolean }> = [];
  for (const token of safeTokens) {
    const target = legacyTarget(token, paramsMap);
    if (!target || seen.has(target.slug)) continue;
    seen.add(target.slug);
    targets.push(target);
  }
  const direct = targets.map((target) => target.master).join(',');
  const exact = filterSafeMasterProducts(
    await getCachedCompareMasterProducts(direct)
  );
  const found = new Set(
    exact
      .map((row) => ownProp(row as unknown as Record<string, unknown>, 'slug'))
      .filter((slug): slug is string => typeof slug === 'string')
  );
  const resolvedByMaster = new Map<string, string>();
  const slugs = await Promise.all(
    targets.map(async ({ master, bare }) => {
      if (!bare || found.has(master)) return master;
      const cached = resolvedByMaster.get(master);
      if (cached !== undefined) return cached;
      try {
        const recovered = await getUniqueCompareMaster(master);
        const resolved =
          typeof recovered === 'string' && validMasterSlug(recovered)
            ? recovered
            : master;
        resolvedByMaster.set(master, resolved);
        return resolved;
      } catch (err) {
        log.warn('compare alias lookup failed', {
          slug: master,
          message: formatErrorMessage(err),
        });
        if (strict) {
          throw err instanceof RateDataUnavailableError
            ? err
            : new RateDataUnavailableError('compare alias', {
                message: formatErrorMessage(err),
              });
        }
        return master;
      }
    })
  );
  // A recovered first column sets the category. Reapply the category lock to
  // the complete selection instead of appending recovered rows to the matrix.
  const selection = slugs.join(',');
  const products =
    selection === direct
      ? exact
      : filterSafeMasterProducts(
          await getCachedCompareMasterProducts(selection)
        );
  return { products, resolvedSelection: null };
}

/** Read full comparison rows in URL order, without relying on the visitor's tray. */
export async function getRequestedComparison(
  tokens: readonly string[],
  params: CompareSearchParams
) {
  return readRequestedComparison(tokens, params, false);
}

/**
 * Strict companion to `getRequestedComparison` that fails closed with
 * `RateDataUnavailableError` on degraded Item target resolution or alias
 * lookup failures so edge-cached `/api/compare-selection` never caches a
 * transient outage as a confirmed empty comparison (DOS/Rate#7080).
 */
export async function getRequestedComparisonStrict(
  tokens: readonly string[],
  params: CompareSearchParams
) {
  return readRequestedComparison(tokens, params, true);
}

async function groupCatalogCandidates(
  rawRows: MasterProduct[],
  shouldGroup: boolean,
  strictItemGrouping: boolean
): Promise<ItemCatalogRow[]> {
  // RATE_ITEM_MODEL on: collapse multiple storage variants of one Item in the
  // picker and tokenless defaults while keeping each standing variant's own
  // row fields for the 10-group matrix (#1820).
  let rawGrouped: unknown;
  if (!shouldGroup) {
    rawGrouped = rawRows;
  } else if (
    strictItemGrouping &&
    typeof groupCatalogRowsByItemWithStatus === 'function'
  ) {
    const groupedResult = await groupCatalogRowsByItemWithStatus(rawRows);
    if (groupedResult.degraded && !isBuildOrUnconfiguredRateEnv()) {
      throw new RateDataUnavailableError('compare item catalog grouping', {
        message: 'item link lookup degraded during ISR revalidation',
      });
    }
    rawGrouped = groupedResult.rows;
  } else {
    rawGrouped = await groupCatalogRowsByItem(rawRows);
  }
  const groupedCandidates: ItemCatalogRow[] =
    rawGrouped === rawRows
      ? rawRows
      : denseArrayElements(rawGrouped).filter((row): row is ItemCatalogRow => {
          if (!isPlainRecord(row)) return false;
          const slug = ownProp(row, 'slug');
          return (
            typeof slug === 'string' &&
            slug.length > 0 &&
            !isUnsafeObjectKey(slug)
          );
        });
  if (groupedCandidates === rawRows) {
    return rawRows;
  }
  const variantById = new Map<string, MasterProduct>();
  for (const row of rawRows) {
    const rowId = ownProp(row as unknown as Record<string, unknown>, 'id');
    if (typeof rowId === 'string' && rowId && !isUnsafeObjectKey(rowId)) {
      variantById.set(rowId, row);
    }
  }
  return groupedCandidates.map((row) => {
    const rowRecord = row as unknown as Record<string, unknown>;
    const rawId = ownProp(rowRecord, 'id');
    const standing =
      typeof rawId === 'string' && rawId && !isUnsafeObjectKey(rawId)
        ? variantById.get(rawId)
        : undefined;
    if (!standing) return row;
    const rawItemSlug = ownProp(rowRecord, 'item_slug');
    return typeof rawItemSlug === 'string' &&
      rawItemSlug &&
      rawItemSlug.length <= MAX_ID_LENGTH &&
      !hasLoneSurrogate(rawItemSlug) &&
      !isUnsafeObjectKey(rawItemSlug)
      ? cloneWithItemSlug(standing, rawItemSlug)
      : standing;
  });
}

function mergeCatalogRowsBySlugAndItem<T extends ItemCatalogRow>(
  existing: readonly T[],
  incoming: readonly T[],
  dedupeByItem: boolean
): T[] {
  const seenSlugs = new Set<string>();
  const seenItemSlugs = new Set<string>();
  for (const row of existing) {
    const rec = row as unknown as Record<string, unknown>;
    const slug = ownProp(rec, 'slug');
    if (typeof slug === 'string' && slug) {
      seenSlugs.add(slug);
    }
    if (dedupeByItem) {
      const itemSlug = ownProp(rec, 'item_slug');
      if (typeof itemSlug === 'string' && itemSlug) {
        seenItemSlugs.add(itemSlug);
      }
    }
  }
  const merged = [...existing];
  for (const row of incoming) {
    const rec = row as unknown as Record<string, unknown>;
    const slug = ownProp(rec, 'slug');
    if (typeof slug !== 'string' || !slug || seenSlugs.has(slug)) {
      continue;
    }
    if (dedupeByItem) {
      const itemSlug = ownProp(rec, 'item_slug');
      if (
        typeof itemSlug === 'string' &&
        itemSlug &&
        seenItemSlugs.has(itemSlug)
      ) {
        continue;
      }
      if (typeof itemSlug === 'string' && itemSlug) {
        seenItemSlugs.add(itemSlug);
      }
    }
    seenSlugs.add(slug);
    merged.push(row);
  }
  return merged;
}

async function readComparePageSelection(
  params: CompareSearchParams,
  strictItemGrouping: boolean
) {
  const paramsMap = readParamsMap(params);
  const tokens = parseCompareSlugs(
    paramsMap.get('slugs') as string | string[] | undefined
  );
  const [fetchedCatalogCandidates, { products, resolvedSelection }] =
    await Promise.all([
      getCachedMasterProducts({ categorySlug: 'all', limit: 50 }),
      getRequestedComparison(tokens, params),
    ]);
  let allRawCatalogCandidates = filterSafeMasterProducts(
    fetchedCatalogCandidates
  );
  let catalogCandidates = await groupCatalogCandidates(
    allRawCatalogCandidates,
    resolvedSelection !== null,
    strictItemGrouping
  );
  const categoryParam = compareCategoryParam({
    category: readFirstOwnString(paramsMap.get('category')),
    cat: readFirstOwnString(paramsMap.get('cat')),
  });
  const hasExplicitCategory = isCanonicalCategorySlug(categoryParam);
  const defaultCategory = hasExplicitCategory ? categoryParam : 'smartphones';
  const firstProduct = products.length > 0 ? products[0] : undefined;
  const hasExplicitSlugs = tokens.length > 0;
  const rawEmptyParam = readFirstOwnString(paramsMap.get('empty'));
  const hasExplicitEmpty =
    !hasExplicitSlugs &&
    (rawEmptyParam === '1' || rawEmptyParam?.toLowerCase() === 'true');
  let activeCategory = firstProduct
    ? safeProductCategorySlug(firstProduct)
    : defaultCategory;
  let initialProducts: ItemCatalogRow[];
  if (hasExplicitSlugs) {
    initialProducts = products;
  } else if (hasExplicitEmpty) {
    initialProducts = [];
  } else {
    let categoryDefaults = catalogCandidates
      .filter((product) => safeProductCategorySlug(product) === activeCategory)
      .slice(0, 3);
    // When the global top-50 catalog contains fewer than 3 rows for
    // activeCategory (for example, bare /compare defaulting to smartphones when
    // monitors fill the top-50 window), fetch the target category explicitly
    // before falling back to catalogCandidates[0].
    if (
      categoryDefaults.length < 3 &&
      isCanonicalCategorySlug(activeCategory)
    ) {
      const fetchedActiveCategory = await getCachedMasterProducts({
        categorySlug: activeCategory,
        limit: 50,
      });
      const rawActiveCategory = filterSafeMasterProducts(fetchedActiveCategory);
      if (rawActiveCategory.length > 0) {
        allRawCatalogCandidates = mergeCatalogRowsBySlugAndItem(
          allRawCatalogCandidates,
          rawActiveCategory,
          false
        );
        const activeCategoryCandidates = await groupCatalogCandidates(
          rawActiveCategory,
          resolvedSelection !== null,
          strictItemGrouping
        );
        catalogCandidates = mergeCatalogRowsBySlugAndItem(
          catalogCandidates,
          activeCategoryCandidates,
          true
        );
        categoryDefaults = catalogCandidates
          .filter(
            (product) => safeProductCategorySlug(product) === activeCategory
          )
          .slice(0, 3);
      }
    }
    if (
      categoryDefaults.length === 0 &&
      !hasExplicitCategory &&
      catalogCandidates.length > 0
    ) {
      const fallbackCategory = safeProductCategorySlug(catalogCandidates[0]!);
      activeCategory = fallbackCategory;
      initialProducts = catalogCandidates
        .filter(
          (product) => safeProductCategorySlug(product) === fallbackCategory
        )
        .slice(0, 3);
    } else {
      initialProducts = categoryDefaults;
    }
  }
  return {
    catalogCandidates,
    rawCandidateSlugs: allRawCatalogCandidates
      .map((row) => ownProp(row as unknown as Record<string, unknown>, 'slug'))
      .filter((slug): slug is string => typeof slug === 'string'),
    activeCategory,
    initialProducts,
    hasExplicitCategory,
    hasExplicitSlugs,
    hasExplicitEmpty,
    resolvedSelection,
  };
}

/** Initial columns and picker candidates for a visit to the compare page. */
export async function getComparePageSelection(params: CompareSearchParams) {
  return readComparePageSelection(params, false);
}

/**
 * Strict ISR companion to `getComparePageSelection` that fails closed with
 * `RateDataUnavailableError` when item grouping degrades at runtime so cached
 * `/compare` never persists ungrouped variant duplicates during an outage
 * (DOS/Rate#7080).
 */
export async function getComparePageSelectionStrict(
  params: CompareSearchParams
) {
  return readComparePageSelection(params, true);
}
