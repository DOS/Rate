/**
 * Wave 153 regression tests for /api/v1/rate/watchlist (DOS/Rate#5439):
 * - Hardens tryReadOwnProp against write-only accessors (including under
 *   Object.prototype pollution of envelope, error, and data keys) and enforces
 *   safeIsAccessiblePlainRecord (isPlainRecord + Reflect.ownKeys + !hasUnsafeOwnKey)
 *   on envelopes, error objects (plain records or Error instances), and
 *   category-lookup data while still checking isPlainRecord, Reflect.ownKeys,
 *   and write-only accessors on RPC data.
 * - Parses numeric and strict numeric-string error.status (0 or 100..599); fails
 *   closed (502 PERSIST_FAILED) on invalid/unparseable error.status, contradictory
 *   < 400 statuses with error (outer or nested), or non-plain/non-Error rawError.
 * - Detects outage statuses (outer 0, 408, 429, 501-599; nested error.status
 *   0, 401, 403, 408, 429, 501-599, plus nested 500 when no deliberate SQLSTATE
 *   applies) regardless of outer status (null, 400, 404, 500) and blocks
 *   isMissingRpcError from returning 200 OK persistedInCloud: false on any
 *   outage or contradictory status.
 * - Requires dataProp.present in parseCategoryLookupEnvelope and fails closed
 *   (degraded Cache-Control: no-store) on missing/undefined data, write-only
 *   accessors, own unsafe keys, or hostile Proxies.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const GOOD_TOKEN = 'valid-wave153-watchlist-token';
const USER = {
  id: '11111111-2222-4333-8444-555555555439',
  email: 'watcher-wave153@rate.test',
};

const CACHED_CATEGORY_ID = '77777777-8888-4777-8666-555555555153';
const UNLISTED_CATEGORY_ID = '77777777-8888-4777-8666-555555555439';
const RETAIL_MASTER_ID = '99999999-8888-4777-8666-555555555439';
const RETAIL_SLUG = 'apple-iphone-16-128gb';
const ITEM_ID = '55555555-8888-4777-8666-111111115439';
const ITEM_SLUG = 'apple-iphone-16-wave153-single';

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

function makeWriteOnlyPropObj(
  base: Record<string, unknown>,
  key: string,
  enumerable = true
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  const desc = Object.create(null) as PropertyDescriptor;
  desc.enumerable = enumerable;
  desc.configurable = true;
  desc.set = () => {
    // write-only accessor
  };
  Object.defineProperty(obj, key, desc);
  return obj;
}

function makeOwnUnsafeKeyObj(
  base: Record<string, unknown>,
  unsafeKey: '__proto__' | 'constructor' | 'prototype'
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = { polluted: true };
  desc.enumerable = true;
  desc.configurable = true;
  desc.writable = true;
  Object.defineProperty(obj, unsafeKey, desc);
  return obj;
}

function makeThrowingOwnKeysProxy(target: Record<string, unknown>): object {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('hostile ownKeys trap');
    },
  });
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
      return jsonResponse(200, {
        id: 'alert-wave153',
        target_price: 19_000_000,
      });
    }

    if (pathname === '/rest/v1/categories') {
      const idFilter = searchParams.get('id');
      if (idFilter === `eq.${UNLISTED_CATEGORY_ID}`) {
        return jsonResponse(200, { slug: 'smartphones' });
      }
      return jsonResponse(200, [{ id: CACHED_CATEGORY_ID, slug: 'laptops' }]);
    }

    if (pathname === '/rest/v1/items') {
      const slugFilter = searchParams.get('slug');
      if (slugFilter === `eq.${ITEM_SLUG}`) {
        const itemRow = {
          id: ITEM_ID,
          item_key: 'apple:iphone-16-wave153',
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
          id: 'offer-wave153',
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

function toNullProtoDescriptor(desc: PropertyDescriptor): PropertyDescriptor {
  const out = Object.create(null) as PropertyDescriptor;
  if ('value' in desc) out.value = desc.value;
  if ('writable' in desc) out.writable = desc.writable;
  if ('get' in desc) out.get = desc.get;
  if ('set' in desc) out.set = desc.set;
  if ('enumerable' in desc) out.enumerable = desc.enumerable;
  if ('configurable' in desc) out.configurable = desc.configurable;
  return out;
}

async function withPollutedObjectPrototype<T>(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<T>
): Promise<T> {
  const keys = Object.keys(entries);
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const prepared = new Map<string, PropertyDescriptor>();
  for (const key of keys) {
    const prev = Object.getOwnPropertyDescriptor(Object.prototype, key);
    previous.set(key, prev ? toNullProtoDescriptor(prev) : undefined);
    prepared.set(key, toNullProtoDescriptor(entries[key]!));
  }
  for (const key of keys) {
    Object.defineProperty(Object.prototype, key, prepared.get(key)!);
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

describe('Watchlist PostgREST envelope & outage guard hardening (Wave 153, DOS/Rate#5439)', () => {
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

  it('POST detects outer 408 and 501-599 outages and nested error.status outages (numeric and string) across null/400/404/500 outer statuses', async () => {
    const { POST } = await import('../watchlist/route');

    await withQuietConsole(async () => {
      // 1. Outer 408 and 501-599 outages (both error-less and with spoofed codes) -> 503 SERVICE_UNAVAILABLE.
      for (const outerOutage of [408, 501, 505, 520, 522, 599] as const) {
        for (const errorValue of [
          null,
          { code: 'PGRST202', message: 'spoofed missing rpc' },
          { code: '54000', message: 'spoofed quota' },
        ]) {
          rpcEnvelopeOverride = () => ({
            kind: 'resolve',
            value: {
              data: null,
              error: errorValue,
              status: outerOutage,
            },
          });
          const res = await POST(makePostRequest());
          assert.equal(
            res.status,
            503,
            `outer HTTP ${outerOutage} must return 503`
          );
          assertPrivateNoStore(res, `POST outer outage ${outerOutage}`);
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

      // 2. Nested error.status strict outages (0, 401, 403, 408, 429, 501-599, numeric & strict numeric-string)
      //    regardless of outer status (omitted, 400, 404, 500) and spoofed PGRST202 or SQLSTATEs.
      const nestedOutages: ReadonlyArray<number | string> = [
        0,
        '0',
        ' 0 ',
        401,
        '401',
        403,
        '403',
        408,
        '408',
        429,
        '429',
        501,
        '501',
        502,
        '502',
        503,
        ' 503 ',
        504,
        520,
        '522',
        599,
        '599',
      ];
      const outerStatuses: ReadonlyArray<number | undefined> = [
        undefined,
        400,
        404,
        500,
      ];

      for (const outerStatus of outerStatuses) {
        for (const nestedStatus of nestedOutages) {
          for (const spoofedCode of ['PGRST202', '54000', '42501']) {
            rpcEnvelopeOverride = () => ({
              kind: 'resolve',
              value:
                outerStatus === undefined
                  ? {
                      data: null,
                      error: {
                        code: spoofedCode,
                        message: 'upstream outage',
                        status: nestedStatus,
                      },
                    }
                  : {
                      data: null,
                      error: {
                        code: spoofedCode,
                        message: 'upstream outage',
                        status: nestedStatus,
                      },
                      status: outerStatus,
                    },
            });
            const res = await POST(makePostRequest());
            assert.equal(
              res.status,
              503,
              `outer ${String(outerStatus)} + error.status ${JSON.stringify(nestedStatus)} + ${spoofedCode} must return 503`
            );
            assertPrivateNoStore(
              res,
              `POST nested outage outer=${String(outerStatus)} errStatus=${String(nestedStatus)}`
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
      }

      // Pin outer 403 + nested error.status 403 + SQLSTATE 42501 -> 503 outage
      // (nested 403 outage takes precedence over outer 403 FORBIDDEN mapping).
      for (const nested403 of [403, '403'] as const) {
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: {
            data: null,
            error: {
              code: '42501',
              message: 'upstream auth outage',
              status: nested403,
            },
            status: 403,
          },
        });
        const res = await POST(makePostRequest());
        assert.equal(res.status, 503);
        assertPrivateNoStore(
          res,
          `POST outer 403 + nested ${String(nested403)} + 42501`
        );
        assert.equal(
          ((await res.json()) as { code?: string }).code,
          'SERVICE_UNAVAILABLE'
        );
      }

      // 3. Nested error.status === 500 / '500' when no deliberate SQLSTATE applies -> 503 SERVICE_UNAVAILABLE
      //    (never 200 OK persistedInCloud: false for PGRST202).
      for (const outerStatus of outerStatuses) {
        for (const errStatus500 of [500, '500', ' 500 '] as const) {
          for (const code of ['PGRST202', 'XX000', undefined] as const) {
            rpcEnvelopeOverride = () => ({
              kind: 'resolve',
              value:
                outerStatus === undefined
                  ? {
                      data: null,
                      error: {
                        ...(code ? { code } : {}),
                        message: 'server error',
                        status: errStatus500,
                      },
                    }
                  : {
                      data: null,
                      error: {
                        ...(code ? { code } : {}),
                        message: 'server error',
                        status: errStatus500,
                      },
                      status: outerStatus,
                    },
            });
            const res = await POST(makePostRequest());
            assert.equal(
              res.status,
              503,
              `outer ${String(outerStatus)} + error.status ${JSON.stringify(errStatus500)} + ${String(code)} must return 503`
            );
            assertPrivateNoStore(
              res,
              `POST nested 500 outer=${String(outerStatus)} code=${String(code)}`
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
      }

      // 4. Nested error.status === 500 / '500' WITH deliberate SQLSTATE on allowed outer status preserves rejection,
      //    while mismatched outer 404 + 54000 + error.status 500 fails closed as 503 outage.
      for (const errStatus500 of [500, '500'] as const) {
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: {
            data: null,
            error: { code: '54000', message: 'limit', status: errStatus500 },
            status: 400,
          },
        });
        const quotaRes = await POST(makePostRequest());
        assert.equal(quotaRes.status, 429);
        assert.equal(quotaRes.headers.get('retry-after'), '60');
        assertPrivateNoStore(
          quotaRes,
          `POST 400 + 54000 + errStatus ${errStatus500}`
        );
        assert.equal(
          ((await quotaRes.json()) as { code?: string }).code,
          'RATE_LIMITED'
        );

        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: {
            data: null,
            error: { code: '54000', message: 'limit', status: errStatus500 },
            status: 404,
          },
        });
        const mismatchedRes = await POST(makePostRequest());
        assert.equal(mismatchedRes.status, 503);
        assertPrivateNoStore(
          mismatchedRes,
          `POST 404 + 54000 + errStatus ${errStatus500}`
        );
        assert.equal(
          ((await mismatchedRes.json()) as { code?: string }).code,
          'SERVICE_UNAVAILABLE'
        );
      }

      // 5. Genuine missing-RPC fallback still works when error.status is 404/'404'/400/'400',
      //    and fails closed on unrelated 4xx nested error.status (e.g. 422, 418).
      for (const allowedNested of [404, '404', 400, ' 400 '] as const) {
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: {
            data: null,
            error: {
              code: 'PGRST202',
              message: 'missing function',
              status: allowedNested,
            },
            status: 404,
          },
        });
        const res = await POST(makePostRequest());
        assert.equal(res.status, 200);
        assertPrivateNoStore(
          res,
          `POST PGRST202 allowed errStatus ${allowedNested}`
        );
        const body = (await res.json()) as {
          ok: boolean;
          persistedInCloud?: boolean;
        };
        assert.equal(body.ok, true);
        assert.equal(body.persistedInCloud, false);
      }

      for (const unrelated4xx of [409, 418, 422, '422'] as const) {
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: {
            data: null,
            error: {
              code: 'PGRST202',
              message: 'missing function',
              status: unrelated4xx,
            },
            status: 404,
          },
        });
        const res = await POST(makePostRequest());
        assert.equal(
          res.status,
          502,
          `PGRST202 with unrelated error.status ${unrelated4xx} must fail closed as 502`
        );
        assertPrivateNoStore(
          res,
          `POST PGRST202 unrelated errStatus ${unrelated4xx}`
        );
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

  it('POST fails closed (502 PERSIST_FAILED) on invalid/unparseable error.status and contradictory < 400 + error', async () => {
    const { POST } = await import('../watchlist/route');

    await withQuietConsole(async () => {
      // 1. Invalid / unparseable error.status values.
      const invalidErrorStatuses: ReadonlyArray<unknown> = [
        -0,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        200.5,
        99,
        600,
        -1,
        null,
        true,
        false,
        {},
        [],
        '',
        '   ',
        'abc',
        '00',
        '0200',
        '+503',
        '-0',
        '200.0',
        '503ms',
        '99',
        '600',
        '503\n',
        '\t503',
        '503\uD800',
        `${' '.repeat(20)}503`,
      ];

      for (const badErrStatus of invalidErrorStatuses) {
        for (const code of ['PGRST202', '54000'] as const) {
          rpcEnvelopeOverride = () => ({
            kind: 'resolve',
            value: {
              data: null,
              error: {
                code,
                message: 'bad error status',
                status: badErrStatus,
              },
              status: 404,
            },
          });
          const res = await POST(makePostRequest());
          assert.equal(
            res.status,
            502,
            `invalid error.status ${String(badErrStatus)} + ${code} must return 502`
          );
          assertPrivateNoStore(
            res,
            `POST invalid error.status ${String(badErrStatus)}`
          );
          const body = (await res.json()) as {
            ok: boolean;
            code?: string;
            persistedInCloud?: boolean;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'PERSIST_FAILED');
          assert.equal(body.persistedInCloud, undefined);
        }
      }

      // 2. Contradictory outer < 400 (1xx/2xx/3xx) + error -> 502 PERSIST_FAILED.
      for (const outerLow of [100, 200, 201, 204, 205, 302, 304] as const) {
        for (const errPayload of [
          { code: 'PGRST202', message: 'missing' },
          { code: '54000', message: 'quota' },
          { code: 'XX000', message: 'contradictory', status: 503 },
        ]) {
          rpcEnvelopeOverride = () => ({
            kind: 'resolve',
            value: {
              data: { id: 'alert-contradiction' },
              error: errPayload,
              status: outerLow,
            },
          });
          const res = await POST(makePostRequest());
          assert.equal(
            res.status,
            502,
            `contradictory outer ${outerLow} + error must return 502`
          );
          assertPrivateNoStore(res, `POST contradictory outer ${outerLow}`);
          const body = (await res.json()) as {
            ok: boolean;
            code?: string;
            persistedInCloud?: boolean;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'PERSIST_FAILED');
          assert.equal(body.persistedInCloud, undefined);
        }
      }

      // 3. Contradictory nested error.status (non-zero < 400) across outer null/400/404/500 -> 502 PERSIST_FAILED.
      for (const outerStatus of [undefined, 400, 404, 500] as const) {
        for (const nestedLow of [
          100,
          '100',
          200,
          '200',
          201,
          204,
          205,
          302,
          '304',
          399,
        ] as const) {
          for (const code of ['PGRST202', '54000'] as const) {
            rpcEnvelopeOverride = () => ({
              kind: 'resolve',
              value:
                outerStatus === undefined
                  ? {
                      data: null,
                      error: {
                        code,
                        message: 'contradictory nested status',
                        status: nestedLow,
                      },
                    }
                  : {
                      data: null,
                      error: {
                        code,
                        message: 'contradictory nested status',
                        status: nestedLow,
                      },
                      status: outerStatus,
                    },
            });
            const res = await POST(makePostRequest());
            assert.equal(
              res.status,
              502,
              `outer ${String(outerStatus)} + nested ${String(nestedLow)} + ${code} must return 502`
            );
            assertPrivateNoStore(
              res,
              `POST contradictory nested ${String(nestedLow)}`
            );
            const body = (await res.json()) as {
              ok: boolean;
              code?: string;
              persistedInCloud?: boolean;
            };
            assert.equal(body.ok, false);
            assert.equal(body.code, 'PERSIST_FAILED');
            assert.equal(body.persistedInCloud, undefined);
          }
        }
      }
    });
  });

  it('POST rejects non-plain/non-Error rawError, write-only accessors, own unsafe keys, and hostile Proxies, while accepting clean Error instances', async () => {
    const { POST } = await import('../watchlist/route');

    class CustomNotError {
      code = 'PGRST202';
      message = 'custom class';
    }

    await withQuietConsole(async () => {
      // 1. Non-plain / non-Error rawError -> 502 PERSIST_FAILED.
      const badRawErrors: ReadonlyArray<{
        readonly label: string;
        readonly error: unknown;
      }> = [
        { label: 'string', error: 'PGRST202' },
        { label: 'number', error: 503 },
        { label: 'boolean', error: true },
        { label: 'array', error: [{ code: 'PGRST202' }] },
        { label: 'Date', error: new Date() },
        { label: 'Map', error: new Map([['code', 'PGRST202']]) },
        { label: 'custom class instance', error: new CustomNotError() },
        {
          label: 'hostile ownKeys Proxy error',
          error: makeThrowingOwnKeysProxy({ code: 'PGRST202' }),
        },
      ];

      for (const tc of badRawErrors) {
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: { data: null, error: tc.error, status: 404 },
        });
        const res = await POST(makePostRequest());
        assert.equal(
          res.status,
          502,
          `non-plain/non-Error rawError (${tc.label}) must return 502`
        );
        assertPrivateNoStore(res, `POST bad rawError ${tc.label}`);
        const body = (await res.json()) as { ok: boolean; code?: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'PERSIST_FAILED');
      }

      // 2. Clean Error instances as rawError are accepted and classified properly.
      const errMissing = Object.assign(new Error('missing rpc'), {
        code: 'PGRST202',
      });
      rpcEnvelopeOverride = () => ({
        kind: 'resolve',
        value: { data: null, error: errMissing, status: 404 },
      });
      const errMissingRes = await POST(makePostRequest());
      assert.equal(errMissingRes.status, 200);
      assertPrivateNoStore(errMissingRes, 'POST Error instance PGRST202');
      assert.equal(
        ((await errMissingRes.json()) as { persistedInCloud?: boolean })
          .persistedInCloud,
        false
      );

      const errOutage = Object.assign(new Error('gateway timeout'), {
        code: 'PGRST202',
        status: '504',
      });
      rpcEnvelopeOverride = () => ({
        kind: 'resolve',
        value: { data: null, error: errOutage, status: 404 },
      });
      const errOutageRes = await POST(makePostRequest());
      assert.equal(errOutageRes.status, 503);
      assertPrivateNoStore(errOutageRes, 'POST Error instance outage');
      assert.equal(
        ((await errOutageRes.json()) as { code?: string }).code,
        'SERVICE_UNAVAILABLE'
      );

      const errQuota = Object.assign(new Error('too many alerts'), {
        code: '54000',
      });
      rpcEnvelopeOverride = () => ({
        kind: 'resolve',
        value: { data: null, error: errQuota, status: 400 },
      });
      const errQuotaRes = await POST(makePostRequest());
      assert.equal(errQuotaRes.status, 429);
      assert.equal(errQuotaRes.headers.get('retry-after'), '60');
      assertPrivateNoStore(errQuotaRes, 'POST Error instance 54000');
      assert.equal(
        ((await errQuotaRes.json()) as { code?: string }).code,
        'RATE_LIMITED'
      );

      // 3. Own unsafe keys (__proto__, constructor, prototype) on envelope or error (plain or Error instance).
      for (const unsafeKey of [
        '__proto__',
        'constructor',
        'prototype',
      ] as const) {
        const unsafeEnvelope = makeOwnUnsafeKeyObj(
          { data: { id: 'alert-unsafe-env' }, error: null, status: 200 },
          unsafeKey
        );
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: unsafeEnvelope,
        });
        const envRes = await POST(makePostRequest());
        assert.equal(
          envRes.status,
          502,
          `envelope with own ${unsafeKey} must return 502`
        );
        assertPrivateNoStore(envRes, `POST envelope own ${unsafeKey}`);

        const unsafePlainErr = makeOwnUnsafeKeyObj(
          { code: 'PGRST202', message: 'missing' },
          unsafeKey
        );
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: { data: null, error: unsafePlainErr, status: 404 },
        });
        const plainErrRes = await POST(makePostRequest());
        assert.equal(
          plainErrRes.status,
          502,
          `plain error with own ${unsafeKey} must return 502`
        );
        assertPrivateNoStore(plainErrRes, `POST plain error own ${unsafeKey}`);

        const unsafeErrInstance = Object.assign(new Error('missing'), {
          code: 'PGRST202',
        });
        Object.defineProperty(unsafeErrInstance, unsafeKey, {
          value: { polluted: true },
          enumerable: true,
          configurable: true,
          writable: true,
        });
        rpcEnvelopeOverride = () => ({
          kind: 'resolve',
          value: { data: null, error: unsafeErrInstance, status: 404 },
        });
        const errInstRes = await POST(makePostRequest());
        assert.equal(
          errInstRes.status,
          502,
          `Error instance with own ${unsafeKey} must return 502`
        );
        assertPrivateNoStore(
          errInstRes,
          `POST Error instance own ${unsafeKey}`
        );
      }

      // 4. Hostile ownKeys Proxy on RPC envelope and RPC data.
      rpcEnvelopeOverride = () => ({
        kind: 'resolve',
        value: makeThrowingOwnKeysProxy({
          data: { id: 'alert-proxy' },
          error: null,
          status: 200,
        }),
      });
      const proxyEnvRes = await POST(makePostRequest());
      assert.equal(proxyEnvRes.status, 502);
      assertPrivateNoStore(proxyEnvRes, 'POST hostile ownKeys Proxy envelope');

      rpcEnvelopeOverride = () => ({
        kind: 'resolve',
        value: {
          data: makeThrowingOwnKeysProxy({ id: 'alert-proxy-data' }),
          error: null,
          status: 200,
        },
      });
      const proxyDataRes = await POST(makePostRequest());
      assert.equal(proxyDataRes.status, 502);
      assertPrivateNoStore(proxyDataRes, 'POST hostile ownKeys Proxy data');

      // 5. Write-only accessors on envelope (status/error/data), error (code/message/status), and RPC data
      //    (both enumerable and non-enumerable), tested under Object.prototype pollution of envelope/error keys.
      const writeOnlyEnvelopes: ReadonlyArray<{
        readonly label: string;
        readonly value: unknown;
      }> = [
        {
          label: 'write-only envelope.status',
          value: makeWriteOnlyPropObj(
            { data: { id: 'a1' }, error: null },
            'status'
          ),
        },
        {
          label: 'write-only envelope.error',
          value: makeWriteOnlyPropObj(
            { data: { id: 'a1' }, status: 200 },
            'error'
          ),
        },
        {
          label: 'write-only envelope.data',
          value: makeWriteOnlyPropObj({ error: null, status: 200 }, 'data'),
        },
        {
          label: 'write-only error.code',
          value: {
            data: null,
            error: makeWriteOnlyPropObj({ message: 'err' }, 'code'),
            status: 404,
          },
        },
        {
          label: 'write-only error.message',
          value: {
            data: null,
            error: makeWriteOnlyPropObj({ code: 'PGRST202' }, 'message'),
            status: 404,
          },
        },
        {
          label: 'write-only error.status',
          value: {
            data: null,
            error: makeWriteOnlyPropObj({ code: 'PGRST202' }, 'status'),
            status: 404,
          },
        },
        {
          label: 'write-only enumerable RPC data prop',
          value: {
            data: makeWriteOnlyPropObj({ id: 'a1' }, 'target_price', true),
            error: null,
            status: 200,
          },
        },
        {
          label: 'write-only non-enumerable RPC data prop',
          value: {
            data: makeWriteOnlyPropObj({ id: 'a1' }, 'target_price', false),
            error: null,
            status: 200,
          },
        },
      ];

      await withPollutedObjectPrototype(
        {
          status: { value: 200, configurable: true, writable: true },
          code: { value: 'PGRST202', configurable: true, writable: true },
          message: { value: 'polluted', configurable: true, writable: true },
          data: {
            value: { id: 'polluted' },
            configurable: true,
            writable: true,
          },
        },
        async () => {
          for (const tc of writeOnlyEnvelopes) {
            rpcEnvelopeOverride = () => ({ kind: 'resolve', value: tc.value });
            const res = await POST(makePostRequest());
            assert.equal(
              res.status,
              502,
              `${tc.label} must fail closed with 502`
            );
            assertPrivateNoStore(res, `POST ${tc.label}`);
            const body = (await res.json()) as {
              ok: boolean;
              code?: string;
              persistedInCloud?: boolean;
            };
            assert.equal(body.ok, false);
            assert.equal(body.code, 'PERSIST_FAILED');
            assert.equal(body.persistedInCloud, undefined);
          }
        }
      );
    });
  });

  it('GET category lookup fails closed (degraded Cache-Control: no-store) on missing/undefined data, write-only accessors, own unsafe keys, and hostile Proxies', async () => {
    const { GET } = await import('../watchlist/route');

    await withQuietConsole(async () => {
      // Healthy hit & healthy .maybeSingle() null miss preserve public caching.
      for (const healthyEnvelope of [
        { data: { slug: 'smartphones' }, error: null, status: 200 },
        { data: null, error: null, status: 200 },
      ]) {
        categoryLookupEnvelopeOverride = () => ({
          kind: 'resolve',
          value: healthyEnvelope,
        });
        const res = await GET(makeGetRequest());
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=30, stale-while-revalidate=120'
        );
      }

      // Missing data, undefined data, write-only accessors, own unsafe keys, and hostile ownKeys Proxies -> no-store.
      const degradedCases: ReadonlyArray<{
        readonly label: string;
        readonly value: unknown;
      }> = [
        {
          label: 'missing data property with error: null, status: 200',
          value: { error: null, status: 200 },
        },
        {
          label: 'missing data and status with error: null',
          value: { error: null },
        },
        {
          label: 'explicit data: undefined with error: null, status: 200',
          value: { data: undefined, error: null, status: 200 },
        },
        {
          label: 'write-only envelope.status',
          value: makeWriteOnlyPropObj(
            { data: { slug: 'smartphones' }, error: null },
            'status'
          ),
        },
        {
          label: 'write-only envelope.error',
          value: makeWriteOnlyPropObj(
            { data: { slug: 'smartphones' }, status: 200 },
            'error'
          ),
        },
        {
          label: 'write-only envelope.data',
          value: makeWriteOnlyPropObj({ error: null, status: 200 }, 'data'),
        },
        {
          label: 'write-only data.slug',
          value: {
            data: makeWriteOnlyPropObj({}, 'slug'),
            error: null,
            status: 200,
          },
        },
        {
          label: 'envelope with own __proto__',
          value: makeOwnUnsafeKeyObj(
            { data: { slug: 'smartphones' }, error: null, status: 200 },
            '__proto__'
          ),
        },
        {
          label: 'envelope with own constructor',
          value: makeOwnUnsafeKeyObj(
            { data: { slug: 'smartphones' }, error: null, status: 200 },
            'constructor'
          ),
        },
        {
          label: 'envelope with own prototype',
          value: makeOwnUnsafeKeyObj(
            { data: { slug: 'smartphones' }, error: null, status: 200 },
            'prototype'
          ),
        },
        {
          label: 'data with own __proto__',
          value: {
            data: makeOwnUnsafeKeyObj({ slug: 'smartphones' }, '__proto__'),
            error: null,
            status: 200,
          },
        },
        {
          label: 'data with own constructor',
          value: {
            data: makeOwnUnsafeKeyObj({ slug: 'smartphones' }, 'constructor'),
            error: null,
            status: 200,
          },
        },
        {
          label: 'data with own prototype',
          value: {
            data: makeOwnUnsafeKeyObj({ slug: 'smartphones' }, 'prototype'),
            error: null,
            status: 200,
          },
        },
        {
          label: 'hostile ownKeys Proxy envelope',
          value: makeThrowingOwnKeysProxy({
            data: { slug: 'smartphones' },
            error: null,
            status: 200,
          }),
        },
        {
          label: 'hostile ownKeys Proxy data',
          value: {
            data: makeThrowingOwnKeysProxy({ slug: 'smartphones' }),
            error: null,
            status: 200,
          },
        },
      ];

      await withPollutedObjectPrototype(
        {
          data: {
            value: { slug: 'smartphones' },
            configurable: true,
            writable: true,
          },
          slug: {
            value: 'smartphones',
            configurable: true,
            writable: true,
          },
        },
        async () => {
          for (const tc of degradedCases) {
            categoryLookupEnvelopeOverride = () => ({
              kind: 'resolve',
              value: tc.value,
            });
            const res = await GET(makeGetRequest());
            assert.equal(res.status, 200, `${tc.label} stays 200 degraded`);
            assert.equal(
              res.headers.get('cache-control'),
              'no-store',
              `${tc.label} must emit Cache-Control: no-store`
            );
          }
        }
      );
    });
  });
});
