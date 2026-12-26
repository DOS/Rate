import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import type { RateSchemaClient } from '@/lib/rate-api';

Object.assign(globalThis, { AsyncLocalStorage });

type IsrGuardsModule = typeof import('@/lib/isr-guards');
type RateApiModule = typeof import('@/lib/rate-api');
type ServerRateIndexModule = typeof import('../index');

let isRateDataUnavailableError!: IsrGuardsModule['isRateDataUnavailableError'];
let isSupabaseEnvConfigured!: IsrGuardsModule['isSupabaseEnvConfigured'];
let resetRateClientForTests!: RateApiModule['resetRateClientForTests'];
let setRateClientForTests!: RateApiModule['setRateClientForTests'];
let serverRate!: ServerRateIndexModule;

before(async () => {
  ({ isRateDataUnavailableError, isSupabaseEnvConfigured } =
    await import('@/lib/isr-guards'));
  ({ resetRateClientForTests, setRateClientForTests } =
    await import('@/lib/rate-api'));
  serverRate = await import('../index');
});

afterEach(() => {
  setRateClientForTests(null);
  resetRateClientForTests();
});

class CustomEnvelope {
  data: unknown = [];
  error: unknown = null;
  status = 200;
}

class CustomRow {
  id = 'row-custom-1';
  slug = 'smartphones';
}

class SubArray extends Array<unknown> {}

class FakePostgrestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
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

async function withSupabaseEnvConfigured(
  fn: () => Promise<void>
): Promise<void> {
  if (isSupabaseEnvConfigured()) {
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

function makeOwnProtoRecord(
  base: Record<string, unknown> = {}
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

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingOwnKeysProxy<T extends object>(target: T): T {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('hostile ownKeys trap');
    },
  });
}

function makeThrowingPrototypeProxy<T extends object>(target: T): T {
  return new Proxy(target, {
    getPrototypeOf() {
      throw new Error('hostile getPrototypeOf trap');
    },
  });
}

function makeThrowingLengthArray(): unknown[] {
  return new Proxy([{ id: 'row-1' }], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        throw new Error('hostile length getter');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function makeFakeLengthArray(fakeLength: unknown): unknown[] {
  return new Proxy([{ id: 'row-1' }], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        return fakeLength;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function makeThrowingDescriptorArray(): unknown[] {
  return new Proxy([{ id: 'row-1' }], {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === '0') {
        throw new Error('hostile descriptor trap');
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

function makeThrowingIndexArray(): unknown[] {
  const arr: unknown[] = [{ id: 'row-1' }];
  Object.defineProperty(arr, '1', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('throwing index 1 getter');
    },
  });
  arr.length = 2;
  return arr;
}

function makeNonEnumerableIndexArray(): unknown[] {
  const arr: unknown[] = [];
  Object.defineProperty(arr, '0', {
    value: { id: 'hidden-row' },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  arr.length = 1;
  return arr;
}

function makeOwnProtoArray(): unknown[] {
  const arr: unknown[] = [{ id: 'row-1' }];
  Object.defineProperty(arr, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return arr;
}

function makeClient(handler: (table: string) => unknown): RateSchemaClient {
  return {
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        is: () => builder,
        gt: () => builder,
        neq: () => builder,
        in: () => builder,
        order: () => builder,
        limit: () => builder,
        range: () => builder,
        then(
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null
        ) {
          return Promise.resolve()
            .then(() => handler(table))
            .then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  } as unknown as RateSchemaClient;
}

describe('Wave 140: server/rate/index.ts envelope hardening (DOS/Rate#5269)', () => {
  it('fails closed on 1xx, 205, 3xx, and 429 statuses (error-less and paired with PGRST205)', () => {
    const { validateRatePostgrestListEnvelope } = serverRate;

    const nonActionableStatuses: ReadonlyArray<number | string> = [
      100,
      101,
      102,
      103,
      205,
      300,
      301,
      302,
      304,
      307,
      308,
      429,
      '100',
      '103',
      '205',
      '301',
      '304',
      '429',
    ];

    for (const rawStatus of nonActionableStatuses) {
      const expectedNum = Number(rawStatus);

      // Error-less envelope must fail closed with isServerStatusFailure: true
      const errorless = validateRatePostgrestListEnvelope({
        data: [],
        error: null,
        status: rawStatus,
      });
      assert.equal(
        errorless.ok,
        false,
        `error-less status=${String(rawStatus)} must fail`
      );
      if (!errorless.ok) {
        assert.equal(errorless.status, expectedNum);
        assert.equal(errorless.isServerStatusFailure, true);
        assert.ok(errorless.error instanceof Error);
        assert.match(
          errorless.error.message,
          new RegExp(`HTTP ${expectedNum}`)
        );
      }

      // Paired with PGRST205 on envelope status must never bypass missing-schema guard
      const pgrstPayload = {
        code: 'PGRST205',
        message: 'Could not find the table',
      };
      const masked = validateRatePostgrestListEnvelope({
        data: null,
        error: pgrstPayload,
        status: rawStatus,
      });
      assert.equal(
        masked.ok,
        false,
        `PGRST205 + status=${String(rawStatus)} must fail`
      );
      if (!masked.ok) {
        assert.equal(masked.status, expectedNum);
        assert.equal(masked.isServerStatusFailure, true);
        assert.equal(masked.error, pgrstPayload);
      }

      // Paired with PGRST205 on error.status alongside HTTP 404 must also mark server failure
      const nestedMasked = validateRatePostgrestListEnvelope({
        data: null,
        error: {
          code: 'PGRST205',
          message: 'Could not find the table',
          status: rawStatus,
        },
        status: 404,
      });
      assert.equal(
        nestedMasked.ok,
        false,
        `PGRST205 + error.status=${String(rawStatus)} must fail`
      );
      if (!nestedMasked.ok) {
        assert.equal(nestedMasked.status, 404);
        assert.equal(nestedMasked.isServerStatusFailure, true);
      }
    }
  });

  it('rejects -0 instead of matching === 0 on both envelope status and error.status', () => {
    const { validateRatePostgrestListEnvelope } = serverRate;

    const negZeroEmpty = validateRatePostgrestListEnvelope({
      data: [],
      error: null,
      status: -0,
    });
    assert.equal(negZeroEmpty.ok, false);
    if (!negZeroEmpty.ok) {
      assert.equal(negZeroEmpty.status, null);
      assert.equal(negZeroEmpty.isServerStatusFailure, true);
      assert.ok(negZeroEmpty.error instanceof Error);
      assert.match(negZeroEmpty.error.message, /Invalid PostgREST HTTP status/);
    }

    const negZeroPgrst = validateRatePostgrestListEnvelope({
      data: null,
      error: { code: 'PGRST205', message: 'Could not find the table' },
      status: -0,
    });
    assert.equal(negZeroPgrst.ok, false);
    if (!negZeroPgrst.ok) {
      assert.equal(negZeroPgrst.status, null);
      assert.equal(negZeroPgrst.isServerStatusFailure, true);
      assert.ok(negZeroPgrst.error instanceof Error);
      assert.match(negZeroPgrst.error.message, /Invalid PostgREST HTTP status/);
    }

    const negZeroOnError = validateRatePostgrestListEnvelope({
      data: null,
      error: {
        code: 'PGRST205',
        message: 'Could not find the table',
        status: -0,
      },
      status: 404,
    });
    assert.equal(negZeroOnError.ok, false);
    if (!negZeroOnError.ok) {
      assert.equal(negZeroOnError.isServerStatusFailure, true);
    }

    // Positive +0 still reports transport failure with status: 0
    const posZero = validateRatePostgrestListEnvelope({
      data: [],
      error: null,
      status: 0,
    });
    assert.equal(posZero.ok, false);
    if (!posZero.ok) {
      assert.equal(posZero.status, 0);
      assert.equal(posZero.isServerStatusFailure, true);
    }
  });

  it('rejects control characters, lone UTF-16 surrogates, and malformed numeric strings in parseEnvelopeHttpStatus', () => {
    const { validateRatePostgrestListEnvelope } = serverRate;

    const malformedStatuses: ReadonlyArray<{
      readonly label: string;
      readonly value: unknown;
    }> = [
      { label: 'LF trailing', value: '200\n' },
      { label: 'LF leading', value: '\n200' },
      { label: 'CR trailing', value: '200\r' },
      { label: 'CRLF', value: '200\r\n' },
      { label: 'TAB leading', value: '\t200' },
      { label: 'VTAB leading', value: '\v200' },
      { label: 'FF trailing', value: '200\f' },
      { label: 'NUL leading', value: '\x00200' },
      { label: 'NUL trailing', value: '200\x00' },
      { label: 'US control char', value: '200\x1f' },
      { label: 'DEL control char', value: '200\x7f' },
      { label: 'C1 NEL control char', value: '200\u0085' },
      { label: 'lone high surrogate trailing', value: '200\uD800' },
      { label: 'lone high surrogate leading', value: '\uD800200' },
      { label: 'lone low surrogate trailing', value: '200\uDC00' },
      { label: 'lone low surrogate leading', value: '\uDC00200' },
      { label: 'reversed surrogate pair', value: '200\uDC00\uD800' },
      { label: 'NBSP padding', value: '\u00A0200' },
      { label: 'BOM prefix', value: '\uFEFF200' },
      { label: 'line separator', value: '\u2028200' },
      { label: 'paragraph separator', value: '\u2029200' },
      { label: 'string zero', value: '0' },
      { label: 'string negative zero', value: '-0' },
      { label: 'plus prefix', value: '+200' },
      { label: 'minus prefix', value: '-200' },
      { label: 'leading zero 4 digits', value: '0200' },
      { label: 'decimal string', value: '200.0' },
      { label: 'hex string', value: '0xC8' },
      { label: 'scientific notation', value: '2e2' },
      { label: 'below 100 string', value: '099' },
      { label: '600 string', value: '600' },
      { label: 'overlong padded string', value: `${' '.repeat(20)}200` },
      { label: 'empty string', value: '' },
      { label: 'whitespace-only string', value: '   ' },
      { label: 'boxed Number', value: new Number(200) },
      { label: 'boxed String', value: new String('200') },
      { label: 'coercible valueOf object', value: { valueOf: () => 200 } },
      { label: 'boolean true', value: true },
      { label: 'Infinity', value: Number.POSITIVE_INFINITY },
      { label: '-Infinity', value: Number.NEGATIVE_INFINITY },
    ];

    for (const tc of malformedStatuses) {
      const topRes = validateRatePostgrestListEnvelope({
        data: [],
        error: null,
        status: tc.value,
      });
      assert.equal(
        topRes.ok,
        false,
        `top-level status ${tc.label} must be rejected`
      );
      if (!topRes.ok) {
        assert.equal(topRes.status, null);
        assert.equal(topRes.isServerStatusFailure, true);
      }

      const errRes = validateRatePostgrestListEnvelope({
        data: null,
        error: {
          code: 'PGRST205',
          message: 'Could not find the table',
          status: tc.value,
        },
        status: 404,
      });
      assert.equal(errRes.ok, false, `error.status ${tc.label} must fail`);
      if (!errRes.ok) {
        assert.equal(
          errRes.isServerStatusFailure,
          true,
          `error.status ${tc.label} must mark isServerStatusFailure=true`
        );
      }
    }
  });

  it('rejects non-plain, own __proto__, sparse, and proxy-hostile envelopes, errors, and rawData arrays', () => {
    const { validateRatePostgrestListEnvelope } = serverRate;

    const malformedEnvelopes: ReadonlyArray<{
      readonly label: string;
      readonly value: unknown;
    }> = [
      {
        label: 'Date envelope',
        value: Object.assign(new Date(), {
          data: [],
          error: null,
          status: 200,
        }),
      },
      {
        label: 'Map envelope',
        value: Object.assign(new Map(), {
          data: [],
          error: null,
          status: 200,
        }),
      },
      {
        label: 'Set envelope',
        value: Object.assign(new Set(), {
          data: [],
          error: null,
          status: 200,
        }),
      },
      {
        label: 'RegExp envelope',
        value: Object.assign(/rate/, {
          data: [],
          error: null,
          status: 200,
        }),
      },
      {
        label: 'Error envelope',
        value: Object.assign(new Error('nope'), {
          data: [],
          error: null,
          status: 200,
        }),
      },
      { label: 'custom class envelope', value: new CustomEnvelope() },
      {
        label: 'own __proto__ envelope via defineProperty',
        value: makeOwnProtoRecord({ data: [], error: null, status: 200 }),
      },
      {
        label: 'own __proto__ envelope via JSON.parse',
        value: JSON.parse(
          '{"__proto__":{"polluted":true},"data":[],"error":null,"status":200}'
        ),
      },
      {
        label: 'revoked proxy envelope',
        value: makeRevokedProxy({ data: [], error: null, status: 200 }),
      },
      {
        label: 'throwing ownKeys proxy envelope',
        value: makeThrowingOwnKeysProxy({ data: [], error: null, status: 200 }),
      },
      {
        label: 'throwing getPrototypeOf proxy envelope',
        value: makeThrowingPrototypeProxy({
          data: [],
          error: null,
          status: 200,
        }),
      },
    ];

    for (const tc of malformedEnvelopes) {
      const res = validateRatePostgrestListEnvelope(tc.value);
      assert.equal(res.ok, false, `${tc.label} must fail`);
      if (!res.ok) {
        assert.equal(res.status, null);
        assert.equal(res.isServerStatusFailure, true);
      }
    }

    // Non-plain / hostile error objects paired with PGRST205 must mark isServerStatusFailure=true
    const hostileErrors: ReadonlyArray<{
      readonly label: string;
      readonly value: unknown;
    }> = [
      {
        label: 'Date error',
        value: Object.assign(new Date(), { code: 'PGRST205' }),
      },
      {
        label: 'Map error',
        value: Object.assign(new Map(), { code: 'PGRST205' }),
      },
      {
        label: 'Set error',
        value: Object.assign(new Set(), { code: 'PGRST205' }),
      },
      {
        label: 'RegExp error',
        value: Object.assign(/pgrst/, { code: 'PGRST205' }),
      },
      {
        label: 'Array error',
        value: Object.assign([], { code: 'PGRST205' }),
      },
      { label: 'primitive string error', value: 'PGRST205' },
      {
        label: 'own __proto__ error',
        value: makeOwnProtoRecord({ code: 'PGRST205' }),
      },
      {
        label: 'revoked proxy error',
        value: makeRevokedProxy({ code: 'PGRST205' }),
      },
      {
        label: 'throwing ownKeys proxy error',
        value: makeThrowingOwnKeysProxy({ code: 'PGRST205' }),
      },
    ];

    for (const tc of hostileErrors) {
      const res = validateRatePostgrestListEnvelope({
        data: null,
        error: tc.value,
        status: 404,
      });
      assert.equal(res.ok, false, `${tc.label} must fail`);
      if (!res.ok) {
        assert.equal(
          res.isServerStatusFailure,
          true,
          `${tc.label} must mark isServerStatusFailure=true`
        );
      }
    }

    // Sparse, non-plain, and proxy-hostile rawData arrays
    const sparseTrailing = new Array<unknown>(2);
    sparseTrailing[0] = { id: 'row-1' };

    const sparseLeading: unknown[] = [];
    sparseLeading[1] = { id: 'row-1' };

    const sparseMiddle = new Array<unknown>(3);
    sparseMiddle[0] = { id: 'row-1' };
    sparseMiddle[2] = { id: 'row-3' };

    const deletedHole: unknown[] = [{ id: 'row-1' }];
    delete deletedHole[0];

    const subArray = new SubArray();
    subArray.push({ id: 'row-1' });

    const hostileDataCases: ReadonlyArray<{
      readonly label: string;
      readonly data: unknown;
    }> = [
      { label: 'sparse all-holes length 2', data: new Array<unknown>(2) },
      { label: 'sparse trailing hole', data: sparseTrailing },
      { label: 'sparse leading hole', data: sparseLeading },
      { label: 'sparse middle hole', data: sparseMiddle },
      { label: 'deleted index hole', data: deletedHole },
      { label: 'huge sparse array 1e6', data: new Array<unknown>(1_000_000) },
      { label: 'Array subclass', data: subArray },
      { label: 'array with own __proto__', data: makeOwnProtoArray() },
      { label: 'revoked proxy array', data: makeRevokedProxy([{ id: '1' }]) },
      {
        label: 'throwing ownKeys proxy on empty array',
        data: makeThrowingOwnKeysProxy([]),
      },
      {
        label: 'throwing ownKeys proxy on populated array',
        data: makeThrowingOwnKeysProxy([{ id: '1' }]),
      },
      {
        label: 'throwing getPrototypeOf proxy array',
        data: makeThrowingPrototypeProxy([{ id: '1' }]),
      },
      { label: 'throwing length proxy', data: makeThrowingLengthArray() },
      { label: 'length -0 proxy', data: makeFakeLengthArray(-0) },
      { label: 'length NaN proxy', data: makeFakeLengthArray(Number.NaN) },
      { label: 'length -1 proxy', data: makeFakeLengthArray(-1) },
      { label: 'length 1.5 proxy', data: makeFakeLengthArray(1.5) },
      { label: 'length string proxy', data: makeFakeLengthArray('1') },
      {
        label: 'throwing descriptor trap proxy',
        data: makeThrowingDescriptorArray(),
      },
      { label: 'throwing index getter array', data: makeThrowingIndexArray() },
      {
        label: 'non-enumerable index 0 array',
        data: makeNonEnumerableIndexArray(),
      },
      { label: 'null row', data: [null] },
      { label: 'undefined row', data: [undefined] },
      { label: 'primitive string row', data: ['row'] },
      { label: 'primitive number row', data: [42] },
      { label: 'nested array row', data: [[]] },
      { label: 'Date row', data: [new Date()] },
      { label: 'Map row', data: [new Map()] },
      { label: 'Set row', data: [new Set()] },
      { label: 'RegExp row', data: [/rate/] },
      { label: 'Error row', data: [new Error('row')] },
      { label: 'custom class row', data: [new CustomRow()] },
      { label: 'prototype-delegated row', data: [Object.create({ id: '1' })] },
      {
        label: 'own __proto__ row',
        data: [makeOwnProtoRecord({ id: '1' })],
      },
      {
        label: 'revoked proxy row',
        data: [makeRevokedProxy({ id: '1' })],
      },
      {
        label: 'throwing ownKeys proxy row',
        data: [makeThrowingOwnKeysProxy({ id: '1' })],
      },
    ];

    for (const tc of hostileDataCases) {
      const res = validateRatePostgrestListEnvelope({
        data: tc.data,
        error: null,
        status: 200,
      });
      assert.equal(res.ok, false, `rawData ${tc.label} must fail`);
      if (!res.ok) {
        assert.equal(res.isServerStatusFailure, true);
      }
    }

    // TOCTOU proxy that returns a valid row once and throws on second access
    // cannot break downstream callers because validated data is materialized.
    let indexReads = 0;
    const toctouArray = new Proxy([{ id: 'row-1' }], {
      get(target, prop, receiver) {
        if (prop === '0') {
          indexReads += 1;
          if (indexReads > 1) {
            throw new Error('TOCTOU second read');
          }
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const toctouRes = validateRatePostgrestListEnvelope({
      data: toctouArray,
      error: null,
      status: 200,
    });
    assert.equal(toctouRes.ok, true);
    if (toctouRes.ok) {
      assert.deepEqual(toctouRes.data, [{ id: 'row-1' }]);
      assert.deepEqual(toctouRes.data[0], { id: 'row-1' });
    }
  });

  it('preserves valid 200/206 list responses, null-prototype records, and genuine 404 PGRST205 errors', () => {
    const { validateRatePostgrestListEnvelope } = serverRate;

    for (const status of [200, 206, '200', ' 206 ', undefined] as const) {
      const nullProtoRow = Object.assign(Object.create(null), {
        id: 'row-null-proto',
        slug: 'smartphones',
      });
      const nullProtoEnv = Object.assign(Object.create(null), {
        data: [nullProtoRow],
        error: null,
        ...(status !== undefined ? { status } : {}),
      });
      const res = validateRatePostgrestListEnvelope(nullProtoEnv);
      assert.equal(
        res.ok,
        true,
        `valid envelope with status=${String(status)} must pass`
      );
      if (res.ok) {
        assert.equal(res.data.length, 1);
        assert.equal(
          res.status,
          status === undefined ? null : Number(String(status).trim())
        );
      }
    }

    // Genuine Error/PostgrestError subclass with 404 PGRST205 keeps isServerStatusFailure: false
    const errInstance = new FakePostgrestError(
      'PGRST205',
      'Could not find the table'
    );
    const genuine404 = validateRatePostgrestListEnvelope({
      data: null,
      error: errInstance,
      status: 404,
    });
    assert.equal(genuine404.ok, false);
    if (!genuine404.ok) {
      assert.equal(genuine404.status, 404);
      assert.equal(genuine404.isServerStatusFailure, false);
      assert.equal(genuine404.error, errInstance);
    }
  });

  it('prevents 1xx/205/3xx/429/-0/malformed/sparse envelopes from poisoning Next.js Data Cache or bypassing missing-schema guards', async () => {
    const {
      getCachedHomeExpertMasterProducts,
      getCachedPopulatedCategorySlugs,
      getCachedPopulatedCategorySlugsStrict,
    } = serverRate;

    const poisoningCases: ReadonlyArray<{
      readonly label: string;
      readonly build: () => unknown;
    }> = [
      {
        label: 'error-less HTTP 100',
        build: () => ({ data: [], error: null, status: 100 }),
      },
      {
        label: 'error-less HTTP 205',
        build: () => ({ data: [], error: null, status: 205 }),
      },
      {
        label: 'error-less HTTP 304',
        build: () => ({ data: [], error: null, status: 304 }),
      },
      {
        label: 'error-less HTTP 429',
        build: () => ({ data: [], error: null, status: 429 }),
      },
      {
        label: 'status -0',
        build: () => ({ data: [], error: null, status: -0 }),
      },
      {
        label: 'control-char status "200\\n"',
        build: () => ({ data: [], error: null, status: '200\n' }),
      },
      {
        label: 'lone-surrogate status "200\\uD800"',
        build: () => ({ data: [], error: null, status: '200\uD800' }),
      },
      {
        label: 'PGRST205 on HTTP 100',
        build: () => ({
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 100,
        }),
      },
      {
        label: 'PGRST205 on HTTP 205',
        build: () => ({
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 205,
        }),
      },
      {
        label: 'PGRST205 on HTTP 304',
        build: () => ({
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 304,
        }),
      },
      {
        label: 'PGRST205 on HTTP 429',
        build: () => ({
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 429,
        }),
      },
      {
        label: 'PGRST205 on status -0',
        build: () => ({
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: -0,
        }),
      },
      {
        label: 'PGRST205 with error.status 429 on HTTP 404',
        build: () => ({
          data: null,
          error: {
            code: 'PGRST205',
            message: 'Could not find the table',
            status: 429,
          },
          status: 404,
        }),
      },
      {
        label: 'PGRST205 with error.status 205 on HTTP 404',
        build: () => ({
          data: null,
          error: {
            code: 'PGRST205',
            message: 'Could not find the table',
            status: 205,
          },
          status: 404,
        }),
      },
      {
        label: 'PGRST205 with error.status "200\\n" on HTTP 404',
        build: () => ({
          data: null,
          error: {
            code: 'PGRST205',
            message: 'Could not find the table',
            status: '200\n',
          },
          status: 404,
        }),
      },
      {
        label: 'sparse rawData on HTTP 200',
        build: () => {
          const sparse = new Array<unknown>(2);
          sparse[0] = { id: 'cat-1', slug: 'smartphones' };
          return { data: sparse, error: null, status: 200 };
        },
      },
      {
        label: 'non-plain own __proto__ envelope',
        build: () => makeOwnProtoRecord({ data: [], error: null, status: 200 }),
      },
      {
        label: 'throwing ownKeys proxy rawData',
        build: () => ({
          data: makeThrowingOwnKeysProxy([]),
          error: null,
          status: 200,
        }),
      },
      {
        label: 'non-plain row inside rawData',
        build: () => ({
          data: [new CustomRow()],
          error: null,
          status: 200,
        }),
      },
    ];

    await withSupabaseEnvConfigured(async () => {
      for (const tc of poisoningCases) {
        await withStubIncrementalCache(async (trace) => {
          setRateClientForTests(
            makeClient((table) => {
              if (table === 'categories') {
                return tc.build();
              }
              return tc.build();
            })
          );

          await assert.rejects(
            () => getCachedHomeExpertMasterProducts(19),
            (err: unknown) => isRateDataUnavailableError(err),
            `getCachedHomeExpertMasterProducts must reject on ${tc.label}`
          );
          await assert.rejects(
            () => getCachedPopulatedCategorySlugsStrict(),
            (err: unknown) => isRateDataUnavailableError(err),
            `getCachedPopulatedCategorySlugsStrict must reject on ${tc.label}`
          );
          assert.deepEqual(
            await getCachedPopulatedCategorySlugs(),
            [],
            `getCachedPopulatedCategorySlugs must fail open without caching on ${tc.label}`
          );
          assert.equal(
            trace.sets.length,
            0,
            `Data Cache must NOT be poisoned on ${tc.label}`
          );
        });
      }

      // Recovery after transient HTTP 205/304/429 into healthy HTTP 200 caches cleanly
      await withStubIncrementalCache(async (trace) => {
        let phase: '205' | '304' | '429' | 'healthy' = '205';
        setRateClientForTests(
          makeClient((table) => {
            if (phase !== 'healthy') {
              return { data: [], error: null, status: Number(phase) };
            }
            if (table === 'categories') {
              return {
                data: [{ id: 'cat-1', slug: 'smartphones', display_order: 1 }],
                error: null,
                status: 200,
              };
            }
            return { data: [{ id: 'm-1' }], error: null, status: 200 };
          })
        );

        for (const badPhase of ['205', '304', '429'] as const) {
          phase = badPhase;
          await assert.rejects(
            () => getCachedPopulatedCategorySlugsStrict(),
            (err: unknown) => isRateDataUnavailableError(err)
          );
          assert.equal(trace.sets.length, 0);
        }

        phase = 'healthy';
        assert.deepEqual(await getCachedPopulatedCategorySlugsStrict(), [
          'smartphones',
        ]);
        assert.equal(trace.sets.length, 1);
        assert.deepEqual(trace.sets[0]?.value, ['smartphones']);
      });
    });
  });
});
