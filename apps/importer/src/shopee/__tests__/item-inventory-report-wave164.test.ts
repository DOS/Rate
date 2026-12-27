/**
 * Wave 164 hardening tests for DOS/Rate#5586:
 * - PostgREST read envelope fail-closed checks (non-plain/null/array envelopes,
 *   invalid HTTP statuses including >= 300, 204, 205, 0, non-finite/non-integer while
 *   preserving omitted status as valid, non-array/null data, throwing/write-only
 *   error/status/data accessors, non-nullish falsy errors, details/hint/code/statusText
 *   fallbacks while preserving `{ data: null, error: {} }` -> `unknown error`).
 * - Bounded custom thenable unwrapping (`MAX_THENABLE_DEPTH`, double-settle, sync-throw,
 *   throwing/write-only `then` accessors, revoked Proxy).
 * - `MAX_PAGES` cap (>= 10_000) in `fetchCatalogByKey` without preempting the 2M
 *   `MAX_CATALOG_ARRAY_ITEMS` overflow check.
 * - `createRateSupabaseClientFromEnv` hardening (`MAX_SUPABASE_KEY_LENGTH = 4096`,
 *   lone-surrogate/whitespace rejection on `SUPABASE_ANON_KEY`, `createClient` throw
 *   and shape validation, credential redaction on malformed URL errors).
 * - `pathToFileURL(entryArg)` guard (`isDirectCliEntry`) and safe fatal error formatting
 *   and redaction (`Object.create(null)`, `Symbol`, throwing `toString`, JWTs, API keys,
 *   URL credentials).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  MAX_PAGES,
  MAX_SUPABASE_KEY_LENGTH,
  MAX_THENABLE_DEPTH,
  buildInventoryReport,
  createRateSupabaseClientFromEnv,
  formatFatalErrorMessage,
  isDirectCliEntry,
  itemKeyOf,
  itemNameOf,
  itemSlugOf,
  loadInventory,
  normalizedCandidateOf,
  normalizedKeyOf,
  parseItemInventoryArgs,
  redactSecrets,
  variantKeyOf,
} from '../jobs/item-inventory-report.js';
import type { RateSupabaseClient } from '../types.js';

const SAMPLE_CATEGORY = { id: 'cat-1', slug: 'smartphones' };

function makeClient(
  resolvePage: (table: string, callIndex: number, cursor: unknown) => unknown
): RateSupabaseClient {
  const counts = new Map<string, number>();
  return {
    from(table: string) {
      let cursor: unknown = undefined;
      const builder = {
        select: () => builder,
        gt: (_col: string, val: unknown) => {
          cursor = val;
          return builder;
        },
        order: () => builder,
        limit: () => {
          const next = (counts.get(table) ?? 0) + 1;
          counts.set(table, next);
          return resolvePage(table, next, cursor);
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`${key} getter exploded`);
    },
  });
  return target;
}

function withWriteOnlyAccessor<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    set() {
      // Write-only accessor.
    },
  });
  return target;
}

function makeFakeJwt(): string {
  return [
    `${'eyJ'}hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9`,
    `${'eyJ'}yb2xlIjoiYW5vbiIsInN1YiI6InVzZXItNDU2In0`,
    'sig_wave164_secret_98765',
  ].join('.');
}

test('preserves all exported symbols and basic sparse page behavior', async () => {
  assert.equal(typeof itemKeyOf, 'function');
  assert.equal(typeof variantKeyOf, 'function');
  assert.equal(typeof itemSlugOf, 'function');
  assert.equal(typeof itemNameOf, 'function');
  assert.equal(typeof normalizedCandidateOf, 'function');
  assert.equal(typeof normalizedKeyOf, 'function');
  assert.equal(typeof buildInventoryReport, 'function');
  assert.equal(typeof parseItemInventoryArgs, 'function');
  assert.equal(typeof loadInventory, 'function');
  assert.ok(MAX_PAGES >= 10_000);
  assert.equal(MAX_SUPABASE_KEY_LENGTH, 4096);
  assert.ok(MAX_THENABLE_DEPTH >= 1);

  // Sparse page array with mixed non-plain and plain rows skips non-plain rows while returning plain rows.
  const sparsePage = new Array<unknown>(5);
  sparsePage[1] = new Date();
  sparsePage[2] = new Map();
  sparsePage[4] = Object.assign(Object.create(null) as object, SAMPLE_CATEGORY);

  const client = makeClient((table, page) => {
    if (table === 'categories' && page === 1) {
      return Promise.resolve({ data: sparsePage, error: null });
    }
    return Promise.resolve({ data: [], error: null });
  });
  const loaded = await loadInventory(client);
  assert.equal(loaded.categories.length, 1);
  assert.equal(loaded.categories[0]?.id, 'cat-1');
  assert.deepEqual(loaded.masters, []);
  assert.deepEqual(loaded.listings, []);
});

test('readSupabaseResponse fails closed on non-plain, null, array, revoked, and multi-page malformed envelopes', async () => {
  class CustomEnvelope {
    data: unknown[] = [];
    error = null;
  }

  const ownKeysThrowingProxy = new Proxy(
    { data: [], error: null },
    {
      ownKeys() {
        throw new Error('ownKeys exploded');
      },
    }
  );

  const ownProtoEnvelope = Object.defineProperty({ data: [], error: null }, '__proto__', {
    value: {},
    enumerable: true,
    configurable: true,
    writable: true,
  });

  const malformedEnvelopes: unknown[] = [
    null,
    undefined,
    'ok',
    123,
    true,
    [],
    new Date(),
    new Map(),
    new CustomEnvelope(),
    ownKeysThrowingProxy,
    ownProtoEnvelope,
  ];

  for (const envelope of malformedEnvelopes) {
    const client = makeClient(() => Promise.resolve(envelope));
    await assert.rejects(
      () => loadInventory(client),
      /Failed to read categories: PostgREST returned a malformed response envelope/
    );
  }

  // Revoked Proxy returned directly or via thenable fails closed.
  const revoked = Proxy.revocable({ data: [], error: null }, {});
  revoked.revoke();
  await assert.rejects(() => loadInventory(makeClient(() => revoked.proxy)), /revoked|malformed/i);
  await assert.rejects(
    () =>
      loadInventory(
        makeClient(() => ({
          then(onFulfilled: (v: unknown) => void) {
            onFulfilled(revoked.proxy);
          },
        }))
      ),
    /revoked|malformed/i
  );

  // Page 1 valid, page 2 null envelope fails closed instead of returning truncated data.
  const truncatedClient = makeClient((table, page) => {
    if (table === 'categories') {
      return Promise.resolve(page === 1 ? { data: [SAMPLE_CATEGORY], error: null } : null);
    }
    return Promise.resolve({ data: [], error: null });
  });
  await assert.rejects(
    () => loadInventory(truncatedClient),
    /Failed to read categories: PostgREST returned a malformed response envelope/
  );
});

test('readSupabaseResponse validates HTTP status and preserves omitted status as valid', async () => {
  // Omitted status, 200, and 206 succeed.
  for (const status of [undefined, 200, 206]) {
    const client = makeClient((table, page) => {
      const base =
        table === 'categories' && page === 1
          ? { data: [SAMPLE_CATEGORY], error: null }
          : { data: [], error: null };
      return Promise.resolve(status === undefined ? base : { ...base, status });
    });
    const loaded = await loadInventory(client);
    assert.equal(loaded.categories.length, 1);
  }

  // Polluted Object.prototype.status does not poison omitted status.
  const prevStatusDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'status');
  try {
    Object.defineProperty(Object.prototype, 'status', {
      value: 500,
      configurable: true,
      writable: true,
    });
    const loaded = await loadInventory(
      makeClient(() => Promise.resolve({ data: [], error: null }))
    );
    assert.deepEqual(loaded.categories, []);
  } finally {
    if (prevStatusDesc) {
      Object.defineProperty(Object.prototype, 'status', prevStatusDesc);
    } else {
      Reflect.deleteProperty(Object.prototype, 'status');
    }
  }

  // 0, 1xx, 204, 205, >= 300 fail closed even when error is null and data is [].
  for (const badStatus of [0, 100, 199, 204, 205, 300, 302, 400, 401, 403, 404, 429, 500, 503]) {
    const client = makeClient((table, page) => {
      if (table === 'categories' && page === 1) {
        return Promise.resolve({ data: [SAMPLE_CATEGORY], error: null, status: 200 });
      }
      if (table === 'categories' && page === 2) {
        return Promise.resolve({ data: [], error: null, status: badStatus });
      }
      return Promise.resolve({ data: [], error: null });
    });
    await assert.rejects(
      () => loadInventory(client),
      new RegExp(`Failed to read categories: PostgREST returned HTTP status ${badStatus}`)
    );
  }

  // StatusText is included on failing HTTP status (and redacted).
  const statusTextClient = makeClient(() =>
    Promise.resolve({
      data: [],
      error: null,
      status: 503,
      statusText: 'Service Unavailable Bearer top_secret_tok',
    })
  );
  await assert.rejects(
    () => loadInventory(statusTextClient),
    err => {
      assert.ok(err instanceof Error);
      assert.match(
        err.message,
        /PostgREST returned HTTP status 503 \(Service Unavailable Bearer \[REDACTED\]\)/
      );
      assert.doesNotMatch(err.message, /top_secret_tok/);
      return true;
    }
  );

  // Non-finite, non-integer, -0, and non-number statuses fail closed.
  for (const invalidStatus of [
    null,
    '200',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    200.5,
    -0,
    true,
    {},
  ]) {
    const client = makeClient(() =>
      Promise.resolve({ data: [], error: null, status: invalidStatus })
    );
    await assert.rejects(
      () => loadInventory(client),
      /Failed to read categories: PostgREST returned invalid HTTP status/
    );
  }

  // Throwing and write-only status accessors fail closed.
  await assert.rejects(
    () =>
      loadInventory(
        makeClient(() => Promise.resolve(withThrowingGetter({ data: [], error: null }, 'status')))
      ),
    /Failed to read categories: PostgREST response status getter threw/
  );
  await assert.rejects(
    () =>
      loadInventory(
        makeClient(() =>
          Promise.resolve(withWriteOnlyAccessor({ data: [], error: null }, 'status'))
        )
      ),
    /Failed to read categories: PostgREST response status is a write-only accessor/
  );
});

test('readSupabaseResponse fails closed on non-array/null data, throwing/write-only data accessors, and unreadable pages', async () => {
  for (const badData of [undefined, null, {}, '[]', 42, true]) {
    const client = makeClient(() => Promise.resolve({ data: badData, error: null }));
    await assert.rejects(
      () => loadInventory(client),
      /Failed to read categories: PostgREST returned non-array data/
    );
  }

  // Omitted data property fails closed.
  await assert.rejects(
    () => loadInventory(makeClient(() => Promise.resolve({ error: null }))),
    /Failed to read categories: PostgREST returned non-array data \(undefined\)/
  );

  // Throwing and write-only data accessors fail closed.
  await assert.rejects(
    () =>
      loadInventory(makeClient(() => Promise.resolve(withThrowingGetter({ error: null }, 'data')))),
    /Failed to read categories: PostgREST response data getter threw/
  );
  await assert.rejects(
    () =>
      loadInventory(
        makeClient(() => Promise.resolve(withWriteOnlyAccessor({ error: null }, 'data')))
      ),
    /Failed to read categories: PostgREST response data is a write-only accessor/
  );

  // Revoked array proxy fails closed.
  const revokedArr = Proxy.revocable([], {});
  revokedArr.revoke();
  await assert.rejects(
    () => loadInventory(makeClient(() => Promise.resolve({ data: revokedArr.proxy, error: null }))),
    /Failed to read categories: PostgREST returned non-array data/
  );

  // Throwing and invalid data.length proxies fail closed.
  const throwingLengthArray = new Proxy([], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('length exploded');
      return Reflect.get(target, prop, receiver);
    },
  });
  await assert.rejects(
    () =>
      loadInventory(makeClient(() => Promise.resolve({ data: throwingLengthArray, error: null }))),
    /Failed to read categories: PostgREST response data length could not be read/
  );

  for (const badLen of [-1, Number.NaN, '1', -0]) {
    const invalidLengthArray = new Proxy([], {
      get(target, prop, receiver) {
        if (prop === 'length') return badLen;
        return Reflect.get(target, prop, receiver);
      },
    });
    await assert.rejects(
      () =>
        loadInventory(makeClient(() => Promise.resolve({ data: invalidLengthArray, error: null }))),
      /Failed to read categories: PostgREST response data has invalid length/
    );
  }

  // Non-empty all-holes sparse array fails closed instead of silently terminating pagination.
  await assert.rejects(
    () =>
      loadInventory(
        makeClient((table, page) => {
          if (table === 'categories' && page === 1) {
            return Promise.resolve({ data: [SAMPLE_CATEGORY], error: null });
          }
          return Promise.resolve({ data: new Array<unknown>(4), error: null });
        })
      ),
    /categories: page contained no readable rows/
  );
});

test('readSupabaseErrorMessage handles non-nullish falsy errors, write-only getters, and details/hint/code/statusText fallbacks', async () => {
  // Preserves `{ data: null, error: {} }` -> `Failed to read categories: unknown error`.
  await assert.rejects(
    () => loadInventory(makeClient(() => Promise.resolve({ data: null, error: {} }))),
    /Failed to read categories: unknown error/
  );

  // Non-nullish falsy errors fail closed.
  await assert.rejects(
    () => loadInventory(makeClient(() => Promise.resolve({ data: [], error: false }))),
    /Failed to read categories: unexpected error value \(false\)/
  );
  await assert.rejects(
    () => loadInventory(makeClient(() => Promise.resolve({ data: [], error: 0 }))),
    /Failed to read categories: unexpected error value \(0\)/
  );
  await assert.rejects(
    () => loadInventory(makeClient(() => Promise.resolve({ data: [], error: -0 }))),
    /Failed to read categories: unexpected error value \(-0\)/
  );
  await assert.rejects(
    () => loadInventory(makeClient(() => Promise.resolve({ data: [], error: 0n }))),
    /Failed to read categories: unexpected error value \(0\)/
  );
  await assert.rejects(
    () => loadInventory(makeClient(() => Promise.resolve({ data: [], error: '' }))),
    /Failed to read categories: unknown error/
  );
  await assert.rejects(
    () => loadInventory(makeClient(() => Promise.resolve({ data: [], error: Symbol('err') }))),
    /Failed to read categories: unexpected error value \(symbol\)/
  );

  // Write-only error getter on envelope fails closed.
  await assert.rejects(
    () =>
      loadInventory(
        makeClient(() => Promise.resolve(withWriteOnlyAccessor({ data: [] }, 'error')))
      ),
    /Failed to read categories: PostgREST response error is a write-only accessor/
  );

  // Write-only `message` getter on error object falls back to `details`/`hint`/`code`/`statusText` or `unknown error`.
  await assert.rejects(
    () =>
      loadInventory(
        makeClient(() =>
          Promise.resolve({
            data: null,
            error: withWriteOnlyAccessor({}, 'message'),
          })
        )
      ),
    /Failed to read categories: unknown error/
  );
  await assert.rejects(
    () =>
      loadInventory(
        makeClient(() =>
          Promise.resolve({
            data: null,
            error: withWriteOnlyAccessor({ hint: 'grant select on rate.categories' }, 'message'),
          })
        )
      ),
    /Failed to read categories: hint: grant select on rate\.categories/
  );

  // details / hint / code / statusText fallbacks.
  await assert.rejects(
    () =>
      loadInventory(
        makeClient(() => Promise.resolve({ data: null, error: { details: 'RLS denied' } }))
      ),
    /Failed to read categories: details: RLS denied/
  );
  await assert.rejects(
    () =>
      loadInventory(
        makeClient(() => Promise.resolve({ data: null, error: { hint: 'check role' } }))
      ),
    /Failed to read categories: hint: check role/
  );
  await assert.rejects(
    () =>
      loadInventory(makeClient(() => Promise.resolve({ data: null, error: { code: 'PGRST301' } }))),
    /Failed to read categories: code: PGRST301/
  );
  await assert.rejects(
    () =>
      loadInventory(
        makeClient(() => Promise.resolve({ data: null, error: {}, statusText: 'Bad Gateway' }))
      ),
    /Failed to read categories: Bad Gateway/
  );
  await assert.rejects(
    () =>
      loadInventory(
        makeClient(() =>
          Promise.resolve({
            data: null,
            error: {
              message: 'permission denied\u0000',
              code: '42501',
              details: 'policy rejected',
              hint: 'use anon role',
            },
          })
        )
      ),
    /Failed to read categories: permission denied \(code: 42501; details: policy rejected; hint: use anon role\)/
  );

  // Secrets straddling 500-char boundary in error messages are redacted before truncation.
  const jwt = makeFakeJwt();
  await assert.rejects(
    () =>
      loadInventory(
        makeClient(() =>
          Promise.resolve({
            data: null,
            error: {
              message: `${'x'.repeat(485)} ${jwt} Bearer super_secret_err_tok`,
            },
          })
        )
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /\[REDACTED\]/);
      assert.doesNotMatch(err.message, /sig_wave164_secret_98765/);
      assert.doesNotMatch(err.message, /super_secret_err_tok/);
      return true;
    }
  );
});

test('awaitQueryResult guards MAX_THENABLE_DEPTH, double-settle, sync-throw, and hostile then accessors', async () => {
  // 1. Double-settle: fulfill first, then reject and sync throw.
  const fulfillThenRejectAndThrow = makeClient((table, page) => ({
    then(onFulfilled: (v: unknown) => void, onRejected: (e: unknown) => void) {
      onFulfilled(
        table === 'categories' && page === 1
          ? { data: [SAMPLE_CATEGORY], error: null }
          : { data: [], error: null }
      );
      onRejected(new Error('late reject ignored'));
      throw new Error('late throw ignored');
    },
  }));
  const loaded1 = await loadInventory(fulfillThenRejectAndThrow);
  assert.equal(loaded1.categories.length, 1);

  // 2. Double-settle: fulfill with Promise first, then synchronous reject.
  const fulfillPromiseThenReject = makeClient((table, page) => ({
    then(onFulfilled: (v: unknown) => void, onRejected: (e: unknown) => void) {
      onFulfilled(
        Promise.resolve(
          table === 'categories' && page === 1
            ? { data: [SAMPLE_CATEGORY], error: null }
            : { data: [], error: null }
        )
      );
      onRejected(new Error('late reject ignored'));
    },
  }));
  const loaded2 = await loadInventory(fulfillPromiseThenReject);
  assert.equal(loaded2.categories.length, 1);

  // 3. Double-settle: reject first, then fulfill.
  const rejectThenFulfill = makeClient(() => ({
    then(onFulfilled: (v: unknown) => void, onRejected: (e: unknown) => void) {
      onRejected(new Error('first rejection wins'));
      onFulfilled({ data: [], error: null });
    },
  }));
  await assert.rejects(() => loadInventory(rejectThenFulfill), /first rejection wins/);

  // 4. Synchronous throw inside then().
  const syncThrowThen = makeClient(() => ({
    then() {
      throw new Error('sync then explosion');
    },
  }));
  await assert.rejects(() => loadInventory(syncThrowThen), /sync then explosion/);

  // 5. Throwing and write-only `then` getters.
  await assert.rejects(
    () => loadInventory(makeClient(() => withThrowingGetter({}, 'then'))),
    /then getter exploded/
  );
  await assert.rejects(
    () => loadInventory(makeClient(() => withWriteOnlyAccessor({}, 'then'))),
    /categories: query thenable "then" is a write-only accessor/
  );

  // 6. Nested thenables within MAX_THENABLE_DEPTH succeed; exceeding MAX_THENABLE_DEPTH fails closed.
  const makeNestedThenable = (layers: number, leaf: unknown): unknown => {
    let current = leaf;
    for (let i = 0; i < layers; i += 1) {
      const inner = current;
      current = {
        then(onFulfilled: (v: unknown) => void) {
          onFulfilled(inner);
        },
      };
    }
    return current;
  };

  const withinDepthClient = makeClient((table, page) =>
    makeNestedThenable(
      MAX_THENABLE_DEPTH,
      table === 'categories' && page === 1
        ? { data: [SAMPLE_CATEGORY], error: null }
        : { data: [], error: null }
    )
  );
  const loadedNested = await loadInventory(withinDepthClient);
  assert.equal(loadedNested.categories.length, 1);

  const exceedingDepthClient = makeClient(() =>
    makeNestedThenable(MAX_THENABLE_DEPTH + 2, { data: [], error: null })
  );
  await assert.rejects(
    () => loadInventory(exceedingDepthClient),
    /categories: query thenable nesting exceeded maximum depth/
  );

  // 7. Self-referential cyclic thenable fails closed at depth cap.
  const cyclic: Record<string, unknown> = {};
  cyclic.then = (onFulfilled: (v: unknown) => void) => {
    onFulfilled(cyclic);
  };
  await assert.rejects(
    () => loadInventory(makeClient(() => cyclic)),
    /categories: query thenable nesting exceeded maximum depth/
  );
});

test('fetchCatalogByKey enforces MAX_PAGES cap without preempting 2M MAX_CATALOG_ARRAY_ITEMS overflow', async () => {
  // 1. Exactly MAX_PAGES 1-row pages followed by empty terminating page succeeds.
  const exactCapClient = makeClient((table, page) => {
    if (table !== 'categories' || page > MAX_PAGES) {
      return Promise.resolve({ data: [], error: null, status: 200 });
    }
    return Promise.resolve({
      data: [{ id: `cat-${String(page).padStart(6, '0')}`, slug: 'smartphones' }],
      error: null,
      status: 200,
    });
  });
  const exactLoaded = await loadInventory(exactCapClient);
  assert.equal(exactLoaded.categories.length, MAX_PAGES);
  assert.equal(
    exactLoaded.categories[MAX_PAGES - 1]?.id,
    `cat-${String(MAX_PAGES).padStart(6, '0')}`
  );

  // 2. MAX_PAGES + 1 single-row pages fails closed on MAX_PAGES cap.
  const overflowPagesClient = makeClient((table, page) => {
    if (table !== 'categories') {
      return Promise.resolve({ data: [], error: null, status: 200 });
    }
    return Promise.resolve({
      data: [{ id: `cat-${String(page).padStart(6, '0')}`, slug: 'smartphones' }],
      error: null,
      status: 200,
    });
  });
  await assert.rejects(
    () => loadInventory(overflowPagesClient),
    new RegExp(`categories: exceeded maximum page count \\(${MAX_PAGES}\\)`)
  );

  // 3. Multi-page 1000-row stream still hits 2_000_000 MAX_CATALOG_ARRAY_ITEMS first (on page 2001 < MAX_PAGES).
  const overflowRowsClient = makeClient((table, page) => {
    if (table !== 'categories') {
      return Promise.resolve({ data: [], error: null, status: 200 });
    }
    const base = (page - 1) * 1000;
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      id: `r-${String(base + i).padStart(7, '0')}`,
      slug: 'smartphones',
    }));
    return Promise.resolve({ data: rows, error: null, status: 200 });
  });
  await assert.rejects(
    () => loadInventory(overflowRowsClient),
    /Catalog array exceeds maximum length 2000000/
  );
});

test('createRateSupabaseClientFromEnv enforces key bounds, lone-surrogate/whitespace rejection, client shape/throws, and URL redaction', async () => {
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
  const res = await createRateSupabaseClientFromEnv(
    {
      SUPABASE_URL: '   ',
      NEXT_PUBLIC_SUPABASE_URL: '  https://example.supabase.co  ',
      SUPABASE_ANON_KEY: '   ',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: '  anon-valid-key  ',
    },
    { createClientFn: makeGoodFactory(captured) }
  );
  assert.equal(res.host, 'example.supabase.co');
  assert.deepEqual(captured, [{ url: 'https://example.supabase.co', key: 'anon-valid-key' }]);

  // Exactly MAX_SUPABASE_KEY_LENGTH (4096) succeeds; 4097 fails closed.
  const maxKeyRes = await createRateSupabaseClientFromEnv(
    {
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_ANON_KEY: 'k'.repeat(MAX_SUPABASE_KEY_LENGTH),
    },
    { createClientFn: makeGoodFactory() }
  );
  assert.equal(maxKeyRes.host, 'example.supabase.co');

  await assert.rejects(
    () =>
      createRateSupabaseClientFromEnv(
        {
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_ANON_KEY: 'k'.repeat(MAX_SUPABASE_KEY_LENGTH + 1),
        },
        { createClientFn: makeGoodFactory() }
      ),
    /Missing SUPABASE_URL or SUPABASE_ANON_KEY in environment\./
  );

  // 2. Lone surrogates, internal whitespace, and control chars on SUPABASE_ANON_KEY fail closed (even with valid fallback).
  for (const badKey of [
    'anon key',
    'anon\u00A0key',
    'anon\tkey',
    'anon\nkey',
    'anon\u0000key',
    'anon\uD800key',
    'anon\uDC00key',
    ' \t ',
  ]) {
    await assert.rejects(
      () =>
        createRateSupabaseClientFromEnv(
          {
            SUPABASE_URL: 'https://example.supabase.co',
            SUPABASE_ANON_KEY: badKey,
            NEXT_PUBLIC_SUPABASE_ANON_KEY: 'valid-fallback-key',
          },
          { createClientFn: makeGoodFactory() }
        ),
      /Missing SUPABASE_URL or SUPABASE_ANON_KEY in environment\./
    );
  }

  // 3. Hostile env containers and throwing/write-only env accessors fail closed.
  for (const badEnv of [null, [], new Date(), 'env']) {
    await assert.rejects(
      () =>
        createRateSupabaseClientFromEnv(badEnv as unknown as Record<string, string | undefined>, {
          createClientFn: makeGoodFactory(),
        }),
      /CLI env must be a plain object\./
    );
  }
  await assert.rejects(
    () =>
      createRateSupabaseClientFromEnv(
        withThrowingGetter(
          {
            SUPABASE_URL: 'https://example.supabase.co',
            NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fallback',
          },
          'SUPABASE_ANON_KEY'
        ),
        { createClientFn: makeGoodFactory() }
      ),
    /Environment variable "SUPABASE_ANON_KEY" could not be read\./
  );
  await assert.rejects(
    () =>
      createRateSupabaseClientFromEnv(
        withWriteOnlyAccessor(
          {
            SUPABASE_URL: 'https://example.supabase.co',
            NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fallback',
          },
          'SUPABASE_ANON_KEY'
        ),
        { createClientFn: makeGoodFactory() }
      ),
    /Environment variable "SUPABASE_ANON_KEY" is a write-only accessor\./
  );

  // 4. Malformed URL errors redact embedded credentials and query secrets.
  await assert.rejects(
    () =>
      createRateSupabaseClientFromEnv(
        {
          SUPABASE_URL: 'https://alice:hunter2_secret@example.supabase.co',
          SUPABASE_ANON_KEY: 'anon-valid-key',
        },
        { createClientFn: makeGoodFactory() }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.doesNotMatch(err.message, /alice/);
      assert.doesNotMatch(err.message, /hunter2_secret/);
      return true;
    }
  );

  const secretKey = 'anon_super_secret_key_999';
  await assert.rejects(
    () =>
      createRateSupabaseClientFromEnv(
        {
          SUPABASE_URL: 'https://alice:hunter2_secret@bad.supabase.co?apikey=query_secret_123',
          SUPABASE_ANON_KEY: secretKey,
        },
        {
          createClientFn: makeGoodFactory(),
          resolveTargetFn: rawUrl => {
            throw new Error(`Invalid target ${rawUrl} with ${secretKey}`);
          },
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /\[REDACTED\]/);
      assert.doesNotMatch(err.message, /alice/);
      assert.doesNotMatch(err.message, /hunter2_secret/);
      assert.doesNotMatch(err.message, /query_secret_123/);
      assert.doesNotMatch(err.message, /anon_super_secret_key_999/);
      return true;
    }
  );

  // 5. createClient throws (including secrets, null-proto, Symbol, throwing toString) are redacted safely.
  const jwt = makeFakeJwt();
  await assert.rejects(
    () =>
      createRateSupabaseClientFromEnv(
        {
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_ANON_KEY: secretKey,
        },
        {
          createClientFn: () => {
            throw new Error(`init failed with ${secretKey} and ${jwt} Bearer tok_xyz_999`);
          },
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Failed to initialize Supabase client:/);
      assert.match(err.message, /\[REDACTED\]/);
      assert.doesNotMatch(err.message, /anon_super_secret_key_999/);
      assert.doesNotMatch(err.message, /sig_wave164_secret_98765/);
      assert.doesNotMatch(err.message, /tok_xyz_999/);
      return true;
    }
  );

  await assert.rejects(
    () =>
      createRateSupabaseClientFromEnv(
        {
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_ANON_KEY: 'anon-valid-key',
        },
        {
          createClientFn: () => {
            throw Object.create(null);
          },
        }
      ),
    /Failed to initialize Supabase client: unknown error/
  );

  // 6. createClient return shape validation (.schema and scoped .from) fails closed.
  const badClients: unknown[] = [
    null,
    undefined,
    42,
    [],
    {},
    withThrowingGetter({}, 'schema'),
    withWriteOnlyAccessor({}, 'schema'),
  ];
  for (const badClient of badClients) {
    await assert.rejects(
      () =>
        createRateSupabaseClientFromEnv(
          {
            SUPABASE_URL: 'https://example.supabase.co',
            SUPABASE_ANON_KEY: 'anon-valid-key',
          },
          {
            createClientFn: (() =>
              badClient) as unknown as typeof import('@supabase/supabase-js').createClient,
          }
        ),
      /Supabase client method "schema" is not available/
    );
  }

  // .schema('rate') throwing redacts secrets.
  await assert.rejects(
    () =>
      createRateSupabaseClientFromEnv(
        {
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_ANON_KEY: secretKey,
        },
        {
          createClientFn: (() => ({
            schema() {
              throw new Error(`schema boom ${secretKey}`);
            },
          })) as unknown as typeof import('@supabase/supabase-js').createClient,
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Failed to scope Supabase client:/);
      assert.doesNotMatch(err.message, /anon_super_secret_key_999/);
      return true;
    }
  );

  // .schema('rate') returning an invalid scoped client without .from fails closed.
  for (const badScoped of [null, {}, [], withThrowingGetter({}, 'from')]) {
    await assert.rejects(
      () =>
        createRateSupabaseClientFromEnv(
          {
            SUPABASE_URL: 'https://example.supabase.co',
            SUPABASE_ANON_KEY: 'anon-valid-key',
          },
          {
            createClientFn: (() => ({
              schema: () => badScoped,
            })) as unknown as typeof import('@supabase/supabase-js').createClient,
          }
        ),
      /Supabase client method "from" is not available/
    );
  }
});

test('isDirectCliEntry guards pathToFileURL and formatFatalErrorMessage safely formats and redacts hostile errors', () => {
  // 1. pathToFileURL guard returns true only for exact matching valid path and never throws on hostile inputs.
  const validPath = '/tmp/item-inventory-report.ts';
  assert.equal(isDirectCliEntry(validPath, pathToFileURL(validPath).href), true);
  assert.equal(isDirectCliEntry('/tmp/other.ts', pathToFileURL(validPath).href), false);
  for (const badEntry of [
    '',
    null,
    undefined,
    123,
    {},
    Symbol('path'),
    '/tmp/bad\u0000path.ts',
    '/tmp/bad\npath.ts',
    '/tmp/bad\uD800path.ts',
    '/tmp/bad\uDC00path.ts',
  ]) {
    assert.equal(isDirectCliEntry(badEntry, pathToFileURL(validPath).href), false);
  }

  // 2. Hostile error objects: Object.create(null), Symbol, throwing toString, throwing/write-only message, revoked Proxy.
  assert.equal(formatFatalErrorMessage(Object.create(null)), 'unknown error');
  assert.equal(
    formatFatalErrorMessage(
      Object.assign(Object.create(null) as object, {
        message: 'null-proto Bearer secret_null_proto_tok',
      })
    ),
    'null-proto Bearer [REDACTED]'
  );

  assert.equal(formatFatalErrorMessage(Symbol()), 'Symbol()');
  const symOut = formatFatalErrorMessage(Symbol('Bearer secret_sym_tok_123'));
  assert.equal(symOut, 'Symbol(Bearer [REDACTED])');
  assert.doesNotMatch(symOut, /secret_sym_tok_123/);

  const throwingToString = {
    toString() {
      throw new Error('toString exploded');
    },
  };
  assert.equal(formatFatalErrorMessage(throwingToString), 'unknown error');

  const throwingToPrimitive = {
    [Symbol.toPrimitive]() {
      throw new Error('toPrimitive exploded');
    },
  };
  assert.equal(formatFatalErrorMessage(throwingToPrimitive), 'unknown error');

  const throwingErrMessage = new Error('hidden');
  Object.defineProperty(throwingErrMessage, 'message', {
    get() {
      throw new Error('message getter exploded');
    },
  });
  assert.equal(formatFatalErrorMessage(throwingErrMessage), 'unknown error');

  const writeOnlyErrMessage = new Error('hidden');
  Object.defineProperty(writeOnlyErrMessage, 'message', {
    set() {
      // Write-only.
    },
  });
  assert.equal(formatFatalErrorMessage(writeOnlyErrMessage), 'unknown error');

  const revokedErr = Proxy.revocable({}, {});
  revokedErr.revoke();
  assert.equal(formatFatalErrorMessage(revokedErr.proxy), 'unknown error');

  // 3. Redacts credentials, JWTs, API keys, query secrets, headers, env secrets, control chars, and lone surrogates.
  const jwt = makeFakeJwt();
  const envSecret = 'custom_anon_env_secret_777';
  const rawFatal = new Error(
    [
      'fatal\u0000\n',
      'https://alice:hunter2@db.example.co/rest',
      'https://tokenonly_secret@db2.example.co/rest',
      'Bearer bearer_tok_123456',
      'Basic dXNlcjpwYXNz',
      jwt,
      'sb_secret_abcdef123456',
      'sb_publishable_xyz987654',
      'https://db.example.co?apikey=query_key_123&token=query_tok_456',
      'apikey=hdr_key_789',
      'authorization: Bearer hdr_auth_999',
      envSecret,
      'tail\uD800ok',
    ].join(' ')
  );
  const formatted = formatFatalErrorMessage(rawFatal, {
    SUPABASE_ANON_KEY: envSecret,
  });
  assert.doesNotMatch(formatted, /\p{Cc}/u);
  assert.equal((formatted as string & { isWellFormed(): boolean }).isWellFormed(), true);
  assert.match(formatted, /\[REDACTED\]/);
  for (const leaked of [
    'alice:hunter2',
    'tokenonly_secret',
    'bearer_tok_123456',
    'dXNlcjpwYXNz',
    'sig_wave164_secret_98765',
    'sb_secret_abcdef123456',
    'sb_publishable_xyz987654',
    'query_key_123',
    'query_tok_456',
    'hdr_key_789',
    'hdr_auth_999',
    envSecret,
  ]) {
    assert.equal(formatted.includes(leaked), false, `expected secret to be redacted: ${leaked}`);
  }

  // redactSecrets directly also handles hostile values safely.
  assert.equal(redactSecrets(Object.create(null)), 'unknown error');
  assert.equal(redactSecrets(throwingToString), 'unknown error');
});
