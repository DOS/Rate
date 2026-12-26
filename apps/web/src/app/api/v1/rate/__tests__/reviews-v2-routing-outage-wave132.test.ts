/**
 * Wave 132 regression tests (DOS/Rate#5159):
 * Verifies that `POST /api/v1/rate/reviews` fails closed with HTTP 503
 * `SERVICE_UNAVAILABLE` (with `Cache-Control: private, no-store`) whenever
 * catalog or listing lookups fail during listingless v2 routing or inside
 * `submitReviewV2`, while preserving v1 fallback for non-v2 payloads,
 * unpublished products, genuine 2xx empty `master_products` lookups, and
 * standard retail listings.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { SupabaseClient } from '@supabase/supabase-js';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const REVIEW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-515900000001';
const PHONES_CATEGORY_ID = '77777777-8888-4777-8666-515900000001';
const ORG_CATEGORY_ID = '77777777-8888-4777-8666-515900000002';
const EXPECTED_OUTAGE_ERROR =
  'Dịch vụ đánh giá tạm thời không khả dụng, vui lòng thử lại sau.';

const originalFetch = globalThis.fetch;
const originalSchema = SupabaseClient.prototype.schema;
const originalV2Flag = process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;

let tokenCounter = 0;
function nextToken(): string {
  tokenCounter += 1;
  return `wave132-token-${tokenCounter}`;
}

function userIdForToken(token: string): string {
  const num = token.replace(/\D+/g, '').padStart(12, '0').slice(-12);
  return `11111111-2222-4333-8444-${num}`;
}

let masterIdCounter = 0;
function nextMasterId(): string {
  masterIdCounter += 1;
  return `99999999-8888-4777-8666-5159${String(masterIdCounter).padStart(8, '0')}`;
}

const VALID_MUTATION_RECORD = {
  id: REVIEW_ID,
  master_product_id: '99999999-8888-4777-8666-515900000000',
  author_name: 'Tester',
  rating_star: 5,
  comment: 'Solid product with great daily performance.',
  reviewer_type: 'user',
  criteria_ratings: {
    performance: 5,
    camera: 4,
    battery: 5,
    display: 4,
    value: 4,
  },
  verdict: 'unanalyzed',
  flag_verdict: 'unanalyzed',
  flag_category: null,
  include_in_rating: false,
  helpfulness_weight: 0,
  created_at: '2026-12-26T00:00:00Z',
};

function makeV2Body(masterProductId: string): Record<string, unknown> {
  return {
    masterProductId,
    formVersion: 2,
    authorName: 'Tester',
    criteriaRatings: {
      performance: 4.5,
      camera: 4,
      battery: 5,
      display: 4,
      value: 4,
    },
    verdict: 'Very solid option for everyday photography and battery life.',
    pros: ['Long battery life across a full day of mixed usage'],
    cons: ['Price is slightly high compared to peers'],
  };
}

function makeOrgV2Body(masterProductId: string): Record<string, unknown> {
  return {
    masterProductId,
    formVersion: 2,
    authorName: 'Tester',
    criteriaRatings: {
      legal_track_record: 5,
      delivery_timeliness: 4.5,
      handover_quality: 4,
    },
    verdict: 'Transparent legal documents and consistent handover quality.',
    pros: ['Delivered on schedule according to the purchase agreement'],
    cons: ['Monthly management fee is slightly higher than nearby projects'],
  };
}

function makeV1Body(masterProductId: string): Record<string, unknown> {
  return {
    masterProductId,
    authorName: 'Tester',
    ratingStar: 5,
    comment: 'Great everyday phone with reliable battery and bright screen.',
    criteriaRatings: {
      screen: 5,
      performance: 4,
      camera: 4,
      battery: 5,
      value: 4,
    },
  };
}

let categoryFetchOverride:
  | ((
      masterId: string,
      isSingleObject: boolean
    ) => Response | Promise<Response>)
  | null = null;

let directFromOverride:
  | ((table: string) => {
      maybeSingle?: () => unknown | Promise<unknown>;
      count?: () => unknown | Promise<unknown>;
    } | null)
  | null = null;

let directRpcOverride:
  ((rpcName: string, args: unknown) => unknown | Promise<unknown>) | null =
  null;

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
      if (auth.startsWith('Bearer wave132-token-')) {
        const token = auth.slice('Bearer '.length);
        return jsonResponse(200, {
          id: userIdForToken(token),
          email: 'wave132@rate.test',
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
      return jsonResponse(200, VALID_MUTATION_RECORD);
    }

    if (url.pathname.endsWith('/rest/v1/categories')) {
      const rows = [
        { id: PHONES_CATEGORY_ID, slug: 'smartphones' },
        { id: ORG_CATEGORY_ID, slug: 'real-estate-developers' },
      ];
      return jsonResponse(200, isSingleObject ? rows[0] : rows);
    }

    if (url.pathname.endsWith('/rest/v1/master_products')) {
      const idFilter = url.searchParams.get('id') ?? '';
      const masterId = idFilter.startsWith('eq.') ? idFilter.slice(3) : '';
      if (
        categoryFetchOverride &&
        url.searchParams.get('status') === 'eq.published'
      ) {
        return categoryFetchOverride(masterId, isSingleObject);
      }
      const row = {
        id: masterId,
        slug: `product-${masterId.slice(-8)}`,
        category_id: PHONES_CATEGORY_ID,
        status: 'published',
        entity_type: 'product',
        min_price: 0,
        merchant_count: 0,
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
  } as typeof SupabaseClient.prototype.schema;
}

function makePostRequest(body: unknown): NextRequest {
  return new NextRequest('https://rate.vn/api/v1/rate/reviews', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${nextToken()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

async function assertServiceUnavailable(
  res: Response,
  label: string
): Promise<void> {
  assert.equal(
    res.status,
    503,
    `${label}: expected HTTP 503 SERVICE_UNAVAILABLE, got ${res.status}`
  );
  assert.equal(
    res.headers.get('cache-control'),
    'private, no-store',
    `${label}: must include private, no-store`
  );
  const body = (await res.json()) as {
    ok?: boolean;
    code?: string;
    error?: string;
  };
  assert.equal(body.ok, false, `${label}: ok must be false`);
  assert.equal(
    body.code,
    'SERVICE_UNAVAILABLE',
    `${label}: code must be SERVICE_UNAVAILABLE`
  );
  assert.equal(
    body.error,
    EXPECTED_OUTAGE_ERROR,
    `${label}: error message must match service unavailable copy`
  );
  assert.equal(
    seenRpcNames.length,
    0,
    `${label}: must not invoke any review submission RPC on lookup outage`
  );
}

function makeThrowingEnvelope(prop: 'data' | 'error' | 'status'): object {
  const obj: Record<string, unknown> = {
    data: { entity_type: 'place', min_price: 0, merchant_count: 0 },
    error: null,
    status: 200,
  };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter exploded on ${prop}`);
    },
  });
  return obj;
}

async function withPollutedObjectPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void>
): Promise<void> {
  const keys = Object.keys(props);
  for (const key of keys) {
    Object.defineProperty(Object.prototype, key, {
      value: props[key],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
}

describe('POST /api/v1/rate/reviews listingless v2 routing and submitReviewV2 outage guards (DOS/Rate#5159)', () => {
  let reviewsRoute: typeof import('@/app/api/v1/rate/reviews/route');

  beforeEach(async () => {
    categoryFetchOverride = null;
    directFromOverride = null;
    directRpcOverride = null;
    seenRpcNames = [];
    installFetchStub();
    installSchemaStub();
    reviewsRoute = await import('@/app/api/v1/rate/reviews/route');
  });

  afterEach(() => {
    categoryFetchOverride = null;
    directFromOverride = null;
    directRpcOverride = null;
    globalThis.fetch = originalFetch;
    SupabaseClient.prototype.schema = originalSchema;
    if (originalV2Flag === undefined) {
      delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    } else {
      process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = originalV2Flag;
    }
  });

  it('preserves the exact Next.js 16 route export surface', () => {
    assert.deepEqual(Object.keys(reviewsRoute).sort(), [
      'GET',
      'OPTIONS',
      'POST',
      'toReviewItem',
    ]);
  });

  it('returns 503 SERVICE_UNAVAILABLE when category cache lookup throws under NEXT_PUBLIC_RATE_REVIEW_FORM_V2=0', async () => {
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';

    // 1. PostgREST 503 outage in getCachedPublishedMasterProductCategory (RateDataUnavailableError)
    const masterId503 = nextMasterId();
    categoryFetchOverride = () =>
      jsonResponse(503, { code: 'PGRST002', message: 'schema cache outage' });
    seenRpcNames = [];
    const res503 = await reviewsRoute.POST(
      makePostRequest(makeV2Body(masterId503))
    );
    await assertServiceUnavailable(res503, 'category cache HTTP 503');

    // 2. Network / transport rejection in getCachedPublishedMasterProductCategory
    const masterIdNet = nextMasterId();
    categoryFetchOverride = () =>
      Promise.reject(new TypeError('fetch failed: ECONNRESET'));
    seenRpcNames = [];
    const resNet = await reviewsRoute.POST(
      makePostRequest(makeV2Body(masterIdNet))
    );
    await assertServiceUnavailable(resNet, 'category cache transport error');
  });

  it('returns 503 SERVICE_UNAVAILABLE for every master_products lookup outage, malformed envelope, or non-plain data', async () => {
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';

    const masterOutageCases: ReadonlyArray<[string, () => unknown]> = [
      [
        '503 with populated data',
        () => ({
          data: { entity_type: 'place', min_price: 0, merchant_count: 0 },
          error: null,
          status: 503,
        }),
      ],
      [
        '500 with populated data',
        () => ({
          data: { entity_type: 'place', min_price: 0, merchant_count: 0 },
          error: null,
          status: 500,
        }),
      ],
      [
        'status 0 with populated data',
        () => ({
          data: { entity_type: 'place', min_price: 0, merchant_count: 0 },
          error: null,
          status: 0,
        }),
      ],
      [
        'status 204 with populated data',
        () => ({
          data: { entity_type: 'place', min_price: 0, merchant_count: 0 },
          error: null,
          status: 204,
        }),
      ],
      [
        'status 503 with null data',
        () => ({ data: null, error: null, status: 503 }),
      ],
      [
        'status 500 with null data',
        () => ({ data: null, error: null, status: 500 }),
      ],
      [
        'status 0 with null data',
        () => ({ data: null, error: null, status: 0 }),
      ],
      [
        'status 204 with null data',
        () => ({ data: null, error: null, status: 204 }),
      ],
      [
        'status 400 with null data',
        () => ({ data: null, error: null, status: 400 }),
      ],
      [
        'invalid string status with null data',
        () => ({ data: null, error: null, status: '200' }),
      ],
      [
        'negative zero status with null data',
        () => ({ data: null, error: null, status: -0 }),
      ],
      [
        'PostgREST error with null data on 200',
        () => ({
          data: null,
          error: { code: '57014', message: 'statement timeout' },
          status: 200,
        }),
      ],
      [
        'falsy non-null error string with null data',
        () => ({ data: null, error: '', status: 200 }),
      ],
      [
        'undefined error with null data',
        () => ({ data: null, error: undefined, status: 200 }),
      ],
      ['non-plain array data', () => ({ data: [], error: null, status: 200 })],
      [
        'non-plain string data',
        () => ({ data: 'not-a-row', error: null, status: 200 }),
      ],
      ['non-plain number data', () => ({ data: 42, error: null, status: 200 })],
      ['null envelope', () => null],
      ['undefined envelope', () => undefined],
      ['array envelope', () => []],
      ['missing data field', () => ({ error: null, status: 200 })],
      ['missing error field', () => ({ data: null, status: 200 })],
      ['throwing data getter', () => makeThrowingEnvelope('data')],
      ['throwing error getter', () => makeThrowingEnvelope('error')],
      ['throwing status getter', () => makeThrowingEnvelope('status')],
      [
        'throwing entity_type getter on row',
        () => {
          const row: Record<string, unknown> = {
            min_price: 0,
            merchant_count: 0,
          };
          Object.defineProperty(row, 'entity_type', {
            enumerable: true,
            configurable: true,
            get() {
              throw new Error('entity_type getter exploded');
            },
          });
          return { data: row, error: null, status: 200 };
        },
      ],
      [
        'revoked Proxy envelope',
        () => {
          const { proxy, revoke } = Proxy.revocable(
            { data: null, error: null, status: 200 },
            {}
          );
          revoke();
          return proxy;
        },
      ],
      [
        'rejected maybeSingle promise',
        () => Promise.reject(new Error('master_products socket closed')),
      ],
      [
        'synchronous throw from maybeSingle',
        () => {
          throw new Error('master_products sync boom');
        },
      ],
    ];

    for (const [label, factory] of masterOutageCases) {
      const masterId = nextMasterId();
      directFromOverride = (table) =>
        table === 'master_products' ? { maybeSingle: factory } : null;
      seenRpcNames = [];
      const res = await reviewsRoute.POST(
        makePostRequest(makeV2Body(masterId))
      );
      await assertServiceUnavailable(res, `master_products ${label}`);
    }

    // Prototype pollution must not forge an empty 200 maybeSingle envelope
    await withPollutedObjectPrototype(
      { data: null, error: null, status: 200 },
      async () => {
        const masterId = nextMasterId();
        directFromOverride = (table) =>
          table === 'master_products' ? { maybeSingle: () => ({}) } : null;
        seenRpcNames = [];
        const res = await reviewsRoute.POST(
          makePostRequest(makeV2Body(masterId))
        );
        await assertServiceUnavailable(
          res,
          'master_products polluted prototype empty object'
        );
      }
    );
  });

  it('returns 503 SERVICE_UNAVAILABLE when products count lookup fails or rejects', async () => {
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';

    const countOutageCases: ReadonlyArray<[string, () => unknown]> = [
      [
        'status 503',
        () => ({ data: null, count: 0, error: null, status: 503 }),
      ],
      [
        'status 500',
        () => ({ data: null, count: 0, error: null, status: 500 }),
      ],
      ['status 0', () => ({ data: null, count: 0, error: null, status: 0 })],
      [
        'status 204',
        () => ({ data: null, count: 0, error: null, status: 204 }),
      ],
      [
        'PostgREST error',
        () => ({
          data: null,
          count: null,
          error: { code: '57014', message: 'timeout' },
          status: 500,
        }),
      ],
      [
        'negative zero count',
        () => ({ data: null, count: -0, error: null, status: 200 }),
      ],
      ['missing count', () => ({ data: null, error: null, status: 200 })],
      [
        'rejected products count promise',
        () => Promise.reject(new Error('products count network outage')),
      ],
    ];

    for (const [label, factory] of countOutageCases) {
      const masterId = nextMasterId();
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
      const res = await reviewsRoute.POST(
        makePostRequest(makeV2Body(masterId))
      );
      await assertServiceUnavailable(res, `products count ${label}`);
    }
  });

  it('falls back to v1 (not 503) for genuine 2xx empty master_products, unpublished products, standard retail listings, and v1 payloads', async () => {
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';

    // 1. Genuine 2xx empty master_products (.maybeSingle() -> { data: null, error: null, status: 200 })
    {
      const masterId = nextMasterId();
      directFromOverride = (table) =>
        table === 'master_products'
          ? {
              maybeSingle: () => ({
                data: null,
                error: null,
                status: 200,
              }),
            }
          : null;
      seenRpcNames = [];
      const res = await reviewsRoute.POST(
        makePostRequest(makeV2Body(masterId))
      );
      assert.equal(
        res.status,
        400,
        'valid 2xx empty master_products must return v1 decision -> 400 INVALID_BODY'
      );
      assert.equal(
        ((await res.json()) as { code: string }).code,
        'INVALID_BODY'
      );
      assert.equal(seenRpcNames.length, 0);
    }

    // 2. Unpublished product (category lookup succeeds with published: false)
    {
      const masterId = nextMasterId();
      categoryFetchOverride = () => jsonResponse(200, null);
      seenRpcNames = [];
      const res = await reviewsRoute.POST(
        makePostRequest(makeV2Body(masterId))
      );
      assert.equal(
        res.status,
        400,
        'unpublished product must return v1 decision -> 400 INVALID_BODY'
      );
      assert.equal(
        ((await res.json()) as { code: string }).code,
        'INVALID_BODY'
      );
      assert.equal(seenRpcNames.length, 0);
    }

    // 3. Standard retail listing with positive price/merchants
    {
      const masterId = nextMasterId();
      categoryFetchOverride = null;
      directFromOverride = (table) =>
        table === 'master_products'
          ? {
              maybeSingle: () => ({
                data: {
                  entity_type: 'product',
                  min_price: 15_000_000,
                  merchant_count: 3,
                },
                error: null,
                status: 200,
              }),
            }
          : null;
      seenRpcNames = [];
      const res = await reviewsRoute.POST(
        makePostRequest(makeV2Body(masterId))
      );
      assert.equal(res.status, 400);
      assert.equal(
        ((await res.json()) as { code: string }).code,
        'INVALID_BODY'
      );
      assert.equal(seenRpcNames.length, 0);
    }

    // 4. Listingless metrics on master_products, but products count > 0
    {
      const masterId = nextMasterId();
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
              count: 2,
              error: null,
              status: 200,
            }),
          };
        }
        return null;
      };
      seenRpcNames = [];
      const res = await reviewsRoute.POST(
        makePostRequest(makeV2Body(masterId))
      );
      assert.equal(res.status, 400);
      assert.equal(
        ((await res.json()) as { code: string }).code,
        'INVALID_BODY'
      );
      assert.equal(seenRpcNames.length, 0);
    }

    // 5. Valid v1 payload short-circuits before catalog lookup and submits through v1 RPC
    {
      const masterId = nextMasterId();
      categoryFetchOverride = () =>
        jsonResponse(503, {
          code: 'PGRST002',
          message: 'should not be called',
        });
      directFromOverride = null;
      directRpcOverride = () => ({
        data: { ...VALID_MUTATION_RECORD, master_product_id: masterId },
        error: null,
        status: 200,
      });
      seenRpcNames = [];
      const res = await reviewsRoute.POST(
        makePostRequest(makeV1Body(masterId))
      );
      assert.equal(res.status, 200);
      assert.deepEqual(seenRpcNames, ['submit_community_review']);
    }
  });

  it('routes normal listingless and place items to submit_community_review_v2 when NEXT_PUBLIC_RATE_REVIEW_FORM_V2=0', async () => {
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';

    // 1. Listingless product (min_price=0, merchant_count=0, products count=0)
    {
      const masterId = nextMasterId();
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
        data: { ...VALID_MUTATION_RECORD, master_product_id: masterId },
        error: null,
        status: 200,
      });
      seenRpcNames = [];
      const res = await reviewsRoute.POST(
        makePostRequest(makeV2Body(masterId))
      );
      assert.equal(res.status, 200);
      assert.deepEqual(seenRpcNames, ['submit_community_review_v2']);
    }

    // 2. Organization category slug routes directly to v2 without requiring products count
    {
      const masterId = nextMasterId();
      categoryFetchOverride = (id, isSingleObject) => {
        const row = {
          id,
          category_id: ORG_CATEGORY_ID,
          status: 'published',
        };
        return jsonResponse(200, isSingleObject ? row : [row]);
      };
      directFromOverride = null;
      directRpcOverride = () => ({
        data: { ...VALID_MUTATION_RECORD, master_product_id: masterId },
        error: null,
        status: 200,
      });
      seenRpcNames = [];
      const res = await reviewsRoute.POST(
        makePostRequest(makeOrgV2Body(masterId))
      );
      assert.equal(res.status, 200);
      assert.deepEqual(seenRpcNames, ['submit_community_review_v2']);
    }
  });

  it('returns 503 SERVICE_UNAVAILABLE instead of 500 when submitReviewV2 category lookup fails under NEXT_PUBLIC_RATE_REVIEW_FORM_V2=1', async () => {
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '1';

    // 1. RateDataUnavailableError via PostgREST 503 outage
    {
      const masterId = nextMasterId();
      categoryFetchOverride = () =>
        jsonResponse(503, { code: 'PGRST002', message: 'schema cache outage' });
      seenRpcNames = [];
      const res = await reviewsRoute.POST(
        makePostRequest(makeV2Body(masterId))
      );
      await assertServiceUnavailable(res, 'submitReviewV2 HTTP 503 outage');
    }

    // 2. Transient transport failure in category lookup
    {
      const masterId = nextMasterId();
      categoryFetchOverride = () =>
        Promise.reject(new TypeError('fetch failed: upstream reset'));
      seenRpcNames = [];
      const res = await reviewsRoute.POST(
        makePostRequest(makeV2Body(masterId))
      );
      await assertServiceUnavailable(res, 'submitReviewV2 transport failure');
    }

    // 3. Unpublished product still returns 404 NOT_FOUND
    {
      const masterId = nextMasterId();
      categoryFetchOverride = () => jsonResponse(200, null);
      seenRpcNames = [];
      const res = await reviewsRoute.POST(
        makePostRequest(makeV2Body(masterId))
      );
      assert.equal(res.status, 404);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(((await res.json()) as { code: string }).code, 'NOT_FOUND');
      assert.equal(seenRpcNames.length, 0);
    }

    // 4. Healthy lookup still succeeds
    {
      const masterId = nextMasterId();
      categoryFetchOverride = null;
      directRpcOverride = () => ({
        data: { ...VALID_MUTATION_RECORD, master_product_id: masterId },
        error: null,
        status: 200,
      });
      seenRpcNames = [];
      const res = await reviewsRoute.POST(
        makePostRequest(makeV2Body(masterId))
      );
      assert.equal(res.status, 200);
      assert.deepEqual(seenRpcNames, ['submit_community_review_v2']);
    }
  });
});
