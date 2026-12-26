import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RateSchemaClient } from '@/lib/rate-api';
import { withQuietConsole } from './quiet-console';
import { createHoleWatch } from './sparse-guard';

Object.assign(globalThis, { AsyncLocalStorage });

type ItemRelationsModule = typeof import('@/lib/item-relations');
type RateApiModule = typeof import('@/lib/rate-api');

let itemRel!: ItemRelationsModule;
let rateApi!: RateApiModule;

before(async () => {
  itemRel = await import('@/lib/item-relations');
  rateApi = await import('@/lib/rate-api');
});

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
});

const ITEM_UUID_A = '11111111-1111-4111-8111-111111115387';
const ITEM_UUID_B = '22222222-2222-4222-8222-222222225387';
const TARGET_UUID_A = '33333333-3333-4333-8333-333333335387';

function makeUuidForIndex(index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `44444444-4444-4444-8444-${hex}`;
}

interface QueryTrace {
  table: string;
  orders: Array<{ column: string; opts?: { ascending?: boolean } }>;
  filters: Record<string, unknown>;
  range: { from: number; to: number } | null;
}

function makeQuery(
  exec: (trace: QueryTrace) => Promise<unknown>,
  table: string
): Record<string, unknown> {
  const trace: QueryTrace = {
    table,
    orders: [],
    filters: Object.create(null) as Record<string, unknown>,
    range: null,
  };
  const query: Record<string, unknown> = {
    select: () => query,
    eq: (col: string, val: unknown) => {
      trace.filters[col] = val;
      return query;
    },
    in: (col: string, vals: readonly unknown[]) => {
      trace.filters[col] = vals;
      return query;
    },
    order: (column: string, opts?: { ascending?: boolean }) => {
      trace.orders.push({ column, opts });
      return query;
    },
    range: (from: number, to: number) => {
      trace.range = { from, to };
      return query;
    },
    then: (
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown
    ) => exec(trace).then(onFulfilled, onRejected),
  };
  return query;
}

function makeUniformClient(envelope: unknown): RateSchemaClient {
  return {
    rpc: async () => envelope,
    from: (table: string) => makeQuery(async () => envelope, table),
  } as unknown as RateSchemaClient;
}

function makeRoutedClient(handlers: {
  rpc?: (fn: string, args: Record<string, unknown>) => Promise<unknown>;
  from?: (trace: QueryTrace) => Promise<unknown>;
}): RateSchemaClient {
  return {
    rpc: async (fn: string, args: Record<string, unknown>) =>
      handlers.rpc
        ? handlers.rpc(fn, args)
        : { data: null, error: null, status: 500 },
    from: (table: string) =>
      makeQuery(
        async (trace) =>
          handlers.from
            ? handlers.from(trace)
            : { data: null, error: null, status: 500 },
        table
      ),
  } as unknown as RateSchemaClient;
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

const VALID_ITEM_RELATIONS_RECORD = {
  forward: [],
  reverse: [],
  reverse_stats: [],
};

async function assertAllFourCallSitesReject(
  client: RateSchemaClient,
  label: string
): Promise<void> {
  rateApi.setRateClientForTests(client);
  await assert.rejects(
    () => itemRel.getCachedItemRelations(ITEM_UUID_A),
    rateApi.RateDataUnavailableError,
    `getCachedItemRelations must fail closed on ${label}`
  );
  await assert.rejects(
    () => itemRel.getCachedCategoryRelationFacets('smartphones'),
    rateApi.RateDataUnavailableError,
    `getCachedCategoryRelationFacets must fail closed on ${label}`
  );
  await assert.rejects(
    () =>
      itemRel.getItemIdsByRelationFilters({
        developed_by: ['vinhomes'],
      }),
    rateApi.RateDataUnavailableError,
    `getItemIdsByRelationFilters(items) must fail closed on ${label}`
  );
  await assert.rejects(
    () =>
      itemRel.getItemIdsByRelationFilters({
        developed_by: [TARGET_UUID_A],
      }),
    rateApi.RateDataUnavailableError,
    `getItemIdsByRelationFilters(item_relations) must fail closed on ${label}`
  );
}

describe('item-relations envelope, shape, classifier, and paging hardening (DOS/Rate#5387)', () => {
  it('keeps item-relations.ts client-safe with zero node:* imports and zero em/en-dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(path.resolve(dir, '../item-relations.ts'), 'utf8');
    assert.doesNotMatch(src, /['"]node:/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&mdash;|&ndash;/);
  });

  it('accepts only HTTP 200, 206, or omitted status on valid success envelopes across all 4 call sites', async () => {
    for (const status of [200, '200', 206, '206', undefined] as const) {
      const client = makeRoutedClient({
        rpc: async (fn) => ({
          data:
            fn === 'get_item_relations'
              ? { forward: [], reverse: [], reverse_stats: [] }
              : [],
          error: null,
          ...(status !== undefined ? { status } : {}),
        }),
        from: async ({ table }) => ({
          data:
            table === 'items'
              ? [{ id: TARGET_UUID_A, slug: 'vinhomes' }]
              : [{ source_item_id: ITEM_UUID_A }],
          error: null,
          ...(status !== undefined ? { status } : {}),
        }),
      });
      rateApi.setRateClientForTests(client);

      assert.deepEqual(
        await itemRel.getCachedItemRelations(ITEM_UUID_A),
        itemRel.EMPTY_ITEM_RELATIONS
      );
      assert.deepEqual(
        await itemRel.getCachedCategoryRelationFacets('smartphones'),
        []
      );
      assert.deepEqual(
        await itemRel.getItemIdsByRelationFilters({
          developed_by: ['vinhomes'],
        }),
        [ITEM_UUID_A]
      );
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
        const client = makeRoutedClient({
          rpc: async (fn) => ({
            data:
              fn === 'get_item_relations' ? VALID_ITEM_RELATIONS_RECORD : [],
            error: null,
            status,
          }),
          from: async ({ table }) => ({
            data:
              table === 'items'
                ? [{ id: TARGET_UUID_A, slug: 'vinhomes' }]
                : [{ source_item_id: ITEM_UUID_A }],
            error: null,
            status,
          }),
        });
        await assertAllFourCallSitesReject(client, `success status=${label}`);
      }
    });
  });

  it('rejects contradictory 2xx + error and non-actionable error envelopes (0/-0/1xx/2xx/3xx/429/5xx/invalid) without emitting 42501 warns', async () => {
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
          // Envelope-level non-actionable status
          await assertAllFourCallSitesReject(
            makeUniformClient({
              data: null,
              error: { code, message: `${code} under status ${label}` },
              status,
            }),
            `envelope error status=${label} code=${code}`
          );

          // error.status non-actionable even when envelope status is 403/404/omitted
          for (const envStatus of [undefined, 403, 404] as const) {
            await assertAllFourCallSitesReject(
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

  it('rejects non-plain/inaccessible envelopes, own __proto__ payloads, throwing error getters, and Error instances', async () => {
    const revObj = Proxy.revocable(
      { data: VALID_ITEM_RELATIONS_RECORD, error: null, status: 200 },
      {}
    );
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
      '{"__proto__":{"polluted":true},"data":{"forward":[],"reverse":[],"reverse_stats":[]},"error":null,"status":200}'
    ) as unknown;

    const ownProtoError = JSON.parse(
      '{"__proto__":{"polluted":true},"code":"42P01","message":"missing"}'
    ) as unknown;

    const makeThrowingErrorProp = (
      prop: 'status' | 'code' | 'message',
      code: string
    ) => {
      const err: Record<string, unknown> = { code, message: 'boom' };
      Object.defineProperty(err, prop, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error(`throwing ${prop}`);
        },
      });
      return err;
    };

    class MissingSchemaError extends Error {
      code = '42P01';
      status = 404;
    }

    class PermissionDeniedError extends Error {
      code = '42501';
      get status(): number {
        return 403;
      }
    }

    class ThrowingStatusError extends Error {
      code = '42501';
      get status(): number {
        throw new Error('throwing Error.status');
      }
    }

    class NonPlainEnvelope {
      data = VALID_ITEM_RELATIONS_RECORD;
      error = null;
      status = 200;
    }

    const hostileEnvelopes: ReadonlyArray<readonly [string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['string', '<html>502</html>'],
      ['array', [VALID_ITEM_RELATIONS_RECORD]],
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
        'throwing error.status getter (42P01)',
        {
          data: null,
          error: makeThrowingErrorProp('status', '42P01'),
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
          error: makeThrowingErrorProp('code', '42P01'),
          status: 404,
        },
      ],
      [
        'throwing error.message getter',
        {
          data: null,
          error: makeThrowingErrorProp('message', '42P01'),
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
        'Error subclass with 42P01',
        { data: null, error: new MissingSchemaError('missing'), status: 404 },
      ],
      [
        'Error subclass with 42501',
        { data: null, error: new PermissionDeniedError('denied'), status: 403 },
      ],
      [
        'Error subclass with throwing status getter',
        { data: null, error: new ThrowingStatusError('boom'), status: 403 },
      ],
    ];

    const { warns } = await captureWarnLogs(async () => {
      for (const [label, envelope] of hostileEnvelopes) {
        await assertAllFourCallSitesReject(makeUniformClient(envelope), label);
      }
    });

    assert.equal(
      warns.filter((w) => w.includes('42501')).length,
      0,
      'hostile envelopes must never emit fail-open 42501 warnings'
    );
  });

  it('enforces expectShape: record for get_item_relations and rejects arrays, empty/corrupted records, sparse collections, and throwing getters', async () => {
    const watch = createHoleWatch();
    const hugeSparse = watch.track(new Array<unknown>(10_000_000));
    const smallSparse = new Array<unknown>(3);
    smallSparse[2] = { relation_type: 'developed_by' };

    const nonEnumIndexArr: unknown[] = [];
    Object.defineProperty(nonEnumIndexArr, 0, {
      value: { relation_type: 'developed_by' },
      enumerable: false,
      configurable: true,
    });
    nonEnumIndexArr.length = 1;

    const throwingSlotArr: unknown[] = [];
    Object.defineProperty(throwingSlotArr, 0, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('slot boom');
      },
    });
    throwingSlotArr.length = 1;

    const throwingForwardRecord: Record<string, unknown> = {
      reverse: [],
      reverse_stats: [],
    };
    Object.defineProperty(throwingForwardRecord, 'forward', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('forward getter boom');
      },
    });

    const revRecord = Proxy.revocable({ forward: [], reverse: [] }, {});
    revRecord.revoke();

    class RecordInstance {
      forward = [];
      reverse = [];
      reverse_stats = [];
    }

    const ownProtoData = JSON.parse(
      '{"__proto__":{"polluted":true},"forward":[],"reverse":[],"reverse_stats":[]}'
    ) as unknown;

    const badRecordPayloads: ReadonlyArray<readonly [string, unknown]> = [
      ['empty array []', []],
      ['non-empty array [{}]', [VALID_ITEM_RELATIONS_RECORD]],
      ['string payload', '<html>ok</html>'],
      ['number payload', 42],
      ['boolean payload', true],
      ['Date payload', Object.assign(new Date(), VALID_ITEM_RELATIONS_RECORD)],
      ['Map payload', Object.assign(new Map(), VALID_ITEM_RELATIONS_RECORD)],
      ['class instance payload', new RecordInstance()],
      ['custom prototype payload', Object.create(VALID_ITEM_RELATIONS_RECORD)],
      ['revoked Proxy record', revRecord.proxy],
      ['own __proto__ data record', ownProtoData],
      ['empty object {} (no relation keys)', {}],
      [
        'gateway error JSON under HTTP 200',
        { message: 'Service Unavailable', code: 'UPSTREAM' },
      ],
      ['non-array forward: null', { forward: null, reverse: [] }],
      ['non-array forward: string', { forward: 'corrupted', reverse: [] }],
      ['non-array reverse: object', { forward: [], reverse: {} }],
      ['non-array reverse_stats: number', { forward: [], reverse_stats: 123 }],
      ['sparse small forward array', { forward: smallSparse, reverse: [] }],
      ['sparse huge forward array', { forward: hugeSparse, reverse: [] }],
      [
        'non-enumerable index in forward array',
        { forward: nonEnumIndexArr, reverse: [] },
      ],
      [
        'throwing getter slot in reverse array',
        { forward: [], reverse: throwingSlotArr },
      ],
      ['throwing forward getter on record', throwingForwardRecord],
    ];

    await withQuietConsole(async () => {
      for (const [label, data] of badRecordPayloads) {
        rateApi.setRateClientForTests(
          makeUniformClient({ data, error: null, status: 200 })
        );
        await assert.rejects(
          () => itemRel.getCachedItemRelations(ITEM_UUID_A),
          rateApi.RateDataUnavailableError,
          `getCachedItemRelations must fail closed on data=${label}`
        );
      }
    });

    watch.assertNoHoleScan();

    // Valid record without optional reverse_stats, null-prototype record, and
    // >5,000 dense entries (truncated cleanly by normalizeItemRelationsPayload) succeed
    const nullProtoValid = Object.assign(Object.create(null), {
      forward: [],
      reverse: [],
    });
    for (const validData of [
      VALID_ITEM_RELATIONS_RECORD,
      { forward: [], reverse: [] },
      nullProtoValid,
    ]) {
      rateApi.setRateClientForTests(
        makeUniformClient({ data: validData, error: null, status: 200 })
      );
      assert.deepEqual(
        await itemRel.getCachedItemRelations(ITEM_UUID_A),
        itemRel.EMPTY_ITEM_RELATIONS
      );
    }

    const largeDenseReverse = Array.from({ length: 5_001 }, (_, idx) => ({
      id: makeUuidForIndex(80_000 + idx),
      relation_type: 'developed_by',
      item: {
        id: makeUuidForIndex(90_000 + idx),
        slug: `project-${idx}`,
        name: `Project ${idx}`,
      },
    }));
    rateApi.setRateClientForTests(
      makeUniformClient({
        data: { forward: [], reverse: largeDenseReverse, reverse_stats: [] },
        error: null,
        status: 200,
      })
    );
    const largeRes = await itemRel.getCachedItemRelations(ITEM_UUID_A);
    assert.equal(largeRes.reverse.length, 5_000);
  });

  it('enforces expectShape: array for get_category_relation_facets, from(items), and from(item_relations)', async () => {
    const watch = createHoleWatch();
    const hugeSparse = watch.track(new Array<unknown>(10_000_000));
    const smallSparse = new Array<unknown>(3);
    smallSparse[0] = { id: TARGET_UUID_A, slug: 'vinhomes' };

    const holeMiddle = new Array<unknown>(3);
    holeMiddle[0] = { source_item_id: ITEM_UUID_A };
    holeMiddle[2] = { source_item_id: ITEM_UUID_B };

    const nonEnumSlotArr: unknown[] = [];
    Object.defineProperty(nonEnumSlotArr, 0, {
      value: { source_item_id: ITEM_UUID_A },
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
      ['middle-hole sparse array', holeMiddle],
      ['huge sparse array', hugeSparse],
      ['non-enumerable index slot array', nonEnumSlotArr],
      ['throwing element getter array', throwingSlotArr],
      ['array with own __proto__', ownProtoArr],
      ['revoked Proxy array', revArr.proxy],
      ['throwing length Proxy array', throwingLengthArr],
      ['throwing ownKeys Proxy array', throwingOwnKeysArr],
    ];

    await withQuietConsole(async () => {
      for (const [label, badData] of badArrayPayloads) {
        // 1. get_category_relation_facets
        rateApi.setRateClientForTests(
          makeUniformClient({ data: badData, error: null, status: 200 })
        );
        await assert.rejects(
          () => itemRel.getCachedCategoryRelationFacets('smartphones'),
          rateApi.RateDataUnavailableError,
          `getCachedCategoryRelationFacets must reject data=${label}`
        );

        // 2. from('items')
        rateApi.setRateClientForTests(
          makeRoutedClient({
            from: async ({ table }) =>
              table === 'items'
                ? { data: badData, error: null, status: 200 }
                : { data: [], error: null, status: 200 },
          })
        );
        await assert.rejects(
          () =>
            itemRel.getItemIdsByRelationFilters({
              developed_by: ['vinhomes'],
            }),
          rateApi.RateDataUnavailableError,
          `from('items') must reject data=${label}`
        );

        // 3. from('item_relations')
        rateApi.setRateClientForTests(
          makeRoutedClient({
            from: async ({ table }) =>
              table === 'items'
                ? {
                    data: [{ id: TARGET_UUID_A, slug: 'vinhomes' }],
                    error: null,
                    status: 200,
                  }
                : { data: badData, error: null, status: 200 },
          })
        );
        await assert.rejects(
          () =>
            itemRel.getItemIdsByRelationFilters({
              developed_by: [TARGET_UUID_A],
            }),
          rateApi.RateDataUnavailableError,
          `from('item_relations') must reject data=${label}`
        );
      }
    });

    watch.assertNoHoleScan();
  });

  it('hardens isItemRelationsMissingSchemaError and optional 42501 against 429, 5xx, 0, 1xx/2xx/3xx, invalid/throwing error.status, and prototype pollution', async () => {
    const badStatuses: ReadonlyArray<unknown> = [
      0,
      -0,
      '0',
      '-0',
      100,
      102,
      103,
      200,
      201,
      204,
      205,
      206,
      '200',
      '206',
      301,
      302,
      304,
      307,
      '302',
      429,
      '429',
      500,
      502,
      503,
      504,
      '503',
      99,
      600,
      404.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      true,
      {},
      ' 404 ',
      '404 ',
      ' 404',
      '404\n',
      '404\t',
      '404\uD800',
      'bad',
    ];

    for (const status of badStatuses) {
      assert.equal(
        itemRel.isItemRelationsMissingSchemaError({ code: '42P01' }, status),
        false,
        `responseStatus=${String(status)} must return false`
      );
      assert.equal(
        itemRel.isItemRelationsMissingSchemaError(
          { code: 'PGRST202', status },
          404
        ),
        false,
        `error.status=${String(status)} must return false even with 404 responseStatus`
      );
      assert.equal(
        itemRel.isItemRelationsMissingSchemaError({ code: '42883', status }),
        false,
        `error.status=${String(status)} must return false with omitted responseStatus`
      );
    }

    // Explicit error.status: null is rejected, while responseStatus: null
    // represents an omitted envelope status (used by product-points.ts).
    assert.equal(
      itemRel.isItemRelationsMissingSchemaError(
        { code: 'PGRST202', status: null },
        404
      ),
      false
    );
    assert.equal(
      itemRel.isItemRelationsMissingSchemaError({
        code: '42883',
        status: null,
      }),
      false
    );
    assert.equal(
      itemRel.isItemRelationsMissingSchemaError({ code: '42P01' }, null),
      true
    );

    // Throwing getters, control chars, lone surrogates, own __proto__, and Error instances
    const throwingStatusErr: Record<string, unknown> = { code: '42P01' };
    Object.defineProperty(throwingStatusErr, 'status', {
      enumerable: true,
      get() {
        throw new Error('status getter boom');
      },
    });
    assert.equal(
      itemRel.isItemRelationsMissingSchemaError(throwingStatusErr, 404),
      false
    );

    const throwingCodeErr: Record<string, unknown> = { status: 404 };
    Object.defineProperty(throwingCodeErr, 'code', {
      enumerable: true,
      get() {
        throw new Error('code getter boom');
      },
    });
    assert.equal(
      itemRel.isItemRelationsMissingSchemaError(throwingCodeErr, 404),
      false
    );

    assert.equal(
      itemRel.isItemRelationsMissingSchemaError({ code: '42P01\n' }, 404),
      false
    );
    assert.equal(
      itemRel.isItemRelationsMissingSchemaError({ code: '42P01\uD800' }, 404),
      false
    );
    assert.equal(
      itemRel.isItemRelationsMissingSchemaError(
        JSON.parse('{"__proto__":{},"code":"42P01"}'),
        404
      ),
      false
    );
    assert.equal(
      itemRel.isItemRelationsMissingSchemaError(
        Object.assign(new Error('missing'), { code: '42P01', status: 404 }),
        404
      ),
      false
    );

    // Genuine actionable 4xx (400, 403, 404, omitted) still work even with polluted Object.prototype
    const objProto = Object.prototype as Record<string, unknown>;
    const prevStatus = Object.getOwnPropertyDescriptor(objProto, 'status');
    const prevCode = Object.getOwnPropertyDescriptor(objProto, 'code');
    try {
      Object.defineProperty(objProto, 'status', {
        value: 503,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'code', {
        value: '42P01',
        writable: true,
        configurable: true,
      });

      assert.equal(itemRel.isItemRelationsMissingSchemaError({}), false);
      for (const okStatus of [400, 404, '404', undefined] as const) {
        assert.equal(
          itemRel.isItemRelationsMissingSchemaError(
            { code: ' pgrst202 ' },
            okStatus
          ),
          true
        );
      }

      // Actionable 42501 on HTTP 403 degrades cleanly with warning across all 3 optional readers
      const valid42501Client = makeRoutedClient({
        rpc: async () => ({
          data: null,
          error: { code: ' 42501 ', status: '403', message: 'denied' },
          status: 403,
        }),
        from: async ({ table }) =>
          table === 'items'
            ? {
                data: [{ id: TARGET_UUID_A, slug: 'vinhomes' }],
                error: null,
                status: 200,
              }
            : {
                data: null,
                error: { code: '42501', status: 403, message: 'denied' },
                status: 403,
              },
      });
      rateApi.setRateClientForTests(valid42501Client);

      const { warns } = await captureWarnLogs(async () => {
        assert.deepEqual(
          await itemRel.getCachedItemRelations(ITEM_UUID_A),
          itemRel.EMPTY_ITEM_RELATIONS
        );
        assert.deepEqual(
          await itemRel.getCachedCategoryRelationFacets('smartphones'),
          []
        );
        assert.deepEqual(
          await itemRel.getItemIdsByRelationFilters({
            developed_by: ['vinhomes'],
          }),
          []
        );
      });
      assert.equal(warns.filter((w) => w.includes('42501')).length, 3);
    } finally {
      if (prevStatus) Object.defineProperty(objProto, 'status', prevStatus);
      else delete objProto.status;
      if (prevCode) Object.defineProperty(objProto, 'code', prevCode);
      else delete objProto.code;
    }
  });

  it('orders item_relations deterministically by (source_item_id, target_item_id) and fails closed at RELATION_MAX_PAGES', async () => {
    const capturedOrders: Array<
      Array<{ column: string; opts?: { ascending?: boolean } }>
    > = [];

    // 1. Deterministic ordering assertion
    rateApi.setRateClientForTests(
      makeRoutedClient({
        from: async (trace) => {
          if (trace.table === 'item_relations') {
            capturedOrders.push(trace.orders);
            return {
              data: [{ source_item_id: ITEM_UUID_A }],
              error: null,
              status: 206,
            };
          }
          return { data: [], error: null, status: 200 };
        },
      })
    );
    const orderedIds = await itemRel.getItemIdsByRelationFilters({
      developed_by: [TARGET_UUID_A],
    });
    assert.deepEqual(orderedIds, [ITEM_UUID_A]);
    assert.equal(capturedOrders.length, 1);
    assert.deepEqual(capturedOrders[0], [
      { column: 'source_item_id', opts: { ascending: true } },
      { column: 'target_item_id', opts: { ascending: true } },
    ]);

    // Helper for multi-page item_relations queries
    const makePagedClient = (
      pagesToReturn: number,
      lastPageSize: number,
      onPage?: (pageIndex: number) => unknown
    ) => {
      let pageCalls = 0;
      const client = makeRoutedClient({
        from: async (trace) => {
          if (trace.table !== 'item_relations') {
            return { data: [], error: null, status: 200 };
          }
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
              source_item_id: makeUuidForIndex(from + idx),
            })),
            error: null,
            status: 206,
          };
        },
      });
      return { client, getPageCalls: () => pageCalls };
    };

    // 2. Reaching RELATION_MAX_PAGES (20) with a full 1000-row page fails closed
    await withQuietConsole(async () => {
      const capped = makePagedClient(20, 1000);
      rateApi.setRateClientForTests(capped.client);
      await assert.rejects(
        () =>
          itemRel.getItemIdsByRelationFilters({
            developed_by: [TARGET_UUID_A],
          }),
        rateApi.RateDataUnavailableError
      );
      assert.equal(capped.getPageCalls(), 20);
    });

    // 3. Outage status (205 / 429) on page 2 after healthy 206 page 1 fails closed
    await withQuietConsole(async () => {
      for (const badStatus of [205, 429, 503]) {
        const midPageFail = makePagedClient(3, 10, (pageIndex) =>
          pageIndex === 1
            ? { data: [], error: null, status: badStatus }
            : undefined
        );
        rateApi.setRateClientForTests(midPageFail.client);
        await assert.rejects(
          () =>
            itemRel.getItemIdsByRelationFilters({
              developed_by: [TARGET_UUID_A],
            }),
          rateApi.RateDataUnavailableError,
          `page 2 status=${badStatus} must fail closed`
        );
        assert.equal(midPageFail.getPageCalls(), 2);
      }
    });

    // 4. Boundary success: 19 full pages + 999 rows on page 20 (19,999 total)
    const nearCap = makePagedClient(20, 999);
    rateApi.setRateClientForTests(nearCap.client);
    const nearCapIds = await itemRel.getItemIdsByRelationFilters({
      developed_by: [TARGET_UUID_A],
    });
    assert.equal(nearCap.getPageCalls(), 20);
    assert.equal(nearCapIds.length, 19_999);

    // 5. Boundary success: 1 full page (1000 rows) + empty page 2 (exact 1,000 total)
    const exact1000 = makePagedClient(2, 0);
    rateApi.setRateClientForTests(exact1000.client);
    const exact1000Ids = await itemRel.getItemIdsByRelationFilters({
      developed_by: [TARGET_UUID_A],
    });
    assert.equal(exact1000.getPageCalls(), 2);
    assert.equal(exact1000Ids.length, 1000);

    // 6. Multi-chunk cap: chunk 1 (100 targets) succeeds, chunk 2 (101st target) hits cap -> fails closed
    const targetIds101 = Array.from({ length: 101 }, (_, idx) =>
      makeUuidForIndex(50_000 + idx)
    );
    const chunk2Target = targetIds101[100]!;
    await withQuietConsole(async () => {
      rateApi.setRateClientForTests(
        makeRoutedClient({
          from: async (trace) => {
            const targets = (trace.filters.target_item_id as string[]) ?? [];
            if (!targets.includes(chunk2Target)) {
              return {
                data: [{ source_item_id: ITEM_UUID_A }],
                error: null,
                status: 206,
              };
            }
            const from = trace.range?.from ?? 0;
            return {
              data: Array.from({ length: 1000 }, (_, idx) => ({
                source_item_id: makeUuidForIndex(from + idx),
              })),
              error: null,
              status: 206,
            };
          },
        })
      );
      await assert.rejects(
        () =>
          itemRel.getItemIdsByRelationFilters({
            developed_by: targetIds101,
          }),
        rateApi.RateDataUnavailableError
      );
    });
  });

  it('never poisons 30-minute unstable_cache on status anomalies, contradictory 2xx + error, or corrupted data shapes', async () => {
    await withQuietConsole(async () => {
      await withStubIncrementalCache(async (trace) => {
        const poisonCases: ReadonlyArray<unknown> = [
          { data: VALID_ITEM_RELATIONS_RECORD, error: null, status: 102 },
          { data: VALID_ITEM_RELATIONS_RECORD, error: null, status: 201 },
          { data: VALID_ITEM_RELATIONS_RECORD, error: null, status: 204 },
          { data: VALID_ITEM_RELATIONS_RECORD, error: null, status: 205 },
          { data: VALID_ITEM_RELATIONS_RECORD, error: null, status: 302 },
          { data: VALID_ITEM_RELATIONS_RECORD, error: null, status: 429 },
          { data: VALID_ITEM_RELATIONS_RECORD, error: null, status: 503 },
          { data: VALID_ITEM_RELATIONS_RECORD, error: null, status: ' 200 ' },
          { data: VALID_ITEM_RELATIONS_RECORD, error: null, status: '200\n' },
          {
            data: null,
            error: { code: '42P01', message: 'missing' },
            status: 200,
          },
          {
            data: null,
            error: { code: '42501', message: 'denied' },
            status: 429,
          },
          {
            data: null,
            error: { code: '42P01', status: 503, message: 'outage' },
            status: 404,
          },
          { data: [], error: null, status: 200 },
          { data: {}, error: null, status: 200 },
          { data: { forward: 'corrupted' }, error: null, status: 200 },
        ];

        for (const envelope of poisonCases) {
          rateApi.setRateClientForTests(makeUniformClient(envelope));
          await assert.rejects(
            () => itemRel.getCachedItemRelations(ITEM_UUID_B),
            rateApi.RateDataUnavailableError
          );
        }

        const facetPoisonCases: ReadonlyArray<unknown> = [
          { data: [], error: null, status: 103 },
          { data: [], error: null, status: 205 },
          { data: [], error: null, status: 304 },
          { data: [], error: null, status: 429 },
          { data: [], error: null, status: ' 200 ' },
          { data: {}, error: null, status: 200 },
          { data: new Array(3), error: null, status: 200 },
          {
            data: null,
            error: { code: '42P01', message: 'missing' },
            status: 200,
          },
        ];

        for (const envelope of facetPoisonCases) {
          rateApi.setRateClientForTests(makeUniformClient(envelope));
          await assert.rejects(
            () => itemRel.getCachedCategoryRelationFacets('laptops'),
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
                fn === 'get_item_relations' ? VALID_ITEM_RELATIONS_RECORD : [],
              error: null,
              status: 206,
            }),
          })
        );
        assert.deepEqual(
          await itemRel.getCachedItemRelations(ITEM_UUID_B),
          itemRel.EMPTY_ITEM_RELATIONS
        );
        assert.deepEqual(
          await itemRel.getCachedCategoryRelationFacets('laptops'),
          []
        );
        assert.equal(trace.sets.length, 2);
      });
    });
  });
});
