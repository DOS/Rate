import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  MAX_FETCH_ALL_PAGES_CEILING,
  fetchAllPages,
  fetchByKey,
  type FetchByKeyOptions,
} from '../paging.js';
import type { RateSupabaseClient } from '../types.js';

function withThrowingStatusGetter(target: Record<string, unknown>): Record<string, unknown> {
  Object.defineProperty(target, 'status', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('raw status getter exploded');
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

test('fetchAllPages fails closed on error-less non-2xx, 204, 0, and negative HTTP statuses', async () => {
  const failingStatuses = [503, 502, 500, 504, 429, 401, 403, 404, 300, 304, 204, 199, 100, 0, -1];

  for (const status of failingStatuses) {
    // Error-less empty/null data (would otherwise look like EOF) must throw.
    await assert.rejects(
      () =>
        fetchAllPages('scan\u0000label', () =>
          Promise.resolve({ data: null, error: null, status })
        ),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^scan label: /);
        assert.ok(
          err.message.includes(String(status)),
          `expected status ${status} in "${err.message}"`
        );
        return true;
      }
    );

    // Error-less non-empty data with a bad status must also fail closed.
    await assert.rejects(
      () =>
        fetchAllPages('scan_rows', () =>
          Promise.resolve({ data: [{ id: 1 }], error: null, status })
        ),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^scan_rows: /);
        assert.ok(err.message.includes(String(status)));
        return true;
      }
    );
  }

  // -0 is treated as HTTP status 0 and fails closed.
  await assert.rejects(
    () => fetchAllPages('neg_zero', () => Promise.resolve({ data: null, error: null, status: -0 })),
    /neg_zero: PostgREST returned HTTP status 0/
  );

  // Mid-scan status failure on page 2 must reject instead of returning truncated page 1 rows.
  let pageNum = 0;
  await assert.rejects(
    () =>
      fetchAllPages('mid_scan', () => {
        pageNum += 1;
        if (pageNum === 1) {
          return Promise.resolve({ data: [{ id: 1 }, { id: 2 }], error: null, status: 200 });
        }
        return Promise.resolve({ data: null, error: null, status: 503 });
      }),
    /mid_scan: PostgREST returned HTTP status 503/
  );
});

test('fetchAllPages fails closed on non-integer, non-finite, non-number, and throwing-getter status', async () => {
  const invalidStatuses: Array<[unknown, RegExp]> = [
    [Number.NaN, /invalid_status:.*NaN/],
    [Number.POSITIVE_INFINITY, /invalid_status:.*Infinity/],
    [Number.NEGATIVE_INFINITY, /invalid_status:.*-Infinity/],
    [200.5, /invalid_status:.*200\.5/],
    [null, /invalid_status:.*null/],
    ['503', /invalid_status:.*string/],
    ['200', /invalid_status:.*string/],
    [true, /invalid_status:.*boolean/],
    [{}, /invalid_status:.*object/],
    [Symbol('status'), /invalid_status:.*symbol/],
  ];

  for (const [badStatus, expectedPattern] of invalidStatuses) {
    await assert.rejects(
      () =>
        fetchAllPages('invalid_status', () =>
          Promise.resolve({ data: [], error: null, status: badStatus as unknown as number })
        ),
      expectedPattern
    );
  }

  const throwingStatusRes = withThrowingStatusGetter({ data: [], error: null });
  await assert.rejects(
    () =>
      fetchAllPages('getter_status', () =>
        Promise.resolve(
          throwingStatusRes as unknown as {
            data: unknown[] | null;
            error: { message: string } | null;
            status?: number;
          }
        )
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /^getter_status: /);
      assert.ok(!err.message.includes('raw status getter exploded'));
      return true;
    }
  );
});

test('fetchByKey fails closed on error-less non-2xx, 204, 0, invalid, and throwing-getter status', async () => {
  const failingStatuses = [503, 502, 500, 504, 429, 401, 204, 0, -1];

  for (const status of failingStatuses) {
    const client = makeKeysetClient(() => ({ data: null, error: null, status }));
    await assert.rejects(
      () => fetchByKey(client, 'products', 'id', 'id'),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^products: /);
        assert.ok(
          err.message.includes(String(status)),
          `expected status ${status} in "${err.message}"`
        );
        return true;
      }
    );
  }

  const invalidStatuses: unknown[] = [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    200.5,
    null,
    '503',
  ];
  for (const badStatus of invalidStatuses) {
    const client = makeKeysetClient(() => ({ data: [], error: null, status: badStatus }));
    await assert.rejects(() => fetchByKey(client, 'products', 'id', 'id'), /^Error: products: /);
  }

  // Throwing status getter fails closed without leaking raw getter error.
  const throwingClient = makeKeysetClient(() =>
    withThrowingStatusGetter({ data: [], error: null })
  );
  await assert.rejects(
    () => fetchByKey(throwingClient, 'products', 'id', 'id'),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /^products: /);
      assert.ok(!err.message.includes('raw status getter exploded'));
      return true;
    }
  );

  // Mid-scan page 2 status 503 throws instead of silently returning truncated page 1 rows.
  const midScanClient = makeKeysetClient(callIndex => {
    if (callIndex === 1) {
      return { data: [{ id: 'p-001' }, { id: 'p-002' }], error: null, status: 200 };
    }
    return { data: null, error: null, status: 503 };
  });
  await assert.rejects(
    () => fetchByKey(midScanClient, 'products', 'id', 'id', q => q, 2),
    /products: PostgREST returned HTTP status 503/
  );
});

test('omitted status, valid 2xx/206 status, polluted Object.prototype.status, and real Supabase 204/206 handling', async () => {
  // Omitted status and explicit status: undefined remain compatible on both helpers.
  let allCall = 0;
  const omittedAll = await fetchAllPages<{ id: number }>('omitted_all', () => {
    allCall += 1;
    if (allCall === 1) {
      return Promise.resolve({ data: [{ id: 1 }], error: null });
    }
    if (allCall === 2) {
      return Promise.resolve({ data: [{ id: 2 }], error: null, status: undefined });
    }
    return Promise.resolve({ data: [], error: null, status: 206 });
  });
  assert.deepEqual(omittedAll, [{ id: 1 }, { id: 2 }]);

  const omittedKeyClient = makeKeysetClient(callIndex => {
    if (callIndex === 1) return { data: [{ id: 'k-1' }], error: null };
    if (callIndex === 2) return { data: [{ id: 'k-2' }], error: null, status: undefined };
    return { data: [], error: null, status: 206 };
  });
  assert.deepEqual(await fetchByKey<{ id: string }>(omittedKeyClient, 'items', 'id', 'id'), [
    { id: 'k-1' },
    { id: 'k-2' },
  ]);

  // Explicit error takes precedence when both error and bad status exist.
  await assert.rejects(
    () =>
      fetchAllPages('explicit_err', () =>
        Promise.resolve({ data: null, error: { message: 'jwt expired' }, status: 401 })
      ),
    /explicit_err: jwt expired/
  );

  // Inherited Object.prototype.status must be ignored when own status is absent.
  const prevDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'status');
  try {
    Object.defineProperty(Object.prototype, 'status', {
      value: 503,
      configurable: true,
      writable: true,
    });
    let call = 0;
    const rows = await fetchAllPages<{ id: number }>('proto_status', () => {
      call += 1;
      return Promise.resolve({ data: call === 1 ? [{ id: 1 }] : [], error: null });
    });
    assert.deepEqual(rows, [{ id: 1 }]);
  } finally {
    if (prevDesc) {
      Object.defineProperty(Object.prototype, 'status', prevDesc);
    } else {
      Reflect.deleteProperty(Object.prototype, 'status');
    }
  }

  // Real @supabase/supabase-js client: 206 succeeds, 204 mid-scan fails closed.
  let fetchPage = 0;
  const real206Client = createClient('https://example.supabase.co', 'anon-test-key', {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: async () => {
        fetchPage += 1;
        if (fetchPage === 1) {
          return new Response(JSON.stringify([{ id: 'r-1' }, { id: 'r-2' }]), {
            status: 206,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  }).schema('rate');

  const ok206Rows = await fetchByKey<{ id: string }>(
    real206Client as unknown as RateSupabaseClient,
    'products',
    'id',
    'id',
    q => q,
    2
  );
  assert.deepEqual(ok206Rows, [{ id: 'r-1' }, { id: 'r-2' }]);

  let fetch204Page = 0;
  const real204Client = createClient('https://example.supabase.co', 'anon-test-key', {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: async () => {
        fetch204Page += 1;
        if (fetch204Page === 1) {
          return new Response(JSON.stringify([{ id: 'r-1' }]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(null, { status: 204 });
      },
    },
  }).schema('rate');

  await assert.rejects(
    () =>
      fetchByKey<{ id: string }>(
        real204Client as unknown as RateSupabaseClient,
        'products',
        'id',
        'id',
        q => q,
        1
      ),
    /products: PostgREST returned HTTP status 204/
  );
});

test('fetchByKey enforces bounded maxPages ceiling and allows >500-page keyset scans', async () => {
  // Exact boundary: 3 non-empty pages followed by empty page with maxPages=3 succeeds.
  const exactClient = makeKeysetClient(callIndex => {
    if (callIndex <= 3) {
      const base = (callIndex - 1) * 2;
      return {
        data: [
          { id: `k-${String(base + 1).padStart(5, '0')}` },
          { id: `k-${String(base + 2).padStart(5, '0')}` },
        ],
        error: null,
        status: 200,
      };
    }
    return { data: [], error: null, status: 200 };
  });
  const exactOpts: FetchByKeyOptions = { pageSize: 2, maxPages: 3 };
  const exactRows = await fetchByKey<{ id: string }>(
    exactClient,
    'bounded_table',
    'id',
    'id',
    q => q,
    exactOpts
  );
  assert.equal(exactRows.length, 6);

  // Misbehaving server returning ever-advancing cursors throws once maxPages is exceeded.
  const runawayClient = makeKeysetClient(callIndex => ({
    data: [{ id: `run-${String(callIndex).padStart(6, '0')}` }],
    error: null,
    status: 200,
  }));
  await assert.rejects(
    () =>
      fetchByKey<{ id: string }>(runawayClient, 'runaway_table', 'id', 'id', q => q, {
        pageSize: 1,
        maxPages: 3,
      }),
    /runaway_table: exceeded maxPages \(3\) after cursor "run-000003"/
  );

  // Minimum maxPages=1 allows 1 non-empty page + EOF, and rejects on page 2.
  const onePageClient = makeKeysetClient(callIndex =>
    callIndex === 1
      ? { data: [{ id: 'only-1' }], error: null, status: 200 }
      : { data: [], error: null, status: 200 }
  );
  assert.deepEqual(
    await fetchByKey<{ id: string }>(onePageClient, 'one_page', 'id', 'id', q => q, {
      pageSize: 1,
      maxPages: 1,
    }),
    [{ id: 'only-1' }]
  );

  const twoPageRunaway = makeKeysetClient(callIndex => ({
    data: [{ id: `two-${callIndex}` }],
    error: null,
    status: 200,
  }));
  await assert.rejects(
    () =>
      fetchByKey<{ id: string }>(twoPageRunaway, 'two_page', 'id', 'id', q => q, {
        pageSize: 1,
        maxPages: 1,
      }),
    /two_page: exceeded maxPages \(1\) after cursor "two-1"/
  );

  // Supports >500 pages cleanly (e.g., 550 pages with default maxPages or explicit maxPages=600).
  const deepClient = makeKeysetClient(callIndex =>
    callIndex <= 550
      ? { data: [{ id: `deep-${String(callIndex).padStart(5, '0')}` }], error: null, status: 200 }
      : { data: [], error: null, status: 200 }
  );
  const deepRows = await fetchByKey<{ id: string }>(deepClient, 'deep_scan', 'id', 'id', q => q, {
    pageSize: 1,
    maxPages: 600,
  });
  assert.equal(deepRows.length, 550);

  // Oversized maxPages (> MAX_FETCH_ALL_PAGES_CEILING) is clamped to MAX_FETCH_ALL_PAGES_CEILING.
  const clampedCeilingClient = makeKeysetClient(callIndex => ({
    data: [{ id: `ceil-${String(callIndex).padStart(6, '0')}` }],
    error: null,
    status: 200,
  }));
  await assert.rejects(
    () =>
      fetchByKey<{ id: string }>(clampedCeilingClient, 'ceiling_table', 'id', 'id', q => q, {
        pageSize: 1,
        maxPages: MAX_FETCH_ALL_PAGES_CEILING + 500,
      }),
    new RegExp(
      `ceiling_table: exceeded maxPages \\(${MAX_FETCH_ALL_PAGES_CEILING}\\) after cursor "ceil-010000"`
    )
  );

  // Invalid maxPages (NaN, Infinity, <= 0, throwing getter) and polluted Object.prototype.maxPages
  // safely fall back to MAX_FETCH_ALL_PAGES_CEILING instead of allowing unbounded loops or breaking.
  const throwingMaxPagesOpts: Record<string, unknown> = { pageSize: 1 };
  Object.defineProperty(throwingMaxPagesOpts, 'maxPages', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('maxPages getter exploded');
    },
  });

  const prevMaxPagesDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'maxPages');
  try {
    Object.defineProperty(Object.prototype, 'maxPages', {
      value: 1,
      configurable: true,
      writable: true,
    });
    for (const opts of [
      {},
      { pageSize: 1, maxPages: Number.NaN },
      { pageSize: 1, maxPages: Number.POSITIVE_INFINITY },
      { pageSize: 1, maxPages: 0 },
      { pageSize: 1, maxPages: -5 },
      throwingMaxPagesOpts,
    ]) {
      const multiClient = makeKeysetClient(callIndex =>
        callIndex <= 3
          ? { data: [{ id: `ok-${callIndex}` }], error: null, status: 200 }
          : { data: [], error: null, status: 200 }
      );
      const rows = await fetchByKey<{ id: string }>(
        multiClient,
        'fallback_table',
        'id',
        'id',
        q => q,
        opts as FetchByKeyOptions
      );
      assert.equal(rows.length, 3);
    }
  } finally {
    if (prevMaxPagesDesc) {
      Object.defineProperty(Object.prototype, 'maxPages', prevMaxPagesDesc);
    } else {
      Reflect.deleteProperty(Object.prototype, 'maxPages');
    }
  }

  // Control characters in cursor are sanitized in the exceeded maxPages error message.
  const ctrlCursorClient = makeKeysetClient(callIndex => ({
    data: [{ id: `bad\u0000\u0085cur-${callIndex}` }],
    error: null,
    status: 200,
  }));
  await assert.rejects(
    () =>
      fetchByKey<{ id: string }>(ctrlCursorClient, 'ctrl_table', 'id', 'id', q => q, {
        pageSize: 1,
        maxPages: 1,
      }),
    /ctrl_table: exceeded maxPages \(1\) after cursor "bad cur-1"/
  );
});
