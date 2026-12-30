/**
 * Wave 132 regression tests (DOS/Rate#5160):
 * Verifies that all 4 primary PostgREST calls in `POST /api/reviews/[id]/vote`
 * (clear delete, dedup select, vote upsert, post-write review select) fail
 * closed with `503 SERVICE_UNAVAILABLE` and `REVIEW_VOTE_CORS_HEADERS` on
 * transport/gateway outages, non-2xx errorless statuses, 204 on reads,
 * transient Postgres/PostgREST error codes, malformed envelopes, revoked
 * Proxies, throwing getters, prototype pollution, and non-null non-plain
 * `data`, while preserving existing 403/429/400/404 contracts.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { SupabaseClient } from '@supabase/supabase-js';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const REVIEW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-516000000001';
const PRODUCT_ID = 'cccccccc-dddd-4eee-8fff-516000000001';
const MASTER_ID = '99999999-8888-4777-8666-516000000001';
const ITEM_ID = 'bbbbbbbb-cccc-4ddd-8eee-516000000001';

const originalFetch = globalThis.fetch;
const originalSchema = SupabaseClient.prototype.schema;

let tokenCounter = 0;
function nextToken(): string {
  tokenCounter += 1;
  return `wave132-vote-token-${tokenCounter}`;
}

function userIdForToken(token: string): string {
  const num = token.replace(/\D+/g, '').padStart(12, '0').slice(-12);
  return `11111111-2222-4333-8444-${num}`;
}

const VALID_UPDATED_REVIEW = {
  id: REVIEW_ID,
  upvotes: 7,
  downvotes: 2,
  report_count: 1,
  helpfulness_weight: 1.75,
};

interface DirectVoteOverrides {
  deleteVote?: () => unknown | Promise<unknown>;
  selectExistingVote?: () => unknown | Promise<unknown>;
  upsertVote?: () => unknown | Promise<unknown>;
  selectUpdatedReview?: () => unknown | Promise<unknown>;
}

let directOverrides: DirectVoteOverrides | null = null;
let fetchReviewVotesResponder:
  ((method: string, url: URL) => Response | Promise<Response>) | null = null;
let fetchReviewsResponder: ((url: URL) => Response | Promise<Response>) | null =
  null;
let upsertCallCount = 0;
let revalidationReviewLookups = 0;

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): Response {
  const payload =
    status === 204 || status === 205 || body === null
      ? null
      : JSON.stringify(body);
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
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.pathname.endsWith('/auth/v1/user')) {
      const auth = headers.get('authorization') ?? '';
      if (auth.startsWith('Bearer wave132-vote-token-')) {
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

    if (url.pathname.endsWith('/rest/v1/review_votes')) {
      if (method === 'POST') {
        upsertCallCount += 1;
      }
      if (fetchReviewVotesResponder) {
        return fetchReviewVotesResponder(method, url);
      }
      if (method === 'GET') {
        return jsonResponse(200, null);
      }
      if (method === 'DELETE') {
        return jsonResponse(204, null, { 'Content-Range': '*/1' });
      }
      return jsonResponse(201, []);
    }

    if (url.pathname.endsWith('/rest/v1/reviews')) {
      const select = url.searchParams.get('select') ?? '';
      if (select.includes('product_id')) {
        revalidationReviewLookups += 1;
        return jsonResponse(200, {
          product_id: PRODUCT_ID,
          item_id: ITEM_ID,
        });
      }
      if (fetchReviewsResponder) {
        return fetchReviewsResponder(url);
      }
      return jsonResponse(200, VALID_UPDATED_REVIEW);
    }

    if (url.pathname.endsWith('/rest/v1/products')) {
      return jsonResponse(200, { cluster_id: MASTER_ID });
    }

    if (url.pathname.endsWith('/rest/v1/master_products')) {
      if (url.searchParams.get('item_id')) {
        return jsonResponse(200, [{ id: MASTER_ID, slug: 'wave132-phone' }]);
      }
      return jsonResponse(200, {
        id: MASTER_ID,
        slug: 'wave132-phone',
        item_id: ITEM_ID,
      });
    }

    if (url.pathname.endsWith('/rest/v1/items')) {
      return jsonResponse(200, { slug: 'wave132-item' });
    }

    return jsonResponse(200, []);
  }) as typeof fetch;
}

function installSchemaStub(): void {
  SupabaseClient.prototype.schema = function patchedSchema(
    this: SupabaseClient,
    schemaName: string
  ) {
    const realClient = originalSchema.call(this, schemaName);
    const wrapper = Object.create(realClient) as typeof realClient;
    wrapper.from = ((table: string) => {
      const realFrom = realClient.from(table as never);
      if (!directOverrides) {
        return realFrom;
      }
      const overrides = directOverrides;

      if (table === 'review_votes') {
        return {
          delete(opts?: Record<string, unknown>) {
            if (!overrides.deleteVote) {
              return realFrom.delete(opts as never);
            }
            const handler = overrides.deleteVote;
            const builder = {
              eq() {
                return builder;
              },
              then(
                onfulfilled?: (value: unknown) => unknown,
                onrejected?: (reason: unknown) => unknown
              ) {
                return Promise.resolve()
                  .then(() => handler())
                  .then(onfulfilled, onrejected);
              },
            };
            return builder;
          },
          select(columns?: string, opts?: Record<string, unknown>) {
            if (!overrides.selectExistingVote) {
              return realFrom.select(columns as never, opts as never);
            }
            const handler = overrides.selectExistingVote;
            const builder = {
              eq() {
                return builder;
              },
              maybeSingle() {
                return Promise.resolve().then(() => handler());
              },
            };
            return builder;
          },
          upsert(payload: unknown, opts?: Record<string, unknown>) {
            if (!overrides.upsertVote) {
              return realFrom.upsert(payload as never, opts as never);
            }
            upsertCallCount += 1;
            const handler = overrides.upsertVote;
            return Promise.resolve().then(() => handler());
          },
        };
      }

      if (table === 'reviews') {
        return {
          select(columns?: string, opts?: Record<string, unknown>) {
            const isPostWriteSelect =
              typeof columns === 'string' && columns.includes('upvotes');
            if (!isPostWriteSelect || !overrides.selectUpdatedReview) {
              return realFrom.select(columns as never, opts as never);
            }
            const handler = overrides.selectUpdatedReview;
            const builder = {
              eq() {
                return builder;
              },
              maybeSingle() {
                return Promise.resolve().then(() => handler());
              },
            };
            return builder;
          },
        };
      }

      return realFrom;
    }) as typeof realClient.from;
    return wrapper;
  } as unknown as typeof SupabaseClient.prototype.schema;
}

function makeVoteRequest(
  body: unknown,
  token = nextToken(),
  reviewId = REVIEW_ID
): NextRequest {
  return new NextRequest(`https://rate.vn/api/reviews/${reviewId}/vote`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

async function assertServiceUnavailable(
  res: Response,
  label: string
): Promise<void> {
  assert.equal(res.status, 503, `${label}: expected HTTP 503`);
  assert.equal(
    res.headers.get('cache-control'),
    'private, no-store',
    `${label}: expected Cache-Control: private, no-store`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected CORS allow-origin`
  );
  assert.equal(
    res.headers.get('access-control-allow-methods'),
    'POST, OPTIONS',
    `${label}: expected CORS allow-methods`
  );
  const body = (await res.json()) as {
    ok?: boolean;
    error?: string;
    code?: string;
  };
  assert.equal(body.ok, false, `${label}: expected ok=false`);
  assert.equal(
    body.code,
    'SERVICE_UNAVAILABLE',
    `${label}: expected code=SERVICE_UNAVAILABLE`
  );
  assert.equal(
    typeof body.error === 'string' && body.error.length > 0,
    true,
    `${label}: expected non-empty error string`
  );
}

function makeThrowingPropEnvelope(
  propName: string,
  base: Record<string, unknown> = { data: null, error: null, status: 200 }
): Record<string, unknown> {
  const obj = { ...base };
  Object.defineProperty(obj, propName, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing ${propName} getter`);
    },
  });
  return obj;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    { data: VALID_UPDATED_REVIEW, error: null, status: 200 },
    {}
  );
  revoke();
  return proxy;
}

async function withPollutedPrototype(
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

describe('POST /api/reviews/[id]/vote PostgREST envelope hardening (Wave 132 / #5160)', () => {
  let voteRoute: typeof import('@/app/api/reviews/[id]/vote/route');

  beforeEach(async () => {
    directOverrides = null;
    fetchReviewVotesResponder = null;
    fetchReviewsResponder = null;
    upsertCallCount = 0;
    revalidationReviewLookups = 0;
    installFetchStub();
    installSchemaStub();
    voteRoute = await import('@/app/api/reviews/[id]/vote/route');
  });

  afterEach(() => {
    directOverrides = null;
    fetchReviewVotesResponder = null;
    fetchReviewsResponder = null;
    globalThis.fetch = originalFetch;
    SupabaseClient.prototype.schema = originalSchema;
  });

  it('preserves exact Next.js 16 route export surface', () => {
    assert.deepEqual(
      Object.keys(voteRoute).sort(),
      ['OPTIONS', 'POST', 'evaluateVoterEligibility'],
      'vote/route.ts must not export internal envelope helpers'
    );
  });

  describe('1. review_votes.delete({ count: "exact" }) (clear)', () => {
    it('allows valid 200 and 204 responses with integer or null count', async () => {
      for (const [label, envelope, expectRevalidate] of [
        [
          '204 with count: 1',
          { data: null, error: null, count: 1, status: 204 },
          true,
        ],
        [
          '204 with count: 0',
          { data: null, error: null, count: 0, status: 204 },
          false,
        ],
        [
          '204 with count: null',
          { data: null, error: null, count: null, status: 204 },
          true,
        ],
        [
          '200 with count: 1',
          { data: null, error: null, count: 1, status: 200 },
          true,
        ],
      ] as const) {
        revalidationReviewLookups = 0;
        directOverrides = { deleteVote: () => envelope };
        const res = await voteRoute.POST(
          makeVoteRequest({ voteType: 'clear' }),
          { params: Promise.resolve({ id: REVIEW_ID }) }
        );
        assert.equal(res.status, 200, label);
        const body = (await res.json()) as {
          ok: boolean;
          voteType: string;
          upvotes: number;
        };
        assert.equal(body.ok, true, label);
        assert.equal(body.voteType, 'clear', label);
        assert.equal(body.upvotes, 7, label);
        assert.equal(
          revalidationReviewLookups > 0,
          expectRevalidate,
          `${label}: revalidation lookup expectation`
        );
      }
    });

    it('returns 503 on outage HTTP statuses, non-2xx errorless statuses, transient codes, invalid statuses, and malformed envelopes', async () => {
      const outageEnvelopes: ReadonlyArray<readonly [string, () => unknown]> = [
        [
          'status 0',
          () => ({ data: null, error: null, count: null, status: 0 }),
        ],
        [
          'status 302',
          () => ({ data: null, error: null, count: null, status: 302 }),
        ],
        [
          'status 400 with error: null',
          () => ({ data: null, error: null, count: null, status: 400 }),
        ],
        [
          'status 403 with error: null',
          () => ({ data: null, error: null, count: null, status: 403 }),
        ],
        [
          'status 429',
          () => ({
            data: null,
            error: { message: 'too many requests' },
            count: null,
            status: 429,
          }),
        ],
        [
          'status 500',
          () => ({
            data: null,
            error: { message: 'internal error' },
            count: null,
            status: 500,
          }),
        ],
        [
          'status 502',
          () => ({
            data: null,
            error: { message: 'bad gateway' },
            count: null,
            status: 502,
          }),
        ],
        [
          'status 503',
          () => ({
            data: null,
            error: { message: 'service unavailable' },
            count: null,
            status: 503,
          }),
        ],
        [
          'PGRST002 on HTTP 400',
          () => ({
            data: null,
            error: { code: 'PGRST002', message: 'schema cache unavailable' },
            count: null,
            status: 400,
          }),
        ],
        [
          'SQLSTATE 08006',
          () => ({
            data: null,
            error: { code: '08006', message: 'connection failure' },
            count: null,
            status: 400,
          }),
        ],
        [
          'SQLSTATE 53300',
          () => ({
            data: null,
            error: { code: '53300', message: 'too many connections' },
            count: null,
            status: 400,
          }),
        ],
        [
          'SQLSTATE 57014',
          () => ({
            data: null,
            error: { code: '57014', message: 'statement timeout' },
            count: null,
            status: 400,
          }),
        ],
        ['status NaN', () => ({ data: null, error: null, status: Number.NaN })],
        ['status -0', () => ({ data: null, error: null, status: -0 })],
        ['status 99', () => ({ data: null, error: null, status: 99 })],
        ['status 600', () => ({ data: null, error: null, status: 600 })],
        ['status null', () => ({ data: null, error: null, status: null })],
        [
          'invalid count -0',
          () => ({ data: null, error: null, count: -0, status: 204 }),
        ],
        [
          'invalid count -1',
          () => ({ data: null, error: null, count: -1, status: 204 }),
        ],
        [
          'invalid count NaN',
          () => ({ data: null, error: null, count: Number.NaN, status: 204 }),
        ],
        ['null envelope', () => null],
        ['array envelope', () => []],
        ['empty envelope', () => ({})],
        ['revoked Proxy envelope', () => makeRevokedProxy()],
        ['throwing error getter', () => makeThrowingPropEnvelope('error')],
        ['throwing status getter', () => makeThrowingPropEnvelope('status')],
        ['throwing count getter', () => makeThrowingPropEnvelope('count')],
        ['throwing data getter', () => makeThrowingPropEnvelope('data')],
        [
          'rejected promise / transport throw',
          () => Promise.reject(new Error('ECONNRESET')),
        ],
      ];

      for (const [label, factory] of outageEnvelopes) {
        directOverrides = { deleteVote: factory };
        const res = await voteRoute.POST(
          makeVoteRequest({ voteType: 'clear' }),
          { params: Promise.resolve({ id: REVIEW_ID }) }
        );
        await assertServiceUnavailable(res, `clear ${label}`);
      }
    });

    it('keeps 400 for genuine 4xx client rejections on clear', async () => {
      directOverrides = {
        deleteVote: () => ({
          data: null,
          error: { code: '42501', message: 'permission denied' },
          count: null,
          status: 403,
        }),
      };
      const res = await voteRoute.POST(makeVoteRequest({ voteType: 'clear' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as { ok: boolean; error: string };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Failed to clear review vote');
    });
  });

  describe('2. review_votes.select(...).maybeSingle() (dedup read)', () => {
    it('treats valid 2xx { data: null, error: null } as no existing vote and proceeds to upsert', async () => {
      directOverrides = {
        selectExistingVote: () => ({ data: null, error: null, status: 200 }),
      };
      const res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 200);
      assert.equal(upsertCallCount, 1);
    });

    it('preserves existing behavior when RLS hides row with a non-outage 4xx error', async () => {
      directOverrides = {
        selectExistingVote: () => ({
          data: null,
          error: { code: '42501', message: 'row-level security policy' },
          status: 403,
        }),
      };
      const res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 200);
      assert.equal(upsertCallCount, 1);
    });

    it('fails closed with 503 without calling upsert on outages, 204, 3xx, errorless 4xx, malformed envelopes, and non-null non-plain data', async () => {
      const badSelects: ReadonlyArray<readonly [string, () => unknown]> = [
        ['status 0', () => ({ data: null, error: null, status: 0 })],
        ['status 204', () => ({ data: null, error: null, status: 204 })],
        ['status 205', () => ({ data: null, error: null, status: 205 })],
        ['status 302', () => ({ data: null, error: null, status: 302 })],
        [
          'status 400 without error',
          () => ({ data: null, error: null, status: 400 }),
        ],
        [
          'status 403 without error',
          () => ({ data: null, error: null, status: 403 }),
        ],
        [
          'status 500',
          () => ({ data: null, error: { message: 'err' }, status: 500 }),
        ],
        [
          'status 502',
          () => ({ data: null, error: { message: 'gw' }, status: 502 }),
        ],
        [
          'status 503',
          () => ({ data: null, error: { message: 'down' }, status: 503 }),
        ],
        [
          'PGRST002',
          () => ({
            data: null,
            error: { code: 'PGRST002', message: 'schema cache' },
            status: 400,
          }),
        ],
        [
          'SQLSTATE 57014',
          () => ({
            data: null,
            error: { code: '57014', message: 'timeout' },
            status: 400,
          }),
        ],
        [
          'non-null array data',
          () => ({ data: [{ vote: 'up' }], error: null, status: 200 }),
        ],
        [
          'non-null string data',
          () => ({ data: 'unexpected', error: null, status: 200 }),
        ],
        [
          'non-null Date data',
          () => ({ data: new Date(), error: null, status: 200 }),
        ],
        [
          'undefined data',
          () => ({ data: undefined, error: null, status: 200 }),
        ],
        [
          'revoked Proxy data',
          () => ({ data: makeRevokedProxy(), error: null, status: 200 }),
        ],
        ['revoked Proxy envelope', () => makeRevokedProxy()],
        ['throwing data getter', () => makeThrowingPropEnvelope('data')],
        ['throwing error getter', () => makeThrowingPropEnvelope('error')],
        ['throwing status getter', () => makeThrowingPropEnvelope('status')],
        [
          'throwing vote getter on data',
          () => ({
            data: makeThrowingPropEnvelope('vote', {
              reported: false,
              report_reason: null,
            }),
            error: null,
            status: 200,
          }),
        ],
        ['status -0', () => ({ data: null, error: null, status: -0 })],
        ['status NaN', () => ({ data: null, error: null, status: Number.NaN })],
        ['transport throw', () => Promise.reject(new Error('network timeout'))],
      ];

      for (const [label, factory] of badSelects) {
        upsertCallCount = 0;
        directOverrides = { selectExistingVote: factory };
        const res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
          params: Promise.resolve({ id: REVIEW_ID }),
        });
        await assertServiceUnavailable(res, `dedup_select ${label}`);
        assert.equal(
          upsertCallCount,
          0,
          `dedup_select ${label}: must not proceed to upsert after fail-closed outage`
        );
      }
    });
  });

  describe('3. review_votes.upsert(...)', () => {
    it('preserves 403 VOTER_NOT_ELIGIBLE, 429 RATE_LIMIT_EXCEEDED (including HTTP 500 + 54000), and 400 VOTE_REJECTED', async () => {
      // Eligibility 42501 -> 403 VOTER_NOT_ELIGIBLE
      directOverrides = {
        upsertVote: () => ({
          data: null,
          error: {
            code: '42501',
            message: 'review_votes: account is not eligible to vote on reviews',
          },
          status: 403,
        }),
      };
      let res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 403);
      assert.equal(
        ((await res.json()) as { code?: string }).code,
        'VOTER_NOT_ELIGIBLE'
      );

      // Non-eligibility 42501 (missing grant) -> 400 VOTE_REJECTED
      directOverrides = {
        upsertVote: () => ({
          data: null,
          error: {
            code: '42501',
            message: 'permission denied for table review_votes',
          },
          status: 403,
        }),
      };
      res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 400);
      assert.equal(
        ((await res.json()) as { code?: string }).code,
        'VOTE_REJECTED'
      );

      // SQLSTATE 54000 wrapped in HTTP 500 -> 429 RATE_LIMIT_EXCEEDED + Retry-After: 3600
      for (const status of [500, 403, 400, undefined] as const) {
        directOverrides = {
          upsertVote: () => ({
            data: null,
            error: {
              code: '54000',
              message:
                'review_votes: rate limit exceeded (60 vote actions per hour)',
            },
            ...(status !== undefined ? { status } : {}),
          }),
        };
        res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
          params: Promise.resolve({ id: REVIEW_ID }),
        });
        assert.equal(res.status, 429, `54000 with status=${String(status)}`);
        assert.equal(res.headers.get('retry-after'), '3600');
        assert.equal(res.headers.get('ratelimit-limit'), '60');
        assert.equal(res.headers.get('ratelimit-policy'), '60;w=3600');
        assert.ok(
          (res.headers.get('access-control-expose-headers') ?? '').includes(
            'RateLimit-Policy'
          )
        );
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        assert.equal(
          ((await res.json()) as { code?: string }).code,
          'RATE_LIMIT_EXCEEDED'
        );
      }

      // Fetch-level HTTP 500 + SQLSTATE 54000 via real supabase-js client
      directOverrides = null;
      fetchReviewVotesResponder = (method) => {
        if (method === 'POST') {
          return jsonResponse(500, {
            code: '54000',
            message: 'review_votes: rate limit exceeded',
          });
        }
        return jsonResponse(200, null);
      };
      res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 429);
      assert.equal(res.headers.get('retry-after'), '3600');
      assert.equal(res.headers.get('ratelimit-limit'), '60');
      assert.equal(res.headers.get('ratelimit-policy'), '60;w=3600');
      assert.ok(
        (res.headers.get('access-control-expose-headers') ?? '').includes(
          'RateLimit-Policy'
        )
      );
      assert.equal(
        ((await res.json()) as { code?: string }).code,
        'RATE_LIMIT_EXCEEDED'
      );
    });

    it('fails closed with 503 on outages, non-54000 5xx, gateway-wrapped 54000, errorless non-2xx, and malformed envelopes', async () => {
      const outageUpserts: ReadonlyArray<readonly [string, () => unknown]> = [
        ['status 0', () => ({ data: null, error: null, status: 0 })],
        ['status 302', () => ({ data: null, error: null, status: 302 })],
        [
          'status 400 with error: null',
          () => ({ data: null, error: null, status: 400 }),
        ],
        [
          'status 403 with error: null',
          () => ({ data: null, error: null, status: 403 }),
        ],
        [
          'status 500 without 54000',
          () => ({
            data: null,
            error: { code: 'XX000', message: 'internal db error' },
            status: 500,
          }),
        ],
        [
          'status 500 with error: null',
          () => ({ data: null, error: null, status: 500 }),
        ],
        [
          'status 502',
          () => ({
            data: null,
            error: { message: 'bad gateway' },
            status: 502,
          }),
        ],
        [
          'status 503 even with spoofed 54000',
          () => ({
            data: null,
            error: { code: '54000', message: 'spoofed' },
            status: 503,
          }),
        ],
        [
          'status 503 even with spoofed 42501',
          () => ({
            data: null,
            error: {
              code: '42501',
              message: 'review_votes: account is not eligible',
            },
            status: 503,
          }),
        ],
        [
          'PGRST002 on HTTP 400',
          () => ({
            data: null,
            error: { code: 'PGRST002', message: 'schema cache reload' },
            status: 400,
          }),
        ],
        [
          'SQLSTATE 08001',
          () => ({
            data: null,
            error: { code: '08001', message: 'unable to connect' },
            status: 400,
          }),
        ],
        [
          'SQLSTATE 53300',
          () => ({
            data: null,
            error: { code: '53300', message: 'too many connections' },
            status: 400,
          }),
        ],
        [
          'SQLSTATE 57014',
          () => ({
            data: null,
            error: { code: '57014', message: 'statement timeout' },
            status: 400,
          }),
        ],
        ['status -0', () => ({ data: null, error: null, status: -0 })],
        ['status NaN', () => ({ data: null, error: null, status: Number.NaN })],
        ['status 600', () => ({ data: null, error: null, status: 600 })],
        ['null envelope', () => null],
        ['array envelope', () => []],
        ['revoked Proxy envelope', () => makeRevokedProxy()],
        ['throwing error getter', () => makeThrowingPropEnvelope('error')],
        ['throwing status getter', () => makeThrowingPropEnvelope('status')],
        ['throwing data getter', () => makeThrowingPropEnvelope('data')],
        [
          'throwing code getter on error',
          () => ({
            data: null,
            error: makeThrowingPropEnvelope('code', { message: 'boom' }),
            status: 400,
          }),
        ],
        ['transport throw', () => Promise.reject(new Error('socket hang up'))],
      ];

      for (const [label, factory] of outageUpserts) {
        directOverrides = { upsertVote: factory };
        const res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
          params: Promise.resolve({ id: REVIEW_ID }),
        });
        await assertServiceUnavailable(res, `upsert ${label}`);
      }
    });
  });

  describe('4. reviews.select(...).maybeSingle() (post-write read)', () => {
    it('returns 404 ONLY for a valid 2xx (non-204) envelope with error: null and data: null', async () => {
      directOverrides = {
        selectUpdatedReview: () => ({ data: null, error: null, status: 200 }),
      };
      const res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 404);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as { ok: boolean; error: string };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Review not found after vote update');
    });

    it('fails closed with 503 instead of 404 on selectErr, HTTP 0/204/302/4xx/>=500, malformed envelopes, throwing getters, and non-null non-plain data', async () => {
      const badPostSelects: ReadonlyArray<readonly [string, () => unknown]> = [
        ['status 0', () => ({ data: null, error: null, status: 0 })],
        ['status 204', () => ({ data: null, error: null, status: 204 })],
        ['status 205', () => ({ data: null, error: null, status: 205 })],
        ['status 302', () => ({ data: null, error: null, status: 302 })],
        [
          'status 400 with error: null',
          () => ({ data: null, error: null, status: 400 }),
        ],
        [
          'status 404 with error: null',
          () => ({ data: null, error: null, status: 404 }),
        ],
        [
          'status 500 with error',
          () => ({
            data: null,
            error: { message: 'internal error' },
            status: 500,
          }),
        ],
        [
          'status 502',
          () => ({
            data: null,
            error: { message: 'bad gateway' },
            status: 502,
          }),
        ],
        [
          'status 503',
          () => ({
            data: null,
            error: { message: 'unavailable' },
            status: 503,
          }),
        ],
        [
          'PGRST002 error',
          () => ({
            data: null,
            error: { code: 'PGRST002', message: 'schema cache' },
            status: 400,
          }),
        ],
        [
          'SQLSTATE 57014 error',
          () => ({
            data: null,
            error: { code: '57014', message: 'statement timeout' },
            status: 400,
          }),
        ],
        [
          'non-outage selectErr (403 RLS)',
          () => ({
            data: null,
            error: { code: '42501', message: 'permission denied' },
            status: 403,
          }),
        ],
        [
          'non-null array data',
          () => ({ data: [VALID_UPDATED_REVIEW], error: null, status: 200 }),
        ],
        [
          'non-null string data',
          () => ({ data: 'not-a-record', error: null, status: 200 }),
        ],
        [
          'non-null Date data',
          () => ({ data: new Date(), error: null, status: 200 }),
        ],
        [
          'undefined data',
          () => ({ data: undefined, error: null, status: 200 }),
        ],
        [
          'revoked Proxy data',
          () => ({ data: makeRevokedProxy(), error: null, status: 200 }),
        ],
        ['revoked Proxy envelope', () => makeRevokedProxy()],
        ['null envelope', () => null],
        ['array envelope', () => []],
        ['empty envelope', () => ({})],
        ['throwing data getter', () => makeThrowingPropEnvelope('data')],
        ['throwing error getter', () => makeThrowingPropEnvelope('error')],
        ['throwing status getter', () => makeThrowingPropEnvelope('status')],
        [
          'throwing upvotes getter on data',
          () => ({
            data: makeThrowingPropEnvelope('upvotes', {
              id: REVIEW_ID,
              downvotes: 0,
              report_count: 0,
              helpfulness_weight: 1,
            }),
            error: null,
            status: 200,
          }),
        ],
        [
          'status -0',
          () => ({ data: VALID_UPDATED_REVIEW, error: null, status: -0 }),
        ],
        [
          'status NaN',
          () => ({
            data: VALID_UPDATED_REVIEW,
            error: null,
            status: Number.NaN,
          }),
        ],
        [
          'transport throw',
          () => Promise.reject(new Error('connection reset')),
        ],
      ];

      for (const [label, factory] of badPostSelects) {
        directOverrides = { selectUpdatedReview: factory };
        const res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
          params: Promise.resolve({ id: REVIEW_ID }),
        });
        await assertServiceUnavailable(res, `post_write_select ${label}`);
      }
    });

    it('fails closed at fetch level when PostgREST returns HTTP 502 or 503 on post-write select', async () => {
      for (const status of [502, 503, 500] as const) {
        fetchReviewsResponder = () =>
          jsonResponse(status, { message: `upstream ${status}` });
        const res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
          params: Promise.resolve({ id: REVIEW_ID }),
        });
        await assertServiceUnavailable(
          res,
          `fetch post_write_select ${status}`
        );
      }
    });
  });

  describe('5. Prototype pollution resistance', () => {
    it('does not read polluted status/error/data/count/code from Object.prototype', async () => {
      await withPollutedPrototype(
        {
          status: 200,
          error: null,
          data: VALID_UPDATED_REVIEW,
          count: 1,
          code: '54000',
        },
        async () => {
          // Empty envelope on clear must still fail closed with 503
          directOverrides = { deleteVote: () => ({}) };
          let res = await voteRoute.POST(
            makeVoteRequest({ voteType: 'clear' }),
            { params: Promise.resolve({ id: REVIEW_ID }) }
          );
          await assertServiceUnavailable(res, 'polluted clear empty envelope');

          // Empty envelope on post-write select must still fail closed with 503
          directOverrides = { selectUpdatedReview: () => ({}) };
          res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
            params: Promise.resolve({ id: REVIEW_ID }),
          });
          await assertServiceUnavailable(
            res,
            'polluted post-write empty envelope'
          );

          // HTTP 500 error without own code must NOT inherit code='54000' -> must be 503, not 429
          directOverrides = {
            upsertVote: () => ({
              data: null,
              error: { message: 'generic internal error' },
              status: 500,
            }),
          };
          res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
            params: Promise.resolve({ id: REVIEW_ID }),
          });
          await assertServiceUnavailable(res, 'polluted upsert 500');
        }
      );
    });
  });
});
