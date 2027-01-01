import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { describe, it } from 'node:test';
import { RateDataUnavailableError, type MasterProduct } from '@/lib/rate-api';
import {
  GOOGLE_PLACES_DAILY_CAP_ENV,
  GOOGLE_PLACES_KEY_ENV,
  MAX_PLACES_JSON_BYTES,
  createGooglePlacesPhotoClient,
  createNodeFetch,
} from '../google-places-photos';
import {
  getCrossPlatformDealRadar,
  getCrossPlatformDealRadarWithStatus,
  type DealRadarSupabaseClient,
} from '../deals';
import { readMerchantBusinessClaimUncached } from '../business-claim';
import {
  getMasterProductPoints,
  type ProductPointsDeps,
} from '../product-points';

const PLACE_ID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const MASTER_ID = '22222222-2222-4222-8222-222222222222';
const ITEM_ID = '33333333-3333-4333-8333-333333333333';
const CAT_PHONES_ID = '44444444-4444-4444-8444-444444444444';

const PLACES_ENV = {
  [GOOGLE_PLACES_KEY_ENV]: 'test-key-wave122',
  [GOOGLE_PLACES_DAILY_CAP_ENV]: '20',
};

const OVERSIZED_CHUNK = 'x'.repeat(64 * 1024);

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${ms}ms waiting for ${label}`));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function makeThrowingProp(key: string): Record<string, unknown> {
  const obj: Record<string, unknown> = { data: [], error: null, status: 200 };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${key} exploded`);
    },
  });
  return obj;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') {
          revoke();
          return undefined;
        }
        return undefined;
      },
    }
  );
  return proxy;
}

function makeValidPointRow(id: string) {
  return {
    id,
    master_id: MASTER_ID,
    criterion_key: 'battery',
    kind: 'pro',
    label: 'Long battery life across daily use',
    support: 2.5,
    reviewer_count: 5,
    has_expert: true,
    first_seen: '2026-12-01T00:00:00Z',
    last_seen: '2026-12-10T00:00:00Z',
    method: 'ai',
    updated_at: '2026-12-15T00:00:00Z',
  };
}

function makeDealMaster(): MasterProduct {
  return {
    id: MASTER_ID,
    slug: 'wave122-phone-128gb',
    name: 'Wave122 Phone 128GB',
    brand: 'Acme',
    category_id: CAT_PHONES_ID,
    status: 'published',
    min_price: 10_000_000,
    max_price: 13_000_000,
    merchant_count: 2,
    entity_type: 'product',
    metadata: { category_slug: 'smartphones' },
  } as unknown as MasterProduct;
}

function makeUniversalChainClient(
  handler: (table: string, terminal: string, rangeFrom?: number) => unknown
) {
  return {
    from(table: string) {
      let lastRangeFrom: number | undefined;
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const m of [
        'select',
        'eq',
        'in',
        'gt',
        'gte',
        'lte',
        'is',
        'filter',
        'order',
      ]) {
        builder[m] = chain;
      }
      builder.limit = () => Promise.resolve(handler(table, 'limit'));
      builder.maybeSingle = () =>
        Promise.resolve(handler(table, 'maybeSingle'));
      builder.range = (from: number) => {
        lastRangeFrom = from;
        return Promise.resolve(handler(table, 'range', lastRangeFrom));
      };
      builder.then = (
        onFulfilled?: (v: unknown) => unknown,
        onRejected?: (e: unknown) => unknown
      ) =>
        Promise.resolve(handler(table, 'then', lastRangeFrom)).then(
          onFulfilled,
          onRejected
        );
      return builder;
    },
  };
}

describe('Wave 122: google-places-photos createNodeFetch oversized status preservation (DOS/Rate#5026)', () => {
  it('opens the exact expected breaker on oversized 429, 401/403, 502/503 and skips on oversized 404 (header and chunked)', async () => {
    const cases: Array<{
      readonly status: number;
      readonly mode: 'content-length' | 'chunked';
      readonly expectedOpenAtMs: number | null;
      readonly expectedClosedAtMs: number | null;
    }> = [
      // 429 -> BREAKER_QUOTA_MS (30 min)
      {
        status: 429,
        mode: 'content-length',
        expectedOpenAtMs: 29 * 60_000,
        expectedClosedAtMs: 30 * 60_000 + 1,
      },
      {
        status: 429,
        mode: 'chunked',
        expectedOpenAtMs: 29 * 60_000,
        expectedClosedAtMs: 30 * 60_000 + 1,
      },
      // 401 & 403 -> BREAKER_REFUSED_MS (15 min)
      {
        status: 401,
        mode: 'content-length',
        expectedOpenAtMs: 14 * 60_000,
        expectedClosedAtMs: 15 * 60_000 + 1,
      },
      {
        status: 403,
        mode: 'chunked',
        expectedOpenAtMs: 14 * 60_000,
        expectedClosedAtMs: 15 * 60_000 + 1,
      },
      // 502 & 503 -> BREAKER_OUTAGE_MS (60s)
      {
        status: 502,
        mode: 'content-length',
        expectedOpenAtMs: 59_000,
        expectedClosedAtMs: 60_000 + 1,
      },
      {
        status: 503,
        mode: 'chunked',
        expectedOpenAtMs: 59_000,
        expectedClosedAtMs: 60_000 + 1,
      },
      // 404 -> skip (breaker stays closed)
      {
        status: 404,
        mode: 'content-length',
        expectedOpenAtMs: null,
        expectedClosedAtMs: null,
      },
      {
        status: 404,
        mode: 'chunked',
        expectedOpenAtMs: null,
        expectedClosedAtMs: null,
      },
    ];

    const server = createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      const status = Number(parsed.searchParams.get('status') ?? '500');
      const mode = parsed.searchParams.get('mode') ?? 'chunked';
      const body =
        '{"error":"' + 'x'.repeat(MAX_PLACES_JSON_BYTES + 4096) + '"}';
      if (mode === 'content-length') {
        res.writeHead(status, {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
        });
        res.end(body);
        return;
      }
      res.writeHead(status, {
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
      });
      for (let i = 0; i < 6; i += 1) {
        res.write(OVERSIZED_CHUNK);
      }
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as { port: number };
    const nodeFetch = createNodeFetch();

    try {
      for (const tc of cases) {
        let nowMs = Date.parse('2026-12-26T00:00:00Z');
        const client = createGooglePlacesPhotoClient({
          env: PLACES_ENV,
          now: () => nowMs,
          fetchImpl: ((_input, init) =>
            nodeFetch(
              `http://127.0.0.1:${port}/v1/places/x?status=${tc.status}&mode=${tc.mode}`,
              init
            )) as typeof fetch,
        });

        const result = await withTimeout(
          client.fetchPlacePhotos(PLACE_ID, { count: 2 }),
          1_500,
          `oversized ${tc.status} (${tc.mode})`
        );
        assert.equal(result, null, `${tc.status} (${tc.mode}) returns null`);
        assert.equal(
          client.state().spentToday,
          1,
          `${tc.status} (${tc.mode}) refunds unissued photo calls`
        );

        if (tc.expectedOpenAtMs === null) {
          assert.equal(
            client.state().breakerOpen,
            false,
            `${tc.status} (${tc.mode}) keeps breaker closed`
          );
        } else {
          assert.equal(
            client.state().breakerOpen,
            true,
            `${tc.status} (${tc.mode}) opens breaker immediately`
          );
          nowMs += tc.expectedOpenAtMs;
          assert.equal(
            client.state().breakerOpen,
            true,
            `${tc.status} (${tc.mode}) stays open at +${tc.expectedOpenAtMs}ms`
          );
          nowMs += (tc.expectedClosedAtMs ?? 0) - tc.expectedOpenAtMs;
          assert.equal(
            client.state().breakerOpen,
            false,
            `${tc.status} (${tc.mode}) closes at +${tc.expectedClosedAtMs}ms`
          );
        }
      }
    } finally {
      server.close();
    }
  });

  it('rejects oversized 2xx (both Content-Length and chunked) without opening the outage breaker and short-circuits stalled oversized headers', async () => {
    const server = createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      const mode = parsed.searchParams.get('mode') ?? 'chunked';
      if (mode === 'stalled-header-200') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': String(MAX_PLACES_JSON_BYTES + 1024 * 1024),
        });
        res.write('{"partial":');
        return;
      }
      if (mode === 'stalled-header-429') {
        res.writeHead(429, {
          'content-type': 'application/json',
          'content-length': String(MAX_PLACES_JSON_BYTES + 1024 * 1024),
        });
        res.write('{"error":');
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
      });
      for (let i = 0; i < 6; i += 1) {
        res.write(OVERSIZED_CHUNK);
      }
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as { port: number };
    const nodeFetch = createNodeFetch();

    try {
      // Stalled 200 with oversized Content-Length must reject promptly and keep breaker closed
      const clientHeader200 = createGooglePlacesPhotoClient({
        env: PLACES_ENV,
        fetchImpl: ((_input, init) =>
          nodeFetch(
            `http://127.0.0.1:${port}/v1/places/x?mode=stalled-header-200`,
            init
          )) as typeof fetch,
      });
      assert.equal(
        await withTimeout(
          clientHeader200.fetchPlacePhotos(PLACE_ID, { count: 2 }),
          1_000,
          'stalled oversized 200 header'
        ),
        null
      );
      assert.equal(clientHeader200.state().breakerOpen, false);
      assert.equal(clientHeader200.state().spentToday, 1);

      // Chunked oversized 200 keeps breaker closed
      const clientChunked200 = createGooglePlacesPhotoClient({
        env: PLACES_ENV,
        fetchImpl: ((_input, init) =>
          nodeFetch(
            `http://127.0.0.1:${port}/v1/places/x?mode=chunked`,
            init
          )) as typeof fetch,
      });
      assert.equal(
        await withTimeout(
          clientChunked200.fetchPlacePhotos(PLACE_ID, { count: 2 }),
          1_000,
          'chunked oversized 200'
        ),
        null
      );
      assert.equal(clientChunked200.state().breakerOpen, false);
      assert.equal(clientChunked200.state().spentToday, 1);

      // Stalled 429 with oversized Content-Length resolves synthetic 429 promptly and opens quota breaker
      const res429 = await withTimeout(
        nodeFetch(
          `http://127.0.0.1:${port}/v1/places/x?mode=stalled-header-429`
        ),
        1_000,
        'stalled oversized 429 header'
      );
      assert.equal(res429.status, 429);
      assert.equal(await res429.text(), '');
    } finally {
      server.close();
    }
  });

  it('clamps invalid out-of-range oversized HTTP statuses to 502 and opens outage breaker', async () => {
    const rawServer = createNetServer((socket) => {
      socket.once('data', () => {
        socket.write(
          `HTTP/1.1 650 Weird\r\nContent-Length: ${MAX_PLACES_JSON_BYTES + 1024}\r\nConnection: close\r\n\r\n`
        );
      });
    });
    await new Promise<void>((resolve) =>
      rawServer.listen(0, '127.0.0.1', resolve)
    );
    const { port } = rawServer.address() as { port: number };
    const nodeFetch = createNodeFetch();

    try {
      const response = await withTimeout(
        nodeFetch(`http://127.0.0.1:${port}/v1/places/x`),
        1_000,
        'out-of-range 650 clamped to 502'
      );
      assert.equal(response.status, 502);

      let nowMs = Date.parse('2026-12-26T00:00:00Z');
      const client = createGooglePlacesPhotoClient({
        env: PLACES_ENV,
        now: () => nowMs,
        fetchImpl: ((_input, init) =>
          nodeFetch(
            `http://127.0.0.1:${port}/v1/places/x`,
            init
          )) as typeof fetch,
      });
      assert.equal(
        await withTimeout(
          client.fetchPlacePhotos(PLACE_ID, { count: 1 }),
          1_000,
          'out-of-range 650 opens outage breaker'
        ),
        null
      );
      assert.equal(client.state().breakerOpen, true);
      nowMs += 60_001;
      assert.equal(client.state().breakerOpen, false);
    } finally {
      rawServer.close();
    }
  });

  it('fails fast on redirect:error even when redirect declares an oversized Content-Length', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(302, {
        location: 'https://example.test/next',
        'content-length': String(MAX_PLACES_JSON_BYTES + 65536),
      });
      res.write('redirecting...');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as { port: number };
    const nodeFetch = createNodeFetch();
    try {
      await assert.rejects(
        () =>
          withTimeout(
            nodeFetch(`http://127.0.0.1:${port}/v1/places/x`, {
              redirect: 'error',
            }),
            1_000,
            'oversized 302 redirect:error'
          ),
        TypeError
      );
    } finally {
      server.close();
    }
  });
});

describe('Wave 122: deals.ts strict PostgREST envelope validation (DOS/Rate#5026)', () => {
  const badEnvelopes: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['string', '<html>503</html>'],
    ['array', []],
    ['Date', new Date()],
    ['inherited prototype', Object.create({ data: [], error: null })],
    ['revoked Proxy', makeRevokedProxy()],
    ['empty object {}', {}],
    ['status-only envelope', { status: 200 }],
    ['throwing status getter', makeThrowingProp('status')],
    ['throwing error getter', makeThrowingProp('error')],
    ['throwing data getter', makeThrowingProp('data')],
    ['status 0 without error', { data: [], error: null, status: 0 }],
    ['status 99', { data: [], error: null, status: 99 }],
    ['status 600', { data: [], error: null, status: 600 }],
    ['status NaN', { data: [], error: null, status: Number.NaN }],
    ['status float', { data: [], error: null, status: 200.5 }],
    ['status null', { data: [], error: null, status: null }],
    ['status empty string', { data: [], error: null, status: '' }],
    ['status non-numeric string', { data: [], error: null, status: 'ok' }],
    ['status string 099', { data: [], error: null, status: '099' }],
    ['status string 600', { data: [], error: null, status: '600' }],
    ['numeric 503 error-less', { data: [], error: null, status: 503 }],
    ['string "503" error-less', { data: [], error: null, status: '503' }],
    ['string " 502 " error-less', { data: [], error: null, status: ' 502 ' }],
    ['error-less 429', { data: [], error: null, status: 429 }],
    ['error-less 403', { data: [], error: null, status: 403 }],
    ['error-less 401', { data: [], error: null, status: 401 }],
    ['error-less 400', { data: [], error: null, status: 400 }],
    ['error-less 404', { data: [], error: null, status: 404 }],
    ['string "429" error-less', { data: [], error: null, status: '429' }],
    ['non-array data null', { data: null, error: null, status: 200 }],
    ['non-array data object', { data: {}, error: null, status: 200 }],
    ['missing data key', { error: null, status: 200 }],
  ];

  it('throws RateDataUnavailableError on malformed, empty, throwing, invalid-status, string-503, and error-less 4xx envelopes', async () => {
    for (const [label, envelope] of badEnvelopes) {
      const client: DealRadarSupabaseClient = {
        rpc: async () => envelope,
        from: () => ({
          select: () => ({
            eq: () => ({
              gte: () => ({
                order: () => ({
                  limit: async () => envelope,
                }),
              }),
            }),
          }),
        }),
      };

      await assert.rejects(
        () =>
          getCrossPlatformDealRadar(
            { limit: 10 },
            {
              client,
              getCategorySlugById: async () =>
                new Map([[CAT_PHONES_ID, 'smartphones']]),
            }
          ),
        RateDataUnavailableError,
        `deals.ts must throw RateDataUnavailableError for ${label}`
      );
    }
  });

  it('never falls back or treats >= 500 (numeric or string) paired with missing-schema / PGRST103 codes as non-errors', async () => {
    // 1. search_master_products RPC returning string "503" with PGRST202 must throw, NOT fall back to .from()
    let fromMasterCalled = false;
    const rpc503Client: DealRadarSupabaseClient = {
      rpc: async () => ({
        data: null,
        error: { code: 'PGRST202', message: 'schema cache reload' },
        status: '503',
      }),
      from: (table: string) => {
        if (table === 'master_products') fromMasterCalled = true;
        return makeUniversalChainClient(() => ({ data: [], error: null })).from(
          table
        );
      },
    };
    await assert.rejects(
      () =>
        getCrossPlatformDealRadar(
          { limit: 10 },
          {
            client: rpc503Client,
            getCategorySlugById: async () =>
              new Map([[CAT_PHONES_ID, 'smartphones']]),
          }
        ),
      RateDataUnavailableError
    );
    assert.equal(fromMasterCalled, false);

    // 2. get_merchant_bait_report_summary RPC returning "503" + PGRST202 must throw, NOT ignore
    const bait503Client: DealRadarSupabaseClient = {
      rpc: async (fn: string) => {
        if (fn === 'search_master_products') {
          return { data: [makeDealMaster()], error: null, status: '200' };
        }
        return {
          data: null,
          error: { code: 'PGRST202', message: 'outage' },
          status: '503',
        };
      },
      from: makeUniversalChainClient((table) => {
        if (table === 'v_products_with_merchant_trust') {
          return {
            data: [
              {
                cluster_id: MASTER_ID,
                id: 'o-1',
                platform: 'shopee',
                price_current: 10_000_000,
                url: 'https://shop.example.test/1',
                merchant_id: MERCHANT_ID,
                merchant_name: 'Shop 1',
                merchant_is_official: true,
              },
            ],
            error: null,
            status: 200,
          };
        }
        return { data: [], error: null, status: 200 };
      }).from,
    };
    await assert.rejects(
      () =>
        getCrossPlatformDealRadar(
          { limit: 10 },
          {
            client: bait503Client,
            getCategorySlugById: async () =>
              new Map([[CAT_PHONES_ID, 'smartphones']]),
          }
        ),
      RateDataUnavailableError
    );

    // 3. Paged offers query returning "503" + PGRST103 on page 2 must throw, NOT end pagination cleanly
    const page1Rows = Array.from({ length: 1000 }, (_, i) => ({
      cluster_id: MASTER_ID,
      id: `o-${i}`,
      platform: 'shopee',
      price_current: 10_000_000 + i,
      url: `https://shop.example.test/${i}`,
      merchant_id: MERCHANT_ID,
      merchant_name: 'Shop 1',
      merchant_is_official: true,
    }));
    const paged503Client: DealRadarSupabaseClient = {
      rpc: async (fn: string) =>
        fn === 'search_master_products'
          ? { data: [makeDealMaster()], error: null, status: 200 }
          : { data: [], error: null, status: 200 },
      from: makeUniversalChainClient((table, _terminal, fromOffset) => {
        if (table === 'v_products_with_merchant_trust') {
          if ((fromOffset ?? 0) === 0) {
            return { data: page1Rows, error: null, status: 200 };
          }
          return {
            data: null,
            error: { code: 'PGRST103', message: 'outage' },
            status: '503',
          };
        }
        return { data: [], error: null, status: 200 };
      }).from,
    };
    await assert.rejects(
      () =>
        getCrossPlatformDealRadar(
          { limit: 10 },
          {
            client: paged503Client,
            getCategorySlugById: async () =>
              new Map([[CAT_PHONES_ID, 'smartphones']]),
          }
        ),
      RateDataUnavailableError
    );

    // 4. Item links returning "503" + PGRST205 or error-less 404 must mark itemLinksDegraded = true
    for (const badLinksEnvelope of [
      {
        data: null,
        error: { code: 'PGRST205', message: 'outage' },
        status: '503',
      },
      { data: [], error: null, status: 404 },
      { data: [], error: null, status: 429 },
    ]) {
      const linksClient: DealRadarSupabaseClient = {
        rpc: async (fn: string) =>
          fn === 'search_master_products'
            ? { data: [makeDealMaster()], error: null, status: 200 }
            : { data: [], error: null, status: 200 },
        from: makeUniversalChainClient((table) => {
          if (table === 'master_products') {
            return badLinksEnvelope;
          }
          return { data: [], error: null, status: 200 };
        }).from,
      };
      const withStatus = await getCrossPlatformDealRadarWithStatus(
        { limit: 10 },
        {
          client: linksClient,
          getCategorySlugById: async () =>
            new Map([[CAT_PHONES_ID, 'smartphones']]),
        }
      );
      assert.equal(withStatus.itemLinksDegraded, true);
      assert.equal(withStatus.degraded, true);
    }
  });
});

describe('Wave 122: business-claim.ts strict PostgREST envelope validation (DOS/Rate#5026)', () => {
  it('throws RateDataUnavailableError on malformed, empty, throwing, invalid-status, string-503, and error-less 4xx envelopes', async () => {
    const badEnvelopes: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['string', '<html>503</html>'],
      ['array', []],
      ['Date', new Date()],
      ['inherited prototype', Object.create({ data: [], error: null })],
      ['revoked Proxy', makeRevokedProxy()],
      ['empty object {}', {}],
      ['status-only envelope', { status: 200 }],
      ['throwing status getter', makeThrowingProp('status')],
      ['throwing error getter', makeThrowingProp('error')],
      ['throwing data getter', makeThrowingProp('data')],
      ['status 0 without error', { data: [], error: null, status: 0 }],
      [
        'status 0 with network error',
        { data: null, error: { message: 'fetch failed' }, status: 0 },
      ],
      ['status 99', { data: [], error: null, status: 99 }],
      ['status 600', { data: [], error: null, status: 600 }],
      ['status NaN', { data: [], error: null, status: Number.NaN }],
      ['status float', { data: [], error: null, status: 200.5 }],
      ['status null', { data: [], error: null, status: null }],
      ['status empty string', { data: [], error: null, status: '' }],
      ['status non-numeric string', { data: [], error: null, status: 'bad' }],
      ['status string 099', { data: [], error: null, status: '099' }],
      ['status string 600', { data: [], error: null, status: '600' }],
      ['numeric 503 error-less', { data: [], error: null, status: 503 }],
      ['string "503" error-less', { data: [], error: null, status: '503' }],
      ['string " 502 " error-less', { data: [], error: null, status: ' 502 ' }],
      [
        'string "503" with error',
        {
          data: null,
          error: { code: 'PGRST205', message: 'outage' },
          status: '503',
        },
      ],
      ['error-less 429', { data: [], error: null, status: 429 }],
      ['error-less 403', { data: [], error: null, status: 403 }],
      ['error-less 401', { data: [], error: null, status: 401 }],
      ['error-less 400', { data: [], error: null, status: 400 }],
      ['error-less 404', { data: [], error: null, status: 404 }],
      ['string "429" error-less', { data: [], error: null, status: '429' }],
      [
        'explicit DB error',
        { data: null, error: { message: 'timeout' }, status: 400 },
      ],
      ['non-array data null', { data: null, error: null, status: 200 }],
      ['malformed row [null]', { data: [null], error: null, status: 200 }],
      ['missing data key', { error: null, status: 200 }],
    ];

    const validAdmin = makeUniversalChainClient(() => ({
      data: [
        {
          id: '71487148-7148-4148-8148-714871487148',
          status: 'verified',
          verified_at: '2026-12-25T00:00:00Z',
          updated_at: '2026-12-26T00:00:00Z',
        },
      ],
      error: null,
      status: 200,
    }));

    for (const [label, envelope] of badEnvelopes) {
      const client = makeUniversalChainClient(() => envelope);
      await assert.rejects(
        () =>
          readMerchantBusinessClaimUncached(MERCHANT_ID, {
            adminClient: validAdmin,
            client,
          }),
        RateDataUnavailableError,
        `business-claim.ts must throw RateDataUnavailableError for ${label}`
      );
    }

    // Valid envelopes with numeric or string "200" or omitted status still succeed
    for (const validEmpty of [
      { data: [], error: null },
      { data: [], error: null, status: 200 },
      { data: [], error: null, status: '200' },
    ]) {
      const adminClient = makeUniversalChainClient(() => validEmpty);
      const client = makeUniversalChainClient(() => validEmpty);
      assert.equal(
        await readMerchantBusinessClaimUncached(MERCHANT_ID, {
          adminClient,
          client,
        }),
        null
      );
    }

    const claimedClient = makeUniversalChainClient(() => ({
      data: [
        {
          claim_id: '71487148-7148-4148-8148-714871487148',
          status: 'active',
          tier: 'pro',
          verified_badge: true,
          updated_at: '2026-12-26T00:00:00Z',
        },
      ],
      error: null,
      status: '200',
    }));
    assert.deepEqual(
      await readMerchantBusinessClaimUncached(MERCHANT_ID, {
        adminClient: validAdmin,
        client: claimedClient,
      }),
      {
        claimed: true,
        tier: 'pro',
        updatedAt: '2026-12-26T00:00:00Z',
      }
    );
  });
});

describe('Wave 122: product-points.ts strict PostgREST envelope validation (DOS/Rate#5026)', () => {
  it('throws RateDataUnavailableError on malformed, empty, throwing, invalid-status, string-503, and error-less 4xx envelopes', async () => {
    const badEnvelopes: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['string', '<html>503</html>'],
      ['array', []],
      ['Date', new Date()],
      ['inherited prototype', Object.create({ data: [], error: null })],
      ['revoked Proxy', makeRevokedProxy()],
      ['empty object {}', {}],
      ['status-only envelope', { status: 200 }],
      ['count-only envelope', { count: 0 }],
      ['throwing status getter', makeThrowingProp('status')],
      ['throwing error getter', makeThrowingProp('error')],
      ['throwing data getter', makeThrowingProp('data')],
      ['throwing count getter', makeThrowingProp('count')],
      ['status 0 without error', { data: [], error: null, status: 0 }],
      ['status 99', { data: [], error: null, status: 99 }],
      ['status 600', { data: [], error: null, status: 600 }],
      ['status NaN', { data: [], error: null, status: Number.NaN }],
      ['status float', { data: [], error: null, status: 200.5 }],
      ['status null', { data: [], error: null, status: null }],
      ['status empty string', { data: [], error: null, status: '' }],
      ['status non-numeric string', { data: [], error: null, status: 'bad' }],
      ['status string 099', { data: [], error: null, status: '099' }],
      ['status string 600', { data: [], error: null, status: '600' }],
      ['numeric 503 error-less', { data: [], error: null, status: 503 }],
      ['string "503" error-less', { data: [], error: null, status: '503' }],
      ['string " 502 " error-less', { data: [], error: null, status: ' 502 ' }],
      ['error-less 429', { data: [], error: null, status: 429 }],
      ['error-less 403', { data: [], error: null, status: 403 }],
      ['error-less 401', { data: [], error: null, status: 401 }],
      ['error-less 400', { data: [], error: null, status: 400 }],
      ['error-less 404', { data: [], error: null, status: 404 }],
      ['string "429" error-less', { data: [], error: null, status: '429' }],
      ['non-array data null', { data: null, error: null, status: 200 }],
      ['malformed row [null]', { data: [null], error: null, status: 200 }],
      ['missing data key', { error: null, status: 200 }],
    ];

    for (const [label, envelope] of badEnvelopes) {
      const client = makeUniversalChainClient(
        () => envelope
      ) as unknown as NonNullable<ProductPointsDeps['client']>;
      await assert.rejects(
        () =>
          getMasterProductPoints(MASTER_ID, 'smartphones', null, { client }),
        RateDataUnavailableError,
        `product-points.ts must throw RateDataUnavailableError for ${label}`
      );
    }
  });

  it('rejects string "503" + missing-schema code, error-less 404/429 on master_products and item-direct reviews, and string "503" + PGRST103 on page 2', async () => {
    // 1. master_products lookup returning string "503" + 42703 or error-less 404/429 must throw
    for (const badMasterEnvelope of [
      {
        data: null,
        error: { code: '42703', message: 'column missing' },
        status: '503',
      },
      {
        data: null,
        error: { code: '42703', status: '503', message: 'column missing' },
      },
      { data: null, error: null, status: 404 },
      { data: null, error: null, status: 429 },
      { error: null, status: 200 },
      {},
      makeThrowingProp('status'),
    ]) {
      const client = makeUniversalChainClient((table) => {
        if (table === 'product_points') {
          return {
            data: [makeValidPointRow('pt-1')],
            error: null,
            status: '200',
            count: 1,
          };
        }
        if (table === 'master_products') {
          return badMasterEnvelope;
        }
        return { data: [], error: null, status: 200, count: 0 };
      }) as unknown as NonNullable<ProductPointsDeps['client']>;

      await assert.rejects(
        () =>
          getMasterProductPoints(MASTER_ID, 'smartphones', null, { client }),
        RateDataUnavailableError
      );
    }

    // 2. item-direct reviews (ignoreMissingSchema: true) returning "503" + 42703 or error-less 404/429 must throw
    for (const badItemDirectEnvelope of [
      {
        data: null,
        error: { code: '42703', message: 'column missing' },
        status: '503',
      },
      { data: [], error: null, status: 404 },
      { data: [], error: null, status: 429 },
      { data: [], error: null, status: '503' },
    ]) {
      let reviewsCalls = 0;
      const client = makeUniversalChainClient((table) => {
        if (table === 'product_points') {
          return {
            data: [makeValidPointRow('pt-1')],
            error: null,
            status: 200,
            count: 1,
          };
        }
        if (table === 'reviews') {
          reviewsCalls += 1;
          if (reviewsCalls === 1) {
            return { data: [], error: null, status: 200, count: 0 };
          }
          return badItemDirectEnvelope;
        }
        return { data: [], error: null, status: 200, count: 0 };
      }) as unknown as NonNullable<ProductPointsDeps['client']>;

      await assert.rejects(
        () =>
          getMasterProductPoints(MASTER_ID, 'smartphones', ITEM_ID, { client }),
        RateDataUnavailableError
      );
    }

    // 3. Page 2 returning string "503" + PGRST103 must throw, NOT terminate pagination cleanly
    const page1Points = Array.from({ length: 1000 }, (_, i) =>
      makeValidPointRow(`pt-${i}`)
    );
    const pagedClient = makeUniversalChainClient((table, _terminal, from) => {
      if (table === 'product_points') {
        if ((from ?? 0) === 0) {
          return { data: page1Points, error: null, status: 200, count: 2000 };
        }
        return {
          data: null,
          error: { code: 'PGRST103', message: 'range error during outage' },
          status: '503',
        };
      }
      return { data: [], error: null, status: 200, count: 0 };
    }) as unknown as NonNullable<ProductPointsDeps['client']>;

    await assert.rejects(
      () =>
        getMasterProductPoints(MASTER_ID, 'smartphones', ITEM_ID, {
          client: pagedClient,
        }),
      RateDataUnavailableError
    );

    // 4. Genuine missing-schema error (42703 on status 400) on item-direct reviews still degrades cleanly
    let okReviewCalls = 0;
    const missingSchemaClient = makeUniversalChainClient((table) => {
      if (table === 'product_points') {
        return {
          data: [makeValidPointRow('pt-1')],
          error: null,
          status: '200',
          count: 1,
        };
      }
      if (table === 'reviews') {
        okReviewCalls += 1;
        if (okReviewCalls === 1) {
          return { data: [], error: null, status: 200, count: 0 };
        }
        return {
          data: null,
          error: {
            code: '42703',
            message: 'column reviews.item_id does not exist',
          },
          status: 400,
        };
      }
      return { data: [], error: null, status: 200, count: 0 };
    }) as unknown as NonNullable<ProductPointsDeps['client']>;

    const okResult = await getMasterProductPoints(
      MASTER_ID,
      'smartphones',
      ITEM_ID,
      { client: missingSchemaClient }
    );
    assert.equal(okResult.rows.length, 1);
    assert.equal(okResult.reviewCount, 0);
  });
});
