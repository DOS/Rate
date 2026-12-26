/**
 * Ingestion pipeline: Multi-Platform Scraped Data (Shopee, Lazada, Tiki, CellphoneS, TGDD) -> Supabase Cloud Schema `rate`
 * Uses 2-Tier Architecture (rate.master_products + rate.products)
 * Automatic 10 Field Groups Normalization & Entity Matching via Postgres
 */
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import {
  PlaceDetailSchema,
  UNKNOWN_VARIANT_KEY,
  isSizedVariantKey,
  type Database,
  type Json,
} from '@repo/shared-data';
import { minimumListingPriceVnd } from '@repo/shared-data/rules';
import {
  MAX_VALID_VND_PRICE,
  ScrapedProductSchema,
  scopeSupabaseToRate,
  type RateSupabaseClient,
  type ShopeeProduct,
  type ShopeeReview,
  type SupportedPlatform,
  type ValidatedScrapedProduct,
} from './types.js';
import {
  formulaTitleNeedsPack,
  isAccessoryTitle,
  NonNewListingError,
  detectVariantCondition,
  ORGANIZATION_CATEGORY_SLUGS,
  ProductNormalizer,
  UnkeyableProductTitleError,
  SERVICE_CATEGORY_SLUGS,
  storedFormulaPack,
  WAVE_E3_CATEGORY_SLUGS,
  PLACE_CATEGORY_SLUGS,
} from './product-normalizer.js';
import { EntityMatcher, sanitizeHttpUrl, type ItemMatchResult } from './entity-matcher.js';
import {
  BrandMismatchError,
  brandsConflict,
  isUnknownBrand,
  resolveOfferBrandForMatch,
  resolveRowBrand,
} from './brand-mismatch.js';
import { effectiveProvinceCode } from './place-province.js';
import { warnPlaceIdentityDuplicates } from './place-identity-db.js';
import { resolveItemModelMode, type ItemModelMode } from './item-model-flag.js';
import { AiSpecEnricher, type AiSpecEnricherConfig } from './ai-spec-enricher.js';
import { AiReviewAnalyzer, type ReviewInputItem } from './ai-review-analyzer.js';
import { createImporterLogger, errorDetail } from './logger.js';
import { resolveBackfillSupabaseTarget } from './paging.js';
import {
  resolveClusterPeerFloorPrice,
  type ClusterPeerPriceCandidate,
} from './cluster-peer-floor.js';
import { probeImageUrl } from './image-probe.js';
import { foldLookalikes } from './lookalike-fold.js';
import { resolveListingRatingStar } from './listing-rating.js';
import { scoreSellerReviewRisk } from './merchant-review-risk.js';

dotenv.config({ quiet: true });

const logger = createImporterLogger('ShopeeIngestionPipeline');

function hashEntity(val: string): string {
  return '0x' + crypto.createHash('sha256').update(val.toLowerCase()).digest('hex');
}

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_SAFE_URL_LENGTH = 2048;
const MAX_PRODUCT_IMAGES = 50;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_SPEC_ARRAY_ITEMS = 500;
const MAX_MODELS_COUNT = 500;
const MAX_REVIEWS_COUNT = 2_000;
const MAX_ATTRIBUTES_COUNT = 500;
const MAX_TITLE_LENGTH = 512;
const MAX_DESCRIPTION_LENGTH = 50_000;
const MAX_BRAND_LENGTH = 120;
const MAX_SHOP_NAME_LENGTH = 200;
const MAX_SHOP_LOCATION_LENGTH = 200;
const MAX_REVIEW_AUTHOR_LENGTH = 200;
const MAX_REVIEW_VARIATION_LENGTH = 200;
const MAX_REVIEW_COMMENT_LENGTH = 10_000;
const MAX_SELLER_REPLY_LENGTH = 5_000;
const MAX_PLAIN_TREE_DEPTH = 8;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function hasLoneSurrogate(value: string): boolean {
  LONE_SURROGATE_RE.lastIndex = 0;
  return LONE_SURROGATE_RE.test(value);
}

function stripLoneSurrogates(value: string): string {
  return value.replace(LONE_SURROGATE_RE, '');
}

function clipCodePoints(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeGetOwn(
  record: unknown,
  key: string
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (!isPlainRecord(record) || isUnsafeKey(key)) {
    return { ok: true, value: undefined };
  }
  try {
    if (!Object.hasOwn(record, key)) return { ok: true, value: undefined };
    return { ok: true, value: record[key] };
  } catch {
    return { ok: false };
  }
}

function ownProp(record: unknown, key: string): unknown {
  const res = safeGetOwn(record, key);
  return res.ok ? res.value : undefined;
}

const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');

/** Own-property read that reports a throwing getter or Proxy trap instead of hiding it. */
function readOwnPropStrict(record: unknown, key: string): unknown {
  if (record === null || typeof record !== 'object') return undefined;
  try {
    return Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function hasOwnStrict(record: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return Object.hasOwn(record, key);
  } catch {
    return OWN_PROP_THREW;
  }
}

function safeIsErrorInstance(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

type PostgrestErrorInfo = {
  readonly message: string;
  readonly code?: string;
  readonly isGenuineDbError: boolean;
  readonly status: number | undefined | null;
};

type ParsedPostgrestStatus =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function parsePostgrestStatus(envelope: Record<string, unknown>): ParsedPostgrestStatus {
  const raw = readOwnPropStrict(envelope, 'status');
  if (raw === undefined) return { ok: true, status: undefined };
  if (raw === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  const isHttpStatus =
    typeof raw === 'number' &&
    Number.isInteger(raw) &&
    !Object.is(raw, -0) &&
    (raw === 0 || (raw >= 100 && raw <= 599));
  if (!isHttpStatus) {
    const described = Object.is(raw, -0)
      ? '-0'
      : typeof raw === 'number'
        ? String(raw)
        : typeof raw;
    return { ok: false, problem: `PostgREST returned invalid HTTP status (${described})` };
  }
  return { ok: true, status: raw };
}

function readPostgrestErrorInfo(
  rawError: unknown,
  statusResult: ParsedPostgrestStatus
): PostgrestErrorInfo | null {
  if (rawError === undefined || rawError === null) return null;
  const status = statusResult.ok ? statusResult.status : null;
  if (rawError === OWN_PROP_THREW) {
    return {
      message: 'PostgREST response error getter threw',
      isGenuineDbError: false,
      status,
    };
  }
  const isObjectError = typeof rawError === 'object' && !safeIsArray(rawError);
  const isGenuineErrorObject = isPlainRecord(rawError) || safeIsErrorInstance(rawError);
  let message: unknown = typeof rawError === 'string' ? rawError : undefined;
  let code: unknown;
  let errorGetterThrew = false;
  if (isObjectError) {
    message = readOwnPropStrict(rawError, 'message');
    if (message === OWN_PROP_THREW) {
      errorGetterThrew = true;
      message = undefined;
    }
    code = readOwnPropStrict(rawError, 'code');
    if (code === OWN_PROP_THREW) {
      errorGetterThrew = true;
      code = undefined;
    }
    if (message === undefined && !errorGetterThrew && safeIsErrorInstance(rawError)) {
      try {
        message = rawError.message;
      } catch {
        errorGetterThrew = true;
        message = undefined;
      }
    }
  }
  const cleanMessage =
    typeof message === 'string'
      ? message
          .replace(/\p{Cc}+/gu, ' ')
          .trim()
          .slice(0, 500)
      : '';
  const cleanCode =
    typeof code === 'string' && code.trim().length > 0 && !/\p{Cc}/u.test(code)
      ? code.trim()
      : undefined;
  const isGenuineDbError =
    isGenuineErrorObject &&
    !errorGetterThrew &&
    statusResult.ok &&
    (statusResult.status === undefined ||
      (statusResult.status >= 400 && statusResult.status < 500 && statusResult.status !== 429));
  return {
    message: cleanMessage || 'unknown error',
    ...(cleanCode ? { code: cleanCode } : {}),
    isGenuineDbError,
    status,
  };
}

function isGenuineUniqueConflict(err: PostgrestErrorInfo): boolean {
  if (!err.isGenuineDbError) return false;
  if (err.status !== undefined && err.status !== 409) return false;
  return err.code === '23505' || /duplicate key/i.test(err.message);
}

type PostgrestEnvelopeResult =
  | { readonly ok: true; readonly data: unknown; readonly status: number | undefined }
  | { readonly ok: false; readonly error: PostgrestErrorInfo };

/**
 * Validates a PostgREST response envelope (DOS/Rate#5175): rejects non-plain envelopes,
 * throwing getters, empty envelopes, non-2xx / 0 / -0 / non-integer / 205 statuses, and
 * 204 unless `allowNoContent` is set with null/absent data.
 */
function readPostgrestEnvelope(
  raw: unknown,
  options: { allowNoContent?: boolean } = {}
): PostgrestEnvelopeResult {
  const allowNoContent = options.allowNoContent === true;
  const fail = (
    message: string,
    status: number | undefined | null = null
  ): PostgrestEnvelopeResult => ({
    ok: false,
    error: { message, isGenuineDbError: false, status },
  });
  if (!isPlainRecord(raw)) {
    return fail('PostgREST returned a malformed response envelope');
  }
  const hasData = hasOwnStrict(raw, 'data');
  const hasError = hasOwnStrict(raw, 'error');
  if (hasData === OWN_PROP_THREW || hasError === OWN_PROP_THREW) {
    return fail('PostgREST returned an unreadable response envelope');
  }
  const statusResult = parsePostgrestStatus(raw);
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  const errorInfo = readPostgrestErrorInfo(rawError, statusResult);
  if (errorInfo) {
    return { ok: false, error: errorInfo };
  }
  if (!statusResult.ok) {
    return fail(statusResult.problem, null);
  }
  const status = statusResult.status;
  if (
    status !== undefined &&
    (status < 200 || status >= 300 || status === 205 || (status === 204 && !allowNoContent))
  ) {
    return fail(`PostgREST returned HTTP status ${status}`, status);
  }
  if (!hasData && !hasError) {
    return fail('PostgREST returned an empty response envelope', status);
  }
  const data = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (data === OWN_PROP_THREW) {
    return fail('PostgREST response data getter threw', status);
  }
  if (status === 204 && data !== null && data !== undefined) {
    return fail('PostgREST returned HTTP status 204 with unexpected data', status);
  }
  if (!allowNoContent && (!hasData || data === undefined)) {
    return fail('PostgREST returned a response without data', status);
  }
  return { ok: true, data: data ?? null, status };
}

function hasThrowingOwnProp(record: Record<string, unknown>): boolean {
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(record);
  } catch {
    return true;
  }
  for (let i = 0; i < keys.length; i += 1) {
    if (readOwnPropStrict(record, keys[i]!) === OWN_PROP_THREW) {
      return true;
    }
  }
  return false;
}

function readRequiredRowId(row: Record<string, unknown>): string | null {
  const rawId = readOwnPropStrict(row, 'id');
  if (typeof rawId !== 'string') return null;
  if (rawId !== rawId.trim() || /\p{Cc}/u.test(rawId) || hasLoneSurrogate(rawId)) return null;
  return sanitizeIngestionEntityId(rawId, 128);
}

function readPostgrestArrayResponse(
  raw: unknown
):
  | { readonly ok: true; readonly data: readonly unknown[] }
  | { readonly ok: false; readonly error: PostgrestErrorInfo } {
  const env = readPostgrestEnvelope(raw, { allowNoContent: false });
  if (!env.ok) return env;
  if (!safeIsArray(env.data)) {
    return {
      ok: false,
      error: {
        message: 'PostgREST returned non-array data',
        isGenuineDbError: false,
        status: env.status,
      },
    };
  }
  let len: unknown;
  try {
    len = env.data.length;
  } catch {
    return {
      ok: false,
      error: {
        message: 'PostgREST returned unreadable array data',
        isGenuineDbError: false,
        status: env.status,
      },
    };
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    return {
      ok: false,
      error: {
        message: 'PostgREST returned unreadable array data',
        isGenuineDbError: false,
        status: env.status,
      },
    };
  }
  return { ok: true, data: env.data };
}

function readPostgrestMaybeSingleResponse(
  raw: unknown,
  options: { requireId?: boolean } = {}
):
  | { readonly ok: true; readonly data: Record<string, unknown> | null }
  | { readonly ok: false; readonly error: PostgrestErrorInfo } {
  const env = readPostgrestEnvelope(raw, { allowNoContent: false });
  if (!env.ok) return env;
  if (env.data === null) return { ok: true, data: null };
  if (!isPlainRecord(env.data) || hasThrowingOwnProp(env.data)) {
    return {
      ok: false,
      error: {
        message: 'PostgREST returned a malformed row',
        isGenuineDbError: false,
        status: env.status,
      },
    };
  }
  if (options.requireId && !readRequiredRowId(env.data)) {
    return {
      ok: false,
      error: {
        message: 'PostgREST returned a row without a valid id',
        isGenuineDbError: false,
        status: env.status,
      },
    };
  }
  return { ok: true, data: env.data };
}

function readPostgrestSingleRowWithId(
  raw: unknown
):
  | { readonly ok: true; readonly id: string; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly error: PostgrestErrorInfo } {
  const env = readPostgrestEnvelope(raw, { allowNoContent: false });
  if (!env.ok) return env;
  if (!isPlainRecord(env.data) || hasThrowingOwnProp(env.data)) {
    return {
      ok: false,
      error: {
        message: 'PostgREST returned a malformed row',
        isGenuineDbError: false,
        status: env.status,
      },
    };
  }
  const id = readRequiredRowId(env.data);
  if (!id) {
    return {
      ok: false,
      error: {
        message: 'PostgREST returned a row without a valid id',
        isGenuineDbError: false,
        status: env.status,
      },
    };
  }
  return { ok: true, id, data: env.data };
}

function readPostgrestWriteResponse(
  raw: unknown
): { readonly ok: true } | { readonly ok: false; readonly error: PostgrestErrorInfo } {
  const env = readPostgrestEnvelope(raw, { allowNoContent: true });
  if (!env.ok) return env;
  return { ok: true };
}

function setOwnProperty<T extends object>(target: T, key: PropertyKey, value: unknown): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function forEachDenseOwnElement(
  values: unknown,
  maxItems: number,
  visitor: (item: unknown) => void
): void {
  if (!safeIsArray(values)) return;
  let length: number;
  try {
    length = values.length;
  } catch {
    return;
  }
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length <= 0) {
    return;
  }
  let keys: string[];
  try {
    keys = Object.keys(values);
  } catch {
    return;
  }
  const safeCap =
    typeof maxItems === 'number' && Number.isSafeInteger(maxItems) && maxItems > 0
      ? Math.min(maxItems, MAX_DENSE_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  let inspected = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    if (inspected >= safeCap) break;
    inspected += 1;
    let item: unknown;
    try {
      if (!Object.hasOwn(values, key)) continue;
      item = values[Number(key)];
    } catch {
      continue;
    }
    visitor(item);
  }
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function normalizeFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : null;
  }
  if (typeof raw === 'string') {
    if (raw.length > 64 || /\p{Cc}/u.test(raw) || hasLoneSurrogate(raw)) return null;
    const cleaned = raw.trim();
    if (!cleaned || /^[+-]?0[xob]/i.test(cleaned)) return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? normalizeZero(parsed) : null;
  }
  return null;
}

function sanitizeSafeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (raw.length > MAX_SAFE_URL_LENGTH * 2 || hasLoneSurrogate(raw)) return undefined;
  const cleaned = sanitizeHttpUrl(raw);
  return cleaned ?? undefined;
}

function sanitizeSafeHttpUrlList(raw: unknown, maxItems = MAX_PRODUCT_IMAGES): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const cap = Math.min(maxItems, MAX_PRODUCT_IMAGES);
  forEachDenseOwnElement(raw, MAX_DENSE_ARRAY_ITEMS, item => {
    if (out.length >= cap) return;
    const valid = sanitizeSafeHttpUrl(item);
    if (valid && !seen.has(valid)) {
      seen.add(valid);
      appendItem(out, valid);
    }
  });
  return out;
}

function sanitizeTextValue(raw: unknown, maxUnits: number, preserveNewlines = false): string {
  if (typeof raw !== 'string') return '';
  const boundedRaw = clipCodePoints(stripLoneSurrogates(raw), Math.max(maxUnits * 2, 4096));
  const cleaned = preserveNewlines
    ? boundedRaw.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n]+/gu, '')
    : boundedRaw.replace(/\p{Cc}+/gu, '');
  return clipCodePoints(cleaned, maxUnits);
}

function copySafePlainTree(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
  useNullProto = true
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return clipCodePoints(stripLoneSurrogates(value), MAX_DESCRIPTION_LENGTH);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'object' || depth >= MAX_PLAIN_TREE_DEPTH) return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (safeIsArray(value)) {
      const out: unknown[] = [];
      forEachDenseOwnElement(value, MAX_SPEC_ARRAY_ITEMS, item => {
        const copied = copySafePlainTree(item, depth + 1, seen, useNullProto);
        if (copied !== undefined) {
          appendItem(out, copied);
        }
      });
      return out;
    }
    if (!isPlainRecord(value)) return undefined;
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return undefined;
    }
    const out = (useNullProto ? Object.create(null) : {}) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (isUnsafeKey(key) || hasLoneSurrogate(key)) continue;
      const prop = safeGetOwn(value, key);
      if (!prop.ok) continue;
      const copied = copySafePlainTree(prop.value, depth + 1, seen, useNullProto);
      if (copied !== undefined) {
        setOwnProperty(out, key, copied);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function copyOwnSafeShallowRecord(
  source: unknown,
  omitKeys?: ReadonlySet<string>,
  useNullProto = false
): Record<string, unknown> {
  const out = (useNullProto ? Object.create(null) : {}) as Record<string, unknown>;
  if (!isPlainRecord(source)) return out;
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeKey(key) || hasLoneSurrogate(key) || omitKeys?.has(key)) continue;
    const prop = safeGetOwn(source, key);
    if (!prop.ok) continue;
    setOwnProperty(out, key, prop.value);
  }
  return out;
}

const DISALLOWED_INGEST_ID_REGEX =
  /^(?:null|undefined|nan|infinity|-infinity|true|false|none|n\/a|unknown|__proto__|constructor|prototype)$/i;

export function sanitizeIngestionEntityId(raw: unknown, maxLen = 128): string | null {
  const safeMaxLen =
    typeof maxLen === 'number' && Number.isInteger(maxLen) && maxLen > 0
      ? Math.min(maxLen, 512)
      : 128;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  if (typeof raw === 'number' && (!Number.isFinite(raw) || raw <= 0)) return null;
  if (typeof raw === 'string' && (raw.length > safeMaxLen * 4 || hasLoneSurrogate(raw))) {
    return null;
  }
  const cleaned = String(typeof raw === 'number' ? normalizeZero(raw) : raw)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!cleaned || cleaned.length > safeMaxLen || /\s/.test(cleaned)) return null;
  if (
    /^0+$/.test(cleaned) ||
    !/[\p{L}\p{N}]/u.test(cleaned) ||
    DISALLOWED_INGEST_ID_REGEX.test(cleaned) ||
    isUnsafeKey(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

export function platformReviewIdFor(r: ShopeeReview): string {
  const safeReview = isPlainRecord(r) ? r : null;
  const cleanId = sanitizeIngestionEntityId(ownProp(safeReview, 'reviewId'), 160);
  if (cleanId) {
    return cleanId;
  }
  const rawAuthor = ownProp(safeReview, 'author');
  const author =
    typeof rawAuthor === 'string'
      ? clipCodePoints(stripLoneSurrogates(rawAuthor), MAX_REVIEW_AUTHOR_LENGTH)
      : '';
  const rawRating = ownProp(safeReview, 'ratingStar');
  const rating =
    typeof rawRating === 'number' && Number.isFinite(rawRating)
      ? String(normalizeZero(rawRating))
      : typeof rawRating === 'string'
        ? clipCodePoints(stripLoneSurrogates(rawRating), 32)
        : '';
  const rawVariation = ownProp(safeReview, 'variation');
  const variation =
    typeof rawVariation === 'string'
      ? clipCodePoints(stripLoneSurrogates(rawVariation), MAX_REVIEW_VARIATION_LENGTH)
      : '';
  const rawCreatedAt = ownProp(safeReview, 'createdAt');
  const createdAt =
    typeof rawCreatedAt === 'string' ? clipCodePoints(stripLoneSurrogates(rawCreatedAt), 64) : '';
  const rawComment = ownProp(safeReview, 'comment');
  const comment =
    typeof rawComment === 'string'
      ? clipCodePoints(stripLoneSurrogates(rawComment), MAX_REVIEW_COMMENT_LENGTH)
      : '';
  return (
    'rv-' +
    crypto
      .createHash('sha256')
      .update(`${author}|${rating}|${variation}|${createdAt}|${comment}`)
      .digest('hex')
  );
}

const SPEC_FIELD_GROUP_KEYS = [
  'availability',
  'design',
  'display',
  'hardware',
  'battery',
  'camera',
  'connectivity',
  'cellular',
  'multimedia',
  'regulatory',
] as const;

// One size token after spacing is folded: "1TB", "SSD512GB", "ROM128/256GB",
// "128/256/512GB", "1.5/2TB", "512GB/1TB", "12+256GB". A size glued to any
// other word ("Spark64/128GB") is not one.
const SIZE_TOKEN_RE =
  /^(?:SSD|ROM|HDD|EMMC|UFS)?:?(\d[\d.,]*(?:GB|TB)?(?:[/+]\d[\d.,]*(?:GB|TB)?)*(?<=GB|TB))$/i;
const SIZE_PART_RE = /^(\d+(?:[.,]\d+)?)(GB|TB)?$/i;
const RAM_LABEL_RE = /^RAM:?$/i;
const STORAGE_LABEL_RE = /^(?:SSD|ROM|HDD|EMMC|UFS):?$/i;
const MAX_TITLE_SCAN = 500;

const sizesOfToken = (list: string): number[] => {
  const parts = list.split(/[/+]/);
  const listUnit = SIZE_PART_RE.exec(parts[parts.length - 1])?.[2];
  if (!listUnit) return [];
  const sizes: number[] = [];
  for (const part of parts) {
    const sized = SIZE_PART_RE.exec(part);
    if (!sized) return [];
    const value = parseFloat(sized[1].replace(',', '.'));
    const unit = (sized[2] ?? listUnit).toUpperCase();
    if (Number.isFinite(value) && value > 0) {
      sizes.push(Math.round(unit === 'TB' ? value * 1024 : value));
    }
  }
  return sizes;
};

/**
 * The storage sizes, in GB, a title names (DOS/Rate#1197), RAM left out.
 * A RAM label next to a size binds to it when no other size sits on the
 * label's far side ("RAM 16GB", "64GB RAM"). Between two sizes it binds by
 * the title's habit: after it when the title writes labels first ("SSD 512GB
 * RAM 16GB"), else before it ("64GB RAM 1TB SSD"). Token by token, so the cost
 * stays linear in the title.
 */
export function titleStorageSizesGb(title: string): number[] {
  if (typeof title !== 'string') return [];
  const tokens = clipCodePoints(stripLoneSurrogates(title), MAX_TITLE_SCAN)
    .replace(/\s+/g, ' ')
    .replace(/(\d) (GB|TB)\b/gi, '$1$2')
    .replace(/ ?([/+]) ?/g, '$1')
    // A unit followed by a suffix: "512GB-VN/A", "1TB.".
    .replace(/(\d(?:GB|TB))[-.:!]/gi, '$1 ')
    .split(/[\s,;|()[\]]+/)
    .filter(Boolean);
  const isSize = (i: number) => i >= 0 && i < tokens.length && SIZE_TOKEN_RE.test(tokens[i]);
  const isRamLabel = (i: number) => i >= 0 && i < tokens.length && RAM_LABEL_RE.test(tokens[i]);
  const isLabel = (t: string) => RAM_LABEL_RE.test(t) || STORAGE_LABEL_RE.test(t);
  const firstLabel = tokens.findIndex(isLabel);
  const firstSize = tokens.findIndex((_, i) => isSize(i));
  const labelsFirst = firstLabel !== -1 && firstLabel < firstSize;
  // Whether the RAM label at `label` names the size at `size` (a neighbour).
  const ramNames = (label: number, size: number) => {
    if (!isRamLabel(label)) return false;
    const far = label + (label - size);
    if (!isSize(far)) return true;
    return labelsFirst ? label < size : label > size;
  };
  const sizes: number[] = [];
  tokens.forEach((token, i) => {
    const size = SIZE_TOKEN_RE.exec(token);
    if (!size) return;
    const glued = token.length !== size[1].length;
    const isRam = !glued && (ramNames(i - 1, i) || ramNames(i + 1, i));
    if (!isRam) sizes.push(...sizesOfToken(size[1]));
  });
  return sizes;
}

/** Whether a title names a storage size, also as one of a list. */
export function titleNamesStorage(title: string, storageGb: number): boolean {
  if (typeof storageGb !== 'number' || !Number.isFinite(storageGb) || storageGb <= 0) {
    return false;
  }
  return titleStorageSizesGb(title).includes(storageGb);
}

function isPopulatedSpecLeaf(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  if (typeof value === 'string') {
    const cleaned = clipCodePoints(stripLoneSurrogates(value), 4096)
      .replace(/\p{Cc}+/gu, '')
      .trim();
    return cleaned !== '';
  }
  return false;
}

/**
 * Returns true if at least one of the 10 specification field groups contains a
 * non-empty value (ignoring top-level metadata keys such as `category_slug`).
 */
export function hasPopulatedSpecificationGroups(specs: unknown): boolean {
  if (!isPlainRecord(specs)) return false;
  for (const groupKey of SPEC_FIELD_GROUP_KEYS) {
    const groupRes = safeGetOwn(specs, groupKey);
    if (!groupRes.ok || !isPlainRecord(groupRes.value)) continue;
    const group = groupRes.value;
    let keys: string[];
    try {
      keys = Object.keys(group);
    } catch {
      continue;
    }
    for (let i = 0; i < keys.length; i += 1) {
      const fieldKey = keys[i]!;
      if (isUnsafeKey(fieldKey)) continue;
      const valRes = safeGetOwn(group, fieldKey);
      if (!valRes.ok) continue;
      const v = valRes.value;
      if (safeIsArray(v)) {
        let foundInArray = false;
        forEachDenseOwnElement(v, MAX_SPEC_ARRAY_ITEMS, item => {
          if (!foundInArray && isPopulatedSpecLeaf(item)) {
            foundInArray = true;
          }
        });
        if (foundInArray) return true;
      } else if (isPopulatedSpecLeaf(v)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Normalizes optional original/discount prices and variant models on a validated
 * product before writing to `rate.products` and `rate.price_history`:
 *  - clamps `priceMax` to `>= priceMin` (within `MAX_VALID_VND_PRICE`);
 *  - strips `priceBeforeDiscount` when `<= 0`, `< priceMin`, non-finite, or `> MAX_VALID_VND_PRICE`;
 *  - filters out variant `models` whose `price` is `<= 0`, non-finite, or `> MAX_VALID_VND_PRICE`.
 */
function cleanOptionalBrand(rawBrand: unknown): string | undefined {
  if (typeof rawBrand !== 'string') return undefined;
  const cleaned = clipCodePoints(stripLoneSurrogates(rawBrand), MAX_BRAND_LENGTH * 4)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0
    ? clipCodePoints(cleaned, MAX_BRAND_LENGTH).trim() || undefined
    : undefined;
}

function cleanOptionalSellerReply(rawReply: unknown): string | null {
  if (typeof rawReply !== 'string') return null;
  const cleaned = clipCodePoints(
    sanitizeTextValue(rawReply, MAX_SELLER_REPLY_LENGTH, true).trim(),
    MAX_SELLER_REPLY_LENGTH
  ).trim();
  return cleaned.length > 0 ? cleaned : null;
}

function cleanOptionalTimestamp(rawTs: unknown): string | null {
  if (typeof rawTs !== 'string' || rawTs.length > 128 || hasLoneSurrogate(rawTs)) return null;
  const cleaned = rawTs.replace(/\p{Cc}+/gu, '').trim();
  if (!cleaned || cleaned.length > 64) return null;
  const parsedMs = Date.parse(cleaned);
  return Number.isFinite(parsedMs) && parsedMs > 0 ? new Date(parsedMs).toISOString() : null;
}

interface StoredSellerReply {
  sellerReply: string | null;
  sellerReplyAt: string | null;
}

/**
 * True when a crawled seller reply differs from the stored one. Timestamps are
 * compared as instants because PostgREST returns `+00:00` where the crawl has `Z`.
 * A crawl without a reply timestamp never clears or changes the stored one.
 */
function sellerReplyChanged(
  incoming: { seller_reply: string | null; seller_reply_at: string | null },
  stored: StoredSellerReply | undefined
): boolean {
  if (!incoming.seller_reply) return false;
  if (!stored || stored.sellerReply !== incoming.seller_reply) return true;
  if (!incoming.seller_reply_at) return false;
  const storedMs = stored.sellerReplyAt ? Date.parse(stored.sellerReplyAt) : Number.NaN;
  return storedMs !== Date.parse(incoming.seller_reply_at);
}

export interface ProductAttributeEntry {
  name: string;
  value: string;
}

export interface MergeProductAttributesOptions {
  pricesOnly?: boolean;
}

const MAX_PRESERVED_ATTRIBUTES = 500;

/**
 * Folded attribute names emitted by thin catalog feeds, Wave E price refreshes,
 * and affiliate feeds that describe feed routing/metadata rather than real PDP specs.
 */
const SYNTHETIC_METADATA_ATTR_NAMES: ReadonlySet<string> = new Set([
  'category',
  'category_slug',
  'category slug',
  'source chain',
  'source_chain',
  'source type',
  'source_type',
  'model key',
  'model_key',
  'variant key',
  'variant_key',
  'wave',
  'availability',
  'accesstrade_category',
  'accesstrade category',
  'brand',
  'thuong hieu',
  'sku',
]);

function foldAttributeNameForPreservation(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Returns true when an attribute name is thin feed/routing metadata (or `custom:*`)
 * rather than a real marketplace PDP specification row.
 */
export function isSyntheticMetadataAttributeName(name: string): boolean {
  const folded = foldAttributeNameForPreservation(name);
  if (!folded) return true;
  if (folded.startsWith('custom:')) return true;
  return SYNTHETIC_METADATA_ATTR_NAMES.has(folded);
}

function readAttributeEntries(raw: unknown): ProductAttributeEntry[] {
  const out: ProductAttributeEntry[] = [];
  forEachDenseOwnElement(raw, MAX_PRESERVED_ATTRIBUTES, item => {
    if (out.length >= MAX_PRESERVED_ATTRIBUTES) return;
    if (!isPlainRecord(item)) return;
    const name = ownProp(item, 'name');
    const value = ownProp(item, 'value');
    if (typeof name !== 'string' || typeof value !== 'string') return;
    if (!name.trim()) return;
    const entry = {} as ProductAttributeEntry;
    setOwnProperty(entry, 'name', name);
    setOwnProperty(entry, 'value', value);
    appendItem(out, entry);
  });
  return out;
}

function isRealPdpAttribute(entry: ProductAttributeEntry): boolean {
  return entry.value.trim().length > 0 && !isSyntheticMetadataAttributeName(entry.name);
}

/**
 * Returns true when `attributes` has zero real non-synthetic PDP spec attributes
 * (empty, missing, or consisting solely of thin feed metadata such as `Category`,
 * `Source Chain`, `Model Key`, `wave`, `source_type`, `brand`, or `custom:*`).
 */
export function isThinSyntheticAttributes(attributes: unknown): boolean {
  const entries = readAttributeEntries(attributes);
  for (let i = 0; i < entries.length; i += 1) {
    if (isRealPdpAttribute(entries[i]!)) return false;
  }
  return true;
}

/**
 * Preserves existing rich PDP attributes when a `pricesOnly` or thin synthetic feed upsert
 * arrives for an existing listing, while allowing fresh full PDP crawls to replace stale specs
 * cleanly (DOS/Rate#4286).
 */
export function mergePreservedProductAttributes(
  existingAttributes: unknown,
  incomingAttributes: unknown,
  options: MergeProductAttributesOptions = {}
): ProductAttributeEntry[] {
  const safeOptions = isPlainRecord(options) ? options : {};
  const pricesOnly = Boolean(ownProp(safeOptions, 'pricesOnly'));
  const incoming = readAttributeEntries(incomingAttributes);

  // Full PDP crawl with real non-synthetic spec attributes replaces stale specs cleanly.
  if (!pricesOnly && !isThinSyntheticAttributes(incoming)) {
    return incoming;
  }

  const existing = readAttributeEntries(existingAttributes);
  const existingReal: ProductAttributeEntry[] = [];
  const existingSynthetic: ProductAttributeEntry[] = [];
  for (let i = 0; i < existing.length; i += 1) {
    const entry = existing[i]!;
    if (isRealPdpAttribute(entry)) {
      appendItem(existingReal, entry);
    } else {
      appendItem(existingSynthetic, entry);
    }
  }

  // No rich existing PDP specs to preserve: keep incoming (or existing synthetic if pricesOnly sent []).
  if (existingReal.length === 0) {
    return pricesOnly && incoming.length === 0 ? existing : incoming;
  }

  // Index incoming synthetic metadata updates by folded key so thin feed keys
  // (e.g. Category, Source Chain, wave, source_type, custom:*) refresh in place
  // without wiping or duplicating any real PDP spec attribute.
  const incomingSyntheticByKey = new Map<string, ProductAttributeEntry>();
  const incomingSyntheticOrder: string[] = [];
  for (let i = 0; i < incoming.length; i += 1) {
    const entry = incoming[i]!;
    if (!isSyntheticMetadataAttributeName(entry.name)) continue;
    const key = foldAttributeNameForPreservation(entry.name);
    if (!key) continue;
    if (!incomingSyntheticByKey.has(key)) {
      appendItem(incomingSyntheticOrder, key);
    }
    incomingSyntheticByKey.set(key, entry);
  }

  const merged: ProductAttributeEntry[] = [];
  // 1. Preserve all existing real PDP spec attributes first (never evicted by thin metadata).
  for (let i = 0; i < existingReal.length && merged.length < MAX_PRESERVED_ATTRIBUTES; i += 1) {
    appendItem(merged, existingReal[i]!);
  }

  // 2. Keep existing synthetic metadata, updating any key refreshed by the incoming feed.
  const emittedSyntheticKeys = new Set<string>();
  for (
    let i = 0;
    i < existingSynthetic.length && merged.length < MAX_PRESERVED_ATTRIBUTES;
    i += 1
  ) {
    const entry = existingSynthetic[i]!;
    const key = foldAttributeNameForPreservation(entry.name);
    if (!key) continue;
    if (emittedSyntheticKeys.has(key)) continue;
    emittedSyntheticKeys.add(key);
    appendItem(merged, incomingSyntheticByKey.get(key) ?? entry);
  }

  // 3. Append any newly supplied incoming synthetic metadata keys.
  for (
    let i = 0;
    i < incomingSyntheticOrder.length && merged.length < MAX_PRESERVED_ATTRIBUTES;
    i += 1
  ) {
    const key = incomingSyntheticOrder[i]!;
    if (emittedSyntheticKeys.has(key)) continue;
    emittedSyntheticKeys.add(key);
    const entry = incomingSyntheticByKey.get(key);
    if (entry) appendItem(merged, entry);
  }

  return merged;
}

const PREPARE_OMIT_KEYS: ReadonlySet<string> = new Set(['brand']);

function prepareRawScrapedProduct(rawProduct: unknown): unknown {
  if (!isPlainRecord(rawProduct)) {
    return rawProduct;
  }
  const out = copyOwnSafeShallowRecord(rawProduct, PREPARE_OMIT_KEYS, false);
  const brandRes = safeGetOwn(rawProduct, 'brand');
  const rawBrand = brandRes.ok ? brandRes.value : undefined;
  const cleanedBrand = cleanOptionalBrand(rawBrand);
  const preserveNonStringBrand = rawBrand !== undefined && typeof rawBrand !== 'string';
  if (cleanedBrand !== undefined) {
    setOwnProperty(out, 'brand', cleanedBrand);
  } else if (preserveNonStringBrand) {
    setOwnProperty(out, 'brand', rawBrand);
  }
  const rawCatSnake = ownProp(rawProduct, 'category_slug');
  const rawCatCamel = ownProp(rawProduct, 'categorySlug');
  if (rawCatSnake === undefined && rawCatCamel !== undefined) {
    setOwnProperty(out, 'category_slug', rawCatCamel);
  }
  const rawEntitySnake = ownProp(rawProduct, 'entity_type');
  const rawEntityCamel = ownProp(rawProduct, 'entityType');
  if (rawEntitySnake === undefined && rawEntityCamel !== undefined) {
    setOwnProperty(out, 'entity_type', rawEntityCamel);
  }
  return out;
}

const NORMALIZE_OMIT_KEYS: ReadonlySet<string> = new Set(['brand']);

export function normalizeScrapedProductPrices(
  product: Omit<ValidatedScrapedProduct, 'currency'> & {
    currency?: string;
    categorySlug?: string;
    entityType?: 'product' | 'service' | 'place' | 'organization';
  }
): ValidatedScrapedProduct {
  if (!isPlainRecord(product)) {
    throw new Error('normalizeScrapedProductPrices requires a non-null product object');
  }
  const rawCurrency = ownProp(product, 'currency');
  const normalizedCurrency =
    typeof rawCurrency === 'string' &&
    !hasLoneSurrogate(rawCurrency) &&
    rawCurrency.trim().toUpperCase() === 'PCT'
      ? 'PCT'
      : 'VND';
  const isPercentCurrency = normalizedCurrency === 'PCT';
  const roundPriceValue = (value: number): number => {
    const rounded = isPercentCurrency ? Math.round(value * 100) / 100 : Math.round(value);
    return normalizeZero(rounded);
  };
  const rawPriceMin = normalizeFiniteNumber(ownProp(product, 'priceMin'));
  const priceMin =
    rawPriceMin !== null && rawPriceMin > 0
      ? Math.min(roundPriceValue(rawPriceMin), MAX_VALID_VND_PRICE)
      : 0;
  const rawPriceMax = normalizeFiniteNumber(ownProp(product, 'priceMax'));
  const roundedPriceMax = rawPriceMax !== null ? roundPriceValue(rawPriceMax) : Number.NaN;
  const priceMax =
    Number.isFinite(roundedPriceMax) &&
    roundedPriceMax >= priceMin &&
    roundedPriceMax <= MAX_VALID_VND_PRICE
      ? normalizeZero(roundedPriceMax)
      : priceMin;
  const rawBeforeNum = normalizeFiniteNumber(ownProp(product, 'priceBeforeDiscount'));
  const rawBefore = rawBeforeNum !== null ? roundPriceValue(rawBeforeNum) : undefined;
  const validBeforeDiscount =
    rawBefore !== undefined &&
    Number.isFinite(rawBefore) &&
    rawBefore > 0 &&
    rawBefore >= priceMin &&
    rawBefore <= MAX_VALID_VND_PRICE
      ? normalizeZero(rawBefore)
      : undefined;
  const models: ValidatedScrapedProduct['models'] = [];
  forEachDenseOwnElement(ownProp(product, 'models'), MAX_MODELS_COUNT, rawModel => {
    if (!isPlainRecord(rawModel)) return;
    const priceNum = normalizeFiniteNumber(ownProp(rawModel, 'price'));
    if (priceNum === null) return;
    const p = roundPriceValue(priceNum);
    if (!Number.isFinite(p) || p <= 0 || p > MAX_VALID_VND_PRICE) return;
    const safeModel = copyOwnSafeShallowRecord(rawModel);
    const rawName = ownProp(rawModel, 'name');
    if (typeof rawName === 'string') {
      setOwnProperty(safeModel, 'name', clipCodePoints(stripLoneSurrogates(rawName), 256));
    }
    setOwnProperty(safeModel, 'price', p);
    appendItem(models, safeModel as ValidatedScrapedProduct['models'][number]);
  });
  const rawSold = normalizeFiniteNumber(ownProp(product, 'historicalSold'));
  const historicalSold =
    rawSold !== null && rawSold >= 0
      ? normalizeZero(Math.min(Math.floor(rawSold), 1_000_000_000))
      : 0;
  const rawRatingStar = normalizeFiniteNumber(ownProp(product, 'ratingStar'));
  const ratingStar =
    rawRatingStar !== null && rawRatingStar >= 0 && rawRatingStar <= 5
      ? normalizeZero(rawRatingStar)
      : 0;
  const rawRatingCount = normalizeFiniteNumber(ownProp(product, 'ratingCount'));
  const ratingCount =
    rawRatingCount !== null && rawRatingCount >= 0
      ? normalizeZero(Math.min(Math.floor(rawRatingCount), 100_000_000))
      : 0;
  const images = sanitizeSafeHttpUrlList(ownProp(product, 'images'));
  const rawShop = ownProp(product, 'shop');
  const safeShop = copyOwnSafeShallowRecord(rawShop);
  const rawShopName = ownProp(rawShop, 'name');
  if (typeof rawShopName === 'string') {
    setOwnProperty(
      safeShop,
      'name',
      clipCodePoints(stripLoneSurrogates(rawShopName), MAX_SHOP_NAME_LENGTH)
    );
  }
  const rawShopLocation = ownProp(rawShop, 'location');
  if (typeof rawShopLocation === 'string') {
    setOwnProperty(
      safeShop,
      'location',
      clipCodePoints(stripLoneSurrogates(rawShopLocation), MAX_SHOP_LOCATION_LENGTH)
    );
  }
  const shopUrl = sanitizeSafeHttpUrl(ownProp(rawShop, 'url'));
  setOwnProperty(safeShop, 'url', shopUrl);

  const reviews: ShopeeReview[] = [];
  forEachDenseOwnElement(ownProp(product, 'reviews'), MAX_REVIEWS_COUNT, rawReview => {
    if (!isPlainRecord(rawReview)) return;
    const safeReview = copyOwnSafeShallowRecord(rawReview);
    const rawAuthor = ownProp(rawReview, 'author');
    if (typeof rawAuthor === 'string') {
      setOwnProperty(
        safeReview,
        'author',
        clipCodePoints(stripLoneSurrogates(rawAuthor), MAX_REVIEW_AUTHOR_LENGTH)
      );
    }
    const rawComment = ownProp(rawReview, 'comment');
    if (typeof rawComment === 'string') {
      setOwnProperty(
        safeReview,
        'comment',
        clipCodePoints(stripLoneSurrogates(rawComment), MAX_REVIEW_COMMENT_LENGTH)
      );
    }
    const rawVariation = ownProp(rawReview, 'variation');
    if (typeof rawVariation === 'string') {
      setOwnProperty(
        safeReview,
        'variation',
        clipCodePoints(stripLoneSurrogates(rawVariation), MAX_REVIEW_VARIATION_LENGTH)
      );
    }
    const rawRevRating = normalizeFiniteNumber(ownProp(rawReview, 'ratingStar'));
    if (rawRevRating !== null) {
      setOwnProperty(safeReview, 'ratingStar', normalizeZero(rawRevRating));
    }
    setOwnProperty(
      safeReview,
      'authorAvatar',
      sanitizeSafeHttpUrl(ownProp(rawReview, 'authorAvatar'))
    );
    setOwnProperty(safeReview, 'images', sanitizeSafeHttpUrlList(ownProp(rawReview, 'images')));
    const rawVideos = ownProp(rawReview, 'videos');
    if (rawVideos !== undefined) {
      setOwnProperty(safeReview, 'videos', sanitizeSafeHttpUrlList(rawVideos));
    }
    const rawReviewer = ownProp(rawReview, 'reviewer');
    if (isPlainRecord(rawReviewer)) {
      const safeReviewer = copyOwnSafeShallowRecord(rawReviewer);
      setOwnProperty(
        safeReviewer,
        'profileUrl',
        sanitizeSafeHttpUrl(ownProp(rawReviewer, 'profileUrl'))
      );
      setOwnProperty(safeReview, 'reviewer', safeReviewer);
    } else {
      setOwnProperty(safeReview, 'reviewer', undefined);
    }
    appendItem(reviews, safeReview as unknown as ShopeeReview);
  });

  const resolvedCategorySlug =
    ownProp(product, 'category_slug') ?? ownProp(product, 'categorySlug');
  const resolvedEntityType = ownProp(product, 'entity_type') ?? ownProp(product, 'entityType');
  const normalizedBrand = cleanOptionalBrand(ownProp(product, 'brand'));
  const out = copyOwnSafeShallowRecord(product, NORMALIZE_OMIT_KEYS);
  const rawTitle = ownProp(product, 'title');
  if (typeof rawTitle === 'string') {
    setOwnProperty(out, 'title', clipCodePoints(stripLoneSurrogates(rawTitle), MAX_TITLE_LENGTH));
  }
  const rawDescription = ownProp(product, 'description');
  if (typeof rawDescription === 'string') {
    setOwnProperty(
      out,
      'description',
      clipCodePoints(stripLoneSurrogates(rawDescription), MAX_DESCRIPTION_LENGTH)
    );
  }
  const rawUrl = ownProp(product, 'url');
  if (typeof rawUrl === 'string') {
    const safeUrl = sanitizeSafeHttpUrl(rawUrl);
    if (safeUrl !== undefined) {
      setOwnProperty(out, 'url', safeUrl);
    } else {
      setOwnProperty(out, 'url', clipCodePoints(stripLoneSurrogates(rawUrl), MAX_SAFE_URL_LENGTH));
    }
  }
  if (normalizedBrand) {
    setOwnProperty(out, 'brand', normalizedBrand);
  }
  if (resolvedCategorySlug !== undefined) {
    setOwnProperty(out, 'category_slug', resolvedCategorySlug);
  }
  if (resolvedEntityType !== undefined) {
    setOwnProperty(out, 'entity_type', resolvedEntityType);
  }
  const rawMetadata = ownProp(product, 'metadata');
  if (isPlainRecord(rawMetadata)) {
    const cleanMetadata = copySafePlainTree(rawMetadata, 0, new WeakSet<object>(), false);
    if (isPlainRecord(cleanMetadata)) {
      setOwnProperty(out, 'metadata', cleanMetadata);
    }
  }
  const rawAttributes = ownProp(product, 'attributes');
  if (safeIsArray(rawAttributes)) {
    const safeAttrs: unknown[] = [];
    forEachDenseOwnElement(rawAttributes, MAX_ATTRIBUTES_COUNT, attr => {
      const copied = copySafePlainTree(attr, 0, new WeakSet<object>(), false);
      if (copied !== undefined) {
        appendItem(safeAttrs, copied);
      }
    });
    setOwnProperty(out, 'attributes', safeAttrs);
  }
  setOwnProperty(out, 'currency', normalizedCurrency);
  setOwnProperty(out, 'priceMin', priceMin);
  setOwnProperty(out, 'priceMax', priceMax);
  setOwnProperty(out, 'priceBeforeDiscount', validBeforeDiscount);
  setOwnProperty(out, 'historicalSold', historicalSold);
  setOwnProperty(out, 'ratingStar', ratingStar);
  setOwnProperty(out, 'ratingCount', ratingCount);
  setOwnProperty(out, 'images', images);
  setOwnProperty(out, 'models', models);
  setOwnProperty(out, 'shop', safeShop);
  setOwnProperty(out, 'reviews', reviews);
  return out as unknown as ValidatedScrapedProduct;
}

export {
  resolveClusterPeerFloorPrice,
  type ClusterPeerPriceCandidate,
} from './cluster-peer-floor.js';

export interface ShopeeIngestionPipelineConfig extends AiSpecEnricherConfig {
  /**
   * Optional pre-scoped `rate` schema Supabase client for dependency injection / deterministic testing.
   */
  supabaseClient?: RateSupabaseClient;
  /** Item model rollout mode; defaults to the `RATE_ITEM_MODEL` env (see item-model-flag.ts). */
  itemModel?: ItemModelMode;
}

export interface IngestOptions {
  /**
   * Master product this listing is already known to belong to. Used when it exists;
   * otherwise the listing goes through entity matching as usual.
   */
  masterIdHint?: string | null;
  /**
   * Item this listing is known to belong to, for a page that states no size
   * (DOS/Rate#1151). Its variant still comes from the title. Ignored when
   * `masterIdHint` resolves.
   */
  itemIdHint?: string | null;
  /**
   * When true, skips Step 6 review re-analysis so price-only (affiliate) ingests
   * do not re-score stored reviews without reviewer metadata or pay an extra AI pass.
   */
  skipReviewAnalysis?: boolean;
  /**
   * Alias for `skipReviewAnalysis` for price-only (affiliate) ingests.
   */
  pricesOnly?: boolean;
  /**
   * Optional explicit service Item/Variant key override (`brand:service-line:variant`),
   * validated via `ScrapedProductSchema` (DOS/Rate#2057).
   */
  explicitModelKey?: string;
  /** Optional trimmed display label for the explicit variant (1..80 chars). */
  explicitVariantName?: string;
  /** Optional numeric sort order (0..9999) so plans/tenors sort numerically. */
  explicitSortOrder?: number;
  /** Optional display name for the parent `rate.items` row when newly seeded. */
  explicitItemName?: string;
}

export class ShopeeIngestionPipeline {
  private supabase: RateSupabaseClient;
  private normalizer: ProductNormalizer;
  private matcher: EntityMatcher;
  private enricher: AiSpecEnricher;
  private reviewAnalyzer: AiReviewAnalyzer;
  private categoryIdBySlug = new Map<string, string>();

  constructor(aiConfig?: ShopeeIngestionPipelineConfig) {
    const safeAiConfig = isPlainRecord(aiConfig) ? aiConfig : undefined;
    const injectedClient = safeAiConfig
      ? (ownProp(safeAiConfig, 'supabaseClient') as RateSupabaseClient | undefined)
      : undefined;
    if (injectedClient) {
      this.supabase = injectedClient;
    } else {
      const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
      const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_KEY || '').trim();

      if (!rawUrl.trim() || !key) {
        throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
      }
      const { url } = resolveBackfillSupabaseTarget(rawUrl);

      const admin = createClient(url, key, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      // Scope to rate schema
      this.supabase = scopeSupabaseToRate(admin);
    }
    this.normalizer = new ProductNormalizer();
    this.enricher = new AiSpecEnricher(safeAiConfig as ShopeeIngestionPipelineConfig | undefined);
    this.reviewAnalyzer = new AiReviewAnalyzer(
      safeAiConfig as ShopeeIngestionPipelineConfig | undefined
    );
    const rawItemModel = safeAiConfig
      ? (ownProp(safeAiConfig, 'itemModel') as ItemModelMode | undefined)
      : undefined;
    this.matcher = new EntityMatcher(this.supabase, this.enricher, {
      itemModel: rawItemModel,
      imageProbe: url => probeImageUrl(url),
    });
  }

  /**
   * Which of `ids` this product already stores. Filters on the ids (50 per
   * request, a short URL) instead of reading every stored review, which
   * PostgREST caps at max-rows.
   */
  /**
   * Keep the per-review author key RS computed (DOS/Rate#1614) in rate.review_author_keys,
   * a table anon cannot read. Never fails the ingest: without a key the analyzer falls back
   * to author_name.
   */
  private async storeAuthorKeys(
    productId: string,
    reviews: readonly ShopeeReview[]
  ): Promise<void> {
    const keyByPlatformId = new Map<string, string>();
    forEachDenseOwnElement(reviews, MAX_REVIEWS_COUNT, rawReview => {
      if (!isPlainRecord(rawReview)) return;
      const platformId = platformReviewIdFor(rawReview as unknown as ShopeeReview);
      const authorKey = ownProp(rawReview, 'authorKey');
      if (
        platformId &&
        typeof authorKey === 'string' &&
        authorKey &&
        !hasLoneSurrogate(authorKey)
      ) {
        keyByPlatformId.set(platformId, clipCodePoints(authorKey, 256));
      }
    });
    if (keyByPlatformId.size === 0) return;
    try {
      const platformIds = [...keyByPlatformId.keys()];
      for (let i = 0; i < platformIds.length; i += 50) {
        const chunk = platformIds.slice(i, i + 50);
        const lookupRaw = await this.supabase
          .from('reviews')
          .select('id, platform_review_id')
          .eq('product_id', productId)
          .in('platform_review_id', chunk);
        const lookupRes = readPostgrestArrayResponse(lookupRaw);
        if (!lookupRes.ok) throw new Error(lookupRes.error.message);
        const payload: Array<{ review_id: string; author_key: string }> = [];
        forEachDenseOwnElement(lookupRes.data, MAX_REVIEWS_COUNT, row => {
          if (!isPlainRecord(row)) return;
          const reviewId = ownProp(row, 'id');
          const platformReviewId = ownProp(row, 'platform_review_id');
          if (typeof reviewId !== 'string' || typeof platformReviewId !== 'string') return;
          const authorKey = keyByPlatformId.get(platformReviewId);
          if (reviewId && authorKey) {
            appendItem(payload, { review_id: reviewId, author_key: authorKey });
          }
        });
        if (payload.length === 0) continue;
        const upsertRaw = await this.supabase
          .from('review_author_keys')
          .upsert(payload, { onConflict: 'review_id' });
        const upsertRes = readPostgrestWriteResponse(upsertRaw);
        if (!upsertRes.ok) throw new Error(upsertRes.error.message);
      }
    } catch (err) {
      logger.warn(
        'ingest.author_keys_store_warn',
        `Could not store review author keys: ${err instanceof Error ? err.message : String(err)}`,
        { productId }
      );
    }
  }

  /** Author keys of stored reviews by review id; empty when none or the read fails. */
  private async loadAuthorKeys(
    productId: string,
    reviewIds: readonly string[]
  ): Promise<Map<string, string>> {
    let out = new Map<string, string>();
    const ids: string[] = [];
    forEachDenseOwnElement(reviewIds, MAX_REVIEWS_COUNT, id => {
      if (typeof id === 'string' && id.trim().length > 0 && !hasLoneSurrogate(id)) {
        appendItem(ids, id);
      }
    });
    try {
      for (let i = 0; i < ids.length; i += 100) {
        const rawRes = await this.supabase
          .from('review_author_keys')
          .select('review_id, author_key')
          .in('review_id', ids.slice(i, i + 100));
        const res = readPostgrestArrayResponse(rawRes);
        if (!res.ok) throw new Error(res.error.message);
        forEachDenseOwnElement(res.data, MAX_REVIEWS_COUNT, row => {
          if (!isPlainRecord(row)) return;
          const reviewId = ownProp(row, 'review_id');
          const authorKey = ownProp(row, 'author_key');
          if (
            typeof reviewId === 'string' &&
            reviewId &&
            typeof authorKey === 'string' &&
            authorKey
          ) {
            out.set(reviewId, authorKey);
          }
        });
      }
    } catch (err) {
      // All or nothing: a partial map would mix key and name identities in one analysis.
      out = new Map<string, string>();
      logger.warn(
        'ingest.author_keys_load_warn',
        `Review analysis falls back to author_name: ${err instanceof Error ? err.message : String(err)}`,
        { productId }
      );
    }
    return out;
  }

  /**
   * Looks up already-stored reviews by platform review id, with their stored seller
   * reply, so recrawls can skip reply UPDATEs that would change nothing.
   */
  private async findExistingReviews(
    productId: string,
    ids: readonly string[],
    errorPrefix: string
  ): Promise<Map<string, StoredSellerReply>> {
    const found = new Map<string, StoredSellerReply>();
    const safeProductId = sanitizeIngestionEntityId(productId, 128) ?? '';
    if (!safeProductId || !safeIsArray(ids)) return found;
    const uniqueSet = new Set<string>();
    const unique: string[] = [];
    forEachDenseOwnElement(ids, MAX_REVIEWS_COUNT, id => {
      if (unique.length >= 1_000) return;
      const clean = sanitizeIngestionEntityId(id, 160);
      if (clean && !uniqueSet.has(clean)) {
        uniqueSet.add(clean);
        appendItem(unique, clean);
      }
    });
    if (unique.length === 0) return found;
    type StoredReviewRow = {
      platform_review_id: string;
      seller_reply?: string | null;
      seller_reply_at?: string | null;
    };
    type StoredReviewResult = PromiseLike<{
      data: StoredReviewRow[] | null;
      error: { message: string } | null;
    }>;
    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const eqBuilder = this.supabase
        .from('reviews')
        .select('platform_review_id, seller_reply, seller_reply_at')
        .eq('product_id', safeProductId) as unknown as {
        in?: (col: string, vals: string[]) => StoredReviewResult;
        not: (col: string, op: string, val: null) => StoredReviewResult;
      };
      const rawRes =
        typeof eqBuilder.in === 'function'
          ? await eqBuilder.in('platform_review_id', chunk)
          : await eqBuilder.not('platform_review_id', 'is', null);
      const res = readPostgrestArrayResponse(rawRes);
      if (!res.ok) throw new Error(`${errorPrefix}: ${res.error.message}`);
      forEachDenseOwnElement(res.data, MAX_REVIEWS_COUNT, r => {
        if (!isPlainRecord(r)) return;
        const cleanRevId = sanitizeIngestionEntityId(ownProp(r, 'platform_review_id'), 160);
        if (cleanRevId) {
          const sellerReply = ownProp(r, 'seller_reply');
          const sellerReplyAt = ownProp(r, 'seller_reply_at');
          found.set(cleanRevId, {
            sellerReply: typeof sellerReply === 'string' ? sellerReply : null,
            sellerReplyAt: typeof sellerReplyAt === 'string' ? sellerReplyAt : null,
          });
        }
      });
      if (typeof eqBuilder.in !== 'function') break;
    }
    return found;
  }

  /**
   * Initializes category lookup across all canonical categories
   */
  public async init(): Promise<void> {
    const catsRaw = await this.supabase.from('categories').select('id, slug');
    const catsRes = readPostgrestArrayResponse(catsRaw);
    if (!catsRes.ok) {
      throw new Error(`Failed to initialize categories: ${catsRes.error.message}`);
    }

    forEachDenseOwnElement(catsRes.data, MAX_DENSE_ARRAY_ITEMS, c => {
      if (!isPlainRecord(c)) return;
      const safeSlug = sanitizeIngestionEntityId(ownProp(c, 'slug'), 120) ?? '';
      const rawId = ownProp(c, 'id');
      const safeId =
        typeof rawId === 'string' && !/[\s\p{Cc}]/u.test(rawId.trim())
          ? (sanitizeIngestionEntityId(rawId.trim(), 128) ?? '')
          : '';
      if (!safeSlug || !safeId) return;
      this.categoryIdBySlug.set(safeSlug, safeId);
    });

    const aiInfo = this.enricher.getProviderInfo();
    logger.info(
      'ingest.init',
      `AI Spec Enricher status: provider=${aiInfo.provider}, model=${aiInfo.model}, configured=${aiInfo.configured}`,
      {
        provider: aiInfo.provider,
        model: aiInfo.model,
        configured: aiInfo.configured,
      }
    );
  }

  /**
   * A formula-milk crawl that arrives without the pack (no `custom_fields.weight_or_size`, no
   * pack in the title) keeps the pack the stored listing already states, so the key does not
   * flip between the packed and the packless one from crawl to crawl (DOS/Rate#2543). Only a
   * packless formula title reads the stored row, and only the pack is carried over.
   */
  private async withStoredFormulaPack<
    T extends {
      title: string;
      platform?: string;
      itemId: string;
      metadata?: unknown;
      categorySlug?: string | null;
    },
  >(product: T): Promise<T> {
    // A caller that names another category than mother-baby skips the read.
    if (product.categorySlug && product.categorySlug !== 'mother-baby') return product;
    if (!formulaTitleNeedsPack(product.title) || storedFormulaPack(product.metadata))
      return product;
    const packRaw = await this.supabase
      .from('products')
      .select('metadata')
      .eq('platform', product.platform || 'shopee')
      .eq('platform_item_id', product.itemId)
      .maybeSingle();
    const packRes = readPostgrestMaybeSingleResponse(packRaw);
    if (!packRes.ok) {
      throw new Error(`Failed to read the stored formula pack: ${packRes.error.message}`);
    }
    const stored = packRes.data ? ownProp(packRes.data, 'metadata') : undefined;
    const pack = storedFormulaPack(stored);
    if (!pack) return product;
    const own = copyOwnSafeShallowRecord(product.metadata);
    const ownCustom = copyOwnSafeShallowRecord(ownProp(product.metadata, 'custom_fields'));
    setOwnProperty(ownCustom, 'weight_or_size', pack);
    setOwnProperty(own, 'custom_fields', ownCustom);
    return {
      ...product,
      metadata: own,
    };
  }

  /**
   * Ingest a full e-commerce product or service feed row into rate schema
   * with canonical Master Product deduplication.
   */
  public async ingestProduct(
    rawProduct: ShopeeProduct,
    report?: (section: 'merchant' | 'master' | 'listing' | 'price' | 'reviews') => Promise<void>,
    options: IngestOptions = {}
  ): Promise<{
    productId: string;
    merchantId: string;
    /** The listing's variant; null only in `RATE_ITEM_MODEL=nullable_variant` (no variant). */
    masterId: string | null;
    /** The listing's Item; null only if unlinked/missing. */
    itemId: string | null;
    platform: SupportedPlatform;
  }> {
    const safeOptions = isPlainRecord(options) ? options : {};
    const optExplicitModelKey = ownProp(safeOptions, 'explicitModelKey');
    const optExplicitVariantName = ownProp(safeOptions, 'explicitVariantName');
    const optExplicitSortOrder = ownProp(safeOptions, 'explicitSortOrder');
    const optExplicitItemName = ownProp(safeOptions, 'explicitItemName');
    const optMasterIdHint = ownProp(safeOptions, 'masterIdHint');
    const optItemIdHint = ownProp(safeOptions, 'itemIdHint');
    const optSkipReviewAnalysis = ownProp(safeOptions, 'skipReviewAnalysis');
    const optPricesOnly = ownProp(safeOptions, 'pricesOnly');

    const rawWithExplicitOverrides =
      optExplicitModelKey !== undefined ||
      optExplicitVariantName !== undefined ||
      optExplicitSortOrder !== undefined ||
      optExplicitItemName !== undefined
        ? (() => {
            const merged = copyOwnSafeShallowRecord(rawProduct);
            if (optExplicitModelKey !== undefined) {
              setOwnProperty(merged, 'explicitModelKey', optExplicitModelKey);
            }
            if (optExplicitVariantName !== undefined) {
              setOwnProperty(merged, 'explicitVariantName', optExplicitVariantName);
            }
            if (optExplicitSortOrder !== undefined) {
              setOwnProperty(merged, 'explicitSortOrder', optExplicitSortOrder);
            }
            if (optExplicitItemName !== undefined) {
              setOwnProperty(merged, 'explicitItemName', optExplicitItemName);
            }
            return merged;
          })()
        : rawProduct;
    const scrapedProduct = normalizeScrapedProductPrices(
      ScrapedProductSchema.parse(prepareRawScrapedProduct(rawWithExplicitOverrides))
    );
    // Fold look-alike letters once, here, so the normalizer, the storage, pack and model-code
    // checks below and the stored title all read the same text (DOS/Rate#3062).
    const parsedProduct = { ...scrapedProduct, title: foldLookalikes(scrapedProduct.title) };
    const product = await this.withStoredFormulaPack(parsedProduct);
    if (
      !Number.isFinite(product.priceMin) ||
      product.priceMin < 0 ||
      product.priceMin > MAX_VALID_VND_PRICE
    ) {
      throw new Error(
        `Cannot ingest unpriced or out-of-bounds product listing (priceMin=${product.priceMin})`
      );
    }

    // Normalize first: unpriced check, E3 20k floor, and UnkeyableProductTitleError run
    // before any category lookup or DB write. With a masterIdHint whose row is gone,
    // the matcher throws after the merchant upsert instead.
    const candidate = this.normalizer.normalize(product);
    const resolvedEntityType: 'product' | 'service' | 'place' | 'organization' =
      candidate.entity_type ??
      (SERVICE_CATEGORY_SLUGS.has(candidate.category_slug)
        ? 'service'
        : PLACE_CATEGORY_SLUGS.has(candidate.category_slug)
          ? 'place'
          : ORGANIZATION_CATEGORY_SLUGS.has(candidate.category_slug)
            ? 'organization'
            : 'product');
    if (
      resolvedEntityType !== 'place' &&
      resolvedEntityType !== 'organization' &&
      product.priceMin <= 0
    ) {
      throw new Error(
        `Cannot ingest unpriced or out-of-bounds product listing (priceMin=${product.priceMin})`
      );
    }
    if (
      WAVE_E3_CATEGORY_SLUGS.has(candidate.category_slug) ||
      resolvedEntityType === 'place' ||
      resolvedEntityType === 'organization'
    ) {
      const minListingFloor = minimumListingPriceVnd([product.title, product.url], {
        categorySlug: candidate.category_slug,
        entityType: resolvedEntityType,
        currency: product.currency,
      });
      if (minListingFloor > 0 && product.priceMin < minListingFloor) {
        throw new Error(
          `Cannot ingest listing below category minimum floor (priceMin=${product.priceMin}, minFloor=${minListingFloor}, category=${candidate.category_slug})`
        );
      }
    }
    if (this.categoryIdBySlug.size === 0) {
      await this.init();
    }

    const platform: SupportedPlatform = product.platform || 'shopee';
    const platLogger = logger.child({ platform });

    platLogger.info('ingest.start', `Processing: "${product.title}"`, {
      itemId: product.itemId,
      shopId: product.shop.shopId,
    });

    // With a masterIdHint the title's key is not used; the matcher still rejects
    // the candidate if the hint does not resolve. An accessory is rejected even with a
    // hint: a crawl for a device's master also finds its cases (DOS/Rate#1505).
    if (
      candidate.keyable === false &&
      (!optMasterIdHint || isAccessoryTitle(product.title, candidate.category_slug))
    ) {
      throw new UnkeyableProductTitleError(product.title);
    }
    // A used, like-new or refurbished listing is rejected even with a hint: with no
    // stored condition, its price would become the new device's min_price (DOS/Rate#1430).
    // Only the title decides: description boilerplate ("không bán hàng cũ", "99% khách
    // hàng hài lòng") would drop new listings, so a description hit still only sets needs_review.
    const condition = candidate.title_condition ?? 'new';
    if (condition !== 'new') {
      throw new NonNewListingError(product.title, condition);
    }
    // A listing whose every variant is a returned or defective unit has no condition word in
    // its title, so the title check passes it (DOS/Rate#3676).
    const variantCondition = detectVariantCondition(product.models);
    if (variantCondition !== 'new') {
      throw new NonNewListingError(product.title, variantCondition);
    }

    // 1. Upsert merchant
    const entityHash = hashEntity(`${platform}:${product.shop.shopId}`);
    const merchantRaw = await this.supabase
      .from('merchants')
      .upsert(
        {
          platform,
          platform_shop_id: product.shop.shopId,
          name: product.shop.name,
          url: product.shop.url || null,
          is_official: product.shop.isMall,
          rating_star: product.shop.ratingStar || null,
          follower_count: product.shop.followerCount || 0,
          location: product.shop.location || null,
          entity_hash: entityHash,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'platform,platform_shop_id' }
      )
      .select('id')
      .single();

    const merchantRes = readPostgrestSingleRowWithId(merchantRaw);
    if (!merchantRes.ok) {
      throw new Error(
        `Failed to upsert merchant (shop ${product.shop.shopId}, item ${product.itemId})${errorDetail(merchantRes.error)}`
      );
    }
    const merchantId = merchantRes.id;

    platLogger.info(
      'ingest.merchant_resolved',
      `Merchant resolved: ${product.shop.name} -> ID: ${merchantId}`,
      { merchantId, shopName: product.shop.name }
    );
    await report?.('merchant');

    // 2. Match / Seed Master Product
    const targetCategorySlug = candidate.category_slug || 'smartphones';
    const resolvedCategoryId = this.categoryIdBySlug.get(targetCategorySlug) ?? null;
    if (
      !resolvedCategoryId &&
      this.categoryIdBySlug.size > 0 &&
      targetCategorySlug !== 'smartphones' &&
      !optMasterIdHint
    ) {
      throw new Error(
        `Missing category_id for canonical slug "${targetCategorySlug}" in rate.categories`
      );
    }

    platLogger.info(
      'ingest.specs_normalized',
      `Specs normalized -> Key: "${candidate.model_key}", Category: ${candidate.category_slug || 'smartphones'}, RAM: ${candidate.ram_gb}GB, Storage: ${candidate.storage_gb}GB`,
      {
        modelKey: candidate.model_key,
        categorySlug: candidate.category_slug || 'smartphones',
        ramGb: candidate.ram_gb,
        storageGb: candidate.storage_gb,
      }
    );

    // A caller that already verified the master (coverage discovery, or a refresh of
    // a listing that is already clustered) keeps the listing on it instead of
    // re-matching every crawl, which can split it onto a new draft master.
    // A matcher with no mode (e.g. a test double) falls back to resolveItemModelMode().
    const itemModel: ItemModelMode = this.matcher.itemModel ?? resolveItemModelMode();
    let hinted: ItemMatchResult | null = null;
    // undefined = leave the stored variant_source as it is.
    let hintedVariantSource: ItemMatchResult['variantSource'] | undefined;
    // A hinted master left on a storage or brand conflict: its stats follow the move if
    // the stored listing row does not carry a different previous cluster.
    let ignoredHintMasterId: string | null = null;
    let ignoredHintBrandConflict = false;
    let safeItemIdHint =
      typeof optItemIdHint === 'string'
        ? (sanitizeIngestionEntityId(optItemIdHint, 128) ?? '')
        : '';
    const safeMasterIdHint =
      typeof optMasterIdHint === 'string'
        ? (sanitizeIngestionEntityId(optMasterIdHint, 128) ?? '')
        : '';
    const offerBrand = resolveOfferBrandForMatch(candidate.brand, product.brand);
    if (safeMasterIdHint) {
      const hintRaw = await this.supabase
        .from('master_products')
        .select('id, specifications, storage_gb, status, item_id, variant_key, brand, model_key')
        .eq('id', safeMasterIdHint)
        .maybeSingle();
      const hintRes = readPostgrestMaybeSingleResponse(hintRaw, { requireId: true });
      if (!hintRes.ok) {
        throw new Error(
          `Failed to verify masterIdHint (${safeMasterIdHint})${errorDetail(hintRes.error)}`
        );
      }
      const hintRow = hintRes.data;
      const safeHintId = hintRow ? readRequiredRowId(hintRow) : null;
      // A hint to a master that no longer exists is dropped: log it so a stale
      // caller is found (DOS/Rate#1432).
      if (!safeHintId) {
        platLogger.warn(
          'ingest.master_hint_missing',
          `masterIdHint ${safeMasterIdHint} matches no master: matching from the title`,
          { masterId: safeMasterIdHint, platformItemId: product.itemId }
        );
      }
      const hintBrand =
        resolveRowBrand(ownProp(hintRow, 'brand'), ownProp(hintRow, 'model_key')) ?? undefined;
      // An offer carrying a concrete brand never links to a hinted master of a different
      // concrete brand (DOS/Rate#3676). Unknown/generic offer brands ("Khác", empty, etc.)
      // pass through.
      const brandConflict = Boolean(safeHintId && brandsConflict(offerBrand, hintBrand));
      // The page states a storage the hinted master does not have (a 1TB page
      // hinted to the 512GB master): the hint is not applied and the listing is
      // matched like any other (DOS/Rate#1197). A page with no stated storage,
      // a title that also names the hinted size ("256/512GB") and a title too
      // bare to match keep the hint. A size the model is not sold in ("iPhone 17e 128GB",
      // keyed ':unknown') is stated too, and conflicts the same way (DOS/Rate#1739).
      const hintStorageGb = normalizeFiniteNumber(ownProp(hintRow, 'storage_gb')) ?? Number.NaN;
      const pageStorageGb =
        candidate.variant_source === 'title' && typeof candidate.storage_gb === 'number'
          ? candidate.storage_gb
          : typeof candidate.unsold_storage_gb === 'number'
            ? candidate.unsold_storage_gb
            : null;
      const storageConflict =
        candidate.keyable !== false &&
        pageStorageGb !== null &&
        pageStorageGb > 0 &&
        Number.isFinite(hintStorageGb) &&
        hintStorageGb > 0 &&
        pageStorageGb !== hintStorageGb &&
        !titleNamesStorage(product.title, hintStorageGb);
      const hintItemId = sanitizeIngestionEntityId(ownProp(hintRow, 'item_id'), 128);
      // A hint to an Item's `unknown` variant names no size, so no storage can conflict with it: a
      // page that states one would stay on the placeholder for good (DOS/Rate#3682). Such a page is
      // matched by its title like a first ingest, which finds the exact sized variant.
      const unknownHintStatesSize =
        ownProp(hintRow, 'variant_key') === UNKNOWN_VARIANT_KEY &&
        // A retired placeholder keeps its own path below (the hint maps to its Item).
        ownProp(hintRow, 'status') !== 'archived' &&
        candidate.keyable !== false &&
        // Only a size the title states: a size the catalog implies (a watch sold in one
        // storage, `single_size`) is no evidence against the placeholder.
        candidate.variant_known === true &&
        candidate.variant_source === 'title' &&
        isSizedVariantKey(candidate.variant_key);
      if (safeHintId && brandConflict) {
        platLogger.warn(
          'ingest.master_hint_brand_conflict',
          `masterIdHint ${safeHintId} ignored: offer brand "${offerBrand ?? ''}" conflicts with master brand "${hintBrand ?? ''}"`,
          {
            masterId: safeHintId,
            offerBrand,
            masterBrand: hintBrand,
            platformItemId: product.itemId,
          }
        );
        ignoredHintMasterId = safeHintId;
        ignoredHintBrandConflict = true;
        // Clear any caller Item hint too so the offer does not bind onto the foreign-brand Item.
        safeItemIdHint = '';
      } else if (safeHintId && unknownHintStatesSize && !storageConflict) {
        platLogger.info(
          'ingest.master_hint_unknown_variant',
          `masterIdHint ${safeHintId} ignored: it is an unknown variant and the page states ${candidate.variant_key}`,
          { masterId: safeHintId, variantKey: candidate.variant_key }
        );
        ignoredHintMasterId = safeHintId;
        // No Item hint either: the job's Item is the placeholder's, and the title's model may be
        // another Item (a laptop's RAM is part of its model key: a 24GB MacBook Air is not the
        // placeholder's 16GB Item), so the Item comes from the title like a first ingest.
        safeItemIdHint = '';
      } else if (safeHintId && storageConflict) {
        platLogger.warn(
          'ingest.master_hint_storage_conflict',
          `masterIdHint ${safeHintId} ignored: the page states ${pageStorageGb}GB, the master is ${hintStorageGb}GB`,
          {
            masterId: safeHintId,
            pageStorageGb,
            hintStorageGb,
          }
        );
        ignoredHintMasterId = safeHintId;
        // The hinted variant's Item still holds the listing's model.
        if (hintItemId && !safeItemIdHint) safeItemIdHint = hintItemId;
      } else if (safeHintId && ownProp(hintRow, 'status') === 'archived') {
        // A retired master (an Item's `unknown` variant after M3) must not take the
        // listing back: the hint maps to its Item, and the variant comes from the title.
        platLogger.info(
          'ingest.master_hint_archived',
          `masterIdHint ${safeHintId} is archived: matching under its Item ${hintItemId ?? '(none)'}`,
          { masterId: safeHintId, itemId: hintItemId }
        );
        if (hintItemId) safeItemIdHint = hintItemId;
      } else if (safeHintId) {
        hinted = { masterId: safeHintId, itemId: hintItemId, isNew: false, variantSource: null };
        // The title's variant source holds only when it names the hinted variant.
        hintedVariantSource =
          candidate.variant_known && candidate.variant_key === ownProp(hintRow, 'variant_key')
            ? (candidate.variant_source ?? null)
            : undefined;
        const existingSpecs = ownProp(hintRow, 'specifications');
        if (existingSpecs !== undefined && !hasPopulatedSpecificationGroups(existingSpecs)) {
          try {
            await this.matcher.enrichMasterProductById(safeHintId);
          } catch (enrichErr: unknown) {
            const msg = enrichErr instanceof Error ? enrichErr.message : String(enrichErr);
            platLogger.warn(
              'ingest.master_hint_enrich_warn',
              `Could not enrich hinted master ${safeHintId}: ${msg}`,
              { masterId: safeHintId }
            );
          }
        }
      }
    }

    // Read the stored listing row BEFORE EntityMatcher runs so a repurposed manual pin
    // rejects before creating an orphaned master/Item or burning an AI enrichment call,
    // an evidence-backed link to a conflicting brand can cleanly move (DOS/Rate#3676),
    // and thin/pricesOnly ingests preserve existing rich PDP attributes without an extra
    // DB round-trip (DOS/Rate#4286).
    const incomingAttributes = product.attributes || [];
    const isPricesOnlyIngest = Boolean(optPricesOnly || product.pricesOnly);
    const shouldPreserveExistingAttributes =
      isPricesOnlyIngest || isThinSyntheticAttributes(incomingAttributes);
    const storedColumns = shouldPreserveExistingAttributes
      ? 'cluster_id, variant_source, item_id, attributes'
      : 'cluster_id, variant_source, item_id';
    const storedRaw = await this.supabase
      .from('products')
      .select(storedColumns)
      .eq('platform', platform)
      .eq('platform_item_id', product.itemId)
      .maybeSingle();
    const storedRes = readPostgrestMaybeSingleResponse(storedRaw);
    if (!storedRes.ok) {
      throw new Error(`Failed to read the stored listing variant: ${storedRes.error.message}`);
    }
    const stored = storedRes.data;
    const storedClusterId = sanitizeIngestionEntityId(ownProp(stored, 'cluster_id'), 128);
    // The variant and Item the listing had before this crawl, so their stats follow a move.
    const previousClusterId: string | null = storedClusterId ?? ignoredHintMasterId;
    const previousItemId: string | null = sanitizeIngestionEntityId(
      ownProp(stored, 'item_id'),
      128
    );
    const storedSource = ownProp(stored, 'variant_source');

    const readMasterCategoryAndBrand = async (
      id: string
    ): Promise<{ categoryId: string | null; brand: string | undefined }> => {
      const masterMetaRaw = await this.supabase
        .from('master_products')
        .select('category_id, brand')
        .eq('id', id)
        .maybeSingle();
      const masterMetaRes = readPostgrestMaybeSingleResponse(masterMetaRaw);
      if (!masterMetaRes.ok) {
        throw new Error(
          `Failed to read the category of master ${id}${errorDetail(masterMetaRes.error)}`
        );
      }
      const masterMeta = masterMetaRes.data;
      return {
        categoryId: sanitizeIngestionEntityId(ownProp(masterMeta, 'category_id'), 128) || null,
        brand: cleanOptionalBrand(ownProp(masterMeta, 'brand')),
      };
    };

    const cachedMasterMeta = new Map<
      string,
      { categoryId: string | null; brand: string | undefined }
    >();
    const getMasterMeta = async (id: string) => {
      const existing = cachedMasterMeta.get(id);
      if (existing) return existing;
      const loaded = await readMasterCategoryAndBrand(id);
      cachedMasterMeta.set(id, loaded);
      return loaded;
    };

    let storedBrandConflicts = false;
    if (
      !hinted &&
      storedClusterId &&
      (storedSource === 'manual' ||
        storedSource === 'title' ||
        storedSource === 'sku' ||
        storedSource === 'single_size')
    ) {
      if (ignoredHintBrandConflict && storedClusterId === ignoredHintMasterId) {
        storedBrandConflicts = true;
      } else if (!isUnknownBrand(offerBrand)) {
        const storedMeta = await getMasterMeta(storedClusterId);
        storedBrandConflicts = brandsConflict(offerBrand, storedMeta.brand);
      }
      if (storedSource === 'manual' && storedBrandConflicts) {
        const storedMeta = await getMasterMeta(storedClusterId);
        platLogger.warn(
          'ingest.brand_mismatch_rejected',
          `Offer brand "${offerBrand ?? ''}" conflicts with master ${storedClusterId}'s brand "${storedMeta.brand ?? ''}": refusing to link`,
          {
            masterId: storedClusterId,
            offerBrand,
            masterBrand: storedMeta.brand,
            platformItemId: product.itemId,
          }
        );
        throw new BrandMismatchError(offerBrand ?? '', storedMeta.brand ?? '', storedClusterId);
      }
    }

    const keepManualStored = Boolean(!hinted && storedClusterId && storedSource === 'manual');
    const resolved: ItemMatchResult = hinted
      ? hinted
      : keepManualStored
        ? {
            masterId: storedClusterId,
            itemId: previousItemId,
            isNew: false,
            variantSource: null,
          }
        : await this.matcher.resolveItemAndVariant(
            candidate,
            resolvedCategoryId || undefined,
            product.title,
            { itemIdHint: safeItemIdHint || null, offerBrand: offerBrand ?? null }
          );
    const { isNew } = resolved;
    let itemId = resolved.itemId;
    let masterId = resolved.masterId;
    let variantSourceToWrite = hinted ? hintedVariantSource : resolved.variantSource;
    // True when itemId comes from a kept variant: then it is written even when null.
    let itemIdFromKeptVariant = false;
    // A hand-set variant always stays (unless its brand conflicts, already rejected above).
    // A variant backed by listing evidence stays when this crawl has none and brands do not
    // conflict; a `legacy` or NULL-source link (e.g. a #1105 fuzzy link) does not. A caller
    // hint is not overridden.
    const keepStored =
      keepManualStored ||
      (!hinted &&
        !storedBrandConflicts &&
        !resolved.variantSource &&
        (storedSource === 'title' || storedSource === 'sku' || storedSource === 'single_size'));
    if (storedClusterId && keepStored) {
      masterId = storedClusterId;
      variantSourceToWrite = undefined;
      // The kept variant brings its own Item: the title may now resolve to another
      // one (a repurposed listing), and a variant never sits under a foreign Item.
      const keptRaw = await this.supabase
        .from('master_products')
        .select('id, item_id')
        .eq('id', storedClusterId)
        .maybeSingle();
      const keptRes = readPostgrestMaybeSingleResponse(keptRaw);
      if (!keptRes.ok) {
        throw new Error(`Failed to read the kept variant's Item: ${keptRes.error.message}`);
      }
      const keptItemId = sanitizeIngestionEntityId(ownProp(keptRes.data, 'item_id'), 128);
      if (keptItemId !== itemId) {
        platLogger.info(
          'ingest.kept_variant_item',
          `Kept variant ${storedClusterId} belongs to Item ${keptItemId ?? '(none)'}, not the title's ${itemId ?? '(none)'}`,
          { masterId: storedClusterId, itemId: keptItemId, titleItemId: itemId }
        );
      }
      itemId = keptItemId;
      itemIdFromKeptVariant = true;
    }

    // The listing sits in its master's category (DOS/Rate#3658). The title's category is only
    // a guess, and a title that names none defaults to smartphones: a DJI action camera, a
    // Sony headphone or a Tiki shampoo linked to a cameras, earbuds or cosmetics master kept
    // category smartphones on the listing. A new master was just created in the title's own
    // category, so only an existing or kept master is read.
    let listingCategoryId = resolvedCategoryId;
    // The brand the title gave is the 'Khác' fallback when no allowlist entry matched: the
    // listing then takes its master's brand (DOS/Rate#3676).
    let listingBrand: string | undefined = candidate.brand;
    if (masterId && (!isNew || masterId !== resolved.masterId)) {
      const { categoryId: masterCategoryId, brand: masterBrand } = await getMasterMeta(masterId);
      if (brandsConflict(offerBrand, masterBrand)) {
        platLogger.warn(
          'ingest.brand_mismatch_rejected',
          `Offer brand "${offerBrand ?? ''}" conflicts with master ${masterId}'s brand "${masterBrand ?? ''}": refusing to link`,
          { masterId, offerBrand, masterBrand, platformItemId: product.itemId }
        );
        throw new BrandMismatchError(offerBrand ?? '', masterBrand ?? '', masterId);
      }
      if (
        isUnknownBrand(listingBrand) &&
        masterBrand !== undefined &&
        !isUnknownBrand(masterBrand)
      ) {
        listingBrand = masterBrand;
      }
      if (masterCategoryId && masterCategoryId !== resolvedCategoryId) {
        platLogger.warn(
          'ingest.listing_category_follows_master',
          `Listing category ${resolvedCategoryId ?? '(none)'} from the title differs from master ${masterId}'s ${masterCategoryId}: using the master's`,
          { masterId, titleCategorySlug: targetCategorySlug, titleCategoryId: resolvedCategoryId }
        );
        listingCategoryId = masterCategoryId;
      }
    } else if (!masterId && itemId && !isUnknownBrand(offerBrand)) {
      // Defense-in-depth for RATE_ITEM_MODEL=nullable_variant: guard the Item brand even when
      // no master variant was selected (DOS/Rate#3676).
      const itemMetaRaw = await this.supabase
        .from('items')
        .select('brand, item_key')
        .eq('id', itemId)
        .maybeSingle();
      const itemMetaRes = readPostgrestMaybeSingleResponse(itemMetaRaw);
      if (!itemMetaRes.ok) {
        throw new Error(
          `Failed to read the brand of Item ${itemId}${errorDetail(itemMetaRes.error)}`
        );
      }
      const itemMeta = itemMetaRes.data;
      const itemBrand = resolveRowBrand(ownProp(itemMeta, 'brand'), ownProp(itemMeta, 'item_key'));
      if (brandsConflict(offerBrand, itemBrand)) {
        platLogger.warn(
          'ingest.brand_mismatch_rejected',
          `Offer brand "${offerBrand ?? ''}" conflicts with Item ${itemId}'s brand "${itemBrand ?? ''}": refusing to link`,
          { itemId, offerBrand, itemBrand, platformItemId: product.itemId }
        );
        throw new BrandMismatchError(offerBrand ?? '', itemBrand ?? '', itemId);
      }
    }

    platLogger.info(
      'ingest.master_resolved',
      `Master Product ${hinted ? 'LINKED (caller hint)' : isNew ? 'CREATED' : 'LINKED'}: ID = ${masterId ?? '(no variant)'}`,
      { masterId, itemId, isNew, hinted: Boolean(hinted) }
    );
    await report?.('master');

    const itemColumns: { item_id?: string | null; variant_source?: string | null } = {};
    // A kept variant with no Item clears a stale item_id rather than leave it.
    if (itemId || itemIdFromKeptVariant) itemColumns.item_id = itemId;
    if (variantSourceToWrite !== undefined) itemColumns.variant_source = variantSourceToWrite;

    const cleanProductMetadata = isPlainRecord(product.metadata)
      ? copySafePlainTree(product.metadata, 0, new WeakSet<object>(), false)
      : undefined;
    const resolvedAttributes = shouldPreserveExistingAttributes
      ? mergePreservedProductAttributes(ownProp(stored, 'attributes'), incomingAttributes, {
          pricesOnly: isPricesOnlyIngest,
        })
      : incomingAttributes;
    // 3. Upsert product listing into rate.products (linked via cluster_id)
    const savedProductRaw = await this.supabase
      .from('products')
      .upsert(
        {
          ...itemColumns,
          merchant_id: merchantId,
          cluster_id: masterId,
          category_id: listingCategoryId,
          platform,
          platform_item_id: product.itemId,
          title: product.title,
          brand: listingBrand,
          description: product.description || '',
          price_current: product.priceMin,
          price_min: product.priceMin,
          price_max: product.priceMax,
          price_original: product.priceBeforeDiscount || null,
          currency: product.currency || 'VND',
          historical_sold: product.historicalSold || 0,
          historical_sold_display: product.historicalSoldDisplay ?? null,
          stock: product.stock ?? null,
          rating_star: resolveListingRatingStar(product.ratingStar, product.ratingCount),
          rating_count: product.ratingCount || 0,
          images: product.images || [],
          models: product.models || [],
          attributes: resolvedAttributes,
          ...(isPlainRecord(cleanProductMetadata) ? { metadata: cleanProductMetadata } : {}),
          url: product.url,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'platform,platform_item_id' }
      )
      .select('id')
      .single();

    const savedProductRes = readPostgrestSingleRowWithId(savedProductRaw);
    if (!savedProductRes.ok) {
      throw new Error(
        `Failed to upsert product listing (item ${product.itemId}, model_key ${candidate.model_key}, master ${masterId ?? 'none'})${errorDetail(savedProductRes.error)}`
      );
    }
    const productId = savedProductRes.id;
    platLogger.info('ingest.listing_upserted', `Listing upserted -> ID: ${productId}`, {
      productId,
      masterId,
    });

    // 3b. Refresh canonical master_products market stats (min_price, max_price, merchant_count) via SQL RPC (Audit C5)
    // A variant the listing just left is refreshed too, or it keeps the old price.
    const statsMasterIds = [masterId, previousClusterId].filter(
      (id, i, all): id is string => Boolean(id) && all.indexOf(id) === i
    );
    for (const statsMasterId of typeof this.supabase.rpc === 'function' ? statsMasterIds : []) {
      const marketStatsRaw = await this.supabase.rpc('refresh_master_market_stats', {
        p_master_id: statsMasterId,
      });
      const marketStatsRes = readPostgrestWriteResponse(marketStatsRaw);
      if (!marketStatsRes.ok) {
        platLogger.warn(
          'ingest.market_stats_rpc_warn',
          `Could not refresh master market stats via RPC${errorDetail(marketStatsRes.error)}`,
          { masterId: statsMasterId, productId, code: marketStatsRes.error.code }
        );
      }
    }
    // Then the Item roll-up (DOS-Me M2 `refresh_item_stats`, design doc 4.1), for the
    // Item the listing just left too.
    const statsItemIds = [itemId, previousItemId].filter(
      (id, i, all): id is string => Boolean(id) && all.indexOf(id) === i
    );
    for (const statsItemId of typeof this.supabase.rpc === 'function' ? statsItemIds : []) {
      const itemStatsRaw = await this.supabase.rpc('refresh_item_stats', {
        p_item_id: statsItemId,
      });
      const itemStatsRes = readPostgrestWriteResponse(itemStatsRaw);
      if (!itemStatsRes.ok) {
        platLogger.warn(
          'ingest.item_stats_rpc_warn',
          `Could not refresh Item stats via RPC${errorDetail(itemStatsRes.error)}`,
          { itemId: statsItemId, productId, code: itemStatsRes.error.code }
        );
      }
    }

    await report?.('listing');

    // 4. Smart Delta Price Compression + stable observation_id (Audit M7)
    // Prefer single-round-trip `rate.record_price_observation` RPC (performs 7-day delta
    // check + `ON CONFLICT (observation_id) WHERE observation_id IS NOT NULL DO NOTHING`).
    // Unpriced Wave E4 place listings (priceMin === 0) skip price_history writes.
    if (product.priceMin > 0) {
      const dayBucket = new Date().toISOString().slice(0, 10);
      const observationId =
        'px-' +
        crypto
          .createHash('sha256')
          .update(
            `${productId}|${product.priceMin}|${product.priceBeforeDiscount || ''}|${dayBucket}`
          )
          .digest('hex');

      let handledByObservationRpc = false;
      if (typeof this.supabase.rpc === 'function') {
        const obsRaw = await this.supabase.rpc('record_price_observation', {
          p_product_id: productId,
          p_price: product.priceMin,
          p_price_original: product.priceBeforeDiscount || null,
          p_source: `${platform}_crawler`,
          p_observation_id: observationId,
          p_promotion_id: null,
        });
        const obsEnv = readPostgrestEnvelope(obsRaw, { allowNoContent: false });

        if (obsEnv.ok && typeof obsEnv.data === 'string' && obsEnv.data.trim().length > 0) {
          const obsStatus = obsEnv.data;
          handledByObservationRpc = true;
          if (obsStatus === 'unchanged_delta') {
            const priceLabel =
              product.currency === 'PCT'
                ? `${Number(product.priceMin).toFixed(2)}%`
                : `${Number(product.priceMin).toLocaleString('vi-VN')}₫`;
            platLogger.info(
              'ingest.price_delta_unchanged',
              `Delta Price Compression (RPC): price unchanged (${priceLabel}), skipping redundant history row.`,
              { productId, observationId, priceMin: product.priceMin, currency: product.currency }
            );
          } else if (obsStatus === 'deduped_conflict') {
            platLogger.info(
              'ingest.price_deduped_rpc',
              `Price observation already recorded via RPC (${observationId}), skipping.`,
              { productId, observationId }
            );
          }
        } else if (obsEnv.ok) {
          platLogger.warn(
            'ingest.price_rpc_fallback',
            'record_price_observation RPC warning (unexpected non-string status payload); falling back to client-side delta check.',
            { productId }
          );
        } else if (!(
          obsEnv.error.isGenuineDbError &&
          /function .*record_price_observation.* does not exist|PGRST202/i.test(
            `${obsEnv.error.code || ''} ${obsEnv.error.message || ''}`
          )
        )) {
          platLogger.warn(
            'ingest.price_rpc_fallback',
            `record_price_observation RPC warning (${obsEnv.error.message}); falling back to client-side delta check.`,
            { productId }
          );
        }
      }

      if (!handledByObservationRpc) {
        const latestObsRaw = await this.supabase
          .from('price_history')
          .select('observation_id, price, price_original, recorded_at')
          .eq('product_id', productId)
          .order('recorded_at', { ascending: false })
          .limit(1);
        // Without the last observation the unchanged-price check cannot run, and a
        // blind insert would add a redundant history row (DOS/Rate#1431).
        const latestObsRes = readPostgrestArrayResponse(latestObsRaw);
        if (!latestObsRes.ok) {
          throw new Error(
            `Failed to read the latest price observation (product ${productId})${errorDetail(latestObsRes.error)}`
          );
        }

        let latestObs: Record<string, unknown> | null = null;
        forEachDenseOwnElement(latestObsRes.data, 10, row => {
          if (!latestObs && isPlainRecord(row)) {
            latestObs = row;
          }
        });
        const currentPrice = normalizeZero(Number(product.priceMin));
        const currentOriginal = normalizeZero(Number(product.priceBeforeDiscount || 0));
        const prevPrice = latestObs
          ? (normalizeFiniteNumber(ownProp(latestObs, 'price')) ?? -1)
          : -1;
        const prevOriginal = latestObs
          ? (normalizeFiniteNumber(ownProp(latestObs, 'price_original')) ?? 0)
          : -1;
        const latestRecordedAt = latestObs ? ownProp(latestObs, 'recorded_at') : undefined;
        const ageMs =
          typeof latestRecordedAt === 'string' && latestRecordedAt
            ? Date.now() - new Date(latestRecordedAt).getTime()
            : Number.POSITIVE_INFINITY;
        const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

        if (
          latestObs &&
          prevPrice === currentPrice &&
          prevOriginal === currentOriginal &&
          ageMs < sevenDaysMs
        ) {
          platLogger.info(
            'ingest.price_delta_unchanged_client',
            `Delta Price Compression: price unchanged (${currentPrice.toLocaleString('vi-VN')}₫, last anchor ${String(latestRecordedAt ?? '').slice(0, 10)}), skipping redundant history row.`,
            { productId, observationId }
          );
        } else {
          const existingPriceRaw = await this.supabase
            .from('price_history')
            .select('observation_id')
            .eq('observation_id', observationId)
            .limit(1);
          const existingPriceRes = readPostgrestArrayResponse(existingPriceRaw);
          if (!existingPriceRes.ok) {
            throw new Error(
              `Failed to check existing price observation: ${existingPriceRes.error.message}`
            );
          }
          let hasExistingPrice = false;
          forEachDenseOwnElement(existingPriceRes.data, 1, () => {
            hasExistingPrice = true;
          });
          if (hasExistingPrice) {
            platLogger.info(
              'ingest.price_deduped_client',
              `Price observation already recorded (${observationId}), skipping.`,
              { productId, observationId }
            );
          } else {
            const priceInsertRaw = await this.supabase.from('price_history').insert({
              product_id: productId,
              observation_id: observationId,
              price: product.priceMin,
              price_original: product.priceBeforeDiscount || null,
              recorded_at: new Date().toISOString(),
              source: `${platform}_crawler`,
            });
            const priceInsertRes = readPostgrestWriteResponse(priceInsertRaw);
            if (!priceInsertRes.ok) {
              if (isGenuineUniqueConflict(priceInsertRes.error)) {
                platLogger.warn(
                  'ingest.price_race_deduped',
                  'Concurrent price observation insert lost the race; treated as dedupe.',
                  { productId, observationId }
                );
              } else {
                throw new Error(
                  `Failed to record price history (observation ${observationId}): ${priceInsertRes.error.message}`
                );
              }
            }
          }
        }
      }
    }
    await report?.('price');

    // 5. Batch insert reviews if available
    if (product.reviews && product.reviews.length > 0) {
      const reviewRows = product.reviews.map(r => {
        const sellerReply = cleanOptionalSellerReply(r.sellerReply);
        const sellerReplyAt = sellerReply ? cleanOptionalTimestamp(r.sellerReplyAt) : null;
        return {
          product_id: productId,
          platform_review_id: platformReviewIdFor(r),
          author_name: r.author,
          author_avatar: r.authorAvatar || null,
          rating_star: r.ratingStar,
          comment: r.comment,
          variation: r.variation || null,
          images: r.images || [],
          // null = the platform does not say (the column default `true` would claim a purchase we cannot confirm)
          is_verified_buyer: r.reviewer?.verifiedPurchase ?? null,
          platform_created_at: r.createdAt || null,
          seller_reply: sellerReply,
          seller_reply_at: sellerReplyAt,
        };
      });

      // Ask only about the ids in this batch: reading every stored id stops at
      // PostgREST's max-rows (1000), so popular products missed duplicates.
      const candidateIds = reviewRows
        .map(r => r.platform_review_id)
        .filter((id): id is string => Boolean(id));
      const storedReviews = await this.findExistingReviews(
        productId,
        candidateIds,
        'Failed to fetch existing reviews'
      );
      const seen = new Set(storedReviews.keys());
      const alreadyExistingIds = new Set(seen);
      const newRows = reviewRows.filter(r => {
        if (!r.platform_review_id) return true;
        if (seen.has(r.platform_review_id)) return false;
        seen.add(r.platform_review_id);
        return true;
      });

      if (newRows.length === 0) {
        platLogger.info(
          'ingest.reviews_none_new',
          `No new reviews to ingest (${seen.size} duplicates skipped).`,
          { productId, skippedDuplicates: seen.size }
        );
      } else {
        let pending = newRows;
        for (let pass = 0; pass < 2; pass++) {
          const reviewInsertRaw = await this.supabase.from('reviews').insert(pending);
          const reviewInsertRes = readPostgrestWriteResponse(reviewInsertRaw);
          if (reviewInsertRes.ok) {
            platLogger.info(
              'ingest.reviews_inserted',
              `Successfully ingested ${pending.length} reviews (batch pass ${pass + 1}).`,
              { productId, insertedCount: pending.length, pass: pass + 1 }
            );
            pending = [];
            break;
          }
          const isRace = isGenuineUniqueConflict(reviewInsertRes.error);
          if (!isRace || pass > 0) {
            throw new Error(
              `Failed to insert reviews (product ${productId})${errorDetail(reviewInsertRes.error)}`
            );
          }
          platLogger.warn(
            'ingest.reviews_race_retry',
            'Review batch hit a unique-index race; retrying the remainder.',
            { productId }
          );
          const nowSeen = await this.findExistingReviews(
            productId,
            pending.map(r => r.platform_review_id).filter((id): id is string => Boolean(id)),
            'Failed to refetch reviews after race'
          );
          pending = pending.filter(r => !nowSeen.has(r.platform_review_id as string));
        }
        if (pending.length > 0) {
          throw new Error(
            `Failed to insert reviews: unexplained retry state (${pending.length} rows left)`
          );
        }
      }
      await this.storeAuthorKeys(productId, product.reviews);
      // Rows stored before the platform's purchase flag was captured still carry the
      // column default; refresh it for reviews already in the DB.
      for (const verified of [true, false]) {
        const ids = Array.from(
          new Set(
            product.reviews
              .filter(r => r.reviewer?.verifiedPurchase === verified)
              .map(platformReviewIdFor)
          )
        );
        if (ids.length === 0) continue;
        for (let i = 0; i < ids.length; i += 100) {
          const chunk = ids.slice(i, i + 100);
          const verifiedRaw = await this.supabase
            .from('reviews')
            .update({ is_verified_buyer: verified })
            .eq('product_id', productId)
            .in('platform_review_id', chunk);
          const verifiedRes = readPostgrestWriteResponse(verifiedRaw);
          if (!verifiedRes.ok) {
            platLogger.warn(
              'ingest.reviews_verified_refresh_warn',
              `Could not refresh is_verified_buyer: ${verifiedRes.error.message}`,
              { productId }
            );
          }
        }
      }
      // Persist seller replies that are new or changed on a subsequent crawl for already-stored reviews.
      const seenExistingReplies = new Set<string>();
      for (const row of reviewRows) {
        if (
          !row.platform_review_id ||
          !alreadyExistingIds.has(row.platform_review_id) ||
          !row.seller_reply ||
          seenExistingReplies.has(row.platform_review_id)
        ) {
          continue;
        }
        seenExistingReplies.add(row.platform_review_id);
        // Recrawls resend the same replies: write only when the stored reply differs
        // (the values were read with the duplicate lookup above, no extra round trip).
        if (!sellerReplyChanged(row, storedReviews.get(row.platform_review_id))) continue;
        const replyRaw = await this.supabase
          .from('reviews')
          .update({
            seller_reply: row.seller_reply,
            ...(row.seller_reply_at ? { seller_reply_at: row.seller_reply_at } : {}),
          })
          .eq('product_id', productId)
          .eq('platform_review_id', row.platform_review_id);
        const replyRes = readPostgrestWriteResponse(replyRaw);
        if (!replyRes.ok) {
          platLogger.warn(
            'ingest.reviews_seller_reply_refresh_warn',
            `Could not refresh seller_reply: ${replyRes.error.message}`,
            { productId }
          );
        }
      }
      await report?.('reviews');
    }

    // 6. Review analysis + JReviews-style weighted rating + merchant risk score
    const shouldSkipReviewAnalysis = Boolean(
      optSkipReviewAnalysis || optPricesOnly || product.pricesOnly
    );
    if (shouldSkipReviewAnalysis) {
      platLogger.info(
        'ingest.review_analysis_skipped_prices_only',
        'Review analysis skipped for price-only ingest.',
        { productId, masterId }
      );
    } else {
      try {
        const storedReviewsRaw = await this.supabase
          .from('reviews')
          .select(
            'id, platform_review_id, author_name, rating_star, comment, variation, images, is_verified_buyer, reviewer_type, upvotes, downvotes, report_count, platform_created_at'
          )
          .eq('product_id', productId)
          .order('created_at', { ascending: false })
          .limit(200);
        const storedReviewsRes = readPostgrestArrayResponse(storedReviewsRaw);

        if (!storedReviewsRes.ok) {
          platLogger.warn(
            'ingest.review_analysis_skipped',
            `Review analysis skipped (fetch failed): ${storedReviewsRes.error.message}`,
            { productId }
          );
        } else {
          // Reviewer metadata is not persisted yet; attach what this scrape saw so the analyzer can use it.
          const reviewerByPlatformId = new Map<string, ShopeeReview['reviewer']>();
          forEachDenseOwnElement(product.reviews, MAX_REVIEWS_COUNT, rawRev => {
            if (!isPlainRecord(rawRev)) return;
            const reviewer = ownProp(rawRev, 'reviewer');
            if (isPlainRecord(reviewer)) {
              reviewerByPlatformId.set(
                platformReviewIdFor(rawRev as unknown as ShopeeReview),
                reviewer as unknown as ShopeeReview['reviewer']
              );
            }
          });
          const storedReviewRows: Array<Record<string, unknown>> = [];
          forEachDenseOwnElement(storedReviewsRes.data, MAX_REVIEWS_COUNT, row => {
            if (isPlainRecord(row)) {
              appendItem(storedReviewRows, row);
            }
          });
          const authorKeyByReviewId = await this.loadAuthorKeys(
            productId,
            storedReviewRows.map(r => String(ownProp(r, 'id') ?? ''))
          );
          const analysisInput: ReviewInputItem[] = storedReviewRows.map(row => {
            const safeRow = copyOwnSafeShallowRecord(row);
            const rowId = String(ownProp(row, 'id') ?? '');
            const platformReviewId = ownProp(row, 'platform_review_id');
            setOwnProperty(safeRow, 'author_key', authorKeyByReviewId.get(rowId) ?? null);
            setOwnProperty(
              safeRow,
              'reviewer',
              typeof platformReviewId === 'string' && platformReviewId
                ? reviewerByPlatformId.get(platformReviewId)
                : undefined
            );
            return safeRow as unknown as ReviewInputItem;
          });

          if (analysisInput.length > 0) {
            // No variant: no peer floor, since peers and min price are per variant.
            let masterRow: Record<string, unknown> | null = null;
            let peerRows: readonly unknown[] = [];
            if (masterId) {
              const [rawMasterRes, rawPeerRes] = await Promise.all([
                this.supabase
                  .from('master_products')
                  .select('min_price')
                  .eq('id', masterId)
                  .maybeSingle(),
                (() => {
                  const q = this.supabase
                    .from('products')
                    .select('id, price_current, merchants(is_official)')
                    .eq('cluster_id', masterId)
                    .gt('price_current', 0);
                  const withLte =
                    typeof (q as unknown as { lte?: (col: string, val: number) => typeof q })
                      .lte === 'function'
                      ? q.lte('price_current', MAX_VALID_VND_PRICE)
                      : q;
                  return withLte.limit(100);
                })(),
              ]);
              const masterRowRes = readPostgrestMaybeSingleResponse(rawMasterRes);
              const peerRowsRes = readPostgrestArrayResponse(rawPeerRes);

              // A failed read leaves the price-anomaly signal out of the review risk:
              // say so rather than let it drop silently (DOS/Rate#1431).
              for (const [what, err] of [
                ['master min_price', masterRowRes.ok ? null : masterRowRes.error],
                ['peer prices', peerRowsRes.ok ? null : peerRowsRes.error],
              ] as const) {
                if (err) {
                  platLogger.warn(
                    'ingest.review_price_context_failed',
                    `Review analysis runs without ${what}${errorDetail(err)}`,
                    { productId, masterId, code: err.code }
                  );
                }
              }
              if (masterRowRes.ok) masterRow = masterRowRes.data;
              if (peerRowsRes.ok) peerRows = peerRowsRes.data;
            }
            const rawMasterMinPrice = ownProp(masterRow, 'min_price');
            const parsedMasterMinPrice = normalizeFiniteNumber(rawMasterMinPrice) ?? Number.NaN;
            const safePeerRows: ClusterPeerPriceCandidate[] = [];
            forEachDenseOwnElement(peerRows, MAX_DENSE_ARRAY_ITEMS, row => {
              if (isPlainRecord(row)) {
                appendItem(
                  safePeerRows,
                  copyOwnSafeShallowRecord(row) as unknown as ClusterPeerPriceCandidate
                );
              }
            });
            const canonicalMinPrice = resolveClusterPeerFloorPrice(
              safePeerRows,
              productId,
              Number.isFinite(parsedMasterMinPrice) &&
                parsedMasterMinPrice > 0 &&
                parsedMasterMinPrice <= MAX_VALID_VND_PRICE
                ? parsedMasterMinPrice
                : undefined
            );

            const { summary, merchantRisk } = await this.reviewAnalyzer.persistAnalysisToSupabase(
              this.supabase,
              {
                productId,
                masterId,
                itemId,
                itemModel,
                merchantId,
                reviews: analysisInput,
                entityName: candidate.name,
                entityType: resolvedEntityType,
                categorySlug: candidate.category_slug,
                platform,
                listingPrice: product.priceMin,
                canonicalMinPrice,
                isOfficial: product.shop.isMall,
                followerCount: product.shop.followerCount,
              }
            );
            // Log the seller-wide score (DOS/Rate#698). It is not stored: Rate
            // Services' MerchantRiskAuditor owns the merchant review risk and runs
            // at the end of the Shopee job (DOS/Rate#1341).
            if (merchantId) {
              try {
                const sellerWide = await scoreSellerReviewRisk(
                  this.supabase,
                  this.reviewAnalyzer,
                  merchantId
                );
                platLogger.info(
                  'ingest.review_risk_rescored',
                  `Seller review risk ${sellerWide?.risk.risk_score ?? 'n/a'} from ${sellerWide?.risk.total_reviews ?? 0} reviews (log only; the RS auditor stores it).`,
                  {
                    merchantId,
                    reviewRiskScore: sellerWide?.risk.risk_score ?? null,
                    totalReviews: sellerWide?.risk.total_reviews ?? 0,
                  }
                );
              } catch (err: unknown) {
                platLogger.warn(
                  'ingest.review_risk_rescore_failed',
                  `Seller-wide review risk scoring failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
                  { merchantId }
                );
              }
            }
            platLogger.info(
              'ingest.review_analysis_completed',
              `Review analysis: ${summary.authentic_review_count}/${summary.total_reviews_analyzed} authentic, weighted rating ${summary.user_rating_weighted}/5, merchant risk ${merchantRisk?.risk_score ?? 'n/a'} (${merchantRisk?.risk_level ?? 'n/a'}).`,
              {
                productId,
                masterId,
                authenticCount: summary.authentic_review_count,
                totalAnalyzed: summary.total_reviews_analyzed,
                weightedRating: summary.user_rating_weighted,
                merchantRiskScore: merchantRisk?.risk_score ?? null,
              }
            );
          }
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        platLogger.warn(
          'ingest.review_analysis_failed',
          `Review analysis failed (non-fatal): ${errMsg}`,
          { productId }
        );
      }
    }

    platLogger.info(
      'ingest.completed',
      `Product ingestion complete! (Master: ${masterId}, Product: ${productId})`,
      { masterId, productId, merchantId }
    );
    return { productId, merchantId, masterId, itemId, platform };
  }

  /**
   * Validates and upserts Wave E4 place details for a canonical master entity.
   */
  public async upsertPlaceDetails(
    rawDetails: PlaceDetailInput
  ): Promise<{ masterId: string; placeKey: string }> {
    return upsertPlaceDetails(this.supabase, rawDetails);
  }
}

export type PlaceDetailInput = (typeof PlaceDetailSchema)['_input'];

type PlaceDetailsInsertRow = Database['rate']['Tables']['place_details']['Insert'];

/**
 * Validates and upserts Wave E4 place_details metadata against rate.place_details.
 * Zero private collector logic lives in Open-Core DOS/Rate.
 */
export async function upsertPlaceDetails(
  supabase: RateSupabaseClient,
  rawDetails: PlaceDetailInput
): Promise<{ masterId: string; placeKey: string }> {
  if (!isPlainRecord(rawDetails)) {
    throw new Error('upsertPlaceDetails requires a plain details object');
  }
  const safeInput = copyOwnSafeShallowRecord(rawDetails);
  const rawWebsite = ownProp(safeInput, 'website');
  if (typeof rawWebsite === 'string') {
    const cleanSite = sanitizeSafeHttpUrl(rawWebsite);
    setOwnProperty(safeInput, 'website', cleanSite ?? rawWebsite);
  }
  const parsed = PlaceDetailSchema.parse(safeInput);
  if (
    !supabase ||
    typeof supabase !== 'object' ||
    typeof (supabase as unknown as { from?: unknown }).from !== 'function'
  ) {
    throw new Error('upsertPlaceDetails requires a configured RateSupabaseClient');
  }
  const rateClient =
    typeof (supabase as unknown as { schema?: unknown }).schema === 'function'
      ? scopeSupabaseToRate(supabase)
      : supabase;
  const cleanOpeningHours =
    typeof parsed.openingHours === 'string'
      ? clipCodePoints(stripLoneSurrogates(parsed.openingHours), 500)
      : null;
  const cleanSourceIds = isPlainRecord(parsed.sourceIds)
    ? (copySafePlainTree(parsed.sourceIds, 0, new WeakSet<object>(), false) as Json)
    : (parsed.sourceIds as Json);
  const safeAddress =
    typeof parsed.address === 'string'
      ? clipCodePoints(stripLoneSurrogates(parsed.address), 500)
      : null;
  const safePhone =
    typeof parsed.phone === 'string' ? clipCodePoints(stripLoneSurrogates(parsed.phone), 64) : null;
  const safeCuisine =
    typeof parsed.cuisine === 'string'
      ? clipCodePoints(stripLoneSurrogates(parsed.cuisine), 200)
      : null;
  const safeWebsite =
    typeof parsed.website === 'string' ? (sanitizeSafeHttpUrl(parsed.website) ?? null) : null;
  const row: PlaceDetailsInsertRow = {
    master_id: parsed.masterId,
    place_key: clipCodePoints(stripLoneSurrogates(parsed.placeKey), 256),
    branch_group_key: clipCodePoints(stripLoneSurrogates(parsed.branchGroupKey), 256),
    geo_lat:
      typeof parsed.geoLat === 'number' && Number.isFinite(parsed.geoLat)
        ? normalizeZero(parsed.geoLat)
        : null,
    geo_lng:
      typeof parsed.geoLng === 'number' && Number.isFinite(parsed.geoLng)
        ? normalizeZero(parsed.geoLng)
        : null,
    geohash7:
      typeof parsed.geohash7 === 'string'
        ? clipCodePoints(stripLoneSurrogates(parsed.geohash7), 16)
        : null,
    address: safeAddress,
    // DOS/Rate#2534: an unresolved province ("vn") is resolved from the address when it names one.
    province_code: effectiveProvinceCode(parsed.provinceCode, safeAddress),
    district_code:
      typeof parsed.districtCode === 'string'
        ? clipCodePoints(stripLoneSurrogates(parsed.districtCode), 64)
        : null,
    price_min:
      typeof parsed.priceMin === 'number' && Number.isFinite(parsed.priceMin)
        ? normalizeZero(parsed.priceMin)
        : null,
    price_max:
      typeof parsed.priceMax === 'number' && Number.isFinite(parsed.priceMax)
        ? normalizeZero(parsed.priceMax)
        : null,
    price_tier: parsed.priceTier ?? null,
    price_unit:
      typeof parsed.priceUnit === 'string'
        ? clipCodePoints(stripLoneSurrogates(parsed.priceUnit), 64)
        : null,
    opening_hours: cleanOpeningHours,
    phone: safePhone,
    website: safeWebsite,
    cuisine: safeCuisine,
    star_rating:
      typeof parsed.starRating === 'number' && Number.isFinite(parsed.starRating)
        ? normalizeZero(parsed.starRating)
        : null,
    source_ids: cleanSourceIds,
    overture_confidence:
      typeof parsed.overtureConfidence === 'number' && Number.isFinite(parsed.overtureConfidence)
        ? normalizeZero(parsed.overtureConfidence)
        : null,
    updated_at: new Date().toISOString(),
  };
  const upsertRaw = await rateClient.from('place_details').upsert(row, { onConflict: 'master_id' });
  const upsertRes = readPostgrestWriteResponse(upsertRaw);
  if (!upsertRes.ok) {
    throw new Error(
      `Failed to upsert place_details (master ${parsed.masterId}, place_key ${parsed.placeKey})${errorDetail(upsertRes.error)}`
    );
  }
  // DOS/Rate#2533: the key carries the province, so a place keyed twice shows up here as a
  // second master with the same name and address. Warn only; jobs/plan-place-merges.ts merges.
  await warnPlaceIdentityDuplicates(rateClient, parsed.masterId, safeAddress);
  return {
    masterId: parsed.masterId,
    placeKey: parsed.placeKey,
  };
}
