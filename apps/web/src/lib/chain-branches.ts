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
import { getRateClient, RateDataUnavailableError } from './rate-api';
import { firstImageUrl } from './rate-domain-core';
import {
  CHAIN_BRANCH_SORT_OPTIONS,
  DEFAULT_CHAIN_BRANCH_PAGE_SIZE,
  sanitizeChainBranchSort,
} from './chain-branches-url';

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
    error: { message: string; code?: string } | null;
  }>;
  then: PromiseLike<{
    data: unknown[] | null;
    error: { message: string; code?: string } | null;
  }>['then'];
}

export interface ChainBranchesClient {
  rpc: (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{
    data: unknown;
    error: { message: string; code?: string } | null;
  }>;
  from: (table: string) => ChainBranchesQuery;
}

function resolveClient(deps?: {
  readonly client?: ChainBranchesClient;
}): ChainBranchesClient {
  return deps?.client ?? (getRateClient() as unknown as ChainBranchesClient);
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

function parseNormalizedFiveStarRating(raw: unknown): number | null {
  const n = parseNullableNumber(raw);
  if (n === null || n <= 0 || n > 100) return null;
  const scaled = n > 10 ? n / 20 : n > 5 ? n / 2 : n;
  return scaled > 0 && scaled <= 5 ? Number(scaled.toFixed(3)) : null;
}

function parseNormalizedExpertRating(raw: unknown): number | null {
  const n = parseNullableNumber(raw);
  if (n === null || n <= 0 || n > 100) return null;
  const scaled = n > 10 ? n / 10 : n;
  return scaled > 0 && scaled <= 10 ? Number(scaled.toFixed(2)) : null;
}

function parsePositiveNumber(raw: unknown): number | null {
  const n = parseNullableNumber(raw);
  if (n === null || n <= 0) return null;
  return n;
}

function clampBranchLimit(raw: unknown): number {
  const n = parseNonNegativeInt(raw, DEFAULT_CHAIN_BRANCHES_LIMIT);
  if (n <= 0) return DEFAULT_CHAIN_BRANCHES_LIMIT;
  return Math.min(MAX_CHAIN_BRANCHES_LIMIT, n);
}

function normalizeProvinceFacets(raw: unknown): LocationProvinceFacet[] {
  if (!Array.isArray(raw)) return [];
  const out: LocationProvinceFacet[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const r = entry as Record<string, unknown>;
    const code = sanitizePlaceAdminCode(r.code);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push({
      code,
      count: parseNonNegativeInt(r.count, 0),
    });
  }
  return out;
}

function normalizeDistrictFacets(raw: unknown): LocationDistrictFacet[] {
  if (!Array.isArray(raw)) return [];
  const out: LocationDistrictFacet[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const r = entry as Record<string, unknown>;
    const code = sanitizePlaceAdminCode(r.code);
    const provinceCode = sanitizePlaceAdminCode(r.province_code);
    if (!code || !provinceCode) continue;
    const key = `${provinceCode}:${code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      code,
      province_code: provinceCode,
      count: parseNonNegativeInt(r.count, 0),
    });
  }
  return out;
}

function normalizeBranchSummary(raw: unknown): ChainBranchSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const itemId = sanitizeRelationUuid(r.item_id);
  const slug = sanitizeRelationSlug(r.slug);
  const name = sanitizePlaceText(r.name, 200);
  if (!itemId || !slug || !name) return null;
  const rawThumb =
    typeof r.thumbnail_url === 'string' && r.thumbnail_url.trim()
      ? firstImageUrl([r.thumbnail_url.trim()])
      : null;
  return {
    item_id: itemId,
    slug,
    name,
    category_slug: sanitizeRelationCategorySlug(r.category_slug) || null,
    thumbnail_url: rawThumb,
    rating_score: parseNormalizedFiveStarRating(r.rating_score),
    user_rating_weighted: parseNormalizedFiveStarRating(r.user_rating_weighted),
    authentic_review_count: parseNonNegativeInt(r.authentic_review_count, 0),
    expert_rating: parseNormalizedExpertRating(r.expert_rating),
    expert_source_count: parseNonNegativeInt(r.expert_source_count, 0),
    address: sanitizePlaceText(r.address, 300),
    province_code: sanitizePlaceAdminCode(r.province_code),
    district_code: sanitizePlaceAdminCode(r.district_code),
    price_min: parsePositiveNumber(r.price_min),
    price_max: parsePositiveNumber(r.price_max),
    price_tier: sanitizePlacePriceTier(r.price_tier),
    price_unit: sanitizePlacePriceUnit(r.price_unit),
    opening_hours: sanitizePlaceText(r.opening_hours, 200),
    phone: sanitizePlaceText(r.phone, 40),
    star_rating: parseNormalizedFiveStarRating(r.star_rating),
  };
}

export function normalizeChainBranchesPayload(
  raw: unknown
): ChainBranchesPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return EMPTY_CHAIN_BRANCHES_PAYLOAD;
  }
  const obj = raw as Record<string, unknown>;
  const rawBranches = Array.isArray(obj.branches) ? obj.branches : [];
  const branches: ChainBranchSummary[] = [];
  const seenIds = new Set<string>();
  for (const entry of rawBranches) {
    const branch = normalizeBranchSummary(entry);
    if (!branch || seenIds.has(branch.item_id)) continue;
    seenIds.add(branch.item_id);
    branches.push(branch);
  }
  return {
    total: Math.max(branches.length, parseNonNegativeInt(obj.total, 0)),
    filtered_total: Math.max(
      branches.length,
      parseNonNegativeInt(obj.filtered_total, 0)
    ),
    limit: clampBranchLimit(obj.limit),
    offset: parseNonNegativeInt(obj.offset, 0),
    provinces: normalizeProvinceFacets(obj.provinces),
    districts: normalizeDistrictFacets(obj.districts),
    branches,
  };
}

export function normalizePlaceLocationFacetsPayload(
  raw: unknown
): PlaceLocationFacetsPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return EMPTY_PLACE_LOCATION_FACETS;
  }
  const obj = raw as Record<string, unknown>;
  return {
    provinces: normalizeProvinceFacets(obj.provinces),
    districts: normalizeDistrictFacets(obj.districts),
  };
}

export function normalizeChainSectorFacets(raw: unknown): ChainSectorFacet[] {
  if (!Array.isArray(raw)) return [];
  const out: ChainSectorFacet[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const r = entry as Record<string, unknown>;
    const sectorSlug = sanitizeRelationCategorySlug(r.sector_slug);
    if (!sectorSlug || seen.has(sectorSlug)) continue;
    const chainCount = parseNonNegativeInt(r.chain_count, 0);
    if (chainCount <= 0) continue;
    seen.add(sectorSlug);
    out.push({
      sector_slug: sectorSlug,
      sector_name: sanitizePlaceText(r.sector_name, 120) || sectorSlug,
      chain_count: chainCount,
      branch_count: parseNonNegativeInt(r.branch_count, 0),
    });
  }
  return out;
}

function normalizeUuidList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const id = sanitizeRelationUuid(value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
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
  for (const list of filters) {
    if (list === undefined) continue;
    const normalized = new Set(
      list.map((id) => sanitizeRelationUuid(id)).filter(Boolean)
    );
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

  const provinceCode = sanitizePlaceAdminCode(options?.provinceCode);
  const districtCode = provinceCode
    ? sanitizePlaceAdminCode(options?.districtCode)
    : null;
  const sort = sanitizeChainBranchSort(options?.sort);
  const limit = clampBranchLimit(options?.limit);
  const offset = parseNonNegativeInt(options?.offset, 0);

  const { data, error } = await resolveClient(deps).rpc('get_chain_branches', {
    p_chain_item_id: cleanItemId,
    ...(provinceCode ? { p_province_code: provinceCode } : {}),
    ...(districtCode ? { p_district_code: districtCode } : {}),
    p_sort: sort,
    p_limit: limit,
    p_offset: offset,
  });

  if (error) {
    if (isItemRelationsMissingSchemaError(error)) {
      return EMPTY_CHAIN_BRANCHES_PAYLOAD;
    }
    log.error('get_chain_branches RPC failed', {
      chainItemId: cleanItemId,
      code: error.code,
      message: error.message,
    });
    throw new RateDataUnavailableError('chain branches', error);
  }

  return normalizeChainBranchesPayload(data);
}

export async function getPlaceLocationFacets(
  categorySlug: string,
  provinceCode?: string | null,
  deps?: { readonly client?: ChainBranchesClient }
): Promise<PlaceLocationFacetsPayload> {
  const cleanCategory = sanitizeRelationCategorySlug(categorySlug);
  if (!cleanCategory) return EMPTY_PLACE_LOCATION_FACETS;
  const cleanProvince = sanitizePlaceAdminCode(provinceCode);

  const { data, error } = await resolveClient(deps).rpc(
    'get_place_location_facets',
    {
      p_category_slug: cleanCategory,
      ...(cleanProvince ? { p_province_code: cleanProvince } : {}),
    }
  );

  if (error) {
    if (isItemRelationsMissingSchemaError(error)) {
      return EMPTY_PLACE_LOCATION_FACETS;
    }
    log.error('get_place_location_facets RPC failed', {
      categorySlug: cleanCategory,
      code: error.code,
      message: error.message,
    });
    throw new RateDataUnavailableError('place location facets', error);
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
  const cleanProvince = sanitizePlaceAdminCode(provinceCode);
  if (!cleanCategory || !cleanProvince) return [];
  const cleanDistrict = sanitizePlaceAdminCode(districtCode);

  const { data, error } = await resolveClient(deps).rpc(
    'get_place_item_ids_by_location',
    {
      p_category_slug: cleanCategory,
      p_province_code: cleanProvince,
      ...(cleanDistrict ? { p_district_code: cleanDistrict } : {}),
    }
  );

  if (error) {
    if (isItemRelationsMissingSchemaError(error)) {
      return [];
    }
    log.error('get_place_item_ids_by_location RPC failed', {
      categorySlug: cleanCategory,
      provinceCode: cleanProvince,
      code: error.code,
      message: error.message,
    });
    throw new RateDataUnavailableError('place location filter', error);
  }

  return normalizeUuidList(data);
}

export async function getChainSectorFacets(deps?: {
  readonly client?: ChainBranchesClient;
}): Promise<ChainSectorFacet[]> {
  const { data, error } = await resolveClient(deps).rpc(
    'get_chain_sector_facets',
    {}
  );

  if (error) {
    if (isItemRelationsMissingSchemaError(error)) {
      return [];
    }
    log.error('get_chain_sector_facets RPC failed', {
      code: error.code,
      message: error.message,
    });
    throw new RateDataUnavailableError('chain sector facets', error);
  }

  return normalizeChainSectorFacets(data);
}

export async function getChainItemIdsBySector(
  sectorSlug: string,
  deps?: { readonly client?: ChainBranchesClient }
): Promise<string[]> {
  const cleanSector = sanitizeRelationCategorySlug(sectorSlug);
  if (!cleanSector) return [];

  const { data, error } = await resolveClient(deps).rpc(
    'get_chain_item_ids_by_sector',
    { p_sector_slug: cleanSector }
  );

  if (error) {
    if (isItemRelationsMissingSchemaError(error)) {
      return [];
    }
    log.error('get_chain_item_ids_by_sector RPC failed', {
      sectorSlug: cleanSector,
      code: error.code,
      message: error.message,
    });
    throw new RateDataUnavailableError('chain sector filter', error);
  }

  return normalizeUuidList(data);
}

export type ChainBranchParentCategorySlug = 'chains' | 'banks';

const CHAIN_BRANCH_PARENT_CATEGORY_SLUGS: readonly ChainBranchParentCategorySlug[] =
  ['chains', 'banks'];

export interface PublishedChainItemRecord {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly categorySlug?: ChainBranchParentCategorySlug;
}

async function resolveChainsCategoryId(
  db: ChainBranchesClient,
  context: string
): Promise<string | null> {
  const { data, error } = await db
    .from('categories')
    .select('id')
    .eq('slug', 'chains')
    .maybeSingle();

  if (error) {
    if (isItemRelationsMissingSchemaError(error)) {
      return null;
    }
    log.error('chains category lookup failed', {
      context,
      code: error.code,
      message: error.message,
    });
    throw new RateDataUnavailableError(context, error);
  }

  const row = data as Record<string, unknown> | null;
  return row ? sanitizeRelationUuid(row.id) : null;
}

async function resolveChainParentCategories(
  db: ChainBranchesClient,
  context: string
): Promise<Map<string, ChainBranchParentCategorySlug>> {
  const { data, error } = await db
    .from('categories')
    .select('id, slug')
    .in('slug', CHAIN_BRANCH_PARENT_CATEGORY_SLUGS);

  if (error) {
    if (isItemRelationsMissingSchemaError(error)) {
      return new Map();
    }
    log.error('chains/banks category lookup failed', {
      context,
      code: error.code,
      message: error.message,
    });
    throw new RateDataUnavailableError(context, error);
  }

  const byId = new Map<string, ChainBranchParentCategorySlug>();
  for (const row of Array.isArray(data) ? data : []) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    const id = sanitizeRelationUuid(rec.id);
    const slug =
      typeof rec.slug === 'string' ? rec.slug.trim().toLowerCase() : '';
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
  const [itemRes, categorySlugById] = await Promise.all([
    db
      .from('items')
      .select('id, slug, name, category_id')
      .eq('slug', cleanSlug)
      .eq('status', 'published')
      .maybeSingle(),
    resolveChainParentCategories(db, 'chains/banks category lookup'),
  ]);

  if (itemRes.error) {
    if (isItemRelationsMissingSchemaError(itemRes.error)) {
      return null;
    }
    log.error('chain item lookup failed', {
      slug: cleanSlug,
      code: itemRes.error.code,
      message: itemRes.error.message,
    });
    throw new RateDataUnavailableError('chain item lookup', itemRes.error);
  }

  const itemRow = itemRes.data as Record<string, unknown> | null;
  if (!itemRow || categorySlugById.size === 0) return null;

  const itemId = sanitizeRelationUuid(itemRow.id);
  const resolvedSlug = sanitizeRelationSlug(itemRow.slug);
  const itemCategoryId = sanitizeRelationUuid(itemRow.category_id);
  const name = sanitizePlaceText(itemRow.name, 200);
  const categorySlug = itemCategoryId
    ? categorySlugById.get(itemCategoryId)
    : undefined;

  if (!itemId || !resolvedSlug || !itemCategoryId || !categorySlug) {
    return null;
  }

  return {
    id: itemId,
    slug: resolvedSlug,
    name: name || resolvedSlug,
    categorySlug,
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
  const cleanSlugs = Array.from(
    new Set(
      chainSlugs.map((slug) => sanitizeRelationSlug(slug)).filter(Boolean)
    )
  ).slice(0, 250);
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
    const { data, error } = await db
      .from('items')
      .select('id, slug')
      .eq('status', 'published')
      .eq('category_id', chainsCategoryId)
      .in('slug', chunk);

    if (error) {
      if (isItemRelationsMissingSchemaError(error)) {
        return emptyNullProtoRecord();
      }
      log.error('chain branch count items lookup failed', {
        code: error.code,
        message: error.message,
      });
      throw new RateDataUnavailableError('chain branch counts', error);
    }

    for (const row of Array.isArray(data) ? data : []) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const id = sanitizeRelationUuid(r.id);
      const slug = sanitizeRelationSlug(r.slug);
      if (id && slug) {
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
    for (let page = 0; page < BRANCH_REL_MAX_PAGES; page++) {
      const from = page * BRANCH_REL_PAGE_SIZE;
      const to = from + BRANCH_REL_PAGE_SIZE - 1;
      const { data, error } = await db
        .from('item_relations')
        .select('target_item_id, source_item_id')
        .eq('relation_type', 'part_of_chain')
        .eq('status', 'published')
        .in('target_item_id', chunk)
        .order('target_item_id', { ascending: true })
        .order('source_item_id', { ascending: true })
        .range(from, to);

      if (error) {
        if (isItemRelationsMissingSchemaError(error)) {
          return emptyNullProtoRecord();
        }
        log.error('chain branch count relations lookup failed', {
          code: error.code,
          message: error.message,
        });
        throw new RateDataUnavailableError('chain branch counts', error);
      }

      const rows = Array.isArray(data) ? data : [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const r = row as Record<string, unknown>;
        const targetId = sanitizeRelationUuid(r.target_item_id);
        const sourceId = sanitizeRelationUuid(r.source_item_id);
        if (!targetId || !sourceId || !itemIdToSlug.has(targetId)) continue;
        let set = branchesByTarget.get(targetId);
        if (!set) {
          set = new Set<string>();
          branchesByTarget.set(targetId, set);
        }
        set.add(sourceId);
        allSourceIds.add(sourceId);
      }

      if (rows.length < BRANCH_REL_PAGE_SIZE) break;
    }
  }

  if (allSourceIds.size === 0) return emptyNullProtoRecord();

  const publishedSourceIds = new Set<string>();
  const candidateSources = Array.from(allSourceIds);
  for (let i = 0; i < candidateSources.length; i += BRANCH_SOURCE_CHUNK_SIZE) {
    const sourceChunk = candidateSources.slice(i, i + BRANCH_SOURCE_CHUNK_SIZE);
    const { data, error } = await db
      .from('items')
      .select('id')
      .eq('status', 'published')
      .in('id', sourceChunk);

    if (error) {
      if (isItemRelationsMissingSchemaError(error)) {
        return emptyNullProtoRecord();
      }
      log.error('chain branch source status verification failed', {
        code: error.code,
        message: error.message,
      });
      throw new RateDataUnavailableError('chain branch counts', error);
    }

    for (const row of Array.isArray(data) ? data : []) {
      if (!row || typeof row !== 'object') continue;
      const sourceId = sanitizeRelationUuid(
        (row as Record<string, unknown>).id
      );
      if (sourceId) {
        publishedSourceIds.add(sourceId);
      }
    }
  }

  const counts = emptyNullProtoRecord();
  for (const [targetId, slug] of itemIdToSlug.entries()) {
    const candidates = branchesByTarget.get(targetId);
    if (!candidates) continue;
    let count = 0;
    for (const sourceId of candidates) {
      if (publishedSourceIds.has(sourceId)) {
        count += 1;
      }
    }
    if (count > 0) {
      counts[slug] = count;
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
  const province = sanitizePlaceAdminCode(options?.provinceCode) ?? '';
  const district = province
    ? (sanitizePlaceAdminCode(options?.districtCode) ?? '')
    : '';
  const sort = sanitizeChainBranchSort(options?.sort);
  const limit = clampBranchLimit(options?.limit);
  const offset = parseNonNegativeInt(options?.offset, 0);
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
  const provinceKey = sanitizePlaceAdminCode(provinceCode) ?? '';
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
  const cleanSorted = Array.from(
    new Set(
      chainSlugs.map((slug) => sanitizeRelationSlug(slug)).filter(Boolean)
    )
  )
    .sort()
    .slice(0, 250);
  if (cleanSorted.length === 0) return Promise.resolve({});
  return _getCachedChainBranchCountsBatch(cleanSorted.join(','));
}
