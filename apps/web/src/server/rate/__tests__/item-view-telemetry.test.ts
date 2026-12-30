import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  BoundedItemViewDeduplicator,
  ITEM_VIEW_CALLS_METRIC,
  ITEM_VIEW_DEDUP_WINDOW_MS,
  ITEM_VIEW_DEGRADED_INSTANCE_LIMIT_PER_MIN,
  ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN,
  ITEM_VIEW_DURATION_METRIC,
  ITEM_VIEW_GLOBAL_DAILY_LIMIT,
  ITEM_VIEW_PER_ITEM_LIMIT_PER_MIN,
  ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
  ItemCategoryVerificationCache,
  ItemViewWriteCoalescer,
  checkItemViewSharedQuotas,
  extractHashedClientRateKey,
  handleItemViewTelemetryOptions,
  handleItemViewTelemetryPost,
  resetItemViewTelemetryStateForTests,
  type ItemViewAdminClient,
  type ItemViewAtomicQuotaStore,
  type ItemViewRateSchemaClient,
} from '../item-view-telemetry';
import * as routeModule from '@/app/api/v1/rate/telemetry/item-view/route';

const ENDPOINT_URL = 'https://rate.vn/api/v1/rate/telemetry/item-view';
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PHONE_ITEM_ID = '11111111-2222-4333-8444-555555555555';
const LAPTOP_ITEM_ID = '22222222-3333-4444-8555-666666666666';
const MISSING_ITEM_ID = '99999999-8888-4777-8666-555555555555';
const PHONE_CAT_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const LAPTOP_CAT_ID = 'aaaaaaaa-0000-4000-8000-000000000002';

interface MockDbOptions {
  items?: Record<
    string,
    {
      id: string;
      category_id: string | null;
      status: string;
      metadata?: unknown;
      specifications?: unknown;
    }
  >;
  categories?: Array<{ id: string; slug: string }>;
  failItemsRead?: boolean;
  failRpc?: boolean;
  failRateLimitRpc?: boolean;
  enableAtomicRateLimits?: boolean;
  rateLimitAsyncDelayMs?: number;
  now?: () => number;
  onRpc?: (args: {
    p_item_id: string;
    p_category_slug: string;
    p_delta: number;
  }) => Promise<{ data?: unknown; error: { message?: string } | null }>;
}

function createMockAdminDb(options: MockDbOptions = {}) {
  const items = options.items ?? {
    [PHONE_ITEM_ID]: {
      id: PHONE_ITEM_ID,
      category_id: PHONE_CAT_ID,
      status: 'published',
    },
    [LAPTOP_ITEM_ID]: {
      id: LAPTOP_ITEM_ID,
      category_id: LAPTOP_CAT_ID,
      status: 'published',
    },
  };
  const categories = options.categories ?? [
    { id: PHONE_CAT_ID, slug: 'smartphones' },
    { id: LAPTOP_CAT_ID, slug: 'laptops' },
  ];

  let itemReads = 0;
  let categoryReads = 0;
  let rateLimitRpcCalls = 0;
  const rpcCalls: Array<{
    p_item_id: string;
    p_category_slug: string;
    p_delta: number;
  }> = [];

  // Simulates PostgreSQL public.api_rate_limits with row-level FOR UPDATE serialization.
  const apiRateLimitRows = new Map<
    string,
    { hits: number; expiresAtMs: number; blockedUntilMs: number | null }
  >();
  const rowLocks = new Map<string, Promise<unknown>>();
  const clock = options.now ?? (() => Date.now());

  async function withSimulatedPgRowLock<T>(
    key: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const prev = rowLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(
      () => gate,
      () => gate
    );
    rowLocks.set(key, next);
    try {
      await prev.catch(() => undefined);
      return await fn();
    } finally {
      release();
      if (rowLocks.get(key) === next) {
        rowLocks.delete(key);
      }
    }
  }

  const rateSchema: ItemViewRateSchemaClient = {
    from: (table: string) => {
      if (table === 'categories') {
        return {
          select: () => {
            categoryReads += 1;
            const promise = Promise.resolve({
              data: categories,
              error: null,
            });
            return Object.assign(promise, {
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: null, error: null }),
                }),
              }),
            });
          },
        };
      }
      if (table === 'items') {
        return {
          select: () => {
            const promise = Promise.resolve({ data: null, error: null });
            return Object.assign(promise, {
              eq: (_col1: string, idVal: string) => ({
                eq: (_col2: string, statusVal: string) => ({
                  maybeSingle: async () => {
                    itemReads += 1;
                    if (options.failItemsRead) {
                      return {
                        data: null,
                        error: { message: 'secret postgres connection error' },
                      };
                    }
                    const row = items[idVal];
                    if (!row || row.status !== statusVal) {
                      return { data: null, error: null };
                    }
                    return { data: row, error: null };
                  },
                }),
              }),
            });
          },
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
    rpc: async (fn, args) => {
      assert.equal(fn, 'record_item_view');
      rpcCalls.push({ ...args });
      if (options.onRpc) {
        return options.onRpc(args);
      }
      if (options.failRpc) {
        return {
          data: null,
          error: { message: 'internal database exception details' },
        };
      }
      return { data: null, error: null };
    },
  };

  const enableAtomic = options.enableAtomicRateLimits !== false;
  const adminClient: ItemViewAdminClient = {
    schema: (name) => {
      assert.equal(name, 'rate');
      return rateSchema;
    },
    ...(enableAtomic
      ? {
          rpc: async (fn, args) => {
            assert.equal(fn, 'consume_api_rate_limit');
            rateLimitRpcCalls += 1;
            if (options.rateLimitAsyncDelayMs) {
              await new Promise((resolve) =>
                setTimeout(resolve, options.rateLimitAsyncDelayMs)
              );
            }
            if (options.failRateLimitRpc) {
              return {
                data: null,
                error: { message: 'rate limit postgres timeout' },
              };
            }
            const cleanKey = args.p_key.trim();
            return withSimulatedPgRowLock(cleanKey, async () => {
              const nowMs = clock();
              const existing = apiRateLimitRows.get(cleanKey);
              let hits: number;
              let expiresAtMs: number;
              let isBlocked = false;
              if (!existing || existing.expiresAtMs <= nowMs) {
                hits = 1;
                expiresAtMs = nowMs + args.p_ttl_ms;
              } else {
                hits = existing.hits + 1;
                expiresAtMs = existing.expiresAtMs;
              }
              if (hits > args.p_limit) {
                isBlocked = true;
              }
              apiRateLimitRows.set(cleanKey, {
                hits,
                expiresAtMs,
                blockedUntilMs: null,
              });
              const ttlSecs = Math.max(
                0,
                Math.ceil((expiresAtMs - nowMs) / 1000)
              );
              const blockSecs = isBlocked ? Math.max(1, ttlSecs) : 0;
              return {
                data: {
                  totalHits: hits,
                  timeToExpire: ttlSecs,
                  isBlocked,
                  timeToBlockExpire: blockSecs,
                },
                error: null,
              };
            });
          },
          from: (table) => {
            assert.equal(table, 'api_rate_limits');
            return {
              update: (values) => ({
                eq: (col, keyVal) => {
                  assert.equal(col, 'key');
                  const applyUpdate = async (maxIso?: string) =>
                    withSimulatedPgRowLock(keyVal, async () => {
                      const existing = apiRateLimitRows.get(keyVal);
                      if (existing) {
                        const maxMs = maxIso
                          ? Date.parse(maxIso)
                          : Number.POSITIVE_INFINITY;
                        if (existing.expiresAtMs <= maxMs) {
                          apiRateLimitRows.set(keyVal, {
                            hits: values.hits,
                            expiresAtMs: Date.parse(values.expires_at),
                            blockedUntilMs: values.blocked_until,
                          });
                        }
                      }
                      return { error: null };
                    });
                  return {
                    lte: (col2: 'expires_at', maxIso: string) => {
                      assert.equal(col2, 'expires_at');
                      return applyUpdate(maxIso);
                    },
                    then: (onfulfilled, onrejected) =>
                      applyUpdate().then(onfulfilled, onrejected),
                  };
                },
              }),
            };
          },
        }
      : undefined),
  };

  return {
    adminClient,
    rpcCalls,
    apiRateLimitRows,
    getItemReads: () => itemReads,
    getCategoryReads: () => categoryReads,
    getRateLimitRpcCalls: () => rateLimitRpcCalls,
  };
}

function buildBeaconRequest(options?: {
  body?: unknown;
  rawBody?: string;
  origin?: string | null;
  secFetchSite?: string | null;
  contentType?: string | null;
  userAgent?: string | null;
  ip?: string;
  extraHeaders?: Record<string, string>;
}): Request {
  const headers = new Headers();
  const origin =
    options && 'origin' in options ? options.origin : 'https://rate.vn';
  if (origin !== null && origin !== undefined) {
    headers.set('Origin', origin);
  }
  const secFetchSite =
    options && 'secFetchSite' in options ? options.secFetchSite : 'same-origin';
  if (secFetchSite !== null && secFetchSite !== undefined) {
    headers.set('Sec-Fetch-Site', secFetchSite);
  }
  const contentType =
    options && 'contentType' in options
      ? options.contentType
      : 'application/json';
  if (contentType !== null && contentType !== undefined) {
    headers.set('Content-Type', contentType);
  }
  const userAgent =
    options && 'userAgent' in options ? options.userAgent : BROWSER_UA;
  if (userAgent !== null && userAgent !== undefined) {
    headers.set('User-Agent', userAgent);
  }
  headers.set('X-Forwarded-For', options?.ip ?? '203.0.113.10');
  if (options?.extraHeaders) {
    for (const [k, v] of Object.entries(options.extraHeaders)) {
      headers.set(k, v);
    }
  }

  const bodyText =
    options?.rawBody !== undefined
      ? options.rawBody
      : JSON.stringify(
          options?.body !== undefined
            ? options.body
            : { itemId: PHONE_ITEM_ID, categorySlug: 'smartphones' }
        );

  return new Request(ENDPOINT_URL, {
    method: 'POST',
    headers,
    body: bodyText,
  });
}

test('valid same-origin item view records via record_item_view with no-store headers, metrics, and cached item verification', async () => {
  resetItemViewTelemetryStateForTests();
  const db = createMockAdminDb();
  const emittedMetrics: Array<{
    name: string;
    value: number;
    attributes?: Record<string, string>;
  }> = [];

  const res1 = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.1' }),
    {
      getAdminClient: () => db.adminClient,
      emitMetric: (name, value, attributes) => {
        emittedMetrics.push({ name, value, attributes });
      },
    }
  );

  assert.equal(res1.status, 202);
  assert.equal(res1.headers.get('cache-control'), 'no-store');
  assert.equal(res1.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(res1.headers.get('vary')?.includes('Origin'));
  assert.ok(res1.headers.get('ratelimit-limit'));
  assert.deepEqual(await res1.json(), {
    ok: true,
    data: { accepted: true },
  });
  assert.deepEqual(db.rpcCalls, [
    {
      p_item_id: PHONE_ITEM_ID,
      p_category_slug: 'smartphones',
      p_delta: 1,
    },
  ]);
  assert.equal(db.getItemReads(), 1);
  assert.equal(db.getCategoryReads(), 1);

  assert.equal(emittedMetrics.length, 2);
  assert.equal(emittedMetrics[0]?.name, ITEM_VIEW_CALLS_METRIC);
  assert.equal(emittedMetrics[0]?.value, 1);
  assert.deepEqual(emittedMetrics[0]?.attributes, { outcome: 'recorded' });
  assert.equal(emittedMetrics[1]?.name, ITEM_VIEW_DURATION_METRIC);

  // A second distinct visitor hits the in-memory item+category cache without re-reading rate.items.
  const res2 = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.2' }),
    {
      getAdminClient: () => db.adminClient,
    }
  );
  assert.equal(res2.status, 202);
  assert.equal(res2.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(db.getItemReads(), 1);
  assert.equal(db.getCategoryReads(), 1);
  assert.equal(db.rpcCalls.length, 2);
});

test('cross-origin Origin and non-same-origin Sec-Fetch-Site requests are rejected with 403 and no-store', async () => {
  resetItemViewTelemetryStateForTests();
  const db = createMockAdminDb();

  const cases = [
    buildBeaconRequest({ origin: null }),
    buildBeaconRequest({ origin: 'null' }),
    buildBeaconRequest({ origin: 'https://evil.example' }),
    buildBeaconRequest({ origin: 'http://rate.vn' }),
    buildBeaconRequest({
      origin: 'https://rate.vn',
      secFetchSite: 'cross-site',
    }),
    buildBeaconRequest({
      origin: 'https://rate.vn',
      secFetchSite: 'same-site',
    }),
    buildBeaconRequest({
      origin: 'https://rate.vn',
      secFetchSite: 'none',
    }),
  ];

  for (const req of cases) {
    const res = await handleItemViewTelemetryPost(req, {
      getAdminClient: () => db.adminClient,
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const payload = (await res.json()) as { code: string; ok: boolean };
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'ORIGIN_NOT_ALLOWED');
  }
  assert.equal(db.rpcCalls.length, 0);

  // OPTIONS preflight obeys same-origin + no-store as well.
  const okOptions = await handleItemViewTelemetryOptions(
    new Request(ENDPOINT_URL, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://rate.vn',
        'Sec-Fetch-Site': 'same-origin',
      },
    })
  );
  assert.equal(okOptions.status, 204);
  assert.equal(okOptions.headers.get('cache-control'), 'no-store');
  assert.equal(okOptions.headers.get('x-content-type-options'), 'nosniff');

  const crossOptions = await handleItemViewTelemetryOptions(
    new Request(ENDPOINT_URL, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://attacker.example',
      },
    })
  );
  assert.equal(crossOptions.status, 403);
  assert.equal(crossOptions.headers.get('cache-control'), 'no-store');
  assert.equal(crossOptions.headers.get('x-content-type-options'), 'nosniff');
});

test('strict Content-Type, body size, JSON syntax, UUID, and canonical category validation reject invalid inputs before DB access', async () => {
  resetItemViewTelemetryStateForTests();
  const db = createMockAdminDb();

  // Form-encoded Content-Type -> 415
  const formRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({
      contentType: 'application/x-www-form-urlencoded',
      rawBody: 'itemId=123',
    }),
    { getAdminClient: () => db.adminClient }
  );
  assert.equal(formRes.status, 415);
  assert.equal(formRes.headers.get('cache-control'), 'no-store');
  assert.equal(formRes.headers.get('x-content-type-options'), 'nosniff');

  // Oversized payload (> 1024 bytes) -> 413
  const hugeRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({
      rawBody: JSON.stringify({
        itemId: PHONE_ITEM_ID,
        categorySlug: 'smartphones',
        padding: 'x'.repeat(1_200),
      }),
    }),
    { getAdminClient: () => db.adminClient }
  );
  assert.equal(hugeRes.status, 413);
  assert.equal(hugeRes.headers.get('cache-control'), 'no-store');
  assert.equal(hugeRes.headers.get('x-content-type-options'), 'nosniff');

  // Invalid JSON -> 400
  const badJsonRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({ rawBody: '{"itemId":' }),
    { getAdminClient: () => db.adminClient }
  );
  assert.equal(badJsonRes.status, 400);
  assert.equal(badJsonRes.headers.get('cache-control'), 'no-store');
  assert.equal(badJsonRes.headers.get('x-content-type-options'), 'nosniff');

  const invalidBodies: unknown[] = [
    null,
    [],
    { itemId: 'not-a-uuid', categorySlug: 'smartphones' },
    {
      itemId: '00000000-0000-0000-0000-000000000000',
      categorySlug: 'smartphones',
    },
    { itemId: PHONE_ITEM_ID, categorySlug: 'not-a-real-category' },
    { itemId: PHONE_ITEM_ID, categorySlug: '__proto__' },
    {
      itemId: PHONE_ITEM_ID,
      categorySlug: 'smartphones',
      unexpectedField: true,
    },
  ];

  for (const body of invalidBodies) {
    const res = await handleItemViewTelemetryPost(
      buildBeaconRequest({ body, ip: '198.51.100.50' }),
      { getAdminClient: () => db.adminClient }
    );
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }

  assert.equal(db.getItemReads(), 0);
  assert.equal(db.rpcCalls.length, 0);
});

test('unknown item UUID returns 404 and mismatched categorySlug returns 400 without polluting category_view_daily', async () => {
  resetItemViewTelemetryStateForTests();
  const db = createMockAdminDb();

  // Unmatched fake UUID -> 404 ITEM_NOT_FOUND, 0 RPC calls, negative-cached.
  const missingRes1 = await handleItemViewTelemetryPost(
    buildBeaconRequest({
      body: { itemId: MISSING_ITEM_ID, categorySlug: 'smartphones' },
      ip: '198.51.100.61',
    }),
    { getAdminClient: () => db.adminClient }
  );
  assert.equal(missingRes1.status, 404);
  assert.equal(missingRes1.headers.get('cache-control'), 'no-store');
  assert.equal(
    ((await missingRes1.json()) as { code: string }).code,
    'ITEM_NOT_FOUND'
  );
  assert.equal(db.getItemReads(), 1);
  assert.equal(db.rpcCalls.length, 0);

  // Second request for the same missing UUID hits negative cache without hitting Postgres again.
  const missingRes2 = await handleItemViewTelemetryPost(
    buildBeaconRequest({
      body: { itemId: MISSING_ITEM_ID, categorySlug: 'smartphones' },
      ip: '198.51.100.62',
    }),
    { getAdminClient: () => db.adminClient }
  );
  assert.equal(missingRes2.status, 404);
  assert.equal(db.getItemReads(), 1);
  assert.equal(db.rpcCalls.length, 0);

  // Real smartphone item sent with categorySlug 'banks' -> 400 CATEGORY_MISMATCH, 0 RPC calls!
  const mismatchRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({
      body: { itemId: PHONE_ITEM_ID, categorySlug: 'banks' },
      ip: '198.51.100.63',
    }),
    { getAdminClient: () => db.adminClient }
  );
  assert.equal(mismatchRes.status, 400);
  assert.equal(mismatchRes.headers.get('cache-control'), 'no-store');
  assert.equal(
    ((await mismatchRes.json()) as { code: string }).code,
    'CATEGORY_MISMATCH'
  );
  assert.equal(db.rpcCalls.length, 0);
});

test('bots, AI crawlers, headless probes, empty User-Agent, and prefetches return 202 accepted=false without DB writes', async () => {
  resetItemViewTelemetryStateForTests();
  const db = createMockAdminDb();

  const botUAs: Array<string | null> = [
    null,
    '',
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Linux; Android 11; moto g power) AppleWebKit/537.36 Chrome/119.0.0.0 Chrome-Lighthouse',
    'curl/8.7.1',
    'python-requests/2.32.0',
  ];

  for (const ua of botUAs) {
    const res = await handleItemViewTelemetryPost(
      buildBeaconRequest({ userAgent: ua, ip: '198.51.100.77' }),
      { getAdminClient: () => db.adminClient }
    );
    assert.equal(res.status, 202);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), {
      ok: true,
      data: { accepted: false, reason: 'bot' },
    });
  }

  const prefetchRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({
      ip: '198.51.100.78',
      extraHeaders: { 'Sec-Purpose': 'prefetch' },
    }),
    { getAdminClient: () => db.adminClient }
  );
  assert.equal(prefetchRes.status, 202);
  assert.deepEqual(await prefetchRes.json(), {
    ok: true,
    data: { accepted: false, reason: 'prefetch' },
  });

  assert.equal(db.getItemReads(), 0);
  assert.equal(db.getRateLimitRpcCalls(), 0);
  assert.equal(db.rpcCalls.length, 0);
});

test('per-network+item 15-minute cooldown deduplicates sequential and concurrent views while hashing client IPs with zero PII', async () => {
  resetItemViewTelemetryStateForTests();
  let nowMs = 1_700_000_000_000;
  const db = createMockAdminDb({ now: () => nowMs });
  const deduplicator = new BoundedItemViewDeduplicator({
    windowMs: ITEM_VIEW_DEDUP_WINDOW_MS,
    maxEntries: 3,
  });
  const verificationCache = new ItemCategoryVerificationCache();
  const limiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
    maxBuckets: 100,
  });

  const rawIp = '203.0.113.222';
  const hashedKey = extractHashedClientRateKey(
    buildBeaconRequest({ ip: rawIp })
  );
  assert.match(hashedKey, /^net:[0-9a-f]{32}$/);
  assert.equal(hashedKey.includes(rawIp), false);

  // 4 concurrent identical requests from the same IP -> exactly 1 recorded, 3 duplicates!
  const concurrentResponses = await Promise.all(
    Array.from({ length: 4 }, () =>
      handleItemViewTelemetryPost(buildBeaconRequest({ ip: rawIp }), {
        now: () => nowMs,
        getAdminClient: () => db.adminClient,
        deduplicator,
        verificationCache,
        rateLimiter: limiter,
      })
    )
  );
  const concurrentBodies = (await Promise.all(
    concurrentResponses.map((r) => r.json())
  )) as Array<{ ok: boolean; data: { accepted: boolean; reason?: string } }>;
  assert.equal(
    concurrentBodies.filter((b) => b.data.accepted === true).length,
    1
  );
  assert.equal(
    concurrentBodies.filter(
      (b) => b.data.accepted === false && b.data.reason === 'duplicate'
    ).length,
    3
  );
  assert.equal(db.rpcCalls.length, 1);

  // Viewing a different item from the same IP succeeds immediately.
  const laptopRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({
      ip: rawIp,
      body: { itemId: LAPTOP_ITEM_ID, categorySlug: 'laptops' },
    }),
    {
      now: () => nowMs,
      getAdminClient: () => db.adminClient,
      deduplicator,
      verificationCache,
      rateLimiter: limiter,
    }
  );
  assert.equal(laptopRes.status, 202);
  assert.deepEqual(await laptopRes.json(), {
    ok: true,
    data: { accepted: true },
  });
  assert.equal(db.rpcCalls.length, 2);

  // Advancing past the 15-minute cooldown permits counting again.
  nowMs += ITEM_VIEW_DEDUP_WINDOW_MS + 1;
  const afterCooldownRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: rawIp }),
    {
      now: () => nowMs,
      getAdminClient: () => db.adminClient,
      deduplicator,
      verificationCache,
      rateLimiter: limiter,
    }
  );
  assert.deepEqual(await afterCooldownRes.json(), {
    ok: true,
    data: { accepted: true },
  });
  assert.equal(db.rpcCalls.length, 3);

  // Bounded deduplicator never exceeds maxEntries.
  for (let i = 0; i < 10; i += 1) {
    deduplicator.tryAcquire(`net:key-${i}`, nowMs);
  }
  assert.ok(deduplicator.size <= 3);
});

test('per-IP sliding-window burst rate limiter caps floods at 429 with Retry-After and RateLimit headers', async () => {
  resetItemViewTelemetryStateForTests();
  const db = createMockAdminDb();
  const limiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 3,
    maxBuckets: 64,
  });

  for (let i = 0; i < 3; i += 1) {
    const res = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '198.51.100.99' }),
      {
        getAdminClient: () => db.adminClient,
        rateLimiter: limiter,
      }
    );
    assert.equal(res.status, 202);
  }

  const limited = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.99' }),
    {
      getAdminClient: () => db.adminClient,
      rateLimiter: limiter,
    }
  );
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('cache-control'), 'no-store');
  assert.equal(limited.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(limited.headers.get('retry-after'));
  assert.equal(limited.headers.get('ratelimit-limit'), '3');
  assert.equal(limited.headers.get('ratelimit-remaining'), '0');
  assert.equal(limited.headers.get('ratelimit-policy'), '3;w=60');
  assert.ok(
    limited.headers
      .get('access-control-expose-headers')
      ?.includes('RateLimit-Policy')
  );
  const body = (await limited.json()) as { code: string; ok: boolean };
  assert.equal(body.ok, false);
  assert.equal(body.code, 'RATE_LIMIT_EXCEEDED');
});

test('in-flight write coalescer batches concurrent multi-visitor increments into <= 50 p_delta chunks and rolls back dedup on 503 failure', async () => {
  resetItemViewTelemetryStateForTests();

  let releaseFirstRpc!: () => void;
  const firstRpcGate = new Promise<void>((resolve) => {
    releaseFirstRpc = resolve;
  });
  let callIndex = 0;

  const db = createMockAdminDb({
    onRpc: async () => {
      callIndex += 1;
      if (callIndex === 1) {
        await firstRpcGate;
      }
      return { data: null, error: null };
    },
  });

  const coalescer = new ItemViewWriteCoalescer();
  const verificationCache = new ItemCategoryVerificationCache();
  const deduplicator = new BoundedItemViewDeduplicator();
  const limiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 200,
    maxBuckets: 500,
  });

  // Prime verification cache so all 56 concurrent visitors hit coalescer while RPC #1 is in flight.
  await verificationCache.verify(
    db.adminClient.schema('rate'),
    PHONE_ITEM_ID,
    'smartphones'
  );

  const firstPromise = handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '10.10.0.1' }),
    {
      getAdminClient: () => db.adminClient,
      coalescer,
      verificationCache,
      deduplicator,
      rateLimiter: limiter,
    }
  );

  // Yield microtasks so RPC #1 starts and holds on firstRpcGate.
  await new Promise((resolve) => setTimeout(resolve, 10));

  const burstPromises = Array.from({ length: 55 }, (_, idx) =>
    handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: `10.20.0.${idx + 1}` }),
      {
        getAdminClient: () => db.adminClient,
        coalescer,
        verificationCache,
        deduplicator,
        rateLimiter: limiter,
      }
    )
  );

  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseFirstRpc();

  const allResponses = await Promise.all([firstPromise, ...burstPromises]);
  for (const res of allResponses) {
    assert.equal(res.status, 202);
  }

  // 1 initial + 55 concurrent = 56 total views persisted in just 3 RPCs (1 + 50 + 5)!
  assert.deepEqual(
    db.rpcCalls.map((c) => c.p_delta),
    [1, 50, 5]
  );

  // Verify transient 503 failure does not leak internal error details and releases dedup token for retry.
  let shouldFailRpc = true;
  const flakyDb = createMockAdminDb({
    onRpc: async () =>
      shouldFailRpc
        ? {
            data: null,
            error: { message: 'SENSITIVE_PG_DETAIL_DO_NOT_LEAK' },
          }
        : { data: null, error: null },
  });
  const retryDedup = new BoundedItemViewDeduplicator();

  const failRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.123' }),
    {
      getAdminClient: () => flakyDb.adminClient,
      deduplicator: retryDedup,
      verificationCache,
    }
  );
  assert.equal(failRes.status, 503);
  assert.equal(failRes.headers.get('cache-control'), 'no-store');
  const failText = await failRes.text();
  assert.equal(failText.includes('SENSITIVE_PG_DETAIL_DO_NOT_LEAK'), false);

  shouldFailRpc = false;
  const retryRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.123' }),
    {
      getAdminClient: () => flakyDb.adminClient,
      deduplicator: retryDedup,
      verificationCache,
    }
  );
  assert.equal(retryRes.status, 202);
  assert.deepEqual(await retryRes.json(), {
    ok: true,
    data: { accepted: true },
  });

  // Missing admin client -> 503 TELEMETRY_UNAVAILABLE with no-store.
  const noAdminRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.124' }),
    {
      getAdminClient: () => null,
      deduplicator: retryDedup,
    }
  );
  assert.equal(noAdminRes.status, 503);
  assert.equal(noAdminRes.headers.get('cache-control'), 'no-store');
  assert.equal(noAdminRes.headers.get('x-content-type-options'), 'nosniff');
});

test('route.ts exports OPTIONS and POST with force-dynamic and handles revoked Proxies safely', async () => {
  assert.equal(routeModule.dynamic, 'force-dynamic');
  assert.equal(routeModule.runtime, 'nodejs');

  const routeSource = readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      'app',
      'api',
      'v1',
      'rate',
      'telemetry',
      'item-view',
      'route.ts'
    ),
    'utf8'
  );
  assert.match(
    routeSource,
    /const\s+FALLBACK_NO_STORE_HEADERS\s*=\s*\{[\s\S]*?'X-Content-Type-Options':\s*'nosniff'/,
    'FALLBACK_NO_STORE_HEADERS must include X-Content-Type-Options: nosniff'
  );

  const optRes = await routeModule.OPTIONS(
    new NextRequest(ENDPOINT_URL, {
      method: 'OPTIONS',
      headers: { Origin: 'https://rate.vn' },
    })
  );
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('cache-control'), 'no-store');
  assert.equal(optRes.headers.get('x-content-type-options'), 'nosniff');

  const { proxy, revoke } = Proxy.revocable({} as NextRequest, {});
  revoke();
  const revokedOptRes = await routeModule.OPTIONS(proxy);
  assert.equal(revokedOptRes.status, 204);
  assert.equal(revokedOptRes.headers.get('cache-control'), 'no-store');
  assert.equal(revokedOptRes.headers.get('x-content-type-options'), 'nosniff');
  const revokedRes = await routeModule.POST(proxy);
  assert.equal(revokedRes.status, 400);
  assert.equal(revokedRes.headers.get('cache-control'), 'no-store');
  assert.equal(revokedRes.headers.get('x-content-type-options'), 'nosniff');
});

test('isolates MAX_URL_LENGTH scheme check boundary, blank/overlong Sec-Fetch-Site rejection, specifications.category_slug fallback, and Object.prototype pollution immunity', async () => {
  resetItemViewTelemetryStateForTests();
  const SPEC_ONLY_ITEM_ID = '33333333-4444-4555-8666-777777777777';
  const denseCategories: Array<{ id: string; slug: string }> = [
    { id: PHONE_CAT_ID, slug: 'smartphones' },
    { id: LAPTOP_CAT_ID, slug: 'laptops' },
  ];

  const db = createMockAdminDb({
    categories: denseCategories,
    items: {
      [SPEC_ONLY_ITEM_ID]: {
        id: SPEC_ONLY_ITEM_ID,
        category_id: 'bbbbbbbb-0000-4000-8000-000000000099',
        status: 'published',
        metadata: {},
        specifications: { category_slug: 'tablets' },
      },
    },
  });

  // 1. Matching HTTPS Origin + explicit Host without X-Forwarded-Proto passes at exact MAX_URL_LENGTH (8192) and fails closed at 8193.
  const urlPrefix = `${ENDPOINT_URL}?pad=`;
  const exactLimitUrl = `${urlPrefix}${'a'.repeat(8_192 - urlPrefix.length)}`;
  assert.equal(exactLimitUrl.length, 8_192);
  const overLimitUrl = `${exactLimitUrl}a`;
  assert.equal(overLimitUrl.length, 8_193);

  const overLimitReq = new Request(overLimitUrl, {
    method: 'POST',
    headers: {
      Host: 'rate.vn',
      Origin: 'https://rate.vn',
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      'User-Agent': BROWSER_UA,
      'X-Forwarded-For': '198.51.100.201',
    },
    body: JSON.stringify({
      itemId: SPEC_ONLY_ITEM_ID,
      categorySlug: 'tablets',
    }),
  });
  const overLimitRes = await handleItemViewTelemetryPost(overLimitReq, {
    getAdminClient: () => db.adminClient,
  });
  assert.equal(overLimitRes.status, 403);

  const exactLimitReq = new Request(exactLimitUrl, {
    method: 'POST',
    headers: {
      Host: 'rate.vn',
      Origin: 'https://rate.vn',
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      'User-Agent': BROWSER_UA,
      'X-Forwarded-For': '198.51.100.204',
    },
    body: JSON.stringify({
      itemId: SPEC_ONLY_ITEM_ID,
      categorySlug: 'tablets',
    }),
  });
  const exactLimitRes = await handleItemViewTelemetryPost(exactLimitReq, {
    getAdminClient: () => db.adminClient,
  });
  assert.equal(exactLimitRes.status, 202);
  assert.deepEqual(await exactLimitRes.json(), {
    ok: true,
    data: { accepted: true },
  });
  db.rpcCalls.length = 0;

  // 2. Empty or overlong Sec-Fetch-Site headers fail closed (403).
  for (const badSecFetch of ['   ', 'x'.repeat(2_500)]) {
    const res = await handleItemViewTelemetryPost(
      buildBeaconRequest({
        secFetchSite: badSecFetch,
        ip: '198.51.100.202',
      }),
      { getAdminClient: () => db.adminClient }
    );
    assert.equal(res.status, 403);
  }

  // 3. Published item whose category_id is unmapped falls back to specifications.category_slug.
  const specFallbackRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({
      body: { itemId: SPEC_ONLY_ITEM_ID, categorySlug: 'tablets' },
      ip: '198.51.100.203',
    }),
    { getAdminClient: () => db.adminClient }
  );
  assert.equal(specFallbackRes.status, 202);
  assert.deepEqual(await specFallbackRes.json(), {
    ok: true,
    data: { accepted: true },
  });
  assert.deepEqual(db.rpcCalls, [
    {
      p_item_id: SPEC_ONLY_ITEM_ID,
      p_category_slug: 'tablets',
      p_delta: 1,
    },
  ]);

  // 4. Object.prototype.headers pollution cannot spoof headers on a plain empty object.
  const proto = Object.prototype as Record<string, unknown>;
  const prevDesc = Object.getOwnPropertyDescriptor(proto, 'headers');
  try {
    Object.defineProperty(proto, 'headers', {
      value: new Headers({ Origin: 'https://rate.vn' }),
      configurable: true,
      writable: true,
    });
    const pollutedRes = await handleItemViewTelemetryPost(
      {} as unknown as Request,
      { getAdminClient: () => db.adminClient }
    );
    assert.equal(pollutedRes.status, 400);
  } finally {
    if (prevDesc) {
      Object.defineProperty(proto, 'headers', prevDesc);
    } else {
      delete proto.headers;
    }
  }
});

test('enforces atomic cross-instance deduplication, 20/min client quota, and 60/min item burst cap under concurrent multi-instance races and fails closed when unavailable', async () => {
  resetItemViewTelemetryStateForTests();
  const prevDeploymentId = process.env.VERCEL_DEPLOYMENT_ID;
  process.env.VERCEL_DEPLOYMENT_ID = 'dpl_cross_instance_test_4171';

  try {
    const fixedNow = 1_760_000_010_000;
    const db = createMockAdminDb({
      now: () => fixedNow,
      rateLimitAsyncDelayMs: 3,
    });

    // Factory creating completely isolated serverless function instances (isolated L1 Maps,
    // isolated caches, isolated coalescers) sharing ONLY the PostgreSQL database.
    const makeIsolatedInstanceDeps = (customDb = db) => ({
      now: () => fixedNow,
      getAdminClient: () => customDb.adminClient,
      rateLimiter: new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
        maxBuckets: 100,
      }),
      deploymentLimiter: new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 600,
        maxBuckets: 4,
      }),
      deduplicator: new BoundedItemViewDeduplicator({
        windowMs: ITEM_VIEW_DEDUP_WINDOW_MS,
        maxEntries: 100,
      }),
      verificationCache: new ItemCategoryVerificationCache(),
      coalescer: new ItemViewWriteCoalescer(),
    });

    // 1. Concurrent cross-instance dedup race: 10 simultaneous requests for the same (IP, itemId)
    // across 10 independent serverless instances with async network delay -> EXACTLY 1 accepted, 9 duplicates!
    const concurrentDedupResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        handleItemViewTelemetryPost(
          buildBeaconRequest({ ip: '203.0.113.10' }),
          makeIsolatedInstanceDeps()
        )
      )
    );
    const concurrentDedupBodies = (await Promise.all(
      concurrentDedupResponses.map((res) => {
        assert.equal(res.status, 202);
        return res.json();
      })
    )) as Array<{ ok: boolean; data: { accepted: boolean; reason?: string } }>;
    assert.equal(
      concurrentDedupBodies.filter((b) => b.data.accepted === true).length,
      1
    );
    assert.equal(
      concurrentDedupBodies.filter(
        (b) => b.data.accepted === false && b.data.reason === 'duplicate'
      ).length,
      9
    );
    assert.equal(
      db.rpcCalls.reduce((sum, call) => sum + call.p_delta, 0),
      1
    );

    // 2. Concurrent cross-instance client 20/min quota race: 30 simultaneous browser requests
    // from the same IP across 30 separate instances -> EXACTLY 20 pass client quota, 10 rejected 429!
    const concurrentClientResponses = await Promise.all(
      Array.from({ length: 30 }, () =>
        handleItemViewTelemetryPost(
          buildBeaconRequest({ ip: '203.0.113.55' }),
          makeIsolatedInstanceDeps()
        )
      )
    );
    const client202Count = concurrentClientResponses.filter(
      (res) => res.status === 202
    ).length;
    const client429Responses = concurrentClientResponses.filter(
      (res) => res.status === 429
    );
    assert.equal(client202Count, ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS);
    assert.equal(client429Responses.length, 10);
    for (const r429 of client429Responses) {
      assert.equal(r429.headers.get('cache-control'), 'no-store');
      assert.ok(r429.headers.get('retry-after'));
      assert.equal(r429.headers.get('ratelimit-limit'), '20');
      assert.equal(r429.headers.get('ratelimit-policy'), '20;w=60');
    }

    // 3. Concurrent cross-instance per-item 60/min burst cap race: 75 simultaneous requests
    // from 75 distinct IPs for LAPTOP_ITEM_ID across 75 separate instances -> EXACTLY 60 persisted, 15 rejected 429!
    const concurrentItemResponses = await Promise.all(
      Array.from({ length: 75 }, (_, idx) =>
        handleItemViewTelemetryPost(
          buildBeaconRequest({
            ip: `198.51.200.${idx + 1}`,
            body: { itemId: LAPTOP_ITEM_ID, categorySlug: 'laptops' },
          }),
          makeIsolatedInstanceDeps()
        )
      )
    );
    const item202Count = concurrentItemResponses.filter(
      (res) => res.status === 202
    ).length;
    const item429Responses = concurrentItemResponses.filter(
      (res) => res.status === 429
    );
    assert.equal(item202Count, ITEM_VIEW_PER_ITEM_LIMIT_PER_MIN);
    assert.equal(item429Responses.length, 15);
    for (const r429 of item429Responses) {
      assert.equal(r429.headers.get('ratelimit-limit'), '60');
      assert.equal(r429.headers.get('ratelimit-policy'), '60;w=60');
    }
    const laptopPersistedViews = db.rpcCalls
      .filter((call) => call.p_item_id === LAPTOP_ITEM_ID)
      .reduce((sum, call) => sum + call.p_delta, 0);
    assert.equal(laptopPersistedViews, ITEM_VIEW_PER_ITEM_LIMIT_PER_MIN);

    // 4. Fail-closed checks:
    // 4a. Postgres consume_api_rate_limit failure -> 503 QUOTA_STORE_UNAVAILABLE.
    const failingRpcDb = createMockAdminDb({
      now: () => fixedNow,
      failRateLimitRpc: true,
    });
    const failedRpcRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '192.0.2.251' }),
      makeIsolatedInstanceDeps(failingRpcDb)
    );
    assert.equal(failedRpcRes.status, 503);
    assert.equal(failedRpcRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      ((await failedRpcRes.json()) as { code: string }).code,
      'QUOTA_STORE_UNAVAILABLE'
    );
    assert.equal(failingRpcDb.rpcCalls.length, 0);

    // 4b. Non-atomic store object (only get/set, missing atomic methods) -> 503 QUOTA_STORE_UNAVAILABLE.
    const nonAtomicStore = {
      get: async () => null,
      set: async () => undefined,
    } as unknown as ItemViewAtomicQuotaStore;
    const nonAtomicRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '192.0.2.252' }),
      {
        ...makeIsolatedInstanceDeps(),
        sharedQuotaStore: nonAtomicStore,
      }
    );
    assert.equal(nonAtomicRes.status, 503);
    assert.equal(
      ((await nonAtomicRes.json()) as { code: string }).code,
      'QUOTA_STORE_UNAVAILABLE'
    );

    // 4c. On Vercel (VERCEL=1), missing atomic RPC or null sharedQuotaStore fails closed with 503.
    const prevVercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    try {
      const noAtomicDb = createMockAdminDb({
        now: () => fixedNow,
        enableAtomicRateLimits: false,
      });
      const vercelMissingAtomicRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({
          ip: '192.0.2.253',
          extraHeaders: { 'x-vercel-forwarded-for': '192.0.2.253' },
        }),
        makeIsolatedInstanceDeps(noAtomicDb)
      );
      assert.equal(vercelMissingAtomicRes.status, 503);
      assert.equal(
        ((await vercelMissingAtomicRes.json()) as { code: string }).code,
        'QUOTA_STORE_UNAVAILABLE'
      );

      const vercelNullStoreRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({
          ip: '192.0.2.254',
          extraHeaders: { 'x-vercel-forwarded-for': '192.0.2.254' },
        }),
        {
          ...makeIsolatedInstanceDeps(),
          sharedQuotaStore: null,
        }
      );
      assert.equal(vercelNullStoreRes.status, 503);
      assert.equal(
        ((await vercelNullStoreRes.json()) as { code: string }).code,
        'QUOTA_STORE_UNAVAILABLE'
      );
    } finally {
      if (prevVercel === undefined) {
        delete process.env.VERCEL;
      } else {
        process.env.VERCEL = prevVercel;
      }
    }
  } finally {
    if (prevDeploymentId === undefined) {
      delete process.env.VERCEL_DEPLOYMENT_ID;
    } else {
      process.env.VERCEL_DEPLOYMENT_ID = prevDeploymentId;
    }
  }
});

test('releases both local and shared atomic dedup claims when getAdminClient, schema, or coalescer throws before persistence and enforces trusted Vercel IP header', async () => {
  resetItemViewTelemetryStateForTests();
  const db = createMockAdminDb();
  const deduplicator = new BoundedItemViewDeduplicator({
    windowMs: ITEM_VIEW_DEDUP_WINDOW_MS,
    maxEntries: 100,
  });

  // 1. Thrown getAdminClient(), schema(), or coalescer.record() rolls back local + shared dedup claims.
  let throwMode: 'factory' | 'schema' | 'coalescer' | 'none' = 'factory';
  const throwingCoalescer = new ItemViewWriteCoalescer();
  const realRecord = throwingCoalescer.record.bind(throwingCoalescer);
  throwingCoalescer.record = async (rateSchema, itemId, categorySlug) => {
    if (throwMode === 'coalescer') {
      throw new Error(
        'Unexpected write coalescer crash after shared dedup claim'
      );
    }
    return realRecord(rateSchema, itemId, categorySlug);
  };

  const makeDeps = () => ({
    deduplicator,
    coalescer: throwingCoalescer,
    getAdminClient: (): ItemViewAdminClient => {
      if (throwMode === 'factory') {
        throw new Error('Admin client factory exploded');
      }
      if (throwMode === 'schema') {
        return {
          ...db.adminClient,
          schema: () => {
            throw new Error('Schema binding exploded');
          },
        };
      }
      return db.adminClient;
    },
  });

  const factoryThrowRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '203.0.113.77' }),
    makeDeps()
  );
  assert.equal(factoryThrowRes.status, 500);
  assert.equal(factoryThrowRes.headers.get('cache-control'), 'no-store');

  throwMode = 'schema';
  const schemaThrowRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '203.0.113.77' }),
    makeDeps()
  );
  assert.equal(schemaThrowRes.status, 500);

  throwMode = 'coalescer';
  const coalescerThrowRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '203.0.113.77' }),
    makeDeps()
  );
  assert.equal(coalescerThrowRes.status, 500);

  // Recovery across BOTH same instance and a second instance: same network + item must NOT be marked duplicate!
  throwMode = 'none';
  const recoveredRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '203.0.113.77' }),
    {
      ...makeDeps(),
      deduplicator: new BoundedItemViewDeduplicator(),
    }
  );
  assert.equal(recoveredRes.status, 202);
  assert.deepEqual(await recoveredRes.json(), {
    ok: true,
    data: { accepted: true },
  });
  assert.equal(db.rpcCalls.length, 1);

  // 2. On Vercel (VERCEL=1), spoofed X-Forwarded-For / X-Real-IP cannot rotate client buckets.
  const prevVercel = process.env.VERCEL;
  process.env.VERCEL = '1';
  try {
    const reqSpoofA = new Request(ENDPOINT_URL, {
      method: 'POST',
      headers: {
        Origin: 'https://rate.vn',
        'x-vercel-forwarded-for': '198.51.100.9',
        'x-forwarded-for': '10.0.0.1',
        'x-real-ip': '10.0.0.1',
      },
    });
    const reqSpoofB = new Request(ENDPOINT_URL, {
      method: 'POST',
      headers: {
        Origin: 'https://rate.vn',
        'x-vercel-forwarded-for': '198.51.100.9',
        'x-forwarded-for': '10.0.0.2',
        'x-real-ip': '10.0.0.2',
      },
    });
    const salt = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
    assert.equal(
      extractHashedClientRateKey(reqSpoofA, salt, 1_760_000_000_000),
      extractHashedClientRateKey(reqSpoofB, salt, 1_760_000_000_000)
    );
  } finally {
    if (prevVercel === undefined) {
      delete process.env.VERCEL;
    } else {
      process.env.VERCEL = prevVercel;
    }
  }
});

test('every item-view 429 bucket emits matching RateLimit-Limit and RateLimit-Policy (DOS/Rate#6705)', async () => {
  const fixedNow = 1_760_000_000_000;
  const assertRateLimit429Headers = (
    res: Response,
    expectedLimit: number,
    expectedWindowSeconds: number,
    label: string
  ) => {
    assert.equal(res.status, 429, `${label}: status`);
    assert.equal(
      res.headers.get('ratelimit-limit'),
      String(expectedLimit),
      `${label}: RateLimit-Limit`
    );
    assert.equal(
      res.headers.get('ratelimit-remaining'),
      '0',
      `${label}: RateLimit-Remaining`
    );
    assert.equal(
      res.headers.get('ratelimit-policy'),
      `${expectedLimit};w=${expectedWindowSeconds}`,
      `${label}: RateLimit-Policy`
    );
    assert.ok(
      res.headers
        .get('access-control-expose-headers')
        ?.includes('RateLimit-Policy'),
      `${label}: Access-Control-Expose-Headers includes RateLimit-Policy`
    );
  };

  // 1. Default localClient bucket: 20;w=60
  resetItemViewTelemetryStateForTests();
  const dbLocal = createMockAdminDb({ now: () => fixedNow });
  for (let i = 0; i < ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS; i += 1) {
    const okRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '198.51.100.10' }),
      { now: () => fixedNow, getAdminClient: () => dbLocal.adminClient }
    );
    assert.equal(okRes.status, 202);
  }
  const localClient429 = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.10' }),
    { now: () => fixedNow, getAdminClient: () => dbLocal.adminClient }
  );
  assertRateLimit429Headers(
    localClient429,
    ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
    60,
    'localClient default 20/min'
  );

  // 2. Default localDeployment bucket (with shared store): 600;w=60
  resetItemViewTelemetryStateForTests();
  const dbDeploy = createMockAdminDb({ now: () => fixedNow });
  const alwaysAllowSharedStore: ItemViewAtomicQuotaStore = {
    consumeLimit: async (_key, ttlMs) => ({
      totalHits: 1,
      timeToExpireSec: Math.ceil(ttlMs / 1_000),
      isBlocked: false,
      timeToBlockExpireSec: 0,
    }),
    acquireDedup: async (_key, ttlMs) => ({
      kind: 'acquired',
      timeToExpireSec: Math.ceil(ttlMs / 1_000),
    }),
    releaseDedup: async () => undefined,
  };
  for (let i = 0; i < ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN; i += 1) {
    const ip = `10.${Math.floor(i / 250)}.${i % 250}.1`;
    const okRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip }),
      {
        now: () => fixedNow,
        getAdminClient: () => dbDeploy.adminClient,
        sharedQuotaStore: alwaysAllowSharedStore,
      }
    );
    assert.equal(okRes.status, 202);
  }
  const localDeploy429 = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.250' }),
    {
      now: () => fixedNow,
      getAdminClient: () => dbDeploy.adminClient,
      sharedQuotaStore: alwaysAllowSharedStore,
    }
  );
  assertRateLimit429Headers(
    localDeploy429,
    ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN,
    60,
    'localDeployment default 600/min'
  );

  // 3. Degraded localDeployment bucket (sharedQuotaStore: null): 120;w=60
  resetItemViewTelemetryStateForTests();
  const dbDegraded = createMockAdminDb({
    now: () => fixedNow,
    enableAtomicRateLimits: false,
  });
  for (let i = 0; i < ITEM_VIEW_DEGRADED_INSTANCE_LIMIT_PER_MIN; i += 1) {
    const ip = `192.0.2.${(i % 250) + 1}`;
    const okRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip }),
      {
        now: () => fixedNow,
        getAdminClient: () => dbDegraded.adminClient,
        sharedQuotaStore: null,
      }
    );
    assert.equal(okRes.status, 202);
  }
  const degradedDeploy429 = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.251' }),
    {
      now: () => fixedNow,
      getAdminClient: () => dbDegraded.adminClient,
      sharedQuotaStore: null,
    }
  );
  assertRateLimit429Headers(
    degradedDeploy429,
    ITEM_VIEW_DEGRADED_INSTANCE_LIMIT_PER_MIN,
    60,
    'localDeployment degraded 120/min'
  );

  // 4. Shared quota buckets: client 20;w=60, globalMin 600;w=60, globalDay 200000;w=86400
  const makeBlockedSharedStore = (
    blockedKey: string,
    blockExpireSec: number
  ): ItemViewAtomicQuotaStore => ({
    consumeLimit: async (key, ttlMs, limit) => {
      if (key === blockedKey) {
        return {
          totalHits: limit + 1,
          timeToExpireSec: Math.ceil(ttlMs / 1_000),
          isBlocked: true,
          timeToBlockExpireSec: blockExpireSec,
        };
      }
      return {
        totalHits: 1,
        timeToExpireSec: Math.ceil(ttlMs / 1_000),
        isBlocked: false,
        timeToBlockExpireSec: 0,
      };
    },
    acquireDedup: async (_key, ttlMs) => ({
      kind: 'acquired',
      timeToExpireSec: Math.ceil(ttlMs / 1_000),
    }),
    releaseDedup: async () => undefined,
  });

  const sharedClientStore = makeBlockedSharedStore('rate:iv:client:abc', 42);
  const sharedClientResult = await checkItemViewSharedQuotas(
    'abc',
    sharedClientStore
  );
  assert.deepEqual(sharedClientResult, {
    allowed: false,
    limit: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
    remaining: 0,
    resetSeconds: 42,
    windowSeconds: 60,
  });
  const sharedClientPrefixStore: ItemViewAtomicQuotaStore = {
    consumeLimit: async (key, ttlMs, limit) => {
      if (key.startsWith('rate:iv:client:')) {
        return {
          totalHits: limit + 1,
          timeToExpireSec: Math.ceil(ttlMs / 1_000),
          isBlocked: true,
          timeToBlockExpireSec: 42,
        };
      }
      return {
        totalHits: 1,
        timeToExpireSec: Math.ceil(ttlMs / 1_000),
        isBlocked: false,
        timeToBlockExpireSec: 0,
      };
    },
    acquireDedup: async (_key, ttlMs) => ({
      kind: 'acquired',
      timeToExpireSec: Math.ceil(ttlMs / 1_000),
    }),
    releaseDedup: async () => undefined,
  };
  resetItemViewTelemetryStateForTests();
  const sharedClient429 = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.76' }),
    {
      now: () => fixedNow,
      getAdminClient: () =>
        createMockAdminDb({ now: () => fixedNow }).adminClient,
      sharedQuotaStore: sharedClientPrefixStore,
    }
  );
  assertRateLimit429Headers(
    sharedClient429,
    ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
    60,
    'shared client 20/min'
  );
  assert.equal(sharedClient429.headers.get('retry-after'), '42');

  const sharedGlobalMinStore = makeBlockedSharedStore('rate:iv:global:min', 37);
  const sharedGlobalMinResult = await checkItemViewSharedQuotas(
    'abc',
    sharedGlobalMinStore
  );
  assert.deepEqual(sharedGlobalMinResult, {
    allowed: false,
    limit: ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN,
    remaining: 0,
    resetSeconds: 37,
    windowSeconds: 60,
  });
  resetItemViewTelemetryStateForTests();
  const sharedGlobalMin429 = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.77' }),
    {
      now: () => fixedNow,
      getAdminClient: () =>
        createMockAdminDb({ now: () => fixedNow }).adminClient,
      sharedQuotaStore: sharedGlobalMinStore,
    }
  );
  assertRateLimit429Headers(
    sharedGlobalMin429,
    ITEM_VIEW_DEPLOYMENT_LIMIT_PER_MIN,
    60,
    'shared globalMin 600/min'
  );
  assert.equal(sharedGlobalMin429.headers.get('retry-after'), '37');

  const sharedGlobalDayStore = makeBlockedSharedStore(
    'rate:iv:global:day',
    3_600
  );
  const sharedGlobalDayResult = await checkItemViewSharedQuotas(
    'abc',
    sharedGlobalDayStore
  );
  assert.deepEqual(sharedGlobalDayResult, {
    allowed: false,
    limit: ITEM_VIEW_GLOBAL_DAILY_LIMIT,
    remaining: 0,
    resetSeconds: 3_600,
    windowSeconds: 86_400,
  });
  resetItemViewTelemetryStateForTests();
  const sharedGlobalDay429 = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.78' }),
    {
      now: () => fixedNow,
      getAdminClient: () =>
        createMockAdminDb({ now: () => fixedNow }).adminClient,
      sharedQuotaStore: sharedGlobalDayStore,
    }
  );
  assertRateLimit429Headers(
    sharedGlobalDay429,
    ITEM_VIEW_GLOBAL_DAILY_LIMIT,
    86_400,
    'shared globalDay 200000/day'
  );
  assert.equal(sharedGlobalDay429.headers.get('retry-after'), '3600');

  // 5. Shared per-item bucket: 60;w=60
  const perItemBlockedStore = makeBlockedSharedStore(
    `rate:iv:item:${PHONE_ITEM_ID}`,
    25
  );
  resetItemViewTelemetryStateForTests();
  const perItem429 = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '198.51.100.79' }),
    {
      now: () => fixedNow,
      getAdminClient: () =>
        createMockAdminDb({ now: () => fixedNow }).adminClient,
      sharedQuotaStore: perItemBlockedStore,
    }
  );
  assertRateLimit429Headers(
    perItem429,
    ITEM_VIEW_PER_ITEM_LIMIT_PER_MIN,
    60,
    'shared per-item 60/min'
  );
  assert.equal(perItem429.headers.get('retry-after'), '25');
});
