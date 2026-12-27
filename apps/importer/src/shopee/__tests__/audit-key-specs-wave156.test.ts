/**
 * Wave 156 hardening tests for `audit-key-specs.ts` (DOS/Rate#5483):
 * - PostgREST read-envelope, HTTP status, nested `error.status`, `awaitQueryResult`, and
 *   iterative row-copy validation in `readAll` / `validatePostgrestReadEnvelope`
 * - Strict own-property, write-only, and own-`__proto__` readers in `str`, `readRuleMasters`,
 *   and `readGapListings` (including required ID checks, chunk membership, and `masterIds` dedupe)
 * - Hardened `parseArgs` and `runKeySpecAudit` Date validation
 * - Injectable env and client validation in `resolveAuditKeySpecsEnv` and
 *   `createRateSupabaseClientFromEnv`
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  awaitQueryResult,
  createRateSupabaseClientFromEnv,
  MAX_PAGES,
  PAGE_SIZE,
  parseArgs,
  readAll,
  readGapListings,
  readRuleMasters,
  resolveAuditKeySpecsEnv,
  runKeySpecAudit,
  str,
  validatePostgrestReadEnvelope,
} from '../jobs/audit-key-specs.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

const VALID_URL = 'https://example.supabase.co';
const VALID_KEY = 'sb_secret_wave156_fixture_key_01';

function makeStaticClient(
  handler: (
    table: string,
    inValues: Map<string, unknown[]>,
    range: [number, number] | null
  ) => unknown
): {
  client: RateSupabaseClient;
  calls: Array<{ table: string; inValues: Map<string, unknown[]>; range: [number, number] | null }>;
} {
  const calls: Array<{
    table: string;
    inValues: Map<string, unknown[]>;
    range: [number, number] | null;
  }> = [];
  const client = {
    from(table: string) {
      const inValues = new Map<string, unknown[]>();
      let range: [number, number] | null = null;
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        in: (col: string, vals: unknown[]) => {
          inValues.set(col, [...vals]);
          return builder;
        },
        order: () => builder,
        range: (from: number, to: number) => {
          range = [from, to];
          return builder;
        },
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
          calls.push({ table, inValues: new Map(inValues), range });
          return Promise.resolve()
            .then(() => handler(table, inValues, range))
            .then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

describe('validatePostgrestReadEnvelope and readAll hardening', () => {
  it('accepts omitted status, status: undefined, 200, 206, null-prototype records, and materializes row getters once', () => {
    const cleanOmitted = validatePostgrestReadEnvelope({
      data: [{ id: '1', slug: 'air-conditioners' }],
      error: null,
    });
    assert.equal(cleanOmitted.ok, true);
    if (cleanOmitted.ok) {
      assert.equal(cleanOmitted.status, undefined);
      assert.deepEqual(cleanOmitted.rows, [{ id: '1', slug: 'air-conditioners' }]);
    }

    assert.equal(
      validatePostgrestReadEnvelope({ status: undefined, data: [], error: null }).ok,
      true
    );

    for (const status of [200, 206]) {
      const res = validatePostgrestReadEnvelope({ status, data: [{ id: '1' }], error: null });
      assert.equal(res.ok, true, `HTTP ${status} should be accepted`);
      if (res.ok) assert.equal(res.status, status);
    }

    const nullProtoRow = Object.create(null) as Row;
    nullProtoRow.id = 'm1';
    const nullProtoEnv = Object.create(null) as Row;
    nullProtoEnv.data = [nullProtoRow];
    nullProtoEnv.error = null;
    const nullRes = validatePostgrestReadEnvelope(nullProtoEnv);
    assert.equal(nullRes.ok, true);
    if (nullRes.ok) {
      assert.equal(str(nullRes.rows[0]!, 'id'), 'm1');
    }

    let getterCalls = 0;
    const getterRow: Row = {};
    Object.defineProperty(getterRow, 'id', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return 'once';
      },
    });
    const getterRes = validatePostgrestReadEnvelope({ data: [getterRow], error: null });
    assert.equal(getterRes.ok, true);
    assert.equal(getterCalls, 1);
    if (getterRes.ok) {
      assert.equal(str(getterRes.rows[0]!, 'id'), 'once');
      assert.equal(getterCalls, 1, 'materialized row must not invoke getter again');
    }
  });

  it('rejects non-plain, own-__proto__, revoked Proxy, incomplete, and accessor-trapped envelopes', () => {
    class CustomEnvelope {
      data = [];
      error = null;
    }
    const revoked = Proxy.revocable({ data: [], error: null }, {});
    revoked.revoke();
    const ownProtoEnv = JSON.parse('{"__proto__":{"polluted":true},"data":[],"error":null}');
    const throwingProxy = new Proxy(
      {},
      {
        ownKeys() {
          return ['data', 'error'];
        },
        getOwnPropertyDescriptor() {
          throw new Error('descriptor trap boom');
        },
      }
    );

    for (const bad of [
      null,
      undefined,
      'ok',
      42,
      true,
      [],
      new Date(),
      new Map(),
      new Set(),
      new CustomEnvelope(),
      revoked.proxy,
      ownProtoEnv,
      throwingProxy,
      {},
      { status: 200 },
      { error: null },
      { data: [] },
      { data: [], error: undefined },
    ]) {
      assert.equal(
        validatePostgrestReadEnvelope(bad).ok,
        false,
        `malformed envelope must fail: ${typeof bad}`
      );
    }

    for (const prop of ['status', 'error', 'data'] as const) {
      const writeOnly: Row = { data: [], error: null };
      Object.defineProperty(writeOnly, prop, {
        configurable: true,
        enumerable: true,
        set() {
          // write-only
        },
      });
      const resWriteOnly = validatePostgrestReadEnvelope(writeOnly);
      assert.equal(resWriteOnly.ok, false);
      if (!resWriteOnly.ok) assert.match(resWriteOnly.errorMessage, /write-only/i);

      const throwing: Row = { data: [], error: null };
      Object.defineProperty(throwing, prop, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(`${prop} boom`);
        },
      });
      const resThrowing = validatePostgrestReadEnvelope(throwing);
      assert.equal(resThrowing.ok, false);
      if (!resThrowing.ok) assert.match(resThrowing.errorMessage, /getter threw/i);
    }
  });

  it('rejects invalid, non-read, and error PostgREST HTTP statuses', () => {
    for (const badStatus of [
      0,
      '0',
      -0,
      100,
      101,
      201,
      202,
      203,
      204,
      205,
      207,
      301,
      302,
      304,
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
      -1,
      42,
      600,
      200.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '200',
      '206',
      'abc',
      '',
      null,
      true,
      false,
      {},
      [],
    ]) {
      const res = validatePostgrestReadEnvelope({ status: badStatus, data: [], error: null });
      assert.equal(res.ok, false, `status ${String(badStatus)} must fail`);
    }
  });

  it('rejects non-null errors, nested error.status/statusCode, and contradictory 2xx + error', () => {
    for (const badError of [
      false,
      true,
      0,
      -0,
      '',
      Number.NaN,
      0n,
      Symbol('err'),
      'boom',
      [],
      new Date(),
      new Error('native error'),
      JSON.parse('{"__proto__":{},"message":"polluted"}'),
    ]) {
      assert.equal(validatePostgrestReadEnvelope({ data: [], error: badError }).ok, false);
    }

    for (const okStatus of [200, 206]) {
      const r1 = validatePostgrestReadEnvelope({
        status: okStatus,
        data: [],
        error: { message: 'rls blocked' },
      });
      assert.equal(r1.ok, false);
      if (!r1.ok) assert.match(r1.errorMessage, /contradictory HTTP/i);

      const r2 = validatePostgrestReadEnvelope({ status: okStatus, data: [], error: false });
      assert.equal(r2.ok, false);
      if (!r2.ok) assert.match(r2.errorMessage, /contradictory HTTP/i);
    }

    for (const nestedStatus of [0, '0', -0, 204, 429, 500, 503, Number.NaN, '503']) {
      const res = validatePostgrestReadEnvelope({
        data: null,
        error: { status: nestedStatus, message: 'upstream failed' },
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.match(res.errorMessage, /HTTP /);
    }

    const nestedCodeRes = validatePostgrestReadEnvelope({
      data: null,
      error: { statusCode: 502, message: 'bad gateway' },
    });
    assert.equal(nestedCodeRes.ok, false);
    if (!nestedCodeRes.ok) assert.match(nestedCodeRes.errorMessage, /HTTP 502/);

    for (const errProp of ['status', 'statusCode', 'code', 'message', 'details'] as const) {
      const writeOnlyErr: Row = {};
      Object.defineProperty(writeOnlyErr, errProp, {
        enumerable: true,
        set() {
          // write-only
        },
      });
      assert.equal(validatePostgrestReadEnvelope({ data: null, error: writeOnlyErr }).ok, false);

      const throwingErr: Row = {};
      Object.defineProperty(throwingErr, errProp, {
        enumerable: true,
        get() {
          throw new Error(`${errProp} boom`);
        },
      });
      assert.equal(validatePostgrestReadEnvelope({ data: null, error: throwingErr }).ok, false);
    }
  });

  it('rejects non-array, subclass, own-__proto__, sparse, oversized data and non-plain row entries', () => {
    class SubArray extends Array {}
    const revokedArr = Proxy.revocable([], {});
    revokedArr.revoke();
    const ownProtoArr: unknown[] = [];
    Object.defineProperty(ownProtoArr, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    for (const badData of [
      null,
      undefined,
      {},
      '[]',
      123,
      new SubArray(),
      revokedArr.proxy,
      ownProtoArr,
    ]) {
      assert.equal(validatePostgrestReadEnvelope({ data: badData, error: null }).ok, false);
    }

    const sparse = new Array(2);
    sparse[1] = { id: '2' };
    const sparseRes = validatePostgrestReadEnvelope({ data: sparse, error: null });
    assert.equal(sparseRes.ok, false);
    if (!sparseRes.ok) assert.match(sparseRes.errorMessage, /sparse/i);

    const writeOnlyElem: unknown[] = [undefined];
    Object.defineProperty(writeOnlyElem, 0, {
      configurable: true,
      enumerable: true,
      set() {
        // write-only
      },
    });
    assert.equal(validatePostgrestReadEnvelope({ data: writeOnlyElem, error: null }).ok, false);

    const throwingElem: unknown[] = [undefined];
    Object.defineProperty(throwingElem, 0, {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('elem boom');
      },
    });
    assert.equal(validatePostgrestReadEnvelope({ data: throwingElem, error: null }).ok, false);

    const overCustom = validatePostgrestReadEnvelope(
      { data: [{ id: '1' }, { id: '2' }, { id: '3' }], error: null },
      { maxPageSize: 2 }
    );
    assert.equal(overCustom.ok, false);
    if (!overCustom.ok) assert.match(overCustom.errorMessage, /oversized page/i);

    const overDefault = Array.from({ length: PAGE_SIZE + 1 }, (_, i) => ({ id: String(i) }));
    assert.equal(validatePostgrestReadEnvelope({ data: overDefault, error: null }).ok, false);

    class RowClass {
      id = '1';
    }
    const revokedRow = Proxy.revocable({ id: '1' }, {});
    revokedRow.revoke();
    const ownProtoRow = JSON.parse('{"__proto__":{"x":1},"id":"1"}');
    const writeOnlyPropRow: Row = {};
    Object.defineProperty(writeOnlyPropRow, 'id', {
      enumerable: true,
      set() {
        // write-only
      },
    });
    const throwingPropRow: Row = {};
    Object.defineProperty(throwingPropRow, 'id', {
      enumerable: true,
      get() {
        throw new Error('prop boom');
      },
    });

    for (const badRow of [
      null,
      'x',
      42,
      [],
      new Date(),
      new RowClass(),
      revokedRow.proxy,
      ownProtoRow,
      writeOnlyPropRow,
      throwingPropRow,
    ]) {
      assert.equal(validatePostgrestReadEnvelope({ data: [badRow], error: null }).ok, false);
    }
  });

  it('isolates hostile thenables/proxies in awaitQueryResult and copies pages iteratively with bounds in readAll', async () => {
    const revoked = Proxy.revocable({ data: [], error: null }, {});
    revoked.revoke();
    assert.equal(
      validatePostgrestReadEnvelope((await awaitQueryResult(revoked.proxy)).raw).ok,
      false
    );

    const throwingThen: Row = {};
    Object.defineProperty(throwingThen, 'then', {
      get() {
        throw new Error('then boom');
      },
    });
    assert.equal(
      validatePostgrestReadEnvelope((await awaitQueryResult(throwingThen)).raw).ok,
      false
    );

    const writeOnlyThen: Row = {};
    Object.defineProperty(writeOnlyThen, 'then', {
      set() {
        // write-only
      },
    });
    assert.equal(
      validatePostgrestReadEnvelope((await awaitQueryResult(writeOnlyThen)).raw).ok,
      false
    );

    const trappedEnvelope: Row = { data: [], error: null };
    Object.defineProperty(trappedEnvelope, 'then', {
      get() {
        return undefined;
      },
    });
    assert.equal(
      validatePostgrestReadEnvelope((await awaitQueryResult(Promise.resolve(trappedEnvelope))).raw)
        .ok,
      false
    );

    const thenableRevoked = {
      then(resolve: (v: unknown) => void) {
        resolve(revoked.proxy);
      },
    };
    assert.equal(
      validatePostgrestReadEnvelope((await awaitQueryResult(thenableRevoked)).raw).ok,
      false
    );

    // Multi-page iterative copy without using spread / Array.prototype[Symbol.iterator]
    let pagesRead = 0;
    const rows = await readAll(
      'items',
      (from, to) => {
        pagesRead += 1;
        if (from === 0) {
          assert.equal(to, 1);
          return Promise.resolve({ status: 206, data: [{ id: '1' }, { id: '2' }], error: null });
        }
        return Promise.resolve({ status: 200, data: [{ id: '3' }], error: null });
      },
      { pageSize: 2, maxPages: 5 }
    );
    assert.equal(pagesRead, 2);
    assert.deepEqual(rows, [{ id: '1' }, { id: '2' }, { id: '3' }]);

    // Enforces maxPages
    assert.equal(MAX_PAGES, 1000);
    await assert.rejects(
      readAll(
        'infinite',
        () => Promise.resolve({ status: 200, data: [{ id: '1' }, { id: '2' }], error: null }),
        { pageSize: 2, maxPages: 3 }
      ),
      /more than 3 pages/
    );

    // Enforces maxTotalRows
    await assert.rejects(
      readAll(
        'capped',
        () => Promise.resolve({ status: 200, data: [{ id: '1' }, { id: '2' }], error: null }),
        { pageSize: 2, maxPages: 5, maxTotalRows: 3 }
      ),
      /exceeded total row cap/
    );
  });
});

describe('str, readRuleMasters, and readGapListings hardening', () => {
  it('hardens str() against inherited properties, unsafe keys, own __proto__, write-only, and throwing getters', () => {
    assert.equal(str({ id: 'abc' }, 'id'), 'abc');
    const nullProto = Object.create(null) as Row;
    nullProto.id = 'null-proto-id';
    assert.equal(str(nullProto, 'id'), 'null-proto-id');
    assert.equal(str({ id: null }, 'id'), '');
    assert.equal(str({ id: 123 }, 'id'), '');
    assert.equal(str({}, 'missing'), '');

    const inherited = Object.create({ id: 'leaked' }) as Row;
    assert.equal(str(inherited, 'id'), '');
    assert.equal(str({}, 'toString'), '');
    assert.equal(str({}, 'constructor'), '');
    assert.equal(str({}, 'prototype'), '');
    assert.equal(str({}, '__proto__'), '');

    const ownProto = JSON.parse('{"__proto__":{"x":1},"id":"hidden"}') as Row;
    assert.equal(str(ownProto, 'id'), '');
    assert.equal(str(ownProto, '__proto__'), '');

    const hostile: Row = { good: 'ok' };
    Object.defineProperty(hostile, 'writeOnly', {
      enumerable: true,
      set() {
        // write-only
      },
    });
    Object.defineProperty(hostile, 'throwing', {
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    });
    assert.equal(str(hostile, 'writeOnly'), '');
    assert.equal(str(hostile, 'throwing'), '');
    assert.equal(str(hostile, 'good'), 'ok');

    const revoked = Proxy.revocable({ id: '1' }, {});
    revoked.revoke();
    assert.equal(str(revoked.proxy, 'id'), '');
    assert.equal(str(null as unknown as Row, 'id'), '');
    assert.equal(str([] as unknown as Row, '0'), '');
  });

  it('readRuleMasters fails closed on invalid category/master rows and malformed specifications', async () => {
    const validMasterRow = (over: Row = {}): Row => ({
      id: 'm1',
      model_key: 'ac:daikin:1',
      name: 'Daikin',
      brand: 'Daikin',
      category_id: 'c-ac',
      key_specs: {},
      specifications: { custom_fields: { inverter: true } },
      metadata: {},
      updated_at: '2026-12-01T00:00:00Z',
      ...over,
    });

    // Missing or invalid category id / slug / unrequested slug / conflicting duplicate id
    for (const badCat of [
      { id: '', slug: 'air-conditioners' },
      { id: '  ', slug: 'air-conditioners' },
      { id: null, slug: 'air-conditioners' },
      { id: 'c\n1', slug: 'air-conditioners' },
      { id: 'c\uD800', slug: 'air-conditioners' },
      { id: 'c-ac', slug: '' },
      { id: 'c-ac', slug: null },
      { id: 'c-ac', slug: 'not-a-rule-category' },
    ]) {
      const { client } = makeStaticClient(table =>
        table === 'categories'
          ? { status: 200, data: [badCat], error: null }
          : { data: [], error: null }
      );
      await assert.rejects(readRuleMasters(client), /Failed to read categories:/);
    }

    const { client: conflictingCats } = makeStaticClient(table =>
      table === 'categories'
        ? {
            status: 200,
            data: [
              { id: 'c1', slug: 'air-conditioners' },
              { id: 'c1', slug: 'smartphones' },
            ],
            error: null,
          }
        : { status: 200, data: [], error: null }
    );
    await assert.rejects(readRuleMasters(conflictingCats), /conflicting slug/i);

    // Missing/invalid master id, model_key, category_id, unrequested category_id
    for (const badMaster of [
      validMasterRow({ id: '' }),
      validMasterRow({ id: null }),
      validMasterRow({ id: 'm 1' }),
      validMasterRow({ model_key: '' }),
      validMasterRow({ model_key: '  padded  ' }),
      validMasterRow({ model_key: 'bad\u0000key' }),
      validMasterRow({ model_key: 'bad\uD800key' }),
      validMasterRow({ category_id: '' }),
      validMasterRow({ category_id: null }),
      validMasterRow({ category_id: 'c-unknown' }),
    ]) {
      const { client } = makeStaticClient(table => {
        if (table === 'categories') {
          return { status: 200, data: [{ id: 'c-ac', slug: 'air-conditioners' }], error: null };
        }
        return { status: 200, data: [badMaster], error: null };
      });
      await assert.rejects(readRuleMasters(client), /Failed to read masters:/);
    }

    // Malformed specifications: own __proto__, non-plain object, write-only / throwing custom_fields
    const writeOnlySpec: Row = {};
    Object.defineProperty(writeOnlySpec, 'custom_fields', {
      enumerable: true,
      set() {
        // write-only
      },
    });
    const throwingSpec: Row = {};
    Object.defineProperty(throwingSpec, 'custom_fields', {
      enumerable: true,
      get() {
        throw new Error('custom_fields boom');
      },
    });
    for (const badSpec of [
      JSON.parse('{"__proto__":{"polluted":true},"custom_fields":{}}'),
      new Date(),
      writeOnlySpec,
      throwingSpec,
    ]) {
      const { client } = makeStaticClient(table => {
        if (table === 'categories') {
          return { status: 200, data: [{ id: 'c-ac', slug: 'air-conditioners' }], error: null };
        }
        return { status: 200, data: [validMasterRow({ specifications: badSpec })], error: null };
      });
      await assert.rejects(readRuleMasters(client), /Failed to read masters:/);
    }
  });

  it('readGapListings validates & deduplicates masterIds and enforces chunk membership and row IDs', async () => {
    // Empty masterIds makes 0 queries
    const { client: emptyClient, calls: emptyCalls } = makeStaticClient(() => ({
      status: 200,
      data: [],
      error: null,
    }));
    const emptyMap = await readGapListings(emptyClient, []);
    assert.equal(emptyMap.size, 0);
    assert.equal(emptyCalls.length, 0);

    // Deduplicates masterIds even across > 100 duplicates
    const dupIds = Array.from({ length: 150 }, (_, i) => (i % 2 === 0 ? 'm1' : 'm2'));
    const { client: dedupeClient, calls: dedupeCalls } = makeStaticClient(() => ({
      status: 200,
      data: [
        { id: 'l1', cluster_id: 'm1', title: 'T1', metadata: {}, attributes: [] },
        { id: 'l2', cluster_id: 'm2', title: 'T2', metadata: {}, attributes: [] },
      ],
      error: null,
    }));
    const deduped = await readGapListings(dedupeClient, dupIds);
    assert.equal(dedupeCalls.length, 1, 'deduplicated IDs should issue only 1 chunk query');
    assert.deepEqual(dedupeCalls[0]!.inValues.get('cluster_id'), ['m1', 'm2']);
    assert.equal(deduped.get('m1')?.length, 1);
    assert.equal(deduped.get('m2')?.length, 1);

    // Rejects malformed masterIds containers and elements
    class SubArray extends Array<string> {}
    const revokedIds = Proxy.revocable(['m1'], {});
    revokedIds.revoke();
    const ownProtoIds = ['m1'];
    Object.defineProperty(ownProtoIds, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    const sparseIds = new Array<string>(2);
    sparseIds[0] = 'm1';
    const writeOnlyId: string[] = ['m1'];
    Object.defineProperty(writeOnlyId, 0, {
      configurable: true,
      enumerable: true,
      set() {
        // write-only
      },
    });
    const throwingId: string[] = ['m1'];
    Object.defineProperty(throwingId, 0, {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('id boom');
      },
    });

    for (const badIds of [
      null,
      undefined,
      'm1',
      { 0: 'm1', length: 1 },
      new SubArray('m1'),
      revokedIds.proxy,
      ownProtoIds,
      sparseIds,
      writeOnlyId,
      throwingId,
      [''],
      ['   '],
      ['m 1'],
      ['m1\n'],
      ['m1\uD800'],
      ['a'.repeat(257)],
      [123],
    ]) {
      await assert.rejects(
        readGapListings(emptyClient, badIds as unknown as string[]),
        /masterIds/i
      );
    }

    // Rejects missing/invalid listing id or cluster_id
    for (const badRow of [
      { id: '', cluster_id: 'm1', title: 'T', metadata: {}, attributes: [] },
      { id: null, cluster_id: 'm1', title: 'T', metadata: {}, attributes: [] },
      { id: 'l1', cluster_id: '', title: 'T', metadata: {}, attributes: [] },
      { id: 'l1', cluster_id: null, title: 'T', metadata: {}, attributes: [] },
      { id: 'l1', cluster_id: 'm-unrequested', title: 'T', metadata: {}, attributes: [] },
    ]) {
      const { client } = makeStaticClient(() => ({ status: 200, data: [badRow], error: null }));
      await assert.rejects(readGapListings(client, ['m1']), /Failed to read listings:/);
    }

    // Rejects cluster_id belonging to another chunk (chunk 0 receives an ID from chunk 1)
    const twoChunksIds = Array.from({ length: 101 }, (_, i) => `m-${i}`);
    const { client: crossChunkClient } = makeStaticClient((_table, inValues) => {
      const requested = inValues.get('cluster_id') ?? [];
      if (requested.includes('m-0')) {
        return {
          status: 200,
          data: [
            {
              id: 'l-wrong',
              cluster_id: 'm-100',
              title: 'Wrong chunk',
              metadata: {},
              attributes: [],
            },
          ],
          error: null,
        };
      }
      return { status: 200, data: [], error: null };
    });
    await assert.rejects(
      readGapListings(crossChunkClient, twoChunksIds),
      /cluster_id not in requested chunk/i
    );
  });
});

describe('parseArgs and runKeySpecAudit Date validation', () => {
  it('hardens parseArgs while preserving existing error patterns', () => {
    assert.deepEqual(parseArgs([]), { format: 'markdown' });
    assert.deepEqual(parseArgs(['--format', 'json']), { format: 'json' });
    assert.deepEqual(parseArgs(['--format=only']), { format: 'only' });
    assert.deepEqual(parseArgs(['--format=markdown']), { format: 'markdown' });

    // Existing error patterns preserved
    assert.throws(() => parseArgs(['--format', 'xml']), /--format must be/);
    assert.throws(() => parseArgs(['--format']), /--format must be/);
    assert.throws(() => parseArgs(['--apply']), /Unknown argument/);

    // Repeated --format rejected
    assert.throws(() => parseArgs(['--format', 'json', '--format', 'only']), /Duplicate --format/i);
    assert.throws(() => parseArgs(['--format=json', '--format=markdown']), /Duplicate --format/i);
    assert.throws(() => parseArgs(['--format=json', '--format']), /Duplicate --format/i);

    // Non-plain, subclass, own-__proto__, revoked Proxy, and sparse argv
    class SubArray extends Array<string> {}
    const revoked = Proxy.revocable<string[]>([], {});
    revoked.revoke();
    const ownProtoArgv = ['--format=json'];
    Object.defineProperty(ownProtoArgv, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    for (const badArgv of [
      null,
      undefined,
      '--format=json',
      42,
      { 0: '--format=json', length: 1 },
      new SubArray('--format=json'),
      revoked.proxy,
      ownProtoArgv,
    ]) {
      assert.throws(() => parseArgs(badArgv as unknown as string[]), /plain array/i);
    }

    const sparse = new Array<string>(2);
    sparse[0] = '--format';
    assert.throws(() => parseArgs(sparse), /Sparse argument/i);

    // Write-only and throwing element accessors
    const writeOnlyArg: string[] = ['--format=json'];
    Object.defineProperty(writeOnlyArg, 0, {
      configurable: true,
      enumerable: true,
      set() {
        // write-only
      },
    });
    assert.throws(() => parseArgs(writeOnlyArg), /write-only/i);

    const throwingArg: string[] = ['--format=json'];
    Object.defineProperty(throwingArg, 0, {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('arg boom');
      },
    });
    assert.throws(() => parseArgs(throwingArg), /getter threw/i);

    // Non-string, control chars, lone surrogates, oversized, too many args
    assert.throws(() => parseArgs([123 as unknown as string]), /must be a string/i);
    assert.throws(() => parseArgs(['--format', null as unknown as string]), /must be a string/i);
    assert.throws(() => parseArgs(['--format', 'json\u0000']), /control characters/i);
    assert.throws(() => parseArgs(['--format=json\n']), /control characters/i);
    assert.throws(() => parseArgs(['--format\t=json']), /control characters/i);
    assert.throws(() => parseArgs(['--format', 'json\uD800']), /lone surrogate/i);
    assert.throws(() => parseArgs(['--format=\uDC00']), /lone surrogate/i);
    assert.throws(() => parseArgs([`--format=${'a'.repeat(1025)}`]), /exceeds maximum length/i);
    assert.throws(
      () => parseArgs(Array.from({ length: 65 }, () => '--format=json')),
      /Too many arguments/i
    );
  });

  it('runKeySpecAudit rejects invalid Date values before reading the database', async () => {
    const { client, calls } = makeStaticClient(() => ({ status: 200, data: [], error: null }));
    const revokedDate = Proxy.revocable(new Date('2026-12-12T00:00:00Z'), {});
    revokedDate.revoke();
    const spoofedDate = new Date('2026-12-12T00:00:00Z');
    spoofedDate.getTime = () => Number.NaN;

    for (const badNow of [
      new Date('invalid'),
      new Date(Number.NaN),
      null,
      '2026-12-12T00:00:00Z',
      1700000000000,
      {},
      revokedDate.proxy,
      spoofedDate,
    ]) {
      await assert.rejects(
        runKeySpecAudit(client, badNow as unknown as Date),
        /valid Date instance/i
      );
    }
    assert.equal(calls.length, 0, 'invalid Date must fail before issuing any query');
  });
});

describe('resolveAuditKeySpecsEnv and createRateSupabaseClientFromEnv', () => {
  it('resolves valid primary, fallback, null-prototype, and process.env configurations', () => {
    assert.deepEqual(
      resolveAuditKeySpecsEnv({
        SUPABASE_URL: VALID_URL,
        SUPABASE_SECRET_KEY: VALID_KEY,
      }),
      { url: VALID_URL, host: 'example.supabase.co', key: VALID_KEY }
    );

    assert.deepEqual(
      resolveAuditKeySpecsEnv({
        SUPABASE_URL: '',
        NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
        SUPABASE_SECRET_KEY: '',
        SUPABASE_KEY: VALID_KEY,
      }),
      { url: 'http://127.0.0.1:54321', host: '127.0.0.1:54321', key: VALID_KEY }
    );

    const nullProtoEnv = Object.create(null) as Record<string, string | undefined>;
    nullProtoEnv.SUPABASE_URL = VALID_URL;
    nullProtoEnv.SUPABASE_SECRET_KEY = VALID_KEY;
    assert.deepEqual(resolveAuditKeySpecsEnv(nullProtoEnv), {
      url: VALID_URL,
      host: 'example.supabase.co',
      key: VALID_KEY,
    });

    const prevUrl = process.env.SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SECRET_KEY;
    try {
      process.env.SUPABASE_URL = VALID_URL;
      process.env.SUPABASE_SECRET_KEY = VALID_KEY;
      assert.deepEqual(resolveAuditKeySpecsEnv(process.env), {
        url: VALID_URL,
        host: 'example.supabase.co',
        key: VALID_KEY,
      });
    } finally {
      if (prevUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.SUPABASE_SECRET_KEY;
      else process.env.SUPABASE_SECRET_KEY = prevKey;
    }
  });

  it('rejects non-plain, inherited, own-__proto__, revoked Proxy env records and ignores Object.prototype', () => {
    const revokedEnv = Proxy.revocable(
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      {}
    );
    revokedEnv.revoke();
    const ownProtoEnv = JSON.parse(
      `{"__proto__":{"polluted":true},"SUPABASE_URL":"${VALID_URL}","SUPABASE_SECRET_KEY":"${VALID_KEY}"}`
    );
    const inheritedEnv = Object.create({
      SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: VALID_KEY,
    });

    for (const badEnv of [
      null,
      'env',
      42,
      [],
      new Date(),
      new Map(),
      revokedEnv.proxy,
      ownProtoEnv,
      inheritedEnv,
    ]) {
      assert.throws(
        () => resolveAuditKeySpecsEnv(badEnv as unknown as Record<string, string | undefined>),
        /plain object/i
      );
    }

    const proto = Object.prototype as Record<string, unknown>;
    try {
      Object.defineProperty(proto, 'SUPABASE_URL', {
        configurable: true,
        writable: true,
        value: VALID_URL,
      });
      Object.defineProperty(proto, 'SUPABASE_SECRET_KEY', {
        configurable: true,
        writable: true,
        value: VALID_KEY,
      });
      assert.throws(() => resolveAuditKeySpecsEnv({}), /Missing SUPABASE_URL/i);
    } finally {
      delete proto.SUPABASE_URL;
      delete proto.SUPABASE_SECRET_KEY;
    }
  });

  it('rejects write-only, throwing, and non-string env vars without fallback masking', () => {
    // Primary throwing/write-only/non-string/whitespace MUST NOT be masked by valid fallback
    const writeOnlyPrimaryKey: Record<string, string | undefined> = {
      SUPABASE_URL: VALID_URL,
      SUPABASE_KEY: VALID_KEY,
    };
    Object.defineProperty(writeOnlyPrimaryKey, 'SUPABASE_SECRET_KEY', {
      configurable: true,
      enumerable: true,
      set() {
        // write-only
      },
    });
    assert.throws(() => resolveAuditKeySpecsEnv(writeOnlyPrimaryKey), /write-only/i);

    const throwingPrimaryKey: Record<string, string | undefined> = {
      SUPABASE_URL: VALID_URL,
      SUPABASE_KEY: VALID_KEY,
    };
    Object.defineProperty(throwingPrimaryKey, 'SUPABASE_SECRET_KEY', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('secret getter boom');
      },
    });
    assert.throws(() => resolveAuditKeySpecsEnv(throwingPrimaryKey), /getter threw/i);

    const writeOnlyPrimaryUrl: Record<string, string | undefined> = {
      NEXT_PUBLIC_SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: VALID_KEY,
    };
    Object.defineProperty(writeOnlyPrimaryUrl, 'SUPABASE_URL', {
      configurable: true,
      enumerable: true,
      set() {
        // write-only
      },
    });
    assert.throws(() => resolveAuditKeySpecsEnv(writeOnlyPrimaryUrl), /write-only/i);

    const throwingPrimaryUrl: Record<string, string | undefined> = {
      NEXT_PUBLIC_SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: VALID_KEY,
    };
    Object.defineProperty(throwingPrimaryUrl, 'SUPABASE_URL', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('url getter boom');
      },
    });
    assert.throws(() => resolveAuditKeySpecsEnv(throwingPrimaryUrl), /getter threw/i);

    assert.throws(
      () =>
        resolveAuditKeySpecsEnv({
          SUPABASE_URL: VALID_URL,
          SUPABASE_SECRET_KEY: '   ',
          SUPABASE_KEY: VALID_KEY,
        }),
      /whitespace/i
    );

    // Fallback vars themselves reject write-only, throwing, and non-string
    for (const varName of [
      'SUPABASE_URL',
      'NEXT_PUBLIC_SUPABASE_URL',
      'SUPABASE_SECRET_KEY',
      'SUPABASE_KEY',
    ]) {
      const base: Record<string, string | undefined> =
        varName === 'NEXT_PUBLIC_SUPABASE_URL'
          ? { SUPABASE_SECRET_KEY: VALID_KEY }
          : varName === 'SUPABASE_KEY'
            ? { SUPABASE_URL: VALID_URL }
            : { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY };

      const writeOnly = { ...base };
      Object.defineProperty(writeOnly, varName, {
        configurable: true,
        enumerable: true,
        set() {
          // write-only
        },
      });
      assert.throws(() => resolveAuditKeySpecsEnv(writeOnly), /write-only/i);

      const throwing = { ...base };
      Object.defineProperty(throwing, varName, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(`${varName} boom`);
        },
      });
      assert.throws(() => resolveAuditKeySpecsEnv(throwing), /getter threw/i);

      const nonString = { ...base, [varName]: 123 as unknown as string };
      assert.throws(() => resolveAuditKeySpecsEnv(nonString), /must be a string/i);
    }
  });

  it('rejects malformed/SSRF URLs and invalid secret keys', () => {
    for (const badUrl of [
      '',
      '   ',
      ` ${VALID_URL}`,
      `${VALID_URL} `,
      'https://exa mple.supabase.co',
      `${VALID_URL}\n`,
      `${VALID_URL}\u0000`,
      `${VALID_URL}\uD800`,
      `https://example.supabase.co/${'a'.repeat(2100)}`,
      'http://example.supabase.co',
      'https://169.254.169.254',
      'https://metadata.google.internal',
      'https://user:pass@example.supabase.co',
      'https://example.supabase.co?foo=bar',
      'https://example.supabase.co#frag',
    ]) {
      assert.throws(
        () => resolveAuditKeySpecsEnv({ SUPABASE_URL: badUrl, SUPABASE_SECRET_KEY: VALID_KEY }),
        Error,
        `bad URL should fail: ${JSON.stringify(badUrl.slice(0, 60))}`
      );
    }

    for (const badKey of [
      '',
      '   ',
      ` ${VALID_KEY}`,
      `${VALID_KEY} `,
      'sb_secret_abc def',
      `${VALID_KEY}\n`,
      `${VALID_KEY}\u0000`,
      `${VALID_KEY}\uD800`,
      'k'.repeat(4097),
      'sb_secret_tiếng_việt',
    ]) {
      assert.throws(
        () => resolveAuditKeySpecsEnv({ SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: badKey }),
        Error,
        `bad key should fail: ${JSON.stringify(badKey.slice(0, 60))}`
      );
    }
  });

  it('createRateSupabaseClientFromEnv wires validated env into createClientFn and validates schema()', async () => {
    let capturedUrl = '';
    let capturedKey = '';
    let capturedSchema = '';
    const fakeScoped = { from: () => ({}) } as unknown as RateSupabaseClient;

    const scoped = await createRateSupabaseClientFromEnv(
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      (url, key, opts) => {
        capturedUrl = url;
        capturedKey = key;
        assert.deepEqual(opts, {
          auth: {
            persistSession: false,
            autoRefreshToken: false,
            detectSessionInUrl: false,
          },
        });
        return {
          schema(name: string) {
            capturedSchema = name;
            return fakeScoped;
          },
        };
      }
    );
    assert.equal(capturedUrl, VALID_URL);
    assert.equal(capturedKey, VALID_KEY);
    assert.equal(capturedSchema, 'rate');
    assert.equal(scoped, fakeScoped);

    // Rejects non-function createClientFn
    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        {} as unknown as Parameters<typeof createRateSupabaseClientFromEnv>[1]
      ),
      /createClientFn must be a function/i
    );

    // Rejects invalid client or missing/malformed .schema()
    for (const badClient of [null, undefined, 'client', [], {}]) {
      await assert.rejects(
        createRateSupabaseClientFromEnv(
          { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
          () => badClient
        ),
        /invalid client|\.schema\(\) method/i
      );
    }

    const writeOnlySchema = {};
    Object.defineProperty(writeOnlySchema, 'schema', {
      enumerable: true,
      set() {
        // write-only
      },
    });
    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        () => writeOnlySchema
      ),
      /\.schema\(\) method/i
    );

    const throwingSchema = {};
    Object.defineProperty(throwingSchema, 'schema', {
      enumerable: true,
      get() {
        throw new Error('schema getter boom');
      },
    });
    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        () => throwingSchema
      ),
      /\.schema\(\) method/i
    );

    // Rejects invalid scoped client returned by .schema('rate')
    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        () => ({ schema: () => ({}) })
      ),
      /\.schema\("rate"\) returned an invalid client/i
    );
  });
});
