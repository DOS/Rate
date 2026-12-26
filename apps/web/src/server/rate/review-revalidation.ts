import 'server-only';
import { revalidateTag } from 'next/cache';
import {
  isItemRelationsMissingSchemaError,
  sanitizeRelationUuid,
} from '@/lib/item-relations';
import { BoundedSlidingWindowRateLimiter } from './api-handler';
import { masterReviewsCacheTag, productCacheTag } from './cache-tags';
import type { AuthenticatedRateRequest } from './request-auth';
import {
  isPlainRecord,
  safeIsArray,
  sanitizeLoneSurrogates,
} from '@/lib/client-guards';

export type RevalidateTagFn = (tag: string, profile: 'max') => void;

export interface ReviewRevalidationDeps {
  readonly client?: AuthenticatedRateRequest['rateClient'] | null;
  readonly supabase?: AuthenticatedRateRequest['rateClient'] | null;
  readonly itemId?: string | null;
}

export interface RevalidateSubmittedReviewOptions extends ReviewRevalidationDeps {
  readonly revalidate?: RevalidateTagFn;
}

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);
const UNSAFE_OBJECT_KEYS_LOWER = new Set(
  [...UNSAFE_OBJECT_KEYS].map((key) => key.toLowerCase())
);
const MAX_SIBLING_MASTERS = 200;
const MAX_CACHE_TAGS = 250;
const MAX_PROTO_CHAIN_HOPS = 16;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

function isUnsafeObjectKey(key: string): boolean {
  return (
    UNSAFE_OBJECT_KEYS.has(key) ||
    UNSAFE_OBJECT_KEYS_LOWER.has(key.toLowerCase())
  );
}

function safeIsInstanceOf<T>(
  value: unknown,
  ctor: abstract new (...args: never[]) => T
): value is T {
  try {
    return value instanceof ctor;
  } catch {
    return false;
  }
}

function safeHasOwn(target: object, key: PropertyKey): boolean {
  try {
    return Object.prototype.hasOwnProperty.call(target, key);
  } catch {
    return false;
  }
}

function safeObjectKeys(target: object): string[] {
  try {
    return Object.keys(target);
  } catch {
    return [];
  }
}

type StrictOwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function readOwnPropStrict(obj: object, key: string): StrictOwnPropRead {
  if (isUnsafeObjectKey(key)) {
    return { ok: false };
  }
  try {
    const present = Object.prototype.hasOwnProperty.call(obj, key);
    return {
      ok: true,
      present,
      value: present ? (obj as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function safeIsAccessiblePlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function parsePostgrestHttpStatus(raw: unknown): {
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

function isOutageStatus(status: number | null): boolean {
  if (status === null) return false;
  return status === 0 || status === 429 || (status >= 500 && status < 600);
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  if (isUnsafeObjectKey(key)) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(record, key)
      ? record[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function truncateUtf16Safe(str: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

function denseArrayElements(value: unknown, maxItems?: number): unknown[] {
  if (!safeIsArray(value)) return [];
  const cap =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 0
      ? Math.trunc(maxItems)
      : MAX_CACHE_TAGS;
  if (cap <= 0) return [];
  const keys = safeObjectKeys(value);
  const out: unknown[] = [];
  for (let i = 0; i < keys.length && out.length < cap; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx > 0xffff_fffe) continue;
    try {
      out.push(value[idx]);
    } catch {
      // Skip throwing element getters or revoked proxies.
    }
  }
  return out;
}

type AnyFn = (...args: never[]) => unknown;

function resolveObjectMethod<T extends AnyFn>(
  value: unknown,
  methodName: string
): T | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    safeIsArray(value) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    if (safeHasOwn(value, methodName)) {
      const candidate = (value as Record<string, unknown>)[methodName];
      return typeof candidate === 'function'
        ? (candidate.bind(value) as T)
        : null;
    }
    let cur: object | null = Object.getPrototypeOf(value);
    let hops = 0;
    while (cur && cur !== Object.prototype && hops < MAX_PROTO_CHAIN_HOPS) {
      hops += 1;
      const hasClassConstructor =
        safeHasOwn(cur, 'constructor') &&
        typeof (cur as Record<string, unknown>).constructor === 'function' &&
        (cur as Record<string, unknown>).constructor !== Object;
      if (hasClassConstructor && safeHasOwn(cur, methodName)) {
        const candidate = (cur as Record<string, unknown>)[methodName];
        return typeof candidate === 'function'
          ? (candidate.bind(value) as T)
          : null;
      }
      cur = Object.getPrototypeOf(cur);
    }
  } catch {
    return null;
  }
  return null;
}

type TableFromFn = (table: string) => unknown;
type RpcCallFn = (fn: string, args?: Record<string, unknown>) => unknown;

interface ResolvedRateClient {
  from: TableFromFn;
  rpc: RpcCallFn | null;
}

function extractClientMethods(candidate: unknown): ResolvedRateClient | null {
  const from = resolveObjectMethod<TableFromFn>(candidate, 'from');
  if (!from) return null;
  const rpc = resolveObjectMethod<RpcCallFn>(candidate, 'rpc');
  return { from, rpc };
}

function resolveRateClient(
  rateClient: unknown,
  deps?: unknown
): ResolvedRateClient | null {
  if (rateClient !== null && rateClient !== undefined) {
    const direct = extractClientMethods(rateClient);
    if (direct) return direct;
    if (isPlainRecord(rateClient)) {
      const hasClientProp = safeHasOwn(rateClient, 'client');
      const nested = hasClientProp
        ? ownProp(rateClient, 'client')
        : ownProp(rateClient, 'supabase');
      if (nested !== undefined) {
        return extractClientMethods(nested);
      }
    }
    return null;
  }
  if (isPlainRecord(deps)) {
    const hasClientProp = safeHasOwn(deps, 'client');
    const injected = hasClientProp
      ? ownProp(deps, 'client')
      : ownProp(deps, 'supabase');
    return extractClientMethods(injected);
  }
  return null;
}

function readDbResponse(raw: unknown): {
  data: unknown;
  error: unknown;
  hasError: boolean;
} {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return { data: null, error: null, hasError: true };
  }
  const dataProp = readOwnPropStrict(raw, 'data');
  const errorProp = readOwnPropStrict(raw, 'error');
  const statusProp = readOwnPropStrict(raw, 'status');
  if (!dataProp.ok || !errorProp.ok || !statusProp.ok) {
    return { data: null, error: null, hasError: true };
  }
  if (!errorProp.present) {
    return { data: null, error: null, hasError: true };
  }
  const parsedStatus = parsePostgrestHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return { data: null, error: null, hasError: true };
  }
  const status = parsedStatus.status;
  const rawError = errorProp.value;
  const hasError = rawError !== null && rawError !== undefined;

  if (isOutageStatus(status)) {
    return { data: null, error: null, hasError: true };
  }
  if (status !== null && (status < 200 || (status >= 300 && status < 400))) {
    return { data: null, error: null, hasError: true };
  }

  if (hasError) {
    if (!safeIsAccessiblePlainRecord(rawError)) {
      return { data: null, error: null, hasError: true };
    }
    if (status !== null && status >= 200 && status < 300) {
      return { data: null, error: null, hasError: true };
    }
    const errStatusProp = readOwnPropStrict(rawError, 'status');
    if (!errStatusProp.ok) {
      return { data: null, error: null, hasError: true };
    }
    if (
      status === null &&
      errStatusProp.present &&
      errStatusProp.value !== undefined
    ) {
      const parsedErrStatus = parsePostgrestHttpStatus(errStatusProp.value);
      if (
        !parsedErrStatus.ok ||
        isOutageStatus(parsedErrStatus.status) ||
        (parsedErrStatus.status !== null && parsedErrStatus.status < 400)
      ) {
        return { data: null, error: null, hasError: true };
      }
    }
    return { data: null, error: rawError, hasError: true };
  }

  if (rawError === undefined || !dataProp.present) {
    return { data: null, error: null, hasError: true };
  }
  if (
    status !== null &&
    (status < 200 || status >= 300 || status === 204 || status === 205)
  ) {
    return { data: null, error: null, hasError: true };
  }
  if (dataProp.value === undefined) {
    return { data: null, error: null, hasError: true };
  }
  return {
    data: dataProp.value,
    error: null,
    hasError: false,
  };
}

function readErrorDetails(error: unknown): {
  code: string | undefined;
  message: string | undefined;
} {
  if (!safeIsAccessiblePlainRecord(error)) {
    return { code: undefined, message: undefined };
  }
  const codeProp = readOwnPropStrict(error, 'code');
  const messageProp = readOwnPropStrict(error, 'message');
  if (!codeProp.ok || !messageProp.ok) {
    return { code: undefined, message: undefined };
  }
  const rawCode = codeProp.value;
  const rawMessage = messageProp.value;
  const cleanCode = typeof rawCode === 'string' ? rawCode.trim() : '';
  return {
    code: cleanCode && !isUnsafeObjectKey(cleanCode) ? cleanCode : undefined,
    message: typeof rawMessage === 'string' ? rawMessage : undefined,
  };
}

function isMissingSchemaError(error: unknown): boolean {
  const details = readErrorDetails(error);
  if (!details.code) return false;
  return isItemRelationsMissingSchemaError({ code: details.code });
}

function buildEqQuery(
  client: ResolvedRateClient,
  table: string,
  selectCols: string,
  eqCol: string,
  eqVal: string
): unknown {
  const tableQuery = client.from(table);
  const selectFn = resolveObjectMethod<(cols: string) => unknown>(
    tableQuery,
    'select'
  );
  if (!selectFn) return null;
  const selectQuery = selectFn(selectCols);
  const eqFn = resolveObjectMethod<(col: string, val: string) => unknown>(
    selectQuery,
    'eq'
  );
  if (!eqFn) return null;
  return eqFn(eqCol, eqVal);
}

async function resolveQueryResult(query: unknown): Promise<unknown> {
  if (safeIsInstanceOf(query, Promise)) return query;
  const thenFn = resolveObjectMethod<
    (
      onfulfilled: (value: unknown) => unknown,
      onrejected: (reason: unknown) => unknown
    ) => unknown
  >(query, 'then');
  if (thenFn) {
    return new Promise((resolve, reject) => {
      thenFn(resolve, reject);
    });
  }
  return isPlainRecord(query) ? query : null;
}

async function queryMaybeSingle(
  client: ResolvedRateClient,
  table: string,
  selectCols: string,
  eqCol: string,
  eqVal: string
): Promise<{ data: unknown; error: unknown; hasError: boolean } | null> {
  const eqQuery = buildEqQuery(client, table, selectCols, eqCol, eqVal);
  const maybeSingleFn = resolveObjectMethod<() => unknown>(
    eqQuery,
    'maybeSingle'
  );
  if (!maybeSingleFn) return null;
  const rawResp = await resolveQueryResult(maybeSingleFn());
  return readDbResponse(rawResp);
}

async function queryList(
  client: ResolvedRateClient,
  table: string,
  selectCols: string,
  eqCol: string,
  eqVal: string
): Promise<{ data: unknown; error: unknown; hasError: boolean } | null> {
  const eqQuery = buildEqQuery(client, table, selectCols, eqCol, eqVal);
  if (!eqQuery) return null;
  const limitFn = resolveObjectMethod<(count: number) => unknown>(
    eqQuery,
    'limit'
  );
  const targetQuery = limitFn ? limitFn(MAX_SIBLING_MASTERS) : eqQuery;
  if (!targetQuery) return null;
  const rawResp = await resolveQueryResult(targetQuery);
  return readDbResponse(rawResp);
}

function isSafeCacheTag(tag: unknown): tag is string {
  if (typeof tag !== 'string') return false;
  const clean = tag.trim();
  if (
    !clean ||
    clean.length > 200 ||
    hasLoneSurrogate(clean) ||
    /[\s\p{Cc}]/u.test(clean)
  ) {
    return false;
  }
  if (!clean.startsWith('rate:')) return false;
  const segments = clean.split(':');
  if (
    segments.length < 3 ||
    segments.some((seg) => !seg || isUnsafeObjectKey(seg))
  ) {
    return false;
  }
  return true;
}

function sanitizeTagList(rawTags: unknown): string[] {
  const out = new Set<string>();
  for (const tag of denseArrayElements(rawTags, MAX_CACHE_TAGS)) {
    if (isSafeCacheTag(tag)) {
      out.add(tag.trim());
    }
  }
  return [...out];
}

function addMasterReviewsTag(tags: Set<string>, rawMasterId: unknown): string {
  const cleanMasterId = sanitizeRelationUuid(rawMasterId);
  if (!cleanMasterId || isUnsafeObjectKey(cleanMasterId)) return '';
  const tag = masterReviewsCacheTag(cleanMasterId);
  if (isSafeCacheTag(tag)) {
    tags.add(tag);
  }
  return cleanMasterId;
}

function addProductTag(tags: Set<string>, rawSlug: unknown): void {
  if (typeof rawSlug !== 'string') return;
  const clean = sanitizeLoneSurrogates(rawSlug.replace(/\p{Cc}+/gu, '')).trim();
  if (!clean) return;
  if (
    isUnsafeObjectKey(clean) ||
    clean.split(':').some((seg) => isUnsafeObjectKey(seg))
  ) {
    return;
  }
  const tag = productCacheTag(clean);
  if (isSafeCacheTag(tag)) {
    tags.add(tag);
  }
}

function normalizeRateLimitUserId(userId: unknown): string {
  if (typeof userId !== 'string') return '';
  const cleaned = truncateUtf16Safe(
    sanitizeLoneSurrogates(userId.replace(/\p{Cc}+/gu, '')).trim(),
    128
  );
  if (!cleaned || isUnsafeObjectKey(cleaned)) return '';
  return cleaned;
}

// Cache flushes per reviewer (DOS/Rate#1962): an accepted review revalidates
// its product's review caches and page, at most this often per account on one
// instance (the same limit as a vote, DOS/Rate#1306). Reviews past it still
// count; the caches catch up at their own revalidate interval.
const reviewSubmissionRevalidationLimiter = new BoundedSlidingWindowRateLimiter(
  {
    windowMs: 60_000,
    maxRequests: 6,
    maxBuckets: 5_000,
  }
);

/**
 * The cache tags of one product (variant master) and/or its parent Item a new,
 * edited, or deleted review changes: its reviews and review summary, and its
 * page(s). Supports item-direct community reviews (`product_id IS NULL,
 * item_id = item.id`) where only `itemId` may be returned by the RPC (#2082).
 */
export async function masterReviewCacheTags(
  rateClient: AuthenticatedRateRequest['rateClient'] | null | undefined,
  masterProductId: string | null | undefined,
  itemId?: string | null | ReviewRevalidationDeps,
  deps?: ReviewRevalidationDeps
): Promise<string[]> {
  const effectiveDeps = isPlainRecord(itemId)
    ? itemId
    : isPlainRecord(deps)
      ? deps
      : undefined;
  const rawItemId =
    typeof itemId === 'string'
      ? itemId
      : effectiveDeps
        ? ownProp(effectiveDeps, 'itemId')
        : undefined;

  const tags = new Set<string>();
  const cleanMasterId = addMasterReviewsTag(tags, masterProductId);
  let resolvedItemId = sanitizeRelationUuid(rawItemId);
  if (resolvedItemId && isUnsafeObjectKey(resolvedItemId)) {
    resolvedItemId = '';
  }

  const resolvedClient = resolveRateClient(rateClient, effectiveDeps);
  if (!resolvedClient) {
    return sanitizeTagList([...tags]);
  }

  if (cleanMasterId) {
    try {
      const masterResp = await queryMaybeSingle(
        resolvedClient,
        'master_products',
        'slug, item_id',
        'id',
        cleanMasterId
      );
      if (masterResp) {
        if (masterResp.hasError) {
          if (isMissingSchemaError(masterResp.error)) {
            const fallbackResp = await queryMaybeSingle(
              resolvedClient,
              'master_products',
              'slug',
              'id',
              cleanMasterId
            );
            if (
              fallbackResp &&
              !fallbackResp.hasError &&
              safeIsAccessiblePlainRecord(fallbackResp.data)
            ) {
              addProductTag(tags, ownProp(fallbackResp.data, 'slug'));
            }
          }
        } else if (safeIsAccessiblePlainRecord(masterResp.data)) {
          addProductTag(tags, ownProp(masterResp.data, 'slug'));
          if (!resolvedItemId) {
            const candidateItemId = sanitizeRelationUuid(
              ownProp(masterResp.data, 'item_id')
            );
            if (candidateItemId && !isUnsafeObjectKey(candidateItemId)) {
              resolvedItemId = candidateItemId;
            }
          }
        }
      }
    } catch {
      // Keep any resolved tags; continue to item/sibling lookups when itemId is known.
    }
  }

  if (resolvedItemId) {
    try {
      const itemResp = await queryMaybeSingle(
        resolvedClient,
        'items',
        'slug',
        'id',
        resolvedItemId
      );
      if (
        itemResp &&
        !itemResp.hasError &&
        safeIsAccessiblePlainRecord(itemResp.data)
      ) {
        addProductTag(tags, ownProp(itemResp.data, 'slug'));
      }
    } catch {
      // Keep already-collected tags; continue to sibling lookup.
    }

    try {
      const siblingResp = await queryList(
        resolvedClient,
        'master_products',
        'id, slug',
        'item_id',
        resolvedItemId
      );
      if (siblingResp && !siblingResp.hasError) {
        for (const row of denseArrayElements(
          siblingResp.data,
          MAX_SIBLING_MASTERS
        )) {
          if (!safeIsAccessiblePlainRecord(row)) continue;
          addMasterReviewsTag(tags, ownProp(row, 'id'));
          addProductTag(tags, ownProp(row, 'slug'));
        }
      }
    } catch {
      // Keep already-collected tags; the product page revalidates on its own.
    }
  }
  return sanitizeTagList([...tags]);
}

function resolveRevalidateOptions(
  revalidateOrOptions:
    RevalidateTagFn | RevalidateSubmittedReviewOptions | undefined,
  itemId: string | null | undefined,
  options: RevalidateSubmittedReviewOptions | undefined
): {
  revalidateFn: RevalidateTagFn;
  effectiveItemId: string | null | undefined;
  deps: ReviewRevalidationDeps | undefined;
} {
  const bag = isPlainRecord(options)
    ? options
    : isPlainRecord(revalidateOrOptions)
      ? revalidateOrOptions
      : undefined;

  let revalidateFn: RevalidateTagFn = revalidateTag;
  if (typeof revalidateOrOptions === 'function') {
    revalidateFn = revalidateOrOptions;
  } else if (bag) {
    const rawRevalidate = ownProp(bag, 'revalidate');
    if (typeof rawRevalidate === 'function') {
      revalidateFn = rawRevalidate as RevalidateTagFn;
    }
  }

  let effectiveItemId: string | null | undefined =
    typeof itemId === 'string' ? itemId : undefined;
  if (effectiveItemId === undefined && bag) {
    const rawBagItemId = ownProp(bag, 'itemId');
    if (typeof rawBagItemId === 'string') {
      effectiveItemId = rawBagItemId;
    }
  }

  return {
    revalidateFn,
    effectiveItemId,
    deps: bag as ReviewRevalidationDeps | undefined,
  };
}

/**
 * Flushes this product's (and parent item's) review caches and page after an
 * accepted review mutation (DOS/Rate#1962, #2082), not the site-wide REVIEWS /
 * PRODUCTS / STATS tags: any signed-in account could otherwise keep the whole
 * catalogue's cache cold. Global lists and stats catch up on their own
 * interval, as after a vote. Returns the tags flushed (none when the reviewer
 * is past the flush limit).
 */
export async function revalidateSubmittedReview(
  rateClient: AuthenticatedRateRequest['rateClient'] | null | undefined,
  userId: string,
  masterProductId: string | null | undefined,
  revalidate?: RevalidateTagFn | RevalidateSubmittedReviewOptions,
  itemId?: string | null,
  options?: RevalidateSubmittedReviewOptions
): Promise<string[]> {
  const cleanUserId = normalizeRateLimitUserId(userId);
  if (!cleanUserId) return [];
  if (!reviewSubmissionRevalidationLimiter.allow(cleanUserId)) return [];

  const { revalidateFn, effectiveItemId, deps } = resolveRevalidateOptions(
    revalidate,
    itemId,
    options
  );
  const rawTags = await masterReviewCacheTags(
    rateClient,
    masterProductId,
    effectiveItemId,
    deps
  );
  const tags = sanitizeTagList(rawTags);
  for (const tag of tags) {
    try {
      revalidateFn(tag, 'max');
    } catch {
      // Ignore revalidateTag errors outside Next.js request context
    }
  }
  return tags;
}
