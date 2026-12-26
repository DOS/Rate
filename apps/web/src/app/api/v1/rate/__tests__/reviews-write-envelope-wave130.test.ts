/**
 * Wave 130 regression tests (DOS/Rate#5137):
 * Verifies that all community review write paths
 * (`POST /api/v1/rate/reviews` v1 & v2, `PATCH /api/v1/rate/reviews/[id]`,
 * and `DELETE /api/v1/rate/reviews/[id]`) plus `shouldRouteToListinglessV2`
 * fail closed on PostgREST HTTP status failures, malformed/non-plain
 * envelopes, throwing getters, revoked Proxies, prototype pollution, and
 * missing/invalid mutation IDs, while preserving deliberate Postgres
 * `RAISE EXCEPTION` SQLSTATE mappings on HTTP 400 and 500.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { SupabaseClient } from '@supabase/supabase-js';
import {
  submitCommunityReviewV2,
  validatePostgrestCountEnvelope,
  validatePostgrestRecordEnvelope,
  validatePostgrestRpcEnvelope,
} from '@/server/rate/review-v2';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const MASTER_ID = '99999999-8888-4777-8666-513700000001';
const LISTINGLESS_MASTER_ID = '99999999-8888-4777-8666-513700000002';
const REVIEW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-513700000001';
const PHONES_CATEGORY_ID = '77777777-8888-4777-8666-513700000001';

const originalFetch = globalThis.fetch;
const originalSchema = SupabaseClient.prototype.schema;
const originalV2Flag = process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;

let tokenCounter = 0;
function nextToken(): string {
  tokenCounter += 1;
  return `wave130-token-${tokenCounter}`;
}

function userIdForToken(token: string): string {
  const num = token.replace(/\D+/g, '').padStart(12, '0').slice(-12);
  return `11111111-2222-4333-8444-${num}`;
}

let fetchRpcResponder: (rpcName: string) => Response | Promise<Response> = () =>
  new Response(
    JSON.stringify({
      id: REVIEW_ID,
      master_product_id: MASTER_ID,
      author_name: 'Tester',
      rating_star: 5,
      comment: 'Solid phone with crisp display and great battery life.',
      reviewer_type: 'user',
      criteria_ratings: {
        screen: 5,
        performance: 4,
        camera: 4,
        battery: 5,
        value: 4,
      },
      verdict: 'unanalyzed',
      flag_verdict: 'unanalyzed',
      flag_category: null,
      include_in_rating: false,
      helpfulness_weight: 0,
      created_at: '2026-12-26T00:00:00Z',
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );

let directRpcOverride:
  ((rpcName: string, args: unknown) => unknown | Promise<unknown>) | null =
  null;

let directFromOverride:
  | ((table: string) => {
      maybeSingle?: () => unknown | Promise<unknown>;
      count?: () => unknown | Promise<unknown>;
    } | null)
  | null = null;

let seenRpcNames: string[] = [];

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): Response {
  const payload = status === 204 || body === null ? null : JSON.stringify(body);
  return new Response(payload, {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function installFetchStub(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(urlStr);
    if (url.origin !== 'https://stub.supabase.test') {
      return originalFetch(input, init);
    }

    const headers = new Headers(init?.headers);
    const isSingleObject =
      headers.get('accept')?.includes('application/vnd.pgrst.object+json') ??
      false;

    if (url.pathname.endsWith('/auth/v1/user')) {
      const auth = headers.get('authorization') ?? '';
      if (auth.startsWith('Bearer wave130-token-')) {
        const token = auth.slice('Bearer '.length);
        return jsonResponse(200, {
          id: userIdForToken(token),
          email: 'wave130@rate.test',
          aud: 'authenticated',
          role: 'authenticated',
          email_confirmed_at: '2025-01-01T00:00:00Z',
          created_at: '2025-01-01T00:00:00Z',
          is_anonymous: false,
        });
      }
      return jsonResponse(401, { message: 'invalid jwt' });
    }

    if (url.pathname.includes('/rest/v1/rpc/')) {
      const rpcName = url.pathname.split('/rest/v1/rpc/')[1] ?? '';
      seenRpcNames.push(rpcName);
      return fetchRpcResponder(rpcName);
    }

    if (url.pathname.endsWith('/rest/v1/categories')) {
      const rows = [{ id: PHONES_CATEGORY_ID, slug: 'smartphones' }];
      return jsonResponse(200, isSingleObject ? rows[0] : rows);
    }

    if (url.pathname.endsWith('/rest/v1/master_products')) {
      const idFilter = url.searchParams.get('id');
      if (idFilter === `eq.${LISTINGLESS_MASTER_ID}`) {
        const row = {
          id: LISTINGLESS_MASTER_ID,
          slug: 'listingless-phone-5137',
          category_id: PHONES_CATEGORY_ID,
          status: 'published',
          entity_type: 'product',
          min_price: 0,
          merchant_count: 0,
        };
        return jsonResponse(200, isSingleObject ? row : [row]);
      }
      const row = {
        id: MASTER_ID,
        slug: 'test-phone-5137',
        category_id: PHONES_CATEGORY_ID,
        status: 'published',
        entity_type: 'product',
        min_price: 12_000_000,
        merchant_count: 2,
      };
      return jsonResponse(200, isSingleObject ? row : [row]);
    }

    if (url.pathname.endsWith('/rest/v1/products')) {
      return new Response(null, {
        status: 200,
        headers: { 'Content-Range': '*/0' },
      });
    }

    return jsonResponse(200, isSingleObject ? null : []);
  }) as typeof fetch;
}

function installSchemaStub(): void {
  SupabaseClient.prototype.schema = function patchedSchema(
    this: SupabaseClient,
    schemaName: string
  ) {
    const realClient = originalSchema.call(this, schemaName);
    const wrapper = Object.create(realClient) as typeof realClient;
    wrapper.rpc = ((rpcName: string, args: unknown) => {
      if (directRpcOverride) {
        const override = directRpcOverride;
        seenRpcNames.push(rpcName);
        return Promise.resolve().then(() => override(rpcName, args));
      }
      return realClient.rpc(rpcName as never, args as never);
    }) as typeof realClient.rpc;
    wrapper.from = ((table: string) => {
      if (directFromOverride) {
        const tableOverride = directFromOverride(table);
        if (tableOverride) {
          const realFrom = realClient.from(table as never);
          return {
            select(columns?: string, opts?: Record<string, unknown>) {
              const isMasterRoutingSelect =
                table === 'master_products' &&
                typeof columns === 'string' &&
                columns.includes('entity_type');
              const isProductsCountSelect =
                table === 'products' &&
                opts !== undefined &&
                opts.count === 'exact';
              if (!isMasterRoutingSelect && !isProductsCountSelect) {
                return realFrom.select(columns as never, opts as never);
              }
              const builder = {
                eq() {
                  return builder;
                },
                maybeSingle() {
                  if (tableOverride.maybeSingle) {
                    return Promise.resolve().then(() =>
                      tableOverride.maybeSingle!()
                    );
                  }
                  return Promise.resolve({
                    data: null,
                    error: null,
                    status: 200,
                  });
                },
                then(
                  onfulfilled?: (value: unknown) => unknown,
                  onrejected?: (reason: unknown) => unknown
                ) {
                  const promise = tableOverride.count
                    ? Promise.resolve().then(() => tableOverride.count!())
                    : Promise.resolve({
                        data: null,
                        count: 0,
                        error: null,
                        status: 200,
                      });
                  return promise.then(onfulfilled, onrejected);
                },
              };
              return builder;
            },
          };
        }
      }
      return realClient.from(table as never);
    }) as typeof realClient.from;
    return wrapper;
  } as typeof originalSchema;
}

const VALID_V1_POST_BODY = {
  masterProductId: MASTER_ID,
  authorName: 'Wave130 Tester',
  ratingStar: 5,
  comment: 'Pin ben ca ngay, man hinh sang dep va chay rat muot.',
  criteriaRatings: {
    screen: 5,
    performance: 4,
    camera: 4,
    battery: 5,
    value: 4,
  },
};

const VALID_V2_POST_BODY = {
  masterProductId: MASTER_ID,
  formVersion: 2,
  authorName: 'Wave130 Tester',
  criteriaRatings: {
    performance: 4.5,
    camera: 4,
    battery: 5,
    display: 4,
    value: 3.5,
  },
  verdict: 'Hop nguoi chup anh nhieu, pin rat ben cho ca ngay dai.',
  pros: ['Pin dung duoc hon 8 tieng lien tuc moi ngay'],
  cons: ['Gia niem yet hoi cao so voi mat bang chung'],
};

const VALID_V2_PATCH_BODY = {
  formVersion: 2,
  criteriaRatings: {
    performance: 4,
    camera: 4,
    battery: 5,
    display: 4,
    value: 4,
  },
  verdict: 'Pin dung ca ngay ruoi, man hinh rat sang.',
  pros: ['Pin dung hon mot ngay ruoi'],
  cons: ['May hoi nang tay'],
};

const VALID_V1_PATCH_BODY = {
  ratingStar: 4,
  comment: 'Cap nhat lai danh gia sau mot thang su dung thuc te.',
};

const VALID_MUTATION_RECORD = {
  id: REVIEW_ID,
  master_product_id: MASTER_ID,
  author_name: 'Wave130 Tester',
  rating_star: 5,
  comment: VALID_V1_POST_BODY.comment,
  reviewer_type: 'user',
  criteria_ratings: VALID_V1_POST_BODY.criteriaRatings,
  verdict: VALID_V2_POST_BODY.verdict,
  flag_verdict: 'unanalyzed',
  flag_category: null,
  include_in_rating: false,
  helpfulness_weight: 0,
  created_at: '2026-12-26T00:00:00Z',
};

function makePostRequest(body: unknown): NextRequest {
  return new NextRequest('https://rate.test/api/v1/rate/reviews', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${nextToken()}`,
    },
    body: JSON.stringify(body),
  });
}

function makeItemRequest(
  method: 'PATCH' | 'DELETE',
  body?: unknown
): NextRequest {
  const headers: Record<string, string> = {
    authorization: `Bearer ${nextToken()}`,
  };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  return new NextRequest(`https://rate.test/api/v1/rate/reviews/${REVIEW_ID}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function itemCtx() {
  return { params: Promise.resolve({ id: REVIEW_ID }) };
}

function assertPrivateNoStore(res: Response, label: string): void {
  const cacheControl = res.headers.get('cache-control') ?? '';
  assert.ok(
    cacheControl.includes('private') && cacheControl.includes('no-store'),
    `${label}: expected private, no-store Cache-Control, got "${cacheControl}"`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected CORS header`
  );
}

function makeThrowingEnvelope(prop: 'data' | 'error' | 'status'): unknown {
  const obj: Record<string, unknown> = {
    data: VALID_MUTATION_RECORD,
    error: null,
    status: 200,
  };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing ${prop} getter`);
    },
  });
  return obj;
}

function makeRevokedThenableProxy(): unknown {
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

function makeRevokedDataProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({ id: REVIEW_ID }, {});
  revoke();
  return proxy;
}

async function withPollutedObjectPrototype<T>(
  props: Record<string, unknown>,
  fn: () => Promise<T>
): Promise<T> {
  const keys = Object.keys(props);
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value: props[key],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

describe('Wave 130: community review write RPC status & envelope hardening (DOS/Rate#5137)', async () => {
  const [reviewsRoute, reviewItemRoute] = await Promise.all([
    import('../reviews/route'),
    import('../reviews/[id]/route'),
  ]);

  type EndpointCase = {
    readonly name: string;
    readonly requireId: boolean;
    readonly isV2: boolean;
    readonly p0002Status: 404 | 422;
    readonly supportsDuplicate: boolean;
    readonly call: () => Promise<Response>;
  };

  const ENDPOINTS: readonly EndpointCase[] = [
    {
      name: 'POST v1',
      requireId: true,
      isV2: false,
      p0002Status: 422,
      supportsDuplicate: true,
      call: () => {
        process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';
        return reviewsRoute.POST(makePostRequest(VALID_V1_POST_BODY));
      },
    },
    {
      name: 'POST v2',
      requireId: true,
      isV2: true,
      p0002Status: 422,
      supportsDuplicate: true,
      call: () => {
        process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '1';
        return reviewsRoute.POST(makePostRequest(VALID_V2_POST_BODY));
      },
    },
    {
      name: 'PATCH v2',
      requireId: true,
      isV2: true,
      p0002Status: 404,
      supportsDuplicate: false,
      call: () =>
        reviewItemRoute.PATCH(
          makeItemRequest('PATCH', VALID_V2_PATCH_BODY),
          itemCtx()
        ),
    },
    {
      name: 'PATCH v1',
      requireId: true,
      isV2: false,
      p0002Status: 404,
      supportsDuplicate: false,
      call: () =>
        reviewItemRoute.PATCH(
          makeItemRequest('PATCH', VALID_V1_PATCH_BODY),
          itemCtx()
        ),
    },
    {
      name: 'DELETE',
      requireId: false,
      isV2: false,
      p0002Status: 404,
      supportsDuplicate: false,
      call: () => reviewItemRoute.DELETE(makeItemRequest('DELETE'), itemCtx()),
    },
  ];

  beforeEach(() => {
    directRpcOverride = null;
    directFromOverride = null;
    seenRpcNames = [];
    fetchRpcResponder = () => jsonResponse(200, VALID_MUTATION_RECORD);
    installFetchStub();
    installSchemaStub();
  });

  afterEach(() => {
    directRpcOverride = null;
    directFromOverride = null;
    globalThis.fetch = originalFetch;
    SupabaseClient.prototype.schema = originalSchema;
    if (originalV2Flag === undefined) {
      delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    } else {
      process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = originalV2Flag;
    }
  });

  it('fails closed with 503 SERVICE_UNAVAILABLE on gateway/transport outages (0, 429, 502, 503, 504, error-less 500, thrown RPC)', async () => {
    for (const ep of ENDPOINTS) {
      // Gateway/transport outage statuses (both error-less and poisoned with 54000 / PGRST202 / 42501)
      for (const status of [0, 429, 502, 503, 504] as const) {
        for (const error of [
          null,
          { code: '54000', message: 'poisoned rate limit' },
          { code: 'PGRST202', message: 'poisoned missing rpc' },
          { code: '42501', message: 'poisoned forbidden' },
        ]) {
          directRpcOverride = () => ({
            data: error ? null : VALID_MUTATION_RECORD,
            error,
            status,
          });
          const res = await ep.call();
          assert.equal(
            res.status,
            503,
            `${ep.name} status=${status} error=${JSON.stringify(error)} must return 503`
          );
          assertPrivateNoStore(res, `${ep.name} status=${status}`);
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'SERVICE_UNAVAILABLE');
        }
      }

      // Error-less HTTP 500 fails closed with 503 (never 200 ok: true)
      directRpcOverride = () => ({
        data: VALID_MUTATION_RECORD,
        error: null,
        status: 500,
      });
      const res500 = await ep.call();
      assert.equal(res500.status, 503, `${ep.name} error-less 500 -> 503`);
      assertPrivateNoStore(res500, `${ep.name} error-less 500`);
      const body500 = (await res500.json()) as { ok: boolean; code: string };
      assert.equal(body500.ok, false);
      assert.equal(body500.code, 'SERVICE_UNAVAILABLE');

      // Thrown/rejected transport error fails closed with 503 even if error carries 54000
      directRpcOverride = () =>
        Promise.reject({ code: '54000', message: 'transport failure' });
      const resThrown = await ep.call();
      assert.equal(resThrown.status, 503, `${ep.name} thrown rpc -> 503`);
      assertPrivateNoStore(resThrown, `${ep.name} thrown rpc`);
      const bodyThrown = (await resThrown.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(bodyThrown.ok, false);
      assert.equal(bodyThrown.code, 'SERVICE_UNAVAILABLE');
    }
  });

  it('never treats PGRST202 as REVIEWS_UNAVAILABLE when HTTP status is 5xx, while preserving 404 PGRST202', async () => {
    for (const ep of ENDPOINTS) {
      // HTTP 500 with PGRST202 must NOT return REVIEWS_UNAVAILABLE
      directRpcOverride = () => ({
        data: null,
        error: { code: 'PGRST202', message: 'Could not find the function' },
        status: 500,
      });
      const res500 = await ep.call();
      assert.equal(res500.status, 502, `${ep.name} 500 PGRST202 -> 502`);
      assertPrivateNoStore(res500, `${ep.name} 500 PGRST202`);
      const body500 = (await res500.json()) as { ok: boolean; code: string };
      assert.equal(body500.ok, false);
      assert.equal(body500.code, 'PERSIST_FAILED');

      // HTTP 503 with PGRST202 -> 503 SERVICE_UNAVAILABLE (not REVIEWS_UNAVAILABLE)
      directRpcOverride = () => ({
        data: null,
        error: { code: 'PGRST202', message: 'Could not find the function' },
        status: 503,
      });
      const res503 = await ep.call();
      assert.equal(res503.status, 503);
      assertPrivateNoStore(res503, `${ep.name} 503 PGRST202`);
      const body503 = (await res503.json()) as { ok: boolean; code: string };
      assert.equal(body503.ok, false);
      assert.equal(body503.code, 'SERVICE_UNAVAILABLE');

      // HTTP 404 with PGRST202 preserves 503 REVIEWS_UNAVAILABLE
      directRpcOverride = () => ({
        data: null,
        error: { code: 'PGRST202', message: 'Could not find the function' },
        status: 404,
      });
      const res404 = await ep.call();
      assert.equal(res404.status, 503);
      assertPrivateNoStore(res404, `${ep.name} 404 PGRST202`);
      const body404 = (await res404.json()) as { ok: boolean; code: string };
      assert.equal(body404.ok, false);
      assert.equal(body404.code, 'REVIEWS_UNAVAILABLE');
    }
  });

  it('fails closed with 502 PERSIST_FAILED on 204, error-less 400/1xx/3xx, invalid statuses, malformed envelopes, throwing getters, and revoked Proxies', async () => {
    const invalidStatuses: readonly unknown[] = [
      204,
      100,
      302,
      400,
      404,
      '503',
      '200',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      200.5,
      99,
      600,
      null,
    ];

    for (const ep of ENDPOINTS) {
      for (const badStatus of invalidStatuses) {
        directRpcOverride = () => ({
          data: VALID_MUTATION_RECORD,
          error: null,
          status: badStatus,
        });
        const res = await ep.call();
        assert.equal(
          res.status,
          502,
          `${ep.name} bad status=${String(badStatus)} must return 502`
        );
        assertPrivateNoStore(res, `${ep.name} bad status=${String(badStatus)}`);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'PERSIST_FAILED');
      }

      // Contradictory 200 with non-null/falsy error must fail closed (never 429 or 200)
      for (const badErr of [
        { code: '54000', message: 'contradictory' },
        '',
        0,
        false,
      ]) {
        directRpcOverride = () => ({
          data: VALID_MUTATION_RECORD,
          error: badErr,
          status: 200,
        });
        const res = await ep.call();
        assert.equal(
          res.status,
          502,
          `${ep.name} status=200 with error=${JSON.stringify(badErr)} -> 502`
        );
        assertPrivateNoStore(res, `${ep.name} status=200 with error`);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'PERSIST_FAILED');
      }

      // Malformed / non-plain / throwing / revoked envelopes
      const malformedEnvelopes: ReadonlyArray<[string, () => unknown]> = [
        ['null', () => null],
        ['undefined', () => undefined],
        ['string', () => 'ok'],
        ['array', () => [VALID_MUTATION_RECORD]],
        ['Date', () => new Date()],
        [
          'prototype-delegated',
          () =>
            Object.create({
              data: VALID_MUTATION_RECORD,
              error: null,
              status: 200,
            }),
        ],
        ['empty object', () => ({})],
        [
          'missing error key',
          () => ({ data: VALID_MUTATION_RECORD, status: 200 }),
        ],
        ['missing data key', () => ({ error: null, status: 200 })],
        ['throwing data getter', () => makeThrowingEnvelope('data')],
        ['throwing error getter', () => makeThrowingEnvelope('error')],
        ['throwing status getter', () => makeThrowingEnvelope('status')],
        ['revoked Proxy envelope', () => makeRevokedThenableProxy()],
      ];

      for (const [label, factory] of malformedEnvelopes) {
        directRpcOverride = () => factory();
        const res = await ep.call();
        assert.equal(
          res.status,
          502,
          `${ep.name} malformed (${label}) must return 502`
        );
        assertPrivateNoStore(res, `${ep.name} malformed (${label})`);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'PERSIST_FAILED');
      }
    }
  });

  it('rejects null/non-plain data on all write paths (including DELETE) and rejects empty/non-string/missing id on POST & PATCH', async () => {
    const nonPlainDataCases: ReadonlyArray<[string, () => unknown]> = [
      ['null', () => null],
      ['undefined', () => undefined],
      ['empty array', () => []],
      ['populated array', () => [VALID_MUTATION_RECORD]],
      ['string', () => 'ok'],
      ['number', () => 123],
      ['Date', () => new Date()],
      ['revoked Proxy data', () => makeRevokedDataProxy()],
    ];

    for (const ep of ENDPOINTS) {
      for (const [label, dataFactory] of nonPlainDataCases) {
        directRpcOverride = () => ({
          data: dataFactory(),
          error: null,
          status: 200,
        });
        const res = await ep.call();
        assert.equal(
          res.status,
          502,
          `${ep.name} non-plain data (${label}) must fail closed with 502`
        );
        assertPrivateNoStore(res, `${ep.name} non-plain data (${label})`);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'PERSIST_FAILED');
      }

      if (ep.requireId) {
        const badIdPayloads: ReadonlyArray<
          [string, () => Record<string, unknown>]
        > = [
          ['missing id', () => ({ master_product_id: MASTER_ID })],
          ['null id', () => ({ id: null })],
          ['empty string id', () => ({ id: '' })],
          ['whitespace id', () => ({ id: '   \t  ' })],
          ['numeric id', () => ({ id: 12345 })],
          ['boolean id', () => ({ id: true })],
          ['object id', () => ({ id: {} })],
          ['lone surrogate id', () => ({ id: 'bad\uD800id' })],
          ['control char id', () => ({ id: 'bad\nid' })],
          [
            'throwing id getter',
            () => {
              const obj: Record<string, unknown> = {};
              Object.defineProperty(obj, 'id', {
                enumerable: true,
                configurable: true,
                get() {
                  throw new Error('id getter exploded');
                },
              });
              return obj;
            },
          ],
        ];

        for (const [label, payloadFactory] of badIdPayloads) {
          directRpcOverride = () => ({
            data: payloadFactory(),
            error: null,
            status: 200,
          });
          const res = await ep.call();
          assert.equal(
            res.status,
            502,
            `${ep.name} bad id (${label}) must fail closed with 502`
          );
          assertPrivateNoStore(res, `${ep.name} bad id (${label})`);
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'PERSIST_FAILED');
        }
      }
    }

    // DELETE succeeds cleanly on valid 200 plain-record data
    directRpcOverride = () => ({
      data: { ok: true, id: REVIEW_ID, master_product_id: MASTER_ID },
      error: null,
      status: 200,
    });
    const delOk = await reviewItemRoute.DELETE(
      makeItemRequest('DELETE'),
      itemCtx()
    );
    assert.equal(delOk.status, 200);
    assertPrivateNoStore(delOk, 'DELETE 200 valid plain record');
    const delBody = (await delOk.json()) as {
      ok: boolean;
      id: string;
      masterProductId: string | null;
    };
    assert.equal(delBody.ok, true);
    assert.equal(delBody.id, REVIEW_ID);
    assert.equal(delBody.masterProductId, MASTER_ID);
  });

  it('preserves deliberate Postgres SQLSTATE rejections on HTTP 400 and 500 while blocking prototype-polluted/inherited/throwing error codes', async () => {
    for (const ep of ENDPOINTS) {
      for (const httpStatus of [400, 500] as const) {
        // 54000 -> 429 RATE_LIMIT_EXCEEDED + Retry-After: 86400
        directRpcOverride = () => ({
          data: null,
          error: { code: '54000', message: 'daily limit reached' },
          status: httpStatus,
        });
        const res54000 = await ep.call();
        assert.equal(
          res54000.status,
          429,
          `${ep.name} HTTP ${httpStatus} 54000 -> 429`
        );
        assert.equal(res54000.headers.get('retry-after'), '86400');
        assertPrivateNoStore(res54000, `${ep.name} HTTP ${httpStatus} 54000`);
        assert.equal(
          ((await res54000.json()) as { code: string }).code,
          'RATE_LIMIT_EXCEEDED'
        );

        // 42501 -> 403 FORBIDDEN
        directRpcOverride = () => ({
          data: null,
          error: { code: '42501', message: 'not eligible' },
          status: httpStatus,
        });
        const res42501 = await ep.call();
        assert.equal(
          res42501.status,
          403,
          `${ep.name} HTTP ${httpStatus} 42501 -> 403`
        );
        assertPrivateNoStore(res42501, `${ep.name} HTTP ${httpStatus} 42501`);
        assert.equal(
          ((await res42501.json()) as { code: string }).code,
          'FORBIDDEN'
        );

        // P0002 -> 404 (PATCH/DELETE) or 422 (POST without master_product_id detail)
        directRpcOverride = () => ({
          data: null,
          error: { code: 'P0002', message: 'not found' },
          status: httpStatus,
        });
        const resP0002 = await ep.call();
        assert.equal(
          resP0002.status,
          ep.p0002Status,
          `${ep.name} HTTP ${httpStatus} P0002 -> ${ep.p0002Status}`
        );
        assertPrivateNoStore(resP0002, `${ep.name} HTTP ${httpStatus} P0002`);

        // 23505 -> 409 DUPLICATE_REVIEW (POST v1 & v2)
        if (ep.supportsDuplicate) {
          directRpcOverride = () => ({
            data: null,
            error: { code: '23505', message: 'duplicate review' },
            status: httpStatus,
          });
          const res23505 = await ep.call();
          assert.equal(
            res23505.status,
            409,
            `${ep.name} HTTP ${httpStatus} 23505 -> 409`
          );
          assertPrivateNoStore(res23505, `${ep.name} HTTP ${httpStatus} 23505`);
          assert.equal(
            ((await res23505.json()) as { code: string }).code,
            'DUPLICATE_REVIEW'
          );
        }

        // 22023 -> 400 INVALID_REVIEW (v2 field error) or 400 REJECTED (v1/DELETE)
        directRpcOverride = () => ({
          data: null,
          error: { code: '22023', message: 'bad field', details: 'verdict' },
          status: httpStatus,
        });
        const res22023 = await ep.call();
        assert.equal(
          res22023.status,
          400,
          `${ep.name} HTTP ${httpStatus} 22023 -> 400`
        );
        assertPrivateNoStore(res22023, `${ep.name} HTTP ${httpStatus} 22023`);
        const body22023 = (await res22023.json()) as {
          code: string;
          fieldErrors?: Array<{ field: string; key: string }>;
        };
        if (ep.isV2) {
          assert.equal(body22023.code, 'INVALID_REVIEW');
          assert.deepEqual(body22023.fieldErrors, [
            { field: 'verdict', key: 'v2ErrRejected' },
          ]);
        } else {
          assert.equal(body22023.code, 'REJECTED');
        }
      }

      // POST v2 P0002 with details: 'master_product_id' on HTTP 500 -> 404 NOT_FOUND
      if (ep.name === 'POST v2') {
        directRpcOverride = () => ({
          data: null,
          error: {
            code: 'P0002',
            message: 'missing master product',
            details: 'master_product_id',
          },
          status: 500,
        });
        const resV2NotFound = await ep.call();
        assert.equal(resV2NotFound.status, 404);
        assertPrivateNoStore(
          resV2NotFound,
          'POST v2 HTTP 500 P0002 master_product_id'
        );
        assert.equal(
          ((await resV2NotFound.json()) as { code: string }).code,
          'NOT_FOUND'
        );
      }

      // Prototype-polluted / inherited / throwing error.code on HTTP 500 MUST NOT map 54000
      await withPollutedObjectPrototype(
        {
          code: '54000',
          data: VALID_MUTATION_RECORD,
          id: REVIEW_ID,
          status: 200,
        },
        async () => {
          directRpcOverride = () => ({
            data: null,
            error: { message: 'no own code' },
            status: 500,
          });
          const resPolluted = await ep.call();
          assert.equal(
            resPolluted.status,
            502,
            `${ep.name} HTTP 500 polluted 54000 -> 502`
          );
          assertPrivateNoStore(resPolluted, `${ep.name} polluted 54000`);
          assert.equal(
            ((await resPolluted.json()) as { code: string }).code,
            'PERSIST_FAILED'
          );
        }
      );

      const inheritedError = Object.create({ code: '54000' }) as Record<
        string,
        unknown
      >;
      inheritedError.message = 'inherited only';
      directRpcOverride = () => ({
        data: null,
        error: inheritedError,
        status: 500,
      });
      const resInherited = await ep.call();
      assert.equal(resInherited.status, 502);
      assert.equal(
        ((await resInherited.json()) as { code: string }).code,
        'PERSIST_FAILED'
      );

      const throwingCodeError: Record<string, unknown> = {
        message: 'throwing code getter',
      };
      Object.defineProperty(throwingCodeError, 'code', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('hostile code getter');
        },
      });
      directRpcOverride = () => ({
        data: null,
        error: throwingCodeError,
        status: 500,
      });
      const resThrowingCode = await ep.call();
      assert.equal(resThrowingCode.status, 502);
      assert.equal(
        ((await resThrowingCode.json()) as { code: string }).code,
        'PERSIST_FAILED'
      );
    }
  });

  it('hardens shouldRouteToListinglessV2 so error-less non-2xx/invalid statuses on master_products and products fail closed instead of misrouting', async () => {
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';

    const listinglessV2Body = {
      ...VALID_V2_POST_BODY,
      masterProductId: LISTINGLESS_MASTER_ID,
    };

    // Baseline: healthy 200 master_products + 200 products count=0 routes to submit_community_review_v2
    directFromOverride = (table) => {
      if (table === 'master_products') {
        return {
          maybeSingle: () => ({
            data: { entity_type: 'product', min_price: 0, merchant_count: 0 },
            error: null,
            status: 200,
          }),
        };
      }
      if (table === 'products') {
        return {
          count: () => ({
            data: null,
            count: 0,
            error: null,
            status: 200,
          }),
        };
      }
      return null;
    };
    directRpcOverride = () => ({
      data: VALID_MUTATION_RECORD,
      error: null,
      status: 200,
    });
    seenRpcNames = [];
    const okRes = await reviewsRoute.POST(makePostRequest(listinglessV2Body));
    assert.equal(okRes.status, 200);
    assert.ok(seenRpcNames.includes('submit_community_review_v2'));

    // Failing master_products query envelopes must fail closed (do NOT route to v2)
    const badMasterEnvelopes: ReadonlyArray<[string, () => unknown]> = [
      [
        'error-less 503',
        () => ({
          data: { entity_type: 'place', min_price: 0, merchant_count: 0 },
          error: null,
          status: 503,
        }),
      ],
      [
        'error-less 500',
        () => ({
          data: { entity_type: 'place', min_price: 0, merchant_count: 0 },
          error: null,
          status: 500,
        }),
      ],
      [
        'error-less 0',
        () => ({
          data: { entity_type: 'place', min_price: 0, merchant_count: 0 },
          error: null,
          status: 0,
        }),
      ],
      [
        'error-less 204',
        () => ({
          data: { entity_type: 'place', min_price: 0, merchant_count: 0 },
          error: null,
          status: 204,
        }),
      ],
      [
        'invalid string status',
        () => ({
          data: { entity_type: 'place', min_price: 0, merchant_count: 0 },
          error: null,
          status: '200',
        }),
      ],
      [
        'non-null error on 200',
        () => ({
          data: { entity_type: 'place', min_price: 0, merchant_count: 0 },
          error: { message: 'upstream error' },
          status: 200,
        }),
      ],
      ['throwing status getter', () => makeThrowingEnvelope('status')],
    ];

    for (const [label, factory] of badMasterEnvelopes) {
      directFromOverride = (table) =>
        table === 'master_products' ? { maybeSingle: factory } : null;
      seenRpcNames = [];
      const res = await reviewsRoute.POST(makePostRequest(listinglessV2Body));
      assert.equal(
        seenRpcNames.length,
        0,
        `master_products ${label} must not invoke any review submission RPC`
      );
      assert.equal(
        res.status,
        503,
        `master_products ${label} fails closed with 503 SERVICE_UNAVAILABLE`
      );
      assertPrivateNoStore(res, `master_products ${label}`);
      const masterErrBody = (await res.json()) as {
        ok?: boolean;
        code?: string;
      };
      assert.equal(masterErrBody.ok, false);
      assert.equal(masterErrBody.code, 'SERVICE_UNAVAILABLE');
    }

    // Failing products count envelopes must fail closed (do NOT route to v2)
    const badCountEnvelopes: ReadonlyArray<[string, () => unknown]> = [
      [
        'error-less 503',
        () => ({ data: null, count: 0, error: null, status: 503 }),
      ],
      [
        'error-less 500',
        () => ({ data: null, count: 0, error: null, status: 500 }),
      ],
      [
        'error-less 0',
        () => ({ data: null, count: 0, error: null, status: 0 }),
      ],
      [
        'error-less 204',
        () => ({ data: null, count: 0, error: null, status: 204 }),
      ],
      [
        'error-less 400',
        () => ({ data: null, count: 0, error: null, status: 400 }),
      ],
      [
        'invalid string status',
        () => ({ data: null, count: 0, error: null, status: '200' }),
      ],
      [
        'falsy non-null error',
        () => ({ data: null, count: 0, error: '', status: 200 }),
      ],
      ['-0 count', () => ({ data: null, count: -0, error: null, status: 200 })],
      [
        'throwing count getter',
        () => {
          const obj: Record<string, unknown> = {
            data: null,
            error: null,
            status: 200,
          };
          Object.defineProperty(obj, 'count', {
            enumerable: true,
            configurable: true,
            get() {
              throw new Error('count getter exploded');
            },
          });
          return obj;
        },
      ],
    ];

    for (const [label, factory] of badCountEnvelopes) {
      directFromOverride = (table) => {
        if (table === 'master_products') {
          return {
            maybeSingle: () => ({
              data: { entity_type: 'product', min_price: 0, merchant_count: 0 },
              error: null,
              status: 200,
            }),
          };
        }
        if (table === 'products') {
          return { count: factory };
        }
        return null;
      };
      seenRpcNames = [];
      const res = await reviewsRoute.POST(makePostRequest(listinglessV2Body));
      assert.equal(
        seenRpcNames.length,
        0,
        `products count ${label} must not invoke any review submission RPC`
      );
      assert.equal(res.status, 503);
      assertPrivateNoStore(res, `products count ${label}`);
      const countErrBody = (await res.json()) as {
        ok?: boolean;
        code?: string;
      };
      assert.equal(countErrBody.ok, false);
      assert.equal(countErrBody.code, 'SERVICE_UNAVAILABLE');
    }

    // Object.prototype.count = 0 must not cause misrouting when own count is missing
    await withPollutedObjectPrototype({ count: 0 }, async () => {
      directFromOverride = (table) => {
        if (table === 'master_products') {
          return {
            maybeSingle: () => ({
              data: { entity_type: 'product', min_price: 0, merchant_count: 0 },
              error: null,
              status: 200,
            }),
          };
        }
        if (table === 'products') {
          return { count: () => ({ data: null, error: null, status: 200 }) };
        }
        return null;
      };
      seenRpcNames = [];
      const res = await reviewsRoute.POST(makePostRequest(listinglessV2Body));
      assert.equal(seenRpcNames.length, 0);
      assert.equal(res.status, 503);
      assertPrivateNoStore(res, 'products count polluted prototype');
      const pollutedBody = (await res.json()) as {
        ok?: boolean;
        code?: string;
      };
      assert.equal(pollutedBody.ok, false);
      assert.equal(pollutedBody.code, 'SERVICE_UNAVAILABLE');
    });
  });

  it('validates exported envelope helpers and submitCommunityReviewV2 directly', async () => {
    // Direct validatePostgrestRpcEnvelope checks
    assert.equal(
      validatePostgrestRpcEnvelope(
        { data: { id: REVIEW_ID }, error: null, status: 200 },
        { requireId: true }
      ).ok,
      true
    );
    assert.equal(
      validatePostgrestRpcEnvelope(
        { data: { id: '' }, error: null, status: 200 },
        { requireId: true }
      ).ok,
      false
    );
    assert.equal(
      validatePostgrestRpcEnvelope(
        { data: { ok: true }, error: null, status: 201 },
        { requireId: false }
      ).ok,
      true
    );
    assert.equal(
      validatePostgrestRpcEnvelope(
        { data: { ok: true }, error: null, status: 204 },
        { requireId: false }
      ).ok,
      false
    );

    // Direct record and count envelope validators
    assert.equal(
      validatePostgrestRecordEnvelope({
        data: { entity_type: 'place' },
        error: null,
        status: 200,
      }).ok,
      true
    );
    assert.equal(
      validatePostgrestRecordEnvelope({
        data: { entity_type: 'place' },
        error: null,
        status: 503,
      }).ok,
      false
    );
    assert.deepEqual(
      validatePostgrestCountEnvelope({
        data: null,
        count: 0,
        error: null,
        status: 200,
      }),
      { ok: true, count: 0 }
    );
    assert.deepEqual(
      validatePostgrestCountEnvelope({
        data: null,
        count: 0,
        error: null,
        status: 204,
      }),
      { ok: false }
    );

    // Direct submitCommunityReviewV2 outage flag on status 503
    const outageClient = {
      rpc: async () => ({
        data: null,
        error: { code: '54000', message: 'gateway' },
        status: 503,
      }),
    };
    const v2Outage = await submitCommunityReviewV2(outageClient as never, {
      masterProductId: MASTER_ID,
      authorName: 'Tester',
      variation: null,
      comment: null,
      ratingStar: 4.5,
      criteriaVersion: 1,
      criteriaRatings: { battery: 5 },
      verdict: 'Good phone',
      pros: ['Great battery'],
      cons: ['Heavy'],
      criterionPoints: {},
    });
    assert.equal(v2Outage.ok, false);
    if (!v2Outage.ok) {
      assert.equal(v2Outage.outage, true);
      assert.equal(v2Outage.missing, false);
    }
  });
});
