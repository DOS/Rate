import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchAllPages, fetchByKey } from '../paging.js';
import { findRenamedKeys } from '../renamed-keys.js';
import type { RateSupabaseClient } from '../types.js';

function withThrowingGetter<T extends object>(target: T, key: string, secret: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(secret);
    },
  });
  return target;
}

function makeKeysetClient(
  handler: (callIndex: number, after: string | null, limitN: number) => unknown
): RateSupabaseClient {
  let callIndex = 0;
  return {
    from: () => {
      let after: string | null = null;
      const builder = {
        select: () => builder,
        gt: (_col: string, val: string) => {
          after = val;
          return builder;
        },
        order: () => builder,
        limit: (n: number) => {
          callIndex += 1;
          return Promise.resolve(handler(callIndex, after, n));
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
}

function makeRenamedKeysClient(
  handler: (kind: 'held' | 'rename', range: [number, number] | null, callIndex: number) => unknown
): {
  client: RateSupabaseClient;
  calls: Array<{ kind: 'held' | 'rename'; range: [number, number] | null }>;
} {
  const calls: Array<{ kind: 'held' | 'rename'; range: [number, number] | null }> = [];
  let callIndex = 0;
  const client = {
    from(table: string) {
      assert.equal(table, 'master_products');
      return {
        select(cols: string) {
          const kind: 'held' | 'rename' = cols.includes('rekeyed_from') ? 'rename' : 'held';
          let range: [number, number] | null = null;
          const builder = {
            in: () => builder,
            order: () => builder,
            range: (from: number, to: number) => {
              range = [from, to];
              return builder;
            },
            then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
              callIndex += 1;
              calls.push({ kind, range });
              return Promise.resolve(handler(kind, range, callIndex)).then(resolve, reject);
            },
          };
          return builder;
        },
      };
    },
  } as unknown as RateSupabaseClient;
  return { client, calls };
}

test('fetchAllPages fails closed on non-object, array, non-array data, and throwing getters on page 1 and mid-scan', async () => {
  const malformedEnvelopes: unknown[] = [
    null,
    undefined,
    'ok',
    42,
    true,
    false,
    [],
    [{ id: 1 }],
    () => ({ data: [], error: null }),
    Symbol('envelope'),
  ];

  for (const envelope of malformedEnvelopes) {
    await assert.rejects(
      () => fetchAllPages('scan\u0000env', () => Promise.resolve(envelope as never)),
      /^Error: scan env: PostgREST returned a malformed response envelope$/
    );
  }

  const revokedArr = Proxy.revocable<unknown[]>([], {});
  revokedArr.revoke();

  const nonArrayDataCases: Array<[Record<string, unknown>, RegExp]> = [
    [{ data: null, error: null }, /^Error: scan_data: PostgREST returned non-array data \(null\)$/],
    [
      { data: null, error: null, status: 200 },
      /^Error: scan_data: PostgREST returned non-array data \(null\)$/,
    ],
    [
      { data: undefined, error: null, status: 200 },
      /^Error: scan_data: PostgREST returned non-array data \(undefined\)$/,
    ],
    [
      { error: null, status: 200 },
      /^Error: scan_data: PostgREST returned non-array data \(undefined\)$/,
    ],
    [
      { data: {}, error: null, status: 200 },
      /^Error: scan_data: PostgREST returned non-array data \(object\)$/,
    ],
    [
      { data: 'ok', error: null, status: 200 },
      /^Error: scan_data: PostgREST returned non-array data \(string\)$/,
    ],
    [
      { data: 123, error: null, status: 200 },
      /^Error: scan_data: PostgREST returned non-array data \(number\)$/,
    ],
    [
      { data: true, error: null, status: 200 },
      /^Error: scan_data: PostgREST returned non-array data \(boolean\)$/,
    ],
    [
      { data: revokedArr.proxy, error: null, status: 200 },
      /^Error: scan_data: PostgREST returned non-array data \(object\)$/,
    ],
  ];

  for (const [envelope, expected] of nonArrayDataCases) {
    await assert.rejects(
      () => fetchAllPages('scan_data', () => Promise.resolve(envelope as never)),
      expected
    );
  }

  // Throwing getters on error, status, and data fail closed without leaking raw getter text.
  const getterCases: Array<[string, Record<string, unknown>, RegExp]> = [
    [
      'secret-error-getter-leak',
      withThrowingGetter(
        { data: [], status: 200 } as Record<string, unknown>,
        'error',
        'secret-error-getter-leak'
      ),
      /^getter_case: PostgREST response error getter threw$/,
    ],
    [
      'secret-status-getter-leak',
      withThrowingGetter(
        { data: [], error: null } as Record<string, unknown>,
        'status',
        'secret-status-getter-leak'
      ),
      /^getter_case: PostgREST response status getter threw$/,
    ],
    [
      'secret-data-getter-leak',
      withThrowingGetter(
        { error: null, status: 200 } as Record<string, unknown>,
        'data',
        'secret-data-getter-leak'
      ),
      /^getter_case: PostgREST response data getter threw$/,
    ],
  ];

  for (const [secret, envelope, expected] of getterCases) {
    await assert.rejects(
      () => fetchAllPages('getter_case', () => Promise.resolve(envelope as never)),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, expected);
        assert.ok(!err.message.includes(secret));
        return true;
      }
    );
  }

  // Mid-scan page 2 malformed envelopes must reject rather than returning truncated page 1 rows.
  const midScanBadPages: unknown[] = [
    null,
    [],
    { data: null, error: null, status: 200 },
    { data: {}, error: null, status: 200 },
    { data: 'ok', error: null, status: 200 },
    { error: null, status: 200 },
    withThrowingGetter(
      { error: null, status: 200 } as Record<string, unknown>,
      'data',
      'mid-data-leak'
    ),
    withThrowingGetter(
      { data: [], status: 200 } as Record<string, unknown>,
      'error',
      'mid-error-leak'
    ),
    withThrowingGetter(
      { data: [], error: null } as Record<string, unknown>,
      'status',
      'mid-status-leak'
    ),
  ];

  for (const badPage2 of midScanBadPages) {
    let pageNum = 0;
    await assert.rejects(
      () =>
        fetchAllPages('mid_all', () => {
          pageNum += 1;
          if (pageNum === 1) {
            return Promise.resolve({ data: [{ id: 1 }, { id: 2 }], error: null, status: 200 });
          }
          return Promise.resolve(badPage2 as never);
        }),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^mid_all: PostgREST /);
        assert.ok(!err.message.includes('-leak'));
        return true;
      }
    );
  }

  // Polluted Object.prototype.data must not satisfy own-property data check.
  const prevDataDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'data');
  try {
    Object.defineProperty(Object.prototype, 'data', {
      value: [{ id: 'polluted-row' }],
      configurable: true,
      writable: true,
    });
    await assert.rejects(
      () =>
        fetchAllPages('proto_data', () => Promise.resolve({ error: null, status: 200 } as never)),
      /^Error: proto_data: PostgREST returned non-array data \(undefined\)$/
    );
    // Legitimate empty pages remain unaffected.
    assert.deepEqual(
      await fetchAllPages('empty_no_status', () => Promise.resolve({ data: [], error: null })),
      []
    );
    assert.deepEqual(
      await fetchAllPages('empty_200', () =>
        Promise.resolve({ data: [], error: null, status: 200 })
      ),
      []
    );
  } finally {
    if (prevDataDesc) {
      Object.defineProperty(Object.prototype, 'data', prevDataDesc);
    } else {
      Reflect.deleteProperty(Object.prototype, 'data');
    }
  }
});

test('fetchByKey fails closed on non-object, array, non-array data, and throwing getters on page 1 and mid-scan', async () => {
  for (const envelope of [null, undefined, 'ok', 123, true, [], [{ id: 'k-1' }]]) {
    const client = makeKeysetClient(() => envelope);
    await assert.rejects(
      () => fetchByKey(client, 'products', 'id', 'id'),
      /^Error: products: PostgREST returned a malformed response envelope$/
    );
  }

  const revokedArr = Proxy.revocable<unknown[]>([], {});
  revokedArr.revoke();

  const nonArrayDataCases: Array<[Record<string, unknown>, RegExp]> = [
    [{ data: null, error: null }, /^Error: products: PostgREST returned non-array data \(null\)$/],
    [
      { data: null, error: null, status: 200 },
      /^Error: products: PostgREST returned non-array data \(null\)$/,
    ],
    [
      { data: undefined, error: null, status: 200 },
      /^Error: products: PostgREST returned non-array data \(undefined\)$/,
    ],
    [
      { error: null, status: 200 },
      /^Error: products: PostgREST returned non-array data \(undefined\)$/,
    ],
    [
      { data: {}, error: null, status: 200 },
      /^Error: products: PostgREST returned non-array data \(object\)$/,
    ],
    [
      { data: 'ok', error: null, status: 200 },
      /^Error: products: PostgREST returned non-array data \(string\)$/,
    ],
    [
      { data: 99, error: null, status: 200 },
      /^Error: products: PostgREST returned non-array data \(number\)$/,
    ],
    [
      { data: false, error: null, status: 200 },
      /^Error: products: PostgREST returned non-array data \(boolean\)$/,
    ],
    [
      { data: revokedArr.proxy, error: null, status: 200 },
      /^Error: products: PostgREST returned non-array data \(object\)$/,
    ],
  ];

  for (const [envelope, expected] of nonArrayDataCases) {
    const client = makeKeysetClient(() => envelope);
    await assert.rejects(() => fetchByKey(client, 'products', 'id', 'id'), expected);
  }

  // Throwing getters on error, status, and data fail closed without leaking raw getter text.
  const getterCases: Array<[string, Record<string, unknown>, RegExp]> = [
    [
      'keyset-err-secret',
      withThrowingGetter(
        { data: [], status: 200 } as Record<string, unknown>,
        'error',
        'keyset-err-secret'
      ),
      /^products: PostgREST response error getter threw$/,
    ],
    [
      'keyset-status-secret',
      withThrowingGetter(
        { data: [], error: null } as Record<string, unknown>,
        'status',
        'keyset-status-secret'
      ),
      /^products: PostgREST response status getter threw$/,
    ],
    [
      'keyset-data-secret',
      withThrowingGetter(
        { error: null, status: 200 } as Record<string, unknown>,
        'data',
        'keyset-data-secret'
      ),
      /^products: PostgREST response data getter threw$/,
    ],
  ];

  for (const [secret, envelope, expected] of getterCases) {
    const client = makeKeysetClient(() => envelope);
    await assert.rejects(
      () => fetchByKey(client, 'products', 'id', 'id'),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, expected);
        assert.ok(!err.message.includes(secret));
        return true;
      }
    );
  }

  // Mid-scan page 2 malformed envelopes reject rather than returning truncated page 1 rows.
  const midScanBadPages: unknown[] = [
    null,
    [],
    { data: null, error: null, status: 200 },
    { data: {}, error: null, status: 200 },
    { data: 'ok', error: null, status: 200 },
    { error: null, status: 200 },
    withThrowingGetter(
      { error: null, status: 200 } as Record<string, unknown>,
      'data',
      'mid-key-data'
    ),
    withThrowingGetter(
      { data: [], status: 200 } as Record<string, unknown>,
      'error',
      'mid-key-err'
    ),
    withThrowingGetter(
      { data: [], error: null } as Record<string, unknown>,
      'status',
      'mid-key-status'
    ),
  ];

  for (const badPage2 of midScanBadPages) {
    const client = makeKeysetClient(callIndex => {
      if (callIndex === 1) {
        return { data: [{ id: 'k-001' }, { id: 'k-002' }], error: null, status: 200 };
      }
      return badPage2;
    });
    await assert.rejects(
      () => fetchByKey(client, 'products', 'id', 'id', q => q, 2),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^products: PostgREST /);
        assert.ok(!err.message.includes('mid-key-'));
        return true;
      }
    );
  }

  // Legitimate empty pages and multi-page scans remain valid.
  const okEmpty = makeKeysetClient(() => ({ data: [], error: null, status: 200 }));
  assert.deepEqual(await fetchByKey(okEmpty, 'products', 'id', 'id'), []);

  const okMulti = makeKeysetClient(callIndex =>
    callIndex === 1
      ? { data: [{ id: 'a-1' }, { id: 'a-2' }], error: null, status: 200 }
      : { data: [], error: null }
  );
  assert.deepEqual(await fetchByKey<{ id: string }>(okMulti, 'products', 'id', 'id'), [
    { id: 'a-1' },
    { id: 'a-2' },
  ]);
});

test('findRenamedKeys fails soft on non-object, array, non-array data, bad status, and throwing getters on held and rename passes', async () => {
  const OLD_KEY = 'brand:old-item:v1';
  const NEW_KEY = 'brand:new-item:v2';

  const revokedArr = Proxy.revocable<unknown[]>([], {});
  revokedArr.revoke();

  const badEnvelopes: unknown[] = [
    null,
    undefined,
    'ok',
    123,
    true,
    [],
    [{ model_key: NEW_KEY, rekeyed_from: OLD_KEY }],
    { data: null, error: null, status: 200 },
    { data: undefined, error: null, status: 200 },
    { error: null, status: 200 },
    { data: {}, error: null, status: 200 },
    { data: 'ok', error: null, status: 200 },
    { data: 42, error: null, status: 200 },
    { data: true, error: null, status: 200 },
    { data: revokedArr.proxy, error: null, status: 200 },
    { data: [], error: null, status: 204 },
    { data: [], error: null, status: 429 },
    { data: [], error: null, status: 503 },
    { data: [], error: null, status: 416 },
    { data: [], error: null, status: 0 },
    { data: [], error: null, status: -0 },
    { data: [], error: null, status: -1 },
    { data: [], error: null, status: 199 },
    { data: [], error: null, status: 300 },
    { data: [], error: null, status: 200.5 },
    { data: [], error: null, status: Number.NaN },
    { data: [], error: null, status: Number.POSITIVE_INFINITY },
    { data: [], error: null, status: '200' },
    { data: [], error: null, status: null },
    { data: [], error: null, status: true },
    withThrowingGetter({ data: [], error: null } as Record<string, unknown>, 'status', 'rk-status'),
    withThrowingGetter({ data: [], status: 200 } as Record<string, unknown>, 'error', 'rk-error'),
    withThrowingGetter({ error: null, status: 200 } as Record<string, unknown>, 'data', 'rk-data'),
    withThrowingGetter(
      { data: [], error: null, status: 200 } as Record<string, unknown>,
      'count',
      'rk-count'
    ),
  ];

  // Pass 1 (held query) malformed envelope must abort immediately so held keys are never misclassified as missing.
  for (const badEnv of badEnvelopes) {
    const { client, calls } = makeRenamedKeysClient(kind => {
      if (kind === 'held') return badEnv;
      return {
        data: [{ model_key: NEW_KEY, rekeyed_from: OLD_KEY }],
        error: null,
        status: 200,
        count: 1,
      };
    });
    const found = await findRenamedKeys(client, [OLD_KEY]);
    assert.equal(found.size, 0);
    assert.equal(
      calls.filter(c => c.kind === 'rename').length,
      0,
      'must not proceed to rename query when held-key query returned a malformed envelope'
    );
  }

  // Pass 2 (rename query) malformed envelope must return empty Map rather than false/partial hints.
  for (const badEnv of badEnvelopes) {
    const { client } = makeRenamedKeysClient(kind => {
      if (kind === 'held') {
        return { data: [], error: null, status: 200, count: 0 };
      }
      return badEnv;
    });
    const found = await findRenamedKeys(client, [OLD_KEY]);
    assert.equal(found.size, 0);
  }

  // Mid-scan page 2 failure on rename pass must return empty Map instead of truncated page 1 rows.
  const midScanBadPage2Cases: unknown[] = [
    { data: null, error: null, status: 204 },
    { data: null, error: null, status: 429 },
    { data: null, error: null, status: 503 },
    { data: null, error: null, status: 0 },
    { data: null, error: null, status: 200 },
    { data: {}, error: null, status: 200 },
    null,
    [],
    withThrowingGetter(
      { data: [], error: null, status: 200 } as Record<string, unknown>,
      'count',
      'p2-count'
    ),
    withThrowingGetter({ error: null, status: 200 } as Record<string, unknown>, 'data', 'p2-data'),
    withThrowingGetter({ data: [], error: null } as Record<string, unknown>, 'status', 'p2-status'),
  ];

  const page1Rows = Array.from({ length: 1_000 }, (_, i) => ({
    model_key: `brand:target-${String(i).padStart(4, '0')}:v2`,
    rekeyed_from: OLD_KEY,
  }));

  for (const badPage2 of midScanBadPage2Cases) {
    const { client } = makeRenamedKeysClient((kind, range) => {
      if (kind === 'held') {
        return { data: [], error: null, status: 200, count: 0 };
      }
      if ((range?.[0] ?? 0) === 0) {
        return { data: page1Rows, error: null, status: 200, count: 1_250 };
      }
      return badPage2;
    });
    const found = await findRenamedKeys(client, [OLD_KEY]);
    assert.equal(found.size, 0);
  }

  // Valid PGRST103 EOF with status 416 (and with omitted status) at from > 0 preserves page 1 rows.
  for (const status416 of [416, undefined]) {
    const { client } = makeRenamedKeysClient((kind, range) => {
      if (kind === 'held') {
        return { data: [], error: null, status: 200, count: 0 };
      }
      if ((range?.[0] ?? 0) === 0) {
        return { data: page1Rows, error: null, status: 206, count: null };
      }
      return {
        data: null,
        error: { code: 'PGRST103', message: 'Requested range not satisfiable' },
        ...(status416 !== undefined ? { status: status416 } : {}),
      };
    });
    const found = await findRenamedKeys(client, [OLD_KEY]);
    assert.equal(found.get(OLD_KEY)?.length, 1_000);
  }

  // PGRST103 paired with a non-416 HTTP status (e.g., 503) or throwing status getter fails soft.
  for (const badPgrst103 of [
    { data: null, error: { code: 'PGRST103', message: 'range' }, status: 503 },
    withThrowingGetter(
      { data: null, error: { code: 'PGRST103', message: 'range' } } as Record<string, unknown>,
      'status',
      'pgrst103-status'
    ),
  ]) {
    const { client } = makeRenamedKeysClient((kind, range) => {
      if (kind === 'held') {
        return { data: [], error: null, status: 200, count: 0 };
      }
      if ((range?.[0] ?? 0) === 0) {
        return { data: page1Rows, error: null, status: 200, count: null };
      }
      return badPgrst103;
    });
    const found = await findRenamedKeys(client, [OLD_KEY]);
    assert.equal(found.size, 0);
  }

  // Valid exact count termination stops cleanly after page 2 without fetching page 3.
  const page2Rows = Array.from({ length: 250 }, (_, i) => ({
    model_key: `brand:target-${String(1_000 + i).padStart(4, '0')}:v2`,
    rekeyed_from: OLD_KEY,
  }));
  const countRun = makeRenamedKeysClient((kind, range) => {
    if (kind === 'held') {
      return { data: [], error: null, status: 200, count: 0 };
    }
    if ((range?.[0] ?? 0) === 0) {
      return { data: page1Rows, error: null, status: 206, count: 1_250 };
    }
    return { data: page2Rows, error: null, status: 200, count: 1_250 };
  });
  const countFound = await findRenamedKeys(countRun.client, [OLD_KEY]);
  assert.equal(countFound.get(OLD_KEY)?.length, 1_250);
  assert.equal(countRun.calls.filter(c => c.kind === 'rename').length, 2);

  // Polluted Object.prototype status/error/data/count are ignored.
  const protoKeys = ['status', 'error', 'data', 'count'] as const;
  const savedDescs = new Map<string, PropertyDescriptor | undefined>();
  for (const key of protoKeys) {
    savedDescs.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  try {
    Object.defineProperty(Object.prototype, 'status', {
      value: 503,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'error', {
      value: { message: 'polluted' },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'data', {
      value: 'polluted',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'count', {
      value: 0,
      configurable: true,
      writable: true,
    });

    const { client } = makeRenamedKeysClient((kind, range) => {
      if (kind === 'held') return { data: [], error: null };
      return (range?.[0] ?? 0) === 0
        ? { data: [{ model_key: NEW_KEY, rekeyed_from: OLD_KEY }], error: null }
        : { data: [], error: null };
    });
    const found = await findRenamedKeys(client, [OLD_KEY]);
    assert.deepEqual(found.get(OLD_KEY), [NEW_KEY]);
  } finally {
    for (const key of protoKeys) {
      const desc = savedDescs.get(key);
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
  }
});
