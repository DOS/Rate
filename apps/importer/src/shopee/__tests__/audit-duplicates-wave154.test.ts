/**
 * Wave 154 hardening tests for `audit-duplicates.ts` (DOS/Rate#5454):
 * PostgREST read-envelope validation, outage precedence in `readGooglePlaceIds`,
 * `awaitQueryResult` thenable/proxy isolation, paging caps, safe own-property accessors,
 * `readMemberCounts` / `readEmptiedMasterInputs` null-safety & finite checks,
 * hardened `parseArgs`, and strict env/auth validation in `resolveAuditDuplicatesEnv`
 * and `createRateSupabaseClientFromEnv`.
 */
import assert from 'node:assert/strict';
import {
  awaitQueryResult,
  createRateSupabaseClientFromEnv,
  isOutageHttpStatus,
  num,
  obj,
  PAGE_SIZE,
  parseArgs,
  pick,
  PostgrestReadError,
  readAll,
  readEmptiedMasterInputs,
  readGooglePlaceIds,
  readMemberCounts,
  readOrphanCitations,
  resolveAuditDuplicatesEnv,
  str,
  strOrNull,
  validatePostgrestReadEnvelope,
} from '../jobs/audit-duplicates.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

const VALID_URL = 'https://example.supabase.co';
const VALID_KEY = 'fixture-supabase-read-credential-01';

function makeStaticTableClient(
  handler: (table: string, range: [number, number] | null) => unknown
): RateSupabaseClient {
  const from = (table: string) => {
    let range: [number, number] | null = null;
    const q: Record<string, unknown> = {
      select: () => q,
      eq: () => q,
      in: () => q,
      is: () => q,
      not: () => q,
      order: () => q,
      range: (a: number, b: number) => {
        range = [a, b];
        return q;
      },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve()
          .then(() => handler(table, range))
          .then(resolve, reject),
    };
    return q;
  };
  return { from } as unknown as RateSupabaseClient;
}

function testValidatePostgrestReadEnvelopeValidCases() {
  const cleanOmitted = validatePostgrestReadEnvelope({
    data: [{ id: '1', name: 'A' }],
    error: null,
  });
  assert.equal(cleanOmitted.ok, true);
  if (cleanOmitted.ok) {
    assert.equal(cleanOmitted.status, undefined);
    assert.deepEqual(cleanOmitted.rows, [{ id: '1', name: 'A' }]);
  }

  const cleanUndefinedStatus = validatePostgrestReadEnvelope({
    status: undefined,
    data: [],
    error: null,
  });
  assert.equal(cleanUndefinedStatus.ok, true);

  for (const status of [200, 206]) {
    const res = validatePostgrestReadEnvelope({
      status,
      data: [{ id: '1' }],
      error: null,
    });
    assert.equal(res.ok, true, `HTTP ${status} should be accepted`);
    if (res.ok) assert.equal(res.status, status);
  }

  // Null-prototype envelope and null-prototype rows are valid plain records.
  const nullProtoRow = Object.create(null) as Row;
  nullProtoRow.id = 'm1';
  const nullProtoEnv = Object.create(null) as Row;
  nullProtoEnv.data = [nullProtoRow];
  nullProtoEnv.error = null;
  const nullProtoRes = validatePostgrestReadEnvelope(nullProtoEnv);
  assert.equal(nullProtoRes.ok, true);
  if (nullProtoRes.ok) {
    assert.equal(nullProtoRes.rows.length, 1);
    assert.equal(str(nullProtoRes.rows[0]!, 'id'), 'm1');
  }

  // Non-throwing getter on a row is materialized once into a plain row.
  let reads = 0;
  const getterRow: Row = {};
  Object.defineProperty(getterRow, 'id', {
    enumerable: true,
    get() {
      reads += 1;
      return 'once';
    },
  });
  const getterRes = validatePostgrestReadEnvelope({ data: [getterRow], error: null });
  assert.equal(getterRes.ok, true);
  assert.equal(reads, 1);
  if (getterRes.ok) {
    assert.equal(str(getterRes.rows[0]!, 'id'), 'once');
    assert.equal(reads, 1, 'materialized row must not invoke getter again');
  }
}

function testValidatePostgrestReadEnvelopeRejections() {
  // Non-plain, revoked, and own-__proto__ envelopes
  class CustomEnvelope {
    data = [];
    error = null;
  }
  const revoked = Proxy.revocable({ data: [], error: null }, {});
  revoked.revoke();
  const ownProtoEnv = JSON.parse('{"__proto__":{"polluted":true},"data":[],"error":null}');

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
  ]) {
    const res = validatePostgrestReadEnvelope(bad);
    assert.equal(res.ok, false, `Expected malformed envelope to fail: ${typeof bad}`);
  }

  // Write-only and throwing status / error / data accessors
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
    assert.equal(resWriteOnly.ok, false, `write-only ${prop} must fail`);
    assert.match(resWriteOnly.errorMessage ?? '', /write-only/i);

    const throwing: Row = { data: [], error: null };
    Object.defineProperty(throwing, prop, {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error(`${prop} boom`);
      },
    });
    const resThrowing = validatePostgrestReadEnvelope(throwing);
    assert.equal(resThrowing.ok, false, `throwing ${prop} must fail`);
    assert.match(resThrowing.errorMessage ?? '', /getter threw/i);
  }

  // Empty envelopes and incomplete envelopes
  assert.equal(validatePostgrestReadEnvelope({}).ok, false);
  assert.equal(validatePostgrestReadEnvelope({ status: 200 }).ok, false);
  assert.equal(validatePostgrestReadEnvelope({ error: null }).ok, false);
  assert.equal(validatePostgrestReadEnvelope({ data: [], error: undefined }).ok, false);

  // Invalid / -0 / non-finite statuses
  for (const badStatus of [
    -0,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    200.5,
    -1,
    42,
    600,
    '200',
    null,
    {},
  ]) {
    const res = validatePostgrestReadEnvelope({ status: badStatus, data: [], error: null });
    assert.equal(res.ok, false, `status ${String(badStatus)} must fail`);
    assert.equal(res.isOutage, true);
    assert.equal(isOutageHttpStatus(badStatus), true);
  }

  // HTTP 0 / 1xx / 204 / 205 / 3xx / 4xx / 429 / 5xx and other non-read 2xx
  for (const status of [
    0, 100, 101, 201, 202, 204, 205, 301, 302, 304, 400, 401, 403, 404, 408, 429, 500, 502, 503,
    504,
  ]) {
    const res = validatePostgrestReadEnvelope({ status, data: [], error: null });
    assert.equal(res.ok, false, `HTTP ${status} must fail on read`);
  }

  // Falsy non-null errors and non-plain error shapes
  for (const badError of [
    '',
    0,
    -0,
    false,
    Number.NaN,
    0n,
    Symbol('e'),
    'boom',
    [],
    new Date(),
    new Error('boom'),
    JSON.parse('{"__proto__":{},"message":"x"}'),
  ]) {
    const res = validatePostgrestReadEnvelope({ data: [], error: badError });
    assert.equal(res.ok, false, `non-null error ${String(badError)} must fail`);
    assert.equal(res.isMissingGooglePlaceIdColumn, false);
  }

  // Nested error.status outage detection
  for (const nestedStatus of [
    0,
    100,
    204,
    205,
    302,
    408,
    429,
    500,
    502,
    503,
    504,
    -0,
    Number.NaN,
    '503',
  ]) {
    const res = validatePostgrestReadEnvelope({
      status: 400,
      data: null,
      error: {
        code: '42703',
        status: nestedStatus,
        message: 'column place_details.google_place_id does not exist',
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.isOutage, true, `nested error.status ${String(nestedStatus)} must be outage`);
    assert.equal(res.isMissingGooglePlaceIdColumn, false);
  }

  // Missing or non-array data
  class SubArray extends Array {}
  const revokedArr = Proxy.revocable([], {});
  revokedArr.revoke();
  for (const badData of [null, undefined, {}, '[]', 123, new SubArray(), revokedArr.proxy]) {
    const res = validatePostgrestReadEnvelope({ data: badData, error: null });
    assert.equal(res.ok, false, `non-array data must fail`);
  }

  // Sparse array holes
  const sparse = new Array(2);
  sparse[1] = { id: '2' };
  const sparseRes = validatePostgrestReadEnvelope({ data: sparse, error: null });
  assert.equal(sparseRes.ok, false);
  assert.match(sparseRes.errorMessage ?? '', /sparse/i);

  // Write-only and throwing array element getters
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
      throw new Error('row element getter boom');
    },
  });
  assert.equal(validatePostgrestReadEnvelope({ data: throwingElem, error: null }).ok, false);

  // Non-plain, own-__proto__, write-only-prop, and throwing-getter rows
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
    const res = validatePostgrestReadEnvelope({ data: [badRow], error: null });
    assert.equal(res.ok, false, 'invalid row must fail');
  }

  // Oversized page (> PAGE_SIZE and > custom maxPageSize)
  const overCustom = validatePostgrestReadEnvelope(
    { data: [{ id: '1' }, { id: '2' }, { id: '3' }], error: null },
    { maxPageSize: 2 }
  );
  assert.equal(overCustom.ok, false);
  assert.match(overCustom.errorMessage ?? '', /oversized page/i);

  const overDefault = Array.from({ length: PAGE_SIZE + 1 }, (_, i) => ({ id: String(i) }));
  const overDefaultRes = validatePostgrestReadEnvelope({ data: overDefault, error: null });
  assert.equal(overDefaultRes.ok, false);
  assert.match(overDefaultRes.errorMessage ?? '', /oversized page/i);
}

async function testAwaitQueryResultAndReadAll() {
  // Revoked Proxy input to awaitQueryResult fails closed via validatePostgrestReadEnvelope
  const revoked = Proxy.revocable({ data: [], error: null }, {});
  revoked.revoke();
  const revokedWrapped = await awaitQueryResult(revoked.proxy);
  assert.equal(validatePostgrestReadEnvelope(revokedWrapped.raw).ok, false);

  // Throwing then getter on query object
  const throwingThen: Row = {};
  Object.defineProperty(throwingThen, 'then', {
    get() {
      throw new Error('then trap boom');
    },
  });
  const throwingThenRes = await awaitQueryResult(throwingThen);
  assert.equal(validatePostgrestReadEnvelope(throwingThenRes.raw).ok, false);

  // Write-only then accessor
  const writeOnlyThen: Row = {};
  Object.defineProperty(writeOnlyThen, 'then', {
    set() {
      // write-only
    },
  });
  const writeOnlyThenRes = await awaitQueryResult(writeOnlyThen);
  assert.equal(validatePostgrestReadEnvelope(writeOnlyThenRes.raw).ok, false);

  // Resolved envelope carrying an accessor then trap is isolated & rejected
  const trappedEnvelope: Row = { data: [], error: null };
  Object.defineProperty(trappedEnvelope, 'then', {
    get() {
      return undefined;
    },
  });
  const trappedPromiseRes = await awaitQueryResult(Promise.resolve(trappedEnvelope));
  assert.equal(validatePostgrestReadEnvelope(trappedPromiseRes.raw).ok, false);

  // Custom thenable resolving to a revoked proxy is isolated & rejected
  const revokedResolved = Proxy.revocable({ data: [], error: null }, {});
  revokedResolved.revoke();
  const thenableRevoked = {
    then(resolve: (v: unknown) => void) {
      resolve(revokedResolved.proxy);
    },
  };
  const thenableRevokedRes = await awaitQueryResult(thenableRevoked);
  assert.equal(validatePostgrestReadEnvelope(thenableRevokedRes.raw).ok, false);

  // Clean multi-page readAll with exact boundary page followed by empty page
  const pages = [[{ id: '1' }, { id: '2' }], [{ id: '3' }, { id: '4' }], []];
  let callIdx = 0;
  const collected = await readAll(
    'paged test',
    (from, to) => {
      assert.equal(from, callIdx * 2);
      assert.equal(to, callIdx * 2 + 1);
      const data = pages[callIdx]!;
      callIdx += 1;
      return Promise.resolve({ status: 206, data, error: null });
    },
    { pageSize: 2, maxPages: 5, maxTotalRows: 10 }
  );
  assert.deepEqual(collected, [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }]);

  // Oversized page fails closed inside readAll
  await assert.rejects(
    readAll(
      'oversized',
      () =>
        Promise.resolve({
          status: 200,
          data: [{ id: '1' }, { id: '2' }, { id: '3' }],
          error: null,
        }),
      { pageSize: 2 }
    ),
    /oversized page/i
  );

  // Total row cap fails closed inside readAll
  await assert.rejects(
    readAll(
      'capped',
      from =>
        Promise.resolve({
          status: 200,
          data: [{ id: `${from}-a` }, { id: `${from}-b` }],
          error: null,
        }),
      { pageSize: 2, maxPages: 10, maxTotalRows: 3 }
    ),
    /exceeded total row cap \(3\)/i
  );

  // Max pages cap fails closed inside readAll
  await assert.rejects(
    readAll(
      'maxpages',
      from =>
        Promise.resolve({
          status: 200,
          data: [{ id: `${from}-a` }, { id: `${from}-b` }],
          error: null,
        }),
      { pageSize: 2, maxPages: 2, maxTotalRows: 100 }
    ),
    /more than 2 pages/i
  );
}

async function testReadGooglePlaceIdsOutagePrecedence() {
  // Genuine missing-column errors degrade to empty Map
  for (const envelope of [
    { data: null, error: { message: 'column place_details.google_place_id does not exist' } },
    {
      status: 400,
      data: null,
      error: { code: '42703', message: 'column place_details.google_place_id does not exist' },
    },
    {
      status: 400,
      data: null,
      error: { code: '42703', status: 400, message: 'google_place_id does not exist' },
    },
    {
      status: 400,
      data: null,
      error: { code: '42703', message: 'column "place_details"."google_place_id" does not exist' },
    },
  ]) {
    const client = makeStaticTableClient(() => envelope);
    const map = await readGooglePlaceIds(client);
    assert.equal(map.size, 0);
  }

  // Top-level outage / invalid / non-400 statuses MUST fail even with 42703 message
  for (const status of [
    0,
    100,
    101,
    200,
    204,
    205,
    301,
    302,
    304,
    401,
    403,
    404,
    408,
    429,
    500,
    502,
    503,
    504,
    -0,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '400',
    null,
  ]) {
    const client = makeStaticTableClient(() => ({
      status,
      data: null,
      error: { code: '42703', message: 'column place_details.google_place_id does not exist' },
    }));
    await assert.rejects(
      readGooglePlaceIds(client),
      PostgrestReadError,
      `top-level status ${String(status)} must NOT degrade`
    );
  }

  // Nested error.status outage / invalid / non-400 MUST fail even when top-level status is 400 or omitted
  for (const nestedStatus of [
    0,
    100,
    204,
    205,
    302,
    401,
    403,
    404,
    408,
    429,
    500,
    502,
    503,
    504,
    -0,
    Number.NaN,
    '503',
    null,
  ]) {
    for (const topStatus of [undefined, 400] as const) {
      const env: Row = {
        data: null,
        error: {
          code: '42703',
          status: nestedStatus,
          message: 'column place_details.google_place_id does not exist',
        },
      };
      if (topStatus !== undefined) env.status = topStatus;
      const client = makeStaticTableClient(() => env);
      await assert.rejects(
        readGooglePlaceIds(client),
        PostgrestReadError,
        `nested error.status ${String(nestedStatus)} with topStatus ${String(topStatus)} must NOT degrade`
      );
    }
  }

  // Throwing/write-only nested error.status MUST fail
  const throwingNestedErr: Row = {
    code: '42703',
    message: 'column place_details.google_place_id does not exist',
  };
  Object.defineProperty(throwingNestedErr, 'status', {
    enumerable: true,
    get() {
      throw new Error('nested status boom');
    },
  });
  await assert.rejects(
    readGooglePlaceIds(
      makeStaticTableClient(() => ({ status: 400, data: null, error: throwingNestedErr }))
    ),
    PostgrestReadError
  );

  // Non-plain error shapes MUST NOT degrade
  for (const badErr of [
    'column place_details.google_place_id does not exist',
    new Error('column place_details.google_place_id does not exist'),
    JSON.parse(
      '{"__proto__":{},"code":"42703","message":"column place_details.google_place_id does not exist"}'
    ),
  ]) {
    await assert.rejects(
      readGooglePlaceIds(makeStaticTableClient(() => ({ status: 400, data: null, error: badErr }))),
      PostgrestReadError
    );
  }

  // Wrong Postgres code or wrong column/relation MUST NOT degrade
  for (const errObj of [
    { code: '42501', message: 'column place_details.google_place_id does not exist' },
    { code: '57014', message: 'column place_details.google_place_id does not exist' },
    { code: '42703', message: 'column place_details.master_id does not exist' },
    { code: '42703', message: 'column place_details.other_google_place_id does not exist' },
    { code: '42703', message: 'relation google_place_id does not exist' },
    { code: '42703', message: '' },
  ]) {
    await assert.rejects(
      readGooglePlaceIds(makeStaticTableClient(() => ({ status: 400, data: null, error: errObj }))),
      PostgrestReadError
    );
  }

  // Mid-pagination 42703 (page 1 after page 0 succeeded) MUST NOT silently drop page 0
  let pageNum = 0;
  const page1FailClient = makeStaticTableClient(() => {
    const p = pageNum;
    pageNum += 1;
    if (p === 0) {
      return {
        status: 206,
        data: Array.from({ length: PAGE_SIZE }, (_, i) => ({
          master_id: `m-${i}`,
          google_place_id: `ChIJ_${i}`,
        })),
        error: null,
      };
    }
    return {
      status: 400,
      data: null,
      error: { code: '42703', message: 'column place_details.google_place_id does not exist' },
    };
  });
  await assert.rejects(readGooglePlaceIds(page1FailClient), PostgrestReadError);

  // Raw rejected promise whose message mimics 42703 MUST NOT degrade
  const rejectingClient = makeStaticTableClient(() => {
    throw new Error('column place_details.google_place_id does not exist');
  });
  await assert.rejects(readGooglePlaceIds(rejectingClient), /google_place_id does not exist/);
}

async function testSafeAccessorsMemberCountsAndExternalId() {
  // Unsafe keys and inherited prototype properties are rejected
  const inherited = Object.create({ leaked: 'secret', count: 42, nested: { a: 1 } }) as Row;
  assert.equal(str(inherited, 'leaked'), '');
  assert.equal(strOrNull(inherited, 'leaked'), null);
  assert.equal(num(inherited, 'count'), null);
  assert.deepEqual(obj(inherited, 'nested'), {});
  assert.equal(pick(inherited, ['leaked']), undefined);

  const ownUnsafe = JSON.parse(
    '{"__proto__":{"x":1},"constructor":"bad","prototype":"bad","ok":"yes"}'
  ) as Row;
  assert.equal(str(ownUnsafe, '__proto__'), '');
  assert.equal(str(ownUnsafe, 'constructor'), '');
  assert.equal(str(ownUnsafe, 'prototype'), '');
  assert.equal(strOrNull(ownUnsafe, 'constructor'), null);
  assert.equal(num(ownUnsafe, 'constructor'), null);
  assert.deepEqual(obj(ownUnsafe, '__proto__'), {});
  assert.equal(pick(ownUnsafe, ['constructor', 'prototype', '__proto__']), undefined);

  // Write-only and throwing accessors return safe defaults without crashing
  const hostile: Row = { good: 'val', goodNum: '12.5', goodObj: { x: 1 } };
  Object.defineProperty(hostile, 'throwKey', {
    enumerable: true,
    get() {
      throw new Error('getter boom');
    },
  });
  Object.defineProperty(hostile, 'writeOnlyKey', {
    enumerable: true,
    set() {
      // write-only
    },
  });
  assert.equal(str(hostile, 'throwKey'), '');
  assert.equal(str(hostile, 'writeOnlyKey'), '');
  assert.equal(strOrNull(hostile, 'throwKey'), null);
  assert.equal(strOrNull(hostile, 'writeOnlyKey'), null);
  assert.equal(num(hostile, 'throwKey'), null);
  assert.equal(num(hostile, 'writeOnlyKey'), null);
  assert.deepEqual(obj(hostile, 'throwKey'), {});
  assert.deepEqual(obj(hostile, 'writeOnlyKey'), {});
  assert.equal(pick(hostile, ['throwKey', 'writeOnlyKey', 'good']), 'val');

  // num edge cases (-0, NaN, Infinity, blank string)
  assert.equal(Object.is(num({ n: -0 }, 'n'), 0), true);
  assert.equal(num({ n: Number.NaN }, 'n'), null);
  assert.equal(num({ n: Number.POSITIVE_INFINITY }, 'n'), null);
  assert.equal(num({ n: '   ' }, 'n'), null);

  // obj rejects arrays, Dates, and objects with own __proto__
  assert.deepEqual(obj({ a: [1, 2] }, 'a'), {});
  assert.deepEqual(obj({ d: new Date() }, 'd'), {});
  assert.deepEqual(obj({ p: JSON.parse('{"__proto__":{"a":1}}') }, 'p'), {});

  // readMemberCounts deduplicates duplicate member inputs cleanly
  const cleanCountsClient = makeStaticTableClient(table => {
    if (table === 'expert_citations') {
      return { status: 200, data: [{ master_product_id: 'm1' }], error: null };
    }
    if (table === 'price_alerts') {
      return { status: 200, data: [{ master_product_id: 'm1' }], error: null };
    }
    if (table === 'products') {
      return { status: 200, data: [{ id: 'l1', item_id: 'item-1' }], error: null };
    }
    if (table === 'reviews') {
      return { status: 200, data: [{ item_id: 'item-1', product_id: 'l1' }], error: null };
    }
    return { status: 200, data: [], error: null };
  });
  const cleanCounts = await readMemberCounts(cleanCountsClient, [
    { id: 'm1', itemId: 'item-1' },
    { id: 'm1', itemId: 'item-1' },
  ]);
  assert.deepEqual(cleanCounts.get('m1'), {
    reviews: 2, // 1 item review + 1 listing review
    citations: 1,
    priceAlerts: 1,
    listings: 1,
  });

  // readMemberCounts fails closed with descriptive errors (never silently under-counting or
  // throwing an opaque TypeError from `!`) on missing or unrequested IDs across all tables
  await assert.rejects(
    readMemberCounts(
      makeStaticTableClient(table =>
        table === 'expert_citations'
          ? { status: 200, data: [{ master_product_id: 'unknown-master' }], error: null }
          : { status: 200, data: [], error: null }
      ),
      [{ id: 'm1', itemId: 'item-1' }]
    ),
    /Failed to read expert_citations: row with missing or unrequested master_product_id/
  );
  await assert.rejects(
    readMemberCounts(
      makeStaticTableClient(table =>
        table === 'price_alerts'
          ? { status: 200, data: [{ master_product_id: null }], error: null }
          : { status: 200, data: [], error: null }
      ),
      [{ id: 'm1', itemId: 'item-1' }]
    ),
    /Failed to read price_alerts: row with missing or unrequested master_product_id/
  );
  await assert.rejects(
    readMemberCounts(
      makeStaticTableClient(table =>
        table === 'products'
          ? { status: 200, data: [{ id: '', item_id: 'item-1' }], error: null }
          : { status: 200, data: [], error: null }
      ),
      [{ id: 'm1', itemId: 'item-1' }]
    ),
    /Failed to read listings: row with missing id or item_id/
  );
  await assert.rejects(
    readMemberCounts(
      makeStaticTableClient(table =>
        table === 'products'
          ? { status: 200, data: [{ id: 'l1', item_id: 'unknown-item' }], error: null }
          : { status: 200, data: [], error: null }
      ),
      [{ id: 'm1', itemId: 'item-1' }]
    ),
    /Failed to read listings: row with missing or unrequested item_id/
  );
  await assert.rejects(
    readMemberCounts(
      makeStaticTableClient(table => {
        if (table === 'products') {
          return { status: 200, data: [{ id: 'l1', item_id: 'item-1' }], error: null };
        }
        if (table === 'reviews') {
          return { status: 200, data: [{ item_id: 'unknown-item' }], error: null };
        }
        return { status: 200, data: [], error: null };
      }),
      [{ id: 'm1', itemId: 'item-1' }]
    ),
    /Failed to read item reviews: row with missing or unrequested item_id/
  );
  let reviewCalls = 0;
  await assert.rejects(
    readMemberCounts(
      makeStaticTableClient(table => {
        if (table === 'products') {
          return { status: 200, data: [{ id: 'l1', item_id: 'item-1' }], error: null };
        }
        if (table === 'reviews') {
          reviewCalls += 1;
          return reviewCalls === 1
            ? { status: 200, data: [], error: null }
            : { status: 200, data: [{ product_id: 'unknown-listing' }], error: null };
        }
        return { status: 200, data: [], error: null };
      }),
      [{ id: 'm1', itemId: 'item-1' }]
    ),
    /Failed to read listing reviews: row with missing or unrequested product_id/
  );

  // readOrphanCitations fails closed on missing or unrequested master_product_id
  await assert.rejects(
    readOrphanCitations(
      makeStaticTableClient(table =>
        table === 'master_products'
          ? { status: 200, data: [{ id: 'arch-1' }], error: null }
          : { status: 200, data: [{ master_product_id: '' }], error: null }
      )
    ),
    /Failed to read orphan citations: row with missing or unrequested master_product_id/
  );
  await assert.rejects(
    readOrphanCitations(
      makeStaticTableClient(table =>
        table === 'master_products'
          ? { status: 200, data: [{ id: 'arch-1' }], error: null }
          : { status: 200, data: [{ master_product_id: 'unrequested' }], error: null }
      )
    ),
    /Failed to read orphan citations: row with missing or unrequested master_product_id/
  );

  // readEmptiedMasterInputs rejects non-finite numbers in meta.externalId and handles -0
  const emptiedClient = makeStaticTableClient(table => {
    if (table === 'master_products') {
      return {
        status: 200,
        data: [
          {
            id: 'm-nan',
            slug: 'nan-slug',
            model_key: 'b:nan:v',
            status: 'published',
            entity_type: 'product',
            metadata: { platform: 'tiki', externalId: Number.NaN },
          },
          {
            id: 'm-inf',
            slug: 'inf-slug',
            model_key: 'b:inf:v',
            status: 'published',
            entity_type: 'product',
            metadata: { platform: 'tiki', externalId: Number.POSITIVE_INFINITY },
          },
          {
            id: 'm-ninf',
            slug: 'ninf-slug',
            model_key: 'b:ninf:v',
            status: 'published',
            entity_type: 'product',
            metadata: { platform: 'tiki', externalId: Number.NEGATIVE_INFINITY },
          },
          {
            id: 'm-neg0',
            slug: 'neg0-slug',
            model_key: 'b:neg0:v',
            status: 'published',
            entity_type: 'product',
            metadata: { platform: 'tiki', externalId: -0 },
          },
        ],
        error: null,
      };
    }
    return { status: 200, data: [], error: null };
  });

  const emptied = await readEmptiedMasterInputs(emptiedClient);
  const byId = new Map(emptied.candidates.map(c => [c.id, c]));
  assert.equal(byId.get('m-nan')?.sourceListing, null);
  assert.equal(byId.get('m-inf')?.sourceListing, null);
  assert.equal(byId.get('m-ninf')?.sourceListing, null);
  assert.equal(byId.get('m-neg0')?.sourceListing, 'tiki:0');
}

function testParseArgsHardening() {
  assert.deepEqual(parseArgs([]), { format: 'markdown' });
  assert.deepEqual(parseArgs(['--format', 'json']), { format: 'json' });
  assert.deepEqual(parseArgs(['--format=pairs']), { format: 'pairs' });
  assert.deepEqual(parseArgs(['--format', 'rekey-pairs']), { format: 'rekey-pairs' });

  // Non-array
  for (const bad of [null, undefined, '--format=json', 42, { 0: '--format=json', length: 1 }]) {
    assert.throws(() => parseArgs(bad as unknown as string[]), /must be an array/i);
  }
  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  assert.throws(() => parseArgs(revoked.proxy), /must be an array/i);

  // Sparse array
  const sparse = new Array<string>(2);
  sparse[0] = '--format';
  assert.throws(() => parseArgs(sparse), /Sparse argument/i);

  // Non-string element
  assert.throws(() => parseArgs([123 as unknown as string]), /must be a string/i);
  assert.throws(() => parseArgs(['--format', null as unknown as string]), /must be a string/i);

  // Control characters
  assert.throws(() => parseArgs(['--format', 'json\u0000']), /control characters/i);
  assert.throws(() => parseArgs(['--format=json\n']), /control characters/i);
  assert.throws(() => parseArgs(['--format\t=json']), /control characters/i);

  // Lone surrogates
  assert.throws(() => parseArgs(['--format', 'json\uD800']), /lone surrogate/i);
  assert.throws(() => parseArgs(['--format=\uDC00']), /lone surrogate/i);

  // Oversized argument and too many arguments
  assert.throws(() => parseArgs([`--format=${'a'.repeat(1025)}`]), /exceeds maximum length/i);
  assert.throws(
    () => parseArgs(Array.from({ length: 65 }, () => '--format=json')),
    /Too many arguments/i
  );

  // Duplicate --format
  assert.throws(
    () => parseArgs(['--format', 'json', '--format', 'markdown']),
    /Duplicate --format/i
  );
  assert.throws(() => parseArgs(['--format=json', '--format=pairs']), /Duplicate --format/i);

  // Missing --format value
  assert.throws(() => parseArgs(['--format']), /--format must be/i);
}

async function testEnvAndClientValidation() {
  // Valid primary and fallback env vars
  assert.deepEqual(
    resolveAuditDuplicatesEnv({
      SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: VALID_KEY,
    }),
    { url: VALID_URL, host: 'example.supabase.co', key: VALID_KEY }
  );

  assert.deepEqual(
    resolveAuditDuplicatesEnv({
      SUPABASE_URL: '',
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
      SUPABASE_SECRET_KEY: '',
      SUPABASE_KEY: VALID_KEY,
    }),
    { url: 'http://127.0.0.1:54321', host: '127.0.0.1:54321', key: VALID_KEY }
  );

  // Non-plain, revoked, and own-__proto__ env records
  const revokedEnv = Proxy.revocable(
    { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
    {}
  );
  revokedEnv.revoke();
  const ownProtoEnv = JSON.parse(
    `{"__proto__":{"polluted":true},"SUPABASE_URL":"${VALID_URL}","SUPABASE_SECRET_KEY":"${VALID_KEY}"}`
  );
  for (const badEnv of [null, 'env', [], new Date(), new Map(), revokedEnv.proxy, ownProtoEnv]) {
    assert.throws(
      () => resolveAuditDuplicatesEnv(badEnv as unknown as Record<string, string | undefined>),
      /plain object/i
    );
  }

  // Non-plain inherited env object fails plain-object check
  const inheritedEnv = Object.create({
    SUPABASE_URL: VALID_URL,
    SUPABASE_SECRET_KEY: VALID_KEY,
  }) as Record<string, string | undefined>;
  assert.throws(() => resolveAuditDuplicatesEnv(inheritedEnv), /plain object/i);

  // Inherited Object.prototype values must NOT be read on a plain empty env object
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
    assert.throws(() => resolveAuditDuplicatesEnv({}), /Missing SUPABASE_URL/i);
  } finally {
    delete proto.SUPABASE_URL;
    delete proto.SUPABASE_SECRET_KEY;
  }

  // Write-only and throwing env accessors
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

    const writeOnlyEnv = { ...base };
    Object.defineProperty(writeOnlyEnv, varName, {
      configurable: true,
      enumerable: true,
      set() {
        // write-only
      },
    });
    assert.throws(() => resolveAuditDuplicatesEnv(writeOnlyEnv), /write-only/i);

    const throwingEnv = { ...base };
    Object.defineProperty(throwingEnv, varName, {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error(`${varName} boom`);
      },
    });
    assert.throws(() => resolveAuditDuplicatesEnv(throwingEnv), /getter threw/i);
  }

  // URL rejections: whitespace, control chars, lone surrogates, SSRF, non-HTTPS remote
  for (const badUrl of [
    ` ${VALID_URL}`,
    `${VALID_URL} `,
    'https://exa mple.supabase.co',
    `${VALID_URL}\n`,
    `${VALID_URL}\u0000`,
    `${VALID_URL}\uD800`,
    'http://example.supabase.co',
    'https://169.254.169.254',
    'https://metadata.google.internal',
    'https://user:pass@example.supabase.co',
    'https://example.supabase.co?foo=bar',
  ]) {
    assert.throws(
      () => resolveAuditDuplicatesEnv({ SUPABASE_URL: badUrl, SUPABASE_SECRET_KEY: VALID_KEY }),
      Error,
      `bad URL should fail: ${JSON.stringify(badUrl)}`
    );
  }

  // Key rejections: whitespace, control chars, lone surrogates, placeholders, short, non-ASCII
  for (const badKey of [
    '',
    ` ${VALID_KEY}`,
    `${VALID_KEY} `,
    'sb_secret_abc def1234567890',
    `${VALID_KEY}\n`,
    `${VALID_KEY}\u0000`,
    `${VALID_KEY}\uD800`,
    'short-key',
    'sb_secret_tiếng_việt_1234567890',
    'placeholder',
    'placeholder-secret-key-1234',
    'your-supabase-secret-key',
    'sb_secret_placeholder_1234567890',
    'changeme_secret_key_123456',
    'replace-me-with-real-key',
    '<SUPABASE_SECRET_KEY>',
    '${SUPABASE_SECRET_KEY}',
    'xxxxxxxxxxxxxxxxxxxxxxxx',
  ]) {
    assert.throws(
      () => resolveAuditDuplicatesEnv({ SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: badKey }),
      Error,
      `bad key should fail: ${JSON.stringify(badKey)}`
    );
  }

  // createRateSupabaseClientFromEnv wires validated env into injected factory and scopes to rate
  let capturedUrl = '';
  let capturedKey = '';
  let capturedSchema = '';
  const fakeScoped = { from: () => ({}) } as unknown as RateSupabaseClient;
  const scoped = await createRateSupabaseClientFromEnv(
    { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
    {
      createSupabaseClient(url, key, opts) {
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
      },
    }
  );
  assert.equal(capturedUrl, VALID_URL);
  assert.equal(capturedKey, VALID_KEY);
  assert.equal(capturedSchema, 'rate');
  assert.equal(scoped, fakeScoped);

  // Rejects invalid client missing .schema()
  await assert.rejects(
    createRateSupabaseClientFromEnv(
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      { createSupabaseClient: () => ({}) }
    ),
    /\.schema\(\) method/i
  );
}

testValidatePostgrestReadEnvelopeValidCases();
testValidatePostgrestReadEnvelopeRejections();
await testAwaitQueryResultAndReadAll();
await testReadGooglePlaceIdsOutagePrecedence();
await testSafeAccessorsMemberCountsAndExternalId();
testParseArgsHardening();
await testEnvAndClientValidation();
console.log('✅ audit-duplicates Wave 154 hardening suite passed (DOS/Rate#5454)');
