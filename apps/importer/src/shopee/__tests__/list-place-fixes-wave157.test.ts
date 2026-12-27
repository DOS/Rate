/**
 * Wave 157 hardening tests for `list-place-fixes.ts` (DOS/Rate#5496):
 * - PostgREST read-envelope, HTTP status (0/1xx/204/205/3xx/4xx/429/5xx/-0/non-integer),
 *   nested `error.status`, contradictory `2xx + error`, `awaitQueryResult`, and iterative copy
 * - `readAll` pagination cap (`MAX_PAGES`), oversized page rejection, dense plain-record rows,
 *   required `id`/`master_id`, and duplicate/non-monotonic primary-key rejection across pages
 * - Strict own-property validation of `master_products` (`id`, `slug`, `name`) and
 *   `place_details` (`master_id`, `province_code`, `address`), including duplicate `master_id`
 * - Hardened `proposePlaceFixes`, `resolveListPlaceFixesEnv`, `createRateSupabaseClientFromEnv`,
 *   `parseListPlaceFixesArgs`, and symlink/invalid-`argv[1]` `isDirectCliExecution`
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  awaitQueryResult,
  createRateSupabaseClientFromEnv,
  isDirectCliExecution,
  listPlaceFixesWith,
  MAX_PAGES,
  PAGE_SIZE,
  parseListPlaceFixesArgs,
  proposePlaceFixes,
  readAll,
  resolveListPlaceFixesEnv,
  validatePostgrestReadEnvelope,
  type PlaceFixInput,
} from '../jobs/list-place-fixes.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

const VALID_URL = 'https://example.supabase.co';
const VALID_KEY = 'sb_secret_wave157_fixture_key_01';

function makeStaticClient(handler: (table: string, range: [number, number] | null) => unknown): {
  client: RateSupabaseClient;
  calls: Array<{ table: string; range: [number, number] | null }>;
} {
  const calls: Array<{ table: string; range: [number, number] | null }> = [];
  const client = {
    from(table: string) {
      let range: [number, number] | null = null;
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        range: (from: number, to: number) => {
          range = [from, to];
          return builder;
        },
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
          calls.push({ table, range });
          return Promise.resolve()
            .then(() => handler(table, range))
            .then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

describe('validatePostgrestReadEnvelope and awaitQueryResult hardening', () => {
  it('accepts omitted status, status: undefined, 200, 206, null-prototype records, and materializes getters once', () => {
    const cleanOmitted = validatePostgrestReadEnvelope({
      data: [{ id: '1', slug: 'adora-vn', name: 'Adora' }],
      error: null,
    });
    assert.equal(cleanOmitted.ok, true);
    if (cleanOmitted.ok) {
      assert.equal(cleanOmitted.status, undefined);
      assert.deepEqual(cleanOmitted.rows, [{ id: '1', slug: 'adora-vn', name: 'Adora' }]);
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
      assert.equal(nullRes.rows[0]?.id, 'm1');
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
      assert.equal(getterRes.rows[0]?.id, 'once');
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

  it('rejects status 0, 1xx, 204, 205, 3xx, 4xx, 429, 5xx, -0, and non-integer/invalid statuses', () => {
    for (const badStatus of [
      0,
      '0',
      -0,
      100,
      101,
      103,
      201,
      202,
      203,
      204,
      205,
      207,
      301,
      302,
      304,
      307,
      400,
      401,
      403,
      404,
      408,
      422,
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

    for (const nestedStatus of [0, '0', -0, 204, 205, 429, 500, 503, Number.NaN, '503']) {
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

    const overDefault = Array.from({ length: PAGE_SIZE + 1 }, (_, i) => ({
      id: String(i).padStart(4, '0'),
    }));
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

  it('isolates hostile thenables and proxies in awaitQueryResult', async () => {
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
  });
});

describe('readAll pagination bounds and primary-key monotonicity', () => {
  it('reads multiple pages iteratively and enforces MAX_PAGES, maxTotalRows, and pageSize bounds', async () => {
    assert.equal(PAGE_SIZE, 1000);
    assert.equal(MAX_PAGES, 1000);

    let pagesRead = 0;
    const rows = await readAll(
      'place masters',
      'id',
      (from, to) => {
        pagesRead += 1;
        if (from === 0) {
          assert.equal(to, 1);
          return Promise.resolve({
            status: 206,
            data: [{ id: 'm-01' }, { id: 'm-02' }],
            error: null,
          });
        }
        assert.equal(from, 2);
        assert.equal(to, 3);
        return Promise.resolve({ status: 200, data: [{ id: 'm-03' }], error: null });
      },
      { pageSize: 2, maxPages: 5 }
    );
    assert.equal(pagesRead, 2);
    assert.deepEqual(rows, [{ id: 'm-01' }, { id: 'm-02' }, { id: 'm-03' }]);

    // Enforces maxPages cap even with distinct monotonic keys
    let seq = 0;
    await assert.rejects(
      readAll(
        'unbounded',
        'id',
        () => {
          const a = `k-${String((seq += 1)).padStart(5, '0')}`;
          const b = `k-${String((seq += 1)).padStart(5, '0')}`;
          return Promise.resolve({ status: 200, data: [{ id: a }, { id: b }], error: null });
        },
        { pageSize: 2, maxPages: 3 }
      ),
      /exceeded max pages \(3\)/i
    );

    // Enforces maxTotalRows cap
    seq = 0;
    await assert.rejects(
      readAll(
        'capped',
        'id',
        () => {
          const a = `k-${String((seq += 1)).padStart(5, '0')}`;
          const b = `k-${String((seq += 1)).padStart(5, '0')}`;
          return Promise.resolve({ status: 200, data: [{ id: a }, { id: b }], error: null });
        },
        { pageSize: 2, maxPages: 5, maxTotalRows: 3 }
      ),
      /exceeded total row cap \(3\)/i
    );

    // Rejects oversized page
    await assert.rejects(
      readAll(
        'oversized',
        'id',
        () =>
          Promise.resolve({
            status: 200,
            data: [{ id: '1' }, { id: '2' }, { id: '3' }],
            error: null,
          }),
        { pageSize: 2, maxPages: 5 }
      ),
      /oversized page/i
    );
  });

  it('fails closed on missing/invalid, duplicate, and non-monotonic primary keys within and across pages', async () => {
    for (const badId of [
      undefined,
      null,
      '',
      '   ',
      'm 1',
      'm\n1',
      'm\uD800',
      123,
      'a'.repeat(257),
    ]) {
      await assert.rejects(
        readAll('place masters', 'id', () =>
          Promise.resolve({ status: 200, data: [{ id: badId }], error: null })
        ),
        /missing or invalid id/i
      );
    }

    // Duplicate within a single page
    await assert.rejects(
      readAll('place_details', 'master_id', () =>
        Promise.resolve({
          status: 200,
          data: [{ master_id: 'm-01' }, { master_id: 'm-01' }],
          error: null,
        })
      ),
      /duplicate master_id/i
    );

    // Duplicate across page boundary (e.g. concurrent insert shifted OFFSET)
    await assert.rejects(
      readAll(
        'place_details',
        'master_id',
        from => {
          if (from === 0) {
            return Promise.resolve({
              status: 206,
              data: [{ master_id: 'm-01' }, { master_id: 'm-02' }],
              error: null,
            });
          }
          return Promise.resolve({
            status: 200,
            data: [{ master_id: 'm-02' }, { master_id: 'm-03' }],
            error: null,
          });
        },
        { pageSize: 2, maxPages: 5 }
      ),
      /duplicate master_id/i
    );

    // Non-monotonic within a single page
    await assert.rejects(
      readAll('place masters', 'id', () =>
        Promise.resolve({
          status: 200,
          data: [{ id: 'm-02' }, { id: 'm-01' }],
          error: null,
        })
      ),
      /non-monotonic id/i
    );

    // Non-monotonic across page boundary
    await assert.rejects(
      readAll(
        'place masters',
        'id',
        from => {
          if (from === 0) {
            return Promise.resolve({
              status: 206,
              data: [{ id: 'm-02' }, { id: 'm-03' }],
              error: null,
            });
          }
          return Promise.resolve({
            status: 200,
            data: [{ id: 'm-01' }],
            error: null,
          });
        },
        { pageSize: 2, maxPages: 5 }
      ),
      /non-monotonic id/i
    );

    // Rejects invalid primaryKey, non-function page, and invalid options
    await assert.rejects(
      readAll('bad', '__proto__', () => Promise.resolve({ data: [], error: null })),
      /invalid primary key/i
    );
    await assert.rejects(
      readAll('bad', 'id', null as unknown as (from: number, to: number) => unknown),
      /must be a function/i
    );
    await assert.rejects(
      readAll('bad', 'id', () => Promise.resolve({ data: [], error: null }), { pageSize: -0 }),
      /Invalid readAll option: pageSize/i
    );
    await assert.rejects(
      readAll('bad', 'id', () => Promise.resolve({ data: [], error: null }), {
        maxPages: MAX_PAGES + 1,
      }),
      /Invalid readAll option: maxPages/i
    );
  });
});

describe('listPlaceFixesWith strict row and envelope validation', () => {
  it('handles published places with missing place_details or null optional fields', async () => {
    const { client } = makeStaticClient(table => {
      if (table === 'master_products') {
        return {
          status: 200,
          data: [
            { id: 'm-1', slug: 'no-detail', name: 'Fine Place' },
            { id: 'm-2', slug: 'null-name', name: null },
            { id: 'm-3', slug: 'clean-place', name: 'Clean Hotel' },
          ],
          error: null,
        };
      }
      return {
        status: 200,
        data: [
          { master_id: 'm-2', province_code: 'hcm', address: null },
          { master_id: 'm-3', province_code: 'hanoi', address: 'Hà Nội' },
        ],
        error: null,
      };
    });

    const result = await listPlaceFixesWith(client);
    assert.equal(result.scanned, 3);
    assert.deepEqual(
      result.proposals.map(p => [p.slug, p.provinceProblem, p.nameProblem, p.proposedProvince]),
      [
        ['no-detail', true, false, null],
        ['null-name', false, true, null],
      ]
    );
  });

  it('fails closed on missing/invalid master_products and place_details fields and duplicate master_id', async () => {
    // Bad master_products rows
    for (const badMaster of [
      { id: '', slug: 's', name: 'N' },
      { id: null, slug: 's', name: 'N' },
      { id: 'm-1', slug: '', name: 'N' },
      { id: 'm-1', slug: '  ', name: 'N' },
      { id: 'm-1', slug: null, name: 'N' },
      { id: 'm-1', slug: 'bad slug', name: 'N' },
      { id: 'm-1', slug: 'bad\nslug', name: 'N' },
      { id: 'm-1', slug: 'bad\uD800slug', name: 'N' },
      { id: 'm-1', slug: 's', name: 123 },
      { id: 'm-1', slug: 's', name: 'bad\u0000name' },
      { id: 'm-1', slug: 's', name: 'bad\uD800name' },
      { id: 'm-1', slug: 's', name: 'a'.repeat(2049) },
    ]) {
      const { client } = makeStaticClient(table =>
        table === 'master_products'
          ? { status: 200, data: [badMaster], error: null }
          : { status: 200, data: [], error: null }
      );
      await assert.rejects(listPlaceFixesWith(client), /Failed to read place masters:/);
    }

    // Bad place_details rows
    for (const badDetail of [
      { master_id: '', province_code: 'hcm', address: null },
      { master_id: null, province_code: 'hcm', address: null },
      { master_id: 'm 1', province_code: 'hcm', address: null },
      { master_id: 'm-1', province_code: 42, address: null },
      { master_id: 'm-1', province_code: 'vn\n', address: null },
      { master_id: 'm-1', province_code: 'vn\uD800', address: null },
      { master_id: 'm-1', province_code: 'p'.repeat(129), address: null },
      { master_id: 'm-1', province_code: 'hcm', address: 123 },
      { master_id: 'm-1', province_code: 'hcm', address: 'addr\u0000x' },
      { master_id: 'm-1', province_code: 'hcm', address: 'addr\uD800x' },
      { master_id: 'm-1', province_code: 'hcm', address: 'a'.repeat(4097) },
    ]) {
      const { client } = makeStaticClient(table =>
        table === 'master_products'
          ? { status: 200, data: [{ id: 'm-1', slug: 's', name: 'Adora' }], error: null }
          : { status: 200, data: [badDetail], error: null }
      );
      await assert.rejects(listPlaceFixesWith(client), /Failed to read place_details:/);
    }

    // Duplicate master_id in place_details
    const { client: dupDetailClient } = makeStaticClient(table =>
      table === 'master_products'
        ? { status: 200, data: [{ id: 'm-1', slug: 's', name: 'Adora' }], error: null }
        : {
            status: 200,
            data: [
              { master_id: 'm-1', province_code: 'hcm', address: 'Hồ Chí Minh' },
              { master_id: 'm-1', province_code: 'hanoi', address: 'Hà Nội' },
            ],
            error: null,
          }
    );
    await assert.rejects(listPlaceFixesWith(dupDetailClient), /duplicate master_id/i);
  });

  it('fails closed on HTTP 204/205/429/500, null data, contradictory 2xx + error, and hostile clients', async () => {
    for (const badResponse of [
      { status: 204, data: [], error: null },
      { status: 205, data: [], error: null },
      { status: 429, data: [], error: null },
      { status: 500, data: [], error: null },
      { status: 200, data: null, error: null },
      { status: 200, data: [], error: { status: 500, message: 'contradictory' } },
      null,
      {},
    ]) {
      const { client } = makeStaticClient(() => badResponse);
      await assert.rejects(listPlaceFixesWith(client), /Failed to read place masters:/);
    }

    await assert.rejects(
      listPlaceFixesWith({} as unknown as RateSupabaseClient),
      /method "from" is not available/i
    );
  });
});

describe('proposePlaceFixes hardening', () => {
  it('accepts null-prototype rows and empty/whitespace provinceCode while rejecting non-array/sparse/hostile inputs', () => {
    const nullRow = Object.create(null) as Row;
    nullRow.slug = 'b-place';
    nullRow.name = 'Adora';
    nullRow.provinceCode = '  ';
    nullRow.address = '1 Lê Lợi, Hồ Chí Minh';

    const proposals = proposePlaceFixes([
      nullRow as unknown as PlaceFixInput,
      { slug: 'a-place', name: '', provinceCode: 'hanoi', address: null },
    ]);
    assert.deepEqual(
      proposals.map(p => [p.slug, p.provinceProblem, p.nameProblem, p.proposedProvince]),
      [
        ['a-place', false, true, null],
        ['b-place', true, false, 'hcm'],
      ]
    );

    class SubArray extends Array<PlaceFixInput> {}
    const revoked = Proxy.revocable<PlaceFixInput[]>([], {});
    revoked.revoke();
    const ownProtoArr: PlaceFixInput[] = [];
    Object.defineProperty(ownProtoArr, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    for (const badRows of [
      null,
      undefined,
      'rows',
      42,
      {},
      new SubArray(),
      revoked.proxy,
      ownProtoArr,
    ]) {
      assert.throws(() => proposePlaceFixes(badRows as unknown as PlaceFixInput[]), /plain array/i);
    }

    const sparse = new Array<PlaceFixInput>(2);
    sparse[0] = { slug: 'ok', name: 'Ok', provinceCode: 'hcm', address: null };
    assert.throws(() => proposePlaceFixes(sparse), /sparse/i);

    const writeOnlyElem: PlaceFixInput[] = [
      { slug: 'ok', name: 'Ok', provinceCode: 'hcm', address: null },
    ];
    Object.defineProperty(writeOnlyElem, 0, {
      configurable: true,
      enumerable: true,
      set() {
        // write-only
      },
    });
    assert.throws(() => proposePlaceFixes(writeOnlyElem), /write-only/i);

    const throwingElem: PlaceFixInput[] = [
      { slug: 'ok', name: 'Ok', provinceCode: 'hcm', address: null },
    ];
    Object.defineProperty(throwingElem, 0, {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('row boom');
      },
    });
    assert.throws(() => proposePlaceFixes(throwingElem), /getter threw/i);

    const ownProtoRow = JSON.parse(
      '{"__proto__":{"polluted":true},"slug":"s","name":"N","provinceCode":"hcm","address":null}'
    );
    const inheritedRow = Object.create({
      slug: 's',
      name: 'N',
      provinceCode: 'hcm',
      address: null,
    });
    const writeOnlyProp: Row = { slug: 's', name: 'N', provinceCode: 'hcm', address: null };
    Object.defineProperty(writeOnlyProp, 'slug', {
      configurable: true,
      enumerable: true,
      set() {
        // write-only
      },
    });
    const throwingProp: Row = { slug: 's', name: 'N', provinceCode: 'hcm', address: null };
    Object.defineProperty(throwingProp, 'name', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('name boom');
      },
    });

    for (const badRow of [
      null,
      'row',
      [],
      new Date(),
      ownProtoRow,
      inheritedRow,
      writeOnlyProp,
      throwingProp,
      { slug: '', name: 'N', provinceCode: 'hcm', address: null },
      { slug: 's', name: null, provinceCode: 'hcm', address: null },
      { slug: 's', name: 'N', provinceCode: null, address: null },
      { slug: 's', name: 'N', provinceCode: 'vn\n', address: null },
      { slug: 's', name: 'N', provinceCode: 'hcm', address: 123 },
      { slug: 's', name: 'N\uD800', provinceCode: 'hcm', address: null },
      { slug: 's', name: 'N', provinceCode: 'hcm', address: 'addr\u0000' },
    ]) {
      assert.throws(
        () => proposePlaceFixes([badRow as unknown as PlaceFixInput]),
        /proposePlaceFixes:/
      );
    }
  });
});

describe('resolveListPlaceFixesEnv and createRateSupabaseClientFromEnv', () => {
  it('resolves valid primary, fallback, loopback, null-prototype, and process.env configurations', () => {
    assert.deepEqual(
      resolveListPlaceFixesEnv({
        SUPABASE_URL: VALID_URL,
        SUPABASE_SECRET_KEY: VALID_KEY,
      }),
      { url: VALID_URL, host: 'example.supabase.co', key: VALID_KEY }
    );

    assert.deepEqual(
      resolveListPlaceFixesEnv({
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
    assert.deepEqual(resolveListPlaceFixesEnv(nullProtoEnv), {
      url: VALID_URL,
      host: 'example.supabase.co',
      key: VALID_KEY,
    });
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
        () => resolveListPlaceFixesEnv(badEnv as unknown as Record<string, string | undefined>),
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
      assert.throws(() => resolveListPlaceFixesEnv({}), /Missing SUPABASE_URL/i);
    } finally {
      delete proto.SUPABASE_URL;
      delete proto.SUPABASE_SECRET_KEY;
    }
  });

  it('rejects write-only, throwing, non-string, and whitespace primary env vars without fallback masking', () => {
    const writeOnlyKey: Record<string, string | undefined> = {
      SUPABASE_URL: VALID_URL,
      SUPABASE_KEY: VALID_KEY,
    };
    Object.defineProperty(writeOnlyKey, 'SUPABASE_SECRET_KEY', {
      configurable: true,
      enumerable: true,
      set() {
        // write-only
      },
    });
    assert.throws(() => resolveListPlaceFixesEnv(writeOnlyKey), /write-only/i);

    const throwingKey: Record<string, string | undefined> = {
      SUPABASE_URL: VALID_URL,
      SUPABASE_KEY: VALID_KEY,
    };
    Object.defineProperty(throwingKey, 'SUPABASE_SECRET_KEY', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('key boom');
      },
    });
    assert.throws(() => resolveListPlaceFixesEnv(throwingKey), /getter threw/i);

    assert.throws(
      () =>
        resolveListPlaceFixesEnv({
          SUPABASE_URL: VALID_URL,
          SUPABASE_SECRET_KEY: '   ',
          SUPABASE_KEY: VALID_KEY,
        }),
      /whitespace/i
    );

    assert.throws(
      () =>
        resolveListPlaceFixesEnv({
          SUPABASE_URL: '   ',
          NEXT_PUBLIC_SUPABASE_URL: VALID_URL,
          SUPABASE_SECRET_KEY: VALID_KEY,
        }),
      /whitespace/i
    );
  });

  it('rejects non-HTTPS/credentialed/SSRF URLs and empty/whitespace/control-char/lone-surrogate keys', () => {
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
        () => resolveListPlaceFixesEnv({ SUPABASE_URL: badUrl, SUPABASE_SECRET_KEY: VALID_KEY }),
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
        () => resolveListPlaceFixesEnv({ SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: badKey }),
        Error,
        `bad key should fail: ${JSON.stringify(badKey.slice(0, 60))}`
      );
    }
  });

  it('createRateSupabaseClientFromEnv wires validated env into factory and validates schema()', async () => {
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

    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        {} as unknown as Parameters<typeof createRateSupabaseClientFromEnv>[1]
      ),
      /createClientFn must be a function/i
    );

    for (const badClient of [null, undefined, 'client', [], {}]) {
      await assert.rejects(
        createRateSupabaseClientFromEnv(
          { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
          () => badClient
        ),
        /invalid client|\.schema\(\) method/i
      );
    }

    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        () => ({ schema: () => ({}) })
      ),
      /\.schema\("rate"\) returned an invalid client/i
    );
  });
});

describe('parseListPlaceFixesArgs and isDirectCliExecution guards', () => {
  it('accepts empty args and rejects unknown, non-plain, sparse, and hostile CLI args', () => {
    assert.doesNotThrow(() => parseListPlaceFixesArgs([]));
    assert.throws(() => parseListPlaceFixesArgs(['--apply']), /Unknown argument "--apply"/);
    assert.throws(() => parseListPlaceFixesArgs(null as unknown as string[]), /plain array/i);

    const sparse = new Array<string>(1);
    assert.throws(() => parseListPlaceFixesArgs(sparse), /sparse/i);

    assert.throws(() => parseListPlaceFixesArgs(['--bad\u0000']), /control characters/i);
    assert.throws(() => parseListPlaceFixesArgs(['--bad\uD800']), /lone surrogate/i);
    assert.throws(() => parseListPlaceFixesArgs(['a'.repeat(1025)]), /exceeds maximum length/i);
    assert.throws(() => parseListPlaceFixesArgs([123 as unknown as string]), /must be a string/i);
  });

  it('guards direct CLI execution against symlinks and invalid argv[1]', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'list-place-fixes-wave157-'));
    try {
      const targetFile = path.join(tmpDir, 'list-place-fixes.ts');
      const otherFile = path.join(tmpDir, 'other.ts');
      const linkToTarget = path.join(tmpDir, 'link-to-target.ts');
      const linkToOther = path.join(tmpDir, 'link-to-other.ts');
      const brokenLink = path.join(tmpDir, 'broken-link.ts');

      fs.writeFileSync(targetFile, '// target\n');
      fs.writeFileSync(otherFile, '// other\n');
      fs.symlinkSync(targetFile, linkToTarget);
      fs.symlinkSync(otherFile, linkToOther);
      fs.symlinkSync(path.join(tmpDir, 'does-not-exist.ts'), brokenLink);

      const targetUrl = pathToFileURL(fs.realpathSync(targetFile)).href;

      assert.equal(isDirectCliExecution(['node', targetFile], targetUrl), true);
      assert.equal(isDirectCliExecution(['node', linkToTarget], targetUrl), true);
      assert.equal(isDirectCliExecution(['node', otherFile], targetUrl), false);
      assert.equal(isDirectCliExecution(['node', linkToOther], targetUrl), false);
      assert.equal(isDirectCliExecution(['node', brokenLink], targetUrl), false);
      assert.equal(
        isDirectCliExecution(['node', path.join(tmpDir, 'missing.ts')], targetUrl),
        false
      );

      // Invalid/hostile argv[1] and moduleUrl return false without throwing
      const sparseArgv = new Array<string>(2);
      sparseArgv[0] = 'node';
      const writeOnlyArgv: unknown[] = ['node', targetFile];
      Object.defineProperty(writeOnlyArgv, 1, {
        configurable: true,
        enumerable: true,
        set() {
          // write-only
        },
      });
      const throwingArgv: unknown[] = ['node', targetFile];
      Object.defineProperty(throwingArgv, 1, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error('argv[1] boom');
        },
      });

      for (const badArgv of [
        null,
        undefined,
        'node',
        [],
        ['node'],
        ['node', ''],
        ['node', `${targetFile}\u0000`],
        ['node', `${targetFile}\n`],
        ['node', `${targetFile}\uD800`],
        ['node', 123],
        ['node', 'a'.repeat(4097)],
        sparseArgv,
        writeOnlyArgv,
        throwingArgv,
      ]) {
        assert.equal(isDirectCliExecution(badArgv, targetUrl), false);
      }

      assert.equal(isDirectCliExecution(['node', targetFile], 'https://example.com/a.ts'), false);
      assert.equal(isDirectCliExecution(['node', targetFile], null), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
