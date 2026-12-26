/**
 * DOS/Rate#5204 (Wave 135): `createSupabaseRekeyStore` in `rekey-previous-slugs.ts` must fail
 * closed across every PostgREST read, count, mutation, pagination loop, and RPC call on silent
 * outage statuses, malformed/non-plain envelopes, non-array `data`, invalid `count`, throwing
 * getters, and runaway pagination, while preserving partial-progress context, valid 200/201/206
 * responses, 204 void RPCs, and status-omitted unit mocks.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SNAPSHOT_DIR,
  MAX_REKEY_PAGES,
  createRateSupabaseClientFromEnv,
  createSupabaseRekeyStore,
  describeDbError,
  planRekey,
  type RekeyStore,
} from '../jobs/rekey-previous-slugs.js';
import type { RateSupabaseClient } from '../types.js';

type QueryCall = {
  readonly kind: 'table' | 'rpc';
  readonly target: string;
  readonly op: 'select' | 'update' | 'rpc';
  readonly head: boolean;
  readonly callIndex: number;
};

type Responder = (call: QueryCall) => unknown;

function makeClient(respond: Responder) {
  const calls: QueryCall[] = [];
  const client = {
    from(table: string) {
      let op: 'select' | 'update' = 'select';
      let head = false;
      const chain: Record<string, unknown> = {};
      chain.select = (_cols?: string, opts?: { head?: boolean }) => {
        if (opts?.head) head = true;
        return chain;
      };
      chain.update = () => {
        op = 'update';
        return chain;
      };
      for (const name of ['eq', 'neq', 'is', 'in', 'or', 'contains', 'order', 'range', 'limit']) {
        chain[name] = () => chain;
      }
      chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        const call: QueryCall = {
          kind: 'table',
          target: table,
          op,
          head,
          callIndex: calls.length,
        };
        calls.push(call);
        return Promise.resolve()
          .then(() => respond(call))
          .then(resolve, reject);
      };
      return chain;
    },
    rpc(name: string) {
      const call: QueryCall = {
        kind: 'rpc',
        target: name,
        op: 'rpc',
        head: false,
        callIndex: calls.length,
      };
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

function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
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
  return new Array<unknown>(1);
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
  416,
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
  ['inherited-only prototype envelope', () => Object.create({ data: [], count: 0, error: null })],
  ['empty object envelope', () => ({})],
  ['status-only envelope (200)', () => ({ status: 200 })],
  ['status-only envelope (204)', () => ({ status: 204 })],
  ['count-only envelope without data or error', () => ({ count: 0, status: 200 })],
  ['throwing error getter', () => throwingGetter('error', { data: [], count: 0, status: 200 })],
  ['throwing status getter', () => throwingGetter('status', { data: [], count: 0, error: null })],
  ['throwing data getter', () => throwingGetter('data', { count: 0, error: null, status: 200 })],
  ['revoked Proxy error', () => ({ data: [], count: 0, error: revokedProxy(), status: 200 })],
  [
    'plain db error object',
    () => ({ data: [], count: 0, error: { message: 'db down' }, status: 200 }),
  ],
  [
    'empty message db error with 400 status',
    () => ({ data: null, count: null, error: { message: '', code: '' }, status: 400 }),
  ],
  ['string error', () => ({ data: [], count: 0, error: '502 Bad Gateway', status: 200 })],
  ['empty string error', () => ({ data: [], count: 0, error: '', status: 200 })],
  ['number error', () => ({ data: [], count: 0, error: 502, status: 200 })],
  ['zero error', () => ({ data: [], count: 0, error: 0, status: 200 })],
  ['boolean true error', () => ({ data: [], count: 0, error: true, status: 200 })],
  ['boolean false error', () => ({ data: [], count: 0, error: false, status: 200 })],
  ['array error', () => ({ data: [], count: 0, error: [], status: 200 })],
  ['empty object error', () => ({ data: [], count: 0, error: {}, status: 200 })],
  ['Map error', () => ({ data: [], count: 0, error: new Map(), status: 200 })],
  [
    'Error instance error',
    () => ({ data: [], count: 0, error: new Error('fetch failed'), status: 200 }),
  ],
  [
    'throwing error object',
    () => ({ data: [], count: 0, error: throwingErrorObject(), status: 200 }),
  ],
  ...BAD_STATUSES.map(
    status =>
      [
        `status ${Object.is(status, -0) ? '-0' : JSON.stringify(status)} with null error`,
        () => ({ data: null, count: 0, error: null, status }),
      ] as const
  ),
];

const BAD_ARRAY_ENVELOPES: ReadonlyArray<readonly [string, () => unknown]> = [
  ...BAD_COMMON_ENVELOPES,
  ['status 204 with empty array', () => ({ data: [], error: null, status: 204 })],
  ['status 204 with null data', () => ({ data: null, error: null, status: 204 })],
  ...[0, 100, 204, 205, 302, 400, 404, 429, 500, 503].map(
    status =>
      [
        `status ${status} with valid array data`,
        () => ({
          data: [{ id: 'row-1', source_item_id: 'i-old', target_item_id: 'i-other' }],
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
  ['revoked Proxy data', () => ({ data: revokedProxy(), error: null, status: 200 })],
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
  ['array with revoked Proxy row', () => ({ data: [revokedProxy()], error: null, status: 200 })],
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
    () => ({ data: [throwingRowProp('slug')], error: null, status: 200 }),
  ],
];

const BAD_COUNT_ENVELOPES: ReadonlyArray<readonly [string, () => unknown]> = [
  ...BAD_COMMON_ENVELOPES,
  ['status 204 with zero count', () => ({ data: null, count: 0, error: null, status: 204 })],
  ['status 204 with positive count', () => ({ data: null, count: 3, error: null, status: 204 })],
  ['missing count key', () => ({ data: null, error: null, status: 200 })],
  ['count null', () => ({ data: null, count: null, error: null, status: 200 })],
  ['count undefined', () => ({ data: null, count: undefined, error: null, status: 200 })],
  ['count negative', () => ({ data: null, count: -1, error: null, status: 200 })],
  ['count -0', () => ({ data: null, count: -0, error: null, status: 200 })],
  ['count float', () => ({ data: null, count: 1.5, error: null, status: 200 })],
  ['count NaN', () => ({ data: null, count: Number.NaN, error: null, status: 200 })],
  [
    'count Infinity',
    () => ({ data: null, count: Number.POSITIVE_INFINITY, error: null, status: 200 }),
  ],
  [
    'count unsafe integer',
    () => ({ data: null, count: Number.MAX_SAFE_INTEGER + 1, error: null, status: 200 }),
  ],
  ['count string', () => ({ data: null, count: '5', error: null, status: 200 })],
  ['count boolean', () => ({ data: null, count: false, error: null, status: 200 })],
  ['count object', () => ({ data: null, count: {}, error: null, status: 200 })],
  ['count revoked Proxy', () => ({ data: null, count: revokedProxy(), error: null, status: 200 })],
  [
    'throwing count getter',
    () => throwingGetter('count', { data: null, error: null, status: 200 }),
  ],
];

const ARRAY_METHODS: ReadonlyArray<{
  readonly name: string;
  readonly prefix: RegExp;
  readonly invoke: (store: RekeyStore) => Promise<unknown>;
}> = [
  {
    name: 'findMasterByKey',
    prefix: /^read master_products by model_key: /,
    invoke: store => store.findMasterByKey('apple:iphone-16:256gb'),
  },
  {
    name: 'findMasterBySlug',
    prefix: /^read master_products by slug: /,
    invoke: store => store.findMasterBySlug('apple-iphone-16'),
  },
  {
    name: 'findItemById',
    prefix: /^read items by id: /,
    invoke: store => store.findItemById('i-1'),
  },
  {
    name: 'findItemByKey',
    prefix: /^read items by item_key: /,
    invoke: store => store.findItemByKey('apple:iphone-16'),
  },
  {
    name: 'findItemBySlug',
    prefix: /^read items by slug: /,
    invoke: store => store.findItemBySlug('apple-iphone-16'),
  },
  {
    name: 'findItemCategory',
    prefix: /^read items\.category_id: /,
    invoke: store => store.findItemCategory('i-1'),
  },
  {
    name: 'findItemsWithPreviousSlug',
    prefix: /^read items by previous_slugs: /,
    invoke: store => store.findItemsWithPreviousSlug('apple-iphone-16-old'),
  },
  {
    name: 'listListings',
    prefix: /^read products: /,
    invoke: store => store.listListings('m-1'),
  },
  {
    name: 'listAlerts',
    prefix: /^read price_alerts: /,
    invoke: store => store.listAlerts('m-1'),
  },
  {
    name: 'countAlertCollisions',
    prefix: /^read price_alerts: /,
    invoke: store => store.countAlertCollisions('m-1', 'm-2'),
  },
  {
    name: 'listItemRelations',
    prefix: /^read item_relations: /,
    invoke: store => store.listItemRelations('i-1'),
  },
  {
    name: 'listExpertCitations (with itemId)',
    prefix: /^read expert_citations: /,
    invoke: store => store.listExpertCitations('m-1', 'i-1'),
  },
  {
    name: 'listExpertCitations (without itemId)',
    prefix: /^read expert_citations: /,
    invoke: store => store.listExpertCitations('m-1', null),
  },
  {
    name: 'updateItem (read phase)',
    prefix: /^read items by id: /,
    invoke: store => store.updateItem('i-1', { slug: 's' }, 'apple:iphone-16'),
  },
  {
    name: 'updateMaster (read phase)',
    prefix: /^read master_products by id: /,
    invoke: store => store.updateMaster('m-1', { slug: 's' }, 'apple:iphone-16:256gb'),
  },
  {
    name: 'moveListings',
    prefix: /^move listings: /,
    invoke: store => store.moveListings('m-old', 'm-new', 'i-new'),
  },
  {
    name: 'moveAlerts',
    prefix: /^move alerts: /,
    invoke: store => store.moveAlerts('m-old', 'm-new'),
  },
  {
    name: 'moveItemRelations (read phase)',
    prefix: /^read item_relations: /,
    invoke: store => store.moveItemRelations('i-old', 'i-new', ['rel-1']),
  },
  {
    name: 'archiveItemRelations',
    prefix: /^archive item_relations: /,
    invoke: store => store.archiveItemRelations('i-old', ['rel-1']),
  },
  {
    name: 'moveExpertCitations',
    prefix: /^move expert_citations: /,
    invoke: store => store.moveExpertCitations('m-old', 'm-new', 'i-new', ['c-1']),
  },
];

const COUNT_METHODS: ReadonlyArray<{
  readonly name: string;
  readonly prefix: RegExp;
  readonly invoke: (store: RekeyStore) => Promise<unknown>;
}> = [
  {
    name: 'countListings',
    prefix: /^count products: /,
    invoke: store => store.countListings('m-1'),
  },
  {
    name: 'countManualListings',
    prefix: /^count products: /,
    invoke: store => store.countManualListings('m-1'),
  },
  {
    name: 'countItemListings',
    prefix: /^count products: /,
    invoke: store => store.countItemListings('i-1'),
  },
  {
    name: 'countAlerts',
    prefix: /^count price_alerts: /,
    invoke: store => store.countAlerts('m-1'),
  },
  {
    name: 'countMastersOfItem',
    prefix: /^count master_products of item: /,
    invoke: store => store.countMastersOfItem('i-1', 'm-1'),
  },
  {
    name: 'countReferences (place_details)',
    prefix: /^count place_details: /,
    invoke: store => store.countReferences('m-1', null),
  },
];

test('preserves peer-imported exports and exposes MAX_REKEY_PAGES', () => {
  assert.equal(MAX_REKEY_PAGES, 1_000);
  assert.equal(DEFAULT_SNAPSHOT_DIR, 'purge-backup');
  assert.equal(typeof describeDbError, 'function');
  assert.equal(typeof createRateSupabaseClientFromEnv, 'function');
});

test('all array-returning SELECT and returning UPDATE methods fail closed on bad envelopes, outages, and bad rows', async () => {
  for (const method of ARRAY_METHODS) {
    for (const [label, makeResponse] of BAD_ARRAY_ENVELOPES) {
      const { client } = makeClient(() => makeResponse());
      const store = createSupabaseRekeyStore(client);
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

test('updateItem, updateMaster, and moveItemRelations fail closed when the UPDATE phase hits an outage or non-array data', async () => {
  const twoPhaseMethods: ReadonlyArray<{
    readonly name: string;
    readonly prefix: RegExp;
    readonly readRow: Record<string, unknown>;
    readonly invoke: (store: RekeyStore) => Promise<unknown>;
  }> = [
    {
      name: 'updateItem (update phase)',
      prefix: /^update items i-1: /,
      readRow: {
        id: 'i-1',
        item_key: 'apple:iphone-16',
        slug: 'apple-iphone-16',
        status: 'published',
        metadata: null,
        updated_at: null,
      },
      invoke: store => store.updateItem('i-1', { slug: 'apple-iphone-16-new' }, 'apple:iphone-16'),
    },
    {
      name: 'updateMaster (update phase)',
      prefix: /^update master_products m-1: /,
      readRow: {
        id: 'm-1',
        model_key: 'apple:iphone-16:256gb',
        slug: 'apple-iphone-16',
        status: 'published',
        item_id: 'i-1',
        metadata: null,
        updated_at: '2026-01-01T00:00:00Z',
      },
      invoke: store => store.updateMaster('m-1', { status: 'archived' }, 'apple:iphone-16:256gb'),
    },
    {
      name: 'moveItemRelations (update phase)',
      prefix: /^move item_relations: /,
      readRow: {
        id: 'rel-1',
        source_item_id: 'i-old',
        target_item_id: 'i-other',
      },
      invoke: store => store.moveItemRelations('i-old', 'i-new', ['rel-1']),
    },
  ];

  for (const method of twoPhaseMethods) {
    for (const [label, makeResponse] of BAD_ARRAY_ENVELOPES) {
      const { client } = makeClient(call =>
        call.op === 'select' ? { data: [method.readRow], error: null, status: 200 } : makeResponse()
      );
      const store = createSupabaseRekeyStore(client);
      await assert.rejects(
        () => method.invoke(store),
        err => {
          assert.ok(err instanceof Error, `${method.name} / ${label}`);
          assert.match(err.message, method.prefix, `${method.name} / ${label}`);
          assert.ok(!err.message.includes('SECRET_'), `${method.name} / ${label}`);
          return true;
        },
        `${method.name}: ${label}`
      );
    }
  }
});

test('all exact-count HEAD queries fail closed on outages, bad envelopes, 204, and invalid counts', async () => {
  for (const method of COUNT_METHODS) {
    for (const [label, makeResponse] of BAD_COUNT_ENVELOPES) {
      const { client } = makeClient(() => makeResponse());
      const store = createSupabaseRekeyStore(client);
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

  // Every sub-table inside `countReferences` must individually fail closed when it breaks.
  const refTargets: ReadonlyArray<readonly [string, RegExp]> = [
    ['place_details', /^count place_details: /],
    ['product_points', /^count product_points: /],
    ['review_points', /^count review_points: /],
    ['reviews', /^count reviews: /],
    ['item_relations', /^count item_relations: /],
  ];
  for (const [badTable, expectedPrefix] of refTargets) {
    for (const [label, makeFailure] of [
      ['count null with 200', () => ({ data: null, count: null, error: null, status: 200 })],
      ['status 204', () => ({ data: null, count: 0, error: null, status: 204 })],
      ['status 503', () => ({ data: null, count: 0, error: null, status: 503 })],
      ['status 0', () => ({ data: null, count: 0, error: null, status: 0 })],
      [
        'throwing count getter',
        () => throwingGetter('count', { data: null, error: null, status: 200 }),
      ],
    ] as const) {
      const { client } = makeClient(call =>
        call.target === badTable
          ? makeFailure()
          : { data: null, count: 0, error: null, status: 200 }
      );
      await assert.rejects(
        () => createSupabaseRekeyStore(client).countReferences('m-1', 'i-1'),
        { message: expectedPrefix },
        `countReferences(${badTable}) / ${label}`
      );
    }
  }
});

test('all 5 pagination loops enforce MAX_REKEY_PAGES and fail closed on mid-pagination outages', async () => {
  const fullPageOf = (factory: (i: number) => Record<string, unknown>) =>
    Array.from({ length: 1_000 }, (_, i) => factory(i));

  const paginatedMethods: ReadonlyArray<{
    readonly name: string;
    readonly prefix: RegExp;
    readonly makeFullPage: () => Record<string, unknown>[];
    readonly makeShortPage: () => Record<string, unknown>[];
    readonly invoke: (store: RekeyStore) => Promise<unknown>;
  }> = [
    {
      name: 'alertFingerprints (via countAlertCollisions)',
      prefix: /^read price_alerts: /,
      makeFullPage: () => fullPageOf(i => ({ client_fingerprint: `fp-${i}` })),
      makeShortPage: () => [{ client_fingerprint: 'fp-last' }],
      invoke: store => store.countAlertCollisions('m-from', 'm-to'),
    },
    {
      name: 'listListings',
      prefix: /^read products: /,
      makeFullPage: () => fullPageOf(i => ({ id: `l-${i}`, cluster_id: 'm-1', item_id: 'i-1' })),
      makeShortPage: () => [{ id: 'l-last', cluster_id: 'm-1', item_id: 'i-1' }],
      invoke: store => store.listListings('m-1'),
    },
    {
      name: 'listAlerts',
      prefix: /^read price_alerts: /,
      makeFullPage: () => fullPageOf(i => ({ id: `a-${i}`, master_product_id: 'm-1' })),
      makeShortPage: () => [{ id: 'a-last', master_product_id: 'm-1' }],
      invoke: store => store.listAlerts('m-1'),
    },
    {
      name: 'listItemRelations',
      prefix: /^read item_relations: /,
      makeFullPage: () =>
        fullPageOf(i => ({
          id: `r-${i}`,
          source_item_id: 'i-1',
          target_item_id: `i-${i + 2}`,
          relation_type: 'operator',
          role_label: null,
          phase_or_scope: null,
          status: 'published',
        })),
      makeShortPage: () => [
        {
          id: 'r-last',
          source_item_id: 'i-1',
          target_item_id: 'i-z',
          relation_type: 'operator',
          role_label: null,
          phase_or_scope: null,
          status: 'published',
        },
      ],
      invoke: store => store.listItemRelations('i-1'),
    },
    {
      name: 'listExpertCitations',
      prefix: /^read expert_citations: /,
      makeFullPage: () =>
        fullPageOf(i => ({
          id: `c-${i}`,
          master_product_id: 'm-1',
          item_id: 'i-1',
          source_id: `src-${i}`,
          status: 'published',
        })),
      makeShortPage: () => [
        {
          id: 'c-last',
          master_product_id: 'm-1',
          item_id: 'i-1',
          source_id: 'src-last',
          status: 'published',
        },
      ],
      invoke: store => store.listExpertCitations('m-1', 'i-1'),
    },
  ];

  // 1. Mid-pagination outage on page 2 fails closed instead of silently truncating.
  for (const method of paginatedMethods) {
    const fullPage = method.makeFullPage();
    let seen = 0;
    const { client } = makeClient(() => {
      seen += 1;
      if (seen === 1) return { data: fullPage, error: null, status: 206 };
      return { data: null, error: null, status: 503 };
    });
    await assert.rejects(
      () => method.invoke(createSupabaseRekeyStore(client)),
      err => {
        assert.ok(err instanceof Error, method.name);
        assert.match(err.message, method.prefix, method.name);
        assert.match(err.message, /HTTP status 503/, method.name);
        return true;
      },
      `${method.name}: mid-pagination 503`
    );
  }

  // 2. Runaway pagination throws once MAX_REKEY_PAGES full pages are read.
  for (const method of paginatedMethods) {
    const fullPage = method.makeFullPage();
    const { client, calls } = makeClient(() => ({ data: fullPage, error: null, status: 206 }));
    await assert.rejects(
      () => method.invoke(createSupabaseRekeyStore(client)),
      err => {
        assert.ok(err instanceof Error, method.name);
        assert.match(err.message, method.prefix, method.name);
        assert.match(
          err.message,
          new RegExp(`pagination exceeded ${MAX_REKEY_PAGES} pages`),
          method.name
        );
        return true;
      },
      `${method.name}: overflow`
    );
    if (method.name.startsWith('alertFingerprints')) {
      assert.ok(
        calls.length >= MAX_REKEY_PAGES && calls.length <= MAX_REKEY_PAGES * 2,
        `${method.name}: unexpected call count ${calls.length}`
      );
    } else {
      assert.equal(calls.length, MAX_REKEY_PAGES, `${method.name}: exact MAX_REKEY_PAGES calls`);
    }
  }

  // 3. Normal two-page pagination collects rows across pages and stops on short page.
  for (const method of paginatedMethods) {
    const fullPage = method.makeFullPage();
    const shortPage = method.makeShortPage();
    if (method.name.startsWith('alertFingerprints')) {
      let fromPages = 0;
      let toPages = 0;
      const { client } = makeClient(call => {
        if (call.callIndex % 2 === 0) {
          fromPages += 1;
          return { data: fromPages === 1 ? fullPage : shortPage, error: null, status: 200 };
        }
        toPages += 1;
        return { data: toPages === 1 ? shortPage : [], error: null, status: 200 };
      });
      const collisions = await createSupabaseRekeyStore(client).countAlertCollisions(
        'm-from',
        'm-to'
      );
      assert.equal(collisions, 1);
    } else {
      let page = 0;
      const { client } = makeClient(() => {
        page += 1;
        return {
          data: page === 1 ? fullPage : shortPage,
          error: null,
          status: page === 1 ? 206 : 200,
        };
      });
      const rows = (await method.invoke(createSupabaseRekeyStore(client))) as unknown[];
      assert.equal(rows.length, 1_001, `${method.name}: expected 1001 rows`);
    }
  }
});

test('moveExpertCitations preserves partial-progress error context on later-batch outages and bad envelopes', async () => {
  const ids = Array.from({ length: 150 }, (_, i) => `c-${i}`);
  const batchTwoFailures: ReadonlyArray<readonly [string, () => unknown, RegExp]> = [
    [
      'explicit PostgREST error',
      () => ({ data: null, error: { message: 'boom', code: '23505' }, status: 409 }),
      /boom; HTTP 409; code 23505/,
    ],
    [
      'status 503 with null data',
      () => ({ data: null, error: null, status: 503 }),
      /HTTP status 503/,
    ],
    ['status 0 with empty array', () => ({ data: [], error: null, status: 0 }), /HTTP status 0/],
    ['status 204', () => ({ data: null, error: null, status: 204 }), /HTTP status 204/],
    ['status 205', () => ({ data: null, error: null, status: 205 }), /HTTP status 205/],
    ['status 302', () => ({ data: [], error: null, status: 302 }), /HTTP status 302/],
    ['status 429', () => ({ data: null, error: null, status: 429 }), /HTTP status 429/],
    ['non-array data null with 200', () => ({ data: null, error: null, status: 200 }), /non-array/],
    ['null envelope', () => null, /malformed response envelope/],
    [
      'throwing data getter',
      () => throwingGetter('data', { error: null, status: 200 }),
      /data getter threw/,
    ],
    ['malformed row', () => ({ data: [null], error: null, status: 200 }), /malformed row/],
  ];

  for (const [label, failResp, detailRe] of batchTwoFailures) {
    const { client, calls } = makeClient(call => {
      if (call.callIndex === 0) {
        return {
          data: ids.slice(0, 100).map(id => ({ id })),
          error: null,
          status: 200,
        };
      }
      return failResp();
    });
    const store = createSupabaseRekeyStore(client);
    await assert.rejects(
      () => store.moveExpertCitations('m-old', 'm-new', 'i-new', ids),
      err => {
        assert.ok(err instanceof Error, label);
        assert.match(err.message, /^move expert_citations: /, label);
        assert.match(err.message, detailRe, label);
        assert.match(
          err.message,
          /\(100 citation\(s\) in earlier batches were already moved; the snapshot lists all planned rows\)$/,
          `${label}: must preserve partial-progress message`
        );
        return true;
      },
      label
    );
    assert.equal(calls.length, 2, label);
  }
});

test('refreshStats fails closed on both RPCs for outages, bad envelopes, and 204-with-data', async () => {
  const badRpcEnvelopes: ReadonlyArray<readonly [string, () => unknown]> = [
    ...BAD_COMMON_ENVELOPES,
    ['status 204 with array data', () => ({ data: [], error: null, status: 204 })],
    ['status 204 with object data', () => ({ data: {}, error: null, status: 204 })],
    ['status 204 with string data', () => ({ data: 'ok', error: null, status: 204 })],
    ['status 204 with zero data', () => ({ data: 0, error: null, status: 204 })],
  ];

  for (const [label, makeResponse] of badRpcEnvelopes) {
    const { client, calls } = makeClient(() => makeResponse());
    await assert.rejects(
      () => createSupabaseRekeyStore(client).refreshStats('m-1', 'i-1'),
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

  for (const [label, makeResponse] of badRpcEnvelopes) {
    const { client, calls } = makeClient(call =>
      call.target === 'refresh_master_market_stats'
        ? { data: null, error: null, status: 204 }
        : makeResponse()
    );
    await assert.rejects(
      () => createSupabaseRekeyStore(client).refreshStats('m-1', 'i-1'),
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

test('refreshStats accepts 200, 204 void, and status-omitted happy-path mocks', async () => {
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
    await createSupabaseRekeyStore(client).refreshStats('m-1', 'i-1');
    assert.deepEqual(
      calls.map(c => c.target),
      ['refresh_master_market_stats', 'refresh_item_stats']
    );
  }
});

test('happy-path reads, counts, and mutations accept 200, 201, 206, status-omitted, and null-prototype envelopes', async () => {
  const nullProtoEnv = (extra: Record<string, unknown>): Record<string, unknown> =>
    Object.assign(Object.create(null) as Record<string, unknown>, extra);

  const masterRow = nullProtoEnv({
    id: 'm-1',
    model_key: 'apple:iphone-16:256gb',
    slug: 'apple-iphone-16',
    status: 'published',
    item_id: 'i-1',
    metadata: null,
    updated_at: null,
  });
  const itemRow = nullProtoEnv({
    id: 'i-1',
    item_key: 'apple:iphone-16',
    slug: 'apple-iphone-16',
    status: 'published',
    category_id: 'cat-1',
    metadata: null,
    updated_at: null,
  });

  for (const wrapArray of [
    (data: unknown) => ({ data, error: null, status: 200 }),
    (data: unknown) => ({ data, error: null, status: 201 }),
    (data: unknown) => ({ data, error: null, status: 206 }),
    (data: unknown) => ({ data, error: null }),
    (data: unknown) => nullProtoEnv({ data, error: null, status: 200 }),
  ]) {
    const { client } = makeClient(call => {
      if (call.head) {
        return wrapArray(null);
      }
      if (call.target === 'master_products') return wrapArray([masterRow]);
      if (call.target === 'items') return wrapArray([itemRow]);
      if (call.target === 'products') {
        return wrapArray([nullProtoEnv({ id: 'l-1', cluster_id: 'm-1', item_id: 'i-1' })]);
      }
      if (call.target === 'price_alerts') {
        return wrapArray([
          nullProtoEnv({ id: 'a-1', master_product_id: 'm-1', client_fingerprint: 'fp-1' }),
        ]);
      }
      if (call.target === 'item_relations') {
        return wrapArray([
          nullProtoEnv({
            id: 'r-1',
            source_item_id: 'i-old',
            target_item_id: 'i-other',
            relation_type: 'operator',
            role_label: null,
            phase_or_scope: null,
            status: 'published',
          }),
        ]);
      }
      if (call.target === 'expert_citations') {
        return wrapArray([
          nullProtoEnv({
            id: 'c-1',
            master_product_id: 'm-1',
            item_id: 'i-1',
            source_id: 's-1',
            status: 'published',
          }),
        ]);
      }
      return wrapArray([]);
    });

    const store = createSupabaseRekeyStore(client);
    assert.equal((await store.findMasterByKey('apple:iphone-16:256gb'))?.id, 'm-1');
    assert.equal((await store.findMasterBySlug('apple-iphone-16'))?.id, 'm-1');
    assert.equal((await store.findItemById('i-1'))?.id, 'i-1');
    assert.equal((await store.findItemByKey('apple:iphone-16'))?.id, 'i-1');
    assert.equal((await store.findItemBySlug('apple-iphone-16'))?.id, 'i-1');
    assert.equal(await store.findItemCategory('i-1'), 'cat-1');
    assert.equal((await store.findItemsWithPreviousSlug('old-slug')).length, 1);
    assert.equal((await store.listListings('m-1')).length, 1);
    assert.equal((await store.listAlerts('m-1')).length, 1);
    assert.equal(await store.countAlertCollisions('m-1', 'm-2'), 1);
    assert.equal((await store.listItemRelations('i-old')).length, 1);
    assert.equal((await store.listExpertCitations('m-1', 'i-1')).length, 1);
    assert.equal(await store.updateItem('i-1', { slug: 's2' }, 'apple:iphone-16'), 1);
    assert.equal(await store.updateMaster('m-1', { slug: 's2' }, 'apple:iphone-16:256gb'), 1);
    assert.equal(await store.moveListings('m-old', 'm-new', 'i-new'), 1);
    assert.equal(await store.moveAlerts('m-old', 'm-new'), 1);
    assert.equal(await store.moveItemRelations('i-old', 'i-new', ['r-1']), 1);
    assert.equal(await store.archiveItemRelations('i-old', ['r-1']), 1);
    assert.equal(await store.moveExpertCitations('m-old', 'm-new', 'i-new', ['c-1']), 1);
  }

  for (const wrapCount of [
    (count: number) => ({ data: null, count, error: null, status: 200 }),
    (count: number) => ({ data: null, count, error: null, status: 206 }),
    (count: number) => ({ count, error: null, status: 200 }),
    (count: number) => ({ data: null, count, error: null }),
    (count: number) => nullProtoEnv({ data: null, count, error: null, status: 200 }),
  ]) {
    const { client } = makeClient(() => wrapCount(3));
    const store = createSupabaseRekeyStore(client);
    assert.equal(await store.countListings('m-1'), 3);
    assert.equal(await store.countManualListings('m-1'), 3);
    assert.equal(await store.countItemListings('i-1'), 3);
    assert.equal(await store.countAlerts('m-1'), 3);
    assert.equal(await store.countMastersOfItem('i-1', 'm-1'), 3);
    assert.deepEqual(await store.countReferences('m-1', 'i-1'), {
      placeDetails: 3,
      itemReviews: 3,
      itemRelations: 3,
      productPoints: 3,
      reviewPoints: 3,
    });
  }
});

test('planRekey aborts instead of misplanning a rename when a target lookup hits a silent 503 outage', async () => {
  let masterLookups = 0;
  const { client } = makeClient(call => {
    if (call.target === 'master_products') {
      masterLookups += 1;
      if (masterLookups === 1) {
        return {
          data: [
            {
              id: 'm-old',
              model_key: 'lg:as60ghwg0abae:unknown',
              slug: 'lg-as60ghwg0abae',
              status: 'published',
              item_id: 'i-old',
              metadata: null,
            },
          ],
          error: null,
          status: 200,
        };
      }
      // Target lookup suffers a silent 503 with error: null and data: null.
      return { data: null, error: null, status: 503 };
    }
    return { data: [], count: 0, error: null, status: 200 };
  });

  const store = createSupabaseRekeyStore(client);
  await assert.rejects(
    () =>
      planRekey(store, [{ oldKey: 'lg:as60ghwg0abae:unknown', newKey: 'lg:as60ghwg0:unknown' }]),
    { message: /^read master_products by model_key: PostgREST returned HTTP status 503$/ }
  );
});

test('planRekey aborts instead of assuming zero references when countReferences returns count: null', async () => {
  const { client } = makeClient(call => {
    if (call.target === 'master_products' && !call.head) {
      if (call.callIndex === 0) {
        return {
          data: [
            {
              id: 'm-old',
              model_key: 'lg:as60ghwg0abae:unknown',
              slug: 'lg-as60ghwg0abae',
              status: 'published',
              item_id: 'i-old',
              metadata: null,
            },
          ],
          error: null,
          status: 200,
        };
      }
      return {
        data: [
          {
            id: 'm-new',
            model_key: 'lg:as60ghwg0:unknown',
            slug: 'lg-as60ghwg0',
            status: 'published',
            item_id: 'i-new',
            metadata: null,
          },
        ],
        error: null,
        status: 200,
      };
    }
    if (call.target === 'items' && !call.head) {
      return {
        data: [
          {
            id: 'i-old',
            item_key: 'lg:as60ghwg0abae',
            slug: 'lg-as60ghwg0abae',
            status: 'published',
            metadata: null,
          },
        ],
        error: null,
        status: 200,
      };
    }
    if (call.target === 'place_details' && call.head) {
      return { data: null, count: null, error: null, status: 200 };
    }
    if (call.head) {
      return { data: null, count: 0, error: null, status: 200 };
    }
    return { data: [], error: null, status: 200 };
  });

  const store = createSupabaseRekeyStore(client);
  await assert.rejects(
    () =>
      planRekey(store, [{ oldKey: 'lg:as60ghwg0abae:unknown', newKey: 'lg:as60ghwg0:unknown' }]),
    { message: /^count place_details: PostgREST returned an invalid count$/ }
  );
});

console.log('rekey-previous-slugs-envelope-wave135.test.ts passed');
