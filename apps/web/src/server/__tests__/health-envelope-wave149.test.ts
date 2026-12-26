import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { resetRateClientForTests } from '@/lib/rate-api';
import {
  DATABASE_CHECK_TTL_MS,
  checkDatabase,
  isValidHealthCategoriesData,
  parseHealthEnvelopeStatus,
  resetHealthCacheForTests,
  validateHealthProbeEnvelope,
} from '../health';
import { GET as healthRouteGET } from '@/app/api/health/route';

function makeEnvelopeClient(resultFactory: () => unknown) {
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
                abortSignal(_signal: AbortSignal) {
                  return Promise.resolve(resultFactory());
                },
              };
            },
          };
        },
      };
    },
  };
}

function makeRevokedProxy<T extends object>(): T {
  const { proxy, revoke } = Proxy.revocable({} as T, {});
  revoke();
  return proxy;
}

async function captureConsoleErrors(
  fn: () => Promise<void> | void
): Promise<string[]> {
  const originalError = console.error;
  const captured: string[] = [];
  console.error = (...args: unknown[]) => {
    captured.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    await fn();
  } finally {
    console.error = originalError;
  }
  return captured;
}

async function withPollutedProto(
  proto: object,
  props: Record<string, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const target = proto as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(target, key));
    const desc = Object.create(null) as PropertyDescriptor;
    desc.value = value;
    desc.writable = true;
    desc.configurable = true;
    desc.enumerable = false;
    Object.defineProperty(target, key, desc);
  }
  try {
    await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc === undefined) {
        delete target[key];
      } else {
        Object.defineProperty(target, key, desc);
      }
    }
  }
}

beforeEach(() => {
  resetHealthCacheForTests();
  resetRateClientForTests();
});

afterEach(() => {
  resetHealthCacheForTests();
  resetRateClientForTests();
});

test('parseHealthEnvelopeStatus accepts undefined, 100..599 ints, and clean 3-digit ASCII strings only', () => {
  assert.deepEqual(parseHealthEnvelopeStatus(undefined), {
    ok: true,
    status: undefined,
  });
  assert.deepEqual(parseHealthEnvelopeStatus(200), { ok: true, status: 200 });
  assert.deepEqual(parseHealthEnvelopeStatus(206), { ok: true, status: 206 });
  assert.deepEqual(parseHealthEnvelopeStatus('200'), { ok: true, status: 200 });
  assert.deepEqual(parseHealthEnvelopeStatus(' 206 '), {
    ok: true,
    status: 206,
  });
  assert.deepEqual(parseHealthEnvelopeStatus(503), { ok: true, status: 503 });
  assert.deepEqual(parseHealthEnvelopeStatus('429'), { ok: true, status: 429 });

  for (const badStatus of [
    0,
    -0,
    -200,
    99,
    600,
    200.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    null,
    true,
    false,
    '',
    '   ',
    '0',
    '-0',
    '99',
    '600',
    '200.0',
    '200.5',
    '+200',
    '0200',
    '0xC8',
    '200 OK',
    '200\n',
    '200\r',
    '200\t',
    '200\u00A0',
    '\uFEFF200',
    '200\uD800',
    '200\uFFFD',
    `${' '.repeat(14)}200`,
    {},
    [200],
    Symbol('200'),
    200n,
  ]) {
    assert.deepEqual(
      parseHealthEnvelopeStatus(badStatus),
      { ok: false },
      `expected parseHealthEnvelopeStatus to reject ${String(badStatus)}`
    );
  }
});

test('validateHealthProbeEnvelope accepts valid 200, 206, and omitted status envelopes with 0 or 1 valid row', () => {
  const nullProtoEnvelope = Object.create(null) as Record<string, unknown>;
  nullProtoEnvelope.data = [{ id: 'cat-1' }];
  nullProtoEnvelope.error = null;
  nullProtoEnvelope.status = 200;

  const nullProtoRow = Object.create(null) as Record<string, unknown>;
  nullProtoRow.id = 'cat-null-proto';

  for (const okEnvelope of [
    { data: [{ id: 'cat-1' }], error: null },
    { data: [], error: null },
    { data: [{ id: 'cat-1' }], error: null, status: 200 },
    { data: [{ id: 'cat-1' }], error: null, status: 206 },
    { data: [{ id: 'cat-1' }], error: null, status: undefined },
    { data: [{ id: 'cat-1' }], error: null, status: '200' },
    { data: [{ id: 'cat-1' }], error: null, status: ' 206 ' },
    { data: [], error: null, status: 200 },
    { data: [], error: null, status: 206 },
    {
      data: [{ id: '77777777-8888-4777-8666-555555555555', slug: 'phones' }],
      error: null,
      status: 200,
    },
    { data: [nullProtoRow], error: null, status: 200 },
    nullProtoEnvelope,
  ]) {
    assert.deepEqual(validateHealthProbeEnvelope(okEnvelope), { ok: true });
  }
});

test('checkDatabase fails closed on error-less outage HTTP statuses and malformed status values', async () => {
  const rejectedStatuses: unknown[] = [
    0,
    -0,
    99,
    100,
    101,
    102,
    103,
    201,
    202,
    203,
    204,
    205,
    207,
    299,
    300,
    301,
    302,
    304,
    307,
    308,
    400,
    401,
    403,
    404,
    408,
    429,
    500,
    502,
    503,
    504,
    599,
    600,
    200.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    null,
    false,
    true,
    '',
    '0',
    '100',
    '201',
    '204',
    '205',
    '302',
    '404',
    '429',
    '500',
    '503',
    '200.0',
    '200 OK',
    '200\n',
    '200\u00A0',
    '200\uD800',
    {},
    [200],
  ];

  await captureConsoleErrors(async () => {
    for (let i = 0; i < rejectedStatuses.length; i += 1) {
      const status = rejectedStatuses[i];
      resetHealthCacheForTests();
      const res = await checkDatabase(1_000_000 + i, {
        getClient: () =>
          makeEnvelopeClient(() => ({
            data: [{ id: 'cat-1' }],
            error: null,
            status,
          })),
      });
      assert.equal(
        res,
        'error',
        `expected status=${String(status)} to fail closed`
      );
    }
  });
});

test('checkDatabase fails closed on falsy non-null errors and missing or non-array data', async () => {
  const badEnvelopes: Array<{ label: string; envelope: unknown }> = [
    {
      label: 'empty string error',
      envelope: { data: [{ id: 'cat-1' }], error: '', status: 200 },
    },
    {
      label: 'zero error',
      envelope: { data: [{ id: 'cat-1' }], error: 0, status: 200 },
    },
    {
      label: 'negative zero error',
      envelope: { data: [{ id: 'cat-1' }], error: -0, status: 200 },
    },
    {
      label: 'false error',
      envelope: { data: [{ id: 'cat-1' }], error: false, status: 200 },
    },
    {
      label: 'NaN error',
      envelope: { data: [{ id: 'cat-1' }], error: Number.NaN, status: 200 },
    },
    {
      label: 'explicit own undefined error',
      envelope: { data: [{ id: 'cat-1' }], error: undefined, status: 200 },
    },
    {
      label: 'empty envelope object',
      envelope: {},
    },
    {
      label: 'missing data with error null',
      envelope: { error: null, status: 200 },
    },
    {
      label: 'null data with error null',
      envelope: { data: null, error: null, status: 200 },
    },
    {
      label: 'undefined data with error null',
      envelope: { data: undefined, error: null, status: 200 },
    },
    {
      label: 'object data instead of array',
      envelope: { data: { id: 'cat-1' }, error: null, status: 200 },
    },
    {
      label: 'array-like object data',
      envelope: {
        data: { 0: { id: 'cat-1' }, length: 1 },
        error: null,
        status: 200,
      },
    },
    {
      label: 'string data',
      envelope: { data: 'ok', error: null, status: 200 },
    },
    {
      label: 'Date envelope',
      envelope: new Date(),
    },
    {
      label: 'Array envelope',
      envelope: [{ id: 'cat-1' }],
    },
    {
      label: 'revoked Proxy envelope',
      envelope: makeRevokedProxy(),
    },
    {
      label: 'envelope with own __proto__ key',
      envelope: Object.defineProperty(
        { data: [{ id: 'cat-1' }], error: null, status: 200 },
        '__proto__',
        { value: {}, enumerable: false, configurable: true }
      ),
    },
  ];

  await captureConsoleErrors(async () => {
    for (let i = 0; i < badEnvelopes.length; i += 1) {
      const { label, envelope } = badEnvelopes[i]!;
      resetHealthCacheForTests();
      const res = await checkDatabase(2_000_000 + i, {
        getClient: () => makeEnvelopeClient(() => envelope),
      });
      assert.equal(res, 'error', `expected "${label}" to fail closed`);
    }
  });
});

test('checkDatabase fails closed on throwing getters, write-only setters, and Proxy traps on status, error, and data', async () => {
  const adversarialEnvelopes: Array<{ label: string; envelope: unknown }> = [
    {
      label: 'throwing status getter',
      envelope: {
        data: [{ id: 'cat-1' }],
        error: null,
        get status(): number {
          throw new Error('status getter boom');
        },
      },
    },
    {
      label: 'throwing error getter',
      envelope: {
        data: [{ id: 'cat-1' }],
        status: 200,
        get error(): null {
          throw new Error('error getter boom');
        },
      },
    },
    {
      label: 'throwing data getter',
      envelope: {
        error: null,
        status: 200,
        get data(): unknown[] {
          throw new Error('data getter boom');
        },
      },
    },
    {
      label: 'write-only status setter',
      envelope: {
        data: [{ id: 'cat-1' }],
        error: null,
        set status(_v: unknown) {
          // write-only
        },
      },
    },
    {
      label: 'write-only error setter',
      envelope: {
        data: [{ id: 'cat-1' }],
        status: 200,
        set error(_v: unknown) {
          // write-only
        },
      },
    },
    {
      label: 'write-only data setter',
      envelope: {
        error: null,
        status: 200,
        set data(_v: unknown) {
          // write-only
        },
      },
    },
    {
      label: 'Proxy with throwing ownKeys trap',
      envelope: new Proxy(
        { data: [{ id: 'cat-1' }], error: null, status: 200 },
        {
          ownKeys() {
            throw new Error('ownKeys boom');
          },
        }
      ),
    },
    {
      label: 'Proxy with throwing getOwnPropertyDescriptor trap',
      envelope: new Proxy(
        { data: [{ id: 'cat-1' }], error: null, status: 200 },
        {
          getOwnPropertyDescriptor() {
            throw new Error('descriptor boom');
          },
        }
      ),
    },
    {
      label: 'Proxy with throwing get trap on status',
      envelope: new Proxy(
        { data: [{ id: 'cat-1' }], error: null, status: 200 },
        {
          get(target, prop, receiver) {
            if (prop === 'status') {
              throw new Error('proxy status get boom');
            }
            return Reflect.get(target, prop, receiver);
          },
        }
      ),
    },
  ];

  await captureConsoleErrors(async () => {
    for (let i = 0; i < adversarialEnvelopes.length; i += 1) {
      const { label, envelope } = adversarialEnvelopes[i]!;
      resetHealthCacheForTests();
      const res = await checkDatabase(3_000_000 + i, {
        getClient: () => makeEnvelopeClient(() => envelope),
      });
      assert.equal(res, 'error', `expected "${label}" to fail closed`);
    }
  });
});

test('isValidHealthCategoriesData and checkDatabase validate array length, sparse holes, and row id shape strictly', async () => {
  assert.equal(isValidHealthCategoriesData([]), true);
  assert.equal(isValidHealthCategoriesData([{ id: 'cat-1' }]), true);

  const sparseHole = new Array<unknown>(1);
  const holeViaLength: unknown[] = [];
  holeViaLength.length = 1;

  const throwingIndex0: unknown[] = [];
  Object.defineProperty(throwingIndex0, '0', {
    get() {
      throw new Error('index 0 getter boom');
    },
    enumerable: true,
    configurable: true,
  });

  const writeOnlyIndex0: unknown[] = [];
  Object.defineProperty(writeOnlyIndex0, '0', {
    set(_v: unknown) {
      // write-only
    },
    enumerable: true,
    configurable: true,
  });

  const arrayWithOwnProto: unknown[] = [{ id: 'cat-1' }];
  Object.defineProperty(arrayWithOwnProto, '__proto__', {
    value: {},
    enumerable: false,
    configurable: true,
  });

  const rowWithOwnProto = Object.defineProperty({ id: 'cat-1' }, '__proto__', {
    value: {},
    enumerable: false,
    configurable: true,
  });

  const negativeZeroLengthProxy = new Proxy([] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') return -0;
      return Reflect.get(target, prop, receiver);
    },
  });

  const throwingOwnKeysArrayProxy = new Proxy([{ id: 'cat-1' }], {
    ownKeys() {
      throw new Error('array ownKeys boom');
    },
  });

  const badPayloads: Array<{ label: string; data: unknown }> = [
    { label: 'length 2 array', data: [{ id: 'cat-1' }, { id: 'cat-2' }] },
    { label: 'sparse array hole', data: sparseHole },
    { label: 'sparse array via length', data: holeViaLength },
    { label: 'throwing getter at index 0', data: throwingIndex0 },
    { label: 'write-only setter at index 0', data: writeOnlyIndex0 },
    { label: 'revoked Proxy array', data: makeRevokedProxy() },
    { label: 'array with own __proto__', data: arrayWithOwnProto },
    { label: 'negative zero length Proxy', data: negativeZeroLengthProxy },
    {
      label: 'Proxy array with throwing ownKeys',
      data: throwingOwnKeysArrayProxy,
    },
    { label: 'null row', data: [null] },
    { label: 'undefined row', data: [undefined] },
    { label: 'primitive string row', data: ['cat-1'] },
    { label: 'nested array row', data: [['cat-1']] },
    { label: 'Date row', data: [new Date()] },
    { label: 'revoked Proxy row', data: [makeRevokedProxy()] },
    { label: 'row with own __proto__', data: [rowWithOwnProto] },
    { label: 'row missing id', data: [{}] },
    { label: 'row with empty id', data: [{ id: '' }] },
    { label: 'row with whitespace-only id', data: [{ id: '   ' }] },
    { label: 'row with padded id', data: [{ id: ' cat-1 ' }] },
    { label: 'row with numeric id', data: [{ id: 123 }] },
    { label: 'row with null id', data: [{ id: null }] },
    { label: 'row with undefined id', data: [{ id: undefined }] },
    { label: 'row with control char id', data: [{ id: 'cat\u0000-1' }] },
    { label: 'row with newline id', data: [{ id: 'cat\n1' }] },
    { label: 'row with lone surrogate id', data: [{ id: 'cat-\uD800' }] },
    { label: 'row with replacement char id', data: [{ id: 'cat-\uFFFD' }] },
    { label: 'row with oversized id', data: [{ id: 'a'.repeat(257) }] },
    {
      label: 'row with throwing id getter',
      data: [
        {
          get id(): string {
            throw new Error('id getter boom');
          },
        },
      ],
    },
    {
      label: 'row with write-only id setter',
      data: [
        {
          set id(_v: unknown) {
            // write-only
          },
        },
      ],
    },
  ];

  await captureConsoleErrors(async () => {
    for (let i = 0; i < badPayloads.length; i += 1) {
      const { label, data } = badPayloads[i]!;
      assert.equal(
        isValidHealthCategoriesData(data),
        false,
        `expected isValidHealthCategoriesData to reject "${label}"`
      );
      resetHealthCacheForTests();
      const res = await checkDatabase(4_000_000 + i, {
        getClient: () =>
          makeEnvelopeClient(() => ({
            data,
            error: null,
            status: 200,
          })),
      });
      assert.equal(res, 'error', `expected "${label}" to fail closed`);
    }
  });
});

test('prototype pollution on Object.prototype and Array.prototype cannot forge data, id, status, descriptor keys, or sparse entries', async () => {
  const writeOnlyStatusEnvelope = {
    data: [{ id: 'cat-1' }],
    error: null,
    set status(_v: unknown) {
      // write-only
    },
  };
  const writeOnlyIndex0Array: unknown[] = [];
  Object.defineProperty(writeOnlyIndex0Array, '0', {
    set(_v: unknown) {
      // write-only
    },
    enumerable: true,
    configurable: true,
  });

  // Polluted Object.prototype.value / Object.prototype.get must not fool own-descriptor checks
  await withPollutedProto(
    Object.prototype,
    {
      value: 'polluted-desc-value',
      get: () => 'polluted-desc-get',
    },
    () => {
      assert.equal(
        validateHealthProbeEnvelope(writeOnlyStatusEnvelope).ok,
        false
      );
      assert.equal(isValidHealthCategoriesData(writeOnlyIndex0Array), false);
    }
  );

  await withPollutedProto(
    Object.prototype,
    {
      data: [{ id: 'polluted-cat' }],
      id: 'polluted-id',
      status: 500,
    },
    async () => {
      await withPollutedProto(
        Array.prototype,
        {
          0: { id: 'polluted-array-row' },
        },
        async () => {
          // Healthy envelope with own data & error: null ignores polluted Object.prototype.status = 500
          resetHealthCacheForTests();
          assert.equal(
            await checkDatabase(5_000_000, {
              getClient: () =>
                makeEnvelopeClient(() => ({
                  data: [{ id: 'cat-1' }],
                  error: null,
                })),
            }),
            'ok'
          );

          await captureConsoleErrors(async () => {
            // Missing own data cannot be forged by Object.prototype.data
            resetHealthCacheForTests();
            assert.equal(
              await checkDatabase(5_000_001, {
                getClient: () => makeEnvelopeClient(() => ({ error: null })),
              }),
              'error'
            );

            // Missing own row.id cannot be forged by Object.prototype.id
            resetHealthCacheForTests();
            assert.equal(
              await checkDatabase(5_000_002, {
                getClient: () =>
                  makeEnvelopeClient(() => ({
                    data: [{}],
                    error: null,
                    status: 200,
                  })),
              }),
              'error'
            );

            // Sparse hole cannot be masked by Array.prototype[0]
            resetHealthCacheForTests();
            assert.equal(
              await checkDatabase(5_000_003, {
                getClient: () =>
                  makeEnvelopeClient(() => ({
                    data: new Array<unknown>(1),
                    error: null,
                    status: 200,
                  })),
              }),
              'error'
            );
          });
        }
      );
    }
  );
});

test('error-less 503/204 outage never caches a false-positive 15s ok status and recovers after TTL', async () => {
  let step = 0;
  const deps = {
    getClient: () =>
      makeEnvelopeClient(() => {
        step += 1;
        if (step === 1) {
          return { data: [{ id: 'cat-1' }], error: null, status: 503 };
        }
        return { data: [{ id: 'cat-1' }], error: null, status: 200 };
      }),
  };

  await captureConsoleErrors(async () => {
    assert.equal(await checkDatabase(6_000_000, deps), 'error');
    assert.equal(step, 1);

    // Within TTL window: cached status is 'error', never false-positive 'ok'.
    assert.equal(
      await checkDatabase(6_000_000 + DATABASE_CHECK_TTL_MS - 1, deps),
      'error'
    );
    assert.equal(step, 1);

    // After TTL expiry: re-probes and recovers to 'ok'.
    assert.equal(
      await checkDatabase(6_000_000 + DATABASE_CHECK_TTL_MS, deps),
      'ok'
    );
    assert.equal(step, 2);
  });
});

test('/api/health route returns 503 degraded on PostgREST 204/205/201/429/503 and malformed JSON payloads, and 200 ok on 200/206', async () => {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevFetch = globalThis.fetch;

  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
  resetRateClientForTests();

  try {
    // 206 Partial Content with valid row -> 200 healthy
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([{ id: 'cat-206' }]), {
        status: 206,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    resetHealthCacheForTests();
    const ok206 = await healthRouteGET();
    assert.equal(ok206.status, 200);
    const ok206Body = (await ok206.json()) as {
      status: string;
      checks: { database: string };
    };
    assert.equal(ok206Body.status, 'ok');
    assert.equal(ok206Body.checks.database, 'ok');

    // 200 with empty categories array -> 200 healthy
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    resetHealthCacheForTests();
    const okEmpty = await healthRouteGET();
    assert.equal(okEmpty.status, 200);

    // Error-less 204, 205, 201, 429, 503, and malformed 200 payloads -> 503 degraded
    const failingResponses: Array<{
      label: string;
      make: () => Response;
    }> = [
      {
        label: '204 No Content',
        make: () => new Response(null, { status: 204 }),
      },
      {
        label: '205 Reset Content',
        make: () => new Response(null, { status: 205 }),
      },
      {
        label: '201 Created',
        make: () =>
          new Response(JSON.stringify([{ id: 'cat-1' }]), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
      {
        label: '429 Too Many Requests',
        make: () =>
          new Response(JSON.stringify({ message: 'rate limited' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
      {
        label: '503 Service Unavailable',
        make: () =>
          new Response('upstream unavailable', {
            status: 503,
            headers: { 'Content-Type': 'text/plain' },
          }),
      },
      {
        label: '200 with null JSON body',
        make: () =>
          new Response('null', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
      {
        label: '200 with object JSON body',
        make: () =>
          new Response(JSON.stringify({ id: 'cat-1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
      {
        label: '200 with invalid category row id',
        make: () =>
          new Response(JSON.stringify([{ id: '' }]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
      {
        label: '200 with 2 rows violating limit(1)',
        make: () =>
          new Response(JSON.stringify([{ id: 'cat-1' }, { id: 'cat-2' }]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
    ];

    await captureConsoleErrors(async () => {
      for (const { label, make } of failingResponses) {
        globalThis.fetch = (async () => make()) as typeof fetch;
        resetHealthCacheForTests();
        const res = await healthRouteGET();
        assert.equal(res.status, 503, `expected 503 degraded for ${label}`);
        const body = (await res.json()) as {
          status: string;
          checks: { database: string };
        };
        assert.equal(body.status, 'degraded', `expected degraded for ${label}`);
        assert.equal(
          body.checks.database,
          'error',
          `expected checks.database=error for ${label}`
        );
      }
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
    resetHealthCacheForTests();
    resetRateClientForTests();
  }
});
