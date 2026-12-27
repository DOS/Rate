/**
 * Wave 160 hardening tests for DOS/Rate#5535:
 * - PostgREST read envelope fail-closed checks (non-plain envelopes, throwing/write-only
 *   error/status/data accessors, falsy/non-null errors, message/code/details extraction,
 *   invalid/non-2xx/204/205 HTTP status, non-array data, unreadable data.length).
 * - MAX_PAGES = 10_000 pagination cap and hostile thenable isolation in awaitQueryResult.
 * - CLI env lookup (whitespace-only primary fallback, throwing/write-only env getters,
 *   control chars / lone surrogates in URL/key), loadListings array validation, and
 *   guarded/sanitized stderr & fatal error logging.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_PAGES,
  formatFatalErrorMessage,
  loadFreshnessListings,
  parseFreshnessArgs,
  runListingFreshnessReportCli,
  type FreshnessListing,
} from '../jobs/listing-freshness-report.js';
import type { RateSupabaseClient } from '../types.js';

const NOW = Date.parse('2026-12-27T00:00:00Z');
const SAMPLE_ROW = {
  id: 'p-1',
  platform: 'shopee',
  availability: 'in_stock',
  last_crawled_at: '2026-12-20T00:00:00.000Z',
};

function makeClient(resolvePage: (callIndex: number) => unknown): RateSupabaseClient {
  let callIndex = 0;
  const builder = {
    select: () => builder,
    eq: () => builder,
    gt: () => builder,
    order: () => builder,
    limit: () => {
      callIndex += 1;
      return resolvePage(callIndex);
    },
  };
  return {
    from: () => builder,
  } as unknown as RateSupabaseClient;
}

function makeCliClientFactory(
  capturedCalls: Array<{ url: string; key: string }> = []
): typeof import('@supabase/supabase-js').createClient {
  return ((url: string, key: string) => {
    capturedCalls.push({ url, key });
    return {
      schema: () => makeClient(() => Promise.resolve({ data: [], error: null })),
    };
  }) as unknown as typeof import('@supabase/supabase-js').createClient;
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

test('readSupabaseResponse fails closed on non-plain envelopes and multi-page truncation', async () => {
  class FakeEnvelope {
    data = [];
    error = null;
  }

  const ownKeysThrowingProxy = new Proxy(
    { data: [], error: null },
    {
      ownKeys() {
        throw new Error('ownKeys trap exploded');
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
    42,
    true,
    [],
    new Date(),
    new Map(),
    new FakeEnvelope(),
    ownKeysThrowingProxy,
    ownProtoEnvelope,
  ];

  for (const envelope of malformedEnvelopes) {
    const client = makeClient(() => Promise.resolve(envelope));
    await assert.rejects(
      () => loadFreshnessListings(client),
      /products: PostgREST returned a malformed response envelope/
    );
  }

  // Revoked Proxy returned directly or via thenable fails closed.
  const revoked = Proxy.revocable({ data: [], error: null }, {});
  revoked.revoke();
  await assert.rejects(
    () => loadFreshnessListings(makeClient(() => revoked.proxy)),
    /revoked|malformed/i
  );
  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() => ({
          then(onFulfilled: (v: unknown) => void) {
            onFulfilled(revoked.proxy);
          },
        }))
      ),
    /revoked|malformed/i
  );

  // Page 1 valid, page 2 malformed envelope must fail closed instead of silently returning page 1.
  const truncatedClient = makeClient(page =>
    Promise.resolve(page === 1 ? { data: [SAMPLE_ROW], error: null } : null)
  );
  await assert.rejects(
    () => loadFreshnessListings(truncatedClient),
    /products: PostgREST returned a malformed response envelope/
  );
});

test('readSupabaseResponse fails closed on throwing and write-only error/status/data accessors', async () => {
  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() => Promise.resolve(withThrowingGetter({ data: [] }, 'error')))
      ),
    /products: unknown error/
  );

  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() => Promise.resolve(withWriteOnlyAccessor({ data: [] }, 'error')))
      ),
    /products: unknown error/
  );

  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() => Promise.resolve(withThrowingGetter({ data: [], error: null }, 'status')))
      ),
    /products: PostgREST response status getter threw/
  );

  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() =>
          Promise.resolve(withWriteOnlyAccessor({ data: [], error: null }, 'status'))
        )
      ),
    /products: PostgREST response status is a write-only accessor/
  );

  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() => Promise.resolve(withThrowingGetter({ error: null }, 'data')))
      ),
    /products: PostgREST response data getter threw/
  );

  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() => Promise.resolve(withWriteOnlyAccessor({ error: null }, 'data')))
      ),
    /products: PostgREST response data is a write-only accessor/
  );
});

test('readSupabaseResponse fails closed on non-null/non-undefined error values and extracts message/code/details', async () => {
  // Falsy non-null errors must fail closed (never ignored).
  await assert.rejects(
    () => loadFreshnessListings(makeClient(() => Promise.resolve({ data: [], error: false }))),
    /products: unexpected error value \(false\)/
  );

  await assert.rejects(
    () => loadFreshnessListings(makeClient(() => Promise.resolve({ data: [], error: 0 }))),
    /products: unexpected error value \(0\)/
  );

  await assert.rejects(
    () => loadFreshnessListings(makeClient(() => Promise.resolve({ data: [], error: -0 }))),
    /products: unexpected error value \(-0\)/
  );

  await assert.rejects(
    () => loadFreshnessListings(makeClient(() => Promise.resolve({ data: [], error: '' }))),
    /products: unknown error/
  );

  await assert.rejects(
    () => loadFreshnessListings(makeClient(() => Promise.resolve({ data: [], error: '   ' }))),
    /products: unknown error/
  );

  await assert.rejects(
    () => loadFreshnessListings(makeClient(() => Promise.resolve({ data: [], error: {} }))),
    /products: unknown error/
  );

  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() => Promise.resolve({ data: [], error: { code: 'PGRST301' } }))
      ),
    /products: code: PGRST301/
  );

  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() => Promise.resolve({ data: [], error: { details: 'RLS denied' } }))
      ),
    /products: details: RLS denied/
  );

  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() =>
          Promise.resolve({
            status: 200,
            data: [],
            error: {
              message: 'permission denied\u0000',
              code: '42501',
              details: 'policy blocked',
            },
          })
        )
      ),
    /products: permission denied \(code: 42501; details: policy blocked\)/
  );

  // Error messages with secrets (including JWTs straddling the 500-char boundary) are redacted before truncation.
  const boundaryJwt = [
    `${'eyJ'}hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9`,
    `${'eyJ'}yb2xlIjoiYW5vbiIsInN1YiI6InVzZXItMTIzIn0`,
    'sig1234567890',
  ].join('.');
  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() =>
          Promise.resolve({
            data: null,
            error: {
              message: `${'a'.repeat(485)} ${boundaryJwt} Bearer super_secret_token_12345`,
            },
          })
        )
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /\[REDACTED\]/);
      assert.doesNotMatch(err.message, /hbGciOiJIUzI1Ni/);
      assert.doesNotMatch(err.message, /super_secret_token_12345/);
      return true;
    }
  );
});

test('readSupabaseResponse validates HTTP status and rejects 204/205/non-2xx/invalid while keeping omitted and 200/206 valid', async () => {
  // Omitted status, 200, and 206 succeed.
  for (const status of [undefined, 200, 206]) {
    const client = makeClient(page => {
      const base = page === 1 ? { data: [SAMPLE_ROW], error: null } : { data: [], error: null };
      return Promise.resolve(status === undefined ? base : { ...base, status });
    });
    const rows = await loadFreshnessListings(client);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, 'p-1');
  }

  // Polluted Object.prototype.status must not poison omitted status.
  const prevDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'status');
  try {
    Object.defineProperty(Object.prototype, 'status', {
      value: 500,
      configurable: true,
      writable: true,
    });
    const rows = await loadFreshnessListings(
      makeClient(() => Promise.resolve({ data: [], error: null }))
    );
    assert.deepEqual(rows, []);
  } finally {
    if (prevDesc) {
      Object.defineProperty(Object.prototype, 'status', prevDesc);
    } else {
      Reflect.deleteProperty(Object.prototype, 'status');
    }
  }

  // 204, 205, 0, 1xx, 3xx, 4xx (incl. 429), 5xx fail closed even with error: null and data: [].
  for (const badStatus of [0, 100, 199, 204, 205, 300, 304, 400, 401, 403, 404, 429, 500, 503]) {
    const client = makeClient(page =>
      Promise.resolve(
        page === 1
          ? { data: [SAMPLE_ROW], error: null, status: 200 }
          : { data: [], error: null, status: badStatus }
      )
    );
    await assert.rejects(
      () => loadFreshnessListings(client),
      new RegExp(`products: PostgREST returned HTTP status ${badStatus}`)
    );
  }

  // Invalid non-integer / non-number / -0 status values fail closed.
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
      () => loadFreshnessListings(client),
      /products: PostgREST returned invalid HTTP status/
    );
  }
});

test('readSupabaseResponse fails closed on non-array data and unreadable or invalid data.length', async () => {
  for (const badData of [undefined, null, {}, '[]', 123, true]) {
    const client = makeClient(() => Promise.resolve({ data: badData, error: null }));
    await assert.rejects(
      () => loadFreshnessListings(client),
      /products: PostgREST returned non-array data/
    );
  }

  // Revoked array proxy fails closed.
  const revokedArr = Proxy.revocable([], {});
  revokedArr.revoke();
  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() => Promise.resolve({ data: revokedArr.proxy, error: null }))
      ),
    /products: PostgREST returned non-array data/
  );

  // Array proxy whose .length getter throws fails closed.
  const throwingLengthArray = new Proxy([], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('length exploded');
      return Reflect.get(target, prop, receiver);
    },
  });
  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(() => Promise.resolve({ data: throwingLengthArray, error: null }))
      ),
    /products: PostgREST response data length could not be read/
  );

  // Array proxy returning invalid length fails closed.
  for (const badLen of [-1, Number.NaN, '1', -0]) {
    const invalidLengthArray = new Proxy([], {
      get(target, prop, receiver) {
        if (prop === 'length') return badLen;
        return Reflect.get(target, prop, receiver);
      },
    });
    await assert.rejects(
      () =>
        loadFreshnessListings(
          makeClient(() => Promise.resolve({ data: invalidLengthArray, error: null }))
        ),
      /products: PostgREST response data has invalid length/
    );
  }

  // Non-empty sparse-only array (all holes, zero readable elements) fails closed instead of terminating early.
  await assert.rejects(
    () =>
      loadFreshnessListings(
        makeClient(page =>
          Promise.resolve(
            page === 1
              ? { data: [SAMPLE_ROW], error: null }
              : { data: new Array<unknown>(3), error: null }
          )
        )
      ),
    /products: page contained no readable rows/
  );
});

test('loadFreshnessListings enforces MAX_PAGES = 10_000 cap without stopping early on short pages', async () => {
  assert.equal(MAX_PAGES, 10_000);

  // Exactly MAX_PAGES non-empty 1-row pages followed by empty terminating page succeeds.
  const exactCapClient = makeClient(page => {
    if (page > MAX_PAGES) {
      return Promise.resolve({ data: [], error: null, status: 200 });
    }
    return Promise.resolve({
      data: [
        {
          id: `id-${page}`,
          platform: 'shopee',
          availability: 'in_stock',
          last_crawled_at: '2026-12-20T00:00:00.000Z',
        },
      ],
      error: null,
      status: 200,
    });
  });
  const exactRows = await loadFreshnessListings(exactCapClient);
  assert.equal(exactRows.length, MAX_PAGES);
  assert.equal(exactRows[MAX_PAGES - 1]?.id, `id-${MAX_PAGES}`);

  // MAX_PAGES + 1 non-empty pages fails closed even though total rows (10_001) << 2_000_000.
  const overflowCapClient = makeClient(page =>
    Promise.resolve({
      data: [
        {
          id: `id-${page}`,
          platform: 'shopee',
          availability: 'in_stock',
          last_crawled_at: '2026-12-20T00:00:00.000Z',
        },
      ],
      error: null,
      status: 200,
    })
  );
  await assert.rejects(
    () => loadFreshnessListings(overflowCapClient),
    /products: exceeded maximum page count \(10000\)/
  );
});

test('awaitQueryResult hardens against double-settling, throwing, write-only, and deeply nested thenables', async () => {
  // 1. Double-settling: resolve first, then reject and throw.
  const resolveThenReject = makeClient(page => ({
    then(onFulfilled: (v: unknown) => void, onRejected: (e: unknown) => void) {
      onFulfilled(page === 1 ? { data: [SAMPLE_ROW], error: null } : { data: [], error: null });
      onRejected(new Error('late reject should be ignored'));
      throw new Error('late throw should be ignored');
    },
  }));
  const rows1 = await loadFreshnessListings(resolveThenReject);
  assert.equal(rows1.length, 1);

  // 2. Double-settling: resolve with Promise first, then synchronous reject.
  const resolvePromiseThenReject = makeClient(page => ({
    then(onFulfilled: (v: unknown) => void, onRejected: (e: unknown) => void) {
      onFulfilled(
        Promise.resolve(
          page === 1 ? { data: [SAMPLE_ROW], error: null } : { data: [], error: null }
        )
      );
      onRejected(new Error('sync reject after promise resolve should be ignored'));
    },
  }));
  const rows2 = await loadFreshnessListings(resolvePromiseThenReject);
  assert.equal(rows2.length, 1);

  // 3. Double-settling: reject first, then resolve.
  const rejectThenResolve = makeClient(() => ({
    then(onFulfilled: (v: unknown) => void, onRejected: (e: unknown) => void) {
      onRejected(new Error('first rejection wins'));
      onFulfilled({ data: [], error: null });
    },
  }));
  await assert.rejects(() => loadFreshnessListings(rejectThenResolve), /first rejection wins/);

  // 4. Synchronous throw inside then() body.
  const throwingThenBody = makeClient(() => ({
    then() {
      throw new Error('then body exploded');
    },
  }));
  await assert.rejects(() => loadFreshnessListings(throwingThenBody), /then body exploded/);

  // 5. Throwing then getter on query result.
  const throwingThenGetter = makeClient(() => withThrowingGetter({}, 'then'));
  await assert.rejects(() => loadFreshnessListings(throwingThenGetter), /then getter exploded/);

  // 6. Write-only then accessor on query result.
  const writeOnlyThen = makeClient(() => withWriteOnlyAccessor({}, 'then'));
  await assert.rejects(
    () => loadFreshnessListings(writeOnlyThen),
    /query thenable "then" is a write-only accessor/
  );

  // 7. Infinitely nested self-referential thenables fail closed at depth ceiling.
  const selfNested: Record<string, unknown> = {};
  selfNested.then = (onFulfilled: (v: unknown) => void) => {
    onFulfilled(selfNested);
  };
  await assert.rejects(
    () => loadFreshnessListings(makeClient(() => selfNested)),
    /query thenable nesting exceeded maximum depth/
  );
});

test('runListingFreshnessReportCli trims env before fallback and fails closed on throwing getters, control chars, and lone surrogates', async () => {
  // Whitespace-only primary env vars fall back to NEXT_PUBLIC_* instead of shadowing them.
  const captured: Array<{ url: string; key: string }> = [];
  const stderrChunks: string[] = [];
  const stdoutChunks: string[] = [];
  const report = await runListingFreshnessReportCli([], {
    env: {
      SUPABASE_URL: '   ',
      NEXT_PUBLIC_SUPABASE_URL: '  https://fallback.supabase.co  ',
      SUPABASE_ANON_KEY: '   ',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: '  anon-fallback-key  ',
    },
    createClientFn: makeCliClientFactory(captured),
    loadListings: async () => [SAMPLE_ROW],
    now: () => NOW,
    writeStderr: chunk => stderrChunks.push(chunk),
    writeStdout: chunk => stdoutChunks.push(chunk),
  });
  assert.equal(report.total.in_stock, 1);
  assert.deepEqual(captured, [{ url: 'https://fallback.supabase.co', key: 'anon-fallback-key' }]);
  assert.deepEqual(stderrChunks, [
    'Target: fallback.supabase.co (read-only)\n',
    'Oldest in-stock crawl: 7 days\n',
  ]);
  assert.equal(JSON.parse(stdoutChunks.join('')).total.in_stock, 1);

  // Throwing env getters fail closed even when valid fallbacks exist.
  for (const key of [
    'SUPABASE_URL',
    'NEXT_PUBLIC_SUPABASE_URL',
    'SUPABASE_ANON_KEY',
    'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  ]) {
    const baseEnv: Record<string, string | undefined> = {
      SUPABASE_URL: key === 'NEXT_PUBLIC_SUPABASE_URL' ? '   ' : 'https://ok.supabase.co',
      NEXT_PUBLIC_SUPABASE_URL: 'https://fallback.supabase.co',
      SUPABASE_ANON_KEY: key === 'NEXT_PUBLIC_SUPABASE_ANON_KEY' ? '   ' : 'anon-ok-key',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-fallback-key',
    };
    const throwingEnv = withThrowingGetter({ ...baseEnv }, key);
    await assert.rejects(
      () =>
        runListingFreshnessReportCli([], {
          env: throwingEnv,
          createClientFn: makeCliClientFactory(),
        }),
      new RegExp(`Environment variable "${key}" could not be read\\.`)
    );

    const writeOnlyEnv = withWriteOnlyAccessor({ ...baseEnv }, key);
    await assert.rejects(
      () =>
        runListingFreshnessReportCli([], {
          env: writeOnlyEnv,
          createClientFn: makeCliClientFactory(),
        }),
      new RegExp(`Environment variable "${key}" is a write-only accessor\\.`)
    );
  }

  // Control chars and lone surrogates in primary URL/key fail closed instead of falling back.
  for (const badUrl of [
    'https://ok.supabase.co\u0000',
    'https://ok.supabase.co\n',
    '  \t  ',
    'https://ok.supabase.co/\uD800',
    'https://ok.supabase.co/\uDC00',
  ]) {
    await assert.rejects(
      () =>
        runListingFreshnessReportCli([], {
          env: {
            SUPABASE_URL: badUrl,
            NEXT_PUBLIC_SUPABASE_URL: 'https://fallback.supabase.co',
            SUPABASE_ANON_KEY: 'anon-ok-key',
          },
          createClientFn: makeCliClientFactory(),
        }),
      /Missing or malformed SUPABASE_URL in environment\./
    );
  }

  for (const badKey of [
    'anon\u0000key',
    'anon\nkey',
    ' \t ',
    'anon\uD800key',
    'anon\uDC00key',
    'anon key',
  ]) {
    await assert.rejects(
      () =>
        runListingFreshnessReportCli([], {
          env: {
            SUPABASE_URL: 'https://ok.supabase.co',
            SUPABASE_ANON_KEY: badKey,
            NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-fallback-key',
          },
          createClientFn: makeCliClientFactory(),
        }),
      /Missing SUPABASE_URL or SUPABASE_ANON_KEY in environment\./
    );
  }

  // Lone surrogate in CLI args also fails closed.
  assert.throws(() => parseFreshnessArgs(['--bad\uD800']), /invalid characters/);
});

test('runListingFreshnessReportCli validates loadListings array return and guards stderr & fatal error logs', async () => {
  const validEnv = {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_ANON_KEY: 'anon-test-key',
  };

  // Non-array return values from loadListings fail closed.
  for (const badListings of [null, undefined, {}, '[]', 42]) {
    await assert.rejects(
      () =>
        runListingFreshnessReportCli([], {
          env: validEnv,
          createClientFn: makeCliClientFactory(),
          loadListings: async () => badListings as unknown as FreshnessListing[],
          now: () => NOW,
          writeStderr: () => {},
          writeStdout: () => {},
        }),
      /loadListings must return an array of listings\./
    );
  }

  // Array proxy with throwing length from loadListings fails closed.
  const throwingLenListings = new Proxy([], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('listings length exploded');
      return Reflect.get(target, prop, receiver);
    },
  });
  await assert.rejects(
    () =>
      runListingFreshnessReportCli([], {
        env: validEnv,
        createClientFn: makeCliClientFactory(),
        loadListings: async () => throwingLenListings as unknown as FreshnessListing[],
        now: () => NOW,
        writeStderr: () => {},
        writeStdout: () => {},
      }),
    /loadListings returned an array with an unreadable length\./
  );

  // Throwing writeStderr does not abort stdout JSON output.
  const stdoutChunks: string[] = [];
  const resilientReport = await runListingFreshnessReportCli([], {
    env: validEnv,
    createClientFn: makeCliClientFactory(),
    loadListings: async () => [SAMPLE_ROW],
    now: () => NOW,
    writeStderr: () => {
      throw new Error('EPIPE stderr closed');
    },
    writeStdout: chunk => stdoutChunks.push(chunk),
  });
  assert.equal(resilientReport.total.in_stock, 1);
  assert.equal(JSON.parse(stdoutChunks.join('')).total.in_stock, 1);

  // formatFatalErrorMessage redacts secrets, strips control chars/lone surrogates, and handles hostile values.
  const secretKey = 'custom_anon_secret_987654';
  const sanitizedFatal = formatFatalErrorMessage(
    new Error(
      `boom\u0000\nhttps://user:pass@db.example.co Bearer tok_abc123456 apikey=secret123 ${secretKey} \uD800`
    ),
    { SUPABASE_ANON_KEY: secretKey }
  );
  assert.doesNotMatch(sanitizedFatal, /\p{Cc}/u);
  assert.equal((sanitizedFatal as string & { isWellFormed(): boolean }).isWellFormed(), true);
  assert.doesNotMatch(sanitizedFatal, /user:pass/);
  assert.doesNotMatch(sanitizedFatal, /tok_abc123456/);
  assert.doesNotMatch(sanitizedFatal, /secret123/);
  assert.doesNotMatch(sanitizedFatal, /custom_anon_secret_987654/);
  assert.match(sanitizedFatal, /\[REDACTED\]/);

  // Hostile null-prototype error and throwing message getter never throw in fatal formatting.
  assert.equal(formatFatalErrorMessage(Object.create(null)), 'unknown error');
  const hostileErr = new Error('hidden');
  Object.defineProperty(hostileErr, 'message', {
    get() {
      throw new Error('message getter exploded');
    },
  });
  assert.equal(formatFatalErrorMessage(hostileErr), 'unknown error');
});
