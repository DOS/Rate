import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  BankDirectoryClient,
  BankDirectoryQuery,
} from '@/lib/bank-directory';
import type { RateSchemaClient } from '@/lib/rate-api';
import { withQuietConsole } from './quiet-console';
import { createHoleWatch } from './sparse-guard';

Object.assign(globalThis, { AsyncLocalStorage });

type BankDirectoryModule = typeof import('@/lib/bank-directory');
type RateApiModule = typeof import('@/lib/rate-api');

let bankDir!: BankDirectoryModule;
let rateApi!: RateApiModule;

before(async () => {
  bankDir = await import('@/lib/bank-directory');
  rateApi = await import('@/lib/rate-api');
});

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
});

const CAT_BANKS_ID = '11111111-1111-4111-8111-111111115411';
const CAT_CARDS_ID = '22222222-2222-4222-8222-222222225411';
const CAT_SAVINGS_ID = '33333333-3333-4333-8333-333333335411';
const BANK_UUID_A = '44444444-4444-4444-8444-444444445411';
const BANK_UUID_B = '55555555-5555-4555-8555-555555555411';
const PRODUCT_UUID_A = '66666666-6666-4666-8666-666666665411';
const PRODUCT_UUID_B = '77777777-7777-4777-8777-777777775411';

function makeUuidForIndex(prefix: string, index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `${prefix}-4444-4444-8444-${hex}`;
}

interface QueryTrace {
  table: string;
  orders: Array<{ column: string; opts?: { ascending?: boolean } }>;
  eqs: Record<string, unknown>;
  ins: Record<string, readonly unknown[]>;
  range: { from: number; to: number } | null;
}

function makeTracedQuery(
  exec: (trace: QueryTrace) => Promise<unknown>,
  table: string
): BankDirectoryQuery {
  const trace: QueryTrace = {
    table,
    orders: [],
    eqs: Object.create(null) as Record<string, unknown>,
    ins: Object.create(null) as Record<string, readonly unknown[]>,
    range: null,
  };
  const query: BankDirectoryQuery = {
    select: () => query,
    eq: (col, val) => {
      trace.eqs[col] = val;
      return query;
    },
    in: (col, vals) => {
      trace.ins[col] = vals;
      return query;
    },
    order: (column, opts) => {
      trace.orders.push({ column, opts });
      return query;
    },
    range: (from, to) => {
      trace.range = { from, to };
      return query;
    },
    then: ((
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown
    ) =>
      exec(trace).then(onFulfilled, onRejected)) as BankDirectoryQuery['then'],
  };
  return query;
}

function makeUniformClient(envelope: unknown): BankDirectoryClient {
  return {
    rpc: async () =>
      envelope as {
        data: unknown;
        error: { message: string; code?: string; status?: number } | null;
        status?: number | null;
      },
    from: (table: string) => makeTracedQuery(async () => envelope, table),
  };
}

function makeStageInjectedClient(
  stage: 'categories' | 'items-banks' | 'item_relations' | 'items-sources',
  injectedEnvelope: unknown
): BankDirectoryClient {
  return {
    rpc: async () =>
      injectedEnvelope as {
        data: unknown;
        error: { message: string; code?: string; status?: number } | null;
        status?: number | null;
      },
    from: (table: string) =>
      makeTracedQuery(async (trace) => {
        if (table === 'categories') {
          if (stage === 'categories') return injectedEnvelope;
          return {
            data: [
              { id: CAT_BANKS_ID, slug: 'banks' },
              { id: CAT_CARDS_ID, slug: 'credit-cards' },
            ],
            error: null,
            status: 200,
          };
        }
        if (table === 'items' && Array.isArray(trace.ins.slug)) {
          if (stage === 'items-banks') return injectedEnvelope;
          return {
            data: [{ id: BANK_UUID_A, slug: 'vietcombank' }],
            error: null,
            status: 200,
          };
        }
        if (table === 'item_relations') {
          if (stage === 'item_relations') return injectedEnvelope;
          return {
            data: [
              { target_item_id: BANK_UUID_A, source_item_id: PRODUCT_UUID_A },
            ],
            error: null,
            status: 200,
          };
        }
        if (table === 'items') {
          if (stage === 'items-sources') return injectedEnvelope;
          return {
            data: [{ id: PRODUCT_UUID_A, category_id: CAT_CARDS_ID }],
            error: null,
            status: 200,
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }, table),
  };
}

async function assertAllSixCallSitesReject(
  envelope: unknown,
  label: string
): Promise<void> {
  const uniform = makeUniformClient(envelope);
  await assert.rejects(
    () => bankDir.getBankTypeFacets({ client: uniform }),
    rateApi.RateDataUnavailableError,
    `getBankTypeFacets must fail closed on ${label}`
  );
  await assert.rejects(
    () => bankDir.getBankItemIdsByType('state_owned', { client: uniform }),
    rateApi.RateDataUnavailableError,
    `getBankItemIdsByType must fail closed on ${label}`
  );
  for (const stage of [
    'categories',
    'items-banks',
    'item_relations',
    'items-sources',
  ] as const) {
    const stagedClient = makeStageInjectedClient(stage, envelope);
    await assert.rejects(
      () =>
        bankDir.getBankProductCountsBatch(['vietcombank'], {
          client: stagedClient,
        }),
      rateApi.RateDataUnavailableError,
      `getBankProductCountsBatch(${stage}) must fail closed on ${label}`
    );
  }
}

async function captureWarnLogs<T>(
  fn: () => Promise<T>
): Promise<{ result: T; warns: string[] }> {
  const origWarn = console.warn;
  const origError = console.error;
  const warns: string[] = [];
  const collect = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.includes('"level":"warn"')) {
      warns.push(line);
    }
  };
  console.warn = collect;
  console.error = collect;
  try {
    const result = await fn();
    return { result, warns };
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }
}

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

describe('bank-directory envelope, shape, classifier, and paging hardening (DOS/Rate#5411)', () => {
  it('keeps bank-directory.ts client-safe with zero node:* imports and zero em/en-dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(path.resolve(dir, '../bank-directory.ts'), 'utf8');
    assert.doesNotMatch(src, /['"]node:/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&mdash;|&ndash;/);
  });

  it('accepts only HTTP 200, 206, or omitted status on valid success envelopes across all 6 call sites', async () => {
    for (const status of [200, '200', 206, '206', undefined] as const) {
      const statusProp = status !== undefined ? { status } : {};
      const client: BankDirectoryClient = {
        rpc: async (fn) =>
          ({
            data:
              fn === 'get_bank_type_facets'
                ? [{ bank_type: 'state_owned', count: 4 }]
                : [{ item_id: BANK_UUID_A }],
            error: null,
            ...statusProp,
          }) as { data: unknown; error: null; status?: number },
        from: (table) =>
          makeTracedQuery(async (trace) => {
            if (table === 'categories') {
              return {
                data: [
                  { id: CAT_BANKS_ID, slug: 'banks' },
                  { id: CAT_CARDS_ID, slug: 'credit-cards' },
                ],
                error: null,
                ...statusProp,
              };
            }
            if (table === 'items' && Array.isArray(trace.ins.slug)) {
              return {
                data: [{ id: BANK_UUID_A, slug: 'vietcombank' }],
                error: null,
                ...statusProp,
              };
            }
            if (table === 'item_relations') {
              return {
                data: [
                  {
                    target_item_id: BANK_UUID_A,
                    source_item_id: PRODUCT_UUID_A,
                  },
                ],
                error: null,
                ...statusProp,
              };
            }
            return {
              data: [{ id: PRODUCT_UUID_A, category_id: CAT_CARDS_ID }],
              error: null,
              ...statusProp,
            };
          }, table),
      };

      assert.deepEqual(await bankDir.getBankTypeFacets({ client }), [
        { bank_type: 'state_owned', bank_count: 4 },
      ]);
      assert.deepEqual(
        await bankDir.getBankItemIdsByType('state_owned', { client }),
        [BANK_UUID_A]
      );
      const counts = await bankDir.getBankProductCountsBatch(['vietcombank'], {
        client,
      });
      assert.equal(Object.getPrototypeOf(counts), null);
      assert.equal(counts['vietcombank'], 1);
    }
  });

  it('rejects 0, -0, 1xx, 201-205, 207-299, 3xx, error-less 4xx/429, 5xx, and padded/control/surrogate status strings', async () => {
    const rejectedStatuses: ReadonlyArray<readonly [string, unknown]> = [
      ['0', 0],
      ['-0', -0],
      ['"0"', '0'],
      ['"-0"', '-0'],
      ['100', 100],
      ['101', 101],
      ['102', 102],
      ['103', 103],
      ['"100"', '100'],
      ['"103"', '103'],
      ['201', 201],
      ['202', 202],
      ['203', 203],
      ['204', 204],
      ['205', 205],
      ['207', 207],
      ['226', 226],
      ['"201"', '201'],
      ['"204"', '204'],
      ['"205"', '205'],
      ['300', 300],
      ['301', 301],
      ['302', 302],
      ['304', 304],
      ['307', 307],
      ['308', 308],
      ['"302"', '302'],
      ['"304"', '304'],
      ['400', 400],
      ['401', 401],
      ['403', 403],
      ['404', 404],
      ['408', 408],
      ['429', 429],
      ['"404"', '404'],
      ['"429"', '429'],
      ['500', 500],
      ['502', 502],
      ['503', 503],
      ['504', 504],
      ['"503"', '503'],
      ['99', 99],
      ['600', 600],
      ['200.5', 200.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['null', null],
      ['true', true],
      ['{}', {}],
      ['padded " 200"', ' 200'],
      ['padded "200 "', '200 '],
      ['padded " 200 "', ' 200 '],
      ['padded " 206 "', ' 206 '],
      ['nbsp "\\u00A0200"', '\u00A0200'],
      ['tab "\\t200"', '\t200'],
      ['newline "200\\n"', '200\n'],
      ['cr "200\\r"', '200\r'],
      ['nul "200\\0"', '200\0'],
      ['lone high surrogate "200\\uD800"', '200\uD800'],
      ['lone low surrogate "200\\uDC00"', '200\uDC00'],
      ['plus "+200"', '+200'],
      ['empty ""', ''],
    ];

    await withQuietConsole(async () => {
      for (const [label, status] of rejectedStatuses) {
        await assertAllSixCallSitesReject(
          { data: [], error: null, status },
          `success status=${label}`
        );
      }
    });
  });

  it('rejects contradictory 2xx + error and non-actionable error envelopes (0/-0/1xx/2xx/3xx/401/408/429/5xx/invalid) without emitting 42501 warns', async () => {
    const nonActionableErrorStatuses: ReadonlyArray<
      readonly [string, unknown]
    > = [
      ['0', 0],
      ['-0', -0],
      ['100', 100],
      ['103', 103],
      ['200', 200],
      ['201', 201],
      ['204', 204],
      ['205', 205],
      ['206', 206],
      ['"200"', '200'],
      ['"206"', '206'],
      ['301', 301],
      ['302', 302],
      ['304', 304],
      ['307', 307],
      ['401', 401],
      ['"401"', '401'],
      ['408', 408],
      ['"408"', '408'],
      ['429', 429],
      ['"429"', '429'],
      ['500', 500],
      ['502', 502],
      ['503', 503],
      ['"503"', '503'],
      ['padded " 404 "', ' 404 '],
      ['control "404\\n"', '404\n'],
      ['surrogate "404\\uD800"', '404\uD800'],
      ['null', null],
      ['NaN', Number.NaN],
      ['{}', {}],
    ];

    const { warns } = await captureWarnLogs(async () => {
      for (const code of [
        '42883',
        '42P01',
        'PGRST200',
        'PGRST202',
        'PGRST204',
        'PGRST205',
        '42501',
      ]) {
        for (const [label, status] of nonActionableErrorStatuses) {
          await assertAllSixCallSitesReject(
            {
              data: null,
              error: { code, message: `${code} under status ${label}` },
              status,
            },
            `envelope error status=${label} code=${code}`
          );

          for (const envStatus of [undefined, 403, 404] as const) {
            await assertAllSixCallSitesReject(
              {
                data: null,
                error: {
                  code,
                  status,
                  message: `${code} with error.status=${label}`,
                },
                ...(envStatus !== undefined ? { status: envStatus } : {}),
              },
              `env=${String(envStatus)} error.status=${label} code=${code}`
            );
          }
        }
      }

      // Code-less missing-schema message must also fail closed on non-actionable statuses
      for (const [label, status] of nonActionableErrorStatuses) {
        await assertAllSixCallSitesReject(
          {
            data: null,
            error: {
              message:
                'Could not find the function rate.get_bank_type_facets in the schema cache',
            },
            status,
          },
          `code-less missing-schema message under status=${label}`
        );
      }
    });

    assert.equal(
      warns.filter((w) => w.includes('42501')).length,
      0,
      'non-actionable/outage statuses must never emit fail-open 42501 warnings'
    );
  });

  it('rejects HTTP 403 on missing-schema errors while allowing 403 only for optional 42501 permission denied', async () => {
    await withQuietConsole(async () => {
      // 403 on missing-schema codes or missing-schema message fails closed everywhere
      for (const error of [
        { code: '42883', message: 'function does not exist' },
        { code: '42P01', message: 'relation does not exist' },
        { code: 'PGRST202', message: 'Could not find the function' },
        { code: 'PGRST205', message: 'Could not find the table' },
        { message: 'Could not find the function in the schema cache' },
      ]) {
        await assertAllSixCallSitesReject(
          { data: null, error, status: 403 },
          `403 envelope with ${JSON.stringify(error)}`
        );
        await assertAllSixCallSitesReject(
          {
            data: null,
            error: { ...error, status: 403 },
            status: 404,
          },
          `404 envelope with error.status=403 ${JSON.stringify(error)}`
        );
        await assertAllSixCallSitesReject(
          {
            data: null,
            error: { ...error, status: '403' },
          },
          `omitted envelope status with error.status="403" ${JSON.stringify(error)}`
        );
      }

      // 42501 on core tables (categories, items-banks, items-sources) still fails closed on 403
      for (const coreStage of [
        'categories',
        'items-banks',
        'items-sources',
      ] as const) {
        const coreClient = makeStageInjectedClient(coreStage, {
          data: null,
          error: { code: '42501', message: 'permission denied' },
          status: 403,
        });
        await assert.rejects(
          () =>
            bankDir.getBankProductCountsBatch(['vietcombank'], {
              client: coreClient,
            }),
          rateApi.RateDataUnavailableError,
          `42501 on core stage ${coreStage} must fail closed`
        );
      }
    });

    // Optional RPCs and item_relations still allow 42501 on HTTP 403 with warning
    const { warns } = await captureWarnLogs(async () => {
      const rpc403Client = makeUniformClient({
        data: null,
        error: { code: ' 42501 ', status: '403', message: 'permission denied' },
        status: 403,
      });
      assert.deepEqual(
        await bankDir.getBankTypeFacets({ client: rpc403Client }),
        []
      );
      assert.deepEqual(
        await bankDir.getBankItemIdsByType('state_owned', {
          client: rpc403Client,
        }),
        []
      );

      const rel403Client = makeStageInjectedClient('item_relations', {
        data: null,
        error: { code: '42501', status: 403, message: 'permission denied' },
        status: '403',
      });
      const counts = await bankDir.getBankProductCountsBatch(['vietcombank'], {
        client: rel403Client,
      });
      assert.equal(Object.getPrototypeOf(counts), null);
      assert.deepEqual(Object.keys(counts), []);
    });

    assert.equal(warns.filter((w) => w.includes('42501')).length, 3);
  });

  it('rejects non-plain/inaccessible envelopes, own __proto__, write-only accessors, throwing getters, and bare string errors', async () => {
    const revObj = Proxy.revocable({ data: [], error: null, status: 200 }, {});
    revObj.revoke();

    const throwingOwnKeysEnvelope = new Proxy(
      { data: [], error: null, status: 200 },
      {
        ownKeys() {
          throw new Error('ownKeys boom');
        },
      }
    );

    const throwingProtoEnvelope = new Proxy(
      { data: [], error: null, status: 200 },
      {
        get(_target, prop) {
          if (prop === 'then') return undefined;
          throw new Error(`get(${String(prop)}) boom`);
        },
        getPrototypeOf() {
          throw new Error('getPrototypeOf boom');
        },
      }
    );

    const throwingHasOwnEnvelope = new Proxy(
      { data: [], error: null, status: 200 },
      {
        get(_target, prop) {
          if (prop === 'then') return undefined;
          return undefined;
        },
        getOwnPropertyDescriptor() {
          throw new Error('getOwnPropertyDescriptor boom');
        },
      }
    );

    const ownProtoEnvelope = JSON.parse(
      '{"__proto__":{"polluted":true},"data":[],"error":null,"status":200}'
    ) as unknown;

    const ownProtoError = JSON.parse(
      '{"__proto__":{"polluted":true},"code":"PGRST202","message":"missing"}'
    ) as unknown;

    const makeWriteOnlyEnvelope = (key: 'status' | 'error' | 'data') => {
      const env: Record<string, unknown> = { data: [], error: null };
      Object.defineProperty(env, key, {
        enumerable: true,
        configurable: true,
        set() {
          // write-only accessor
        },
      });
      return env;
    };

    const makeWriteOnlyErrorProp = (
      prop: 'status' | 'code' | 'message',
      code: string
    ) => {
      const err: Record<string, unknown> = { code, message: 'missing' };
      Object.defineProperty(err, prop, {
        enumerable: true,
        configurable: true,
        set() {
          // write-only accessor
        },
      });
      return err;
    };

    const makeThrowingErrorProp = (
      prop: 'status' | 'code' | 'message',
      code: string
    ) => {
      const err: Record<string, unknown> = { code, message: 'missing' };
      Object.defineProperty(err, prop, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error(`throwing ${prop}`);
        },
      });
      return err;
    };

    class ThrowingStatusError extends Error {
      code = 'PGRST202';
      get status(): number {
        throw new Error('throwing Error.status');
      }
    }

    class WriteOnlyStatusError extends Error {
      code = '42501';
      set status(_v: number) {
        // write-only accessor
      }
    }

    class NonActionableErrorInstance extends Error {
      code = 'PGRST202';
      status = 429;
    }

    class NonPlainEnvelope {
      data = [];
      error = null;
      status = 200;
    }

    const ownProtoErrorInstance = Object.assign(new Error('missing rpc'), {
      code: 'PGRST202',
    });
    Object.defineProperty(ownProtoErrorInstance, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const hostileEnvelopes: ReadonlyArray<readonly [string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['string', '<html>502</html>'],
      ['array', []],
      ['Date envelope', Object.assign(new Date(), { data: [], error: null })],
      ['Map envelope', Object.assign(new Map(), { data: [], error: null })],
      ['class instance envelope', new NonPlainEnvelope()],
      [
        'custom prototype envelope',
        Object.create({ data: [], error: null, status: 200 }),
      ],
      ['revoked Proxy envelope', revObj.proxy],
      ['throwing ownKeys Proxy envelope', throwingOwnKeysEnvelope],
      ['throwing getPrototypeOf Proxy envelope', throwingProtoEnvelope],
      [
        'throwing getOwnPropertyDescriptor Proxy envelope',
        throwingHasOwnEnvelope,
      ],
      ['own __proto__ envelope', ownProtoEnvelope],
      ['write-only envelope status', makeWriteOnlyEnvelope('status')],
      ['write-only envelope error', makeWriteOnlyEnvelope('error')],
      ['write-only envelope data', makeWriteOnlyEnvelope('data')],
      ['empty envelope {}', {}],
      ['missing data with error null', { error: null, status: 200 }],
      ['data undefined with error null', { data: undefined, error: null }],
      [
        'data null with error null (200)',
        { data: null, error: null, status: 200 },
      ],
      [
        'data null with error null (206)',
        { data: null, error: null, status: 206 },
      ],
      [
        'own __proto__ error payload',
        { data: null, error: ownProtoError, status: 404 },
      ],
      [
        'own __proto__ Error instance',
        { data: null, error: ownProtoErrorInstance, status: 404 },
      ],
      [
        'write-only error.status (PGRST202)',
        {
          data: null,
          error: makeWriteOnlyErrorProp('status', 'PGRST202'),
          status: 404,
        },
      ],
      [
        'write-only error.code',
        {
          data: null,
          error: makeWriteOnlyErrorProp('code', 'PGRST202'),
          status: 404,
        },
      ],
      [
        'write-only error.message',
        {
          data: null,
          error: makeWriteOnlyErrorProp('message', 'PGRST202'),
          status: 404,
        },
      ],
      [
        'throwing error.status getter (PGRST202)',
        {
          data: null,
          error: makeThrowingErrorProp('status', 'PGRST202'),
          status: 404,
        },
      ],
      [
        'throwing error.status getter (42501)',
        {
          data: null,
          error: makeThrowingErrorProp('status', '42501'),
          status: 403,
        },
      ],
      [
        'throwing error.code getter',
        {
          data: null,
          error: makeThrowingErrorProp('code', 'PGRST202'),
          status: 404,
        },
      ],
      [
        'throwing error.message getter',
        {
          data: null,
          error: makeThrowingErrorProp('message', 'PGRST202'),
          status: 404,
        },
      ],
      [
        'bare string missing-schema error',
        {
          data: null,
          error:
            'Could not find the function rate.get_bank_type_facets in the schema cache',
          status: 404,
        },
      ],
      [
        'Error instance without code carrying missing-schema message',
        {
          data: null,
          error: new Error(
            'Could not find the function rate.get_bank_type_facets in the schema cache'
          ),
          status: 404,
        },
      ],
      [
        'control char in error.code (42P01)',
        { data: null, error: { code: '42P01\n', message: 'bad' }, status: 404 },
      ],
      [
        'lone surrogate in error.code (42501)',
        {
          data: null,
          error: { code: '42501\uD800', message: 'bad' },
          status: 403,
        },
      ],
      [
        'non-string error.code with missing-schema message',
        {
          data: null,
          error: {
            code: 404,
            message: 'Could not find the function in the schema cache',
          },
          status: 404,
        },
      ],
      [
        'Error subclass with throwing status getter',
        { data: null, error: new ThrowingStatusError('boom'), status: 404 },
      ],
      [
        'Error subclass with write-only status setter',
        { data: null, error: new WriteOnlyStatusError('denied'), status: 403 },
      ],
      [
        'Error subclass with status=429',
        {
          data: null,
          error: new NonActionableErrorInstance('rate limited'),
          status: 404,
        },
      ],
    ];

    const { warns } = await captureWarnLogs(async () => {
      for (const [label, envelope] of hostileEnvelopes) {
        await assertAllSixCallSitesReject(envelope, label);
      }
    });

    assert.equal(
      warns.filter((w) => w.includes('42501')).length,
      0,
      'hostile envelopes must never emit fail-open 42501 warnings'
    );

    // Rejected query promises wrap cleanly into RateDataUnavailableError
    await withQuietConsole(async () => {
      const throwingPromiseClient: BankDirectoryClient = {
        rpc: () => Promise.reject(new TypeError('fetch failed')),
        from: (table) =>
          makeTracedQuery(
            () => Promise.reject(new TypeError('socket hang up')),
            table
          ),
      };
      await assert.rejects(
        () => bankDir.getBankTypeFacets({ client: throwingPromiseClient }),
        (err: unknown) =>
          err instanceof rateApi.RateDataUnavailableError &&
          err.message.includes('fetch failed')
      );
      await assert.rejects(
        () =>
          bankDir.getBankItemIdsByType('state_owned', {
            client: throwingPromiseClient,
          }),
        rateApi.RateDataUnavailableError
      );
      await assert.rejects(
        () =>
          bankDir.getBankProductCountsBatch(['vietcombank'], {
            client: throwingPromiseClient,
          }),
        (err: unknown) =>
          err instanceof rateApi.RateDataUnavailableError &&
          err.message.includes('socket hang up')
      );
    });
  });

  it('enforces strict dense readable Array payloads across all 6 PostgREST reads without scanning sparse holes', async () => {
    const watch = createHoleWatch();
    const hugeSparse = watch.track(new Array<unknown>(10_000_000));
    const smallSparse = new Array<unknown>(3);
    smallSparse[0] = { id: BANK_UUID_A };

    const holeMiddle = new Array<unknown>(3);
    holeMiddle[0] = { id: BANK_UUID_A };
    holeMiddle[2] = { id: BANK_UUID_B };

    const nonEnumSlotArr: unknown[] = [];
    Object.defineProperty(nonEnumSlotArr, 0, {
      value: { id: BANK_UUID_A },
      enumerable: false,
      configurable: true,
    });
    nonEnumSlotArr.length = 1;

    const throwingSlotArr: unknown[] = [];
    Object.defineProperty(throwingSlotArr, 0, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('array slot boom');
      },
    });
    throwingSlotArr.length = 1;

    const writeOnlySlotArr: unknown[] = [];
    Object.defineProperty(writeOnlySlotArr, 0, {
      enumerable: true,
      configurable: true,
      set() {
        // write-only slot
      },
    });
    writeOnlySlotArr.length = 1;

    const ownProtoArr: unknown[] = [{ id: BANK_UUID_A }];
    Object.defineProperty(ownProtoArr, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const revArr = Proxy.revocable([{ id: BANK_UUID_A }], {});
    revArr.revoke();

    const badArrayPayloads: ReadonlyArray<readonly [string, unknown]> = [
      ['plain object {}', {}],
      ['string payload', '[]'],
      ['number payload', 123],
      ['boolean payload', true],
      ['Date payload', new Date()],
      ['Map payload', new Map()],
      ['small sparse array', smallSparse],
      ['middle hole sparse array', holeMiddle],
      ['huge sparse array (10M)', hugeSparse],
      ['non-enumerable index slot', nonEnumSlotArr],
      ['throwing element getter', throwingSlotArr],
      ['write-only element setter', writeOnlySlotArr],
      ['array with own __proto__', ownProtoArr],
      ['revoked Proxy array', revArr.proxy],
    ];

    await withQuietConsole(async () => {
      for (const [label, data] of badArrayPayloads) {
        await assertAllSixCallSitesReject(
          { data, error: null, status: 200 },
          `bad array payload=${label}`
        );
      }
    });

    watch.assertNoHoleScan();
  });

  it('orders categories/items deterministically, sorts chunked IDs, paginates cleanly, and fails closed on BANK_REL_MAX_PAGES cap', async () => {
    // 1. Verify .order('id', { ascending: true }) on categories/items and sorted chunked IDs
    const traces: QueryTrace[] = [];
    const orderingClient: BankDirectoryClient = {
      rpc: async () => ({ data: [], error: null, status: 200 }),
      from: (table) =>
        makeTracedQuery(async (trace) => {
          traces.push(trace);
          if (table === 'categories') {
            return {
              data: [
                { id: CAT_SAVINGS_ID, slug: 'bank-savings' },
                { id: CAT_BANKS_ID, slug: 'banks' },
                { id: CAT_CARDS_ID, slug: 'credit-cards' },
              ],
              error: null,
              status: 200,
            };
          }
          if (table === 'items' && Array.isArray(trace.ins.slug)) {
            return {
              data: [
                { id: BANK_UUID_B, slug: 'vietcombank' },
                { id: BANK_UUID_A, slug: 'acb' },
              ],
              error: null,
              status: 200,
            };
          }
          if (table === 'item_relations') {
            return {
              data: [
                { target_item_id: BANK_UUID_B, source_item_id: PRODUCT_UUID_B },
                { target_item_id: BANK_UUID_A, source_item_id: PRODUCT_UUID_A },
              ],
              error: null,
              status: 200,
            };
          }
          return {
            data: [
              { id: PRODUCT_UUID_B, category_id: CAT_SAVINGS_ID },
              { id: PRODUCT_UUID_A, category_id: CAT_CARDS_ID },
            ],
            error: null,
            status: 200,
          };
        }, table),
    };

    const orderedCounts = await bankDir.getBankProductCountsBatch(
      ['vietcombank', 'acb'],
      { client: orderingClient }
    );
    assert.equal(orderedCounts['acb'], 1);
    assert.equal(orderedCounts['vietcombank'], 1);

    const catTrace = traces.find((t) => t.table === 'categories');
    const bankItemsTrace = traces.find(
      (t) => t.table === 'items' && Array.isArray(t.ins.slug)
    );
    const relTrace = traces.find((t) => t.table === 'item_relations');
    const sourceItemsTrace = traces.find(
      (t) => t.table === 'items' && Array.isArray(t.ins.id)
    );

    assert.deepEqual(catTrace?.orders, [
      { column: 'id', opts: { ascending: true } },
    ]);
    assert.deepEqual(bankItemsTrace?.orders, [
      { column: 'id', opts: { ascending: true } },
    ]);
    assert.deepEqual(bankItemsTrace?.ins.slug, ['acb', 'vietcombank']);
    assert.deepEqual(relTrace?.orders, [
      { column: 'target_item_id', opts: { ascending: true } },
      { column: 'source_item_id', opts: { ascending: true } },
    ]);
    assert.deepEqual(relTrace?.ins.target_item_id, [BANK_UUID_A, BANK_UUID_B]);
    assert.deepEqual(sourceItemsTrace?.orders, [
      { column: 'id', opts: { ascending: true } },
    ]);
    assert.deepEqual(sourceItemsTrace?.ins.category_id, [
      CAT_CARDS_ID,
      CAT_SAVINGS_ID,
    ]);
    assert.deepEqual(sourceItemsTrace?.ins.id, [
      PRODUCT_UUID_A,
      PRODUCT_UUID_B,
    ]);

    // 2. Boundary success: 19 full pages (1,000 rows each) + 1 empty 20th page (page 19)
    let boundaryPagesRead = 0;
    const boundaryClient: BankDirectoryClient = {
      rpc: async () => ({ data: [], error: null, status: 200 }),
      from: (table) =>
        makeTracedQuery(async (trace) => {
          if (table === 'categories') {
            return {
              data: [
                { id: CAT_BANKS_ID, slug: 'banks' },
                { id: CAT_CARDS_ID, slug: 'credit-cards' },
              ],
              error: null,
              status: 200,
            };
          }
          if (table === 'items' && Array.isArray(trace.ins.slug)) {
            return {
              data: [{ id: BANK_UUID_A, slug: 'vietcombank' }],
              error: null,
              status: 200,
            };
          }
          if (table === 'item_relations') {
            const page = Math.floor((trace.range?.from ?? 0) / 1000);
            boundaryPagesRead += 1;
            if (page < 19) {
              return {
                data: Array.from({ length: 1000 }, () => ({
                  target_item_id: BANK_UUID_A,
                  source_item_id: PRODUCT_UUID_A,
                })),
                error: null,
                status: 206,
              };
            }
            return {
              data: [],
              error: null,
              status: 200,
            };
          }
          return {
            data: [{ id: PRODUCT_UUID_A, category_id: CAT_CARDS_ID }],
            error: null,
            status: 200,
          };
        }, table),
    };
    const boundaryCounts = await bankDir.getBankProductCountsBatch(
      ['vietcombank'],
      { client: boundaryClient }
    );
    assert.equal(boundaryPagesRead, 20);
    assert.equal(boundaryCounts['vietcombank'], 1);

    // 3. Pagination cap exhaustion: 20 full pages (1,000 rows each) MUST fail closed
    await withQuietConsole(async () => {
      let capPagesRead = 0;
      const capExhaustedClient: BankDirectoryClient = {
        rpc: async () => ({ data: [], error: null, status: 200 }),
        from: (table) =>
          makeTracedQuery(async (trace) => {
            if (table === 'categories') {
              return {
                data: [
                  { id: CAT_BANKS_ID, slug: 'banks' },
                  { id: CAT_CARDS_ID, slug: 'credit-cards' },
                ],
                error: null,
                status: 200,
              };
            }
            if (table === 'items' && Array.isArray(trace.ins.slug)) {
              return {
                data: [{ id: BANK_UUID_A, slug: 'vietcombank' }],
                error: null,
                status: 200,
              };
            }
            if (table === 'item_relations') {
              capPagesRead += 1;
              const page = Math.floor((trace.range?.from ?? 0) / 1000);
              return {
                data: Array.from({ length: 1000 }, (_, idx) => ({
                  target_item_id: BANK_UUID_A,
                  source_item_id: makeUuidForIndex(
                    '88888888',
                    page * 1000 + idx
                  ),
                })),
                error: null,
                status: 206,
              };
            }
            throw new Error(
              'items source verification must not run after pagination cap failure'
            );
          }, table),
      };

      await assert.rejects(
        () =>
          bankDir.getBankProductCountsBatch(['vietcombank'], {
            client: capExhaustedClient,
          }),
        (err: unknown) =>
          err instanceof rateApi.RateDataUnavailableError &&
          err.message.includes('20 pages')
      );
      assert.equal(capPagesRead, 20);
    });
  });

  it('never poisons 30m Next.js Data Cache on 1xx/205/3xx/429, contradictory 2xx+error, bad shapes, or pagination cap exhaustion', async () => {
    await withQuietConsole(async () => {
      await withStubIncrementalCache(async (trace) => {
        const writeOnlyStatusEnv: Record<string, unknown> = {
          data: [],
          error: null,
        };
        Object.defineProperty(writeOnlyStatusEnv, 'status', {
          enumerable: true,
          configurable: true,
          set() {
            // write-only
          },
        });
        const sparseArr = new Array<unknown>(2);
        sparseArr[1] = { bank_type: 'state_owned', count: 4 };

        const poisonEnvelopes: unknown[] = [
          { data: [], error: null, status: 100 },
          { data: [], error: null, status: 205 },
          { data: [], error: null, status: 302 },
          { data: [], error: null, status: 429 },
          { data: [], error: null, status: ' 200 ' },
          {
            data: null,
            error: { code: 'PGRST202', message: 'missing' },
            status: 200,
          },
          {
            data: null,
            error: { code: 'PGRST202', message: 'missing' },
            status: 403,
          },
          {
            data: null,
            error: { code: '42501', message: 'denied' },
            status: 401,
          },
          {
            data: null,
            error: { code: '42501', message: 'denied' },
            status: 408,
          },
          {
            data: null,
            error: { code: '42501', message: 'denied' },
            status: 429,
          },
          { data: 'not-an-array', error: null, status: 200 },
          { data: sparseArr, error: null, status: 200 },
          writeOnlyStatusEnv,
          JSON.parse(
            '{"__proto__":{"polluted":true},"data":[],"error":null,"status":200}'
          ) as unknown,
        ];

        for (const badEnv of poisonEnvelopes) {
          rateApi.setRateClientForTests(
            makeUniformClient(badEnv) as unknown as RateSchemaClient
          );
          await assert.rejects(
            () => bankDir.getCachedBankTypeFacets(),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () => bankDir.getCachedBankProductCountsBatch(['vietcombank']),
            rateApi.RateDataUnavailableError
          );
        }

        // Pagination cap exhaustion via cached wrapper also never caches
        rateApi.setRateClientForTests({
          rpc: async () => ({ data: [], error: null, status: 200 }),
          from: (table: string) =>
            makeTracedQuery(async (qTrace) => {
              if (table === 'categories') {
                return {
                  data: [
                    { id: CAT_BANKS_ID, slug: 'banks' },
                    { id: CAT_CARDS_ID, slug: 'credit-cards' },
                  ],
                  error: null,
                  status: 200,
                };
              }
              if (table === 'items' && Array.isArray(qTrace.ins.slug)) {
                return {
                  data: [{ id: BANK_UUID_A, slug: 'vietcombank' }],
                  error: null,
                  status: 200,
                };
              }
              return {
                data: Array.from({ length: 1000 }, () => ({
                  target_item_id: BANK_UUID_A,
                  source_item_id: PRODUCT_UUID_A,
                })),
                error: null,
                status: 206,
              };
            }, table),
        } as unknown as RateSchemaClient);

        await assert.rejects(
          () => bankDir.getCachedBankProductCountsBatch(['vietcombank']),
          rateApi.RateDataUnavailableError
        );
        assert.equal(trace.sets.length, 0);

        // Genuine 206 dense payload populates the Data Cache cleanly
        rateApi.setRateClientForTests(
          makeUniformClient({
            data: [{ bank_type: 'state_owned', count: 4 }],
            error: null,
            status: 206,
          }) as unknown as RateSchemaClient
        );
        assert.deepEqual(await bankDir.getCachedBankTypeFacets(), [
          { bank_type: 'state_owned', bank_count: 4 },
        ]);
        assert.equal(trace.sets.length, 1);
      });
    });
  });
});
