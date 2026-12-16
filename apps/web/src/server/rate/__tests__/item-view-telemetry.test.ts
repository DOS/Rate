import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  BoundedItemViewDeduplicator,
  ITEM_VIEW_CALLS_METRIC,
  ITEM_VIEW_DEDUP_WINDOW_MS,
  ITEM_VIEW_DURATION_METRIC,
  ITEM_VIEW_PER_ITEM_LIMIT_PER_MIN,
  ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
  ItemCategoryVerificationCache,
  ItemViewWriteCoalescer,
  extractHashedClientRateKey,
  handleItemViewTelemetryOptions,
  handleItemViewTelemetryPost,
  resetItemViewTelemetryStateForTests,
  type ItemViewAdminClient,
  type ItemViewQuotaCacheStore,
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
  const rpcCalls: Array<{
    p_item_id: string;
    p_category_slug: string;
    p_delta: number;
  }> = [];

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

  const adminClient: ItemViewAdminClient = {
    schema: (name) => {
      assert.equal(name, 'rate');
      return rateSchema;
    },
  };

  return {
    adminClient,
    rpcCalls,
    getItemReads: () => itemReads,
    getCategoryReads: () => categoryReads,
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

  // Invalid JSON -> 400
  const badJsonRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({ rawBody: '{"itemId":' }),
    { getAdminClient: () => db.adminClient }
  );
  assert.equal(badJsonRes.status, 400);
  assert.equal(badJsonRes.headers.get('cache-control'), 'no-store');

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
  assert.equal(db.rpcCalls.length, 0);
});

test('per-network+item 15-minute cooldown deduplicates sequential and concurrent views while hashing client IPs with zero PII', async () => {
  resetItemViewTelemetryStateForTests();
  const db = createMockAdminDb();
  let nowMs = 1_700_000_000_000;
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
  assert.ok(limited.headers.get('retry-after'));
  assert.equal(limited.headers.get('ratelimit-remaining'), '0');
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
});

test('route.ts exports OPTIONS and POST with force-dynamic and handles revoked Proxies safely', async () => {
  assert.equal(routeModule.dynamic, 'force-dynamic');
  assert.equal(routeModule.runtime, 'nodejs');

  const optRes = await routeModule.OPTIONS(
    new NextRequest(ENDPOINT_URL, {
      method: 'OPTIONS',
      headers: { Origin: 'https://rate.vn' },
    })
  );
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('cache-control'), 'no-store');

  const { proxy, revoke } = Proxy.revocable({} as NextRequest, {});
  revoke();
  const revokedOptRes = await routeModule.OPTIONS(proxy);
  assert.equal(revokedOptRes.status, 204);
  assert.equal(revokedOptRes.headers.get('cache-control'), 'no-store');
  const revokedRes = await routeModule.POST(proxy);
  assert.equal(revokedRes.status, 400);
  assert.equal(revokedRes.headers.get('cache-control'), 'no-store');
});

test('isolates MAX_URL_LENGTH scheme check boundary, blank/overlong Sec-Fetch-Site rejection, specifications.category_slug fallback, and Object.prototype pollution immunity', async () => {
  resetItemViewTelemetryStateForTests();
  const SPEC_ONLY_ITEM_ID = '33333333-4444-4555-8666-777777777777';
  const sparseCategories: Array<{ id: string; slug: string }> = [];
  sparseCategories[0] = { id: PHONE_CAT_ID, slug: 'smartphones' };
  // Sparse hole at index 1 must never be read from Array.prototype.
  sparseCategories[2] = { id: LAPTOP_CAT_ID, slug: 'laptops' };

  const db = createMockAdminDb({
    categories: sparseCategories,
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

function createInMemorySharedQuotaStore(): ItemViewQuotaCacheStore & {
  readonly entries: Map<string, unknown>;
} {
  const entries = new Map<string, unknown>();
  return {
    entries,
    get: async (key) => entries.get(key) ?? null,
    set: async (key, value) => {
      entries.set(key, value);
    },
    delete: async (key) => {
      entries.delete(key);
    },
  };
}

test('persists client rate limits, 15-minute deduplication, and per-item burst caps across separate function instances and fails closed when shared store fails', async () => {
  resetItemViewTelemetryStateForTests();
  const prevDeploymentId = process.env.VERCEL_DEPLOYMENT_ID;
  process.env.VERCEL_DEPLOYMENT_ID = 'dpl_cross_instance_test_4171';

  try {
    const db = createMockAdminDb();
    const sharedStore = createInMemorySharedQuotaStore();
    const fixedNow = 1_760_000_010_000;

    // Simulate two independent serverless isolates with isolated local Maps.
    const makeInstanceDeps = () => ({
      now: () => fixedNow,
      getAdminClient: () => db.adminClient,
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
      sharedQuotaStore: sharedStore,
    });

    const instanceA = makeInstanceDeps();
    const instanceB = makeInstanceDeps();

    // 1. View recorded on Instance A is deduplicated on Instance B within 15 minutes!
    const firstOnA = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '203.0.113.10' }),
      instanceA
    );
    assert.equal(firstOnA.status, 202);
    assert.deepEqual(await firstOnA.json(), {
      ok: true,
      data: { accepted: true },
    });
    assert.equal(db.rpcCalls.length, 1);

    const repeatOnB = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '203.0.113.10' }),
      instanceB
    );
    assert.equal(repeatOnB.status, 202);
    assert.deepEqual(await repeatOnB.json(), {
      ok: true,
      data: { accepted: false, reason: 'duplicate' },
    });
    assert.equal(db.rpcCalls.length, 1);

    // 2. Per-client 20 req/min limit holds across Instance A + Instance B (10 on A + 10 on B -> 21st on B returns 429).
    for (let i = 0; i < 10; i += 1) {
      const resA = await handleItemViewTelemetryPost(
        buildBeaconRequest({
          ip: '203.0.113.55',
          userAgent: 'Googlebot/2.1 (+http://www.google.com/bot.html)',
        }),
        instanceA
      );
      assert.equal(resA.status, 202);
    }
    for (let i = 0; i < 10; i += 1) {
      const resB = await handleItemViewTelemetryPost(
        buildBeaconRequest({
          ip: '203.0.113.55',
          userAgent: 'Googlebot/2.1 (+http://www.google.com/bot.html)',
        }),
        instanceB
      );
      assert.equal(resB.status, 202);
    }
    const overClientAcrossInstances = await handleItemViewTelemetryPost(
      buildBeaconRequest({
        ip: '203.0.113.55',
        userAgent: 'Googlebot/2.1 (+http://www.google.com/bot.html)',
      }),
      instanceB
    );
    assert.equal(overClientAcrossInstances.status, 429);
    assert.equal(
      overClientAcrossInstances.headers.get('cache-control'),
      'no-store'
    );

    // 3. Per-item 60/min cap across distributed IPs across instances prevents flooding a single item/category.
    for (let i = 2; i <= ITEM_VIEW_PER_ITEM_LIMIT_PER_MIN; i += 1) {
      const targetInstance = i % 2 === 0 ? instanceA : instanceB;
      const res = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip: `198.51.100.${i}` }),
        targetInstance
      );
      assert.equal(res.status, 202);
    }
    const overItemCapRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '192.0.2.250' }),
      instanceB
    );
    assert.equal(overItemCapRes.status, 429);
    assert.equal(overItemCapRes.headers.get('cache-control'), 'no-store');

    // 4. Configured shared store failure fails closed with 503 QUOTA_STORE_UNAVAILABLE.
    const failingStore: ItemViewQuotaCacheStore = {
      get: async () => {
        throw new Error('Runtime cache timeout');
      },
      set: async () => {
        throw new Error('Runtime cache timeout');
      },
    };
    const failedStoreRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '192.0.2.251' }),
      {
        ...makeInstanceDeps(),
        sharedQuotaStore: failingStore,
      }
    );
    assert.equal(failedStoreRes.status, 503);
    assert.equal(failedStoreRes.headers.get('cache-control'), 'no-store');
    const failedStoreBody = (await failedStoreRes.json()) as {
      ok: boolean;
      code: string;
    };
    assert.equal(failedStoreBody.ok, false);
    assert.equal(failedStoreBody.code, 'QUOTA_STORE_UNAVAILABLE');
  } finally {
    if (prevDeploymentId === undefined) {
      delete process.env.VERCEL_DEPLOYMENT_ID;
    } else {
      process.env.VERCEL_DEPLOYMENT_ID = prevDeploymentId;
    }
  }
});

test('releases both local and shared dedup claims when getAdminClient or schema throws before persistence and enforces trusted Vercel IP header', async () => {
  resetItemViewTelemetryStateForTests();
  const db = createMockAdminDb();
  const sharedStore = createInMemorySharedQuotaStore();
  const deduplicator = new BoundedItemViewDeduplicator({
    windowMs: ITEM_VIEW_DEDUP_WINDOW_MS,
    maxEntries: 100,
  });

  // 1. Thrown getAdminClient() returns 500 AND rolls back local + shared dedup claims.
  let throwMode: 'factory' | 'schema' | 'none' = 'factory';
  const makeDeps = () => ({
    deduplicator,
    sharedQuotaStore: sharedStore,
    getAdminClient: (): ItemViewAdminClient => {
      if (throwMode === 'factory') {
        throw new Error('Admin client factory exploded');
      }
      if (throwMode === 'schema') {
        return {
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

  // Recovery: same network + item must NOT be marked duplicate after pre-write throws!
  throwMode = 'none';
  const recoveredRes = await handleItemViewTelemetryPost(
    buildBeaconRequest({ ip: '203.0.113.77' }),
    makeDeps()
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
