import { cache } from 'react';
import { unstable_cache } from 'next/cache';
import type {
  ChainBranchSortOption,
  ChainBranchSummary,
  ChainBranchesPayload,
  ChainSectorFacet,
  LocationDistrictFacet,
  LocationProvinceFacet,
  PlaceLocationFacetsPayload,
} from '@repo/shared-data/rules';
import {
  isItemRelationsMissingSchemaError,
  sanitizeRelationCategorySlug,
  sanitizeRelationSlug,
  sanitizeRelationUuid,
} from './item-relations';
import { createLogger } from './logger';
import {
  sanitizePlaceAdminCode,
  sanitizePlacePriceTier,
  sanitizePlacePriceUnit,
  sanitizePlaceText,
} from './place-details';
import {
  getRateClient,
  RateDataUnavailableError,
  resolveExpertScoreOriginsBatch,
} from './rate-api';
import { readExpertScoreOrigin } from './expert-citations';
import { isImageUrl } from './rate-domain-shell';
import {
  CHAIN_BRANCH_SORT_OPTIONS,
  DEFAULT_CHAIN_BRANCH_PAGE_SIZE,
  sanitizeChainBranchSort,
} from './chain-branches-url';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  setOwnProperty,
} from './client-guards';

export { CHAIN_BRANCH_SORT_OPTIONS, sanitizeChainBranchSort };

const log = createLogger('lib.chain-branches');

export const DEFAULT_CHAIN_BRANCHES_LIMIT = DEFAULT_CHAIN_BRANCH_PAGE_SIZE;
export const MAX_CHAIN_BRANCHES_LIMIT = 100;

export const EMPTY_CHAIN_BRANCHES_PAYLOAD: ChainBranchesPayload = Object.freeze(
  {
    total: 0,
    filtered_total: 0,
    limit: DEFAULT_CHAIN_BRANCHES_LIMIT,
    offset: 0,
    provinces: [],
    districts: [],
    branches: [],
  }
);

export const EMPTY_PLACE_LOCATION_FACETS: PlaceLocationFacetsPayload =
  Object.freeze({
    provinces: [],
    districts: [],
  });

const BRANCH_COUNT_CHUNK_SIZE = 20;
const BRANCH_SOURCE_CHUNK_SIZE = 100;
const BRANCH_REL_PAGE_SIZE = 1000;
const BRANCH_REL_MAX_PAGES = 20;
const MAX_ARRAY_SCAN = 5_000;
const MAX_TEXT_INPUT_LEN = 4_096;
const MAX_ERROR_MESSAGE_LEN = 512;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HTTP_STATUS_STRING_RE = /^ *[1-5]\d{2} *$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const CONTROL_CHAR_REPLACE_RE = /\p{Cc}+/gu;
// Unpaired UTF-16 surrogate halves (stateless regex for .test(), /g strictly for .replace()).
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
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

function readOwnArrayItems(raw: unknown, maxItems = MAX_ARRAY_SCAN): unknown[] {
  const out: unknown[] = [];
  if (!safeIsArray(raw)) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(out, raw[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function safeErrorMessage(err: unknown): string {
  try {
    if (err instanceof Error && typeof err.message === 'string') {
      return truncateUtf16Safe(
        err.message.replace(LONE_SURROGATE_RE, ''),
        MAX_ERROR_MESSAGE_LEN
      );
    }
    const raw = typeof err === 'string' ? err : String(err);
    return truncateUtf16Safe(
      raw.replace(LONE_SURROGATE_RE, ''),
      MAX_ERROR_MESSAGE_LEN
    );
  } catch {
    return '';
  }
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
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

function safeReadOwnEnvelopeProp(
  record: Record<string, unknown>,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (UNSAFE_KEYS.has(key)) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(record, key);
    return {
      ok: true,
      present,
      value: present ? record[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function safeReadErrorProp(
  error: unknown,
  key: 'status' | 'code' | 'message'
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (isPlainRecord(error)) {
    return safeReadOwnEnvelopeProp(error, key);
  }
  if (!safeIsError(error)) {
    return { ok: true, present: false, value: undefined };
  }
  try {
    let cur: object | null = error;
    let depth = 0;
    while (
      cur &&
      cur !== Error.prototype &&
      cur !== Object.prototype &&
      depth < 16
    ) {
      if (Object.hasOwn(cur, key)) {
        return {
          ok: true,
          present: true,
          value: (error as unknown as Record<string, unknown>)[key],
        };
      }
      cur = Object.getPrototypeOf(cur);
      depth += 1;
    }
    return { ok: true, present: false, value: undefined };
  } catch {
    return { ok: false };
  }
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
      CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false, status: undefined };
    }
    if (HTTP_STATUS_STRING_RE.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false, status: undefined };
  }
  return { ok: false, status: undefined };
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

function isHealthyPostgrestSuccessStatus(status: number | undefined): boolean {
  return (
    status === undefined ||
    (status >= 200 && status < 300 && status !== 204 && status !== 205)
  );
}

function readDbResponse(
  raw: unknown,
  errorSubject: string,
  options?: { readonly allowNullData?: boolean }
): {
  data: unknown;
  error: unknown;
  status: number | undefined;
  hasError: boolean;
} {
  if (!isSafePlainRecord(raw)) {
    log.error('malformed database response envelope', {
      subject: errorSubject,
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: 'Malformed database response envelope',
    });
  }
  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    log.error('unreadable database response envelope', {
      subject: errorSubject,
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: 'Unreadable database response envelope',
    });
  }
  if (!dataProp.present && !errorProp.present) {
    log.error('empty database response envelope', {
      subject: errorSubject,
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: 'Empty database response envelope',
    });
  }

  const rawError = errorProp.present ? errorProp.value : null;
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  const hasExplicitError = rawError !== null && rawError !== undefined;

  if (
    (Object.is(rawStatus, 0) || Object.is(rawStatus, -0)) &&
    hasExplicitError
  ) {
    const { code, message } = readErrorDetails(rawError);
    log.error('database transport error response', {
      subject: errorSubject,
      code,
      status: 0,
      message,
    });
    throw new RateDataUnavailableError(
      errorSubject,
      message !== undefined && message.length > 0
        ? { message }
        : { message: 'Invalid database response HTTP status' }
    );
  }

  const parsedStatus = parseEnvelopeHttpStatus(rawStatus);
  if (!parsedStatus.ok) {
    log.error('invalid database response HTTP status', {
      subject: errorSubject,
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: 'Invalid database response HTTP status',
    });
  }

  const status = parsedStatus.status;
  if (isNonActionablePostgrestStatus(status)) {
    const { code, message } = hasExplicitError
      ? readErrorDetails(rawError)
      : { code: undefined, message: undefined };
    log.error('database upstream non-actionable HTTP response', {
      subject: errorSubject,
      code,
      status,
      message,
    });
    throw new RateDataUnavailableError(errorSubject, {
      message:
        message !== undefined && message.length > 0
          ? message
          : `HTTP ${status}`,
    });
  }

  if (hasExplicitError) {
    if (isPlainRecord(rawError) && !isSafePlainRecord(rawError)) {
      log.error('unsafe database error payload', {
        subject: errorSubject,
        ...(status !== undefined ? { status } : {}),
      });
      throw new RateDataUnavailableError(errorSubject, {
        message: 'Malformed database error payload',
      });
    }

    const errorStatusProp = safeReadErrorProp(rawError, 'status');
    const errorCodeProp = safeReadErrorProp(rawError, 'code');
    const errorMessageProp = safeReadErrorProp(rawError, 'message');
    if (!errorStatusProp.ok || !errorCodeProp.ok || !errorMessageProp.ok) {
      const { code, message } = readErrorDetails(rawError);
      log.error('unreadable database error payload', {
        subject: errorSubject,
        code,
        ...(status !== undefined ? { status } : {}),
        message,
      });
      throw new RateDataUnavailableError(
        errorSubject,
        message !== undefined && message.length > 0
          ? { message }
          : { message: 'Unreadable database error payload' }
      );
    }

    if (errorStatusProp.present) {
      const parsedErrorStatus = parseEnvelopeHttpStatus(errorStatusProp.value);
      if (
        !parsedErrorStatus.ok ||
        isNonActionablePostgrestStatus(parsedErrorStatus.status)
      ) {
        const { code, message } = readErrorDetails(rawError);
        const failStatus = parsedErrorStatus.status;
        log.error(
          'database error carries non-actionable or invalid HTTP status',
          {
            subject: errorSubject,
            code,
            ...(failStatus !== undefined ? { status: failStatus } : {}),
            message,
          }
        );
        throw new RateDataUnavailableError(errorSubject, {
          message:
            message !== undefined && message.length > 0
              ? message
              : failStatus !== undefined
                ? `HTTP ${failStatus}`
                : 'Invalid database error HTTP status',
        });
      }
    }

    if (
      errorCodeProp.present &&
      typeof errorCodeProp.value === 'string' &&
      (CONTROL_CHAR_RE.test(errorCodeProp.value) ||
        HAS_LONE_SURROGATE_RE.test(errorCodeProp.value))
    ) {
      const { message } = readErrorDetails(rawError);
      log.error('invalid database error code', {
        subject: errorSubject,
        ...(status !== undefined ? { status } : {}),
        message,
      });
      throw new RateDataUnavailableError(
        errorSubject,
        message !== undefined && message.length > 0
          ? { message }
          : { message: 'Invalid database error code' }
      );
    }

    return {
      data: dataProp.present ? dataProp.value : undefined,
      error: rawError,
      status,
      hasError: true,
    };
  }

  // Reject error-less non-2xx statuses (1xx, 204, 205, 3xx, 4xx, 5xx) so
  // gateway redirects, resets, and error pages never poison the Data Cache.
  if (!isHealthyPostgrestSuccessStatus(status)) {
    log.error('database upstream error-less non-2xx response', {
      subject: errorSubject,
      status,
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: `HTTP ${status}`,
    });
  }

  if (!dataProp.present) {
    log.error('malformed database response envelope', {
      subject: errorSubject,
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: 'Malformed database response envelope',
    });
  }

  const rawData = dataProp.value;
  // postgrest-js leaves data=null on an empty-body HTTP 200; reject null/undefined
  // payloads unless the caller explicitly allows nullable .maybeSingle() rows.
  if (rawData === undefined || (rawData === null && !options?.allowNullData)) {
    log.error('empty database response payload', {
      subject: errorSubject,
      ...(status !== undefined ? { status } : {}),
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: 'Empty database response payload',
    });
  }

  return {
    data: rawData,
    error: null,
    status,
    hasError: false,
  };
}

function isOptionalChainRelationPermissionDenied(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!isSafePlainRecord(error)) return false;

  const parsedResponseStatus = parseEnvelopeHttpStatus(responseStatus);
  if (
    !parsedResponseStatus.ok ||
    isNonActionablePostgrestStatus(parsedResponseStatus.status)
  ) {
    return false;
  }

  const errorStatusProp = safeReadOwnEnvelopeProp(error, 'status');
  if (!errorStatusProp.ok) return false;
  if (errorStatusProp.present) {
    const parsedErrorStatus = parseEnvelopeHttpStatus(errorStatusProp.value);
    if (
      !parsedErrorStatus.ok ||
      isNonActionablePostgrestStatus(parsedErrorStatus.status)
    ) {
      return false;
    }
  }

  const codeProp = safeReadOwnEnvelopeProp(error, 'code');
  if (!codeProp.ok || !codeProp.present || typeof codeProp.value !== 'string') {
    return false;
  }
  if (
    CONTROL_CHAR_RE.test(codeProp.value) ||
    HAS_LONE_SURROGATE_RE.test(codeProp.value)
  ) {
    return false;
  }
  return codeProp.value.trim().toUpperCase() === '42501';
}

function readErrorDetails(error: unknown): {
  code: unknown;
  message: string | undefined;
} {
  if (isPlainRecord(error)) {
    const rawMessage = ownProp(error, 'message');
    return {
      code: ownProp(error, 'code'),
      message:
        typeof rawMessage === 'string'
          ? truncateUtf16Safe(
              rawMessage.replace(LONE_SURROGATE_RE, ''),
              MAX_ERROR_MESSAGE_LEN
            )
          : undefined,
    };
  }
  if (typeof error === 'string') {
    const clean = truncateUtf16Safe(
      error.replace(LONE_SURROGATE_RE, ''),
      MAX_ERROR_MESSAGE_LEN
    );
    return {
      code: undefined,
      message: clean.length > 0 ? clean : undefined,
    };
  }
  if (safeIsError(error)) {
    const codeProp = safeReadErrorProp(error, 'code');
    const code = codeProp.ok && codeProp.present ? codeProp.value : undefined;
    const msg = safeErrorMessage(error);
    return {
      code,
      message: msg.length > 0 ? msg : undefined,
    };
  }
  return { code: undefined, message: undefined };
}

function cleanPlaceText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const bounded = truncateUtf16Safe(
    raw.replace(LONE_SURROGATE_RE, ''),
    MAX_TEXT_INPUT_LEN
  );
  const cleaned = sanitizePlaceText(bounded, maxLen);
  if (!cleaned) return null;
  const safe = truncateUtf16Safe(
    cleaned.replace(LONE_SURROGATE_RE, ''),
    maxLen
  ).trim();
  return safe || null;
}

function cleanAdminCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  const code = sanitizePlaceAdminCode(raw);
  return code && !UNSAFE_KEYS.has(code) ? code : null;
}

function cleanPriceTier(raw: unknown) {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  return sanitizePlacePriceTier(raw);
}

function cleanPriceUnit(raw: unknown) {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  return sanitizePlacePriceUnit(raw);
}

function cleanThumbnailUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed && isImageUrl(trimmed) ? trimmed : null;
}

function emptyNullProtoRecord(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
}

export interface ChainBranchesQuery {
  select: (columns: string) => ChainBranchesQuery;
  eq: (column: string, value: unknown) => ChainBranchesQuery;
  in: (column: string, values: readonly unknown[]) => ChainBranchesQuery;
  order: (column: string, opts?: { ascending?: boolean }) => ChainBranchesQuery;
  range: (from: number, to: number) => ChainBranchesQuery;
  maybeSingle: () => PromiseLike<{
    data: unknown;
    error: { message: string; code?: string; status?: number } | null;
    status?: number | null;
  }>;
  then: PromiseLike<{
    data: unknown[] | null;
    error: { message: string; code?: string; status?: number } | null;
    status?: number | null;
  }>['then'];
}

export interface ChainBranchesClient {
  rpc: (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{
    data: unknown;
    error: { message: string; code?: string; status?: number } | null;
    status?: number | null;
  }>;
  from: (table: string) => ChainBranchesQuery;
}

function resolveClientMethod<T extends (...args: never[]) => unknown>(
  target: object,
  methodName: 'rpc' | 'from'
): T | null {
  try {
    let cur: object | null = target;
    let depth = 0;
    while (cur && cur !== Object.prototype && depth < 16) {
      if (Object.hasOwn(cur, methodName)) {
        const fn = (cur as Record<string, unknown>)[methodName];
        return typeof fn === 'function' ? (fn as T) : null;
      }
      cur = Object.getPrototypeOf(cur);
      depth += 1;
    }
  } catch {
    return null;
  }
  return null;
}

function wrapChainBranchesClient(
  candidate: unknown
): ChainBranchesClient | null {
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    safeIsArray(candidate)
  ) {
    return null;
  }
  const rpc = resolveClientMethod<ChainBranchesClient['rpc']>(candidate, 'rpc');
  const from = resolveClientMethod<ChainBranchesClient['from']>(
    candidate,
    'from'
  );
  if (!rpc && !from) {
    return null;
  }
  return {
    rpc: rpc
      ? (...args) => rpc.apply(candidate, args)
      : () => {
          throw new Error('ChainBranchesClient.rpc is not a function');
        },
    from: from
      ? (...args) => from.apply(candidate, args)
      : () => {
          throw new Error('ChainBranchesClient.from is not a function');
        },
  };
}

function resolveClient(deps?: {
  readonly client?: ChainBranchesClient;
}): ChainBranchesClient {
  if (isPlainRecord(deps)) {
    const wrapped = wrapChainBranchesClient(ownProp(deps, 'client'));
    if (wrapped) {
      return wrapped;
    }
  }
  return getRateClient() as unknown as ChainBranchesClient;
}

function parseNullableNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : null;
  }
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return null;
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed.length > 32 ||
      CONTROL_CHAR_RE.test(trimmed) ||
      /^[+-]?0[xbo]/i.test(trimmed)
    ) {
      return null;
    }
    const n = Number(trimmed);
    return Number.isFinite(n) ? normalizeZero(n) : null;
  }
  return null;
}

function parseNonNegativeInt(raw: unknown, fallback = 0): number {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= 0
      ? normalizeZero(Math.min(Number.MAX_SAFE_INTEGER, Math.floor(fallback)))
      : 0;
  const n = parseNullableNumber(raw);
  if (n === null || n < 0) return safeFallback;
  return normalizeZero(Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n)));
}

function parseNormalizedFiveStarRating(raw: unknown): number | null {
  const n = parseNullableNumber(raw);
  if (n === null || n <= 0 || n > 100) return null;
  const scaled = n > 10 ? n / 20 : n > 5 ? n / 2 : n;
  return scaled > 0 && scaled <= 5
    ? normalizeZero(Number(scaled.toFixed(3)))
    : null;
}

function parseNormalizedExpertRating(raw: unknown): number | null {
  const n = parseNullableNumber(raw);
  if (n === null || n <= 0 || n > 100) return null;
  const scaled = n > 10 ? n / 10 : n;
  return scaled > 0 && scaled <= 10
    ? normalizeZero(Number(scaled.toFixed(2)))
    : null;
}

function parsePositiveNumber(raw: unknown): number | null {
  const n = parseNullableNumber(raw);
  if (n === null || n <= 0 || n > Number.MAX_SAFE_INTEGER) return null;
  return normalizeZero(n);
}

function clampBranchLimit(raw: unknown): number {
  const n = parseNonNegativeInt(raw, DEFAULT_CHAIN_BRANCHES_LIMIT);
  if (n <= 0) return DEFAULT_CHAIN_BRANCHES_LIMIT;
  return Math.min(MAX_CHAIN_BRANCHES_LIMIT, n);
}

function normalizeProvinceFacets(raw: unknown): LocationProvinceFacet[] {
  const entries = readOwnArrayItems(raw);
  const out: LocationProvinceFacet[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!isPlainRecord(entry)) continue;
    const code = cleanAdminCode(ownProp(entry, 'code'));
    if (!code || seen.has(code)) continue;
    seen.add(code);
    appendItem(out, {
      code,
      count: parseNonNegativeInt(ownProp(entry, 'count'), 0),
    });
  }
  return out;
}

function normalizeDistrictFacets(raw: unknown): LocationDistrictFacet[] {
  const entries = readOwnArrayItems(raw);
  const out: LocationDistrictFacet[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!isPlainRecord(entry)) continue;
    const code = cleanAdminCode(ownProp(entry, 'code'));
    const provinceCode = cleanAdminCode(ownProp(entry, 'province_code'));
    if (!code || !provinceCode) continue;
    const key = `${provinceCode}:${code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    appendItem(out, {
      code,
      province_code: provinceCode,
      count: parseNonNegativeInt(ownProp(entry, 'count'), 0),
    });
  }
  return out;
}

function normalizeBranchSummary(raw: unknown): ChainBranchSummary | null {
  if (!isPlainRecord(raw)) return null;
  const itemId = sanitizeRelationUuid(ownProp(raw, 'item_id'));
  const slug = sanitizeRelationSlug(ownProp(raw, 'slug'));
  const name = cleanPlaceText(ownProp(raw, 'name'), 200);
  if (!itemId || !slug || !name) return null;
  const expertRating = parseNormalizedExpertRating(
    ownProp(raw, 'expert_rating')
  );
  const expertScoreOrigin =
    expertRating !== null ? readExpertScoreOrigin(raw) : null;
  return {
    item_id: itemId,
    slug,
    name,
    category_slug:
      sanitizeRelationCategorySlug(ownProp(raw, 'category_slug')) || null,
    thumbnail_url: cleanThumbnailUrl(ownProp(raw, 'thumbnail_url')),
    rating_score: parseNormalizedFiveStarRating(ownProp(raw, 'rating_score')),
    user_rating_weighted: parseNormalizedFiveStarRating(
      ownProp(raw, 'user_rating_weighted')
    ),
    authentic_review_count: parseNonNegativeInt(
      ownProp(raw, 'authentic_review_count'),
      0
    ),
    expert_rating: expertRating,
    ...(expertScoreOrigin ? { expert_score_origin: expertScoreOrigin } : {}),
    expert_source_count: parseNonNegativeInt(
      ownProp(raw, 'expert_source_count'),
      0
    ),
    address: cleanPlaceText(ownProp(raw, 'address'), 300),
    province_code: cleanAdminCode(ownProp(raw, 'province_code')),
    district_code: cleanAdminCode(ownProp(raw, 'district_code')),
    price_min: parsePositiveNumber(ownProp(raw, 'price_min')),
    price_max: parsePositiveNumber(ownProp(raw, 'price_max')),
    price_tier: cleanPriceTier(ownProp(raw, 'price_tier')),
    price_unit: cleanPriceUnit(ownProp(raw, 'price_unit')),
    opening_hours: cleanPlaceText(ownProp(raw, 'opening_hours'), 200),
    phone: cleanPlaceText(ownProp(raw, 'phone'), 40),
    star_rating: parseNormalizedFiveStarRating(ownProp(raw, 'star_rating')),
  };
}

export function normalizeChainBranchesPayload(
  raw: unknown
): ChainBranchesPayload {
  if (!isPlainRecord(raw)) {
    return EMPTY_CHAIN_BRANCHES_PAYLOAD;
  }
  const rawBranches = readOwnArrayItems(ownProp(raw, 'branches'));
  const branches: ChainBranchSummary[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rawBranches.length; i += 1) {
    const branch = normalizeBranchSummary(rawBranches[i]);
    if (!branch || seenIds.has(branch.item_id)) continue;
    seenIds.add(branch.item_id);
    appendItem(branches, branch);
  }
  return {
    total: Math.max(
      branches.length,
      parseNonNegativeInt(ownProp(raw, 'total'), 0)
    ),
    filtered_total: Math.max(
      branches.length,
      parseNonNegativeInt(ownProp(raw, 'filtered_total'), 0)
    ),
    limit: clampBranchLimit(ownProp(raw, 'limit')),
    offset: parseNonNegativeInt(ownProp(raw, 'offset'), 0),
    provinces: normalizeProvinceFacets(ownProp(raw, 'provinces')),
    districts: normalizeDistrictFacets(ownProp(raw, 'districts')),
    branches,
  };
}

export function normalizePlaceLocationFacetsPayload(
  raw: unknown
): PlaceLocationFacetsPayload {
  if (!isPlainRecord(raw)) {
    return EMPTY_PLACE_LOCATION_FACETS;
  }
  return {
    provinces: normalizeProvinceFacets(ownProp(raw, 'provinces')),
    districts: normalizeDistrictFacets(ownProp(raw, 'districts')),
  };
}

export function normalizeChainSectorFacets(raw: unknown): ChainSectorFacet[] {
  const entries = readOwnArrayItems(raw);
  const out: ChainSectorFacet[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!isPlainRecord(entry)) continue;
    const sectorSlug = sanitizeRelationCategorySlug(
      ownProp(entry, 'sector_slug')
    );
    if (!sectorSlug || seen.has(sectorSlug)) continue;
    const chainCount = parseNonNegativeInt(ownProp(entry, 'chain_count'), 0);
    if (chainCount <= 0) continue;
    seen.add(sectorSlug);
    appendItem(out, {
      sector_slug: sectorSlug,
      sector_name:
        cleanPlaceText(ownProp(entry, 'sector_name'), 120) || sectorSlug,
      chain_count: chainCount,
      branch_count: parseNonNegativeInt(ownProp(entry, 'branch_count'), 0),
    });
  }
  return out;
}

function normalizeUuidList(raw: unknown): string[] {
  const items = readOwnArrayItems(raw);
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const id = sanitizeRelationUuid(items[i]);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    appendItem(out, id);
  }
  return out.sort();
}

/**
 * Intersects optional item-ID allowlists (e.g. `rel_part_of_chain` + location).
 * Returns `undefined` when no filter array is active, or `[]` if any active
 * filter produces no match.
 */
export function intersectItemIdFilters(
  ...filters: Array<readonly string[] | undefined>
): string[] | undefined {
  let intersection: Set<string> | undefined;
  for (let i = 0; i < filters.length; i += 1) {
    const list = filters[i];
    if (list === undefined) continue;
    if (!safeIsArray(list)) return [];
    const ownItems = readOwnArrayItems(list);
    const normalized = new Set<string>();
    for (let j = 0; j < ownItems.length; j += 1) {
      const id = sanitizeRelationUuid(ownItems[j]);
      if (id) normalized.add(id);
    }
    if (normalized.size === 0) return [];
    if (intersection === undefined) {
      intersection = normalized;
    } else {
      const next = new Set<string>();
      for (const id of intersection) {
        if (normalized.has(id)) next.add(id);
      }
      intersection = next;
      if (intersection.size === 0) return [];
    }
  }
  return intersection ? Array.from(intersection).sort() : undefined;
}

export interface GetChainBranchesOptions {
  readonly provinceCode?: string | null;
  readonly districtCode?: string | null;
  readonly sort?: ChainBranchSortOption | string | null;
  readonly limit?: number;
  readonly offset?: number;
}

/**
 * Uncached reader for `rate.get_chain_branches(...)`.
 * Always clears `districtCode` when `provinceCode` is absent to avoid
 * cross-province district slug collisions and match Phase 2A SQL contract.
 */
export async function getChainBranches(
  chainItemId: string,
  options?: GetChainBranchesOptions,
  deps?: { readonly client?: ChainBranchesClient }
): Promise<ChainBranchesPayload> {
  const cleanItemId = sanitizeRelationUuid(chainItemId);
  if (!cleanItemId) return EMPTY_CHAIN_BRANCHES_PAYLOAD;

  const safeOptions = isPlainRecord(options) ? options : null;
  const provinceCode = cleanAdminCode(ownProp(safeOptions, 'provinceCode'));
  const districtCode = provinceCode
    ? cleanAdminCode(ownProp(safeOptions, 'districtCode'))
    : null;
  const sort = sanitizeChainBranchSort(ownProp(safeOptions, 'sort'));
  const limit = clampBranchLimit(ownProp(safeOptions, 'limit'));
  const offset = parseNonNegativeInt(ownProp(safeOptions, 'offset'), 0);

  const { data, error, status, hasError } = readDbResponse(
    await resolveClient(deps).rpc('get_chain_branches', {
      p_chain_item_id: cleanItemId,
      ...(provinceCode ? { p_province_code: provinceCode } : {}),
      ...(districtCode ? { p_district_code: districtCode } : {}),
      p_sort: sort,
      p_limit: limit,
      p_offset: offset,
    }),
    'chain branches'
  );

  if (hasError) {
    if (isItemRelationsMissingSchemaError(error, status)) {
      return EMPTY_CHAIN_BRANCHES_PAYLOAD;
    }
    if (isOptionalChainRelationPermissionDenied(error, status)) {
      log.warn('get_chain_branches RPC permission denied (42501)', {
        chainItemId: cleanItemId,
      });
      return EMPTY_CHAIN_BRANCHES_PAYLOAD;
    }
    const { code, message } = readErrorDetails(error);
    log.error('get_chain_branches RPC failed', {
      chainItemId: cleanItemId,
      code,
      ...(status !== undefined ? { status } : {}),
      message,
    });
    throw new RateDataUnavailableError(
      'chain branches',
      message !== undefined ? { message } : null
    );
  }

  const normalized = normalizeChainBranchesPayload(data);
  const hasInjectedClient =
    isPlainRecord(deps) && ownProp(deps, 'client') !== undefined;
  if (hasInjectedClient || normalized.branches.length === 0) {
    return normalized;
  }

  const scoredBranchIds = normalized.branches
    .filter(
      (b) =>
        b.expert_rating !== null &&
        b.expert_rating > 0 &&
        !b.expert_score_origin
    )
    .map((b) => b.item_id);
  if (scoredBranchIds.length === 0) {
    return normalized;
  }

  const { byItemId } = await resolveExpertScoreOriginsBatch({
    itemIds: scoredBranchIds,
  });
  if (byItemId.size === 0) {
    return normalized;
  }

  return {
    ...normalized,
    branches: normalized.branches.map((branch) => {
      if (branch.expert_rating === null || branch.expert_score_origin) {
        return branch;
      }
      const origin = byItemId.get(branch.item_id);
      return origin ? { ...branch, expert_score_origin: origin } : branch;
    }),
  };
}

export async function getPlaceLocationFacets(
  categorySlug: string,
  provinceCode?: string | null,
  deps?: { readonly client?: ChainBranchesClient }
): Promise<PlaceLocationFacetsPayload> {
  const cleanCategory = sanitizeRelationCategorySlug(categorySlug);
  if (!cleanCategory) return EMPTY_PLACE_LOCATION_FACETS;
  const cleanProvince = cleanAdminCode(provinceCode);

  const { data, error, status, hasError } = readDbResponse(
    await resolveClient(deps).rpc('get_place_location_facets', {
      p_category_slug: cleanCategory,
      ...(cleanProvince ? { p_province_code: cleanProvince } : {}),
    }),
    'place location facets'
  );

  if (hasError) {
    if (isItemRelationsMissingSchemaError(error, status)) {
      return EMPTY_PLACE_LOCATION_FACETS;
    }
    if (isOptionalChainRelationPermissionDenied(error, status)) {
      log.warn('get_place_location_facets RPC permission denied (42501)', {
        categorySlug: cleanCategory,
      });
      return EMPTY_PLACE_LOCATION_FACETS;
    }
    const { code, message } = readErrorDetails(error);
    log.error('get_place_location_facets RPC failed', {
      categorySlug: cleanCategory,
      code,
      ...(status !== undefined ? { status } : {}),
      message,
    });
    throw new RateDataUnavailableError(
      'place location facets',
      message !== undefined ? { message } : null
    );
  }

  return normalizePlaceLocationFacetsPayload(data);
}

export async function getPlaceItemIdsByLocation(
  categorySlug: string,
  provinceCode: string,
  districtCode?: string | null,
  deps?: { readonly client?: ChainBranchesClient }
): Promise<string[]> {
  const cleanCategory = sanitizeRelationCategorySlug(categorySlug);
  const cleanProvince = cleanAdminCode(provinceCode);
  if (!cleanCategory || !cleanProvince) return [];
  const cleanDistrict = cleanAdminCode(districtCode);

  const { data, error, status, hasError } = readDbResponse(
    await resolveClient(deps).rpc('get_place_item_ids_by_location', {
      p_category_slug: cleanCategory,
      p_province_code: cleanProvince,
      ...(cleanDistrict ? { p_district_code: cleanDistrict } : {}),
    }),
    'place location filter'
  );

  if (hasError) {
    if (isItemRelationsMissingSchemaError(error, status)) {
      return [];
    }
    if (isOptionalChainRelationPermissionDenied(error, status)) {
      log.warn('get_place_item_ids_by_location RPC permission denied (42501)', {
        categorySlug: cleanCategory,
        provinceCode: cleanProvince,
      });
      return [];
    }
    const { code, message } = readErrorDetails(error);
    log.error('get_place_item_ids_by_location RPC failed', {
      categorySlug: cleanCategory,
      provinceCode: cleanProvince,
      code,
      ...(status !== undefined ? { status } : {}),
      message,
    });
    throw new RateDataUnavailableError(
      'place location filter',
      message !== undefined ? { message } : null
    );
  }

  return normalizeUuidList(data);
}

export async function getChainSectorFacets(deps?: {
  readonly client?: ChainBranchesClient;
}): Promise<ChainSectorFacet[]> {
  const { data, error, status, hasError } = readDbResponse(
    await resolveClient(deps).rpc('get_chain_sector_facets', {}),
    'chain sector facets'
  );

  if (hasError) {
    if (isItemRelationsMissingSchemaError(error, status)) {
      return [];
    }
    if (isOptionalChainRelationPermissionDenied(error, status)) {
      log.warn('get_chain_sector_facets RPC permission denied (42501)');
      return [];
    }
    const { code, message } = readErrorDetails(error);
    log.error('get_chain_sector_facets RPC failed', {
      code,
      ...(status !== undefined ? { status } : {}),
      message,
    });
    throw new RateDataUnavailableError(
      'chain sector facets',
      message !== undefined ? { message } : null
    );
  }

  return normalizeChainSectorFacets(data);
}

export async function getChainItemIdsBySector(
  sectorSlug: string,
  deps?: { readonly client?: ChainBranchesClient }
): Promise<string[]> {
  const cleanSector = sanitizeRelationCategorySlug(sectorSlug);
  if (!cleanSector) return [];

  const { data, error, status, hasError } = readDbResponse(
    await resolveClient(deps).rpc('get_chain_item_ids_by_sector', {
      p_sector_slug: cleanSector,
    }),
    'chain sector filter'
  );

  if (hasError) {
    if (isItemRelationsMissingSchemaError(error, status)) {
      return [];
    }
    if (isOptionalChainRelationPermissionDenied(error, status)) {
      log.warn('get_chain_item_ids_by_sector RPC permission denied (42501)', {
        sectorSlug: cleanSector,
      });
      return [];
    }
    const { code, message } = readErrorDetails(error);
    log.error('get_chain_item_ids_by_sector RPC failed', {
      sectorSlug: cleanSector,
      code,
      ...(status !== undefined ? { status } : {}),
      message,
    });
    throw new RateDataUnavailableError(
      'chain sector filter',
      message !== undefined ? { message } : null
    );
  }

  return normalizeUuidList(data);
}

type ChainBranchParentCategorySlug = 'chains' | 'banks';

const CHAIN_BRANCH_PARENT_CATEGORY_SLUGS: readonly ChainBranchParentCategorySlug[] =
  ['chains', 'banks'];

export interface PublishedChainItemRecord {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly categorySlug?: ChainBranchParentCategorySlug;
  readonly updated_at?: string;
}

async function resolveChainsCategoryId(
  db: ChainBranchesClient,
  context: string
): Promise<string | null> {
  const { data, error, status, hasError } = readDbResponse(
    await db.from('categories').select('id').eq('slug', 'chains').maybeSingle(),
    context,
    { allowNullData: true }
  );

  if (hasError) {
    if (isItemRelationsMissingSchemaError(error, status)) {
      return null;
    }
    const { code, message } = readErrorDetails(error);
    log.error('chains category lookup failed', {
      context,
      code,
      ...(status !== undefined ? { status } : {}),
      message,
    });
    throw new RateDataUnavailableError(
      context,
      message !== undefined ? { message } : null
    );
  }

  return isPlainRecord(data)
    ? sanitizeRelationUuid(ownProp(data, 'id')) || null
    : null;
}

async function resolveChainParentCategories(
  db: ChainBranchesClient,
  context: string
): Promise<Map<string, ChainBranchParentCategorySlug>> {
  const { data, error, status, hasError } = readDbResponse(
    await db
      .from('categories')
      .select('id, slug')
      .in('slug', CHAIN_BRANCH_PARENT_CATEGORY_SLUGS),
    context
  );

  if (hasError) {
    if (isItemRelationsMissingSchemaError(error, status)) {
      return new Map();
    }
    const { code, message } = readErrorDetails(error);
    log.error('chains/banks category lookup failed', {
      context,
      code,
      ...(status !== undefined ? { status } : {}),
      message,
    });
    throw new RateDataUnavailableError(
      context,
      message !== undefined ? { message } : null
    );
  }

  const byId = new Map<string, ChainBranchParentCategorySlug>();
  const rows = readOwnArrayItems(data);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!isPlainRecord(row)) continue;
    const id = sanitizeRelationUuid(ownProp(row, 'id'));
    const rawSlug = ownProp(row, 'slug');
    const slug =
      typeof rawSlug === 'string' && !HAS_LONE_SURROGATE_RE.test(rawSlug)
        ? rawSlug.replace(CONTROL_CHAR_REPLACE_RE, '').trim().toLowerCase()
        : '';
    if (id && (slug === 'chains' || slug === 'banks')) {
      byId.set(id, slug);
    }
  }
  return byId;
}

/**
 * Resolves a published Item belonging to canonical category `chains` or `banks`
 * for `GET /api/v1/rate/chains/[slug]/branches` and MCP `get_chain_branches`.
 */
export async function resolvePublishedChainItemBySlug(
  slug: string,
  deps?: { readonly client?: ChainBranchesClient }
): Promise<PublishedChainItemRecord | null> {
  const cleanSlug = sanitizeRelationSlug(slug);
  if (!cleanSlug) return null;

  const db = resolveClient(deps);
  const [rawItemRes, categorySlugById] = await Promise.all([
    db
      .from('items')
      .select('id, slug, name, category_id, updated_at')
      .eq('slug', cleanSlug)
      .eq('status', 'published')
      .maybeSingle(),
    resolveChainParentCategories(db, 'chains/banks category lookup'),
  ]);
  const itemRes = readDbResponse(rawItemRes, 'chain item lookup', {
    allowNullData: true,
  });

  if (itemRes.hasError) {
    if (isItemRelationsMissingSchemaError(itemRes.error, itemRes.status)) {
      return null;
    }
    const { code, message } = readErrorDetails(itemRes.error);
    log.error('chain item lookup failed', {
      slug: cleanSlug,
      code,
      ...(itemRes.status !== undefined ? { status: itemRes.status } : {}),
      message,
    });
    throw new RateDataUnavailableError(
      'chain item lookup',
      message !== undefined ? { message } : null
    );
  }

  if (!isPlainRecord(itemRes.data) || categorySlugById.size === 0) return null;
  const itemRow = itemRes.data;

  const itemId = sanitizeRelationUuid(ownProp(itemRow, 'id'));
  const resolvedSlug = sanitizeRelationSlug(ownProp(itemRow, 'slug'));
  const itemCategoryId = sanitizeRelationUuid(ownProp(itemRow, 'category_id'));
  const name = cleanPlaceText(ownProp(itemRow, 'name'), 200);
  const categorySlug = itemCategoryId
    ? categorySlugById.get(itemCategoryId)
    : undefined;

  if (!itemId || !resolvedSlug || !itemCategoryId || !categorySlug) {
    return null;
  }

  const rawUpdatedAt = ownProp(itemRow, 'updated_at');
  const updatedAt =
    typeof rawUpdatedAt === 'string' && rawUpdatedAt.trim().length > 0
      ? rawUpdatedAt.trim()
      : undefined;

  return {
    id: itemId,
    slug: resolvedSlug,
    name: name || resolvedSlug,
    categorySlug,
    ...(updatedAt ? { updated_at: updatedAt } : {}),
  };
}

/**
 * Computes deduplicated published `part_of_chain` branch counts keyed by
 * chain Item slug for `/chains` directory cards.
 */
export async function getChainBranchCountsBatch(
  chainSlugs: readonly string[],
  deps?: { readonly client?: ChainBranchesClient }
): Promise<Record<string, number>> {
  const rawSlugs = readOwnArrayItems(chainSlugs);
  const seenSlugs = new Set<string>();
  const cleanSlugs: string[] = [];
  for (let i = 0; i < rawSlugs.length && cleanSlugs.length < 250; i += 1) {
    const slug = sanitizeRelationSlug(rawSlugs[i]);
    if (!slug || UNSAFE_KEYS.has(slug) || seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    appendItem(cleanSlugs, slug);
  }
  if (cleanSlugs.length === 0) return emptyNullProtoRecord();

  const db = resolveClient(deps);
  const chainsCategoryId = await resolveChainsCategoryId(
    db,
    'chain branch counts'
  );
  if (!chainsCategoryId) return emptyNullProtoRecord();

  const itemIdToSlug = new Map<string, string>();

  for (let i = 0; i < cleanSlugs.length; i += BRANCH_COUNT_CHUNK_SIZE) {
    const chunk = cleanSlugs.slice(i, i + BRANCH_COUNT_CHUNK_SIZE);
    const { data, error, status, hasError } = readDbResponse(
      await db
        .from('items')
        .select('id, slug')
        .eq('status', 'published')
        .eq('category_id', chainsCategoryId)
        .in('slug', chunk),
      'chain branch counts'
    );

    if (hasError) {
      if (isItemRelationsMissingSchemaError(error, status)) {
        return emptyNullProtoRecord();
      }
      const { code, message } = readErrorDetails(error);
      log.error('chain branch count items lookup failed', {
        code,
        ...(status !== undefined ? { status } : {}),
        message,
      });
      throw new RateDataUnavailableError(
        'chain branch counts',
        message !== undefined ? { message } : null
      );
    }

    const itemRows = readOwnArrayItems(data);
    for (let j = 0; j < itemRows.length; j += 1) {
      const row = itemRows[j];
      if (!isPlainRecord(row)) continue;
      const id = sanitizeRelationUuid(ownProp(row, 'id'));
      const slug = sanitizeRelationSlug(ownProp(row, 'slug'));
      if (id && slug && !UNSAFE_KEYS.has(slug)) {
        itemIdToSlug.set(id, slug);
      }
    }
  }

  const itemIds = Array.from(itemIdToSlug.keys());
  if (itemIds.length === 0) return emptyNullProtoRecord();

  const branchesByTarget = new Map<string, Set<string>>();
  const allSourceIds = new Set<string>();
  for (let i = 0; i < itemIds.length; i += BRANCH_COUNT_CHUNK_SIZE) {
    const chunk = itemIds.slice(i, i + BRANCH_COUNT_CHUNK_SIZE);
    let pageCompleted = false;
    for (let page = 0; page < BRANCH_REL_MAX_PAGES; page += 1) {
      const from = page * BRANCH_REL_PAGE_SIZE;
      const to = from + BRANCH_REL_PAGE_SIZE - 1;
      const { data, error, status, hasError } = readDbResponse(
        await db
          .from('item_relations')
          .select('target_item_id, source_item_id')
          .eq('relation_type', 'part_of_chain')
          .eq('status', 'published')
          .in('target_item_id', chunk)
          .order('target_item_id', { ascending: true })
          .order('source_item_id', { ascending: true })
          .range(from, to),
        'chain branch counts'
      );

      if (hasError) {
        if (isItemRelationsMissingSchemaError(error, status)) {
          return emptyNullProtoRecord();
        }
        if (isOptionalChainRelationPermissionDenied(error, status)) {
          log.warn('chain branch count relations permission denied (42501)');
          return emptyNullProtoRecord();
        }
        const { code, message } = readErrorDetails(error);
        log.error('chain branch count relations lookup failed', {
          code,
          ...(status !== undefined ? { status } : {}),
          message,
        });
        throw new RateDataUnavailableError(
          'chain branch counts',
          message !== undefined ? { message } : null
        );
      }

      const rows = readOwnArrayItems(data);
      for (let j = 0; j < rows.length; j += 1) {
        const row = rows[j];
        if (!isPlainRecord(row)) continue;
        const targetId = sanitizeRelationUuid(ownProp(row, 'target_item_id'));
        const sourceId = sanitizeRelationUuid(ownProp(row, 'source_item_id'));
        if (!targetId || !sourceId || !itemIdToSlug.has(targetId)) continue;
        let set = branchesByTarget.get(targetId);
        if (!set) {
          set = new Set<string>();
          branchesByTarget.set(targetId, set);
        }
        set.add(sourceId);
        allSourceIds.add(sourceId);
      }

      if (rows.length < BRANCH_REL_PAGE_SIZE) {
        pageCompleted = true;
        break;
      }
    }

    if (!pageCompleted) {
      log.error('chain branch count relations exceeded page bound', {
        chunkSize: chunk.length,
        maxPages: BRANCH_REL_MAX_PAGES,
        pageSize: BRANCH_REL_PAGE_SIZE,
      });
      throw new RateDataUnavailableError('chain branch counts', {
        message: `Chain branch relations pagination exceeded ${BRANCH_REL_MAX_PAGES} pages`,
      });
    }
  }

  if (allSourceIds.size === 0) return emptyNullProtoRecord();

  const publishedSourceIds = new Set<string>();
  const candidateSources = Array.from(allSourceIds);
  for (let i = 0; i < candidateSources.length; i += BRANCH_SOURCE_CHUNK_SIZE) {
    const sourceChunk = candidateSources.slice(i, i + BRANCH_SOURCE_CHUNK_SIZE);
    const { data, error, status, hasError } = readDbResponse(
      await db
        .from('items')
        .select('id')
        .eq('status', 'published')
        .in('id', sourceChunk),
      'chain branch counts'
    );

    if (hasError) {
      if (isItemRelationsMissingSchemaError(error, status)) {
        return emptyNullProtoRecord();
      }
      const { code, message } = readErrorDetails(error);
      log.error('chain branch source status verification failed', {
        code,
        ...(status !== undefined ? { status } : {}),
        message,
      });
      throw new RateDataUnavailableError(
        'chain branch counts',
        message !== undefined ? { message } : null
      );
    }

    const sourceRows = readOwnArrayItems(data);
    for (let j = 0; j < sourceRows.length; j += 1) {
      const row = sourceRows[j];
      if (!isPlainRecord(row)) continue;
      const sourceId = sanitizeRelationUuid(ownProp(row, 'id'));
      if (sourceId) {
        publishedSourceIds.add(sourceId);
      }
    }
  }

  const counts = emptyNullProtoRecord();
  for (const [targetId, slug] of itemIdToSlug.entries()) {
    if (UNSAFE_KEYS.has(slug)) continue;
    const candidates = branchesByTarget.get(targetId);
    if (!candidates) continue;
    let count = 0;
    for (const sourceId of candidates) {
      if (publishedSourceIds.has(sourceId)) {
        count += 1;
      }
    }
    if (count > 0) {
      setOwnProperty(counts, slug, count);
    }
  }
  return counts;
}

function withSafeChainCache<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
  keyParts: readonly string[],
  tags: readonly string[]
): (...args: TArgs) => Promise<TResult> {
  const cachedFn = unstable_cache(fn, [...keyParts], {
    revalidate: 1800,
    tags: [...tags],
  });
  return async (...args: TArgs): Promise<TResult> => {
    try {
      return await cachedFn(...args);
    } catch (err) {
      const msg = safeErrorMessage(err);
      if (
        msg.includes('incrementalCache') ||
        msg.includes('Invariant: incrementalCache missing') ||
        msg.includes('static generation store')
      ) {
        return fn(...args);
      }
      throw err;
    }
  };
}

const _getCachedChainBranchesByKey = cache(
  (
    cleanItemId: string,
    provinceKey: string,
    districtKey: string,
    sort: ChainBranchSortOption,
    limit: number,
    offset: number
  ) =>
    withSafeChainCache(
      (
        itemId: string,
        province: string,
        district: string,
        sortOption: ChainBranchSortOption,
        pageLimit: number,
        pageOffset: number
      ) =>
        getChainBranches(itemId, {
          provinceCode: province || null,
          districtCode: district || null,
          sort: sortOption,
          limit: pageLimit,
          offset: pageOffset,
        }),
      [
        'rate-chain-branches',
        cleanItemId,
        provinceKey,
        districtKey,
        sort,
        String(limit),
        String(offset),
      ],
      [
        'rate:products',
        'rate:item-relations',
        'rate:category:chains',
        'rate:category:banks',
        'rate:category:bank-branches',
        `rate:item-relations:${cleanItemId}`,
      ]
    )(cleanItemId, provinceKey, districtKey, sort, limit, offset)
);

export function getCachedChainBranches(
  chainItemId: string | null | undefined,
  options?: GetChainBranchesOptions
): Promise<ChainBranchesPayload> {
  const cleanItemId = sanitizeRelationUuid(chainItemId);
  if (!cleanItemId) return Promise.resolve(EMPTY_CHAIN_BRANCHES_PAYLOAD);
  const safeOptions = isPlainRecord(options) ? options : null;
  const province = cleanAdminCode(ownProp(safeOptions, 'provinceCode')) ?? '';
  const district = province
    ? (cleanAdminCode(ownProp(safeOptions, 'districtCode')) ?? '')
    : '';
  const sort = sanitizeChainBranchSort(ownProp(safeOptions, 'sort'));
  const limit = clampBranchLimit(ownProp(safeOptions, 'limit'));
  const offset = parseNonNegativeInt(ownProp(safeOptions, 'offset'), 0);
  return _getCachedChainBranchesByKey(
    cleanItemId,
    province,
    district,
    sort,
    limit,
    offset
  );
}

const _getCachedPlaceLocationFacetsByKey = cache(
  (cleanCategory: string, provinceKey: string) =>
    withSafeChainCache(
      (cat: string, province: string) =>
        getPlaceLocationFacets(cat, province || null),
      ['rate-place-location-facets', cleanCategory, provinceKey],
      ['rate:products', 'rate:categories', `rate:category:${cleanCategory}`]
    )(cleanCategory, provinceKey)
);

export function getCachedPlaceLocationFacets(
  categorySlug: string | null | undefined,
  provinceCode?: string | null
): Promise<PlaceLocationFacetsPayload> {
  const cleanCategory = sanitizeRelationCategorySlug(categorySlug);
  if (!cleanCategory) return Promise.resolve(EMPTY_PLACE_LOCATION_FACETS);
  const provinceKey = cleanAdminCode(provinceCode) ?? '';
  return _getCachedPlaceLocationFacetsByKey(cleanCategory, provinceKey);
}

const _getCachedChainSectorFacets = cache(() =>
  withSafeChainCache(
    () => getChainSectorFacets(),
    ['rate-chain-sector-facets'],
    ['rate:products', 'rate:item-relations', 'rate:category:chains']
  )()
);

export function getCachedChainSectorFacets(): Promise<ChainSectorFacet[]> {
  return _getCachedChainSectorFacets();
}

const _getCachedChainBranchCountsBatch = cache((sortedCsv: string) =>
  withSafeChainCache(
    (csv: string) => getChainBranchCountsBatch(csv ? csv.split(',') : []),
    ['rate-chain-branch-counts', sortedCsv],
    [
      'rate:products',
      'rate:item-relations',
      'rate:category:chains',
      'rate:category:banks',
      'rate:category:bank-branches',
    ]
  )(sortedCsv)
);

export function getCachedChainBranchCountsBatch(
  chainSlugs: readonly string[]
): Promise<Record<string, number>> {
  const rawSlugs = readOwnArrayItems(chainSlugs);
  const seen = new Set<string>();
  const cleanSlugs: string[] = [];
  for (let i = 0; i < rawSlugs.length; i += 1) {
    const slug = sanitizeRelationSlug(rawSlugs[i]);
    if (!slug || UNSAFE_KEYS.has(slug) || seen.has(slug)) continue;
    seen.add(slug);
    appendItem(cleanSlugs, slug);
  }
  const cleanSorted = cleanSlugs.sort().slice(0, 250);
  if (cleanSorted.length === 0) return Promise.resolve(emptyNullProtoRecord());
  return _getCachedChainBranchCountsBatch(cleanSorted.join(','));
}
