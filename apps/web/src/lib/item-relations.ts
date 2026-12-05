import { cache } from 'react';
import { unstable_cache } from 'next/cache';
import type { EntityType } from '@repo/shared-data';
import {
  RELATION_TYPES_CATALOG,
  getRelationTypeDefinition,
  isRelationTypeCode,
  parseRelationFilterParamName,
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
import { getRateClient, RateDataUnavailableError } from './rate-api';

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function readErrorDetails(error: unknown): {
  code: unknown;
  message: string | undefined;
} {
  if (!isPlainRecord(error)) {
    return { code: undefined, message: undefined };
  }
  const rawMessage = ownProp(error, 'message');
  return {
    code: ownProp(error, 'code'),
    message: typeof rawMessage === 'string' ? rawMessage : undefined,
  };
}

export function isItemRelationsMissingSchemaError(error: unknown): boolean {
  if (!isPlainRecord(error)) return false;
  const code = ownProp(error, 'code');
  return (
    typeof code === 'string' && ITEM_RELATIONS_MISSING_SCHEMA_CODES.has(code)
  );
}

export const EMPTY_ITEM_RELATIONS: ItemRelationsPayload = Object.freeze({
  forward: [],
  reverse: [],
  reverse_stats: [],
});

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SLUG_REGEX = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const SAFE_CATEGORY_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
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

export function sanitizeRelationUuid(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  if (!UUID_REGEX.test(cleaned)) return '';
  if (/^0+$/.test(cleaned.replace(/-/g, ''))) return '';
  return cleaned;
}

export function sanitizeRelationSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase()
    .slice(0, 120);
  if (
    !SAFE_SLUG_REGEX.test(cleaned) ||
    cleaned.includes('..') ||
    cleaned.endsWith('.')
  ) {
    return '';
  }
  return cleaned;
}

export function sanitizeRelationCategorySlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase()
    .slice(0, 64);
  return SAFE_CATEGORY_SLUG_REGEX.test(cleaned) ? cleaned : '';
}

export function sanitizeRelationSourceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_REGEX.test(trimmed)) return null;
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
  return raw
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function parseNullableNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseNonNegativeInt(raw: unknown, fallback = 0): number {
  const n = parseNullableNumber(raw);
  if (n === null || n < 0) return fallback;
  return Math.floor(n);
}

function parseOptionalRating(raw: unknown): number | null {
  const n = parseNullableNumber(raw);
  if (n === null || n <= 0 || n > 5) return null;
  return n;
}

function parseOptionalConfidence(raw: unknown): number | null {
  const n = parseNullableNumber(raw);
  if (n === null || n < 0 || n > 1) return null;
  return n;
}

function parseOptionalPrice(raw: unknown): number | null {
  const n = parseNullableNumber(raw);
  if (n === null || n <= 0) return null;
  return n;
}

function parseEntityType(raw: unknown): EntityType {
  if (typeof raw === 'string') {
    const cleaned = raw.trim().toLowerCase() as EntityType;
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
    expert_rating: parseOptionalRating(ownProp(raw, 'expert_rating')),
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
  const rawForwardField = ownProp(raw, 'forward');
  const rawReverseField = ownProp(raw, 'reverse');
  const rawStatsField = ownProp(raw, 'reverse_stats');
  const forwardRaw = Array.isArray(rawForwardField) ? rawForwardField : [];
  const reverseRaw = Array.isArray(rawReverseField) ? rawReverseField : [];
  const statsRaw = Array.isArray(rawStatsField) ? rawStatsField : [];

  const forward: ForwardItemRelation[] = [];
  const seenForward = new Set<string>();
  for (const entry of forwardRaw) {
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
    forward.push({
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
  for (const entry of reverseRaw) {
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
    reverse.push({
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
  for (const entry of statsRaw) {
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
    reverseStats.push({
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
      avg_expert_rating: parseOptionalRating(
        ownProp(entry, 'avg_expert_rating')
      ),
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
  if (!Array.isArray(raw)) return [];
  const out: CategoryRelationFacet[] = [];
  const seenTypes = new Set<string>();

  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    const relType = ownProp(entry, 'relation_type');
    if (!isRelationTypeCode(relType) || seenTypes.has(relType)) continue;
    const rawTargetsField = ownProp(entry, 'targets');
    const rawTargets = Array.isArray(rawTargetsField) ? rawTargetsField : [];
    const targets: CategoryRelationFacetTarget[] = [];
    const seenTargets = new Set<string>();
    for (const tRaw of rawTargets) {
      if (!isPlainRecord(tRaw)) continue;
      const itemId = sanitizeRelationUuid(ownProp(tRaw, 'item_id'));
      const slug = sanitizeRelationSlug(ownProp(tRaw, 'slug'));
      const name = cleanText(ownProp(tRaw, 'name'), 160);
      const count = parseNonNegativeInt(ownProp(tRaw, 'count'), 0);
      if (!itemId || !slug || !name || count <= 0 || seenTargets.has(itemId)) {
        continue;
      }
      seenTargets.add(itemId);
      targets.push({
        item_id: itemId,
        slug,
        name,
        category_slug:
          sanitizeRelationCategorySlug(ownProp(tRaw, 'category_slug')) || null,
        expert_rating: parseOptionalRating(ownProp(tRaw, 'expert_rating')),
        rating_score: parseOptionalRating(ownProp(tRaw, 'rating_score')),
        count,
      });
    }
    if (targets.length === 0) continue;
    seenTypes.add(relType);
    targets.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    const meta = RELATION_TYPES_CATALOG[relType];
    out.push({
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

/**
 * Extracts active `rel_<relation_type>` filter values (slugs or UUIDs) from
 * URL search params. Returns an empty object when no valid relation filter is active.
 */
export function parseActiveRelationFilters(
  rawSearch: Record<string, string | string[] | undefined>
): Partial<Record<RelationTypeCode, string[]>> {
  const result: Partial<Record<RelationTypeCode, string[]>> = {};
  if (!isPlainRecord(rawSearch)) return result;

  for (const [paramName, rawValue] of Object.entries(rawSearch)) {
    const relationType = parseRelationFilterParamName(paramName);
    if (!relationType) continue;
    const rawList = Array.isArray(rawValue)
      ? rawValue
      : typeof rawValue === 'string'
        ? [rawValue]
        : [];
    const values: string[] = [];
    const seen = new Set<string>();
    for (const chunk of rawList) {
      if (typeof chunk !== 'string') continue;
      for (const token of chunk.split(',')) {
        const cleaned =
          sanitizeRelationUuid(token) || sanitizeRelationSlug(token);
        if (!cleaned || seen.has(cleaned)) continue;
        seen.add(cleaned);
        values.push(cleaned);
        if (values.length >= 20) break;
      }
      if (values.length >= 20) break;
    }
    if (values.length > 0) {
      result[relationType] = values;
    }
  }
  return result;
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
    error: { message: string; code?: string } | null;
  }>['then'];
}

interface UntypedRelationClient {
  rpc: (
    fn: string,
    args: Record<string, unknown>
  ) => Promise<{
    data: unknown;
    error: { message: string; code?: string } | null;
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

  const { data, error } = await getUntypedRelationClient().rpc(
    'get_item_relations',
    { p_item_id: cleanItemId }
  );

  if (error) {
    if (isItemRelationsMissingSchemaError(error)) {
      return EMPTY_ITEM_RELATIONS;
    }
    const { code, message } = readErrorDetails(error);
    log.error('get_item_relations RPC failed', {
      itemId: cleanItemId,
      code,
      message,
    });
    throw new RateDataUnavailableError(
      'item relations',
      message !== undefined ? { message } : null
    );
  }

  return normalizeItemRelationsPayload(data);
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

  const { data, error } = await getUntypedRelationClient().rpc(
    'get_category_relation_facets',
    { p_category_slug: cleanSlug }
  );

  if (error) {
    if (isItemRelationsMissingSchemaError(error)) {
      return [];
    }
    const { code, message } = readErrorDetails(error);
    log.error('get_category_relation_facets RPC failed', {
      categorySlug: cleanSlug,
      code,
      message,
    });
    throw new RateDataUnavailableError(
      'category relation facets',
      message !== undefined ? { message } : null
    );
  }

  return normalizeCategoryRelationFacets(data);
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

  for (const [rawKey, rawValues] of Object.entries(filters)) {
    if (!isRelationTypeCode(rawKey) || !Array.isArray(rawValues)) continue;
    const uuids: string[] = [];
    const slugs: string[] = [];
    for (const rawVal of rawValues) {
      const uuid = sanitizeRelationUuid(rawVal);
      if (uuid) {
        if (!uuids.includes(uuid)) uuids.push(uuid);
        continue;
      }
      const slug = sanitizeRelationSlug(rawVal);
      if (slug && !slugs.includes(slug)) {
        slugs.push(slug);
        allSlugs.add(slug);
      }
    }
    if (uuids.length > 0 || slugs.length > 0) {
      normalizedEntries.push({ relationType: rawKey, uuids, slugs });
    }
  }

  if (normalizedEntries.length === 0) return [];

  const db = getUntypedRelationClient();
  const slugToId = new Map<string, string>();
  if (allSlugs.size > 0) {
    const slugList = Array.from(allSlugs);
    for (let i = 0; i < slugList.length; i += RELATION_QUERY_CHUNK_SIZE) {
      const chunk = slugList.slice(i, i + RELATION_QUERY_CHUNK_SIZE);
      const { data, error } = await db
        .from('items')
        .select('id, slug')
        .in('slug', chunk);
      if (error) {
        if (isItemRelationsMissingSchemaError(error)) {
          return [];
        }
        const { code, message } = readErrorDetails(error);
        log.error('relation filter target item slug lookup failed', {
          code,
          message,
        });
        throw new RateDataUnavailableError(
          'relation filter targets',
          message !== undefined ? { message } : null
        );
      }
      for (const row of Array.isArray(data) ? data : []) {
        if (!isPlainRecord(row)) continue;
        const id = sanitizeRelationUuid(ownProp(row, 'id'));
        const slug = sanitizeRelationSlug(ownProp(row, 'slug'));
        if (id && slug) slugToId.set(slug, id);
      }
    }
  }

  let intersectedSourceIds: Set<string> | null = null;

  for (const entry of normalizedEntries) {
    const targetIds = Array.from(
      new Set([
        ...entry.uuids,
        ...entry.slugs
          .map((slug) => slugToId.get(slug))
          .filter((id): id is string => Boolean(id)),
      ])
    );
    if (targetIds.length === 0) {
      return [];
    }

    const matchedForType = new Set<string>();
    for (let i = 0; i < targetIds.length; i += RELATION_QUERY_CHUNK_SIZE) {
      const chunk = targetIds.slice(i, i + RELATION_QUERY_CHUNK_SIZE);
      for (let page = 0; page < RELATION_MAX_PAGES; page++) {
        const from = page * RELATION_PAGE_SIZE;
        const to = from + RELATION_PAGE_SIZE - 1;
        const { data, error } = await db
          .from('item_relations')
          .select('source_item_id')
          .eq('status', 'published')
          .eq('relation_type', entry.relationType)
          .in('target_item_id', chunk)
          .order('source_item_id', { ascending: true })
          .range(from, to);

        if (error) {
          if (isItemRelationsMissingSchemaError(error)) {
            return [];
          }
          const { code, message } = readErrorDetails(error);
          log.error('item_relations filter query failed', {
            relationType: entry.relationType,
            code,
            message,
          });
          throw new RateDataUnavailableError(
            'item_relations filter',
            message !== undefined ? { message } : null
          );
        }

        const rows = Array.isArray(data) ? data : [];
        for (const row of rows) {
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
    revalidate: 300,
    tags: [...tags],
  });
  return async (...args: TArgs): Promise<TResult> => {
    try {
      return await cachedFn(...args);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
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
 * Dual-layer cached (`React.cache` + `unstable_cache`, 300s) reader for an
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
