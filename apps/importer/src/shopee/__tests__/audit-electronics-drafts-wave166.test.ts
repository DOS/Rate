/**
 * DOS/Rate#5612 (Wave 166): Hardening tests for audit-electronics-drafts.ts:
 * - Fail-closed PostgREST response envelopes (non-plain/null/array, bad HTTP statuses,
 *   non-array/null data, throwing/write-only data/error/status accessors, omitted
 *   status/error mock preservation, prototype pollution resistance).
 * - Sparse-array O(present keys) enumeration via Object.getOwnPropertyNames up to
 *   2_000_000 items while skipping holes, non-plain rows, unsafe-key IDs, throwing
 *   getters, and non-canonical keys.
 * - Whitespace and lone-surrogate rejection in createAuditSupabaseClientFromEnv and
 *   parseAuditArgs category slugs.
 * - Guarded pathToFileURL (isDirectCliEntry) and dotenv.config (loadAuditDotenv), plus
 *   safe fatal error formatting and secret redaction (JWTs, Bearer, apikey, URL creds,
 *   poisoned toString, Object.create(null), revoked Proxy).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FlagshipDeviceSeed } from '../flagship-seed-data.js';
import {
  MAX_PAGES,
  MAX_SUPABASE_ANON_KEY_LENGTH,
  MAX_THENABLE_DEPTH,
  createAuditSupabaseClientFromEnv,
  explainDraft,
  formatFatalErrorMessage,
  isDirectCliEntry,
  loadAuditDotenv,
  loadDrafts,
  parseAuditArgs,
  readSupabaseResponse,
  redactSecrets,
  summarizeDraftAudit,
  type DraftAuditInput,
  type DraftAuditRow,
} from '../jobs/audit-electronics-drafts.js';
import {
  SOURCED_SEED_SETS,
  isSourcedSeedModelKey,
  type PublishListing,
} from '../publish-predicate.js';
import type { RateSupabaseClient } from '../types.js';

const BASE_SEED = SOURCED_SEED_SETS.flat().find(
  s => s.categorySlug === 'smartphones' && s.images.length > 0 && isSourcedSeedModelKey(s.model_key)
) as FlagshipDeviceSeed;

function makeSeed(model_key: string, over: Partial<FlagshipDeviceSeed> = {}): FlagshipDeviceSeed {
  return { ...BASE_SEED, model_key, ...over };
}

function makeListing(platform: string, price = 10_000_000): PublishListing {
  return {
    platform,
    price_current: price,
    currency: 'VND',
    availability: 'in_stock',
    stock: null,
    origin: null,
  };
}

function makeDraft(model_key: string, over: Partial<DraftAuditInput> = {}): DraftAuditInput {
  return {
    model_key,
    category_slug: 'smartphones',
    images: BASE_SEED.images,
    slug: BASE_SEED.slug,
    category_id: 'cat-smartphones',
    thumbnail: BASE_SEED.images[0]!,
    specifications: BASE_SEED.specifications,
    listings: [makeListing('fptshop'), makeListing('hoanghamobile')],
    ...over,
  };
}

function makeFakeJwt(): string {
  return ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJyb2xlIjoiYW5vbiJ9', 'sigToken_123456'].join(
    '.'
  );
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${key} exploded`);
    },
  });
  return target;
}

function withWriteOnlyAccessor<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    set() {
      // Write-only property.
    },
  });
  return target;
}

interface QueryOp {
  table: string;
  gtFilter?: [string, unknown];
  limitN?: number;
}

function makeMockClient(handler: (op: QueryOp) => unknown): RateSupabaseClient {
  const buildChain = (table: string, gtFilter?: [string, unknown], limitN?: number) => {
    const chain = {
      select: () => buildChain(table, gtFilter, limitN),
      eq: () => buildChain(table, gtFilter, limitN),
      in: () => buildChain(table, gtFilter, limitN),
      gt: (col: string, val: unknown) => buildChain(table, [col, val], limitN),
      order: () => buildChain(table, gtFilter, limitN),
      limit: (n: number) => handler({ table, gtFilter, limitN: n }),
    };
    return chain;
  };
  return {
    from(table: string) {
      return buildChain(table);
    },
  } as unknown as RateSupabaseClient;
}

async function withPollutedStatusAndError<T>(fn: () => Promise<T> | T): Promise<T> {
  const keys = ['status', 'statusText', 'error', 'data'] as const;
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  try {
    Object.defineProperty(Object.prototype, 'status', {
      value: 500,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'statusText', {
      value: 'Polluted Error',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'error', {
      value: { message: 'polluted proto error' },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'data', {
      value: [{ id: 'polluted' }],
      configurable: true,
      writable: true,
    });
    return await fn();
  } finally {
    for (const key of keys) {
      const desc = prev.get(key);
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
  }
}

test('readSupabaseResponse fails closed on malformed envelopes, bad HTTP statuses, non-array data, and throwing accessors while preserving mock omissions', async () => {
  // 1. Non-plain / null / primitive / array / class-instance / own-__proto__ / revoked Proxy envelopes fail closed.
  class CustomEnvelope {
    data = [];
    error = null;
  }
  const revoked = Proxy.revocable({ data: [], error: null }, {});
  revoked.revoke();
  const protoKeyEnvelope = JSON.parse('{"__proto__":{"polluted":true},"data":[]}') as unknown;

  for (const badEnvelope of [
    null,
    undefined,
    'ok',
    200,
    true,
    [],
    [{ id: '1' }],
    new Date(),
    new Map(),
    new CustomEnvelope(),
    protoKeyEnvelope,
    revoked.proxy,
  ]) {
    const res = readSupabaseResponse(badEnvelope);
    assert.equal(res.data, null);
    assert.match(res.errorMessage ?? '', /malformed response envelope/);
  }

  // 2. Bad HTTP statuses fail closed.
  for (const badStatus of [0, -1, 100, 199, 204, 205, 300, 301, 400, 401, 403, 404, 500, 503]) {
    const res = readSupabaseResponse({ data: [], error: null, status: badStatus });
    assert.equal(res.data, null);
    assert.match(res.errorMessage ?? '', new RegExp(`HTTP status ${badStatus}`));
  }
  for (const invalidStatus of [
    -0,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    200.5,
    '200',
    null,
    true,
    {},
  ]) {
    const res = readSupabaseResponse({ data: [], error: null, status: invalidStatus });
    assert.equal(res.data, null);
    assert.match(res.errorMessage ?? '', /invalid HTTP status/);
  }

  const throwingStatusRes = readSupabaseResponse(
    withThrowingGetter({ data: [], error: null }, 'status')
  );
  assert.equal(throwingStatusRes.data, null);
  assert.match(throwingStatusRes.errorMessage ?? '', /status getter threw/);

  const writeOnlyStatusRes = readSupabaseResponse(
    withWriteOnlyAccessor({ data: [], error: null }, 'status')
  );
  assert.equal(writeOnlyStatusRes.data, null);
  assert.match(writeOnlyStatusRes.errorMessage ?? '', /write-only accessor/);

  // 3. Valid HTTP statuses and omitted status/error in mocks succeed, even under prototype pollution.
  await withPollutedStatusAndError(() => {
    for (const validEnvelope of [
      { data: [] },
      { data: [{ id: '1' }], error: null },
      { data: [{ id: '1' }], status: 200 },
      { data: [{ id: '1' }], error: null, status: 206 },
      Object.assign(Object.create(null) as object, { data: [{ id: '1' }] }),
    ]) {
      const res = readSupabaseResponse(validEnvelope);
      assert.equal(res.errorMessage, null);
      assert.ok(Array.isArray(res.data));
    }
  });

  // 4. Non-array / null / omitted data when error is absent fails closed.
  for (const badData of [null, undefined, {}, '[]', 123, true]) {
    const res = readSupabaseResponse({ data: badData, error: null, status: 200 });
    assert.equal(res.data, null);
    assert.match(res.errorMessage ?? '', /non-array data/);
  }
  const omittedDataRes = readSupabaseResponse({ error: null, status: 200 });
  assert.equal(omittedDataRes.data, null);
  assert.match(omittedDataRes.errorMessage ?? '', /non-array data \(undefined\)/);

  // 5. Throwing and write-only data/error getters fail closed.
  const throwingDataRes = readSupabaseResponse(withThrowingGetter({ error: null }, 'data'));
  assert.equal(throwingDataRes.data, null);
  assert.match(throwingDataRes.errorMessage ?? '', /data getter threw/);

  const writeOnlyDataRes = readSupabaseResponse(withWriteOnlyAccessor({ error: null }, 'data'));
  assert.equal(writeOnlyDataRes.data, null);
  assert.match(writeOnlyDataRes.errorMessage ?? '', /write-only accessor/);

  const throwingErrorRes = readSupabaseResponse(withThrowingGetter({ data: [] }, 'error'));
  assert.equal(throwingErrorRes.data, null);
  assert.equal(throwingErrorRes.errorMessage, 'unknown error');

  const writeOnlyErrorRes = readSupabaseResponse(withWriteOnlyAccessor({ data: [] }, 'error'));
  assert.equal(writeOnlyErrorRes.data, null);
  assert.match(writeOnlyErrorRes.errorMessage ?? '', /write-only accessor/);

  // 6. Unexpected primitive error values and secret-bearing error strings fail closed and redact secrets.
  for (const primErr of [false, true, 0, 42, 1n, Symbol('err')]) {
    const res = readSupabaseResponse({ data: [], error: primErr });
    assert.equal(res.data, null);
    assert.match(res.errorMessage ?? '', /unexpected error value/);
  }
  const jwt = makeFakeJwt();
  const secretErrRes = readSupabaseResponse({
    data: null,
    error: { message: `denied Bearer ${jwt} apikey=secret_token_999` },
  });
  assert.equal(secretErrRes.data, null);
  assert.ok(!(secretErrRes.errorMessage ?? '').includes(jwt));
  assert.ok(!(secretErrRes.errorMessage ?? '').includes('secret_token_999'));
  assert.match(secretErrRes.errorMessage ?? '', /\[REDACTED\]/);

  // 7. End-to-end through loadDrafts: malformed envelopes, bad HTTP status, null data, and throwing data getter reject.
  for (const badResponse of [
    null,
    [],
    new Date(),
    { data: [], status: 500 },
    { data: [], status: 204 },
    { data: [], status: 205 },
    { data: [], status: 100 },
    { data: [], status: 0 },
    { data: [], status: 302 },
    { data: [], status: Number.NaN },
    { data: null, error: null },
    { data: { rows: [] }, error: null },
    withThrowingGetter({ error: null }, 'data'),
    withThrowingGetter({ data: [] }, 'status'),
  ]) {
    const client = makeMockClient(() => Promise.resolve(badResponse));
    await assert.rejects(() => loadDrafts(client, ['smartphones']), /Failed to read categories:/);
  }
});

test('loadDrafts bounds custom thenables and max pagination depth', async () => {
  // 1. Deeply nested thenable beyond MAX_THENABLE_DEPTH fails closed.
  const makeNestedThenable = (depth: number): unknown => {
    if (depth === 0) return { data: [], error: null };
    return {
      then(onFulfilled: (v: unknown) => void) {
        onFulfilled(makeNestedThenable(depth - 1));
      },
    };
  };
  const deepClient = makeMockClient(() => makeNestedThenable(MAX_THENABLE_DEPTH + 2));
  await assert.rejects(
    () => loadDrafts(deepClient, ['smartphones']),
    /query thenable nesting exceeded maximum depth/
  );

  // 2. Throwing and write-only `then` accessors fail closed.
  const throwingThenClient = makeMockClient(() => withThrowingGetter({}, 'then'));
  await assert.rejects(
    () => loadDrafts(throwingThenClient, ['smartphones']),
    /getter then exploded/
  );

  const writeOnlyThenClient = makeMockClient(() => withWriteOnlyAccessor({}, 'then'));
  await assert.rejects(
    () => loadDrafts(writeOnlyThenClient, ['smartphones']),
    /write-only accessor/
  );

  // 3. Double-settling thenable ignores second settle call.
  const doubleSettleClient = makeMockClient(op => ({
    then(onFulfilled: (v: unknown) => void, onRejected: (e: unknown) => void) {
      onFulfilled({
        data:
          op.table === 'categories' && !op.gtFilter
            ? [{ id: 'cat-smartphones', slug: 'smartphones' }]
            : [],
        error: null,
      });
      onRejected(new Error('late rejection must be ignored'));
    },
  }));
  const loaded = await loadDrafts(doubleSettleClient, ['smartphones']);
  assert.equal(loaded.categoryIds.get('smartphones'), 'cat-smartphones');

  // 4. Pagination exceeding MAX_PAGES fails closed even when total row count is below 2_000_000.
  let pageNum = 0;
  const manySmallPagesClient = makeMockClient(op => {
    if (op.table !== 'categories') return Promise.resolve({ data: [], error: null });
    pageNum += 1;
    return Promise.resolve({
      data: [{ id: `cat-${String(pageNum).padStart(6, '0')}`, slug: 'smartphones' }],
      error: null,
    });
  });
  await assert.rejects(
    () => loadDrafts(manySmallPagesClient, ['smartphones']),
    new RegExp(`exceeded maximum page limit \\(${MAX_PAGES}\\)`)
  );
});

test('denseArrayElements enumerates 2_000_000-length sparse arrays via own canonical keys without O(N) scan while skipping holes, bad rows, throwing getters, and non-canonical keys', async () => {
  const categoryIds = new Map([['smartphones', 'cat-smartphones']]);
  const startMs = Date.now();

  // 1. 2_000_000-length sparse arrays in explainDraft and summarizeDraftAudit finish quickly.
  const sparseSourced = new Array<FlagshipDeviceSeed>(2_000_000);
  sparseSourced[1_999_999] = makeSeed('acme:sparse2m:128gb');

  const sparseListings = new Array<PublishListing>(2_000_000);
  sparseListings[0] = new Date() as unknown as PublishListing;
  Object.defineProperty(sparseListings, 10, {
    configurable: true,
    enumerable: true,
    get() {
      throw new Error('sparse index getter exploded');
    },
  });
  sparseListings[1_999_998] = makeListing('fptshop');
  sparseListings[1_999_999] = makeListing('hoanghamobile');
  // Non-canonical own properties on an array must be ignored.
  (sparseListings as unknown as Record<string, unknown>)['01'] = makeListing('non-canonical');
  (sparseListings as unknown as Record<string, unknown>)['4294967295'] = makeListing('non-index');
  (sparseListings as unknown as Record<string, unknown>).extra = makeListing('named-prop');

  const explained = explainDraft(
    makeDraft('acme:sparse2m:128gb', { listings: sparseListings }),
    { sourced: sparseSourced, flagship: [] },
    categoryIds
  );
  assert.equal(explained.publishable, true);
  assert.equal(explained.chains, 2);
  assert.equal(explained.listings, 2);

  const sparseSummaryRows = new Array<DraftAuditRow>(2_000_000);
  sparseSummaryRows[1_999_999] = explained;
  const summary = summarizeDraftAudit(sparseSummaryRows);
  assert.equal(summary.drafts, 1);
  assert.equal(summary.publishable, 1);

  // 2. 2_000_000-length sparse page in loadDrafts skips holes, non-plain rows, unsafe IDs, and throwing getters.
  const sparseCats = new Array<unknown>(2_000_000);
  sparseCats[5] = new Date();
  sparseCats[10] = { id: '__proto__', slug: 'earbuds' };
  sparseCats[20] = withThrowingGetter({ id: 'cat-bad' }, 'slug');
  sparseCats[1_999_999] = { id: 'cat-smartphones', slug: 'smartphones' };

  const sparseDrafts = new Array<unknown>(2_000_000);
  sparseDrafts[1] = {
    id: 'constructor',
    model_key: 'acme:bad:128gb',
    category_id: 'cat-smartphones',
  };
  sparseDrafts[2] = withThrowingGetter(
    { id: 'm-throw', model_key: 'acme:throw:128gb', category_id: 'cat-smartphones' },
    'images'
  );
  sparseDrafts[1_999_999] = {
    id: 'm-1',
    model_key: 'acme:sparse2m:128gb',
    slug: BASE_SEED.slug,
    category_id: 'cat-smartphones',
    images: BASE_SEED.images,
    thumbnail: BASE_SEED.images[0],
    specifications: BASE_SEED.specifications,
    metadata: {},
  };

  const sparseProducts = new Array<unknown>(2_000_000);
  sparseProducts[1_999_999] = { id: 'p-1', cluster_id: 'm-1', ...makeListing('fptshop') };

  const sparseClient = makeMockClient(op => {
    if (op.gtFilter) return Promise.resolve({ data: [], error: null });
    if (op.table === 'categories') return Promise.resolve({ data: sparseCats, error: null });
    if (op.table === 'master_products') return Promise.resolve({ data: sparseDrafts, error: null });
    if (op.table === 'products') return Promise.resolve({ data: sparseProducts, error: null });
    return Promise.resolve({ data: [], error: null });
  });
  const loaded = await loadDrafts(sparseClient, ['smartphones']);
  assert.equal(loaded.categoryIds.get('smartphones'), 'cat-smartphones');
  assert.equal(loaded.drafts.length, 1);
  assert.equal(loaded.drafts[0]!.listings.length, 1);

  const elapsedMs = Date.now() - startMs;
  assert.ok(elapsedMs < 2000, `Expected sparse 2M scans to avoid O(N) loops, took ${elapsedMs}ms`);

  // 3. Out-of-order Proxy ownKeys still preserves ascending index order for cursor advancement.
  const baseRows = [
    { id: 'cat-001', slug: 'smartphones' },
    { id: 'cat-002', slug: 'tablets' },
  ];
  const unorderedProxy = new Proxy(baseRows, {
    ownKeys() {
      return ['1', '0', 'length'];
    },
  });
  const seenGtCursors: unknown[] = [];
  const proxyClient = makeMockClient(op => {
    if (op.table === 'categories') {
      if (op.gtFilter) {
        seenGtCursors.push(op.gtFilter[1]);
        return Promise.resolve({ data: [], error: null });
      }
      return Promise.resolve({ data: unorderedProxy, error: null });
    }
    return Promise.resolve({ data: [], error: null });
  });
  const proxyLoaded = await loadDrafts(proxyClient, ['smartphones', 'tablets']);
  assert.equal(proxyLoaded.categoryIds.get('smartphones'), 'cat-001');
  assert.equal(proxyLoaded.categoryIds.get('tablets'), 'cat-002');
  assert.deepEqual(seenGtCursors, ['cat-002']);

  // 4. 2_000_001 still fails closed.
  assert.throws(
    () => explainDraft(makeDraft('acme:sparse2m:128gb', { listings: new Array(2_000_001) })),
    /Catalog array exceeds maximum length 2000000/
  );
});

test('createAuditSupabaseClientFromEnv rejects whitespace, lone surrogates, oversized keys, bad env/options, and redacts secrets on error', async () => {
  const makeGoodFactory = (captured?: Array<{ url: string; key: string }>) =>
    ((url: string, key: string) => {
      captured?.push({ url, key });
      return {
        schema: () => ({
          from: () => ({}),
        }),
      };
    }) as unknown as typeof import('@supabase/supabase-js').createClient;

  // 1. Valid primary env and whitespace-only primary fallback to NEXT_PUBLIC_* succeed.
  const captured: Array<{ url: string; key: string }> = [];
  const ok = await createAuditSupabaseClientFromEnv(
    {
      SUPABASE_URL: '   ',
      NEXT_PUBLIC_SUPABASE_URL: '  https://example.supabase.co  ',
      SUPABASE_ANON_KEY: '   ',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: '  anon-valid-key  ',
    },
    { createClientFn: makeGoodFactory(captured) }
  );
  assert.equal(ok.host, 'example.supabase.co');
  assert.deepEqual(captured, [{ url: 'https://example.supabase.co', key: 'anon-valid-key' }]);

  // 2. Rejects internal whitespace in SUPABASE_URL / NEXT_PUBLIC_SUPABASE_URL and SUPABASE_ANON_KEY / NEXT_PUBLIC_SUPABASE_ANON_KEY.
  for (const badUrl of [
    'https://example.supabase.co /extra',
    'https://bad host.supabase.co',
    'https://example.supabase.co\u00a0extra',
    'https://example.supabase.co\u3000extra',
    'https://example.supabase.co\t/x',
    'https://example.supabase.co\n/x',
  ]) {
    await assert.rejects(
      () =>
        createAuditSupabaseClientFromEnv(
          {
            SUPABASE_URL: badUrl,
            NEXT_PUBLIC_SUPABASE_URL: 'https://fallback.supabase.co',
            SUPABASE_ANON_KEY: 'anon-valid-key',
          },
          { createClientFn: makeGoodFactory() }
        ),
      /SUPABASE_URL/
    );
  }

  for (const badKey of [
    'anon key',
    'anon\tkey',
    'anon\nkey',
    'anon\u00a0key',
    'anon\u3000key',
    'anon\u0000key',
  ]) {
    await assert.rejects(
      () =>
        createAuditSupabaseClientFromEnv(
          {
            SUPABASE_URL: 'https://example.supabase.co',
            SUPABASE_ANON_KEY: badKey,
            NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-fallback-key',
          },
          { createClientFn: makeGoodFactory() }
        ),
      /SUPABASE_ANON_KEY/
    );
  }

  // 3. Rejects lone surrogates (high and low) in both URL and anon key.
  for (const surrogateUrl of [
    'https://example.supabase.co/\uD800',
    'https://example.supabase.co/\uDC00',
  ]) {
    await assert.rejects(
      () =>
        createAuditSupabaseClientFromEnv(
          {
            SUPABASE_URL: surrogateUrl,
            NEXT_PUBLIC_SUPABASE_URL: 'https://fallback.supabase.co',
            SUPABASE_ANON_KEY: 'anon-valid-key',
          },
          { createClientFn: makeGoodFactory() }
        ),
      /SUPABASE_URL/
    );
  }

  for (const surrogateKey of ['anon\uD800key', 'anon\uDC00key']) {
    await assert.rejects(
      () =>
        createAuditSupabaseClientFromEnv(
          {
            SUPABASE_URL: 'https://example.supabase.co',
            SUPABASE_ANON_KEY: surrogateKey,
            NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-fallback-key',
          },
          { createClientFn: makeGoodFactory() }
        ),
      /SUPABASE_ANON_KEY/
    );
  }

  // 4. Rejects oversized anon key, non-plain env/options, throwing/write-only env accessors, and missing client methods.
  await assert.rejects(
    () =>
      createAuditSupabaseClientFromEnv(
        {
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_ANON_KEY: 'k'.repeat(MAX_SUPABASE_ANON_KEY_LENGTH + 1),
        },
        { createClientFn: makeGoodFactory() }
      ),
    /SUPABASE_ANON_KEY/
  );
  await assert.rejects(
    () => createAuditSupabaseClientFromEnv(new Date() as unknown as Record<string, string>),
    /CLI env must be a plain object/
  );
  await assert.rejects(
    () =>
      createAuditSupabaseClientFromEnv(
        { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_ANON_KEY: 'anon-valid-key' },
        new Date() as unknown as {
          createClientFn?: typeof import('@supabase/supabase-js').createClient;
        }
      ),
    /options must be a plain object/
  );
  await assert.rejects(
    () =>
      createAuditSupabaseClientFromEnv(
        withThrowingGetter({ SUPABASE_ANON_KEY: 'anon-valid-key' }, 'SUPABASE_URL'),
        { createClientFn: makeGoodFactory() }
      ),
    /could not be read/
  );
  await assert.rejects(
    () =>
      createAuditSupabaseClientFromEnv(
        withWriteOnlyAccessor({ SUPABASE_URL: 'https://example.supabase.co' }, 'SUPABASE_ANON_KEY'),
        { createClientFn: makeGoodFactory() }
      ),
    /write-only accessor/
  );

  // 5. Redacts secrets thrown by resolveTargetFn, createClientFn, and scopeSupabaseToRate.
  const leakedKey = 'anon_super_secret_token_987654';
  await assert.rejects(
    () =>
      createAuditSupabaseClientFromEnv(
        {
          SUPABASE_URL: 'https://user:topsecret@example.supabase.co',
          SUPABASE_ANON_KEY: leakedKey,
        },
        {
          resolveTargetFn: raw => {
            throw new Error(`bad target ${raw} with key ${leakedKey}`);
          },
          createClientFn: makeGoodFactory(),
        }
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes('topsecret'));
      assert.ok(!err.message.includes(leakedKey));
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    }
  );
  await assert.rejects(
    () =>
      createAuditSupabaseClientFromEnv(
        {
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_ANON_KEY: leakedKey,
        },
        {
          createClientFn: (() => {
            throw new Error(`init failed Bearer ${leakedKey}`);
          }) as unknown as typeof import('@supabase/supabase-js').createClient,
        }
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes(leakedKey));
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    }
  );
  await assert.rejects(
    () =>
      createAuditSupabaseClientFromEnv(
        {
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_ANON_KEY: 'anon-valid-key',
        },
        {
          createClientFn:
            (() => ({})) as unknown as typeof import('@supabase/supabase-js').createClient,
        }
      ),
    /method "schema" is not available/
  );
});

test('parseAuditArgs rejects internal whitespace and lone surrogates in category slugs and CLI args', () => {
  // Valid comma-separated values with spaces around commas still work.
  assert.deepEqual(parseAuditArgs(['--category', 'smartphones, air-purifiers']).categories, [
    'smartphones',
    'air-purifiers',
  ]);

  // Internal whitespace in a category slug fails closed.
  for (const badSlug of [
    'smart phones',
    'smart\u00a0phones',
    'smart\u3000phones',
    'smartphones, air purifiers',
  ]) {
    assert.throws(() => parseAuditArgs(['--category', badSlug]), /Invalid category slug/);
  }

  // Lone surrogates in flags or category slugs fail closed.
  for (const badArgv of [
    ['--category\uD800'],
    ['--category', 'smartphones\uD800'],
    ['--category', 'tablets\uDC00'],
    ['--category', 'smartphones,earbuds\uD800'],
  ]) {
    assert.throws(() => parseAuditArgs(badArgv), /invalid characters/);
  }

  // Revoked Proxy argv fails closed.
  const revoked = Proxy.revocable([] as string[], {});
  revoked.revoke();
  assert.throws(() => parseAuditArgs(revoked.proxy), /array/);
});

test('isDirectCliEntry, loadAuditDotenv, redactSecrets, and formatFatalErrorMessage guard CLI boot and redact fatal logs safely', () => {
  // 1. isDirectCliEntry guards pathToFileURL against invalid inputs, control chars, and lone surrogates.
  const selfPath = fileURLToPath(import.meta.url);
  assert.equal(isDirectCliEntry(selfPath, import.meta.url), true);
  assert.equal(isDirectCliEntry('/different/script.ts', import.meta.url), false);
  for (const badEntry of [
    '',
    null,
    undefined,
    123,
    '/tmp/bad\u0000file.ts',
    '/tmp/bad\nfile.ts',
    '/tmp/bad\uD800file.ts',
    '/tmp/bad\uDC00file.ts',
  ]) {
    assert.equal(isDirectCliEntry(badEntry, import.meta.url), false);
  }

  // 2. loadAuditDotenv wraps each dotenv.config call in try/catch.
  const seenConfigs: Array<{ path?: string; quiet?: boolean } | undefined> = [];
  loadAuditDotenv(opts => {
    seenConfigs.push(opts);
    if (!opts?.path) {
      throw new Error('first dotenv failed');
    }
    throw new Error('second dotenv failed');
  });
  assert.deepEqual(seenConfigs, [{ quiet: true }, { path: '../../.env', quiet: true }]);
  assert.doesNotThrow(() => loadAuditDotenv(null as unknown as () => unknown));

  // 3. formatFatalErrorMessage / redactSecrets handle Object.create(null), poisoned toString, Symbol, and revoked Proxy.
  assert.equal(formatFatalErrorMessage(Object.create(null)), 'unknown error');
  assert.equal(
    formatFatalErrorMessage(
      Object.assign(Object.create(null) as object, { message: 'boom Bearer tok_secret_123' })
    ),
    'boom Bearer [REDACTED]'
  );

  const poisonedToString = {
    toString() {
      throw new Error('toString exploded');
    },
  };
  assert.equal(formatFatalErrorMessage(poisonedToString), 'unknown error');

  const poisonedToPrimitive = {
    [Symbol.toPrimitive]() {
      throw new Error('toPrimitive exploded');
    },
  };
  assert.equal(formatFatalErrorMessage(poisonedToPrimitive), 'unknown error');

  const throwingMsgError = new Error('ignored');
  withThrowingGetter(throwingMsgError, 'message');
  assert.equal(formatFatalErrorMessage(throwingMsgError), 'unknown error');

  const writeOnlyMsgError = new Error('ignored');
  withWriteOnlyAccessor(writeOnlyMsgError, 'message');
  assert.equal(formatFatalErrorMessage(writeOnlyMsgError), 'unknown error');

  const revokedErr = Proxy.revocable({}, {});
  revokedErr.revoke();
  assert.equal(formatFatalErrorMessage(revokedErr.proxy), 'unknown error');

  assert.equal(
    formatFatalErrorMessage(Symbol('Bearer sym_secret_999')),
    'Symbol(Bearer [REDACTED])'
  );

  // 4. Redacts JWTs, Bearer/Basic tokens, apikeys, URL credentials, env secrets, control chars, and lone surrogates.
  const jwt = makeFakeJwt();
  const envAnon = 'anon_env_secret_value_888';
  const rawFatal = new Error(
    [
      'fatal\u0000\n',
      `https://admin:hunter2@db.example.co/rest?apikey=query_secret_111`,
      `https://tokenonly@edge.example.co`,
      `Authorization: Bearer bearer_secret_222`,
      `Basic dXNlcjpwYXNz`,
      `jwt=${jwt}`,
      `apikey=inline_key_333`,
      `x-api-key: header_key_444`,
      `supabase_anon_key="quoted_key_555"`,
      `sb_publishable_prefix_666`,
      envAnon,
      'tail\uD800ok',
    ].join(' ')
  );
  const formatted = formatFatalErrorMessage(rawFatal, {
    SUPABASE_ANON_KEY: envAnon,
  });
  assert.doesNotMatch(formatted, /\p{Cc}/u);
  assert.equal((formatted as string & { isWellFormed(): boolean }).isWellFormed(), true);
  assert.match(formatted, /\[REDACTED\]/);
  for (const leaked of [
    'admin',
    'hunter2',
    'tokenonly',
    'query_secret_111',
    'bearer_secret_222',
    'dXNlcjpwYXNz',
    jwt,
    'inline_key_333',
    'header_key_444',
    'quoted_key_555',
    'sb_publishable_prefix_666',
    envAnon,
  ]) {
    assert.ok(!formatted.includes(leaked), `Formatted fatal log leaked "${leaked}": ${formatted}`);
  }

  // 5. redactSecrets preserves benign message text.
  assert.equal(
    redactSecrets(new Error('Draft audit failed on smartphones')),
    'Draft audit failed on smartphones'
  );
});
