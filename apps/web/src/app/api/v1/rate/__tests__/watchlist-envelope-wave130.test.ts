/**
 * Wave 130 regression tests for /api/v1/rate/watchlist (DOS/Rate#5138):
 * - POST /api/v1/rate/watchlist fails closed (502/503, Cache-Control: private, no-store)
 *   on error-less outage/non-2xx/204/invalid statuses, gateway outages (0/429/502/503/504)
 *   even with spoofed SQLSTATE or PGRST202 codes, non-plain/null data, malformed/revoked-Proxy
 *   envelopes, throwing getters, and throwing RPC calls.
 * - POST preserves 200 persistedInCloud: false ONLY on genuine missing-RPC (PGRST202)
 *   with non-outage status (404, 400, or omitted), preserves 200 persistedInCloud: true
 *   with plain-record data on valid 2xx/omitted status, and preserves deliberate Postgres
 *   RAISE EXCEPTION rejections (22023/42501/54000/P0002) with Retry-After: 60 and
 *   code: 'RATE_LIMITED' on 429.
 * - GET /api/v1/rate/watchlist marks 204/205/1xx/3xx/4xx/5xx/0/invalid category lookup
 *   statuses as degraded and responds with Cache-Control: no-store instead of s-maxage=30.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const GOOD_TOKEN = 'valid-wave130-watchlist-token';
const USER = {
  id: '11111111-2222-4333-8444-555555555138',
  email: 'watcher@rate.test',
};

const CACHED_CATEGORY_ID = '77777777-8888-4777-8666-555555555130';
const UNLISTED_CATEGORY_ID = '77777777-8888-4777-8666-555555555138';
const RETAIL_MASTER_ID = '99999999-8888-4777-8666-555555555138';
const RETAIL_SLUG = 'apple-iphone-16-128gb';
const ITEM_ID = '55555555-8888-4777-8666-111111115138';
const ITEM_SLUG = 'apple-iphone-16-single-size';

const PostgrestBuilderProto = Object.getPrototypeOf(
  Object.getPrototypeOf(
    createClient(SUPABASE_URL, ANON_KEY)
      .schema('rate')
      .from('categories')
      .select('slug')
  )
) as {
  then: (
    onfulfilled?: ((value: unknown) => unknown) | null,
    onrejected?: ((reason: unknown) => unknown) | null
  ) => Promise<unknown>;
};

const ORIGINAL_POSTGREST_THEN = PostgrestBuilderProto.then;

type EnvelopeOverride =
  | { readonly kind: 'passthrough' }
  | { readonly kind: 'resolve'; readonly value: unknown }
  | { readonly kind: 'reject'; readonly reason: unknown };

let rpcEnvelopeOverride: (() => EnvelopeOverride) | null = null;
let categoryLookupEnvelopeOverride: (() => EnvelopeOverride) | null = null;
let rpcFetchResponder: () => Response = () =>
  jsonResponse(200, { id: 'alert-wave130', target_price: 19_000_000 });
let categorySingleFetchResponder: () => Response = () =>
  jsonResponse(200, { slug: 'smartphones' });

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function assertPrivateNoStore(res: Response, label: string): void {
  const header = res.headers.get('cache-control');
  assert.ok(header, `${label}: expected Cache-Control header`);
  const directives = header
    .toLowerCase()
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  assert.ok(
    directives.includes('private'),
    `${label}: expected private in Cache-Control, got "${header}"`
  );
  assert.ok(
    directives.includes('no-store'),
    `${label}: expected no-store in Cache-Control, got "${header}"`
  );
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
}

function makePostRequest(
  body: Record<string, unknown> = {
    slug: RETAIL_SLUG,
    targetPrice: 19_000_000,
    locale: 'vi',
  }
): NextRequest {
  return new NextRequest('https://rate.vn/api/v1/rate/watchlist', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${GOOD_TOKEN}`,
    },
    body: JSON.stringify(body),
  });
}

function makeGetRequest(slug: string = ITEM_SLUG): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/watchlist?slugs=${encodeURIComponent(slug)}`
  );
}

function createStubFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const parsedUrl = new URL(urlStr);
    const { pathname, searchParams } = parsedUrl;
    const offset = Number(searchParams.get('offset') ?? 0);
    if (offset > 0) {
      return jsonResponse(200, []);
    }
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    if (pathname === '/auth/v1/user') {
      return headers.authorization === `Bearer ${GOOD_TOKEN}`
        ? jsonResponse(200, {
            ...USER,
            aud: 'authenticated',
            role: 'authenticated',
          })
        : jsonResponse(401, { code: 401, msg: 'invalid JWT' });
    }

    if (pathname === '/rest/v1/rpc/upsert_price_alert') {
      return rpcFetchResponder();
    }

    if (pathname === '/rest/v1/categories') {
      const idFilter = searchParams.get('id');
      if (idFilter === `eq.${UNLISTED_CATEGORY_ID}`) {
        return categorySingleFetchResponder();
      }
      return jsonResponse(200, [{ id: CACHED_CATEGORY_ID, slug: 'laptops' }]);
    }

    if (pathname === '/rest/v1/items') {
      const slugFilter = searchParams.get('slug');
      if (slugFilter === `eq.${ITEM_SLUG}`) {
        const itemRow = {
          id: ITEM_ID,
          item_key: 'apple:iphone-16-single',
          slug: ITEM_SLUG,
          name: 'Apple iPhone 16',
          brand: 'Apple',
          model: 'iPhone 16',
          category_id: UNLISTED_CATEGORY_ID,
          default_variant_id: RETAIL_MASTER_ID,
          min_price: 20_000_000,
          max_price: 22_000_000,
          price_variant_count: 1,
          merchant_count: 2,
          listing_count: 2,
          unknown_variant_listing_count: 0,
          status: 'published',
        };
        return jsonResponse(
          200,
          headers.accept?.includes('application/vnd.pgrst.object+json')
            ? itemRow
            : [itemRow]
        );
      }
      return jsonResponse(
        200,
        headers.accept?.includes('application/vnd.pgrst.object+json')
          ? null
          : []
      );
    }

    if (pathname === '/rest/v1/master_products') {
      const slugFilter = searchParams.get('slug');
      const itemIdFilter = searchParams.get('item_id');
      if (itemIdFilter === `eq.${ITEM_ID}`) {
        return jsonResponse(200, [
          {
            id: RETAIL_MASTER_ID,
            item_id: ITEM_ID,
            slug: RETAIL_SLUG,
            name: 'Apple iPhone 16 128GB',
            variant_key: '128gb',
            variant_name: '128GB',
            storage_gb: 128,
            min_price: 20_000_000,
            max_price: 22_000_000,
            merchant_count: 2,
            status: 'published',
          },
        ]);
      }
      if (slugFilter === `eq.${RETAIL_SLUG}`) {
        return jsonResponse(200, [
          {
            id: RETAIL_MASTER_ID,
            category_id: CACHED_CATEGORY_ID,
            slug: RETAIL_SLUG,
            name: 'Apple iPhone 16 128GB',
            brand: 'Apple',
            entity_type: 'product',
            status: 'published',
            min_price: 20_000_000,
            max_price: 22_000_000,
            merchant_count: 2,
            metadata: { category_slug: 'smartphones' },
            specifications: {},
            key_specs: {},
          },
        ]);
      }
      return jsonResponse(200, []);
    }

    if (pathname === '/rest/v1/merchant_listings') {
      return jsonResponse(200, [
        {
          id: 'offer-wave130',
          master_product_id: RETAIL_MASTER_ID,
          platform: 'shopee',
          merchant_name: 'Shopee Mall',
          price: 20_500_000,
          in_stock: true,
          url: 'https://shopee.vn/iphone-16',
        },
      ]);
    }

    return jsonResponse(200, []);
  }) as typeof fetch;
}

async function withPollutedObjectPrototype<T>(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<T>
): Promise<T> {
  const keys = Object.keys(entries);
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    previous.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, entries[key]!);
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const prev = previous.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

describe('Watchlist RPC & category lookup envelope hardening (Wave 130, DOS/Rate#5138)', () => {
  let prevFetch: typeof fetch;
  let prevSupabaseUrl: string | undefined;
  let prevAnonKey: string | undefined;
  let prevItemModel: string | undefined;

  beforeEach(() => {
    prevFetch = globalThis.fetch;
    prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    prevAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    prevItemModel = process.env.RATE_ITEM_MODEL;

    process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
    process.env.RATE_ITEM_MODEL = '1';

    rpcEnvelopeOverride = null;
    categoryLookupEnvelopeOverride = null;
    rpcFetchResponder = () =>
      jsonResponse(200, { id: 'alert-wave130', target_price: 19_000_000 });
    categorySingleFetchResponder = () =>
      jsonResponse(200, { slug: 'smartphones' });

    globalThis.fetch = createStubFetch();

    PostgrestBuilderProto.then = function patchedThen(
      this: { url?: URL },
      onfulfilled?: ((value: unknown) => unknown) | null,
      onrejected?: ((reason: unknown) => unknown) | null
    ) {
      const url = this?.url;
      if (
        url &&
        url.pathname.endsWith('/rest/v1/rpc/upsert_price_alert') &&
        rpcEnvelopeOverride
      ) {
        const override = rpcEnvelopeOverride();
        if (override.kind === 'resolve') {
          return Promise.resolve(override.value).then(onfulfilled, onrejected);
        }
        if (override.kind === 'reject') {
          return Promise.reject(override.reason).then(onfulfilled, onrejected);
        }
      }
      if (
        url &&
        url.pathname.endsWith('/rest/v1/categories') &&
        url.searchParams.get('id') === `eq.${UNLISTED_CATEGORY_ID}` &&
        categoryLookupEnvelopeOverride
      ) {
        const override = categoryLookupEnvelopeOverride();
        if (override.kind === 'resolve') {
          return Promise.resolve(override.value).then(onfulfilled, onrejected);
        }
        if (override.kind === 'reject') {
          return Promise.reject(override.reason).then(onfulfilled, onrejected);
        }
      }
      return ORIGINAL_POSTGREST_THEN.call(this, onfulfilled, onrejected);
    };
  });

  afterEach(() => {
    PostgrestBuilderProto.then = ORIGINAL_POSTGREST_THEN;
    globalThis.fetch = prevFetch;
    if (prevSupabaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupabaseUrl;
    }
    if (prevAnonKey === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnonKey;
    }
    if (prevItemModel === undefined) {
      delete process.env.RATE_ITEM_MODEL;
    } else {
      process.env.RATE_ITEM_MODEL = prevItemModel;
    }
  });

  it('POST fails closed on error-less outage/non-2xx/204/205 statuses (never 200 persistedInCloud)', async () => {
    const { POST } = await import('../watchlist/route');

    await withQuietConsole(async () => {
      const cases: ReadonlyArray<{
        readonly status: number;
        readonly expectedHttp: number;
        readonly expectedCode: string;
        readonly data: unknown;
      }> = [
        {
          status: 0,
          expectedHttp: 503,
          expectedCode: 'SERVICE_UNAVAILABLE',
          data: null,
        },
        {
          status: 100,
          expectedHttp: 502,
          expectedCode: 'PERSIST_FAILED',
          data: { id: 'alert-1' },
        },
        {
          status: 204,
          expectedHttp: 502,
          expectedCode: 'PERSIST_FAILED',
          data: { id: 'alert-1' },
        },
        {
          status: 205,
          expectedHttp: 502,
          expectedCode: 'PERSIST_FAILED',
          data: { id: 'alert-1' },
        },
        {
          status: 302,
          expectedHttp: 502,
          expectedCode: 'PERSIST_FAILED',
          data: { id: 'alert-1' },
        },
        {
          status: 304,
          expectedHttp: 502,
          expectedCode: 'PERSIST_FAILED',
          data: null,
        },
        {
          status: 400,
          expectedHttp: 502,
          expectedCode: 'PERSIST_FAILED',
          data: { id: 'alert-1' },
        },
        {
          status: 404,
          expectedHttp: 502,
          expectedCode: 'PERSIST_FAILED',
          data: null,
        },
        {
          status: 429,
          expectedHttp: 503,
          expectedCode: 'SERVICE_UNAVAILABLE',
          data: null,
        },
        {
          status: 500,
          expectedHttp: 502,
          expectedCode: 'PERSIST_FAILED',
          data: null,
        },
        {
          status: 502,
          expectedHttp: 503,
          expectedCode: 'SERVICE_UNAVAILABLE',
          data: null,
        },
        {
          status: 503,
          expectedHttp: 503,
          expectedCode: 'SERVICE_UNAVAILABLE',
          data: { id: 'alert-1' },
        },
        {
          status: 504,
          expectedHttp: 503,
          expectedCode: 'SERVICE_UNAVAILABLE',
          data: null,
        },
      ];

      for (const tc of cases) {
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: { data: tc.data, error: null, status: tc.status },
        });
        const res = await POST(makePostRequest());
        assert.equal(
          res.status,
          tc.expectedHttp,
          `error-less status ${tc.status} must return ${tc.expectedHttp}`
        );
        assertPrivateNoStore(res, `POST error-less status ${tc.status}`);
        const body = (await res.json()) as {
          ok: boolean;
          code?: string;
          persistedInCloud?: boolean;
        };
        assert.equal(body.ok, false);
        assert.equal(body.code, tc.expectedCode);
        assert.equal(body.persistedInCloud, undefined);
      }

      // Also verify real HTTP 204 via fetch stub (postgrest-js produces error: null, status: 204).
      rpcEnvelopeOverride = null;
      rpcFetchResponder = () => new Response(null, { status: 204 });
      const real204 = await POST(makePostRequest());
      assert.equal(real204.status, 502);
      assertPrivateNoStore(real204, 'POST real HTTP 204');
      assert.equal(
        ((await real204.json()) as { code?: string }).code,
        'PERSIST_FAILED'
      );
    });
  });

  it('POST rejects invalid status types, -0, NaN, floats, and out-of-range numbers', async () => {
    const { POST } = await import('../watchlist/route');

    await withQuietConsole(async () => {
      const badStatuses: unknown[] = [
        -0,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        200.5,
        99,
        600,
        -1,
        '200',
        'ok',
        null,
        true,
        {},
        [],
      ];

      for (const badStatus of badStatuses) {
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: {
            data: { id: 'alert-bad-status' },
            error: null,
            status: badStatus,
          },
        });
        const res = await POST(makePostRequest());
        assert.equal(
          res.status,
          502,
          `invalid status ${String(badStatus)} must fail closed with 502`
        );
        assertPrivateNoStore(res, `POST invalid status ${String(badStatus)}`);
        const body = (await res.json()) as { ok: boolean; code?: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'PERSIST_FAILED');
      }
    });
  });

  it('POST fails closed on 200 with null, array, primitive, or non-plain data (never falls through to persistedInCloud: false)', async () => {
    const { POST } = await import('../watchlist/route');

    await withQuietConsole(async () => {
      const revokedData = Proxy.revocable({ id: 'alert-revoked' }, {});
      revokedData.revoke();

      const throwingData: Record<string, unknown> = {};
      Object.defineProperty(throwingData, 'id', {
        enumerable: true,
        get() {
          throw new Error('throwing data getter');
        },
      });

      const badPayloads: ReadonlyArray<{
        readonly label: string;
        readonly data: unknown;
      }> = [
        { label: 'null', data: null },
        { label: 'undefined', data: undefined },
        { label: 'empty array', data: [] },
        { label: 'array of records', data: [{ id: 'alert-1' }] },
        { label: 'string', data: 'ok' },
        { label: 'number', data: 123 },
        { label: 'boolean', data: true },
        { label: 'Date instance', data: new Date() },
        { label: 'revoked Proxy data', data: revokedData.proxy },
        { label: 'throwing own getter on data', data: throwingData },
      ];

      for (const tc of badPayloads) {
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: { data: tc.data, error: null, status: 200 },
        });
        const res = await POST(makePostRequest());
        assert.equal(
          res.status,
          502,
          `200 with ${tc.label} data must fail closed with 502`
        );
        assertPrivateNoStore(res, `POST 200 ${tc.label}`);
        const body = (await res.json()) as {
          ok: boolean;
          code?: string;
          persistedInCloud?: boolean;
        };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'PERSIST_FAILED');
        assert.equal(body.persistedInCloud, undefined);
      }
    });
  });

  it('POST fails closed on non-plain/revoked-Proxy rpcRes, throwing envelope/error getters, and rejected RPC calls', async () => {
    const { POST } = await import('../watchlist/route');

    await withQuietConsole(async () => {
      const preRevokedEnvelope = Proxy.revocable({}, {});
      preRevokedEnvelope.revoke();

      // A Proxy that passes Promise `.then` assimilation and revokes immediately
      // on first structural inspection so `validatePriceAlertRpcEnvelope` handles
      // a revoked Proxy directly without throwing.
      let revokeOnInspect: (() => void) | null = null;
      const postThenRevoked = Proxy.revocable(
        {},
        {
          get(_target, prop) {
            if (prop === 'then') return undefined;
            revokeOnInspect?.();
            return undefined;
          },
          getPrototypeOf() {
            revokeOnInspect?.();
            throw new TypeError(
              "Cannot perform 'getPrototypeOf' on a proxy that has been revoked"
            );
          },
        }
      );
      revokeOnInspect = postThenRevoked.revoke;

      const throwingStatusEnv: Record<string, unknown> = {
        data: { id: 'alert-1' },
        error: null,
      };
      Object.defineProperty(throwingStatusEnv, 'status', {
        enumerable: true,
        get() {
          throw new Error('boom status');
        },
      });

      const throwingErrorEnv: Record<string, unknown> = {
        data: { id: 'alert-1' },
        status: 200,
      };
      Object.defineProperty(throwingErrorEnv, 'error', {
        enumerable: true,
        get() {
          throw new Error('boom error');
        },
      });

      const throwingDataEnv: Record<string, unknown> = {
        error: null,
        status: 200,
      };
      Object.defineProperty(throwingDataEnv, 'data', {
        enumerable: true,
        get() {
          throw new Error('boom data');
        },
      });

      const throwingErrCodeObj: Record<string, unknown> = {};
      Object.defineProperty(throwingErrCodeObj, 'code', {
        enumerable: true,
        get() {
          throw new Error('boom error.code');
        },
      });

      const revokedErrObj = Proxy.revocable({ code: 'PGRST202' }, {});
      revokedErrObj.revoke();

      const badEnvelopes: ReadonlyArray<{
        readonly label: string;
        readonly value: unknown;
        readonly expectedStatus?: number;
        readonly expectedCode?: string;
      }> = [
        { label: 'null', value: null },
        { label: 'undefined', value: undefined },
        { label: 'string', value: 'ok' },
        { label: 'array', value: [{ id: 'alert-1' }] },
        { label: 'empty object without data/error', value: { status: 200 } },
        { label: 'Date instance', value: new Date() },
        {
          label: 'pre-revoked Proxy envelope',
          value: preRevokedEnvelope.proxy,
          expectedStatus: 503,
          expectedCode: 'SERVICE_UNAVAILABLE',
        },
        {
          label: 'post-assimilation revoked Proxy envelope',
          value: postThenRevoked.proxy,
          expectedStatus: 502,
          expectedCode: 'PERSIST_FAILED',
        },
        { label: 'throwing status getter', value: throwingStatusEnv },
        { label: 'throwing error getter', value: throwingErrorEnv },
        { label: 'throwing data getter', value: throwingDataEnv },
        {
          label: 'throwing error.code getter',
          value: { data: null, error: throwingErrCodeObj, status: 400 },
        },
        {
          label: 'revoked Proxy error object',
          value: { data: null, error: revokedErrObj.proxy, status: 404 },
        },
      ];

      for (const tc of badEnvelopes) {
        rpcEnvelopeOverride = () => ({ kind: 'resolve', value: tc.value });
        const res = await POST(makePostRequest());
        const expectedStatus = tc.expectedStatus ?? 502;
        const expectedCode = tc.expectedCode ?? 'PERSIST_FAILED';
        assert.equal(
          res.status,
          expectedStatus,
          `malformed envelope (${tc.label}) must return ${expectedStatus}`
        );
        assertPrivateNoStore(res, `POST malformed ${tc.label}`);
        const body = (await res.json()) as { ok: boolean; code?: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, expectedCode);
      }

      // Rejected RPC promise (Error and null-proto adversarial throw) -> 503 SERVICE_UNAVAILABLE.
      for (const reason of [new Error('network down'), Object.create(null)]) {
        rpcEnvelopeOverride = () => ({ kind: 'reject', reason });
        const res = await POST(makePostRequest());
        assert.equal(res.status, 503);
        assertPrivateNoStore(res, 'POST rejected RPC');
        const body = (await res.json()) as { ok: boolean; code?: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'SERVICE_UNAVAILABLE');
      }
    });
  });

  it('POST rejects gateway/server outages with PGRST202 or spoofed SQLSTATEs as 503/502, and preserves genuine PGRST202 and RAISE EXCEPTION rejections', async () => {
    const { POST } = await import('../watchlist/route');

    await withQuietConsole(async () => {
      // Gateway outages (0, 502, 503, 504, 429) with PGRST202 or spoofed SQLSTATE -> 503 SERVICE_UNAVAILABLE.
      for (const outageStatus of [0, 429, 502, 503, 504] as const) {
        for (const spoofedCode of [
          'PGRST202',
          '54000',
          '22023',
          '42501',
          'P0002',
        ]) {
          rpcEnvelopeOverride = () => ({
            kind: 'resolve',
            value: {
              data: null,
              error: { code: spoofedCode, message: 'spoofed during outage' },
              status: outageStatus,
            },
          });
          const res = await POST(makePostRequest());
          assert.equal(
            res.status,
            503,
            `HTTP ${outageStatus} + ${spoofedCode} must fail closed as 503`
          );
          assertPrivateNoStore(
            res,
            `POST outage ${outageStatus} + ${spoofedCode}`
          );
          const body = (await res.json()) as {
            ok: boolean;
            code?: string;
            persistedInCloud?: boolean;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'SERVICE_UNAVAILABLE');
          assert.equal(body.persistedInCloud, undefined);
        }
      }

      // Omitted envelope status with error.status === 503 and spoofed 54000 -> 503 SERVICE_UNAVAILABLE.
      rpcEnvelopeOverride = () => ({
        kind: 'resolve',
        value: {
          data: null,
          error: { code: '54000', message: 'proxy outage', status: 503 },
        },
      });
      const errStatusOutage = await POST(makePostRequest());
      assert.equal(errStatusOutage.status, 503);
      assertPrivateNoStore(errStatusOutage, 'POST error.status 503 + 54000');
      assert.equal(
        ((await errStatusOutage.json()) as { code?: string }).code,
        'SERVICE_UNAVAILABLE'
      );

      // 500 + PGRST202 and 200 + PGRST202 must NOT return persistedInCloud: false.
      for (const badMissingStatus of [500, 200] as const) {
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: {
            data: null,
            error: { code: 'PGRST202', message: 'missing function' },
            status: badMissingStatus,
          },
        });
        const res = await POST(makePostRequest());
        assert.equal(
          res.status,
          502,
          `HTTP ${badMissingStatus} + PGRST202 must fail closed as 502`
        );
        assertPrivateNoStore(res, `POST ${badMissingStatus} + PGRST202`);
        const body = (await res.json()) as {
          ok: boolean;
          code?: string;
          persistedInCloud?: boolean;
        };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'PERSIST_FAILED');
        assert.equal(body.persistedInCloud, undefined);
      }

      // Genuine missing-RPC fallback: 404, 400, and omitted status with PGRST202 -> 200 persistedInCloud: false.
      for (const allowedMissingStatus of [404, 400, undefined] as const) {
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value:
            allowedMissingStatus === undefined
              ? {
                  data: null,
                  error: { code: 'PGRST202', message: 'missing function' },
                }
              : {
                  data: null,
                  error: { code: 'PGRST202', message: 'missing function' },
                  status: allowedMissingStatus,
                },
        });
        const res = await POST(makePostRequest());
        assert.equal(
          res.status,
          200,
          `HTTP ${String(allowedMissingStatus)} + PGRST202 must return 200 fallback`
        );
        assertPrivateNoStore(
          res,
          `POST ${String(allowedMissingStatus)} + PGRST202`
        );
        const body = (await res.json()) as {
          ok: boolean;
          persistedInCloud?: boolean;
        };
        assert.equal(body.ok, true);
        assert.equal(body.persistedInCloud, false);
      }

      // Deliberate Postgres RAISE EXCEPTION rejections preserved on 400, 500, and omitted status.
      const rejectionCases: ReadonlyArray<{
        readonly sqlstate: string;
        readonly expectedStatus: number;
        readonly expectedCode: string;
        readonly upstreamStatuses: ReadonlyArray<number | undefined>;
      }> = [
        {
          sqlstate: '22023',
          expectedStatus: 422,
          expectedCode: 'EMAIL_NOT_VERIFIED',
          upstreamStatuses: [400, 500, undefined],
        },
        {
          sqlstate: '42501',
          expectedStatus: 403,
          expectedCode: 'FORBIDDEN',
          upstreamStatuses: [400, 403, 500, undefined],
        },
        {
          sqlstate: '54000',
          expectedStatus: 429,
          expectedCode: 'RATE_LIMITED',
          upstreamStatuses: [400, 413, 500, undefined],
        },
        {
          sqlstate: 'P0002',
          expectedStatus: 404,
          expectedCode: 'NOT_FOUND',
          upstreamStatuses: [400, 404, 500, undefined],
        },
      ];

      for (const tc of rejectionCases) {
        for (const upstreamStatus of tc.upstreamStatuses) {
          rpcEnvelopeOverride = () => ({
            kind: 'resolve',
            value:
              upstreamStatus === undefined
                ? {
                    data: null,
                    error: { code: tc.sqlstate, message: 'rejected by rpc' },
                  }
                : {
                    data: null,
                    error: { code: tc.sqlstate, message: 'rejected by rpc' },
                    status: upstreamStatus,
                  },
          });
          const res = await POST(makePostRequest());
          assert.equal(
            res.status,
            tc.expectedStatus,
            `HTTP ${String(upstreamStatus)} + ${tc.sqlstate} must return ${tc.expectedStatus}`
          );
          assertPrivateNoStore(
            res,
            `POST ${String(upstreamStatus)} + ${tc.sqlstate}`
          );
          if (tc.expectedStatus === 429) {
            assert.equal(
              res.headers.get('retry-after'),
              '60',
              `HTTP ${String(upstreamStatus)} + 54000 must emit Retry-After: 60`
            );
            assert.equal(
              res.headers.get('access-control-expose-headers'),
              'Retry-After',
              `HTTP ${String(upstreamStatus)} + 54000 must expose Retry-After`
            );
            assert.equal(
              res.headers.get('cache-control'),
              'private, no-store',
              `HTTP ${String(upstreamStatus)} + 54000 must emit Cache-Control: private, no-store`
            );
            assert.equal(
              res.headers.get('x-content-type-options'),
              'nosniff',
              `HTTP ${String(upstreamStatus)} + 54000 must emit X-Content-Type-Options: nosniff`
            );
            for (const rlHeader of [
              'ratelimit-limit',
              'ratelimit-remaining',
              'ratelimit-reset',
              'ratelimit-policy',
            ]) {
              assert.equal(
                res.headers.get(rlHeader),
                null,
                `HTTP ${String(upstreamStatus)} + 54000 must omit ${rlHeader}`
              );
            }
            for (const [headerName] of res.headers.entries()) {
              assert.ok(
                !headerName.toLowerCase().startsWith('ratelimit-'),
                `HTTP ${String(upstreamStatus)} + 54000 must emit zero RateLimit-* headers, found ${headerName}`
              );
            }
          }
          const body = (await res.json()) as {
            ok: boolean;
            code?: string;
            error?: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, tc.expectedCode);
          assert.notEqual(body.error, 'rejected by rpc');
        }
      }

      // Valid 200 with plain-record data returns 200 persistedInCloud: true (ignores polluted Object.prototype.status/error).
      await withPollutedObjectPrototype(
        {
          status: { value: 503, configurable: true, writable: true },
          error: {
            value: { code: 'PGRST202' },
            configurable: true,
            writable: true,
          },
        },
        async () => {
          rpcEnvelopeOverride = () => ({
            kind: 'resolve',
            value: {
              data: { id: 'alert-clean', target_price: 19_000_000 },
              error: null,
              status: 200,
            },
          });
          const res = await POST(makePostRequest());
          assert.equal(res.status, 200);
          assertPrivateNoStore(
            res,
            'POST 200 under Object.prototype pollution'
          );
          const body = (await res.json()) as {
            ok: boolean;
            persistedInCloud?: boolean;
            data?: Record<string, unknown>;
          };
          assert.equal(body.ok, true);
          assert.equal(body.persistedInCloud, true);
          assert.equal(body.data?.id, 'alert-clean');
        }
      );
    });
  });

  it('GET marks 204/205/1xx/3xx/4xx/5xx/0/invalid category lookup statuses as degraded with Cache-Control: no-store', async () => {
    const { GET } = await import('../watchlist/route');

    await withQuietConsole(async () => {
      // Healthy 200 category lookup keeps public s-maxage=30.
      categoryLookupEnvelopeOverride = () => ({
        kind: 'resolve',
        value: {
          data: { slug: 'smartphones' },
          error: null,
          status: 200,
        },
      });
      const healthyRes = await GET(makeGetRequest());
      assert.equal(healthyRes.status, 200);
      assert.equal(
        healthyRes.headers.get('cache-control'),
        'public, s-maxage=30, stale-while-revalidate=120'
      );

      // Healthy 200 null-row (.maybeSingle() genuine miss) also keeps public caching.
      categoryLookupEnvelopeOverride = () => ({
        kind: 'resolve',
        value: {
          data: null,
          error: null,
          status: 200,
        },
      });
      const healthyMissRes = await GET(makeGetRequest());
      assert.equal(healthyMissRes.status, 200);
      assert.equal(
        healthyMissRes.headers.get('cache-control'),
        'public, s-maxage=30, stale-while-revalidate=120'
      );

      // Degraded statuses: 204, 205, 304, 302, 301, 100, 0, 400, 404, 500, 503, and invalid types (-0, NaN, float, string).
      const degradedStatuses: unknown[] = [
        204,
        205,
        304,
        302,
        301,
        100,
        0,
        400,
        404,
        500,
        503,
        -0,
        Number.NaN,
        200.5,
        '200',
        null,
      ];

      for (const status of degradedStatuses) {
        categoryLookupEnvelopeOverride = () => ({
          kind: 'resolve',
          value: {
            data: { slug: 'smartphones' },
            error: null,
            status,
          },
        });
        const res = await GET(makeGetRequest());
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          `GET category lookup status ${String(status)} must return Cache-Control: no-store`
        );
      }

      // Real HTTP 204 via fetch stub also degrades to Cache-Control: no-store.
      categoryLookupEnvelopeOverride = null;
      categorySingleFetchResponder = () => new Response(null, { status: 204 });
      const realGet204 = await GET(makeGetRequest());
      assert.equal(realGet204.status, 200);
      assert.equal(realGet204.headers.get('cache-control'), 'no-store');
    });
  });
});
