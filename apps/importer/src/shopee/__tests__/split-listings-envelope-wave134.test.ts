/**
 * DOS/Rate#5191 (Wave 134): `createSupabaseSplitStore` in `split-listings.ts` must fail closed
 * across all 12 PostgREST reads, mutations, and RPC calls on silent PostgREST outage statuses,
 * malformed/non-plain envelopes, non-array `data`, malformed/throwing rows, and throwing getters,
 * while preserving partial-move context, valid 200/201/204 responses, and status-omitted mocks.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSupabaseSplitStore,
  planSplit,
  type NewMasterRow,
  type SplitMaster,
  type SplitSeed,
  type SplitStore,
} from '../jobs/split-listings.js';
import type { RateSupabaseClient } from '../types.js';

type QueryCall = {
  readonly kind: 'table' | 'rpc';
  readonly target: string;
  readonly callIndex: number;
};

type Responder = (call: QueryCall) => unknown;

function makeClient(respond: Responder) {
  const calls: QueryCall[] = [];
  const client = {
    from(table: string) {
      const chain: Record<string, unknown> = {};
      const passthrough = () => chain;
      for (const name of ['select', 'insert', 'update', 'eq', 'in', 'or', 'order', 'limit']) {
        chain[name] = passthrough;
      }
      chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        const call: QueryCall = { kind: 'table', target: table, callIndex: calls.length };
        calls.push(call);
        return Promise.resolve()
          .then(() => respond(call))
          .then(resolve, reject);
      };
      return chain;
    },
    rpc(name: string) {
      const call: QueryCall = { kind: 'rpc', target: name, callIndex: calls.length };
      calls.push(call);
      return Promise.resolve().then(() => respond(call));
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

function throwingGetter(key: string, rest: Record<string, unknown> = {}): unknown {
  return Object.defineProperty({ ...rest }, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`SECRET_${key}_GETTER`);
    },
  });
}

function unreadableProxy(): unknown {
  const refuse = () => {
    throw new TypeError('proxy trap');
  };
  return new Proxy(
    {},
    { get: () => undefined, getPrototypeOf: refuse, getOwnPropertyDescriptor: refuse }
  );
}

function throwingOwnPropDescProxy(): unknown {
  return new Proxy(
    {},
    {
      getPrototypeOf: () => Object.prototype,
      getOwnPropertyDescriptor: () => {
        throw new TypeError('SECRET_OWN_DESC_TRAP');
      },
    }
  );
}

function throwingLengthArray(): unknown {
  return new Proxy([] as unknown[], {
    get(_target, prop) {
      if (prop === 'length') throw new Error('SECRET_LENGTH_GETTER');
      return undefined;
    },
  });
}

function throwingIndexArray(): unknown {
  const arr: unknown[] = [{}];
  return Object.defineProperty(arr, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_INDEX_GETTER');
    },
  });
}

function sparseArray(): unknown[] {
  const arr = new Array<unknown>(1);
  return arr;
}

function throwingRowProp(key: string): Record<string, unknown> {
  return Object.defineProperty({ id: 'row-1' }, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`SECRET_ROW_${key}_GETTER`);
    },
  });
}

function throwingErrorObject(): Record<string, unknown> {
  return Object.defineProperty({}, 'message', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_ERROR_MSG_GETTER');
    },
  });
}

const SAMPLE_SEED: SplitSeed = {
  model_key: 'apple:macbook-air-m5-13-24gb-ram:1024gb',
  brand: 'Apple',
  model: 'MacBook Air M5 13 24GB RAM',
  variant_name: '1TB',
  name: 'Apple MacBook Air M5 13 24GB RAM 1TB',
  slug: 'apple-macbook-air-m5-13-24gb-ram-1tb',
  ram_gb: 24,
  storage_gb: 1024,
  screen_size_inch: 13,
  battery_mah: null,
  has_5g: false,
  specifications: { hardware: { ram_gb: 24 } },
  key_specs: { ram: '24GB' },
};

const SAMPLE_NEW_MASTER: NewMasterRow = {
  id: 'new-master-1',
  category_id: 'cat-laptops',
  category_slug: 'laptops',
  entity_type: 'product',
  seed: SAMPLE_SEED,
};

const BAD_STATUSES: readonly unknown[] = [
  0,
  -0,
  -1,
  100,
  199,
  205,
  300,
  302,
  400,
  401,
  404,
  429,
  500,
  503,
  999,
  200.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  '200',
  null,
  {},
];

const BAD_COMMON_ENVELOPES: ReadonlyArray<readonly [string, () => unknown]> = [
  ['null envelope', () => null],
  ['undefined envelope', () => undefined],
  ['string envelope', () => '503 Service Unavailable'],
  ['number envelope', () => 503],
  ['boolean envelope', () => true],
  ['array envelope', () => []],
  ['Map envelope', () => new Map()],
  ['Date envelope', () => new Date(0)],
  ['unreadable Proxy envelope', unreadableProxy],
  ['Proxy throwing getOwnPropertyDescriptor', throwingOwnPropDescProxy],
  ['empty object envelope', () => ({})],
  ['status-only envelope (200)', () => ({ status: 200 })],
  ['status-only envelope (204)', () => ({ status: 204 })],
  ['throwing error getter', () => throwingGetter('error', { data: [], status: 200 })],
  ['throwing status getter', () => throwingGetter('status', { data: [], error: null })],
  ['throwing data getter', () => throwingGetter('data', { error: null, status: 200 })],
  ['plain db error object', () => ({ data: [], error: { message: 'db down' }, status: 200 })],
  ['string error', () => ({ data: [], error: '502 Bad Gateway', status: 200 })],
  ['number error', () => ({ data: [], error: 502, status: 200 })],
  ['boolean true error', () => ({ data: [], error: true, status: 200 })],
  ['boolean false error', () => ({ data: [], error: false, status: 200 })],
  ['empty string error', () => ({ data: [], error: '', status: 200 })],
  ['zero error', () => ({ data: [], error: 0, status: 200 })],
  ['array error', () => ({ data: [], error: [], status: 200 })],
  ['empty object error', () => ({ data: [], error: {}, status: 200 })],
  ['Map error', () => ({ data: [], error: new Map(), status: 200 })],
  ['Error instance error', () => ({ data: [], error: new Error('fetch failed'), status: 200 })],
  ['throwing error object', () => ({ data: [], error: throwingErrorObject(), status: 200 })],
  ...BAD_STATUSES.map(
    status =>
      [
        `status ${Object.is(status, -0) ? '-0' : JSON.stringify(status)} with data null`,
        () => ({ data: null, error: null, status }),
      ] as const
  ),
];

const BAD_ARRAY_ENVELOPES: ReadonlyArray<readonly [string, () => unknown]> = [
  ...BAD_COMMON_ENVELOPES,
  ['status 204 with empty array', () => ({ data: [], error: null, status: 204 })],
  ['status 204 with null data', () => ({ data: null, error: null, status: 204 })],
  ...[0, 204, 205, 302, 400, 404, 500, 503].map(
    status =>
      [
        `status ${status} with valid array data`,
        () => ({
          data: [{ id: 'x', cluster_id: 'to', slug: 's', name: 'n' }],
          error: null,
          status,
        }),
      ] as const
  ),
  ['missing data key', () => ({ error: null, status: 200 })],
  ['undefined data', () => ({ data: undefined, error: null, status: 200 })],
  ['null data', () => ({ data: null, error: null, status: 200 })],
  ['object data', () => ({ data: {}, error: null, status: 200 })],
  ['string data', () => ({ data: 'rows', error: null, status: 200 })],
  ['number data', () => ({ data: 0, error: null, status: 200 })],
  ['boolean data', () => ({ data: false, error: null, status: 200 })],
  ['Map data', () => ({ data: new Map(), error: null, status: 200 })],
  [
    'Proxy array with throwing length',
    () => ({ data: throwingLengthArray(), error: null, status: 200 }),
  ],
  ['array with null row', () => ({ data: [null], error: null, status: 200 })],
  ['array with undefined row', () => ({ data: [undefined], error: null, status: 200 })],
  ['array with string row', () => ({ data: ['row'], error: null, status: 200 })],
  ['array with number row', () => ({ data: [42], error: null, status: 200 })],
  ['array with nested array row', () => ({ data: [[]], error: null, status: 200 })],
  ['array with Date row', () => ({ data: [new Date(0)], error: null, status: 200 })],
  ['array with Map row', () => ({ data: [new Map()], error: null, status: 200 })],
  [
    'array with unreadable Proxy row',
    () => ({ data: [unreadableProxy()], error: null, status: 200 }),
  ],
  ['sparse array hole', () => ({ data: sparseArray(), error: null, status: 200 })],
  [
    'array with throwing index getter',
    () => ({ data: throwingIndexArray(), error: null, status: 200 }),
  ],
  [
    'array with row throwing own prop getter',
    () => ({ data: [throwingRowProp('cluster_id')], error: null, status: 200 }),
  ],
];

const ARRAY_METHODS: ReadonlyArray<{
  readonly name: string;
  readonly prefix: RegExp;
  readonly invoke: (store: SplitStore) => Promise<unknown>;
}> = [
  {
    name: 'findMasterByKey',
    prefix: /^read master_products: /,
    invoke: store => store.findMasterByKey('apple:iphone-16:256gb'),
  },
  {
    name: 'listListingsByIds',
    prefix: /^read products: /,
    invoke: store => store.listListingsByIds(['l1']),
  },
  {
    name: 'listListings',
    prefix: /^read products: /,
    invoke: store => store.listListings('m-1', 10),
  },
  {
    name: 'merchantNames',
    prefix: /^read merchants: /,
    invoke: store => store.merchantNames(['mer-1']),
  },
  {
    name: 'moveListings',
    prefix: /^move listings: /,
    invoke: store => store.moveListings(['l1'], 'm-old', 'm-new', 'i-new'),
  },
  {
    name: 'categorySlug',
    prefix: /^read categories: /,
    invoke: store => store.categorySlug('cat-1'),
  },
  {
    name: 'findItemByKey',
    prefix: /^read items: /,
    invoke: store => store.findItemByKey('apple:iphone-16'),
  },
  {
    name: 'itemHasPublishedMaster',
    prefix: /^read master_products: /,
    invoke: store => store.itemHasPublishedMaster('i-1'),
  },
  {
    name: 'findMasterBySlug',
    prefix: /^read master_products: /,
    invoke: store => store.findMasterBySlug('apple-iphone-16-256gb'),
  },
  {
    name: 'createMaster',
    prefix: /^insert master_products: /,
    invoke: store => store.createMaster(SAMPLE_NEW_MASTER),
  },
];

test('all 10 table reads/mutations fail closed on outages, bad envelopes, non-arrays, and bad rows', async () => {
  for (const method of ARRAY_METHODS) {
    for (const [label, makeResponse] of BAD_ARRAY_ENVELOPES) {
      const { client } = makeClient(() => makeResponse());
      const store = createSupabaseSplitStore(client);
      await assert.rejects(
        () => method.invoke(store),
        err => {
          assert.ok(err instanceof Error, `${method.name} / ${label}: expected Error`);
          assert.match(err.message, method.prefix, `${method.name} / ${label}`);
          assert.ok(!err.message.includes('SECRET_'), `${method.name} / ${label}: leaked getter`);
          return true;
        },
        `${method.name}: ${label}`
      );
    }
  }
});

test('moveListings preserves partial-move count on subsequent chunk outages and malformed envelopes', async () => {
  const ids = Array.from({ length: 120 }, (_, i) => `l${i}`);
  const chunkTwoFailures: ReadonlyArray<readonly [string, () => unknown, RegExp]> = [
    [
      'status 503 with null data',
      () => ({ data: null, error: null, status: 503 }),
      /HTTP status 503/,
    ],
    ['status 0 with empty array', () => ({ data: [], error: null, status: 0 }), /HTTP status 0/],
    ['status 204', () => ({ data: null, error: null, status: 204 }), /HTTP status 204/],
    ['status 205', () => ({ data: null, error: null, status: 205 }), /HTTP status 205/],
    ['status 302', () => ({ data: [], error: null, status: 302 }), /HTTP status 302/],
    ['non-array data null with 200', () => ({ data: null, error: null, status: 200 }), /non-array/],
    ['null envelope', () => null, /malformed response envelope/],
    [
      'throwing data getter',
      () => throwingGetter('data', { error: null, status: 200 }),
      /data getter threw/,
    ],
    ['malformed row', () => ({ data: [null], error: null, status: 200 }), /malformed row/],
  ];

  for (const [label, failResp, detailRe] of chunkTwoFailures) {
    const { client, calls } = makeClient(call => {
      if (call.callIndex === 0) {
        return {
          data: ids.slice(0, 100).map(id => ({ id, cluster_id: 'm-new' })),
          error: null,
          status: 200,
        };
      }
      return failResp();
    });
    const store = createSupabaseSplitStore(client);
    await assert.rejects(
      () => store.moveListings(ids, 'm-old', 'm-new', 'i-new'),
      err => {
        assert.ok(err instanceof Error, label);
        assert.match(err.message, /^move listings: /, label);
        assert.match(err.message, detailRe, label);
        assert.match(
          err.message,
          /\(after 100 listing\(s\) of this group moved\)$/,
          `${label}: must report partial-move count`
        );
        return true;
      },
      label
    );
    assert.equal(calls.length, 2, label);
  }
});

test('listListingsByIds and merchantNames fail closed on second-chunk outages', async () => {
  const ids = Array.from({ length: 120 }, (_, i) => `id-${i}`);
  const { client: prodClient } = makeClient(call =>
    call.callIndex === 0
      ? {
          data: ids.slice(0, 100).map(id => ({
            id,
            title: id,
            platform: 'shopee',
            merchant_id: 'm1',
            category_id: 'c1',
            price_current: 100,
            cluster_id: 'm-old',
            item_id: 'i-old',
            variant_source: 'title',
          })),
          error: null,
          status: 200,
        }
      : { data: null, error: null, status: 503 }
  );
  await assert.rejects(() => createSupabaseSplitStore(prodClient).listListingsByIds(ids), {
    message: /^read products: PostgREST returned HTTP status 503$/,
  });

  const { client: merClient } = makeClient(call =>
    call.callIndex === 0
      ? { data: [{ id: 'id-0', name: 'Shop 0' }], error: null, status: 200 }
      : { data: [], error: null, status: 204 }
  );
  await assert.rejects(() => createSupabaseSplitStore(merClient).merchantNames(ids), {
    message: /^read merchants: PostgREST returned HTTP status 204$/,
  });
});

test('refreshStats fails closed on both RPCs for outages, bad envelopes, and 204-with-data', async () => {
  const badRpcEnvelopes: ReadonlyArray<readonly [string, () => unknown]> = [
    ...BAD_COMMON_ENVELOPES,
    ['status 204 with array data', () => ({ data: [], error: null, status: 204 })],
    ['status 204 with object data', () => ({ data: {}, error: null, status: 204 })],
    ['status 204 with string data', () => ({ data: 'ok', error: null, status: 204 })],
  ];

  // Failure on first RPC (`refresh_master_market_stats`) stops before second RPC.
  for (const [label, makeResponse] of badRpcEnvelopes) {
    const { client, calls } = makeClient(() => makeResponse());
    const store = createSupabaseSplitStore(client);
    await assert.rejects(
      () => store.refreshStats('m-1', 'i-1'),
      err => {
        assert.ok(err instanceof Error, `market / ${label}`);
        assert.match(err.message, /^refresh_master_market_stats: /, `market / ${label}`);
        assert.ok(!err.message.includes('SECRET_'), `market / ${label}`);
        return true;
      },
      `market: ${label}`
    );
    assert.deepEqual(
      calls.map(c => c.target),
      ['refresh_master_market_stats'],
      `market: ${label}`
    );
  }

  // Failure on second RPC (`refresh_item_stats`) throws with item RPC prefix.
  for (const [label, makeResponse] of badRpcEnvelopes) {
    const { client, calls } = makeClient(call =>
      call.target === 'refresh_master_market_stats'
        ? { data: null, error: null, status: 204 }
        : makeResponse()
    );
    const store = createSupabaseSplitStore(client);
    await assert.rejects(
      () => store.refreshStats('m-1', 'i-1'),
      err => {
        assert.ok(err instanceof Error, `item / ${label}`);
        assert.match(err.message, /^refresh_item_stats: /, `item / ${label}`);
        assert.ok(!err.message.includes('SECRET_'), `item / ${label}`);
        return true;
      },
      `item: ${label}`
    );
    assert.deepEqual(
      calls.map(c => c.target),
      ['refresh_master_market_stats', 'refresh_item_stats'],
      `item: ${label}`
    );
  }
});

test('refreshStats accepts 200, 204 (void), and status-omitted happy-path mocks', async () => {
  const validRpcEnvelopes: ReadonlyArray<() => unknown> = [
    () => ({ data: null, error: null, status: 200 }),
    () => ({ data: {}, error: null, status: 200 }),
    () => ({ error: null, status: 200 }),
    () => ({ data: null, error: null, status: 204 }),
    () => ({ error: null, status: 204 }),
    () => ({ data: undefined, error: null, status: 204 }),
    () => ({ data: null, error: null }),
    () => ({ error: null }),
  ];

  for (const makeResponse of validRpcEnvelopes) {
    const { client, calls } = makeClient(() => makeResponse());
    const store = createSupabaseSplitStore(client);
    await store.refreshStats('m-1', 'i-1');
    assert.deepEqual(
      calls.map(c => c.target),
      ['refresh_master_market_stats', 'refresh_item_stats']
    );
  }

  // When itemId is null, only refresh_master_market_stats is invoked.
  const { client, calls } = makeClient(() => ({ data: null, error: null, status: 204 }));
  await createSupabaseSplitStore(client).refreshStats('m-1', null);
  assert.deepEqual(
    calls.map(c => c.target),
    ['refresh_master_market_stats']
  );
});

test('happy-path table queries work with 200, 201, status-omitted, and null-prototype envelopes', async () => {
  const nullProtoEnv = (data: unknown): Record<string, unknown> =>
    Object.assign(Object.create(null) as Record<string, unknown>, {
      data,
      error: null,
      status: 200,
    });

  const masterRow: SplitMaster = {
    id: 'm-1',
    model_key: 'apple:macbook-air-m5-13-24gb-ram:1024gb',
    slug: 'apple-macbook-air-m5-13-24gb-ram-1tb',
    status: 'draft',
    item_id: 'i-1',
    category_id: 'cat-laptops',
    entity_type: 'product',
  };

  for (const wrap of [
    (data: unknown) => ({ data, error: null, status: 200 }),
    (data: unknown) => ({ data, error: null, status: 201 }),
    (data: unknown) => ({ data, error: null }),
    nullProtoEnv,
  ]) {
    const { client } = makeClient(call => {
      if (call.target === 'categories') return wrap([{ slug: 'laptops' }]);
      if (call.target === 'merchants') return wrap([{ id: 'mer-1', name: 'Shop A' }]);
      if (call.target === 'items') {
        return wrap([
          {
            id: 'i-1',
            item_key: 'apple:macbook-air-m5-13-24gb-ram',
            slug: 's',
            name: 'n',
            status: 'draft',
            category_id: 'cat-laptops',
          },
        ]);
      }
      if (call.target === 'products') {
        return wrap([{ id: 'l1', cluster_id: 'm-new' }]);
      }
      return wrap([masterRow]);
    });
    const store = createSupabaseSplitStore(client);
    assert.equal((await store.findMasterByKey(masterRow.model_key))?.id, 'm-1');
    assert.equal((await store.findMasterBySlug(masterRow.slug))?.id, 'm-1');
    assert.equal(await store.itemHasPublishedMaster('i-1'), true);
    assert.equal((await store.createMaster(SAMPLE_NEW_MASTER)).id, 'm-1');
    assert.equal(await store.categorySlug('cat-laptops'), 'laptops');
    assert.equal((await store.findItemByKey('apple:macbook-air-m5-13-24gb-ram'))?.id, 'i-1');
    assert.equal((await store.merchantNames(['mer-1'])).get('mer-1'), 'Shop A');
    assert.equal(await store.moveListings(['l1'], 'm-old', 'm-new', 'i-new'), 1);
    assert.equal((await store.listListingsByIds(['l1'])).length, 1);
    assert.equal((await store.listListings('m-1', 10)).length, 1);
  }
});

test('planSplit aborts instead of planning a duplicate master when a target lookup hits a silent outage', async () => {
  const fromMaster: SplitMaster = {
    id: 'm-old',
    model_key: 'apple:macbook-air-m5-13:1024gb',
    slug: 'apple-macbook-air-m5-13-1tb',
    status: 'published',
    item_id: 'i-old',
    category_id: 'cat-laptops',
    entity_type: 'product',
  };
  let masterLookups = 0;
  const { client } = makeClient(call => {
    if (call.target === 'master_products') {
      masterLookups += 1;
      if (masterLookups === 1) return { data: [fromMaster], error: null, status: 200 };
      // Second lookup (target key) suffers a silent 503 with error: null and data: null.
      return { data: null, error: null, status: 503 };
    }
    if (call.target === 'products') {
      return {
        data: [
          {
            id: 'l1',
            title: 'MacBook Air M5 24GB 1TB',
            platform: 'shopee',
            merchant_id: 'mer-1',
            category_id: 'cat-laptops',
            price_current: 30_000_000,
            cluster_id: 'm-old',
            item_id: 'i-old',
            variant_source: 'title',
          },
        ],
        error: null,
        status: 200,
      };
    }
    if (call.target === 'merchants') {
      return { data: [{ id: 'mer-1', name: 'Shop 1' }], error: null, status: 200 };
    }
    return { data: [], error: null, status: 200 };
  });

  const store = createSupabaseSplitStore(client);
  await assert.rejects(
    () =>
      planSplit(
        store,
        () => SAMPLE_SEED.model_key,
        {
          from: fromMaster.model_key,
          moves: [{ listingId: 'l1', newKey: SAMPLE_SEED.model_key }],
          suggest: false,
          createTargets: true,
        },
        { seedOf: () => SAMPLE_SEED }
      ),
    { message: /^read master_products: PostgREST returned HTTP status 503$/ }
  );
});

test('own-property guards reject non-plain prototypes and support null-prototype rows', async () => {
  const inheritedOnly = Object.create({ data: [], error: null, status: 200 }) as unknown;
  const { client: badProtoClient } = makeClient(() => inheritedOnly);
  await assert.rejects(
    () => createSupabaseSplitStore(badProtoClient).findMasterByKey('apple:x:1gb'),
    { message: /^read master_products: PostgREST returned a malformed response envelope$/ }
  );

  const nullProtoRow = Object.assign(Object.create(null) as Record<string, unknown>, {
    id: 'l1',
    cluster_id: 'm-new',
  });
  const { client: okClient } = makeClient(() => ({
    data: [nullProtoRow],
    error: null,
    status: 200,
  }));
  assert.equal(
    await createSupabaseSplitStore(okClient).moveListings(['l1'], 'm-old', 'm-new', 'i-new'),
    1
  );
});

console.log('split-listings-envelope-wave134.test.ts passed');
