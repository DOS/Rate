import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { MAX_VALID_VND_PRICE, type MerchantOffer } from '@/lib/rate-api';
import {
  computeProductRadarSignal,
  getCachedMasterProductBySlug,
  getCachedMasterProductOffers,
  getMasterProductOffersBatch,
  getRateClient,
} from '@/server/rate';
import { resolveWatchlistSlugResult } from '@/server/rate/item-compare';
import { getCachedCategorySlugById } from '@/server/rate/item-route';
import { EMPTY_RADAR_SIGNAL, radarExportFields } from '@/lib/deal-radar';
import {
  buildLocalizedDisplayNames,
  formatProductDisplayTitle,
} from '@/lib/product-display-title';
import { parseApiDisplayLocale } from '../display-name';
import {
  PUBLIC_API_CORS_HEADERS,
  countPlausibleInStockOffers,
  jsonApiError,
  parseFiniteDecimalInput,
  parseWatchlistSlugsParam,
  resolveWatchlistMasterPriceBounds,
  selectBestOfferFromListings,
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  authenticateRateRequest,
  isMissingRpcError,
  mapRpcRejection,
  type RpcRejection,
} from '@/server/rate/request-auth';
import { createLogger, serializeError } from '@/lib/logger';
import {
  getMasterProductCategorySlug,
  getMasterProductHref,
  isCanonicalCategorySlug,
  isNonRetailCategoryOrEntity,
  resolveListingPriceCurrency,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-core';
import { sanitizeCurrencyPriceValue } from '@/lib/locale-format';
import {
  HAS_CONTROL_CHAR_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

const log = createLogger('api.watchlist');

const RESOLVABLE_ITEM_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const ZERO_ONLY_SLUG_RE = /^0+$/;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const CANDIDATE_ITEM_HREF_RE = /^\/[a-z][a-z0-9-]*\/[^/?#\s]+$/;
const PRICE_ALERT_SLUG_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_HTTP_STATUS_STRING_LENGTH = 16;
const STRICT_HTTP_STATUS_STRING_RE = /^ *(?:0|[1-5]\d{2}) *$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}
const UNSAFE_ITEM_SLUG_TOKENS = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'none',
  'n/a',
  'na',
  'false',
  'true',
  '__proto__',
  'constructor',
  'prototype',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);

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

function readOwnDenseElements<T>(list: unknown): T[] {
  if (!safeIsArray(list)) return [];
  const length = safeArrayLength(list);
  if (length === 0) return [];
  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(list);
  } catch {
    return [];
  }
  const indices: number[] = [];
  for (let i = 0; i < ownNames.length; i += 1) {
    const key = ownNames[i];
    if (typeof key !== 'string' || !ARRAY_INDEX_RE.test(key)) continue;
    const index = Number.parseInt(key, 10);
    if (Number.isSafeInteger(index) && index >= 0 && index < length) {
      appendItem(indices, index);
    }
  }
  indices.sort((a, b) => a - b);
  const out: T[] = [];
  for (let i = 0; i < indices.length; i += 1) {
    const index = indices[i];
    if (index === undefined) continue;
    try {
      if (Object.hasOwn(list, index)) {
        appendItem(out, (list as readonly T[])[index] as T);
      }
    } catch {
      // Skip throwing element getter
    }
  }
  return out;
}

function readOwnProperty(
  record: Record<string, unknown>,
  key: string
): unknown {
  if (isUnsafeKey(key)) return undefined;
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function hasUnsafeOwnKey(record: object): boolean {
  let ownKeys: Array<string | symbol>;
  try {
    ownKeys = Reflect.ownKeys(record);
  } catch {
    return true;
  }
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (typeof key === 'string' && isUnsafeKey(key)) {
      return true;
    }
  }
  return false;
}

function safeIsAccessiblePlainRecord(
  value: unknown,
  options?: { readonly allowUnsafeOwnKeys?: boolean }
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  let ownKeys: Array<string | symbol>;
  try {
    ownKeys = Reflect.ownKeys(value);
  } catch {
    return false;
  }
  if (!options?.allowUnsafeOwnKeys) {
    for (let i = 0; i < ownKeys.length; i += 1) {
      const key = ownKeys[i];
      if (typeof key === 'string' && isUnsafeKey(key)) {
        return false;
      }
    }
  }
  return true;
}

function safeIsAccessibleErrorObject(
  value: unknown
): value is Record<string, unknown> | Error {
  if (safeIsAccessiblePlainRecord(value)) {
    return true;
  }
  if (!safeIsError(value)) {
    return false;
  }
  return !hasUnsafeOwnKey(value);
}

function cloneSafePlainRecord(value: unknown): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  if (!isPlainRecord(value)) return out;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (typeof key !== 'string' || isUnsafeKey(key)) continue;
    try {
      if (Object.hasOwn(value, key)) {
        setOwnProperty(out, key, value[key]);
      }
    } catch {
      // Skip throwing property getter
    }
  }
  return out;
}

function isResolvableWatchlistItemSlug(slug: unknown): slug is string {
  return (
    typeof slug === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(slug) &&
    RESOLVABLE_ITEM_SLUG_REGEX.test(slug) &&
    !ZERO_ONLY_SLUG_RE.test(slug) &&
    !slug.endsWith('.') &&
    !slug.includes('..') &&
    !isUnsafeKey(slug) &&
    !(slug in Object.prototype) &&
    !UNSAFE_ITEM_SLUG_TOKENS.has(slug.toLowerCase())
  );
}

function tryReadOwnProp(
  obj: unknown,
  key: string
): { ok: true; present: boolean; value: unknown } | { ok: false } {
  if (!obj || typeof obj !== 'object' || safeIsArray(obj) || isUnsafeKey(key)) {
    return { ok: false };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    const hasValue = Object.hasOwn(desc, 'value');
    const hasGetter =
      Object.hasOwn(desc, 'get') && typeof desc.get === 'function';
    if (!hasValue && !hasGetter) {
      return { ok: false };
    }
    return {
      ok: true,
      present: true,
      value: hasValue ? desc.value : (obj as Record<string, unknown>)[key],
    };
  } catch {
    return { ok: false };
  }
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return { ok: false, status: null };
  }
  if (Object.is(raw, -0)) {
    return { ok: false, status: null };
  }
  if (raw === 0) {
    return { ok: true, status: 0 };
  }
  if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
    return { ok: false, status: null };
  }
  return { ok: true, status: raw };
}

function parseErrorHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    return parseEnvelopeHttpStatus(raw);
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > MAX_HTTP_STATUS_STRING_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw) ||
      !STRICT_HTTP_STATUS_STRING_RE.test(raw)
    ) {
      return { ok: false, status: null };
    }
    return { ok: true, status: Number(raw.trim()) };
  }
  return { ok: false, status: null };
}

function parseCategoryLookupEnvelope(
  rawResponse: unknown
): { ok: true; slug: string | undefined } | { ok: false } {
  if (!safeIsAccessiblePlainRecord(rawResponse)) {
    return { ok: false };
  }
  const statusProp = tryReadOwnProp(rawResponse, 'status');
  const errorProp = tryReadOwnProp(rawResponse, 'error');
  const dataProp = tryReadOwnProp(rawResponse, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    return { ok: false };
  }
  if (!dataProp.present) {
    return { ok: false };
  }
  const parsedStatus = parseEnvelopeHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return { ok: false };
  }
  const status = parsedStatus.status;
  if (errorProp.value !== null && errorProp.value !== undefined) {
    return { ok: false };
  }
  if (
    status !== null &&
    (status < 200 || status >= 300 || status === 204 || status === 205)
  ) {
    return { ok: false };
  }
  const data = dataProp.value;
  if (data === null) {
    return { ok: true, slug: undefined };
  }
  if (!safeIsAccessiblePlainRecord(data)) {
    return { ok: false };
  }
  const slugProp = tryReadOwnProp(data, 'slug');
  if (!slugProp.ok) {
    return { ok: false };
  }
  return {
    ok: true,
    slug: typeof slugProp.value === 'string' ? slugProp.value : undefined,
  };
}

async function resolveWatchlistItemCategorySlugs(
  categoryIds: readonly string[]
): Promise<{
  slugs: Map<string, CanonicalCategorySlug | false>;
  degraded: boolean;
}> {
  const out = new Map<string, CanonicalCategorySlug | false>();
  const denseIds = readOwnDenseElements<string>(categoryIds);
  if (denseIds.length === 0) return { slugs: out, degraded: false };
  let degraded = false;
  let cachedById: ReadonlyMap<string, string>;
  try {
    const rawMap = await getCachedCategorySlugById();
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
    for (const id of denseIds) {
      if (typeof id === 'string') out.set(id, false);
    }
    return { slugs: out, degraded: true };
  }
  await Promise.all(
    denseIds.map(async (id) => {
      if (typeof id !== 'string') return;
      let rawSlug: unknown;
      try {
        rawSlug = cachedById.get(id);
      } catch {
        degraded = true;
        rawSlug = undefined;
      }
      if (rawSlug === undefined) {
        try {
          const rawResponse: unknown = await getRateClient()
            .from('categories')
            .select('slug')
            .eq('id', id)
            .maybeSingle();
          const parsed = parseCategoryLookupEnvelope(rawResponse);
          if (!parsed.ok) {
            degraded = true;
            out.set(id, false);
            return;
          }
          rawSlug = parsed.slug;
        } catch {
          degraded = true;
          out.set(id, false);
          return;
        }
      }
      const norm =
        typeof rawSlug === 'string'
          ? sanitizeLoneSurrogates(rawSlug)
              .replace(CONTROL_CHARS_GLOBAL_RE, '')
              .trim()
              .toLowerCase()
          : '';
      out.set(id, isCanonicalCategorySlug(norm) ? norm : false);
    })
  );
  return { slugs: out, degraded };
}

const WATCHLIST_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

const WATCHLIST_POST_HEADERS: Record<string, string> = {
  ...WATCHLIST_CORS_HEADERS,
  'Cache-Control': 'private, no-store',
};

function buildWatchlist429Headers(): Record<string, string> {
  const headers: Record<string, string> = { ...WATCHLIST_POST_HEADERS };
  delete headers['RateLimit-Limit'];
  delete headers['RateLimit-Remaining'];
  delete headers['RateLimit-Reset'];
  delete headers['RateLimit-Policy'];
  headers['Retry-After'] = '60';
  headers['X-Content-Type-Options'] = 'nosniff';
  headers['Cache-Control'] = 'private, no-store';
  headers['Access-Control-Expose-Headers'] = 'Retry-After';
  return headers;
}

const WATCHLIST_GET_ERROR_HEADERS: Record<string, string> = {
  ...WATCHLIST_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

export function resolveWatchlistMerchantCount(
  rawMerchantCount: unknown,
  plausibleInStockOffersCount: number,
  currentMinPrice?: number
): number {
  if (
    typeof currentMinPrice === 'number' &&
    (!Number.isFinite(currentMinPrice) || currentMinPrice <= 0)
  ) {
    return 0;
  }
  const safeOffersCount =
    typeof plausibleInStockOffersCount === 'number' &&
    Number.isFinite(plausibleInStockOffersCount) &&
    plausibleInStockOffersCount > 0
      ? normalizeZero(Math.min(10_000, Math.floor(plausibleInStockOffersCount)))
      : 0;
  if (
    typeof rawMerchantCount === 'number' ||
    (typeof rawMerchantCount === 'string' &&
      !HAS_LONE_SURROGATE_RE.test(rawMerchantCount))
  ) {
    const n = parseFiniteDecimalInput(rawMerchantCount);
    if (Number.isFinite(n) && n >= 0) {
      const floored = normalizeZero(Math.min(10_000, Math.floor(n)));
      if (floored > 0 || safeOffersCount === 0) {
        return floored;
      }
    }
  }
  return safeOffersCount;
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: WATCHLIST_CORS_HEADERS,
  });
}

// SQLSTATEs raised deliberately by rate.upsert_price_alert
// (DOS-Me 20261017130000_rate_price_alert_auth_gate.sql).
const RPC_REJECTIONS: Record<string, RpcRejection> = Object.assign(
  Object.create(null) as Record<string, RpcRejection>,
  {
    // the body is validated above, so this is the missing confirmed email
    '22023': {
      status: 422,
      code: 'EMAIL_NOT_VERIFIED',
      error: 'Tài khoản cần có email đã xác minh để nhận cảnh báo giá.',
    },
    P0002: {
      status: 404,
      code: 'NOT_FOUND',
      error: 'Không tìm thấy sản phẩm.',
    },
    // not signed in, a Supabase anonymous sign-in, or another user's alert
    '42501': {
      status: 403,
      code: 'FORBIDDEN',
      error: 'Bạn cần đăng nhập bằng tài khoản thật để lưu cảnh báo giá.',
    },
    // more than 100 active alerts
    '54000': {
      status: 429,
      code: 'RATE_LIMITED',
      error: 'Bạn đã có quá 100 cảnh báo giá đang hoạt động.',
    },
  }
);

const RPC_GATEWAY_OUTAGE_STATUSES: ReadonlySet<number> = new Set([0, 408, 429]);

const RPC_NESTED_OUTAGE_STATUSES: ReadonlySet<number> = new Set([
  0, 401, 403, 408, 429,
]);

function isOuterOutageStatus(status: number | null): boolean {
  return (
    status !== null &&
    (RPC_GATEWAY_OUTAGE_STATUSES.has(status) || (status >= 501 && status < 600))
  );
}

function isStrictNestedOutageStatus(status: number | null): boolean {
  return (
    status !== null &&
    (RPC_NESTED_OUTAGE_STATUSES.has(status) || (status >= 501 && status < 600))
  );
}

function isAllowedRejectionStatus(
  status: number | null,
  rejectionCode: string
): boolean {
  return (
    status === null ||
    status === 400 ||
    status === 500 ||
    (status === 403 && rejectionCode === 'FORBIDDEN') ||
    (status === 404 && rejectionCode === 'NOT_FOUND') ||
    (status === 413 && rejectionCode === 'RATE_LIMITED')
  );
}

type ValidatedPriceAlertRpcEnvelope =
  | { readonly kind: 'ok'; readonly data: Record<string, unknown> }
  | { readonly kind: 'missing_rpc' }
  | { readonly kind: 'rejected'; readonly rejection: RpcRejection }
  | {
      readonly kind: 'outage';
      readonly status: number | null;
      readonly code?: string;
      readonly message?: string;
    }
  | {
      readonly kind: 'persist_failed';
      readonly status: number | null;
      readonly code?: string;
      readonly message?: string;
    };

function tryCloneSafePlainRecord(
  value: Record<string, unknown>
): { ok: true; record: Record<string, unknown> } | { ok: false } {
  let ownKeys: Array<string | symbol>;
  try {
    ownKeys = Reflect.ownKeys(value);
  } catch {
    return { ok: false };
  }
  const out = Object.create(null) as Record<string, unknown>;
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (key === undefined) continue;
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      return { ok: false };
    }
    if (!desc) {
      return { ok: false };
    }
    const hasValue = Object.hasOwn(desc, 'value');
    const hasGetter =
      Object.hasOwn(desc, 'get') && typeof desc.get === 'function';
    if (!hasValue && !hasGetter) {
      return { ok: false };
    }
    if (typeof key !== 'string' || isUnsafeKey(key)) continue;
    if (!Object.hasOwn(desc, 'enumerable') || desc.enumerable !== true) {
      continue;
    }
    try {
      setOwnProperty(out, key, hasValue ? desc.value : value[key]);
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, record: out };
}

function validatePriceAlertRpcEnvelope(
  raw: unknown
): ValidatedPriceAlertRpcEnvelope {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return {
      kind: 'persist_failed',
      status: null,
      message: 'Malformed PostgREST RPC response envelope',
    };
  }
  const statusProp = tryReadOwnProp(raw, 'status');
  const errorProp = tryReadOwnProp(raw, 'error');
  const dataProp = tryReadOwnProp(raw, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    return {
      kind: 'persist_failed',
      status: null,
      message: 'Unreadable PostgREST RPC response envelope',
    };
  }
  if (!dataProp.present && !errorProp.present) {
    return {
      kind: 'persist_failed',
      status: null,
      message: 'Empty PostgREST RPC response envelope',
    };
  }
  const parsedStatus = parseEnvelopeHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return {
      kind: 'persist_failed',
      status: null,
      message: 'Invalid PostgREST RPC HTTP status',
    };
  }
  const status = parsedStatus.status;
  const rawError = errorProp.present ? errorProp.value : null;
  const hasError = rawError !== null && rawError !== undefined;

  // Reject gateway/transport/server outages (0, 408, 429, 501-599) as 503 before
  // interpreting SQLSTATEs or PGRST202, so spoofed error codes cannot mask an outage.
  if (isOuterOutageStatus(status)) {
    let outageCode: string | undefined;
    let outageMessage: string | undefined;
    if (hasError && safeIsAccessibleErrorObject(rawError)) {
      const codeProp = tryReadOwnProp(rawError, 'code');
      const msgProp = tryReadOwnProp(rawError, 'message');
      if (codeProp.ok && typeof codeProp.value === 'string') {
        outageCode = codeProp.value;
      }
      if (msgProp.ok && typeof msgProp.value === 'string') {
        outageMessage = msgProp.value;
      }
    }
    return {
      kind: 'outage',
      status,
      code: outageCode,
      message: outageMessage ?? `PostgREST RPC outage (HTTP ${status})`,
    };
  }

  if (hasError) {
    if (!safeIsAccessibleErrorObject(rawError)) {
      return {
        kind: 'persist_failed',
        status,
        message: 'Malformed PostgREST RPC error object',
      };
    }

    const codeProp = tryReadOwnProp(rawError, 'code');
    const msgProp = tryReadOwnProp(rawError, 'message');
    const errStatusProp = tryReadOwnProp(rawError, 'status');
    if (!codeProp.ok || !msgProp.ok || !errStatusProp.ok) {
      return {
        kind: 'persist_failed',
        status,
        message: 'Unreadable PostgREST RPC error object',
      };
    }

    const errorCode =
      typeof codeProp.value === 'string' ? codeProp.value : undefined;
    const errorMessage =
      typeof msgProp.value === 'string' ? msgProp.value : undefined;

    let nestedStatus: number | null = null;
    if (errStatusProp.present) {
      const parsedErrStatus = parseErrorHttpStatus(errStatusProp.value);
      if (!parsedErrStatus.ok) {
        return {
          kind: 'persist_failed',
          status,
          code: errorCode,
          message: 'Invalid PostgREST RPC error.status',
        };
      }
      nestedStatus = parsedErrStatus.status;
    }

    // Fail closed on contradictory non-zero < 400 outer or nested statuses
    // when an error object is present (e.g. 2xx + error).
    if (
      (status !== null && status < 400) ||
      (nestedStatus !== null && nestedStatus > 0 && nestedStatus < 400)
    ) {
      return {
        kind: 'persist_failed',
        status: status ?? nestedStatus,
        code: errorCode,
        message:
          errorMessage ?? 'Contradictory HTTP status on PostgREST RPC error',
      };
    }

    // Detect nested error.status outages (0, 401, 403, 408, 429, 501-599)
    // regardless of outer status (null, 400, 404, 500, etc.).
    if (isStrictNestedOutageStatus(nestedStatus)) {
      return {
        kind: 'outage',
        status: nestedStatus,
        code: errorCode,
        message: errorMessage ?? `PostgREST RPC outage (HTTP ${nestedStatus})`,
      };
    }

    const safeRpcError = Object.create(null) as {
      code?: string;
      message?: string;
    };
    if (errorCode !== undefined) {
      setOwnProperty(safeRpcError, 'code', errorCode);
    }
    if (errorMessage !== undefined) {
      setOwnProperty(safeRpcError, 'message', errorMessage);
    }

    // Preserve deliberate Postgres RAISE EXCEPTION rejections on PostgREST
    // HTTP 400/500 (plus 403 for 42501, 404 for P0002, 413 for 54000, and omitted status).
    if (
      status === null ||
      status === 400 ||
      status === 403 ||
      status === 404 ||
      status === 413 ||
      status === 500
    ) {
      const rejection = mapRpcRejection(safeRpcError, RPC_REJECTIONS);
      if (
        rejection &&
        isAllowedRejectionStatus(status, rejection.code) &&
        isAllowedRejectionStatus(nestedStatus, rejection.code)
      ) {
        return { kind: 'rejected', rejection };
      }
    }

    // Treat nested error.status === 500 as an outage when no deliberate SQLSTATE
    // rejection applies, preventing PGRST202 from returning 200 OK on outage.
    if (nestedStatus === 500) {
      return {
        kind: 'outage',
        status: 500,
        code: errorCode,
        message: errorMessage ?? 'PostgREST RPC outage (HTTP 500)',
      };
    }

    // Return persistedInCloud: false ONLY when PostgREST reports an explicit
    // missing-RPC error on a non-outage status (omitted, 404, or 400).
    if (
      isMissingRpcError(safeRpcError) &&
      (status === null || status === 404 || status === 400) &&
      (nestedStatus === null || nestedStatus === 404 || nestedStatus === 400)
    ) {
      return { kind: 'missing_rpc' };
    }

    return {
      kind: 'persist_failed',
      status,
      code: errorCode,
      message: errorMessage,
    };
  }

  // Error-less envelope must have an explicit 2xx (non-204/205) or omitted
  // status and a plain-record data payload.
  if (
    status !== null &&
    (status < 200 || status >= 300 || status === 204 || status === 205)
  ) {
    return {
      kind: 'persist_failed',
      status,
      message: `PostgREST RPC unexpected HTTP status ${status}`,
    };
  }

  if (
    !dataProp.present ||
    !safeIsAccessiblePlainRecord(dataProp.value, { allowUnsafeOwnKeys: true })
  ) {
    return {
      kind: 'persist_failed',
      status,
      message: 'PostgREST RPC response data is not a plain record',
    };
  }

  const cloned = tryCloneSafePlainRecord(dataProp.value);
  if (!cloned.ok) {
    return {
      kind: 'persist_failed',
      status,
      message: 'PostgREST RPC response data is unreadable',
    };
  }

  return { kind: 'ok', data: cloned.record };
}

/**
 * GET /api/v1/rate/watchlist?slugs=apple-iphone-16-128gb,apple-iphone-16-pro-max-256gb
 * Evaluates live deal status across all 10 platforms for a list of watched product slugs,
 * returning the lowest-price platform offer, multi-platform coverage metadata, and Deal Radar signal.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const locale = parseApiDisplayLocale(request);
    const rawSlugsParam = searchParams.get('slugs');
    const safeSlugsParam =
      typeof rawSlugsParam === 'string' &&
      HAS_LONE_SURROGATE_RE.test(rawSlugsParam)
        ? rawSlugsParam.replace(LONE_SURROGATE_GLOBAL_RE, '\uFFFD')
        : rawSlugsParam;
    const slugs = readOwnDenseElements<string>(
      parseWatchlistSlugsParam(safeSlugsParam, 20)
    ).filter(
      (slug) =>
        typeof slug === 'string' &&
        !isUnsafeKey(slug) &&
        !HAS_LONE_SURROGATE_RE.test(slug)
    );

    if (slugs.length === 0) {
      return NextResponse.json(
        {
          ok: true,
          count: 0,
          items: {},
        },
        {
          status: 200,
          headers: {
            ...WATCHLIST_CORS_HEADERS,
            'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
          },
        }
      );
    }

    // RATE_ITEM_MODEL on: an Item slug watches its size, or its default
    // size until one is chosen (`size_required`, DOS/Rate#1156); off: null.
    const itemTargets = new Map<
      string,
      {
        variantSlug: string;
        itemSlug: string;
        itemCategoryId: string | null;
        sizeRequired: boolean;
      }
    >();
    let slugResolutionDegraded = false;
    const masterEntries = await Promise.all(
      slugs.map(async (slug) => {
        const slugResult = await resolveWatchlistSlugResult(slug);
        if (slugResult.degraded) slugResolutionDegraded = true;
        const target = slugResult.target;
        if (target) itemTargets.set(slug, target);
        const master = await getCachedMasterProductBySlug(
          target?.variantSlug ?? slug
        );
        return master ? ([slug, master] as const) : null;
      })
    );
    const validMasterEntries = masterEntries.filter(
      (entry): entry is NonNullable<(typeof masterEntries)[number]> =>
        entry !== null
    );
    const itemCategoryIds = Array.from(
      new Set(
        Array.from(itemTargets.values())
          .map((t) => t.itemCategoryId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
      )
    );
    const retailMasterIds = validMasterEntries
      .filter(
        ([, master]) =>
          !isNonRetailCategoryOrEntity(
            getMasterProductCategorySlug(master),
            master.entity_type
          )
      )
      .map(([, master]) => master.id);
    const [offersByMaster, itemCategorySlugsResult] = await Promise.all([
      retailMasterIds.length > 0
        ? getMasterProductOffersBatch(retailMasterIds)
        : Promise.resolve(new Map<string, MerchantOffer[]>()),
      resolveWatchlistItemCategorySlugs(itemCategoryIds),
    ]);
    const itemCategorySlugs = itemCategorySlugsResult.slugs;
    const isDegraded =
      slugResolutionDegraded || itemCategorySlugsResult.degraded;

    const entries = validMasterEntries.map(([slug, master]) => {
      const target = itemTargets.get(slug);
      const isNonRetail = isNonRetailCategoryOrEntity(
        getMasterProductCategorySlug(master),
        master.entity_type
      );
      const offers = isNonRetail
        ? []
        : readOwnDenseElements<MerchantOffer>(offersByMaster.get(master.id));
      const { bestOffer, offerPlatforms } = selectBestOfferFromListings(offers);
      const plausibleOfferCount = countPlausibleInStockOffers(offers);
      const radarSignal = isNonRetail
        ? EMPTY_RADAR_SIGNAL
        : computeProductRadarSignal(master, offers);
      const { currentMinPrice: rawMinPrice, currentMaxPrice: rawMaxPrice } =
        // The stored stats every page shows: in stock, no bait prices
        // (DOS/Rate#802, #1141).
        resolveWatchlistMasterPriceBounds(
          master,
          bestOffer?.price,
          MAX_VALID_VND_PRICE,
          offers
        );
      const currentMinPrice = normalizeZero(rawMinPrice);
      const currentMaxPrice = normalizeZero(rawMaxPrice);
      // RATE_ITEM_MODEL on: point straight to the canonical Item page
      // (`/<category>/<item-slug>`) in the Item's own category (#1281, #1829)
      // with no `?v=` query parameter and zero 308 redirect hops; off,
      // unlinked, non-catalogue Item category, or unresolvable Item slug (#1768):
      // fall back to the master's own href.
      const resolvedItemCategory: CanonicalCategorySlug | null = target
        ? target.itemCategoryId === null
          ? getMasterProductCategorySlug(master)
          : (() => {
              const mapped = itemCategorySlugs.get(target.itemCategoryId);
              return typeof mapped === 'string' &&
                isCanonicalCategorySlug(mapped)
                ? mapped
                : null;
            })()
        : null;
      const candidateItemHref =
        target &&
        resolvedItemCategory &&
        isResolvableWatchlistItemSlug(target.itemSlug)
          ? getMasterProductHref({
              ...master,
              slug: target.itemSlug,
              category_id: null,
              metadata: {
                ...cloneSafePlainRecord(master.metadata),
                category_slug: resolvedItemCategory,
              },
            })
          : null;
      const productHref =
        candidateItemHref && CANDIDATE_ITEM_HREF_RE.test(candidateItemHref)
          ? candidateItemHref
          : getMasterProductHref(master);

      const itemCategorySlug =
        resolvedItemCategory ?? getMasterProductCategorySlug(master);
      const displayNames = buildLocalizedDisplayNames(master, {
        categorySlug: itemCategorySlug,
      });

      return [
        slug,
        {
          master_product_id: master.id,
          slug: master.slug,
          // The product page in its own category, so a saved item whose
          // stored path names another category links straight there (#1380).
          product_href: productHref,
          name: master.name,
          display_name: formatProductDisplayTitle(master, locale, {
            categorySlug: itemCategorySlug,
          }),
          ...(displayNames ? { display_names: displayNames } : {}),
          brand: master.brand,
          current_min_price: currentMinPrice,
          current_max_price: currentMaxPrice,
          merchant_count: resolveWatchlistMerchantCount(
            master.merchant_count,
            plausibleOfferCount,
            currentMinPrice
          ),
          platform_count: offerPlatforms.length,
          offer_platforms: offerPlatforms,
          expert_rating: master.expert_rating ?? null,
          ...(master.expert_score_origin
            ? { expert_score_origin: master.expert_score_origin }
            : {}),
          best_offer: bestOffer,
          deal_radar: radarExportFields(radarSignal),
          radar_signal: radarSignal,
          ...(target?.sizeRequired ? { size_required: true as const } : {}),
        },
      ] as const;
    });

    const items = Object.create(null) as Record<
      string,
      (typeof entries)[number][1]
    >;
    let itemCount = 0;
    for (const [slug, item] of entries) {
      if (isUnsafeKey(slug)) continue;
      setOwnProperty(items, slug, item);
      itemCount += 1;
    }

    const headers: Record<string, string> = isDegraded
      ? {
          ...WATCHLIST_CORS_HEADERS,
          'Cache-Control': 'no-store',
        }
      : {
          ...WATCHLIST_CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
        };

    return NextResponse.json(
      {
        ok: true,
        count: itemCount,
        items,
      },
      {
        status: 200,
        headers,
      }
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to fetch watchlist products',
      safeIsError(error) ? error : undefined,
      WATCHLIST_GET_ERROR_HEADERS
    );
  }
}

const PriceAlertBodySchema = z.object({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .max(160)
    .regex(PRICE_ALERT_SLUG_RE, 'Invalid product slug'),
  targetPrice: z.preprocess(
    (val) => {
      if (typeof val === 'number') return parseFiniteDecimalInput(val);
      if (typeof val === 'string' && !HAS_LONE_SURROGATE_RE.test(val)) {
        return parseFiniteDecimalInput(val);
      }
      return Number.NaN;
    },
    z
      .number()
      .finite()
      .positive('targetPrice must be greater than 0')
      .max(MAX_VALID_VND_PRICE)
      .transform((v) => normalizeZero(Math.round(v * 100) / 100))
  ),
  locale: z.enum(['vi', 'en']).catch('vi'),
});

/**
 * POST /api/v1/rate/watchlist
 * Register or update the signed-in user's Target Price Alert for a canonical master product.
 * Requires a Supabase access token (Authorization: Bearer) or same-origin @supabase/ssr cookie session.
 * The RPC runs as that user, so the alert is keyed to auth.uid() and notifications go to the account's
 * own email; the request body cannot choose the recipient.
 * Returns persistedInCloud: false only when rate.upsert_price_alert is not deployed yet.
 */
export async function POST(request: NextRequest) {
  try {
    const bodyRead = await readBoundedJsonBody(request);
    if (bodyRead.tooLarge)
      return payloadTooLargeResponse(WATCHLIST_POST_HEADERS);
    const rawBody: unknown = bodyRead.value;

    const auth = await authenticateRateRequest(
      request,
      'save a price alert',
      WATCHLIST_POST_HEADERS
    );
    if (!auth.ok) return auth.response;

    if (rawBody !== undefined && rawBody !== null && !isPlainRecord(rawBody)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid request body',
          code: 'INVALID_BODY',
        },
        { status: 400, headers: WATCHLIST_POST_HEADERS }
      );
    }
    const safeBodyInput = Object.create(null) as Record<string, unknown>;
    if (isPlainRecord(rawBody)) {
      if (hasUnsafeOwnKey(rawBody)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Invalid request body',
            code: 'INVALID_BODY',
          },
          { status: 400, headers: WATCHLIST_POST_HEADERS }
        );
      }
      const rawSlug = readOwnProperty(rawBody, 'slug');
      if (typeof rawSlug === 'string' && HAS_LONE_SURROGATE_RE.test(rawSlug)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Invalid product slug',
            code: 'INVALID_BODY',
          },
          { status: 400, headers: WATCHLIST_POST_HEADERS }
        );
      }
      if (rawSlug !== undefined) setOwnProperty(safeBodyInput, 'slug', rawSlug);
      const rawTargetPrice = readOwnProperty(rawBody, 'targetPrice');
      if (rawTargetPrice !== undefined) {
        setOwnProperty(safeBodyInput, 'targetPrice', rawTargetPrice);
      }
      const rawLocale = readOwnProperty(rawBody, 'locale');
      if (
        typeof rawLocale === 'string' &&
        !HAS_LONE_SURROGATE_RE.test(rawLocale)
      ) {
        setOwnProperty(safeBodyInput, 'locale', rawLocale);
      }
    }

    const parsed = PriceAlertBodySchema.safeParse(safeBodyInput);
    if (!parsed.success) {
      return NextResponse.json(
        {
          ok: false,
          error: parsed.error.issues[0]?.message || 'Invalid request body',
          code: 'INVALID_BODY',
        },
        { status: 400, headers: WATCHLIST_POST_HEADERS }
      );
    }
    const { slug: requestedSlug, targetPrice, locale } = parsed.data;

    // RATE_ITEM_MODEL on: alerts stay per size (Q5). An Item with several
    // sizes needs one chosen first (DOS/Rate#1156); off: the slug as sent.
    const itemTargetResult = await resolveWatchlistSlugResult(requestedSlug);
    if (itemTargetResult.degraded) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Product lookup is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        },
        { status: 503, headers: WATCHLIST_POST_HEADERS }
      );
    }
    const itemTarget = itemTargetResult.target;
    if (itemTarget?.sizeRequired) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Choose a size before setting a price alert',
          code: 'SIZE_REQUIRED',
        },
        { status: 422, headers: WATCHLIST_POST_HEADERS }
      );
    }
    const slug = itemTarget?.variantSlug ?? requestedSlug;

    const masterProduct = await getCachedMasterProductBySlug(slug);
    if (!masterProduct) {
      return NextResponse.json(
        { ok: false, error: `Master product not found for slug: ${slug}` },
        { status: 404, headers: WATCHLIST_POST_HEADERS }
      );
    }

    const itemCategorySlug = getMasterProductCategorySlug(masterProduct);
    if (
      isNonRetailCategoryOrEntity(itemCategorySlug, masterProduct.entity_type)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Price alerts are not supported for non-retail place or organization entities',
          code: 'NON_RETAIL_ENTITY',
        },
        { status: 422, headers: WATCHLIST_POST_HEADERS }
      );
    }

    const rawOffers = await getCachedMasterProductOffers(masterProduct.id);
    const offers = readOwnDenseElements<MerchantOffer>(rawOffers);
    const { bestOffer, offerPlatforms } = selectBestOfferFromListings(offers);
    const radarSignal = computeProductRadarSignal(masterProduct, offers);
    const itemCurrency = resolveListingPriceCurrency({
      categorySlug: itemCategorySlug,
      master: masterProduct,
      offers,
    });
    const normalizedTargetPrice = normalizeZero(
      sanitizeCurrencyPriceValue(targetPrice, itemCurrency)
    );
    if (!Number.isFinite(normalizedTargetPrice) || normalizedTargetPrice <= 0) {
      return NextResponse.json(
        {
          ok: false,
          error: 'targetPrice must be greater than 0',
          code: 'INVALID_BODY',
        },
        { status: 400, headers: WATCHLIST_POST_HEADERS }
      );
    }
    const { currentMinPrice: rawMinPrice } = resolveWatchlistMasterPriceBounds(
      masterProduct,
      bestOffer?.price,
      MAX_VALID_VND_PRICE,
      offers
    );
    const currentMinPrice = normalizeZero(rawMinPrice);
    const isReached =
      currentMinPrice > 0 && currentMinPrice <= normalizedTargetPrice;

    let rawRpcResult: unknown;
    try {
      rawRpcResult = await auth.rateClient.rpc('upsert_price_alert', {
        p_product_slug: slug,
        p_target_price: normalizedTargetPrice,
        // The RPC keys signed-in callers by auth.uid(); the fingerprint is not used for them.
        p_client_fingerprint: `user:${auth.userId}`,
        p_subscriber_email: auth.email ?? undefined,
        p_locale: locale,
      });
    } catch (rpcError) {
      try {
        log.error('upsert_price_alert threw', {
          error: serializeError(
            safeIsError(rpcError) ? rpcError : 'non-error throw'
          ),
        });
      } catch {
        // Ignore logger failure on adversarial error objects
      }
      return NextResponse.json(
        {
          ok: false,
          error: 'Price alert service is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        },
        { status: 503, headers: WATCHLIST_POST_HEADERS }
      );
    }

    const validatedRpc = validatePriceAlertRpcEnvelope(rawRpcResult);

    if (validatedRpc.kind === 'rejected') {
      const { rejection } = validatedRpc;
      return NextResponse.json(
        { ok: false, error: rejection.error, code: rejection.code },
        {
          status: rejection.status,
          headers:
            rejection.status === 429
              ? buildWatchlist429Headers()
              : WATCHLIST_POST_HEADERS,
        }
      );
    }

    if (validatedRpc.kind === 'outage') {
      log.error('upsert_price_alert unavailable', {
        status: validatedRpc.status ?? undefined,
        code: validatedRpc.code,
        message: validatedRpc.message,
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Price alert service is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        },
        { status: 503, headers: WATCHLIST_POST_HEADERS }
      );
    }

    if (validatedRpc.kind === 'persist_failed') {
      log.error('upsert_price_alert failed', {
        status: validatedRpc.status ?? undefined,
        code: validatedRpc.code,
        message: validatedRpc.message,
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not save the price alert',
          code: 'PERSIST_FAILED',
        },
        { status: 502, headers: WATCHLIST_POST_HEADERS }
      );
    }

    if (validatedRpc.kind === 'ok') {
      const responseData = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(validatedRpc.data)) {
        if (isUnsafeKey(key)) continue;
        setOwnProperty(responseData, key, validatedRpc.data[key]);
      }
      setOwnProperty(responseData, 'best_offer', bestOffer);
      setOwnProperty(responseData, 'offer_platforms', offerPlatforms);
      setOwnProperty(
        responseData,
        'deal_radar',
        radarExportFields(radarSignal)
      );
      setOwnProperty(responseData, 'radar_signal', radarSignal);
      return NextResponse.json(
        {
          ok: true,
          persistedInCloud: true,
          data: responseData,
        },
        { status: 200, headers: WATCHLIST_POST_HEADERS }
      );
    }

    // rate.upsert_price_alert is not deployed in this environment yet: report the live
    // status and say plainly that nothing was stored.
    return NextResponse.json(
      {
        ok: true,
        persistedInCloud: false,
        data: {
          master_product_id: masterProduct.id,
          slug: masterProduct.slug,
          name: masterProduct.name,
          target_price: normalizeZero(targetPrice),
          current_min_price: currentMinPrice,
          is_reached: isReached,
          best_offer: bestOffer,
          offer_platforms: offerPlatforms,
          deal_radar: radarExportFields(radarSignal),
          radar_signal: radarSignal,
          updated_at: new Date().toISOString(),
        },
      },
      { status: 200, headers: WATCHLIST_POST_HEADERS }
    );
  } catch (error) {
    try {
      log.error('POST failed', {
        error: serializeError(safeIsError(error) ? error : String(error)),
      });
    } catch {
      // Ignore logger failure on adversarial error objects
    }
    return jsonApiError(
      500,
      'Internal server error',
      safeIsError(error) ? error : undefined,
      WATCHLIST_POST_HEADERS
    );
  }
}
