import 'server-only';
import {
  applyCategorySpecTemplate,
  getCategorySpecTemplate,
  implausiblyLowOfferIds,
  isImplausiblyLowPrice,
  isNonNewListingTitle,
  isOfferImplausiblyLowAgainstInStock,
  minimumListingPriceVnd,
  normalizeOfferId,
  plausibleOffers,
} from '@repo/shared-data/rules';
import type { Database } from '@repo/shared-data';
import {
  MAX_VALID_VND_PRICE,
  extractProductKeywordFromUrl,
  fetchMerchantBaitReportSummaries,
  getMasterProductBySlug,
  getMasterProductCategorySlug,
  getMasterProductOffers,
  getMasterProductPriceHistory,
  getMasterProductReviews,
  getMasterProductReviewSummary,
  getMasterProducts,
  getMerchantsList,
  getRateClient,
  getCategorySlugMap,
  attachMasterProductsExpertScoreOrigins,
  normalizeMasterProductRow,
  parseEcommerceUrlOrQuery,
  RateDataUnavailableError,
  sanitizeAnPhatItemId,
  stripEcommerceNoiseTokens,
  type CanonicalCategorySlug,
  type MasterProduct,
  type MasterProductPriceHistorySummary,
  type MerchantOffer,
  type MerchantSummary,
  type ReviewAnalysisSummary,
  type UrlInspectionResult,
} from '../../lib/rate-api';
import {
  isOfferCurrent,
  isOfferNonNew,
  isOfferUnavailable,
} from '../../lib/product-market-stats';
import {
  formatListingPrice,
  formatPlainPercent,
  sanitizeCurrencyPriceValue,
} from '../../lib/locale-format';
import {
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isServiceCategorySlug,
  resolveListingPriceCurrency,
  resolveMerchantPricingRisk,
} from '../../lib/rate-domain-core';
import { parseFiniteDecimalInput } from './api-handler';
import { sanitizeMerchantLogoUrl } from '../../lib/merchant-logo';
import { extractMerchantBaitSignal } from '../../lib/merchant-bait-signals';
import {
  computeProductStandingInCategory,
  type ProductLeaderboardBadgeInfo,
} from '../../lib/leaderboard-engine';
import {
  computeProductRadarSignal,
  hasDeepDiscountSellerEvidence,
} from './deals';
import type { RadarSignal } from '../../lib/deal-radar';
import { createLogger } from '@/lib/logger';
import { rankModelCandidates } from '@/lib/model-match';
import {
  chooseItemVariant,
  itemProductPath,
  resolveListingItemContext,
  resolveVariantItemContext,
  toApiItem,
  type ApiItem,
  type ApiItemContext,
} from './item-api';
import { getItemSlugsFor } from './item-directory';
import { versusHref } from '../../lib/item-compare';
import { masterSiblingKeyPrefix } from '../../lib/product-variant-links';
import {
  HAS_CONTROL_CHAR_RE,
  appendItem,
  isPlainRecord,
  safeIsArray,
  safeIsError,
  setSafeOwnProperty,
} from '@/lib/client-guards';

const log = createLogger('server.extension');

const MAX_SAFE_OFFERS = 20_000;
const MAX_SAFE_COPY_DEPTH = 6;
const MAX_SAFE_STRING_LENGTH = 8_192;
const MAX_SAFE_TOKEN_LENGTH = 128;
const MAX_SAFE_NAME_LENGTH = 512;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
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
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function stripLoneSurrogates(value: string): string {
  return HAS_LONE_SURROGATE_RE.test(value)
    ? value.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : value;
}

function sanitizeBoundedString(
  value: unknown,
  maxLen = MAX_SAFE_STRING_LENGTH
): string | null {
  if (typeof value !== 'string') return null;
  const clipped = value.length > maxLen ? value.slice(0, maxLen) : value;
  return stripLoneSurrogates(clipped);
}

function normalizeFiniteNumber(value: number): number {
  return value === 0 ? 0 : value;
}

function safeGetOwn(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.hasOwn(record, key)
      ? (record as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function ownProp(record: unknown, key: string): unknown {
  return safeGetOwn(record, key);
}

function isRateDataUnavailable(
  error: unknown
): error is RateDataUnavailableError {
  try {
    return error instanceof RateDataUnavailableError;
  } catch {
    return false;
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
  if (isUnsafeObjectKey(key)) {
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

function extractPostgrestErrorDetails(rawError: unknown): {
  readonly code?: string;
  readonly message?: string;
} {
  if (isSafePlainRecord(rawError)) {
    const codeProp = safeReadOwnEnvelopeProp(rawError, 'code');
    const msgProp = safeReadOwnEnvelopeProp(rawError, 'message');
    const rawCode =
      codeProp.ok && codeProp.present ? codeProp.value : undefined;
    const rawMsg = msgProp.ok && msgProp.present ? msgProp.value : undefined;
    const code =
      typeof rawCode === 'string' && !HAS_CONTROL_CHAR_RE.test(rawCode)
        ? sanitizeBoundedString(rawCode, 64)
        : null;
    const message = sanitizeBoundedString(rawMsg, 512);
    return {
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
    };
  }
  if (safeIsError(rawError)) {
    try {
      const message = sanitizeBoundedString(rawError.message, 512);
      return message ? { message } : {};
    } catch {
      return {};
    }
  }
  if (typeof rawError === 'string') {
    const message = sanitizeBoundedString(rawError, 512);
    return message ? { message } : {};
  }
  return {};
}

function validatePostgrestEnvelopeStatus(
  rawStatus: unknown
):
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly status: number | undefined } {
  if (rawStatus === undefined) {
    return { ok: true, status: undefined };
  }
  if (
    typeof rawStatus !== 'number' ||
    Object.is(rawStatus, -0) ||
    !Number.isInteger(rawStatus)
  ) {
    return { ok: false, status: undefined };
  }
  if (rawStatus === 0) {
    return { ok: false, status: 0 };
  }
  if (rawStatus < 100 || rawStatus >= 600) {
    return { ok: false, status: undefined };
  }
  if (
    rawStatus < 200 ||
    rawStatus >= 300 ||
    rawStatus === 204 ||
    rawStatus === 205
  ) {
    return { ok: false, status: rawStatus };
  }
  return { ok: true, status: rawStatus };
}

const MAX_OUTAGE_PROTO_DEPTH = 32;
const MAX_OUTAGE_CAUSE_DEPTH = 4;
const MAX_OUTAGE_ERROR_CODE_LENGTH = 64;
const MAX_OUTAGE_ERROR_NAME_LENGTH = 64;
const MAX_OUTAGE_ERROR_MESSAGE_LENGTH = 1_024;
const MAX_OUTAGE_STATUS_STRING_LENGTH = 16;

const TRANSIENT_GATEWAY_HTTP_STATUSES = new Set<number>([502, 503, 504]);

const TRANSIENT_OUTAGE_ERROR_CODES = new Set<string>([
  'PGRST000',
  'PGRST001',
  'PGRST002',
  'PGRST003',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  '57014',
  '08001',
  '08006',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TRANSIENT_OUTAGE_ERROR_NAMES = new Set<string>([
  'AbortError',
  'TimeoutError',
]);

const TRANSIENT_NETWORK_MESSAGE_RE =
  /\b(?:AbortError|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|fetch failed)\b/i;

const CROWD_INGEST_UNAVAILABLE_MESSAGE =
  'Extension crowd ingest queue temporarily unavailable.';

function hasNonObjectProtoProp(obj: object, key: string): boolean {
  let cur: object | null = obj;
  let depth = 0;
  while (
    cur !== null &&
    cur !== Object.prototype &&
    depth < MAX_OUTAGE_PROTO_DEPTH
  ) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
    depth += 1;
  }
  return false;
}

function tryReadOutageErrorProp(
  obj: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (
    !obj ||
    typeof obj !== 'object' ||
    safeIsArray(obj) ||
    typeof key !== 'string' ||
    isUnsafeObjectKey(key)
  ) {
    return { ok: false };
  }
  try {
    if (Object.hasOwn(obj, key)) {
      return {
        ok: true,
        present: true,
        value: (obj as Record<string, unknown>)[key],
      };
    }
    const target = obj as object;
    if (!hasNonObjectProtoProp(target, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return {
      ok: true,
      present: true,
      value: (target as Record<string, unknown>)[key],
    };
  } catch {
    return { ok: false };
  }
}

function tryCheckRateDataUnavailableInstance(
  error: unknown
): { readonly ok: true; readonly matched: boolean } | { readonly ok: false } {
  try {
    return { ok: true, matched: error instanceof RateDataUnavailableError };
  } catch {
    return { ok: false };
  }
}

function isReadableOutageErrorObject(value: object): boolean {
  if (isPlainRecord(value)) {
    return true;
  }
  try {
    if (value instanceof Error) {
      return true;
    }
    if (typeof DOMException === 'function' && value instanceof DOMException) {
      return true;
    }
    const tag = Object.prototype.toString.call(value);
    return tag === '[object Error]' || tag === '[object DOMException]';
  } catch {
    return false;
  }
}

function parseOutageHttpStatus(
  raw: unknown
):
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false } {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (Object.is(raw, -0)) {
      return { ok: false };
    }
    if (raw === 0) {
      return { ok: true, status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > MAX_OUTAGE_STATUS_STRING_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false };
    }
    if (/^ *0 *$/.test(raw)) {
      return { ok: true, status: 0 };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false };
  }
  return { ok: false };
}

function isUnconfiguredSupabaseMessage(boundedLower: string): boolean {
  return (
    boundedLower.includes('supabase') && boundedLower.includes('not configured')
  );
}

function inspectCrowdIngestErrorObject(root: object):
  | {
      readonly ok: true;
      readonly isTransientOutage: boolean;
      readonly hasNonTransientCode: boolean;
      readonly hasReadableSignal: boolean;
      readonly status: number | undefined;
    }
  | { readonly ok: false } {
  const visited = new Set<object>();
  let cur: object | null = root;
  let depth = 0;
  let isTransientOutage = false;
  let hasNonTransientCode = false;
  let hasReadableSignal = false;
  let rootStatus: number | undefined;

  while (cur !== null && depth < MAX_OUTAGE_CAUSE_DEPTH) {
    if (visited.has(cur)) {
      break;
    }
    visited.add(cur);

    const instanceCheck = tryCheckRateDataUnavailableInstance(cur);
    if (!instanceCheck.ok) {
      return { ok: false };
    }
    if (!isReadableOutageErrorObject(cur)) {
      return { ok: false };
    }
    try {
      if (Object.hasOwn(cur, '__proto__')) {
        return { ok: false };
      }
    } catch {
      return { ok: false };
    }

    const nameProp = tryReadOutageErrorProp(cur, 'name');
    const codeProp = tryReadOutageErrorProp(cur, 'code');
    const messageProp = tryReadOutageErrorProp(cur, 'message');
    const detailsProp = tryReadOutageErrorProp(cur, 'details');
    const statusProp = tryReadOutageErrorProp(cur, 'status');
    const causeProp = tryReadOutageErrorProp(cur, 'cause');
    if (
      !nameProp.ok ||
      !codeProp.ok ||
      !messageProp.ok ||
      !detailsProp.ok ||
      !statusProp.ok ||
      !causeProp.ok
    ) {
      return { ok: false };
    }

    if (depth === 0 && statusProp.present && statusProp.value !== undefined) {
      const parsedStatus = parseOutageHttpStatus(statusProp.value);
      if (!parsedStatus.ok) {
        return { ok: false };
      }
      rootStatus = parsedStatus.status;
    }

    let normalizedCode = '';
    let hasOversizedCode = false;
    if (typeof codeProp.value === 'string') {
      if (codeProp.value.length <= MAX_OUTAGE_ERROR_CODE_LENGTH) {
        normalizedCode = codeProp.value.trim().toUpperCase();
      } else {
        hasOversizedCode = true;
      }
    }

    const nodeHasNonTransientCode =
      hasOversizedCode ||
      (normalizedCode.length > 0 &&
        !TRANSIENT_OUTAGE_ERROR_CODES.has(normalizedCode));

    if (depth === 0) {
      hasNonTransientCode = nodeHasNonTransientCode;
    }

    const normalizedName =
      typeof nameProp.value === 'string' &&
      nameProp.value.length <= MAX_OUTAGE_ERROR_NAME_LENGTH
        ? nameProp.value.trim()
        : '';
    const boundedMessage =
      typeof messageProp.value === 'string'
        ? messageProp.value.slice(0, MAX_OUTAGE_ERROR_MESSAGE_LENGTH)
        : '';
    const boundedDetails =
      typeof detailsProp.value === 'string'
        ? detailsProp.value.slice(0, MAX_OUTAGE_ERROR_MESSAGE_LENGTH)
        : '';

    if (
      depth === 0 &&
      (normalizedName.length > 0 ||
        boundedMessage.trim().length > 0 ||
        boundedDetails.trim().length > 0)
    ) {
      hasReadableSignal = true;
    }

    if (
      instanceCheck.matched ||
      normalizedName === 'RateDataUnavailableError' ||
      (normalizedName.length > 0 &&
        TRANSIENT_OUTAGE_ERROR_NAMES.has(normalizedName)) ||
      (normalizedCode.length > 0 &&
        TRANSIENT_OUTAGE_ERROR_CODES.has(normalizedCode)) ||
      (!nodeHasNonTransientCode &&
        ((boundedMessage.length > 0 &&
          (TRANSIENT_NETWORK_MESSAGE_RE.test(boundedMessage) ||
            isUnconfiguredSupabaseMessage(boundedMessage.toLowerCase()))) ||
          (boundedDetails.length > 0 &&
            TRANSIENT_NETWORK_MESSAGE_RE.test(boundedDetails))))
    ) {
      isTransientOutage = true;
    }

    if (causeProp.present && causeProp.value !== undefined) {
      if (causeProp.value === null) {
        break;
      }
      if (typeof causeProp.value === 'function') {
        return { ok: false };
      }
      if (typeof causeProp.value === 'object') {
        if (safeIsArray(causeProp.value)) {
          return { ok: false };
        }
        cur = causeProp.value;
        depth += 1;
        continue;
      }
    }
    break;
  }

  return {
    ok: true,
    isTransientOutage,
    hasNonTransientCode,
    hasReadableSignal,
    status: rootStatus,
  };
}

function isTransientCrowdIngestOutage(
  error: unknown,
  envelopeStatus?: number
): boolean {
  const validEnvelopeStatus =
    envelopeStatus === undefined
      ? undefined
      : typeof envelopeStatus === 'number' &&
          !Object.is(envelopeStatus, -0) &&
          Number.isInteger(envelopeStatus) &&
          (envelopeStatus === 0 ||
            (envelopeStatus >= 100 && envelopeStatus < 600))
        ? envelopeStatus
        : null;

  if (validEnvelopeStatus === null) {
    return false;
  }

  if (
    validEnvelopeStatus !== undefined &&
    validEnvelopeStatus !== 0 &&
    validEnvelopeStatus < 500
  ) {
    return false;
  }

  if (error === null || error === undefined) {
    return (
      validEnvelopeStatus !== undefined &&
      TRANSIENT_GATEWAY_HTTP_STATUSES.has(validEnvelopeStatus)
    );
  }

  if (typeof error !== 'object' || safeIsArray(error)) {
    return false;
  }

  const inspected = inspectCrowdIngestErrorObject(error);
  if (!inspected.ok) {
    return false;
  }

  const errStatus = inspected.status;
  if (errStatus !== undefined && errStatus !== 0 && errStatus < 500) {
    return false;
  }

  const effectiveStatus = errStatus ?? validEnvelopeStatus;
  if (
    effectiveStatus !== undefined &&
    TRANSIENT_GATEWAY_HTTP_STATUSES.has(effectiveStatus) &&
    !inspected.hasNonTransientCode
  ) {
    return true;
  }

  if (
    validEnvelopeStatus !== undefined &&
    TRANSIENT_GATEWAY_HTTP_STATUSES.has(validEnvelopeStatus) &&
    !inspected.hasNonTransientCode
  ) {
    return true;
  }

  if (effectiveStatus === 0) {
    return (
      inspected.isTransientOutage ||
      (!inspected.hasNonTransientCode && inspected.hasReadableSignal)
    );
  }

  return inspected.isTransientOutage;
}

type PostgrestEnvelopeResult =
  | {
      readonly ok: true;
      readonly data: unknown;
      readonly status: number | undefined;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'malformed_envelope'
        | 'unreadable_envelope'
        | 'error_payload'
        | 'invalid_status'
        | 'missing_data';
      readonly error: unknown;
      readonly status: number | undefined;
      readonly invalidStatus?: boolean;
    };

function readPostgrestEnvelope(raw: unknown): PostgrestEnvelopeResult {
  if (!isSafePlainRecord(raw)) {
    return {
      ok: false,
      reason: 'malformed_envelope',
      error: { message: 'Malformed database response envelope' },
      status: undefined,
    };
  }
  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    return {
      ok: false,
      reason: 'unreadable_envelope',
      error: { message: 'Unreadable database response envelope' },
      status: undefined,
    };
  }
  if (!dataProp.present && !errorProp.present) {
    return {
      ok: false,
      reason: 'malformed_envelope',
      error: { message: 'Empty database response envelope' },
      status: undefined,
    };
  }
  const rawError = errorProp.present ? errorProp.value : null;
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  const statusCheck = validatePostgrestEnvelopeStatus(rawStatus);
  const invalidStatus =
    rawStatus !== undefined && statusCheck.status === undefined;
  if (rawError !== null && rawError !== undefined) {
    return {
      ok: false,
      reason: 'error_payload',
      error: rawError,
      status: statusCheck.status,
      invalidStatus,
    };
  }
  if (!statusCheck.ok) {
    return {
      ok: false,
      reason: 'invalid_status',
      error: {
        message:
          statusCheck.status !== undefined
            ? `PostgREST HTTP ${statusCheck.status}`
            : 'Invalid database response HTTP status',
      },
      status: statusCheck.status,
    };
  }
  if (!dataProp.present) {
    return {
      ok: false,
      reason: 'missing_data',
      error: { message: 'Missing data property in database response envelope' },
      status: statusCheck.status,
    };
  }
  return {
    ok: true,
    data: dataProp.value,
    status: statusCheck.status,
  };
}

function readPlainPostgrestArray(
  data: unknown,
  maxItems = MAX_SAFE_OFFERS
): { readonly ok: true; readonly items: unknown[] } | { readonly ok: false } {
  if (!safeIsArray(data)) {
    return { ok: false };
  }
  let dataLen: number;
  let keys: string[];
  try {
    if (
      Object.getPrototypeOf(data) !== Array.prototype ||
      Object.hasOwn(data, '__proto__')
    ) {
      return { ok: false };
    }
    const rawLen: unknown = data.length;
    if (
      typeof rawLen !== 'number' ||
      Object.is(rawLen, -0) ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > 0xffffffff
    ) {
      return { ok: false };
    }
    dataLen = rawLen;
    Object.getOwnPropertyNames(data);
    keys = Object.keys(data);
  } catch {
    return { ok: false };
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= 0xffffffff) {
      continue;
    }
    if (index >= dataLen) {
      return { ok: false };
    }
    appendItem(indices, index);
  }
  indices.sort((a, b) => a - b);
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 0
      ? Math.min(indices.length, Math.floor(maxItems))
      : indices.length;
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      appendItem(out, data[indices[i]!]);
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, items: out };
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

function denseArrayElements(
  value: unknown,
  maxItems = MAX_SAFE_OFFERS
): unknown[] {
  if (!safeIsArray(value)) return [];
  const length = safeArrayLength(value);
  if (length === 0) return [];
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 0
      ? Math.floor(maxItems)
      : Number.POSITIVE_INFINITY;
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
    try {
      if (!Object.hasOwn(value, key)) continue;
      out.push(value[Number(key)]);
    } catch {
      continue;
    }
    if (out.length >= limit) break;
  }
  return out;
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    safeIsArray(obj) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.hasOwn(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(
            obj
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
  if (safeIsArray(value)) {
    const out: unknown[] = [];
    for (const item of denseArrayElements(value, MAX_SAFE_OFFERS)) {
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
      const copied = copySafeOwnValue(safeGetOwn(value, key), depth + 1);
      if (copied !== undefined) {
        setSafeOwnProperty(out, key, copied);
      }
    }
    return out;
  }
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return sanitizeBoundedString(value, MAX_SAFE_STRING_LENGTH);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return normalizeFiniteNumber(value);
  }
  return undefined;
}

function copySafeOwnRecord(value: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null;
  const copied = copySafeOwnValue(value, 0);
  return isPlainRecord(copied) ? copied : null;
}

function readSafeTokenString(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length > MAX_SAFE_TOKEN_LENGTH ||
    /\p{Cc}/u.test(value) ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    isUnsafeObjectKey(value)
  ) {
    return null;
  }
  return value;
}

function readFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? normalizeFiniteNumber(value)
    : null;
}

function isDisallowedHost(host: string): boolean {
  if (
    !host ||
    !host.includes('.') ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..') ||
    host.startsWith('[') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (/^\d+(?:\.\d+){3}$/.test(host)) {
    return true;
  }
  return false;
}

function sanitizeSafeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (/\p{Cc}/u.test(value) || HAS_LONE_SURROGATE_RE.test(value)) return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_EXTENSION_URL_LENGTH ||
    /\s/.test(trimmed)
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    if (isDisallowedHost(parsed.hostname.toLowerCase())) {
      return null;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function sanitizeMasterImageUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (/\p{Cc}/u.test(value) || HAS_LONE_SURROGATE_RE.test(value)) return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_EXTENSION_URL_LENGTH ||
    /\s/.test(trimmed)
  ) {
    return null;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  return sanitizeSafeHttpUrl(trimmed);
}

function readSafeEntityType(value: unknown): ExtensionEntityType | null {
  return value === 'product' ||
    value === 'service' ||
    value === 'place' ||
    value === 'organization'
    ? value
    : null;
}

function normalizeOfferMerchantRecord(
  rawMerchant: unknown
): MerchantOffer['merchant'] | null {
  if (!isPlainRecord(rawMerchant)) return null;
  const out = Object.create(null) as Record<string, unknown>;
  const rawId = sanitizeBoundedString(ownProp(rawMerchant, 'id'), 256);
  const rawName = sanitizeBoundedString(
    ownProp(rawMerchant, 'name'),
    MAX_SAFE_NAME_LENGTH
  );
  const rawPlatform = sanitizeBoundedString(
    ownProp(rawMerchant, 'platform'),
    MAX_SAFE_TOKEN_LENGTH
  );
  const rawLocation = sanitizeBoundedString(
    ownProp(rawMerchant, 'location'),
    MAX_SAFE_NAME_LENGTH
  );
  const rawDosafeKnown = ownProp(rawMerchant, 'dosafe_risk_known');
  const rawIsVerified = ownProp(rawMerchant, 'is_verified');
  const rawFollowerCount = readFiniteNumberOrNull(
    ownProp(rawMerchant, 'follower_count')
  );

  setSafeOwnProperty(out, 'id', rawId ?? undefined);
  setSafeOwnProperty(out, 'name', rawName ?? undefined);
  setSafeOwnProperty(out, 'platform', rawPlatform ?? undefined);
  setSafeOwnProperty(
    out,
    'is_official',
    ownProp(rawMerchant, 'is_official') === true
  );
  setSafeOwnProperty(
    out,
    'is_verified',
    typeof rawIsVerified === 'boolean' ? rawIsVerified : undefined
  );
  setSafeOwnProperty(
    out,
    'rating_star',
    readFiniteNumberOrNull(ownProp(rawMerchant, 'rating_star'))
  );
  setSafeOwnProperty(out, 'follower_count', rawFollowerCount ?? undefined);
  setSafeOwnProperty(out, 'location', rawLocation);
  setSafeOwnProperty(
    out,
    'risk_score',
    readFiniteNumberOrNull(ownProp(rawMerchant, 'risk_score'))
  );
  setSafeOwnProperty(
    out,
    'dosafe_risk_score',
    readFiniteNumberOrNull(ownProp(rawMerchant, 'dosafe_risk_score'))
  );
  setSafeOwnProperty(
    out,
    'dosafe_risk_known',
    typeof rawDosafeKnown === 'boolean' ? rawDosafeKnown : undefined
  );
  const pricingRisk = resolveMerchantPricingRisk(rawMerchant);
  setSafeOwnProperty(out, 'pricing_risk_score', pricingRisk?.score ?? null);
  setSafeOwnProperty(out, 'pricing_risk', pricingRisk);
  setSafeOwnProperty(
    out,
    'review_risk_score',
    readFiniteNumberOrNull(ownProp(rawMerchant, 'review_risk_score'))
  );
  const rawBreakdownForMerchant = ownProp(rawMerchant, 'review_risk_breakdown');
  setSafeOwnProperty(
    out,
    'review_risk_breakdown',
    copySafeOwnRecord(rawBreakdownForMerchant)
  );
  const hasBaitWarning =
    ownProp(rawMerchant, 'bait_price_warning') === true ||
    extractMerchantBaitSignal(
      rawBreakdownForMerchant,
      ownProp(rawMerchant, 'metadata')
    ).hasAnyBaitWarning;
  if (hasBaitWarning) {
    setSafeOwnProperty(out, 'bait_price_warning', true);
  }
  return out as unknown as MerchantOffer['merchant'];
}

function normalizeOfferRecord(raw: unknown): MerchantOffer | null {
  if (!isPlainRecord(raw)) return null;
  const out = Object.create(null) as Record<string, unknown>;
  const rawId = sanitizeBoundedString(ownProp(raw, 'id'), 256);
  const rawPlatform = sanitizeBoundedString(
    ownProp(raw, 'platform'),
    MAX_SAFE_TOKEN_LENGTH
  );
  const rawTitle = sanitizeBoundedString(
    ownProp(raw, 'title'),
    MAX_SAFE_NAME_LENGTH
  );
  const rawPrice = ownProp(raw, 'price_current');
  const rawOriginal = ownProp(raw, 'price_original');
  const rawUrl = ownProp(raw, 'url');
  const rawAvailability = ownProp(raw, 'availability');
  const rawObservedAt = sanitizeBoundedString(
    ownProp(raw, 'observed_at'),
    MAX_SAFE_TOKEN_LENGTH
  );
  const rawCurrency = ownProp(raw, 'currency');

  setSafeOwnProperty(out, 'id', rawId ?? undefined);
  setSafeOwnProperty(out, 'platform', rawPlatform ?? undefined);
  setSafeOwnProperty(out, 'title', rawTitle ?? undefined);
  setSafeOwnProperty(
    out,
    'price_current',
    typeof rawPrice === 'number' && Number.isFinite(rawPrice)
      ? normalizeFiniteNumber(rawPrice)
      : typeof rawPrice === 'string'
        ? (sanitizeBoundedString(rawPrice, 64) ?? Number.NaN)
        : Number.NaN
  );
  setSafeOwnProperty(
    out,
    'price_original',
    typeof rawOriginal === 'number' && Number.isFinite(rawOriginal)
      ? normalizeFiniteNumber(rawOriginal)
      : typeof rawOriginal === 'string'
        ? sanitizeBoundedString(rawOriginal, 64)
        : null
  );
  setSafeOwnProperty(
    out,
    'stock',
    readFiniteNumberOrNull(ownProp(raw, 'stock')) ?? undefined
  );
  setSafeOwnProperty(
    out,
    'rating_star',
    readFiniteNumberOrNull(ownProp(raw, 'rating_star')) ?? undefined
  );
  setSafeOwnProperty(
    out,
    'rating_count',
    readFiniteNumberOrNull(ownProp(raw, 'rating_count')) ?? undefined
  );
  setSafeOwnProperty(
    out,
    'historical_sold',
    readFiniteNumberOrNull(ownProp(raw, 'historical_sold')) ?? undefined
  );
  setSafeOwnProperty(out, 'url', sanitizeSafeHttpUrl(rawUrl) ?? '');
  setSafeOwnProperty(
    out,
    'availability',
    rawAvailability === 'in_stock' ||
      rawAvailability === 'out_of_stock' ||
      rawAvailability === 'discontinued'
      ? rawAvailability
      : undefined
  );
  setSafeOwnProperty(out, 'observed_at', rawObservedAt);
  setSafeOwnProperty(
    out,
    'currency',
    readSafeTokenString(rawCurrency) ?? undefined
  );
  setSafeOwnProperty(
    out,
    'merchant',
    normalizeOfferMerchantRecord(ownProp(raw, 'merchant'))
  );
  return out as unknown as MerchantOffer;
}

function normalizePriceHistoryRecord(
  raw: unknown
): MasterProductPriceHistorySummary | null {
  if (!isPlainRecord(raw)) return null;
  const out = copySafeOwnRecord(raw) ?? Object.create(null);
  setSafeOwnProperty(
    out,
    'lowestEverPrice',
    readFiniteNumberOrNull(ownProp(raw, 'lowestEverPrice'))
  );
  setSafeOwnProperty(
    out,
    'highestEverPrice',
    readFiniteNumberOrNull(ownProp(raw, 'highestEverPrice'))
  );
  return out as unknown as MasterProductPriceHistorySummary;
}

function normalizeMasterProductRecord(raw: unknown): MasterProduct | null {
  if (!isPlainRecord(raw)) return null;
  const rawSlug = ownProp(raw, 'slug');
  if (
    typeof rawSlug !== 'string' ||
    !rawSlug ||
    rawSlug.length > 256 ||
    /\p{Cc}/u.test(rawSlug) ||
    HAS_LONE_SURROGATE_RE.test(rawSlug) ||
    isUnsafeObjectKey(rawSlug)
  ) {
    return null;
  }
  const out = copySafeOwnRecord(raw) ?? Object.create(null);
  const rawId = sanitizeBoundedString(ownProp(raw, 'id'), 256);
  const rawName = sanitizeBoundedString(
    ownProp(raw, 'name'),
    MAX_SAFE_NAME_LENGTH
  );
  const rawBrand = sanitizeBoundedString(
    ownProp(raw, 'brand'),
    MAX_SAFE_NAME_LENGTH
  );
  const rawModel = sanitizeBoundedString(
    ownProp(raw, 'model'),
    MAX_SAFE_NAME_LENGTH
  );
  const rawModelKey = sanitizeBoundedString(ownProp(raw, 'model_key'), 256);
  const rawCategoryId = sanitizeBoundedString(ownProp(raw, 'category_id'), 256);
  const rawCategorySlug = ownProp(raw, 'category_slug');
  const rawEntityType = ownProp(raw, 'entity_type');
  const rawStatus = sanitizeBoundedString(
    ownProp(raw, 'status'),
    MAX_SAFE_TOKEN_LENGTH
  );
  const rawCurrency = ownProp(raw, 'currency');
  const rawHas5g = ownProp(raw, 'has_5g');
  const rawItemId = sanitizeBoundedString(ownProp(raw, 'item_id'), 256);
  const rawImages = denseArrayElements(ownProp(raw, 'images'), 100)
    .map((entry) => sanitizeMasterImageUrl(entry))
    .filter((entry): entry is string => entry !== null);

  setSafeOwnProperty(out, 'id', rawId ?? '');
  setSafeOwnProperty(out, 'slug', rawSlug);
  setSafeOwnProperty(out, 'name', rawName ?? '');
  setSafeOwnProperty(out, 'brand', rawBrand ?? '');
  setSafeOwnProperty(out, 'model', rawModel ?? '');
  setSafeOwnProperty(out, 'model_key', rawModelKey ?? undefined);
  setSafeOwnProperty(out, 'category_id', rawCategoryId);
  setSafeOwnProperty(
    out,
    'category_slug',
    readSafeTokenString(rawCategorySlug) ?? undefined
  );
  setSafeOwnProperty(out, 'entity_type', readSafeEntityType(rawEntityType));
  setSafeOwnProperty(out, 'status', rawStatus ?? undefined);
  setSafeOwnProperty(
    out,
    'currency',
    readSafeTokenString(rawCurrency) ?? undefined
  );
  setSafeOwnProperty(
    out,
    'storage_gb',
    readFiniteNumberOrNull(ownProp(raw, 'storage_gb'))
  );
  setSafeOwnProperty(
    out,
    'ram_gb',
    readFiniteNumberOrNull(ownProp(raw, 'ram_gb'))
  );
  setSafeOwnProperty(
    out,
    'screen_size_inch',
    readFiniteNumberOrNull(ownProp(raw, 'screen_size_inch'))
  );
  setSafeOwnProperty(
    out,
    'has_5g',
    typeof rawHas5g === 'boolean' ? rawHas5g : null
  );
  setSafeOwnProperty(
    out,
    'min_price',
    readFiniteNumberOrNull(ownProp(raw, 'min_price')) ?? 0
  );
  setSafeOwnProperty(
    out,
    'max_price',
    readFiniteNumberOrNull(ownProp(raw, 'max_price')) ?? 0
  );
  setSafeOwnProperty(
    out,
    'merchant_count',
    readFiniteNumberOrNull(ownProp(raw, 'merchant_count')) ?? 0
  );
  setSafeOwnProperty(
    out,
    'total_reviews',
    readFiniteNumberOrNull(ownProp(raw, 'total_reviews'))
  );
  setSafeOwnProperty(
    out,
    'authentic_review_count',
    readFiniteNumberOrNull(ownProp(raw, 'authentic_review_count'))
  );
  setSafeOwnProperty(
    out,
    'rating_score',
    readFiniteNumberOrNull(ownProp(raw, 'rating_score'))
  );
  setSafeOwnProperty(
    out,
    'user_rating_weighted',
    readFiniteNumberOrNull(ownProp(raw, 'user_rating_weighted'))
  );
  setSafeOwnProperty(
    out,
    'average_rating',
    readFiniteNumberOrNull(ownProp(raw, 'average_rating'))
  );
  setSafeOwnProperty(
    out,
    'expert_rating',
    readFiniteNumberOrNull(ownProp(raw, 'expert_rating'))
  );
  const rawExpertOrigin = ownProp(raw, 'expert_score_origin');
  if (
    rawExpertOrigin === 'external_expert' ||
    rawExpertOrigin === 'automated_benchmark' ||
    rawExpertOrigin === 'mixed'
  ) {
    setSafeOwnProperty(out, 'expert_score_origin', rawExpertOrigin);
  }
  setSafeOwnProperty(out, 'item_id', rawItemId ?? undefined);
  setSafeOwnProperty(out, 'images', rawImages);
  setSafeOwnProperty(
    out,
    'metadata',
    copySafeOwnRecord(ownProp(raw, 'metadata')) ?? Object.create(null)
  );
  setSafeOwnProperty(
    out,
    'specifications',
    copySafeOwnRecord(ownProp(raw, 'specifications')) ?? Object.create(null)
  );
  setSafeOwnProperty(
    out,
    'key_specs',
    copySafeOwnRecord(ownProp(raw, 'key_specs')) ?? Object.create(null)
  );
  return out as unknown as MasterProduct;
}

const VALID_VERDICT_MESSAGE_KEYS = new Set<ExtensionVerdictMessageKey>([
  'accessory',
  'accessory_keyword',
  'accessory_price_floor',
  'ambiguous_variant',
  'implausibly_low',
  'non_new_listing',
  'non_new_listing_no_market',
  'insufficient_history',
  'fake_discount',
  'genuine_deal',
  'above_market',
  'fair_market',
]);

function normalizeVerdictMessage(raw: unknown): ExtensionVerdictMessage | null {
  if (!isPlainRecord(raw)) return null;
  const rawKey = ownProp(raw, 'messageKey');
  if (
    typeof rawKey !== 'string' ||
    !VALID_VERDICT_MESSAGE_KEYS.has(rawKey as ExtensionVerdictMessageKey)
  ) {
    return null;
  }
  const rawParams = ownProp(raw, 'messageParams');
  const safeParams: ExtensionVerdictMessageParams = {};
  if (isPlainRecord(rawParams)) {
    let keys: string[];
    try {
      keys = Object.keys(rawParams);
    } catch {
      keys = [];
    }
    for (const key of keys) {
      if (isUnsafeObjectKey(key)) continue;
      const val = ownProp(rawParams, key);
      if (typeof val === 'string') {
        const cleanVal = sanitizeBoundedString(val, MAX_SAFE_NAME_LENGTH);
        if (cleanVal !== null) {
          setSafeOwnProperty(
            safeParams as Record<string, unknown>,
            key,
            cleanVal
          );
        }
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        setSafeOwnProperty(
          safeParams as Record<string, unknown>,
          key,
          normalizeFiniteNumber(val)
        );
      }
    }
  }
  return {
    messageKey: rawKey as ExtensionVerdictMessageKey,
    messageParams: safeParams,
  };
}

function normalizeMerchantProfileRecord(raw: unknown): MerchantSummary | null {
  if (!isPlainRecord(raw)) return null;
  let hasOwnLogoUrl = false;
  let rawLogoUrl: unknown;
  try {
    if (Object.hasOwn(raw, 'logo_url')) {
      hasOwnLogoUrl = true;
      rawLogoUrl = (raw as Record<string, unknown>).logo_url;
    }
  } catch {
    hasOwnLogoUrl = false;
  }
  const out = copySafeOwnRecord(raw) ?? Object.create(null);
  const rawIsVerified = ownProp(raw, 'is_verified');
  setSafeOwnProperty(out, 'is_official', ownProp(raw, 'is_official') === true);
  setSafeOwnProperty(
    out,
    'is_verified',
    typeof rawIsVerified === 'boolean' ? rawIsVerified : undefined
  );
  setSafeOwnProperty(
    out,
    'review_risk_score',
    readFiniteNumberOrNull(ownProp(raw, 'review_risk_score'))
  );
  setSafeOwnProperty(
    out,
    'review_risk_breakdown',
    copySafeOwnRecord(ownProp(raw, 'review_risk_breakdown'))
  );
  if (hasOwnLogoUrl) {
    setSafeOwnProperty(out, 'logo_url', sanitizeMerchantLogoUrl(rawLogoUrl));
  } else if (Object.hasOwn(out, 'logo_url')) {
    setSafeOwnProperty(out, 'logo_url', sanitizeMerchantLogoUrl(out.logo_url));
  }
  return out as unknown as MerchantSummary;
}

function normalizeReviewSummaryRecord(
  raw: unknown
): ReviewAnalysisSummary | null {
  if (!isPlainRecord(raw)) return null;
  return (copySafeOwnRecord(raw) ??
    Object.create(null)) as unknown as ReviewAnalysisSummary;
}

export type SupportedEcommercePlatform =
  | 'shopee'
  | 'lazada'
  | 'tiki'
  | 'tiktok'
  | 'cellphones'
  | 'tgdd'
  | 'fptshop'
  | 'hoangha'
  | 'didongviet'
  | 'phongvu'
  | 'dienmayxanh'
  | 'topzone'
  | 'gearvn'
  | 'nguyenkim'
  | 'shopdunk'
  | 'hacom'
  | 'clickbuy'
  | 'viettelstore'
  | 'pico'
  | 'mediamart'
  | 'memoryzone'
  | 'anphatpc';

export interface PlatformCapability {
  platform: SupportedEcommercePlatform;
  displayName: string;
  lookup: boolean;
  exactItemMatch: boolean;
  crossCatalogMatch: boolean;
  crowdVerifyQueue: boolean;
}

export const EXTENSION_CAPABILITY_MATRIX: Record<
  SupportedEcommercePlatform,
  PlatformCapability
> = {
  shopee: {
    platform: 'shopee',
    displayName: 'Shopee VN',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: true,
  },
  lazada: {
    platform: 'lazada',
    displayName: 'Lazada VN',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: true,
  },
  tiki: {
    platform: 'tiki',
    displayName: 'Tiki',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: true,
  },
  tiktok: {
    platform: 'tiktok',
    displayName: 'TikTok Shop VN',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: true,
  },
  cellphones: {
    platform: 'cellphones',
    displayName: 'CellphoneS',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: true,
  },
  tgdd: {
    platform: 'tgdd',
    displayName: 'Thế Giới Di Động',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: true,
  },
  fptshop: {
    platform: 'fptshop',
    displayName: 'FPT Shop',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: true,
  },
  hoangha: {
    platform: 'hoangha',
    displayName: 'Hoàng Hà Mobile',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: true,
  },
  didongviet: {
    platform: 'didongviet',
    displayName: 'Di Động Việt',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: true,
  },
  phongvu: {
    platform: 'phongvu',
    displayName: 'Phong Vũ',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: true,
  },
  // Wave 1-3 retail chains (DOS/Rate#1850): full lookup, exact item match, and
  // cross-catalog comparison are enabled. M2 `rate.extension_observations`
  // already supports all 22 platforms (`DOS/DOS.Me#1879`, `DOS/Rate#1762`),
  // while `crowdVerifyQueue` stays false until a separate DOS-Me migration
  // widens legacy `rate.enqueue_crowd_verify_signal`.
  dienmayxanh: {
    platform: 'dienmayxanh',
    displayName: 'Điện Máy Xanh',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: false,
  },
  topzone: {
    platform: 'topzone',
    displayName: 'TopZone',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: false,
  },
  gearvn: {
    platform: 'gearvn',
    displayName: 'GearVN',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: false,
  },
  nguyenkim: {
    platform: 'nguyenkim',
    displayName: 'Nguyễn Kim',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: false,
  },
  shopdunk: {
    platform: 'shopdunk',
    displayName: 'ShopDunk',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: false,
  },
  hacom: {
    platform: 'hacom',
    displayName: 'HACOM',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: false,
  },
  clickbuy: {
    platform: 'clickbuy',
    displayName: 'Clickbuy',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: false,
  },
  viettelstore: {
    platform: 'viettelstore',
    displayName: 'Viettel Store',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: false,
  },
  pico: {
    platform: 'pico',
    displayName: 'Pico',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: false,
  },
  mediamart: {
    platform: 'mediamart',
    displayName: 'MediaMart',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: false,
  },
  memoryzone: {
    platform: 'memoryzone',
    displayName: 'MemoryZone',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: false,
  },
  anphatpc: {
    platform: 'anphatpc',
    displayName: 'An Phát Computer',
    lookup: true,
    exactItemMatch: true,
    crossCatalogMatch: true,
    crowdVerifyQueue: false,
  },
};

/**
 * Safely look up a platform's capability record using an own-property check so
 * prototype keys (`constructor`, `toString`, `__proto__`) and non-string
 * inputs never resolve to inherited `Object.prototype` properties or throw.
 */
export function getExtensionPlatformCapability(
  platform: unknown
): PlatformCapability | null {
  if (
    typeof platform !== 'string' ||
    platform.length > MAX_SAFE_TOKEN_LENGTH ||
    /\p{Cc}/u.test(platform) ||
    HAS_LONE_SURROGATE_RE.test(platform) ||
    isUnsafeObjectKey(platform) ||
    !Object.hasOwn(EXTENSION_CAPABILITY_MATRIX, platform)
  ) {
    return null;
  }
  return EXTENSION_CAPABILITY_MATRIX[platform as SupportedEcommercePlatform];
}

/**
 * Every price verdict the lookup and inspect answers carry, in the order the
 * OpenAPI `PriceVerdictLevel` lists them (DOS/Rate#1377).
 */
export const EXTENSION_PRICE_VERDICTS = [
  'genuine_deal',
  'fair_market_price',
  'above_market',
  'inflated_fake_sale',
  'insufficient_data',
  'accessory_skip',
] as const;

export type ExtensionPriceVerdict = (typeof EXTENSION_PRICE_VERDICTS)[number];

export type ExtensionMatchStatus =
  | 'exact_listing'
  | 'canonical_model'
  | 'ambiguous_variant'
  | 'accessory_skip'
  | 'not_found';

export interface ExtensionVariantCandidate {
  storageGb: number;
  label: string;
  slug: string;
  minPrice: number;
  maxPrice: number;
}

export interface ExtensionLookupParams {
  platform?: string | null;
  externalId?: string | null;
  shopId?: string | null;
  url?: string | null;
  title?: string | null;
  selectedVariant?: string | null;
  categorySlug?: string | null;
  currency?: string | null;
  price?: number | null;
  originalPrice?: number | null;
  mode?: 'pill' | 'full';
}

/**
 * Stable names for the verdict text, so a client can show `badgeLabel` and
 * `explanation` in its own language from `messageParams` (DOS/Rate#1326).
 */
export type ExtensionVerdictMessageKey =
  | 'accessory'
  | 'accessory_keyword'
  | 'accessory_price_floor'
  | 'ambiguous_variant'
  | 'implausibly_low'
  | 'non_new_listing'
  | 'non_new_listing_no_market'
  | 'insufficient_history'
  | 'fake_discount'
  | 'genuine_deal'
  | 'above_market'
  | 'fair_market';

/**
 * The values the Vietnamese text interpolates, unformatted: prices in VND
 * and percentages as numbers. Only `keyword` (the matched accessory word)
 * is a string.
 */
export type ExtensionVerdictMessageParams = Record<string, number | string>;

export interface ExtensionVerdictMessage {
  messageKey: ExtensionVerdictMessageKey;
  messageParams: ExtensionVerdictMessageParams;
}

export type ExtensionEntityType =
  'product' | 'service' | 'place' | 'organization';

export interface ExtensionPriceAssessment {
  verdict: ExtensionPriceVerdict;
  /** Vietnamese; kept for older extensions and other callers. */
  badgeLabel: string;
  /** Vietnamese; kept for older extensions and other callers. */
  explanation: string;
  /**
   * Names the text of `badgeLabel` and `explanation`; absent only when an
   * accessory reason came without one (DOS/Rate#1326).
   */
  messageKey?: ExtensionVerdictMessageKey;
  messageParams?: ExtensionVerdictMessageParams;
  currency?: 'VND' | 'PCT';
  observedPrice: number | null;
  observedOriginalPrice: number | null;
  claimedDiscountPct: number;
  vsMarketMedianPct: number | null;
  marketMinPrice: number | null;
  marketMedianPrice: number | null;
  marketMaxPrice: number | null;
  historicalMinPrice: number | null;
  historicalMaxPrice: number | null;
  cheaperOfferCount: number;
  maxSavingsAmount: number;
  /** Set when the observed price is far below every other store (#797). */
  implausiblyLow?: true;
}

/**
 * An offer in the lookup's lists. `implausiblyLow` marks a bait price far
 * below every other in-stock store, so the side panel can flag the row
 * (DOS/Rate#797, #1297); `isNonNew` marks an already-activated or non-new unit
 * listing (DOS/Rate#4818).
 */
export type ExtensionOffer = MerchantOffer & {
  implausiblyLow?: true;
  isNonNew?: true;
};

export interface ExtensionLookupResponse {
  matchStatus: ExtensionMatchStatus;
  platform: SupportedEcommercePlatform | null;
  capability: PlatformCapability | null;
  canonicalUrl: string | null;
  categorySlug?: CanonicalCategorySlug | null;
  entityType?: ExtensionEntityType | null;
  currency?: 'VND' | 'PCT';
  detectedStorageGb: number | null;
  isAccessoryOrPart: boolean;
  accessoryReason: string | null;
  variantCandidates: ExtensionVariantCandidate[];
  priceAssessment: ExtensionPriceAssessment | null;
  masterProduct: MasterProduct | null;
  matchedOffer: ExtensionOffer | null;
  topCheaperOffers: ExtensionOffer[];
  allOffers: ExtensionOffer[];
  merchantProfile: MerchantSummary | null;
  reviewSummary: ReviewAnalysisSummary | null;
  priceHistory: MasterProductPriceHistorySummary | null;
  compareUrl: string | null;
  productDetailUrl: string | null;
  leaderboardUrl?: string | null;
  versusUrl?: string | null;
  topRivalName?: string | null;
  leaderboardStandings?: ProductLeaderboardBadgeInfo[] | null;
  radarSignal?: RadarSignal | null;
  /** RATE_ITEM_MODEL on only: the matched Item (DOS/Rate#1158). */
  item?: ApiItem;
  /** RATE_ITEM_MODEL on only: the variant key the page states, or null. */
  selectedVariant?: string | null;
}

const ACCESSORY_KEYWORDS_VI_EN = [
  'ốp lưng',
  'op lung',
  'ốplưng',
  'bao da',
  'kính cường lực',
  'kinh cuong luc',
  'dán màn hình',
  'dan man hinh',
  'miếng dán',
  'mieng dan',
  'cường lực camera',
  '보보호필름',
  'cáp sạc',
  'cap sac',
  'dây sạc',
  'day sac',
  'củ sạc',
  'cu sac',
  'sạc dự phòng',
  'pin dự phòng',
  'tai nghe có dây',
  'núm tai nghe',
  'vỏ máy',
  'vo may',
  'khay sim',
  'linh kiện',
  'thay màn',
  'ép kính',
  'xác máy',
  'máy xác',
  'bộ vít',
  'keo dán màn',
  'phone case',
  'screen protector',
  'tempered glass',
  'protective case',
  'charging cable',
  'silicone case',
  'clear case',
  'magsafe case',
  'camera lens protector',
];

function isDomainOrSubdomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

const MAX_EXTENSION_URL_LENGTH = 2048;

function sanitizeExtensionField(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripLoneSurrogates(raw)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const clipped = cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
  return stripLoneSurrogates(clipped).trim();
}

/**
 * Strip all tracking & session parameters (sp_atk, xptdk, utm_*, fbclid, etc.)
 * to comply with Chrome Web Store User Data Privacy policies.
 */
export function canonicalizeProductUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  if (/\p{Cc}/u.test(rawUrl) || HAS_LONE_SURROGATE_RE.test(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_EXTENSION_URL_LENGTH ||
    /\s/.test(trimmed)
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (isDisallowedHost(host)) {
      return null;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return null;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

export function extractKeywordFromProductUrl(rawUrl?: string | null): string {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length > MAX_EXTENSION_URL_LENGTH ||
    /\p{Cc}/u.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return '';
  }
  return stripLoneSurrogates(extractProductKeywordFromUrl(rawUrl));
}

function detectPlatformFromUrlHost(
  rawUrl?: string | null
): SupportedEcommercePlatform | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  if (/\p{Cc}/u.test(rawUrl) || HAS_LONE_SURROGATE_RE.test(rawUrl)) return null;
  const trimmedUrl = rawUrl.trim();
  if (
    !trimmedUrl ||
    trimmedUrl.length > MAX_EXTENSION_URL_LENGTH ||
    /\s/.test(trimmedUrl)
  ) {
    return null;
  }
  let host: string;
  try {
    const parsed = new URL(trimmedUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    host = parsed.hostname.toLowerCase();
    if (isDisallowedHost(host)) {
      return null;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return null;
    }
  } catch {
    return null;
  }

  if (isDomainOrSubdomain(host, 'shopee.vn')) return 'shopee';
  if (isDomainOrSubdomain(host, 'lazada.vn')) return 'lazada';
  if (isDomainOrSubdomain(host, 'tiki.vn')) return 'tiki';
  if (isDomainOrSubdomain(host, 'tiktok.com')) return 'tiktok';
  if (isDomainOrSubdomain(host, 'cellphones.com.vn')) return 'cellphones';
  if (isDomainOrSubdomain(host, 'thegioididong.com')) return 'tgdd';
  if (isDomainOrSubdomain(host, 'dienmayxanh.com')) return 'dienmayxanh';
  if (isDomainOrSubdomain(host, 'topzone.vn')) return 'topzone';
  if (isDomainOrSubdomain(host, 'fptshop.com.vn')) return 'fptshop';
  if (isDomainOrSubdomain(host, 'hoanghamobile.com')) return 'hoangha';
  if (isDomainOrSubdomain(host, 'didongviet.vn')) return 'didongviet';
  if (isDomainOrSubdomain(host, 'phongvu.vn')) return 'phongvu';
  if (isDomainOrSubdomain(host, 'gearvn.com')) return 'gearvn';
  if (isDomainOrSubdomain(host, 'nguyenkim.com')) return 'nguyenkim';
  if (isDomainOrSubdomain(host, 'shopdunk.com')) return 'shopdunk';
  if (isDomainOrSubdomain(host, 'hacom.vn')) return 'hacom';
  if (isDomainOrSubdomain(host, 'clickbuy.com.vn')) return 'clickbuy';
  if (isDomainOrSubdomain(host, 'viettelstore.vn')) return 'viettelstore';
  if (isDomainOrSubdomain(host, 'pico.vn')) return 'pico';
  if (isDomainOrSubdomain(host, 'mediamart.vn')) return 'mediamart';
  if (isDomainOrSubdomain(host, 'memoryzone.com.vn')) return 'memoryzone';
  if (isDomainOrSubdomain(host, 'anphatpc.com.vn')) return 'anphatpc';
  return null;
}

export function detectPlatformFromInput(
  rawPlatform?: string | null,
  rawUrl?: string | null
): SupportedEcommercePlatform | null {
  const norm =
    typeof rawPlatform === 'string' &&
    rawPlatform.length <= MAX_SAFE_TOKEN_LENGTH &&
    !/\p{Cc}/u.test(rawPlatform) &&
    !HAS_LONE_SURROGATE_RE.test(rawPlatform)
      ? rawPlatform.trim().toLowerCase()
      : '';
  const urlPlatform = detectPlatformFromUrlHost(rawUrl);
  if (
    norm &&
    !isUnsafeObjectKey(norm) &&
    Object.hasOwn(EXTENSION_CAPABILITY_MATRIX, norm)
  ) {
    // Older extension builds sent `platform=tgdd` for MWG sister domains
    // `topzone.vn` and `dienmayxanh.com` before DOS/Rate#1850 promoted them to
    // first-class platforms; upgrade seamlessly when `rawUrl` names one.
    if (
      norm === 'tgdd' &&
      (urlPlatform === 'topzone' || urlPlatform === 'dienmayxanh')
    ) {
      return urlPlatform;
    }
    return norm as SupportedEcommercePlatform;
  }
  return urlPlatform;
}

/**
 * Gatekeeper Layer 0: Distinguish accessories/spare parts from actual phones/tablets/laptops/earbuds.
 */
export function detectAccessoryOrJunk(params: {
  title?: string | null;
  url?: string | null;
  price?: number | null;
  categorySlug?: string | null;
  entityType?: ExtensionEntityType | null;
  currency?: string | null;
}): {
  isAccessory: boolean;
  reason: string | null;
  /** The reason as a message key and its values (DOS/Rate#1326). */
  message: ExtensionVerdictMessage | null;
} {
  const safeParams = isPlainRecord(params) ? params : null;
  const rawTitle = safeParams ? ownProp(safeParams, 'title') : undefined;
  const rawUrl = safeParams ? ownProp(safeParams, 'url') : undefined;
  const rawPrice = safeParams ? ownProp(safeParams, 'price') : undefined;
  const rawCategorySlug = safeParams
    ? ownProp(safeParams, 'categorySlug')
    : undefined;
  const rawEntityType = safeParams
    ? ownProp(safeParams, 'entityType')
    : undefined;
  const rawCurrency = safeParams ? ownProp(safeParams, 'currency') : undefined;

  const titleLower = sanitizeExtensionField(rawTitle, 1000).toLowerCase();
  const cleanUrl = sanitizeBoundedString(rawUrl, MAX_EXTENSION_URL_LENGTH);
  const urlLower = cleanUrl
    ? cleanUrl
        .replace(/\p{Cc}+/gu, '')
        .trim()
        .toLowerCase()
    : '';
  if (titleLower) {
    for (const kw of ACCESSORY_KEYWORDS_VI_EN) {
      if (titleLower.includes(kw)) {
        return {
          isAccessory: true,
          reason: `Phát hiện từ khóa phụ kiện/linh kiện ("${kw}") trong tiêu đề sản phẩm.`,
          message: {
            messageKey: 'accessory_keyword',
            messageParams: { keyword: kw },
          },
        };
      }
    }
  }

  const minFloor = minimumListingPriceVnd(
    [titleLower, urlLower],
    Object.assign(Object.create(null), {
      categorySlug: readSafeTokenString(rawCategorySlug),
      entityType: readSafeEntityType(rawEntityType),
      currency: readSafeTokenString(rawCurrency),
    })
  );

  if (
    typeof rawPrice === 'number' &&
    Number.isFinite(rawPrice) &&
    rawPrice > 0 &&
    rawPrice < minFloor
  ) {
    return {
      isAccessory: true,
      reason: `Mức giá (${rawPrice.toLocaleString('vi-VN')} ₫) thấp hơn ngưỡng tối thiểu của thiết bị chính hãng (${minFloor.toLocaleString('vi-VN')} ₫) - khả năng cao là phụ kiện hoặc linh kiện.`,
      message: {
        messageKey: 'accessory_price_floor',
        messageParams: {
          observedPrice: rawPrice,
          minimumPrice: minFloor,
        },
      },
    };
  }

  return { isAccessory: false, reason: null, message: null };
}

/**
 * Parse storage capacity (GB) from selected SKU variant label or title,
 * and detect if a title lists multiple storage tiers without a selected SKU.
 */
export function extractStorageAndAmbiguity(params: {
  title?: string | null;
  selectedVariant?: string | null;
}): {
  storageGb: number | null;
  hasMultipleStorageInTitle: boolean;
  detectedCapacities: number[];
  cleanModelSearchQuery: string;
} {
  const parseCapacities = (text: string): number[] => {
    const found = new Set<number>();
    // Strip explicit RAM labels (e.g., "64GB RAM", "RAM 64GB") before scanning storage capacities
    let remaining = text.replace(
      /\b(?:ram\s*\d+\s*gb|\d+\s*gb\s*ram)\b/gi,
      ' '
    );

    // Match RAM/ROM slash, hyphen, or comma-tuple patterns like 8GB/256GB, 16GB/1TB, (32GB, 1TB), or 64GB/1TB
    const tupleRegex =
      /\b(4|6|8|12|16|18|24|32|36|48|64)\s*(?:gb)?\s*(?:[/|-]|,\s*)\s*(?:(64|128|256|512|1024)\s*gb|(1|2)\s*tb)\b/gi;
    remaining = remaining.replace(
      tupleRegex,
      (fullMatch, ramRaw: string, gbRaw?: string, tbRaw?: string) => {
        const ram = Number(ramRaw);
        const cap = gbRaw ? Number(gbRaw) : Number(tbRaw) * 1024;
        // 64GB paired with 128GB/256GB/512GB (without "RAM") is a multi-storage phone title (e.g. "64GB/128GB"),
        // whereas 64GB paired with 1TB/2TB or <= 48GB paired with >= 64GB is a RAM/ROM tuple.
        if (ram === 64 && cap < 1024) {
          return fullMatch;
        }
        if (cap >= 64) {
          found.add(cap);
        }
        return ' ';
      }
    );

    // Match standalone storage capacities (64GB, 128GB, 256GB, 512GB, 1024GB, 1TB, 2TB)
    const capRegex = /\b(64|128|256|512|1024)\s*gb\b|\b(1|2)\s*tb\b/gi;
    let m: RegExpExecArray | null;
    while ((m = capRegex.exec(remaining)) !== null) {
      if (m[1]) {
        found.add(Number(m[1]));
      } else if (m[2]) {
        found.add(Number(m[2]) * 1024);
      }
    }
    return Array.from(found).sort((a, b) => a - b);
  };

  const safeParams = isPlainRecord(params) ? params : null;
  const variantText = sanitizeExtensionField(
    safeParams ? ownProp(safeParams, 'selectedVariant') : undefined,
    160
  );
  const titleText = sanitizeExtensionField(
    safeParams ? ownProp(safeParams, 'title') : undefined,
    400
  );

  const variantCaps = variantText ? parseCapacities(variantText) : [];
  const titleCaps = titleText ? parseCapacities(titleText) : [];

  let storageGb: number | null = null;
  if (variantCaps.length === 1) {
    storageGb = variantCaps[0]!;
  } else if (variantCaps.length === 0 && titleCaps.length === 1) {
    storageGb = titleCaps[0]!;
  }

  const hasMultipleStorageInTitle =
    variantCaps.length !== 1 && titleCaps.length > 1;

  // Build clean core device query (strip promotional brackets, Shopee/URL slug noise, and capacity suffixes)
  const cleanModelSearchQuery = stripEcommerceNoiseTokens(titleText)
    .replace(/\b\d+\s*(?:gb|tb)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    storageGb,
    hasMultipleStorageInTitle,
    detectedCapacities: variantCaps.length > 0 ? variantCaps : titleCaps,
    cleanModelSearchQuery: cleanModelSearchQuery || titleText,
  };
}

function computeMedian(values: number[], currency?: string | null): number {
  const valid = denseArrayElements(values, MAX_SAFE_OFFERS).filter(
    (v): v is number =>
      typeof v === 'number' &&
      Number.isFinite(v) &&
      v > 0 &&
      v <= MAX_VALID_VND_PRICE
  );
  if (valid.length === 0) return 0;
  const sorted = [...valid].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 !== 0
      ? sorted[mid]!
      : sanitizeCurrencyPriceValue(
          (sorted[mid - 1]! + sorted[mid]!) / 2,
          currency
        );
  return normalizeFiniteNumber(median);
}

/**
 * Compute Evidence-Based 6-Level Price Verdict per Codex Review P2 refinement:
 * Distinguishes `inflated_fake_sale` (requires explicit strikethrough originalPrice inflation)
 * from `above_market` (higher than median without fake strikethrough claim),
 * `genuine_deal`, `fair_market_price`, `insufficient_data`, and `accessory_skip`.
 */
export function evaluateExtensionPriceVerdict(params: {
  isAccessory: boolean;
  accessoryReason: string | null;
  /** `accessoryReason` as a message key, from detectAccessoryOrJunk. */
  accessoryMessage?: ExtensionVerdictMessage | null;
  isAmbiguousVariant: boolean;
  observedPrice: number | null;
  observedOriginalPrice: number | null;
  offers: MerchantOffer[];
  /** The listing the observed price belongs to, when it is one of `offers`. */
  observedOfferId?: string | null;
  /** Title of the currently inspected listing (even when unmatched in DB). */
  observedTitle?: string | null;
  /** True when a live caller `observedPrice` overrode the stored offer price. */
  hasLiveObservedPrice?: boolean;
  priceHistory: MasterProductPriceHistorySummary | null;
  currency?: string | null;
  categorySlug?: string | null;
}): ExtensionPriceAssessment {
  const safeParams = isPlainRecord(params) ? params : null;
  const isAccessory =
    safeParams !== null && ownProp(safeParams, 'isAccessory') === true;
  const rawAccessoryReason = safeParams
    ? ownProp(safeParams, 'accessoryReason')
    : undefined;
  const accessoryReason = sanitizeBoundedString(rawAccessoryReason, 1000);
  const accessoryMessage = safeParams
    ? normalizeVerdictMessage(ownProp(safeParams, 'accessoryMessage'))
    : null;
  const isAmbiguousVariant =
    safeParams !== null && ownProp(safeParams, 'isAmbiguousVariant') === true;
  const observedPrice = safeParams
    ? readFiniteNumberOrNull(ownProp(safeParams, 'observedPrice'))
    : null;
  const observedOriginalPrice = safeParams
    ? readFiniteNumberOrNull(ownProp(safeParams, 'observedOriginalPrice'))
    : null;
  const rawOffers = safeParams ? ownProp(safeParams, 'offers') : undefined;
  const rawObservedOfferId = safeParams
    ? ownProp(safeParams, 'observedOfferId')
    : undefined;
  const observedOfferId = sanitizeBoundedString(rawObservedOfferId, 256);
  const rawObservedTitle = safeParams
    ? ownProp(safeParams, 'observedTitle')
    : undefined;
  const observedTitle = sanitizeBoundedString(rawObservedTitle, 2000);
  const rawHasLiveObservedPrice = safeParams
    ? ownProp(safeParams, 'hasLiveObservedPrice')
    : undefined;
  const hasLiveObservedPrice =
    typeof rawHasLiveObservedPrice === 'boolean'
      ? rawHasLiveObservedPrice
      : undefined;
  const priceHistory = safeParams
    ? normalizePriceHistoryRecord(ownProp(safeParams, 'priceHistory'))
    : null;
  const currency = safeParams
    ? readSafeTokenString(ownProp(safeParams, 'currency'))
    : null;
  const categorySlug = safeParams
    ? readSafeTokenString(ownProp(safeParams, 'categorySlug'))
    : null;

  const allOffers = denseArrayElements(rawOffers, MAX_SAFE_OFFERS)
    .map((o) => normalizeOfferRecord(o))
    .filter((o): o is MerchantOffer => o !== null);
  // Sold-out, discontinued, and non-new/already-activated listings keep their
  // last price; they set no market reference and are no cheaper option
  // (DOS/Rate#1177, #4818).
  const safeOffers = allOffers.filter(
    (o) => isOfferCurrent(o) && !isOfferNonNew(o)
  );
  const offerCurrency = resolveListingPriceCurrency(
    Object.assign(Object.create(null), {
      currency,
      categorySlug,
      offers: safeOffers,
    })
  );

  if (isAccessory) {
    // A reason without a message key is free text: the client shows it as
    // sent (DOS/Rate#1326).
    const message: ExtensionVerdictMessage | null = !accessoryReason
      ? { messageKey: 'accessory', messageParams: {} }
      : accessoryMessage;
    return {
      verdict: 'accessory_skip',
      badgeLabel: 'Phụ kiện / Linh kiện',
      explanation:
        accessoryReason ||
        'Sản phẩm được nhận diện là phụ kiện/linh kiện, không áp dụng biểu đồ giá thân máy.',
      ...(message ?? {}),
      currency: offerCurrency,
      observedPrice,
      observedOriginalPrice,
      claimedDiscountPct: 0,
      vsMarketMedianPct: null,
      marketMinPrice: null,
      marketMedianPrice: null,
      marketMaxPrice: null,
      historicalMinPrice: null,
      historicalMaxPrice: null,
      cheaperOfferCount: 0,
      maxSavingsAmount: 0,
    };
  }

  const fmtExtPrice = (amount: number) =>
    formatListingPrice(amount, offerCurrency, 'vi');

  // The market reference leaves bait-price listings out, whichever caller
  // (extension lookup or the inspect API) passes the offers (DOS/Rate#797).
  const marketOffers = plausibleOffers(safeOffers);
  const offerPrices = marketOffers
    .map((o) => o.price_current)
    .filter(
      (p) =>
        typeof p === 'number' &&
        Number.isFinite(p) &&
        p > 0 &&
        p <= MAX_VALID_VND_PRICE
    );

  let marketMinPrice: number | null = null;
  let marketMaxPrice: number | null = null;
  for (let i = 0; i < offerPrices.length; i += 1) {
    const p = normalizeFiniteNumber(offerPrices[i]!);
    if (marketMinPrice === null || p < marketMinPrice) marketMinPrice = p;
    if (marketMaxPrice === null || p > marketMaxPrice) marketMaxPrice = p;
  }
  const marketMedianPrice =
    offerPrices.length > 0 ? computeMedian(offerPrices, offerCurrency) : null;

  const rawHistMin = priceHistory?.lowestEverPrice;
  const historicalMinPrice =
    typeof rawHistMin === 'number' &&
    Number.isFinite(rawHistMin) &&
    rawHistMin > 0 &&
    rawHistMin <= MAX_VALID_VND_PRICE
      ? rawHistMin
      : marketMinPrice;
  const rawHistMax = priceHistory?.highestEverPrice;
  const historicalMaxPrice =
    typeof rawHistMax === 'number' &&
    Number.isFinite(rawHistMax) &&
    rawHistMax > 0 &&
    rawHistMax <= MAX_VALID_VND_PRICE
      ? rawHistMax
      : marketMaxPrice;

  if (isAmbiguousVariant) {
    return {
      verdict: 'insufficient_data',
      badgeLabel: 'Chọn dung lượng bộ nhớ',
      explanation:
        'Trang sản phẩm có nhiều tùy chọn bộ nhớ (128GB/256GB/512GB). Hãy chọn phân loại trên trang hoặc trong bảng Rate để so sánh đúng phiên bản.',
      messageKey: 'ambiguous_variant',
      messageParams: {},
      currency: offerCurrency,
      observedPrice,
      observedOriginalPrice,
      claimedDiscountPct: 0,
      vsMarketMedianPct: null,
      marketMinPrice,
      marketMedianPrice,
      marketMaxPrice,
      historicalMinPrice,
      historicalMaxPrice,
      cheaperOfferCount: 0,
      maxSavingsAmount: 0,
    };
  }

  // A price far below every other store is a warning, never a deal: likely a
  // counterfeit, an accessory or a bait listing (DOS/Rate#797). The neutral
  // verdict keeps the extension's allow-list; the label says why. Judged
  // against every other offer, as the offers table judges each row, so the
  // two never disagree about a listing.
  const trimEdgeWsCtrl = (val: string): string => {
    let start = 0;
    let end = val.length;
    while (start < end && /[\s\p{Cc}]/u.test(val[start]!)) start += 1;
    while (end > start && /[\s\p{Cc}]/u.test(val[end - 1]!)) end -= 1;
    return start === 0 && end === val.length ? val : val.slice(start, end);
  };
  const trimmedObservedId =
    typeof observedOfferId === 'string' ? trimEdgeWsCtrl(observedOfferId) : '';
  const normalizedObservedOfferId = normalizeOfferId(observedOfferId);
  const matchesObservedOffer = (o: MerchantOffer): boolean => {
    const trimmedId = typeof o.id === 'string' ? trimEdgeWsCtrl(o.id) : '';
    return (
      o.id === observedOfferId ||
      (trimmedObservedId !== '' && trimmedId === trimmedObservedId) ||
      (normalizedObservedOfferId !== '' &&
        normalizeOfferId(o.id) === normalizedObservedOfferId)
    );
  };
  const matchedObservedOffer = trimmedObservedId
    ? (allOffers.find(matchesObservedOffer) ?? null)
    : null;

  // Already-activated / non-new listings must be identified BEFORE bait and
  // insufficient-history checks so they are never mislabeled as counterfeit/bait,
  // insufficient_history, fake_discount, or genuine_deal, even when no new-unit
  // market median exists (DOS/Rate#4818).
  const isObservedNonNew =
    (observedTitle !== null && isNonNewListingTitle(observedTitle)) ||
    Boolean(matchedObservedOffer && isOfferNonNew(matchedObservedOffer));
  if (isObservedNonNew) {
    const matchedPrice =
      matchedObservedOffer &&
      typeof matchedObservedOffer.price_current === 'number' &&
      Number.isFinite(matchedObservedOffer.price_current) &&
      matchedObservedOffer.price_current > 0 &&
      matchedObservedOffer.price_current <= MAX_VALID_VND_PRICE
        ? matchedObservedOffer.price_current
        : null;
    const nonNewPrice =
      observedPrice &&
      Number.isFinite(observedPrice) &&
      observedPrice > 0 &&
      observedPrice <= MAX_VALID_VND_PRICE
        ? observedPrice
        : matchedPrice;
    const nonNewOrig =
      observedOriginalPrice &&
      Number.isFinite(observedOriginalPrice) &&
      nonNewPrice &&
      observedOriginalPrice > nonNewPrice &&
      observedOriginalPrice <= MAX_VALID_VND_PRICE
        ? observedOriginalPrice
        : null;
    const nonNewClaimedPct =
      nonNewOrig && nonNewPrice
        ? normalizeFiniteNumber(
            Math.round(((nonNewOrig - nonNewPrice) / nonNewOrig) * 1000) / 10
          )
        : 0;
    if (
      nonNewPrice !== null &&
      marketMedianPrice !== null &&
      offerPrices.length > 0
    ) {
      const vsMedian = normalizeFiniteNumber(
        Math.round(
          ((nonNewPrice - marketMedianPrice) / marketMedianPrice) * 1000
        ) / 10
      );
      const cheaperMargin = offerCurrency === 'PCT' ? 0.05 : 50_000;
      const cheaperCount = marketOffers.filter(
        (o) =>
          Number.isFinite(o.price_current) &&
          o.price_current > 0 &&
          o.price_current <= MAX_VALID_VND_PRICE &&
          o.price_current < nonNewPrice - cheaperMargin
      ).length;
      const savingsAmt =
        marketMinPrice && nonNewPrice > marketMinPrice
          ? normalizeFiniteNumber(
              offerCurrency === 'PCT'
                ? Math.round((nonNewPrice - marketMinPrice) * 100) / 100
                : nonNewPrice - marketMinPrice
            )
          : 0;
      return {
        verdict: 'insufficient_data',
        badgeLabel: 'Máy đã kích hoạt / Không phải máy mới',
        explanation: `Tin bán này có dấu hiệu máy đã kích hoạt hoặc không phải máy mới (${fmtExtPrice(nonNewPrice)}), nên không so sánh trực tiếp với đáy giá máy mới (trung vị máy mới: ${fmtExtPrice(marketMedianPrice)}).`,
        messageKey: 'non_new_listing',
        messageParams: { effectivePrice: nonNewPrice, marketMedianPrice },
        currency: offerCurrency,
        observedPrice: nonNewPrice,
        observedOriginalPrice: nonNewOrig,
        claimedDiscountPct: nonNewClaimedPct,
        vsMarketMedianPct: vsMedian,
        marketMinPrice,
        marketMedianPrice,
        marketMaxPrice,
        historicalMinPrice: historicalMinPrice || marketMinPrice || nonNewPrice,
        historicalMaxPrice: historicalMaxPrice || marketMaxPrice || nonNewPrice,
        cheaperOfferCount: cheaperCount,
        maxSavingsAmount: savingsAmt,
      };
    }
    return {
      verdict: 'insufficient_data',
      badgeLabel: 'Máy đã kích hoạt / Không phải máy mới',
      explanation:
        'Tin bán này có dấu hiệu máy đã kích hoạt hoặc không phải máy mới, nên không so sánh trực tiếp với đáy giá máy mới.',
      messageKey: 'non_new_listing_no_market',
      messageParams: {},
      currency: offerCurrency,
      observedPrice: nonNewPrice,
      observedOriginalPrice: nonNewOrig,
      claimedDiscountPct: nonNewClaimedPct,
      vsMarketMedianPct: null,
      marketMinPrice,
      marketMedianPrice,
      marketMaxPrice,
      historicalMinPrice,
      historicalMaxPrice,
      cheaperOfferCount: 0,
      maxSavingsAmount: 0,
    };
  }

  // When every listing in the cluster is unavailable, fall back to all offers
  // only for the bait reference so all-sold-out bait listings match allOffers
  // and DeepInspectWorkspace without polluting market stats (DOS/Rate#1699).
  const baitPool = safeOffers.length > 0 ? safeOffers : allOffers;
  let removedObservedSelf = false;
  const otherOffers = trimmedObservedId
    ? baitPool.filter((o) => {
        if (!o) return false;
        if (!removedObservedSelf && matchesObservedOffer(o)) {
          removedObservedSelf = true;
          return false;
        }
        return true;
      })
    : baitPool;
  const baitReferenceOffers = removedObservedSelf
    ? otherOffers
    : safeOffers.length > 0
      ? marketOffers
      : plausibleOffers(baitPool);
  if (
    typeof observedPrice === 'number' &&
    Number.isFinite(observedPrice) &&
    observedPrice > 0 &&
    observedPrice <= MAX_VALID_VND_PRICE &&
    isImplausiblyLowPrice(observedPrice, baitReferenceOffers)
  ) {
    const fallbackPlausiblePrices = (
      removedObservedSelf
        ? plausibleOffers(baitReferenceOffers)
        : baitReferenceOffers
    )
      .map((o) => {
        const rawPrice: unknown = o.price_current;
        if (typeof rawPrice === 'number') return rawPrice;
        if (typeof rawPrice === 'string') {
          const cleaned = trimEdgeWsCtrl(rawPrice);
          if (
            !cleaned ||
            cleaned.length > 32 ||
            /[\s\p{Cc}]/u.test(cleaned) ||
            /^[+-]?0[xbo]/i.test(cleaned)
          ) {
            return Number.NaN;
          }
          return Number(cleaned);
        }
        return Number.NaN;
      })
      .filter((p) => Number.isFinite(p) && p > 0 && p <= MAX_VALID_VND_PRICE);
    const roundedMedian = sanitizeCurrencyPriceValue(
      marketMedianPrice ??
        computeMedian(fallbackPlausiblePrices, offerCurrency),
      offerCurrency
    );
    return {
      verdict: 'insufficient_data',
      badgeLabel: 'Giá thấp bất thường',
      implausiblyLow: true,
      explanation: `Giá ${fmtExtPrice(observedPrice)} thấp hơn nhiều so với các nơi bán khác (trung vị ${fmtExtPrice(roundedMedian)}): có thể là hàng giả, phụ kiện hoặc tin câu khách. Hãy kiểm tra kỹ gian hàng trước khi mua.`,
      messageKey: 'implausibly_low',
      messageParams: { observedPrice, marketMedianPrice: roundedMedian },
      currency: offerCurrency,
      observedPrice,
      observedOriginalPrice,
      claimedDiscountPct: 0,
      vsMarketMedianPct: null,
      marketMinPrice,
      marketMedianPrice,
      marketMaxPrice,
      historicalMinPrice,
      historicalMaxPrice,
      cheaperOfferCount: 0,
      maxSavingsAmount: 0,
    };
  }

  const effectivePrice =
    observedPrice &&
    Number.isFinite(observedPrice) &&
    observedPrice > 0 &&
    observedPrice <= MAX_VALID_VND_PRICE
      ? observedPrice
      : offerPrices.length > 0
        ? (offerPrices[0] ?? null)
        : null;

  const effectiveOriginalPrice =
    observedOriginalPrice &&
    Number.isFinite(observedOriginalPrice) &&
    effectivePrice &&
    observedOriginalPrice > effectivePrice &&
    observedOriginalPrice <= MAX_VALID_VND_PRICE
      ? observedOriginalPrice
      : null;

  const claimedDiscountPct =
    effectiveOriginalPrice && effectivePrice
      ? normalizeFiniteNumber(
          Math.round(
            ((effectiveOriginalPrice - effectivePrice) /
              effectiveOriginalPrice) *
              1000
          ) / 10
        )
      : 0;

  if (!effectivePrice || !marketMedianPrice || offerPrices.length === 0) {
    return {
      verdict: 'insufficient_data',
      badgeLabel: 'Chưa đủ lịch sử giá',
      explanation:
        'Chưa có đủ điểm dữ liệu lịch sử giá đã xác minh cho mục này.',
      messageKey: 'insufficient_history',
      messageParams: {},
      currency: offerCurrency,
      observedPrice: effectivePrice,
      observedOriginalPrice: effectiveOriginalPrice,
      claimedDiscountPct,
      vsMarketMedianPct: null,
      marketMinPrice,
      marketMedianPrice,
      marketMaxPrice,
      historicalMinPrice,
      historicalMaxPrice,
      cheaperOfferCount: 0,
      maxSavingsAmount: 0,
    };
  }

  const vsMarketMedianPct = normalizeFiniteNumber(
    Math.round(
      ((effectivePrice - marketMedianPrice) / marketMedianPrice) * 1000
    ) / 10
  );

  const cheaperMargin = offerCurrency === 'PCT' ? 0.05 : 50_000;
  const cheaperOffers = marketOffers.filter(
    (o) =>
      Number.isFinite(o.price_current) &&
      o.price_current > 0 &&
      o.price_current <= MAX_VALID_VND_PRICE &&
      o.price_current < effectivePrice - cheaperMargin
  );
  const cheaperOfferCount = cheaperOffers.length;
  const maxSavingsAmount =
    marketMinPrice && effectivePrice > marketMinPrice
      ? normalizeFiniteNumber(
          offerCurrency === 'PCT'
            ? Math.round((effectivePrice - marketMinPrice) * 100) / 100
            : effectivePrice - marketMinPrice
        )
      : 0;

  const histMax = historicalMaxPrice || marketMaxPrice || effectivePrice;
  const histMin = historicalMinPrice || marketMinPrice || effectivePrice;

  // 1. Check for evidence-backed Inflated Fake Sale (requires explicit strikethrough originalPrice)
  if (
    effectiveOriginalPrice &&
    claimedDiscountPct >= 6 &&
    effectivePrice >= marketMedianPrice * 0.98 &&
    (effectiveOriginalPrice > histMax * 1.05 ||
      claimedDiscountPct + vsMarketMedianPct >= 10)
  ) {
    return {
      verdict: 'inflated_fake_sale',
      badgeLabel: 'Cảnh báo giảm giá ảo',
      explanation: `Gian hàng treo giá gạch ngang ${fmtExtPrice(effectiveOriginalPrice)} (-${formatPlainPercent(claimedDiscountPct, 'vi')}%), nhưng giá bán thực tế (${fmtExtPrice(effectivePrice)}) vẫn cao hơn hoặc ngang trung vị thị trường (${fmtExtPrice(marketMedianPrice)}) và vượt đỉnh lịch sử (${fmtExtPrice(histMax)}).`,
      messageKey: 'fake_discount',
      messageParams: {
        originalPrice: effectiveOriginalPrice,
        claimedDiscountPct,
        effectivePrice,
        marketMedianPrice,
        histMax,
      },
      currency: offerCurrency,
      observedPrice: effectivePrice,
      observedOriginalPrice: effectiveOriginalPrice,
      claimedDiscountPct,
      vsMarketMedianPct,
      marketMinPrice,
      marketMedianPrice,
      marketMaxPrice,
      historicalMinPrice: histMin,
      historicalMaxPrice: histMax,
      cheaperOfferCount,
      maxSavingsAmount,
    };
  }

  const validCallerObservedPrice =
    typeof observedPrice === 'number' &&
    Number.isFinite(observedPrice) &&
    observedPrice > 0 &&
    observedPrice <= MAX_VALID_VND_PRICE
      ? observedPrice
      : null;
  const matchedOfferStoredPrice =
    matchedObservedOffer &&
    typeof matchedObservedOffer.price_current === 'number' &&
    Number.isFinite(matchedObservedOffer.price_current) &&
    matchedObservedOffer.price_current > 0 &&
    matchedObservedOffer.price_current <= MAX_VALID_VND_PRICE
      ? matchedObservedOffer.price_current
      : null;
  const hasLiveCallerOverride =
    typeof hasLiveObservedPrice === 'boolean'
      ? hasLiveObservedPrice && validCallerObservedPrice !== null
      : validCallerObservedPrice !== null &&
        (matchedOfferStoredPrice === null ||
          sanitizeCurrencyPriceValue(
            validCallerObservedPrice,
            offerCurrency
          ) !==
            sanitizeCurrencyPriceValue(matchedOfferStoredPrice, offerCurrency));
  const suppressUnavailableDeal =
    Boolean(matchedObservedOffer && isOfferUnavailable(matchedObservedOffer)) &&
    !hasLiveCallerOverride;
  // Deep-discount outliers (>= 15% below market median) require verified
  // seller/listing evidence before receiving a genuine_deal verdict (DOS/Rate#4818).
  const isDeepDiscountOutlier = effectivePrice * 100 <= marketMedianPrice * 85;
  const lacksDeepDiscountSellerEvidence =
    isDeepDiscountOutlier &&
    (!matchedObservedOffer ||
      !hasDeepDiscountSellerEvidence(matchedObservedOffer));
  if (lacksDeepDiscountSellerEvidence) {
    return {
      verdict: 'insufficient_data',
      badgeLabel: 'Chưa đủ lịch sử giá',
      explanation:
        'Chưa có đủ điểm dữ liệu lịch sử giá đã xác minh cho mục này.',
      messageKey: 'insufficient_history',
      messageParams: {},
      currency: offerCurrency,
      observedPrice: effectivePrice,
      observedOriginalPrice: effectiveOriginalPrice,
      claimedDiscountPct,
      vsMarketMedianPct,
      marketMinPrice,
      marketMedianPrice,
      marketMaxPrice,
      historicalMinPrice: histMin,
      historicalMaxPrice: histMax,
      cheaperOfferCount,
      maxSavingsAmount,
    };
  }

  // 2. Genuine Deal: at or below historical/market minimum or >= 3% below market median
  if (
    !suppressUnavailableDeal &&
    (effectivePrice <= histMin * 1.005 || vsMarketMedianPct <= -3)
  ) {
    return {
      verdict: 'genuine_deal',
      badgeLabel: 'Giá Tốt Thực Sự',
      explanation: `Giá hiện tại (${fmtExtPrice(effectivePrice)}) đang ở vùng đáy lịch sử (trung vị thị trường: ${fmtExtPrice(marketMedianPrice)}).`,
      messageKey: 'genuine_deal',
      messageParams: { effectivePrice, marketMedianPrice },
      currency: offerCurrency,
      observedPrice: effectivePrice,
      observedOriginalPrice: effectiveOriginalPrice,
      claimedDiscountPct,
      vsMarketMedianPct,
      marketMinPrice,
      marketMedianPrice,
      marketMaxPrice,
      historicalMinPrice: histMin,
      historicalMaxPrice: histMax,
      cheaperOfferCount,
      maxSavingsAmount,
    };
  }

  // 3. Above Market (without fake strikethrough promotion)
  if (vsMarketMedianPct >= 6) {
    return {
      verdict: 'above_market',
      badgeLabel: `Cao hơn thị trường +${formatPlainPercent(vsMarketMedianPct, 'vi')}%`,
      explanation: `Giá đang xem (${fmtExtPrice(effectivePrice)}) cao hơn trung vị thị trường (${fmtExtPrice(marketMedianPrice)}) khoảng ${formatPlainPercent(vsMarketMedianPct, 'vi')}%, nhưng shop không treo giá gạch ngang khống.`,
      messageKey: 'above_market',
      messageParams: { effectivePrice, marketMedianPrice, vsMarketMedianPct },
      currency: offerCurrency,
      observedPrice: effectivePrice,
      observedOriginalPrice: effectiveOriginalPrice,
      claimedDiscountPct,
      vsMarketMedianPct,
      marketMinPrice,
      marketMedianPrice,
      marketMaxPrice,
      historicalMinPrice: histMin,
      historicalMaxPrice: histMax,
      cheaperOfferCount,
      maxSavingsAmount,
    };
  }

  // 4. Fair Market Price
  return {
    verdict: 'fair_market_price',
    badgeLabel: 'Giá Chuẩn Thị Trường',
    explanation: `Giá hiện tại (${fmtExtPrice(effectivePrice)}) nằm trong biên độ ổn định quanh trung vị thị trường (${fmtExtPrice(marketMedianPrice)}).`,
    messageKey: 'fair_market',
    messageParams: { effectivePrice, marketMedianPrice },
    currency: offerCurrency,
    observedPrice: effectivePrice,
    observedOriginalPrice: effectiveOriginalPrice,
    claimedDiscountPct,
    vsMarketMedianPct,
    marketMinPrice,
    marketMedianPrice,
    marketMaxPrice,
    historicalMinPrice: histMin,
    historicalMaxPrice: histMax,
    cheaperOfferCount,
    maxSavingsAmount,
  };
}

const SAFE_EXTERNAL_ID_REGEX = /^[a-zA-Z0-9._-]{1,128}$/;

export function isValidExternalEntityId(val: string): boolean {
  return (
    typeof val === 'string' &&
    !/\p{Cc}/u.test(val) &&
    SAFE_EXTERNAL_ID_REGEX.test(val) &&
    /[a-zA-Z0-9]/.test(val) &&
    !/^0+$/.test(val) &&
    !val.startsWith('.') &&
    !val.endsWith('.') &&
    !val.includes('..') &&
    !isUnsafeObjectKey(val) &&
    !/^(?:null|undefined|nan|none|infinity|-infinity|true|false|__proto__|constructor|prototype)$/i.test(
      val
    )
  );
}

const EXTERNAL_ID_PREFIX_BY_PLATFORM = new Map<
  SupportedEcommercePlatform,
  string
>([
  ['tiktok', 'tts-'],
  ['cellphones', 'cps-'],
  ['tgdd', 'tgdd-'],
  ['dienmayxanh', 'dmx-'],
  ['topzone', 'tz-'],
  ['fptshop', 'fpt-'],
  ['hoangha', 'hhm-'],
  ['didongviet', 'ddv-'],
  ['phongvu', 'pv-'],
  ['gearvn', 'gearvn-'],
  ['nguyenkim', 'nk-'],
  ['shopdunk', 'shopdunk-'],
  ['hacom', 'hacom-'],
  ['clickbuy', 'cb-'],
  ['viettelstore', 'vts-'],
  ['pico', 'pico-'],
  ['mediamart', 'mm-'],
  ['memoryzone', 'mz-'],
  ['anphatpc', 'ap-'],
]);

const WAVE_UNDERSCORE_PLATFORMS = new Set<SupportedEcommercePlatform>([
  'nguyenkim',
  'shopdunk',
  'hacom',
  'clickbuy',
  'viettelstore',
  'pico',
  'mediamart',
  'memoryzone',
]);

export function buildCandidateExternalItemIds(params: {
  externalId?: string | null;
  shopId?: string | null;
  platform?: SupportedEcommercePlatform | null;
}): string[] {
  const safeParams = isPlainRecord(params) ? params : null;
  const rawExternalId = sanitizeExtensionField(
    safeParams ? ownProp(safeParams, 'externalId') : undefined,
    128
  );
  const cleanExternalId = isValidExternalEntityId(rawExternalId)
    ? rawExternalId
    : null;
  const rawShopId = sanitizeExtensionField(
    safeParams ? ownProp(safeParams, 'shopId') : undefined,
    128
  );
  const cleanShopId = isValidExternalEntityId(rawShopId) ? rawShopId : null;
  const rawPlatform = safeParams ? ownProp(safeParams, 'platform') : undefined;
  const platform =
    getExtensionPlatformCapability(rawPlatform)?.platform ?? null;

  const candidateItemIds = new Set<string>();
  if (!cleanExternalId) {
    return [];
  }

  const prefix = platform
    ? EXTERNAL_ID_PREFIX_BY_PLATFORM.get(platform)
    : undefined;
  const lowerCleanExternalId = cleanExternalId.toLowerCase();
  const isOverlongRetailSlug = (slug: string): boolean =>
    Boolean(prefix && platform !== 'anphatpc' && slug.length > 120);
  const barePrefixedExternal =
    prefix &&
    lowerCleanExternalId.startsWith(prefix) &&
    cleanExternalId.length > prefix.length
      ? cleanExternalId.slice(prefix.length)
      : cleanExternalId;
  if (isOverlongRetailSlug(barePrefixedExternal)) {
    return [];
  }

  // When a legacy `tgdd-` externalId is queried on `topzone` or `dienmayxanh`,
  // enqueue the canonical `tz-` / `dmx-` IDs first so canonical listings win.
  if (
    prefix &&
    (platform === 'topzone' || platform === 'dienmayxanh') &&
    /^tgdd-/i.test(cleanExternalId)
  ) {
    const bareMwg = cleanExternalId.replace(/^tgdd-/i, '');
    if (bareMwg && bareMwg.length <= 120) {
      for (const canonicalCandidate of [
        `${prefix}${bareMwg}`,
        `${prefix}${bareMwg.toLowerCase()}`,
      ]) {
        if (isValidExternalEntityId(canonicalCandidate)) {
          candidateItemIds.add(canonicalCandidate);
        }
      }
    }
  }

  candidateItemIds.add(cleanExternalId);
  if (isValidExternalEntityId(lowerCleanExternalId)) {
    candidateItemIds.add(lowerCleanExternalId);
  }
  // `shopId_itemId` underscore splitting applies only to non-prefixed marketplaces
  // (`shopee`, `lazada`, `tiki`); retail slugs with `_` must not split into numeric suffixes.
  if (!prefix && cleanExternalId.includes('_')) {
    const parts = cleanExternalId.split('_');
    if (parts[1] && isValidExternalEntityId(parts[1])) {
      candidateItemIds.add(parts[1]);
    }
  }
  if (!prefix && cleanShopId && !cleanExternalId.includes('_')) {
    candidateItemIds.add(`${cleanShopId}_${cleanExternalId}`);
  }
  if (prefix) {
    const rawSlugs = [cleanExternalId];
    if (
      lowerCleanExternalId.startsWith(prefix) &&
      cleanExternalId.length > prefix.length
    ) {
      rawSlugs.push(cleanExternalId.slice(prefix.length));
    }
    for (const slugCandidate of rawSlugs) {
      if (isOverlongRetailSlug(slugCandidate)) continue;
      const lowerSlug = slugCandidate.toLowerCase();
      const prefixed = `${prefix}${slugCandidate}`;
      if (isValidExternalEntityId(prefixed)) {
        candidateItemIds.add(prefixed);
      }
      const lowerPrefixed = `${prefix}${lowerSlug}`;
      if (isValidExternalEntityId(lowerPrefixed)) {
        candidateItemIds.add(lowerPrefixed);
      }
      if (
        platform &&
        WAVE_UNDERSCORE_PLATFORMS.has(platform) &&
        lowerSlug.includes('_')
      ) {
        const waveEncoded = `${prefix}${lowerSlug.replace(/_/g, '_5f')}`;
        if (isValidExternalEntityId(waveEncoded)) {
          candidateItemIds.add(waveEncoded);
        }
      }
      if (platform === 'anphatpc') {
        const apCandidate = sanitizeAnPhatItemId(slugCandidate);
        if (apCandidate && isValidExternalEntityId(apCandidate)) {
          candidateItemIds.add(apCandidate);
        }
      }
    }
  }
  if (platform === 'topzone' || platform === 'dienmayxanh') {
    const bareMwg = cleanExternalId.replace(/^(?:tz|dmx|tgdd)-/i, '');
    if (bareMwg && bareMwg.length <= 120) {
      for (const mwgCandidate of [
        `tgdd-${bareMwg}`,
        `tgdd-${bareMwg.toLowerCase()}`,
      ]) {
        if (isValidExternalEntityId(mwgCandidate)) {
          candidateItemIds.add(mwgCandidate);
        }
      }
    }
  }
  return Array.from(candidateItemIds);
}

export function doesOfferUrlMatchCandidateIds(
  offerUrl: string,
  candidateItemIds: Iterable<string>
): boolean {
  if (
    typeof offerUrl !== 'string' ||
    offerUrl.length > MAX_EXTENSION_URL_LENGTH ||
    /\p{Cc}/u.test(offerUrl) ||
    HAS_LONE_SURROGATE_RE.test(offerUrl) ||
    !offerUrl.trim()
  ) {
    return false;
  }
  if (typeof candidateItemIds !== 'object' || candidateItemIds === null) {
    return false;
  }
  let pathAndSearch = offerUrl;
  try {
    const parsed = new URL(offerUrl);
    pathAndSearch = `${parsed.pathname}${parsed.search}`;
  } catch {
    // Keep raw string when URL parsing fails
  }
  let candidates: unknown[];
  if (safeIsArray(candidateItemIds)) {
    candidates = denseArrayElements(candidateItemIds, MAX_SAFE_OFFERS);
  } else {
    candidates = [];
    try {
      const iterFn = (candidateItemIds as Partial<Iterable<unknown>>)[
        Symbol.iterator
      ];
      if (typeof iterFn !== 'function') return false;
      for (const item of candidateItemIds) {
        candidates.push(item);
        if (candidates.length >= MAX_SAFE_OFFERS) break;
      }
    } catch {
      return false;
    }
  }
  for (const id of candidates) {
    if (
      typeof id === 'string' &&
      !/\p{Cc}/u.test(id) &&
      !HAS_LONE_SURROGATE_RE.test(id) &&
      id.length >= 4 &&
      isValidExternalEntityId(id) &&
      pathAndSearch.includes(id)
    ) {
      return true;
    }
  }
  return false;
}

export function resolveExtensionEntityType(
  master: Pick<MasterProduct, 'entity_type'> | null | undefined,
  categorySlug: string | null | undefined
): ExtensionEntityType {
  const raw = isPlainRecord(master)
    ? ownProp(master, 'entity_type')
    : undefined;
  const safeCategorySlug = readSafeTokenString(categorySlug);
  if (raw === 'organization' || isOrganizationCategorySlug(safeCategorySlug)) {
    return 'organization';
  }
  if (raw === 'place' || isPlaceCategorySlug(safeCategorySlug)) {
    return 'place';
  }
  if (raw === 'service' || isServiceCategorySlug(safeCategorySlug)) {
    return 'service';
  }
  return 'product';
}

/**
 * Run gatekeeper and 6-level price verdict for inspect and MCP audit callers,
 * forwarding resolved entityType, categorySlug, and currency.
 */
export function evaluateInspectListingVerdict(params: {
  inspection: Pick<
    UrlInspectionResult,
    'matchedType' | 'matchedOffer' | 'allOffers' | 'priceHistory'
  >;
  masterProduct: Pick<MasterProduct, 'name' | 'entity_type'> | null;
  categorySlug?: string | null;
  currency?: string | null;
  url: string;
  fallbackTitle: string;
  queryPrice: number | null;
  observedPrice: number;
  observedOriginalPrice: number;
}): {
  entityType: ExtensionEntityType;
  gatekeeper: ReturnType<typeof detectAccessoryOrJunk>;
  priceVerdict: ExtensionPriceAssessment;
} {
  const safeParams = isPlainRecord(params) ? params : null;
  const rawInspection = safeParams
    ? ownProp(safeParams, 'inspection')
    : undefined;
  const safeInspection = isPlainRecord(rawInspection) ? rawInspection : null;
  const matchedType = safeInspection
    ? ownProp(safeInspection, 'matchedType')
    : undefined;
  const rawMatchedOffer = safeInspection
    ? ownProp(safeInspection, 'matchedOffer')
    : undefined;
  const safeMatchedOffer = normalizeOfferRecord(rawMatchedOffer);
  const rawAllOffers = safeInspection
    ? ownProp(safeInspection, 'allOffers')
    : undefined;
  const allOffers = denseArrayElements(rawAllOffers, MAX_SAFE_OFFERS)
    .map((o) => normalizeOfferRecord(o))
    .filter((o): o is MerchantOffer => o !== null);
  const priceHistory = safeInspection
    ? normalizePriceHistoryRecord(ownProp(safeInspection, 'priceHistory'))
    : null;

  const rawMaster = safeParams
    ? ownProp(safeParams, 'masterProduct')
    : undefined;
  const safeMaster = isPlainRecord(rawMaster) ? rawMaster : null;
  const masterName = safeMaster ? ownProp(safeMaster, 'name') : undefined;
  const masterEntityType = safeMaster
    ? ownProp(safeMaster, 'entity_type')
    : undefined;
  const sanitizedMaster = safeMaster
    ? (Object.assign(Object.create(null), {
        name: sanitizeBoundedString(masterName, MAX_SAFE_NAME_LENGTH) ?? '',
        entity_type: readSafeEntityType(masterEntityType),
      }) as Pick<MasterProduct, 'name' | 'entity_type'>)
    : null;

  const categorySlug = safeParams
    ? readSafeTokenString(ownProp(safeParams, 'categorySlug'))
    : null;
  const currency = safeParams
    ? readSafeTokenString(ownProp(safeParams, 'currency'))
    : null;
  const rawUrl = safeParams ? ownProp(safeParams, 'url') : undefined;
  const url = sanitizeBoundedString(rawUrl, MAX_EXTENSION_URL_LENGTH) ?? '';
  const rawFallbackTitle = safeParams
    ? ownProp(safeParams, 'fallbackTitle')
    : undefined;
  const fallbackTitle =
    sanitizeBoundedString(rawFallbackTitle, MAX_SAFE_NAME_LENGTH) ?? '';
  const queryPrice = safeParams
    ? readFiniteNumberOrNull(ownProp(safeParams, 'queryPrice'))
    : null;
  const observedPrice =
    (safeParams
      ? readFiniteNumberOrNull(ownProp(safeParams, 'observedPrice'))
      : null) ?? 0;
  const observedOriginalPrice =
    (safeParams
      ? readFiniteNumberOrNull(ownProp(safeParams, 'observedOriginalPrice'))
      : null) ?? 0;

  const entityType = resolveExtensionEntityType(sanitizedMaster, categorySlug);
  const gatekeeper = detectAccessoryOrJunk({
    title: safeMatchedOffer?.title || sanitizedMaster?.name || fallbackTitle,
    url,
    price: observedPrice > 0 ? observedPrice : null,
    categorySlug,
    entityType,
    currency,
  });

  const rawMatchedOfferPrice = parseFiniteDecimalInput(
    safeMatchedOffer?.price_current
  );
  const matchedOfferHasPositivePrice =
    Number.isFinite(rawMatchedOfferPrice) &&
    rawMatchedOfferPrice > 0 &&
    rawMatchedOfferPrice <= MAX_VALID_VND_PRICE;

  const priceVerdict = evaluateExtensionPriceVerdict({
    isAccessory: gatekeeper.isAccessory,
    accessoryReason: gatekeeper.reason,
    accessoryMessage: gatekeeper.message,
    isAmbiguousVariant: false,
    observedPrice: observedPrice > 0 ? observedPrice : null,
    observedOriginalPrice:
      observedOriginalPrice > 0 ? observedOriginalPrice : null,
    offers: allOffers,
    // The observed price is the matched listing's: an exact product_listing
    // URL always identifies its matchedOffer (so an unpriced/sold-out listing
    // never inherits a genuine_deal verdict from masterMinPrice), whereas a
    // fallback offer for a slug or keyword only matches when unoverridden and priced.
    observedOfferId:
      matchedType === 'product_listing' ||
      (queryPrice === null && matchedOfferHasPositivePrice)
        ? (safeMatchedOffer?.id ?? null)
        : null,
    observedTitle:
      matchedType === 'product_listing'
        ? safeMatchedOffer?.title || fallbackTitle || null
        : fallbackTitle || null,
    hasLiveObservedPrice: typeof queryPrice === 'number' && queryPrice > 0,
    priceHistory,
    currency,
    categorySlug,
  });

  return { entityType, gatekeeper, priceVerdict };
}

function buildFallbackExtensionReviewSummary(
  master: MasterProduct
): ReviewAnalysisSummary {
  const safeMaster = isPlainRecord(master) ? master : null;
  const rawTotalRevs = safeMaster
    ? readFiniteNumberOrNull(ownProp(safeMaster, 'total_reviews'))
    : null;
  const totalRevs =
    rawTotalRevs !== null && rawTotalRevs > 0 ? Math.floor(rawTotalRevs) : 0;
  const rawAuthRevs = safeMaster
    ? readFiniteNumberOrNull(ownProp(safeMaster, 'authentic_review_count'))
    : null;
  const authRevs =
    rawAuthRevs !== null && rawAuthRevs >= 0
      ? Math.min(totalRevs, Math.floor(rawAuthRevs))
      : totalRevs;
  const authPct =
    totalRevs > 0
      ? Math.min(100, Math.max(0, Math.round((authRevs / totalRevs) * 100)))
      : 100;
  return {
    total_analyzed: totalRevs,
    authentic_pct: authPct,
    suspicious_pct: 0,
    fake_pct: Math.max(0, 100 - authPct),
    pros: [],
    cons: [],
    ai_summary: null,
  };
}

export interface ExtensionLookupReaders {
  readonly getMasterProducts?: typeof getMasterProducts;
  readonly getMasterProductBySlug?: typeof getMasterProductBySlug;
  readonly getRateClient?: typeof getRateClient;
  readonly getCategorySlugMap?: typeof getCategorySlugMap;
  readonly resolveListingItemContext?: typeof resolveListingItemContext;
  readonly resolveVariantItemContext?: typeof resolveVariantItemContext;
  readonly getMasterProductOffers?: typeof getMasterProductOffers;
  readonly getMasterProductPriceHistory?: typeof getMasterProductPriceHistory;
  readonly getMasterProductReviews?: typeof getMasterProductReviews;
  readonly getMasterProductReviewSummary?: typeof getMasterProductReviewSummary;
  readonly getMerchantsList?: typeof getMerchantsList;
  readonly getItemSlugsFor?: typeof getItemSlugsFor;
}

function normalizeItemContextRecord(raw: unknown): ApiItemContext | null {
  if (!isPlainRecord(raw)) return null;
  const rawItem = ownProp(raw, 'item');
  const rawSelected = ownProp(raw, 'selected');
  if (!isPlainRecord(rawItem) || !isPlainRecord(rawSelected)) return null;
  const safeItem = copySafeOwnRecord(rawItem);
  const safeSelected = copySafeOwnRecord(rawSelected);
  if (!safeItem || !safeSelected) return null;
  if (
    typeof ownProp(safeItem, 'id') !== 'string' ||
    typeof ownProp(safeItem, 'slug') !== 'string' ||
    typeof ownProp(safeSelected, 'slug') !== 'string'
  ) {
    return null;
  }
  const safeVariants = denseArrayElements(ownProp(raw, 'variants'))
    .map((v) => copySafeOwnRecord(v))
    .filter((v): v is Record<string, unknown> => v !== null);
  return Object.assign(Object.create(null), {
    item: safeItem,
    selected: safeSelected,
    variants: safeVariants,
    sizeChosen: ownProp(raw, 'sizeChosen') === true,
    sizeMismatch: ownProp(raw, 'sizeMismatch') === true,
  }) as unknown as ApiItemContext;
}

/**
 * Fast-Path Read-Only Lookup for Rate Browser Extension MV3 (`GET /api/v1/rate/extension/lookup`).
 * Strictly Read-Only: Never invokes AI Spec Enricher or mutates `rate.master_products`.
 */
export async function lookupExtensionProduct(
  params: ExtensionLookupParams,
  readers?: ExtensionLookupReaders
): Promise<ExtensionLookupResponse> {
  const safeParams = isPlainRecord(params) ? params : null;
  const rawMode = safeParams ? ownProp(safeParams, 'mode') : undefined;
  const rawUrl = safeParams ? ownProp(safeParams, 'url') : undefined;
  const rawPlatform = safeParams ? ownProp(safeParams, 'platform') : undefined;
  const rawCategorySlug = safeParams
    ? ownProp(safeParams, 'categorySlug')
    : undefined;
  const rawCurrency = safeParams ? ownProp(safeParams, 'currency') : undefined;
  const rawPrice = safeParams ? ownProp(safeParams, 'price') : undefined;
  const rawOriginalPrice = safeParams
    ? ownProp(safeParams, 'originalPrice')
    : undefined;
  const rawTitle = safeParams ? ownProp(safeParams, 'title') : undefined;
  const rawSelectedVariant = safeParams
    ? ownProp(safeParams, 'selectedVariant')
    : undefined;
  const rawExternalId = safeParams
    ? ownProp(safeParams, 'externalId')
    : undefined;
  const rawShopId = safeParams ? ownProp(safeParams, 'shopId') : undefined;

  const paramUrl = typeof rawUrl === 'string' ? rawUrl : null;
  const paramPlatform = typeof rawPlatform === 'string' ? rawPlatform : null;
  const paramCategorySlug = readSafeTokenString(rawCategorySlug);
  const paramCurrency = readSafeTokenString(rawCurrency);
  const paramTitle = typeof rawTitle === 'string' ? rawTitle : null;
  const paramSelectedVariant =
    typeof rawSelectedVariant === 'string' ? rawSelectedVariant : null;

  const getMasterProductsFn =
    resolveObjectMethod<
      NonNullable<ExtensionLookupReaders['getMasterProducts']>
    >(readers, 'getMasterProducts') ?? getMasterProducts;
  const getMasterProductBySlugFn =
    resolveObjectMethod<
      NonNullable<ExtensionLookupReaders['getMasterProductBySlug']>
    >(readers, 'getMasterProductBySlug') ?? getMasterProductBySlug;
  const getRateClientFn =
    resolveObjectMethod<NonNullable<ExtensionLookupReaders['getRateClient']>>(
      readers,
      'getRateClient'
    ) ?? getRateClient;
  const getCategorySlugMapFn =
    resolveObjectMethod<
      NonNullable<ExtensionLookupReaders['getCategorySlugMap']>
    >(readers, 'getCategorySlugMap') ?? getCategorySlugMap;
  const resolveListingItemContextFn =
    resolveObjectMethod<
      NonNullable<ExtensionLookupReaders['resolveListingItemContext']>
    >(readers, 'resolveListingItemContext') ?? resolveListingItemContext;
  const resolveVariantItemContextFn =
    resolveObjectMethod<
      NonNullable<ExtensionLookupReaders['resolveVariantItemContext']>
    >(readers, 'resolveVariantItemContext') ?? resolveVariantItemContext;
  const getMasterProductOffersFn =
    resolveObjectMethod<
      NonNullable<ExtensionLookupReaders['getMasterProductOffers']>
    >(readers, 'getMasterProductOffers') ?? getMasterProductOffers;
  const getMasterProductPriceHistoryFn =
    resolveObjectMethod<
      NonNullable<ExtensionLookupReaders['getMasterProductPriceHistory']>
    >(readers, 'getMasterProductPriceHistory') ?? getMasterProductPriceHistory;
  const getMasterProductReviewsFn =
    resolveObjectMethod<
      NonNullable<ExtensionLookupReaders['getMasterProductReviews']>
    >(readers, 'getMasterProductReviews') ?? getMasterProductReviews;
  const getMasterProductReviewSummaryFn =
    resolveObjectMethod<
      NonNullable<ExtensionLookupReaders['getMasterProductReviewSummary']>
    >(readers, 'getMasterProductReviewSummary') ??
    getMasterProductReviewSummary;
  const getMerchantsListFn =
    resolveObjectMethod<
      NonNullable<ExtensionLookupReaders['getMerchantsList']>
    >(readers, 'getMerchantsList') ?? getMerchantsList;
  const getItemSlugsForFn =
    resolveObjectMethod<NonNullable<ExtensionLookupReaders['getItemSlugsFor']>>(
      readers,
      'getItemSlugsFor'
    ) ?? getItemSlugsFor;

  const mode = rawMode === 'pill' ? 'pill' : 'full';
  const canonicalUrl = canonicalizeProductUrl(paramUrl);
  const platform = detectPlatformFromInput(
    paramPlatform,
    canonicalUrl || paramUrl
  );
  const capability = getExtensionPlatformCapability(platform);
  const requestedCategorySlug = isCanonicalCategorySlug(paramCategorySlug)
    ? paramCategorySlug
    : null;
  const preLookupEntityType = requestedCategorySlug
    ? resolveExtensionEntityType(null, requestedCategorySlug)
    : null;

  const preLookupCurrency = resolveListingPriceCurrency(
    Object.assign(Object.create(null), {
      categorySlug: paramCategorySlug,
      currency: paramCurrency,
    })
  );
  const sanitizePreLookupPrice = (val: unknown): number | null => {
    if (
      typeof val !== 'number' ||
      !Number.isFinite(val) ||
      val <= 0 ||
      val > MAX_VALID_VND_PRICE
    ) {
      return null;
    }
    const targetCurrency =
      preLookupCurrency === 'PCT' ||
      (!paramCurrency && !paramCategorySlug && val >= 1)
        ? 'PCT'
        : preLookupCurrency;
    const sanitized = sanitizeCurrencyPriceValue(val, targetCurrency);
    return sanitized > 0 ? sanitized : null;
  };
  const observedPrice = sanitizePreLookupPrice(rawPrice);
  const observedOriginalPrice = sanitizePreLookupPrice(rawOriginalPrice);

  const urlKeyword = extractKeywordFromProductUrl(canonicalUrl || paramUrl);
  const effectiveTitle = sanitizeExtensionField(paramTitle, 400) || urlKeyword;

  // Step 1: Accessory / Junk Gatekeeper
  const gatekeeper = detectAccessoryOrJunk({
    title: effectiveTitle,
    url: canonicalUrl || paramUrl,
    price: observedPrice,
    categorySlug: paramCategorySlug,
    entityType: preLookupEntityType,
    currency: preLookupCurrency,
  });

  const { storageGb, hasMultipleStorageInTitle, cleanModelSearchQuery } =
    extractStorageAndAmbiguity({
      title: effectiveTitle,
      selectedVariant: paramSelectedVariant,
    });

  if (gatekeeper.isAccessory) {
    return {
      matchStatus: 'accessory_skip',
      platform,
      capability,
      canonicalUrl,
      detectedStorageGb: storageGb,
      isAccessoryOrPart: true,
      accessoryReason: gatekeeper.reason,
      variantCandidates: [],
      priceAssessment: evaluateExtensionPriceVerdict({
        isAccessory: true,
        accessoryReason: gatekeeper.reason,
        accessoryMessage: gatekeeper.message,
        isAmbiguousVariant: false,
        observedPrice,
        observedOriginalPrice,
        offers: [],
        priceHistory: null,
        currency: preLookupCurrency,
        categorySlug: requestedCategorySlug ?? paramCategorySlug,
      }),
      masterProduct: null,
      matchedOffer: null,
      topCheaperOffers: [],
      allOffers: [],
      merchantProfile: null,
      reviewSummary: null,
      priceHistory: null,
      categorySlug: requestedCategorySlug ?? 'smartphones',
      entityType: null,
      currency: preLookupCurrency,
      compareUrl: null,
      productDetailUrl: null,
      leaderboardUrl: null,
      versusUrl: null,
      topRivalName: null,
      leaderboardStandings: null,
      radarSignal: null,
    };
  }

  // Step 2: Resolve external item ID from URL or explicit parameter
  const parsedFromUrl = canonicalUrl
    ? parseEcommerceUrlOrQuery(canonicalUrl)
    : null;
  const sanitizedParamExternalId = sanitizeExtensionField(rawExternalId, 128);
  const rawExternalIdSafe =
    (isValidExternalEntityId(sanitizedParamExternalId)
      ? sanitizedParamExternalId
      : null) ||
    parsedFromUrl?.platformItemId ||
    null;
  const sanitizedParamShopId = sanitizeExtensionField(rawShopId, 128);
  const effectiveShopId =
    (isValidExternalEntityId(sanitizedParamShopId)
      ? sanitizedParamShopId
      : null) ||
    parsedFromUrl?.platformShopId ||
    null;

  // Normalize externalId (handle both `shopId_itemId`, platform prefixes, and raw `itemId`)
  const candidateItemIds = new Set<string>(
    buildCandidateExternalItemIds({
      externalId: rawExternalIdSafe,
      shopId: effectiveShopId,
      platform,
    })
  );

  // Step 3: Search candidate Master Products in DB (Read-Only)
  const searchKeyword = cleanModelSearchQuery || effectiveTitle || '';
  // The search returns every model whose text contains the title, newest
  // first: rank them so the 16e never answers for the 16 (DOS/Rate#1379),
  // with the title's storage size breaking ties between sizes of the best
  // model. The ranking reads the cleaned keyword the search used, without
  // bracketed promotions, and sees enough rows that an older exact model is
  // not cut off by the limit.
  const rawSearchCandidates = searchKeyword
    ? denseArrayElements(
        await getMasterProductsFn({ search: searchKeyword, limit: 48 })
      )
        .map((c) => normalizeMasterProductRecord(c))
        .filter((c): c is MasterProduct => c !== null)
    : [];
  const catalogCandidates = searchKeyword
    ? rankModelCandidates(searchKeyword, rawSearchCandidates, storageGb)
    : [];

  let matchedMaster: MasterProduct | null = null;
  let matchStatus: ExtensionMatchStatus = 'not_found';
  // The listing is known but its model is not published (DOS/Rate#769).
  let listingOfUnpublishedModel = false;

  // Try matching via URL / externalId inspection if available
  const internalSlugCandidate =
    parsedFromUrl?.internalSlug ||
    (rawExternalIdSafe
      ? parseEcommerceUrlOrQuery(rawExternalIdSafe).internalSlug
      : null);
  if (internalSlugCandidate) {
    const bySlug = normalizeMasterProductRecord(
      await getMasterProductBySlugFn(internalSlugCandidate)
    );
    if (bySlug) {
      matchedMaster = bySlug;
      matchStatus = 'canonical_model';
    }
  }

  if (!matchedMaster && candidateItemIds.size > 0) {
    const client = getRateClientFn();
    const fromFn = resolveObjectMethod<(table: string) => unknown>(
      client,
      'from'
    );
    if (fromFn) {
      const orderedCandidates = Array.from(candidateItemIds);
      let limitProdFn: ((n: number) => PromiseLike<unknown>) | null = null;
      let prodRes: unknown;
      try {
        const productsTable = fromFn('products');
        const selectProdFn = resolveObjectMethod<(cols: string) => unknown>(
          productsTable,
          'select'
        );
        const prodSelected = selectProdFn
          ? selectProdFn('cluster_id, platform, platform_item_id')
          : null;
        const inProdFn = resolveObjectMethod<
          (col: string, vals: string[]) => unknown
        >(prodSelected, 'in');
        const prodIn = inProdFn
          ? inProdFn('platform_item_id', orderedCandidates)
          : null;
        const notProdFn = resolveObjectMethod<
          (col: string, op: string, val: null) => unknown
        >(prodIn, 'not');
        const prodNot = notProdFn ? notProdFn('cluster_id', 'is', null) : null;
        const eqProdFn = platform
          ? resolveObjectMethod<(col: string, val: string) => unknown>(
              prodNot,
              'eq'
            )
          : null;
        const finalProdQuery =
          platform && eqProdFn ? eqProdFn('platform', platform) : prodNot;
        limitProdFn = resolveObjectMethod<(n: number) => PromiseLike<unknown>>(
          finalProdQuery,
          'limit'
        );
        if (limitProdFn) {
          prodRes = await limitProdFn(10);
        }
      } catch (err) {
        if (isRateDataUnavailable(err)) throw err;
        const errDetails = extractPostgrestErrorDetails(err);
        log.error('extension_lookup_products_failed', {
          candidateItemIds: orderedCandidates,
          message: errDetails.message,
          code: errDetails.code,
        });
        throw new RateDataUnavailableError('products', errDetails);
      }

      let prodRows: unknown[] = [];
      if (limitProdFn) {
        const prodEnvelope = readPostgrestEnvelope(prodRes);
        if (!prodEnvelope.ok) {
          const errDetails = extractPostgrestErrorDetails(prodEnvelope.error);
          log.error('extension_lookup_products_failed', {
            candidateItemIds: orderedCandidates,
            reason: prodEnvelope.reason,
            status: prodEnvelope.status,
            message: errDetails.message,
            code: errDetails.code,
          });
          throw new RateDataUnavailableError('products', errDetails);
        }

        const prodArray = readPlainPostgrestArray(prodEnvelope.data);
        if (!prodArray.ok) {
          log.error('extension_lookup_products_malformed_data', {
            candidateItemIds: orderedCandidates,
            status: prodEnvelope.status,
          });
          throw new RateDataUnavailableError('products', {
            message: 'Malformed products response data',
          });
        }
        prodRows = prodArray.items;
      }
      const eligibleProdRows = prodRows
        .map((r) => {
          if (!isPlainRecord(r)) return null;
          const clusterId = sanitizeBoundedString(
            ownProp(r, 'cluster_id'),
            256
          );
          const rowPlatform = sanitizeBoundedString(
            ownProp(r, 'platform'),
            MAX_SAFE_TOKEN_LENGTH
          );
          const rowItemId = sanitizeBoundedString(
            ownProp(r, 'platform_item_id'),
            256
          );
          if (!clusterId || !rowItemId) {
            return null;
          }
          return {
            cluster_id: clusterId,
            platform: rowPlatform,
            platform_item_id: rowItemId,
          };
        })
        .filter(
          (
            r
          ): r is {
            cluster_id: string;
            platform: string | null;
            platform_item_id: string;
          } =>
            r !== null && (!platform || !r.platform || r.platform === platform)
        )
        .sort((a, b) => {
          const ai = orderedCandidates.indexOf(a.platform_item_id);
          const bi = orderedCandidates.indexOf(b.platform_item_id);
          return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
        });
      const matchedProd =
        eligibleProdRows.length > 0 ? eligibleProdRows[0] : undefined;
      if (matchedProd?.cluster_id) {
        // A draft master has no product page (DOS/Rate#769). The listing is
        // then known to be that model, so no catalogue guess either.
        let masterRes: unknown;
        try {
          const mastersTable = fromFn('master_products');
          const selectMasterFn = resolveObjectMethod<(cols: string) => unknown>(
            mastersTable,
            'select'
          );
          const masterSelected = selectMasterFn ? selectMasterFn('*') : null;
          const eqIdFn = resolveObjectMethod<
            (col: string, val: string) => unknown
          >(masterSelected, 'eq');
          const masterById = eqIdFn
            ? eqIdFn('id', matchedProd.cluster_id)
            : null;
          const eqStatusFn = resolveObjectMethod<
            (col: string, val: string) => unknown
          >(masterById, 'eq');
          const masterPublished = eqStatusFn
            ? eqStatusFn('status', 'published')
            : null;
          const maybeSingleFn = resolveObjectMethod<() => PromiseLike<unknown>>(
            masterPublished,
            'maybeSingle'
          );
          if (!maybeSingleFn) {
            throw new RateDataUnavailableError('master_products', {
              message: 'Malformed master_products query builder',
            });
          }
          masterRes = await maybeSingleFn();
        } catch (err) {
          if (isRateDataUnavailable(err)) throw err;
          const errDetails = extractPostgrestErrorDetails(err);
          log.error('extension_lookup_master_failed', {
            clusterId: matchedProd.cluster_id,
            message: errDetails.message,
            code: errDetails.code,
          });
          throw new RateDataUnavailableError('master_products', errDetails);
        }

        const masterEnvelope = readPostgrestEnvelope(masterRes);
        if (!masterEnvelope.ok) {
          const errDetails = extractPostgrestErrorDetails(masterEnvelope.error);
          log.error('extension_lookup_master_failed', {
            clusterId: matchedProd.cluster_id,
            reason: masterEnvelope.reason,
            status: masterEnvelope.status,
            message: errDetails.message,
            code: errDetails.code,
          });
          throw new RateDataUnavailableError('master_products', errDetails);
        }

        const masterRow = masterEnvelope.data;
        if (masterRow === null) {
          listingOfUnpublishedModel = true;
        } else if (isSafePlainRecord(masterRow)) {
          const normalizedRow = normalizeMasterProductRow(
            masterRow as unknown as MasterProduct,
            null,
            await getCategorySlugMapFn()
          );
          const enrichedRow =
            getRateClientFn === getRateClient
              ? ((
                  await attachMasterProductsExpertScoreOrigins([normalizedRow])
                )[0] ?? normalizedRow)
              : normalizedRow;
          matchedMaster = normalizeMasterProductRecord(enrichedRow);
          if (matchedMaster) {
            matchStatus = 'exact_listing';
          } else {
            listingOfUnpublishedModel = true;
          }
        } else {
          log.error('extension_lookup_master_malformed_data', {
            clusterId: matchedProd.cluster_id,
            status: masterEnvelope.status,
          });
          throw new RateDataUnavailableError('master_products', {
            message: 'Malformed master_products response data',
          });
        }
      }
    }
  }

  // A listing with no stated size is still its Item's (RATE_ITEM_MODEL on,
  // design doc 5.2): shown with the default variant and no size chosen.
  let itemContext: ApiItemContext | null = null;
  if (
    !matchedMaster &&
    !listingOfUnpublishedModel &&
    candidateItemIds.size > 0
  ) {
    const rawListingItem = await resolveListingItemContextFn(
      Array.from(candidateItemIds),
      platform
    );
    if (rawListingItem === 'no_variant') {
      // The listing's Item is known but has no page yet: no catalogue guess.
      listingOfUnpublishedModel = true;
    } else {
      const listingItem = normalizeItemContextRecord(rawListingItem);
      if (listingItem) {
        const byVariant = normalizeMasterProductRecord(
          await getMasterProductBySlugFn(listingItem.selected.slug)
        );
        if (byVariant) {
          itemContext = listingItem;
          matchedMaster = byVariant;
          matchStatus = 'canonical_model';
        } else {
          listingOfUnpublishedModel = true;
        }
      }
    }
  }

  // Filter catalog candidates by storageGb if known
  if (
    !matchedMaster &&
    !listingOfUnpublishedModel &&
    catalogCandidates.length > 0
  ) {
    // The ranking already prefers the title's size within the best model; a
    // size of another model never wins over the model (DOS/Rate#1379).
    if (storageGb) {
      matchedMaster = catalogCandidates[0]!;
      matchStatus = 'canonical_model';
    } else {
      matchedMaster = catalogCandidates[0]!;
      matchStatus = hasMultipleStorageInTitle
        ? 'ambiguous_variant'
        : 'canonical_model';
    }
  }

  if (!matchedMaster) {
    return {
      matchStatus: 'not_found',
      platform,
      capability,
      canonicalUrl,
      detectedStorageGb: storageGb,
      isAccessoryOrPart: false,
      accessoryReason: null,
      variantCandidates: [],
      priceAssessment: evaluateExtensionPriceVerdict({
        isAccessory: false,
        accessoryReason: null,
        isAmbiguousVariant: false,
        observedPrice,
        observedOriginalPrice,
        offers: [],
        priceHistory: null,
        currency: preLookupCurrency,
        categorySlug: requestedCategorySlug ?? paramCategorySlug,
      }),
      masterProduct: null,
      matchedOffer: null,
      topCheaperOffers: [],
      allOffers: [],
      merchantProfile: null,
      reviewSummary: null,
      priceHistory: null,
      categorySlug: requestedCategorySlug ?? 'smartphones',
      entityType: null,
      currency: preLookupCurrency,
      compareUrl: null,
      productDetailUrl: null,
      leaderboardUrl: null,
      versusUrl: null,
      topRivalName: null,
      leaderboardStandings: null,
      radarSignal: null,
    };
  }

  const categoryPath = getMasterProductCategorySlug(matchedMaster);
  const resolvedEntityType = resolveExtensionEntityType(
    matchedMaster,
    categoryPath
  );
  // Storage tiers only for a category that has storage: an earbud's stored
  // "64GB" is enricher noise (DOS/Rate#1184).
  const hasStorage = getCategorySpecTemplate(categoryPath).storage;
  // Several sizes in an earbud title are not storage variants either.
  if (!hasStorage && matchStatus === 'ambiguous_variant') {
    matchStatus = 'canonical_model';
  }

  // The Item and all its variants from the DB, not only the siblings among the
  // search hits. The listing's own variant wins, then a stated size the Item
  // has once, then a single-variant Item (RATE_ITEM_MODEL on).
  const pageSize = { storageGb: hasStorage ? storageGb : null };
  itemContext = itemContext
    ? chooseItemVariant(itemContext, { ...pageSize, listingVariantId: null })
    : normalizeItemContextRecord(
        await resolveVariantItemContextFn(
          matchedMaster.slug,
          pageSize.storageGb,
          matchStatus === 'exact_listing' ? matchedMaster.id : null
        )
      );
  if (itemContext && itemContext.selected.slug !== matchedMaster.slug) {
    const chosen = normalizeMasterProductRecord(
      await getMasterProductBySlugFn(itemContext.selected.slug)
    );
    if (chosen) matchedMaster = chosen;
    else itemContext = { ...itemContext, sizeChosen: false };
  }

  // Build variant candidates across same model family
  const sameFamilyVariants = catalogCandidates.filter(
    (c) =>
      hasStorage &&
      c.brand.toLowerCase() === matchedMaster!.brand.toLowerCase() &&
      c.model.toLowerCase() === matchedMaster!.model.toLowerCase() &&
      typeof c.storage_gb === 'number'
  );
  const variantCandidates: ExtensionVariantCandidate[] = itemContext
    ? // Sized variants only: an unknown size is never shown as 256GB.
      hasStorage
      ? itemContext.variants
          .filter((v) => typeof v.storage_gb === 'number' && v.storage_gb > 0)
          .map((v) => ({
            storageGb: v.storage_gb!,
            label: v.variant_name || `${v.storage_gb}GB`,
            slug: v.slug,
            minPrice: v.min_price,
            maxPrice: v.max_price,
          }))
      : []
    : sameFamilyVariants.map((v) => ({
        storageGb: v.storage_gb || 256,
        label: `${v.storage_gb || 256}GB`,
        slug: v.slug,
        minPrice: v.min_price,
        maxPrice: v.max_price,
      }));

  if (itemContext) {
    // Ambiguous when no size is known among several, or the page states a size
    // the Item does not have: then no variant's prices may judge the page.
    if (
      itemContext.sizeMismatch ||
      (!itemContext.sizeChosen && variantCandidates.length > 1)
    ) {
      matchStatus = 'ambiguous_variant';
    } else if (matchStatus === 'ambiguous_variant') {
      matchStatus = 'canonical_model';
    }
  } else if (variantCandidates.length > 1 && !storageGb) {
    matchStatus = 'ambiguous_variant';
  }

  const isNonRetail =
    resolvedEntityType === 'organization' || resolvedEntityType === 'place';
  const productDetailUrl = itemContext
    ? itemProductPath(
        categoryPath,
        itemContext.item.slug,
        itemContext.sizeChosen ? itemContext.selected.variant_key : null
      )
    : `/${categoryPath}/${encodeURIComponent(matchedMaster.slug)}`;
  const leaderboardUrl = `/leaderboard?cat=${categoryPath}`;
  const itemMeta = itemContext
    ? {
        item: toApiItem(itemContext.item),
        selectedVariant: itemContext.sizeChosen
          ? itemContext.selected.variant_key
          : null,
      }
    : {};

  // Non-retail entities (`organization` and `place`) do not carry store
  // offers, price history, or retail discount verdicts: skip those queries
  // and return null assessment (`DOS/Rate#2092`, `DOS/Rate#2192`).
  if (isNonRetail) {
    const [rawReviews, rawSameCategoryPeers] = await Promise.all([
      mode === 'full'
        ? getMasterProductReviewsFn(matchedMaster.id)
        : Promise.resolve([]),
      getMasterProductsFn({ categorySlug: categoryPath, limit: 30 }),
    ]);
    const reviews = denseArrayElements(rawReviews)
      .map((r) => copySafeOwnRecord(r))
      .filter(
        (r): r is Record<string, unknown> => r !== null
      ) as unknown as Awaited<ReturnType<typeof getMasterProductReviews>>;
    const sameCategoryPeers = denseArrayElements(rawSameCategoryPeers)
      .map((p) => normalizeMasterProductRecord(p))
      .filter((p): p is MasterProduct => p !== null);
    const leaderboardStandings = computeProductStandingInCategory(
      matchedMaster,
      sameCategoryPeers.length > 0 ? sameCategoryPeers : [matchedMaster]
    );
    const reviewSummary: ReviewAnalysisSummary | null =
      mode === 'full'
        ? normalizeReviewSummaryRecord(
            await getMasterProductReviewSummaryFn(matchedMaster.id, reviews)
          )
        : buildFallbackExtensionReviewSummary(matchedMaster);
    const resolvedLookupCurrency = resolveListingPriceCurrency(
      Object.assign(Object.create(null), {
        categorySlug: categoryPath,
        currency: paramCurrency,
        master: matchedMaster,
      })
    );
    const templatedMaster = applyCategorySpecTemplate(
      categoryPath,
      matchedMaster
    );

    return {
      matchStatus,
      platform,
      capability,
      canonicalUrl,
      detectedStorageGb: hasStorage
        ? (storageGb ?? matchedMaster.storage_gb ?? null)
        : null,
      isAccessoryOrPart: false,
      accessoryReason: null,
      variantCandidates,
      priceAssessment: null,
      masterProduct:
        (copySafeOwnRecord(templatedMaster) as unknown as MasterProduct) ??
        matchedMaster,
      matchedOffer: null,
      topCheaperOffers: [],
      allOffers: [],
      merchantProfile: null,
      reviewSummary,
      priceHistory: null,
      categorySlug: categoryPath,
      entityType: resolvedEntityType,
      currency: resolvedLookupCurrency,
      compareUrl: null,
      productDetailUrl,
      leaderboardUrl,
      versusUrl: null,
      topRivalName: null,
      leaderboardStandings,
      radarSignal: null,
      ...itemMeta,
    };
  }

  // Fetch offers, price history, and reviews for matched master product
  const rawOffersList = await getMasterProductOffersFn(matchedMaster.id);
  const offers = denseArrayElements(rawOffersList, MAX_SAFE_OFFERS)
    .map((o) => normalizeOfferRecord(o))
    .filter((o): o is MerchantOffer => o !== null);
  // Without a URL match, fall back to the cheapest plausible in-stock new-unit
  // offer, never a bait-price, sold-out, or already-activated listing
  // (DOS/Rate#797, #1177, #4818).
  const inStockOffers = offers.filter(
    (o) => isOfferCurrent(o) && !isOfferNonNew(o)
  );
  const urlMatchedOffer =
    offers.find(
      (o) =>
        typeof o.url === 'string' &&
        ((canonicalUrl && o.url.includes(canonicalUrl)) ||
          doesOfferUrlMatchCandidateIds(o.url, candidateItemIds))
    ) || null;
  const plausibleInStockOffers = plausibleOffers(inStockOffers);
  const matchedOffer =
    urlMatchedOffer ||
    (plausibleInStockOffers.length > 0 ? plausibleInStockOffers[0]! : null);

  if (
    matchedOffer &&
    typeof matchedOffer.url === 'string' &&
    doesOfferUrlMatchCandidateIds(matchedOffer.url, candidateItemIds)
  ) {
    matchStatus = 'exact_listing';
  }

  const [rawPriceHistory, rawReviews, rawSameCategoryPeers] = await Promise.all(
    [
      getMasterProductPriceHistoryFn(matchedMaster.id, offers, {
        skipPoints: mode === 'pill',
      }),
      mode === 'full'
        ? getMasterProductReviewsFn(matchedMaster.id)
        : Promise.resolve([]),
      getMasterProductsFn({ categorySlug: categoryPath, limit: 30 }),
    ]
  );
  const priceHistory = normalizePriceHistoryRecord(rawPriceHistory);
  const reviews = denseArrayElements(rawReviews)
    .map((r) => copySafeOwnRecord(r))
    .filter(
      (r): r is Record<string, unknown> => r !== null
    ) as unknown as Awaited<ReturnType<typeof getMasterProductReviews>>;
  const sameCategoryPeers = denseArrayElements(rawSameCategoryPeers)
    .map((p) => normalizeMasterProductRecord(p))
    .filter((p): p is MasterProduct => p !== null);

  const leaderboardStandings = computeProductStandingInCategory(
    matchedMaster,
    sameCategoryPeers.length > 0 ? sameCategoryPeers : [matchedMaster]
  );
  const rawItemSlugBySlug = await getItemSlugsForFn([
    matchedMaster.slug,
    ...sameCategoryPeers.map((peer) => peer.slug),
  ]);
  const safeRawItemSlugBySlug = isPlainRecord(rawItemSlugBySlug)
    ? (copySafeOwnRecord(rawItemSlugBySlug) as Record<string, string> | null)
    : null;
  let itemSlugBySlug: Record<string, string> | null = null;
  if (safeRawItemSlugBySlug || itemContext) {
    const mapOut = Object.create(null) as Record<string, string>;
    if (safeRawItemSlugBySlug) {
      for (const key of Object.keys(safeRawItemSlugBySlug)) {
        if (isUnsafeObjectKey(key)) continue;
        const val = safeGetOwn(safeRawItemSlugBySlug, key);
        if (typeof val === 'string') {
          setSafeOwnProperty(mapOut as Record<string, unknown>, key, val);
        }
      }
    }
    if (itemContext) {
      setSafeOwnProperty(
        mapOut as Record<string, unknown>,
        matchedMaster.slug,
        itemContext.item.slug
      );
      for (const v of itemContext.variants) {
        if (typeof v.slug === 'string' && !isUnsafeObjectKey(v.slug)) {
          setSafeOwnProperty(
            mapOut as Record<string, unknown>,
            v.slug,
            itemContext.item.slug
          );
        }
      }
    }
    itemSlugBySlug = mapOut;
  }
  const extractItemId = (row: unknown): string | null => {
    if (!isPlainRecord(row)) return null;
    const raw = ownProp(row, 'item_id');
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  };
  const stripStorageSuffix = (token: string | null | undefined): string =>
    typeof token === 'string'
      ? token
          .trim()
          .toLowerCase()
          .replace(/[-_:](?:32|64|128|256|512|1024|2048)gb$/i, '')
          .replace(/[-_:][1248]tb$/i, '')
      : '';
  const matchedItemId = itemContext?.item.id ?? extractItemId(matchedMaster);
  const rawMatchedItemSlug = ownProp(itemSlugBySlug, matchedMaster.slug);
  const matchedItemSlug = (
    typeof rawMatchedItemSlug === 'string'
      ? rawMatchedItemSlug
      : (itemContext?.item.slug ?? '')
  ).toLowerCase();
  const matchedKeyPrefix = masterSiblingKeyPrefix(
    typeof matchedMaster.model_key === 'string'
      ? matchedMaster.model_key.toLowerCase()
      : ''
  );
  const matchedBaseStem = hasStorage
    ? stripStorageSuffix(matchedMaster.model_key || matchedMaster.slug)
    : '';
  const isSiblingOfMatchedMaster = (peer: MasterProduct): boolean => {
    if (
      peer.id === matchedMaster!.id ||
      peer.slug.toLowerCase() === matchedMaster!.slug.toLowerCase()
    ) {
      return true;
    }
    const peerItemId = extractItemId(peer);
    if (matchedItemId && peerItemId) {
      return matchedItemId === peerItemId;
    }
    if (
      itemContext?.variants.some(
        (v) =>
          v.id === peer.id || v.slug.toLowerCase() === peer.slug.toLowerCase()
      )
    ) {
      return true;
    }
    const rawPeerItemSlug = ownProp(itemSlugBySlug, peer.slug);
    const peerItemSlug = (
      typeof rawPeerItemSlug === 'string' ? rawPeerItemSlug : ''
    ).toLowerCase();
    if (matchedItemSlug && peerItemSlug && matchedItemSlug === peerItemSlug) {
      return true;
    }
    const rawMatchedFromMap = ownProp(
      safeRawItemSlugBySlug,
      matchedMaster!.slug
    );
    const matchedHasItem = Boolean(
      itemContext ||
      (typeof rawMatchedFromMap === 'string' &&
        rawMatchedFromMap !== matchedMaster!.slug)
    );
    const rawPeerFromMap = ownProp(safeRawItemSlugBySlug, peer.slug);
    const peerHasItem = Boolean(
      peerItemId ||
      (typeof rawPeerFromMap === 'string' && rawPeerFromMap !== peer.slug)
    );
    if (matchedHasItem && peerHasItem && matchedItemSlug !== peerItemSlug) {
      return false;
    }
    const peerKeyPrefix = masterSiblingKeyPrefix(
      typeof peer.model_key === 'string' ? peer.model_key.toLowerCase() : ''
    );
    if (matchedKeyPrefix && peerKeyPrefix) {
      return matchedKeyPrefix === peerKeyPrefix;
    }
    if (hasStorage) {
      const peerBaseStem = stripStorageSuffix(peer.model_key || peer.slug);
      if (matchedBaseStem && peerBaseStem && matchedBaseStem === peerBaseStem) {
        return true;
      }
      if (
        matchedMaster!.brand &&
        matchedMaster!.model &&
        peer.brand &&
        peer.model &&
        peer.brand.trim().toLowerCase() ===
          matchedMaster!.brand.trim().toLowerCase() &&
        peer.model.trim().toLowerCase() ===
          matchedMaster!.model.trim().toLowerCase()
      ) {
        return true;
      }
    }
    return false;
  };
  const topRival =
    sameCategoryPeers.find((peer) => !isSiblingOfMatchedMaster(peer)) || null;

  const reviewSummary: ReviewAnalysisSummary | null =
    mode === 'full'
      ? normalizeReviewSummaryRecord(
          await getMasterProductReviewSummaryFn(matchedMaster.id, reviews)
        )
      : buildFallbackExtensionReviewSummary(matchedMaster);

  const resolvedLookupCurrency = resolveListingPriceCurrency(
    Object.assign(Object.create(null), {
      categorySlug: categoryPath,
      currency: paramCurrency,
      master: matchedMaster,
      offers,
    })
  );
  const matchedOfferCurrentPrice =
    matchedOffer &&
    typeof matchedOffer.price_current === 'number' &&
    Number.isFinite(matchedOffer.price_current) &&
    matchedOffer.price_current > 0 &&
    matchedOffer.price_current <= MAX_VALID_VND_PRICE
      ? sanitizeCurrencyPriceValue(
          matchedOffer.price_current,
          matchedOffer.currency ?? resolvedLookupCurrency
        )
      : null;
  const normalizedObservedPrice =
    observedPrice !== null
      ? sanitizeCurrencyPriceValue(observedPrice, resolvedLookupCurrency) ||
        null
      : null;
  const normalizedObservedOriginalPrice =
    observedOriginalPrice !== null
      ? sanitizeCurrencyPriceValue(
          observedOriginalPrice,
          resolvedLookupCurrency
        ) || null
      : null;
  const effectiveObservedPrice =
    normalizedObservedPrice ?? matchedOfferCurrentPrice;
  const rawEffectiveOriginalCandidate =
    normalizedObservedOriginalPrice ??
    (normalizedObservedPrice === null && matchedOfferCurrentPrice !== null
      ? matchedOffer?.price_original
      : null) ??
    null;
  const parsedEffectiveOriginal =
    typeof rawEffectiveOriginalCandidate === 'number'
      ? Number.isFinite(rawEffectiveOriginalCandidate)
        ? normalizeFiniteNumber(rawEffectiveOriginalCandidate)
        : null
      : typeof rawEffectiveOriginalCandidate === 'string'
        ? (() => {
            const parsed = parseFiniteDecimalInput(
              rawEffectiveOriginalCandidate
            );
            return Number.isFinite(parsed)
              ? normalizeFiniteNumber(parsed)
              : null;
          })()
        : null;
  const effectiveObservedOriginal =
    parsedEffectiveOriginal !== null &&
    effectiveObservedPrice !== null &&
    parsedEffectiveOriginal >= effectiveObservedPrice &&
    parsedEffectiveOriginal <= MAX_VALID_VND_PRICE
      ? sanitizeCurrencyPriceValue(
          parsedEffectiveOriginal,
          resolvedLookupCurrency
        )
      : null;

  const isAmbiguous = matchStatus === 'ambiguous_variant';
  // The market reference and "cheaper elsewhere" leave bait-price and
  // sold-out listings out; the URL-matched offer above still comes from every
  // offer, so a shopper on such a listing sees it judged against the real
  // market (DOS/Rate#797, #1177).
  const marketOffers = plausibleOffers(inStockOffers);
  const priceAssessment = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: isAmbiguous,
    observedPrice: effectiveObservedPrice,
    observedOriginalPrice: effectiveObservedOriginal,
    offers,
    // The page's price belongs to the URL-matched listing; without a page
    // price the fallback offer's own price is the one judged.
    observedOfferId:
      urlMatchedOffer?.id ??
      (normalizedObservedPrice === null && matchedOfferCurrentPrice !== null
        ? (matchedOffer?.id ?? null)
        : null),
    observedTitle: effectiveTitle || null,
    hasLiveObservedPrice: normalizedObservedPrice !== null,
    priceHistory,
    currency: resolvedLookupCurrency,
    categorySlug: categoryPath,
  });

  const cheaperDiffFloor = resolvedLookupCurrency === 'PCT' ? 0.05 : 50_000;
  const topCheaperOffers = effectiveObservedPrice
    ? marketOffers
        .filter(
          (o) =>
            Number.isFinite(o.price_current) &&
            o.price_current > 0 &&
            o.price_current <= MAX_VALID_VND_PRICE &&
            o.price_current < effectiveObservedPrice - cheaperDiffFloor
        )
        .sort((a, b) => a.price_current - b.price_current)
        .slice(0, 4)
    : marketOffers.slice(0, 4);

  // Only the matched offer's merchant: this public endpoint used to read the
  // whole merchant directory on every lookup.
  const matchedMerchant = matchedOffer
    ? ownProp(matchedOffer, 'merchant')
    : null;
  const matchedMerchantId = isPlainRecord(matchedMerchant)
    ? ownProp(matchedMerchant, 'id')
    : null;
  let merchantProfile: MerchantSummary | null = null;
  if (
    typeof matchedMerchantId === 'string' &&
    matchedMerchantId.trim() !== '' &&
    !isUnsafeObjectKey(matchedMerchantId)
  ) {
    const [safeMerchantRaw, baitSummaries] = await Promise.all([
      getMerchantsListFn({ ids: [matchedMerchantId] }),
      fetchMerchantBaitReportSummaries([matchedMerchantId]),
    ]);
    const safeMerchantList = denseArrayElements(safeMerchantRaw);
    merchantProfile =
      safeMerchantList.length > 0
        ? normalizeMerchantProfileRecord(safeMerchantList[0])
        : null;
    if (merchantProfile) {
      const communityBait = baitSummaries.get(matchedMerchantId);
      const offerFlagged =
        isPlainRecord(matchedMerchant) &&
        ownProp(matchedMerchant, 'bait_price_warning') === true;
      if (offerFlagged || communityBait) {
        const enriched = Object.create(null) as Record<string, unknown>;
        for (const key of Object.keys(merchantProfile)) {
          if (isUnsafeObjectKey(key)) continue;
          setSafeOwnProperty(enriched, key, safeGetOwn(merchantProfile, key));
        }
        setSafeOwnProperty(enriched, 'bait_price_warning', true);
        if (communityBait) {
          setSafeOwnProperty(
            enriched,
            'community_bait_reporters_90d',
            communityBait.uniqueReporters90d
          );
        }
        merchantProfile = enriched as unknown as MerchantSummary;
      }
    }
  }
  const radarSignal = computeProductRadarSignal(matchedMaster, offers);

  // Bait prices are judged among the in-stock listings (falling back to all
  // offers only when zero in-stock offers exist); the flag lets the side panel
  // mark both in-stock and sold-out bait rows (DOS/Rate#1297, #1697).
  const plausibilityPool = inStockOffers.length > 0 ? inStockOffers : offers;
  const baitIds = implausiblyLowOfferIds(plausibilityPool);
  const flagBait = (o: MerchantOffer): ExtensionOffer => {
    const isBait = isOfferImplausiblyLowAgainstInStock(
      o,
      plausibilityPool,
      baitIds
    );
    const isNonNew = isOfferNonNew(o);
    if (!isBait && !isNonNew) {
      return o;
    }
    const flagged = Object.create(null) as Record<string, unknown>;
    if (isPlainRecord(o)) {
      for (const key of Object.keys(o)) {
        if (isUnsafeObjectKey(key)) continue;
        setSafeOwnProperty(flagged, key, safeGetOwn(o, key));
      }
    }
    if (isBait) setSafeOwnProperty(flagged, 'implausiblyLow', true);
    if (isNonNew) setSafeOwnProperty(flagged, 'isNonNew', true);
    return flagged as unknown as ExtensionOffer;
  };
  const flaggedCheaperOffers = topCheaperOffers.map(flagBait);
  const templatedMaster = applyCategorySpecTemplate(
    categoryPath,
    matchedMaster
  );

  return {
    matchStatus,
    platform,
    capability,
    canonicalUrl,
    detectedStorageGb: hasStorage
      ? (storageGb ?? matchedMaster.storage_gb ?? null)
      : null,
    isAccessoryOrPart: false,
    accessoryReason: null,
    variantCandidates,
    priceAssessment,
    // The category's spec view, as rate.vn shows it: no earbud screen, RAM,
    // storage or camera, no watch 5G (DOS/Rate#1184).
    masterProduct:
      (copySafeOwnRecord(templatedMaster) as unknown as MasterProduct) ??
      matchedMaster,
    matchedOffer: matchedOffer ? flagBait(matchedOffer) : null,
    topCheaperOffers: flaggedCheaperOffers,
    allOffers: mode === 'full' ? offers.map(flagBait) : flaggedCheaperOffers,
    merchantProfile,
    reviewSummary,
    priceHistory: mode === 'full' ? priceHistory : null,
    categorySlug: categoryPath,
    entityType: resolvedEntityType,
    currency: resolvedLookupCurrency,
    compareUrl: `/compare?cat=${categoryPath}&slugs=${encodeURIComponent(matchedMaster.slug)}`,
    productDetailUrl,
    leaderboardUrl,
    // The pair's one canonical URL, sides sorted and mapped to Item slugs
    // when RATE_ITEM_MODEL is on (DOS/Rate#1367, #1765).
    versusUrl: topRival
      ? versusHref(matchedMaster.slug, topRival.slug, itemSlugBySlug)
      : null,
    topRivalName: topRival?.name || null,
    leaderboardStandings,
    radarSignal,
    ...itemMeta,
  };
}

type CrowdVerifySignalArgs =
  Database['rate']['Functions']['enqueue_crowd_verify_signal']['Args'];

/** The one RPC the ingest path calls; tests inject a fake with this shape. */
export interface CrowdIngestRpcClient {
  rpc: (
    fn: 'enqueue_crowd_verify_signal',
    args: CrowdVerifySignalArgs
  ) => PromiseLike<{
    data: unknown;
    error: { message?: string; code?: string } | null;
    status?: number;
  }>;
}

export interface ExtensionCrowdIngestInput {
  platform: SupportedEcommercePlatform;
  externalItemId: string;
  externalShopId?: string | null;
  url: string;
  title: string;
  selectedVariant?: string | null;
  categorySlug?: string | null;
  entityType?: ExtensionEntityType | null;
  currency?: string | null;
  price: number;
  originalPrice?: number | null;
  ratingStar?: number | null;
  ratingCount?: number | null;
  userConsentOptIn: boolean;
  /** Optional caller-scoped rate schema client (for authenticated requests or unit tests). */
  rateClient?: CrowdIngestRpcClient | null;
}

export interface ExtensionCrowdIngestResult {
  accepted: boolean;
  quarantinedForWorker: boolean;
  jobState: string;
  jobId: string | null;
  reason: string;
}

/**
 * Zero-Trust Crowdsourced Signal Quarantine (`POST /api/v1/rate/extension/ingest`).
 * Per Codex Review [P1] & Issue #159:
 * 1. NEVER writes directly to `rate.products` or `rate.price_history` from browser input.
 * 2. NEVER uses service-role credentials in `apps/web`.
 * 3. Checks user privacy Opt-In consent, Accessory Gatekeeper, and Platform Capability Matrix.
 * 4. Enqueues a quarantined verification job via narrow `SECURITY DEFINER` RPC `rate.enqueue_crowd_verify_signal`
 *    under the anon/authenticated role, and never echoes raw database `error.message` to callers.
 */
export async function ingestExtensionCrowdSignal(
  input: ExtensionCrowdIngestInput,
  clientOverride?: CrowdIngestRpcClient | null
): Promise<ExtensionCrowdIngestResult> {
  if (!isPlainRecord(input) || ownProp(input, 'userConsentOptIn') !== true) {
    return {
      accepted: false,
      quarantinedForWorker: false,
      jobState: 'skipped_no_consent',
      jobId: null,
      reason:
        'Người dùng chưa bật tùy chọn đóng góp tín hiệu cộng đồng (Opt-In Privacy Gate).',
    };
  }

  const rawUrl = ownProp(input, 'url');
  const rawPlatform = readSafeTokenString(ownProp(input, 'platform'));
  const rawCategorySlug = readSafeTokenString(ownProp(input, 'categorySlug'));
  const rawEntityType = readSafeEntityType(ownProp(input, 'entityType'));
  const rawCurrency = readSafeTokenString(ownProp(input, 'currency'));
  const rawPrice = ownProp(input, 'price');
  const rawOriginalPrice = ownProp(input, 'originalPrice');
  const rawTitle = ownProp(input, 'title');
  const rawExternalItemId = ownProp(input, 'externalItemId');
  const rawExternalShopId = ownProp(input, 'externalShopId');
  const rawSelectedVariant = ownProp(input, 'selectedVariant');
  const rawRatingStar = ownProp(input, 'ratingStar');
  const rawRatingCount = ownProp(input, 'ratingCount');
  const rawRateClient =
    clientOverride !== undefined
      ? clientOverride
      : ownProp(input, 'rateClient');

  const canonicalUrl = canonicalizeProductUrl(
    typeof rawUrl === 'string' ? rawUrl : null
  );
  if (!canonicalUrl) {
    return {
      accepted: false,
      quarantinedForWorker: false,
      jobState: 'rejected_invalid_url',
      jobId: null,
      reason: 'URL sản phẩm không hợp lệ.',
    };
  }

  const urlPlatform = detectPlatformFromInput(null, canonicalUrl);
  const parsedProductUrl = parseEcommerceUrlOrQuery(canonicalUrl);
  if (
    !rawPlatform ||
    urlPlatform !== rawPlatform ||
    !parsedProductUrl.platformItemId
  ) {
    return {
      accepted: false,
      quarantinedForWorker: false,
      jobState: 'rejected_invalid_url',
      jobId: null,
      reason:
        'URL sản phẩm không khớp với định dạng trang chi tiết sản phẩm của sàn TMĐT đã khai báo.',
    };
  }

  const capability = getExtensionPlatformCapability(rawPlatform);
  if (!capability || !capability.crowdVerifyQueue) {
    return {
      accepted: false,
      quarantinedForWorker: false,
      jobState: 'platform_worker_pending_phase_5_1',
      jobId: null,
      reason: `Nền tảng ${rawPlatform} hiện hỗ trợ Tra cứu nhanh (Read-Only Lookup).`,
    };
  }

  if (
    typeof rawPrice !== 'number' ||
    !Number.isFinite(rawPrice) ||
    rawPrice <= 0 ||
    rawPrice > MAX_VALID_VND_PRICE
  ) {
    return {
      accepted: false,
      quarantinedForWorker: false,
      jobState: 'rejected_invalid_price',
      jobId: null,
      reason: 'Mức giá sản phẩm không hợp lệ.',
    };
  }
  const ingestCurrency = resolveListingPriceCurrency(
    Object.assign(Object.create(null), {
      categorySlug: rawCategorySlug,
      currency: rawCurrency,
    })
  );
  const safeObservedPrice = sanitizeCurrencyPriceValue(
    rawPrice,
    ingestCurrency
  );
  if (safeObservedPrice <= 0) {
    return {
      accepted: false,
      quarantinedForWorker: false,
      jobState: 'rejected_invalid_price',
      jobId: null,
      reason: 'Mức giá sản phẩm không hợp lệ.',
    };
  }

  const gatekeeper = detectAccessoryOrJunk({
    title: typeof rawTitle === 'string' ? rawTitle : null,
    url: canonicalUrl,
    price: safeObservedPrice,
    categorySlug: rawCategorySlug,
    entityType: rawEntityType,
    currency: ingestCurrency,
  });
  if (gatekeeper.isAccessory) {
    return {
      accepted: false,
      quarantinedForWorker: false,
      jobState: 'skipped_accessory',
      jobId: null,
      reason:
        gatekeeper.reason ||
        'Bỏ qua phụ kiện/linh kiện để bảo vệ độ chính xác của biểu đồ giá thiết bị.',
    };
  }

  let rpcClient: unknown =
    rawRateClient !== undefined && rawRateClient !== null
      ? rawRateClient
      : null;
  if (!rpcClient) {
    const supabaseUrl =
      process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
    const supabaseAnonKey =
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      process.env.SUPABASE_ANON_KEY;

    if (!supabaseUrl || !supabaseAnonKey) {
      return {
        accepted: true,
        quarantinedForWorker: false,
        jobState: 'quarantined_dry_run',
        jobId: null,
        reason:
          'Đã ghi nhận tín hiệu ở chế độ cách ly (Quarantine Dry-Run) - chờ Worker xác minh độc lập.',
      };
    }
    rpcClient = getRateClient();
  }

  const rawCleanItemId = sanitizeExtensionField(rawExternalItemId, 128);
  const cleanItemId = isValidExternalEntityId(rawCleanItemId)
    ? rawCleanItemId
    : '';
  const rawCleanShopId = sanitizeExtensionField(rawExternalShopId, 128);
  const cleanShopId = isValidExternalEntityId(rawCleanShopId)
    ? rawCleanShopId
    : '';
  if (!cleanItemId || (rawCleanShopId !== '' && !cleanShopId)) {
    return {
      accepted: false,
      quarantinedForWorker: false,
      jobState: 'rejected_invalid_url',
      jobId: null,
      reason: 'Mã định danh sản phẩm không hợp lệ.',
    };
  }
  const normalizedItemId = cleanShopId
    ? `${cleanShopId}_${cleanItemId}`
    : cleanItemId;
  const validOriginalPrice =
    typeof rawOriginalPrice === 'number' &&
    Number.isFinite(rawOriginalPrice) &&
    rawOriginalPrice >= safeObservedPrice &&
    rawOriginalPrice <= MAX_VALID_VND_PRICE
      ? sanitizeCurrencyPriceValue(rawOriginalPrice, ingestCurrency) || null
      : null;
  const validRatingStar =
    typeof rawRatingStar === 'number' &&
    Number.isFinite(rawRatingStar) &&
    rawRatingStar > 0 &&
    rawRatingStar <= 5
      ? normalizeFiniteNumber(Number(rawRatingStar.toFixed(2)))
      : null;
  const validRatingCount =
    typeof rawRatingCount === 'number' &&
    Number.isFinite(rawRatingCount) &&
    rawRatingCount >= 0 &&
    rawRatingCount <= 100_000_000
      ? normalizeFiniteNumber(Math.round(rawRatingCount))
      : null;

  const cleanObservedTitle = sanitizeExtensionField(rawTitle, 280);
  const cleanSelectedVariant =
    sanitizeExtensionField(rawSelectedVariant, 120) || null;

  const queueErrorResult = (): ExtensionCrowdIngestResult => ({
    accepted: false,
    quarantinedForWorker: false,
    jobState: 'queue_error',
    jobId: null,
    reason:
      'Không thể đưa tín hiệu vào hàng đợi xác minh lúc này. Vui lòng thử lại sau.',
  });

  const rpcFn = resolveObjectMethod<CrowdIngestRpcClient['rpc']>(
    rpcClient,
    'rpc'
  );
  if (!rpcFn) {
    log.warn('enqueue_crowd_verify_signal invalid_client');
    return queueErrorResult();
  }

  let rpcResponse: unknown;
  try {
    rpcResponse = await rpcFn('enqueue_crowd_verify_signal', {
      p_platform: capability.platform,
      p_target_url: canonicalUrl,
      p_platform_item_id: normalizedItemId,
      p_platform_shop_id: cleanShopId || undefined,
      p_payload: {
        source: 'extension_mv3_quarantine',
        canonical_url: canonicalUrl,
        observed_title: cleanObservedTitle,
        selected_variant: cleanSelectedVariant,
        observed_price: safeObservedPrice,
        observed_original_price: validOriginalPrice,
        observed_rating_star: validRatingStar,
        observed_rating_count: validRatingCount,
        submitted_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    const errDetails = extractPostgrestErrorDetails(err);
    log.warn('enqueue_crowd_verify_signal rpc_failed', {
      code: errDetails.code,
      message: errDetails.message,
    });
    if (isTransientCrowdIngestOutage(err)) {
      throw new RateDataUnavailableError('extension_crowd_ingest', {
        message: CROWD_INGEST_UNAVAILABLE_MESSAGE,
      });
    }
    return queueErrorResult();
  }

  const rpcEnvelope = readPostgrestEnvelope(rpcResponse);
  if (!rpcEnvelope.ok) {
    const errDetails = extractPostgrestErrorDetails(rpcEnvelope.error);
    log.warn('enqueue_crowd_verify_signal rejected', {
      reason: rpcEnvelope.reason,
      status: rpcEnvelope.status,
      code: errDetails.code,
      message: errDetails.message,
    });
    if (
      (rpcEnvelope.reason === 'invalid_status' &&
        isTransientCrowdIngestOutage(null, rpcEnvelope.status)) ||
      (rpcEnvelope.reason === 'error_payload' &&
        !rpcEnvelope.invalidStatus &&
        isTransientCrowdIngestOutage(rpcEnvelope.error, rpcEnvelope.status))
    ) {
      throw new RateDataUnavailableError('extension_crowd_ingest', {
        message: CROWD_INGEST_UNAVAILABLE_MESSAGE,
      });
    }
    return queueErrorResult();
  }

  const rawData = rpcEnvelope.data;
  let row: unknown;
  if (safeIsArray(rawData)) {
    const parsedArray = readPlainPostgrestArray(rawData, 1);
    if (!parsedArray.ok || parsedArray.items.length === 0) {
      log.warn('enqueue_crowd_verify_signal invalid_data_array', {
        status: rpcEnvelope.status,
      });
      return queueErrorResult();
    }
    row = parsedArray.items[0];
  } else {
    row = rawData;
  }

  if (!isSafePlainRecord(row)) {
    log.warn('enqueue_crowd_verify_signal invalid_data_row', {
      status: rpcEnvelope.status,
    });
    return queueErrorResult();
  }

  const stateProp = safeReadOwnEnvelopeProp(row, 'state');
  const jobIdProp = safeReadOwnEnvelopeProp(row, 'job_id');
  if (!stateProp.ok || !jobIdProp.ok) {
    log.warn('enqueue_crowd_verify_signal unreadable_data_row', {
      status: rpcEnvelope.status,
    });
    return queueErrorResult();
  }

  if (
    (stateProp.present &&
      stateProp.value !== null &&
      stateProp.value !== undefined &&
      typeof stateProp.value !== 'string') ||
    (jobIdProp.present &&
      jobIdProp.value !== null &&
      jobIdProp.value !== undefined &&
      typeof jobIdProp.value !== 'string')
  ) {
    log.warn('enqueue_crowd_verify_signal malformed_data_fields', {
      status: rpcEnvelope.status,
    });
    return queueErrorResult();
  }

  const cleanState = stateProp.present
    ? (sanitizeBoundedString(stateProp.value, 128)?.trim() ?? '')
    : '';
  const cleanJobId = jobIdProp.present
    ? (sanitizeBoundedString(jobIdProp.value, 128)?.trim() ?? '')
    : '';
  if (cleanState.length === 0 && cleanJobId.length === 0) {
    log.warn('enqueue_crowd_verify_signal empty_data_row', {
      status: rpcEnvelope.status,
    });
    return queueErrorResult();
  }

  return {
    accepted: true,
    quarantinedForWorker: true,
    jobState: cleanState.length > 0 ? cleanState : 'enqueued',
    jobId: cleanJobId.length > 0 ? cleanJobId : null,
    reason:
      'Đã cách ly tín hiệu vào hàng đợi rate.crawl_jobs. Dữ liệu chỉ được cập nhật vào lịch sử giá sau khi Worker xác minh độc lập.',
  };
}
