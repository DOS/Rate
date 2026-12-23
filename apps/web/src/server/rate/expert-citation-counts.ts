import 'server-only';
import { createHash } from 'node:crypto';
import { cache } from 'react';
import {
  countDistinctPublishedExpertCitations,
  EXPERT_CITATION_COUNT_SELECT,
  isExpertCitationsMissingSchemaError,
} from '@/lib/expert-citations';
import { getRateClient, RateDataUnavailableError } from '@/lib/rate-api';
import { createLogger } from '@/lib/logger';
import {
  isPlainOrDelegatedRecord,
  safeIsArray,
  setSafeOwnProperty,
} from '@/lib/client-guards';
import { RATE_CACHE_TAGS, withRateDataCache } from './cache-tags';

const log = createLogger('server.expert-citation-counts');

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BATCH_CHUNK_SIZE = 100;
const MAX_PAGES = 25;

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
 * Queries `rate.expert_citations` (`status = 'published'`) in batches and
 * counts distinct published reviews per `item_id` and `master_product_id`,
 * deduplicating by `(source_id, source_url)` so multi-variant Items never
 * double-count the same review (DOS/Rate#4649).
 *
 * Returns empty maps cleanly when Supabase env is unset or citation tables are
 * not yet migrated; throws `RateDataUnavailableError` on transient DB failures
 * so `withRateDataCache` never caches outages.
 */
export async function getPublishedExpertCitationCountsBatch(
  params: ExpertCitationCountsBatchParams
): Promise<ExpertCitationCountsBatchResult> {
  const empty: ExpertCitationCountsBatchResult = {
    byItemId: {},
    byMasterProductId: {},
  };
  if (!isPlainOrDelegatedRecord(params)) return empty;
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL && !process.env.SUPABASE_URL) {
    return empty;
  }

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

  const itemRowsByKey = new Map<string, unknown[]>();
  const masterRowsByKey = new Map<string, unknown[]>();

  const collectRows = (rows: unknown) => {
    if (!safeIsArray(rows)) return;
    for (let i = 0; i < rows.length; i += 1) {
      const raw = rows[i];
      if (!isPlainOrDelegatedRecord(raw)) continue;
      const itemId = sanitizeUuid(ownProp(raw, 'item_id'));
      const masterId = sanitizeUuid(ownProp(raw, 'master_product_id'));
      if (itemId) {
        let bucket = itemRowsByKey.get(itemId);
        if (!bucket) {
          bucket = [];
          itemRowsByKey.set(itemId, bucket);
        }
        bucket.push(raw);
      }
      if (masterId) {
        let bucket = masterRowsByKey.get(masterId);
        if (!bucket) {
          bucket = [];
          masterRowsByKey.set(masterId, bucket);
        }
        bucket.push(raw);
      }
    }
  };

  const client = getRateClient() as unknown as {
    from: (table: string) => {
      select: (cols: string) => {
        eq: (
          col: string,
          val: string
        ) => {
          in: (
            col: string,
            vals: readonly string[]
          ) => {
            order?: (
              col: string,
              opts: { ascending: boolean }
            ) => {
              range?: (
                from: number,
                to: number
              ) => PromiseLike<{
                data: unknown;
                error: { code?: string; message?: string } | null;
              }>;
              limit: (n: number) => PromiseLike<{
                data: unknown;
                error: { code?: string; message?: string } | null;
              }>;
            };
            limit: (n: number) => PromiseLike<{
              data: unknown;
              error: { code?: string; message?: string } | null;
            }>;
          };
        };
      };
    };
  };

  const queryColumnChunks = async (
    column: 'item_id' | 'master_product_id',
    ids: readonly string[]
  ) => {
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < ids.length; i += BATCH_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + BATCH_CHUNK_SIZE);
      const pageSize = Math.max(200, chunk.length * 8);
      tasks.push(
        (async () => {
          for (let page = 0; page < MAX_PAGES; page += 1) {
            const baseQuery = client
              .from('expert_citations')
              .select(EXPERT_CITATION_COUNT_SELECT)
              .eq('status', 'published')
              .in(column, chunk);
            const ordered =
              typeof baseQuery.order === 'function'
                ? baseQuery.order('id', { ascending: true })
                : null;
            const supportsRange =
              ordered !== null && typeof ordered.range === 'function';
            const offset = page * pageSize;
            const { data, error } = supportsRange
              ? await ordered!.range!(offset, offset + pageSize - 1)
              : await (ordered ?? baseQuery).limit(pageSize);

            if (error) {
              if (isExpertCitationsMissingSchemaError(error)) {
                return;
              }
              log.error('expert citation count batch lookup failed', {
                column,
                code: error.code,
                message: error.message,
              });
              throw new RateDataUnavailableError(
                'expert citation counts',
                error
              );
            }

            collectRows(data);
            if (
              !supportsRange ||
              !safeIsArray(data) ||
              data.length < pageSize
            ) {
              break;
            }
          }
        })()
      );
    }
    await Promise.all(tasks);
  };

  await Promise.all([
    uniqueItemIds.length > 0
      ? queryColumnChunks('item_id', uniqueItemIds)
      : Promise.resolve(),
    uniqueMasterIds.length > 0
      ? queryColumnChunks('master_product_id', uniqueMasterIds)
      : Promise.resolve(),
  ]);

  const byItemId: Record<string, number> = {};
  const byMasterProductId: Record<string, number> = {};

  for (const itemId of uniqueItemIds) {
    const pooled: unknown[] = [];
    const directItemRows = itemRowsByKey.get(itemId);
    if (directItemRows) pooled.push(...directItemRows);
    const groupMasters = normalizedGroups[itemId];
    if (groupMasters) {
      for (const masterId of groupMasters) {
        const masterRows = masterRowsByKey.get(masterId);
        if (masterRows) pooled.push(...masterRows);
      }
    }
    const count = countDistinctPublishedExpertCitations(pooled);
    if (count > 0) {
      setSafeOwnProperty(byItemId, itemId, count);
    }
  }

  for (const [masterId, rows] of masterRowsByKey.entries()) {
    const count = countDistinctPublishedExpertCitations(rows);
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
