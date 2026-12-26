import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import type { RateSchemaClient } from '@/lib/rate-api';

Object.assign(globalThis, { AsyncLocalStorage });

type RateApiModule = typeof import('@/lib/rate-api');
type IsrGuardsModule = typeof import('@/lib/isr-guards');
type BusinessClaimModule = typeof import('../business-claim');

let rateApi!: RateApiModule;
let isrGuards!: IsrGuardsModule;
let businessClaim!: BusinessClaimModule;

before(async () => {
  rateApi = await import('@/lib/rate-api');
  isrGuards = await import('@/lib/isr-guards');
  businessClaim = await import('../business-claim');
});

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
});

const MERCHANT_ID = '53615361-5361-4361-8361-536153615361';

interface CacheTrace {
  sets: Array<{ cacheKey: string; value: unknown }>;
  store: Map<string, unknown>;
}

async function withStubIncrementalCache(
  fn: (trace: CacheTrace) => Promise<void>
): Promise<void> {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const previous = globalRecord.__incrementalCache;
  const trace: CacheTrace = {
    sets: [],
    store: new Map<string, unknown>(),
  };

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(cacheKey: string): Promise<unknown> {
      if (!trace.store.has(cacheKey)) return null;
      return {
        isStale: false,
        value: {
          kind: 'FETCH',
          data: {
            body: JSON.stringify(trace.store.get(cacheKey)),
          },
        },
      };
    },
    async set(
      cacheKey: string,
      data: { body?: string; data?: { body?: string } }
    ): Promise<void> {
      const rawBody =
        typeof data?.body === 'string'
          ? data.body
          : typeof data?.data?.body === 'string'
            ? data.data.body
            : null;
      if (rawBody !== null) {
        const parsed: unknown = JSON.parse(rawBody);
        trace.sets.push({ cacheKey, value: parsed });
        trace.store.set(cacheKey, parsed);
      }
    },
  };

  try {
    await fn(trace);
  } finally {
    if (hadOwn) {
      globalRecord.__incrementalCache = previous;
    } else {
      delete globalRecord.__incrementalCache;
    }
  }
}

async function withSupabaseEnvConfigured(
  fn: () => Promise<void>
): Promise<void> {
  if (isrGuards.isSupabaseEnvConfigured()) {
    await fn();
    return;
  }
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
  try {
    await fn();
  } finally {
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
  }
}

function makeClient(resultFactory: () => unknown): RateSchemaClient {
  return {
    from() {
      const chain = {
        select() {
          return chain;
        },
        eq() {
          return chain;
        },
        in() {
          return chain;
        },
        limit() {
          return Promise.resolve(resultFactory());
        },
      };
      return chain;
    },
  } as unknown as RateSchemaClient;
}

function makeValidRow(overrides: Record<string, unknown> = {}) {
  return {
    status: 'active',
    plan_tier: 'pro',
    updated_at: '2026-12-26T00:00:00Z',
    ...overrides,
  };
}

function makeThrowingPropObj(
  key: string,
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${key} threw`);
    },
  });
  return obj;
}

function makeOwnProtoRecord(
  base: Record<string, unknown>
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return obj;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

describe('Wave 147: business-claim PostgREST status, row, and client hardening (DOS/Rate#5361)', () => {
  describe('1. parseEnvelopeHttpStatus', () => {
    it('classifies absent, transport_zero, valid HTTP codes, and rejects -0, control chars, surrogates, and overlong strings', () => {
      assert.deepEqual(businessClaim.parseEnvelopeHttpStatus(undefined), {
        kind: 'absent',
        status: null,
      });

      for (const zero of [0, '0', ' 0 ', '   0   ']) {
        assert.deepEqual(businessClaim.parseEnvelopeHttpStatus(zero), {
          kind: 'transport_zero',
          status: 0,
        });
      }

      for (const [input, expected] of [
        [100, 100],
        [200, 200],
        [206, 206],
        [304, 304],
        [429, 429],
        [503, 503],
        ['200', 200],
        [' 206 ', 206],
        [' 302 ', 302],
        ['599', 599],
      ] as const) {
        assert.deepEqual(businessClaim.parseEnvelopeHttpStatus(input), {
          kind: 'http',
          status: expected,
        });
      }

      const invalidInputs: unknown[] = [
        -0,
        '-0',
        null,
        true,
        false,
        {},
        [],
        Symbol('200'),
        200n,
        99,
        600,
        999,
        -200,
        200.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        '',
        '   ',
        '+200',
        '0200',
        '000',
        '0xC8',
        '200.0',
        '200\n',
        '200\r',
        '200\t',
        '200\u0000',
        '\u001f200',
        '200\u007f',
        '\u00a0200',
        '200\u3000',
        '\ufeff200',
        '200\uD800',
        '\uDC00200',
        `${' '.repeat(17)}200`,
      ];
      for (const bad of invalidInputs) {
        assert.deepEqual(
          businessClaim.parseEnvelopeHttpStatus(bad),
          { kind: 'invalid', status: null },
          `expected invalid status for ${String(bad)}`
        );
      }
    });
  });

  describe('2. Strict HTTP status allowlist (200, 206, or omitted only)', () => {
    it('accepts only 200, 206, or omitted/undefined status and rejects 1xx, 201-205, 207+, 3xx, 4xx, 5xx, 0, -0, and invalid statuses', async () => {
      for (const okStatus of [
        undefined,
        200,
        '200',
        ' 200 ',
        206,
        '206',
        ' 206 ',
      ]) {
        const emptyEnvelope =
          okStatus === undefined
            ? { data: [], error: null }
            : { data: [], error: null, status: okStatus };
        assert.equal(
          await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
            client: makeClient(() => emptyEnvelope),
          }),
          null
        );

        const rowEnvelope =
          okStatus === undefined
            ? { data: [makeValidRow()], error: null }
            : { data: [makeValidRow()], error: null, status: okStatus };
        assert.deepEqual(
          await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
            client: makeClient(() => rowEnvelope),
          }),
          {
            claimed: true,
            tier: 'pro',
            updatedAt: '2026-12-26T00:00:00Z',
          }
        );
      }

      // Explicit status: undefined is treated as omitted
      assert.equal(
        await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
          client: makeClient(() => ({
            data: [],
            error: null,
            status: undefined,
          })),
        }),
        null
      );

      const disallowedStatuses: unknown[] = [
        // 1xx
        100,
        101,
        102,
        103,
        '100',
        '103',
        // Non-read 2xx
        201,
        202,
        203,
        204,
        205,
        207,
        208,
        226,
        '201',
        '202',
        '204',
        '205',
        // 3xx
        300,
        301,
        302,
        303,
        304,
        307,
        308,
        '302',
        '304',
        // 4xx
        400,
        401,
        403,
        404,
        409,
        416,
        422,
        429,
        '404',
        '429',
        // 5xx
        500,
        502,
        503,
        504,
        599,
        '503',
        // Transport 0 & invalid
        0,
        '0',
        ' 0 ',
        -0,
        null,
        99,
        600,
        Number.NaN,
        200.5,
        '',
        '200\n',
        '200\u0000',
        '200\u00a0',
        '200\uD800',
        `${' '.repeat(20)}200`,
      ];

      for (const badStatus of disallowedStatuses) {
        for (const data of [[], [makeValidRow()]]) {
          await assert.rejects(
            () =>
              businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
                client: makeClient(() => ({
                  data,
                  error: null,
                  status: badStatus,
                })),
              }),
            rateApi.RateDataUnavailableError,
            `must reject status=${String(badStatus)} with data.length=${data.length}`
          );
        }
      }
    });

    it('rejects own __proto__ envelopes and safely wraps hostile error objects into RateDataUnavailableError', async () => {
      await assert.rejects(
        () =>
          businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
            client: makeClient(() =>
              makeOwnProtoRecord({ data: [], error: null, status: 200 })
            ),
          }),
        rateApi.RateDataUnavailableError
      );

      const throwingErrorInstance = new Error('base');
      Object.defineProperty(throwingErrorInstance, 'message', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('throwing Error.message');
        },
      });
      const hostileErrors: unknown[] = [
        'plain string failure',
        makeThrowingPropObj('message', { code: '57014' }),
        makeRevokedProxy(),
        makeOwnProtoRecord({ message: 'proto error' }),
        throwingErrorInstance,
        42,
        Symbol('err'),
      ];

      for (const hostileError of hostileErrors) {
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
              client: makeClient(() => ({
                data: null,
                error: hostileError,
                status: 200,
              })),
            }),
          rateApi.RateDataUnavailableError
        );
      }

      // Null-prototype valid envelope succeeds
      const nullProtoEnvelope = Object.assign(Object.create(null), {
        data: [Object.assign(Object.create(null), makeValidRow())],
        error: null,
        status: 200,
      });
      assert.deepEqual(
        await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
          client: makeClient(() => nullProtoEnvelope),
        }),
        {
          claimed: true,
          tier: 'pro',
          updatedAt: '2026-12-26T00:00:00Z',
        }
      );
    });
  });

  describe('3. Array shape, sparse holes, extra rows, and row field validation', () => {
    it('rejects sparse arrays, non-enumerable holes, extra rows, subclasses, own __proto__, and hostile array proxies', async () => {
      class SubArray extends Array {}
      const subArr = new SubArray();
      subArr.push(makeValidRow());

      const nonEnumArr: unknown[] = [];
      Object.defineProperty(nonEnumArr, '0', {
        value: makeValidRow(),
        enumerable: false,
        configurable: true,
        writable: true,
      });

      const protoArr: unknown[] = [makeValidRow()];
      Object.defineProperty(protoArr, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });

      const throwingRowGetterArr = new Proxy([makeValidRow()], {
        get(target, prop, receiver) {
          if (prop === '0') {
            throw new Error('row[0] getter threw');
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      const lyingZeroLengthProxy = new Proxy([makeValidRow()], {
        get(target, prop, receiver) {
          if (prop === 'length') return 0;
          return Reflect.get(target, prop, receiver);
        },
      });

      const badLengthProxies = [
        -0,
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
      ].map(
        (badLen) =>
          new Proxy([], {
            get(target, prop, receiver) {
              if (prop === 'length') return badLen;
              return Reflect.get(target, prop, receiver);
            },
          })
      );

      const badArrays: Array<[string, unknown]> = [
        ['sparse new Array(1)', new Array(1)],
        ['extra rows (length 2)', [makeValidRow(), makeValidRow()]],
        ['array subclass', subArr],
        ['non-enumerable index 0', nonEnumArr],
        ['array with own __proto__', protoArr],
        ['throwing row[0] getter', throwingRowGetterArr],
        ['proxy with length 0 and index 0', lyingZeroLengthProxy],
        ['[undefined]', [undefined]],
        ['[null]', [null]],
        ['inherited prototype row', [Object.create(makeValidRow())]],
        ['row with own __proto__', [makeOwnProtoRecord(makeValidRow())]],
        ...badLengthProxies.map((p, idx): [string, unknown] => [
          `bad length proxy #${idx}`,
          p,
        ]),
      ];

      for (const [label, badData] of badArrays) {
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
              client: makeClient(() => ({
                data: badData,
                error: null,
                status: 200,
              })),
            }),
          rateApi.RateDataUnavailableError,
          `must reject ${label}`
        );
      }
    });

    it('rejects throwing row getters, corrupted non-string non-null values, control chars, lone surrogates, whitespace-only, overlong strings, and invalid statuses', async () => {
      const badRows: Array<[string, unknown]> = [
        ['empty row {}', {}],
        [
          'missing status',
          { plan_tier: 'pro', updated_at: '2026-12-26T00:00:00Z' },
        ],
        ['canceled status', makeValidRow({ status: 'canceled' })],
        ['expired status', makeValidRow({ status: 'expired' })],
        ['null status', makeValidRow({ status: null })],
        ['numeric status', makeValidRow({ status: 1 })],
        ['status with control char', makeValidRow({ status: 'active\n' })],
        [
          'throwing status getter',
          makeThrowingPropObj('status', makeValidRow()),
        ],
        [
          'throwing plan_tier getter',
          makeThrowingPropObj('plan_tier', makeValidRow()),
        ],
        [
          'throwing updated_at getter',
          makeThrowingPropObj('updated_at', makeValidRow()),
        ],
        ['numeric plan_tier', makeValidRow({ plan_tier: 123 })],
        ['boolean plan_tier', makeValidRow({ plan_tier: true })],
        ['object plan_tier', makeValidRow({ plan_tier: { name: 'pro' } })],
        ['array plan_tier', makeValidRow({ plan_tier: ['pro'] })],
        ['undefined plan_tier', makeValidRow({ plan_tier: undefined })],
        ['symbol plan_tier', makeValidRow({ plan_tier: Symbol('pro') })],
        ['numeric updated_at', makeValidRow({ updated_at: 1700000000 })],
        ['boolean updated_at', makeValidRow({ updated_at: false })],
        ['object updated_at', makeValidRow({ updated_at: {} })],
        ['undefined updated_at', makeValidRow({ updated_at: undefined })],
        ['empty string plan_tier', makeValidRow({ plan_tier: '' })],
        ['whitespace-only plan_tier', makeValidRow({ plan_tier: '   ' })],
        ['nbsp-only plan_tier', makeValidRow({ plan_tier: '\u00a0\u3000' })],
        ['control char plan_tier', makeValidRow({ plan_tier: 'pro\u0000' })],
        ['newline plan_tier', makeValidRow({ plan_tier: 'pro\nenterprise' })],
        [
          'lone high surrogate plan_tier',
          makeValidRow({ plan_tier: 'pro\uD800' }),
        ],
        [
          'lone low surrogate plan_tier',
          makeValidRow({ plan_tier: '\uDC00pro' }),
        ],
        ['overlong plan_tier', makeValidRow({ plan_tier: 'a'.repeat(65) })],
        [
          'unsafe key plan_tier __proto__',
          makeValidRow({ plan_tier: '__proto__' }),
        ],
        [
          'unsafe key plan_tier constructor',
          makeValidRow({ plan_tier: 'constructor' }),
        ],
        ['empty string updated_at', makeValidRow({ updated_at: '' })],
        ['whitespace-only updated_at', makeValidRow({ updated_at: '   ' })],
        [
          'control char updated_at',
          makeValidRow({ updated_at: '2026-12-26T00:00:00Z\r' }),
        ],
        [
          'lone surrogate updated_at',
          makeValidRow({ updated_at: '2026-12-26\uD800' }),
        ],
        ['overlong updated_at', makeValidRow({ updated_at: '2'.repeat(65) })],
      ];

      for (const [label, badRow] of badRows) {
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
              client: makeClient(() => ({
                data: [badRow],
                error: null,
                status: 200,
              })),
            }),
          rateApi.RateDataUnavailableError,
          `must reject row: ${label}`
        );
      }

      // Valid statuses (active, verified, trialing) with null/omitted/trimmed optional fields succeed
      for (const status of ['active', 'verified', 'trialing'] as const) {
        assert.deepEqual(
          await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
            client: makeClient(() => ({
              data: [{ status, plan_tier: null, updated_at: null }],
              error: null,
              status: 200,
            })),
          }),
          { claimed: true, tier: null, updatedAt: null }
        );

        assert.deepEqual(
          await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
            client: makeClient(() => ({
              data: [{ status }],
              error: null,
              status: 200,
            })),
          }),
          { claimed: true, tier: null, updatedAt: null }
        );
      }

      assert.deepEqual(
        await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
          client: makeClient(() => ({
            data: [
              {
                status: 'verified',
                plan_tier: '  enterprise  ',
                updated_at: '  2026-12-26T10:00:00Z  ',
              },
            ],
            error: null,
            status: 206,
          })),
        }),
        {
          claimed: true,
          tier: 'enterprise',
          updatedAt: '2026-12-26T10:00:00Z',
        }
      );
    });
  });

  describe('4. Client callability and sync/async chain error wrapping', () => {
    it('wraps missing/non-callable .from and sync/async chain failures into RateDataUnavailableError', async () => {
      // Hostile deps objects
      for (const badDeps of [
        null,
        [],
        makeRevokedProxy(),
        makeThrowingPropObj('client'),
        makeOwnProtoRecord({
          client: makeClient(() => ({ data: [], error: null })),
        }),
      ]) {
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(
              MERCHANT_ID,
              badDeps as never
            ),
          rateApi.RateDataUnavailableError
        );
      }

      // Hostile injected clients & broken chain methods
      const hostileClients: Array<[string, unknown]> = [
        ['client: null', null],
        ['client: primitive', 42],
        ['client: empty object', {}],
        ['client.from not callable', { from: 'not-a-function' }],
        ['client.from getter throws', makeThrowingPropObj('from')],
        ['client revoked proxy', makeRevokedProxy()],
        [
          'sync throw in .from()',
          {
            from() {
              throw new TypeError('sync from explosion');
            },
          },
        ],
        [
          'null returned by .from()',
          {
            from() {
              return null;
            },
          },
        ],
        [
          'sync throw in .select()',
          {
            from() {
              return {
                select() {
                  throw new Error('sync select explosion');
                },
              };
            },
          },
        ],
        [
          'missing .eq()',
          {
            from() {
              return {
                select() {
                  return {};
                },
              };
            },
          },
        ],
        [
          'sync throw in .eq()',
          {
            from() {
              return {
                select() {
                  return {
                    eq() {
                      throw new Error('sync eq explosion');
                    },
                  };
                },
              };
            },
          },
        ],
        [
          'sync throw in .in()',
          {
            from() {
              return {
                select() {
                  return {
                    eq() {
                      return {
                        in() {
                          throw new Error('sync in explosion');
                        },
                      };
                    },
                  };
                },
              };
            },
          },
        ],
        [
          'sync throw in .limit()',
          {
            from() {
              return {
                select() {
                  return {
                    eq() {
                      return {
                        in() {
                          return {
                            limit() {
                              throw new Error('sync limit explosion');
                            },
                          };
                        },
                      };
                    },
                  };
                },
              };
            },
          },
        ],
        [
          'rejected promise from .limit()',
          {
            from() {
              return {
                select() {
                  return {
                    eq() {
                      return {
                        in() {
                          return {
                            limit() {
                              return Promise.reject(new Error('network reset'));
                            },
                          };
                        },
                      };
                    },
                  };
                },
              };
            },
          },
        ],
        [
          'throwing .then getter from .limit()',
          {
            from() {
              return {
                select() {
                  return {
                    eq() {
                      return {
                        in() {
                          return {
                            limit() {
                              return makeThrowingPropObj('then');
                            },
                          };
                        },
                      };
                    },
                  };
                },
              };
            },
          },
        ],
      ];

      for (const [label, client] of hostileClients) {
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
              client,
            }),
          rateApi.RateDataUnavailableError,
          `must wrap ${label} into RateDataUnavailableError`
        );
      }

      // Class-based client instance (methods on prototype with `this` binding) works
      class MockPostgrestBuilder {
        private readonly result: unknown;
        constructor(result: unknown) {
          this.result = result;
        }
        select() {
          return this;
        }
        eq() {
          return this;
        }
        in() {
          return this;
        }
        limit() {
          return Promise.resolve(this.result);
        }
      }
      class MockPostgrestClient {
        private readonly result: unknown;
        constructor(result: unknown) {
          this.result = result;
        }
        from() {
          return new MockPostgrestBuilder(this.result);
        }
      }

      const classClient = new MockPostgrestClient({
        data: [makeValidRow({ plan_tier: 'starter' })],
        error: null,
        status: 200,
      });
      assert.deepEqual(
        await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
          client: classClient,
        }),
        {
          claimed: true,
          tier: 'starter',
          updatedAt: '2026-12-26T00:00:00Z',
        }
      );
    });
  });

  describe('5. Data Cache anti-poisoning integration (1800s revalidate)', () => {
    it('fails open without populating rate-merchant-business-claim cache on 1xx/205/3xx/corrupted rows/client throws, then recovers on 200', async () => {
      await withSupabaseEnvConfigured(async () => {
        await withStubIncrementalCache(async (trace) => {
          const poisoningClients: Array<[string, RateSchemaClient]> = [
            [
              'HTTP 100',
              makeClient(() => ({ data: [], error: null, status: 100 })),
            ],
            [
              'HTTP 103',
              makeClient(() => ({ data: [], error: null, status: 103 })),
            ],
            [
              'HTTP 201',
              makeClient(() => ({ data: [], error: null, status: 201 })),
            ],
            [
              'HTTP 205',
              makeClient(() => ({ data: [], error: null, status: 205 })),
            ],
            [
              'HTTP 302',
              makeClient(() => ({ data: [], error: null, status: 302 })),
            ],
            [
              'HTTP 304',
              makeClient(() => ({ data: [], error: null, status: 304 })),
            ],
            [
              'throwing plan_tier getter',
              makeClient(() => ({
                data: [makeThrowingPropObj('plan_tier', makeValidRow())],
                error: null,
                status: 200,
              })),
            ],
            [
              'corrupted numeric plan_tier',
              makeClient(() => ({
                data: [makeValidRow({ plan_tier: 99 })],
                error: null,
                status: 200,
              })),
            ],
            [
              'sparse array hole',
              makeClient(() => ({
                data: new Array(1),
                error: null,
                status: 200,
              })),
            ],
            [
              'extra rows',
              makeClient(() => ({
                data: [makeValidRow(), makeValidRow()],
                error: null,
                status: 200,
              })),
            ],
            [
              'sync client throw',
              {
                from() {
                  throw new Error('sync crash');
                },
              } as unknown as RateSchemaClient,
            ],
          ];

          for (const [label, client] of poisoningClients) {
            rateApi.setRateClientForTests(client);
            const result =
              await businessClaim.getMerchantBusinessClaimStatus(MERCHANT_ID);
            assert.equal(result, null, `${label} must fail open as null`);
            assert.equal(
              trace.sets.length,
              0,
              `${label} must never populate rate-merchant-business-claim Data Cache`
            );
          }

          // Invalid merchantId values fail open without hitting DB or Data Cache
          let queryCalled = false;
          rateApi.setRateClientForTests(
            makeClient(() => {
              queryCalled = true;
              return { data: [makeValidRow()], error: null, status: 200 };
            })
          );
          for (const badId of [
            '',
            'not-a-uuid',
            `${MERCHANT_ID}\n`,
            `${MERCHANT_ID}\uD800`,
            ' '.repeat(100),
          ]) {
            assert.equal(
              await businessClaim.getMerchantBusinessClaimStatus(badId),
              null
            );
          }
          assert.equal(queryCalled, false);
          assert.equal(trace.sets.length, 0);

          // Subsequent healthy 200 recovers cleanly and caches exactly once
          rateApi.setRateClientForTests(
            makeClient(() => ({
              data: [makeValidRow({ plan_tier: 'enterprise' })],
              error: null,
              status: 200,
            }))
          );
          const recovered =
            await businessClaim.getMerchantBusinessClaimStatus(MERCHANT_ID);
          assert.deepEqual(recovered, {
            claimed: true,
            tier: 'enterprise',
            updatedAt: '2026-12-26T00:00:00Z',
          });
          assert.equal(trace.sets.length, 1);
        });
      });
    });
  });
});
