/**
 * Wave 159 hardening tests for `audit-listing-categories.ts` (DOS/Rate#5522):
 * - PostgREST read-envelope validation (omitted/`undefined`/200/206 accepted; 1xx/201/202/
 *   204/205/3xx/4xx/429/5xx/0/-0/non-integer/invalid status, non-null error, contradictory
 *   2xx + error, nested `error.status`/`error.statusCode`, non-array/null/sparse/oversized
 *   `data`, non-plain rows, own-`__proto__`, write-only/throwing accessors, revoked Proxy,
 *   and thenable traps rejected)
 * - `readAll` pagination bounds (`pageSize`, `maxPages`, `maxRows`), duplicate/non-monotonic
 *   row ID rejection across pages, and per-page timeout enforcement
 * - Strict own-property validation of `categories`, `master_products`, and `products` rows
 *   and `runListingCategoryAudit` input validation (`supabase.from`, valid `Date` `now`)
 * - `parseArgs` hardening (duplicate `--format`, non-array/sparse/non-string/control-char/
 *   lone-surrogate/oversized `argv`, preserving `/--format must be/` and `/Unknown argument/`)
 * - `resolveAuditEnv`, `createBoundedFetch`, `createRateSupabaseClientFromEnv`, `redactSecrets`,
 *   and `isDirectExecution` (`realpathSync` symlink support + fail-closed guards)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  awaitQueryResult,
  createBoundedFetch,
  createRateSupabaseClientFromEnv,
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_PAGE_TIMEOUT_MS,
  isDirectExecution,
  MAX_FETCH_TIMEOUT_MS,
  MAX_PAGE_TIMEOUT_MS,
  MAX_PAGES,
  MAX_ROWS,
  PAGE_SIZE,
  parseArgs,
  readAll,
  redactSecrets,
  resolveAuditEnv,
  runListingCategoryAudit,
  validatePostgrestReadEnvelope,
} from '../jobs/audit-listing-categories.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

const VALID_URL = 'https://example.supabase.co';
const VALID_KEY = 'sb_secret_wave159_fixture_key_01';

function makeTestJwt(payload: Record<string, unknown> | string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    typeof payload === 'string' ? payload : JSON.stringify(payload)
  ).toString('base64url');
  return `${header}.${body}.wave159_test_sig`;
}

function makeTableClient(
  handler: (table: string, range: [number, number] | null, selectedCols: string) => unknown
): {
  client: RateSupabaseClient;
  calls: Array<{ table: string; range: [number, number] | null; select: string }>;
} {
  const calls: Array<{ table: string; range: [number, number] | null; select: string }> = [];
  const client = {
    from(table: string) {
      let range: [number, number] | null = null;
      let selectedCols = '';
      const builder: Record<string, unknown> = {
        select: (cols: string) => {
          selectedCols = cols;
          return builder;
        },
        not: () => builder,
        order: () => builder,
        range: (from: number, to: number) => {
          range = [from, to];
          return builder;
        },
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
          calls.push({ table, range, select: selectedCols });
          return Promise.resolve()
            .then(() => handler(table, range, selectedCols))
            .then(resolve, reject);
        },
      };
      for (const banned of ['insert', 'update', 'upsert', 'delete', 'rpc']) {
        builder[banned] = () => {
          throw new Error(`unexpected write call ${banned} on ${table}`);
        };
      }
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

function makeStandardTables(): Record<string, Row[]> {
  return {
    categories: [
      { id: 'c1', slug: 'cameras' },
      { id: 'c2', slug: 'smartphones' },
    ],
    master_products: [
      { id: 'm1', status: 'published', category_id: 'c1' },
      { id: 'm2', status: 'draft', category_id: null },
    ],
    products: [
      {
        id: 'p1',
        platform: 'tgdd',
        title: 'Action Cam',
        cluster_id: 'm1',
        category_id: 'c2',
      },
      {
        id: 'p2',
        platform: 'tiki',
        title: 'Matched Cam',
        cluster_id: 'm1',
        category_id: 'c1',
      },
    ],
  };
}

describe('validatePostgrestReadEnvelope and awaitQueryResult hardening', () => {
  it('accepts omitted status, status: undefined, 200, 206, null-prototype records, and materializes getters once', () => {
    const cleanOmitted = validatePostgrestReadEnvelope({
      data: [{ id: '1', slug: 'cameras' }],
      error: null,
    });
    assert.equal(cleanOmitted.ok, true);
    if (cleanOmitted.ok) {
      assert.equal(cleanOmitted.status, undefined);
      assert.deepEqual(cleanOmitted.rows, [{ id: '1', slug: 'cameras' }]);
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
      assert.equal(getterCalls, 1);
    }
  });

  it('rejects non-plain, own-__proto__, revoked Proxy, incomplete, and accessor-trapped envelopes', () => {
    const { proxy: revoked, revoke } = Proxy.revocable({ data: [], error: null }, {});
    revoke();
    class CustomEnvelope {
      data: Row[] = [];
      error = null;
    }
    const ownProtoEnv = JSON.parse('{"__proto__":{},"data":[],"error":null}') as unknown;

    for (const bad of [
      null,
      undefined,
      'ok',
      42,
      [],
      new Date(),
      new Map(),
      new CustomEnvelope(),
      revoked,
      ownProtoEnv,
      {},
      { data: [] },
      { error: null },
      { data: [], error: undefined },
    ]) {
      const res = validatePostgrestReadEnvelope(bad);
      assert.equal(res.ok, false);
    }

    for (const field of ['status', 'error', 'data'] as const) {
      const writeOnly: Row = { data: [], error: null };
      Object.defineProperty(writeOnly, field, { set() {}, enumerable: true });
      const woRes = validatePostgrestReadEnvelope(writeOnly);
      assert.equal(woRes.ok, false);
      if (!woRes.ok) assert.match(woRes.errorMessage, /write-only/);

      const throwing: Row = { data: [], error: null };
      Object.defineProperty(throwing, field, {
        get() {
          throw new Error('getter boom');
        },
        enumerable: true,
      });
      const thRes = validatePostgrestReadEnvelope(throwing);
      assert.equal(thRes.ok, false);
      if (!thRes.ok) assert.match(thRes.errorMessage, /getter threw/);
    }
  });

  it('fails closed on 1xx, 204, 205, 3xx, 4xx, 429, 5xx, 0, -0, and non-integer/invalid statuses', () => {
    for (const status of [
      0,
      -0,
      -1,
      99,
      100,
      102,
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
      429,
      500,
      502,
      503,
      504,
      600,
      200.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '200',
      null,
      true,
      {},
    ]) {
      const res = validatePostgrestReadEnvelope({ status, data: [], error: null });
      assert.equal(res.ok, false, `status ${String(status)} must be rejected`);
      if (!res.ok) {
        assert.match(res.errorMessage, /HTTP status/);
      }
    }
  });

  it('rejects non-null error including contradictory 2xx + error, nested error.status, non-plain errors, and redacts secrets', () => {
    const simpleErr = validatePostgrestReadEnvelope({
      data: null,
      error: { message: 'boom' },
    });
    assert.equal(simpleErr.ok, false);
    if (!simpleErr.ok) {
      assert.equal(simpleErr.errorMessage, 'boom');
    }

    const contradictory = validatePostgrestReadEnvelope({
      status: 200,
      data: [{ id: '1' }],
      error: { message: 'rls denied' },
    });
    assert.equal(contradictory.ok, false);
    if (!contradictory.ok) {
      assert.match(contradictory.errorMessage, /contradictory HTTP 200.*rls denied/);
    }

    const contradictoryNested = validatePostgrestReadEnvelope({
      status: 206,
      data: [],
      error: { status: 500, message: 'upstream failed' },
    });
    assert.equal(contradictoryNested.ok, false);
    if (!contradictoryNested.ok) {
      assert.match(
        contradictoryNested.errorMessage,
        /contradictory HTTP 206 \(error\.status 500\).*upstream failed/
      );
    }

    const nestedStatus = validatePostgrestReadEnvelope({
      data: null,
      error: { status: 429, message: 'rate limited' },
    });
    assert.equal(nestedStatus.ok, false);
    if (!nestedStatus.ok) {
      assert.match(nestedStatus.errorMessage, /HTTP 429.*rate limited/);
    }

    const nestedStatusCode = validatePostgrestReadEnvelope({
      data: null,
      error: { statusCode: 503, details: 'service unavailable' },
    });
    assert.equal(nestedStatusCode.ok, false);
    if (!nestedStatusCode.ok) {
      assert.match(nestedStatusCode.errorMessage, /HTTP 503.*service unavailable/);
    }

    const secretErr = validatePostgrestReadEnvelope({
      data: null,
      error: { message: `Auth failed for Bearer ${VALID_KEY}` },
    });
    assert.equal(secretErr.ok, false);
    if (!secretErr.ok) {
      assert.ok(!secretErr.errorMessage.includes(VALID_KEY));
      assert.match(secretErr.errorMessage, /\[REDACTED\]/);
    }

    for (const nonPlainErr of [
      'string error',
      new Error('err instance'),
      true,
      42,
      -0,
      10n,
      Symbol('e'),
      ['arr'],
      new Date(),
      JSON.parse('{"__proto__":{},"message":"x"}') as unknown,
    ]) {
      const res = validatePostgrestReadEnvelope({ status: 200, data: [], error: nonPlainErr });
      assert.equal(res.ok, false);
    }

    for (const prop of ['status', 'statusCode', 'code', 'message', 'details'] as const) {
      const woErr: Row = {};
      Object.defineProperty(woErr, prop, { set() {}, enumerable: true });
      assert.equal(validatePostgrestReadEnvelope({ data: null, error: woErr }).ok, false);

      const thErr: Row = {};
      Object.defineProperty(thErr, prop, {
        get() {
          throw new Error('boom');
        },
        enumerable: true,
      });
      assert.equal(validatePostgrestReadEnvelope({ data: null, error: thErr }).ok, false);
    }
  });

  it('rejects non-array, subclass, own-__proto__, sparse, write-only, throwing, and oversized data arrays and hostile rows', () => {
    class SubArray extends Array {}
    const sub = new SubArray();
    sub.push({ id: '1' });

    const ownProtoArr: unknown[] = [{ id: '1' }];
    Object.defineProperty(ownProtoArr, '__proto__', {
      value: {},
      enumerable: true,
      configurable: true,
    });

    const sparse = new Array(2);
    sparse[0] = { id: '1' };

    const writeOnlyIdx: unknown[] = [{ id: '1' }];
    Object.defineProperty(writeOnlyIdx, 0, { set() {}, enumerable: true, configurable: true });

    const throwingIdx: unknown[] = [{ id: '1' }];
    Object.defineProperty(throwingIdx, 0, {
      get() {
        throw new Error('idx boom');
      },
      enumerable: true,
      configurable: true,
    });

    for (const badData of [
      null,
      undefined,
      'rows',
      123,
      { 0: { id: '1' }, length: 1 },
      sub,
      ownProtoArr,
      sparse,
      writeOnlyIdx,
      throwingIdx,
    ]) {
      assert.equal(validatePostgrestReadEnvelope({ data: badData, error: null }).ok, false);
    }

    const oversized = validatePostgrestReadEnvelope(
      { data: [{ id: '1' }, { id: '2' }, { id: '3' }], error: null },
      { maxPageSize: 2 }
    );
    assert.equal(oversized.ok, false);
    if (!oversized.ok) {
      assert.match(oversized.errorMessage, /oversized page/);
    }

    for (const badOpts of [
      null,
      [],
      { maxPageSize: 0 },
      { maxPageSize: -0 },
      { maxPageSize: 1.5 },
      { maxPageSize: PAGE_SIZE + 1 },
      { maxPageSize: '10' },
    ]) {
      assert.equal(
        validatePostgrestReadEnvelope(
          { data: [], error: null },
          badOpts as unknown as { maxPageSize?: number }
        ).ok,
        false
      );
    }

    const { proxy: revokedRow, revoke } = Proxy.revocable({ id: '1' }, {});
    revoke();
    const woRow: Row = {};
    Object.defineProperty(woRow, 'id', { set() {}, enumerable: true });
    const thRow: Row = {};
    Object.defineProperty(thRow, 'id', {
      get() {
        throw new Error('row boom');
      },
      enumerable: true,
    });
    const ownProtoRow = JSON.parse('{"__proto__":{},"id":"1"}') as unknown;

    for (const badRow of [null, 'x', [], new Date(), revokedRow, woRow, thRow, ownProtoRow]) {
      assert.equal(validatePostgrestReadEnvelope({ data: [badRow], error: null }).ok, false);
    }
  });

  it('isolates hostile thenables, accessor-then traps, and revoked proxies in awaitQueryResult', async () => {
    const direct = await awaitQueryResult({ data: [], error: null });
    assert.deepEqual(direct.raw, { data: [], error: null });

    const promised = await awaitQueryResult(Promise.resolve({ data: [{ id: '1' }], error: null }));
    assert.deepEqual(promised.raw, { data: [{ id: '1' }], error: null });

    const thenable = {
      then(resolve: (v: unknown) => void) {
        resolve({ data: [{ id: '2' }], error: null });
      },
    };
    const fromThenable = await awaitQueryResult(thenable);
    assert.deepEqual(fromThenable.raw, { data: [{ id: '2' }], error: null });

    const trappedEnvelope: Row = { data: [], error: null };
    Object.defineProperty(trappedEnvelope, 'then', {
      get() {
        throw new Error('then getter trap');
      },
    });
    const trappedDirect = await awaitQueryResult(trappedEnvelope);
    assert.equal(validatePostgrestReadEnvelope(trappedDirect.raw).ok, false);
    const trappedResolved = await awaitQueryResult({
      then(resolve: (v: unknown) => void) {
        resolve(trappedEnvelope);
      },
    });
    assert.equal(validatePostgrestReadEnvelope(trappedResolved.raw).ok, false);

    const writeOnlyThen = {};
    Object.defineProperty(writeOnlyThen, 'then', { set() {} });
    const woRes = await awaitQueryResult(writeOnlyThen);
    assert.equal(validatePostgrestReadEnvelope(woRes.raw).ok, false);

    const { proxy: revoked, revoke } = Proxy.revocable({ data: [], error: null }, {});
    revoke();
    const revokedRes = await awaitQueryResult(revoked);
    assert.equal(validatePostgrestReadEnvelope(revokedRes.raw).ok, false);
  });
});

describe('readAll pagination, duplicate/non-monotonic IDs, caps, and per-page timeout', () => {
  it('reads multiple ordered pages cleanly and stops on a short final page', async () => {
    const pages: Row[][] = [
      [{ id: 'a1' }, { id: 'a2' }],
      [{ id: 'a3' }, { id: 'a4' }],
      [{ id: 'a5' }],
    ];
    const seenRanges: Array<[number, number]> = [];
    const rows = await readAll(
      'categories',
      (from, to) => {
        seenRanges.push([from, to]);
        return Promise.resolve({
          status: 200,
          data: pages[from / 2] ?? [],
          error: null,
        });
      },
      { pageSize: 2, maxPages: 10, maxRows: 10, pageTimeoutMs: 5000 }
    );
    assert.deepEqual(
      rows.map(r => r.id),
      ['a1', 'a2', 'a3', 'a4', 'a5']
    );
    assert.deepEqual(seenRanges, [
      [0, 1],
      [2, 3],
      [4, 5],
    ]);
  });

  it('rejects duplicate IDs within a page and across pages', async () => {
    await assert.rejects(
      readAll(
        'categories',
        () => Promise.resolve({ data: [{ id: 'a1' }, { id: 'a1' }], error: null }),
        { pageSize: 10 }
      ),
      /Failed to read categories: duplicate id "a1"/
    );

    const pages: Row[][] = [
      [{ id: 'a1' }, { id: 'a2' }],
      [{ id: 'a2' }, { id: 'a3' }],
    ];
    await assert.rejects(
      readAll(
        'master_products',
        from => Promise.resolve({ data: pages[from / 2] ?? [], error: null }),
        { pageSize: 2 }
      ),
      /Failed to read master_products: duplicate id "a2"/
    );
  });

  it('rejects non-monotonic IDs across pages', async () => {
    const pages: Row[][] = [[{ id: 'b1' }, { id: 'b2' }], [{ id: 'a9' }]];
    await assert.rejects(
      readAll('listings', from => Promise.resolve({ data: pages[from / 2] ?? [], error: null }), {
        pageSize: 2,
      }),
      /Failed to read listings: non-monotonic id "a9" across pages after "b2"/
    );
  });

  it('rejects oversized pages, maxPages ceiling, and MAX_ROWS total row cap', async () => {
    assert.equal(PAGE_SIZE, 1000);
    assert.equal(MAX_PAGES, 2000);
    assert.equal(MAX_ROWS, 500_000);
    assert.equal(DEFAULT_PAGE_TIMEOUT_MS, 30_000);
    assert.equal(MAX_PAGE_TIMEOUT_MS, 120_000);

    await assert.rejects(
      readAll(
        'categories',
        () => Promise.resolve({ data: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }], error: null }),
        { pageSize: 2 }
      ),
      /Failed to read categories: PostgREST returned oversized page/
    );

    await assert.rejects(
      readAll(
        'categories',
        from =>
          Promise.resolve({
            data: [{ id: `id-${String(from).padStart(4, '0')}` }],
            error: null,
          }),
        { pageSize: 1, maxPages: 2 }
      ),
      /Failed to read categories: more than 2 pages/
    );

    await assert.rejects(
      readAll(
        'listings',
        from =>
          Promise.resolve({
            data: [
              { id: `id-${String(from).padStart(4, '0')}` },
              { id: `id-${String(from + 1).padStart(4, '0')}` },
            ],
            error: null,
          }),
        { pageSize: 2, maxPages: 10, maxRows: 3 }
      ),
      /Failed to read listings: exceeded total row cap \(3\)/
    );
  });

  it('enforces per-page timeout and wraps sync/async page failures with secret redaction', async () => {
    await assert.rejects(
      readAll('master_products', () => new Promise(() => {}), { pageTimeoutMs: 25 }),
      /Failed to read master_products: page 0 timed out after 25ms/
    );

    await assert.rejects(
      readAll('listings', () => {
        throw new Error(`sync failure with ${VALID_KEY}`);
      }),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^Failed to read listings:/);
        assert.ok(!err.message.includes(VALID_KEY));
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      }
    );

    await assert.rejects(
      readAll('categories', () => Promise.reject(new Error(`async Bearer ${VALID_KEY}`))),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^Failed to read categories:/);
        assert.ok(!err.message.includes(VALID_KEY));
        return true;
      }
    );
  });

  it('rejects non-function callback and invalid ReadAllOptions', async () => {
    await assert.rejects(
      readAll('categories', null as unknown as () => unknown),
      /Failed to read categories: page callback must be a function/
    );

    for (const badOpts of [
      null,
      [],
      { pageSize: 0 },
      { pageSize: PAGE_SIZE + 1 },
      { maxPages: 0 },
      { maxPages: MAX_PAGES + 1 },
      { maxRows: -0 },
      { maxRows: MAX_ROWS + 1 },
      { pageTimeoutMs: 0 },
      { pageTimeoutMs: MAX_PAGE_TIMEOUT_MS + 1 },
    ]) {
      await assert.rejects(
        readAll(
          'categories',
          () => Promise.resolve({ data: [], error: null }),
          badOpts as unknown as { pageSize?: number }
        )
      );
    }
  });
});

describe('runListingCategoryAudit input validation and strict row parsing', () => {
  it('validates supabase client and now Date before querying', async () => {
    const { proxy: revoked, revoke } = Proxy.revocable({ from: () => ({}) }, {});
    revoke();
    const woFrom = {};
    Object.defineProperty(woFrom, 'from', { set() {} });

    for (const badClient of [
      null,
      undefined,
      [],
      {},
      { from: 'not-a-function' },
      woFrom,
      revoked,
    ]) {
      await assert.rejects(
        runListingCategoryAudit(badClient as unknown as RateSupabaseClient),
        /valid Supabase client/
      );
    }

    const { client, calls } = makeTableClient(() => ({ data: [], error: null }));
    for (const badNow of [
      new Date(Number.NaN),
      '2026-12-27T00:00:00Z',
      Date.now(),
      { getTime: () => Date.now() },
      null,
    ]) {
      await assert.rejects(
        runListingCategoryAudit(client, badNow as unknown as Date),
        /valid Date instance/
      );
    }
    assert.equal(calls.length, 0);
  });

  it('queries exact read-only columns and runs a multi-page audit accurately', async () => {
    const tables = makeStandardTables();
    const { client, calls } = makeTableClient((table, range) => {
      const all = tables[table] ?? [];
      const slice = range ? all.slice(range[0], range[1] + 1) : all;
      return { status: 200, data: slice, error: null };
    });

    const at = new Date('2026-12-27T03:00:00.000Z');
    const report = await runListingCategoryAudit(client, at, { pageSize: 1 });
    assert.equal(report.generatedAt, at.toISOString());
    assert.equal(report.listingsChecked, 2);
    assert.deepEqual(
      report.mismatches.map(m => m.listingId),
      ['p1']
    );

    const selectsByTable = new Map(calls.map(c => [c.table, c.select]));
    assert.equal(selectsByTable.get('categories'), 'id, slug');
    assert.equal(selectsByTable.get('master_products'), 'id, status, category_id');
    assert.equal(selectsByTable.get('products'), 'id, platform, title, cluster_id, category_id');
  });

  it('fails closed on PostgREST HTTP 204/205/429/500 and non-array data across tables', async () => {
    for (const badEnvelope of [
      { status: 204, data: [], error: null },
      { status: 205, data: [], error: null },
      { status: 429, data: null, error: null },
      { status: 500, data: [], error: null },
      { status: 200, data: null, error: null },
      { status: 200, data: { id: 'c1' }, error: null },
    ]) {
      const { client } = makeTableClient(() => badEnvelope);
      await assert.rejects(
        runListingCategoryAudit(client),
        /^Error: Failed to read categories:|Failed to read categories:/
      );
    }
  });

  it('rejects malformed rows, inherited fields, missing/non-string required columns, and wrong-type category_id', async () => {
    const badCategoryCases: Row[] = [
      { id: 'c1' },
      { id: 'c1', slug: '' },
      { id: 'c1', slug: 123 },
      { id: 'c1', slug: 'has space' },
      { id: 'c1', slug: 'bad\nslug' },
      { id: 'c1', slug: 'bad\uD800slug' },
      { slug: 'cameras' },
    ];
    for (const badRow of badCategoryCases) {
      const { client } = makeTableClient(table =>
        table === 'categories' ? { data: [badRow], error: null } : { data: [], error: null }
      );
      await assert.rejects(runListingCategoryAudit(client), /Failed to read categories:/);
    }

    const badMasterCases: Row[] = [
      { id: 'm1', category_id: 'c1' },
      { id: 'm1', status: 1, category_id: 'c1' },
      { id: 'm1', status: '', category_id: 'c1' },
      { id: 'm1', status: 'published', category_id: 42 },
      { id: 'm1', status: 'published', category_id: true },
      { id: 'm1', status: 'published', category_id: {} },
      { id: 'm1', status: 'published', category_id: [] },
      { id: 'm1', status: 'published', category_id: '' },
      { id: 'm1', status: 'published', category_id: ' c1 ' },
      { id: 'm1', status: 'published', category_id: 'c1\uD800' },
    ];
    for (const badRow of badMasterCases) {
      const tables = makeStandardTables();
      tables.master_products = [badRow];
      const { client } = makeTableClient(table => ({ data: tables[table] ?? [], error: null }));
      await assert.rejects(runListingCategoryAudit(client), /Failed to read master_products:/);
    }

    const badListingCases: Row[] = [
      { id: 'p1', title: 'T', cluster_id: 'm1', category_id: 'c1' },
      { id: 'p1', platform: 123, title: 'T', cluster_id: 'm1', category_id: 'c1' },
      { id: 'p1', platform: 'tgdd', cluster_id: 'm1', category_id: 'c1' },
      { id: 'p1', platform: 'tgdd', title: 99, cluster_id: 'm1', category_id: 'c1' },
      { id: 'p1', platform: 'tgdd', title: null, cluster_id: 'm1', category_id: 'c1' },
      { id: 'p1', platform: 'tgdd', title: 'T', cluster_id: null, category_id: 'c1' },
      { id: 'p1', platform: 'tgdd', title: 'T', cluster_id: '', category_id: 'c1' },
      { id: 'p1', platform: 'tgdd', title: 'T', cluster_id: 'm1', category_id: 999 },
      { id: 'p1', platform: 'tgdd', title: 'T', cluster_id: 'm1', category_id: '' },
      { id: 'p1', platform: 'tgdd', title: 'T', cluster_id: 'm1', category_id: 'c1\nc2' },
    ];
    for (const badRow of badListingCases) {
      const tables = makeStandardTables();
      tables.products = [badRow];
      const { client } = makeTableClient(table => ({ data: tables[table] ?? [], error: null }));
      await assert.rejects(runListingCategoryAudit(client), /Failed to read listings:/);
    }

    // Nullable master_products.status (DB TEXT without NOT NULL) maps to '' instead of aborting,
    // and scraped display-only listing titles with control chars / lone surrogates / >4096 chars
    // are sanitized rather than aborting the whole audit.
    const nullableAndScrapedTables: Record<string, Row[]> = {
      categories: [
        { id: 'c1', slug: 'cameras' },
        { id: 'c2', slug: 'smartphones' },
      ],
      master_products: [{ id: 'm1', status: null, category_id: 'c1' }],
      products: [
        {
          id: 'p1',
          platform: 'tgdd',
          title: `Cam\u0000\u0085\uD800 ${'x'.repeat(4200)}`,
          cluster_id: 'm1',
          category_id: 'c2',
        },
      ],
    };
    const { client: lenientClient } = makeTableClient(table => ({
      data: nullableAndScrapedTables[table] ?? [],
      error: null,
    }));
    const lenientReport = await runListingCategoryAudit(
      lenientClient,
      new Date('2026-12-27T03:00:00.000Z')
    );
    assert.equal(lenientReport.mismatches.length, 1);
    assert.equal(lenientReport.mismatches[0]?.masterStatus, '');
    assert.ok((lenientReport.mismatches[0]?.title.length ?? 0) <= 4096);
    assert.ok(!/\p{Cc}/u.test(lenientReport.mismatches[0]?.title ?? ''));
    assert.ok(!(lenientReport.mismatches[0]?.title ?? '').includes('\uD800'));

    // Prototype-inherited properties must not satisfy required columns.
    const inheritedCat = Object.create({ slug: 'cameras' }) as Row;
    inheritedCat.id = 'c1';
    const { client: protoClient } = makeTableClient(table =>
      table === 'categories' ? { data: [inheritedCat], error: null } : { data: [], error: null }
    );
    await assert.rejects(runListingCategoryAudit(protoClient), /Failed to read categories:/);
  });
});

describe('parseArgs hardening', () => {
  it('accepts valid --format variants and defaults to markdown', () => {
    assert.deepEqual(parseArgs([]), { format: 'markdown' });
    assert.deepEqual(parseArgs(['--format', 'markdown']), { format: 'markdown' });
    assert.deepEqual(parseArgs(['--format', 'json']), { format: 'json' });
    assert.deepEqual(parseArgs(['--format', 'ids']), { format: 'ids' });
    assert.deepEqual(parseArgs(['--format=markdown']), { format: 'markdown' });
    assert.deepEqual(parseArgs(['--format=json']), { format: 'json' });
    assert.deepEqual(parseArgs(['--format=ids']), { format: 'ids' });
  });

  it('rejects duplicate --format, missing/invalid values, and unknown arguments with preserved error patterns', () => {
    assert.throws(() => parseArgs(['--format', 'json', '--format', 'ids']), /--format is repeated/);
    assert.throws(() => parseArgs(['--format=json', '--format=markdown']), /--format is repeated/);
    assert.throws(() => parseArgs(['--format', 'json', '--format=json']), /--format is repeated/);

    assert.throws(() => parseArgs(['--format']), /--format must be/);
    assert.throws(() => parseArgs(['--format', '--json']), /--format must be/);
    assert.throws(() => parseArgs(['--format', 'csv']), /--format must be/);
    assert.throws(() => parseArgs(['--format=']), /--format must be/);
    assert.throws(() => parseArgs(['--format=JSON']), /--format must be/);
    assert.throws(() => parseArgs(['--format', ' json ']), /--format must be/);

    assert.throws(() => parseArgs(['--write']), /Unknown argument/);
    assert.throws(() => parseArgs(['--help']), /Unknown argument/);
    assert.throws(() => parseArgs(['-f', 'json']), /Unknown argument/);
    assert.throws(() => parseArgs(['--format-extra=json']), /Unknown argument/);
  });

  it('rejects non-array, subclass, own-__proto__, sparse, write-only, throwing, non-string, control-char, lone-surrogate, and oversized argv', () => {
    class ArgvSub extends Array<string> {}
    const sub = new ArgvSub('--format=json');

    const ownProtoArgv: string[] = ['--format=json'];
    Object.defineProperty(ownProtoArgv, '__proto__', {
      value: {},
      enumerable: true,
      configurable: true,
    });

    const sparse = new Array<string>(2);
    sparse[1] = 'json';

    const writeOnly: string[] = ['--format=json'];
    Object.defineProperty(writeOnly, 0, { set() {}, enumerable: true, configurable: true });

    const throwing: string[] = ['--format=json'];
    Object.defineProperty(throwing, 0, {
      get() {
        throw new Error('arg boom');
      },
      enumerable: true,
      configurable: true,
    });

    const { proxy: revoked, revoke } = Proxy.revocable(['--format=json'], {});
    revoke();

    for (const bad of [
      null,
      undefined,
      '--format=json',
      { 0: '--format=json', length: 1 },
      sub,
      ownProtoArgv,
      sparse,
      writeOnly,
      throwing,
      revoked,
      [123],
      [null],
      ['--format', 'json\n'],
      ['--format', 'json\u0000'],
      ['--format', 'json\uD800'],
      ['--format=' + 'a'.repeat(1025)],
      Array.from({ length: 65 }, () => '--format=json'),
    ]) {
      assert.throws(() => parseArgs(bad as unknown as readonly string[]));
    }
  });
});

describe('resolveAuditEnv, createBoundedFetch, createRateSupabaseClientFromEnv, redactSecrets, and isDirectExecution', () => {
  it('resolves primary and fallback env vars with trim-first fallback for whitespace-only primaries', () => {
    const primary = resolveAuditEnv({
      SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: VALID_KEY,
    });
    assert.deepEqual(primary, {
      url: VALID_URL,
      host: 'example.supabase.co',
      key: VALID_KEY,
    });

    const fallback = resolveAuditEnv({
      SUPABASE_URL: '   ',
      NEXT_PUBLIC_SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: '   ',
      SUPABASE_KEY: VALID_KEY,
    });
    assert.deepEqual(fallback, {
      url: VALID_URL,
      host: 'example.supabase.co',
      key: VALID_KEY,
    });

    const loopback = resolveAuditEnv({
      SUPABASE_URL: 'http://127.0.0.1:54321',
      SUPABASE_SECRET_KEY: makeTestJwt({ role: 'service_role' }),
    });
    assert.equal(loopback.url, 'http://127.0.0.1:54321');
  });

  it('rejects hostile env objects, whitespace, control chars, lone surrogates, non-ASCII, SSRF URLs, and anon/publishable keys', () => {
    const { proxy: revoked, revoke } = Proxy.revocable(
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      {}
    );
    revoke();
    const ownProtoEnv = JSON.parse(
      `{"__proto__":{},"SUPABASE_URL":"${VALID_URL}","SUPABASE_SECRET_KEY":"${VALID_KEY}"}`
    ) as unknown;
    const inheritedEnv = Object.create({
      SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: VALID_KEY,
    }) as Record<string, string | undefined>;
    const woEnv: Record<string, string | undefined> = { SUPABASE_URL: VALID_URL };
    Object.defineProperty(woEnv, 'SUPABASE_SECRET_KEY', { set() {}, enumerable: true });
    const thEnv: Record<string, string | undefined> = { SUPABASE_URL: VALID_URL };
    Object.defineProperty(thEnv, 'SUPABASE_SECRET_KEY', {
      get() {
        throw new Error('env boom');
      },
      enumerable: true,
    });

    for (const badEnv of [
      null,
      'not-an-object',
      42,
      [],
      new Date(),
      revoked,
      ownProtoEnv,
      inheritedEnv,
      woEnv,
      thEnv,
      {},
      { SUPABASE_URL: '   ', SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: '   ' },
      { SUPABASE_URL: ` ${VALID_URL} `, SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: ` ${VALID_KEY}` },
      { SUPABASE_URL: `${VALID_URL}\r\nX-Inject: 1`, SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: `${VALID_KEY}\n` },
      { SUPABASE_URL: '\t', NEXT_PUBLIC_SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: `${VALID_URL}\uD800`, SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: `${VALID_KEY}\uDC00` },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: 'key-with-é-non-ascii' },
      { SUPABASE_URL: 'http://example.supabase.co', SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: 'https://user:pass@example.supabase.co', SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: 'https://example.supabase.co?foo=1', SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: 'https://169.254.169.254', SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: 'https://metadata.google.internal', SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: 'sb_publishable_fixture' },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: 'SB_PUBLISHABLE_fixture' },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: makeTestJwt({ role: 'anon' }) },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: makeTestJwt({ role: ' ANON ' }) },
      { SUPABASE_URL: 123, SUPABASE_SECRET_KEY: VALID_KEY },
    ]) {
      assert.throws(() => resolveAuditEnv(badEnv as unknown as Record<string, string | undefined>));
    }
  });

  it('enforces bounded timeouts and caller abort propagation in createBoundedFetch', async () => {
    assert.equal(DEFAULT_FETCH_TIMEOUT_MS, 30_000);
    assert.equal(MAX_FETCH_TIMEOUT_MS, 120_000);

    assert.throws(() => createBoundedFetch(null as unknown as typeof fetch));
    for (const badTimeout of [0, -0, -5, 1.5, Number.NaN, MAX_FETCH_TIMEOUT_MS + 1]) {
      assert.throws(() => createBoundedFetch(globalThis.fetch, badTimeout));
    }

    let observedSignal: AbortSignal | undefined;
    const okFetch = createBoundedFetch(async (_input, init) => {
      observedSignal = init?.signal ?? undefined;
      return new Response('ok', { status: 200 });
    }, 1000);
    const res = await okFetch('https://example.supabase.co/rest/v1/categories');
    assert.equal(res.status, 200);
    assert.ok(observedSignal instanceof AbortSignal);
    assert.equal(observedSignal.aborted, false);

    let abortedOnTimeout = false;
    const hangingFetch = createBoundedFetch(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortedOnTimeout = true;
            reject(init.signal?.reason ?? new Error('aborted'));
          });
        }),
      25
    );
    await assert.rejects(
      hangingFetch('https://example.supabase.co/rest/v1/categories'),
      /timed out after 25ms/
    );
    assert.equal(abortedOnTimeout, true);

    // Even a baseFetch that ignores init.signal must still time out.
    const ignoringFetch = createBoundedFetch(() => new Promise(() => {}), 25);
    await assert.rejects(
      ignoringFetch('https://example.supabase.co/rest/v1/categories'),
      /timed out after 25ms/
    );

    // Caller AbortSignal propagates to the wrapped request.
    const callerController = new AbortController();
    let seenCallerAbort = false;
    const abortableFetch = createBoundedFetch(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            seenCallerAbort = true;
            reject(new Error('caller cancelled'));
          });
        }),
      5000
    );
    const reqPromise = abortableFetch('https://example.supabase.co/rest/v1/categories', {
      signal: callerController.signal,
    });
    callerController.abort(new Error('stop'));
    await assert.rejects(reqPromise, /caller cancelled/);
    assert.equal(seenCallerAbort, true);
  });

  it('wires bounded fetch and non-persisting auth options in createRateSupabaseClientFromEnv', async () => {
    let capturedUrl = '';
    let capturedKey = '';
    let capturedOptions: unknown;
    let scopedName = '';
    const fakeScoped = { from: () => ({}) };

    const client = await createRateSupabaseClientFromEnv(
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      (url, key, opts) => {
        capturedUrl = url;
        capturedKey = key;
        capturedOptions = opts;
        return {
          schema(name: string) {
            scopedName = name;
            return fakeScoped;
          },
        };
      },
      {
        fetch: async () => new Response('ok', { status: 200 }),
        timeoutMs: 5000,
      }
    );

    assert.equal(client, fakeScoped);
    assert.equal(capturedUrl, VALID_URL);
    assert.equal(capturedKey, VALID_KEY);
    assert.equal(scopedName, 'rate');
    const opts = capturedOptions as {
      auth: Record<string, unknown>;
      global: { fetch: unknown };
    };
    assert.deepEqual(opts.auth, {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    });
    assert.equal(typeof opts.global.fetch, 'function');

    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        'not-a-fn' as unknown as () => unknown
      ),
      /createClientFn must be a function/
    );
    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        () => ({})
      ),
      /\.schema\(\) method/
    );
    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        () => ({ schema: () => ({}) })
      ),
      /\.schema\("rate"\) returned an invalid client/
    );
  });

  it('redacts secrets in fatal error logs while preserving normal error messages', () => {
    assert.equal(redactSecrets('boom'), 'boom');
    assert.equal(
      redactSecrets(new Error('Failed to read master_products: boom')),
      'Failed to read master_products: boom'
    );

    const jwt = makeTestJwt({ role: 'service_role' });
    const raw = [
      `Authorization: Bearer ${jwt}`,
      `apikey=${VALID_KEY}`,
      `https://admin:supersecret@example.supabase.co/rest/v1?apikey=abc123456&x=1`,
      `custom=my-opaque-secret-token-999`,
      `line1\nline2\u0000`,
    ].join(' ');
    const cleaned = redactSecrets(new Error(raw), ['my-opaque-secret-token-999']);
    assert.ok(!cleaned.includes(jwt));
    assert.ok(!cleaned.includes(VALID_KEY));
    assert.ok(!cleaned.includes('supersecret'));
    assert.ok(!cleaned.includes('abc123456'));
    assert.ok(!cleaned.includes('my-opaque-secret-token-999'));
    assert.ok(!/[\r\n\0]/.test(cleaned));
    assert.match(cleaned, /\[REDACTED\]/);

    const hostileErr = new Error('ignored');
    Object.defineProperty(hostileErr, 'message', {
      get() {
        throw new Error('message getter boom');
      },
    });
    assert.equal(redactSecrets(hostileErr), 'unknown error');
  });

  it('guards isDirectExecution across direct paths, symlinks via realpathSync, and hostile inputs', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-audit-5522-'));
    try {
      const realFile = path.join(tmpDir, 'audit-listing-categories.ts');
      const linkFile = path.join(tmpDir, 'audit-symlink.ts');
      fs.writeFileSync(realFile, '// fixture\n', 'utf8');
      fs.symlinkSync(realFile, linkFile);

      const moduleUrl = pathToFileURL(realFile).href;
      assert.equal(isDirectExecution(['node', realFile], moduleUrl), true);
      assert.equal(isDirectExecution(['node', linkFile], moduleUrl), true);
      assert.equal(isDirectExecution(['node', path.join(tmpDir, 'other.ts')], moduleUrl), false);
      assert.equal(isDirectExecution(['node'], moduleUrl), false);
      assert.equal(isDirectExecution(null, moduleUrl), false);
      assert.equal(isDirectExecution(['node', 'bad\npath'], moduleUrl), false);
      assert.equal(isDirectExecution(['node', 'bad\uD800path'], moduleUrl), false);
      assert.equal(isDirectExecution(['node', realFile], 'https://example.com/a.ts'), false);

      const sparse: string[] = [];
      sparse.length = 2;
      assert.equal(isDirectExecution(sparse, moduleUrl), false);

      const woArgv: string[] = ['node', realFile];
      Object.defineProperty(woArgv, 1, { set() {}, enumerable: true, configurable: true });
      assert.equal(isDirectExecution(woArgv, moduleUrl), false);

      const thArgv: string[] = ['node', realFile];
      Object.defineProperty(thArgv, 1, {
        get() {
          throw new Error('argv boom');
        },
        enumerable: true,
        configurable: true,
      });
      assert.equal(isDirectExecution(thArgv, moduleUrl), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
