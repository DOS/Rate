import { cache } from 'react';
import { unstable_cache } from 'next/cache';
import {
  HOSTING_PROVIDER_TYPE_CODES,
  TELECOM_PROVIDER_TYPE_CODES,
  type HostingProviderTypeCode,
  type HostingProviderTypeFacet,
  type TelecomProviderTypeCode,
  type TelecomProviderTypeFacet,
} from '@repo/shared-data/rules';
import {
  sanitizeHostingProviderType,
  sanitizeTelecomProviderType,
} from './service-provider-type-format';
import { sanitizeRelationSlug, sanitizeRelationUuid } from './item-relations';
import { createLogger } from './logger';
import { getRateClient, RateDataUnavailableError } from './rate-api';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from './client-guards';

export {
  formatHostingProviderTypeLabel,
  formatTelecomProviderTypeLabel,
  sanitizeHostingProviderType,
  sanitizeTelecomProviderType,
} from './service-provider-type-format';

const log = createLogger('lib.service-provider-directory');

const PROVIDER_COUNT_CHUNK_SIZE = 20;
const PROVIDER_SOURCE_CHUNK_SIZE = 100;
const PROVIDER_REL_PAGE_SIZE = 1000;
const PROVIDER_REL_MAX_PAGES = 20;
const MAX_PROVIDER_SLUGS_BATCH = 250;
const MAX_ARRAY_SCAN = 5_000;
const MAX_ERROR_MESSAGE_LEN = 512;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const NON_DECIMAL_PREFIX_RE = /^[+-]?0[xbo]/i;
const MISSING_SERVICE_PROVIDER_RPC_OR_SCHEMA_CODES: ReadonlySet<string> =
  new Set(['42883', '42P01', 'PGRST200', 'PGRST202', 'PGRST204', 'PGRST205']);
const MISSING_SCHEMA_MESSAGE_RE =
  /could not find the (?:function|table)|(?:function|relation|table)\b[^\n]*\bdoes not exist/i;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export type ServiceProviderOrganizationCategorySlug =
  'hosting-providers' | 'telecom-providers';

const SERVICE_PROVIDER_SOURCE_BY_ORG: ReadonlyMap<
  ServiceProviderOrganizationCategorySlug,
  'vps-hosting' | 'internet-telecom'
> = new Map([
  ['hosting-providers', 'vps-hosting'],
  ['telecom-providers', 'internet-telecom'],
]);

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
        sanitizeLoneSurrogates(err.message),
        MAX_ERROR_MESSAGE_LEN
      );
    }
    return typeof err === 'string'
      ? truncateUtf16Safe(sanitizeLoneSurrogates(err), MAX_ERROR_MESSAGE_LEN)
      : truncateUtf16Safe(
          sanitizeLoneSurrogates(String(err)),
          MAX_ERROR_MESSAGE_LEN
        );
  } catch {
    return '';
  }
}

function extractCleanProviderSlugs(
  providerSlugs: unknown,
  sort: boolean
): string[] {
  const ownItems = readOwnArrayItems(providerSlugs);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < ownItems.length; i += 1) {
    const clean = sanitizeRelationSlug(ownItems[i]);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    appendItem(out, clean);
    if (!sort && out.length >= MAX_PROVIDER_SLUGS_BATCH) {
      break;
    }
  }
  if (sort) {
    out.sort();
    if (out.length > MAX_PROVIDER_SLUGS_BATCH) {
      return out.slice(0, MAX_PROVIDER_SLUGS_BATCH);
    }
  }
  return out;
}

export interface ServiceProviderDirectoryQuery {
  select: (columns: string) => ServiceProviderDirectoryQuery;
  eq: (column: string, value: unknown) => ServiceProviderDirectoryQuery;
  in: (
    column: string,
    values: readonly unknown[]
  ) => ServiceProviderDirectoryQuery;
  order: (
    column: string,
    opts?: { ascending?: boolean }
  ) => ServiceProviderDirectoryQuery;
  range: (from: number, to: number) => ServiceProviderDirectoryQuery;
  then: PromiseLike<{
    data: unknown[] | null;
    error: { message: string; code?: string; status?: number } | null;
    status?: number | null;
  }>['then'];
}

export interface ServiceProviderDirectoryClient {
  rpc: (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{
    data: unknown;
    error: { message: string; code?: string; status?: number } | null;
    status?: number | null;
  }>;
  from: (table: string) => ServiceProviderDirectoryQuery;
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

function wrapServiceProviderClient(
  candidate: unknown
): ServiceProviderDirectoryClient | null {
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    safeIsArray(candidate)
  ) {
    return null;
  }
  const rpc = resolveClientMethod<ServiceProviderDirectoryClient['rpc']>(
    candidate,
    'rpc'
  );
  const from = resolveClientMethod<ServiceProviderDirectoryClient['from']>(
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
          throw new Error(
            'ServiceProviderDirectoryClient.rpc is not a function'
          );
        },
    from: from
      ? (...args) => from.apply(candidate, args)
      : () => {
          throw new Error(
            'ServiceProviderDirectoryClient.from is not a function'
          );
        },
  };
}

function resolveClient(deps?: {
  readonly client?: ServiceProviderDirectoryClient;
}): ServiceProviderDirectoryClient {
  if (isPlainRecord(deps)) {
    const wrapped = wrapServiceProviderClient(ownProp(deps, 'client'));
    if (wrapped) {
      return wrapped;
    }
  }
  return getRateClient() as unknown as ServiceProviderDirectoryClient;
}

function emptyNullProtoRecord(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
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

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | undefined;
} {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: undefined };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{3}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= 100 && parsed < 600) {
        return { ok: true, status: parsed };
      }
    }
    return { ok: false, status: undefined };
  }
  return { ok: false, status: undefined };
}

function coerceStatusCode(raw: unknown): number {
  const parsed = parseEnvelopeHttpStatus(raw);
  if (parsed.ok && parsed.status !== undefined) {
    return parsed.status;
  }
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

function readDbResponse(
  raw: unknown,
  errorSubject: string
): {
  data: unknown;
  error: unknown;
  status: number | undefined;
  hasError: boolean;
} {
  if (!isPlainRecord(raw)) {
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

  if (rawStatus === 0 && hasExplicitError) {
    const { code, message } = readErrorDetails(rawError);
    log.error('database transport error response', {
      subject: errorSubject,
      code,
      status: 0,
      message,
    });
    throw new RateDataUnavailableError(
      errorSubject,
      message !== undefined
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
  if (status !== undefined && status >= 500) {
    const { code, message } = hasExplicitError
      ? readErrorDetails(rawError)
      : { code: undefined, message: undefined };
    log.error('database upstream 5xx response', {
      subject: errorSubject,
      code,
      status,
      message,
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: message ?? `HTTP ${status}`,
    });
  }

  // postgrest-js converts an empty-body HTTP 404 into { data: null, error: null, status: 204 }.
  if (status === 204) {
    log.error('database upstream 204 empty response', {
      subject: errorSubject,
      status,
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: 'HTTP 204',
    });
  }

  if (!hasExplicitError && status !== undefined && status >= 400) {
    log.error('database upstream error-less 4xx response', {
      subject: errorSubject,
      status,
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: `HTTP ${status}`,
    });
  }

  if (!hasExplicitError && !dataProp.present) {
    log.error('malformed database response envelope', {
      subject: errorSubject,
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: 'Malformed database response envelope',
    });
  }

  const rawData = dataProp.present ? dataProp.value : undefined;
  // postgrest-js leaves data=null on an empty-body HTTP 200; reject null/undefined
  // payloads so empty-body gateway responses never poison the 30m Data Cache.
  if (!hasExplicitError && (rawData === null || rawData === undefined)) {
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
    error: hasExplicitError ? rawError : null,
    status,
    hasError: hasExplicitError,
  };
}

function readErrorDetails(error: unknown): {
  code: unknown;
  message: string | undefined;
  status: unknown;
} {
  if (isPlainRecord(error)) {
    const rawMessage = ownProp(error, 'message');
    return {
      code: ownProp(error, 'code'),
      message:
        typeof rawMessage === 'string'
          ? sanitizeLoneSurrogates(rawMessage)
          : undefined,
      status: ownProp(error, 'status'),
    };
  }
  if (typeof error === 'string') {
    const clean = sanitizeLoneSurrogates(error);
    return {
      code: undefined,
      message: clean.length > 0 ? clean : undefined,
      status: undefined,
    };
  }
  let isErrorInstance = false;
  try {
    isErrorInstance = error instanceof Error;
  } catch {
    isErrorInstance = false;
  }
  if (isErrorInstance) {
    const errObj = error as Error;
    let code: unknown;
    let status: unknown;
    try {
      code = Object.hasOwn(errObj, 'code')
        ? (errObj as unknown as Record<string, unknown>).code
        : undefined;
    } catch {
      code = undefined;
    }
    try {
      status = Object.hasOwn(errObj, 'status')
        ? (errObj as unknown as Record<string, unknown>).status
        : undefined;
    } catch {
      status = undefined;
    }
    const msg = safeErrorMessage(errObj);
    return {
      code,
      message: msg.length > 0 ? msg : undefined,
      status,
    };
  }
  return { code: undefined, message: undefined, status: undefined };
}

function isSafeErrorInstance(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function resolveEffectiveStatus(
  errorStatus: unknown,
  responseStatus: unknown
): number {
  const errNum = coerceStatusCode(errorStatus);
  const resNum = coerceStatusCode(responseStatus);
  if (errNum >= 500) return errNum;
  if (resNum >= 500) return resNum;
  return errNum > 0 ? errNum : resNum;
}

function isMissingServiceProviderRpcOrSchemaError(
  error: unknown,
  responseStatus?: unknown,
  options?: { readonly allowPermissionDenied?: boolean }
): boolean {
  if (
    !isPlainRecord(error) &&
    !isSafeErrorInstance(error) &&
    typeof error !== 'string'
  ) {
    return false;
  }
  const { code, message, status } = readErrorDetails(error);
  const effectiveStatus = resolveEffectiveStatus(status, responseStatus);
  if (effectiveStatus >= 500) {
    return false;
  }
  const normalizedCode =
    typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (normalizedCode.length > 0) {
    if (options?.allowPermissionDenied && normalizedCode === '42501') {
      return true;
    }
    return MISSING_SERVICE_PROVIDER_RPC_OR_SCHEMA_CODES.has(normalizedCode);
  }
  if (typeof message === 'string' && MISSING_SCHEMA_MESSAGE_RE.test(message)) {
    return true;
  }
  return false;
}

function throwOrIgnoreMissingSchema(
  error: unknown,
  logMessage: string,
  errorSubject: string,
  extraContext?: Record<string, unknown>,
  responseStatus?: number,
  options?: { readonly allowPermissionDenied?: boolean }
): void {
  const { code, message, status } = readErrorDetails(error);
  const effectiveStatus = resolveEffectiveStatus(status, responseStatus);
  if (
    isMissingServiceProviderRpcOrSchemaError(error, responseStatus, options)
  ) {
    const normalizedCode =
      typeof code === 'string' ? code.trim().toUpperCase() : '';
    if (normalizedCode === '42501') {
      log.warn(`${logMessage} (permission denied 42501)`, {
        ...extraContext,
        code: normalizedCode,
        ...(effectiveStatus > 0 ? { status: effectiveStatus } : {}),
      });
    }
    return;
  }
  log.error(logMessage, {
    ...extraContext,
    code,
    ...(effectiveStatus > 0 ? { status: effectiveStatus } : {}),
    message,
  });
  throw new RateDataUnavailableError(
    errorSubject,
    message !== undefined ? { message } : null
  );
}

function parseFacetCount(rawCountField: unknown): number | null {
  let rawCount = Number.NaN;
  if (typeof rawCountField === 'number') {
    rawCount = rawCountField;
  } else if (typeof rawCountField === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(rawCountField)) return null;
    const trimmed = rawCountField.trim();
    if (
      !trimmed ||
      trimmed.length > 32 ||
      CONTROL_CHAR_RE.test(trimmed) ||
      NON_DECIMAL_PREFIX_RE.test(trimmed)
    ) {
      return null;
    }
    rawCount = Number(trimmed);
  }
  if (!Number.isFinite(rawCount) || rawCount <= 0) return null;
  const floored = normalizeZero(
    Math.min(Number.MAX_SAFE_INTEGER, Math.floor(rawCount))
  );
  return floored > 0 ? floored : null;
}

function normalizeProviderTypeFacets<TCode extends string>(
  raw: unknown,
  orderedCodes: readonly TCode[],
  typeField: 'hosting_provider_type' | 'telecom_provider_type',
  sanitizeType: (rawType: unknown) => TCode | null
): Array<{ code: TCode; count: number }> {
  const rows = readOwnArrayItems(raw);
  if (rows.length === 0) return [];
  const countsByType = new Map<TCode, number>();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!isPlainRecord(row)) continue;
    const rawType = ownProp(row, 'provider_type') ?? ownProp(row, typeField);
    const cleanType = sanitizeType(rawType);
    if (!cleanType) continue;
    const rawCount =
      ownProp(row, 'item_count') ??
      ownProp(row, 'provider_count') ??
      ownProp(row, 'count');
    const safeCount = parseFacetCount(rawCount);
    if (safeCount === null) continue;
    countsByType.set(
      cleanType,
      Math.max(countsByType.get(cleanType) ?? 0, safeCount)
    );
  }
  const out: Array<{ code: TCode; count: number }> = [];
  for (let i = 0; i < orderedCodes.length; i += 1) {
    const code = orderedCodes[i]!;
    const count = countsByType.get(code);
    if (count !== undefined) {
      appendItem(out, { code, count });
    }
  }
  return out;
}

function normalizeUuidList(raw: unknown): string[] {
  const entries = readOwnArrayItems(raw);
  if (entries.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const candidate =
      typeof entry === 'string'
        ? entry
        : isPlainRecord(entry)
          ? (ownProp(entry, 'item_id') ?? ownProp(entry, 'id'))
          : null;
    const id = sanitizeRelationUuid(candidate);
    if (id && !seen.has(id)) {
      seen.add(id);
      appendItem(out, id);
    }
  }
  return out;
}

async function fetchProviderTypeFacets<TFacet>(
  rpcName:
    'get_hosting_provider_type_facets' | 'get_telecom_provider_type_facets',
  errorSubject: string,
  normalize: (raw: unknown) => TFacet[],
  deps?: { readonly client?: ServiceProviderDirectoryClient }
): Promise<TFacet[]> {
  const { data, error, status, hasError } = readDbResponse(
    await resolveClient(deps).rpc(rpcName, {}),
    errorSubject
  );

  if (hasError) {
    throwOrIgnoreMissingSchema(
      error,
      `${rpcName} RPC failed`,
      errorSubject,
      undefined,
      status,
      { allowPermissionDenied: true }
    );
    return [];
  }

  return normalize(data);
}

async function fetchProviderItemIdsByType<TCode extends string>(
  rpcName:
    | 'get_hosting_provider_item_ids_by_type'
    | 'get_telecom_provider_item_ids_by_type',
  errorSubject: string,
  providerType: string,
  sanitizeType: (raw: unknown) => TCode | null,
  deps?: { readonly client?: ServiceProviderDirectoryClient }
): Promise<string[]> {
  const cleanType = sanitizeType(providerType);
  if (!cleanType) return [];

  const { data, error, status, hasError } = readDbResponse(
    await resolveClient(deps).rpc(rpcName, { p_provider_type: cleanType }),
    errorSubject
  );

  if (hasError) {
    throwOrIgnoreMissingSchema(
      error,
      `${rpcName} RPC failed`,
      errorSubject,
      { providerType: cleanType },
      status,
      { allowPermissionDenied: true }
    );
    return [];
  }

  return normalizeUuidList(data);
}

/**
 * Normalizes `rate.get_hosting_provider_type_facets()` JSONB/array payload
 * into canonical, ordered facets with positive counts.
 */
export function normalizeHostingProviderTypeFacets(
  raw: unknown
): HostingProviderTypeFacet[] {
  const normalized = normalizeProviderTypeFacets<HostingProviderTypeCode>(
    raw,
    HOSTING_PROVIDER_TYPE_CODES,
    'hosting_provider_type',
    sanitizeHostingProviderType
  );
  const out: HostingProviderTypeFacet[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const entry = normalized[i]!;
    appendItem(out, {
      hosting_provider_type: entry.code,
      provider_count: entry.count,
    });
  }
  return out;
}

/**
 * Normalizes `rate.get_telecom_provider_type_facets()` JSONB/array payload
 * into canonical, ordered facets with positive counts.
 */
export function normalizeTelecomProviderTypeFacets(
  raw: unknown
): TelecomProviderTypeFacet[] {
  const normalized = normalizeProviderTypeFacets<TelecomProviderTypeCode>(
    raw,
    TELECOM_PROVIDER_TYPE_CODES,
    'telecom_provider_type',
    sanitizeTelecomProviderType
  );
  const out: TelecomProviderTypeFacet[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const entry = normalized[i]!;
    appendItem(out, {
      telecom_provider_type: entry.code,
      provider_count: entry.count,
    });
  }
  return out;
}

/**
 * Reads `rate.get_hosting_provider_type_facets()`, returning `[]` gracefully
 * when the Wave 3 migration/RPC is not yet applied during rollout.
 */
export function getHostingProviderTypeFacets(deps?: {
  readonly client?: ServiceProviderDirectoryClient;
}): Promise<HostingProviderTypeFacet[]> {
  return fetchProviderTypeFacets(
    'get_hosting_provider_type_facets',
    'hosting provider type facets',
    normalizeHostingProviderTypeFacets,
    deps
  );
}

/**
 * Reads `rate.get_hosting_provider_item_ids_by_type(p_provider_type)`,
 * returning `[]` gracefully for invalid codes or when RPC is not yet rolled out.
 */
export function getHostingProviderItemIdsByType(
  providerType: string,
  deps?: { readonly client?: ServiceProviderDirectoryClient }
): Promise<string[]> {
  return fetchProviderItemIdsByType(
    'get_hosting_provider_item_ids_by_type',
    'hosting provider type filter',
    providerType,
    sanitizeHostingProviderType,
    deps
  );
}

/**
 * Reads `rate.get_telecom_provider_type_facets()`, returning `[]` gracefully
 * when the Wave 3 migration/RPC is not yet applied during rollout.
 */
export function getTelecomProviderTypeFacets(deps?: {
  readonly client?: ServiceProviderDirectoryClient;
}): Promise<TelecomProviderTypeFacet[]> {
  return fetchProviderTypeFacets(
    'get_telecom_provider_type_facets',
    'telecom provider type facets',
    normalizeTelecomProviderTypeFacets,
    deps
  );
}

/**
 * Reads `rate.get_telecom_provider_item_ids_by_type(p_provider_type)`,
 * returning `[]` gracefully for invalid codes or when RPC is not yet rolled out.
 */
export function getTelecomProviderItemIdsByType(
  providerType: string,
  deps?: { readonly client?: ServiceProviderDirectoryClient }
): Promise<string[]> {
  return fetchProviderItemIdsByType(
    'get_telecom_provider_item_ids_by_type',
    'telecom provider type filter',
    providerType,
    sanitizeTelecomProviderType,
    deps
  );
}

/**
 * Computes deduplicated published `provided_by` service plan counts
 * (`vps-hosting` for `hosting-providers`, `internet-telecom` for
 * `telecom-providers`) keyed by lowercase provider Item slug in a null-prototype
 * record for catalog cards.
 */
export async function getProviderServiceCountsBatch(
  orgCategorySlug: ServiceProviderOrganizationCategorySlug,
  providerSlugs: readonly string[],
  deps?: { readonly client?: ServiceProviderDirectoryClient }
): Promise<Record<string, number>> {
  const sourceCategorySlug =
    typeof orgCategorySlug === 'string'
      ? SERVICE_PROVIDER_SOURCE_BY_ORG.get(orgCategorySlug)
      : undefined;
  if (!sourceCategorySlug || !safeIsArray(providerSlugs)) {
    return emptyNullProtoRecord();
  }

  const cleanSlugs = extractCleanProviderSlugs(providerSlugs, false);
  if (cleanSlugs.length === 0) return emptyNullProtoRecord();

  const db = resolveClient(deps);
  const {
    data: catRows,
    error: catError,
    status: catStatus,
    hasError: hasCatError,
  } = readDbResponse(
    await db
      .from('categories')
      .select('id, slug')
      .in('slug', [orgCategorySlug, sourceCategorySlug]),
    'provider service counts'
  );

  if (hasCatError) {
    throwOrIgnoreMissingSchema(
      catError,
      'provider service count category lookup failed',
      'provider service counts',
      { orgCategorySlug },
      catStatus
    );
    return emptyNullProtoRecord();
  }

  let orgCategoryId: string | null = null;
  let sourceCategoryId: string | null = null;
  const categoryRows = readOwnArrayItems(catRows);
  for (let i = 0; i < categoryRows.length; i += 1) {
    const row = categoryRows[i];
    if (!isPlainRecord(row)) continue;
    const id = sanitizeRelationUuid(ownProp(row, 'id'));
    const rawSlug = ownProp(row, 'slug');
    const slug =
      typeof rawSlug === 'string' && !HAS_LONE_SURROGATE_RE.test(rawSlug)
        ? rawSlug.trim().toLowerCase()
        : '';
    if (!id || !slug) continue;
    if (slug === orgCategorySlug) {
      orgCategoryId = id;
    } else if (slug === sourceCategorySlug) {
      sourceCategoryId = id;
    }
  }

  if (!orgCategoryId || !sourceCategoryId) {
    return emptyNullProtoRecord();
  }

  const itemIdToSlug = new Map<string, string>();
  for (let i = 0; i < cleanSlugs.length; i += PROVIDER_COUNT_CHUNK_SIZE) {
    const chunk = cleanSlugs.slice(i, i + PROVIDER_COUNT_CHUNK_SIZE);
    const { data, error, status, hasError } = readDbResponse(
      await db
        .from('items')
        .select('id, slug')
        .eq('status', 'published')
        .eq('category_id', orgCategoryId)
        .in('slug', chunk),
      'provider service counts'
    );

    if (hasError) {
      throwOrIgnoreMissingSchema(
        error,
        'provider service count target items lookup failed',
        'provider service counts',
        { orgCategorySlug },
        status
      );
      return emptyNullProtoRecord();
    }

    const itemRows = readOwnArrayItems(data);
    for (let r = 0; r < itemRows.length; r += 1) {
      const row = itemRows[r];
      if (!isPlainRecord(row)) continue;
      const id = sanitizeRelationUuid(ownProp(row, 'id'));
      const slug = sanitizeRelationSlug(ownProp(row, 'slug'));
      if (id && slug) {
        itemIdToSlug.set(id, slug);
      }
    }
  }

  const providerItemIds: string[] = [];
  for (const id of itemIdToSlug.keys()) {
    appendItem(providerItemIds, id);
  }
  if (providerItemIds.length === 0) return emptyNullProtoRecord();

  const plansByProvider = new Map<string, Set<string>>();
  const allSourceIds = new Set<string>();
  for (let i = 0; i < providerItemIds.length; i += PROVIDER_COUNT_CHUNK_SIZE) {
    const chunk = providerItemIds.slice(i, i + PROVIDER_COUNT_CHUNK_SIZE);
    for (let page = 0; page < PROVIDER_REL_MAX_PAGES; page++) {
      const from = page * PROVIDER_REL_PAGE_SIZE;
      const to = from + PROVIDER_REL_PAGE_SIZE - 1;
      const { data, error, status, hasError } = readDbResponse(
        await db
          .from('item_relations')
          .select('target_item_id, source_item_id')
          .eq('relation_type', 'provided_by')
          .eq('status', 'published')
          .in('target_item_id', chunk)
          .order('target_item_id', { ascending: true })
          .order('source_item_id', { ascending: true })
          .range(from, to),
        'provider service counts'
      );

      if (hasError) {
        throwOrIgnoreMissingSchema(
          error,
          'provider service count relations lookup failed',
          'provider service counts',
          { orgCategorySlug },
          status,
          { allowPermissionDenied: true }
        );
        return emptyNullProtoRecord();
      }

      const rows = readOwnArrayItems(data);
      for (let r = 0; r < rows.length; r += 1) {
        const row = rows[r];
        if (!isPlainRecord(row)) continue;
        const rawRelType = ownProp(row, 'relation_type');
        if (rawRelType !== undefined && rawRelType !== 'provided_by') {
          continue;
        }
        const targetId = sanitizeRelationUuid(ownProp(row, 'target_item_id'));
        const sourceId = sanitizeRelationUuid(ownProp(row, 'source_item_id'));
        if (!targetId || !sourceId || !itemIdToSlug.has(targetId)) continue;
        let set = plansByProvider.get(targetId);
        if (!set) {
          set = new Set<string>();
          plansByProvider.set(targetId, set);
        }
        set.add(sourceId);
        allSourceIds.add(sourceId);
      }

      if (rows.length < PROVIDER_REL_PAGE_SIZE) break;
    }
  }

  if (allSourceIds.size === 0) return emptyNullProtoRecord();

  const publishedSourceIds = new Set<string>();
  const candidateSources: string[] = [];
  for (const sourceId of allSourceIds) {
    appendItem(candidateSources, sourceId);
  }
  for (
    let i = 0;
    i < candidateSources.length;
    i += PROVIDER_SOURCE_CHUNK_SIZE
  ) {
    const sourceChunk = candidateSources.slice(
      i,
      i + PROVIDER_SOURCE_CHUNK_SIZE
    );
    const { data, error, status, hasError } = readDbResponse(
      await db
        .from('items')
        .select('id, category_id')
        .eq('status', 'published')
        .eq('category_id', sourceCategoryId)
        .in('id', sourceChunk),
      'provider service counts'
    );

    if (hasError) {
      throwOrIgnoreMissingSchema(
        error,
        'provider service source verification failed',
        'provider service counts',
        { orgCategorySlug },
        status
      );
      return emptyNullProtoRecord();
    }

    const sourceRows = readOwnArrayItems(data);
    for (let r = 0; r < sourceRows.length; r += 1) {
      const row = sourceRows[r];
      if (!isPlainRecord(row)) continue;
      const sourceId = sanitizeRelationUuid(ownProp(row, 'id'));
      const sourceCatId = sanitizeRelationUuid(ownProp(row, 'category_id'));
      if (sourceId && sourceCatId === sourceCategoryId) {
        publishedSourceIds.add(sourceId);
      }
    }
  }

  const countBySlug = new Map<string, number>();
  for (const [targetId, slug] of itemIdToSlug.entries()) {
    const candidates = plansByProvider.get(targetId);
    if (!candidates) continue;
    let count = 0;
    for (const sourceId of candidates) {
      if (publishedSourceIds.has(sourceId)) {
        count += 1;
      }
    }
    if (count > 0) {
      countBySlug.set(slug, (countBySlug.get(slug) ?? 0) + count);
    }
  }

  const counts = emptyNullProtoRecord();
  for (const [slug, count] of countBySlug.entries()) {
    setOwnProperty(counts, slug, count);
  }
  return counts;
}

function withSafeServiceProviderCache<TArgs extends unknown[], TResult>(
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

const _getCachedHostingProviderTypeFacets = cache(() =>
  withSafeServiceProviderCache(
    () => getHostingProviderTypeFacets(),
    ['rate-hosting-provider-type-facets'],
    ['rate:products', 'rate:categories', 'rate:category:hosting-providers']
  )()
);

export function getCachedHostingProviderTypeFacets(): Promise<
  HostingProviderTypeFacet[]
> {
  return _getCachedHostingProviderTypeFacets();
}

const _getCachedTelecomProviderTypeFacets = cache(() =>
  withSafeServiceProviderCache(
    () => getTelecomProviderTypeFacets(),
    ['rate-telecom-provider-type-facets'],
    ['rate:products', 'rate:categories', 'rate:category:telecom-providers']
  )()
);

export function getCachedTelecomProviderTypeFacets(): Promise<
  TelecomProviderTypeFacet[]
> {
  return _getCachedTelecomProviderTypeFacets();
}

const _getCachedProviderServiceCountsBatch = cache(
  (
    orgCategorySlug: ServiceProviderOrganizationCategorySlug,
    sortedCsv: string
  ) =>
    withSafeServiceProviderCache(
      (cat: ServiceProviderOrganizationCategorySlug, csv: string) =>
        getProviderServiceCountsBatch(cat, csv ? csv.split(',') : []),
      ['rate-provider-service-counts', orgCategorySlug, sortedCsv],
      [
        'rate:products',
        'rate:item-relations',
        `rate:category:${orgCategorySlug}`,
      ]
    )(orgCategorySlug, sortedCsv)
);

export function getCachedProviderServiceCountsBatch(
  orgCategorySlug: ServiceProviderOrganizationCategorySlug,
  providerSlugs: readonly string[]
): Promise<Record<string, number>> {
  if (
    typeof orgCategorySlug !== 'string' ||
    !SERVICE_PROVIDER_SOURCE_BY_ORG.has(orgCategorySlug) ||
    !safeIsArray(providerSlugs)
  ) {
    return Promise.resolve(emptyNullProtoRecord());
  }
  const cleanSorted = extractCleanProviderSlugs(providerSlugs, true);
  if (cleanSorted.length === 0) return Promise.resolve(emptyNullProtoRecord());
  return _getCachedProviderServiceCountsBatch(
    orgCategorySlug,
    cleanSorted.join(',')
  );
}
