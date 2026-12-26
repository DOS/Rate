/**
 * Wave 134 regression tests (DOS/Rate#5187):
 * Verifies post-commit cache revalidation on post_write_select 503/404/throw,
 * strict PostgREST envelope validation and per-query failure isolation in
 * `reviewProductTags` (`vote/route.ts`), and strict `readDbResponse`,
 * `queryList` `.limit(200)`, and per-query throw isolation in
 * `apps/web/src/server/rate/review-revalidation.ts`.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@repo/shared-data';
import {
  masterReviewsCacheTag,
  productCacheTag,
} from '@/server/rate/cache-tags';
import {
  masterReviewCacheTags,
  revalidateSubmittedReview,
} from '@/server/rate/review-revalidation';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const require = createRequire(import.meta.url);
const nextCache = require('next/cache') as {
  revalidateTag: (tag: string, profile?: string) => void;
};

let revalidatedCalls: Array<{ tag: string; profile: string | undefined }> = [];
let revalidateShouldThrow = false;

nextCache.revalidateTag = (tag: string, profile?: string) => {
  revalidatedCalls.push({ tag, profile });
  if (revalidateShouldThrow) {
    throw new Error('simulated revalidateTag error outside request context');
  }
};

const REVIEW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-518700000001';
const PRODUCT_ID = 'cccccccc-dddd-4eee-8fff-518700000001';
const MASTER_ID = '99999999-8888-4777-8666-518700000001';
const SIBLING_MASTER_ID = '99999999-8888-4777-8666-518700000002';
const ITEM_ID = 'bbbbbbbb-cccc-4ddd-8eee-518700000001';
const POISON_ITEM_ID = 'bbbbbbbb-cccc-4ddd-8eee-518700000099';

const originalFetch = globalThis.fetch;
const originalSchema = SupabaseClient.prototype.schema;

let tokenCounter = 0;
function nextToken(): string {
  tokenCounter += 1;
  return `wave134-vote-token-${tokenCounter}`;
}

function userIdForToken(token: string): string {
  const num = token.replace(/\D+/g, '').padStart(12, '0').slice(-12);
  return `11111111-2222-4333-8444-${num}`;
}

const VALID_UPDATED_REVIEW = {
  id: REVIEW_ID,
  upvotes: 11,
  downvotes: 1,
  report_count: 0,
  helpfulness_weight: 2.25,
};

interface DirectOverrides {
  deleteVote?: () => unknown | Promise<unknown>;
  selectExistingVote?: () => unknown | Promise<unknown>;
  upsertVote?: () => unknown | Promise<unknown>;
  selectUpdatedReview?: () => unknown | Promise<unknown>;
  revalReviewsWithItem?: () => unknown | Promise<unknown>;
  revalReviewsFallback?: () => unknown | Promise<unknown>;
  revalProducts?: () => unknown | Promise<unknown>;
  revalMasterWithItem?: () => unknown | Promise<unknown>;
  revalMasterFallback?: () => unknown | Promise<unknown>;
  revalItems?: () => unknown | Promise<unknown>;
  revalSiblingMasters?: () => unknown | Promise<unknown>;
}

let directOverrides: DirectOverrides | null = null;
let revalQueryCounts = {
  reviewsWithItem: 0,
  reviewsFallback: 0,
  products: 0,
  masterWithItem: 0,
  masterFallback: 0,
  items: 0,
  siblingMasters: 0,
};

function resetRevalQueryCounts(): void {
  revalQueryCounts = {
    reviewsWithItem: 0,
    reviewsFallback: 0,
    products: 0,
    masterWithItem: 0,
    masterFallback: 0,
    items: 0,
    siblingMasters: 0,
  };
}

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
      if (auth.startsWith('Bearer wave134-vote-token-')) {
        const token = auth.slice('Bearer '.length);
        return jsonResponse(200, {
          id: userIdForToken(token),
          email: 'wave134@rate.test',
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
        return jsonResponse(200, {
          product_id: PRODUCT_ID,
          item_id: ITEM_ID,
        });
      }
      return jsonResponse(200, VALID_UPDATED_REVIEW);
    }

    if (url.pathname.endsWith('/rest/v1/products')) {
      return jsonResponse(200, { cluster_id: MASTER_ID });
    }

    if (url.pathname.endsWith('/rest/v1/master_products')) {
      if (url.searchParams.get('item_id')) {
        return jsonResponse(200, [
          { id: MASTER_ID, slug: 'wave134-master' },
          { id: SIBLING_MASTER_ID, slug: 'wave134-sibling' },
        ]);
      }
      return jsonResponse(200, {
        id: MASTER_ID,
        slug: 'wave134-master',
        item_id: ITEM_ID,
      });
    }

    if (url.pathname.endsWith('/rest/v1/items')) {
      return jsonResponse(200, { slug: 'wave134-item' });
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
            const handler = overrides.upsertVote;
            return Promise.resolve().then(() => handler());
          },
        };
      }

      if (table === 'reviews') {
        return {
          select(columns?: string, opts?: Record<string, unknown>) {
            const cols = typeof columns === 'string' ? columns : '';
            if (cols.includes('upvotes') && overrides.selectUpdatedReview) {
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
            }
            if (cols === 'product_id, item_id') {
              revalQueryCounts.reviewsWithItem += 1;
              if (overrides.revalReviewsWithItem) {
                const handler = overrides.revalReviewsWithItem;
                const builder = {
                  eq() {
                    return builder;
                  },
                  maybeSingle() {
                    return Promise.resolve().then(() => handler());
                  },
                };
                return builder;
              }
            }
            if (cols === 'product_id') {
              revalQueryCounts.reviewsFallback += 1;
              if (overrides.revalReviewsFallback) {
                const handler = overrides.revalReviewsFallback;
                const builder = {
                  eq() {
                    return builder;
                  },
                  maybeSingle() {
                    return Promise.resolve().then(() => handler());
                  },
                };
                return builder;
              }
            }
            return realFrom.select(columns as never, opts as never);
          },
        };
      }

      if (table === 'products') {
        return {
          select(columns?: string, opts?: Record<string, unknown>) {
            revalQueryCounts.products += 1;
            if (!overrides.revalProducts) {
              return realFrom.select(columns as never, opts as never);
            }
            const handler = overrides.revalProducts;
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

      if (table === 'master_products') {
        return {
          select(columns?: string, opts?: Record<string, unknown>) {
            const cols = typeof columns === 'string' ? columns : '';
            return {
              eq(col: string, val: string) {
                if (col === 'id' && cols === 'slug, item_id') {
                  revalQueryCounts.masterWithItem += 1;
                  if (overrides.revalMasterWithItem) {
                    const handler = overrides.revalMasterWithItem;
                    return {
                      maybeSingle() {
                        return Promise.resolve().then(() => handler());
                      },
                    };
                  }
                }
                if (col === 'id' && cols === 'slug') {
                  revalQueryCounts.masterFallback += 1;
                  if (overrides.revalMasterFallback) {
                    const handler = overrides.revalMasterFallback;
                    return {
                      maybeSingle() {
                        return Promise.resolve().then(() => handler());
                      },
                    };
                  }
                }
                if (col === 'item_id') {
                  revalQueryCounts.siblingMasters += 1;
                  if (overrides.revalSiblingMasters) {
                    const handler = overrides.revalSiblingMasters;
                    return {
                      limit() {
                        return Promise.resolve().then(() => handler());
                      },
                    };
                  }
                }
                return realFrom
                  .select(columns as never, opts as never)
                  .eq(col as never, val as never);
              },
            };
          },
        };
      }

      if (table === 'items') {
        return {
          select(columns?: string, opts?: Record<string, unknown>) {
            revalQueryCounts.items += 1;
            if (!overrides.revalItems) {
              return realFrom.select(columns as never, opts as never);
            }
            const handler = overrides.revalItems;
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

function makeThrowingPropEnvelope(
  propName: string,
  base: Record<string, unknown> = {
    data: { slug: 'poisoned-getter-slug', product_id: PRODUCT_ID },
    error: null,
    status: 200,
  }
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
    {
      data: { slug: 'revoked-slug', product_id: PRODUCT_ID },
      error: null,
      status: 200,
    },
    {}
  );
  revoke();
  return proxy;
}

async function withPollutedPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void>
): Promise<void> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of Object.keys(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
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
    for (const [key, desc] of saved.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

const EXPECTED_FULL_TAGS = [
  masterReviewsCacheTag(MASTER_ID),
  productCacheTag('wave134-master'),
  productCacheTag('wave134-item'),
  masterReviewsCacheTag(SIBLING_MASTER_ID),
  productCacheTag('wave134-sibling'),
];

describe('Wave 134 (#5187): review vote post-write revalidation & PostgREST envelope hardening', () => {
  let voteRoute: typeof import('@/app/api/reviews/[id]/vote/route');

  beforeEach(async () => {
    directOverrides = null;
    revalidatedCalls = [];
    revalidateShouldThrow = false;
    resetRevalQueryCounts();
    installFetchStub();
    installSchemaStub();
    voteRoute = await import('@/app/api/reviews/[id]/vote/route');
  });

  afterEach(() => {
    directOverrides = null;
    revalidateShouldThrow = false;
    globalThis.fetch = originalFetch;
    SupabaseClient.prototype.schema = originalSchema;
  });

  describe('1. Post-commit revalidation when post_write_select fails or returns 404', () => {
    it('revalidates committed vote tags before returning 503 on post_write_select outage or transport throw', async () => {
      const cases: ReadonlyArray<readonly [string, () => unknown]> = [
        [
          'HTTP 503 envelope',
          () => ({
            data: null,
            error: { message: 'service unavailable' },
            status: 503,
          }),
        ],
        ['silent status 0', () => ({ data: null, error: null, status: 0 })],
        ['silent status 204', () => ({ data: null, error: null, status: 204 })],
        ['malformed empty envelope', () => ({})],
        [
          'transport throw',
          () =>
            Promise.reject(new Error('ECONNRESET during post_write_select')),
        ],
      ];

      for (const [label, factory] of cases) {
        revalidatedCalls = [];
        directOverrides = { selectUpdatedReview: factory };
        const res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
          params: Promise.resolve({ id: REVIEW_ID }),
        });
        assert.equal(res.status, 503, `${label}: expected 503`);
        const body = (await res.json()) as { ok: boolean; code?: string };
        assert.equal(body.ok, false, label);
        assert.equal(body.code, 'SERVICE_UNAVAILABLE', label);
        assert.deepEqual(
          revalidatedCalls.map((c) => c.tag),
          EXPECTED_FULL_TAGS,
          `${label}: must still revalidate committed vote tags`
        );
        assert.equal(
          revalidatedCalls.every((c) => c.profile === 'max'),
          true,
          `${label}: profile must be 'max'`
        );
      }
    });

    it('revalidates committed vote tags before returning 404 on post_write_select not_found', async () => {
      directOverrides = {
        selectUpdatedReview: () => ({ data: null, error: null, status: 200 }),
      };
      const res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 404);
      const body = (await res.json()) as { ok: boolean; error: string };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Review not found after vote update');
      assert.deepEqual(
        revalidatedCalls.map((c) => c.tag),
        EXPECTED_FULL_TAGS
      );
    });

    it('revalidates committed clear (count: 1) before returning 503/404, and skips when votesChanged is false', async () => {
      // Clear with count: 1 -> votesChanged = true -> must revalidate before 503
      directOverrides = {
        deleteVote: () => ({ data: null, error: null, count: 1, status: 204 }),
        selectUpdatedReview: () => ({
          data: null,
          error: { message: 'down' },
          status: 503,
        }),
      };
      let res = await voteRoute.POST(makeVoteRequest({ voteType: 'clear' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 503);
      assert.deepEqual(
        revalidatedCalls.map((c) => c.tag),
        EXPECTED_FULL_TAGS
      );

      // Clear with count: 0 -> votesChanged = false -> must NOT revalidate before 503
      revalidatedCalls = [];
      resetRevalQueryCounts();
      directOverrides = {
        deleteVote: () => ({ data: null, error: null, count: 0, status: 204 }),
        selectUpdatedReview: () => ({
          data: null,
          error: { message: 'down' },
          status: 503,
        }),
      };
      res = await voteRoute.POST(makeVoteRequest({ voteType: 'clear' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 503);
      assert.deepEqual(revalidatedCalls, []);
      assert.equal(revalQueryCounts.reviewsWithItem, 0);

      // Deduplicated same vote -> votesChanged = false -> must NOT revalidate before 404
      revalidatedCalls = [];
      resetRevalQueryCounts();
      directOverrides = {
        selectExistingVote: () => ({
          data: { vote: 'up', reported: false, report_reason: null },
          error: null,
          status: 200,
        }),
        selectUpdatedReview: () => ({ data: null, error: null, status: 200 }),
      };
      res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 404);
      assert.deepEqual(revalidatedCalls, []);
      assert.equal(revalQueryCounts.reviewsWithItem, 0);
    });

    it('consumes voteRevalidationLimiter at most once per request across 503/404/200 and tolerates throwing revalidateTag', async () => {
      const voterToken = nextToken();
      revalidateShouldThrow = true;

      // 6 committed votes (mix of 503, 404, 200) -> all 6 run revalidation cleanly
      const outcomes: ReadonlyArray<{
        expectedStatus: number;
        postSelect: () => unknown;
      }> = [
        {
          expectedStatus: 503,
          postSelect: () => ({
            data: null,
            error: { message: 'down' },
            status: 503,
          }),
        },
        {
          expectedStatus: 404,
          postSelect: () => ({ data: null, error: null, status: 200 }),
        },
        {
          expectedStatus: 503,
          postSelect: () => Promise.reject(new Error('socket closed')),
        },
        {
          expectedStatus: 200,
          postSelect: () => ({
            data: VALID_UPDATED_REVIEW,
            error: null,
            status: 200,
          }),
        },
        {
          expectedStatus: 404,
          postSelect: () => ({ data: null, error: null, status: 200 }),
        },
        {
          expectedStatus: 503,
          postSelect: () => ({ data: null, error: null, status: 204 }),
        },
      ];

      for (let i = 0; i < outcomes.length; i += 1) {
        const step = outcomes[i]!;
        revalidatedCalls = [];
        directOverrides = { selectUpdatedReview: step.postSelect };
        const res = await voteRoute.POST(
          makeVoteRequest({ voteType: 'up' }, voterToken),
          { params: Promise.resolve({ id: REVIEW_ID }) }
        );
        assert.equal(res.status, step.expectedStatus, `attempt ${i + 1}`);
        assert.deepEqual(
          revalidatedCalls.map((c) => c.tag),
          EXPECTED_FULL_TAGS,
          `attempt ${i + 1}: expected tags attempted`
        );
      }

      // 7th committed vote within the 60s window must be rate-limited cleanly
      revalidatedCalls = [];
      resetRevalQueryCounts();
      directOverrides = {
        selectUpdatedReview: () => ({
          data: null,
          error: { message: 'down' },
          status: 503,
        }),
      };
      const seventh = await voteRoute.POST(
        makeVoteRequest({ voteType: 'up' }, voterToken),
        { params: Promise.resolve({ id: REVIEW_ID }) }
      );
      assert.equal(seventh.status, 503);
      assert.deepEqual(revalidatedCalls, []);
      assert.equal(revalQueryCounts.reviewsWithItem, 0);
    });
  });

  describe('2. Strict PostgREST envelope validation in reviewProductTags', () => {
    it('rejects silent outage/invalid statuses, non-plain envelopes, and throwing getters on reviews lookup', async () => {
      const badEnvelopes: ReadonlyArray<readonly [string, () => unknown]> = [
        [
          'status 0 with data',
          () => ({
            data: { product_id: PRODUCT_ID, item_id: ITEM_ID },
            error: null,
            status: 0,
          }),
        ],
        [
          'status 204 with data',
          () => ({
            data: { product_id: PRODUCT_ID, item_id: ITEM_ID },
            error: null,
            status: 204,
          }),
        ],
        [
          'status 205 with data',
          () => ({
            data: { product_id: PRODUCT_ID, item_id: ITEM_ID },
            error: null,
            status: 205,
          }),
        ],
        [
          'status 302 with data',
          () => ({
            data: { product_id: PRODUCT_ID, item_id: ITEM_ID },
            error: null,
            status: 302,
          }),
        ],
        [
          'status 404 with data',
          () => ({
            data: { product_id: PRODUCT_ID, item_id: ITEM_ID },
            error: null,
            status: 404,
          }),
        ],
        [
          'status 500 with data',
          () => ({
            data: { product_id: PRODUCT_ID, item_id: ITEM_ID },
            error: null,
            status: 500,
          }),
        ],
        [
          'status 503 with data',
          () => ({
            data: { product_id: PRODUCT_ID, item_id: ITEM_ID },
            error: null,
            status: 503,
          }),
        ],
        [
          'status NaN',
          () => ({
            data: { product_id: PRODUCT_ID, item_id: ITEM_ID },
            error: null,
            status: Number.NaN,
          }),
        ],
        [
          'status -0',
          () => ({
            data: { product_id: PRODUCT_ID, item_id: ITEM_ID },
            error: null,
            status: -0,
          }),
        ],
        [
          'status 600',
          () => ({
            data: { product_id: PRODUCT_ID, item_id: ITEM_ID },
            error: null,
            status: 600,
          }),
        ],
        [
          'status null',
          () => ({
            data: { product_id: PRODUCT_ID, item_id: ITEM_ID },
            error: null,
            status: null,
          }),
        ],
        ['null envelope', () => null],
        ['array envelope', () => []],
        ['Date envelope', () => new Date()],
        ['revoked Proxy envelope', () => makeRevokedProxy()],
        ['throwing data getter', () => makeThrowingPropEnvelope('data')],
        ['throwing error getter', () => makeThrowingPropEnvelope('error')],
        ['throwing status getter', () => makeThrowingPropEnvelope('status')],
        [
          'missing error key',
          () => ({ data: { product_id: PRODUCT_ID, item_id: ITEM_ID } }),
        ],
      ];

      for (const [label, factory] of badEnvelopes) {
        revalidatedCalls = [];
        resetRevalQueryCounts();
        directOverrides = { revalReviewsWithItem: factory };
        const res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
          params: Promise.resolve({ id: REVIEW_ID }),
        });
        assert.equal(res.status, 200, label);
        assert.deepEqual(
          revalidatedCalls,
          [],
          `${label}: must not emit tags from rejected envelope`
        );
        assert.equal(
          revalQueryCounts.reviewsFallback,
          0,
          `${label}: must not trigger missing-schema fallback`
        );
      }
    });

    it('rejects populated master_products data when masterErr is present (fixes unchecked masterErr)', async () => {
      directOverrides = {
        revalReviewsWithItem: () => ({
          data: { product_id: PRODUCT_ID, item_id: null },
          error: null,
          status: 200,
        }),
        revalMasterWithItem: () => ({
          data: { slug: 'poisoned-master-slug', item_id: POISON_ITEM_ID },
          error: { code: '42501', message: 'permission denied' },
          status: 403,
        }),
      };

      const res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(
        revalidatedCalls.map((c) => c.tag),
        [masterReviewsCacheTag(MASTER_ID)]
      );
      assert.equal(revalQueryCounts.masterFallback, 0);
      assert.equal(revalQueryCounts.items, 0);
      assert.equal(revalQueryCounts.siblingMasters, 0);
    });

    it('allows legitimate 400 missing-schema fallback and rejects spoofed 42703 on outage/2xx statuses', async () => {
      // Valid 400 42703 -> triggers fallback and validates fallback envelope
      directOverrides = {
        revalReviewsWithItem: () => ({
          data: null,
          error: { code: '42703', message: 'column item_id does not exist' },
          status: 400,
        }),
        revalReviewsFallback: () => ({
          data: { product_id: PRODUCT_ID },
          error: null,
          status: 200,
        }),
        revalMasterWithItem: () => ({
          data: null,
          error: { code: '42703', message: 'column item_id does not exist' },
          status: 400,
        }),
        revalMasterFallback: () => ({
          data: { slug: 'fallback-master-slug' },
          error: null,
          status: 200,
        }),
      };
      let res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(
        revalidatedCalls.map((c) => c.tag),
        [
          masterReviewsCacheTag(MASTER_ID),
          productCacheTag('fallback-master-slug'),
        ]
      );

      // Spoofed 42703 on HTTP 503, 500, 0, 200, 302 must NOT trigger fallback
      for (const badStatus of [503, 500, 0, 200, 302]) {
        revalidatedCalls = [];
        resetRevalQueryCounts();
        directOverrides = {
          revalReviewsWithItem: () => ({
            data: null,
            error: { code: '42703', message: 'spoofed missing column' },
            status: badStatus,
          }),
        };
        res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
          params: Promise.resolve({ id: REVIEW_ID }),
        });
        assert.equal(res.status, 200);
        assert.equal(
          revalQueryCounts.reviewsFallback,
          0,
          `status ${badStatus}: must not trigger fallback`
        );
        assert.deepEqual(revalidatedCalls, []);
      }

      // Valid fallback rejected when fallback envelope has silent status 204
      revalidatedCalls = [];
      resetRevalQueryCounts();
      directOverrides = {
        revalReviewsWithItem: () => ({
          data: { product_id: PRODUCT_ID, item_id: null },
          error: null,
          status: 200,
        }),
        revalMasterWithItem: () => ({
          data: null,
          error: { code: '42703', message: 'column item_id does not exist' },
          status: 400,
        }),
        revalMasterFallback: () => ({
          data: { slug: 'silent-204-slug' },
          error: null,
          status: 204,
        }),
      };
      res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(
        revalidatedCalls.map((c) => c.tag),
        [masterReviewsCacheTag(MASTER_ID)]
      );
    });

    it('isolates Promise.allSettled failures on items and sibling master_products while preserving earlier tags', async () => {
      // items rejects -> preserves clusterId, masterSlug, and sibling masters
      directOverrides = {
        revalItems: () => Promise.reject(new Error('items lookup timeout')),
      };
      let res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(
        revalidatedCalls.map((c) => c.tag),
        [
          masterReviewsCacheTag(MASTER_ID),
          productCacheTag('wave134-master'),
          masterReviewsCacheTag(SIBLING_MASTER_ID),
          productCacheTag('wave134-sibling'),
        ]
      );

      // sibling master_products rejects -> preserves clusterId, masterSlug, and itemSlug
      revalidatedCalls = [];
      directOverrides = {
        revalSiblingMasters: () =>
          Promise.reject(new Error('sibling lookup timeout')),
      };
      res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(
        revalidatedCalls.map((c) => c.tag),
        [
          masterReviewsCacheTag(MASTER_ID),
          productCacheTag('wave134-master'),
          productCacheTag('wave134-item'),
        ]
      );

      // items returns silent 503 with populated data AND sibling returns throwing getter -> preserves master tags only
      revalidatedCalls = [];
      directOverrides = {
        revalItems: () => ({
          data: { slug: 'poisoned-503-item' },
          error: null,
          status: 503,
        }),
        revalSiblingMasters: () => makeThrowingPropEnvelope('data'),
      };
      res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(
        revalidatedCalls.map((c) => c.tag),
        [masterReviewsCacheTag(MASTER_ID), productCacheTag('wave134-master')]
      );

      // master_products throws -> preserves clusterId tag AND still resolves items + siblings when review had item_id
      revalidatedCalls = [];
      directOverrides = {
        revalMasterWithItem: () =>
          Promise.reject(new Error('master_products transient failure')),
      };
      res = await voteRoute.POST(makeVoteRequest({ voteType: 'up' }), {
        params: Promise.resolve({ id: REVIEW_ID }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(
        revalidatedCalls.map((c) => c.tag),
        [
          masterReviewsCacheTag(MASTER_ID),
          productCacheTag('wave134-item'),
          productCacheTag('wave134-master'),
          masterReviewsCacheTag(SIBLING_MASTER_ID),
          productCacheTag('wave134-sibling'),
        ]
      );
    });

    it('resists prototype pollution on reviewProductTags envelopes', async () => {
      await withPollutedPrototype(
        {
          data: {
            product_id: PRODUCT_ID,
            item_id: POISON_ITEM_ID,
            slug: 'polluted-slug',
          },
          error: null,
          status: 200,
        },
        async () => {
          revalidatedCalls = [];
          directOverrides = {
            revalReviewsWithItem: () => ({}),
          };
          const res = await voteRoute.POST(
            makeVoteRequest({ voteType: 'up' }),
            { params: Promise.resolve({ id: REVIEW_ID }) }
          );
          assert.equal(res.status, 200);
          assert.deepEqual(revalidatedCalls, []);
        }
      );
    });
  });

  describe('3. review-revalidation.ts strict envelope checks, queryList limit, and per-query isolation', () => {
    type RateClientArg = Parameters<typeof masterReviewCacheTags>[0];

    function makeClient(
      responder: (ctx: {
        table: string;
        selectCols: string;
        eqCol: string;
        eqVal: string;
        limitVal?: number;
      }) => unknown | Promise<unknown>,
      includeLimitMethod = false
    ): NonNullable<RateClientArg> {
      return {
        from(table: string) {
          return {
            select(selectCols: string) {
              return {
                eq(eqCol: string, eqVal: string) {
                  const base = {
                    maybeSingle() {
                      return Promise.resolve().then(() =>
                        responder({ table, selectCols, eqCol, eqVal })
                      );
                    },
                    then(
                      onfulfilled?: (value: unknown) => unknown,
                      onrejected?: (reason: unknown) => unknown
                    ) {
                      return Promise.resolve()
                        .then(() =>
                          responder({ table, selectCols, eqCol, eqVal })
                        )
                        .then(onfulfilled, onrejected);
                    },
                  };
                  if (includeLimitMethod) {
                    return {
                      ...base,
                      limit(limitVal: number) {
                        return Promise.resolve().then(() =>
                          responder({
                            table,
                            selectCols,
                            eqCol,
                            eqVal,
                            limitVal,
                          })
                        );
                      },
                    };
                  }
                  return base;
                },
              };
            },
          };
        },
      } as unknown as NonNullable<RateClientArg>;
    }

    it('rejects silent outage/invalid statuses, non-plain envelopes, and throwing getters in readDbResponse', async () => {
      const badEnvelopes: ReadonlyArray<readonly [string, () => unknown]> = [
        [
          'status 0',
          () => ({
            data: { slug: 'bad-0', item_id: ITEM_ID },
            error: null,
            status: 0,
          }),
        ],
        [
          'status 199',
          () => ({
            data: { slug: 'bad-199', item_id: ITEM_ID },
            error: null,
            status: 199,
          }),
        ],
        [
          'status 204',
          () => ({
            data: { slug: 'bad-204', item_id: ITEM_ID },
            error: null,
            status: 204,
          }),
        ],
        [
          'status 205',
          () => ({
            data: { slug: 'bad-205', item_id: ITEM_ID },
            error: null,
            status: 205,
          }),
        ],
        [
          'status 302',
          () => ({
            data: { slug: 'bad-302', item_id: ITEM_ID },
            error: null,
            status: 302,
          }),
        ],
        [
          'status 404',
          () => ({
            data: { slug: 'bad-404', item_id: ITEM_ID },
            error: null,
            status: 404,
          }),
        ],
        [
          'status 500',
          () => ({
            data: { slug: 'bad-500', item_id: ITEM_ID },
            error: null,
            status: 500,
          }),
        ],
        [
          'status 503',
          () => ({
            data: { slug: 'bad-503', item_id: ITEM_ID },
            error: null,
            status: 503,
          }),
        ],
        [
          'status NaN',
          () => ({
            data: { slug: 'bad-nan', item_id: ITEM_ID },
            error: null,
            status: Number.NaN,
          }),
        ],
        [
          'status -0',
          () => ({
            data: { slug: 'bad-neg0', item_id: ITEM_ID },
            error: null,
            status: -0,
          }),
        ],
        [
          'status 1.5',
          () => ({
            data: { slug: 'bad-float', item_id: ITEM_ID },
            error: null,
            status: 1.5,
          }),
        ],
        [
          'status 600',
          () => ({
            data: { slug: 'bad-600', item_id: ITEM_ID },
            error: null,
            status: 600,
          }),
        ],
        [
          'status null',
          () => ({
            data: { slug: 'bad-null', item_id: ITEM_ID },
            error: null,
            status: null,
          }),
        ],
        ['null envelope', () => null],
        ['array envelope', () => []],
        ['Date envelope', () => new Date()],
        ['revoked Proxy envelope', () => makeRevokedProxy()],
        ['throwing data getter', () => makeThrowingPropEnvelope('data')],
        ['throwing error getter', () => makeThrowingPropEnvelope('error')],
        ['throwing status getter', () => makeThrowingPropEnvelope('status')],
        [
          'missing error key',
          () => ({ data: { slug: 'bad-no-error', item_id: ITEM_ID } }),
        ],
        [
          'spoofed 42703 on HTTP 503',
          () => ({
            data: null,
            error: { code: '42703', message: 'spoofed' },
            status: 503,
          }),
        ],
        [
          'spoofed 42703 on HTTP 200',
          () => ({
            data: null,
            error: { code: '42703', message: 'spoofed' },
            status: 200,
          }),
        ],
        [
          'spoofed 42703 with nested error.status 503',
          () => ({
            data: null,
            error: { code: '42703', message: 'spoofed', status: 503 },
          }),
        ],
      ];

      for (const [label, factory] of badEnvelopes) {
        let fallbackCalled = false;
        const client = makeClient((ctx) => {
          if (ctx.table === 'master_products' && ctx.selectCols === 'slug') {
            fallbackCalled = true;
            return { data: { slug: 'unexpected-fallback' }, error: null };
          }
          return factory();
        });
        const tags = await masterReviewCacheTags(client, MASTER_ID);
        assert.deepEqual(
          tags,
          [masterReviewsCacheTag(MASTER_ID)],
          `${label}: must fail closed without adding poisoned tags`
        );
        assert.equal(
          fallbackCalled,
          false,
          `${label}: must not trigger missing-schema fallback`
        );
      }
    });

    it('applies .limit(200) in queryList when exposed and preserves compatibility with thenable-only stubs', async () => {
      const seenLimits: Array<number | undefined> = [];

      // Stub WITH .limit()
      const clientWithLimit = makeClient((ctx) => {
        if (ctx.table === 'master_products' && ctx.eqCol === 'item_id') {
          seenLimits.push(ctx.limitVal);
          return {
            data: [{ id: SIBLING_MASTER_ID, slug: 'limited-sibling' }],
            error: null,
            status: 200,
          };
        }
        return { data: null, error: null, status: 200 };
      }, true);

      const tagsWithLimit = await masterReviewCacheTags(
        clientWithLimit,
        null,
        ITEM_ID
      );
      assert.deepEqual(seenLimits, [200]);
      assert.deepEqual(tagsWithLimit, [
        masterReviewsCacheTag(SIBLING_MASTER_ID),
        productCacheTag('limited-sibling'),
      ]);

      // Stub WITHOUT .limit() (direct thenable on eq())
      const clientWithoutLimit = makeClient((ctx) => {
        if (ctx.table === 'master_products' && ctx.eqCol === 'item_id') {
          return {
            data: [{ id: SIBLING_MASTER_ID, slug: 'thenable-sibling' }],
            error: null,
          };
        }
        return { data: null, error: null };
      }, false);

      const tagsWithoutLimit = await masterReviewCacheTags(
        clientWithoutLimit,
        null,
        ITEM_ID
      );
      assert.deepEqual(tagsWithoutLimit, [
        masterReviewsCacheTag(SIBLING_MASTER_ID),
        productCacheTag('thenable-sibling'),
      ]);

      // Real SupabaseClient.schema('rate') sends limit=200 in PostgREST query string
      const capturedSiblingUrls: string[] = [];
      const prevFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const rawUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const parsed = new URL(rawUrl);
        if (
          parsed.pathname === '/rest/v1/master_products' &&
          parsed.searchParams.get('item_id') === `eq.${ITEM_ID}`
        ) {
          capturedSiblingUrls.push(rawUrl);
          return jsonResponse(200, [
            { id: SIBLING_MASTER_ID, slug: 'real-supabase-sibling' },
          ]);
        }
        return jsonResponse(200, null);
      }) as typeof fetch;

      try {
        const supabaseRate = createClient<Database>(
          'https://stub.supabase.test',
          'anon-test-key'
        ).schema('rate');
        const realTags = await masterReviewCacheTags(
          supabaseRate as unknown as RateClientArg,
          null,
          ITEM_ID
        );
        assert.equal(capturedSiblingUrls.length, 1);
        assert.equal(
          new URL(capturedSiblingUrls[0]!).searchParams.get('limit'),
          '200'
        );
        assert.deepEqual(realTags, [
          masterReviewsCacheTag(SIBLING_MASTER_ID),
          productCacheTag('real-supabase-sibling'),
        ]);
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    it('isolates per-query throws in masterReviewCacheTags so secondary errors preserve earlier tags', async () => {
      // 1. items throws -> keeps master tags AND still resolves sibling master_products
      const itemsThrowsClient = makeClient((ctx) => {
        if (ctx.table === 'master_products' && ctx.eqCol === 'id') {
          return {
            data: { slug: 'master-slug', item_id: ITEM_ID },
            error: null,
            status: 200,
          };
        }
        if (ctx.table === 'items') {
          throw new Error('items table network error');
        }
        if (ctx.table === 'master_products' && ctx.eqCol === 'item_id') {
          return {
            data: [{ id: SIBLING_MASTER_ID, slug: 'sibling-slug' }],
            error: null,
            status: 200,
          };
        }
        return { data: null, error: null, status: 200 };
      }, true);

      assert.deepEqual(
        await masterReviewCacheTags(itemsThrowsClient, MASTER_ID),
        [
          masterReviewsCacheTag(MASTER_ID),
          productCacheTag('master-slug'),
          masterReviewsCacheTag(SIBLING_MASTER_ID),
          productCacheTag('sibling-slug'),
        ]
      );

      // 2. sibling master_products throws -> keeps master tags AND item tag
      const siblingsThrowClient = makeClient((ctx) => {
        if (ctx.table === 'master_products' && ctx.eqCol === 'id') {
          return {
            data: { slug: 'master-slug', item_id: ITEM_ID },
            error: null,
            status: 200,
          };
        }
        if (ctx.table === 'items') {
          return { data: { slug: 'item-slug' }, error: null, status: 200 };
        }
        if (ctx.table === 'master_products' && ctx.eqCol === 'item_id') {
          throw new Error('sibling query network error');
        }
        return { data: null, error: null, status: 200 };
      }, true);

      assert.deepEqual(
        await masterReviewCacheTags(siblingsThrowClient, MASTER_ID),
        [
          masterReviewsCacheTag(MASTER_ID),
          productCacheTag('master-slug'),
          productCacheTag('item-slug'),
        ]
      );

      // 3. master_products primary throws while itemId was passed -> keeps master reviews tag AND resolves items + siblings
      const masterThrowsClient = makeClient((ctx) => {
        if (ctx.table === 'master_products' && ctx.eqCol === 'id') {
          throw new Error('master_products timeout');
        }
        if (ctx.table === 'items') {
          return { data: { slug: 'item-slug' }, error: null, status: 200 };
        }
        if (ctx.table === 'master_products' && ctx.eqCol === 'item_id') {
          return {
            data: [{ id: SIBLING_MASTER_ID, slug: 'sibling-slug' }],
            error: null,
            status: 200,
          };
        }
        return { data: null, error: null, status: 200 };
      }, true);

      const flushed: string[] = [];
      const tags = await revalidateSubmittedReview(
        masterThrowsClient,
        'wave134-reviewer-isolation',
        MASTER_ID,
        (tag) => {
          flushed.push(tag);
        },
        ITEM_ID
      );
      assert.deepEqual(tags, [
        masterReviewsCacheTag(MASTER_ID),
        productCacheTag('item-slug'),
        masterReviewsCacheTag(SIBLING_MASTER_ID),
        productCacheTag('sibling-slug'),
      ]);
      assert.deepEqual(flushed, tags);
    });
  });
});
