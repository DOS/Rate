/**
 * Wave 146 (DOS/Rate#5351): Envelope validation, deterministic `.order().range()` paging,
 * unpaged 1000-row cap fail-closed, CAS update row verification, and strict `args` validation
 * for `apps/importer/src/shopee/jobs/set-names-from-seeds.ts`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanedNamesByKey,
  planNames,
  planRevert,
  setNamesFromSeedsWith,
  type NameWrite,
  type SetNamesArgs,
  type SnapshotWriter,
} from '../jobs/set-names-from-seeds.js';
import type { RateSupabaseClient } from '../types.js';

const W8 = 'samsung:galaxy-watch8-44mm:32gb';
const SEED_NAMES = new Map([[W8, 'Samsung Galaxy Watch8 44mm']]);

type Row = Record<string, unknown>;

const baseTables = () => ({
  master_products: [
    {
      id: 'm8',
      model_key: W8,
      name: 'Samsung Galaxy Watch8',
      status: 'published',
      item_id: 'i8',
      entity_type: 'product',
    },
  ] as Row[],
  items: [
    {
      id: 'i8',
      item_key: 'samsung:galaxy-watch8-44mm',
      name: 'Samsung Galaxy Watch8',
      status: 'published',
    },
  ] as Row[],
});

const baseArgs = (over: Partial<SetNamesArgs> = {}): SetNamesArgs => ({
  keys: [W8],
  apply: false,
  ...over,
});

const noopWriter: SnapshotWriter = async () => '/memory/snapshot.json';

/** Unpaged mock returning a fixed response on the first `.in()` query. */
function clientWithInResponse(response: unknown, syncReturn = false): RateSupabaseClient {
  return {
    from: () => ({
      select: () => ({
        in: () => (syncReturn ? response : Promise.resolve(response)),
      }),
    }),
  } as unknown as RateSupabaseClient;
}

/** Unpaged mock serving baseTables for reads, and returning a custom response for updates. */
function clientWithUpdateResponse(updateResponse: unknown, syncReturn = false): RateSupabaseClient {
  const tables = baseTables();
  return {
    from(table: 'master_products' | 'items') {
      const rows = tables[table];
      let inFilter: [string, unknown[]] | null = null;
      let isUpdate = false;
      const builder = {
        select() {
          if (!isUpdate) return builder;
          return syncReturn ? updateResponse : Promise.resolve(updateResponse);
        },
        in(col: string, vals: unknown[]) {
          inFilter = [col, vals];
          const hit = rows.filter(r => inFilter![1].includes(r[inFilter![0]]));
          return Promise.resolve({ data: hit.map(r => ({ ...r })), error: null });
        },
        update() {
          isUpdate = true;
          return builder;
        },
        eq() {
          return builder;
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
}

/* -------------------------------------------------------------------------- */
/* 1. Envelope & HTTP status validation (readSupabaseResponse)                */
/* -------------------------------------------------------------------------- */

test('readChunked fails closed on null, undefined, primitive, array, and non-plain envelopes', async () => {
  const revoked = Proxy.revocable({ data: [], error: null }, {});
  revoked.revoke();

  const ownProto = JSON.parse('{"__proto__":{},"data":[],"error":null}') as unknown;
  const ownProtoDefined = Object.defineProperty({ data: [], error: null }, '__proto__', {
    value: {},
    enumerable: true,
  });
  const inheritedEnvelope = Object.create({ data: [], error: null }) as unknown;
  const throwingThen = Object.defineProperty({ data: [], error: null }, 'then', {
    get() {
      throw new Error('then-boom');
    },
  });

  const invalidAsyncEnvelopes: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['string', 'ok'],
    ['number', 200],
    ['boolean true', true],
    ['boolean false', false],
    ['empty array', []],
    ['row array', [{ id: 'm8' }]],
    ['Date', new Date()],
    ['Map', new Map()],
    ['Set', new Set()],
    ['Error', new Error('nope')],
    ['inherited prototype', inheritedEnvelope],
    ['JSON own __proto__', ownProto],
    ['defineProperty own __proto__', ownProtoDefined],
  ];

  for (const [label, envelope] of invalidAsyncEnvelopes) {
    await assert.rejects(
      planNames(clientWithInResponse(envelope), baseArgs(), SEED_NAMES),
      /Failed to read master_products: PostgREST returned a malformed response envelope/,
      `async envelope: ${label}`
    );
  }

  // Synchronous revoked Proxy & throwing `.then` getter (bypassing Promise assimilation)
  await assert.rejects(
    planNames(clientWithInResponse(revoked.proxy, true), baseArgs(), SEED_NAMES),
    /Failed to read master_products: PostgREST returned a malformed response envelope/,
    'sync revoked Proxy'
  );
  await assert.rejects(
    planNames(clientWithInResponse(throwingThen, true), baseArgs(), SEED_NAMES),
    /Failed to read master_products: PostgREST returned a malformed response envelope/,
    'sync throwing then getter'
  );
});

test('readChunked fails closed on empty envelopes, missing data, and throwing getters', async () => {
  const throwingData = {
    error: null,
    get data() {
      throw new Error('data-getter-boom');
    },
  };
  const throwingError = {
    data: [],
    get error() {
      throw new Error('error-getter-boom');
    },
  };
  const throwingStatus = {
    data: [],
    error: null,
    get status() {
      throw new Error('status-getter-boom');
    },
  };
  const throwingErrorMessage = {
    data: [],
    error: {
      get message() {
        throw new Error('err-msg-boom');
      },
    },
  };

  await assert.rejects(
    planNames(clientWithInResponse({}), baseArgs(), SEED_NAMES),
    /Failed to read master_products: PostgREST returned an empty response envelope/
  );
  await assert.rejects(
    planNames(clientWithInResponse({ status: 200 }), baseArgs(), SEED_NAMES),
    /Failed to read master_products: PostgREST returned an empty response envelope/
  );
  await assert.rejects(
    planNames(clientWithInResponse({ error: null }), baseArgs(), SEED_NAMES),
    /Failed to read master_products: PostgREST returned a response without data/
  );
  await assert.rejects(
    planNames(clientWithInResponse({ data: undefined, error: null }), baseArgs(), SEED_NAMES),
    /Failed to read master_products: PostgREST returned a response without data/
  );
  await assert.rejects(
    planNames(clientWithInResponse(throwingData), baseArgs(), SEED_NAMES),
    /Failed to read master_products: PostgREST response data getter threw/
  );
  await assert.rejects(
    planNames(clientWithInResponse(throwingError), baseArgs(), SEED_NAMES),
    /Failed to read master_products: PostgREST response error getter threw/
  );
  await assert.rejects(
    planNames(clientWithInResponse(throwingStatus), baseArgs(), SEED_NAMES),
    /Failed to read master_products: PostgREST response status getter threw/
  );
  await assert.rejects(
    planNames(clientWithInResponse(throwingErrorMessage), baseArgs(), SEED_NAMES),
    /Failed to read master_products: PostgREST error message getter threw/
  );
});

test('readChunked fails closed on falsy non-null/non-undefined error values', async () => {
  const falsyErrors: Array<[string, unknown]> = [
    ['false', false],
    ['0', 0],
    ['-0', -0],
    ['empty string', ''],
    ['whitespace string', '   '],
    ['control-only string', '\u0000\n\t'],
    ['NaN', Number.NaN],
    ['empty object', {}],
    ['empty array', []],
  ];

  for (const [label, errVal] of falsyErrors) {
    await assert.rejects(
      planNames(clientWithInResponse({ data: [], error: errVal }), baseArgs(), SEED_NAMES),
      /Failed to read master_products:/,
      `falsy error: ${label}`
    );
  }
});

test('readChunked fails closed on invalid and non-success HTTP status codes', async () => {
  const badStatuses: Array<[string, unknown]> = [
    ['0', 0],
    ['-0', -0],
    ['-200', -200],
    ['100', 100],
    ['101', 101],
    ['199', 199],
    ['204', 204],
    ['205', 205],
    ['300', 300],
    ['301', 301],
    ['302', 302],
    ['304', 304],
    ['400', 400],
    ['401', 401],
    ['403', 403],
    ['404', 404],
    ['429', 429],
    ['500', 500],
    ['502', 502],
    ['503', 503],
    ['504', 504],
    ['string 200', '200'],
    ['null', null],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['float 200.5', 200.5],
    ['boolean true', true],
    ['object', {}],
  ];

  for (const [label, status] of badStatuses) {
    await assert.rejects(
      planNames(clientWithInResponse({ data: [], error: null, status }), baseArgs(), SEED_NAMES),
      /Failed to read master_products: PostgREST returned (?:invalid )?HTTP status/,
      `status: ${label}`
    );
  }
});

test('readChunked accepts omitted status, status: undefined, 200, 206, and null-prototype envelopes', async () => {
  const validEnvelopes: unknown[] = [
    { data: [], error: null },
    { data: [], error: null, status: undefined },
    { data: [], error: null, status: 200 },
    { data: [], error: null, status: 206 },
    Object.assign(Object.create(null), { data: [], error: null }),
  ];
  for (const env of validEnvelopes) {
    const plan = await planNames(clientWithInResponse(env), baseArgs(), SEED_NAMES);
    assert.equal(plan.writes.length, 0);
    assert.equal(plan.skipped[0]!.reason, 'no master with this model key');
  }
});

/* -------------------------------------------------------------------------- */
/* 2. readChunked row validation, paging, and unpaged 1000-row cap            */
/* -------------------------------------------------------------------------- */

test('readChunked fails closed on non-array data, non-plain rows, sparse holes, and throwing index getters', async () => {
  for (const badData of [null, {}, 'rows', 42, true]) {
    await assert.rejects(
      planNames(clientWithInResponse({ data: badData, error: null }), baseArgs(), SEED_NAMES),
      /Failed to read master_products: PostgREST returned non-array data/
    );
  }

  const revokedRow = Proxy.revocable({ id: 'm8' }, {});
  revokedRow.revoke();
  const ownProtoRow = JSON.parse('{"__proto__":{},"id":"m8"}') as unknown;

  for (const badRow of [
    null,
    undefined,
    'row',
    42,
    [],
    new Date(),
    new Map(),
    Object.create({ id: 'm8' }),
    revokedRow.proxy,
    ownProtoRow,
  ]) {
    await assert.rejects(
      planNames(clientWithInResponse({ data: [badRow], error: null }), baseArgs(), SEED_NAMES),
      /Failed to read master_products: PostgREST returned non-plain row at index 0/
    );
  }

  // Sparse hole
  const sparse = new Array(2);
  sparse[1] = { id: 'm8', model_key: W8, name: 'X', status: 'published', item_id: 'i8' };
  await assert.rejects(
    planNames(clientWithInResponse({ data: sparse, error: null }), baseArgs(), SEED_NAMES),
    /Failed to read master_products: PostgREST returned sparse hole at index 0/
  );

  // Throwing index getter
  const throwingIndex: unknown[] = [{}];
  Object.defineProperty(throwingIndex, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('index-boom');
    },
  });
  await assert.rejects(
    planNames(clientWithInResponse({ data: throwingIndex, error: null }), baseArgs(), SEED_NAMES),
    /Failed to read master_products: PostgREST returned unreadable row at index 0/
  );
});

test('readChunked pages deterministically with .order(id, ascending) and .range(from, to) when supported', async () => {
  const orderCalls: Array<{ table: string; col: string; opts: unknown }> = [];
  const rangeCalls: Array<{ table: string; from: number; to: number }> = [];

  // Build 1005 master_products rows for the collision check: 1004 archived + 1 live collision at index 1004
  const takenRows: Row[] = Array.from({ length: 1004 }, (_, idx) => ({
    id: `arch-${String(idx).padStart(4, '0')}`,
    name: 'Samsung Galaxy Watch8 44mm',
    status: 'archived',
  }));
  takenRows.push({
    id: 'live-collision-1004',
    name: 'Samsung Galaxy Watch8 44mm',
    status: 'published',
  });

  const tables = baseTables();
  const pagedClient = {
    from(table: 'master_products' | 'items') {
      let selectCols = '';
      let inCol = '';
      let inVals: unknown[] = [];
      const builder = {
        select(cols: string) {
          selectCols = cols;
          return builder;
        },
        in(col: string, vals: unknown[]) {
          inCol = col;
          inVals = vals;
          return builder;
        },
        order(col: string, opts: unknown) {
          orderCalls.push({ table, col, opts });
          return builder;
        },
        range(from: number, to: number) {
          rangeCalls.push({ table, from, to });
          let source: Row[];
          if (
            table === 'master_products' &&
            inCol === 'name' &&
            selectCols === 'id, name, status'
          ) {
            source = takenRows;
          } else {
            source = tables[table].filter(r => inVals.includes(r[inCol]));
          }
          const slice = source.slice(from, to + 1).map(r => ({ ...r }));
          return Promise.resolve({ data: slice, error: null, status: 206 });
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;

  const plan = await planNames(pagedClient, baseArgs(), SEED_NAMES);

  // Collision on row 1004 (page 2) MUST be discovered and block the rename!
  assert.equal(plan.writes.length, 0);
  assert.equal(plan.skipped.length, 1);
  assert.match(plan.skipped[0]!.reason, /another live row already carries the name/);

  // Verify deterministic order('id', { ascending: true }) on every paged call
  assert.ok(orderCalls.length >= 2);
  for (const call of orderCalls) {
    assert.equal(call.col, 'id');
    assert.deepEqual(call.opts, { ascending: true });
  }

  // Verify page 0 (0..999) and page 1 (1000..1999) were fetched for master_products
  const mpRanges = rangeCalls.filter(c => c.table === 'master_products');
  assert.ok(mpRanges.some(r => r.from === 0 && r.to === 999));
  assert.ok(mpRanges.some(r => r.from === 1000 && r.to === 1999));
});

test('readChunked allows exact 1000-row paged response followed by empty page', async () => {
  const rows: Row[] = Array.from({ length: 1000 }, (_, i) => ({
    id: `m-${String(i).padStart(4, '0')}`,
    model_key: `brand:model-${i}:std`,
    name: `Product ${i}`,
    entity_type: 'product',
  }));
  const pagedClient = {
    from() {
      const builder = {
        select: () => builder,
        in: () => builder,
        order: () => builder,
        range(from: number, to: number) {
          return Promise.resolve({ data: rows.slice(from, to + 1), error: null, status: 206 });
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;

  const cleaned = await cleanedNamesByKey(pagedClient, ['brand:model-0:std']);
  assert.equal(cleaned.size, 1000);
  assert.equal(cleaned.get('brand:model-999:std'), 'Product 999');
});

test('readChunked rejects oversized page, duplicate page, duplicate in-page id, and page-cap overflow', async () => {
  const makePagedClient = (onRange: (from: number, to: number) => unknown): RateSupabaseClient =>
    ({
      from() {
        const builder = {
          select: () => builder,
          in: () => builder,
          order: () => builder,
          range(from: number, to: number) {
            return Promise.resolve(onRange(from, to));
          },
        };
        return builder;
      },
    }) as unknown as RateSupabaseClient;

  // 1. Oversized page (1001 rows returned for range 0..999)
  const oversized = Array.from({ length: 1001 }, (_, i) => ({ id: `id-${i}` }));
  await assert.rejects(
    cleanedNamesByKey(
      makePagedClient(() => ({ data: oversized, error: null, status: 206 })),
      [W8]
    ),
    /oversized page \(1001 rows, max 1000\)/
  );

  // 2. Duplicate page (server ignores .range() and repeats page 0 on page 1)
  const fullPage = Array.from({ length: 1000 }, (_, i) => ({ id: `dup-${i}` }));
  await assert.rejects(
    cleanedNamesByKey(
      makePagedClient(() => ({ data: fullPage, error: null, status: 206 })),
      [W8]
    ),
    /duplicate page/
  );

  // 3. Reversed/reordered already-seen full page on page 1 (stalled pagination)
  const reversedFullPage = [...fullPage].reverse();
  await assert.rejects(
    cleanedNamesByKey(
      makePagedClient(from => ({
        data: from === 0 ? fullPage : reversedFullPage,
        error: null,
        status: 206,
      })),
      [W8]
    ),
    /stalled on a repeated page/
  );

  // 4. Duplicate id within a single page
  await assert.rejects(
    cleanedNamesByKey(
      makePagedClient(() => ({
        data: [
          { id: 'same-id', model_key: W8, name: 'A', entity_type: 'product' },
          { id: 'same-id', model_key: W8, name: 'B', entity_type: 'product' },
        ],
        error: null,
        status: 200,
      })),
      [W8]
    ),
    /duplicate row id on page 0/
  );

  // 5. Page-cap overflow (> 50 distinct full pages of 1000 rows)
  let pageCount = 0;
  await assert.rejects(
    cleanedNamesByKey(
      makePagedClient(from => {
        pageCount += 1;
        return {
          data: Array.from({ length: 1000 }, (_, i) => ({ id: `p${from + i}` })),
          error: null,
          status: 206,
        };
      }),
      [W8]
    ),
    /exceeded maximum pagination limit \(50 pages\)/
  );
  assert.equal(pageCount, 50);
});

test('readChunked unpaged fallback fails closed when hitting the 1000-row PostgREST cap', async () => {
  const exactCapRows = Array.from({ length: 1000 }, (_, i) => ({
    id: `m-${i}`,
    model_key: `brand:model-${i}:std`,
    name: `Name ${i}`,
    entity_type: 'product',
  }));
  await assert.rejects(
    cleanedNamesByKey(clientWithInResponse({ data: exactCapRows, error: null }), [W8]),
    /unpaged response reached the 1000-row PostgREST limit without pagination/
  );

  // 999 rows in an unpaged mock remains valid
  const underCapRows = exactCapRows.slice(0, 999);
  const cleaned = await cleanedNamesByKey(
    clientWithInResponse({ data: underCapRows, error: null }),
    [W8]
  );
  assert.equal(cleaned.size, 999);

  // planRevert also uses hardened readChunked and fails closed on 1000-row unpaged cap
  const revertRows: NameWrite[] = [
    { table: 'master_products', id: 'm-0', key: W8, from: 'Old', to: 'New' },
  ];
  await assert.rejects(
    planRevert(clientWithInResponse({ data: exactCapRows, error: null }), revertRows),
    /unpaged response reached the 1000-row PostgREST limit without pagination/
  );
});

/* -------------------------------------------------------------------------- */
/* 3. updateRows CAS row verification & envelope validation                   */
/* -------------------------------------------------------------------------- */

test('updateRows fails closed on malformed envelopes, non-array data, and bad HTTP statuses', async () => {
  const badUpdateResponses: Array<[string, unknown]> = [
    ['null envelope', null],
    ['empty envelope', {}],
    ['error: false', { data: [{ id: 'i8' }], error: false }],
    ['status 204', { data: [{ id: 'i8' }], error: null, status: 204 }],
    ['status 205', { data: [{ id: 'i8' }], error: null, status: 205 }],
    ['status 429', { data: [{ id: 'i8' }], error: null, status: 429 }],
    ['status 500', { data: [{ id: 'i8' }], error: null, status: 500 }],
    ['status 0', { data: [{ id: 'i8' }], error: null, status: 0 }],
    ['data: null', { data: null, error: null }],
    ['data: object', { data: { id: 'i8' }, error: null }],
    ['data: string', { data: 'i8', error: null }],
  ];

  for (const [label, res] of badUpdateResponses) {
    await assert.rejects(
      setNamesFromSeedsWith(
        clientWithUpdateResponse(res),
        baseArgs({ apply: true, expect: 2 }),
        noopWriter,
        SEED_NAMES
      ),
      /Renaming items samsung:galaxy-watch8-44mm:32gb failed: .* \(0 written before it\)/,
      `update response: ${label}`
    );
  }
});

test('updateRows verifies returned row is a single plain record matching w.id', async () => {
  const sparseOne = new Array(1);
  const throwingIdRow = Object.defineProperty({}, 'id', {
    enumerable: true,
    get() {
      throw new Error('id-boom');
    },
  });
  const ownProtoRow = JSON.parse('{"__proto__":{},"id":"i8"}') as unknown;

  const badCasData: Array<[string, unknown, RegExp]> = [
    ['[null]', [null], /malformed update row/],
    ['[{}]', [{}], /mismatched row id undefined, expected "i8"/],
    ['[{ id: "other-id" }]', [{ id: 'other-id' }], /mismatched row id "other-id", expected "i8"/],
    ['inherited id', [Object.create({ id: 'i8' })], /malformed update row/],
    ['own __proto__ row', [ownProtoRow], /malformed update row/],
    ['throwing id getter', [throwingIdRow], /update row id getter threw/],
    ['sparse array length 1', sparseOne, /sparse update response/],
    [
      '2 rows returned',
      [{ id: 'i8' }, { id: 'i8' }],
      /PostgREST update returned 2 rows, expected at most 1/,
    ],
    ['2 null rows', [null, null], /PostgREST update returned 2 rows, expected at most 1/],
  ];

  for (const [label, data, pattern] of badCasData) {
    await assert.rejects(
      setNamesFromSeedsWith(
        clientWithUpdateResponse({ data, error: null }),
        baseArgs({ apply: true, expect: 2 }),
        noopWriter,
        SEED_NAMES
      ),
      err => {
        assert.ok(err instanceof Error, label);
        assert.match(err.message, /Renaming items samsung:galaxy-watch8-44mm:32gb failed:/);
        assert.match(err.message, pattern);
        assert.match(err.message, /\(0 written before it\)$/);
        return true;
      },
      `CAS data: ${label}`
    );
  }

  // 0 rows preserves exact legacy CAS mismatch message
  await assert.rejects(
    setNamesFromSeedsWith(
      clientWithUpdateResponse({ data: [], error: null }),
      baseArgs({ apply: true, expect: 2 }),
      noopWriter,
      SEED_NAMES
    ),
    /items samsung:galaxy-watch8-44mm:32gb changed since the read \(0 row\(s\) updated, expected 1\): stopped \(0 written before it\)/
  );
});

/* -------------------------------------------------------------------------- */
/* 4. setNamesFromSeedsWith default param & strict args validation            */
/* -------------------------------------------------------------------------- */

test('setNamesFromSeedsWith does not dereference args.snapshotDir before validating args', async () => {
  const client = clientWithInResponse({ data: [], error: null });
  const revokedArgs = Proxy.revocable(baseArgs(), {});
  revokedArgs.revoke();
  const ownProtoArgs = JSON.parse(
    `{"__proto__":{},"keys":[${JSON.stringify(W8)}],"apply":false}`
  ) as unknown;

  // Omit writeSnapshot (3rd arg) so default parameter path is exercised!
  for (const badArgs of [
    null,
    undefined,
    'args',
    42,
    [],
    new Date(),
    new Map(),
    Object.create({ keys: [W8], apply: false }),
    revokedArgs.proxy,
    ownProtoArgs,
  ]) {
    await assert.rejects(
      setNamesFromSeedsWith(client, badArgs as unknown as SetNamesArgs),
      /setNamesFromSeedsWith requires a plain args object/
    );
  }

  // Throwing snapshotDir getter with omitted writeSnapshot fails cleanly via readOwnPropStrict
  const throwingSnapshotDirArgs = {
    keys: [W8],
    apply: false,
    get snapshotDir(): string {
      throw new Error('snapshotDir-boom');
    },
  };
  await assert.rejects(
    setNamesFromSeedsWith(client, throwingSnapshotDirArgs as unknown as SetNamesArgs),
    /setNamesFromSeedsWith received unreadable args\.snapshotDir/
  );
});

test('setNamesFromSeedsWith validates every args property strictly via readOwnPropStrict', async () => {
  const client = clientWithInResponse({ data: [], error: null });

  // Invalid expect values
  for (const badExpect of [
    -1,
    -0,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    '0',
    null,
    true,
    {},
  ]) {
    await assert.rejects(
      setNamesFromSeedsWith(
        client,
        { keys: [W8], apply: false, expect: badExpect } as unknown as SetNamesArgs,
        noopWriter,
        SEED_NAMES
      ),
      /setNamesFromSeedsWith requires args\.expect to be a non-negative safe integer/,
      `expect: ${String(badExpect)}`
    );
  }

  // Throwing getters on each option
  for (const prop of ['apply', 'revert', 'cleanNames', 'strictKeys', 'expect', 'keys'] as const) {
    const hostile: Record<string, unknown> = { keys: [W8], apply: false };
    Object.defineProperty(hostile, prop, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`${prop}-boom`);
      },
    });
    await assert.rejects(
      setNamesFromSeedsWith(client, hostile as unknown as SetNamesArgs, noopWriter, SEED_NAMES),
      /setNamesFromSeedsWith/,
      `throwing getter on args.${prop}`
    );
  }

  // Invalid types on apply, cleanNames, strictKeys, revert, snapshotDir, keys
  await assert.rejects(
    setNamesFromSeedsWith(
      client,
      { keys: [W8], apply: 'false' } as unknown as SetNamesArgs,
      noopWriter,
      SEED_NAMES
    ),
    /requires args\.apply/
  );
  await assert.rejects(
    setNamesFromSeedsWith(
      client,
      { keys: [W8], apply: false, cleanNames: 'yes' } as unknown as SetNamesArgs,
      noopWriter,
      SEED_NAMES
    ),
    /requires args\.cleanNames to be a boolean/
  );
  await assert.rejects(
    setNamesFromSeedsWith(
      client,
      { keys: [W8], apply: false, strictKeys: 1 } as unknown as SetNamesArgs,
      noopWriter,
      SEED_NAMES
    ),
    /requires args\.strictKeys to be a boolean/
  );
  await assert.rejects(
    setNamesFromSeedsWith(
      client,
      { keys: [], apply: false, revert: '   ' } as unknown as SetNamesArgs,
      noopWriter,
      SEED_NAMES
    ),
    /requires args\.revert to be a non-empty string/
  );
  await assert.rejects(
    setNamesFromSeedsWith(
      client,
      { keys: [W8], apply: false, snapshotDir: 'bad\u0000dir' } as unknown as SetNamesArgs,
      noopWriter,
      SEED_NAMES
    ),
    /requires args\.snapshotDir to be a non-empty string/
  );

  // Sparse / non-string / throwing-index args.keys
  const sparseKeys = new Array(1);
  await assert.rejects(
    setNamesFromSeedsWith(
      client,
      { keys: sparseKeys, apply: false } as unknown as SetNamesArgs,
      noopWriter,
      SEED_NAMES
    ),
    /args\.keys must not contain sparse holes/
  );
  await assert.rejects(
    setNamesFromSeedsWith(
      client,
      { keys: [123], apply: false } as unknown as SetNamesArgs,
      noopWriter,
      SEED_NAMES
    ),
    /args\.keys must contain valid strings/
  );
  await assert.rejects(
    setNamesFromSeedsWith(client, baseArgs(), null as unknown as SnapshotWriter, SEED_NAMES),
    /setNamesFromSeedsWith requires a snapshot writer/
  );

  // Single-read TOCTOU protection: flipping args.apply getter from false -> true cannot trigger writes
  let applyReads = 0;
  let updateCalled = false;
  const toctouClient = {
    from(table: 'master_products' | 'items') {
      const tables = baseTables();
      return {
        select() {
          return {
            in(col: string, vals: unknown[]) {
              return Promise.resolve({
                data: tables[table].filter(r => vals.includes(r[col])),
                error: null,
              });
            },
          };
        },
        update() {
          updateCalled = true;
          throw new Error('should not write during dry-run');
        },
      };
    },
  } as unknown as RateSupabaseClient;
  const flippingArgs = {
    keys: [W8],
    get apply(): boolean {
      applyReads += 1;
      return applyReads > 1;
    },
  };
  const res = await setNamesFromSeedsWith(
    toctouClient,
    flippingArgs as unknown as SetNamesArgs,
    noopWriter,
    SEED_NAMES
  );
  assert.equal(applyReads, 1);
  assert.equal(res.written, 0);
  assert.equal(updateCalled, false);
});
