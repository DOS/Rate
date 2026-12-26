import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import type { MasterProduct } from '@/lib/rate-api';
import type { DealRadarSupabaseClient } from '../deals';

type RateApiModule = typeof import('@/lib/rate-api');
type DealsModule = typeof import('../deals');

let rateApi!: RateApiModule;
let deals!: DealsModule;

before(async () => {
  rateApi = await import('@/lib/rate-api');
  deals = await import('../deals');
});

const MASTER_ID = '11111111-1111-4111-8111-111111115270';
const CATEGORY_ID = '22222222-2222-4222-8222-222222225270';
const MERCHANT_ID = '33333333-3333-4333-8333-333333335270';

function makeDealMaster(): MasterProduct {
  return {
    id: MASTER_ID,
    slug: 'wave140-phone-128gb',
    name: 'Wave140 Phone 128GB',
    brand: 'Acme',
    category_id: CATEGORY_ID,
    status: 'published',
    min_price: 10_000_000,
    max_price: 13_000_000,
    merchant_count: 2,
    entity_type: 'product',
    metadata: { category_slug: 'smartphones' },
  } as unknown as MasterProduct;
}

function makeOfferRow(index: number) {
  return {
    cluster_id: MASTER_ID,
    id: `offer-5270-${index}`,
    platform: index % 2 === 0 ? 'shopee' : 'lazada',
    price_current: 10_000_000 + index * 1_000,
    price_original: null,
    url: `https://shop.example.test/5270/${index}`,
    merchant_id: MERCHANT_ID,
    merchant_name: 'Shop 5270',
    merchant_is_official: true,
    threat_source: 'dosafe',
    dosafe_risk_score: 5,
  };
}

interface QueryMeta {
  table: string;
  selectCols: string;
  rangeFrom?: number;
}

function makeUniversalClient(
  onTable: (meta: QueryMeta) => unknown,
  onRpc?: (fn: string, params?: Record<string, unknown>) => unknown
): DealRadarSupabaseClient {
  const buildChain = (table: string) => {
    const meta: QueryMeta = {
      table,
      selectCols: '',
    };
    const chain: Record<string, unknown> = {
      select(cols: string) {
        meta.selectCols = cols;
        return chain;
      },
      eq() {
        return chain;
      },
      gte() {
        return chain;
      },
      in() {
        return chain;
      },
      order() {
        return chain;
      },
      limit() {
        return chain;
      },
      range(from: number) {
        meta.rangeFrom = from;
        return chain;
      },
      then(
        onFulfilled: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) {
        return Promise.resolve()
          .then(() => onFulfilled(onTable(meta)))
          .catch(onRejected);
      },
    };
    return chain;
  };

  return {
    from(table: string) {
      return buildChain(table);
    },
    rpc(fn: string, params?: unknown) {
      return Promise.resolve(
        onRpc
          ? onRpc(fn, params as Record<string, unknown> | undefined)
          : { data: [], error: null, status: 200 }
      );
    },
  };
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeThrowingLengthArray(): unknown[] {
  return new Proxy([] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        throw new Error('length getter exploded');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function makeBadLengthArray(badLength: unknown): unknown[] {
  return new Proxy([] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        return badLength;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function makeThrowingOwnKeysArray(): unknown[] {
  return new Proxy([{ id: '1' }] as unknown[], {
    ownKeys() {
      throw new Error('ownKeys trap exploded');
    },
  });
}

function makeThrowingDescriptorArray(): unknown[] {
  return new Proxy([{ id: '1' }] as unknown[], {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === '0') {
        throw new Error('getOwnPropertyDescriptor exploded');
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

function makeThrowingIndexArray(): unknown[] {
  const arr: unknown[] = [makeDealMaster()];
  Object.defineProperty(arr, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('index 0 getter exploded');
    },
  });
  return arr;
}

function makeLyingZeroLengthArray(): unknown[] {
  return new Proxy([makeDealMaster()] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') return 0;
      return Reflect.get(target, prop, receiver);
    },
  });
}

function makeThrowingProp(
  key: 'status' | 'code' | 'message' | 'name',
  base: Record<string, unknown>
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter on ${key}`);
    },
  });
  return obj;
}

const NON_ACTIONABLE_STATUSES: ReadonlyArray<number | string> = [
  100,
  102,
  '100',
  '103',
  204,
  '204',
  205,
  '205',
  301,
  302,
  304,
  '304',
  307,
  '308',
  429,
  '429',
  500,
  502,
  '503',
];

const MALFORMED_STATUS_STRINGS: ReadonlyArray<string> = [
  '\n200',
  '200\r',
  '\t200',
  '\v200',
  '\f200',
  '200\u0000',
  '\u0000200',
  '200\u001f',
  '200\u007f',
  '\u0085200',
  '\uD800200',
  '200\uDC00',
  ' 200\uD800 ',
  '\uDC00\uD800',
  '\u00A0200',
  '\uFEFF200',
  '\u2028200',
  '+200',
  '-200',
  '200.0',
  '0200',
  '200e0',
  '0xC8',
  '0',
  '-0',
  '99',
  '600',
  '',
];

describe('Wave 140: server/rate/deals fail-closed status and envelope guards (DOS/Rate#5270)', () => {
  it('fails closed on error-less 1xx, 204, 205, 3xx, 429, and 5xx statuses across RPC and table paths', async () => {
    for (const status of NON_ACTIONABLE_STATUSES) {
      const envelope = { data: [], error: null, status };

      // 1. search_master_products RPC
      const rpcClient = makeUniversalClient(
        () => ({ data: [], error: null, status: 200 }),
        () => envelope
      );
      await assert.rejects(
        () =>
          deals.getCrossPlatformDealRadar(
            { limit: 10 },
            {
              client: rpcClient,
              getCategorySlugById: async () =>
                new Map([[CATEGORY_ID, 'smartphones']]),
            }
          ),
        (err: unknown) =>
          err instanceof rateApi.RateDataUnavailableError &&
          err.message.includes(`HTTP ${String(status)}`),
        `search_master_products RPC must reject error-less status ${String(status)}`
      );

      // 2. v_products_with_merchant_trust table read
      const offersClient = makeUniversalClient(
        (meta) => {
          if (meta.table === 'v_products_with_merchant_trust') return envelope;
          return { data: [], error: null, status: 200 };
        },
        (fn) =>
          fn === 'search_master_products'
            ? { data: [makeDealMaster()], error: null, status: 200 }
            : { data: [], error: null, status: 200 }
      );
      await assert.rejects(
        () =>
          deals.getCrossPlatformDealRadar(
            { limit: 10 },
            {
              client: offersClient,
              getCategorySlugById: async () =>
                new Map([[CATEGORY_ID, 'smartphones']]),
            }
          ),
        rateApi.RateDataUnavailableError,
        `offers query must reject error-less status ${String(status)}`
      );

      // 3. get_merchant_bait_report_summary RPC
      const baitClient = makeUniversalClient(
        (meta) => {
          if (meta.table === 'v_products_with_merchant_trust') {
            return { data: [makeOfferRow(0)], error: null, status: 200 };
          }
          return { data: [], error: null, status: 200 };
        },
        (fn) => {
          if (fn === 'search_master_products') {
            return { data: [makeDealMaster()], error: null, status: 200 };
          }
          return envelope;
        }
      );
      await assert.rejects(
        () =>
          deals.getCrossPlatformDealRadar(
            { limit: 10 },
            {
              client: baitClient,
              getCategorySlugById: async () =>
                new Map([[CATEGORY_ID, 'smartphones']]),
            }
          ),
        rateApi.RateDataUnavailableError,
        `bait summary RPC must reject error-less status ${String(status)}`
      );
    }
  });

  it('prevents 1xx, 204, 205, 3xx, 429, 5xx, 0, and -0 paired with missing-RPC or PGRST103 codes from falling back or ending pagination', async () => {
    const spoofedEnvelopes: Array<[string, unknown]> = [];
    for (const status of NON_ACTIONABLE_STATUSES) {
      spoofedEnvelopes.push(
        [
          `top-level ${String(status)} + PGRST202`,
          {
            data: null,
            error: { code: 'PGRST202', message: 'spoofed missing rpc' },
            status,
          },
        ],
        [
          `error.status ${String(status)} + PGRST202 (omitted top-level)`,
          {
            data: null,
            error: {
              code: 'PGRST202',
              status,
              message: 'spoofed missing rpc via error.status',
            },
          },
        ],
        [
          `error.status ${String(status)} + PGRST202 (top-level 404)`,
          {
            data: null,
            error: {
              code: 'PGRST202',
              status,
              message: 'spoofed missing rpc via error.status',
            },
            status: 404,
          },
        ]
      );
    }
    spoofedEnvelopes.push(
      [
        'top-level -0 + PGRST202',
        {
          data: null,
          error: { code: 'PGRST202', message: 'negative zero status' },
          status: -0,
        },
      ],
      [
        'error.status -0 + PGRST202',
        {
          data: null,
          error: {
            code: 'PGRST202',
            status: -0,
            message: 'negative zero error.status',
          },
          status: 404,
        },
      ],
      [
        'top-level 0 + PGRST202',
        {
          data: null,
          error: { code: 'PGRST202', message: 'zero transport failure' },
          status: 0,
        },
      ],
      [
        'non-plain delegated error with PGRST202',
        {
          data: null,
          error: Object.create({ code: 'PGRST202', message: 'delegated' }),
          status: 404,
        },
      ],
      [
        'own __proto__ error with PGRST202',
        {
          data: null,
          error: JSON.parse(
            '{"__proto__":{},"code":"PGRST202","message":"proto"}'
          ),
          status: 404,
        },
      ]
    );

    for (const [label, masked] of spoofedEnvelopes) {
      let fromMasterCalled = false;
      const client = makeUniversalClient(
        (meta) => {
          if (meta.table === 'master_products') fromMasterCalled = true;
          return { data: [], error: null, status: 200 };
        },
        () => masked
      );
      await assert.rejects(
        () =>
          deals.getCrossPlatformDealRadar(
            { limit: 10 },
            {
              client,
              getCategorySlugById: async () =>
                new Map([[CATEGORY_ID, 'smartphones']]),
            }
          ),
        rateApi.RateDataUnavailableError,
        `search_master_products must not fall back on ${label}`
      );
      assert.equal(
        fromMasterCalled,
        false,
        `must not query master_products fallback on ${label}`
      );
    }

    // Spoofed PGRST103 on page 2 of v_products_with_merchant_trust must throw
    const page1Offers = Array.from({ length: 1000 }, (_, i) => makeOfferRow(i));
    for (const status of [
      0,
      -0,
      100,
      '102',
      204,
      205,
      '205',
      302,
      '307',
      429,
      '429',
      503,
      '\n416',
      '416\uD800',
    ] as const) {
      for (const page2Envelope of [
        {
          data: null,
          error: { code: 'PGRST103', message: 'spoofed range end' },
          status,
        },
        {
          data: null,
          error: { code: 'PGRST103', status, message: 'spoofed range end' },
          status: 416,
        },
      ]) {
        const pagedClient = makeUniversalClient(
          (meta) => {
            if (meta.table === 'v_products_with_merchant_trust') {
              if ((meta.rangeFrom ?? 0) === 0) {
                return { data: page1Offers, error: null, status: 200 };
              }
              return page2Envelope;
            }
            return { data: [], error: null, status: 200 };
          },
          (fn) =>
            fn === 'search_master_products'
              ? { data: [makeDealMaster()], error: null, status: 200 }
              : { data: [], error: null, status: 200 }
        );
        await assert.rejects(
          () =>
            deals.getCrossPlatformDealRadar(
              { limit: 10 },
              {
                client: pagedClient,
                getCategorySlugById: async () =>
                  new Map([[CATEGORY_ID, 'smartphones']]),
              }
            ),
          rateApi.RateDataUnavailableError,
          `paged offers must fail closed on page 2 PGRST103 with status ${String(status)}`
        );
      }
    }

    // Genuine 416 PGRST103 on page 2 still ends pagination cleanly
    const genuine416Client = makeUniversalClient(
      (meta) => {
        if (meta.table === 'v_products_with_merchant_trust') {
          if ((meta.rangeFrom ?? 0) === 0) {
            return { data: page1Offers, error: null, status: 206 };
          }
          return {
            data: null,
            error: {
              code: 'PGRST103',
              message: 'Requested range not satisfiable',
            },
            status: 416,
          };
        }
        return { data: [], error: null, status: 200 };
      },
      (fn) =>
        fn === 'search_master_products'
          ? { data: [makeDealMaster()], error: null, status: 200 }
          : { data: [], error: null, status: 200 }
    );
    const okRes = await deals.getCrossPlatformDealRadarWithStatus(
      { limit: 10 },
      {
        client: genuine416Client,
        getCategorySlugById: async () =>
          new Map([[CATEGORY_ID, 'smartphones']]),
      }
    );
    assert.equal(okRes.degraded, false);
    assert.equal(okRes.radar.totalOffersAnalyzed, 1000);
  });

  it('rejects -0 as invalid HTTP status rather than matching === 0', async () => {
    const negZeroClient = makeUniversalClient(
      () => ({ data: [], error: null, status: -0 }),
      () => ({ data: [], error: null, status: -0 })
    );
    await assert.rejects(
      () =>
        deals.getCrossPlatformDealRadar(
          { limit: 10 },
          {
            client: negZeroClient,
            getCategorySlugById: async () =>
              new Map([[CATEGORY_ID, 'smartphones']]),
          }
        ),
      (err: unknown) =>
        err instanceof rateApi.RateDataUnavailableError &&
        err.message.includes('Invalid database HTTP status') &&
        !err.message.includes('HTTP 0')
    );

    // Positive 0 continues to report HTTP 0 transport failure
    const posZeroClient = makeUniversalClient(
      () => ({ data: [], error: null, status: 0 }),
      () => ({ data: [], error: null, status: 0 })
    );
    await assert.rejects(
      () =>
        deals.getCrossPlatformDealRadar(
          { limit: 10 },
          {
            client: posZeroClient,
            getCategorySlugById: async () =>
              new Map([[CATEGORY_ID, 'smartphones']]),
          }
        ),
      (err: unknown) =>
        err instanceof rateApi.RateDataUnavailableError &&
        err.message.includes('HTTP 0')
    );
  });

  it('rejects control characters, lone UTF-16 surrogates, and malformed numeric strings in status parsing', async () => {
    for (const badStatus of MALFORMED_STATUS_STRINGS) {
      const topClient = makeUniversalClient(
        () => ({ data: [], error: null, status: badStatus }),
        () => ({ data: [], error: null, status: badStatus })
      );
      await assert.rejects(
        () =>
          deals.getCrossPlatformDealRadar(
            { limit: 10 },
            {
              client: topClient,
              getCategorySlugById: async () =>
                new Map([[CATEGORY_ID, 'smartphones']]),
            }
          ),
        (err: unknown) =>
          err instanceof rateApi.RateDataUnavailableError &&
          err.message.includes('Invalid database HTTP status'),
        `must reject malformed top-level status ${JSON.stringify(badStatus)}`
      );

      // Also rejected when placed on error.status with spoofed PGRST202
      let fallbackCalled = false;
      const errStatusClient = makeUniversalClient(
        (meta) => {
          if (meta.table === 'master_products') fallbackCalled = true;
          return { data: [], error: null, status: 200 };
        },
        () => ({
          data: null,
          error: {
            code: 'PGRST202',
            status: badStatus,
            message: 'spoofed missing rpc',
          },
          status: 404,
        })
      );
      await assert.rejects(
        () =>
          deals.getCrossPlatformDealRadar(
            { limit: 10 },
            {
              client: errStatusClient,
              getCategorySlugById: async () =>
                new Map([[CATEGORY_ID, 'smartphones']]),
            }
          ),
        rateApi.RateDataUnavailableError,
        `must fail closed on malformed error.status ${JSON.stringify(badStatus)}`
      );
      assert.equal(fallbackCalled, false);
    }

    // Valid ASCII-space padded and plain 200 / 206 status strings remain accepted
    for (const okStatus of [200, 206, '200', ' 200 ', '206'] as const) {
      const okClient = makeUniversalClient(
        () => ({ data: [], error: null, status: okStatus }),
        () => ({ data: [], error: null, status: okStatus })
      );
      const res = await deals.getCrossPlatformDealRadarWithStatus(
        { limit: 10 },
        {
          client: okClient,
          getCategorySlugById: async () =>
            new Map([[CATEGORY_ID, 'smartphones']]),
        }
      );
      assert.equal(res.degraded, false);
      assert.equal(res.radar.totalClustersAnalyzed, 0);
    }
  });

  it('fails closed on non-plain envelopes, unreadable rawData length/ownKeys, sparse all-hole arrays, and non-plain-only row arrays', async () => {
    class CustomArray extends Array<unknown> {}
    class CustomRow {
      id = MASTER_ID;
    }

    const customArray = new CustomArray();
    customArray.push(makeDealMaster());

    const ownProtoArray: unknown[] = [makeDealMaster()];
    Object.defineProperty(ownProtoArray, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const nonEnumerableArray: unknown[] = [];
    Object.defineProperty(nonEnumerableArray, 0, {
      value: makeDealMaster(),
      enumerable: false,
      configurable: true,
    });
    nonEnumerableArray.length = 1;

    const sparseTrailingNull: unknown[] = [];
    sparseTrailingNull[1] = null;

    const badEnvelopes: ReadonlyArray<[string, unknown]> = [
      [
        'envelope with own __proto__',
        JSON.parse('{"__proto__":{},"data":[],"error":null,"status":200}'),
      ],
      [
        'envelope Proxy with throwing ownKeys',
        new Proxy(
          { data: [], error: null, status: 200 },
          {
            ownKeys() {
              throw new Error('envelope ownKeys exploded');
            },
          }
        ),
      ],
      [
        'rawData as CustomArray subclass',
        { data: customArray, error: null, status: 200 },
      ],
      [
        'rawData with own __proto__',
        { data: ownProtoArray, error: null, status: 200 },
      ],
      [
        'rawData throwing .length proxy',
        { data: makeThrowingLengthArray(), error: null, status: 200 },
      ],
      [
        'rawData NaN .length proxy',
        { data: makeBadLengthArray(Number.NaN), error: null, status: 200 },
      ],
      [
        'rawData -1 .length proxy',
        { data: makeBadLengthArray(-1), error: null, status: 200 },
      ],
      [
        'rawData -0 .length proxy',
        { data: makeBadLengthArray(-0), error: null, status: 200 },
      ],
      [
        'rawData float .length proxy',
        { data: makeBadLengthArray(1.5), error: null, status: 200 },
      ],
      [
        'rawData string .length proxy',
        { data: makeBadLengthArray('1'), error: null, status: 200 },
      ],
      [
        'rawData unsafe integer .length proxy',
        {
          data: makeBadLengthArray(Number.MAX_SAFE_INTEGER + 1),
          error: null,
          status: 200,
        },
      ],
      [
        'rawData throwing Object.getOwnPropertyNames proxy',
        { data: makeThrowingOwnKeysArray(), error: null, status: 200 },
      ],
      [
        'rawData throwing getOwnPropertyDescriptor proxy',
        { data: makeThrowingDescriptorArray(), error: null, status: 200 },
      ],
      [
        'rawData throwing index 0 getter',
        { data: makeThrowingIndexArray(), error: null, status: 200 },
      ],
      [
        'rawData lying length 0 with own index 0',
        { data: makeLyingZeroLengthArray(), error: null, status: 200 },
      ],
      [
        'rawData all-hole sparse array new Array(3)',
        { data: new Array<unknown>(3), error: null, status: 200 },
      ],
      [
        'rawData huge all-hole sparse array new Array(10_000_000)',
        { data: new Array<unknown>(10_000_000), error: null, status: 200 },
      ],
      [
        'rawData non-enumerable-only index element',
        { data: nonEnumerableArray, error: null, status: 200 },
      ],
      ['rawData [null]', { data: [null], error: null, status: 200 }],
      ['rawData [undefined]', { data: [undefined], error: null, status: 200 }],
      ['rawData [string]', { data: ['bad-row'], error: null, status: 200 }],
      ['rawData [number]', { data: [42], error: null, status: 200 }],
      [
        'rawData [Date]',
        { data: [new Date('2026-12-26T00:00:00Z')], error: null, status: 200 },
      ],
      ['rawData [Map]', { data: [new Map()], error: null, status: 200 }],
      ['rawData [[]]', { data: [[]], error: null, status: 200 }],
      [
        'rawData [CustomRow]',
        { data: [new CustomRow()], error: null, status: 200 },
      ],
      [
        'rawData [revokedProxy]',
        { data: [makeRevokedProxy()], error: null, status: 200 },
      ],
      [
        'rawData [own __proto__ row]',
        {
          data: [JSON.parse('{"__proto__":{},"id":"bad"}')],
          error: null,
          status: 200,
        },
      ],
      [
        'rawData sparse [ , null ]',
        { data: sparseTrailingNull, error: null, status: 200 },
      ],
    ];

    for (const [label, envelope] of badEnvelopes) {
      const client = makeUniversalClient(
        () => envelope,
        () => envelope
      );
      await assert.rejects(
        () =>
          deals.getCrossPlatformDealRadar(
            { limit: 10 },
            {
              client,
              getCategorySlugById: async () =>
                new Map([[CATEGORY_ID, 'smartphones']]),
            }
          ),
        rateApi.RateDataUnavailableError,
        `deals.ts must fail closed on ${label}`
      );
    }
  });

  it('prevents isItemLinksSchemaMissingError from treating 1xx/204/205/3xx/429/5xx/0/-0/malformed-status/non-plain errors as missing schema', async () => {
    const outageErrors: ReadonlyArray<[string, unknown]> = [
      ...NON_ACTIONABLE_STATUSES.flatMap((status): Array<[string, unknown]> => [
        [
          `PGRST205 with status ${String(status)}`,
          { code: 'PGRST205', status, message: 'spoofed missing table' },
        ],
        [
          `42P01 with status ${String(status)}`,
          {
            code: '42P01',
            status,
            message: 'relation "rate.items" does not exist',
          },
        ],
        [
          `ItemModelUnavailableError name with status ${String(status)}`,
          { name: 'ItemModelUnavailableError', status },
        ],
        [
          `Error instance with relation message and status ${String(status)}`,
          Object.assign(new Error('relation "rate.items" does not exist'), {
            status,
          }),
        ],
      ]),
      [
        'PGRST205 with status 0',
        { code: 'PGRST205', status: 0, message: 'network drop' },
      ],
      [
        'PGRST205 with status -0',
        { code: 'PGRST205', status: -0, message: 'negative zero' },
      ],
      [
        'ItemModelUnavailableError name with status -0',
        { name: 'ItemModelUnavailableError', status: -0 },
      ],
      ...MALFORMED_STATUS_STRINGS.map((badStatus): [string, unknown] => [
        `PGRST205 with malformed status ${JSON.stringify(badStatus)}`,
        { code: 'PGRST205', status: badStatus, message: 'corrupt status' },
      ]),
      [
        'PGRST205 with status null',
        { code: 'PGRST205', status: null, message: 'null status' },
      ],
      [
        'PGRST205 with throwing status getter',
        makeThrowingProp('status', { code: 'PGRST205', message: 'boom' }),
      ],
      [
        'non-plain delegated error with 42P01',
        Object.create({ code: '42P01', message: 'delegated' }),
      ],
      [
        'own __proto__ error with 42P01',
        JSON.parse('{"__proto__":{},"code":"42P01","message":"proto"}'),
      ],
      ['revoked Proxy error', makeRevokedProxy()],
      ['array error', ['42P01']],
      ['primitive string error', 'relation "rate.items" does not exist'],
    ];

    // 1. Custom getItemLinksForMasters dep throwing each outage/invalid error
    for (const [label, err] of outageErrors) {
      const res = await deals.getCrossPlatformDealRadarWithStatus(
        { limit: 10 },
        {
          getCategorySlugById: async () =>
            new Map([[CATEGORY_ID, 'smartphones']]),
          getMasterProducts: async () => [makeDealMaster()],
          getMasterProductOffersBatch: async () => new Map(),
          getItemLinksForMasters: async () => {
            throw err;
          },
        }
      );
      assert.equal(
        res.itemLinksDegraded,
        true,
        `custom getItemLinksForMasters must mark itemLinksDegraded=true for ${label}`
      );
      assert.equal(res.degraded, true);
    }

    // 2. Client-backed item links query returning 1xx/205/3xx/429/-0/malformed status + PGRST205
    for (const badEnvelope of [
      { data: [], error: null, status: 100 },
      { data: [], error: null, status: 205 },
      { data: [], error: null, status: 302 },
      { data: [], error: null, status: 429 },
      { data: [], error: null, status: -0 },
      { data: [], error: null, status: '\n200' },
      { data: [], error: null, status: '200\uD800' },
      {
        data: null,
        error: { code: 'PGRST205', message: 'spoofed' },
        status: 102,
      },
      {
        data: null,
        error: { code: 'PGRST205', message: 'spoofed' },
        status: 205,
      },
      {
        data: null,
        error: { code: 'PGRST205', message: 'spoofed' },
        status: 307,
      },
      {
        data: null,
        error: { code: 'PGRST205', message: 'spoofed' },
        status: 429,
      },
      {
        data: null,
        error: { code: 'PGRST205', message: 'spoofed' },
        status: -0,
      },
      {
        data: null,
        error: { code: 'PGRST205', status: 429, message: 'spoofed' },
        status: 404,
      },
      {
        data: null,
        error: { code: 'PGRST205', status: '302', message: 'spoofed' },
        status: 404,
      },
      {
        data: null,
        error: { code: 'PGRST205', status: '205', message: 'spoofed' },
      },
      {
        data: null,
        error: { code: 'PGRST205', status: '100', message: 'spoofed' },
      },
      { data: new Array<unknown>(3), error: null, status: 200 },
    ]) {
      const client = makeUniversalClient(
        (meta) => {
          if (meta.table === 'master_products') return badEnvelope;
          return { data: [], error: null, status: 200 };
        },
        (fn) =>
          fn === 'search_master_products'
            ? { data: [makeDealMaster()], error: null, status: 200 }
            : { data: [], error: null, status: 200 }
      );
      const res = await deals.getCrossPlatformDealRadarWithStatus(
        { limit: 10 },
        {
          client,
          getCategorySlugById: async () =>
            new Map([[CATEGORY_ID, 'smartphones']]),
        }
      );
      assert.equal(res.itemLinksDegraded, true);
      assert.equal(res.degraded, true);
    }

    // 3. Genuine missing-schema errors still fail open (itemLinksDegraded: false)
    for (const genuineErr of [
      new rateApi.ItemModelUnavailableError('item links', {
        code: '42P01',
        message: 'relation "rate.items" does not exist',
      }),
      {
        code: '42P01',
        status: 404,
        message: 'relation "rate.items" does not exist',
      },
      { code: '42703', status: 400, message: 'column does not exist' },
      { code: 'PGRST204', message: 'Could not find column' },
      { code: 'PGRST205', status: '404', message: 'Could not find the table' },
    ]) {
      const res = await deals.getCrossPlatformDealRadarWithStatus(
        { limit: 10 },
        {
          getCategorySlugById: async () =>
            new Map([[CATEGORY_ID, 'smartphones']]),
          getMasterProducts: async () => [makeDealMaster()],
          getMasterProductOffersBatch: async () => new Map(),
          getItemLinksForMasters: async () => {
            throw genuineErr;
          },
        }
      );
      assert.equal(res.itemLinksDegraded, false);
      assert.equal(res.degraded, false);
    }
  });

  it('fails closed on master_products fallback, merchants hydration, and items/variants item-links queries under 1xx/205/3xx/429/-0/control-char/sparse envelopes', async () => {
    const outageEnvelopes: ReadonlyArray<[string, unknown]> = [
      ['status 100', { data: [], error: null, status: 100 }],
      ['status 205', { data: [], error: null, status: 205 }],
      ['status 302', { data: [], error: null, status: 302 }],
      ['status 429', { data: [], error: null, status: 429 }],
      ['status -0', { data: [], error: null, status: -0 }],
      ['control char status', { data: [], error: null, status: '\n200' }],
      ['lone surrogate status', { data: [], error: null, status: '200\uD800' }],
      [
        'sparse all-hole rawData',
        { data: new Array<unknown>(3), error: null, status: 200 },
      ],
    ];

    const ITEM_ID = '44444444-4444-4444-8444-444444445270';

    for (const [label, bad] of outageEnvelopes) {
      // 1. master_products fallback after genuine 404 PGRST202 RPC miss
      const masterFallbackClient = makeUniversalClient(
        (meta) => {
          if (meta.table === 'master_products') return bad;
          return { data: [], error: null, status: 200 };
        },
        () => ({
          data: null,
          error: { code: 'PGRST202', message: 'rpc missing' },
          status: 404,
        })
      );
      await assert.rejects(
        () =>
          deals.getCrossPlatformDealRadar(
            { limit: 10 },
            {
              client: masterFallbackClient,
              getCategorySlugById: async () =>
                new Map([[CATEGORY_ID, 'smartphones']]),
            }
          ),
        rateApi.RateDataUnavailableError,
        `master_products fallback must reject ${label}`
      );

      // 2. merchants hydration query
      const merchantsClient = makeUniversalClient(
        (meta) => {
          if (meta.table === 'v_products_with_merchant_trust') {
            return { data: [makeOfferRow(0)], error: null, status: 200 };
          }
          if (meta.table === 'merchants') return bad;
          return { data: [], error: null, status: 200 };
        },
        (fn) =>
          fn === 'search_master_products'
            ? { data: [makeDealMaster()], error: null, status: 200 }
            : { data: [], error: null, status: 200 }
      );
      await assert.rejects(
        () =>
          deals.getCrossPlatformDealRadar(
            { limit: 10 },
            {
              client: merchantsClient,
              getCategorySlugById: async () =>
                new Map([[CATEGORY_ID, 'smartphones']]),
            }
          ),
        rateApi.RateDataUnavailableError,
        `merchants hydration must reject ${label}`
      );

      // 3. items table inside fetchItemLinksFromClientWithStatus marks itemLinksDegraded=true
      const itemsLinkClient = makeUniversalClient(
        (meta) => {
          if (
            meta.table === 'master_products' &&
            meta.selectCols === 'id, item_id'
          ) {
            return {
              data: [{ id: MASTER_ID, item_id: ITEM_ID }],
              error: null,
              status: 200,
            };
          }
          if (meta.table === 'items') return bad;
          return { data: [], error: null, status: 200 };
        },
        (fn) =>
          fn === 'search_master_products'
            ? { data: [makeDealMaster()], error: null, status: 200 }
            : { data: [], error: null, status: 200 }
      );
      const itemsRes = await deals.getCrossPlatformDealRadarWithStatus(
        { limit: 10 },
        {
          client: itemsLinkClient,
          getCategorySlugById: async () =>
            new Map([[CATEGORY_ID, 'smartphones']]),
        }
      );
      assert.equal(
        itemsRes.itemLinksDegraded,
        true,
        `items lookup must mark itemLinksDegraded=true for ${label}`
      );
      assert.equal(itemsRes.degraded, true);
    }
  });
});
