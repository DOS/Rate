import 'server-only';
import { createHmac, randomBytes } from 'node:crypto';
import { getCache, metric } from '@vercel/functions';
import { NextResponse } from 'next/server';
import {
  isCanonicalCategorySlug,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain';
import {
  BoundedSlidingWindowRateLimiter,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
  type RateLimitCheckResult,
} from './api-handler';
import {
  classifyAgentClientGroup,
  extractRequestUserAgent,
  type MetricEmitterFn,
} from './agent-telemetry';
import { getPlacePhotosAdminClient } from './place-photos';
import { isSameOriginRequest } from './request-auth';

export const ITEM_VIEW_CALLS_METRIC = 'rate.item_view.calls';
export const ITEM_VIEW_DURATION_METRIC = 'rate.item_view.duration_ms';

export const ITEM_VIEW_OUTCOMES = [
  'recorded',
  'duplicate',
  'bot',
  'rate_limited',
  'rejected',
  'unavailable',
  'error',
] as const;

export type ItemViewTelemetryOutcome = (typeof ITEM_VIEW_OUTCOMES)[number];

export const MAX_ITEM_VIEW_BODY_BYTES = 1_024;
export const ITEM_VIEW_RATE_LIMIT_WINDOW_MS = 60_000;
export const ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS = 20;
export const ITEM_VIEW_RATE_LIMIT_MAX_BUCKETS = 5_000;
export const ITEM_VIEW_DEDUP_WINDOW_MS = 15 * 60_000;
export const ITEM_VIEW_DEDUP_MAX_ENTRIES = 10_000;
export const ITEM_VIEW_VERIFIED_ITEM_CACHE_MAX_ENTRIES = 4_000;
export const ITEM_VIEW_VERIFIED_ITEM_POSITIVE_TTL_MS = 5 * 60_000;
export const ITEM_VIEW_VERIFIED_ITEM_NEGATIVE_TTL_MS = 60_000;
export const ITEM_VIEW_CATEGORIES_CACHE_TTL_MS = 10 * 60_000;
export const ITEM_VIEW_MAX_COALESCER_KEYS = 1_024;
export const ITEM_VIEW_MAX_RPC_DELTA = 50;
export const ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN = 600;
export const ITEM_VIEW_DEGRADED_INSTANCE_LIMIT_PER_MIN = 120;
export const ITEM_VIEW_PER_ITEM_LIMIT_PER_MIN = 60;
export const ITEM_VIEW_GLOBAL_DAILY_LIMIT = 200_000;

const VERCEL_REQ_CONTEXT_SYMBOL = Symbol.for('@vercel/request-context');
const MAX_HEADER_VALUE_LENGTH = 2_048;
const MAX_URL_LENGTH = 8_192;
const MAX_PROTO_DEPTH = 16;
const MAX_PAYLOAD_KEYS = 8;
const MAX_DURATION_MS = 300_000;

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const ITEM_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALL_ZEROS_HEX_RE = /^0+$/;
const JSON_CONTENT_TYPE_RE = /^application\/(?:[a-z0-9.+-]+\+)?json\b/i;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const EXTRA_BOT_OR_PROBE_UA_RE =
  /lighthouse|chrome-lighthouse|pagespeed|gtmetrix|pingdom|uptimerobot|upptime|statuscake|datadog|newrelic|vercel-screenshot|headless|selenium|webdriver|cypress|jsdom|happy-dom|prerender/;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'toLocaleString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
]);

const ALLOWED_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'itemId',
  'categorySlug',
]);

const ITEM_VIEW_OUTCOME_SET: ReadonlySet<string> = new Set(ITEM_VIEW_OUTCOMES);

const BASE_NO_STORE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'no-store',
  Vary: 'Origin, Sec-Fetch-Site',
});

const OPTIONS_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'no-store',
    Vary: 'Origin, Sec-Fetch-Site',
    Allow: 'POST, OPTIONS',
  });

export interface ItemViewRateSchemaClient {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (
        column: string,
        value: string
      ) => {
        eq: (
          column2: string,
          value2: string
        ) => {
          maybeSingle: () => PromiseLike<{
            data: unknown;
            error: { message?: string; code?: string } | null;
          }>;
        };
        maybeSingle?: () => PromiseLike<{
          data: unknown;
          error: { message?: string; code?: string } | null;
        }>;
      };
    } & PromiseLike<{
      data: unknown;
      error: { message?: string; code?: string } | null;
    }>;
  };
  rpc: (
    fn: string,
    args: {
      p_item_id: string;
      p_category_slug: string;
      p_delta: number;
    }
  ) => PromiseLike<{
    data?: unknown;
    error: { message?: string; code?: string } | null;
  }>;
}

export interface ItemViewAdminClient {
  schema: (name: 'rate') => ItemViewRateSchemaClient;
}

export interface ItemViewQuotaCacheStore {
  get: (key: string) => Promise<unknown>;
  set: (
    key: string,
    value: unknown,
    options?: { ttl?: number; tags?: string[]; name?: string }
  ) => Promise<void>;
  delete?: (key: string) => Promise<void>;
  increment?: (
    key: string,
    options?: { ttl?: number; name?: string }
  ) => Promise<number>;
  setIfAbsent?: (
    key: string,
    value: unknown,
    options?: { ttl?: number; name?: string }
  ) => Promise<boolean>;
}

export interface ItemViewQuotaCheckResult extends RateLimitCheckResult {
  readonly quotaStoreUnavailable?: boolean;
}

export interface ItemViewTelemetryDeps {
  readonly now?: () => number;
  readonly getAdminClient?: () => ItemViewAdminClient | null;
  readonly rateLimiter?: BoundedSlidingWindowRateLimiter;
  readonly deploymentLimiter?: BoundedSlidingWindowRateLimiter;
  readonly sharedQuotaStore?: ItemViewQuotaCacheStore | null;
  readonly deduplicator?: BoundedItemViewDeduplicator;
  readonly verificationCache?: ItemCategoryVerificationCache;
  readonly coalescer?: ItemViewWriteCoalescer;
  readonly hashSalt?: Buffer;
  readonly emitMetric?: MetricEmitterFn;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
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

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? obj[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: string,
  value: unknown
): void {
  if (UNSAFE_KEYS.has(key)) return;
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !safeIsArray(value);
}

function resolveObjectProp(obj: unknown, propName: string): unknown {
  if (!isObjectLike(obj) || UNSAFE_KEYS.has(propName)) {
    return undefined;
  }
  try {
    let cur: object | null = obj;
    for (
      let depth = 0;
      cur && cur !== Object.prototype && depth < MAX_PROTO_DEPTH;
      depth += 1
    ) {
      const desc = Object.getOwnPropertyDescriptor(cur, propName);
      if (desc) {
        if (Object.prototype.hasOwnProperty.call(desc, 'value')) {
          return desc.value;
        }
        if (
          Object.prototype.hasOwnProperty.call(desc, 'get') &&
          typeof desc.get === 'function'
        ) {
          return Reflect.get(obj, propName, obj);
        }
        return undefined;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (!isObjectLike(obj) || UNSAFE_KEYS.has(methodName)) {
    return null;
  }
  try {
    let cur: object | null = obj;
    for (
      let depth = 0;
      cur && cur !== Object.prototype && depth < MAX_PROTO_DEPTH;
      depth += 1
    ) {
      const desc = Object.getOwnPropertyDescriptor(cur, methodName);
      if (desc) {
        if (
          Object.prototype.hasOwnProperty.call(desc, 'value') &&
          typeof desc.value === 'function'
        ) {
          const fn = obj[methodName];
          return typeof fn === 'function' ? (fn.bind(obj) as T) : null;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
  } catch {
    return null;
  }
  return null;
}

function safeRequestHeaders(request: unknown): Headers | null {
  const headers = resolveObjectProp(request, 'headers');
  if (!isObjectLike(headers)) return null;
  const getFn = resolveObjectMethod<(name: string) => unknown>(headers, 'get');
  if (!getFn) return null;
  return headers as unknown as Headers;
}

type SafeHeaderRead =
  | { readonly state: 'unreadable' }
  | { readonly state: 'absent' }
  | { readonly state: 'invalid' }
  | { readonly state: 'ok'; readonly value: string };

function readHeaderState(request: unknown, name: string): SafeHeaderRead {
  const headers = resolveObjectProp(request, 'headers');
  const getFn = resolveObjectMethod<(headerName: string) => unknown>(
    headers,
    'get'
  );
  if (!getFn) return { state: 'unreadable' };
  try {
    const raw = getFn(name);
    if (raw === null || raw === undefined) {
      return { state: 'absent' };
    }
    if (typeof raw !== 'string') {
      return { state: 'invalid' };
    }
    if (
      raw.length > MAX_HEADER_VALUE_LENGTH ||
      CONTROL_CHAR_RE.test(raw) ||
      hasLoneSurrogate(raw)
    ) {
      return { state: 'invalid' };
    }
    return { state: 'ok', value: raw };
  } catch {
    return { state: 'invalid' };
  }
}

function readSafeHeader(request: unknown, name: string): string | null {
  const result = readHeaderState(request, name);
  return result.state === 'ok' ? result.value : null;
}

function buildResponseHeaders(
  rateLimitCheck?: RateLimitCheckResult | null,
  extra?: Readonly<Record<string, string>>
): Record<string, string> {
  const headers: Record<string, string> = {
    ...BASE_NO_STORE_HEADERS,
  };
  if (rateLimitCheck) {
    const rlHeaders = buildRateLimitHeaders(rateLimitCheck);
    for (const [k, v] of Object.entries(rlHeaders)) {
      setOwnProperty(headers, k, v);
    }
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      setOwnProperty(headers, k, v);
    }
  }
  return headers;
}

function buildTelemetryErrorResponse(
  status: number,
  code: string,
  error: string,
  headers: Readonly<Record<string, string>> = BASE_NO_STORE_HEADERS
): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error,
      code,
    },
    {
      status,
      headers: { ...BASE_NO_STORE_HEADERS, ...headers },
    }
  );
}

/**
 * Ephemeral in-memory cooldown deduplicator keyed by `<saltedIpHash>:<itemId>`.
 * Synchronously claims a slot before async DB verification so concurrent duplicate
 * beacons from the same client cannot race past the check, while allowing transient
 * DB errors or rejected payloads to release their claim token cleanly.
 */
export class BoundedItemViewDeduplicator {
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<
    string,
    { expiresAt: number; token: number }
  >();
  private nextToken = 0;

  constructor(options?: { windowMs?: number; maxEntries?: number }) {
    this.windowMs =
      typeof options?.windowMs === 'number' &&
      Number.isFinite(options.windowMs) &&
      options.windowMs > 0
        ? Math.trunc(options.windowMs)
        : ITEM_VIEW_DEDUP_WINDOW_MS;
    this.maxEntries =
      typeof options?.maxEntries === 'number' &&
      Number.isFinite(options.maxEntries) &&
      options.maxEntries > 0
        ? Math.trunc(options.maxEntries)
        : ITEM_VIEW_DEDUP_MAX_ENTRIES;
  }

  tryAcquire(
    key: string,
    nowMs = Date.now()
  ): { acquired: true; token: number } | { acquired: false } {
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > nowMs) {
      return { acquired: false };
    }
    if (existing) {
      this.entries.delete(key);
    }
    if (this.entries.size >= this.maxEntries) {
      this.evictExpiredOrOldest(nowMs);
    }
    this.nextToken =
      this.nextToken >= Number.MAX_SAFE_INTEGER - 1 ? 1 : this.nextToken + 1;
    const token = this.nextToken;
    this.entries.set(key, {
      expiresAt: nowMs + this.windowMs,
      token,
    });
    return { acquired: true, token };
  }

  release(key: string, token: number): void {
    const existing = this.entries.get(key);
    if (existing && existing.token === token) {
      this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private evictExpiredOrOldest(nowMs: number): void {
    for (const [k, v] of this.entries) {
      if (v.expiresAt <= nowMs) {
        this.entries.delete(k);
      }
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }
}

type CachedItemVerificationEntry =
  | {
      readonly status: 'valid';
      readonly categorySlug: CanonicalCategorySlug;
      readonly expiresAt: number;
    }
  | {
      readonly status: 'not_found';
      readonly expiresAt: number;
    };

export type ItemVerificationResult =
  | { readonly kind: 'ok'; readonly categorySlug: CanonicalCategorySlug }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'category_mismatch' }
  | { readonly kind: 'db_error' };

function extractCanonicalCategorySlugFromRecord(
  raw: unknown
): CanonicalCategorySlug | null {
  if (!isPlainRecord(raw)) return null;
  const rawSlug = safeGetOwn(raw, 'category_slug');
  if (typeof rawSlug !== 'string') return null;
  const normalized = rawSlug.trim().toLowerCase();
  return isCanonicalCategorySlug(normalized) ? normalized : null;
}

function forEachDenseArrayItem(
  raw: unknown,
  visitor: (entry: unknown) => void
): void {
  if (!safeIsArray(raw)) return;
  let len = 0;
  try {
    const rawLen = raw.length;
    len =
      typeof rawLen === 'number' && Number.isSafeInteger(rawLen) && rawLen > 0
        ? rawLen
        : 0;
  } catch {
    return;
  }
  if (len === 0) return;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(raw);
  } catch {
    return;
  }
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (typeof key !== 'string' || !ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    try {
      if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
      visitor(raw[idx]);
    } catch {
      // Ignore throwing getters on individual array elements.
    }
  }
}

/**
 * Bounded positive/negative cache verifying that `itemId` exists in `rate.items`
 * with `status = 'published'` and belongs to `categorySlug`. Prevents unvalidated
 * UUIDs or mismatched category slugs from polluting `rate.category_view_daily`.
 */
export class ItemCategoryVerificationCache {
  private readonly maxEntries: number;
  private readonly positiveTtlMs: number;
  private readonly negativeTtlMs: number;
  private readonly categoriesTtlMs: number;
  private readonly items = new Map<string, CachedItemVerificationEntry>();
  private categorySlugById = new Map<string, CanonicalCategorySlug>();
  private categoriesExpiresAt = 0;

  constructor(options?: {
    maxEntries?: number;
    positiveTtlMs?: number;
    negativeTtlMs?: number;
    categoriesTtlMs?: number;
  }) {
    this.maxEntries =
      typeof options?.maxEntries === 'number' && options.maxEntries > 0
        ? Math.trunc(options.maxEntries)
        : ITEM_VIEW_VERIFIED_ITEM_CACHE_MAX_ENTRIES;
    this.positiveTtlMs =
      typeof options?.positiveTtlMs === 'number' && options.positiveTtlMs > 0
        ? Math.trunc(options.positiveTtlMs)
        : ITEM_VIEW_VERIFIED_ITEM_POSITIVE_TTL_MS;
    this.negativeTtlMs =
      typeof options?.negativeTtlMs === 'number' && options.negativeTtlMs > 0
        ? Math.trunc(options.negativeTtlMs)
        : ITEM_VIEW_VERIFIED_ITEM_NEGATIVE_TTL_MS;
    this.categoriesTtlMs =
      typeof options?.categoriesTtlMs === 'number' &&
      options.categoriesTtlMs > 0
        ? Math.trunc(options.categoriesTtlMs)
        : ITEM_VIEW_CATEGORIES_CACHE_TTL_MS;
  }

  clear(): void {
    this.items.clear();
    this.categorySlugById = new Map();
    this.categoriesExpiresAt = 0;
  }

  async verify(
    rateSchema: ItemViewRateSchemaClient,
    itemId: string,
    expectedCategorySlug: CanonicalCategorySlug,
    nowMs = Date.now()
  ): Promise<ItemVerificationResult> {
    const cached = this.items.get(itemId);
    if (cached && cached.expiresAt > nowMs) {
      if (cached.status === 'not_found') {
        return { kind: 'not_found' };
      }
      return cached.categorySlug === expectedCategorySlug
        ? { kind: 'ok', categorySlug: cached.categorySlug }
        : { kind: 'category_mismatch' };
    }
    if (cached) {
      this.items.delete(itemId);
    }

    let itemRow: unknown;
    try {
      const res = await rateSchema
        .from('items')
        .select('id, category_id, metadata, specifications')
        .eq('id', itemId)
        .eq('status', 'published')
        .maybeSingle();
      if (res.error) {
        return { kind: 'db_error' };
      }
      itemRow = res.data;
    } catch {
      return { kind: 'db_error' };
    }

    if (!isPlainRecord(itemRow)) {
      this.setEntry(
        itemId,
        { status: 'not_found', expiresAt: nowMs + this.negativeTtlMs },
        nowMs
      );
      return { kind: 'not_found' };
    }

    const rawCategoryId = safeGetOwn(itemRow, 'category_id');
    const categoryId =
      typeof rawCategoryId === 'string' && rawCategoryId.trim().length > 0
        ? rawCategoryId.trim().toLowerCase()
        : null;

    let resolvedCategorySlug: CanonicalCategorySlug | null = null;
    if (categoryId) {
      const lookup = await this.resolveCategorySlugById(
        rateSchema,
        categoryId,
        nowMs
      );
      if (lookup === 'db_error') {
        return { kind: 'db_error' };
      }
      resolvedCategorySlug = lookup;
    }
    if (!resolvedCategorySlug) {
      resolvedCategorySlug =
        extractCanonicalCategorySlugFromRecord(
          safeGetOwn(itemRow, 'metadata')
        ) ??
        extractCanonicalCategorySlugFromRecord(
          safeGetOwn(itemRow, 'specifications')
        );
    }

    if (!resolvedCategorySlug) {
      this.setEntry(
        itemId,
        { status: 'not_found', expiresAt: nowMs + this.negativeTtlMs },
        nowMs
      );
      return { kind: 'not_found' };
    }

    this.setEntry(
      itemId,
      {
        status: 'valid',
        categorySlug: resolvedCategorySlug,
        expiresAt: nowMs + this.positiveTtlMs,
      },
      nowMs
    );

    return resolvedCategorySlug === expectedCategorySlug
      ? { kind: 'ok', categorySlug: resolvedCategorySlug }
      : { kind: 'category_mismatch' };
  }

  private async resolveCategorySlugById(
    rateSchema: ItemViewRateSchemaClient,
    categoryId: string,
    nowMs: number
  ): Promise<CanonicalCategorySlug | null | 'db_error'> {
    if (this.categoriesExpiresAt > nowMs && this.categorySlugById.size > 0) {
      const hit = this.categorySlugById.get(categoryId);
      if (hit) return hit;
    }
    const refreshed = await this.refreshCategories(rateSchema, nowMs);
    if (!refreshed) {
      return 'db_error';
    }
    return this.categorySlugById.get(categoryId) ?? null;
  }

  private async refreshCategories(
    rateSchema: ItemViewRateSchemaClient,
    nowMs: number
  ): Promise<boolean> {
    try {
      const res = await rateSchema.from('categories').select('id, slug');
      if (res.error || !safeIsArray(res.data)) {
        return false;
      }
      const nextMap = new Map<string, CanonicalCategorySlug>();
      forEachDenseArrayItem(res.data, (row) => {
        if (!isPlainRecord(row)) return;
        const rawId = safeGetOwn(row, 'id');
        const rawSlug = safeGetOwn(row, 'slug');
        if (typeof rawId !== 'string' || typeof rawSlug !== 'string') return;
        const cleanId = rawId.trim().toLowerCase();
        const cleanSlug = rawSlug.trim().toLowerCase();
        if (cleanId && isCanonicalCategorySlug(cleanSlug)) {
          nextMap.set(cleanId, cleanSlug);
        }
      });
      this.categorySlugById = nextMap;
      this.categoriesExpiresAt = nowMs + this.categoriesTtlMs;
      return true;
    } catch {
      return false;
    }
  }

  private setEntry(
    key: string,
    entry: CachedItemVerificationEntry,
    nowMs: number
  ): void {
    if (this.items.has(key)) {
      this.items.delete(key);
    } else if (this.items.size >= this.maxEntries) {
      for (const [k, v] of this.items) {
        if (v.expiresAt <= nowMs) {
          this.items.delete(k);
        }
      }
      while (this.items.size >= this.maxEntries) {
        const oldestKey = this.items.keys().next().value;
        if (oldestKey === undefined) break;
        this.items.delete(oldestKey);
      }
    }
    this.items.set(key, entry);
  }
}

interface QueuedFlushState {
  readonly itemId: string;
  readonly categorySlug: CanonicalCategorySlug;
  readonly queuedWaiters: Array<(ok: boolean) => void>;
}

/**
 * Coalesces concurrent accepted views of the same `(itemId, categorySlug)` into
 * batched `rate.record_item_view(..., p_delta)` writes (up to 50 per RPC call)
 * while guaranteeing every request awaits its persisted flush before the serverless
 * invocation returns. Single views flush immediately with zero timer delay.
 */
export class ItemViewWriteCoalescer {
  private readonly maxKeys: number;
  private readonly activeFlushes = new Map<string, QueuedFlushState>();

  constructor(options?: { maxKeys?: number }) {
    this.maxKeys =
      typeof options?.maxKeys === 'number' && options.maxKeys > 0
        ? Math.trunc(options.maxKeys)
        : ITEM_VIEW_MAX_COALESCER_KEYS;
  }

  async record(
    rateSchema: ItemViewRateSchemaClient,
    itemId: string,
    categorySlug: CanonicalCategorySlug
  ): Promise<boolean> {
    const key = `${itemId}:${categorySlug}`;
    const existing = this.activeFlushes.get(key);
    if (existing) {
      return new Promise<boolean>((resolve) => {
        existing.queuedWaiters.push(resolve);
      });
    }

    if (this.activeFlushes.size >= this.maxKeys) {
      return executeRecordItemViewRpc(rateSchema, itemId, categorySlug, 1);
    }

    return new Promise<boolean>((resolve) => {
      const state: QueuedFlushState = {
        itemId,
        categorySlug,
        queuedWaiters: [resolve],
      };
      this.activeFlushes.set(key, state);
      void this.drainKey(rateSchema, key, state);
    });
  }

  private async drainKey(
    rateSchema: ItemViewRateSchemaClient,
    key: string,
    state: QueuedFlushState
  ): Promise<void> {
    try {
      while (state.queuedWaiters.length > 0) {
        const batch = state.queuedWaiters.splice(0, ITEM_VIEW_MAX_RPC_DELTA);
        const delta = batch.length;
        const ok = await executeRecordItemViewRpc(
          rateSchema,
          state.itemId,
          state.categorySlug,
          delta
        );
        for (let i = 0; i < batch.length; i += 1) {
          const waiter = batch[i];
          if (waiter) waiter(ok);
        }
      }
    } finally {
      if (this.activeFlushes.get(key) === state) {
        this.activeFlushes.delete(key);
      }
    }
  }
}

async function executeRecordItemViewRpc(
  rateSchema: ItemViewRateSchemaClient,
  itemId: string,
  categorySlug: CanonicalCategorySlug,
  delta: number
): Promise<boolean> {
  const clampedDelta = Math.min(
    ITEM_VIEW_MAX_RPC_DELTA,
    Math.max(1, Math.trunc(delta))
  );
  try {
    const res = await rateSchema.rpc('record_item_view', {
      p_item_id: itemId,
      p_category_slug: categorySlug,
      p_delta: clampedDelta,
    });
    return !res?.error;
  } catch {
    return false;
  }
}

const DEFAULT_HASH_SALT = randomBytes(32);

function createDefaultRateLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: ITEM_VIEW_RATE_LIMIT_WINDOW_MS,
    maxRequests: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
    maxBuckets: ITEM_VIEW_RATE_LIMIT_MAX_BUCKETS,
  });
}

function createDefaultDeploymentLimiter(
  maxRequests: number
): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: ITEM_VIEW_RATE_LIMIT_WINDOW_MS,
    maxRequests,
    maxBuckets: 4,
  });
}

let defaultRateLimiter = createDefaultRateLimiter();
let defaultDeploymentLimiter = createDefaultDeploymentLimiter(
  ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN
);
let defaultDegradedDeploymentLimiter = createDefaultDeploymentLimiter(
  ITEM_VIEW_DEGRADED_INSTANCE_LIMIT_PER_MIN
);

const sharedQuotaKeyLocks = new Map<string, Promise<unknown>>();

async function withPerKeyQuotaLock<T>(
  lockKey: string,
  task: () => Promise<T>
): Promise<T> {
  const previous = sharedQuotaKeyLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(
    () => gate,
    () => gate
  );
  sharedQuotaKeyLocks.set(lockKey, chained);
  try {
    await previous.catch(() => undefined);
    return await task();
  } finally {
    release();
    if (sharedQuotaKeyLocks.get(lockKey) === chained) {
      sharedQuotaKeyLocks.delete(lockKey);
    }
  }
}

function hasVercelRuntimeCacheBackend(): boolean {
  try {
    const ctxGetter = (globalThis as Record<symbol, unknown>)[
      VERCEL_REQ_CONTEXT_SYMBOL
    ] as { get?: () => { cache?: unknown } } | undefined;
    if (ctxGetter && typeof ctxGetter.get === 'function') {
      const ctx = ctxGetter.get();
      if (ctx && typeof ctx === 'object' && Boolean(ctx.cache)) {
        return true;
      }
    }
  } catch {
    // Fall through to build/runtime cache env check.
  }
  return Boolean(
    process.env.RUNTIME_CACHE_ENDPOINT && process.env.RUNTIME_CACHE_HEADERS
  );
}

function resolveVercelItemViewQuotaStore(): ItemViewQuotaCacheStore | null {
  if (!hasVercelRuntimeCacheBackend()) return null;
  try {
    return getCache({
      namespace: 'rate-item-view-quota-v1',
    }) as ItemViewQuotaCacheStore;
  } catch {
    return null;
  }
}

async function incrementSharedWindowCounter(
  store: ItemViewQuotaCacheStore,
  key: string,
  ttlSeconds: number,
  metricName = 'item-view-quota'
): Promise<number | null> {
  try {
    if (typeof store.increment === 'function') {
      const next = await store.increment(key, {
        ttl: ttlSeconds,
        name: metricName,
      });
      return typeof next === 'number' && Number.isSafeInteger(next) && next >= 1
        ? next
        : null;
    }
    return await withPerKeyQuotaLock(key, async () => {
      const existing = await store.get(key);
      const existingCount = isPlainRecord(existing)
        ? safeGetOwn(existing, 'count')
        : undefined;
      const prevCount =
        typeof existingCount === 'number' &&
        Number.isSafeInteger(existingCount) &&
        existingCount >= 0
          ? existingCount
          : 0;
      const nextCount = prevCount + 1;
      await store.set(
        key,
        { count: nextCount },
        { ttl: ttlSeconds, name: metricName }
      );
      return nextCount;
    });
  } catch {
    return null;
  }
}

async function tryAcquireSharedDedupClaim(
  store: ItemViewQuotaCacheStore,
  key: string,
  token: string,
  nowMs: number,
  windowMs: number
): Promise<'acquired' | 'duplicate' | 'unavailable'> {
  const ttlSeconds = Math.max(1, Math.ceil(windowMs / 1000));
  const expiresAtMs = nowMs + windowMs;
  try {
    if (typeof store.setIfAbsent === 'function') {
      const created = await store.setIfAbsent(
        key,
        { token, expiresAtMs },
        { ttl: ttlSeconds, name: 'item-view-dedup' }
      );
      return created ? 'acquired' : 'duplicate';
    }
    return await withPerKeyQuotaLock(key, async () => {
      const existing = await store.get(key);
      if (isPlainRecord(existing)) {
        const existingExpires = safeGetOwn(existing, 'expiresAtMs');
        if (
          typeof existingExpires === 'number' &&
          Number.isFinite(existingExpires) &&
          existingExpires > nowMs
        ) {
          return 'duplicate';
        }
      }
      await store.set(
        key,
        { token, expiresAtMs },
        { ttl: ttlSeconds, name: 'item-view-dedup' }
      );
      return 'acquired';
    });
  } catch {
    return 'unavailable';
  }
}

async function releaseSharedDedupClaim(
  store: ItemViewQuotaCacheStore,
  key: string,
  expectedToken: string
): Promise<void> {
  try {
    await withPerKeyQuotaLock(key, async () => {
      const existing = await store.get(key);
      if (
        !isPlainRecord(existing) ||
        safeGetOwn(existing, 'token') !== expectedToken
      ) {
        return;
      }
      if (typeof store.delete === 'function') {
        await store.delete(key);
        return;
      }
      await store.set(
        key,
        { released: true, expiresAtMs: 0 },
        { ttl: 1, name: 'item-view-dedup' }
      );
    });
  } catch {
    // Cleanup errors must never mask primary response status.
  }
}

/**
 * Enforces cross-instance item-view quotas (`20/min` per client network,
 * `600/min` deployment-wide, and `200,000/day` global durable budget when a
 * shared quota store is configured, or `120/min` degraded single-instance
 * budget in unconfigured local environments). Fails closed (`503`) whenever a
 * configured shared quota store is unavailable so multi-instance bursts cannot
 * bypass quotas across serverless isolates.
 */
export async function checkItemViewDeploymentQuota(
  hashedClientKey: string,
  options?: {
    readonly nowMs?: number;
    readonly sharedStore?: ItemViewQuotaCacheStore | null;
    readonly clientLimiter?: BoundedSlidingWindowRateLimiter;
    readonly deploymentLimiter?: BoundedSlidingWindowRateLimiter;
  }
): Promise<ItemViewQuotaCheckResult> {
  const nowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const windowMs = ITEM_VIEW_RATE_LIMIT_WINDOW_MS;
  const windowSlot = Math.floor(nowMs / windowMs);
  const resetAtMs = (windowSlot + 1) * windowMs;
  const retryAfterSec = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));

  const dayMs = 86_400_000;
  const daySlot = Math.floor(nowMs / dayMs);
  const dayResetAtMs = (daySlot + 1) * dayMs;
  const dayRetryAfterSec = Math.max(
    1,
    Math.ceil((dayResetAtMs - nowMs) / 1000)
  );
  const utcDay = new Date(nowMs).toISOString().slice(0, 10);

  const sharedStoreConfigured =
    options?.sharedStore !== undefined
      ? options.sharedStore !== null
      : hasVercelRuntimeCacheBackend() ||
        (Boolean(process.env.VERCEL) && process.env.NODE_ENV === 'production');

  const sharedStore =
    options?.sharedStore !== undefined
      ? options.sharedStore
      : resolveVercelItemViewQuotaStore();

  const clientLimiter = options?.clientLimiter ?? defaultRateLimiter;
  const deploymentLimiter =
    options?.deploymentLimiter ??
    (sharedStoreConfigured
      ? defaultDeploymentLimiter
      : defaultDegradedDeploymentLimiter);

  const localClient = clientLimiter.check(hashedClientKey, nowMs);
  if (!localClient.allowed) {
    return localClient;
  }

  const localDeployment = deploymentLimiter.check('__deployment__', nowMs);
  if (!localDeployment.allowed) {
    return {
      allowed: false,
      limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
      remaining: 0,
      resetSeconds: localDeployment.resetSeconds,
    };
  }

  if (!sharedStoreConfigured) {
    return {
      ...localClient,
      remaining: Math.min(localClient.remaining, localDeployment.remaining),
    };
  }

  if (!sharedStore) {
    return {
      allowed: false,
      limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
      remaining: 0,
      resetSeconds: retryAfterSec,
      quotaStoreUnavailable: true,
    };
  }

  const ttlSeconds = Math.max(5, retryAfterSec + 5);
  const dayTtlSeconds = Math.max(60, dayRetryAfterSec + 60);

  const [sharedClientCount, sharedGlobalCount, sharedGlobalDayCount] =
    await Promise.all([
      incrementSharedWindowCounter(
        sharedStore,
        `client:${windowSlot}:${hashedClientKey}`,
        ttlSeconds
      ),
      incrementSharedWindowCounter(
        sharedStore,
        `global:${windowSlot}`,
        ttlSeconds
      ),
      incrementSharedWindowCounter(
        sharedStore,
        `global-day:${utcDay}`,
        dayTtlSeconds
      ),
    ]);

  if (
    sharedClientCount === null ||
    sharedGlobalCount === null ||
    sharedGlobalDayCount === null
  ) {
    return {
      allowed: false,
      limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
      remaining: 0,
      resetSeconds: retryAfterSec,
      quotaStoreUnavailable: true,
    };
  }

  if (sharedClientCount > ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS) {
    return {
      allowed: false,
      limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
      remaining: 0,
      resetSeconds: retryAfterSec,
    };
  }

  if (sharedGlobalCount > ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN) {
    return {
      allowed: false,
      limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
      remaining: 0,
      resetSeconds: retryAfterSec,
    };
  }

  if (sharedGlobalDayCount > ITEM_VIEW_GLOBAL_DAILY_LIMIT) {
    return {
      allowed: false,
      limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
      remaining: 0,
      resetSeconds: dayRetryAfterSec,
    };
  }

  const sharedClientRemaining = Math.max(
    0,
    ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS - sharedClientCount
  );
  const sharedGlobalRemaining = Math.max(
    0,
    ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN - sharedGlobalCount
  );
  const sharedDayRemaining = Math.max(
    0,
    ITEM_VIEW_GLOBAL_DAILY_LIMIT - sharedGlobalDayCount
  );

  return {
    allowed: true,
    limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
    remaining: Math.min(
      localClient.remaining,
      sharedClientRemaining,
      sharedGlobalRemaining,
      sharedDayRemaining
    ),
    resetSeconds: localClient.resetSeconds,
  };
}

const defaultDeduplicator = new BoundedItemViewDeduplicator({
  windowMs: ITEM_VIEW_DEDUP_WINDOW_MS,
  maxEntries: ITEM_VIEW_DEDUP_MAX_ENTRIES,
});

const defaultVerificationCache = new ItemCategoryVerificationCache();
const defaultCoalescer = new ItemViewWriteCoalescer();

let testMetricSink: MetricEmitterFn | null = null;

export function setItemViewMetricSinkForTests(
  sink: MetricEmitterFn | null
): void {
  testMetricSink = typeof sink === 'function' ? sink : null;
}

export function resetItemViewTelemetryStateForTests(): void {
  defaultRateLimiter = createDefaultRateLimiter();
  defaultDeploymentLimiter = createDefaultDeploymentLimiter(
    ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN
  );
  defaultDegradedDeploymentLimiter = createDefaultDeploymentLimiter(
    ITEM_VIEW_DEGRADED_INSTANCE_LIMIT_PER_MIN
  );
  defaultDeduplicator.clear();
  defaultVerificationCache.clear();
  testMetricSink = null;
}

function emitItemViewMetrics(
  outcome: ItemViewTelemetryOutcome,
  durationMs: number,
  customEmitter?: MetricEmitterFn
): void {
  const safeOutcome: ItemViewTelemetryOutcome = ITEM_VIEW_OUTCOME_SET.has(
    outcome
  )
    ? outcome
    : 'error';
  const safeDuration =
    typeof durationMs === 'number' && Number.isFinite(durationMs)
      ? Math.min(MAX_DURATION_MS, Math.max(0, Math.round(durationMs)))
      : 0;
  const attrs: Record<string, string> = {};
  setOwnProperty(attrs, 'outcome', safeOutcome);
  const sink = customEmitter ?? testMetricSink ?? metric;
  try {
    sink(ITEM_VIEW_CALLS_METRIC, 1, attrs);
    sink(ITEM_VIEW_DURATION_METRIC, safeDuration, attrs);
  } catch {
    // Telemetry emission must never disrupt API responses.
  }
}

function resolveDeploymentHashSalt(
  explicitSalt?: Buffer,
  nowMs = Date.now()
): Buffer {
  if (Buffer.isBuffer(explicitSalt) && explicitSalt.length > 0) {
    return explicitSalt;
  }
  const deploymentSecret =
    process.env.RATE_TELEMETRY_HASH_SECRET?.trim() ||
    process.env.RATE_REVALIDATE_SECRET?.trim() ||
    process.env.VERCEL_DEPLOYMENT_ID?.trim() ||
    process.env.VERCEL_GIT_COMMIT_SHA?.trim();
  if (deploymentSecret) {
    const safeNow =
      typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const utcDay = new Date(safeNow).toISOString().slice(0, 10);
    return createHmac('sha256', deploymentSecret)
      .update(`rate-item-view-salt-v1:${utcDay}`)
      .digest();
  }
  return DEFAULT_HASH_SALT;
}

function extractTrustedRawClientKey(request: unknown): string {
  const headers = safeRequestHeaders(request);
  if (!headers) return 'anon';
  // On Vercel, trust exclusively the platform-overwritten x-vercel-forwarded-for
  // header and never fall back to client-supplied x-forwarded-for or x-real-ip.
  if (process.env.VERCEL === '1') {
    const rawPlatformHeader = readSafeHeader(request, 'x-vercel-forwarded-for');
    if (!rawPlatformHeader) return 'anon';
    const firstIp = rawPlatformHeader
      .split(',')[0]
      ?.replace(/\p{Cc}+/gu, '')
      .replace(/\s+/g, '')
      .slice(0, 128);
    return firstIp || 'anon';
  }
  return extractClientRateLimitKey(headers);
}

function isSafeAdminSupabaseUrl(rawUrl: string | undefined): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_URL_LENGTH ||
    hasLoneSurrogate(trimmed)
  ) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return true;
    }
    if (
      process.env.NODE_ENV !== 'production' &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function resolveSafeDefaultItemViewAdminClient(): ItemViewAdminClient | null {
  const configuredUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    process.env.SUPABASE_URL?.trim();
  if (!isSafeAdminSupabaseUrl(configuredUrl)) {
    return null;
  }
  return getPlacePhotosAdminClient() as unknown as ItemViewAdminClient | null;
}

/**
 * Derives a non-reversible, zero-PII client key from trusted ingress headers.
 * Across deployed Vercel function instances, keys are deterministically
 * derived via daily-rotated HMAC-SHA256 so shared quota and 15-minute
 * deduplication keys match across isolates without persisting raw IP addresses.
 */
export function extractHashedClientRateKey(
  request: unknown,
  salt?: Buffer,
  nowMs = Date.now()
): string {
  const rawKey = extractTrustedRawClientKey(request);
  const resolvedSalt = resolveDeploymentHashSalt(salt, nowMs);
  const digest = createHmac('sha256', resolvedSalt)
    .update(rawKey)
    .digest('hex')
    .slice(0, 32);
  return `net:${digest}`;
}

function isOriginSchemeMatchingRequest(request: Request): boolean {
  const rawOrigin = readSafeHeader(request, 'origin');
  if (!rawOrigin) return false;
  let originProtocol: string;
  try {
    originProtocol = new URL(rawOrigin.trim()).protocol.toLowerCase();
  } catch {
    return false;
  }
  const forwardedProtoState = readHeaderState(request, 'x-forwarded-proto');
  if (forwardedProtoState.state === 'invalid') {
    return false;
  }
  if (forwardedProtoState.state === 'ok') {
    const forwardedProto = forwardedProtoState.value
      .split(',')[0]
      ?.trim()
      .toLowerCase();
    if (forwardedProto === 'https' || forwardedProto === 'http') {
      return originProtocol === `${forwardedProto}:`;
    }
    return false;
  }
  try {
    const reqUrl = resolveObjectProp(request, 'url');
    if (
      typeof reqUrl === 'string' &&
      reqUrl.length > 0 &&
      reqUrl.length <= MAX_URL_LENGTH &&
      !hasLoneSurrogate(reqUrl)
    ) {
      return originProtocol === new URL(reqUrl).protocol.toLowerCase();
    }
  } catch {
    return false;
  }
  return false;
}

function isStrictSameOriginTelemetryRequest(request: Request): boolean {
  return (
    isSameOriginRequest(request) &&
    isOriginSchemeMatchingRequest(request) &&
    isSecFetchSiteAllowed(request)
  );
}

function isSecFetchSiteAllowed(request: unknown): boolean {
  const secFetchState = readHeaderState(request, 'sec-fetch-site');
  if (secFetchState.state === 'absent') {
    return true;
  }
  if (secFetchState.state !== 'ok') {
    return false;
  }
  return secFetchState.value.trim().toLowerCase() === 'same-origin';
}

function isPrefetchRequest(request: unknown): boolean {
  for (const headerName of ['purpose', 'sec-purpose', 'x-purpose'] as const) {
    const val = readSafeHeader(request, headerName)?.trim().toLowerCase();
    if (val && (val.includes('prefetch') || val.includes('preview'))) {
      return true;
    }
  }
  if (readSafeHeader(request, 'next-router-prefetch') !== null) {
    return true;
  }
  if (readSafeHeader(request, 'x-middleware-prefetch') !== null) {
    return true;
  }
  return false;
}

export function isBotOrProbeUserAgent(userAgent: string | null): boolean {
  if (typeof userAgent !== 'string') return true;
  const trimmed = userAgent.trim();
  if (!trimmed) return true;
  const lower = trimmed.slice(0, 512).toLowerCase();
  if (EXTRA_BOT_OR_PROBE_UA_RE.test(lower)) {
    return true;
  }
  return classifyAgentClientGroup(trimmed) !== 'browser';
}

function validateItemViewPayload(raw: unknown):
  | {
      readonly ok: true;
      readonly itemId: string;
      readonly categorySlug: CanonicalCategorySlug;
    }
  | { readonly ok: false; readonly error: string } {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      error: 'Request body must be a JSON object.',
    };
  }
  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(raw);
    if (Object.getOwnPropertySymbols(raw).length > 0) {
      return {
        ok: false,
        error: 'Request body contains unsupported properties.',
      };
    }
  } catch {
    return {
      ok: false,
      error: 'Request body could not be inspected.',
    };
  }
  if (ownNames.length > MAX_PAYLOAD_KEYS) {
    return {
      ok: false,
      error: 'Request body contains too many properties.',
    };
  }
  for (let i = 0; i < ownNames.length; i += 1) {
    const key = ownNames[i];
    if (
      typeof key !== 'string' ||
      UNSAFE_KEYS.has(key) ||
      !ALLOWED_PAYLOAD_KEYS.has(key)
    ) {
      return {
        ok: false,
        error: 'Request body contains unknown properties.',
      };
    }
  }

  const rawItemId = safeGetOwn(raw, 'itemId');
  if (
    typeof rawItemId !== 'string' ||
    rawItemId.length > 64 ||
    CONTROL_CHAR_RE.test(rawItemId) ||
    hasLoneSurrogate(rawItemId)
  ) {
    return {
      ok: false,
      error: 'Field "itemId" must be a valid UUID string.',
    };
  }
  const cleanItemId = rawItemId.trim().toLowerCase();
  if (
    !ITEM_UUID_RE.test(cleanItemId) ||
    ALL_ZEROS_HEX_RE.test(cleanItemId.replace(/-/g, ''))
  ) {
    return {
      ok: false,
      error: 'Field "itemId" must be a valid non-nil UUID.',
    };
  }

  const rawCategorySlug = safeGetOwn(raw, 'categorySlug');
  if (
    typeof rawCategorySlug !== 'string' ||
    rawCategorySlug.length === 0 ||
    rawCategorySlug.length > 64 ||
    CONTROL_CHAR_RE.test(rawCategorySlug) ||
    hasLoneSurrogate(rawCategorySlug)
  ) {
    return {
      ok: false,
      error: 'Field "categorySlug" must be a valid canonical category slug.',
    };
  }
  const cleanCategorySlug = rawCategorySlug.trim().toLowerCase();
  if (!isCanonicalCategorySlug(cleanCategorySlug)) {
    return {
      ok: false,
      error: 'Field "categorySlug" is not a recognized canonical category.',
    };
  }

  return {
    ok: true,
    itemId: cleanItemId,
    categorySlug: cleanCategorySlug,
  };
}

export async function handleItemViewTelemetryOptions(
  request?: Request
): Promise<NextResponse> {
  try {
    if (request !== undefined) {
      const headers = safeRequestHeaders(request);
      if (headers) {
        const originState = readHeaderState(request, 'origin');
        if (
          originState.state === 'invalid' ||
          (originState.state === 'ok' &&
            (!isSameOriginRequest(request) ||
              !isOriginSchemeMatchingRequest(request))) ||
          !isSecFetchSiteAllowed(request)
        ) {
          return buildTelemetryErrorResponse(
            403,
            'ORIGIN_NOT_ALLOWED',
            'Cross-origin requests are not allowed.',
            OPTIONS_NO_STORE_HEADERS
          );
        }
      }
    }
    return new NextResponse(null, {
      status: 204,
      headers: OPTIONS_NO_STORE_HEADERS,
    });
  } catch {
    return new NextResponse(null, {
      status: 204,
      headers: OPTIONS_NO_STORE_HEADERS,
    });
  }
}

export async function handleItemViewTelemetryPost(
  request: Request,
  deps: ItemViewTelemetryDeps = {}
): Promise<NextResponse> {
  const safeDeps: ItemViewTelemetryDeps = isPlainRecord(deps)
    ? (deps as ItemViewTelemetryDeps)
    : {};
  const nowFn =
    typeof safeDeps.now === 'function' ? safeDeps.now : () => Date.now();
  const startedAt = nowFn();
  const customMetricEmitter =
    typeof safeDeps.emitMetric === 'function' ? safeDeps.emitMetric : undefined;
  let rateLimitCheck: ItemViewQuotaCheckResult | null = null;
  let activeDeduplicator: BoundedItemViewDeduplicator | null = null;
  let activeSharedStore: ItemViewQuotaCacheStore | null = null;
  let activeDedupClaim: {
    dedupKey: string;
    localToken: number;
    sharedDedupKey: string | null;
    sharedToken: string;
    persisted: boolean;
    released: boolean;
  } | null = null;

  const releaseUnpersistedDedupClaim = async (): Promise<void> => {
    if (
      !activeDedupClaim ||
      activeDedupClaim.persisted ||
      activeDedupClaim.released
    ) {
      return;
    }
    activeDedupClaim.released = true;
    try {
      activeDeduplicator?.release(
        activeDedupClaim.dedupKey,
        activeDedupClaim.localToken
      );
    } catch {
      // Ignore local cleanup failure.
    }
    if (activeDedupClaim.sharedDedupKey && activeSharedStore) {
      await releaseSharedDedupClaim(
        activeSharedStore,
        activeDedupClaim.sharedDedupKey,
        activeDedupClaim.sharedToken
      );
    }
  };

  const finish = (
    outcome: ItemViewTelemetryOutcome,
    response: NextResponse
  ): NextResponse => {
    emitItemViewMetrics(outcome, nowFn() - startedAt, customMetricEmitter);
    return response;
  };

  try {
    if (
      !request ||
      typeof request !== 'object' ||
      !safeRequestHeaders(request)
    ) {
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          400,
          'INVALID_REQUEST',
          'Malformed HTTP request.',
          BASE_NO_STORE_HEADERS
        )
      );
    }

    if (!isStrictSameOriginTelemetryRequest(request)) {
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          403,
          'ORIGIN_NOT_ALLOWED',
          'Cross-origin requests are not allowed.',
          BASE_NO_STORE_HEADERS
        )
      );
    }

    const rawContentType = readSafeHeader(request, 'content-type');
    if (!rawContentType || !JSON_CONTENT_TYPE_RE.test(rawContentType.trim())) {
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          415,
          'UNSUPPORTED_MEDIA_TYPE',
          'Content-Type must be application/json.',
          BASE_NO_STORE_HEADERS
        )
      );
    }

    const limiter =
      safeDeps.rateLimiter instanceof BoundedSlidingWindowRateLimiter
        ? safeDeps.rateLimiter
        : defaultRateLimiter;
    const deploymentLimiter =
      safeDeps.deploymentLimiter instanceof BoundedSlidingWindowRateLimiter
        ? safeDeps.deploymentLimiter
        : undefined;
    const explicitSalt = Buffer.isBuffer(safeDeps.hashSalt)
      ? safeDeps.hashSalt
      : undefined;
    const nowMs = nowFn();
    const hashedClientKey = extractHashedClientRateKey(
      request,
      explicitSalt,
      nowMs
    );

    const hasExplicitSharedStore = Object.prototype.hasOwnProperty.call(
      safeDeps,
      'sharedQuotaStore'
    );
    const sharedStoreConfigured = hasExplicitSharedStore
      ? safeDeps.sharedQuotaStore !== null &&
        safeDeps.sharedQuotaStore !== undefined
      : hasVercelRuntimeCacheBackend() ||
        (Boolean(process.env.VERCEL) && process.env.NODE_ENV === 'production');
    const resolvedSharedStore = hasExplicitSharedStore
      ? (safeDeps.sharedQuotaStore ?? null)
      : resolveVercelItemViewQuotaStore();
    activeSharedStore = resolvedSharedStore;

    rateLimitCheck = await checkItemViewDeploymentQuota(hashedClientKey, {
      nowMs,
      clientLimiter: limiter,
      deploymentLimiter,
      ...(hasExplicitSharedStore
        ? { sharedStore: resolvedSharedStore }
        : undefined),
    });
    if (!rateLimitCheck.allowed) {
      if (rateLimitCheck.quotaStoreUnavailable) {
        return finish(
          'unavailable',
          buildTelemetryErrorResponse(
            503,
            'QUOTA_STORE_UNAVAILABLE',
            'Item view telemetry quota store is temporarily unavailable.',
            {
              ...buildResponseHeaders(rateLimitCheck),
              'Retry-After': String(rateLimitCheck.resetSeconds),
            }
          )
        );
      }
      return finish(
        'rate_limited',
        rateLimitExceededResponse(
          'Too many item view beacon requests from this network.',
          { ...BASE_NO_STORE_HEADERS },
          rateLimitCheck.resetSeconds,
          rateLimitCheck
        )
      );
    }

    const responseHeaders = buildResponseHeaders(rateLimitCheck);

    const bodyRead = await readBoundedJsonBody(
      request,
      MAX_ITEM_VIEW_BODY_BYTES
    );
    if (bodyRead.tooLarge) {
      return finish('rejected', payloadTooLargeResponse(responseHeaders));
    }
    if (bodyRead.value === null) {
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          400,
          'INVALID_JSON',
          'Malformed JSON request body.',
          responseHeaders
        )
      );
    }

    const validated = validateItemViewPayload(bodyRead.value);
    if (!validated.ok) {
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          400,
          'INVALID_PAYLOAD',
          validated.error,
          responseHeaders
        )
      );
    }

    if (isPrefetchRequest(request)) {
      return finish(
        'bot',
        NextResponse.json(
          {
            ok: true,
            data: {
              accepted: false,
              reason: 'prefetch',
            },
          },
          { status: 202, headers: responseHeaders }
        )
      );
    }

    const userAgent = extractRequestUserAgent(request);
    if (isBotOrProbeUserAgent(userAgent)) {
      return finish(
        'bot',
        NextResponse.json(
          {
            ok: true,
            data: {
              accepted: false,
              reason: 'bot',
            },
          },
          { status: 202, headers: responseHeaders }
        )
      );
    }

    const deduplicator =
      safeDeps.deduplicator instanceof BoundedItemViewDeduplicator
        ? safeDeps.deduplicator
        : defaultDeduplicator;
    activeDeduplicator = deduplicator;
    const dedupNowMs = nowFn();
    const dedupKey = `${hashedClientKey}:${validated.itemId}`;
    const dedupClaim = deduplicator.tryAcquire(dedupKey, dedupNowMs);
    if (!dedupClaim.acquired) {
      return finish(
        'duplicate',
        NextResponse.json(
          {
            ok: true,
            data: {
              accepted: false,
              reason: 'duplicate',
            },
          },
          { status: 202, headers: responseHeaders }
        )
      );
    }

    activeDedupClaim = {
      dedupKey,
      localToken: dedupClaim.token,
      sharedDedupKey: null,
      sharedToken: `${dedupNowMs}:${randomBytes(8).toString('hex')}`,
      persisted: false,
      released: false,
    };

    if (sharedStoreConfigured) {
      if (!resolvedSharedStore) {
        await releaseUnpersistedDedupClaim();
        return finish(
          'unavailable',
          buildTelemetryErrorResponse(
            503,
            'QUOTA_STORE_UNAVAILABLE',
            'Item view telemetry quota store is temporarily unavailable.',
            responseHeaders
          )
        );
      }
      const sharedDedupKey = `dedup:${dedupKey}`;
      const sharedDedupOutcome = await tryAcquireSharedDedupClaim(
        resolvedSharedStore,
        sharedDedupKey,
        activeDedupClaim.sharedToken,
        dedupNowMs,
        ITEM_VIEW_DEDUP_WINDOW_MS
      );
      if (sharedDedupOutcome === 'unavailable') {
        await releaseUnpersistedDedupClaim();
        return finish(
          'unavailable',
          buildTelemetryErrorResponse(
            503,
            'QUOTA_STORE_UNAVAILABLE',
            'Item view telemetry quota store is temporarily unavailable.',
            responseHeaders
          )
        );
      }
      if (sharedDedupOutcome === 'duplicate') {
        await releaseUnpersistedDedupClaim();
        return finish(
          'duplicate',
          NextResponse.json(
            {
              ok: true,
              data: {
                accepted: false,
                reason: 'duplicate',
              },
            },
            { status: 202, headers: responseHeaders }
          )
        );
      }
      activeDedupClaim.sharedDedupKey = sharedDedupKey;

      const itemWindowSlot = Math.floor(
        dedupNowMs / ITEM_VIEW_RATE_LIMIT_WINDOW_MS
      );
      const itemResetAtMs =
        (itemWindowSlot + 1) * ITEM_VIEW_RATE_LIMIT_WINDOW_MS;
      const itemRetryAfterSec = Math.max(
        1,
        Math.ceil((itemResetAtMs - dedupNowMs) / 1000)
      );
      const itemWindowCount = await incrementSharedWindowCounter(
        resolvedSharedStore,
        `item:${itemWindowSlot}:${validated.itemId}`,
        Math.max(5, itemRetryAfterSec + 5),
        'item-view-item-cap'
      );
      if (itemWindowCount === null) {
        await releaseUnpersistedDedupClaim();
        return finish(
          'unavailable',
          buildTelemetryErrorResponse(
            503,
            'QUOTA_STORE_UNAVAILABLE',
            'Item view telemetry quota store is temporarily unavailable.',
            responseHeaders
          )
        );
      }
      if (itemWindowCount > ITEM_VIEW_PER_ITEM_LIMIT_PER_MIN) {
        await releaseUnpersistedDedupClaim();
        const perItemCheck: RateLimitCheckResult = {
          allowed: false,
          limit: ITEM_VIEW_PER_ITEM_LIMIT_PER_MIN,
          remaining: 0,
          resetSeconds: itemRetryAfterSec,
        };
        return finish(
          'rate_limited',
          rateLimitExceededResponse(
            'Too many item view beacon requests for this item.',
            { ...BASE_NO_STORE_HEADERS },
            itemRetryAfterSec,
            perItemCheck
          )
        );
      }
    }

    const resolveAdminClient =
      typeof safeDeps.getAdminClient === 'function'
        ? safeDeps.getAdminClient
        : resolveSafeDefaultItemViewAdminClient;
    const adminClient = resolveAdminClient();
    if (!adminClient || typeof adminClient.schema !== 'function') {
      await releaseUnpersistedDedupClaim();
      return finish(
        'unavailable',
        buildTelemetryErrorResponse(
          503,
          'TELEMETRY_UNAVAILABLE',
          'Item view telemetry is temporarily unavailable.',
          responseHeaders
        )
      );
    }

    const rateSchema = adminClient.schema('rate');
    const verificationCache =
      safeDeps.verificationCache instanceof ItemCategoryVerificationCache
        ? safeDeps.verificationCache
        : defaultVerificationCache;
    const verification = await verificationCache.verify(
      rateSchema,
      validated.itemId,
      validated.categorySlug,
      nowFn()
    );

    if (verification.kind === 'not_found') {
      await releaseUnpersistedDedupClaim();
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          404,
          'ITEM_NOT_FOUND',
          'Published item was not found.',
          responseHeaders
        )
      );
    }

    if (verification.kind === 'category_mismatch') {
      await releaseUnpersistedDedupClaim();
      return finish(
        'rejected',
        buildTelemetryErrorResponse(
          400,
          'CATEGORY_MISMATCH',
          'Category slug does not match the published item category.',
          responseHeaders
        )
      );
    }

    if (verification.kind === 'db_error') {
      await releaseUnpersistedDedupClaim();
      return finish(
        'unavailable',
        buildTelemetryErrorResponse(
          503,
          'TELEMETRY_UNAVAILABLE',
          'Item view telemetry is temporarily unavailable.',
          responseHeaders
        )
      );
    }

    const coalescer =
      safeDeps.coalescer instanceof ItemViewWriteCoalescer
        ? safeDeps.coalescer
        : defaultCoalescer;
    const recorded = await coalescer.record(
      rateSchema,
      validated.itemId,
      verification.categorySlug
    );
    if (!recorded) {
      await releaseUnpersistedDedupClaim();
      return finish(
        'unavailable',
        buildTelemetryErrorResponse(
          503,
          'TELEMETRY_UNAVAILABLE',
          'Item view telemetry is temporarily unavailable.',
          responseHeaders
        )
      );
    }

    activeDedupClaim.persisted = true;

    return finish(
      'recorded',
      NextResponse.json(
        {
          ok: true,
          data: {
            accepted: true,
          },
        },
        { status: 202, headers: responseHeaders }
      )
    );
  } catch {
    await releaseUnpersistedDedupClaim();
    return finish(
      'error',
      buildTelemetryErrorResponse(
        500,
        'INTERNAL_ERROR',
        'Internal error while recording item view.',
        buildResponseHeaders(rateLimitCheck)
      )
    );
  }
}
