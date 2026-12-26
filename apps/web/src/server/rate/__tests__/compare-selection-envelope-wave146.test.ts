import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import type { RateSchemaClient } from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';

Object.assign(globalThis, { AsyncLocalStorage });

type RateApiModule = typeof import('@/lib/rate-api');
type IsrGuardsModule = typeof import('@/lib/isr-guards');
type CompareSelectionModule = typeof import('../compare-selection');

let rateApi!: RateApiModule;
let isrGuards!: IsrGuardsModule;
let compareSelection!: CompareSelectionModule;

before(async () => {
  rateApi = await import('@/lib/rate-api');
  isrGuards = await import('@/lib/isr-guards');
  compareSelection = await import('../compare-selection');
});

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
});

interface QueryMeta {
  table: string;
  selectCols: string;
  inFilters: Map<string, string[]>;
  regexFilters: Map<string, string>;
}

function makeCompareClient(
  onTable: (meta: QueryMeta) => unknown
): RateSchemaClient {
  const buildChain = (table: string) => {
    const meta: QueryMeta = {
      table,
      selectCols: '',
      inFilters: new Map(),
      regexFilters: new Map(),
    };
    const chain: Record<string, unknown> = {
      select(cols: string) {
        meta.selectCols = cols;
        return chain;
      },
      eq() {
        return chain;
      },
      neq() {
        return chain;
      },
      in(col: string, vals: string[]) {
        meta.inFilters.set(col, vals);
        return chain;
      },
      regexMatch(col: string, pattern: string) {
        meta.regexFilters.set(col, pattern);
        return chain;
      },
      order() {
        return chain;
      },
      limit() {
        return chain;
      },
      then(
        onFulfilled: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) {
        return Promise.resolve()
          .then(() => onFulfilled(onTable(meta)))
          .catch(onRejected);
      },
    };
    return chain;
  };
  return {
    from(table: string) {
      return buildChain(table);
    },
  } as unknown as RateSchemaClient;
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

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeThrowingGetterObject(
  key: string,
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`hostile getter on ${key}`);
    },
  });
  return obj;
}

function makeThrowingIndexArray(enumerable: boolean): unknown[] {
  const arr: unknown[] = [];
  Object.defineProperty(arr, '0', {
    enumerable,
    configurable: true,
    get() {
      throw new Error('hostile index getter 0');
    },
  });
  arr.length = 1;
  return arr;
}

function makeHoleWatchedSparseArray(length: number): {
  array: unknown[];
  probedHoles: string[];
} {
  const target = new Array<unknown>(length);
  const probedHoles: string[] = [];
  const isNumeric = (prop: string | symbol): prop is string =>
    typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop);
  const proxy = new Proxy(target, {
    get(t, prop, receiver) {
      if (isNumeric(prop) && !Object.prototype.hasOwnProperty.call(t, prop)) {
        probedHoles.push(`get:${prop}`);
      }
      return Reflect.get(t, prop, receiver);
    },
    has(t, prop) {
      if (isNumeric(prop) && !Object.prototype.hasOwnProperty.call(t, prop)) {
        probedHoles.push(`has:${prop}`);
      }
      return Reflect.has(t, prop);
    },
  });
  return { array: proxy, probedHoles };
}

describe('Wave 146: compare-selection HTTP status, envelope, count, and row integrity hardening (DOS/Rate#5347)', () => {
  describe('parseEnvelopeHttpStatus', () => {
    it('rejects -0, control chars, newlines, tabs, non-ASCII whitespace, lone surrogates, and unbounded strings', () => {
      const { parseEnvelopeHttpStatus } = compareSelection;

      const invalidInputs: Array<[string, unknown]> = [
        ['negative zero (-0)', -0],
        ['string "-0"', '-0'],
        ['string "+0"', '+0'],
        ['string "00"', '00'],
        ['string "000"', '000'],
        ['string "0200"', '0200'],
        ['string "+200"', '+200'],
        ['newline suffix', '200\n'],
        ['carriage return prefix', '\r200'],
        ['tab prefix', '\t200'],
        ['nul byte in status', '200\u0000'],
        ['newline after 0', '0\n'],
        ['tab before 0', '\t0'],
        ['NBSP whitespace', '\u00A0200'],
        ['BOM whitespace', '\uFEFF200'],
        ['high lone surrogate', '200\uD800'],
        ['low lone surrogate', '\uDC00200'],
        ['lone surrogate with 0', '0\uD800'],
        ['unbounded padded 200 (len > 16)', `${' '.repeat(20)}200`],
        ['unbounded padded 0 (len > 16)', `${' '.repeat(20)}0`],
        ['huge padded string', `${' '.repeat(100_000)}200`],
        ['empty string', ''],
        ['spaces only', '   '],
        ['out of range low (99)', 99],
        ['out of range high (600)', 600],
        ['fractional number', 200.5],
        ['NaN', Number.NaN],
        ['Infinity', Number.POSITIVE_INFINITY],
        ['null', null],
        ['boolean', true],
        ['object with toString', { toString: () => '200' }],
      ];

      for (const [label, raw] of invalidInputs) {
        const parsed = parseEnvelopeHttpStatus(raw);
        assert.deepEqual(
          parsed,
          { kind: 'invalid', status: null },
          `parseEnvelopeHttpStatus must reject ${label}`
        );
      }
    });

    it('classifies undefined, +0/string "0", and valid 100..599 HTTP statuses consistently', () => {
      const { parseEnvelopeHttpStatus } = compareSelection;

      assert.deepEqual(parseEnvelopeHttpStatus(undefined), {
        kind: 'absent',
        status: null,
      });
      for (const zero of [0, '0', ' 0 ']) {
        assert.deepEqual(parseEnvelopeHttpStatus(zero), {
          kind: 'transport_zero',
          status: 0,
        });
      }
      for (const [raw, expected] of [
        [100, 100],
        ['103', 103],
        [200, 200],
        [' 200 ', 200],
        [204, 204],
        [205, 205],
        ['205', 205],
        [206, 206],
        [301, 301],
        ['304', 304],
        [404, 404],
        [429, 429],
        [503, 503],
        [599, 599],
      ] as const) {
        assert.deepEqual(parseEnvelopeHttpStatus(raw), {
          kind: 'http',
          status: expected,
        });
      }
    });
  });

  describe('readDbResult', () => {
    it('rejects own __proto__ envelopes, missing data with error: null, -0, errorless string "0", and throwing error getters', () => {
      const { readDbResult } = compareSelection;

      const ownProtoJson = JSON.parse(
        '{"data":[],"error":null,"count":0,"status":200,"__proto__":{"polluted":true}}'
      ) as unknown;
      const nonEnumProto = { data: [], error: null, count: 0, status: 200 };
      Object.defineProperty(nonEnumProto, '__proto__', {
        value: { polluted: true },
        enumerable: false,
        configurable: true,
      });
      const nullProtoWithOwnProto = Object.assign(Object.create(null), {
        data: [],
        error: null,
        count: 0,
        status: 200,
      }) as Record<string, unknown>;
      Object.defineProperty(nullProtoWithOwnProto, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
      });
      const throwingOwnKeysProxy = new Proxy(
        { data: [], error: null, status: 200 },
        {
          ownKeys() {
            throw new Error('hostile ownKeys trap');
          },
        }
      );
      const throwingErrorInstance = new Error('boom');
      Object.defineProperty(throwingErrorInstance, 'message', {
        configurable: true,
        get() {
          throw new Error('hostile Error.message getter');
        },
      });
      const throwingErrorStatusInstance = new Error('boom');
      Object.defineProperty(throwingErrorStatusInstance, 'status', {
        configurable: true,
        get() {
          throw new Error('hostile Error.status getter');
        },
      });
      const errorWithOwnProto = JSON.parse(
        '{"message":"err","__proto__":{"polluted":true}}'
      ) as unknown;

      const invalidCases: Array<[string, unknown]> = [
        ['JSON own __proto__ envelope', ownProtoJson],
        ['non-enumerable own __proto__ envelope', nonEnumProto],
        ['null-proto envelope with own __proto__', nullProtoWithOwnProto],
        ['Proxy with throwing ownKeys trap', throwingOwnKeysProxy],
        ['missing data when error: null', { error: null, status: 200 }],
        [
          'missing data when error: null and count: 0',
          { error: null, count: 0, status: 200 },
        ],
        [
          'missing data when error: undefined',
          { error: undefined, status: 200 },
        ],
        ['error-less string "0"', { data: [], error: null, status: '0' }],
        ['error-less padded " 0 "', { data: [], error: null, status: ' 0 ' }],
        [
          'negative zero -0 without error',
          { data: [], error: null, status: -0 },
        ],
        [
          'negative zero -0 even WITH error',
          { data: null, error: { message: 'net' }, status: -0 },
        ],
        ['control char in status', { data: [], error: null, status: '200\n' }],
        [
          'lone surrogate in status',
          { data: [], error: null, status: '200\uD800' },
        ],
        [
          'oversized padded status',
          { data: [], error: null, status: `${' '.repeat(24)}200` },
        ],
        [
          'throwing getter on error.message',
          {
            data: null,
            error: makeThrowingGetterObject('message'),
            status: 500,
          },
        ],
        [
          'throwing getter on error.status',
          {
            data: null,
            error: makeThrowingGetterObject('status', { message: 'err' }),
            status: 200,
          },
        ],
        [
          'Error instance with throwing message getter',
          { data: null, error: throwingErrorInstance, status: 500 },
        ],
        [
          'Error instance with throwing status getter',
          { data: null, error: throwingErrorStatusInstance, status: 500 },
        ],
        [
          'revoked Proxy as error',
          { data: null, error: makeRevokedProxy(), status: 500 },
        ],
        [
          'error with own __proto__',
          { data: null, error: errorWithOwnProto, status: 500 },
        ],
        [
          'error with invalid status 999',
          { data: null, error: { message: 'err', status: 999 }, status: 200 },
        ],
        [
          'error with invalid status -0',
          { data: null, error: { message: 'err', status: -0 }, status: 200 },
        ],
        [
          'error with newline status',
          {
            data: null,
            error: { message: 'err', status: '503\n' },
            status: 200,
          },
        ],
      ];

      for (const [label, envelope] of invalidCases) {
        const res = readDbResult(envelope);
        assert.equal(res.ok, false, `readDbResult must reject ${label}`);
        assert.equal(
          res.status,
          null,
          `readDbResult status must be null for ${label}`
        );
      }
    });

    it('handles string "0" with real error consistently with numeric 0 and resolves error.status safely', () => {
      const { readDbResult } = compareSelection;

      const transportErr = { message: 'TypeError: fetch failed' };
      const strZero = readDbResult({
        data: null,
        error: transportErr,
        count: null,
        status: '0',
      });
      assert.equal(strZero.ok, true);
      assert.equal(strZero.status, 0);
      assert.equal(strZero.error, transportErr);

      // error.status resolves when envelope status is omitted or 200
      const fromErrOnly = readDbResult({
        data: null,
        error: { message: 'gw reset', status: 205 },
      });
      assert.equal(fromErrOnly.ok, true);
      assert.equal(fromErrOnly.status, 205);

      const errOverrides200 = readDbResult({
        data: [],
        error: { message: 'upstream redirect', status: '302' },
        status: 200,
      });
      assert.equal(errOverrides200.ok, true);
      assert.equal(errOverrides200.status, 302);

      const errOnlyNoData = readDbResult({
        error: { message: 'db down', status: 503 },
      });
      assert.equal(errOnlyNoData.ok, true);
      assert.equal(errOnlyNoData.status, 503);
    });
  });

  describe('readUniqueCompareMaster: 1xx, 205, 3xx, error.status, and throwing error getters', () => {
    it('fails closed with RateDataUnavailableError on 1xx, 205, 3xx, errorless "0", -0, and invalid statuses on both alias and sibling queries', async () => {
      const { readUniqueCompareMaster } = compareSelection;

      const failureStatuses: Array<[string, unknown]> = [
        ['HTTP 100', 100],
        ['HTTP 101', 101],
        ['HTTP 102', 102],
        ['HTTP 103', 103],
        ['string "100"', '100'],
        ['string "103"', '103'],
        ['HTTP 204', 204],
        ['HTTP 205 Reset Content', 205],
        ['string "205"', '205'],
        ['HTTP 300', 300],
        ['HTTP 301', 301],
        ['HTTP 302', 302],
        ['HTTP 304 Not Modified', 304],
        ['HTTP 307', 307],
        ['HTTP 308', 308],
        ['string "302"', '302'],
        ['string "304"', '304'],
        ['HTTP 400', 400],
        ['HTTP 429', 429],
        ['HTTP 503', 503],
        ['errorless numeric 0', 0],
        ['errorless string "0"', '0'],
        ['negative zero -0', -0],
        ['newline status "200\\n"', '200\n'],
        ['tab status "\\t200"', '\t200'],
        ['lone surrogate "200\\uD800"', '200\uD800'],
        ['oversized padded status', `${' '.repeat(24)}200`],
      ];

      for (const [label, status] of failureStatuses) {
        // Alias query fails closed even with non-empty data and count: 1
        rateApi.setRateClientForTests(
          makeCompareClient(() => ({
            data: [{ slug: 'peer-128gb', model_key: 'brand:peer:128gb' }],
            error: null,
            count: 1,
            status,
          }))
        );
        await assert.rejects(
          () => readUniqueCompareMaster('peer'),
          (err: unknown) => err instanceof rateApi.RateDataUnavailableError,
          `alias query must reject ${label} with RateDataUnavailableError`
        );

        // Sibling query fails closed even with empty array data: []
        rateApi.setRateClientForTests(
          makeCompareClient((meta) => {
            if (meta.regexFilters.has('slug')) {
              return {
                data: [{ slug: 'peer-128gb', model_key: 'brand:peer:128gb' }],
                error: null,
                count: 1,
                status: 200,
              };
            }
            return {
              data: [],
              error: null,
              count: null,
              status,
            };
          })
        );
        await assert.rejects(
          () => readUniqueCompareMaster('peer'),
          (err: unknown) => err instanceof rateApi.RateDataUnavailableError,
          `sibling query must reject ${label} with RateDataUnavailableError`
        );
      }
    });

    it('inspects error.status and isolates throwing getters on error objects', async () => {
      const { readUniqueCompareMaster } = compareSelection;

      const statusOnlyErrors: Array<[unknown, string]> = [
        [{ status: 103 }, 'HTTP 103'],
        [{ status: 205 }, 'HTTP 205'],
        [{ status: 302 }, 'HTTP 302'],
        [{ status: 503 }, 'HTTP 503'],
        [{ status: 0 }, 'HTTP 0'],
        [{ status: '0' }, 'HTTP 0'],
      ];

      for (const [errorObj, expectedSubstring] of statusOnlyErrors) {
        rateApi.setRateClientForTests(
          makeCompareClient(() => ({
            data: null,
            error: errorObj,
            count: null,
            status: 200,
          }))
        );
        await assert.rejects(
          () => readUniqueCompareMaster('peer'),
          (err: unknown) =>
            err instanceof rateApi.RateDataUnavailableError &&
            err.message.includes(expectedSubstring),
          `error.status must be surfaced in RateDataUnavailableError (${expectedSubstring})`
        );
      }

      // Throwing getters on error.message / error.status must throw RateDataUnavailableError,
      // never an unhandled raw Error.
      for (const hostileError of [
        makeThrowingGetterObject('message'),
        makeThrowingGetterObject('status', { message: 'ok' }),
        makeRevokedProxy(),
      ]) {
        rateApi.setRateClientForTests(
          makeCompareClient(() => ({
            data: null,
            error: hostileError,
            count: null,
            status: 200,
          }))
        );
        await assert.rejects(
          () => readUniqueCompareMaster('peer'),
          (err: unknown) => err instanceof rateApi.RateDataUnavailableError
        );
      }
    });
  });

  describe('readUniqueCompareMaster: exact count validation on alias query & null count on sibling query', () => {
    it('rejects invalid or data-inconsistent exact count on alias query', async () => {
      const { readUniqueCompareMaster } = compareSelection;
      const validRow = { slug: 'peer-128gb', model_key: 'brand:peer:128gb' };

      const badCountCases: Array<
        [string, { data: unknown[]; count: unknown }]
      > = [
        ['count: null with empty data', { data: [], count: null }],
        ['count: null with row', { data: [validRow], count: null }],
        ['count: undefined with empty data', { data: [], count: undefined }],
        ['count: undefined with row', { data: [validRow], count: undefined }],
        ['count: "1" string', { data: [validRow], count: '1' }],
        ['count: -0', { data: [], count: -0 }],
        ['count: -1', { data: [], count: -1 }],
        ['count: 1.5', { data: [validRow], count: 1.5 }],
        ['count: NaN', { data: [], count: Number.NaN }],
        [
          'count: Infinity',
          { data: [validRow], count: Number.POSITIVE_INFINITY },
        ],
        [
          'count: unsafe integer',
          { data: [validRow], count: Number.MAX_SAFE_INTEGER + 1 },
        ],
        ['inconsistent count: 1 with data: []', { data: [], count: 1 }],
        ['inconsistent count: 2 with data: []', { data: [], count: 2 }],
        ['inconsistent count: 0 with 1 row', { data: [validRow], count: 0 }],
        [
          'inconsistent count: 1 with 2 rows',
          {
            data: [
              validRow,
              { slug: 'peer-256gb', model_key: 'brand:peer:256gb' },
            ],
            count: 1,
          },
        ],
      ];

      for (const [label, payload] of badCountCases) {
        rateApi.setRateClientForTests(
          makeCompareClient(() => ({
            data: payload.data,
            error: null,
            count: payload.count,
            status: 200,
          }))
        );
        await assert.rejects(
          () => readUniqueCompareMaster('peer'),
          (err: unknown) => err instanceof rateApi.RateDataUnavailableError,
          `alias query must reject ${label}`
        );
      }
    });

    it('accepts consistent alias counts (0, 1, 2+) and preserves count: null on sibling query', async () => {
      const { readUniqueCompareMaster } = compareSelection;

      // Genuine miss: count: 0, data: []
      rateApi.setRateClientForTests(
        makeCompareClient(() => ({
          data: [],
          error: null,
          count: 0,
          status: 200,
        }))
      );
      assert.equal(await readUniqueCompareMaster('missing'), null);

      // Legitimately ambiguous alias: count: 2 with limit(1) -> 1 valid row
      rateApi.setRateClientForTests(
        makeCompareClient(() => ({
          data: [{ slug: 'acme-128gb', model_key: 'brand:acme:128gb' }],
          error: null,
          count: 2,
          status: 200,
        }))
      );
      assert.equal(await readUniqueCompareMaster('acme'), null);

      // Unique alias (count: 1) + sibling query returning count: null and [] -> resolves slug
      rateApi.setRateClientForTests(
        makeCompareClient((meta) => {
          if (meta.regexFilters.has('slug')) {
            return {
              data: [{ slug: 'peer-128gb', model_key: 'brand:peer:128gb' }],
              error: null,
              count: 1,
              status: 200,
            };
          }
          return {
            data: [],
            error: null,
            count: null,
            status: 200,
          };
        })
      );
      assert.equal(await readUniqueCompareMaster('peer'), 'peer-128gb');

      // Unique alias + sibling query returning count: null and valid sibling -> null
      rateApi.setRateClientForTests(
        makeCompareClient((meta) => {
          if (meta.regexFilters.has('slug')) {
            return {
              data: [{ slug: 'peer-128gb', model_key: 'brand:peer:128gb' }],
              error: null,
              count: 1,
              status: 200,
            };
          }
          return {
            data: [{ slug: 'peer-256gb' }],
            error: null,
            count: null,
            status: 200,
          };
        })
      );
      assert.equal(await readUniqueCompareMaster('peer'), null);

      // Overlong but structurally valid master slug (> 120 chars, <= 256) stays null (not crash)
      const longAlias = 'a'.repeat(118);
      rateApi.setRateClientForTests(
        makeCompareClient(() => ({
          data: [{ slug: `${longAlias}-128gb`, model_key: 'brand:long:128gb' }],
          error: null,
          count: 1,
          status: 200,
        }))
      );
      assert.equal(await readUniqueCompareMaster(longAlias), null);

      // Null-prototype envelopes and rows work cleanly
      rateApi.setRateClientForTests(
        makeCompareClient((meta) => {
          if (meta.regexFilters.has('slug')) {
            return Object.assign(Object.create(null), {
              data: [
                Object.assign(Object.create(null), {
                  slug: 'peer-128gb',
                  model_key: 'brand:peer:128gb',
                }),
              ],
              error: null,
              count: 1,
              status: 200,
            });
          }
          return Object.assign(Object.create(null), {
            data: [],
            error: null,
            count: null,
            status: 200,
          });
        })
      );
      assert.equal(await readUniqueCompareMaster('peer'), 'peer-128gb');
    });
  });

  describe('readUniqueCompareMaster: sparse arrays, throwing index getters, non-plain rows, and corrupted slug/model_key', () => {
    it('fails closed on sparse holes, throwing index getters, non-plain rows, and corrupted alias rows without probing huge sparse arrays', async () => {
      const { readUniqueCompareMaster } = compareSelection;

      class SubArray extends Array<unknown> {}
      const subArr = new SubArray({
        slug: 'peer-128gb',
        model_key: 'brand:peer:128gb',
      });

      const holeAfterIndex = new Array<unknown>(2);
      holeAfterIndex[1] = {
        slug: 'peer-128gb',
        model_key: 'brand:peer:128gb',
      };

      const bigSparse = makeHoleWatchedSparseArray(10_000_000);

      const corruptedAliasPayloads: Array<
        [string, { data: unknown; count: number }]
      > = [
        ['sparse hole new Array(1)', { data: new Array(1), count: 1 }],
        ['sparse hole at index 0', { data: holeAfterIndex, count: 2 }],
        [
          'huge sparse array [1e7]',
          { data: bigSparse.array, count: 10_000_000 },
        ],
        [
          'throwing enumerable index getter',
          { data: makeThrowingIndexArray(true), count: 1 },
        ],
        [
          'throwing non-enumerable index getter',
          { data: makeThrowingIndexArray(false), count: 1 },
        ],
        ['subclassed Array', { data: subArr, count: 1 }],
        ['non-plain row null', { data: [null], count: 1 }],
        ['non-plain row primitive', { data: ['peer-128gb'], count: 1 }],
        ['non-plain row Date', { data: [new Date()], count: 1 }],
        ['non-plain row Array', { data: [[]], count: 1 }],
        [
          'prototype-delegated row',
          {
            data: [
              Object.create({
                slug: 'peer-128gb',
                model_key: 'brand:peer:128gb',
              }),
            ],
            count: 1,
          },
        ],
        ['revoked Proxy row', { data: [makeRevokedProxy()], count: 1 }],
        [
          'row with own __proto__',
          {
            data: [
              JSON.parse(
                '{"slug":"peer-128gb","model_key":"brand:peer:128gb","__proto__":{"p":1}}'
              ),
            ],
            count: 1,
          },
        ],
        [
          'corrupted slug: null',
          { data: [{ slug: null, model_key: 'brand:peer:128gb' }], count: 1 },
        ],
        [
          'corrupted slug: empty',
          { data: [{ slug: '', model_key: 'brand:peer:128gb' }], count: 1 },
        ],
        [
          'corrupted slug: spaces',
          {
            data: [{ slug: 'bad slug', model_key: 'brand:peer:128gb' }],
            count: 1,
          },
        ],
        [
          'corrupted slug: path traversal',
          {
            data: [{ slug: '../escape', model_key: 'brand:peer:128gb' }],
            count: 1,
          },
        ],
        [
          'corrupted slug: control char',
          {
            data: [{ slug: 'peer\n128gb', model_key: 'brand:peer:128gb' }],
            count: 1,
          },
        ],
        [
          'corrupted slug: lone surrogate',
          {
            data: [{ slug: 'peer\uD800', model_key: 'brand:peer:128gb' }],
            count: 1,
          },
        ],
        [
          'corrupted slug: __proto__',
          {
            data: [{ slug: '__proto__', model_key: 'brand:peer:128gb' }],
            count: 1,
          },
        ],
        [
          'throwing getter on alias row.slug',
          {
            data: [
              makeThrowingGetterObject('slug', {
                model_key: 'brand:peer:128gb',
              }),
            ],
            count: 1,
          },
        ],
        [
          'corrupted model_key: missing',
          { data: [{ slug: 'peer-128gb' }], count: 1 },
        ],
        [
          'corrupted model_key: null',
          { data: [{ slug: 'peer-128gb', model_key: null }], count: 1 },
        ],
        [
          'corrupted model_key: empty',
          { data: [{ slug: 'peer-128gb', model_key: '' }], count: 1 },
        ],
        [
          'corrupted model_key: empty brand segment',
          {
            data: [{ slug: 'peer-128gb', model_key: ':peer:128gb' }],
            count: 1,
          },
        ],
        [
          'corrupted model_key: control char',
          {
            data: [{ slug: 'peer-128gb', model_key: 'brand:peer\n128gb' }],
            count: 1,
          },
        ],
        [
          'corrupted model_key: lone surrogate',
          {
            data: [{ slug: 'peer-128gb', model_key: 'brand:peer\uD800' }],
            count: 1,
          },
        ],
        [
          'throwing getter on alias row.model_key',
          {
            data: [
              makeThrowingGetterObject('model_key', { slug: 'peer-128gb' }),
            ],
            count: 1,
          },
        ],
        [
          'corrupted row even when count: 2',
          { data: [{ slug: null, model_key: null }], count: 2 },
        ],
      ];

      for (const [label, payload] of corruptedAliasPayloads) {
        rateApi.setRateClientForTests(
          makeCompareClient(() => ({
            data: payload.data,
            error: null,
            count: payload.count,
            status: 200,
          }))
        );
        await assert.rejects(
          () => readUniqueCompareMaster('peer'),
          (err: unknown) => err instanceof rateApi.RateDataUnavailableError,
          `alias query must fail closed on ${label}`
        );
      }

      assert.deepEqual(
        bigSparse.probedHoles,
        [],
        'huge sparse array validation must never probe holes'
      );
    });

    it('fails closed on sparse, throwing-getter, non-plain, or corrupted sibling rows instead of returning false-unique candidateSlug', async () => {
      const { readUniqueCompareMaster } = compareSelection;

      const bigSparse = makeHoleWatchedSparseArray(10_000_000);
      const holeSibling = new Array<unknown>(2);
      holeSibling[1] = { slug: 'peer-256gb' };

      const corruptedSiblings: Array<[string, unknown]> = [
        ['sparse hole new Array(1)', new Array(1)],
        ['sparse hole at index 0', holeSibling],
        ['huge sparse array [1e7]', bigSparse.array],
        ['throwing enumerable index getter', makeThrowingIndexArray(true)],
        ['throwing non-enumerable index getter', makeThrowingIndexArray(false)],
        ['non-plain row null', [null]],
        ['non-plain row string', ['peer-256gb']],
        ['non-plain row Date', [new Date()]],
        ['prototype-delegated row', [Object.create({ slug: 'peer-256gb' })]],
        ['revoked Proxy row', [makeRevokedProxy()]],
        [
          'row with own __proto__',
          [JSON.parse('{"slug":"peer-256gb","__proto__":{"p":1}}')],
        ],
        ['missing slug', [{}]],
        ['null slug', [{ slug: null }]],
        ['empty slug', [{ slug: '' }]],
        ['whitespace slug', [{ slug: '   ' }]],
        ['space in slug', [{ slug: 'peer 256gb' }]],
        ['control char in slug', [{ slug: 'peer\n256gb' }]],
        ['lone surrogate in slug', [{ slug: 'peer\uD800' }]],
        ['__proto__ slug', [{ slug: '__proto__' }]],
        ['throwing getter on sibling.slug', [makeThrowingGetterObject('slug')]],
      ];

      for (const [label, siblingData] of corruptedSiblings) {
        rateApi.setRateClientForTests(
          makeCompareClient((meta) => {
            if (meta.regexFilters.has('slug')) {
              return {
                data: [{ slug: 'peer-128gb', model_key: 'brand:peer:128gb' }],
                error: null,
                count: 1,
                status: 200,
              };
            }
            return {
              data: siblingData,
              error: null,
              count: null,
              status: 200,
            };
          })
        );
        await assert.rejects(
          () => readUniqueCompareMaster('peer'),
          (err: unknown) => err instanceof rateApi.RateDataUnavailableError,
          `sibling query must fail closed on ${label}`
        );
      }

      assert.deepEqual(
        bigSparse.probedHoles,
        [],
        'sibling sparse array validation must never probe holes'
      );

      // Array.prototype[0] pollution must NOT fill a sparse hole
      const hadProtoZero = Object.prototype.hasOwnProperty.call(
        Array.prototype,
        0
      );
      const prevProtoZero = Object.getOwnPropertyDescriptor(Array.prototype, 0);
      try {
        Object.defineProperty(Array.prototype, 0, {
          value: { slug: 'peer-256gb', model_key: 'brand:peer:256gb' },
          configurable: true,
          writable: true,
        });
        rateApi.setRateClientForTests(
          makeCompareClient((meta) => {
            if (meta.regexFilters.has('slug')) {
              return {
                data: [{ slug: 'peer-128gb', model_key: 'brand:peer:128gb' }],
                error: null,
                count: 1,
                status: 200,
              };
            }
            return {
              data: new Array(1),
              error: null,
              count: null,
              status: 200,
            };
          })
        );
        await assert.rejects(
          () => readUniqueCompareMaster('peer'),
          (err: unknown) => err instanceof rateApi.RateDataUnavailableError
        );
      } finally {
        if (hadProtoZero && prevProtoZero) {
          Object.defineProperty(Array.prototype, 0, prevProtoZero);
        } else {
          delete (Array.prototype as unknown as Record<number, unknown>)[0];
        }
      }
    });

    it('never poisons the 1800s rate-compare-bare-alias Data Cache on 1xx/205/3xx, count mismatch, or corrupted sibling arrays and recovers cleanly', async () => {
      const { getRequestedComparison } = compareSelection;
      const prevItemModel = process.env.RATE_ITEM_MODEL;
      delete process.env.RATE_ITEM_MODEL;

      const peerRow = {
        id: 'peer-128gb',
        slug: 'peer-128gb',
        name: 'Peer 128GB',
        model_key: 'brand:peer:128gb',
        status: 'published',
        metadata: { category_slug: 'smartphones' },
      };

      const failurePhases: Array<
        | 'alias_103'
        | 'alias_205'
        | 'alias_304'
        | 'alias_count_mismatch'
        | 'sibling_sparse'
        | 'sibling_throwing_getter'
        | 'sibling_corrupt_row'
      > = [
        'alias_103',
        'alias_205',
        'alias_304',
        'alias_count_mismatch',
        'sibling_sparse',
        'sibling_throwing_getter',
        'sibling_corrupt_row',
      ];

      try {
        await withSupabaseEnvConfigured(async () => {
          await withStubIncrementalCache(async (trace) => {
            let phase: (typeof failurePhases)[number] | 'healthy' = 'alias_103';

            rateApi.setRateClientForTests(
              makeCompareClient((meta) => {
                if (meta.table === 'categories') {
                  return { data: [], error: null, status: 200 };
                }
                if (meta.table === 'items') {
                  return {
                    data: null,
                    error: {
                      code: 'PGRST205',
                      message: 'Item table unavailable',
                    },
                    status: 404,
                  };
                }
                const inSlugs = meta.inFilters.get('slug');
                if (inSlugs) {
                  const matched = inSlugs.includes('peer-128gb')
                    ? [peerRow]
                    : [];
                  return { data: matched, error: null, status: 200 };
                }
                if (meta.regexFilters.has('slug')) {
                  if (phase === 'alias_103') {
                    return { data: [], error: null, count: 0, status: 103 };
                  }
                  if (phase === 'alias_205') {
                    return { data: [], error: null, count: 0, status: 205 };
                  }
                  if (phase === 'alias_304') {
                    return { data: [], error: null, count: 0, status: 304 };
                  }
                  if (phase === 'alias_count_mismatch') {
                    return { data: [], error: null, count: 1, status: 200 };
                  }
                  return {
                    data: [
                      { slug: 'peer-128gb', model_key: 'brand:peer:128gb' },
                    ],
                    error: null,
                    count: 1,
                    status: 200,
                  };
                }
                if (meta.regexFilters.has('model_key')) {
                  if (phase === 'sibling_sparse') {
                    return {
                      data: new Array(1),
                      error: null,
                      count: null,
                      status: 200,
                    };
                  }
                  if (phase === 'sibling_throwing_getter') {
                    return {
                      data: makeThrowingIndexArray(true),
                      error: null,
                      count: null,
                      status: 200,
                    };
                  }
                  if (phase === 'sibling_corrupt_row') {
                    return {
                      data: [{ slug: null }],
                      error: null,
                      count: null,
                      status: 200,
                    };
                  }
                  return { data: [], error: null, count: null, status: 200 };
                }
                return { data: [], error: null, status: 200 };
              })
            );

            await withQuietConsole(async () => {
              for (const nextPhase of failurePhases) {
                phase = nextPhase;
                const res = await getRequestedComparison(['peer'], {});
                assert.deepEqual(
                  res.products,
                  [],
                  `phase ${nextPhase} must degrade safely without false-unique recovery`
                );
                assert.equal(
                  trace.sets.some((entry) =>
                    entry.cacheKey.includes('rate-compare-bare-alias')
                  ),
                  false,
                  `phase ${nextPhase} must NOT poison rate-compare-bare-alias Data Cache`
                );
              }
            });

            // Once upstream recovers, alias resolves and caches cleanly
            phase = 'healthy';
            const recovered = await getRequestedComparison(['peer'], {});
            assert.deepEqual(
              recovered.products.map((row) => row.slug),
              ['peer-128gb']
            );
            const aliasWrites = trace.sets.filter((entry) =>
              entry.cacheKey.includes('rate-compare-bare-alias')
            );
            assert.equal(aliasWrites.length, 1);
            assert.equal(aliasWrites[0]?.value, 'peer-128gb');
          });
        });
      } finally {
        if (prevItemModel === undefined) delete process.env.RATE_ITEM_MODEL;
        else process.env.RATE_ITEM_MODEL = prevItemModel;
      }
    });
  });
});
