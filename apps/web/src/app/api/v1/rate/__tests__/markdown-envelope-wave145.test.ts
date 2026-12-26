import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { RateSchemaClient } from '@/lib/rate-api';

Object.assign(globalThis, { AsyncLocalStorage });

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const PLACE_MASTER_ID_FAIL = '11111111-1111-4111-8111-111111115335';
const PLACE_MASTER_ID_MISSING_200 = '22222222-2222-4222-8222-222222225335';
const PLACE_MASTER_ID_MISSING_OMITTED = '33333333-3333-4333-8333-333333335335';
const PLACE_MASTER_ID_MISSING_PROTO = '44444444-4444-4444-8444-444444445335';
const PLACE_MASTER_ID_STRING_200 = '55555555-5555-4555-8555-555555555335';
const PLACE_MASTER_ID_OMITTED_ROW = '66666666-6666-4666-8666-666666665335';
const PLACE_MASTER_ID_NULL_PROTO = '77777777-7777-4777-8777-777777775335';

function makeMasterRow(id: string, slug: string, name: string) {
  return {
    id,
    item_id: null,
    slug,
    name,
    brand: 'Katinat',
    model: name,
    category_id: null,
    status: 'published',
    entity_type: 'place',
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    expert_rating: null,
    total_reviews: 24,
    authentic_review_count: 20,
    min_price: 55_000,
    max_price: 89_000,
    merchant_count: 0,
    metadata: { category_slug: 'cafes' },
    specifications: {},
    key_specs: {},
    thumbnail: null,
    images: [],
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:00.000Z',
  };
}

const MASTER_ROWS_BY_SLUG = new Map<string, ReturnType<typeof makeMasterRow>>([
  [
    'katinat-fail-wave145',
    makeMasterRow(
      PLACE_MASTER_ID_FAIL,
      'katinat-fail-wave145',
      'Katinat Fail Wave145'
    ),
  ],
  [
    'katinat-missing-200-wave145',
    makeMasterRow(
      PLACE_MASTER_ID_MISSING_200,
      'katinat-missing-200-wave145',
      'Katinat Missing 200'
    ),
  ],
  [
    'katinat-missing-omitted-wave145',
    makeMasterRow(
      PLACE_MASTER_ID_MISSING_OMITTED,
      'katinat-missing-omitted-wave145',
      'Katinat Missing Omitted'
    ),
  ],
  [
    'katinat-missing-proto-wave145',
    makeMasterRow(
      PLACE_MASTER_ID_MISSING_PROTO,
      'katinat-missing-proto-wave145',
      'Katinat Missing Proto'
    ),
  ],
  [
    'katinat-string-200-wave145',
    makeMasterRow(
      PLACE_MASTER_ID_STRING_200,
      'katinat-string-200-wave145',
      'Katinat String 200'
    ),
  ],
  [
    'katinat-omitted-row-wave145',
    makeMasterRow(
      PLACE_MASTER_ID_OMITTED_ROW,
      'katinat-omitted-row-wave145',
      'Katinat Omitted Row'
    ),
  ],
  [
    'katinat-null-proto-wave145',
    makeMasterRow(
      PLACE_MASTER_ID_NULL_PROTO,
      'katinat-null-proto-wave145',
      'Katinat Null Proto'
    ),
  ],
]);

function makeValidPlaceDetailRow(masterId: string) {
  return {
    master_id: masterId,
    place_key: `vn:hcm:place-${masterId.slice(0, 8)}`,
    branch_group_key: 'katinat-chain-wave145',
    geo_lat: 10.7769,
    geo_lng: 106.7009,
    geohash7: 'w3gv123',
    address: '101 Dong Khoi, Quan 1',
    province_code: 'ho-chi-minh',
    district_code: 'quan-1',
    price_min: 55_000,
    price_max: 89_000,
    price_tier: '$$',
    price_unit: 'vnd_per_person',
    opening_hours: '07:00-22:30',
    phone: '+84 28 3823 6688',
    website: 'https://katinat.vn',
    cuisine: 'Coffee & Tea',
    star_rating: 4.5,
    overture_confidence: 0.91,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:00.000Z',
  };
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

function makeMarkdownPlaceClient(
  getPlaceDetailResponse: (masterId: string) => unknown
): RateSchemaClient {
  return {
    from(table: string) {
      const eqFilters = new Map<string, unknown>();
      const resolveQuery = (single: boolean) => {
        if (table === 'place_details') {
          const id = String(eqFilters.get('master_id') ?? '');
          return Promise.resolve(getPlaceDetailResponse(id));
        }
        if (table === 'master_products') {
          const slug = String(eqFilters.get('slug') ?? '');
          const row = MASTER_ROWS_BY_SLUG.get(slug) ?? null;
          return Promise.resolve({
            data: single ? row : row ? [row] : [],
            error: null,
            status: 200,
          });
        }
        return Promise.resolve({
          data: single ? null : [],
          error: null,
          status: 200,
        });
      };

      const builder: Record<string, unknown> = {
        select: () => builder,
        eq(col: string, val: unknown) {
          eqFilters.set(col, val);
          return builder;
        },
        neq: () => builder,
        gt: () => builder,
        gte: () => builder,
        lt: () => builder,
        lte: () => builder,
        like: () => builder,
        ilike: () => builder,
        in: () => builder,
        is: () => builder,
        not: () => builder,
        or: () => builder,
        filter: () => builder,
        contains: () => builder,
        overlaps: () => builder,
        order: () => builder,
        limit: () => builder,
        range: () => builder,
        single: () => resolveQuery(true),
        maybeSingle: () => resolveQuery(true),
        then: <TResult1 = unknown>(
          onfulfilled?:
            ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?:
            ((reason: unknown) => TResult1 | PromiseLike<TResult1>) | null
        ) => resolveQuery(false).then(onfulfilled, onrejected),
      };
      return builder;
    },
    rpc: () => Promise.resolve({ data: [], error: null, status: 200 }),
  } as unknown as RateSchemaClient;
}

class CustomEnvelopeClass {
  data: unknown;
  error: unknown;
  status: unknown;
  constructor(data: unknown, error: unknown, status: unknown) {
    this.data = data;
    this.error = error;
    this.status = status;
  }
}

class CustomRowClass {
  constructor(props: Record<string, unknown>) {
    Object.assign(this, props);
  }
}

function attachEnvelopeProps<T extends object>(
  target: T,
  data: unknown = null
): T {
  return Object.assign(target, { data, error: null, status: 200 });
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeHostileOwnKeysProxy(target: object): object {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('hostile ownKeys trap');
    },
  });
}

function makeHostileGetProtoProxy(target: object): object {
  return new Proxy(target, {
    getPrototypeOf() {
      throw new Error('hostile getPrototypeOf trap');
    },
  });
}

function makeOwnProtoRecord(base: Record<string, unknown>): object {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return obj;
}

function makeThrowingGetter(
  base: Record<string, unknown>,
  prop: string
): object {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter on ${prop}`);
    },
  });
  return obj;
}

let ipCounter = 1;
function nextTestIp(): string {
  ipCounter += 1;
  const third = Math.floor(ipCounter / 250) % 250;
  const fourth = (ipCounter % 250) + 1;
  return `198.51.${third}.${fourth}`;
}

async function requestPlaceMarkdown(
  GET: typeof import('../markdown/route').GET,
  slug: string
) {
  const { NextRequest } = await import('next/server');
  const req = new NextRequest(
    `https://rate.vn/api/v1/rate/markdown?path=/cafes/${slug}&locale=en`,
    { headers: { 'x-forwarded-for': nextTestIp() } }
  );
  return GET(req);
}

afterEach(async () => {
  const { resetRateClientForTests, setRateClientForTests } =
    await import('@/lib/rate-api');
  setRateClientForTests(null);
  resetRateClientForTests();
});

describe('markdown route place_details PostgREST envelope hardening (DOS/Rate#5335, Wave 145)', () => {
  it('preserves strict Next.js route exports (only GET and OPTIONS)', async () => {
    const markdownRoute = await import('../markdown/route');
    assert.deepEqual(
      Object.keys(markdownRoute).sort(),
      ['GET', 'OPTIONS'],
      'markdown/route.ts must export ONLY GET and OPTIONS'
    );
  });

  it('fails closed (no-store + zero Data Cache writes) on invalid and non-200 HTTP statuses', async () => {
    const { setRateClientForTests } = await import('@/lib/rate-api');
    const { GET } = await import('../markdown/route');
    const validRow = makeValidPlaceDetailRow(PLACE_MASTER_ID_FAIL);

    const badStatuses: Array<{ label: string; status: unknown }> = [
      // Zero / signed zero / null / non-finite / non-integer / out-of-range
      { label: 'status 0', status: 0 },
      { label: 'status -0', status: -0 },
      { label: 'status null', status: null },
      { label: 'status NaN', status: Number.NaN },
      { label: 'status Infinity', status: Number.POSITIVE_INFINITY },
      { label: 'status -Infinity', status: Number.NEGATIVE_INFINITY },
      { label: 'status 200.5 non-integer', status: 200.5 },
      { label: 'status -1', status: -1 },
      { label: 'status 99', status: 99 },
      { label: 'status 600', status: 600 },
      { label: 'status 999', status: 999 },
      // Non-number / non-string primitives & objects
      { label: 'status false', status: false },
      { label: 'status true', status: true },
      { label: 'status object', status: {} },
      { label: 'status array', status: [200] },
      { label: 'status bigint', status: 200n },
      // Invalid / control-char / lone-surrogate / overlong strings
      { label: 'status empty string', status: '' },
      { label: 'status whitespace string', status: '   ' },
      { label: 'status string "0"', status: '0' },
      { label: 'status string "000"', status: '000' },
      { label: 'status string "099"', status: '099' },
      { label: 'status string "600"', status: '600' },
      { label: 'status string "200.5"', status: '200.5' },
      { label: 'status string "+200"', status: '+200' },
      { label: 'status string "-200"', status: '-200' },
      { label: 'status string "0200"', status: '0200' },
      { label: 'status string "200 OK"', status: '200 OK' },
      { label: 'status string "0xC8"', status: '0xC8' },
      { label: 'status string with LF', status: '200\n' },
      { label: 'status string with CR', status: '\r200' },
      { label: 'status string with TAB', status: '\t200' },
      { label: 'status string with NUL', status: '200\u0000' },
      { label: 'status string with lone high surrogate', status: '200\uD800' },
      { label: 'status string with lone low surrogate', status: '\uDC00200' },
      { label: 'status string with NBSP', status: '200\u00A0' },
      {
        label: 'status overlong padded string',
        status: `${' '.repeat(20)}200`,
      },
      // 1xx informational
      { label: 'status 100', status: 100 },
      { label: 'status 101', status: 101 },
      { label: 'status 199', status: 199 },
      { label: 'status string "100"', status: '100' },
      // 204 / 205 empty-body 2xx
      { label: 'status 204', status: 204 },
      { label: 'status 205', status: 205 },
      { label: 'status string "204"', status: '204' },
      { label: 'status string "205"', status: '205' },
      // 3xx redirects
      { label: 'status 300', status: 300 },
      { label: 'status 301', status: 301 },
      { label: 'status 302', status: 302 },
      { label: 'status 304', status: 304 },
      { label: 'status 307', status: 307 },
      { label: 'status 308', status: 308 },
      { label: 'status string "302"', status: '302' },
      // 4xx client/auth/rate-limit errors
      { label: 'status 400', status: 400 },
      { label: 'status 401', status: 401 },
      { label: 'status 403', status: 403 },
      { label: 'status 404', status: 404 },
      { label: 'status 406', status: 406 },
      { label: 'status 408', status: 408 },
      { label: 'status 429', status: 429 },
      { label: 'status 499', status: 499 },
      { label: 'status string "400"', status: '400' },
      { label: 'status string "401"', status: '401' },
      { label: 'status string "403"', status: '403' },
      { label: 'status string "404"', status: '404' },
      { label: 'status string "429"', status: '429' },
      // 5xx server errors
      { label: 'status 500', status: 500 },
      { label: 'status 502', status: 502 },
      { label: 'status 503', status: 503 },
      { label: 'status 504', status: 504 },
      { label: 'status 599', status: 599 },
      { label: 'status string "503"', status: '503' },
    ];

    await withStubIncrementalCache(async (trace) => {
      for (const tc of badStatuses) {
        // Test with both data: null and a valid row to ensure failure statuses
        // always fail closed regardless of payload.
        for (const [variant, data] of [
          ['data:null', null],
          ['data:row', validRow],
        ] as const) {
          setRateClientForTests(
            makeMarkdownPlaceClient(() => ({
              data,
              error: null,
              status: tc.status,
            }))
          );
          const res = await requestPlaceMarkdown(GET, 'katinat-fail-wave145');
          assert.equal(
            res.status,
            200,
            `${tc.label} (${variant}) must degrade gracefully to HTTP 200`
          );
          assert.equal(
            res.headers.get('cache-control'),
            'no-store',
            `${tc.label} (${variant}) must return Cache-Control: no-store`
          );
          const text = await res.text();
          assert.equal(
            text.includes('101 Dong Khoi'),
            false,
            `${tc.label} (${variant}) must not render unvalidated place detail address`
          );
          const cacheWrites = trace.sets.filter((entry) =>
            entry.cacheKey.includes('rate-markdown-place-detail')
          );
          assert.equal(
            cacheWrites.length,
            0,
            `${tc.label} (${variant}) must never write rate-markdown-place-detail to Data Cache`
          );
        }
      }
    });
  });

  it('rejects non-plain envelopes, hostile Proxies, and non-plain data payloads without poisoning Data Cache', async () => {
    const { setRateClientForTests } = await import('@/lib/rate-api');
    const { GET } = await import('../markdown/route');
    const validRow = makeValidPlaceDetailRow(PLACE_MASTER_ID_FAIL);

    const badEnvelopes: Array<{ label: string; response: () => unknown }> = [
      {
        label: 'Date envelope',
        response: () => attachEnvelopeProps(new Date()),
      },
      { label: 'Map envelope', response: () => attachEnvelopeProps(new Map()) },
      { label: 'Set envelope', response: () => attachEnvelopeProps(new Set()) },
      {
        label: 'RegExp envelope',
        response: () => attachEnvelopeProps(/place_details/),
      },
      {
        label: 'Error envelope',
        response: () => attachEnvelopeProps(new Error('not an envelope')),
      },
      {
        label: 'custom class envelope (null data)',
        response: () => new CustomEnvelopeClass(null, null, 200),
      },
      {
        label: 'custom class envelope (valid row data)',
        response: () => new CustomEnvelopeClass(validRow, null, 200),
      },
      {
        label: 'array envelope with own props',
        response: () => attachEnvelopeProps([]),
      },
      {
        label: 'delegated prototype envelope',
        response: () => Object.create({ data: null, error: null, status: 200 }),
      },
      {
        label: 'envelope with own __proto__ property',
        response: () =>
          makeOwnProtoRecord({ data: null, error: null, status: 200 }),
      },
      { label: 'revoked Proxy envelope', response: () => makeRevokedProxy() },
      {
        label: 'hostile Proxy envelope (throwing ownKeys)',
        response: () =>
          makeHostileOwnKeysProxy({ data: null, error: null, status: 200 }),
      },
      {
        label: 'hostile Proxy envelope (throwing getPrototypeOf)',
        response: () =>
          makeHostileGetProtoProxy({ data: null, error: null, status: 200 }),
      },
      {
        label: 'throwing getter on error',
        response: () =>
          makeThrowingGetter({ data: null, error: null, status: 200 }, 'error'),
      },
      {
        label: 'throwing getter on status',
        response: () =>
          makeThrowingGetter(
            { data: null, error: null, status: 200 },
            'status'
          ),
      },
      {
        label: 'throwing getter on data',
        response: () =>
          makeThrowingGetter({ data: null, error: null, status: 200 }, 'data'),
      },
      // Non-plain / hostile data payloads inside an otherwise plain 200 envelope
      {
        label: 'Date data payload',
        response: () => ({
          data: Object.assign(new Date(), validRow),
          error: null,
          status: 200,
        }),
      },
      {
        label: 'Map data payload',
        response: () => ({
          data: Object.assign(new Map(), validRow),
          error: null,
          status: 200,
        }),
      },
      {
        label: 'Set data payload',
        response: () => ({
          data: Object.assign(new Set(), validRow),
          error: null,
          status: 200,
        }),
      },
      {
        label: 'RegExp data payload',
        response: () => ({
          data: Object.assign(/row/, validRow),
          error: null,
          status: 200,
        }),
      },
      {
        label: 'Error data payload',
        response: () => ({
          data: Object.assign(new Error('row'), validRow),
          error: null,
          status: 200,
        }),
      },
      {
        label: 'custom class data payload',
        response: () => ({
          data: new CustomRowClass(validRow),
          error: null,
          status: 200,
        }),
      },
      {
        label: 'delegated prototype data payload',
        response: () => ({
          data: Object.create(validRow),
          error: null,
          status: 200,
        }),
      },
      {
        label: 'data payload with own __proto__ property',
        response: () => ({
          data: makeOwnProtoRecord(validRow),
          error: null,
          status: 200,
        }),
      },
      {
        label: 'hostile Proxy data payload (throwing ownKeys)',
        response: () => ({
          data: makeHostileOwnKeysProxy(validRow),
          error: null,
          status: 200,
        }),
      },
      {
        label: 'revoked Proxy data payload',
        response: () => ({
          data: makeRevokedProxy(),
          error: null,
          status: 200,
        }),
      },
    ];

    await withStubIncrementalCache(async (trace) => {
      for (const tc of badEnvelopes) {
        setRateClientForTests(makeMarkdownPlaceClient(() => tc.response()));
        const res = await requestPlaceMarkdown(GET, 'katinat-fail-wave145');
        assert.equal(
          res.status,
          200,
          `${tc.label} must degrade gracefully to HTTP 200`
        );
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          `${tc.label} must return Cache-Control: no-store`
        );
        const cacheWrites = trace.sets.filter((entry) =>
          entry.cacheKey.includes('rate-markdown-place-detail')
        );
        assert.equal(
          cacheWrites.length,
          0,
          `${tc.label} must never write rate-markdown-place-detail to Data Cache`
        );
      }
    });
  });

  it('fails closed on falsy non-null/non-undefined errors, hostile/control-char error messages, missing data, and data: undefined', async () => {
    const { setRateClientForTests } = await import('@/lib/rate-api');
    const { GET } = await import('../markdown/route');
    const validRow = makeValidPlaceDetailRow(PLACE_MASTER_ID_FAIL);

    const failureCases: Array<{ label: string; response: () => unknown }> = [
      // Falsy non-null/non-undefined error values
      {
        label: 'error: "" (empty string) with data: null',
        response: () => ({ data: null, error: '', status: 200 }),
      },
      {
        label: 'error: "" (empty string) with valid row',
        response: () => ({ data: validRow, error: '', status: 200 }),
      },
      {
        label: 'error: 0 with data: null',
        response: () => ({ data: null, error: 0, status: 200 }),
      },
      {
        label: 'error: -0 with data: null',
        response: () => ({ data: null, error: -0, status: 200 }),
      },
      {
        label: 'error: false with data: null',
        response: () => ({ data: null, error: false, status: 200 }),
      },
      {
        label: 'error: NaN with data: null',
        response: () => ({ data: null, error: Number.NaN, status: 200 }),
      },
      {
        label: 'error: 0n with data: null',
        response: () => ({ data: null, error: 0n, status: 200 }),
      },
      // Control characters, lone surrogates, and hostile error payloads
      {
        label: 'error object with control chars and lone surrogates',
        response: () => ({
          data: null,
          error: { message: 'DB\r\n\u0000\u001f\uD800error\uDC00details' },
          status: 500,
        }),
      },
      {
        label: 'error object with only control chars and lone surrogates',
        response: () => ({
          data: null,
          error: { message: '\r\n\t\u0000\uD800' },
          status: 500,
        }),
      },
      {
        label: 'string error with control chars and lone surrogates',
        response: () => ({
          data: null,
          error: 'timeout\u0007\uD800reset',
          status: 500,
        }),
      },
      {
        label: 'Error instance with control chars and lone surrogates',
        response: () => ({
          data: null,
          error: new Error('statement\r\n\uD800timeout'),
          status: 500,
        }),
      },
      {
        label: 'hostile Proxy Error payload (throwing ownKeys)',
        response: () => ({
          data: null,
          error: makeHostileOwnKeysProxy(new Error('proxy error')),
          status: 500,
        }),
      },
      {
        label: 'error object with throwing message getter',
        response: () => ({
          data: null,
          error: makeThrowingGetter({}, 'message'),
          status: 500,
        }),
      },
      {
        label: 'Date object as error',
        response: () => ({
          data: null,
          error: new Date(),
          status: 200,
        }),
      },
      // Missing own data property or data: undefined
      {
        label: 'missing own data property ({ error: null, status: 200 })',
        response: () => ({ error: null, status: 200 }),
      },
      {
        label:
          'missing own data property with omitted status ({ error: null })',
        response: () => ({ error: null }),
      },
      {
        label:
          'data: undefined ({ data: undefined, error: null, status: 200 })',
        response: () => ({ data: undefined, error: null, status: 200 }),
      },
      {
        label: 'data: undefined with omitted status',
        response: () => ({ data: undefined, error: null }),
      },
      {
        label: 'status only ({ status: 200 })',
        response: () => ({ status: 200 }),
      },
      {
        label: 'empty object ({})',
        response: () => ({}),
      },
    ];

    await withStubIncrementalCache(async (trace) => {
      for (const tc of failureCases) {
        setRateClientForTests(makeMarkdownPlaceClient(() => tc.response()));
        const res = await requestPlaceMarkdown(GET, 'katinat-fail-wave145');
        assert.equal(
          res.status,
          200,
          `${tc.label} must degrade gracefully to HTTP 200`
        );
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          `${tc.label} must return Cache-Control: no-store`
        );
        const body = await res.text();
        assert.equal(
          HAS_LONE_SURROGATE_RE.test(body),
          false,
          `${tc.label} response must not contain lone surrogates`
        );
        const cacheWrites = trace.sets.filter((entry) =>
          entry.cacheKey.includes('rate-markdown-place-detail')
        );
        assert.equal(
          cacheWrites.length,
          0,
          `${tc.label} must never write rate-markdown-place-detail to Data Cache`
        );
      }

      // Polluted Object.prototype.data must NOT satisfy missing own data property.
      const proto = Object.prototype as Record<string, unknown>;
      const prevDataDesc = Object.getOwnPropertyDescriptor(proto, 'data');
      try {
        proto.data = null;
        setRateClientForTests(
          makeMarkdownPlaceClient(() => ({ error: null, status: 200 }))
        );
        const res = await requestPlaceMarkdown(GET, 'katinat-fail-wave145');
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          'inherited Object.prototype.data must not satisfy own data requirement'
        );
        assert.equal(
          trace.sets.filter((e) =>
            e.cacheKey.includes('rate-markdown-place-detail')
          ).length,
          0
        );
      } finally {
        if (prevDataDesc) {
          Object.defineProperty(proto, 'data', prevDataDesc);
        } else {
          delete proto.data;
        }
      }

      // After all failures on katinat-fail-wave145, a healthy recovery populates the unpoisoned cache.
      setRateClientForTests(
        makeMarkdownPlaceClient(() => ({
          data: validRow,
          error: null,
          status: 200,
        }))
      );
      const recoveredRes = await requestPlaceMarkdown(
        GET,
        'katinat-fail-wave145'
      );
      assert.equal(recoveredRes.status, 200);
      assert.match(
        recoveredRes.headers.get('cache-control') ?? '',
        /public, s-maxage=300/
      );
      const recoveredBody = await recoveredRes.text();
      assert.match(recoveredBody, /101 Dong Khoi/);
      assert.ok(
        trace.sets.some(
          (entry) =>
            entry.cacheKey.includes('rate-markdown-place-detail') &&
            entry.value !== null
        ),
        'unpoisoned cache must store recovered place_details row'
      );
    });
  });

  it('caches genuine missing rows ({ data: null, error: null } with 200 or omitted status) and valid envelopes publicly', async () => {
    const { setRateClientForTests } = await import('@/lib/rate-api');
    const { GET } = await import('../markdown/route');

    await withStubIncrementalCache(async (trace) => {
      // 1. Genuine missing row with status: 200
      const before200 = trace.sets.length;
      setRateClientForTests(
        makeMarkdownPlaceClient(() => ({
          data: null,
          error: null,
          status: 200,
        }))
      );
      const res200 = await requestPlaceMarkdown(
        GET,
        'katinat-missing-200-wave145'
      );
      assert.equal(res200.status, 200);
      assert.match(
        res200.headers.get('cache-control') ?? '',
        /public, s-maxage=300/
      );
      assert.ok(
        trace.sets
          .slice(before200)
          .some(
            (e) =>
              e.cacheKey.includes('rate-markdown-place-detail') &&
              e.value === null
          ),
        'genuine { data: null, error: null, status: 200 } must cache null'
      );

      // 2. Genuine missing row with omitted status
      const beforeOmitted = trace.sets.length;
      setRateClientForTests(
        makeMarkdownPlaceClient(() => ({
          data: null,
          error: null,
        }))
      );
      const resOmitted = await requestPlaceMarkdown(
        GET,
        'katinat-missing-omitted-wave145'
      );
      assert.equal(resOmitted.status, 200);
      assert.match(
        resOmitted.headers.get('cache-control') ?? '',
        /public, s-maxage=300/
      );
      assert.ok(
        trace.sets
          .slice(beforeOmitted)
          .some(
            (e) =>
              e.cacheKey.includes('rate-markdown-place-detail') &&
              e.value === null
          ),
        'genuine { data: null, error: null } with omitted status must cache null'
      );

      // 3. Omitted status ignores polluted Object.prototype.status = 503
      const proto = Object.prototype as Record<string, unknown>;
      const prevStatusDesc = Object.getOwnPropertyDescriptor(proto, 'status');
      const beforeProto = trace.sets.length;
      try {
        proto.status = 503;
        setRateClientForTests(
          makeMarkdownPlaceClient(() => ({
            data: null,
            error: null,
          }))
        );
        const resProto = await requestPlaceMarkdown(
          GET,
          'katinat-missing-proto-wave145'
        );
        assert.equal(resProto.status, 200);
        assert.match(
          resProto.headers.get('cache-control') ?? '',
          /public, s-maxage=300/
        );
        assert.ok(
          trace.sets
            .slice(beforeProto)
            .some(
              (e) =>
                e.cacheKey.includes('rate-markdown-place-detail') &&
                e.value === null
            ),
          'omitted status must ignore polluted Object.prototype.status'
        );
      } finally {
        if (prevStatusDesc) {
          Object.defineProperty(proto, 'status', prevStatusDesc);
        } else {
          delete proto.status;
        }
      }

      // 4. Valid row with string status " 200 "
      setRateClientForTests(
        makeMarkdownPlaceClient(() => ({
          data: makeValidPlaceDetailRow(PLACE_MASTER_ID_STRING_200),
          error: null,
          status: ' 200 ',
        }))
      );
      const resStr200 = await requestPlaceMarkdown(
        GET,
        'katinat-string-200-wave145'
      );
      assert.equal(resStr200.status, 200);
      assert.match(
        resStr200.headers.get('cache-control') ?? '',
        /public, s-maxage=300/
      );
      assert.match(await resStr200.text(), /101 Dong Khoi/);

      // 5. Valid row with omitted status
      setRateClientForTests(
        makeMarkdownPlaceClient(() => ({
          data: makeValidPlaceDetailRow(PLACE_MASTER_ID_OMITTED_ROW),
          error: null,
        }))
      );
      const resOmittedRow = await requestPlaceMarkdown(
        GET,
        'katinat-omitted-row-wave145'
      );
      assert.equal(resOmittedRow.status, 200);
      assert.match(
        resOmittedRow.headers.get('cache-control') ?? '',
        /public, s-maxage=300/
      );
      assert.match(await resOmittedRow.text(), /101 Dong Khoi/);

      // 6. Valid row inside null-prototype plain envelope
      setRateClientForTests(
        makeMarkdownPlaceClient(() =>
          Object.assign(Object.create(null) as Record<string, unknown>, {
            data: makeValidPlaceDetailRow(PLACE_MASTER_ID_NULL_PROTO),
            error: null,
            status: 200,
          })
        )
      );
      const resNullProto = await requestPlaceMarkdown(
        GET,
        'katinat-null-proto-wave145'
      );
      assert.equal(resNullProto.status, 200);
      assert.match(
        resNullProto.headers.get('cache-control') ?? '',
        /public, s-maxage=300/
      );
      assert.match(await resNullProto.text(), /101 Dong Khoi/);
    });
  });
});
