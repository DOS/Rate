import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import vm from 'node:vm';
import type { MerchantOffer, RateSchemaClient } from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';

Object.assign(globalThis, { AsyncLocalStorage });

type RateApiModule = typeof import('@/lib/rate-api');
type McpInsightsModule = typeof import('../mcp-insights');

let rateApi!: RateApiModule;
let mcpInsights!: McpInsightsModule;

before(async () => {
  rateApi = await import('@/lib/rate-api');
  mcpInsights = await import('../mcp-insights');
});

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
});

const MASTER_ID = '44444444-4444-4444-8444-444444445321';
const ITEM_ID = '55555555-5555-4555-8555-555555555321';
const OFFER_ID = '66666666-6666-4666-8666-666666665321';
const MERCHANT_ID = '11111111-1111-4111-8111-111111115321';

const WINDOW_START_ISO = '2026-11-26T00:00:00.000Z';
const WINDOW_END_ISO = '2026-12-26T00:00:00.000Z';

function makeOffer(id: string): MerchantOffer {
  return {
    id,
    product_id: id,
    cluster_id: MASTER_ID,
    price: 15_000_000,
    price_current: 15_000_000,
    price_original: 18_000_000,
    currency: 'VND',
    availability: 'in_stock',
    stock: 10,
    merchant: {
      id: MERCHANT_ID,
      name: 'Wave144 Store',
      platform: 'shopee',
      is_official: true,
    },
  } as unknown as MerchantOffer;
}

const SAMPLE_OFFER = makeOffer(OFFER_ID);

interface ChainMeta {
  readonly from?: number;
  readonly to?: number;
  readonly terminal: string;
  readonly inValues: readonly unknown[];
  readonly isNullCols: readonly string[];
}

function makeChainClient(
  handler: (table: string, meta: ChainMeta) => unknown
): RateSchemaClient {
  return {
    from(table: string) {
      let lastFrom: number | undefined;
      let lastTo: number | undefined;
      let lastTerminal = 'then';
      let lastInValues: readonly unknown[] = [];
      const isNullCols: string[] = [];
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const method of [
        'select',
        'eq',
        'gt',
        'gte',
        'lte',
        'not',
        'filter',
        'or',
        'order',
      ]) {
        builder[method] = chain;
      }
      builder.in = (_col: string, values: unknown[]) => {
        lastInValues = Array.isArray(values) ? values : [];
        return builder;
      };
      builder.is = (col: string, val: unknown) => {
        if (val === null) isNullCols.push(col);
        return builder;
      };
      builder.limit = () => {
        lastTerminal = 'limit';
        return builder;
      };
      builder.maybeSingle = () =>
        Promise.resolve(
          handler(table, {
            from: lastFrom,
            to: lastTo,
            terminal: 'maybeSingle',
            inValues: lastInValues,
            isNullCols,
          })
        );
      builder.range = (from: number, to: number) => {
        lastFrom = from;
        lastTo = to;
        lastTerminal = 'range';
        return builder;
      };
      builder.then = (
        onFulfilled?: (v: unknown) => unknown,
        onRejected?: (e: unknown) => unknown
      ) =>
        Promise.resolve(
          handler(table, {
            from: lastFrom,
            to: lastTo,
            terminal: lastTerminal,
            inValues: lastInValues,
            isNullCols,
          })
        ).then(onFulfilled, onRejected);
      return builder;
    },
  } as unknown as RateSchemaClient;
}

interface CacheTrace {
  sets: Array<{ cacheKey: string; value: unknown }>;
  store: Map<string, unknown>;
}

async function withStubIncrementalCache(
  fn: (trace: CacheTrace) => Promise<void>
): Promise<void> {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const previous = globalRecord.__incrementalCache;
  const trace: CacheTrace = {
    sets: [],
    store: new Map<string, unknown>(),
  };

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(cacheKey: string): Promise<unknown> {
      if (!trace.store.has(cacheKey)) return null;
      return {
        isStale: false,
        value: {
          kind: 'FETCH',
          data: {
            body: JSON.stringify(trace.store.get(cacheKey)),
          },
        },
      };
    },
    async set(
      cacheKey: string,
      data: { body?: string; data?: { body?: string } }
    ): Promise<void> {
      const rawBody =
        typeof data?.body === 'string'
          ? data.body
          : typeof data?.data?.body === 'string'
            ? data.data.body
            : null;
      if (rawBody !== null) {
        const parsed: unknown = JSON.parse(rawBody);
        trace.sets.push({ cacheKey, value: parsed });
        trace.store.set(cacheKey, parsed);
      }
    },
  };

  try {
    await fn(trace);
  } finally {
    if (hadOwn) {
      globalRecord.__incrementalCache = previous;
    } else {
      delete globalRecord.__incrementalCache;
    }
  }
}

class CustomNonErrorWithStatus {
  readonly code: string;
  readonly status: unknown;
  readonly message: string;
  constructor(code: string, status: unknown, message = 'custom error') {
    this.code = code;
    this.status = status;
    this.message = message;
  }
}

class ProtoGetterError extends Error {
  readonly code: string;
  readonly #status: unknown;
  constructor(code: string, status: unknown, message = 'proto getter error') {
    super(message);
    this.code = code;
    this.#status = status;
  }
  get status(): unknown {
    return this.#status;
  }
}

class ThrowingProtoGetterError extends Error {
  readonly code: string;
  constructor(code: string, message = 'throwing status getter') {
    super(message);
    this.code = code;
  }
  get status(): unknown {
    throw new Error('status prototype getter exploded');
  }
}

function makeThrowingOwnStatusCustomError(code: string): object {
  const err = Object.create({ customProto: true }) as Record<string, unknown>;
  err.code = code;
  err.message = 'throwing own status';
  Object.defineProperty(err, 'status', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('own status getter exploded');
    },
  });
  return err;
}

function makeCrossRealmError(code: string, status: unknown): unknown {
  return vm.runInNewContext(
    'Object.assign(new Error("cross-realm error"), { code, status })',
    { code, status }
  );
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

const DISALLOWED_ERROR_STATUSES: readonly unknown[] = [
  100,
  102,
  199,
  '100',
  '103',
  204,
  '204',
  205,
  '205',
  300,
  301,
  302,
  304,
  307,
  308,
  '302',
  '307',
  401,
  '401',
  403,
  '403',
  429,
  '429',
  500,
  502,
  503,
  504,
  '503',
];

const EXTRA_INVALID_STATUSES: readonly unknown[] = [
  -0,
  0,
  99,
  600,
  '\n200',
  '200\uD800',
  ' 404\t',
  'bad',
  '',
  null,
];

const ERRORLESS_FAIL_CLOSED_STATUSES: readonly unknown[] = [
  100,
  102,
  199,
  '100',
  '102',
  204,
  '204',
  205,
  '205',
  300,
  301,
  302,
  304,
  307,
  308,
  '302',
  '304',
  400,
  401,
  403,
  404,
  416,
  429,
  '429',
  500,
  503,
  '503',
  ...EXTRA_INVALID_STATUSES,
];

describe('Wave 144: mcp-insights 1xx/205/3xx/429 and schema guards (DOS/Rate#5321)', () => {
  it('assertValidPriceHistoryEnvelope rejects error-less 1xx, 204, 205, 3xx, 4xx, 5xx and malformed statuses', async () => {
    await withQuietConsole(async () => {
      for (const badStatus of ERRORLESS_FAIL_CLOSED_STATUSES) {
        const client = makeChainClient(() => ({
          data: [],
          error: null,
          status: badStatus,
        }));
        await assert.rejects(
          () =>
            mcpInsights.queryMasterProductPriceHistoryWindow(
              MASTER_ID,
              [SAMPLE_OFFER],
              WINDOW_START_ISO,
              WINDOW_END_ISO,
              client
            ),
          rateApi.RateDataUnavailableError,
          `price history error-less status=${String(badStatus)} must fail closed`
        );
      }

      // Valid 200, 206, and omitted status remain accepted
      for (const validStatus of [undefined, 200, '200', 206, '206']) {
        const client = makeChainClient((_table, meta) => {
          const base = validStatus === undefined ? {} : { status: validStatus };
          if (meta.terminal === 'limit') {
            return { ...base, data: [], error: null };
          }
          return {
            ...base,
            data: [
              {
                id: 'ph-valid-1',
                product_id: OFFER_ID,
                price: 15_000_000,
                price_original: 18_000_000,
                recorded_at: '2026-12-20T00:00:00.000Z',
                source: 'crawl',
              },
            ],
            error: null,
            count: 1,
          };
        });
        const summary = await mcpInsights.queryMasterProductPriceHistoryWindow(
          MASTER_ID,
          [SAMPLE_OFFER],
          WINDOW_START_ISO,
          WINDOW_END_ISO,
          client
        );
        assert.equal(summary.points.length, 1);
      }
    });
  });

  it('assertValidPriceHistoryEnvelope tightens allowPgrst103 to genuine 416/400/omitted and rejects non-plain/custom error status masking', async () => {
    const makeFirstPageRows = () =>
      Array.from({ length: 1000 }, (_, i) => ({
        id: `ph-p1-${i}`,
        product_id: OFFER_ID,
        price: 15_000_000,
        price_original: 18_000_000,
        recorded_at: '2026-12-20T00:00:00.000Z',
        source: 'crawl',
      }));

    await withQuietConsole(async () => {
      // 1. Disallowed statuses on responseStatus OR error.status must reject PGRST103 on from > 0
      const pgrst103BlockedStatuses: readonly unknown[] = [
        ...DISALLOWED_ERROR_STATUSES,
        200,
        '200',
        404,
        '404',
        408,
        ...EXTRA_INVALID_STATUSES,
      ];

      for (const badStatus of pgrst103BlockedStatuses) {
        const resStatusClient = makeChainClient((_table, meta) => {
          if (meta.terminal === 'limit') {
            return { data: [], error: null, status: 200 };
          }
          if (meta.from === 0) {
            return {
              data: makeFirstPageRows(),
              error: null,
              status: 200,
              count: 1500,
            };
          }
          return {
            data: null,
            error: { code: 'PGRST103', message: 'Range Not Satisfiable' },
            status: badStatus,
          };
        });
        await assert.rejects(
          () =>
            mcpInsights.queryMasterProductPriceHistoryWindow(
              MASTER_ID,
              [SAMPLE_OFFER],
              WINDOW_START_ISO,
              WINDOW_END_ISO,
              resStatusClient
            ),
          rateApi.RateDataUnavailableError,
          `PGRST103 with response status=${String(badStatus)} must reject`
        );

        const errStatusClient = makeChainClient((_table, meta) => {
          if (meta.terminal === 'limit') {
            return { data: [], error: null, status: 200 };
          }
          if (meta.from === 0) {
            return {
              data: makeFirstPageRows(),
              error: null,
              status: 200,
              count: 1500,
            };
          }
          return {
            data: null,
            error: {
              code: 'PGRST103',
              message: 'Range Not Satisfiable',
              status: badStatus,
            },
            status: 416,
          };
        });
        await assert.rejects(
          () =>
            mcpInsights.queryMasterProductPriceHistoryWindow(
              MASTER_ID,
              [SAMPLE_OFFER],
              WINDOW_START_ISO,
              WINDOW_END_ISO,
              errStatusClient
            ),
          rateApi.RateDataUnavailableError,
          `PGRST103 with error.status=${String(badStatus)} must reject even when response status=416`
        );
      }

      // 2. Non-plain / custom error-like objects must NOT mask status on PGRST103
      const hostileCustomErrors: ReadonlyArray<readonly [string, unknown]> = [
        [
          'CustomNonErrorWithStatus(429)',
          new CustomNonErrorWithStatus('PGRST103', 429),
        ],
        [
          'CustomNonErrorWithStatus(503)',
          new CustomNonErrorWithStatus('PGRST103', '503'),
        ],
        [
          'CustomNonErrorWithStatus(302)',
          new CustomNonErrorWithStatus('PGRST103', 302),
        ],
        ['ProtoGetterError(429)', new ProtoGetterError('PGRST103', 429)],
        ['ProtoGetterError(503)', new ProtoGetterError('PGRST103', 503)],
        ['ThrowingProtoGetterError', new ThrowingProtoGetterError('PGRST103')],
        [
          'throwing own status on custom object',
          makeThrowingOwnStatusCustomError('PGRST103'),
        ],
        [
          'cross-realm Error with status 429',
          makeCrossRealmError('PGRST103', 429),
        ],
        [
          'cross-realm Error with status 503',
          makeCrossRealmError('PGRST103', 503),
        ],
        ['revoked Proxy error', makeRevokedProxy()],
      ];

      for (const [label, customErr] of hostileCustomErrors) {
        const client = makeChainClient((_table, meta) => {
          if (meta.terminal === 'limit') {
            return { data: [], error: null, status: 200 };
          }
          if (meta.from === 0) {
            return {
              data: makeFirstPageRows(),
              error: null,
              status: 200,
              count: 1500,
            };
          }
          return {
            data: null,
            error: customErr,
            status: 416,
          };
        });
        await assert.rejects(
          () =>
            mcpInsights.queryMasterProductPriceHistoryWindow(
              MASTER_ID,
              [SAMPLE_OFFER],
              WINDOW_START_ISO,
              WINDOW_END_ISO,
              client
            ),
          rateApi.RateDataUnavailableError,
          `PGRST103 with ${label} must not short-circuit as end-of-range`
        );
      }

      // 3. Genuine 416, 400, and omitted status still short-circuit cleanly on from > 0
      for (const okStatus of [416, '416', 400, '400', undefined]) {
        const client = makeChainClient((_table, meta) => {
          if (meta.terminal === 'limit') {
            return { data: [], error: null, status: 200 };
          }
          if (meta.from === 0) {
            return {
              data: makeFirstPageRows(),
              error: null,
              status: 200,
              count: 1500,
            };
          }
          return {
            data: null,
            error: { code: 'PGRST103', message: 'Range Not Satisfiable' },
            ...(okStatus !== undefined ? { status: okStatus } : {}),
          };
        });
        const summary = await mcpInsights.queryMasterProductPriceHistoryWindow(
          MASTER_ID,
          [SAMPLE_OFFER],
          WINDOW_START_ISO,
          WINDOW_END_ISO,
          client
        );
        assert.equal(
          summary.points.length,
          1000,
          `genuine PGRST103 with status=${String(okStatus)} should finish cleanly`
        );
      }
    });
  });

  it('peekRows and overflow probes ignore non-plain array elements so corrupt elements never falsely set windowTruncated=true', async () => {
    // 155 offers -> 2 chunks (150 + 5), so maxWindowRowsOverride=2 fills from chunk 0
    // and probes chunk 1 via the peekRows query (range(0, 0)).
    const offers = Array.from({ length: 155 }, (_, i) =>
      makeOffer(`66666666-6666-4666-8666-${String(i + 1).padStart(12, '0')}`)
    );
    const firstOfferId = offers[0]!.id;

    const corruptPayloads: readonly unknown[][] = [
      [null],
      ['not-a-row'],
      [12345],
      [true],
      [undefined],
      [null, 'junk', 42, false],
      new Array<unknown>(3),
    ];

    for (const corruptData of corruptPayloads) {
      let peekCalls = 0;
      const peekClient = makeChainClient((_table, meta) => {
        if (meta.terminal === 'limit') {
          return { data: [], error: null, status: 200 };
        }
        // Chunk 1 peek query (inValues has 5 offers, range 0..0)
        if (meta.inValues.length === 5 && meta.from === 0 && meta.to === 0) {
          peekCalls += 1;
          return { data: corruptData, error: null, status: 200 };
        }
        // Chunk 0 fills exact cap of 2 rows with count: 2
        if (meta.from === 0) {
          return {
            data: [
              {
                id: 'ph-c0-1',
                product_id: firstOfferId,
                price: 15_000_000,
                price_original: 18_000_000,
                recorded_at: '2026-12-20T00:00:00.000Z',
                source: 'crawl',
              },
              {
                id: 'ph-c0-2',
                product_id: firstOfferId,
                price: 15_100_000,
                price_original: 18_000_000,
                recorded_at: '2026-12-19T00:00:00.000Z',
                source: 'crawl',
              },
            ],
            error: null,
            status: 200,
            count: 2,
          };
        }
        return { data: [], error: null, status: 200 };
      });

      const res = await mcpInsights.queryMasterProductPriceHistoryWindow(
        MASTER_ID,
        offers,
        WINDOW_START_ISO,
        WINDOW_END_ISO,
        peekClient,
        2
      );
      assert.equal(peekCalls, 1, 'must exercise chunk 1 peekRows query');
      assert.equal(
        res.windowTruncated,
        false,
        `peekRows with non-plain data ${JSON.stringify(corruptData)} must not set windowTruncated=true`
      );
    }

    // Genuine plain record in peekRows DOES set windowTruncated=true
    const validPeekClient = makeChainClient((_table, meta) => {
      if (meta.terminal === 'limit') {
        return { data: [], error: null, status: 200 };
      }
      if (meta.inValues.length === 5 && meta.from === 0 && meta.to === 0) {
        return {
          data: [
            {
              id: 'ph-c1-1',
              product_id: offers[150]!.id,
              price: 15_000_000,
              price_original: 18_000_000,
              recorded_at: '2026-12-18T00:00:00.000Z',
              source: 'crawl',
            },
          ],
          error: null,
          status: 200,
        };
      }
      return {
        data: [
          {
            id: 'ph-c0-1',
            product_id: firstOfferId,
            price: 15_000_000,
            price_original: 18_000_000,
            recorded_at: '2026-12-20T00:00:00.000Z',
            source: 'crawl',
          },
          {
            id: 'ph-c0-2',
            product_id: firstOfferId,
            price: 15_100_000,
            price_original: 18_000_000,
            recorded_at: '2026-12-19T00:00:00.000Z',
            source: 'crawl',
          },
        ],
        error: null,
        status: 200,
        count: 2,
      };
    });
    const truncatedRes = await mcpInsights.queryMasterProductPriceHistoryWindow(
      MASTER_ID,
      offers,
      WINDOW_START_ISO,
      WINDOW_END_ISO,
      validPeekClient,
      2
    );
    assert.equal(truncatedRes.windowTruncated, true);

    // Overflow probe (from === chunkCap when count is null) also ignores non-plain elements
    let overflowCalls = 0;
    const overflowCorruptClient = makeChainClient((_table, meta) => {
      if (meta.terminal === 'limit') {
        return { data: [], error: null, status: 200 };
      }
      if (meta.from === 0) {
        return {
          data: [
            {
              id: 'ph-ov-1',
              product_id: OFFER_ID,
              price: 15_000_000,
              price_original: 18_000_000,
              recorded_at: '2026-12-20T00:00:00.000Z',
              source: 'crawl',
            },
            {
              id: 'ph-ov-2',
              product_id: OFFER_ID,
              price: 15_100_000,
              price_original: 18_000_000,
              recorded_at: '2026-12-19T00:00:00.000Z',
              source: 'crawl',
            },
          ],
          error: null,
          status: 200,
        };
      }
      if (meta.from === 2 && meta.to === 2) {
        overflowCalls += 1;
        return { data: [null, 'corrupt', 99], error: null, status: 200 };
      }
      return { data: [], error: null, status: 200 };
    });
    const overflowRes = await mcpInsights.queryMasterProductPriceHistoryWindow(
      MASTER_ID,
      [SAMPLE_OFFER],
      WINDOW_START_ISO,
      WINDOW_END_ISO,
      overflowCorruptClient,
      2
    );
    assert.equal(overflowCalls, 1);
    assert.equal(overflowRes.windowTruncated, false);
  });

  it('isMissingHighlightReviewSchemaError fails closed on 1xx, 204, 205, 3xx, 401, 403, 429, >= 500, and non-plain/proto errors while keeping 404/400/omitted', () => {
    for (const badStatus of [
      ...DISALLOWED_ERROR_STATUSES,
      ...EXTRA_INVALID_STATUSES,
    ]) {
      assert.equal(
        mcpInsights.isMissingHighlightReviewSchemaError(
          { code: 'PGRST205', message: 'missing' },
          badStatus
        ),
        false,
        `responseStatus=${String(badStatus)} must return false`
      );
      assert.equal(
        mcpInsights.isMissingHighlightReviewSchemaError(
          { code: '42P01', status: badStatus, message: 'missing' },
          404
        ),
        false,
        `error.status=${String(badStatus)} must return false even with responseStatus=404`
      );
      assert.equal(
        mcpInsights.isMissingHighlightReviewSchemaError(
          { code: 'PGRST205', status: 404, message: 'missing' },
          badStatus
        ),
        false,
        `responseStatus=${String(badStatus)} must return false even with error.status=404`
      );
    }

    // Own __proto__, custom class, delegated prototype, and RateDataUnavailableError
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError(
        JSON.parse('{"__proto__":{},"code":"PGRST205"}'),
        404
      ),
      false
    );
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError(
        new CustomNonErrorWithStatus('PGRST205', 404),
        404
      ),
      false
    );
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError(
        Object.create({ code: 'PGRST205' }),
        404
      ),
      false
    );
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError(
        Object.assign(new rateApi.RateDataUnavailableError('x', null), {
          code: 'PGRST205',
        }),
        404
      ),
      false
    );

    // Genuine missing-schema statuses remain true
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError({ code: 'PGRST205' }),
      true
    );
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError(
        { code: 'PGRST205' },
        404
      ),
      true
    );
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError(
        { code: '42P01', status: 400 },
        '400'
      ),
      true
    );
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError(
        { code: '42703', status: '404' },
        404
      ),
      true
    );
  });

  it('normalizeHighlightPagedDbResponse fails closed on 1xx/205/3xx/429 and never forwards PGRST103 on disallowed statuses or custom error objects', () => {
    // 1. Error-less 1xx, 204, 205, 3xx, 4xx, 5xx, invalid statuses
    for (const badStatus of ERRORLESS_FAIL_CLOSED_STATUSES) {
      const res = mcpInsights.normalizeHighlightPagedDbResponse(
        { data: [], error: null, status: badStatus },
        { ignoreMissingSchema: true }
      );
      assert.equal(
        res.data,
        null,
        `error-less status=${String(badStatus)} must return data: null`
      );
      assert.ok(
        res.error !== null,
        `error-less status=${String(badStatus)} must return error`
      );
    }

    // 2. Missing-schema codes paired with disallowed statuses must NOT degrade to empty
    for (const badStatus of [
      ...DISALLOWED_ERROR_STATUSES,
      ...EXTRA_INVALID_STATUSES,
    ]) {
      const fromRes = mcpInsights.normalizeHighlightPagedDbResponse(
        {
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
          status: badStatus,
        },
        { ignoreMissingSchema: true }
      );
      assert.equal(fromRes.data, null);
      assert.ok(
        fromRes.error !== null,
        `PGRST205 + response status=${String(badStatus)} must not degrade`
      );

      const fromErr = mcpInsights.normalizeHighlightPagedDbResponse(
        {
          data: null,
          error: {
            code: '42P01',
            message: 'relation missing',
            status: badStatus,
          },
          status: 404,
        },
        { ignoreMissingSchema: true }
      );
      assert.equal(fromErr.data, null);
      assert.ok(
        fromErr.error !== null,
        `42P01 + error.status=${String(badStatus)} must not degrade`
      );
    }

    // 3. PGRST103 must NEVER be forwarded on 1xx, 200, 204, 205, 3xx, 401, 403, 404, 429, >= 500, or invalid
    const pgrst103BlockedStatuses: readonly unknown[] = [
      ...DISALLOWED_ERROR_STATUSES,
      200,
      '200',
      404,
      '404',
      408,
      ...EXTRA_INVALID_STATUSES,
    ];
    for (const badStatus of pgrst103BlockedStatuses) {
      const fromRes = mcpInsights.normalizeHighlightPagedDbResponse({
        data: null,
        error: { code: 'PGRST103', message: 'Range Not Satisfiable' },
        status: badStatus,
      });
      assert.equal(fromRes.data, null);
      assert.notEqual(
        fromRes.error?.code?.trim().toUpperCase(),
        'PGRST103',
        `response status=${String(badStatus)} must not forward PGRST103`
      );

      const fromErr = mcpInsights.normalizeHighlightPagedDbResponse({
        data: null,
        error: {
          code: ' pgrst103 ',
          message: 'Range Not Satisfiable',
          status: badStatus,
        },
        status: 416,
      });
      assert.equal(fromErr.data, null);
      assert.notEqual(
        fromErr.error?.code?.trim().toUpperCase(),
        'PGRST103',
        `error.status=${String(badStatus)} must not forward PGRST103`
      );
    }

    // 4. Custom non-plain error objects with bad/throwing status must NOT mask status or forward PGRST103
    for (const customErr of [
      new CustomNonErrorWithStatus('PGRST103', 429),
      new CustomNonErrorWithStatus('PGRST103', 503),
      new CustomNonErrorWithStatus('PGRST103', 302),
      new ProtoGetterError('PGRST103', 429),
      new ThrowingProtoGetterError('PGRST103'),
      makeThrowingOwnStatusCustomError('PGRST103'),
      makeCrossRealmError('PGRST103', 429),
      Object.assign(new rateApi.RateDataUnavailableError('outage', null), {
        code: 'PGRST103',
      }),
      makeRevokedProxy(),
    ]) {
      const normalized = mcpInsights.normalizeHighlightPagedDbResponse({
        data: null,
        error: customErr,
        status: 416,
      });
      assert.equal(normalized.data, null);
      assert.notEqual(normalized.error?.code?.trim().toUpperCase(), 'PGRST103');
    }

    // 5. Genuine invariants preserved
    const ok416 = mcpInsights.normalizeHighlightPagedDbResponse({
      data: null,
      error: { code: 'PGRST103', message: 'Range Not Satisfiable' },
      status: 416,
    });
    assert.equal(ok416.data, null);
    assert.equal(ok416.error?.code, 'PGRST103');

    const ok400 = mcpInsights.normalizeHighlightPagedDbResponse({
      data: null,
      error: { code: 'PGRST103', message: 'Range Not Satisfiable' },
      status: 400,
    });
    assert.equal(ok400.data, null);
    assert.equal(ok400.error?.code, 'PGRST103');

    const okOmitted = mcpInsights.normalizeHighlightPagedDbResponse({
      data: null,
      error: { code: 'PGRST103', message: 'Range Not Satisfiable' },
    });
    assert.equal(okOmitted.data, null);
    assert.equal(okOmitted.error?.code, 'PGRST103');

    const okMissing404 = mcpInsights.normalizeHighlightPagedDbResponse(
      {
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: 404,
      },
      { ignoreMissingSchema: true }
    );
    assert.deepEqual(okMissing404, { data: [], error: null, count: 0 });
  });

  it('queryMasterProductReviewHighlights master_products lookup fails closed on 1xx/205/3xx and never silently drops parentItemId on transient schema-error statuses', async () => {
    await withQuietConsole(async () => {
      // 1. Error-less 1xx, 204, 205, 3xx, 4xx, 5xx on master_products
      for (const badStatus of ERRORLESS_FAIL_CLOSED_STATUSES) {
        const client = makeChainClient((table) => {
          if (table === 'master_products') {
            return {
              data: { item_id: ITEM_ID },
              error: null,
              status: badStatus,
            };
          }
          return { data: [], error: null, status: 200, count: 0 };
        });
        await assert.rejects(
          () =>
            mcpInsights.queryMasterProductReviewHighlights(
              MASTER_ID,
              null,
              client
            ),
          rateApi.RateDataUnavailableError,
          `master_products error-less status=${String(badStatus)} must throw`
        );
      }

      // 2. Transient/disallowed statuses paired with PGRST205/42P01 must throw (never drop parentItemId)
      for (const badStatus of [
        ...DISALLOWED_ERROR_STATUSES,
        ...EXTRA_INVALID_STATUSES,
      ]) {
        const resStatusClient = makeChainClient((table) => {
          if (table === 'master_products') {
            return {
              data: null,
              error: { code: 'PGRST205', message: 'Could not find the table' },
              status: badStatus,
            };
          }
          return { data: [], error: null, status: 200, count: 0 };
        });
        await assert.rejects(
          () =>
            mcpInsights.queryMasterProductReviewHighlights(
              MASTER_ID,
              null,
              resStatusClient
            ),
          rateApi.RateDataUnavailableError,
          `master_products PGRST205 with response status=${String(badStatus)} must throw`
        );

        const errStatusClient = makeChainClient((table) => {
          if (table === 'master_products') {
            return {
              data: null,
              error: {
                code: '42703',
                message: 'column item_id does not exist',
                status: badStatus,
              },
              status: 400,
            };
          }
          return { data: [], error: null, status: 200, count: 0 };
        });
        await assert.rejects(
          () =>
            mcpInsights.queryMasterProductReviewHighlights(
              MASTER_ID,
              null,
              errStatusClient
            ),
          rateApi.RateDataUnavailableError,
          `master_products 42703 with error.status=${String(badStatus)} must throw`
        );
      }

      // 3. Genuine 404 + PGRST205 on master_products still degrades gracefully without throwing
      let itemDirectQueried = false;
      const genuineMissingClient = makeChainClient((table, meta) => {
        if (table === 'master_products') {
          return {
            data: null,
            error: { code: 'PGRST205', message: 'Could not find the table' },
            status: 404,
          };
        }
        if (meta.isNullCols.includes('product_id')) {
          itemDirectQueried = true;
        }
        return { data: [], error: null, status: 200, count: 0 };
      });
      const okMissing = await mcpInsights.queryMasterProductReviewHighlights(
        MASTER_ID,
        null,
        genuineMissingClient
      );
      assert.deepEqual(okMissing.highlights, []);
      assert.equal(itemDirectQueried, false);

      // 4. Reviews pagination (from > 0) receiving PGRST103 + 429/302/205/100 or custom error fails closed
      for (const badPageEnvelope of [
        {
          data: null,
          error: { code: 'PGRST103', message: 'rate limited' },
          status: 429,
        },
        {
          data: null,
          error: { code: 'PGRST103', message: 'redirect' },
          status: 302,
        },
        {
          data: null,
          error: { code: 'PGRST103', message: 'reset' },
          status: 205,
        },
        {
          data: null,
          error: new CustomNonErrorWithStatus('PGRST103', 429),
          status: 416,
        },
        {
          data: null,
          error: new ProtoGetterError('PGRST103', 503),
          status: 416,
        },
      ]) {
        const client = makeChainClient((table, meta) => {
          if (table === 'master_products') {
            return { data: { item_id: ITEM_ID }, error: null, status: 200 };
          }
          if (meta.from === 0) {
            return {
              data: [
                {
                  id: 'rev-page-1',
                  rating_star: 5,
                  comment: 'Genuine review text with enough details',
                  created_at: '2026-12-20T00:00:00Z',
                  origin: 'community',
                  reviewer_type: 'user',
                  is_verified_buyer: true,
                  upvotes: 5,
                  downvotes: 0,
                  report_count: 0,
                  helpfulness_weight: 2,
                  review_flags: {
                    verdict: 'authentic',
                    fake_probability: 0.05,
                    flag_category: 'authentic',
                    include_in_rating: true,
                    signals: {},
                  },
                },
              ],
              error: null,
              status: 200,
              count: 50,
            };
          }
          return badPageEnvelope;
        });
        await assert.rejects(
          () =>
            mcpInsights.queryMasterProductReviewHighlights(
              MASTER_ID,
              null,
              client
            ),
          rateApi.RateDataUnavailableError,
          'reviews page > 0 PGRST103 with disallowed/custom status must fail closed'
        );
      }
    });
  });

  it('never poisons withRateDataCache on 1xx/205/3xx/429 and recovers immediately once healthy', async () => {
    const cachePoisonEnvelopes: ReadonlyArray<
      readonly [string, Record<string, unknown>]
    > = [
      ['status 100', { data: [], error: null, status: 100 }],
      ['status 205', { data: [], error: null, status: 205 }],
      ['status 302', { data: [], error: null, status: 302 }],
      ['status 429', { data: [], error: null, status: 429 }],
      [
        'PGRST205 + 429',
        {
          data: null,
          error: { code: 'PGRST205', message: 'rate limited' },
          status: 429,
        },
      ],
      [
        'PGRST205 + 302',
        {
          data: null,
          error: { code: 'PGRST205', message: 'redirect' },
          status: 302,
        },
      ],
    ];

    await withQuietConsole(async () => {
      for (let i = 0; i < cachePoisonEnvelopes.length; i += 1) {
        const [label, poisonEnvelope] = cachePoisonEnvelopes[i]!;
        const uniqueMasterId = `44444444-4444-4444-8444-4444445321${String(i).padStart(2, '0')}`;
        await withStubIncrementalCache(async (trace) => {
          let healthy = false;
          rateApi.setRateClientForTests(
            makeChainClient((table) => {
              if (!healthy) return poisonEnvelope;
              if (table === 'master_products') {
                return { data: { item_id: ITEM_ID }, error: null, status: 200 };
              }
              if (table === 'price_history') {
                return {
                  data: [
                    {
                      id: 'ph-recovered',
                      product_id: OFFER_ID,
                      price: 15_000_000,
                      price_original: 18_000_000,
                      recorded_at: '2026-12-20T00:00:00.000Z',
                      source: 'crawl',
                    },
                  ],
                  error: null,
                  status: 200,
                  count: 1,
                };
              }
              return { data: [], error: null, status: 200, count: 0 };
            })
          );

          await assert.rejects(
            () =>
              mcpInsights.getCachedMasterProductPriceHistoryWindow(
                uniqueMasterId,
                [SAMPLE_OFFER],
                WINDOW_START_ISO,
                WINDOW_END_ISO
              ),
            rateApi.RateDataUnavailableError,
            `cached price history ${label} must reject`
          );
          await assert.rejects(
            () =>
              mcpInsights.getCachedMasterProductReviewHighlights(
                uniqueMasterId,
                null
              ),
            rateApi.RateDataUnavailableError,
            `cached review highlights ${label} must reject`
          );
          assert.equal(
            trace.sets.length,
            0,
            `withRateDataCache must not write poisoned entries on ${label}`
          );

          healthy = true;
          const okPrice =
            await mcpInsights.getCachedMasterProductPriceHistoryWindow(
              uniqueMasterId,
              [SAMPLE_OFFER],
              WINDOW_START_ISO,
              WINDOW_END_ISO
            );
          assert.equal(okPrice.points.length, 1);
          const okHighlights =
            await mcpInsights.getCachedMasterProductReviewHighlights(
              uniqueMasterId,
              null
            );
          assert.deepEqual(okHighlights.highlights, []);
          assert.equal(trace.sets.length, 2);
        });
      }
    });
  });
});
