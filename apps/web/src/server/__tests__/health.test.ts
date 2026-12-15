import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { resetRateClientForTests } from '@/lib/rate-api';
import {
  DATABASE_CHECK_TIMEOUT_MS,
  DATABASE_CHECK_TTL_MS,
  checkDatabase,
  extractSafeErrorMessage,
  isPlainRecord,
  isSafeHeaderValue,
  isSafeHttpUrl,
  normalizeTimeoutMs,
  ownProp,
  resetHealthCacheForTests,
  resolveObjectMethod,
  sanitizeHealthText,
  validateDefaultSupabaseEnv,
  type HealthCheckDeps,
} from '../health';
import { GET as healthRouteGET } from '@/app/api/health/route';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePlainOkClient(
  onQuery?: (signal: AbortSignal) => Promise<unknown> | unknown
) {
  return {
    from(table: string) {
      assert.equal(table, 'categories');
      return {
        select(cols: string) {
          assert.equal(cols, 'id');
          return {
            limit(n: number) {
              assert.equal(n, 1);
              return {
                abortSignal(signal: AbortSignal) {
                  if (onQuery) {
                    return Promise.resolve(onQuery(signal));
                  }
                  return Promise.resolve({
                    data: [{ id: 'cat-1' }],
                    error: null,
                  });
                },
              };
            },
          };
        },
      };
    },
  };
}

async function withPollutedObjectProto(
  props: Record<string, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const objectProto = Object.prototype as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(objectProto, key));
    Object.defineProperty(objectProto, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  try {
    await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc === undefined) {
        delete objectProto[key];
      } else {
        Object.defineProperty(objectProto, key, desc);
      }
    }
  }
}

function captureConsoleErrors(
  fn: () => Promise<void> | void
): Promise<string[]> {
  const originalError = console.error;
  const captured: string[] = [];
  console.error = (...args: unknown[]) => {
    captured.push(args.map((arg) => String(arg)).join(' '));
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.error = originalError;
    })
    .then(() => captured);
}

beforeEach(() => {
  resetHealthCacheForTests();
  resetRateClientForTests();
});

afterEach(() => {
  resetHealthCacheForTests();
  resetRateClientForTests();
});

test('caches ok result within TTL and re-probes on TTL expiry or backward clock skew', async () => {
  let probes = 0;
  const deps: HealthCheckDeps = {
    getClient: () =>
      makePlainOkClient(() => {
        probes += 1;
        return { data: [{ id: 'cat-1' }], error: null };
      }),
  };

  assert.equal(await checkDatabase(100_000, deps), 'ok');
  assert.equal(probes, 1);

  // Within TTL window: reuses cached ok without re-probing.
  assert.equal(
    await checkDatabase(100_000 + DATABASE_CHECK_TTL_MS - 1, deps),
    'ok'
  );
  assert.equal(probes, 1);

  // Exactly at TTL expiry: triggers a new probe.
  assert.equal(
    await checkDatabase(100_000 + DATABASE_CHECK_TTL_MS, deps),
    'ok'
  );
  assert.equal(probes, 2);

  // Backward clock skew (now < cached.at): must not trust future-stamped cache.
  assert.equal(await checkDatabase(50_000, deps), 'ok');
  assert.equal(probes, 3);
});

test('concurrent checkDatabase calls share a single inFlight probe', async () => {
  let probes = 0;
  const deferred = createDeferred<{ data: unknown[]; error: null }>();
  const deps: HealthCheckDeps = {
    getClient: () =>
      makePlainOkClient(() => {
        probes += 1;
        return deferred.promise;
      }),
  };

  const p1 = checkDatabase(200_000, deps);
  const p2 = checkDatabase(200_010, deps);
  const p3 = checkDatabase(200_020, deps);
  assert.equal(probes, 1);

  deferred.resolve({ data: [{ id: 'cat-1' }], error: null });
  const results = await Promise.all([p1, p2, p3]);
  assert.deepEqual(results, ['ok', 'ok', 'ok']);
  assert.equal(probes, 1);
});

test('resetHealthCacheForTests mid-flight prevents stale completion from corrupting cache or newer inFlight', async () => {
  const staleDeferred = createDeferred<{
    data: null;
    error: { message: string };
  }>();
  const freshDeferred = createDeferred<{ data: unknown[]; error: null }>();

  let staleStarted = false;
  let freshStarted = false;

  const stalePromise = checkDatabase(300_000, {
    getClient: () =>
      makePlainOkClient(() => {
        staleStarted = true;
        return staleDeferred.promise;
      }),
  });
  assert.equal(staleStarted, true);

  // Reset mid-flight before stale probe settles.
  resetHealthCacheForTests();

  const freshPromise1 = checkDatabase(300_100, {
    getClient: () =>
      makePlainOkClient(() => {
        freshStarted = true;
        return freshDeferred.promise;
      }),
  });
  assert.equal(freshStarted, true);

  // Resolve the stale probe with an error while fresh probe is still pending.
  const logs = await captureConsoleErrors(async () => {
    staleDeferred.resolve({ data: null, error: { message: 'stale failure' } });
    assert.equal(await stalePromise, 'error');
  });
  assert.equal(logs.length, 1);

  // A concurrent caller after stale settlement must still share freshPromise1's inFlight
  // (stale .finally must NOT have cleared the newer inFlight).
  let extraProbes = 0;
  const freshPromise2 = checkDatabase(300_200, {
    getClient: () =>
      makePlainOkClient(() => {
        extraProbes += 1;
        return { data: [], error: null };
      }),
  });
  assert.equal(extraProbes, 0);

  freshDeferred.resolve({ data: [{ id: 'cat-1' }], error: null });
  assert.equal(await freshPromise1, 'ok');
  assert.equal(await freshPromise2, 'ok');

  // Cached value must remain 'ok' from fresh probe, not 'error' from stale probe.
  assert.equal(
    await checkDatabase(300_500, {
      getClient: () =>
        makePlainOkClient(() => {
          extraProbes += 1;
          return { data: [], error: null };
        }),
    }),
    'ok'
  );
  assert.equal(extraProbes, 0);
});

test('returns error cleanly for DB error object, rejected promise, malformed results, malformed client, and timeout abort', async () => {
  await captureConsoleErrors(async () => {
    // 1. DB error object
    resetHealthCacheForTests();
    assert.equal(
      await checkDatabase(400_000, {
        getClient: () =>
          makePlainOkClient(() => ({
            data: null,
            error: { message: 'connection refused', code: '08006' },
          })),
      }),
      'error'
    );

    // 2. Rejected query promise
    resetHealthCacheForTests();
    assert.equal(
      await checkDatabase(400_001, {
        getClient: () =>
          makePlainOkClient(() => Promise.reject(new Error('network down'))),
      }),
      'error'
    );

    // 3. Null query result
    resetHealthCacheForTests();
    assert.equal(
      await checkDatabase(400_002, {
        getClient: () => makePlainOkClient(() => null),
      }),
      'error'
    );

    // 4. Primitive query result
    resetHealthCacheForTests();
    assert.equal(
      await checkDatabase(400_003, {
        getClient: () => makePlainOkClient(() => 'ok'),
      }),
      'error'
    );

    // 5. Malformed client (missing .from / .select / .limit / .abortSignal / throwing getClient)
    for (const badClient of [
      null,
      'not-an-object',
      {},
      { from: () => ({}) },
      { from: () => ({ select: () => ({}) }) },
      { from: () => ({ select: () => ({ limit: () => ({}) }) }) },
    ]) {
      resetHealthCacheForTests();
      assert.equal(
        await checkDatabase(400_010, {
          getClient: () => badClient,
        }),
        'error'
      );
    }

    resetHealthCacheForTests();
    assert.equal(
      await checkDatabase(400_011, {
        getClient: () => {
          throw new Error('client factory threw');
        },
      }),
      'error'
    );

    // 6. Timeout abort via clamped timeoutMs
    resetHealthCacheForTests();
    let observedAborted = false;
    const timeoutResult = await checkDatabase(400_020, {
      timeoutMs: 10,
      getClient: () =>
        makePlainOkClient(
          (signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  observedAborted = true;
                  reject(new Error('aborted by timeout'));
                },
                { once: true }
              );
            })
        ),
    });
    assert.equal(timeoutResult, 'error');
    assert.equal(observedAborted, true);
  });
});

test('blocks Object.prototype pollution across error, message, getClient, timeoutMs, and from', async () => {
  let hijackedGetClientCalls = 0;
  let pollutedFromCalls = 0;
  let customClientCalls = 0;

  await withPollutedObjectProto(
    {
      error: { message: 'polluted error object' },
      message: 'polluted error message',
      getClient: () => {
        hijackedGetClientCalls += 1;
        return makePlainOkClient();
      },
      timeoutMs: 1,
      from: () => {
        pollutedFromCalls += 1;
        return makePlainOkClient().from('categories');
      },
    },
    async () => {
      // 1. Polluted Object.prototype.error must not cause a healthy result (missing own error) to fail.
      resetHealthCacheForTests();
      assert.equal(
        await checkDatabase(500_000, {
          getClient: () =>
            makePlainOkClient(() => {
              customClientCalls += 1;
              return { data: [{ id: 'cat-1' }] };
            }),
        }),
        'ok'
      );
      assert.equal(customClientCalls, 1);

      // 2. Polluted Object.prototype.from must not rescue a client missing its own/class .from method.
      resetHealthCacheForTests();
      await captureConsoleErrors(async () => {
        assert.equal(
          await checkDatabase(500_001, {
            getClient: () => ({}),
          }),
          'error'
        );
      });
      assert.equal(pollutedFromCalls, 0);

      // 3. Polluted Object.prototype.getClient and Object.prototype.timeoutMs on empty deps {}
      // must be ignored; checkDatabase falls back to getRateClient() rather than calling hijacked getClient.
      resetHealthCacheForTests();
      const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      const prevFetch = globalThis.fetch;
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
      resetRateClientForTests();
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify([{ id: 'cat-1' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;
      try {
        assert.equal(await checkDatabase(500_002, {}), 'ok');
        assert.equal(fetchCalls, 1);
        assert.equal(hijackedGetClientCalls, 0);
      } finally {
        globalThis.fetch = prevFetch;
        if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
        else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
        if (prevAnon === undefined) {
          delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
        } else {
          process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
        }
        resetRateClientForTests();
      }

      // 4. Polluted Object.prototype.message must not leak into error logs for {} or throwing getters.
      const logs = await captureConsoleErrors(async () => {
        resetHealthCacheForTests();
        assert.equal(
          await checkDatabase(500_003, {
            getClient: () =>
              makePlainOkClient(() => ({
                data: null,
                error: {},
              })),
          }),
          'error'
        );
      });
      assert.equal(logs.length, 1);
      assert.equal(logs[0]?.includes('polluted error message'), false);
      assert.equal(
        extractSafeErrorMessage({
          get message(): string {
            throw new Error('boom getter');
          },
        }),
        'Database error object'
      );
    }
  );
});

test('supports class-based SupabaseClient and query builder mocks via prototype chain', async () => {
  class MockFilterBuilder {
    private readonly rows: unknown[];
    constructor(rows: unknown[]) {
      this.rows = rows;
    }
    limit(n: number) {
      assert.equal(n, 1);
      return this;
    }
    abortSignal(signal: AbortSignal) {
      assert.equal(signal instanceof AbortSignal, true);
      return Promise.resolve({ data: this.rows, error: null });
    }
  }

  class MockQueryBuilder {
    private readonly table: string;
    constructor(table: string) {
      this.table = table;
    }
    select(columns: string) {
      assert.equal(this.table, 'categories');
      assert.equal(columns, 'id');
      return new MockFilterBuilder([{ id: 'cat-1' }]);
    }
  }

  class BaseMockSupabaseClient {
    protected readonly tag = 'ok-client';
    from(table: string) {
      assert.equal(this.tag, 'ok-client');
      return new MockQueryBuilder(table);
    }
  }

  class SubMockSupabaseClient extends BaseMockSupabaseClient {}

  const result = await checkDatabase(600_000, {
    getClient: () => new SubMockSupabaseClient(),
  });
  assert.equal(result, 'ok');
});

test('backwards compatibility when deps is omitted and helper edge cases', async () => {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevFetch = globalThis.fetch;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
  resetRateClientForTests();
  globalThis.fetch = (async () =>
    new Response(JSON.stringify([{ id: 'cat-1' }]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

  try {
    assert.equal(await checkDatabase(), 'ok');
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    }
    resetRateClientForTests();
  }

  // Helper checks
  assert.equal(isPlainRecord({ a: 1 }), true);
  assert.equal(isPlainRecord(Object.create(null)), true);
  assert.equal(isPlainRecord([]), false);
  assert.equal(isPlainRecord(null), false);
  assert.equal(isPlainRecord(new Date()), false);

  const throwingGetterObj = {
    get secret(): string {
      throw new Error('getter exploded');
    },
  };
  assert.equal(ownProp(throwingGetterObj, 'secret'), undefined);
  assert.equal(ownProp(null, 'a'), undefined);

  assert.equal(resolveObjectMethod(null, 'from'), null);
  assert.equal(resolveObjectMethod({ from: 'not-a-fn' }, 'from'), null);
});

function makeRevokedProxy<T extends object>(): T {
  const { proxy, revoke } = Proxy.revocable({} as T, {});
  revoke();
  return proxy;
}

test('normalizeTimeoutMs rejects -0, negatives, floats, non-finite, and non-safe integers', () => {
  assert.equal(normalizeTimeoutMs(1), 1);
  assert.equal(normalizeTimeoutMs(250), 250);
  assert.equal(normalizeTimeoutMs(60_000), 60_000);
  assert.equal(normalizeTimeoutMs(120_000), 60_000);
  assert.equal(normalizeTimeoutMs(Number.MAX_SAFE_INTEGER), 60_000);

  for (const bad of [
    -0,
    0,
    -1,
    -500,
    0.5,
    12.34,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    1e20,
    '3000',
    null,
    undefined,
    {},
  ]) {
    assert.equal(normalizeTimeoutMs(bad), DATABASE_CHECK_TIMEOUT_MS);
  }
});

test('sanitizeHealthText, isSafeHttpUrl, and isSafeHeaderValue enforce strict boundary hygiene', () => {
  assert.equal(
    sanitizeHealthText('  db fail \uD800\uDC00\u0007\r\n\uFFFD ok  '),
    'db fail \uD800\uDC00 ok'
  );
  assert.equal(sanitizeHealthText('hello \uD800 world \uDC00'), 'hello  world');
  assert.equal(sanitizeHealthText('abcdef', 3), 'abc');
  assert.equal(sanitizeHealthText('ab\uD83D\uDE00c', 3), 'ab');
  assert.equal(sanitizeHealthText('\uD83D\uDE00', 1), '');
  assert.equal(sanitizeHealthText('ab\uD83D\uDE00c', 4), 'ab\uD83D\uDE00');
  assert.equal(sanitizeHealthText(12345), '');
  assert.equal(sanitizeHealthText(null), '');

  assert.equal(isSafeHttpUrl('https://stub.supabase.test'), true);
  assert.equal(isSafeHttpUrl('http://127.0.0.1:54321'), true);
  for (const badUrl of [
    '',
    null,
    undefined,
    123,
    'javascript:alert(1)',
    'file:///etc/passwd',
    'https://user:pass@stub.supabase.test',
    'https://stub.supabase.test/path with spaces',
    'https://stub.supabase.test\uD800',
    'https://stub.supabase.test\r\n',
    'https://stub.supabase.test\u0000',
    `https://stub.supabase.test/${'a'.repeat(2100)}`,
  ]) {
    assert.equal(isSafeHttpUrl(badUrl), false);
  }

  assert.equal(isSafeHeaderValue('anon-test-key.123_456'), true);
  for (const badHeader of [
    '',
    ' leading-space',
    'trailing-space ',
    'bad\r\nX-Injected: 1',
    'bad\u0007key',
    'bad\uD800key',
    'bad\uFFFDkey',
    123,
    null,
    undefined,
    'a'.repeat(5000),
  ]) {
    assert.equal(isSafeHeaderValue(badHeader), false);
  }
});

test('validateDefaultSupabaseEnv blocks malformed, non-string, polluted, and revoked-proxy env values', async () => {
  assert.deepEqual(
    validateDefaultSupabaseEnv({
      NEXT_PUBLIC_SUPABASE_URL: 'https://stub.supabase.test',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
    }),
    {
      ok: true,
      url: 'https://stub.supabase.test',
      anonKey: 'anon-key',
    }
  );

  assert.deepEqual(
    validateDefaultSupabaseEnv({
      SUPABASE_URL: 'https://fallback.supabase.test',
      SUPABASE_ANON_KEY: 'fallback-key',
    }),
    {
      ok: true,
      url: 'https://fallback.supabase.test',
      anonKey: 'fallback-key',
    }
  );

  assert.equal(validateDefaultSupabaseEnv(null).ok, false);
  assert.equal(validateDefaultSupabaseEnv(makeRevokedProxy()).ok, false);
  assert.equal(
    validateDefaultSupabaseEnv({
      get NEXT_PUBLIC_SUPABASE_URL(): string {
        throw new Error('env getter boom');
      },
    }).ok,
    false
  );
  assert.equal(
    validateDefaultSupabaseEnv({
      NEXT_PUBLIC_SUPABASE_URL: 'javascript:alert(1)',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
    }).ok,
    false
  );
  assert.equal(
    validateDefaultSupabaseEnv({
      NEXT_PUBLIC_SUPABASE_URL: 'https://stub.supabase.test',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key\r\nX-Evil: 1',
    }).ok,
    false
  );

  await withPollutedObjectProto(
    {
      NEXT_PUBLIC_SUPABASE_URL: 'https://polluted.supabase.test',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'polluted-key',
    },
    () => {
      assert.equal(validateDefaultSupabaseEnv({}).ok, false);
    }
  );

  // End-to-end checkDatabase rejects malformed env before invoking fetch.
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify([{ id: 'cat-1' }]), { status: 200 });
  }) as typeof fetch;

  try {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test\uD800';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
    resetHealthCacheForTests();
    resetRateClientForTests();
    await captureConsoleErrors(async () => {
      assert.equal(await checkDatabase(700_000), 'error');
    });
    assert.equal(fetchCalls, 0);

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'bad\r\nkey';
    resetHealthCacheForTests();
    resetRateClientForTests();
    await captureConsoleErrors(async () => {
      assert.equal(await checkDatabase(700_001), 'error');
    });
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    }
    resetRateClientForTests();
  }
});

test('blocks prototype-pollution keys and handles revoked proxies and throwing error getters safely', async () => {
  const nullProto = Object.create(null) as Record<string, unknown>;
  nullProto['__proto__'] = () => 'evil';
  nullProto['constructor'] = () => 'evil';
  nullProto['prototype'] = () => 'evil';

  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(ownProp(nullProto, key), undefined);
    assert.equal(resolveObjectMethod(nullProto, key), null);
  }

  const revoked = makeRevokedProxy<Record<string, unknown>>();
  assert.equal(isPlainRecord(revoked), false);
  assert.equal(ownProp(revoked, 'error'), undefined);
  assert.equal(resolveObjectMethod(revoked, 'from'), null);
  assert.equal(extractSafeErrorMessage(revoked), 'Unreadable error');
  assert.equal(extractSafeErrorMessage('bad\uD800\u0007\r\nmsg'), 'badmsg');
  assert.equal(extractSafeErrorMessage(new Error('boom\uDC00\u001b')), 'boom');

  await captureConsoleErrors(async () => {
    // 1. Revoked Proxy client
    resetHealthCacheForTests();
    assert.equal(
      await checkDatabase(800_000, {
        getClient: () => makeRevokedProxy(),
      }),
      'error'
    );

    // 2. Revoked Proxy query result must NEVER be treated as 'ok'
    resetHealthCacheForTests();
    assert.equal(
      await checkDatabase(800_001, {
        getClient: () => makePlainOkClient(() => makeRevokedProxy()),
      }),
      'error'
    );

    // 3. Throwing error getter on query result must NEVER be treated as 'ok'
    resetHealthCacheForTests();
    assert.equal(
      await checkDatabase(800_002, {
        getClient: () =>
          makePlainOkClient(() => ({
            get error(): unknown {
              throw new Error('throwing error getter');
            },
          })),
      }),
      'error'
    );

    // 4. Revoked Proxy inside result.error
    resetHealthCacheForTests();
    assert.equal(
      await checkDatabase(800_003, {
        getClient: () =>
          makePlainOkClient(() => ({
            data: null,
            error: makeRevokedProxy(),
          })),
      }),
      'error'
    );

    // 5. Rejected promise with revoked Proxy
    resetHealthCacheForTests();
    assert.equal(
      await checkDatabase(800_004, {
        getClient: () =>
          makePlainOkClient(() => Promise.reject(makeRevokedProxy())),
      }),
      'error'
    );

    // 6. Non-safe / -0 now timestamp falls back to Date.now() cleanly
    resetHealthCacheForTests();
    assert.equal(
      await checkDatabase(-0, {
        getClient: () => makePlainOkClient(),
      }),
      'ok'
    );
    resetHealthCacheForTests();
    assert.equal(
      await checkDatabase(Number.MAX_SAFE_INTEGER + 1, {
        getClient: () => makePlainOkClient(),
      }),
      'ok'
    );
  });
});

test('/api/health route sanitizes commit SHA, sets security headers, and returns 503 degraded on throwing fetch', async () => {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevCommit = process.env.VERCEL_GIT_COMMIT_SHA;
  const prevFetch = globalThis.fetch;

  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
  resetRateClientForTests();

  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([{ id: 'cat-1' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    // 1. Valid short hex commit SHA + required security headers
    resetHealthCacheForTests();
    process.env.VERCEL_GIT_COMMIT_SHA = 'a1b2c3d';
    const okRes = await healthRouteGET();
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('cache-control'), 'no-store, max-age=0');
    assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
    const okBody = (await okRes.json()) as {
      status: string;
      commit: string | null;
      checks: { database: string };
    };
    assert.equal(okBody.status, 'ok');
    assert.equal(okBody.commit, 'a1b2c3d');
    assert.equal(okBody.checks.database, 'ok');

    // 2. Invalid / non-hex / too-short / too-long / control-only commit SHAs become null
    for (const badSha of [
      'not-a-sha!',
      '__proto__',
      '../etc/passwd',
      'abc12',
      'a'.repeat(65),
      '   \uD800\u0007\uFFFD  ',
    ]) {
      resetHealthCacheForTests();
      process.env.VERCEL_GIT_COMMIT_SHA = badSha;
      const res = await healthRouteGET();
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = (await res.json()) as { commit: string | null };
      assert.equal(body.commit, null, `expected null for badSha=${badSha}`);
    }

    // 2b. A prebuilt deployment has no Git metadata: the commit of the build is
    // reported, and a Git commit still wins over it (DOS/Rate#4141)
    const buildSha = 'b'.repeat(40);
    process.env.RATE_BUILD_COMMIT_SHA = buildSha;
    for (const [gitSha, expected] of [
      [undefined, buildSha],
      ['', buildSha],
      ['a1b2c3d', 'a1b2c3d'],
    ] as const) {
      resetHealthCacheForTests();
      if (gitSha === undefined) delete process.env.VERCEL_GIT_COMMIT_SHA;
      else process.env.VERCEL_GIT_COMMIT_SHA = gitSha;
      const res = await healthRouteGET();
      const body = (await res.json()) as { commit: string | null };
      assert.equal(body.commit, expected);
    }
    delete process.env.RATE_BUILD_COMMIT_SHA;

    // 3. Throwing fetch / revoked Proxy rejection -> guaranteed clean 503 degraded
    globalThis.fetch = (() => {
      throw makeRevokedProxy();
    }) as typeof fetch;
    resetHealthCacheForTests();
    resetRateClientForTests();
    process.env.VERCEL_GIT_COMMIT_SHA =
      '0123456789abcdef0123456789abcdef01234567';
    await captureConsoleErrors(async () => {
      const degradedRes = await healthRouteGET();
      assert.equal(degradedRes.status, 503);
      assert.equal(
        degradedRes.headers.get('cache-control'),
        'no-store, max-age=0'
      );
      assert.equal(
        degradedRes.headers.get('x-content-type-options'),
        'nosniff'
      );
      const degradedBody = (await degradedRes.json()) as {
        status: string;
        service: string;
        version: string;
        commit: string | null;
        checks: { database: string };
      };
      assert.equal(degradedBody.status, 'degraded');
      assert.equal(degradedBody.service, 'rate-web');
      assert.equal(degradedBody.version, '2.0.0');
      assert.equal(
        degradedBody.commit,
        '0123456789abcdef0123456789abcdef01234567'
      );
      assert.equal(degradedBody.checks.database, 'error');
    });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    }
    if (prevCommit === undefined) delete process.env.VERCEL_GIT_COMMIT_SHA;
    else process.env.VERCEL_GIT_COMMIT_SHA = prevCommit;
    delete process.env.RATE_BUILD_COMMIT_SHA;
    resetHealthCacheForTests();
    resetRateClientForTests();
  }
});
