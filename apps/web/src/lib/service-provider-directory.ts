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
  safeIsError,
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
const STRICT_HTTP_STATUS_STRING_RE = /^[1-5]\d{2}$/;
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

function hasUnsafeOwnProtoKey(value: object): boolean {
  try {
    const ownKeys = Reflect.ownKeys(value);
    for (let i = 0; i < ownKeys.length; i += 1) {
      if (ownKeys[i] === '__proto__') {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  return !hasUnsafeOwnProtoKey(value);
}

function isWriteOnlyAccessor(desc: PropertyDescriptor): boolean {
  if (Object.hasOwn(desc, 'value')) return false;
  const getter = Object.hasOwn(desc, 'get') ? desc.get : undefined;
  const setter = Object.hasOwn(desc, 'set') ? desc.set : undefined;
  return getter === undefined && setter !== undefined;
}

function isValidDenseArray(value: unknown): value is readonly unknown[] {
  if (!safeIsArray(value)) return false;
  let len: number;
  try {
    const rawLen = value.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0
    ) {
      return false;
    }
    len = rawLen;
  } catch {
    return false;
  }
  if (hasUnsafeOwnProtoKey(value)) {
    return false;
  }
  let enumerableKeys: string[];
  try {
    enumerableKeys = Object.keys(value);
  } catch {
    return false;
  }
  // Reject sparse arrays and non-enumerable index slots before touching indices
  // so huge sparse arrays fail in O(present keys) without probing holes.
  if (enumerableKeys.length < len) {
    return false;
  }
  let indexCount = 0;
  for (let i = 0; i < enumerableKeys.length; i += 1) {
    if (isArrayIndexKey(enumerableKeys[i]!, len)) {
      indexCount += 1;
    }
  }
  if (indexCount !== len) {
    return false;
  }
  for (let i = 0; i < len; i += 1) {
    try {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (
        !desc ||
        !Object.hasOwn(desc, 'enumerable') ||
        desc.enumerable !== true ||
        isWriteOnlyAccessor(desc)
      ) {
        return false;
      }
      // Access slot to surface throwing element getters.
      void value[i];
    } catch {
      return false;
    }
  }
  return true;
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
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc) {
      return { ok: true, present: false, value: undefined };
    }
    if (isWriteOnlyAccessor(desc)) {
      return { ok: false };
    }
    return {
      ok: true,
      present: true,
      value: record[key],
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
      const desc = Object.getOwnPropertyDescriptor(cur, key);
      if (desc) {
        if (isWriteOnlyAccessor(desc)) {
          return { ok: false };
        }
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
      raw.length !== 3 ||
      CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw) ||
      !STRICT_HTTP_STATUS_STRING_RE.test(raw)
    ) {
      return { ok: false, status: undefined };
    }
    return { ok: true, status: Number(raw) };
  }
  return { ok: false, status: undefined };
}

function isAcceptedSuccessHttpStatus(status: number | undefined): boolean {
  return status === undefined || status === 200 || status === 206;
}

function isActionableErrorHttpStatus(status: number | undefined): boolean {
  return (
    status === undefined ||
    (status >= 400 &&
      status < 500 &&
      status !== 401 &&
      status !== 408 &&
      status !== 429)
  );
}

function isMissingSchemaHttpStatus(status: number | undefined): boolean {
  return (
    status === undefined ||
    (status >= 400 &&
      status < 500 &&
      status !== 401 &&
      status !== 403 &&
      status !== 408 &&
      status !== 429)
  );
}

function isPermissionDeniedHttpStatus(status: number | undefined): boolean {
  return status === undefined || status === 403;
}

async function runDbQuery(
  execute: () => PromiseLike<unknown>,
  errorSubject: string
): Promise<unknown> {
  try {
    return await execute();
  } catch (err) {
    if (err instanceof RateDataUnavailableError) {
      throw err;
    }
    const message = safeErrorMessage(err);
    log.error('database query threw unexpectedly', {
      subject: errorSubject,
      ...(message.length > 0 ? { message } : {}),
    });
    throw new RateDataUnavailableError(
      errorSubject,
      message.length > 0 ? { message } : { message: 'Database query failed' }
    );
  }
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

  if (hasExplicitError) {
    if (!isActionableErrorHttpStatus(status)) {
      const { code, message } = readErrorDetails(rawError);
      log.error('database upstream non-actionable error response', {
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

    if (
      (isPlainRecord(rawError) && !isSafePlainRecord(rawError)) ||
      (safeIsError(rawError) && hasUnsafeOwnProtoKey(rawError))
    ) {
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
        !isActionableErrorHttpStatus(parsedErrorStatus.status)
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

  // Only accept HTTP 200, 206, or omitted status on success; reject 1xx,
  // 201-205, 207-299, 3xx, error-less 4xx (including 429), and 5xx so proxy
  // anomalies never poison the 30m Data Cache.
  if (!isAcceptedSuccessHttpStatus(status)) {
    log.error('database upstream non-200/206 success response', {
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
  // payloads so empty-body gateway responses never poison the 30m Data Cache.
  if (rawData === null || rawData === undefined) {
    log.error('empty database response payload', {
      subject: errorSubject,
      ...(status !== undefined ? { status } : {}),
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: 'Empty database response payload',
    });
  }

  if (!isValidDenseArray(rawData)) {
    log.error('unexpected database response payload shape (expected array)', {
      subject: errorSubject,
      ...(status !== undefined ? { status } : {}),
    });
    throw new RateDataUnavailableError(errorSubject, {
      message: 'Unexpected database response payload shape',
    });
  }

  return {
    data: rawData,
    error: null,
    status,
    hasError: false,
  };
}

function readErrorDetails(error: unknown): {
  code: unknown;
  message: string | undefined;
  status: unknown;
} {
  if (isPlainRecord(error)) {
    if (hasUnsafeOwnProtoKey(error)) {
      return { code: undefined, message: undefined, status: undefined };
    }
    const codeProp = safeReadOwnEnvelopeProp(error, 'code');
    const msgProp = safeReadOwnEnvelopeProp(error, 'message');
    const statusProp = safeReadOwnEnvelopeProp(error, 'status');
    const rawMessage =
      msgProp.ok && msgProp.present ? msgProp.value : undefined;
    const clean =
      typeof rawMessage === 'string'
        ? truncateUtf16Safe(
            sanitizeLoneSurrogates(rawMessage),
            MAX_ERROR_MESSAGE_LEN
          )
        : '';
    return {
      code: codeProp.ok && codeProp.present ? codeProp.value : undefined,
      message: clean.length > 0 ? clean : undefined,
      status:
        statusProp.ok && statusProp.present ? statusProp.value : undefined,
    };
  }
  if (typeof error === 'string') {
    const clean = truncateUtf16Safe(
      sanitizeLoneSurrogates(error),
      MAX_ERROR_MESSAGE_LEN
    );
    return {
      code: undefined,
      message: clean.length > 0 ? clean : undefined,
      status: undefined,
    };
  }
  if (safeIsError(error)) {
    if (hasUnsafeOwnProtoKey(error)) {
      return { code: undefined, message: undefined, status: undefined };
    }
    const codeProp = safeReadErrorProp(error, 'code');
    const msgProp = safeReadErrorProp(error, 'message');
    const statusProp = safeReadErrorProp(error, 'status');
    const msg = msgProp.ok ? safeErrorMessage(error) : '';
    return {
      code: codeProp.ok && codeProp.present ? codeProp.value : undefined,
      message: msg.length > 0 ? msg : undefined,
      status:
        statusProp.ok && statusProp.present ? statusProp.value : undefined,
    };
  }
  return { code: undefined, message: undefined, status: undefined };
}

function resolveLoggedStatus(
  errorStatus: unknown,
  responseStatus: number | undefined
): number | undefined {
  const parsedErr = parseEnvelopeHttpStatus(errorStatus);
  const errNum = parsedErr.ok ? parsedErr.status : undefined;
  if (errNum !== undefined && errNum >= 500) return errNum;
  if (responseStatus !== undefined && responseStatus >= 500) {
    return responseStatus;
  }
  return errNum ?? responseStatus;
}

function isMissingServiceProviderRpcOrSchemaError(
  error: unknown,
  responseStatus?: unknown,
  options?: { readonly allowPermissionDenied?: boolean }
): boolean {
  const isPlain = isSafePlainRecord(error);
  const isErr = !isPlain && safeIsError(error) && !hasUnsafeOwnProtoKey(error);
  if (!isPlain && !isErr) {
    return false;
  }

  const parsedResponseStatus = parseEnvelopeHttpStatus(responseStatus);
  if (!parsedResponseStatus.ok) {
    return false;
  }

  const errorStatusProp = safeReadErrorProp(error, 'status');
  const errorCodeProp = safeReadErrorProp(error, 'code');
  const errorMessageProp = safeReadErrorProp(error, 'message');
  if (!errorStatusProp.ok || !errorCodeProp.ok || !errorMessageProp.ok) {
    return false;
  }

  let nestedStatus: number | undefined;
  if (errorStatusProp.present) {
    const parsedErrorStatus = parseEnvelopeHttpStatus(errorStatusProp.value);
    if (!parsedErrorStatus.ok) {
      return false;
    }
    nestedStatus = parsedErrorStatus.status;
  }

  const envStatus = parsedResponseStatus.status;
  const rawCode = errorCodeProp.present ? errorCodeProp.value : undefined;
  if (rawCode !== undefined && rawCode !== null) {
    if (
      typeof rawCode !== 'string' ||
      CONTROL_CHAR_RE.test(rawCode) ||
      HAS_LONE_SURROGATE_RE.test(rawCode)
    ) {
      return false;
    }
    const normalizedCode = rawCode.trim().toUpperCase();
    if (normalizedCode.length === 0) {
      return false;
    }
    if (options?.allowPermissionDenied && normalizedCode === '42501') {
      return (
        isPermissionDeniedHttpStatus(envStatus) &&
        isPermissionDeniedHttpStatus(nestedStatus)
      );
    }
    if (!MISSING_SERVICE_PROVIDER_RPC_OR_SCHEMA_CODES.has(normalizedCode)) {
      return false;
    }
    return (
      isMissingSchemaHttpStatus(envStatus) &&
      isMissingSchemaHttpStatus(nestedStatus)
    );
  }

  // Only plain PostgREST error records without a code may match missing-schema
  // messages (never bare strings or Error instances).
  if (!isPlain) {
    return false;
  }
  if (
    !isMissingSchemaHttpStatus(envStatus) ||
    !isMissingSchemaHttpStatus(nestedStatus)
  ) {
    return false;
  }
  const rawMessage = errorMessageProp.present
    ? errorMessageProp.value
    : undefined;
  if (
    typeof rawMessage !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(rawMessage)
  ) {
    return false;
  }
  return MISSING_SCHEMA_MESSAGE_RE.test(rawMessage);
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
  const effectiveStatus = resolveLoggedStatus(status, responseStatus);
  if (
    isMissingServiceProviderRpcOrSchemaError(error, responseStatus, options)
  ) {
    const normalizedCode =
      typeof code === 'string' ? code.trim().toUpperCase() : '';
    if (normalizedCode === '42501') {
      log.warn(`${logMessage} (permission denied 42501)`, {
        ...extraContext,
        code: normalizedCode,
        ...(effectiveStatus !== undefined ? { status: effectiveStatus } : {}),
      });
    }
    return;
  }
  log.error(logMessage, {
    ...extraContext,
    code,
    ...(effectiveStatus !== undefined ? { status: effectiveStatus } : {}),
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
  const db = resolveClient(deps);
  const { data, error, status, hasError } = readDbResponse(
    await runDbQuery(() => db.rpc(rpcName, {}), errorSubject),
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

  const db = resolveClient(deps);
  const { data, error, status, hasError } = readDbResponse(
    await runDbQuery(
      () => db.rpc(rpcName, { p_provider_type: cleanType }),
      errorSubject
    ),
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
  cleanSlugs.sort();

  const db = resolveClient(deps);
  const {
    data: catRows,
    error: catError,
    status: catStatus,
    hasError: hasCatError,
  } = readDbResponse(
    await runDbQuery(
      () =>
        db
          .from('categories')
          .select('id, slug')
          .in('slug', [orgCategorySlug, sourceCategorySlug])
          .order('id', { ascending: true }),
      'provider service counts'
    ),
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
      await runDbQuery(
        () =>
          db
            .from('items')
            .select('id, slug')
            .eq('status', 'published')
            .eq('category_id', orgCategoryId)
            .in('slug', chunk)
            .order('id', { ascending: true }),
        'provider service counts'
      ),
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
  providerItemIds.sort();

  const plansByProvider = new Map<string, Set<string>>();
  const allSourceIds = new Set<string>();
  for (let i = 0; i < providerItemIds.length; i += PROVIDER_COUNT_CHUNK_SIZE) {
    const chunk = providerItemIds.slice(i, i + PROVIDER_COUNT_CHUNK_SIZE);
    let pageCompleted = false;
    for (let page = 0; page < PROVIDER_REL_MAX_PAGES; page++) {
      const from = page * PROVIDER_REL_PAGE_SIZE;
      const to = from + PROVIDER_REL_PAGE_SIZE - 1;
      const { data, error, status, hasError } = readDbResponse(
        await runDbQuery(
          () =>
            db
              .from('item_relations')
              .select('target_item_id, source_item_id')
              .eq('relation_type', 'provided_by')
              .eq('status', 'published')
              .in('target_item_id', chunk)
              .order('target_item_id', { ascending: true })
              .order('source_item_id', { ascending: true })
              .order('id', { ascending: true })
              .range(from, to),
          'provider service counts'
        ),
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

      if (rows.length < PROVIDER_REL_PAGE_SIZE) {
        pageCompleted = true;
        break;
      }
    }

    if (!pageCompleted) {
      log.error('provider service count relations exceeded pagination cap', {
        orgCategorySlug,
        chunkSize: chunk.length,
        maxPages: PROVIDER_REL_MAX_PAGES,
        pageSize: PROVIDER_REL_PAGE_SIZE,
      });
      throw new RateDataUnavailableError('provider service counts', {
        message: `Provider service relations pagination exceeded ${PROVIDER_REL_MAX_PAGES} pages`,
      });
    }
  }

  if (allSourceIds.size === 0) return emptyNullProtoRecord();

  const publishedSourceIds = new Set<string>();
  const candidateSources: string[] = [];
  for (const sourceId of allSourceIds) {
    appendItem(candidateSources, sourceId);
  }
  candidateSources.sort();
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
      await runDbQuery(
        () =>
          db
            .from('items')
            .select('id, category_id')
            .eq('status', 'published')
            .eq('category_id', sourceCategoryId)
            .in('id', sourceChunk)
            .order('id', { ascending: true }),
        'provider service counts'
      ),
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
