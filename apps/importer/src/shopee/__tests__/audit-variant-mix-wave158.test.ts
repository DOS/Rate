/**
 * Wave 158 hardening tests for `audit-variant-mix.ts` (DOS/Rate#5509):
 * - PostgREST read-envelope validation (omitted/`undefined`/200/206 accepted; 204/205/0/-0/
 *   non-2xx/non-integer/invalid status, non-null error, contradictory 2xx + error, nested
 *   `error.status`/`error.statusCode`, non-array/null/sparse/oversized `data`, non-plain rows,
 *   own-`__proto__`, write-only/throwing accessors, revoked Proxy, and thenable traps rejected)
 * - `readAll` pagination bounds (`pageSize`, `maxPages`, `maxTotalRows`) and duplicate/non-monotonic
 *   `id` rejection within and across pages
 * - Strict own-property validation of `categories`, `master_products`, and `products` rows,
 *   duplicate category `id` rejection, `variant_source` (`undefined | null | string` only,
 *   no control chars/lone surrogates), and `--category` check ahead of `master_products` scan
 * - `runVariantMixAudit` input validation (`supabase`, `args`, `now`, `keyOf`) and
 *   `normalizerKeyOf` (`normalizer`, own-property `model_key`, prototype-pollution safety)
 * - `parseArgs` hardening (non-array/sparse/non-string/control-char/lone-surrogate/oversized,
 *   trailing missing value, flag-swallowing like `--category --status all`, repeated/unknown flags)
 * - `resolveAuditVariantMixEnv` / `createRateSupabaseClientFromEnv` (trim-first fallback for
 *   whitespace-only primaries, control chars, whitespace, lone surrogates, `sb_publishable_` and
 *   JWT `role: "anon"` rejection, SSRF/non-HTTPS URL validation via `resolveBackfillSupabaseTarget`)
 * - `isDirectExecution` guard (invalid/sparse/write-only/throwing/control-char `argv[1]`, symlinks)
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
  isDirectExecution,
  MAX_PAGES,
  MAX_TOTAL_ROWS,
  normalizerKeyOf,
  PAGE_SIZE,
  parseArgs,
  readAll,
  resolveAuditVariantMixEnv,
  runVariantMixAudit,
  validatePostgrestReadEnvelope,
} from '../jobs/audit-variant-mix.js';
import type { ProductNormalizer } from '../product-normalizer.js';
import type { RateSupabaseClient } from '../types.js';
import type { MixKeyOf } from '../variant-mix-audit.js';

type Row = Record<string, unknown>;

const VALID_URL = 'https://example.supabase.co';
const VALID_KEY = 'sb_secret_wave158_fixture_key_01';
const titleIsKey: MixKeyOf = title => title;

function makeTestJwt(payload: Record<string, unknown> | string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    typeof payload === 'string' ? payload : JSON.stringify(payload)
  ).toString('base64url');
  return `${header}.${body}.wave158_test_sig`;
}

function makeTableClient(handler: (table: string, range: [number, number] | null) => unknown): {
  client: RateSupabaseClient;
  calls: Array<{ table: string; range: [number, number] | null }>;
} {
  const calls: Array<{ table: string; range: [number, number] | null }> = [];
  const client = {
    from(table: string) {
      let range: [number, number] | null = null;
      const builder: Record<string, unknown> = {
        select: () => builder,
        not: () => builder,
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

function makeStandardTables(): Record<string, Row[]> {
  return {
    categories: [
      { id: 'c1', slug: 'laptops' },
      { id: 'c2', slug: 'smartphones' },
    ],
    master_products: [
      {
        id: 'm1',
        model_key: 'apple:phone:128gb',
        name: 'Phone',
        status: 'published',
        category_id: 'c2',
      },
    ],
    products: [
      {
        id: 'p1',
        platform: 'tgdd',
        title: 'apple:phone:128gb',
        cluster_id: 'm1',
        variant_source: 'title',
      },
      {
        id: 'p2',
        platform: 'tgdd',
        title: 'apple:phone:256gb',
        cluster_id: 'm1',
        variant_source: null,
      },
    ],
  };
}

describe('validatePostgrestReadEnvelope and awaitQueryResult hardening', () => {
  it('accepts omitted status, status: undefined, 200, 206, null-prototype records, and materializes getters once', () => {
    const cleanOmitted = validatePostgrestReadEnvelope({
      data: [{ id: '1', slug: 'laptops' }],
      error: null,
    });
    assert.equal(cleanOmitted.ok, true);
    if (cleanOmitted.ok) {
      assert.equal(cleanOmitted.status, undefined);
      assert.deepEqual(cleanOmitted.rows, [{ id: '1', slug: 'laptops' }]);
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

  it('fails closed on 204, 205, 0, -0, non-2xx, and non-integer/invalid statuses', () => {
    for (const status of [
      0,
      -0,
      99,
      100,
      201,
      202,
      204,
      205,
      301,
      304,
      400,
      401,
      403,
      404,
      429,
      500,
      502,
      503,
      600,
      200.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '200',
      null,
      true,
      {},
    ]) {
      const res = validatePostgrestReadEnvelope({ status, data: [], error: null });
      assert.equal(res.ok, false, `status ${String(status)} must fail`);
    }
    const negZero = validatePostgrestReadEnvelope({ status: -0, data: [], error: null });
    assert.equal(negZero.ok, false);
    if (!negZero.ok) assert.match(negZero.errorMessage, /-0/);
  });

  it('fails closed on non-null error, contradictory 2xx + error, nested error.status, and hostile errors', () => {
    const boom = validatePostgrestReadEnvelope({ data: null, error: { message: 'boom' } });
    assert.equal(boom.ok, false);
    if (!boom.ok) assert.equal(boom.errorMessage, 'boom');

    const contradictory = validatePostgrestReadEnvelope({
      status: 200,
      data: [{ id: '1' }],
      error: { message: 'permission denied', status: 403 },
    });
    assert.equal(contradictory.ok, false);
    if (!contradictory.ok) {
      assert.match(contradictory.errorMessage, /contradictory HTTP 200/);
      assert.match(contradictory.errorMessage, /403/);
      assert.match(contradictory.errorMessage, /permission denied/);
    }

    const nestedStatus = validatePostgrestReadEnvelope({
      data: null,
      error: { status: 429, message: 'rate limited' },
    });
    assert.equal(nestedStatus.ok, false);
    if (!nestedStatus.ok) {
      assert.match(nestedStatus.errorMessage, /HTTP 429/);
      assert.match(nestedStatus.errorMessage, /rate limited/);
    }

    const nestedStatusCode = validatePostgrestReadEnvelope({
      data: null,
      error: { statusCode: 503, details: 'backend down' },
    });
    assert.equal(nestedStatusCode.ok, false);
    if (!nestedStatusCode.ok) {
      assert.match(nestedStatusCode.errorMessage, /HTTP 503/);
      assert.match(nestedStatusCode.errorMessage, /backend down/);
    }

    // Falsy non-null errors must still fail closed.
    for (const rawError of ['', 0, -0, false, [], new Error('err'), new Date(), {}]) {
      const res = validatePostgrestReadEnvelope({ data: [], error: rawError });
      assert.equal(res.ok, false);
    }

    const throwingErrStatus: Row = { message: 'x' };
    Object.defineProperty(throwingErrStatus, 'status', {
      get() {
        throw new Error('nope');
      },
      enumerable: true,
    });
    const thErr = validatePostgrestReadEnvelope({ data: null, error: throwingErrStatus });
    assert.equal(thErr.ok, false);
    if (!thErr.ok) assert.match(thErr.errorMessage, /error\.status getter threw/);

    const writeOnlyErrStatus: Row = { message: 'x' };
    Object.defineProperty(writeOnlyErrStatus, 'status', { set() {}, enumerable: true });
    const woErr = validatePostgrestReadEnvelope({ data: null, error: writeOnlyErrStatus });
    assert.equal(woErr.ok, false);
    if (!woErr.ok) assert.match(woErr.errorMessage, /write-only/);
  });

  it('rejects null/non-array/subclass/sparse/oversized data and non-plain/hostile rows', () => {
    class SubArray extends Array<unknown> {}
    const sub = new SubArray();
    sub.push({ id: '1' });
    const ownProtoArr: unknown[] = [{ id: '1' }];
    Object.defineProperty(ownProtoArr, '__proto__', { value: {}, enumerable: true });

    for (const badData of [null, undefined, {}, '[]', 123, sub, ownProtoArr]) {
      const res = validatePostgrestReadEnvelope({ data: badData, error: null });
      assert.equal(res.ok, false);
    }

    // Oversized page (> PAGE_SIZE or > maxPageSize)
    const oversized = validatePostgrestReadEnvelope(
      { data: [{ id: '1' }, { id: '2' }, { id: '3' }], error: null },
      { maxPageSize: 2 }
    );
    assert.equal(oversized.ok, false);
    if (!oversized.ok) assert.match(oversized.errorMessage, /oversized page/);

    const defaultOversized = validatePostgrestReadEnvelope({
      data: Array.from({ length: PAGE_SIZE + 1 }, (_, i) => ({ id: String(i) })),
      error: null,
    });
    assert.equal(defaultOversized.ok, false);
    if (!defaultOversized.ok) assert.match(defaultOversized.errorMessage, /oversized page/);

    // Sparse array
    const sparse: unknown[] = [];
    sparse[0] = { id: '1' };
    sparse[2] = { id: '3' };
    const sparseRes = validatePostgrestReadEnvelope({ data: sparse, error: null });
    assert.equal(sparseRes.ok, false);
    if (!sparseRes.ok) assert.match(sparseRes.errorMessage, /sparse array hole/);

    // Write-only and throwing array index
    const woArr: unknown[] = [];
    Object.defineProperty(woArr, 0, { set() {}, enumerable: true });
    assert.equal(validatePostgrestReadEnvelope({ data: woArr, error: null }).ok, false);

    const thArr: unknown[] = [];
    Object.defineProperty(thArr, 0, {
      get() {
        throw new Error('idx boom');
      },
      enumerable: true,
    });
    assert.equal(validatePostgrestReadEnvelope({ data: thArr, error: null }).ok, false);

    // Non-plain rows and hostile row properties
    const { proxy: revokedRow, revoke: revokeRow } = Proxy.revocable({ id: '1' }, {});
    revokeRow();
    const ownProtoRow = JSON.parse('{"__proto__":{},"id":"1"}') as unknown;
    class CustomRow {
      id = '1';
    }
    for (const badRow of [
      null,
      undefined,
      'x',
      1,
      [],
      new Date(),
      new CustomRow(),
      revokedRow,
      ownProtoRow,
    ]) {
      const res = validatePostgrestReadEnvelope({ data: [badRow], error: null });
      assert.equal(res.ok, false);
    }

    const writeOnlyPropRow: Row = { id: '1' };
    Object.defineProperty(writeOnlyPropRow, 'title', { set() {}, enumerable: true });
    assert.equal(
      validatePostgrestReadEnvelope({ data: [writeOnlyPropRow], error: null }).ok,
      false
    );

    const throwingPropRow: Row = { id: '1' };
    Object.defineProperty(throwingPropRow, 'title', {
      get() {
        throw new Error('row prop boom');
      },
      enumerable: true,
    });
    assert.equal(validatePostgrestReadEnvelope({ data: [throwingPropRow], error: null }).ok, false);
  });

  it('awaitQueryResult isolates thenable traps and revoked proxies', async () => {
    const trapped: Row = { data: [], error: null };
    Object.defineProperty(trapped, 'then', {
      get() {
        throw new Error('then trap');
      },
      enumerable: true,
    });
    const res1 = await awaitQueryResult(trapped);
    assert.equal(validatePostgrestReadEnvelope(res1.raw).ok, false);

    const nestedTrapped = {
      then(resolve: (v: unknown) => void) {
        resolve(trapped);
      },
    };
    const res1b = await awaitQueryResult(nestedTrapped);
    assert.equal(validatePostgrestReadEnvelope(res1b.raw).ok, false);

    const { proxy: revokedThenable, revoke } = Proxy.revocable({}, {});
    revoke();
    const res2 = await awaitQueryResult(revokedThenable);
    assert.equal(validatePostgrestReadEnvelope(res2.raw).ok, false);

    const validThenable = {
      then(resolve: (v: unknown) => void) {
        resolve({ status: 200, data: [{ id: 'a' }], error: null });
      },
    };
    const res3 = await awaitQueryResult(validThenable);
    const env3 = validatePostgrestReadEnvelope(res3.raw);
    assert.equal(env3.ok, true);
  });
});

describe('readAll pagination bounds, duplicate IDs, and monotonicity', () => {
  it('pages cleanly across full pages and stops on short final page', async () => {
    const pages: Row[][] = [
      [{ id: 'id-1' }, { id: 'id-2' }],
      [{ id: 'id-3' }, { id: 'id-4' }],
      [{ id: 'id-5' }],
    ];
    let idx = 0;
    const rows = await readAll(
      'items',
      (from, to) => {
        assert.equal(from, idx * 2);
        assert.equal(to, idx * 2 + 1);
        const batch = pages[idx++] ?? [];
        return Promise.resolve({ status: 206, data: batch, error: null });
      },
      { pageSize: 2, maxPages: 5, maxTotalRows: 10 }
    );
    assert.deepEqual(
      rows.map(r => r.id),
      ['id-1', 'id-2', 'id-3', 'id-4', 'id-5']
    );
  });

  it('rejects duplicate ids within a page and across pages', async () => {
    await assert.rejects(
      readAll('items', () => Promise.resolve({ data: [{ id: 'a' }, { id: 'a' }], error: null })),
      /Failed to read items: duplicate id "a"/
    );

    let call = 0;
    await assert.rejects(
      readAll(
        'items',
        () => {
          call += 1;
          return Promise.resolve({
            data: call === 1 ? [{ id: 'a' }, { id: 'b' }] : [{ id: 'b' }],
            error: null,
          });
        },
        { pageSize: 2 }
      ),
      /Failed to read items: duplicate id "b"/
    );
  });

  it('rejects non-monotonic ids within a page and across pages', async () => {
    await assert.rejects(
      readAll('items', () => Promise.resolve({ data: [{ id: 'b' }, { id: 'a' }], error: null })),
      /Failed to read items: non-monotonic id "a" after "b"/
    );

    let call = 0;
    await assert.rejects(
      readAll(
        'items',
        () => {
          call += 1;
          return Promise.resolve({
            data: call === 1 ? [{ id: 'b' }, { id: 'c' }] : [{ id: 'a' }],
            error: null,
          });
        },
        { pageSize: 2 }
      ),
      /Failed to read items: non-monotonic id "a" after "c"/
    );
  });

  it('enforces maxPages, maxTotalRows, and validates options', async () => {
    let pageNum = 0;
    await assert.rejects(
      readAll(
        'items',
        () => {
          const base = pageNum++ * 2;
          return Promise.resolve({
            data: [
              { id: `id-${String(base).padStart(4, '0')}` },
              { id: `id-${String(base + 1).padStart(4, '0')}` },
            ],
            error: null,
          });
        },
        { pageSize: 2, maxPages: 2, maxTotalRows: 100 }
      ),
      /more than 2 pages/
    );

    let pageNum2 = 0;
    await assert.rejects(
      readAll(
        'items',
        () => {
          const base = pageNum2++ * 2;
          return Promise.resolve({
            data: [
              { id: `id-${String(base).padStart(4, '0')}` },
              { id: `id-${String(base + 1).padStart(4, '0')}` },
            ],
            error: null,
          });
        },
        { pageSize: 2, maxPages: 10, maxTotalRows: 3 }
      ),
      /exceeded total row cap \(3\)/
    );

    await assert.rejects(
      readAll('items', null as unknown as (from: number, to: number) => unknown),
      /page callback must be a function/
    );
    await assert.rejects(
      readAll('items', () => Promise.resolve({ data: [], error: null }), {
        pageSize: PAGE_SIZE + 1,
      }),
      /Invalid readAll option: pageSize/
    );
    await assert.rejects(
      readAll('items', () => Promise.resolve({ data: [], error: null }), {
        maxPages: MAX_PAGES + 1,
      }),
      /Invalid readAll option: maxPages/
    );
    await assert.rejects(
      readAll('items', () => Promise.resolve({ data: [], error: null }), {
        maxTotalRows: MAX_TOTAL_ROWS + 1,
      }),
      /Invalid readAll option: maxTotalRows/
    );
  });
});

describe('runVariantMixAudit row validation, ordering, and input guards', () => {
  it('checks --category existence BEFORE scanning master_products or products', async () => {
    const { client, calls } = makeTableClient(table => {
      if (table === 'categories') {
        return { data: [{ id: 'c1', slug: 'laptops' }], error: null };
      }
      throw new Error(`Unexpected query on ${table}`);
    });
    await assert.rejects(
      runVariantMixAudit(
        client,
        { status: 'published', category: 'smartphones' },
        new Date('2026-12-27T00:00:00.000Z'),
        titleIsKey
      ),
      /--category smartphones: no such category/
    );
    assert.deepEqual(
      calls.map(c => c.table),
      ['categories']
    );
  });

  it('fails closed on HTTP 204/205/429/500/null-data from any table', async () => {
    for (const badEnv of [
      { status: 204, data: [], error: null },
      { status: 205, data: [], error: null },
      { status: 429, data: [], error: null },
      { status: 500, data: null, error: { message: 'db crash' } },
      { status: 200, data: null, error: null },
      { status: 200, data: [], error: { message: 'contradiction' } },
    ]) {
      const { client } = makeTableClient(table => {
        if (table === 'categories') return badEnv;
        return { data: [], error: null };
      });
      await assert.rejects(
        runVariantMixAudit(
          client,
          { status: 'published', category: null },
          new Date('2026-12-27T00:00:00.000Z'),
          titleIsKey
        ),
        /Failed to read categories/
      );
    }
  });

  it('fails closed on missing/non-string required columns and duplicate category ids', async () => {
    // Missing or non-string category slug / duplicate category id
    const badCategorySets: Row[][] = [
      [{ id: 'c1' }],
      [{ id: 'c1', slug: 123 }],
      [{ id: 'c1', slug: '' }],
      [{ id: 'c1', slug: 'lap\ntops' }],
      [
        { id: 'c1', slug: 'laptops' },
        { id: 'c1', slug: 'smartphones' },
      ],
    ];
    for (const categories of badCategorySets) {
      const { client } = makeTableClient(table => ({
        data: table === 'categories' ? categories : [],
        error: null,
      }));
      await assert.rejects(
        runVariantMixAudit(
          client,
          { status: 'published', category: null },
          new Date('2026-12-27T00:00:00.000Z'),
          titleIsKey
        ),
        /Failed to read categories/
      );
    }

    // Missing/non-string required master columns (id, model_key, status) and bad optional fields
    const badMasterRows: Row[] = [
      { model_key: 'a:b:c', name: 'X', status: 'published', category_id: 'c1' },
      { id: 'm1', name: 'X', status: 'published', category_id: 'c1' },
      { id: 'm1', model_key: 42, name: 'X', status: 'published', category_id: 'c1' },
      { id: 'm1', model_key: '', name: 'X', status: 'published', category_id: 'c1' },
      { id: 'm1', model_key: 'a:b:c', name: 'X', category_id: 'c1' },
      { id: 'm1', model_key: 'a:b:c', name: 'X', status: 1, category_id: 'c1' },
      { id: 'm1', model_key: 'a:b:c', name: 99, status: 'published', category_id: 'c1' },
      { id: 'm1', model_key: 'a:b:c', name: 'X', status: 'published', category_id: 99 },
    ];
    for (const badMaster of badMasterRows) {
      const tables = makeStandardTables();
      tables.master_products = [badMaster];
      const { client } = makeTableClient(table => ({ data: tables[table] ?? [], error: null }));
      await assert.rejects(
        runVariantMixAudit(
          client,
          { status: 'published', category: null },
          new Date('2026-12-27T00:00:00.000Z'),
          titleIsKey
        ),
        /Failed to read master_products/
      );
    }

    // Missing/non-string required listing columns (id, platform, title, cluster_id)
    const badListingRows: Row[] = [
      { platform: 'tgdd', title: 't', cluster_id: 'm1' },
      { id: 'p1', title: 't', cluster_id: 'm1' },
      { id: 'p1', platform: 123, title: 't', cluster_id: 'm1' },
      { id: 'p1', platform: 'tgdd', cluster_id: 'm1' },
      { id: 'p1', platform: 'tgdd', title: null, cluster_id: 'm1' },
      { id: 'p1', platform: 'tgdd', title: 123, cluster_id: 'm1' },
      { id: 'p1', platform: 'tgdd', title: 'bad\u0000title', cluster_id: 'm1' },
      { id: 'p1', platform: 'tgdd', title: 'bad\uD800title', cluster_id: 'm1' },
      { id: 'p1', platform: 'tgdd', title: 't' },
      { id: 'p1', platform: 'tgdd', title: 't', cluster_id: null },
      { id: 'p1', platform: 'tgdd', title: 't', cluster_id: 123 },
    ];
    for (const badListing of badListingRows) {
      const tables = makeStandardTables();
      tables.products = [badListing];
      const { client } = makeTableClient(table => ({ data: tables[table] ?? [], error: null }));
      await assert.rejects(
        runVariantMixAudit(
          client,
          { status: 'published', category: null },
          new Date('2026-12-27T00:00:00.000Z'),
          titleIsKey
        ),
        /Failed to read listings/
      );
    }
  });

  it('accepts undefined | null | string for variant_source and rejects non-string/control-char/surrogate', async () => {
    const tables = makeStandardTables();
    tables.products = [
      { id: 'p1', platform: 'tgdd', title: 'apple:phone:128gb', cluster_id: 'm1' },
      {
        id: 'p2',
        platform: 'tgdd',
        title: 'apple:phone:256gb',
        cluster_id: 'm1',
        variant_source: null,
      },
      {
        id: 'p3',
        platform: 'tgdd',
        title: 'apple:phone:512gb',
        cluster_id: 'm1',
        variant_source: 'manual',
      },
    ];
    const { client } = makeTableClient(table => ({ data: tables[table] ?? [], error: null }));
    const report = await runVariantMixAudit(
      client,
      { status: 'published', category: null },
      new Date('2026-12-27T00:00:00.000Z'),
      titleIsKey
    );
    assert.equal(report.mixes.length, 1);
    assert.equal(report.mixes[0]!.pinned, 1);

    for (const badSource of [
      123,
      true,
      {},
      [],
      'manual\n',
      'manual\u0000',
      'manual\t',
      'bad\uD800',
    ]) {
      const badTables = makeStandardTables();
      badTables.products = [
        {
          id: 'p1',
          platform: 'tgdd',
          title: 'apple:phone:128gb',
          cluster_id: 'm1',
          variant_source: badSource,
        },
      ];
      const { client: badClient } = makeTableClient(table => ({
        data: badTables[table] ?? [],
        error: null,
      }));
      await assert.rejects(
        runVariantMixAudit(
          badClient,
          { status: 'published', category: null },
          new Date('2026-12-27T00:00:00.000Z'),
          titleIsKey
        ),
        /Failed to read listings: row at index 0 has invalid variant_source/
      );
    }
  });

  it('does not read inherited Object.prototype properties for row columns or args', async () => {
    const proto = Object.prototype as Record<string, unknown>;
    const pollutedKeys = [
      'slug',
      'model_key',
      'status',
      'platform',
      'title',
      'cluster_id',
      'category',
    ];
    for (const key of pollutedKeys) {
      Object.defineProperty(proto, key, {
        value: key === 'status' ? 'published' : 'polluted',
        configurable: true,
        writable: true,
      });
    }
    try {
      const { client } = makeTableClient(table => ({
        data: table === 'categories' ? [{ id: 'c1' }] : [],
        error: null,
      }));
      await assert.rejects(
        runVariantMixAudit(
          client,
          { status: 'published', category: null },
          new Date('2026-12-27T00:00:00.000Z'),
          titleIsKey
        ),
        /Failed to read categories/
      );
      await assert.rejects(
        runVariantMixAudit(
          client,
          {} as unknown as { status: 'published'; category: null },
          new Date('2026-12-27T00:00:00.000Z'),
          titleIsKey
        ),
        /--status must be/
      );
    } finally {
      for (const key of pollutedKeys) {
        delete proto[key];
      }
    }
  });

  it('validates runVariantMixAudit inputs (supabase, args, now, keyOf) before querying', async () => {
    const { client, calls } = makeTableClient(() => ({ data: [], error: null }));

    // Invalid supabase clients
    for (const badClient of [null, undefined, {}, [], 'db', { from: 'not-a-fn' }]) {
      await assert.rejects(
        runVariantMixAudit(
          badClient as unknown as RateSupabaseClient,
          { status: 'published', category: null },
          new Date('2026-12-27T00:00:00.000Z'),
          titleIsKey
        ),
        /valid Supabase client/
      );
    }

    // Invalid args
    for (const badArgs of [
      null,
      'published',
      [],
      { status: 'draft', category: null },
      { status: 'published', category: 'Bad Slug' },
      { status: 'published', category: '--status' },
      { status: 'published' },
    ]) {
      await assert.rejects(
        runVariantMixAudit(
          client,
          badArgs as unknown as { status: 'published'; category: null },
          new Date('2026-12-27T00:00:00.000Z'),
          titleIsKey
        )
      );
    }

    // Invalid now (invalid Date, non-Date, spoofed Date, poisoned getTime)
    const poisonedDate = new Date('2026-12-27T00:00:00.000Z');
    poisonedDate.getTime = () => Number.NaN;
    for (const badNow of [
      new Date('invalid'),
      '2026-12-27T00:00:00.000Z',
      null,
      { getTime: () => 0, toISOString: () => '1970-01-01T00:00:00.000Z' },
      poisonedDate,
    ]) {
      await assert.rejects(
        runVariantMixAudit(
          client,
          { status: 'published', category: null },
          badNow as unknown as Date,
          titleIsKey
        ),
        /valid Date instance/
      );
    }

    // Invalid keyOf
    for (const badKeyOf of [null, 'fn', {}, 123]) {
      await assert.rejects(
        runVariantMixAudit(
          client,
          { status: 'published', category: null },
          new Date('2026-12-27T00:00:00.000Z'),
          badKeyOf as unknown as MixKeyOf
        ),
        /function for keyOf/
      );
    }

    assert.equal(calls.length, 0, 'invalid inputs must fail before any database query');
  });

  it('validates normalizerKeyOf normalizer and reads own-property model_key only', () => {
    for (const badNormalizer of [null, undefined, {}, [], { normalize: 123 }]) {
      if (badNormalizer === undefined) continue;
      assert.throws(
        () => normalizerKeyOf(badNormalizer as unknown as ProductNormalizer),
        /valid ProductNormalizer/
      );
    }

    // Polluted Object.prototype.model_key must NOT leak when normalizer returns {}
    const proto = Object.prototype as Record<string, unknown>;
    Object.defineProperty(proto, 'model_key', {
      value: 'polluted:model:128gb',
      configurable: true,
      writable: true,
    });
    try {
      const fakeNormalizer = {
        normalize: () => ({}),
      } as unknown as ProductNormalizer;
      assert.equal(normalizerKeyOf(fakeNormalizer)('Some Title', 'laptops'), '');
    } finally {
      delete proto.model_key;
    }

    // Rejects control chars, lone surrogates, non-plain results, and write-only/throwing getters
    const badResults: unknown[] = [
      null,
      'apple:phone:128gb',
      ['apple:phone:128gb'],
      { model_key: 123 },
      { model_key: 'apple:phone:128gb\n' },
      { model_key: 'apple:phone:\uD800' },
      (() => {
        const obj: Row = {};
        Object.defineProperty(obj, 'model_key', { set() {}, enumerable: true });
        return obj;
      })(),
      (() => {
        const obj: Row = {};
        Object.defineProperty(obj, 'model_key', {
          get() {
            throw new Error('boom');
          },
          enumerable: true,
        });
        return obj;
      })(),
    ];
    for (const result of badResults) {
      const fn = normalizerKeyOf({ normalize: () => result } as unknown as ProductNormalizer);
      assert.equal(fn('Phone 128GB', 'smartphones'), '');
    }

    // Valid own-property model_key works
    const okFn = normalizerKeyOf({
      normalize: () => ({ model_key: 'apple:iphone-16:128gb' }),
    } as unknown as ProductNormalizer);
    assert.equal(okFn('iPhone 16 128GB', 'smartphones'), 'apple:iphone-16:128gb');
  });
});

describe('parseArgs hardening', () => {
  it('rejects non-array, subclass, sparse, non-string, oversized, control-char, and lone-surrogate argv', () => {
    class SubArgv extends Array<string> {}
    const sub = new SubArgv();
    sub.push('--format', 'json');
    const { proxy: revokedArgv, revoke } = Proxy.revocable(['--format', 'json'], {});
    revoke();

    for (const badArgv of [null, undefined, '--format json', {}, sub, revokedArgv]) {
      assert.throws(() => parseArgs(badArgv as unknown as string[]), /plain array/);
    }

    const sparse: string[] = [];
    sparse[0] = '--format';
    sparse[2] = 'json';
    assert.throws(() => parseArgs(sparse), /Sparse argument/);

    assert.throws(() => parseArgs(['--format', 123 as unknown as string]), /must be a string/);
    assert.throws(() => parseArgs(['--format', 'json\u0000']), /control characters/);
    assert.throws(() => parseArgs(['--category', 'lap\ntops']), /control characters/);
    assert.throws(() => parseArgs(['--category', 'lap\uD800tops']), /lone surrogate/);
    assert.throws(() => parseArgs(['--category', 'a'.repeat(1025)]), /maximum length/);
    assert.throws(
      () => parseArgs(Array.from({ length: 65 }, () => '--unknown')),
      /Too many arguments/
    );

    const woArgv: string[] = [];
    Object.defineProperty(woArgv, 0, { set() {}, enumerable: true });
    assert.throws(() => parseArgs(woArgv), /write-only/);

    const thArgv: string[] = [];
    Object.defineProperty(thArgv, 0, {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    assert.throws(() => parseArgs(thArgv), /getter threw/);
  });

  it('rejects trailing flags missing values and blocks flag-swallowing', () => {
    assert.throws(() => parseArgs(['--format']), /--format must be.*missing value/);
    assert.throws(() => parseArgs(['--status']), /--status must be.*missing value/);
    assert.throws(() => parseArgs(['--category']), /--category must be.*missing value/);

    // Flag-swallowing attacks must fail on the first flag instead of consuming the next flag
    assert.throws(
      () => parseArgs(['--category', '--status', 'all']),
      /--category must be.*got flag "--status"/
    );
    assert.throws(
      () => parseArgs(['--format', '--status', 'all']),
      /--format must be.*got flag "--status"/
    );
    assert.throws(
      () => parseArgs(['--status', '--category', 'laptops']),
      /--status must be.*got flag "--category"/
    );

    // Invalid category slugs with leading/trailing hyphens or = flag syntax
    assert.throws(() => parseArgs(['--category=--status']), /--category must be/);
    assert.throws(() => parseArgs(['--category=-laptops']), /--category must be/);
    assert.throws(() => parseArgs(['--category=laptops-']), /--category must be/);
    assert.throws(() => parseArgs(['--category=']), /--category must be/);
    assert.throws(() => parseArgs(['--format=']), /--format must be/);
    assert.throws(() => parseArgs(['--status=']), /--status must be/);

    // Repeated flags across mixed `=` and separate forms
    assert.throws(() => parseArgs(['--format=json', '--format', 'moves']), /repeated/);
    assert.throws(() => parseArgs(['--status', 'all', '--status=published']), /repeated/);
    assert.throws(() => parseArgs(['--category', 'laptops', '--category=laptops']), /repeated/);
  });
});

describe('resolveAuditVariantMixEnv and createRateSupabaseClientFromEnv hardening', () => {
  it('supports trim-first fallback so whitespace-only primary env vars do not mask valid fallbacks', () => {
    const resolved = resolveAuditVariantMixEnv({
      SUPABASE_URL: '   ',
      NEXT_PUBLIC_SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: '   ',
      SUPABASE_KEY: VALID_KEY,
    });
    assert.deepEqual(resolved, {
      url: VALID_URL,
      host: 'example.supabase.co',
      key: VALID_KEY,
    });

    const serviceRoleJwt = makeTestJwt({ iss: 'supabase', role: 'service_role' });
    const withJwt = resolveAuditVariantMixEnv({
      SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: serviceRoleJwt,
    });
    assert.equal(withJwt.key, serviceRoleJwt);

    const loopback = resolveAuditVariantMixEnv({
      SUPABASE_URL: 'http://127.0.0.1:54321',
      SUPABASE_SECRET_KEY: VALID_KEY,
    });
    assert.equal(loopback.url, 'http://127.0.0.1:54321');
  });

  it('rejects missing/whitespace-only pairs, leading/trailing/internal whitespace, control chars, and lone surrogates', () => {
    assert.throws(
      () =>
        resolveAuditVariantMixEnv({
          SUPABASE_URL: '   ',
          NEXT_PUBLIC_SUPABASE_URL: '   ',
          SUPABASE_SECRET_KEY: VALID_KEY,
        }),
      /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
    );
    assert.throws(
      () =>
        resolveAuditVariantMixEnv({
          SUPABASE_URL: VALID_URL,
          SUPABASE_SECRET_KEY: '   ',
          SUPABASE_KEY: '',
        }),
      /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
    );

    // Leading/trailing/internal whitespace on non-empty values must still fail closed
    assert.throws(
      () =>
        resolveAuditVariantMixEnv({
          SUPABASE_URL: ` ${VALID_URL} `,
          SUPABASE_SECRET_KEY: VALID_KEY,
        }),
      /must not contain whitespace/
    );
    assert.throws(
      () =>
        resolveAuditVariantMixEnv({
          SUPABASE_URL: VALID_URL,
          SUPABASE_SECRET_KEY: ` ${VALID_KEY}`,
        }),
      /must not contain whitespace/
    );
    assert.throws(
      () =>
        resolveAuditVariantMixEnv({
          SUPABASE_URL: VALID_URL,
          SUPABASE_SECRET_KEY: 'sb_secret_with space',
        }),
      /must not contain whitespace/
    );

    // Control characters (even in primary with valid fallback) and lone surrogates must fail closed
    assert.throws(
      () =>
        resolveAuditVariantMixEnv({
          SUPABASE_URL: '\t',
          NEXT_PUBLIC_SUPABASE_URL: VALID_URL,
          SUPABASE_SECRET_KEY: VALID_KEY,
        }),
      /control characters/
    );
    assert.throws(
      () =>
        resolveAuditVariantMixEnv({
          SUPABASE_URL: `${VALID_URL}\n`,
          SUPABASE_SECRET_KEY: VALID_KEY,
        }),
      /control characters/
    );
    assert.throws(
      () =>
        resolveAuditVariantMixEnv({
          SUPABASE_URL: VALID_URL,
          SUPABASE_SECRET_KEY: `${VALID_KEY}\u0000`,
        }),
      /control characters/
    );
    assert.throws(
      () =>
        resolveAuditVariantMixEnv({
          SUPABASE_URL: `${VALID_URL}\uD800`,
          SUPABASE_SECRET_KEY: VALID_KEY,
        }),
      /lone surrogate/
    );
    assert.throws(
      () =>
        resolveAuditVariantMixEnv({
          SUPABASE_URL: VALID_URL,
          SUPABASE_SECRET_KEY: `${VALID_KEY}\uD800`,
        }),
      /lone surrogate/
    );
  });

  it('rejects sb_publishable_ keys and JWT keys with role: "anon"', () => {
    for (const badKey of ['sb_publishable_fixture', 'SB_PUBLISHABLE_fixture']) {
      assert.throws(
        () =>
          resolveAuditVariantMixEnv({
            SUPABASE_URL: VALID_URL,
            SUPABASE_SECRET_KEY: badKey,
          }),
        /publishable key/
      );
      assert.throws(
        () =>
          resolveAuditVariantMixEnv({
            SUPABASE_URL: VALID_URL,
            SUPABASE_SECRET_KEY: '   ',
            SUPABASE_KEY: badKey,
          }),
        /publishable key/
      );
    }

    for (const anonJwt of [
      makeTestJwt({ iss: 'supabase', role: 'anon' }),
      makeTestJwt({ role: 'ANON' }),
      makeTestJwt('{"__proto__":{},"role":"anon"}'),
    ]) {
      assert.throws(
        () =>
          resolveAuditVariantMixEnv({
            SUPABASE_URL: VALID_URL,
            SUPABASE_SECRET_KEY: anonJwt,
          }),
        /anon JWT key/
      );
    }
  });

  it('rejects unsafe SSRF/non-HTTPS/credentialed URLs and hostile env records', () => {
    for (const badUrl of [
      'http://example.supabase.co',
      'http://169.254.169.254',
      'https://10.0.0.1',
      'https://metadata.google.internal',
      'https://user:pass@example.supabase.co',
      'https://example.supabase.co?apikey=1',
      'https://example.supabase.co#frag',
      'ftp://example.supabase.co',
    ]) {
      assert.throws(
        () =>
          resolveAuditVariantMixEnv({
            SUPABASE_URL: badUrl,
            SUPABASE_SECRET_KEY: VALID_KEY,
          }),
        /SUPABASE_URL/
      );
    }

    const { proxy: revokedEnv, revoke } = Proxy.revocable(
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      {}
    );
    revoke();
    assert.throws(
      () => resolveAuditVariantMixEnv(revokedEnv as Record<string, string | undefined>),
      /plain object/
    );

    const ownProtoEnv = JSON.parse(
      `{"__proto__":{},"SUPABASE_URL":"${VALID_URL}","SUPABASE_SECRET_KEY":"${VALID_KEY}"}`
    ) as Record<string, string | undefined>;
    assert.throws(() => resolveAuditVariantMixEnv(ownProtoEnv), /plain object/);

    const throwingEnv: Record<string, string | undefined> = {
      NEXT_PUBLIC_SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: VALID_KEY,
    };
    Object.defineProperty(throwingEnv, 'SUPABASE_URL', {
      get() {
        throw new Error('env boom');
      },
      enumerable: true,
    });
    assert.throws(() => resolveAuditVariantMixEnv(throwingEnv), /getter threw/);

    const writeOnlyEnv: Record<string, string | undefined> = {
      NEXT_PUBLIC_SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: VALID_KEY,
    };
    Object.defineProperty(writeOnlyEnv, 'SUPABASE_URL', {
      set() {},
      enumerable: true,
    });
    assert.throws(() => resolveAuditVariantMixEnv(writeOnlyEnv), /write-only/);

    // Inherited Object.prototype env vars must be ignored
    const proto = Object.prototype as Record<string, unknown>;
    Object.defineProperty(proto, 'SUPABASE_URL', {
      value: VALID_URL,
      configurable: true,
      writable: true,
    });
    try {
      assert.throws(
        () => resolveAuditVariantMixEnv({ SUPABASE_SECRET_KEY: VALID_KEY }),
        /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
      );
    } finally {
      delete proto.SUPABASE_URL;
    }
  });

  it('createRateSupabaseClientFromEnv wires non-persistent auth options and validates client/schema', async () => {
    let capturedArgs: unknown[] = [];
    const scopedClient = { from: () => ({}) };
    const client = await createRateSupabaseClientFromEnv(
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      (url, key, options) => {
        capturedArgs = [url, key, options];
        return {
          schema(name: string) {
            assert.equal(name, 'rate');
            return scopedClient;
          },
        };
      }
    );
    assert.equal(client, scopedClient);
    assert.deepEqual(capturedArgs, [
      VALID_URL,
      VALID_KEY,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    ]);

    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        'not-a-fn' as unknown as Parameters<typeof createRateSupabaseClientFromEnv>[1]
      ),
      /must be a function/
    );
    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        () => null
      ),
      /invalid client/
    );
    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        () => ({ schema: () => ({}) })
      ),
      /\.schema\("rate"\) returned an invalid client/
    );
  });
});

describe('isDirectExecution guard', () => {
  it('returns true for matching direct path and symlinked path, false for invalid/hostile inputs', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave158-audit-variant-mix-'));
    try {
      const realFile = path.join(tmpDir, 'audit-variant-mix.ts');
      const symlinkFile = path.join(tmpDir, 'audit-link.ts');
      fs.writeFileSync(realFile, '// fixture\n');
      fs.symlinkSync(realFile, symlinkFile);

      const moduleUrl = pathToFileURL(realFile).href;
      assert.equal(isDirectExecution(['node', realFile], moduleUrl), true);
      assert.equal(isDirectExecution(['node', symlinkFile], moduleUrl), true);
      assert.equal(isDirectExecution(['node', path.join(tmpDir, 'other.ts')], moduleUrl), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const sparse: unknown[] = ['node'];
    sparse.length = 2;
    const writeOnly: unknown[] = ['node'];
    Object.defineProperty(writeOnly, 1, { set() {}, enumerable: true });
    const throwing: unknown[] = ['node'];
    Object.defineProperty(throwing, 1, {
      get() {
        throw new Error('argv boom');
      },
      enumerable: true,
    });

    for (const badArgv of [
      undefined,
      null,
      'node',
      [],
      ['node'],
      ['node', ''],
      ['node', 123],
      ['node', 'bad\u0000path'],
      ['node', 'bad\uD800path'],
      sparse,
      writeOnly,
      throwing,
    ]) {
      assert.equal(isDirectExecution(badArgv, 'file:///tmp/audit-variant-mix.ts'), false);
    }

    assert.equal(isDirectExecution(['node', '/tmp/a.ts'], 'https://example.com/a.ts'), false);
    assert.equal(isDirectExecution(['node', '/tmp/a.ts'], 'file:///tmp/a\u0000.ts'), false);
    assert.equal(isDirectExecution(['node', '/tmp/a.ts'], null), false);
  });
});
