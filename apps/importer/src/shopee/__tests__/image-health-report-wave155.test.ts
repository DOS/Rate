/**
 * Wave 155 hardening tests for `image-health-report.ts` (DOS/Rate#5468):
 * - PostgREST response envelope & HTTP status validation in `readSupabaseResponse`
 * - Bounded non-stalling pagination & strict row/accessor validation in `readAll` / `readPictureSource`
 * - Injectable env/auth/URL validation in `resolveImageHealthSupabaseEnv` & `createRateSupabaseClientFromEnv`
 * - Structured log format preservation (`image.health.host`, `image.health.statuses`, `image.health.alert`)
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImageProbe } from '../image-probe.js';
import {
  createRateSupabaseClientFromEnv,
  DEFAULT_ARGS,
  EXIT_UNHEALTHY,
  imageHealthReportWith,
  MAX_PAGES,
  MAX_ROWS,
  PAGE_SIZE,
  readAll,
  readPictureSource,
  readSupabaseResponse,
  resolveImageHealthSupabaseEnv,
} from '../jobs/image-health-report.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

const VALID_URL = 'https://example.supabase.co';
const VALID_KEY = 'sb_secret_wave155_fixture_key_01';

function makeQueryClient(
  handler: (table: string, range: [number, number] | null, callIndex: number) => unknown
): { client: RateSupabaseClient; calls: Array<{ table: string; range: [number, number] | null }> } {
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
          const idx = calls.length;
          calls.push({ table, range });
          return Promise.resolve()
            .then(() => handler(table, range, idx))
            .then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

test('readSupabaseResponse accepts clean omitted, undefined, 200, and 206 read envelopes', () => {
  assert.deepEqual(readSupabaseResponse({ data: [{ id: '1' }], error: null }, 'items'), [
    { id: '1' },
  ]);
  assert.deepEqual(readSupabaseResponse({ status: undefined, data: [], error: null }, 'items'), []);
  assert.deepEqual(
    readSupabaseResponse({ status: 200, data: [{ id: 'a' }], error: null }, 'items'),
    [{ id: 'a' }]
  );
  assert.deepEqual(
    readSupabaseResponse({ status: 206, data: [{ id: 'b' }], error: null }, 'items'),
    [{ id: 'b' }]
  );

  const nullProtoEnv = Object.create(null) as Row;
  nullProtoEnv.data = [{ id: 'c' }];
  nullProtoEnv.error = null;
  assert.deepEqual(readSupabaseResponse(nullProtoEnv, 'items'), [{ id: 'c' }]);
});

test('readSupabaseResponse rejects non-plain, own-__proto__, revoked Proxy, and incomplete envelopes', () => {
  class CustomEnvelope {
    data = [];
    error = null;
  }
  const revoked = Proxy.revocable({ data: [], error: null }, {});
  revoked.revoke();
  const ownProtoEnv = JSON.parse('{"__proto__":{"polluted":true},"data":[],"error":null}');
  const throwingHasProxy = new Proxy(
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
    throwingHasProxy,
    {},
    { status: 200 },
    { error: null },
    { data: [] },
    { data: [], error: undefined },
  ]) {
    assert.throws(
      () => readSupabaseResponse(bad, 'products'),
      /Failed to read products:/,
      `malformed envelope must throw: ${typeof bad}`
    );
  }
});

test('readSupabaseResponse rejects write-only accessors and throwing getters on status, error, data', () => {
  for (const prop of ['status', 'error', 'data'] as const) {
    const writeOnly: Row = { data: [], error: null };
    Object.defineProperty(writeOnly, prop, {
      configurable: true,
      enumerable: true,
      set() {
        // write-only
      },
    });
    assert.throws(() => readSupabaseResponse(writeOnly, 'items'), /write-only/i);

    const throwing: Row = { data: [], error: null };
    Object.defineProperty(throwing, prop, {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error(`${prop} getter boom`);
      },
    });
    assert.throws(() => readSupabaseResponse(throwing, 'items'), /getter threw/i);
  }
});

test('readSupabaseResponse rejects invalid, non-read, and error HTTP statuses', () => {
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
    'abc',
    null,
    true,
    false,
    {},
    [],
  ]) {
    assert.throws(
      () => readSupabaseResponse({ status: badStatus, data: [], error: null }, 'master_products'),
      /Failed to read master_products: PostgREST returned (?:invalid )?HTTP status/,
      `status ${String(badStatus)} must throw`
    );
  }
});

test('readSupabaseResponse rejects non-null errors, nested error.status, and contradictory 2xx + error', () => {
  // Primitive / falsy / non-plain errors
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
    new Error('native err'),
    JSON.parse('{"__proto__":{},"message":"polluted"}'),
  ]) {
    assert.throws(
      () => readSupabaseResponse({ data: [], error: badError }, 'items'),
      /Failed to read items:/,
      `non-null error ${String(badError)} must throw`
    );
  }

  const revokedErr = Proxy.revocable({ message: 'boom' }, {});
  revokedErr.revoke();
  assert.throws(
    () => readSupabaseResponse({ data: [], error: revokedErr.proxy }, 'items'),
    /Failed to read items:/
  );

  // Contradictory 2xx + error
  for (const okStatus of [200, 206]) {
    assert.throws(
      () =>
        readSupabaseResponse(
          { status: okStatus, data: [], error: { message: 'rls blocked' } },
          'items'
        ),
      /contradictory HTTP/i
    );
    assert.throws(
      () => readSupabaseResponse({ status: okStatus, data: [], error: false }, 'items'),
      /contradictory HTTP/i
    );
  }

  // Nested error.status / error.statusCode and error accessor traps
  for (const nestedStatus of [0, '0', -0, 204, 429, 500, 503, Number.NaN, '503']) {
    assert.throws(
      () =>
        readSupabaseResponse(
          { data: null, error: { status: nestedStatus, message: 'upstream' } },
          'items'
        ),
      /Failed to read items: PostgREST error \(HTTP /
    );
  }
  assert.throws(
    () =>
      readSupabaseResponse(
        { data: null, error: { statusCode: 502, message: 'bad gateway' } },
        'items'
      ),
    /HTTP 502/
  );

  for (const errProp of ['status', 'statusCode', 'code', 'message', 'details'] as const) {
    const writeOnlyErr: Row = {};
    Object.defineProperty(writeOnlyErr, errProp, {
      enumerable: true,
      set() {
        // write-only
      },
    });
    assert.throws(
      () => readSupabaseResponse({ data: null, error: writeOnlyErr }, 'items'),
      /Failed to read items:/
    );

    const throwingErr: Row = {};
    Object.defineProperty(throwingErr, errProp, {
      enumerable: true,
      get() {
        throw new Error(`${errProp} boom`);
      },
    });
    assert.throws(
      () => readSupabaseResponse({ data: null, error: throwingErr }, 'items'),
      /Failed to read items:/
    );
  }
});

test('readSupabaseResponse enforces plain dense Array.prototype data within PAGE_SIZE', () => {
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
    assert.throws(
      () => readSupabaseResponse({ data: badData, error: null }, 'products'),
      /Failed to read products:/
    );
  }

  // Oversized page (> PAGE_SIZE and > custom maxPageSize)
  const overDefault = Array.from({ length: PAGE_SIZE + 1 }, (_, i) => ({ id: `r${i}` }));
  assert.throws(
    () => readSupabaseResponse({ data: overDefault, error: null }, 'products'),
    /oversized page/i
  );
  assert.throws(
    () => readSupabaseResponse({ data: [{ id: '1' }, { id: '2' }], error: null }, 'products', 1),
    /oversized page/i
  );

  // Sparse array hole
  const sparse = new Array(2);
  sparse[1] = { id: '2' };
  assert.throws(
    () => readSupabaseResponse({ data: sparse, error: null }, 'products'),
    /sparse array hole/i
  );

  // Write-only element accessor
  const writeOnlyElem: unknown[] = [undefined];
  Object.defineProperty(writeOnlyElem, 0, {
    configurable: true,
    enumerable: true,
    set() {
      // write-only
    },
  });
  assert.throws(
    () => readSupabaseResponse({ data: writeOnlyElem, error: null }, 'products'),
    /write-only element/i
  );

  // Throwing element getter
  const throwingElem: unknown[] = [undefined];
  Object.defineProperty(throwingElem, 0, {
    configurable: true,
    enumerable: true,
    get() {
      throw new Error('element boom');
    },
  });
  assert.throws(
    () => readSupabaseResponse({ data: throwingElem, error: null }, 'products'),
    /element getter threw/i
  );
});

test('readAll enforces MAX_PAGES cap and fails closed on stalled full pages', async () => {
  assert.equal(MAX_PAGES, Math.ceil(MAX_ROWS / PAGE_SIZE) + 1);

  // Stall loop: full page with 0 newly seen unique IDs fails immediately on page 1
  const fullPage = Array.from({ length: PAGE_SIZE }, (_, i) => ({
    id: `p${i}`,
    images: [`https://cdn.example.com/${i}.jpg`],
  }));
  const stalled = makeQueryClient(table =>
    table === 'master_products' ? { data: fullPage, error: null } : { data: [], error: null }
  );
  await assert.rejects(readPictureSource(stalled.client), /pagination stalled/i);
  assert.equal(stalled.calls.length, 2, 'must stop immediately on the first stalled full page');

  // Hard page cap: every full page adds 1 new unique ID (never stalls, never exceeds maxRows)
  const slowTrickle = makeQueryClient((_table, range) => {
    const pageIdx = range ? Math.floor(range[0] / 2) : 0;
    return {
      data: [
        { id: 'dup', images: [] },
        { id: `new-${pageIdx}`, images: [] },
      ],
      error: null,
    };
  });
  await assert.rejects(
    readAll(slowTrickle.client, 'products', 'id, images', [], {
      pageSize: 2,
      maxPages: 3,
      maxRows: 100,
    }),
    /exceeded maximum page limit \(3\)/
  );
  assert.equal(slowTrickle.calls.length, 3);

  // Default MAX_PAGES cap via readPictureSource (401 pages of 1 new + 499 duplicates)
  const defaultCapTrickle = makeQueryClient((table, range) => {
    if (table !== 'products') return { data: [], error: null };
    const pageIdx = range ? Math.floor(range[0] / PAGE_SIZE) : 0;
    const rows = Array.from({ length: PAGE_SIZE - 1 }, (_, i) => ({ id: `shared-${i}` }));
    rows.push({ id: `unique-${pageIdx}` });
    return { data: rows, error: null };
  });
  await assert.rejects(
    readPictureSource(defaultCapTrickle.client),
    new RegExp(`exceeded maximum page limit \\(${MAX_PAGES}\\)`)
  );
  assert.equal(defaultCapTrickle.calls.length, 2 + MAX_PAGES);

  // Partial page with all duplicates finishes cleanly (valid concurrent offset boundary)
  const boundaryDup = makeQueryClient((_table, range) => {
    if (range && range[0] === 0) {
      return {
        data: [
          { id: 'a', images: [] },
          { id: 'b', images: [] },
        ],
        error: null,
      };
    }
    return { data: [{ id: 'b', images: [] }], error: null };
  });
  const rows = await readAll(boundaryDup.client, 'products', 'id, images', [], { pageSize: 2 });
  assert.deepEqual(
    rows.map(r => r['id']),
    ['a', 'b']
  );

  // Row cap enforcement
  const overRows = makeQueryClient((_table, range) => {
    const start = range ? range[0] : 0;
    return {
      data: [{ id: `r-${start}` }, { id: `r-${start + 1}` }],
      error: null,
    };
  });
  await assert.rejects(
    readAll(overRows.client, 'items', 'id', [], { pageSize: 2, maxPages: 10, maxRows: 3 }),
    /items has more than 3 rows/
  );
});

test('readAll validates plain rows, non-empty string id, and write-only/throwing row accessors', async () => {
  class RowClass {
    id = '1';
  }
  const revokedRow = Proxy.revocable({ id: '1' }, {});
  revokedRow.revoke();
  const ownProtoRow = JSON.parse('{"__proto__":{"polluted":true},"id":"m1"}');

  for (const badRow of [
    null,
    undefined,
    'row',
    42,
    [],
    new Date(),
    new Map(),
    new Set(),
    new RowClass(),
    revokedRow.proxy,
    ownProtoRow,
    {},
    { id: '' },
    { id: '   ' },
    { id: 123 },
    { id: null },
    { id: 'bad\u0000id' },
    { id: 'bad\uD800id' },
  ]) {
    const { client } = makeQueryClient(() => ({ data: [badRow], error: null }));
    await assert.rejects(
      readAll(client, 'master_products', 'id, slug, thumbnail, images', []),
      /Failed to read master_products:/
    );
  }

  // Write-only and throwing accessors (enumerable and non-enumerable) on id, slug, thumbnail, images
  for (const prop of ['id', 'slug', 'thumbnail', 'images'] as const) {
    for (const enumerable of [true, false]) {
      const writeOnlyRow: Row = prop === 'id' ? {} : { id: 'm1' };
      Object.defineProperty(writeOnlyRow, prop, {
        configurable: true,
        enumerable,
        set() {
          // write-only
        },
      });
      const wo = makeQueryClient(() => ({ data: [writeOnlyRow], error: null }));
      await assert.rejects(
        readAll(wo.client, 'master_products', 'id, slug, thumbnail, images', []),
        /write-only row property/i
      );

      const throwingRow: Row = prop === 'id' ? {} : { id: 'm1' };
      Object.defineProperty(throwingRow, prop, {
        configurable: true,
        enumerable,
        get() {
          throw new Error(`${prop} boom`);
        },
      });
      const th = makeQueryClient(() => ({ data: [throwingRow], error: null }));
      await assert.rejects(
        readAll(th.client, 'master_products', 'id, slug, thumbnail, images', []),
        /throwing row getter/i
      );
    }
  }

  // Non-throwing getters on id, slug, thumbnail, images are materialized once (no double read)
  let reads = 0;
  const getterRow: Row = {};
  for (const [k, v] of [
    ['id', 'm1'],
    ['slug', 'phone-a'],
    ['thumbnail', 'https://cdn.example.com/thumb.jpg'],
    ['images', ['https://cdn.example.com/img.jpg']],
  ] as const) {
    Object.defineProperty(getterRow, k, {
      enumerable: true,
      get() {
        reads += 1;
        return v;
      },
    });
  }
  const singleRead = makeQueryClient(table =>
    table === 'master_products' ? { data: [getterRow], error: null } : { data: [], error: null }
  );
  const source = await readPictureSource(singleRead.client);
  assert.equal(reads, 4, 'each row getter should be invoked exactly once');
  assert.deepEqual(source.masters, [
    {
      slug: 'phone-a',
      pictures: ['https://cdn.example.com/thumb.jpg', 'https://cdn.example.com/img.jpg'],
    },
  ]);

  // Malformed row.images arrays fail closed (revoked Proxy, sparse hole, write-only/throwing element)
  const revokedImages = Proxy.revocable(['https://cdn.example.com/a.jpg'], {});
  revokedImages.revoke();
  const sparseImages = new Array(2);
  sparseImages[1] = 'https://cdn.example.com/a.jpg';
  const writeOnlyImgElem: unknown[] = [undefined];
  Object.defineProperty(writeOnlyImgElem, 0, {
    enumerable: true,
    set() {
      // write-only
    },
  });
  const throwingImgElem: unknown[] = [undefined];
  Object.defineProperty(throwingImgElem, 0, {
    enumerable: true,
    get() {
      throw new Error('img elem boom');
    },
  });
  class SubArray extends Array {}
  for (const badImages of [
    revokedImages.proxy,
    sparseImages,
    writeOnlyImgElem,
    throwingImgElem,
    new SubArray(),
  ]) {
    const { client } = makeQueryClient(table =>
      table === 'products'
        ? { data: [{ id: 'p1', images: badImages }], error: null }
        : { data: [], error: null }
    );
    await assert.rejects(readPictureSource(client), /Failed to read products:/);
  }
});

test('readAll isolates throwing/write-only thenables and trapped resolved envelopes', async () => {
  // Throwing .then getter on query builder
  const throwingThenClient = {
    from() {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        range: () => builder,
      };
      Object.defineProperty(builder, 'then', {
        get() {
          throw new Error('then getter boom');
        },
      });
      return builder;
    },
  } as unknown as RateSupabaseClient;
  await assert.rejects(
    readAll(throwingThenClient, 'items', 'id', []),
    /malformed response envelope/i
  );

  // Write-only .then accessor on query builder
  const writeOnlyThenClient = {
    from() {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        range: () => builder,
      };
      Object.defineProperty(builder, 'then', {
        set() {
          // write-only
        },
      });
      return builder;
    },
  } as unknown as RateSupabaseClient;
  await assert.rejects(
    readAll(writeOnlyThenClient, 'items', 'id', []),
    /malformed response envelope/i
  );

  // Direct custom thenable resolving a trapped envelope with a throwing .then accessor
  const trappedEnvelope: Row = { data: [], error: null };
  Object.defineProperty(trappedEnvelope, 'then', {
    get() {
      throw new Error('envelope then trap');
    },
  });
  const directThenableClient = {
    from() {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        range: () => builder,
        then: (resolve: (v: unknown) => void) => {
          resolve(trappedEnvelope);
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
  await assert.rejects(
    readAll(directThenableClient, 'items', 'id', []),
    /malformed response envelope/i
  );

  // Promise-wrapped trapped envelope also fails closed
  const { client } = makeQueryClient(() => trappedEnvelope);
  await assert.rejects(readAll(client, 'items', 'id', []), /envelope then trap/);

  // Revoked Proxy resolved via direct thenable or returned directly fails closed
  const revoked = Proxy.revocable({ data: [], error: null }, {});
  revoked.revoke();
  const revokedThenableClient = {
    from() {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        range: () => builder,
        then: (resolve: (v: unknown) => void) => {
          resolve(revoked.proxy);
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
  await assert.rejects(
    readAll(revokedThenableClient, 'items', 'id', []),
    /malformed response envelope/i
  );

  const revokedDirectClient = {
    from() {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        range: () => revoked.proxy,
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
  await assert.rejects(
    readAll(revokedDirectClient, 'items', 'id', []),
    /malformed response envelope/i
  );
});

test('resolveImageHealthSupabaseEnv validates env records, fallbacks, URLs, and keys', () => {
  // Primary values
  assert.deepEqual(
    resolveImageHealthSupabaseEnv({
      SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: VALID_KEY,
    }),
    { url: VALID_URL, host: 'example.supabase.co', key: VALID_KEY }
  );

  // Null-prototype record
  const nullProtoEnv = Object.create(null) as Record<string, string | undefined>;
  nullProtoEnv.SUPABASE_URL = VALID_URL;
  nullProtoEnv.SUPABASE_SECRET_KEY = VALID_KEY;
  assert.deepEqual(resolveImageHealthSupabaseEnv(nullProtoEnv), {
    url: VALID_URL,
    host: 'example.supabase.co',
    key: VALID_KEY,
  });

  // Key fallback order: SUPABASE_SECRET_KEY > SUPABASE_KEY > SUPABASE_PUBLISHABLE_KEY
  assert.equal(
    resolveImageHealthSupabaseEnv({
      SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: 'key-secret',
      SUPABASE_KEY: 'key-middle',
      SUPABASE_PUBLISHABLE_KEY: 'key-pub',
    }).key,
    'key-secret'
  );
  assert.equal(
    resolveImageHealthSupabaseEnv({
      SUPABASE_URL: '',
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
      SUPABASE_SECRET_KEY: '',
      SUPABASE_KEY: 'key-middle',
      SUPABASE_PUBLISHABLE_KEY: 'key-pub',
    }).key,
    'key-middle'
  );
  assert.deepEqual(
    resolveImageHealthSupabaseEnv({
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
      SUPABASE_PUBLISHABLE_KEY: 'key-pub',
    }),
    { url: 'http://127.0.0.1:54321', host: '127.0.0.1:54321', key: 'key-pub' }
  );

  // Accepts real process.env when populated
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SECRET_KEY;
  try {
    process.env.SUPABASE_URL = VALID_URL;
    process.env.SUPABASE_SECRET_KEY = VALID_KEY;
    assert.deepEqual(resolveImageHealthSupabaseEnv(process.env), {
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

  // Non-plain, inherited, own-__proto__, and revoked Proxy env records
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
      () => resolveImageHealthSupabaseEnv(badEnv as unknown as Record<string, string | undefined>),
      /plain object/i
    );
  }

  // Polluted Object.prototype values must never be read
  const proto = Object.prototype as Record<string, unknown>;
  try {
    Object.defineProperty(proto, 'SUPABASE_URL', {
      configurable: true,
      writable: true,
      value: VALID_URL,
    });
    Object.defineProperty(proto, 'SUPABASE_PUBLISHABLE_KEY', {
      configurable: true,
      writable: true,
      value: VALID_KEY,
    });
    assert.throws(() => resolveImageHealthSupabaseEnv({}), /Missing SUPABASE_URL/i);
  } finally {
    delete proto.SUPABASE_URL;
    delete proto.SUPABASE_PUBLISHABLE_KEY;
  }

  // Write-only, throwing, and non-string env accessors across all 5 vars
  for (const varName of [
    'SUPABASE_URL',
    'NEXT_PUBLIC_SUPABASE_URL',
    'SUPABASE_SECRET_KEY',
    'SUPABASE_KEY',
    'SUPABASE_PUBLISHABLE_KEY',
  ]) {
    const base: Record<string, string | undefined> =
      varName === 'NEXT_PUBLIC_SUPABASE_URL'
        ? { SUPABASE_SECRET_KEY: VALID_KEY }
        : varName === 'SUPABASE_KEY' || varName === 'SUPABASE_PUBLISHABLE_KEY'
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
    assert.throws(() => resolveImageHealthSupabaseEnv(writeOnly), /write-only/i);

    const throwing = { ...base };
    Object.defineProperty(throwing, varName, {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error(`${varName} boom`);
      },
    });
    assert.throws(() => resolveImageHealthSupabaseEnv(throwing), /getter threw/i);

    const nonString = { ...base, [varName]: 123 as unknown as string };
    assert.throws(() => resolveImageHealthSupabaseEnv(nonString), /must be a string/i);
  }

  // Bad URLs: whitespace, control chars, lone surrogates, oversized, SSRF, non-HTTPS remote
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
      () => resolveImageHealthSupabaseEnv({ SUPABASE_URL: badUrl, SUPABASE_SECRET_KEY: VALID_KEY }),
      Error,
      `bad URL should fail: ${JSON.stringify(badUrl.slice(0, 60))}`
    );
  }

  // Bad keys: empty, whitespace, control chars, lone surrogates, oversized, non-ASCII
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
      () => resolveImageHealthSupabaseEnv({ SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: badKey }),
      Error,
      `bad key should fail: ${JSON.stringify(badKey.slice(0, 60))}`
    );
  }

  // Fallback variable names are reported accurately in validation errors
  assert.throws(
    () =>
      resolveImageHealthSupabaseEnv({
        NEXT_PUBLIC_SUPABASE_URL: ` ${VALID_URL}`,
        SUPABASE_SECRET_KEY: VALID_KEY,
      }),
    /NEXT_PUBLIC_SUPABASE_URL must not contain whitespace/
  );
  assert.throws(
    () =>
      resolveImageHealthSupabaseEnv({
        SUPABASE_URL: VALID_URL,
        SUPABASE_PUBLISHABLE_KEY: 'bad key',
      }),
    /SUPABASE_PUBLISHABLE_KEY must not contain whitespace/
  );
});

test('createRateSupabaseClientFromEnv scopes validated client to rate and rejects malformed deps/client', async () => {
  let capturedUrl = '';
  let capturedKey = '';
  let capturedSchema = '';
  const fakeScoped = { from: () => ({}) } as unknown as RateSupabaseClient;

  const scoped = await createRateSupabaseClientFromEnv(
    { SUPABASE_URL: VALID_URL, SUPABASE_PUBLISHABLE_KEY: VALID_KEY },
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

  await assert.rejects(
    createRateSupabaseClientFromEnv(
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      null as unknown as Parameters<typeof createRateSupabaseClientFromEnv>[1]
    ),
    /Client deps must be a plain object/i
  );
  await assert.rejects(
    createRateSupabaseClientFromEnv(
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      { createSupabaseClient: () => ({}) }
    ),
    /\.schema\(\) method/i
  );
});

test('imageHealthReportWith preserves structured log formats for host, statuses, and alert', async () => {
  const lines: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  console.warn = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  try {
    const { client } = makeQueryClient(table => {
      if (table === 'master_products') {
        return {
          status: 200,
          data: [
            {
              id: 'm1',
              slug: 'phone-a',
              thumbnail: 'https://geo.example.com/1.jpg',
              images: ['https://geo.example.com/2.jpg', 'https://geo.example.com/3.jpg'],
            },
          ],
          error: null,
        };
      }
      return { status: 200, data: [], error: null };
    });
    const probe: ImageProbe = async () => ({ verdict: 'unknown', reason: 'http 403' });
    const res = await imageHealthReportWith(client, DEFAULT_ARGS, probe);
    assert.equal(res.code, EXIT_UNHEALTHY);

    const parsed = lines.map(line => JSON.parse(line) as { event: string; message: string });
    const hostEntry = parsed.find(e => e.event === 'image.health.host');
    const statusesEntry = parsed.find(e => e.event === 'image.health.statuses');
    const alertEntry = parsed.find(e => e.event === 'image.health.alert');

    assert.ok(hostEntry, 'image.health.host log must be emitted');
    assert.match(
      hostEntry.message,
      /^geo\.example\.com: sampled 3 of 3, ok 0, dead 0, other 3, failing 100%$/
    );
    assert.ok(statusesEntry, 'image.health.statuses log must be emitted');
    assert.equal(statusesEntry.message, 'geo.example.com: http 403 x3');
    assert.ok(alertEntry, 'image.health.alert log must be emitted');
    assert.match(
      alertEntry.message,
      /^geo\.example\.com: 100% of 3 sampled URLs fail \(0 dead, 3 other\), limit 5%$/
    );
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
});
