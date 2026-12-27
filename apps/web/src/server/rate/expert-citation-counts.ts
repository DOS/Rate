import 'server-only';
import { createHash } from 'node:crypto';
import { cache } from 'react';
import { countDistinctPublishedExpertCitations } from '@/lib/expert-citations';
import {
  RateDataUnavailableError,
  resolveExpertScoreOriginsBatch,
} from '@/lib/rate-api';
import {
  ARRAY_INDEX_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  isPlainOrDelegatedRecord,
  isPlainRecord,
  safeIsArray,
  setOwnProperty,
  setSafeOwnProperty,
} from '@/lib/client-guards';
import { RATE_CACHE_TAGS, withRateDataCache } from './cache-tags';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

export const EXPERT_CITATION_COUNTS_LIMITS = Object.freeze({
  MAX_RAW_UUID_LENGTH: 64,
  MAX_ARRAY_SCAN: 2_000,
  MAX_GROUP_KEYS_SCAN: 2_000,
  MAX_ITEM_MASTER_GROUPS: 500,
  MAX_ITEM_IDS: 500,
  MAX_MASTER_PRODUCT_IDS: 500,
  MAX_TOTAL_UUIDS: 1_000,
  MAX_GROUP_MASTER_PAIRS: 4_000,
  MAX_BATCH_MAP_ENTRIES: 10_000,
  MAX_ROWS_PER_BUCKET: 2_000,
  MAX_POOLED_ROWS_PER_ITEM: 2_000,
  MAX_CANONICAL_PAYLOAD_JSON_BYTES: 262_144,
} as const);

const MAP_SIZE_GETTER = Object.getOwnPropertyDescriptor(
  Map.prototype,
  'size'
)?.get;
const MAP_ENTRIES = Map.prototype.entries;

type SafeOwnPropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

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

export interface ExpertScoreOriginsBatchLike {
  readonly rowsByItemId: ReadonlyMap<string, readonly unknown[]>;
  readonly rowsByMasterProductId: ReadonlyMap<string, readonly unknown[]>;
  readonly countByMasterProductId: ReadonlyMap<string, number>;
}

export interface ExpertCitationCountsBatchDeps {
  readonly resolveBatch?: (params: {
    readonly itemIds?: readonly (string | null | undefined)[];
    readonly masterProductIds?: readonly (string | null | undefined)[];
  }) => Promise<ExpertScoreOriginsBatchLike>;
  readonly countCitations?: (citations: unknown) => number;
}

export interface CanonicalExpertCitationCountsCachePayload {
  readonly cacheKey: string;
  readonly payloadJson: string;
  readonly canonicalPayload: ExpertCitationCountsBatchParams;
}

interface NormalizedBatchParams {
  readonly uniqueItemIds: readonly string[];
  readonly uniqueMasterIds: readonly string[];
  readonly normalizedGroups: Readonly<Record<string, readonly string[]>>;
  readonly normalizedGroupMap: ReadonlyMap<string, readonly string[]>;
}

interface ResolvedBatchDeps {
  readonly resolveBatch: NonNullable<
    ExpertCitationCountsBatchDeps['resolveBatch']
  >;
  readonly countCitations: NonNullable<
    ExpertCitationCountsBatchDeps['countCitations']
  >;
}

function safeHasOwnProto(value: object): boolean {
  try {
    return Object.hasOwn(value, '__proto__');
  } catch {
    return true;
  }
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  if (safeHasOwnProto(value)) return false;
  try {
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function isWriteOnlyDescriptor(descriptor: PropertyDescriptor): boolean {
  const hasOwnValue = Object.hasOwn(descriptor, 'value');
  const hasOwnGetter =
    Object.hasOwn(descriptor, 'get') && typeof descriptor.get === 'function';
  return !hasOwnValue && !hasOwnGetter;
}

function readSafeOwnProperty(
  target: Record<string, unknown>,
  key: string
): SafeOwnPropRead {
  if (typeof key !== 'string' || UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    if (isWriteOnlyDescriptor(desc)) {
      return { ok: false };
    }
    const value = Object.hasOwn(desc, 'value')
      ? desc.value
      : desc.get!.call(target);
    return { ok: true, present: true, value };
  } catch {
    return { ok: false };
  }
}

function readSafeOwnArrayEntry(
  arr: readonly unknown[],
  key: string
): SafeOwnPropRead {
  try {
    const desc = Object.getOwnPropertyDescriptor(arr, key);
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    if (isWriteOnlyDescriptor(desc)) {
      return { ok: false };
    }
    const value = Object.hasOwn(desc, 'value')
      ? desc.value
      : desc.get!.call(arr);
    return { ok: true, present: true, value };
  } catch {
    return { ok: false };
  }
}

function safeObjectKeys(target: object): string[] {
  try {
    return Object.keys(target);
  } catch {
    return [];
  }
}

function isSafePositiveInteger(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    !Object.is(value, -0) &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    !Object.is(value, -0) &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function sanitizeUuid(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  if (
    raw.length === 0 ||
    raw.length > EXPERT_CITATION_COUNTS_LIMITS.MAX_RAW_UUID_LENGTH
  ) {
    return '';
  }
  if (HAS_CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return '';
  }
  const cleaned = raw.trim().toLowerCase();
  if (cleaned.length !== 36 || cleaned === NIL_UUID || !UUID_RE.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function scanUniqueUuidsFromArray(raw: unknown): string[] {
  if (!safeIsArray(raw)) return [];
  let len: number;
  try {
    const rawLen = raw.length;
    if (!isSafeNonNegativeInteger(rawLen) || rawLen === 0) {
      return [];
    }
    len = rawLen;
  } catch {
    return [];
  }

  const keys = safeObjectKeys(raw);
  const scanLimit = Math.min(
    keys.length,
    EXPERT_CITATION_COUNTS_LIMITS.MAX_ARRAY_SCAN
  );
  const seen = new Set<string>();
  for (let i = 0; i < scanLimit; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    const entry = readSafeOwnArrayEntry(raw, key);
    if (!entry.ok || !entry.present) continue;
    const id = sanitizeUuid(entry.value);
    if (id) {
      seen.add(id);
      if (seen.size >= EXPERT_CITATION_COUNTS_LIMITS.MAX_TOTAL_UUIDS) {
        break;
      }
    }
  }
  return Array.from(seen).sort();
}

function normalizeItemMasterGroupsMap(
  rawGroups: unknown
): Map<string, Set<string>> {
  const groupedMasters = new Map<string, Set<string>>();
  if (!isPlainOrDelegatedRecord(rawGroups)) return groupedMasters;

  const rawKeys = safeObjectKeys(rawGroups);
  const keyLimit = Math.min(
    rawKeys.length,
    EXPERT_CITATION_COUNTS_LIMITS.MAX_GROUP_KEYS_SCAN
  );
  for (let i = 0; i < keyLimit; i += 1) {
    const rawKey = rawKeys[i]!;
    if (UNSAFE_OBJECT_KEYS.has(rawKey.toLowerCase())) continue;
    const cleanItemId = sanitizeUuid(rawKey);
    if (!cleanItemId) continue;

    const existingSet = groupedMasters.get(cleanItemId);
    if (
      !existingSet &&
      groupedMasters.size >=
        EXPERT_CITATION_COUNTS_LIMITS.MAX_ITEM_MASTER_GROUPS
    ) {
      continue;
    }

    const prop = readSafeOwnProperty(rawGroups, rawKey);
    if (!prop.ok || !prop.present) continue;
    const cleanMasters = scanUniqueUuidsFromArray(prop.value);
    if (cleanMasters.length === 0) continue;

    const targetSet = existingSet ?? new Set<string>();
    if (!existingSet) {
      groupedMasters.set(cleanItemId, targetSet);
    }
    for (let j = 0; j < cleanMasters.length; j += 1) {
      if (targetSet.size >= EXPERT_CITATION_COUNTS_LIMITS.MAX_TOTAL_UUIDS) {
        break;
      }
      targetSet.add(cleanMasters[j]!);
    }
  }

  return groupedMasters;
}

function normalizeBatchParams(params: unknown): NormalizedBatchParams {
  const empty: NormalizedBatchParams = {
    uniqueItemIds: [],
    uniqueMasterIds: [],
    normalizedGroups: {},
    normalizedGroupMap: new Map(),
  };
  if (!isPlainOrDelegatedRecord(params)) return empty;

  const rawGroupsProp = readSafeOwnProperty(params, 'itemMasterGroups');
  const rawItemIdsProp = readSafeOwnProperty(params, 'itemIds');
  const rawMasterIdsProp = readSafeOwnProperty(params, 'masterProductIds');

  const rawGroupMap =
    rawGroupsProp.ok && rawGroupsProp.present
      ? normalizeItemMasterGroupsMap(rawGroupsProp.value)
      : new Map<string, Set<string>>();
  const directItemIds =
    rawItemIdsProp.ok && rawItemIdsProp.present
      ? scanUniqueUuidsFromArray(rawItemIdsProp.value)
      : [];
  const directMasterIds =
    rawMasterIdsProp.ok && rawMasterIdsProp.present
      ? scanUniqueUuidsFromArray(rawMasterIdsProp.value)
      : [];

  const allItemIds = new Set<string>(directItemIds);
  const allMasterIds = new Set<string>(directMasterIds);
  for (const [itemId, masterSet] of rawGroupMap.entries()) {
    allItemIds.add(itemId);
    for (const masterId of masterSet.values()) {
      allMasterIds.add(masterId);
    }
  }

  const uniqueItemIds = Array.from(allItemIds)
    .sort()
    .slice(0, EXPERT_CITATION_COUNTS_LIMITS.MAX_ITEM_IDS);
  const uniqueMasterIds = Array.from(allMasterIds)
    .sort()
    .slice(0, EXPERT_CITATION_COUNTS_LIMITS.MAX_MASTER_PRODUCT_IDS);

  const allowedItemSet = new Set(uniqueItemIds);
  const allowedMasterSet = new Set(uniqueMasterIds);
  const normalizedGroups: Record<string, readonly string[]> = {};
  const normalizedGroupMap = new Map<string, readonly string[]>();

  const sortedGroupKeys = Array.from(rawGroupMap.keys()).sort();
  let totalGroupMasterPairs = 0;
  for (let i = 0; i < sortedGroupKeys.length; i += 1) {
    if (
      totalGroupMasterPairs >=
      EXPERT_CITATION_COUNTS_LIMITS.MAX_GROUP_MASTER_PAIRS
    ) {
      break;
    }
    const itemId = sortedGroupKeys[i]!;
    if (!allowedItemSet.has(itemId)) continue;
    const rawMasters = rawGroupMap.get(itemId);
    if (!rawMasters) continue;
    const candidateMasters: string[] = [];
    for (const masterId of rawMasters.values()) {
      if (allowedMasterSet.has(masterId)) {
        appendItem(candidateMasters, masterId);
      }
    }
    if (candidateMasters.length === 0) continue;
    candidateMasters.sort();
    const remainingPairs =
      EXPERT_CITATION_COUNTS_LIMITS.MAX_GROUP_MASTER_PAIRS -
      totalGroupMasterPairs;
    const boundedMasters = candidateMasters.slice(0, remainingPairs);
    if (boundedMasters.length === 0) break;
    totalGroupMasterPairs += boundedMasters.length;
    normalizedGroupMap.set(itemId, boundedMasters);
    setSafeOwnProperty(normalizedGroups, itemId, boundedMasters);
  }

  return {
    uniqueItemIds,
    uniqueMasterIds,
    normalizedGroups,
    normalizedGroupMap,
  };
}

function isNativeMap(value: unknown): value is Map<unknown, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (!(value instanceof Map)) return false;
    if (typeof MAP_SIZE_GETTER !== 'function') return false;
    const size = MAP_SIZE_GETTER.call(value);
    return isSafeNonNegativeInteger(size);
  } catch {
    return false;
  }
}

function validateRowBucket(rawBucket: unknown, label: string): unknown[] {
  if (!safeIsArray(rawBucket) || safeHasOwnProto(rawBucket)) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: `Malformed row bucket in ${label}`,
    });
  }
  let len: number;
  try {
    if (Object.getPrototypeOf(rawBucket) !== Array.prototype) {
      throw new RateDataUnavailableError('expert citation counts', {
        message: `Non-plain row bucket array in ${label}`,
      });
    }
    const rawLen = rawBucket.length;
    if (
      !isSafeNonNegativeInteger(rawLen) ||
      rawLen > EXPERT_CITATION_COUNTS_LIMITS.MAX_ROWS_PER_BUCKET
    ) {
      throw new RateDataUnavailableError('expert citation counts', {
        message: `Invalid row bucket length in ${label}`,
      });
    }
    len = rawLen;
  } catch (err) {
    if (err instanceof RateDataUnavailableError) throw err;
    throw new RateDataUnavailableError('expert citation counts', {
      message: `Unreadable row bucket in ${label}`,
    });
  }

  const out: unknown[] = [];
  for (let i = 0; i < len; i += 1) {
    const entry = readSafeOwnArrayEntry(rawBucket, String(i));
    if (!entry.ok || !entry.present) {
      throw new RateDataUnavailableError('expert citation counts', {
        message: `Corrupt or sparse row bucket entry in ${label}`,
      });
    }
    appendItem(out, entry.value);
  }
  return out;
}

function validateRowBucketsMap(
  rawMap: unknown,
  label: string
): Map<string, readonly unknown[]> {
  if (!isNativeMap(rawMap)) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: `Expected Map for ${label}`,
    });
  }
  const size = MAP_SIZE_GETTER!.call(rawMap) as number;
  if (size > EXPERT_CITATION_COUNTS_LIMITS.MAX_BATCH_MAP_ENTRIES) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: `Oversized Map for ${label}`,
    });
  }

  const validated = new Map<string, readonly unknown[]>();
  let seenCount = 0;
  try {
    for (const [rawKey, rawBucket] of MAP_ENTRIES.call(rawMap) as Iterable<
      [unknown, unknown]
    >) {
      seenCount += 1;
      if (seenCount > EXPERT_CITATION_COUNTS_LIMITS.MAX_BATCH_MAP_ENTRIES) {
        throw new RateDataUnavailableError('expert citation counts', {
          message: `Oversized Map iteration for ${label}`,
        });
      }
      const cleanKey = sanitizeUuid(rawKey);
      if (!cleanKey) {
        throw new RateDataUnavailableError('expert citation counts', {
          message: `Invalid UUID key in ${label}`,
        });
      }
      if (validated.has(cleanKey)) {
        throw new RateDataUnavailableError('expert citation counts', {
          message: `Duplicate normalized UUID key in ${label}`,
        });
      }
      validated.set(cleanKey, validateRowBucket(rawBucket, label));
    }
  } catch (err) {
    if (err instanceof RateDataUnavailableError) throw err;
    throw new RateDataUnavailableError('expert citation counts', {
      message: `Unreadable Map entries in ${label}`,
    });
  }
  return validated;
}

function validateCountMap(rawMap: unknown, label: string): Map<string, number> {
  if (!isNativeMap(rawMap)) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: `Expected Map for ${label}`,
    });
  }
  const size = MAP_SIZE_GETTER!.call(rawMap) as number;
  if (size > EXPERT_CITATION_COUNTS_LIMITS.MAX_BATCH_MAP_ENTRIES) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: `Oversized Map for ${label}`,
    });
  }

  const validated = new Map<string, number>();
  let seenCount = 0;
  try {
    for (const [rawKey, rawCount] of MAP_ENTRIES.call(rawMap) as Iterable<
      [unknown, unknown]
    >) {
      seenCount += 1;
      if (seenCount > EXPERT_CITATION_COUNTS_LIMITS.MAX_BATCH_MAP_ENTRIES) {
        throw new RateDataUnavailableError('expert citation counts', {
          message: `Oversized Map iteration for ${label}`,
        });
      }
      const cleanKey = sanitizeUuid(rawKey);
      if (!cleanKey) {
        throw new RateDataUnavailableError('expert citation counts', {
          message: `Invalid UUID key in ${label}`,
        });
      }
      if (validated.has(cleanKey)) {
        throw new RateDataUnavailableError('expert citation counts', {
          message: `Duplicate normalized UUID key in ${label}`,
        });
      }
      if (!isSafePositiveInteger(rawCount)) {
        throw new RateDataUnavailableError('expert citation counts', {
          message: `Invalid positive integer count in ${label}`,
        });
      }
      validated.set(cleanKey, rawCount);
    }
  } catch (err) {
    if (err instanceof RateDataUnavailableError) throw err;
    throw new RateDataUnavailableError('expert citation counts', {
      message: `Unreadable Map entries in ${label}`,
    });
  }
  return validated;
}

function validateResolvedBatch(batch: unknown): {
  readonly rowsByItemId: Map<string, readonly unknown[]>;
  readonly rowsByMasterProductId: Map<string, readonly unknown[]>;
  readonly countByMasterProductId: Map<string, number>;
} {
  if (!isPlainOrDelegatedRecord(batch) || safeHasOwnProto(batch)) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: 'Malformed expert citation origins batch response',
    });
  }

  const rowsByItemIdProp = readSafeOwnProperty(batch, 'rowsByItemId');
  const rowsByMasterProp = readSafeOwnProperty(batch, 'rowsByMasterProductId');
  const countByMasterProp = readSafeOwnProperty(
    batch,
    'countByMasterProductId'
  );

  if (
    !rowsByItemIdProp.ok ||
    !rowsByItemIdProp.present ||
    !rowsByMasterProp.ok ||
    !rowsByMasterProp.present ||
    !countByMasterProp.ok ||
    !countByMasterProp.present
  ) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: 'Missing required Map fields on expert citation origins batch',
    });
  }

  return {
    rowsByItemId: validateRowBucketsMap(rowsByItemIdProp.value, 'rowsByItemId'),
    rowsByMasterProductId: validateRowBucketsMap(
      rowsByMasterProp.value,
      'rowsByMasterProductId'
    ),
    countByMasterProductId: validateCountMap(
      countByMasterProp.value,
      'countByMasterProductId'
    ),
  };
}

function isUsableFunction(
  value: unknown
): value is (...args: never[]) => unknown {
  if (typeof value !== 'function') return false;
  try {
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function resolveBatchDeps(deps: unknown): ResolvedBatchDeps {
  if (deps === undefined) {
    return {
      resolveBatch: resolveExpertScoreOriginsBatch,
      countCitations: countDistinctPublishedExpertCitations,
    };
  }
  if (!isStrictPlainRecord(deps)) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: 'Invalid expert citation counts dependencies',
    });
  }

  const resolveBatchProp = readSafeOwnProperty(deps, 'resolveBatch');
  const countCitationsProp = readSafeOwnProperty(deps, 'countCitations');
  if (!resolveBatchProp.ok || !countCitationsProp.ok) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: 'Unreadable expert citation counts dependencies',
    });
  }

  let resolveBatchFn: ResolvedBatchDeps['resolveBatch'] =
    resolveExpertScoreOriginsBatch;
  if (resolveBatchProp.present && resolveBatchProp.value !== undefined) {
    if (!isUsableFunction(resolveBatchProp.value)) {
      throw new RateDataUnavailableError('expert citation counts', {
        message: 'resolveBatch dependency must be a function',
      });
    }
    resolveBatchFn =
      resolveBatchProp.value as ResolvedBatchDeps['resolveBatch'];
  }

  let countCitationsFn: ResolvedBatchDeps['countCitations'] =
    countDistinctPublishedExpertCitations;
  if (countCitationsProp.present && countCitationsProp.value !== undefined) {
    if (!isUsableFunction(countCitationsProp.value)) {
      throw new RateDataUnavailableError('expert citation counts', {
        message: 'countCitations dependency must be a function',
      });
    }
    countCitationsFn =
      countCitationsProp.value as ResolvedBatchDeps['countCitations'];
  }

  return {
    resolveBatch: resolveBatchFn,
    countCitations: countCitationsFn,
  };
}

/**
 * Delegates to `resolveExpertScoreOriginsBatch` (single source of truth for
 * `rate.expert_citations` `status = 'published'` batch reads) and returns
 * JSON-serializable distinct published expert review counts per `item_id` and
 * `master_product_id`, deduplicated by `(source_id, source_url)` across
 * sibling variants and excluding first-party automated benchmarks (DOS/Rate#4649).
 */
export async function getPublishedExpertCitationCountsBatch(
  params: ExpertCitationCountsBatchParams,
  deps?: ExpertCitationCountsBatchDeps
): Promise<ExpertCitationCountsBatchResult> {
  const { resolveBatch, countCitations } = resolveBatchDeps(deps);
  const empty: ExpertCitationCountsBatchResult = {
    byItemId: {},
    byMasterProductId: {},
  };

  const { uniqueItemIds, uniqueMasterIds, normalizedGroupMap } =
    normalizeBatchParams(params);

  if (uniqueItemIds.length === 0 && uniqueMasterIds.length === 0) {
    return empty;
  }

  const rawBatch: unknown = await resolveBatch({
    itemIds: uniqueItemIds,
    masterProductIds: uniqueMasterIds,
  });
  const batch = validateResolvedBatch(rawBatch);

  const byItemId: Record<string, number> = {};
  const byMasterProductId: Record<string, number> = {};

  for (let i = 0; i < uniqueItemIds.length; i += 1) {
    const itemId = uniqueItemIds[i]!;
    const pooled: unknown[] = [];
    const directItemRows = batch.rowsByItemId.get(itemId);
    if (directItemRows) {
      for (let j = 0; j < directItemRows.length; j += 1) {
        if (
          pooled.length >=
          EXPERT_CITATION_COUNTS_LIMITS.MAX_POOLED_ROWS_PER_ITEM
        ) {
          throw new RateDataUnavailableError('expert citation counts', {
            message: 'Pooled citation rows exceeded safety cap',
          });
        }
        appendItem(pooled, directItemRows[j]);
      }
    }
    const groupMasters = normalizedGroupMap.get(itemId);
    if (groupMasters) {
      for (let m = 0; m < groupMasters.length; m += 1) {
        const masterId = groupMasters[m]!;
        const masterRows = batch.rowsByMasterProductId.get(masterId);
        if (!masterRows) continue;
        for (let j = 0; j < masterRows.length; j += 1) {
          if (
            pooled.length >=
            EXPERT_CITATION_COUNTS_LIMITS.MAX_POOLED_ROWS_PER_ITEM
          ) {
            throw new RateDataUnavailableError('expert citation counts', {
              message: 'Pooled citation rows exceeded safety cap',
            });
          }
          appendItem(pooled, masterRows[j]);
        }
      }
    }

    const rawCount: unknown = countCitations(pooled);
    if (!isSafeNonNegativeInteger(rawCount)) {
      throw new RateDataUnavailableError('expert citation counts', {
        message: 'Invalid citation count returned for item',
      });
    }
    if (rawCount > 0) {
      setSafeOwnProperty(byItemId, itemId, rawCount);
    }
  }

  for (const [masterId, count] of batch.countByMasterProductId.entries()) {
    setSafeOwnProperty(byMasterProductId, masterId, count);
  }

  return { byItemId, byMasterProductId };
}

/**
 * Builds the canonical JSON payload and SHA-256 cache key for
 * `getCachedExpertCitationCountsBatch`, merging `itemMasterGroups` keys/values
 * into `itemIds`/`masterProductIds` so equivalent inputs never fragment cache
 * entries.
 */
export function buildCanonicalExpertCitationCountsCachePayload(
  params: ExpertCitationCountsBatchParams
): CanonicalExpertCitationCountsCachePayload | null {
  const {
    uniqueItemIds,
    uniqueMasterIds,
    normalizedGroups,
    normalizedGroupMap,
  } = normalizeBatchParams(params);
  if (uniqueItemIds.length === 0 && uniqueMasterIds.length === 0) {
    return null;
  }

  const canonicalPayload: {
    itemIds?: readonly string[];
    masterProductIds?: readonly string[];
    itemMasterGroups?: Readonly<Record<string, readonly string[]>>;
  } = {};
  if (uniqueItemIds.length > 0) {
    setOwnProperty(canonicalPayload, 'itemIds', uniqueItemIds);
  }
  if (uniqueMasterIds.length > 0) {
    setOwnProperty(canonicalPayload, 'masterProductIds', uniqueMasterIds);
  }
  if (normalizedGroupMap.size > 0) {
    setOwnProperty(canonicalPayload, 'itemMasterGroups', normalizedGroups);
  }

  const payloadJson = JSON.stringify(canonicalPayload);
  const cacheKey = createHash('sha256')
    .update(payloadJson)
    .digest('hex')
    .slice(0, 32);

  return { cacheKey, payloadJson, canonicalPayload };
}

/**
 * Parses serialized canonical batch payload JSON using a prototype-safe
 * reviver and plain-record validation.
 */
export function parseCachedExpertCitationCountsPayload(
  payloadJson: unknown
): ExpertCitationCountsBatchParams {
  if (
    typeof payloadJson !== 'string' ||
    payloadJson.length === 0 ||
    payloadJson.length >
      EXPERT_CITATION_COUNTS_LIMITS.MAX_CANONICAL_PAYLOAD_JSON_BYTES ||
    HAS_CONTROL_CHAR_RE.test(payloadJson) ||
    HAS_LONE_SURROGATE_RE.test(payloadJson)
  ) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: 'Malformed cached expert citation counts payload',
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson, (key, value: unknown) => {
      if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
        return undefined;
      }
      return value;
    });
  } catch {
    throw new RateDataUnavailableError('expert citation counts', {
      message: 'Invalid JSON in cached expert citation counts payload',
    });
  }

  if (!isPlainRecord(parsed) || safeHasOwnProto(parsed)) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: 'Cached expert citation counts payload must be a plain object',
    });
  }

  const itemIdsProp = readSafeOwnProperty(parsed, 'itemIds');
  const masterIdsProp = readSafeOwnProperty(parsed, 'masterProductIds');
  const groupsProp = readSafeOwnProperty(parsed, 'itemMasterGroups');
  if (!itemIdsProp.ok || !masterIdsProp.ok || !groupsProp.ok) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: 'Unreadable fields in cached expert citation counts payload',
    });
  }
  if (itemIdsProp.present && !safeIsArray(itemIdsProp.value)) {
    throw new RateDataUnavailableError('expert citation counts', {
      message: 'Invalid itemIds in cached expert citation counts payload',
    });
  }
  if (masterIdsProp.present && !safeIsArray(masterIdsProp.value)) {
    throw new RateDataUnavailableError('expert citation counts', {
      message:
        'Invalid masterProductIds in cached expert citation counts payload',
    });
  }
  if (
    groupsProp.present &&
    (!isPlainRecord(groupsProp.value) || safeHasOwnProto(groupsProp.value))
  ) {
    throw new RateDataUnavailableError('expert citation counts', {
      message:
        'Invalid itemMasterGroups in cached expert citation counts payload',
    });
  }
  if (groupsProp.present) {
    const groupsRecord = groupsProp.value as Record<string, unknown>;
    const groupKeys = safeObjectKeys(groupsRecord);
    if (groupKeys.length > EXPERT_CITATION_COUNTS_LIMITS.MAX_GROUP_KEYS_SCAN) {
      throw new RateDataUnavailableError('expert citation counts', {
        message:
          'Oversized itemMasterGroups in cached expert citation counts payload',
      });
    }
    for (let i = 0; i < groupKeys.length; i += 1) {
      const entry = readSafeOwnProperty(groupsRecord, groupKeys[i]!);
      if (!entry.ok || !entry.present || !safeIsArray(entry.value)) {
        throw new RateDataUnavailableError('expert citation counts', {
          message:
            'Invalid group entry in cached expert citation counts payload',
        });
      }
    }
  }

  const out: {
    itemIds?: readonly (string | null | undefined)[];
    masterProductIds?: readonly (string | null | undefined)[];
    itemMasterGroups?: Readonly<Record<string, readonly string[]>>;
  } = {};
  if (itemIdsProp.present) {
    setOwnProperty(out, 'itemIds', itemIdsProp.value);
  }
  if (masterIdsProp.present) {
    setOwnProperty(out, 'masterProductIds', masterIdsProp.value);
  }
  if (groupsProp.present) {
    setOwnProperty(out, 'itemMasterGroups', groupsProp.value);
  }
  return out;
}

const getCachedExpertCitationCountsBatchByKey = cache(
  (
    cacheKey: string,
    payloadJson: string
  ): Promise<ExpertCitationCountsBatchResult> => {
    const cachedFetch = withRateDataCache(
      async () => {
        const parsed = parseCachedExpertCitationCountsPayload(payloadJson);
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
  const canonical = buildCanonicalExpertCitationCountsCachePayload(params);
  if (!canonical) {
    return { byItemId: {}, byMasterProductId: {} };
  }
  return getCachedExpertCitationCountsBatchByKey(
    canonical.cacheKey,
    canonical.payloadJson
  );
}
