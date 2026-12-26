import { cache } from 'react';
import { unstable_cache } from 'next/cache';
import type { EntityType } from '@repo/shared-data';
import {
  RELATION_TYPES_CATALOG,
  getRelationTypeDefinition,
  isRelationTypeCode,
  type CategoryRelationFacet,
  type CategoryRelationFacetTarget,
  type ForwardItemRelation,
  type ItemRelationsPayload,
  type RelatedItemSourceSummary,
  type RelatedItemTargetSummary,
  type RelationTypeCode,
  type ReverseItemRelation,
  type ReverseItemRelationStats,
} from '@repo/shared-data/rules';
import { createLogger } from './logger';
import {
  getRateClient,
  RateDataUnavailableError,
  resolveExpertScoreOriginsBatch,
} from './rate-api';
import {
  readExpertScoreOrigin,
  type ExpertScoreOrigin,
} from './expert-citations';
import {
  parseActiveRelationFilters,
  sanitizeRelationCategorySlug,
  sanitizeRelationSlug,
  sanitizeRelationUuid,
} from './item-relations-filters';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
} from './client-guards';

export {
  parseActiveRelationFilters,
  sanitizeRelationCategorySlug,
  sanitizeRelationSlug,
  sanitizeRelationUuid,
};

const log = createLogger('lib.item-relations');

/**
 * PostgreSQL and PostgREST error codes indicating the related-items schema
 * (`rate.relation_types`, `rate.item_relations`, `rate.get_item_relations`,
 * `rate.get_category_relation_facets`, or `rate.reviews.item_id`) has not
 * been migrated yet (`DOS/DOS.Me#2074`).
 */
export const ITEM_RELATIONS_MISSING_SCHEMA_CODES: ReadonlySet<string> = new Set(
  ['42883', '42P01', '42703', 'PGRST200', 'PGRST202', 'PGRST204', 'PGRST205']
);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_ARRAY_SCAN = 5_000;
const MAX_ENTRIES_SCAN = 512;
const MAX_TEXT_INPUT_LEN = 16_384;
const MAX_ERROR_MESSAGE_LEN = 512;
const MAX_SOURCE_URL_LEN = 2_048;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_REPLACE_RE = /\p{Cc}+/gu;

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

function readOwnEntries(
  record: unknown,
  maxEntries = MAX_ENTRIES_SCAN
): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  if (!isPlainRecord(record)) return out;
  let keys: string[];
  try {
    keys = Object.keys(record);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < maxEntries; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(record, key)) continue;
      appendItem(out, [key, record[key]]);
    } catch {
      // Ignore throwing getters on individual properties.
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
  let isErrorInstance = false;
  try {
    isErrorInstance = error instanceof Error;
  } catch {
    isErrorInstance = false;
  }
  if (isErrorInstance) {
    const errObj = error as Error;
    let code: unknown;
    try {
      code = Object.hasOwn(errObj, 'code')
        ? (errObj as unknown as Record<string, unknown>).code
        : undefined;
    } catch {
      code = undefined;
    }
    const msg = safeErrorMessage(errObj);
    return {
      code,
      message: msg.length > 0 ? msg : undefined,
    };
  }
  return { code: undefined, message: undefined };
}

function resolveEffectiveStatus(
  error: unknown,
  responseStatus?: unknown
): number {
  const errStatus = isPlainRecord(error) ? ownProp(error, 'status') : undefined;
  const errNum = coerceStatusCode(errStatus);
  const resNum = coerceStatusCode(responseStatus);
  if (errNum >= 500) return errNum;
  if (resNum >= 500) return resNum;
  return errNum > 0 ? errNum : resNum;
}

export function isItemRelationsMissingSchemaError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!isPlainRecord(error)) return false;
  if (resolveEffectiveStatus(error, responseStatus) >= 500) {
    return false;
  }
  const rawCode = ownProp(error, 'code');
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  return code.length > 0 && ITEM_RELATIONS_MISSING_SCHEMA_CODES.has(code);
}

function isOptionalRelationPermissionDenied(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!isPlainRecord(error)) return false;
  if (resolveEffectiveStatus(error, responseStatus) >= 500) {
    return false;
  }
  const rawCode = ownProp(error, 'code');
  return (
    typeof rawCode === 'string' && rawCode.trim().toUpperCase() === '42501'
  );
}

export const EMPTY_ITEM_RELATIONS: ItemRelationsPayload = Object.freeze({
  forward: [],
  reverse: [],
  reverse_stats: [],
});

const CONTROL_CHAR_REGEX = /\p{Cc}/u;
const VALID_ENTITY_TYPES: ReadonlySet<EntityType> = new Set([
  'product',
  'service',
  'place',
  'organization',
]);
const RELATION_QUERY_CHUNK_SIZE = 100;
const RELATION_PAGE_SIZE = 1000;
const RELATION_MAX_PAGES = 20;

export function sanitizeRelationSourceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SOURCE_URL_LEN ||
    CONTROL_CHAR_REGEX.test(trimmed)
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function cleanText(raw: unknown, maxLen = 200): string {
  if (typeof raw !== 'string') return '';
  const bounded =
    raw.length > MAX_TEXT_INPUT_LEN
      ? truncateUtf16Safe(raw, MAX_TEXT_INPUT_LEN)
      : raw;
  const normalized = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHAR_REPLACE_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateUtf16Safe(normalized, maxLen);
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
      CONTROL_CHAR_REGEX.test(trimmed) ||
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

function parseOptionalRating(raw: unknown): number | null {
  const n = parseNullableNumber(raw);
  if (n === null || n <= 0 || n > 5) return null;
  return normalizeZero(n);
}

function parseOptionalConfidence(raw: unknown): number | null {
  const n = parseNullableNumber(raw);
  if (n === null || n < 0 || n > 1) return null;
  return normalizeZero(n);
}

function parseOptionalPrice(raw: unknown): number | null {
  const n = parseNullableNumber(raw);
  if (n === null || n <= 0 || n > Number.MAX_SAFE_INTEGER) return null;
  return normalizeZero(n);
}

function parseEntityType(raw: unknown): EntityType {
  if (typeof raw === 'string' && !HAS_LONE_SURROGATE_RE.test(raw)) {
    const cleaned = raw
      .replace(CONTROL_CHAR_REPLACE_RE, '')
      .trim()
      .toLowerCase() as EntityType;
    if (VALID_ENTITY_TYPES.has(cleaned)) return cleaned;
  }
  return 'product';
}

function normalizeTargetSummary(raw: unknown): RelatedItemTargetSummary | null {
  if (!isPlainRecord(raw)) return null;
  const id = sanitizeRelationUuid(ownProp(raw, 'id'));
  const slug = sanitizeRelationSlug(ownProp(raw, 'slug'));
  const name = cleanText(ownProp(raw, 'name'), 200);
  if (!id || !slug || !name) return null;
  const itemKey = cleanText(ownProp(raw, 'item_key'), 200) || null;
  const brand = cleanText(ownProp(raw, 'brand'), 120) || null;
  const categorySlug =
    sanitizeRelationCategorySlug(ownProp(raw, 'category_slug')) || null;
  const categoryName = cleanText(ownProp(raw, 'category_name'), 120) || null;
  const thumbnail = sanitizeRelationSourceUrl(ownProp(raw, 'thumbnail'));
  const expertRating = parseOptionalRating(ownProp(raw, 'expert_rating'));
  const expertScoreOrigin =
    expertRating !== null ? readExpertScoreOrigin(raw) : null;
  return {
    id,
    item_key: itemKey,
    slug,
    name,
    brand,
    category_slug: categorySlug,
    category_name: categoryName,
    entity_type: parseEntityType(ownProp(raw, 'entity_type')),
    thumbnail,
    expert_rating: expertRating,
    ...(expertScoreOrigin ? { expert_score_origin: expertScoreOrigin } : {}),
    user_rating_weighted: parseOptionalRating(
      ownProp(raw, 'user_rating_weighted')
    ),
    rating_score: parseOptionalRating(ownProp(raw, 'rating_score')),
    authentic_review_count: parseNonNegativeInt(
      ownProp(raw, 'authentic_review_count'),
      0
    ),
  };
}

function normalizeSourceSummary(raw: unknown): RelatedItemSourceSummary | null {
  if (!isPlainRecord(raw)) return null;
  const base = normalizeTargetSummary(raw);
  if (!base) return null;
  return {
    ...base,
    min_price: parseOptionalPrice(ownProp(raw, 'min_price')),
    max_price: parseOptionalPrice(ownProp(raw, 'max_price')),
  };
}

/**
 * Validates and normalizes the JSONB response of `rate.get_item_relations(uuid)`
 * matching `DOS/DOS.Me#2075` 1:1.
 */
export function normalizeItemRelationsPayload(
  raw: unknown
): ItemRelationsPayload {
  if (!isPlainRecord(raw)) {
    return EMPTY_ITEM_RELATIONS;
  }
  const forwardRaw = readOwnArrayItems(ownProp(raw, 'forward'));
  const reverseRaw = readOwnArrayItems(ownProp(raw, 'reverse'));
  const statsRaw = readOwnArrayItems(ownProp(raw, 'reverse_stats'));

  const forward: ForwardItemRelation[] = [];
  const seenForward = new Set<string>();
  for (let i = 0; i < forwardRaw.length; i += 1) {
    const entry = forwardRaw[i];
    if (!isPlainRecord(entry)) continue;
    const relType = ownProp(entry, 'relation_type');
    if (!isRelationTypeCode(relType)) continue;
    const item = normalizeTargetSummary(ownProp(entry, 'item'));
    if (!item) continue;
    const rawId = sanitizeRelationUuid(ownProp(entry, 'id'));
    const roleLabel = cleanText(ownProp(entry, 'role_label'), 120) || null;
    const phaseOrScope =
      cleanText(ownProp(entry, 'phase_or_scope'), 120) || null;
    const dedupKey =
      rawId || `${relType}:${item.id}:${roleLabel ?? ''}:${phaseOrScope ?? ''}`;
    const id = rawId || dedupKey;
    if (seenForward.has(dedupKey)) continue;
    seenForward.add(dedupKey);
    const meta = RELATION_TYPES_CATALOG[relType];
    const rawIsClickableField = ownProp(entry, 'is_clickable_field');
    appendItem(forward, {
      id,
      relation_type: relType,
      forward_label_vi:
        cleanText(ownProp(entry, 'forward_label_vi'), 100) ||
        meta.forwardLabel.vi,
      forward_label_en:
        cleanText(ownProp(entry, 'forward_label_en'), 100) ||
        meta.forwardLabel.en,
      is_clickable_field:
        typeof rawIsClickableField === 'boolean'
          ? rawIsClickableField
          : meta.isClickableField,
      display_order: parseNonNegativeInt(
        ownProp(entry, 'display_order'),
        meta.displayOrder
      ),
      role_label: roleLabel,
      phase_or_scope: phaseOrScope,
      is_primary: Boolean(ownProp(entry, 'is_primary')),
      sort_order: parseNonNegativeInt(ownProp(entry, 'sort_order'), 0),
      confidence: parseOptionalConfidence(ownProp(entry, 'confidence')),
      source_url: sanitizeRelationSourceUrl(ownProp(entry, 'source_url')),
      item,
    });
  }
  forward.sort(
    (a, b) =>
      a.display_order - b.display_order ||
      Number(b.is_primary) - Number(a.is_primary) ||
      a.sort_order - b.sort_order ||
      a.item.name.localeCompare(b.item.name)
  );

  const reverse: ReverseItemRelation[] = [];
  const seenReverse = new Set<string>();
  for (let i = 0; i < reverseRaw.length; i += 1) {
    const entry = reverseRaw[i];
    if (!isPlainRecord(entry)) continue;
    const relType = ownProp(entry, 'relation_type');
    if (!isRelationTypeCode(relType)) continue;
    const item = normalizeSourceSummary(ownProp(entry, 'item'));
    if (!item) continue;
    const rawId = sanitizeRelationUuid(ownProp(entry, 'id'));
    const roleLabel = cleanText(ownProp(entry, 'role_label'), 120) || null;
    const phaseOrScope =
      cleanText(ownProp(entry, 'phase_or_scope'), 120) || null;
    const dedupKey =
      rawId || `${relType}:${item.id}:${roleLabel ?? ''}:${phaseOrScope ?? ''}`;
    const id = rawId || dedupKey;
    if (seenReverse.has(dedupKey)) continue;
    seenReverse.add(dedupKey);
    const meta = RELATION_TYPES_CATALOG[relType];
    appendItem(reverse, {
      id,
      relation_type: relType,
      reverse_label_vi:
        cleanText(ownProp(entry, 'reverse_label_vi'), 100) ||
        meta.reverseLabel.vi,
      reverse_label_en:
        cleanText(ownProp(entry, 'reverse_label_en'), 100) ||
        meta.reverseLabel.en,
      display_order: parseNonNegativeInt(
        ownProp(entry, 'display_order'),
        meta.displayOrder
      ),
      role_label: roleLabel,
      phase_or_scope: phaseOrScope,
      is_primary: Boolean(ownProp(entry, 'is_primary')),
      sort_order: parseNonNegativeInt(ownProp(entry, 'sort_order'), 0),
      confidence: parseOptionalConfidence(ownProp(entry, 'confidence')),
      source_url: sanitizeRelationSourceUrl(ownProp(entry, 'source_url')),
      item,
    });
  }
  reverse.sort(
    (a, b) =>
      a.display_order - b.display_order ||
      Number(b.is_primary) - Number(a.is_primary) ||
      a.sort_order - b.sort_order ||
      (b.item.expert_rating ??
        b.item.rating_score ??
        b.item.user_rating_weighted ??
        0) -
        (a.item.expert_rating ??
          a.item.rating_score ??
          a.item.user_rating_weighted ??
          0) ||
      a.item.name.localeCompare(b.item.name)
  );

  const reverseStats: ReverseItemRelationStats[] = [];
  const seenStats = new Set<string>();
  for (let i = 0; i < statsRaw.length; i += 1) {
    const entry = statsRaw[i];
    if (!isPlainRecord(entry)) continue;
    const relType = ownProp(entry, 'relation_type');
    if (!isRelationTypeCode(relType) || seenStats.has(relType)) continue;
    const itemCount = parseNonNegativeInt(ownProp(entry, 'item_count'), 0);
    if (itemCount <= 0) continue;
    seenStats.add(relType);
    const meta = RELATION_TYPES_CATALOG[relType];
    const relationCount = parseNonNegativeInt(
      ownProp(entry, 'relation_count'),
      itemCount
    );
    const avgExpertRating = parseOptionalRating(
      ownProp(entry, 'avg_expert_rating')
    );
    const statExpertOrigin =
      avgExpertRating !== null ? readExpertScoreOrigin(entry) : null;
    appendItem(reverseStats, {
      relation_type: relType,
      reverse_label_vi:
        cleanText(ownProp(entry, 'reverse_label_vi'), 100) ||
        meta.reverseLabel.vi,
      reverse_label_en:
        cleanText(ownProp(entry, 'reverse_label_en'), 100) ||
        meta.reverseLabel.en,
      display_order: parseNonNegativeInt(
        ownProp(entry, 'display_order'),
        meta.displayOrder
      ),
      item_count: itemCount,
      relation_count: relationCount > 0 ? relationCount : itemCount,
      avg_expert_rating: avgExpertRating,
      ...(statExpertOrigin ? { expert_score_origin: statExpertOrigin } : {}),
      avg_user_rating: parseOptionalRating(ownProp(entry, 'avg_user_rating')),
      total_authentic_reviews: parseNonNegativeInt(
        ownProp(entry, 'total_authentic_reviews'),
        0
      ),
    });
  }
  reverseStats.sort(
    (a, b) =>
      a.display_order - b.display_order ||
      (getRelationTypeDefinition(a.relation_type)?.displayOrder ?? 999) -
        (getRelationTypeDefinition(b.relation_type)?.displayOrder ?? 999)
  );

  return {
    forward,
    reverse,
    reverse_stats: reverseStats,
  };
}

/**
 * Validates and normalizes the JSONB response of `rate.get_category_relation_facets(text)`
 * matching `DOS/DOS.Me#2075` 1:1.
 */
export function normalizeCategoryRelationFacets(
  raw: unknown
): CategoryRelationFacet[] {
  if (!safeIsArray(raw)) return [];
  const rawEntries = readOwnArrayItems(raw);
  const out: CategoryRelationFacet[] = [];
  const seenTypes = new Set<string>();

  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = rawEntries[i];
    if (!isPlainRecord(entry)) continue;
    const relType = ownProp(entry, 'relation_type');
    if (!isRelationTypeCode(relType) || seenTypes.has(relType)) continue;
    const rawTargets = readOwnArrayItems(ownProp(entry, 'targets'));
    const targets: CategoryRelationFacetTarget[] = [];
    const seenTargets = new Set<string>();
    for (let j = 0; j < rawTargets.length; j += 1) {
      const tRaw = rawTargets[j];
      if (!isPlainRecord(tRaw)) continue;
      const itemId = sanitizeRelationUuid(ownProp(tRaw, 'item_id'));
      const slug = sanitizeRelationSlug(ownProp(tRaw, 'slug'));
      const name = cleanText(ownProp(tRaw, 'name'), 160);
      const count = parseNonNegativeInt(ownProp(tRaw, 'count'), 0);
      if (!itemId || !slug || !name || count <= 0 || seenTargets.has(itemId)) {
        continue;
      }
      seenTargets.add(itemId);
      const targetExpertRating = parseOptionalRating(
        ownProp(tRaw, 'expert_rating')
      );
      const targetExpertOrigin =
        targetExpertRating !== null ? readExpertScoreOrigin(tRaw) : null;
      appendItem(targets, {
        item_id: itemId,
        slug,
        name,
        category_slug:
          sanitizeRelationCategorySlug(ownProp(tRaw, 'category_slug')) || null,
        expert_rating: targetExpertRating,
        ...(targetExpertOrigin
          ? { expert_score_origin: targetExpertOrigin }
          : {}),
        rating_score: parseOptionalRating(ownProp(tRaw, 'rating_score')),
        count,
      });
    }
    if (targets.length === 0) continue;
    seenTypes.add(relType);
    targets.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    const meta = RELATION_TYPES_CATALOG[relType];
    appendItem(out, {
      relation_type: relType,
      forward_label_vi:
        cleanText(ownProp(entry, 'forward_label_vi'), 100) ||
        meta.forwardLabel.vi,
      forward_label_en:
        cleanText(ownProp(entry, 'forward_label_en'), 100) ||
        meta.forwardLabel.en,
      display_order: parseNonNegativeInt(
        ownProp(entry, 'display_order'),
        meta.displayOrder
      ),
      targets,
    });
  }

  out.sort((a, b) => a.display_order - b.display_order);
  return out;
}

interface UntypedRelationQuery {
  select: (columns: string) => UntypedRelationQuery;
  eq: (column: string, value: unknown) => UntypedRelationQuery;
  in: (column: string, values: readonly unknown[]) => UntypedRelationQuery;
  order: (
    column: string,
    opts?: { ascending?: boolean }
  ) => UntypedRelationQuery;
  range: (from: number, to: number) => UntypedRelationQuery;
  then: PromiseLike<{
    data: unknown[] | null;
    error: { message: string; code?: string; status?: number } | null;
    status?: number | null;
  }>['then'];
}

interface UntypedRelationClient {
  rpc: (
    fn: string,
    args: Record<string, unknown>
  ) => Promise<{
    data: unknown;
    error: { message: string; code?: string; status?: number } | null;
    status?: number | null;
  }>;
  from: (table: string) => UntypedRelationQuery;
}

function getUntypedRelationClient(): UntypedRelationClient {
  return getRateClient() as unknown as UntypedRelationClient;
}

/**
 * Uncached reader for `rate.get_item_relations(p_item_id)`.
 * Degrades cleanly to `EMPTY_ITEM_RELATIONS` when Phase 1A (`DOS/DOS.Me#2074`)
 * has not been migrated yet, and throws `RateDataUnavailableError` on genuine DB outages.
 */
async function getItemRelations(itemId: string): Promise<ItemRelationsPayload> {
  const cleanItemId = sanitizeRelationUuid(itemId);
  if (!cleanItemId) return EMPTY_ITEM_RELATIONS;

  const { data, error, status, hasError } = readDbResponse(
    await getUntypedRelationClient().rpc('get_item_relations', {
      p_item_id: cleanItemId,
    }),
    'item relations'
  );

  if (hasError) {
    if (isItemRelationsMissingSchemaError(error, status)) {
      return EMPTY_ITEM_RELATIONS;
    }
    if (isOptionalRelationPermissionDenied(error, status)) {
      log.warn('get_item_relations RPC permission denied (42501)', {
        itemId: cleanItemId,
      });
      return EMPTY_ITEM_RELATIONS;
    }
    const { code, message } = readErrorDetails(error);
    log.error('get_item_relations RPC failed', {
      itemId: cleanItemId,
      code,
      ...(status !== undefined ? { status } : {}),
      message,
    });
    throw new RateDataUnavailableError(
      'item relations',
      message !== undefined ? { message } : null
    );
  }

  const normalized = normalizeItemRelationsPayload(data);
  const scoredItemIds = new Set<string>();
  for (const rel of normalized.forward) {
    if (
      rel.item.expert_rating !== null &&
      rel.item.expert_rating > 0 &&
      !rel.item.expert_score_origin
    ) {
      scoredItemIds.add(rel.item.id);
    }
  }
  for (const rel of normalized.reverse) {
    if (
      rel.item.expert_rating !== null &&
      rel.item.expert_rating > 0 &&
      !rel.item.expert_score_origin
    ) {
      scoredItemIds.add(rel.item.id);
    }
  }
  if (scoredItemIds.size === 0) {
    return normalized;
  }

  const { byItemId } = await resolveExpertScoreOriginsBatch({
    itemIds: Array.from(scoredItemIds),
  });
  if (byItemId.size === 0) {
    return normalized;
  }

  const forward = normalized.forward.map((rel) => {
    if (rel.item.expert_rating === null || rel.item.expert_score_origin) {
      return rel;
    }
    const origin = byItemId.get(rel.item.id);
    return origin
      ? { ...rel, item: { ...rel.item, expert_score_origin: origin } }
      : rel;
  });

  const reverse = normalized.reverse.map((rel) => {
    if (rel.item.expert_rating === null || rel.item.expert_score_origin) {
      return rel;
    }
    const origin = byItemId.get(rel.item.id);
    return origin
      ? { ...rel, item: { ...rel.item, expert_score_origin: origin } }
      : rel;
  });

  const originsByRelType = new Map<RelationTypeCode, ExpertScoreOrigin>();
  for (const rel of reverse) {
    if (rel.item.expert_rating === null || rel.item.expert_rating <= 0) {
      continue;
    }
    const origin = rel.item.expert_score_origin;
    if (!origin) continue;
    const prev = originsByRelType.get(rel.relation_type);
    if (!prev) {
      originsByRelType.set(rel.relation_type, origin);
    } else if (prev !== origin) {
      originsByRelType.set(rel.relation_type, 'mixed');
    }
  }

  const reverseStats = normalized.reverse_stats.map((stat) => {
    if (stat.avg_expert_rating === null || stat.expert_score_origin) {
      return stat;
    }
    const aggOrigin = originsByRelType.get(stat.relation_type);
    return aggOrigin ? { ...stat, expert_score_origin: aggOrigin } : stat;
  });

  return {
    forward,
    reverse,
    reverse_stats: reverseStats,
  };
}

/**
 * Uncached reader for `rate.get_category_relation_facets(p_category_slug)`.
 * Degrades cleanly to `[]` when Phase 1A has not been migrated yet.
 */
async function getCategoryRelationFacets(
  categorySlug: string
): Promise<CategoryRelationFacet[]> {
  const cleanSlug = sanitizeRelationCategorySlug(categorySlug);
  if (!cleanSlug) return [];

  const { data, error, status, hasError } = readDbResponse(
    await getUntypedRelationClient().rpc('get_category_relation_facets', {
      p_category_slug: cleanSlug,
    }),
    'category relation facets'
  );

  if (hasError) {
    if (isItemRelationsMissingSchemaError(error, status)) {
      return [];
    }
    if (isOptionalRelationPermissionDenied(error, status)) {
      log.warn('get_category_relation_facets RPC permission denied (42501)', {
        categorySlug: cleanSlug,
      });
      return [];
    }
    const { code, message } = readErrorDetails(error);
    log.error('get_category_relation_facets RPC failed', {
      categorySlug: cleanSlug,
      code,
      ...(status !== undefined ? { status } : {}),
      message,
    });
    throw new RateDataUnavailableError(
      'category relation facets',
      message !== undefined ? { message } : null
    );
  }

  const facets = normalizeCategoryRelationFacets(data);
  const scoredTargetIds: string[] = [];
  for (const facet of facets) {
    for (const target of facet.targets) {
      if (
        target.expert_rating !== null &&
        target.expert_rating > 0 &&
        !target.expert_score_origin
      ) {
        scoredTargetIds.push(target.item_id);
      }
    }
  }
  if (scoredTargetIds.length === 0) {
    return facets;
  }

  const { byItemId } = await resolveExpertScoreOriginsBatch({
    itemIds: scoredTargetIds,
  });
  if (byItemId.size === 0) {
    return facets;
  }

  return facets.map((facet) => ({
    ...facet,
    targets: facet.targets.map((target) => {
      if (target.expert_rating === null || target.expert_score_origin) {
        return target;
      }
      const origin = byItemId.get(target.item_id);
      return origin ? { ...target, expert_score_origin: origin } : target;
    }),
  }));
}

/**
 * Resolves `rate.items.id` values matching all active relation facet filters
 * (`AND` across distinct relation types, `OR` within a single relation type).
 * Accepts either target item UUIDs or target item slugs.
 * Degrades cleanly to `[]` when the relation schema has not been migrated yet.
 */
export async function getItemIdsByRelationFilters(
  filters: Partial<Record<RelationTypeCode, readonly string[]>>
): Promise<string[]> {
  if (!isPlainRecord(filters)) return [];

  const normalizedEntries: Array<{
    relationType: RelationTypeCode;
    uuids: string[];
    slugs: string[];
  }> = [];
  const allSlugs = new Set<string>();

  const filterEntries = readOwnEntries(filters);
  for (let i = 0; i < filterEntries.length; i += 1) {
    const [rawKey, rawValues] = filterEntries[i]!;
    if (!isRelationTypeCode(rawKey) || !safeIsArray(rawValues)) continue;
    const ownValues = readOwnArrayItems(rawValues);
    const uuids: string[] = [];
    const seenUuids = new Set<string>();
    const slugs: string[] = [];
    const seenSlugs = new Set<string>();
    for (let j = 0; j < ownValues.length; j += 1) {
      const rawVal = ownValues[j];
      const uuid = sanitizeRelationUuid(rawVal);
      if (uuid) {
        if (!seenUuids.has(uuid)) {
          seenUuids.add(uuid);
          appendItem(uuids, uuid);
        }
        continue;
      }
      const slug = sanitizeRelationSlug(rawVal);
      if (slug && !seenSlugs.has(slug)) {
        seenSlugs.add(slug);
        appendItem(slugs, slug);
        allSlugs.add(slug);
      }
    }
    if (uuids.length > 0 || slugs.length > 0) {
      appendItem(normalizedEntries, { relationType: rawKey, uuids, slugs });
    }
  }

  if (normalizedEntries.length === 0) return [];

  const db = getUntypedRelationClient();
  const slugToId = new Map<string, string>();
  if (allSlugs.size > 0) {
    const slugList = Array.from(allSlugs);
    for (let i = 0; i < slugList.length; i += RELATION_QUERY_CHUNK_SIZE) {
      const chunk = slugList.slice(i, i + RELATION_QUERY_CHUNK_SIZE);
      const { data, error, status, hasError } = readDbResponse(
        await db.from('items').select('id, slug').in('slug', chunk),
        'relation filter targets'
      );
      if (hasError) {
        if (isItemRelationsMissingSchemaError(error, status)) {
          return [];
        }
        const { code, message } = readErrorDetails(error);
        log.error('relation filter target item slug lookup failed', {
          code,
          ...(status !== undefined ? { status } : {}),
          message,
        });
        throw new RateDataUnavailableError(
          'relation filter targets',
          message !== undefined ? { message } : null
        );
      }
      const itemRows = readOwnArrayItems(data);
      for (let j = 0; j < itemRows.length; j += 1) {
        const row = itemRows[j];
        if (!isPlainRecord(row)) continue;
        const id = sanitizeRelationUuid(ownProp(row, 'id'));
        const slug = sanitizeRelationSlug(ownProp(row, 'slug'));
        if (id && slug) slugToId.set(slug, id);
      }
    }
  }

  let intersectedSourceIds: Set<string> | null = null;

  for (let eIdx = 0; eIdx < normalizedEntries.length; eIdx += 1) {
    const entry = normalizedEntries[eIdx]!;
    const targetIdSet = new Set<string>();
    for (let j = 0; j < entry.uuids.length; j += 1) {
      targetIdSet.add(entry.uuids[j]!);
    }
    for (let j = 0; j < entry.slugs.length; j += 1) {
      const resolvedId = slugToId.get(entry.slugs[j]!);
      if (resolvedId) targetIdSet.add(resolvedId);
    }
    const targetIds = Array.from(targetIdSet);
    if (targetIds.length === 0) {
      return [];
    }

    const matchedForType = new Set<string>();
    for (let i = 0; i < targetIds.length; i += RELATION_QUERY_CHUNK_SIZE) {
      const chunk = targetIds.slice(i, i + RELATION_QUERY_CHUNK_SIZE);
      for (let page = 0; page < RELATION_MAX_PAGES; page++) {
        const from = page * RELATION_PAGE_SIZE;
        const to = from + RELATION_PAGE_SIZE - 1;
        const { data, error, status, hasError } = readDbResponse(
          await db
            .from('item_relations')
            .select('source_item_id')
            .eq('status', 'published')
            .eq('relation_type', entry.relationType)
            .in('target_item_id', chunk)
            .order('source_item_id', { ascending: true })
            .range(from, to),
          'item_relations filter'
        );

        if (hasError) {
          if (isItemRelationsMissingSchemaError(error, status)) {
            return [];
          }
          if (isOptionalRelationPermissionDenied(error, status)) {
            log.warn('item_relations filter permission denied (42501)', {
              relationType: entry.relationType,
            });
            return [];
          }
          const { code, message } = readErrorDetails(error);
          log.error('item_relations filter query failed', {
            relationType: entry.relationType,
            code,
            ...(status !== undefined ? { status } : {}),
            message,
          });
          throw new RateDataUnavailableError(
            'item_relations filter',
            message !== undefined ? { message } : null
          );
        }

        const rows = readOwnArrayItems(data);
        for (let j = 0; j < rows.length; j += 1) {
          const row = rows[j];
          if (!isPlainRecord(row)) continue;
          const sid = sanitizeRelationUuid(ownProp(row, 'source_item_id'));
          if (sid) matchedForType.add(sid);
        }
        if (rows.length < RELATION_PAGE_SIZE) break;
      }
    }

    if (matchedForType.size === 0) {
      return [];
    }

    if (intersectedSourceIds === null) {
      intersectedSourceIds = matchedForType;
    } else {
      const next = new Set<string>();
      for (const sid of intersectedSourceIds) {
        if (matchedForType.has(sid)) next.add(sid);
      }
      intersectedSourceIds = next;
      if (intersectedSourceIds.size === 0) return [];
    }
  }

  return intersectedSourceIds ? Array.from(intersectedSourceIds).sort() : [];
}

function withSafeItemRelationsCache<TArgs extends unknown[], TResult>(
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

const _getCachedItemRelationsById = cache((cleanItemId: string) =>
  withSafeItemRelationsCache(
    getItemRelations,
    ['rate-item-relations', cleanItemId],
    [
      'rate:products',
      'rate:item-relations',
      `rate:item-relations:${cleanItemId}`,
    ]
  )(cleanItemId)
);

/**
 * Dual-layer cached (`React.cache` + `unstable_cache`, 1800s) reader for an
 * Item's forward relations, reverse relations, and aggregate reverse stats.
 */
export function getCachedItemRelations(
  itemId: string | null | undefined
): Promise<ItemRelationsPayload> {
  const cleanItemId = sanitizeRelationUuid(itemId);
  if (!cleanItemId) return Promise.resolve(EMPTY_ITEM_RELATIONS);
  return _getCachedItemRelationsById(cleanItemId);
}

const _getCachedCategoryRelationFacetsBySlug = cache((cleanSlug: string) =>
  withSafeItemRelationsCache(
    getCategoryRelationFacets,
    ['rate-category-relation-facets', cleanSlug],
    [
      'rate:categories',
      'rate:products',
      'rate:item-relations',
      `rate:category:${cleanSlug}`,
    ]
  )(cleanSlug)
);

/**
 * Dual-layer cached (`React.cache` + `unstable_cache`, 300s) reader for a
 * category's clickable related-item filter facets.
 */
export function getCachedCategoryRelationFacets(
  categorySlug: string | null | undefined
): Promise<CategoryRelationFacet[]> {
  const cleanSlug = sanitizeRelationCategorySlug(categorySlug);
  if (!cleanSlug) return Promise.resolve([]);
  return _getCachedCategoryRelationFacetsBySlug(cleanSlug);
}
