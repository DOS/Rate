import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RateSchemaClient } from '@/lib/rate-api';
import type {
  ServiceProviderDirectoryClient,
  ServiceProviderDirectoryQuery,
} from '@/lib/service-provider-directory';
import { withQuietConsole } from './quiet-console';
import { createHoleWatch } from './sparse-guard';

Object.assign(globalThis, { AsyncLocalStorage });

type ProviderDirectoryModule =
  typeof import('@/lib/service-provider-directory');
type RateApiModule = typeof import('@/lib/rate-api');

let providerDir!: ProviderDirectoryModule;
let rateApi!: RateApiModule;

before(async () => {
  providerDir = await import('@/lib/service-provider-directory');
  rateApi = await import('@/lib/rate-api');
});

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
});

const CAT_HOSTING_ID = '11111111-1111-4111-8111-111111115412';
const CAT_VPS_ID = '22222222-2222-4222-8222-222222225412';
const ORG_ID_A = '33333333-3333-4333-8333-000000000001';
const ORG_ID_B = '33333333-3333-4333-8333-000000000002';
const PLAN_ID_A = '44444444-4444-4444-8444-000000000001';
const PLAN_ID_B = '44444444-4444-4444-8444-000000000002';
const HOSTING_ITEM_ID = '55555555-5555-4555-8555-111111115412';

function makeUuidForIndex(prefix: string, index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `${prefix}-${prefix.slice(0, 4)}-4${prefix.slice(0, 3)}-8${prefix.slice(0, 3)}-${hex}`;
}

interface QueryTrace {
  table: string;
  orders: Array<{ column: string; opts?: { ascending?: boolean } }>;
  eqs: Record<string, unknown>;
  ins: Record<string, readonly unknown[]>;
  range: { from: number; to: number } | null;
}

function makeQuery(
  exec: (trace: QueryTrace) => Promise<unknown>,
  table: string
): ServiceProviderDirectoryQuery {
  const trace: QueryTrace = {
    table,
    orders: [],
    eqs: Object.create(null) as Record<string, unknown>,
    ins: Object.create(null) as Record<string, readonly unknown[]>,
    range: null,
  };
  const query: ServiceProviderDirectoryQuery = {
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
      exec(trace).then(
        onFulfilled,
        onRejected
      )) as ServiceProviderDirectoryQuery['then'],
  };
  return query;
}

function makeUniformClient(envelope: unknown): ServiceProviderDirectoryClient {
  return {
    rpc: async () =>
      envelope as {
        data: unknown;
        error: { message: string; code?: string; status?: number } | null;
        status?: number | null;
      },
    from: (table) => makeQuery(async () => envelope, table),
  };
}

function makeRoutedClient(handlers: {
  rpc?: (fn: string, args?: Record<string, unknown>) => Promise<unknown>;
  from?: (trace: QueryTrace) => Promise<unknown>;
}): ServiceProviderDirectoryClient {
  return {
    rpc: async (fn, args) =>
      (handlers.rpc
        ? handlers.rpc(fn, args)
        : Promise.resolve({
            data: null,
            error: null,
            status: 500,
          })) as Promise<{
        data: unknown;
        error: { message: string; code?: string; status?: number } | null;
        status?: number | null;
      }>,
    from: (table) =>
      makeQuery(
        async (trace) =>
          handlers.from
            ? handlers.from(trace)
            : { data: null, error: null, status: 500 },
        table
      ),
  };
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

function makeStageFailingBatchClient(
  stage: 'categories' | 'items-orgs' | 'item_relations' | 'items-sources',
  stageEnvelope: unknown
): ServiceProviderDirectoryClient {
  return makeRoutedClient({
    from: async (trace) => {
      if (trace.table === 'categories') {
        if (stage === 'categories') return stageEnvelope;
        return {
          data: [
            { id: CAT_HOSTING_ID, slug: 'hosting-providers' },
            { id: CAT_VPS_ID, slug: 'vps-hosting' },
          ],
          error: null,
          status: 200,
        };
      }
      if (trace.table === 'items' && trace.eqs.category_id === CAT_HOSTING_ID) {
        if (stage === 'items-orgs') return stageEnvelope;
        return {
          data: [{ id: ORG_ID_A, slug: 'vinahost' }],
          error: null,
          status: 200,
        };
      }
      if (trace.table === 'item_relations') {
        if (stage === 'item_relations') return stageEnvelope;
        return {
          data: [{ target_item_id: ORG_ID_A, source_item_id: PLAN_ID_A }],
          error: null,
          status: 206,
        };
      }
      if (trace.table === 'items' && trace.eqs.category_id === CAT_VPS_ID) {
        if (stage === 'items-sources') return stageEnvelope;
        return {
          data: [{ id: PLAN_ID_A, category_id: CAT_VPS_ID }],
          error: null,
          status: 200,
        };
      }
      return { data: [], error: null, status: 200 };
    },
  });
}

async function assertAllFiveReadersReject(
  client: ServiceProviderDirectoryClient,
  label: string
): Promise<void> {
  await assert.rejects(
    () => providerDir.getHostingProviderTypeFacets({ client }),
    rateApi.RateDataUnavailableError,
    `getHostingProviderTypeFacets must fail closed on ${label}`
  );
  await assert.rejects(
    () => providerDir.getTelecomProviderTypeFacets({ client }),
    rateApi.RateDataUnavailableError,
    `getTelecomProviderTypeFacets must fail closed on ${label}`
  );
  await assert.rejects(
    () =>
      providerDir.getHostingProviderItemIdsByType('vn_hosting_vps', { client }),
    rateApi.RateDataUnavailableError,
    `getHostingProviderItemIdsByType must fail closed on ${label}`
  );
  await assert.rejects(
    () => providerDir.getTelecomProviderItemIdsByType('fixed_isp', { client }),
    rateApi.RateDataUnavailableError,
    `getTelecomProviderItemIdsByType must fail closed on ${label}`
  );
  await assert.rejects(
    () =>
      providerDir.getProviderServiceCountsBatch(
        'hosting-providers',
        ['vinahost'],
        { client }
      ),
    rateApi.RateDataUnavailableError,
    `getProviderServiceCountsBatch must fail closed on ${label}`
  );
}

describe('service-provider-directory envelope, classifier, array shape, and paging hardening (DOS/Rate#5412)', () => {
  it('stays client-safe with zero node:* imports, zero em/en-dashes, and zero unbounded spreads', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(
      path.resolve(dir, '../service-provider-directory.ts'),
      'utf8'
    );
    assert.doesNotMatch(src, /['"]node:/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&mdash;|&ndash;/);
    assert.doesNotMatch(src, /Math\.(?:min|max)\s*\(\s*\.\.\./);
    assert.doesNotMatch(src, /\.push\s*\(\s*\.\.\./);
  });

  it('accepts only HTTP 200, 206, or omitted status on valid success envelopes across all 5 readers', async () => {
    for (const status of [200, '200', 206, '206', undefined] as const) {
      const client = makeRoutedClient({
        rpc: async (fn) => {
          if (fn === 'get_hosting_provider_type_facets') {
            return {
              data: [{ provider_type: 'vn_hosting_vps', item_count: 5 }],
              error: null,
              ...(status !== undefined ? { status } : {}),
            };
          }
          if (fn === 'get_telecom_provider_type_facets') {
            return {
              data: [{ provider_type: 'fixed_isp', item_count: 3 }],
              error: null,
              ...(status !== undefined ? { status } : {}),
            };
          }
          return {
            data: [{ item_id: HOSTING_ITEM_ID }],
            error: null,
            ...(status !== undefined ? { status } : {}),
          };
        },
        from: async (trace) => {
          if (trace.table === 'categories') {
            return {
              data: [
                { id: CAT_HOSTING_ID, slug: 'hosting-providers' },
                { id: CAT_VPS_ID, slug: 'vps-hosting' },
              ],
              error: null,
              ...(status !== undefined ? { status } : {}),
            };
          }
          if (
            trace.table === 'items' &&
            trace.eqs.category_id === CAT_HOSTING_ID
          ) {
            return {
              data: [{ id: ORG_ID_A, slug: 'vinahost' }],
              error: null,
              ...(status !== undefined ? { status } : {}),
            };
          }
          if (trace.table === 'item_relations') {
            return {
              data: [{ target_item_id: ORG_ID_A, source_item_id: PLAN_ID_A }],
              error: null,
              ...(status !== undefined ? { status } : {}),
            };
          }
          return {
            data: [{ id: PLAN_ID_A, category_id: CAT_VPS_ID }],
            error: null,
            ...(status !== undefined ? { status } : {}),
          };
        },
      });

      assert.deepEqual(
        await providerDir.getHostingProviderTypeFacets({ client }),
        [{ hosting_provider_type: 'vn_hosting_vps', provider_count: 5 }]
      );
      assert.deepEqual(
        await providerDir.getTelecomProviderTypeFacets({ client }),
        [{ telecom_provider_type: 'fixed_isp', provider_count: 3 }]
      );
      assert.deepEqual(
        await providerDir.getHostingProviderItemIdsByType('vn_hosting_vps', {
          client,
        }),
        [HOSTING_ITEM_ID]
      );
      assert.deepEqual(
        await providerDir.getTelecomProviderItemIdsByType('fixed_isp', {
          client,
        }),
        [HOSTING_ITEM_ID]
      );
      const counts = await providerDir.getProviderServiceCountsBatch(
        'hosting-providers',
        ['vinahost'],
        { client }
      );
      assert.equal(counts.vinahost, 1);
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
        const client = makeUniformClient({ data: [], error: null, status });
        await assertAllFiveReadersReject(client, `success status=${label}`);
      }

      // Mid-pipeline status anomalies in getProviderServiceCountsBatch
      for (const stage of [
        'categories',
        'items-orgs',
        'item_relations',
        'items-sources',
      ] as const) {
        for (const badStatus of [102, 204, 205, 304, 429, 503, ' 200 ']) {
          const client = makeStageFailingBatchClient(stage, {
            data: [],
            error: null,
            status: badStatus,
          });
          await assert.rejects(
            () =>
              providerDir.getProviderServiceCountsBatch(
                'hosting-providers',
                ['vinahost'],
                { client }
              ),
            rateApi.RateDataUnavailableError,
            `stage ${stage} must reject status=${String(badStatus)}`
          );
        }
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
      for (const code of ['42P01', '42883', 'PGRST202', 'PGRST205', '42501']) {
        for (const [label, status] of nonActionableErrorStatuses) {
          await assertAllFiveReadersReject(
            makeUniformClient({
              data: null,
              error: { code, message: `${code} under status ${label}` },
              status,
            }),
            `envelope error status=${label} code=${code}`
          );

          for (const envStatus of [undefined, 403, 404] as const) {
            await assertAllFiveReadersReject(
              makeUniformClient({
                data: null,
                error: {
                  code,
                  status,
                  message: `${code} with error.status=${label}`,
                },
                ...(envStatus !== undefined ? { status: envStatus } : {}),
              }),
              `env=${String(envStatus)} error.status=${label} code=${code}`
            );
          }
        }
      }
    });

    assert.equal(
      warns.filter((w) => w.includes('42501')).length,
      0,
      'non-actionable/outage statuses must never emit fail-open 42501 warnings'
    );
  });

  it('isolates 403 so missing-schema errors fail closed on 403 while 42501 fails open only on optional RPCs and item_relations', async () => {
    const { warns } = await captureWarnLogs(async () => {
      // 403 with missing-schema codes or code-less missing-schema messages must ALWAYS fail closed
      for (const error of [
        { code: '42P01', message: 'relation does not exist' },
        { code: '42883', message: 'function does not exist' },
        { code: 'PGRST202', message: 'Could not find the function' },
        { code: 'PGRST205', message: 'Could not find the table' },
        { message: 'Could not find the function in schema cache' },
      ]) {
        await assertAllFiveReadersReject(
          makeUniformClient({ data: null, error, status: 403 }),
          `403 with ${JSON.stringify(error)}`
        );
        await assertAllFiveReadersReject(
          makeUniformClient({
            data: null,
            error: { ...error, status: 403 },
            status: 404,
          }),
          `404 envelope with error.status=403 ${JSON.stringify(error)}`
        );
      }

      // 42501 with non-403 statuses (400, 404, 401, 408, 429) must fail closed even on optional RPCs & item_relations
      for (const wrongStatus of [400, 404, 401, 408, 429] as const) {
        await assertAllFiveReadersReject(
          makeUniformClient({
            data: null,
            error: { code: '42501', message: 'permission denied' },
            status: wrongStatus,
          }),
          `42501 with wrong status=${wrongStatus}`
        );
        await assertAllFiveReadersReject(
          makeUniformClient({
            data: null,
            error: {
              code: '42501',
              status: wrongStatus,
              message: 'permission denied',
            },
            status: 403,
          }),
          `42501 with env=403 and error.status=${wrongStatus}`
        );
      }

      // 42501 on core tables (categories, items-orgs, items-sources) fails closed even on HTTP 403
      for (const coreStage of [
        'categories',
        'items-orgs',
        'items-sources',
      ] as const) {
        const client = makeStageFailingBatchClient(coreStage, {
          data: null,
          error: { code: '42501', status: 403, message: 'permission denied' },
          status: 403,
        });
        await assert.rejects(
          () =>
            providerDir.getProviderServiceCountsBatch(
              'hosting-providers',
              ['vinahost'],
              { client }
            ),
          rateApi.RateDataUnavailableError,
          `core stage ${coreStage} must fail closed on 42501`
        );
      }
    });

    assert.equal(
      warns.filter((w) => w.includes('42501')).length,
      0,
      'rejected 403/42501 cases must not emit fail-open warnings'
    );

    // Genuine 42501 on HTTP 403 (or omitted) degrades cleanly with warning on optional RPCs and item_relations
    const valid42501RpcClient = makeUniformClient({
      data: null,
      error: { code: ' 42501 ', status: '403', message: 'permission denied' },
      status: 403,
    });
    const valid42501RelClient = makeStageFailingBatchClient('item_relations', {
      data: null,
      error: { code: '42501', status: 403, message: 'permission denied' },
      status: 403,
    });
    const { warns: allowedWarns } = await captureWarnLogs(async () => {
      assert.deepEqual(
        await providerDir.getHostingProviderTypeFacets({
          client: valid42501RpcClient,
        }),
        []
      );
      assert.deepEqual(
        await providerDir.getTelecomProviderTypeFacets({
          client: valid42501RpcClient,
        }),
        []
      );
      assert.deepEqual(
        await providerDir.getHostingProviderItemIdsByType('vn_hosting_vps', {
          client: valid42501RpcClient,
        }),
        []
      );
      assert.deepEqual(
        await providerDir.getTelecomProviderItemIdsByType('fixed_isp', {
          client: valid42501RpcClient,
        }),
        []
      );
      const counts = await providerDir.getProviderServiceCountsBatch(
        'hosting-providers',
        ['vinahost'],
        { client: valid42501RelClient }
      );
      assert.equal(Object.getPrototypeOf(counts), null);
      assert.deepEqual(Object.keys(counts), []);
    });
    assert.equal(allowedWarns.filter((w) => w.includes('42501')).length, 5);
  });

  it('rejects non-plain envelopes, own __proto__, write-only accessors, throwing getters, bare strings, and unsafe Error instances', async () => {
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

    const makeWriteOnlyEnvelope = (key: 'status' | 'data' | 'error') => {
      const env: Record<string, unknown> = {
        data: [],
        error: null,
        status: 200,
      };
      Object.defineProperty(env, key, {
        enumerable: true,
        configurable: true,
        set() {
          // write-only accessor
        },
      });
      return env;
    };

    const makeWriteOnlyError = (
      key: 'status' | 'code' | 'message',
      code: string
    ) => {
      const err: Record<string, unknown> = { code, message: 'missing' };
      Object.defineProperty(err, key, {
        enumerable: true,
        configurable: true,
        set() {
          // write-only accessor
        },
      });
      return err;
    };

    const makeThrowingError = (
      key: 'status' | 'code' | 'message',
      code: string
    ) => {
      const err: Record<string, unknown> = { code, message: 'missing' };
      Object.defineProperty(err, key, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error(`throwing ${key}`);
        },
      });
      return err;
    };

    const ownProtoEnvelope = JSON.parse(
      '{"__proto__":{"polluted":true},"data":[],"error":null,"status":200}'
    ) as unknown;
    const ownProtoError = JSON.parse(
      '{"__proto__":{"polluted":true},"code":"PGRST202","message":"missing"}'
    ) as unknown;

    const ownProtoErrorInstance = Object.assign(new Error('missing rpc'), {
      code: 'PGRST202',
    });
    Object.defineProperty(ownProtoErrorInstance, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    class ThrowingStatusError extends Error {
      code = 'PGRST202';
      get status(): number {
        throw new Error('throwing Error.status');
      }
    }

    class WriteOnlyStatusError extends Error {
      code = 'PGRST202';
      set status(_v: number) {
        // write-only accessor on Error subclass
      }
    }

    class NonPlainEnvelope {
      data = [];
      error = null;
      status = 200;
    }

    const hostileEnvelopes: ReadonlyArray<readonly [string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['string HTML', '<html>502</html>'],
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
      ['write-only envelope.status', makeWriteOnlyEnvelope('status')],
      ['write-only envelope.data', makeWriteOnlyEnvelope('data')],
      ['write-only envelope.error', makeWriteOnlyEnvelope('error')],
      ['empty envelope {}', {}],
      ['missing data with error null', { error: null, status: 200 }],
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
        'write-only error.status (PGRST202)',
        {
          data: null,
          error: makeWriteOnlyError('status', 'PGRST202'),
          status: 404,
        },
      ],
      [
        'write-only error.code (PGRST202)',
        {
          data: null,
          error: makeWriteOnlyError('code', 'PGRST202'),
          status: 404,
        },
      ],
      [
        'write-only error.message (PGRST202)',
        {
          data: null,
          error: makeWriteOnlyError('message', 'PGRST202'),
          status: 404,
        },
      ],
      [
        'throwing error.status (PGRST202)',
        {
          data: null,
          error: makeThrowingError('status', 'PGRST202'),
          status: 404,
        },
      ],
      [
        'throwing error.status (42501)',
        {
          data: null,
          error: makeThrowingError('status', '42501'),
          status: 403,
        },
      ],
      [
        'throwing error.code',
        {
          data: null,
          error: makeThrowingError('code', 'PGRST202'),
          status: 404,
        },
      ],
      [
        'throwing error.message',
        {
          data: null,
          error: makeThrowingError('message', 'PGRST202'),
          status: 404,
        },
      ],
      [
        'control char in error.code',
        { data: null, error: { code: '42P01\n', message: 'bad' }, status: 404 },
      ],
      [
        'lone surrogate in error.code',
        {
          data: null,
          error: { code: '42501\uD800', message: 'bad' },
          status: 403,
        },
      ],
      [
        'bare string error with missing-function text',
        {
          data: null,
          error:
            'Could not find the function rate.get_hosting_provider_type_facets',
          status: 404,
        },
      ],
      [
        'bare string error with relation-does-not-exist text',
        {
          data: null,
          error: 'relation "rate.item_relations" does not exist',
          status: 404,
        },
      ],
      [
        'code-less Error instance with missing-function message',
        {
          data: null,
          error: new Error(
            'Could not find the function rate.get_hosting_provider_type_facets'
          ),
          status: 404,
        },
      ],
      [
        'Error instance with PGRST202 and own __proto__',
        { data: null, error: ownProtoErrorInstance, status: 404 },
      ],
      [
        'Error instance with PGRST202 and status 429',
        {
          data: null,
          error: Object.assign(new Error('rate limited'), {
            code: 'PGRST202',
            status: 429,
          }),
          status: 404,
        },
      ],
      [
        'Error instance with PGRST202 and status 403',
        {
          data: null,
          error: Object.assign(new Error('forbidden'), {
            code: 'PGRST202',
            status: 403,
          }),
          status: 404,
        },
      ],
      [
        'Error instance with throwing status getter',
        { data: null, error: new ThrowingStatusError('boom'), status: 404 },
      ],
      [
        'Error instance with write-only status accessor',
        { data: null, error: new WriteOnlyStatusError('boom'), status: 404 },
      ],
    ];

    const { warns } = await captureWarnLogs(async () => {
      for (const [label, envelope] of hostileEnvelopes) {
        await assertAllFiveReadersReject(makeUniformClient(envelope), label);
      }

      // Rejected promises and synchronous throws from client.rpc / client.from
      // fail closed cleanly with RateDataUnavailableError
      const rejectingClient: ServiceProviderDirectoryClient = {
        rpc: async () => {
          throw new TypeError('fetch failed');
        },
        from: () =>
          makeQuery(async () => {
            throw new TypeError('socket hang up');
          }, 'categories'),
      };
      await assertAllFiveReadersReject(rejectingClient, 'rejected promise');

      const syncThrowingClient: ServiceProviderDirectoryClient = {
        rpc: () => {
          throw new Error('sync rpc failure');
        },
        from: () => {
          throw new Error('sync from failure');
        },
      };
      await assertAllFiveReadersReject(syncThrowingClient, 'sync client throw');
    });

    assert.equal(
      warns.filter((w) => w.includes('42501')).length,
      0,
      'hostile envelopes must never emit fail-open 42501 warnings'
    );

    // Option (B): safe Error instance with valid own missing-schema code and valid/omitted status degrades cleanly
    for (const okStatus of [undefined, 404, 400, '404'] as const) {
      const safeErrInstance = Object.assign(new Error('missing rpc'), {
        code: 'PGRST202',
      });
      const safeErrClient = makeUniformClient({
        data: null,
        error: safeErrInstance,
        ...(okStatus !== undefined ? { status: okStatus } : {}),
      });
      assert.deepEqual(
        await providerDir.getHostingProviderTypeFacets({
          client: safeErrClient,
        }),
        []
      );
      assert.deepEqual(
        await providerDir.getProviderServiceCountsBatch(
          'hosting-providers',
          ['vinahost'],
          { client: safeErrClient }
        ),
        Object.create(null)
      );
    }

    // Write-only accessors remain rejected even under Object.prototype.get/set pollution
    // (build test clients before polluting Object.prototype so tsx/esbuild __name
    // helper does not trip on inherited Object.prototype.get/set descriptors)
    const writeOnlyStatusClient = makeUniformClient(
      makeWriteOnlyEnvelope('status')
    );
    const healthyDataDescClient = makeUniformClient({
      data: [{ provider_type: 'vn_hosting_vps', item_count: 2 }],
      error: null,
      status: 200,
    });
    const objProto = Object.prototype as Record<string, unknown>;
    const prevGet = Object.getOwnPropertyDescriptor(objProto, 'get');
    const prevSet = Object.getOwnPropertyDescriptor(objProto, 'set');
    try {
      const getDesc = Object.create(null) as PropertyDescriptor;
      getDesc.value = () => {
        throw new Error('Object.prototype.get trap');
      };
      getDesc.writable = true;
      getDesc.configurable = true;
      Object.defineProperty(objProto, 'get', getDesc);

      const setDesc = Object.create(null) as PropertyDescriptor;
      setDesc.value = () => {
        throw new Error('Object.prototype.set trap');
      };
      setDesc.writable = true;
      setDesc.configurable = true;
      Object.defineProperty(objProto, 'set', setDesc);

      await withQuietConsole(async () => {
        await assert.rejects(
          () =>
            providerDir.getHostingProviderTypeFacets({
              client: writeOnlyStatusClient,
            }),
          rateApi.RateDataUnavailableError
        );
      });

      // Normal data descriptor envelope still succeeds under polluted Object.prototype.get/set
      assert.deepEqual(
        await providerDir.getHostingProviderTypeFacets({
          client: healthyDataDescClient,
        }),
        [{ hosting_provider_type: 'vn_hosting_vps', provider_count: 2 }]
      );
    } finally {
      if (prevGet) Object.defineProperty(objProto, 'get', prevGet);
      else delete objProto.get;
      if (prevSet) Object.defineProperty(objProto, 'set', prevSet);
      else delete objProto.set;
    }
  });

  it('enforces strict dense readable Array validation across all PostgREST reads without scanning huge sparse arrays', async () => {
    const watch = createHoleWatch();
    const hugeSparse = watch.track(new Array<unknown>(10_000_000));
    hugeSparse[9_999_999] = { provider_type: 'vn_hosting_vps', item_count: 5 };

    const smallSparse = new Array<unknown>(3);
    smallSparse[0] = { provider_type: 'vn_hosting_vps', item_count: 5 };

    const middleHole = new Array<unknown>(3);
    middleHole[0] = { id: CAT_HOSTING_ID, slug: 'hosting-providers' };
    middleHole[2] = { id: CAT_VPS_ID, slug: 'vps-hosting' };

    const nonEnumSlotArr: unknown[] = [];
    Object.defineProperty(nonEnumSlotArr, 0, {
      value: { provider_type: 'vn_hosting_vps', item_count: 5 },
      enumerable: false,
      configurable: true,
    });
    nonEnumSlotArr.length = 1;

    const writeOnlySlotArr: unknown[] = [];
    Object.defineProperty(writeOnlySlotArr, 0, {
      enumerable: true,
      configurable: true,
      set() {
        // write-only array slot
      },
    });
    writeOnlySlotArr.length = 1;

    const throwingSlotArr: unknown[] = [];
    Object.defineProperty(throwingSlotArr, 0, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('slot getter boom');
      },
    });
    throwingSlotArr.length = 1;

    const ownProtoArr: unknown[] = [];
    Object.defineProperty(ownProtoArr, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const throwingLengthArr = new Proxy([], {
      get(target, prop, receiver) {
        if (prop === 'length') throw new Error('length boom');
        return Reflect.get(target, prop, receiver);
      },
    });

    const throwingOwnKeysArr = new Proxy([], {
      ownKeys() {
        throw new Error('ownKeys array boom');
      },
    });

    const badArrayPayloads: ReadonlyArray<readonly [string, unknown]> = [
      ['plain object {}', {}],
      ['gateway JSON error object', { message: 'maintenance' }],
      ['array-like object { length: 0 }', { length: 0 }],
      ['string "[]"', '[]'],
      ['number 0', 0],
      ['boolean true', true],
      ['Date', new Date()],
      ['Set', new Set()],
      ['Map', new Map()],
      ['small sparse array', smallSparse],
      ['middle-hole sparse array', middleHole],
      ['huge sparse array', hugeSparse],
      ['non-enumerable index slot array', nonEnumSlotArr],
      ['write-only index slot array', writeOnlySlotArr],
      ['throwing element getter array', throwingSlotArr],
      ['array with own __proto__', ownProtoArr],
      ['revoked Proxy array', revArr.proxy],
      ['throwing length Proxy array', throwingLengthArr],
      ['throwing ownKeys Proxy array', throwingOwnKeysArr],
    ];

    await withQuietConsole(async () => {
      for (const [label, badData] of badArrayPayloads) {
        await assertAllFiveReadersReject(
          makeUniformClient({ data: badData, error: null, status: 200 }),
          `array payload=${label}`
        );
      }

      // Mid-pipeline bad array payloads in getProviderServiceCountsBatch
      for (const stage of [
        'items-orgs',
        'item_relations',
        'items-sources',
      ] as const) {
        for (const badData of [
          {},
          'not-an-array',
          smallSparse,
          writeOnlySlotArr,
          throwingSlotArr,
          ownProtoArr,
        ]) {
          const client = makeStageFailingBatchClient(stage, {
            data: badData,
            error: null,
            status: 200,
          });
          await assert.rejects(
            () =>
              providerDir.getProviderServiceCountsBatch(
                'hosting-providers',
                ['vinahost'],
                { client }
              ),
            rateApi.RateDataUnavailableError,
            `stage ${stage} must reject malformed array payload`
          );
        }
      }
    });

    watch.assertNoHoleScan();
  });

  it('orders all getProviderServiceCountsBatch queries deterministically, sorts chunked IDs, and fails closed at PROVIDER_REL_MAX_PAGES', async () => {
    const capturedOrders: Record<
      string,
      Array<Array<{ column: string; opts?: { ascending?: boolean } }>>
    > = {
      categories: [],
      'items-orgs': [],
      item_relations: [],
      'items-sources': [],
    };
    const capturedIns: Record<string, Array<readonly unknown[]>> = {
      'items-orgs': [],
      item_relations: [],
      'items-sources': [],
    };

    // 1. Deterministic ordering + deterministic chunked ID/slug sorting
    const orderClient = makeRoutedClient({
      from: async (trace) => {
        if (trace.table === 'categories') {
          capturedOrders.categories!.push(trace.orders);
          return {
            data: [
              { id: CAT_HOSTING_ID, slug: 'hosting-providers' },
              { id: CAT_VPS_ID, slug: 'vps-hosting' },
            ],
            error: null,
            status: 200,
          };
        }
        if (
          trace.table === 'items' &&
          trace.eqs.category_id === CAT_HOSTING_ID
        ) {
          capturedOrders['items-orgs']!.push(trace.orders);
          capturedIns['items-orgs']!.push(trace.ins.slug ?? []);
          // Return rows intentionally in reverse ID order to prove providerItemIds.sort()
          return {
            data: [
              { id: ORG_ID_B, slug: 'z-host' },
              { id: ORG_ID_A, slug: 'a-host' },
            ],
            error: null,
            status: 200,
          };
        }
        if (trace.table === 'item_relations') {
          capturedOrders.item_relations!.push(trace.orders);
          capturedIns.item_relations!.push(trace.ins.target_item_id ?? []);
          // Return source IDs intentionally in reverse order to prove candidateSources.sort()
          return {
            data: [
              { target_item_id: ORG_ID_B, source_item_id: PLAN_ID_B },
              { target_item_id: ORG_ID_A, source_item_id: PLAN_ID_A },
            ],
            error: null,
            status: 206,
          };
        }
        capturedOrders['items-sources']!.push(trace.orders);
        capturedIns['items-sources']!.push(trace.ins.id ?? []);
        return {
          data: [
            { id: PLAN_ID_A, category_id: CAT_VPS_ID },
            { id: PLAN_ID_B, category_id: CAT_VPS_ID },
          ],
          error: null,
          status: 200,
        };
      },
    });

    const sortedCounts = await providerDir.getProviderServiceCountsBatch(
      'hosting-providers',
      ['z-host', 'a-host'],
      { client: orderClient }
    );
    assert.equal(sortedCounts['a-host'], 1);
    assert.equal(sortedCounts['z-host'], 1);

    assert.deepEqual(capturedOrders.categories, [
      [{ column: 'id', opts: { ascending: true } }],
    ]);
    assert.deepEqual(capturedOrders['items-orgs'], [
      [{ column: 'id', opts: { ascending: true } }],
    ]);
    assert.deepEqual(capturedOrders.item_relations, [
      [
        { column: 'target_item_id', opts: { ascending: true } },
        { column: 'source_item_id', opts: { ascending: true } },
        { column: 'id', opts: { ascending: true } },
      ],
    ]);
    assert.deepEqual(capturedOrders['items-sources'], [
      [{ column: 'id', opts: { ascending: true } }],
    ]);

    assert.deepEqual(capturedIns['items-orgs'], [['a-host', 'z-host']]);
    assert.deepEqual(capturedIns.item_relations, [[ORG_ID_A, ORG_ID_B]]);
    assert.deepEqual(capturedIns['items-sources'], [[PLAN_ID_A, PLAN_ID_B]]);

    // Helper for multi-page item_relations queries
    const makePagedClient = (
      pagesToReturn: number,
      lastPageSize: number,
      onPage?: (pageIndex: number) => unknown
    ) => {
      let pageCalls = 0;
      const client = makeRoutedClient({
        from: async (trace) => {
          if (trace.table === 'categories') {
            return {
              data: [
                { id: CAT_HOSTING_ID, slug: 'hosting-providers' },
                { id: CAT_VPS_ID, slug: 'vps-hosting' },
              ],
              error: null,
              status: 200,
            };
          }
          if (
            trace.table === 'items' &&
            trace.eqs.category_id === CAT_HOSTING_ID
          ) {
            return {
              data: [{ id: ORG_ID_A, slug: 'vinahost' }],
              error: null,
              status: 200,
            };
          }
          if (trace.table === 'item_relations') {
            const pageIndex = pageCalls;
            pageCalls += 1;
            if (onPage) {
              const override = onPage(pageIndex);
              if (override !== undefined) return override;
            }
            const from = trace.range?.from ?? pageIndex * 1000;
            const count =
              pageIndex + 1 < pagesToReturn
                ? 1000
                : pageIndex + 1 === pagesToReturn
                  ? lastPageSize
                  : 0;
            return {
              data: Array.from({ length: count }, (_, idx) => ({
                target_item_id: ORG_ID_A,
                source_item_id: makeUuidForIndex('66666666', from + idx + 1),
              })),
              error: null,
              status: 206,
            };
          }
          const ids = (trace.ins.id as readonly string[]) ?? [];
          return {
            data: ids.map((id) => ({ id, category_id: CAT_VPS_ID })),
            error: null,
            status: 200,
          };
        },
      });
      return { client, getPageCalls: () => pageCalls };
    };

    // 2. Reaching PROVIDER_REL_MAX_PAGES (20) with a full 1000-row page fails closed
    await withQuietConsole(async () => {
      const capped = makePagedClient(20, 1000);
      await assert.rejects(
        () =>
          providerDir.getProviderServiceCountsBatch(
            'hosting-providers',
            ['vinahost'],
            { client: capped.client }
          ),
        rateApi.RateDataUnavailableError
      );
      assert.equal(capped.getPageCalls(), 20);
    });

    // 3. Outage status (205 / 429 / 503) on page 2 after healthy 206 page 1 fails closed
    await withQuietConsole(async () => {
      for (const badStatus of [205, 429, 503]) {
        const midPageFail = makePagedClient(3, 10, (pageIndex) =>
          pageIndex === 1
            ? { data: [], error: null, status: badStatus }
            : undefined
        );
        await assert.rejects(
          () =>
            providerDir.getProviderServiceCountsBatch(
              'hosting-providers',
              ['vinahost'],
              { client: midPageFail.client }
            ),
          rateApi.RateDataUnavailableError,
          `page 2 status=${badStatus} must fail closed`
        );
        assert.equal(midPageFail.getPageCalls(), 2);
      }
    });

    // 4. Boundary success: 19 full pages + 999 rows on page 20 (19,999 total)
    const nearCap = makePagedClient(20, 999);
    const nearCapCounts = await providerDir.getProviderServiceCountsBatch(
      'hosting-providers',
      ['vinahost'],
      { client: nearCap.client }
    );
    assert.equal(nearCap.getPageCalls(), 20);
    assert.equal(nearCapCounts.vinahost, 19_999);

    // 5. Boundary success: 1 full page (1000 rows) + empty page 2 (exact 1,000 total)
    const exact1000 = makePagedClient(2, 0);
    const exact1000Counts = await providerDir.getProviderServiceCountsBatch(
      'hosting-providers',
      ['vinahost'],
      { client: exact1000.client }
    );
    assert.equal(exact1000.getPageCalls(), 2);
    assert.equal(exact1000Counts.vinahost, 1000);

    // 6. Multi-chunk cap: chunk 1 (20 providers) succeeds, chunk 2 (21st provider) hits 20-page cap -> fails closed
    const providerSlugs21 = Array.from(
      { length: 21 },
      (_, idx) => `provider-${String(idx + 1).padStart(2, '0')}`
    );
    const providerIds21 = Array.from({ length: 21 }, (_, idx) =>
      makeUuidForIndex('77777777', idx + 1)
    );
    const chunk2ProviderId = providerIds21[20]!;

    await withQuietConsole(async () => {
      const multiChunkClient = makeRoutedClient({
        from: async (trace) => {
          if (trace.table === 'categories') {
            return {
              data: [
                { id: CAT_HOSTING_ID, slug: 'hosting-providers' },
                { id: CAT_VPS_ID, slug: 'vps-hosting' },
              ],
              error: null,
              status: 200,
            };
          }
          if (
            trace.table === 'items' &&
            trace.eqs.category_id === CAT_HOSTING_ID
          ) {
            const requestedSlugs = (trace.ins.slug as readonly string[]) ?? [];
            return {
              data: requestedSlugs.map((slug) => {
                const idx = providerSlugs21.indexOf(slug);
                return { id: providerIds21[idx]!, slug };
              }),
              error: null,
              status: 200,
            };
          }
          if (trace.table === 'item_relations') {
            const targets =
              (trace.ins.target_item_id as readonly string[]) ?? [];
            if (!targets.includes(chunk2ProviderId)) {
              return {
                data: [
                  {
                    target_item_id: providerIds21[0]!,
                    source_item_id: PLAN_ID_A,
                  },
                ],
                error: null,
                status: 206,
              };
            }
            const from = trace.range?.from ?? 0;
            return {
              data: Array.from({ length: 1000 }, (_, idx) => ({
                target_item_id: chunk2ProviderId,
                source_item_id: makeUuidForIndex('88888888', from + idx + 1),
              })),
              error: null,
              status: 206,
            };
          }
          return { data: [], error: null, status: 200 };
        },
      });

      await assert.rejects(
        () =>
          providerDir.getProviderServiceCountsBatch(
            'hosting-providers',
            providerSlugs21,
            { client: multiChunkClient }
          ),
        rateApi.RateDataUnavailableError
      );
    });
  });

  it('never poisons 30-minute unstable_cache on status anomalies, contradictory 2xx + error, or corrupted data shapes', async () => {
    await withQuietConsole(async () => {
      await withStubIncrementalCache(async (trace) => {
        const poisonCases: ReadonlyArray<unknown> = [
          { data: [], error: null, status: 102 },
          { data: [], error: null, status: 201 },
          { data: [], error: null, status: 204 },
          { data: [], error: null, status: 205 },
          { data: [], error: null, status: 302 },
          { data: [], error: null, status: 401 },
          { data: [], error: null, status: 408 },
          { data: [], error: null, status: 429 },
          { data: [], error: null, status: 503 },
          { data: [], error: null, status: ' 200 ' },
          { data: [], error: null, status: '200\n' },
          {
            data: null,
            error: { code: 'PGRST202', message: 'missing' },
            status: 200,
          },
          {
            data: null,
            error: { code: '42501', message: 'denied' },
            status: 429,
          },
          {
            data: null,
            error: { code: 'PGRST202', status: 503, message: 'outage' },
            status: 404,
          },
          {
            data: null,
            error:
              'Could not find the function rate.get_hosting_provider_type_facets',
            status: 404,
          },
          { data: {}, error: null, status: 200 },
          { data: new Array(3), error: null, status: 200 },
        ];

        for (const envelope of poisonCases) {
          rateApi.setRateClientForTests(
            makeUniformClient(envelope) as unknown as RateSchemaClient
          );
          await assert.rejects(
            () => providerDir.getCachedHostingProviderTypeFacets(),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () => providerDir.getCachedTelecomProviderTypeFacets(),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () =>
              providerDir.getCachedProviderServiceCountsBatch(
                'hosting-providers',
                ['vinahost']
              ),
            rateApi.RateDataUnavailableError
          );
        }

        assert.equal(
          trace.sets.length,
          0,
          'no poisoned response may be written to unstable_cache'
        );

        // Subsequent genuine HTTP 206 populates the Data Cache normally
        rateApi.setRateClientForTests(
          makeRoutedClient({
            rpc: async (fn) => ({
              data:
                fn === 'get_hosting_provider_type_facets'
                  ? [{ provider_type: 'vn_hosting_vps', item_count: 5 }]
                  : [{ provider_type: 'fixed_isp', item_count: 3 }],
              error: null,
              status: 206,
            }),
            from: async (traceQuery) => {
              if (traceQuery.table === 'categories') {
                return {
                  data: [
                    { id: CAT_HOSTING_ID, slug: 'hosting-providers' },
                    { id: CAT_VPS_ID, slug: 'vps-hosting' },
                  ],
                  error: null,
                  status: 206,
                };
              }
              if (
                traceQuery.table === 'items' &&
                traceQuery.eqs.category_id === CAT_HOSTING_ID
              ) {
                return {
                  data: [{ id: ORG_ID_A, slug: 'vinahost' }],
                  error: null,
                  status: 206,
                };
              }
              if (traceQuery.table === 'item_relations') {
                return {
                  data: [
                    { target_item_id: ORG_ID_A, source_item_id: PLAN_ID_A },
                  ],
                  error: null,
                  status: 206,
                };
              }
              return {
                data: [{ id: PLAN_ID_A, category_id: CAT_VPS_ID }],
                error: null,
                status: 206,
              };
            },
          }) as unknown as RateSchemaClient
        );

        assert.deepEqual(
          await providerDir.getCachedHostingProviderTypeFacets(),
          [{ hosting_provider_type: 'vn_hosting_vps', provider_count: 5 }]
        );
        assert.deepEqual(
          await providerDir.getCachedTelecomProviderTypeFacets(),
          [{ telecom_provider_type: 'fixed_isp', provider_count: 3 }]
        );
        const cachedCounts =
          await providerDir.getCachedProviderServiceCountsBatch(
            'hosting-providers',
            ['vinahost']
          );
        assert.equal(cachedCounts.vinahost, 1);
        assert.equal(trace.sets.length, 3);
      });
    });
  });
});
