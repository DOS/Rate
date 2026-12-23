import 'server-only';
import { createHash } from 'node:crypto';
import { cache } from 'react';
import { countDistinctPublishedExpertCitations } from '@/lib/expert-citations';
import { resolveExpertScoreOriginsBatch } from '@/lib/rate-api';
import {
  isPlainOrDelegatedRecord,
  safeIsArray,
  setSafeOwnProperty,
} from '@/lib/client-guards';
import { RATE_CACHE_TAGS, withRateDataCache } from './cache-tags';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeUuid(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return UUID_RE.test(cleaned) && !/^0+$/.test(cleaned.replace(/-/g, ''))
    ? cleaned
    : '';
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

export interface ExpertCitationCountsBatchResult {
  readonly byItemId: Readonly<Record<string, number>>;
  readonly byMasterProductId: Readonly<Record<string, number>>;
}

export interface ExpertCitationCountsBatchParams {
  readonly itemIds?: readonly (string | null | undefined)[];
  readonly masterProductIds?: readonly (string | null | undefined)[];
  /**
   * Optional mapping of `item_id -> variant master_product_id[]` so citations
   * attached to any sibling variant are pooled and deduplicated by
   * `(source_id, source_url)` under the parent Item (DOS/Rate#4649).
   */
  readonly itemMasterGroups?: Readonly<Record<string, readonly string[]>>;
}

function normalizeUniqueUuids(values: unknown): string[] {
  if (!safeIsArray(values)) return [];
  const seen = new Set<string>();
  for (let i = 0; i < values.length; i += 1) {
    const id = sanitizeUuid(values[i]);
    if (id) seen.add(id);
  }
  return Array.from(seen).sort();
}

function normalizeItemMasterGroups(
  rawGroups: unknown
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!isPlainOrDelegatedRecord(rawGroups)) return out;
  const keys = Object.keys(rawGroups).sort();
  for (let i = 0; i < keys.length; i += 1) {
    const cleanItemId = sanitizeUuid(keys[i]);
    if (!cleanItemId) continue;
    const rawList = ownProp(rawGroups, keys[i]!);
    if (!safeIsArray(rawList)) continue;
    const cleanMasters = normalizeUniqueUuids(rawList);
    if (cleanMasters.length > 0) {
      setSafeOwnProperty(out, cleanItemId, cleanMasters);
    }
  }
  return out;
}

/**
 * Delegates to `resolveExpertScoreOriginsBatch` (single source of truth for
 * `rate.expert_citations` `status = 'published'` batch reads) and returns
 * JSON-serializable distinct published expert review counts per `item_id` and
 * `master_product_id`, deduplicated by `(source_id, source_url)` across
 * sibling variants and excluding first-party automated benchmarks (DOS/Rate#4649).
 */
export async function getPublishedExpertCitationCountsBatch(
  params: ExpertCitationCountsBatchParams
): Promise<ExpertCitationCountsBatchResult> {
  const empty: ExpertCitationCountsBatchResult = {
    byItemId: {},
    byMasterProductId: {},
  };
  if (!isPlainOrDelegatedRecord(params)) return empty;

  const normalizedGroups = normalizeItemMasterGroups(params.itemMasterGroups);
  const groupItemIds = Object.keys(normalizedGroups);
  const groupMasterIds: string[] = [];
  for (const itemId of groupItemIds) {
    groupMasterIds.push(...normalizedGroups[itemId]!);
  }

  const uniqueItemIds = normalizeUniqueUuids([
    ...(safeIsArray(params.itemIds) ? params.itemIds : []),
    ...groupItemIds,
  ]);
  const uniqueMasterIds = normalizeUniqueUuids([
    ...(safeIsArray(params.masterProductIds) ? params.masterProductIds : []),
    ...groupMasterIds,
  ]);

  if (uniqueItemIds.length === 0 && uniqueMasterIds.length === 0) {
    return empty;
  }

  const batch = await resolveExpertScoreOriginsBatch({
    itemIds: uniqueItemIds,
    masterProductIds: uniqueMasterIds,
  });

  const byItemId: Record<string, number> = {};
  const byMasterProductId: Record<string, number> = {};

  for (const itemId of uniqueItemIds) {
    const pooled: unknown[] = [];
    const directItemRows = batch.rowsByItemId.get(itemId);
    if (directItemRows) pooled.push(...directItemRows);
    const groupMasters = normalizedGroups[itemId];
    if (groupMasters) {
      for (const masterId of groupMasters) {
        const masterRows = batch.rowsByMasterProductId.get(masterId);
        if (masterRows) pooled.push(...masterRows);
      }
    }
    const count = countDistinctPublishedExpertCitations(pooled);
    if (count > 0) {
      setSafeOwnProperty(byItemId, itemId, count);
    }
  }

  for (const [masterId, count] of batch.countByMasterProductId.entries()) {
    if (count > 0) {
      setSafeOwnProperty(byMasterProductId, masterId, count);
    }
  }

  return { byItemId, byMasterProductId };
}

const getCachedExpertCitationCountsBatchByKey = cache(
  (
    cacheKey: string,
    payloadJson: string
  ): Promise<ExpertCitationCountsBatchResult> => {
    const cachedFetch = withRateDataCache(
      async () => {
        const parsed = JSON.parse(
          payloadJson
        ) as ExpertCitationCountsBatchParams;
        return getPublishedExpertCitationCountsBatch(parsed);
      },
      ['rate-expert-citation-counts-batch', cacheKey],
      {
        tags: [RATE_CACHE_TAGS.PRODUCTS],
        revalidate: 300,
      }
    );
    return cachedFetch();
  }
);

/**
 * Request-deduped, Next Data Cache-backed batch lookup for published expert
 * review citation counts (DOS/Rate#4649).
 */
export async function getCachedExpertCitationCountsBatch(
  params: ExpertCitationCountsBatchParams
): Promise<ExpertCitationCountsBatchResult> {
  if (!isPlainOrDelegatedRecord(params)) {
    return { byItemId: {}, byMasterProductId: {} };
  }
  const normalizedGroups = normalizeItemMasterGroups(params.itemMasterGroups);
  const uniqueItemIds = normalizeUniqueUuids(params.itemIds);
  const uniqueMasterIds = normalizeUniqueUuids(params.masterProductIds);
  if (
    uniqueItemIds.length === 0 &&
    uniqueMasterIds.length === 0 &&
    Object.keys(normalizedGroups).length === 0
  ) {
    return { byItemId: {}, byMasterProductId: {} };
  }

  const canonicalPayload: ExpertCitationCountsBatchParams = {
    ...(uniqueItemIds.length > 0 ? { itemIds: uniqueItemIds } : {}),
    ...(uniqueMasterIds.length > 0
      ? { masterProductIds: uniqueMasterIds }
      : {}),
    ...(Object.keys(normalizedGroups).length > 0
      ? { itemMasterGroups: normalizedGroups }
      : {}),
  };
  const payloadJson = JSON.stringify(canonicalPayload);
  const keyHash = createHash('sha256')
    .update(payloadJson)
    .digest('hex')
    .slice(0, 32);
  return getCachedExpertCitationCountsBatchByKey(keyHash, payloadJson);
}
